import { isListableDocPath } from "@draftmesh/contracts";

/**
 * Issue #883 — the reference grammar for autodetected links. Pure: it only
 * finds reference-SHAPED runs in one string. Which runs are excluded (code,
 * existing links, html) is the remark plugin's job; whether a document
 * reference is a LINK is the resolver's (spec D2) — a token here is only a
 * candidate.
 *
 * Offsets are JS-string (UTF-16) indices into the input, never byte offsets.
 */
export type DocRefToken =
  | { kind: "doc"; start: number; end: number; raw: string; path: string; fragment?: string }
  | {
      kind: "github";
      start: number;
      end: number;
      raw: string;
      owner?: string;
      repo?: string;
      number: number;
    };

/** One URL serves issues and pull requests: GitHub redirects `/issues/N` to
 *  `/pull/N` when N is a pull request (spec D3 — no API call decides it). */
export const GITHUB_ISSUE_URL = (owner: string, repo: string, n: number): string =>
  `https://github.com/${owner}/${repo}/issues/${n}`;

/** A token may START at the beginning of the text or after one of these. */
const START_BOUNDARY = /[\s(["']/;
/** A token must END at the end of the text or before one of these. */
const END_BOUNDARY = /[\s)\].,;:!?"']/;
/** Trailing characters that are sentence punctuation, not part of a path. */
const TRAILING_PUNCT = /[.,;:!?]+$/;

/** Sticky: an optional run of `/`, `./`, `../` prefixes, then `/`-joined
 *  segments, then an optional `#fragment`. */
const DOC_RE = /((?:\.\.?\/|\/)*(?:[A-Za-z0-9._%~-]+\/)*[A-Za-z0-9._%~-]+)(?:#([A-Za-z0-9._-]+))?/y;
const GITHUB_FULL_RE = /([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d{1,9})/y;
const GITHUB_BARE_RE = /#(\d{1,6})/y;
/** A `scheme://` inside the whitespace-free run that ends right before a
 *  token: the token is inside a URL, and is never a reference. */
const URL_SCHEME = /[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const MARKDOWN_EXT = /\.(md|markdown)$/i;
const ONLY_DOTS = /^\.+$/;

function isStart(text: string, i: number): boolean {
  return i === 0 || START_BOUNDARY.test(text.charAt(i - 1));
}

function isEnd(text: string, i: number): boolean {
  return i >= text.length || END_BOUNDARY.test(text.charAt(i));
}

function insideUrl(text: string, i: number): boolean {
  let runStart = i;
  while (runStart > 0 && !/\s/.test(text.charAt(runStart - 1))) runStart--;
  return URL_SCHEME.test(text.slice(runStart, i));
}

function lastSegment(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

/** A document-reference candidate at `i`, or null. */
function matchDoc(text: string, i: number): Extract<DocRefToken, { kind: "doc" }> | null {
  DOC_RE.lastIndex = i;
  const m = DOC_RE.exec(text);
  if (m === null) return null;
  let path = m[1] ?? "";
  let fragment = m[2];
  if (fragment !== undefined) {
    // `a.md#sec.` — the sentence's full stop is not part of the fragment.
    fragment = fragment.replace(TRAILING_PUNCT, "");
    if (fragment === "") return null;
  } else {
    // `See notes.md.` — the path's `.` class would otherwise swallow it.
    path = path.replace(TRAILING_PUNCT, "");
  }
  const base = lastSegment(path);
  // The last segment must have a name before its extension (`.md` alone is
  // not a reference) and the path must name a listable document.
  if (base === "" || !/[^.]\./.test(base) || !isListableDocPath(path)) return null;
  const end = i + path.length + (fragment !== undefined ? fragment.length + 1 : 0);
  if (!isEnd(text, end)) return null;
  const token: Extract<DocRefToken, { kind: "doc" }> = {
    kind: "doc",
    start: i,
    end,
    raw: text.slice(i, end),
    path,
  };
  if (fragment !== undefined) token.fragment = fragment;
  return token;
}

/** A GitHub-reference candidate at `i`, or null. */
function matchGithub(text: string, i: number): Extract<DocRefToken, { kind: "github" }> | null {
  GITHUB_FULL_RE.lastIndex = i;
  const full = GITHUB_FULL_RE.exec(text);
  if (full !== null) {
    const owner = full[1] ?? "";
    const repo = full[2] ?? "";
    const end = i + full[0].length;
    if (!ONLY_DOTS.test(owner) && !ONLY_DOTS.test(repo) && isEnd(text, end)) {
      return { kind: "github", start: i, end, raw: full[0], owner, repo, number: Number(full[3]) };
    }
    return null;
  }
  GITHUB_BARE_RE.lastIndex = i;
  const bare = GITHUB_BARE_RE.exec(text);
  if (bare !== null) {
    const end = i + bare[0].length;
    if (isEnd(text, end)) return { kind: "github", start: i, end, raw: bare[0], number: Number(bare[1]) };
  }
  return null;
}

/**
 * Every reference candidate in `text`, left to right, non-overlapping.
 *
 * At each start boundary the document grammar is tried first (so `a.md#12`
 * is a document with fragment `12`), except that `seg/seg#digits` whose last
 * segment is not markdown (`vercel/next.js#123` — `.js` is listable) reads as
 * a GitHub reference: a repository name with a dot is common, a numeric
 * heading fragment on a non-markdown document is not.
 */
export function tokenizeReferences(text: string): DocRefToken[] {
  const out: DocRefToken[] = [];
  let i = 0;
  while (i < text.length) {
    if (!isStart(text, i)) {
      i++;
      continue;
    }
    const doc = matchDoc(text, i);
    const gh = matchGithub(text, i);
    let token: DocRefToken | null = doc ?? gh;
    if (
      doc !== null &&
      gh !== null &&
      gh.owner !== undefined &&
      gh.end === doc.end &&
      !MARKDOWN_EXT.test(doc.path)
    ) {
      token = gh;
    }
    if (token !== null && insideUrl(text, i)) token = null;
    if (token === null) {
      i++;
      continue;
    }
    out.push(token);
    i = token.end;
  }
  return out;
}
