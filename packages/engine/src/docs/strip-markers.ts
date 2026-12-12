import { parseMarkers, commentEndAt, findCommentRegions } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/** One removed marker span: `[start, end)` in RAW-content JS-string indices. */
export interface MarkerSpan {
  start: number;
  end: number;
}

/**
 * Expand a parsed envelope to the bytes its reader-facing strip should remove.
 *
 * The legacy span starts at the envelope and consumes one following LF. A
 * marker indented with spaces/tabs on an otherwise empty line also owns that
 * indentation, so remove the whole line. The widening is deliberately narrow:
 * the envelope must open and close on one line, have no trailing bytes before
 * LF/EOF, and have at least one indentation byte. Column-zero and inline
 * envelopes therefore retain their historical spans. CRLF is left in the
 * conservative legacy form rather than treating the CR as ignorable trivia.
 */
export function ownLineSpan(content: string, start: number, close: number): MarkerSpan {
  const legacyEnd = content[close] === "\n" ? close + 1 : close;
  if (content[close] !== "\n" && close !== content.length) {
    return { start, end: legacyEnd };
  }
  const lineStart = content.lastIndexOf("\n", start - 1) + 1;
  const indent = content.slice(lineStart, start);
  if (indent.length === 0 || !/^[ \t]+$/u.test(indent)) {
    return { start, end: legacyEnd };
  }
  const envelope = content.slice(start, close);
  if (envelope.includes("\n") || envelope.includes("\r")) {
    return { start, end: legacyEnd };
  }
  return { start: lineStart, end: legacyEnd };
}

/**
 * One span per parsed annotation, before touching/overlapping spans are
 * unioned. Renderers need this form so Markdown can prove that each envelope
 * is hidden before an own-line widening is allowed to consume indentation or
 * a newline shared with the next span.
 */
export function individualMarkerSpans(
  content: string,
  include: (annotation: Annotation) => boolean = () => true,
  /**
   * For a strip whose output is parsed as markdown again (a render, an
   * export): leave the `-->` of a marker that closes an earlier comment. See
   * {@link foreignCommentCloses}. Never set for `contentHash`.
   */
  keepForeignCloses = false
): MarkerSpan[] {
  const parsed = parseMarkers(content);
  const foreign = keepForeignCloses ? foreignCommentCloses(content, parsed.annotations) : null;
  const spans: MarkerSpan[] = [];
  for (const a of parsed.annotations) {
    if (!include(a)) continue;
    const start = a.spliceByteOffset;
    const end = commentEndAt(content, start);
    if (end === -1) continue; // unreachable for parser-supplied offsets; defensive
    if (foreign !== null && foreign.has(start)) {
      spans.push({ start, end: end - 3 });
      continue;
    }
    spans.push(ownLineSpan(content, start, end));
  }
  spans.sort((x, y) => x.start - y.start);
  return spans;
}

/**
 * The markers whose `-->` also closes a comment MARKDOWN opened earlier
 * (#1490), by start offset.
 *
 * The marker scan treats a non-marker `<!--` ahead of a marker as literal
 * text. Markdown agrees when that `<!--` sits in a code span. When it starts a
 * line or sits in running prose it does not: there it opens an html node that
 * runs to the marker's `-->`. Removing the whole marker from such a document
 * leaves that `<!--` unclosed, and the re-parsed text loses everything after
 * it. Keeping the three closing bytes leaves what markdown hides hidden and
 * what it shows shown.
 *
 * `contentHash` never uses this: the kept `-->` would move when a second
 * marker landed between the two, and a marker-only write must not move the
 * hash. The markdown parse runs only when a non-marker `<!--` precedes a
 * marker at all.
 */
export function foreignCommentCloses(content: string, annotations: readonly Annotation[]): Set<number> {
  const closes = new Set<number>();
  let previousEnd = 0;
  let html: MarkerSpan[] | null = null;
  for (const a of annotations) {
    const start = a.spliceByteOffset;
    const end = commentEndAt(content, start);
    if (end === -1) continue;
    const stray = content.indexOf("<!--", previousEnd);
    previousEnd = end;
    if (stray === -1 || stray >= start) continue;
    html ??= htmlNodeRanges(content);
    const node = html.find((range) => range.start < start && start < range.end);
    if (node === undefined || !content.startsWith("<!--", node.start)) continue;
    // Still open at the marker: its own `-->` has not come yet.
    if (content.indexOf("-->", node.start + 4) < start) continue;
    closes.add(start);
  }
  return closes;
}

/**
 * THE strip rule — the one place a marker span is removed from prose.
 *
 * For each annotation `parseMarkers` returns, the legacy span is
 * [spliceByteOffset, commentEndAt) plus the single trailing "\n" that
 * terminates it if present (a marker at EOF may have none). An indented,
 * single-line envelope alone on its line widens to include the indentation;
 * see {@link ownLineSpan}. Spans come from the parser itself, so a marker the
 * parser sees and a span this function reports can never disagree. Degraded
 * (unparseable) marker-shaped spans are left in prose by the parser and
 * therefore survive the strip.
 *
 * Returned sorted by `start` and non-overlapping (parser-supplied spans never
 * overlap; a hypothetical overlap is merged into its union rather than
 * corrupting offsets — the same posture `stripMarkers`' cursor had).
 *
 * `stripMarkers` and `stripMarkersWithMap` BOTH consume this, so the text one
 * removes and the offsets the other maps can never drift apart.
 *
 * `include` narrows the strip to a SUBSET of the parsed markers (issue #437:
 * the guest surface withholds only the marker types it does not render). The
 * span rule for each included marker is unchanged — a subset of these spans is
 * still ascending and non-overlapping, so it feeds `stripSpansWithMap` as is.
 */
export function markerSpans(
  content: string,
  include: (annotation: Annotation) => boolean = () => true
): MarkerSpan[] {
  const raw = individualMarkerSpans(content, include);
  // Union-merge, so callers can assume disjoint ascending spans.
  const spans: MarkerSpan[] = [];
  for (const s of raw) {
    const last = spans[spans.length - 1];
    if (last !== undefined && s.start <= last.end) {
      if (s.end > last.end) last.end = s.end;
      continue;
    }
    spans.push({ start: s.start, end: s.end });
  }
  return spans;
}

/**
 * Remove every marker span from `content`.
 *
 * Both `contentHash` (approval pinning/staleness) and document export feed
 * from here. Two implementations of the strip rule would drift — never write
 * another one; see {@link markerSpans}.
 */
export function stripMarkers(content: string): string {
  // Single forward pass: collect the gaps between spans and join once.
  // The per-span `slice + slice` splice this replaces reallocated the whole
  // string per marker — O(markers × content), which the guest asset
  // allow-list (issue #73) pays per unauthenticated request.
  const spans = markerSpans(content);
  const gaps: string[] = [];
  let cursor = 0;
  for (const s of spans) {
    if (s.start > cursor) gaps.push(content.slice(cursor, s.start));
    cursor = Math.max(cursor, s.end);
  }
  gaps.push(content.slice(cursor));
  return gaps.join("");
}

/**
 * {@link stripMarkers} for text that is parsed as markdown again (document
 * export): identical except that a marker closing an earlier markdown comment
 * leaves its `-->` behind ({@link foreignCommentCloses}). Not for hashing.
 */
export function stripMarkersForReparse(content: string): string {
  const gaps: string[] = [];
  let cursor = 0;
  for (const s of individualMarkerSpans(content, () => true, true)) {
    if (s.start > cursor) gaps.push(content.slice(cursor, s.start));
    cursor = Math.max(cursor, s.end);
  }
  gaps.push(content.slice(cursor));
  return gaps.join("");
}

/**
 * Remove COMPLETE `<!-- … -->` envelopes from a string that is a DISPLAY
 * FRAGMENT, not a document.
 *
 * The parser-driven rule above is the authority everywhere a document is in
 * hand. This is the one thing it cannot do: an anchor quote is a slice cut at
 * arbitrary offsets, so there is nothing to parse. Not "nothing worth parsing"
 * — parsing the FRAGMENT would give the fragment's structure, not the
 * document's, and a quote cut out of the middle of a fenced example re-parses
 * as ordinary prose, so the html-node evidence {@link stripMarkerBytesInWindow}
 * relies on is simply unavailable here. Byte-shaped by necessity, therefore,
 * and DISPLAY-ONLY: it must never produce bytes that get stored, hashed, or
 * re-anchored against. Each envelope becomes a space so the words either side
 * do not fuse (callers collapse whitespace afterwards). Its over-removal is
 * bounded by the non-greedy match on a short quote slice; a stored anchor's
 * endpoints are rendered-text positions and never land inside an envelope.
 *
 * A HALF envelope — a `-->` with no open, or a `<!--` with no close — is
 * deliberately LEFT ALONE. "Drop everything before the first `-->`" looks right
 * until prose contains one, and it does: `the pipeline goes source --> parse
 * --> render` is ordinary writing, and a rule that fires on the arrow silently
 * throws away the words in front of it — for a search snippet, including the
 * match the row exists to show. A caller that still holds the WHOLE document
 * can decide precisely instead, with {@link stripMarkerBytesInWindow}. A caller
 * that does not (an anchor quote) does not need to: a stored anchor's endpoints
 * are rendered-text positions and never land inside an envelope.
 *
 * Lives here rather than beside either caller so `packages/engine/src/docs/
 * search.ts` (⌘K snippets) and `apps/web/src/workspaces/anchor-display.ts`
 * (every human-facing anchor quote) share one notion of a marker byte — issue
 * #208 parts C and D.
 */
export function stripMarkerBytesForDisplay(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/gu, " ");
}

export interface RenderedMarkdownPrefix {
  /** First raw JS-string offset after an optional leading Unicode BOM. */
  bomEnd: number;
  /** Raw offset just after the first closing frontmatter fence, when present. */
  frontmatterEnd?: number;
  /** Raw offset where the renderer-facing Markdown parse begins. */
  contentStart: number;
}

/**
 * Find the renderer-owned prefix without asking a regex to backtrack to a
 * later `---` line. `remark-frontmatter` accepts an empty block, so the first
 * line after the opener may itself be the closer.
 */
function firstFrontmatterEnd(content: string, start: number): number | undefined {
  const openingLf = content.indexOf("\n", start);
  if (openingLf === -1) return undefined;
  const opening = content.slice(start, openingLf);
  if (opening !== "---" && opening !== "---\r") return undefined;

  let lineStart = openingLf + 1;
  while (lineStart <= content.length) {
    const nextLf = content.indexOf("\n", lineStart);
    const lineEnd = nextLf === -1 ? content.length : nextLf;
    let line = content.slice(lineStart, lineEnd);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line === "---") return lineStart + 3;
    if (nextLf === -1) return undefined;
    lineStart = nextLf + 1;
  }
  return undefined;
}

/**
 * Prefix excluded by both Markdown render surfaces: an optional Unicode BOM,
 * then optional leading YAML frontmatter. Offsets are always in RAW content.
 *
 * `mdast-util-from-markdown` consumes a BOM internally without including it
 * in node offsets. Removing it ourselves and shifting once keeps every parser
 * consumer (`rootBlockSpans`, `listItemSpans`, `htmlNodeRanges`) in the raw
 * coordinate system. Frontmatter is likewise excluded because these helpers
 * use GFM without the renderer's `remark-frontmatter` extension.
 */
export function renderedMarkdownPrefix(content: string): RenderedMarkdownPrefix {
  const bomEnd = content.charCodeAt(0) === 0xfeff ? 1 : 0;
  const frontmatterEnd = content.startsWith("---", bomEnd)
    ? firstFrontmatterEnd(content, bomEnd)
    : undefined;
  return {
    bomEnd,
    ...(frontmatterEnd !== undefined ? { frontmatterEnd } : {}),
    contentStart: frontmatterEnd ?? bomEnd,
  };
}

/**
 * `content` parsed the way both render surfaces see it — leading BOM and
 * frontmatter excluded — plus the `shift` that returns node offsets to RAW
 * content space.
 */
function parseRendered(content: string): { tree: ReturnType<typeof fromMarkdown>; shift: number } {
  const shift = renderedMarkdownPrefix(content).contentStart;
  const tree = fromMarkdown(content.slice(shift), {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  return { tree, shift };
}

/** One top-level markdown block: its mdast node type and `[start, end)` in RAW content. */
export interface RootBlockSpan extends MarkerSpan {
  type: string;
}

/**
 * The document's TOP-LEVEL blocks (the root's direct children), in order, with
 * RAW-content offsets — the same parse {@link htmlNodeRanges} runs.
 *
 * Issue #465: the marker splice path needs to know when a line start sits
 * INSIDE a list (between two of its items), because an own-line marker there
 * ends the list and a renderer starts a second one. "Never approximate the
 * parser" — this is the parser's answer, not a line-shape guess. `end` is the
 * node's own end offset, i.e. the end of its last line's content, before that
 * line's newline.
 */
export function rootBlockSpans(content: string): RootBlockSpan[] {
  const { tree, shift } = parseRendered(content);
  const out: RootBlockSpan[] = [];
  for (const node of tree.children) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (typeof start !== "number" || typeof end !== "number") continue;
    out.push({ type: node.type, start: start + shift, end: end + shift });
  }
  return out;
}

/**
 * Every `listItem` node at any depth (nested lists and lists inside a
 * blockquote included), in document order, with RAW-content offsets — the
 * same parse {@link rootBlockSpans} runs. `end` is mdast's, which can include
 * trailing spaces on the item's last line; callers comparing against a
 * whitespace-trimmed slice trim it themselves.
 *
 * Issue #465: the marker splice path walks a marker out of a list only when
 * its quote is a WHOLE item (the block-comment shape `anchorFromBlockRange`
 * sends), and "whole item" is the parser's answer, not a line-shape guess.
 */
export function listItemSpans(content: string): MarkerSpan[] {
  const { tree, shift } = parseRendered(content);
  const out: MarkerSpan[] = [];
  const walk = (node: { type: string; position?: { start: { offset?: number }; end: { offset?: number } }; children?: unknown[] }): void => {
    if (node.type === "listItem") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (typeof start === "number" && typeof end === "number") out.push({ start: start + shift, end: end + shift });
    }
    for (const child of node.children ?? []) walk(child as Parameters<typeof walk>[0]);
  };
  walk(tree);
  return out;
}

/**
 * Byte ranges of every `html` node markdown parses out of `content`, ascending
 * and non-overlapping — i.e. exactly the bytes a renderer's `skipHtml` drops.
 *
 * This is the evidence behind "is this byte a marker byte, or is it prose?".
 * Bytes inside a fenced block or an inline code span are `code`/`inlineCode`,
 * never `html`, so an envelope shown as an EXAMPLE is not in this list.
 *
 * The leading frontmatter block is excluded from the parse and therefore
 * reports no ranges of its own: it is not rendered on either surface, and no
 * DraftMesh marker lives there (0 of the project's own 190 documents put a
 * comment in frontmatter). A comment inside frontmatter is consequently left
 * in a search snippet, where the surrounding raw frontmatter text is shown
 * anyway — deliberate, not an oversight.
 */
export function htmlNodeRanges(content: string): MarkerSpan[] {
  const { tree, shift } = parseRendered(content);

  const ranges: MarkerSpan[] = [];
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    const n = node as {
      type?: string;
      position?: { start?: { offset?: number }; end?: { offset?: number } };
      children?: unknown[];
    };
    if (n.type === "html") {
      const start = n.position?.start?.offset;
      const end = n.position?.end?.offset;
      if (typeof start === "number" && typeof end === "number" && end > start) {
        ranges.push({ start: start + shift, end: end + shift });
      }
    }
    if (Array.isArray(n.children)) for (const child of n.children) walk(child);
  };
  walk(tree);
  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

/**
 * Pairwise intersection of two ascending, non-overlapping span lists.
 *
 * Both inputs ascending and non-overlapping ⇒ the output is too, which is what
 * {@link stripSpansWithMap} requires of its `spans`.
 */
export function intersectSpans(
  a: readonly MarkerSpan[],
  b: readonly MarkerSpan[]
): MarkerSpan[] {
  const out: MarkerSpan[] = [];
  if (a.length === 0 || b.length === 0) return out;
  let j = 0;
  for (const s of a) {
    while (j < b.length && (b[j] as MarkerSpan).end <= s.start) j += 1;
    for (let i = j; i < b.length; i += 1) {
      const r = b[i] as MarkerSpan;
      if (r.start >= s.end) break;
      const start = Math.max(s.start, r.start);
      const end = Math.min(s.end, r.end);
      if (start < end) out.push({ start, end });
    }
  }
  return out;
}

/**
 * The html-comment spans that are genuinely HIDDEN in the rendered document —
 * comment regions intersected with the bytes markdown parsed as html.
 *
 * ONE notion of a marker byte, shared with the render path: `apps/web/src/ui/
 * markdown-strip.ts` intersects the same {@link htmlNodeRanges} with
 * {@link markerSpans}. Both narrowings exist for the same reason, and it is
 * not a nicety on either side:
 *
 *   1. `parseMarkers`/`findCommentRegions` both treat ANY html comment as one,
 *      including a complete envelope quoted as an EXAMPLE inside a fenced code
 *      block — which markdown renders as visible text, so a result row must
 *      show it.
 *   2. `findCommentRegions` pairs a `<!--` with the NEXT `-->` ANYWHERE later
 *      in the document. A `<!--` typed as prose or inside an inline code span
 *      therefore opens a false region running across arbitrary prose to some
 *      unrelated close. On `acceptance/acceptance_comments.md` that false
 *      region is ~196 bytes of real procedure text, and blanking it took the
 *      ⌘K match itself with it.
 *
 * Intersecting repairs (2) rather than merely narrowing it: in the false region
 * `[proseOpen, realEnvelopeEnd]` the only html node is the real envelope, so
 * the envelope is still removed and every prose byte in front of it survives.
 */
function hiddenCommentSpans(content: string, regions: readonly MarkerSpan[]): MarkerSpan[] {
  return intersectSpans(regions, htmlNodeRanges(content));
}

/**
 * `content.slice(start, end)` with every byte belonging to a HIDDEN html
 * comment removed — including the half of an envelope the window CLIPPED,
 * which is decided from the whole document rather than guessed from the
 * fragment.
 *
 * The precise form of {@link stripMarkerBytesForDisplay}, for the one caller
 * that has the document in hand (`buildSnippet`). Because the evidence is
 * gathered over the full content, a literal `-->` or `<!--` that is merely
 * prose is not a marker byte and survives untouched — see
 * {@link hiddenCommentSpans} for why "inside a comment region" alone is not
 * that evidence.
 *
 * The markdown parse it needs is skipped entirely when no comment region even
 * overlaps the window, which is the common case for a search hit.
 */
export function stripMarkerBytesInWindow(content: string, start: number, end: number): string {
  const lo = Math.max(0, Math.min(start, content.length));
  const hi = Math.max(lo, Math.min(end, content.length));

  const candidates = findCommentRegions(content).filter((r) => r.end > lo && r.start < hi);
  if (candidates.length === 0) return content.slice(lo, hi);

  const out: string[] = [];
  let cursor = lo;
  for (const region of hiddenCommentSpans(content, candidates)) {
    if (region.end <= lo) continue;
    if (region.start >= hi) break;
    const from = Math.max(region.start, cursor);
    const to = Math.min(region.end, hi);
    if (from > cursor) out.push(content.slice(cursor, from));
    if (to > from) out.push(" ");
    cursor = Math.max(cursor, to);
  }
  out.push(content.slice(cursor, hi));
  return out.join("");
}

/**
 * Marker-free text plus a mapping back to RAW content offsets.
 *
 * Issue #208 part A: a `<!--` at the start of a line (or immediately after a
 * list-item prefix) opens a CommonMark **HTML block** that runs to the end of
 * the line containing `-->`, so a renderer that drops html nodes (`skipHtml`)
 * drops the PROSE on that line with it. The only fix that keeps prose is to
 * remove the marker bytes BEFORE markdown ever parses them — which then makes
 * every parsed offset a stripped-text offset. These two mappers put those
 * offsets back into raw-document space so `data-sourcepos`, marker anchoring
 * and selection→anchor resolution keep speaking one coordinate system.
 *
 * START vs END is not a nicety. For raw `foo<!--m-->bar` → stripped `foobar`,
 * stripped offset 3 is BOTH the end of "foo" (raw 3) and the start of "bar"
 * (raw 11). A single mapper has to pick one and is wrong for the other; a wide
 * END is what puts marker bytes into a block-comment's stored quote.
 */
export interface StrippedMarkerMap {
  /** `content` with every marker span removed. */
  text: string;
  /**
   * Map a stripped-text offset used as a RANGE START back to raw content.
   * Spans removed at or before this point are re-added, so a position that
   * sits exactly where a marker was removed lands AFTER the marker.
   */
  toSourceStart: (offset: number) => number;
  /**
   * Map a stripped-text offset used as a RANGE END back to raw content.
   * Only spans removed strictly before this point are re-added, so a position
   * that sits exactly where a marker was removed lands BEFORE the marker —
   * an end never swallows the marker bytes that follow it.
   */
  toSourceEnd: (offset: number) => number;
}

export function stripMarkersWithMap(content: string): StrippedMarkerMap {
  return stripSpansWithMap(content, markerSpans(content));
}

/**
 * The same mapper over an EXPLICIT span list rather than {@link markerSpans}.
 *
 * The render path (issue #208) removes a strict SUBSET of the marker spans —
 * only the bytes markdown would have parsed as html — because over-removal,
 * which is harmless in a hash or an export, is content loss on screen. It
 * computes that subset (`apps/web/src/ui/markdown-strip.ts`) and hands it here
 * so the text/offset bookkeeping stays in this one module rather than being
 * re-derived beside the renderer.
 *
 * `spans` MUST be ascending and non-overlapping — what {@link markerSpans}
 * guarantees and what a subset of it inherits.
 */
export function stripSpansWithMap(content: string, spans: readonly MarkerSpan[]): StrippedMarkerMap {
  const gaps: string[] = [];
  let cursor = 0;
  for (const s of spans) {
    if (s.start > cursor) gaps.push(content.slice(cursor, s.start));
    cursor = Math.max(cursor, s.end);
  }
  gaps.push(content.slice(cursor));
  const text = gaps.join("");

  // For each span, the offset IN STRIPPED TEXT at which it was removed, and
  // the running total of bytes removed up to and including it. Both ascending,
  // so a linear scan (there are a handful of markers per document) suffices.
  const at: number[] = [];
  const removedThrough: number[] = [];
  let removed = 0;
  for (const s of spans) {
    at.push(s.start - removed);
    removed += s.end - s.start;
    removedThrough.push(removed);
  }

  function shift(offset: number, inclusive: boolean): number {
    const clamped = Math.max(0, Math.min(offset, text.length));
    let acc = 0;
    for (let i = 0; i < at.length; i += 1) {
      const site = at[i] as number;
      if (inclusive ? site <= clamped : site < clamped) acc = removedThrough[i] as number;
      else break;
    }
    return clamped + acc;
  }

  return {
    text,
    toSourceStart: (offset) => shift(offset, true),
    toSourceEnd: (offset) => shift(offset, false),
  };
}
