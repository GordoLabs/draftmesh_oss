/**
 * Linear-time line matchers for `section-anchor.ts`'s heading scan (issue #1051).
 *
 * The scan used to recognise an ATX heading with regexes ending in
 * `\s+(.+?)\s*#*\s*$`. The lazy capture plus two `\s*` runs around an optional
 * `#*` backtracks cubically on a line with a long run of whitespace: a 4 KB
 * heading line pinned the event loop for 26 s, and every `read_workspace_map`,
 * section read and guest read runs that scan synchronously. Each matcher here
 * applies a regex to the line PREFIX only (bounded, or a single unambiguous
 * run) and derives the heading text with plain string walks.
 *
 * The derived text must equal the old capture BYTE FOR BYTE: shipped slugs are
 * minted from it. `heading-match.test.ts` holds the old regexes and checks the
 * two against each other over a corpus and a seeded fuzz — never "tidy" the
 * odd cases below (`# ###` is titled `#`, `#   ` is titled ` `) without
 * accepting that slugs move.
 *
 * Internal to `@draftmesh/contracts`: deliberately NOT re-exported from
 * `markers/index.ts`.
 */

/**
 * Lines longer than this are never headings (issue #1051). A backstop, not the
 * fix: every per-line step of the scan is linear on its own. Generous on
 * purpose — a heading line carries any marker comment glued to it, replies
 * included, and an under-recognised heading silently loses its shipped slug.
 */
export const MAX_HEADING_LINE_LENGTH = 16 * 1024;

const WHITESPACE_RE = /\s/;

function isWhitespace(ch: string): boolean {
  return WHITESPACE_RE.test(ch);
}

/** The characters a regex `.` refuses (no `s` flag). */
function isLineTerminator(ch: string): boolean {
  return ch === "\n" || ch === "\r" || ch === " " || ch === " ";
}

function hasLineTerminator(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (isLineTerminator(text[i] as string)) return true;
  }
  return false;
}

/**
 * What `^\s+(.+?)\s*#*\s*$` captures from `rest` (the line after its `#` run),
 * or null where that regex fails.
 *
 * `\s+` first takes the whole leading whitespace run; `.+?` then grows from
 * there until the remainder is `\s*#*\s*` — i.e. up to the start of the
 * LONGEST such suffix, but at least one character. Only if that capture holds
 * a character `.` refuses does `\s+` give characters back, and that can only
 * help when the line is whitespace to its end (otherwise every shorter `\s+`
 * still has to capture the same refused character).
 */
function atxHeadingTail(rest: string): string | null {
  const n = rest.length;
  let lead = 0;
  while (lead < n && isWhitespace(rest[lead] as string)) lead++;
  if (lead === 0) return null;

  let suffix = n;
  while (suffix > 0 && isWhitespace(rest[suffix - 1] as string)) suffix--;
  while (suffix > 0 && rest[suffix - 1] === "#") suffix--;
  while (suffix > 0 && isWhitespace(rest[suffix - 1] as string)) suffix--;

  if (lead < n) {
    const capture = rest.slice(lead, Math.max(suffix, lead + 1));
    return hasLineTerminator(capture) ? null : capture;
  }
  // All whitespace: `\s+` backs off one character at a time and `.+?` takes
  // the single character it released, unless `.` refuses it.
  for (let p = n - 1; p >= 1; p--) {
    const ch = rest[p] as string;
    if (!isLineTerminator(ch)) return ch;
  }
  return null;
}

export interface AtxHeadingMatch {
  /** Heading level, the length of the `#` run. */
  level: number;
  /** The raw heading text — exactly the old regexes' text capture. */
  text: string;
}

export interface NestedAtxHeadingMatch extends AtxHeadingMatch {
  /**
   * Blockquote: the `>` run (old `BLOCKQUOTE_ATX_RE` group 1). List item: the
   * indent, marker and gap before the `#` (old `LIST_ATX_RE` groups 1-3).
   */
  prefix: string;
}

// Each prefix is unambiguous — the token after every run can never be part of
// that run — so a failed match backtracks at most once per character.
const ATX_PREFIX_RE = /^ {0,3}(#{1,6})/;
const BLOCKQUOTE_ATX_PREFIX_RE = /^ {0,3}((?:>[ \t]?)+)(#{1,6})/;
const LIST_ATX_PREFIX_RE = /^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)(#{1,6})/;

/** `## Title` — the old `/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/`, without the cap. */
export function matchAtxHeading(line: string): AtxHeadingMatch | null {
  const m = ATX_PREFIX_RE.exec(line);
  if (m === null) return null;
  const text = atxHeadingTail(line.slice(m[0].length));
  return text === null ? null : { level: (m[1] as string).length, text };
}

/** `> ## Title` — the old `/^ {0,3}((?:>[ \t]?)+)(#{1,6})\s+(.+?)\s*#*\s*$/`. */
export function matchBlockquoteAtxHeading(line: string): NestedAtxHeadingMatch | null {
  const m = BLOCKQUOTE_ATX_PREFIX_RE.exec(line);
  if (m === null) return null;
  const text = atxHeadingTail(line.slice(m[0].length));
  return text === null
    ? null
    : { prefix: m[1] as string, level: (m[2] as string).length, text };
}

/** `- ## Title` — the old `/^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+)(#{1,6})\s+(.+?)\s*#*\s*$/`. */
export function matchListAtxHeading(line: string): NestedAtxHeadingMatch | null {
  const m = LIST_ATX_PREFIX_RE.exec(line);
  if (m === null) return null;
  const text = atxHeadingTail(line.slice(m[0].length));
  return text === null
    ? null
    : { prefix: m[1] as string, level: (m[2] as string).length, text };
}

/**
 * A GFM table delimiter row (`| --- | :-: |`). The old spelling ended
 * `:?[ \t]*(?:…)*\|?[ \t]*\r?$` — two `[ \t]*` runs around an optional `|`,
 * quadratic on `|-` plus a long run of spaces. Same language, with each
 * whitespace run now owned by exactly one quantifier.
 */
export const TABLE_DELIMITER_RE =
  /^ {0,3}\|?[ \t]*:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*[ \t]*(?:\|[ \t]*)?\r?$/;

/**
 * `text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")` — or, with `image`, the same
 * for `!\[…\]\(…\)` — without its quadratic rescans: on `[[[[…` the regex
 * re-scans to the end of the string from every `[`. Same leftmost, non-
 * overlapping matches; the next `]` and `)` are remembered across attempts.
 */
export function replaceInlineLinks(text: string, image: boolean): string {
  const opener = image ? "![" : "[";
  let out = "";
  let cursor = 0;
  let nextClose = -2; // -2: not searched yet; -1: none at or after the last search
  let nextParen = -2;
  let i = text.indexOf(opener);
  while (i !== -1) {
    const from = i + opener.length;
    if (nextClose !== -1 && nextClose < from) nextClose = text.indexOf("]", from);
    if (nextClose === -1) break;
    if (text[nextClose + 1] === "(") {
      const parenFrom = nextClose + 2;
      if (nextParen !== -1 && nextParen < parenFrom) nextParen = text.indexOf(")", parenFrom);
      if (nextParen === -1) break;
      out += text.slice(cursor, i) + text.slice(from, nextClose);
      cursor = nextParen + 1;
      i = text.indexOf(opener, cursor);
      continue;
    }
    i = text.indexOf(opener, i + 1);
  }
  return out + text.slice(cursor);
}
