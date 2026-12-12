import { resolveDocRelativePath } from "@draftmesh/contracts";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/**
 * Issue #883 — resolves an autodetected document reference against the
 * workspace's document list (spec D2: a reference is a link only when its
 * target is listed). Pure and shared by every rendered surface.
 */
export interface DocRefResolver {
  /** The listed workspace path `token` names from `fromDocPath`, or null. */
  resolveDoc(fromDocPath: string, token: { path: string }): string | null;
  /** The repository a bare `#123` links into, or null (spec D4). */
  defaultRepo: { owner: string; repo: string } | null;
}

function basenameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

/** Percent-decode once; a malformed escape (`100%.md`) is a literal `%`
 *  (mirrors `decodeOnce` in `ui/doc-links.ts`). */
function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Build a resolver over `docs`. `complete` is false while the list is
 * partial (revalidating, loading more, or a non-null `nextCursor`): an exact
 * listed path still resolves, but the unique-basename rung is suppressed — a
 * basename that looks unique in a partial list is not known to be.
 */
export function createDocRefResolver(opts: {
  docs: ReadonlyArray<{ path: string }>;
  complete: boolean;
  defaultRepo?: { owner: string; repo: string } | null;
}): DocRefResolver {
  const listed = new Set<string>();
  const byBasename = new Map<string, string[]>();
  for (const { path } of opts.docs) {
    listed.add(path);
    const base = basenameOf(path);
    const bucket = byBasename.get(base);
    if (bucket === undefined) byBasename.set(base, [path]);
    else bucket.push(path);
  }
  return {
    defaultRepo: opts.defaultRepo ?? null,
    resolveDoc(fromDocPath, token) {
      const hash = token.path.indexOf("#");
      const rawPath = hash === -1 ? token.path : token.path.slice(0, hash);
      if (rawPath === "") return null;
      // Exact-listed rung: the raw token first (a listed `a%20b.md` or
      // `100%.md` is named literally), then its decoded form.
      const decoded = decodePath(rawPath);
      for (const candidate of decoded === rawPath ? [rawPath] : [rawPath, decoded]) {
        if (candidate === "") continue;
        const resolved = resolveDocRelativePath(fromDocPath, candidate);
        if (resolved !== "" && listed.has(resolved)) return resolved;
      }
      if (decoded === "") return null;
      // Unique-basename rung: only for a bare name (`./notes.md` and
      // `/notes.md` said where to look), only on a complete list, and never
      // when two documents share the name.
      if (rawPath.includes("/") || !opts.complete) return null;
      const bucket = byBasename.get(decoded);
      return bucket !== undefined && bucket.length === 1 ? (bucket[0] ?? null) : null;
    },
  };
}

const REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const GITHUB_HREF_RE = /^(?:https?:)?\/\/(?:www\.)?github\.com\/([^/?#\s]+)\/([^/?#\s]+)/i;
const ONLY_DOTS = /^\.+$/;
/** First path segments on github.com that are not an owner: a link to an
 *  org's project board or a settings page names no repository. */
const RESERVED_GITHUB_ROOTS = new Set([
  "about",
  "apps",
  "codespaces",
  "collections",
  "enterprise",
  "explore",
  "features",
  "issues",
  "login",
  "logout",
  "marketplace",
  "new",
  "notifications",
  "organizations",
  "orgs",
  "pricing",
  "pulls",
  "search",
  "settings",
  "sponsors",
  "topics",
  "trending",
  "users",
]);

function parseRepo(value: string): { owner: string; repo: string } | null {
  let v = value.trim();
  const href = GITHUB_HREF_RE.exec(v);
  if (href !== null) v = `${href[1]}/${href[2]}`;
  v = v.replace(/\.git$/i, "");
  const m = REPO_RE.exec(v);
  if (m === null) return null;
  const owner = m[1] ?? "";
  const repo = m[2] ?? "";
  if (ONLY_DOTS.test(owner) || ONLY_DOTS.test(repo)) return null;
  return { owner, repo };
}

/**
 * The default repository for bare `#123` (spec D4): the document's
 * frontmatter `repository:` wins; otherwise the one distinct
 * `github.com/{owner}/{repo}` its explicit GitHub links name; otherwise null.
 * Hrefs that are not on github.com are ignored; repositories are compared
 * case-insensitively, as GitHub does. Two distinct repositories → null.
 */
export function inferDefaultRepo(opts: {
  frontmatterRepository?: string | null;
  githubLinkHrefs: ReadonlyArray<string>;
}): { owner: string; repo: string } | null {
  if (opts.frontmatterRepository != null) {
    const fm = parseRepo(opts.frontmatterRepository);
    if (fm !== null) return fm;
  }
  let found: { owner: string; repo: string } | null = null;
  let key: string | null = null;
  for (const href of opts.githubLinkHrefs) {
    const m = GITHUB_HREF_RE.exec(href.trim());
    if (m === null || RESERVED_GITHUB_ROOTS.has((m[1] ?? "").toLowerCase())) continue;
    const repo = parseRepo(`${m[1]}/${m[2]}`);
    if (repo === null) continue;
    const k = `${repo.owner}/${repo.repo}`.toLowerCase();
    if (key === null) {
      key = k;
      found = repo;
    } else if (k !== key) {
      return null; // two repositories: never guess
    }
  }
  return found;
}

/**
 * A `repository:` (or `github:`) value from a LEADING `---` YAML frontmatter
 * block, by a plain line scan (no YAML library): top-level keys only,
 * surrounding quotes and a trailing ` # comment` tolerated. Null when the
 * document has no frontmatter or neither key.
 */
export function parseFrontmatterRepository(markdown: string): string | null {
  return scanFrontmatter(markdown).repository;
}

/** The leading frontmatter scan: the repository value (see
 *  {@link parseFrontmatterRepository}) and the offset where the body after a
 *  CLOSED block starts (0 when there is none). */
function scanFrontmatter(markdown: string): { repository: string | null; bodyStart: number } {
  const none = { repository: null, bodyStart: 0 };
  const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
  const lines = markdown.slice(bom).split("\n");
  if (lines[0]?.trimEnd() !== "---") return none;
  let repository: string | null = null;
  let github: string | null = null;
  let offset = bom + (lines[0]?.length ?? 0) + 1;
  for (let i = 1; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    offset += raw.length + 1;
    const line = raw.trimEnd();
    // Only a CLOSED block is frontmatter.
    if (line === "---" || line === "...") {
      return { repository: repository ?? github, bodyStart: Math.min(offset, markdown.length) };
    }
    const m = /^(repository|github)\s*:\s*(.*)$/.exec(line);
    if (m === null) continue;
    let value = (m[2] ?? "").trim();
    const quoted = /^(["'])(.*)\1/.exec(value);
    if (quoted !== null) value = quoted[2] ?? "";
    else value = value.replace(/\s+#.*$/, "").trim();
    if (value === "") continue;
    if (m[1] === "repository") repository ??= value;
    else github ??= value;
  }
  return none;
}

/**
 * Convenience for a renderer that has the whole document: frontmatter
 * `repository:` / `github:`, else the unique repository among the document's
 * explicit link and definition URLs and GFM autolink literals (spec D4).
 * Parses with the same CommonMark + GFM grammar the renderer uses, so a URL
 * inside code is not counted.
 */
export function defaultRepoForMarkdown(markdown: string): { owner: string; repo: string } | null {
  const { repository: frontmatterRepository, bodyStart } = scanFrontmatter(markdown);
  const hrefs: string[] = [];
  const walk = (node: { type: string; url?: string; children?: unknown[] }): void => {
    if ((node.type === "link" || node.type === "definition") && typeof node.url === "string") {
      hrefs.push(node.url);
    }
    for (const child of node.children ?? []) walk(child as { type: string; url?: string; children?: unknown[] });
  };
  if (frontmatterRepository === null || parseRepo(frontmatterRepository) === null) {
    // The body only: frontmatter is not prose (a URL in it is never a link).
    walk(fromMarkdown(markdown.slice(bodyStart), { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }));
  }
  return inferDefaultRepo({ frontmatterRepository, githubLinkHrefs: hrefs });
}
