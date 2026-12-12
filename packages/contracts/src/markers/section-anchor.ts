import GithubSlugger from "github-slugger";
import { findCommentRegions, resolveAnchor } from "./anchor.js";
import {
  MAX_HEADING_LINE_LENGTH,
  TABLE_DELIMITER_RE,
  matchAtxHeading,
  matchBlockquoteAtxHeading,
  matchListAtxHeading,
  replaceInlineLinks,
} from "./heading-match.js";

/**
 * The standalone `kind: "quote"` variant (and the `quote` fallback carried
 * alongside a `kind: "heading"` anchor) is RESERVED for a future guest
 * section-scope feature where the anchor is built programmatically from a
 * selection, not parsed from a URL. URL-sourced deep-links only ever carry a
 * heading slug (`deep-link-param.ts`'s `section` is a slug fragment), so
 * `kind: "quote"` is never reachable from a shared link today — its presence
 * here is drift-resilience for that future caller, not a shipped guarantee
 * for the URL deep-link feature. Do not wire it into URL building/parsing.
 */
export type SectionAnchor =
  | { kind: "heading"; slug: string; quote: string | null }
  | { kind: "quote"; quote: string; nearOffset?: number };

export type SectionResolution =
  | { status: "resolved"; start: number; end: number; approximate: boolean }
  | { status: "unresolved" };

interface HeadingInfo {
  level: number;
  start: number;
  /**
   * SLUG TEXT — exactly the string the slugger is fed, and the ONLY thing it is
   * ever fed. Inline markdown is stripped; HTML comment spans are NOT (issue
   * #230). Never render this: a marker comment glued to a heading line
   * (`## Title <!-- @draftmesh{…} -->`) lives here verbatim, marker author and
   * comment text included. Use {@link HeadingInfo.displayText} for anything a
   * person reads.
   *
   * Keeping the comment bytes in is the #161 D1 slug-stability rule, and it is
   * a SECURITY rule, not a cosmetic one: stripping them here would move every
   * slug a heading-with-a-glued-marker has ever minted, silently re-pointing
   * existing deep links and the `quote: null` guest tokens that have no
   * fallback to catch the drift.
   */
  text: string;
  /**
   * DISPLAY TEXT — `text` with every closed HTML comment span removed and
   * whitespace collapsed. This is what every RENDER consumer shows (issue
   * #230): the guest banner's document title and section name, the guest-link
   * / agent-task Section pickers, the PM section-reveal announcement.
   *
   * Comment spans are removed WHOLESALE, not just `@draftmesh` ones, because
   * the renderer is the authority on what a heading reads as and it drops all
   * of them — `section-anchor-parity.test.tsx` pins `displayText` against the
   * rendered `<hN>`'s own `textContent`. It matches what `document-view.tsx`'s
   * announcement path had been doing locally since #180.
   *
   * Can legitimately be `""` — an image-only title, or a heading whose entire
   * line past the `#` is a marker. The caller owns the fallback.
   */
  displayText: string;
  /**
   * True iff the pre-#161, ATX-only scan recognized this heading. LOAD-BEARING
   * for slug stability — see `slugHeadings`. Never widen what counts as legacy:
   * the whole point is that the set is frozen at what shipped.
   */
  legacy: boolean;
  /**
   * True iff this heading is one only the #230 CRLF widening can see: a setext
   * heading whose underline carries a trailing `\r`. LOAD-BEARING for slug
   * stability in exactly the way `legacy` is — see `slugHeadings`' THIRD phase.
   *
   * `legacy` froze the pre-#161 set so a newly-recognized heading could not
   * TAKE an ATX heading's shipped slug. #161's own additions (blockquoted and
   * list-nested headings) then shipped slugs of their own, and #230's CRLF
   * widening is a second widening on top of them — so it owes them the same
   * protection the first widening owed ATX. Without this flag,
   * `Dup\r\n---\r\n\r\n> ## Dup` re-points the shipped `dup` slug from the
   * blockquoted heading to the newly-visible setext one, and a `quote: null`
   * guest token pointed at `dup` silently starts serving different bytes.
   */
  crlfOnlySetext: boolean;
  /**
   * 0 = top level. A non-zero id means the heading lives inside a blockquote or
   * a list item; two headings sharing a non-zero id share that container.
   *
   * Two rules hang off this (issue #161):
   *  - a section ENDS at its container's end — a blockquoted H2's section
   *    cannot escape its blockquote, and a heading in a NESTED quote cannot
   *    escape into its parent quote either (containers are depth-scoped) — and
   *  - only a heading in the SAME container terminates a section, so a nested
   *    heading never truncates the top-level section that contains it.
   */
  containerId: number;
  /** Exclusive end of this heading's container; `source.length` at top level. */
  containerEnd: number;
}

const FENCE_RE = /^ {0,3}(```|~~~)/;

/**
 * Setext underline: a run of `=` (level 1) or `-` (level 2), ≤3 spaces of
 * indent, nothing else on the line. Whether it IS an underline depends
 * entirely on what precedes it — see `paragraphStartLine`.
 *
 * The trailing `\r?` is issue #230. `scanLines` splits on `\n` alone, so in a
 * CRLF document every line carries a trailing `\r` — which this regex (unlike
 * `matchAtxHeading`, which trims it as trailing whitespace, and
 * `FRONTMATTER_RE`, which spells `\r?\n` out) refused, so NO setext heading
 * was recognized in a CRLF file while the renderer drew one. Measured, not assumed: the Lezer/renderer pass
 * emits `SetextHeading1|2` and the matching `<hN>` for CRLF input, so this
 * closes a parity GAP rather than opening one (pinned in
 * `section-anchor-parity.test.tsx`).
 */
const SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*\r?$/;
/**
 * The PRE-#230 spelling of the underline, kept solely to tell the headings the
 * CRLF widening newly reveals from the ones every earlier scan already saw.
 * An underline that matches `SETEXT_UNDERLINE_RE` but NOT this one belongs to a
 * heading no shipped slug can have been minted for — `slugHeadings` mints those
 * LAST so they cannot take a slug that is already in use. Frozen, exactly like
 * `HeadingInfo.legacy`: never widen it.
 */
const PRE_CRLF_SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*$/;
/** `\r?` for the same #230 reason. Only ever NARROWS what `isParagraphLine`
 *  accepts, so a CRLF document cannot gain a heading through this arm. */
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/;
/**
 * The most characters that may sit between a heading's LINE start and its `#`
 * for the heading to be recognized as nested.
 *
 * Not a markdown rule — a CONSUMER rule, and the reason it lives here. The web
 * app's `verifiedHeadingSlug` and `findHeadingElementAtOffset` both compare a
 * rendered heading's `data-sourcepos` start (which sits at the `#`) against the
 * resolver's line start through a fixed 3-character window
 * (`MAX_ATX_HEADING_INDENT` in `document-view.tsx`), inherited from CommonMark's
 * ≤3-space ATX indent. A heading whose prefix is wider than that window would
 * fail the exact-self-match and the reveal path would highlight the PRECEDING
 * heading instead — a wrong reveal, minted from a link the Section picker now
 * offers. So `> > ## Deep` (prefix 4), `10. ## Deep` (4) and `  - ## Deep` (4)
 * are simply not recognized. Under-recognizing is the safe direction: the
 * heading stays part of its enclosing section, exactly as before #161.
 *
 * If that window ever widens, widen this with it — never the other way round.
 */
const MAX_NESTED_HEADING_PREFIX = 3;
const BLOCKQUOTE_LINE_RE = /^ {0,3}>/;
/** The `>`-run opening a blockquote line, used to measure its NESTING DEPTH. */
const BLOCKQUOTE_PREFIX_RE = /^ {0,3}((?:>[ \t]?)+)/;
const LIST_MARKER_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;
/*
 * `TABLE_DELIMITER_RE` (a GFM delimiter row, `| --- | :-: |`) lives in
 * `heading-match.ts`. Only ever consulted together with a `|` test — on its
 * own it also matches a bare `---`, which is the setext underline tables have
 * to be told apart from.
 */
/**
 * Leading YAML frontmatter, matched exactly as `apps/web/src/editor/block-model.ts`
 * matches it. Only SETEXT detection is suppressed inside it: the closing `---`
 * of `---\ntitle: Foo\n---` would otherwise read as an underline over
 * `title: Foo` and mint a heading no renderer shows. ATX detection inside the
 * region is left alone on purpose — it is legacy behaviour, and changing what
 * the legacy scan finds would move shipped slugs.
 */
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/**
 * `regions` must be sorted and non-overlapping, as `findCommentRegions` returns
 * them. A binary search: a linear scan per heading was quadratic on a document
 * alternating headings and comments (#1051).
 */
function isInsideAnyRegion(idx: number, regions: { start: number; end: number }[]): boolean {
  let lo = 0;
  let hi = regions.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const region = regions[mid] as { start: number; end: number };
    if (idx < region.start) hi = mid - 1;
    else if (idx >= region.end) lo = mid + 1;
    else return true;
  }
  return false;
}

function stripInlineMarkdown(raw: string): string {
  let text = raw;
  text = text.replace(/`([^`]*)`/g, "$1");
  // The `![alt](url)` pass, then the `[text](url)` pass — each the old
  // `.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")` minus its quadratic rescan
  // on a run of `[` (#1051).
  text = replaceInlineLinks(text, true);
  text = replaceInlineLinks(text, false);
  text = text.replace(/(\*\*\*|___)(.*?)\1/g, "$2");
  text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
  text = text.replace(/(\*|_)(.*?)\1/g, "$2");
  text = text.replace(/~~(.*?)~~/g, "$1");
  return text.trim();
}

/**
 * The RENDER half of the display-text / slug-text split (issue #230).
 *
 * `raw` is a heading's own source text, before inline markdown is stripped.
 * Every closed HTML comment span is cut out FIRST — order is load-bearing:
 * `stripInlineMarkdown` pairs `*`/`_`/`` ` `` across the whole string, so a
 * marker payload containing one of them (`{"text":"ship *now*"}`) would
 * otherwise pair with prose outside the comment and eat visible title bytes.
 * Whitespace is then collapsed, because cutting a glued ` <!-- … -->` leaves
 * the space that preceded it behind.
 *
 * Removal is WHOLESALE — not just `@draftmesh` envelopes. The renderer drops
 * every comment from a heading's `textContent`, and parity with the renderer is
 * what this side owes; the announcement path in `document-view.tsx` has drawn
 * the line in exactly this place since #180. An UNTERMINATED `<!--` is left
 * alone (`findCommentRegions` only matches closed spans), which is also what
 * the renderer does with it.
 */
function displayHeadingText(raw: string): string {
  const regions = findCommentRegions(raw);
  let bare = raw;
  if (regions.length > 0) {
    let out = "";
    let cursor = 0;
    for (const region of regions) {
      out += raw.slice(cursor, region.start);
      cursor = region.end;
    }
    bare = out + raw.slice(cursor);
  }
  return stripInlineMarkdown(bare).replace(/\s+/g, " ").trim();
}

function leadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === " " || line[n] === "\t")) n++;
  return n;
}

/** Per-line facts the heading scan needs more than once. */
interface LineFacts {
  text: string;
  /** Absolute offset of the line's first character. */
  start: number;
  /** This line IS a fence delimiter (it toggles, and is never a heading). */
  fenceDelimiter: boolean;
  /** This line sits inside a fenced code block. */
  fenced: boolean;
  /** This line belongs to a GFM table (header, delimiter row, or a body row). */
  table: boolean;
}

/**
 * One pass resolving fence state and table membership per line.
 *
 * Fence toggling is deliberately the SAME crude toggle the pre-#161 scan used
 * (any ``` or ~~~ opener flips the flag, whichever char closes it) — the web
 * app's `verifiedHeadingSlug` carries a regression test pinned to that exact
 * desync, and "fixing" it here would change which headings the LEGACY set
 * contains and therefore move shipped slugs.
 *
 * Table membership exists only to keep the setext walk-back honest: in
 * `| a | b |\n| - | - |\n---` the delimiter row is not a paragraph line, so the
 * trailing `---` is a thematic break and NOT an underline over the table.
 */
function scanLines(source: string): LineFacts[] {
  const lines: LineFacts[] = [];
  let offset = 0;
  let inFence = false;
  for (const text of source.split("\n")) {
    const fenceDelimiter = FENCE_RE.test(text);
    lines.push({ text, start: offset, fenceDelimiter, fenced: inFence, table: false });
    if (fenceDelimiter) inFence = !inFence;
    offset += text.length + 1;
  }

  for (let i = 1; i < lines.length; i++) {
    const row = lines[i] as LineFacts;
    const header = lines[i - 1] as LineFacts;
    if (row.fenced || row.fenceDelimiter || header.fenced || header.fenceDelimiter) continue;
    if (!row.text.includes("|") || !TABLE_DELIMITER_RE.test(row.text)) continue;
    if (header.text.trim() === "" || !header.text.includes("|")) continue;
    header.table = true;
    row.table = true;
    for (let j = i + 1; j < lines.length; j++) {
      const body = lines[j] as LineFacts;
      if (body.fenced || body.fenceDelimiter) break;
      if (body.text.trim() === "" || !body.text.includes("|")) break;
      body.table = true;
    }
  }

  return lines;
}

/** How many `>` levels line `k` opens; 0 when it is not a blockquote line. */
function blockquoteDepth(lines: LineFacts[], k: number): number {
  const line = lines[k] as LineFacts;
  if (line.fenced || line.fenceDelimiter) return 0;
  const match = BLOCKQUOTE_PREFIX_RE.exec(line.text);
  if (match === null) return 0;
  let depth = 0;
  for (const ch of match[1] as string) {
    if (ch === ">") depth++;
  }
  return depth;
}

/**
 * The blockquote run containing line `i` AT ITS OWN NESTING DEPTH — every
 * contiguous line around it quoted at least `depth` levels deep.
 *
 * Depth, not mere `>`-ness (adversarial-verify fix for #161). Taking the whole
 * contiguous `>` run let a heading in a NESTED quote escape into its parent:
 * in `> outer\n>> ## Inner\n>> body\n> OUTER SECRET`, `#inner` resolved through
 * the last line — a section wider than the one the sharer saw and picked. The
 * first line quoted more shallowly than the heading closes the container.
 *
 * Lazy continuation (an unprefixed paragraph line CommonMark folds into the
 * quote) is still deliberately ignored: stopping early NARROWS the container,
 * and a narrower container can only under-serve a scoped caller. Widening is
 * the failure mode this module refuses.
 */
function blockquoteContainer(
  lines: LineFacts[],
  i: number,
  depth: number,
  sourceLength: number
): { key: string; end: number; first: number; last: number } {
  let first = i;
  while (first - 1 >= 0 && blockquoteDepth(lines, first - 1) >= depth) first--;
  let last = i;
  while (last + 1 < lines.length && blockquoteDepth(lines, last + 1) >= depth) last++;
  const after = lines[last + 1];
  return {
    key: `q:${first}:${depth}`,
    end: after === undefined ? sourceLength : after.start,
    first,
    last,
  };
}

/**
 * The list ITEM (not the list) opened on line `i`, whose content is indented to
 * `contentIndent`. Continues over blank lines and over lines indented at least
 * that far, stops at the first line that is neither, and drops trailing blanks.
 * Same conservative-narrow discipline as `blockquoteContainer`.
 */
function listItemContainer(
  lines: LineFacts[],
  i: number,
  contentIndent: number,
  sourceLength: number
): { key: string; end: number } {
  let last = i;
  for (let j = i + 1; j < lines.length; j++) {
    const line = lines[j] as LineFacts;
    if (line.text.trim() === "" || leadingSpaces(line.text) >= contentIndent) {
      last = j;
      continue;
    }
    break;
  }
  while (last > i && (lines[last] as LineFacts).text.trim() === "") last--;
  const after = lines[last + 1];
  return { key: `l:${i}`, end: after === undefined ? sourceLength : after.start };
}

/**
 * Can line `j` be part of the paragraph a setext underline names?
 *
 * Everything that OPENS a different block is excluded — which is also how the
 * shapes the issue deliberately leaves out stay out: a blockquote line, a
 * list-item line and an indented-code line are all rejected here, so
 * `> Foo\n> ---` and `- Foo\n  ---` mint nothing. Table rows are rejected for
 * the reason in `scanLines`. A fence DELIMITER is rejected by its own flag
 * rather than by re-testing the text, so a closing ``` never reads as prose.
 */
function isParagraphLine(lines: LineFacts[], j: number): boolean {
  const line = lines[j] as LineFacts;
  if (line.fenced || line.fenceDelimiter || line.table) return false;
  const text = line.text;
  if (text.trim() === "") return false;
  if (INDENTED_CODE_RE.test(text)) return false;
  if (matchAtxHeading(text) !== null) return false;
  if (BLOCKQUOTE_LINE_RE.test(text)) return false;
  if (LIST_MARKER_RE.test(text)) return false;
  if (THEMATIC_BREAK_RE.test(text)) return false;
  if (SETEXT_UNDERLINE_RE.test(text)) return false;
  return true;
}

/**
 * First line of the paragraph immediately above `i`, or null if there is none
 * — or if that paragraph cannot be proven to sit at the TOP level of the
 * document.
 *
 * Two refusals, both added by the adversarial verify of #161, both closing the
 * same hole: a setext heading is recorded with `containerId: 0`, so one minted
 * from a paragraph that actually lives inside a list item would carry a section
 * running past that list item to the next top-level heading — a slice wider
 * than the section the sharer picked.
 *
 *  1. INDENTED first line. A list item's content column is at least 2, so any
 *     indent at all leaves the question open. CommonMark does allow ≤3 spaces
 *     before a top-level setext heading, so `  Foo\n  ---` at top level is
 *     under-recognized here — the safe direction, and the same trade
 *     `MAX_NESTED_HEADING_PREFIX` makes.
 *  2. LAZY CONTINUATION. If the line above the paragraph opens a blockquote or
 *     a list item, the paragraph may be that block's, folded in lazily —
 *     `- item\nPara\n---` renders a list and a thematic break, no `<h2>` at
 *     all, so minting one would break renderer parity outright.
 */
function paragraphStartLine(lines: LineFacts[], i: number): number | null {
  if (i - 1 < 0 || !isParagraphLine(lines, i - 1)) return null;
  let first = i - 1;
  while (first - 1 >= 0 && isParagraphLine(lines, first - 1)) first--;
  if (leadingSpaces((lines[first] as LineFacts).text) > 0) return null;
  if (first - 1 >= 0) {
    const above = (lines[first - 1] as LineFacts).text;
    // A bare `-` is BOTH a single-dash setext underline and (via LIST_MARKER_RE's
    // `|$` arm) an empty list marker. Read it as the underline: `Foo\n-\nBar\n---`
    // is two setext headings to the renderer, and the parity corpus deliberately
    // keeps a single-dash underline as the case most likely to be tidied away —
    // refusing "Bar" here would break that contract for a reason that looks like
    // a bug. An empty list item cannot carry a lazy continuation anyway.
    const aboveIsUnderline = SETEXT_UNDERLINE_RE.test(above);
    if (!aboveIsUnderline && (BLOCKQUOTE_LINE_RE.test(above) || LIST_MARKER_RE.test(above))) {
      return null;
    }
  }
  return first;
}

/**
 * Every heading a markdown renderer emits an `<hN>` for, in document order.
 * Issue #161 widened this from ATX-only to:
 *
 *  - top-level ATX (`## Title`, ≤3 spaces of indent) — the LEGACY set,
 *  - top-level SETEXT (`Title\n===` / `Title\n---`, multi-line paragraphs
 *    included) — only where the paragraph can be PROVEN top-level; see
 *    `paragraphStartLine` for the two refusals that keep a list item's own
 *    setext heading from being recorded as a top-level one,
 *  - ATX inside a blockquote (`> ## Title`) or opening a list item
 *    (`- ## Title`) — but only while the prefix fits
 *    `MAX_NESTED_HEADING_PREFIX`; see there for the consumer rule behind it.
 *
 * `start` is always the heading's LINE start — including a blockquote's `>`
 * prefix or a list item's marker, and for a multi-line setext heading the FIRST
 * line of its paragraph. That is deliberately not byte-identical to the
 * renderer's own `data-sourcepos` start (which sits at the `#`, after any
 * indent or prefix): line-start is the convention the ATX path has always used
 * — `headingTextAtOffset`'s exact match, `verifiedHeadingSlug`'s indent window
 * and the fragment-nav lookup all key off it — and a projected slice beginning
 * at `>` is coherent markdown where one beginning mid-line is not. The parity
 * contract is therefore "the same LINE as the rendered `<hN>`", not "the same
 * offset"; `section-anchor-parity.test.tsx` asserts exactly that.
 */
function findHeadings(source: string): HeadingInfo[] {
  const commentRegions = findCommentRegions(source);
  const lines = scanLines(source);
  const frontmatter = FRONTMATTER_RE.exec(source);
  const frontmatterEnd = frontmatter === null ? 0 : (frontmatter[0] as string).length;
  const headings: HeadingInfo[] = [];
  // Container ids are minted from a key so two DIFFERENT containers can never
  // share one by arithmetic accident — `> ## Outer` and a `>> ## Inner` under
  // it both anchor their run at the same first line, and only the depth in the
  // key tells them apart. 0 stays reserved for "top level".
  const containerIds = new Map<string, number>();
  const containerId = (key: string): number => {
    const existing = containerIds.get(key);
    if (existing !== undefined) return existing;
    const minted = containerIds.size + 1;
    containerIds.set(key, minted);
    return minted;
  };
  const quoteContainers = new Map<number, { key: string; end: number; first: number; last: number }>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as LineFacts;
    if (line.fenced || line.fenceDelimiter) continue;
    const text = line.text;
    // An over-long line is never a heading, nor a setext underline (#1051).
    if (text.length > MAX_HEADING_LINE_LENGTH) continue;
    const offset = line.start;

    const atx = matchAtxHeading(text);
    if (atx !== null) {
      if (!isInsideAnyRegion(offset, commentRegions)) {
        headings.push({
          level: atx.level,
          start: offset,
          text: stripInlineMarkdown(atx.text),
          displayText: displayHeadingText(atx.text),
          legacy: true,
          crlfOnlySetext: false,
          containerId: 0,
          containerEnd: source.length,
        });
      }
      continue;
    }

    const quoted = matchBlockquoteAtxHeading(text);
    if (quoted !== null && quoted.prefix.length <= MAX_NESTED_HEADING_PREFIX) {
      if (!isInsideAnyRegion(offset, commentRegions)) {
        const depth = blockquoteDepth(lines, i);
        // One walk per blockquote run and depth, not one per heading: on a
        // long run of `> # a` lines the per-heading walk was quadratic (#1051).
        // Headings arrive in line order and runs at one depth are disjoint, so
        // the last run seen at this depth is the only one that can hold `i`.
        let container = quoteContainers.get(depth);
        if (container === undefined || i < container.first || i > container.last) {
          container = blockquoteContainer(lines, i, depth, source.length);
          quoteContainers.set(depth, container);
        }
        headings.push({
          level: quoted.level,
          start: offset,
          text: stripInlineMarkdown(quoted.text),
          displayText: displayHeadingText(quoted.text),
          legacy: false,
          crlfOnlySetext: false,
          containerId: containerId(container.key),
          containerEnd: container.end,
        });
      }
      continue;
    }

    const listed = matchListAtxHeading(text);
    if (listed !== null) {
      const contentIndent = listed.prefix.length;
      if (contentIndent <= MAX_NESTED_HEADING_PREFIX && !isInsideAnyRegion(offset, commentRegions)) {
        const container = listItemContainer(lines, i, contentIndent, source.length);
        headings.push({
          level: listed.level,
          start: offset,
          text: stripInlineMarkdown(listed.text),
          displayText: displayHeadingText(listed.text),
          legacy: false,
          crlfOnlySetext: false,
          containerId: containerId(container.key),
          containerEnd: container.end,
        });
      }
      continue;
    }

    const underline = SETEXT_UNDERLINE_RE.exec(text);
    if (underline !== null && offset >= frontmatterEnd) {
      const firstLine = paragraphStartLine(lines, i);
      if (firstLine !== null) {
        const startLine = lines[firstLine] as LineFacts;
        const tooLong = lines
          .slice(firstLine, i)
          .some((l) => l.text.length > MAX_HEADING_LINE_LENGTH);
        if (!tooLong && !isInsideAnyRegion(startLine.start, commentRegions)) {
          const body = lines
            .slice(firstLine, i)
            .map((l) => l.text.trim())
            .join(" ");
          headings.push({
            level: (underline[1] as string).startsWith("=") ? 1 : 2,
            start: startLine.start,
            text: stripInlineMarkdown(body),
            displayText: displayHeadingText(body),
            legacy: false,
            crlfOnlySetext: !PRE_CRLF_SETEXT_UNDERLINE_RE.test(text),
            containerId: 0,
            containerEnd: source.length,
          });
        }
      }
    }
  }

  return headings;
}

/**
 * Mint every heading's slug from ONE `GithubSlugger`, in phases — one per
 * WIDENING of the scan, oldest first, each phase in document order:
 *
 *   1. LEGACY — the pre-#161, ATX-only set.
 *   2. Everything #161 added (setext, blockquoted, list-nested) that an
 *      LF-spelled document already showed.
 *   3. `crlfOnlySetext` — the setext headings only #230's `\r?` reveals.
 *
 * The phase order is a security property, not a style choice. A single
 * document-order pass would let a newly-recognized heading TAKE a slug an
 * already-shipped link carries: in `Foo\n===\nsetext body\n\n## Foo\natx body`
 * the setext heading precedes the ATX one, so a naive pass gives it `foo` and
 * demotes the ATX heading to `foo-1` — and every guest link minted against
 * `foo` (the fixture in `guest-projection.test.ts` deliberately carries
 * `quote: null`, so there is no fallback to catch it) would silently start
 * serving the SETEXT section's bytes instead. The tier cannot detect that; it
 * just resolves and slices. Phase-ordering makes widening slug-stable by
 * construction: every legacy heading keeps the exact slug it had before #161,
 * and a new heading colliding with one takes the `-1`.
 *
 * Phase 3 is the same rule applied to the SECOND widening. #161's own
 * additions have shipped slugs of their own now, so #230's CRLF setext
 * headings must not be able to take one either: in
 * `Dup\r\n---\r\n\r\n> ## Dup` the CRLF-only setext heading precedes the
 * blockquoted one, and without phase 3 it would take `dup` and demote the
 * heading that already answers to it. Every future widening earns its own
 * phase at the END of this list — never a new arm inside an existing one.
 *
 * The returned array stays in DOCUMENT order — only the assignment order
 * differs — because `resolveSectionAnchor` walks it forward to find a section's
 * terminator.
 *
 * No parity is owed to the rendered DOM `id`s: `block-render.ts` runs a fresh
 * slugger per top-level block, so those never carry a `-1` at all (see
 * `section-anchor-parity.test.tsx`), which is exactly why the produce side
 * mints through `slugForHeadingAtOffset` rather than reading an `id`.
 */
function slugHeadings(headings: HeadingInfo[]): Array<{ heading: HeadingInfo; slug: string }> {
  const slugger = new GithubSlugger();
  const slugs = new Array<string>(headings.length);
  const phases: Array<(h: HeadingInfo) => boolean> = [
    (h) => h.legacy,
    (h) => !h.legacy && !h.crlfOnlySetext,
    (h) => h.crlfOnlySetext,
  ];
  for (const inPhase of phases) {
    for (let i = 0; i < headings.length; i++) {
      const heading = headings[i] as HeadingInfo;
      if (inPhase(heading)) slugs[i] = slugger.slug(heading.text);
    }
  }
  return headings.map((heading, i) => ({ heading, slug: slugs[i] as string }));
}

function resolveViaQuote(
  source: string,
  quote: string,
  nearOffset: number | undefined
): SectionResolution {
  const regions = findCommentRegions(source);
  const result = resolveAnchor(source, quote, regions, { nearOffset });
  if (result.offset === null || result.orphaned) {
    return { status: "unresolved" };
  }
  const survivingLength = result.survivingLength ?? quote.length;
  const start = result.offset - survivingLength;
  return { status: "resolved", start, end: result.offset, approximate: result.fuzzy };
}

/**
 * Produce-side helper: given the RAW markdown `source` and a heading's
 * (approximate) start offset — typically read off the rendered DOM element's
 * `data-sourcepos` — run the SAME whole-document `GithubSlugger` pass the
 * consume side (`resolveSectionAnchor`) uses and return that heading's
 * disambiguated slug (`"foo"`, `"foo-1"`, ...).
 *
 * This is the fix for the produce/consume divergence documented in
 * section-anchor-parity.test.tsx: block-render.ts renders each top-level
 * block with its OWN fresh `github-slugger` instance, so the DOM `id` for a
 * second "Foo" heading never gets the `-1` suffix and collides with the
 * first. Routing "copy link to section" through THIS helper instead of the
 * raw DOM id guarantees produce and consume agree by construction — both run
 * the identical `findHeadings` + single-slugger-pass logic.
 *
 * Since #161 the same is true for a setext block's Lezer `from`, which is
 * byte-identical to `findHeadings`' start for that heading — that equality is
 * what lets `live-preview.ts` offer the hover 🔗 on setext headings too.
 *
 * Matching: prefers an EXACT start-offset match (the common case — a
 * heading's own `data-sourcepos` start coincides with `findHeadings`'
 * line-start offset for un-indented ATX headings). Falls back to the
 * heading whose section CONTAINS `headingStartOffset` (handles minor offset
 * drift, e.g. between a node's own start and its line start) — the last
 * heading at or before the given offset. Returns `null` when there are no
 * headings at or before it.
 */
export function slugForHeadingAtOffset(source: string, headingStartOffset: number): string | null {
  try {
    if (typeof source !== "string") return null;
    const slugged = slugHeadings(findHeadings(source));
    if (slugged.length === 0) return null;

    const exact = slugged.find((entry) => entry.heading.start === headingStartOffset);
    if (exact !== undefined) return exact.slug;

    let best: { heading: HeadingInfo; slug: string } | null = null;
    for (const entry of slugged) {
      if (entry.heading.start <= headingStartOffset) {
        best = entry;
      } else {
        break;
      }
    }
    return best?.slug ?? null;
  } catch {
    return null;
  }
}

/**
 * Consume-side helper (issue #180): the SLUG TEXT of the heading whose line
 * start is exactly `headingStartOffset`, from the SAME `findHeadings` scan the
 * slug mint (`slugForHeadingAtOffset`) and the resolver run — never a separate
 * regex that could disagree with them about what counts as a heading. Exact
 * match only — `resolveSectionAnchor`'s `start` comes from this same scan, and
 * a mid-paragraph offset must return null rather than invent a heading.
 *
 * DO NOT RENDER THIS (issue #230). It is `HeadingInfo.text`: inline markdown
 * stripped, HTML comment spans deliberately intact, so a heading carrying a
 * glued `<!-- @draftmesh{…} -->` returns the marker's author and comment text
 * verbatim. It exists so a caller can reason about the exact bytes a slug was
 * minted from. Everything a person reads goes through
 * {@link headingDisplayTextAtOffset} instead — including the PM reveal
 * announcement, which used to be this function's only caller and stripped the
 * comments itself.
 *
 * Can legitimately be `""` (an image-only title — "" is a real slug; the caller
 * owns any display fallback).
 */
export function headingTextAtOffset(source: string, headingStartOffset: number): string | null {
  try {
    if (typeof source !== "string") return null;
    const match = findHeadings(source).find((h) => h.start === headingStartOffset);
    return match === undefined ? null : match.text;
  } catch {
    return null;
  }
}

/**
 * The RENDER-side twin of {@link headingTextAtOffset} (issue #230): the same
 * heading, matched the same exact-offset way, but as `HeadingInfo.displayText`
 * — every closed HTML comment span removed and whitespace collapsed.
 *
 * This is what the PM section-reveal announcement speaks: a heading that
 * degraded to an opaque island has no usable `textContent` (that is the
 * island's own chrome), and reading the raw scanned line into an aria-live
 * region would announce a marker's JSON envelope — author, comment text and
 * all. Null when no heading starts exactly there; `""` is a real answer (an
 * image-only title, or a line that is nothing but a marker) and the caller owns
 * the fallback wording.
 */
export function headingDisplayTextAtOffset(
  source: string,
  headingStartOffset: number
): string | null {
  try {
    if (typeof source !== "string") return null;
    const match = findHeadings(source).find((h) => h.start === headingStartOffset);
    return match === undefined ? null : match.displayText;
  } catch {
    return null;
  }
}

/** One heading as the resolver sees it: level, start offset, both texts, disambiguated slug. */
export interface SectionHeading {
  level: number;
  start: number;
  /**
   * SLUG TEXT — the exact string `slug` was minted from. NOT for display: a
   * marker comment glued to the heading line is still in here, author and
   * comment text included (issue #230). Render {@link SectionHeading.displayText}.
   */
  text: string;
  /**
   * DISPLAY TEXT — `text` with every closed HTML comment span removed and
   * whitespace collapsed; what the rendered `<hN>` reads as. Every consumer
   * that shows a heading to a person uses this (issue #230). May be `""`; the
   * caller owns the fallback.
   */
  displayText: string;
  slug: string;
  /**
   * 0 for a top-level heading; a shared non-zero value for headings inside the
   * same blockquote or list item (issue #161). Callers that count siblings —
   * `guestSectionFacts`' "section 2 of 5" — must compare this as well as
   * `level`, or a blockquoted H2 gets counted beside the document's own H2s.
   * The value itself is opaque; only equality is meaningful.
   */
  containerId: number;
  /**
   * Exclusive end of this heading's container; `source.length` at top level.
   * A section never runs past it (`resolveSectionAnchor`), so a caller sizing
   * a heading's span — the workspace map's outline — must cap on it too.
   */
  containerEnd: number;
}

/**
 * Every heading in `source`, from the SAME scan and the SAME two-phase slugger
 * pass `resolveSectionAnchor` runs — so a caller counting "section 2 of 5"
 * (issue #212 D1) and the resolver deciding which heading a slug names can
 * never disagree. Setext, blockquoted and list-nested headings are included
 * since #161; fenced code and marker comment regions are skipped, as everywhere
 * else here. Total: an unparseable input yields `[]`.
 */
export function listSectionHeadings(source: string): SectionHeading[] {
  try {
    if (typeof source !== "string") return [];
    return slugHeadings(findHeadings(source)).map(({ heading, slug }) => ({
      level: heading.level,
      start: heading.start,
      text: heading.text,
      displayText: heading.displayText,
      slug,
      containerId: heading.containerId,
      containerEnd: heading.containerEnd,
    }));
  } catch {
    return [];
  }
}

export function resolveSectionAnchor(source: string, anchor: SectionAnchor): SectionResolution {
  try {
    if (typeof source !== "string") return { status: "unresolved" };

    if (anchor.kind === "quote") {
      return resolveViaQuote(source, anchor.quote, anchor.nearOffset);
    }

    const slugged = slugHeadings(findHeadings(source));
    const idx = slugged.findIndex((entry) => entry.slug === anchor.slug);
    if (idx !== -1) {
      const matched = slugged[idx] as { heading: HeadingInfo; slug: string };
      const level = matched.heading.level;
      const container = matched.heading.containerId;
      // A section runs to the next heading of the same or higher level — but
      // only one in the SAME container, and never past the container's own end
      // (issue #161). Two consequences, both narrowing:
      //   * a blockquoted/list-nested heading's section is confined to its
      //     blockquote or list item, so a guest token for it can never serve a
      //     byte from outside that container, and
      //   * a nested heading is NOT a terminator for the top-level section that
      //     contains it, so `## Outer` still spans a blockquote sitting under it.
      // Widening a legacy anchor is impossible here by construction: the
      // terminator candidates for a top-level heading are a SUPERSET of the
      // pre-#161 ones (every legacy ATX heading is still `containerId === 0`),
      // so `end` can only move earlier, never later.
      let end = matched.heading.containerEnd;
      for (let j = idx + 1; j < slugged.length; j++) {
        const next = (slugged[j] as { heading: HeadingInfo; slug: string }).heading;
        if (next.containerId !== container) continue;
        if (next.level <= level) {
          end = Math.min(end, next.start);
          break;
        }
      }
      return { status: "resolved", start: matched.heading.start, end, approximate: false };
    }

    if (anchor.quote) {
      return resolveViaQuote(source, anchor.quote, undefined);
    }

    return { status: "unresolved" };
  } catch {
    return { status: "unresolved" };
  }
}
