import {
  parseMarkers,
  findCommentRegions,
  resolveAnchor,
  isAmbiguousTableQuote,
  type Annotation,
  type CommentRegion,
  type TableSpan,
  type SuggestionOp,
  type SuggestionPayload,
} from "@draftmesh/contracts";
import { fromMarkdown, type CompileContext, type Extension as MdastExtension, type Token } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { Node as MdastNode, Parent as MdastParent } from "mdast";
import { stripInlineMarkdown, tableCellDisplayText } from "../../workspaces/anchor-display";
import { renderStrippedSpans, stripMarkersForRender } from "../../ui/markdown-strip";
import { tableSuggestionView } from "../../ui/suggestion-table";
import { replaceChangedCore } from "../../ui/suggestion-diff";

/** One `type:"suggestion"` marker, resolved against the CURRENT doc bytes to
 *  the [from, to) span its `anchor` occupies right now — i.e. exactly where
 *  the daemon's own accept would land (see `resolveAnchor`'s doc comment).
 *  Mechanics: both sides resolve with `nearOffset` set to the marker's OWN
 *  position (`a.spliceByteOffset` here in `suggestionsForDoc`;
 *  `target.spliceByteOffset` in the daemon's `decideSuggestion`), so when the
 *  anchor quote occurs more than once they pick the SAME marker-proximal
 *  occurrence. The daemon resolves `nearOffset` against marker-STRIPPED
 *  content while this resolves against the SOURCE with markers still present
 *  — that difference never changes which occurrence wins, for two reasons
 *  together, not one: (a) marker comment regions are excluded from matching
 *  on both sides, so a marker can't itself contain a spurious match for its
 *  own anchor quote; and (b) `pickNearestOccurrence` always prefers a
 *  PRECEDING occurrence when one exists, and a preceding occurrence sits
 *  entirely before the marker's own start — so its absolute position is
 *  byte-for-byte identical whether or not the marker's bytes are physically
 *  present in the string being searched (nothing before the marker's start
 *  ever shifts). (a) alone only rules out a spurious extra match; it's (b)
 *  that rules out a shift in TRAILING content flipping which occurrence
 *  counts as "nearest".
 *  Display-only: nothing here ever touches doc bytes. */
export interface BlockSuggestion {
  id: string;
  op: SuggestionOp;
  anchorText: string; // the exact quote
  replacement: string; // "" for delete
  // offsets of the anchor occurrence in the FULL doc source:
  anchorFrom: number;
  anchorTo: number;
  /** Set when the anchor is a table's row line(s), which never occurs in the
   *  rendered text: the cells to light instead (see {@link TableRowPaint}). */
  tableRow?: TableRowPaint;
  /** Set on a replace whose quote and replacement share a prefix or suffix (see {@link ChangedCore}). */
  changed?: ChangedCore;
}

/**
 * Issue #1532: how much of a replace's quote and replacement is shared, in
 * JS-string units from each end (`replaceChangedCore`). The decoration strikes
 * only `anchorText.slice(prefix, anchorText.length - suffix)` and inserts only
 * `replacement.slice(prefix, replacement.length - suffix)` at the same point,
 * so a quote #1511 widened shows the edit, not the words grown around it. The
 * occurrence is still resolved by the whole quote; the anchor, the payload
 * and what Accept splices are untouched.
 */
export interface ChangedCore {
  prefix: number;
  suffix: number;
}

/**
 * #1172 Unit 3 (spec D6, "Decorations"): how to paint a suggestion anchored to
 * a table's row line, or a run of row lines (the D3 widening for a repeated
 * value). The rendered table shows each cell's text, never the pipes, so the
 * quote matches nothing there; the change is painted on the cells it touches
 * instead, from the same view the card draws (`tableSuggestionView`). A cell
 * anchor needs none of this: its quote is the cell's own text.
 *
 * A changed row strikes its changed cells; a removed row strikes every cell.
 * An added row (#1172 Unit 6, spec D6 "whole added or removed rows") has no
 * cells in the document, so it is drawn as a NEW display-only row
 * (`tr.dm-suggest-added-row`) holding each cell's text in an `<ins>`, at the
 * body index it takes after Accept. It strikes nothing and claims no text.
 */
export interface TableRowPaint {
  /**
   * 0-based index of the row among the rendered table's body rows (`tbody > tr`).
   * For an added row: the index it takes, so it goes before the row now there
   * (after the last row when it equals the body-row count).
   */
  bodyRow: number;
  /** The columns to strike, with the text each reads after Accept; `added` is null for a removed row. Empty for an added row. */
  cells: Array<{ column: number; added: string | null }>;
  /** Set only for an added row: each column's display text, in column order. */
  addedRow?: string[];
}

/** An unescaped `|` or a line break: a quote that is not one cell's text. */
const ROW_LINE_QUOTE_RE = /(?:^|[^\\])(?:\\\\)*\||\n/;

/** True for a quote that can only be a table's row line(s) when it sits in a table — never one cell's text. */
export function isRowLineQuote(quote: string): boolean {
  return ROW_LINE_QUOTE_RE.test(quote);
}

function tableRowPaintFor(
  source: string,
  marker: Annotation,
  regions: readonly CommentRegion[],
  tableCache: Map<number, TableSpan | null>
): TableRowPaint | undefined {
  const view = tableSuggestionView(source, marker, { regions, tableCache });
  if (view === null) return undefined;
  if (view.kind === "add") return { bodyRow: view.row, cells: [], addedRow: (view.added ?? []).map(tableCellDisplayText) };
  const added = view.added;
  return {
    bodyRow: view.row,
    cells: view.changed.map((column) => ({
      column,
      added: added === null ? null : tableCellDisplayText(added[column] ?? ""),
    })),
  };
}

/**
 * Parse `source` for `type:"suggestion"` annotations and resolve each one's
 * `anchor` to its current [from, to) span in the doc.
 *
 * `minSurvivingFraction: 1` is deliberate: it forces `resolveAnchor` to only
 * ever bind on a FULL, verbatim match of the quote (a fractional survivor
 * can't reach 100% of its own length), so a suggestion whose anchored prose
 * was edited away is treated as orphaned here rather than fuzzily re-anchored
 * — inline rendering only ever shows an exact strike-through of what's really
 * there. Orphaned suggestions are skipped (no inline span); the margin card
 * still surfaces them (a separate task).
 *
 * `nearOffset: a.spliceByteOffset` disambiguates duplicate occurrences of the
 * anchor quote by proximity to the marker's own position — the same tie-break
 * the daemon's `decideSuggestion` applies when accepting, so the span shown
 * here is the one accept would actually edit (see `BlockSuggestion`'s doc
 * comment).
 */
export function suggestionsForDoc(source: string): BlockSuggestion[] {
  const { annotations } = parseMarkers(source);
  const regions = findCommentRegions(source);
  const tableCache = new Map<number, TableSpan | null>();
  const result: BlockSuggestion[] = [];
  for (const a of annotations) {
    if (a.type !== "suggestion") continue;
    const anchorText = a.anchor;
    if (anchorText === undefined || anchorText === "") continue;
    const resolved = resolveAnchor(source, anchorText, regions, {
      minSurvivingFraction: 1,
      nearOffset: a.spliceByteOffset,
    });
    if (resolved.orphaned || resolved.offset === null) continue;
    // #1172: the daemon stamps a quote repeated in the table this marker
    // follows `orphaned` and Accept refuses it, so painting the last copy
    // would strike through text the suggestion may not be about.
    if (isAmbiguousTableQuote(source, anchorText, a.spliceByteOffset, regions, tableCache)) continue;
    const payload = a.payload as SuggestionPayload;
    const tableRow = isRowLineQuote(anchorText) ? tableRowPaintFor(source, a, regions, tableCache) : undefined;
    const replacement = payload.op === "delete" ? "" : payload.replacement ?? "";
    // A table row is painted per cell from its own view, never by the quote's text.
    const changed = tableRow === undefined ? changedCoreOf(payload.op, anchorText, replacement) : undefined;
    result.push({
      id: a.id,
      op: payload.op,
      anchorText,
      replacement,
      anchorFrom: resolved.offset - anchorText.length,
      anchorTo: resolved.offset,
      ...(tableRow !== undefined ? { tableRow } : {}),
      ...(changed !== undefined ? { changed } : {}),
    });
  }
  return result;
}

/** The changed core of a replace (#1532), or undefined when the whole quote is the change. */
function changedCoreOf(op: SuggestionOp, anchorText: string, replacement: string): ChangedCore | undefined {
  if (op !== "replace") return undefined;
  const core = replaceChangedCore(anchorText, replacement);
  return core.prefix + core.suffix > 0 ? core : undefined;
}

/**
 * Moved to `workspaces/anchor-display.ts` (issue #208) so the human-facing
 * anchor projection and this decoration fallback share one implementation.
 * Re-exported here so every existing importer — and the doc comment they were
 * pointed at — keeps working unchanged; the full rationale lives with the
 * definition.
 */
export { stripInlineMarkdown };

/** The subset of a `BlockSuggestion` that `applySuggestionSpans` needs — the
 *  shape an island painter passes down for the suggestions anchored inside
 *  its own block range. */
export interface SuggestionSpanItem {
  id: string;
  op: SuggestionOp;
  anchorText: string;
  replacement: string;
  /** 0-based: how many occurrences of `anchorText` START strictly before
   *  this suggestion's own `anchorFrom`, counted within the block's SOURCE
   *  slice (see `occurrenceIndexIn`). Lets `findSpan` pick the SAME
   *  occurrence in the rendered DOM that `anchorFrom`/`anchorTo` point to in
   *  the source, when `anchorText` repeats more than once within one block. */
  occurrenceIndex: number;
  /** Paint these table cells instead of matching `anchorText` (see {@link TableRowPaint}). */
  tableRow?: TableRowPaint;
  /** #1532: strike and insert only the replace's changed core (see {@link ChangedCore}). */
  changed?: ChangedCore;
}

/**
 * Count occurrences of a suggestion's anchor that START strictly before
 * `before` (its own `anchorFrom`, a raw source offset) — the 0-based index
 * the DOM side (`findSpan`) uses to pick the SAME occurrence in the rendered
 * text when the anchor repeats within one block. Walks via a plain `indexOf`
 * loop that steps only 1 past each match start (not past the match's full
 * length), so occurrences of the anchor that overlap ITSELF (e.g. `"aa"`
 * against `"aaa"`, which matches at both index 0 and index 1) are all
 * counted individually. This exact stepping rule must stay in sync with how
 * `findSpan` walks matches in the rendered DOM text below — otherwise an
 * index computed here could land on a different occurrence than the one
 * `findSpan` selects, even though both count "occurrences of the same
 * string."
 *
 * The count runs over a PROJECTION of the source (`projectSource`): the bytes
 * the renderer never shows as text are removed — marker envelopes the
 * renderer strips, every `html` node (`skipHtml`), link-reference
 * definitions, and, for each inline image or link the PARSER recognises,
 * everything but its label: the `![` / `[`, the `]`, and the whole
 * `(destination "title")`. What remains is close to the rendered text: an
 * image's alt sits where the DOM has it (issue #231 — the DOM side gives an
 * `<img>` its ALT text, see `TextUnit`), a marker comment or an image URL
 * that happens to repeat the anchor word (`![chart](chart.png)`) no longer
 * counts (it would over-count relative to the DOM and, via
 * `nthOccurrenceOrFirst`'s fall-back-to-first, land the strike on the
 * picture instead of the prose), and text on either side of a removed span
 * runs together the way the DOM has it.
 *
 * Which needle is counted: the raw `target` if the projection still contains
 * it verbatim at the anchor's own position, otherwise `stripInlineMarkdown(
 * target)`. An anchor that spans an image (`see ![chart](x.png) here`) exists
 * in the projection only as its stripped form (`see chart here`), which is
 * also the form `findSpan` falls back to on a raw miss — so for that class
 * the index counted here is the one the retry needs (before #231 the retry
 * always took occurrence 0, so of two identical images the FIRST was struck
 * whichever one the marker sat on). Inline emphasis delimiters are NOT
 * removed from the projection, so a `**`-bearing anchor is still counted in
 * its raw form while the rendered text lacks the `**`: its index is a lower
 * bound on the rendered occurrence the marker sits on (every raw occurrence
 * before it is a stripped occurrence before it), never an over-count — the
 * retry now uses it instead of 0, which is at least as close as before and
 * often exactly right, but not guaranteed. Closing that gap means projecting
 * delimiters away too; deliberately not done here.
 *
 * What is (and is not) an image, link, html or code is decided by the same
 * CommonMark + GFM parse the renderer performs, and each label's byte range
 * comes from the parse too (`LABEL_RANGES`) — a regex approximation, then a
 * hand-rolled bracket scanner, then a per-image re-parse were each tried
 * first and disagreed with the parser (balanced parens in a URL, a
 * destination containing a space, indented code, escaped brackets, a code
 * span containing `]` inside a label, a link inside an image description),
 * each a wrong strike. Whatever the parser leaves as literal text stays in
 * the count, because the DOM shows it; a bracketed node whose label range
 * the parse did not report (not expected) is left whole.
 *
 * Autodetected references (issue #883, `remark-dm-references.ts`) are the
 * same shape as a GFM autolink literal: the render surfaces wrap a prose run
 * (`notes.md`, `owner/repo#12`) in a `<span data-dm-docref>` or an
 * `<a data-dm-autolink>` whose text IS its source bytes, with no syntax
 * characters. So they stay whole in the projection, exactly like a literal.
 * This parse does not run that plugin (it never needs to: the bytes are
 * plain text to CommonMark), and if a node it emits ever reaches the walk
 * below it is still left whole — a `link` carrying `data.dmRef` has no
 * label range and a `dmDocRef` is not a removed kind.
 *
 * Exported so `pm-suggestion-decor.ts` and the island painter (source side)
 * share one definition with the DOM-side walk they feed — and so the counting rule itself is directly
 * unit-testable.
 */
export function occurrenceIndexIn(source: string, target: string, before: number): number {
  if (target.length === 0) return 0;
  const { text, toProjected } = projectSource(source);
  const beforeP = toProjected(before);
  const needle = text.startsWith(target, beforeP) ? target : stripInlineMarkdown(target);
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  while (from <= text.length) {
    const idx = text.indexOf(needle, from);
    if (idx === -1 || idx >= beforeP) break;
    count++;
    from = idx + 1;
  }
  return count;
}

interface ByteRange {
  start: number;
  end: number;
}

type MdastNodeWithChildren = MdastNode & { children?: MdastNode[] };

/** The label's [start, end) byte range, stashed on each `link` / `image` /
 *  `linkReference` / `imageReference` node by {@link LABEL_RANGES}. */
const LABEL_RANGE = "dmLabelRange";
type LabelledNode = MdastNode & { data?: { [LABEL_RANGE]?: ByteRange } };

/**
 * mdast-util-from-markdown extension that records each label's exact byte
 * range: micromark emits a `labelText` token spanning precisely the bytes
 * between a bracketed construct's `[` and its matching `]` — already having
 * resolved code spans, autolinks, raw html, escapes and (for an image
 * description) nested links inside it — and at that point the node being
 * built is two below the top of the compile stack (the label fragment sits
 * on top; `onexitlabeltext` upstream reads the same slot). GFM autolink
 * literals and `<angle>` autolinks produce no `labelText`, so they carry no
 * range and are left whole (a literal's source IS its visible text; an angle
 * autolink's two brackets stay counted — harmless, as before #231).
 *
 * `enter` rather than `exit`: the merge upstream is `Object.assign`, so an
 * `exit.labelText` here would REPLACE the default handler that sets `label` /
 * `identifier` / `alt`; there is no default `enter.labelText` to displace.
 */
const LABEL_RANGES: MdastExtension = {
  enter: {
    labelText(this: CompileContext, token: Token): undefined {
      const node = this.stack[this.stack.length - 2] as LabelledNode | undefined;
      if (node === undefined) return;
      const start = token.start.offset;
      const end = token.end.offset;
      node.data = { ...(node.data ?? {}), [LABEL_RANGE]: { start, end } };
    },
  },
};

const MDAST_OPTIONS = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown(), LABEL_RANGES] };

/** [start, end) of a node's source, or null when the parser recorded none. */
function nodeRange(node: MdastNode): ByteRange | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start !== undefined && end !== undefined ? { start, end } : null;
}

/**
 * Ranges of `stripped` (the marker-stripped text the renderer parses) that
 * the renderer never shows as text, from a real CommonMark + GFM parse — the
 * same GFM extensions `renderBlockHtml` / `md-to-pm.ts` use (frontmatter is
 * not needed: `computeBlocks` gives a frontmatter fence its own block, and a
 * suggestion can't anchor in text the renderer never shows). Per node kind:
 *
 * - `image`, `link`, `imageReference`, `linkReference`: everything except the
 *   label bytes recorded by `LABEL_RANGES` (a bracket-less `link` — a GFM
 *   autolink literal or `<angle>` autolink — records none and is left whole;
 *   so is any node that unexpectedly carries none). A reference only parses
 *   as one when its definition is in the same text — otherwise it is
 *   literal, exactly as the renderer treats an isolated block — so this
 *   agrees with the DOM by construction. An IMAGE's description is not a
 *   child list in mdast (it is flattened to `alt`), so a description that
 *   itself contains a bracket is parsed on its own as a document (so block
 *   rules apply where in context they would not — which is why `html` and
 *   `definition` nodes are removed only at the top level; a description
 *   keeps such bytes verbatim in its `alt`), with this text's definitions
 *   alongside so a reference inside it still resolves, and only the
 *   link/image ranges found inside it — those ending within the description,
 *   never one spilling into the appended definitions — are removed too: a
 *   link or image nested in a description shows only its label in the
 *   `alt`.
 * - `html`: the whole node. `renderBlockHtml` runs `skipHtml`, and
 *   `md-to-pm.ts` demotes a block holding one to an opaque island with no
 *   projected text, so both surfaces show nothing for it. An HTML *block* can
 *   swallow the prose lines that follow it until a blank line; neither
 *   surface shows those either.
 * - `definition`: the whole node (renders nothing).
 * - `code` / `inlineCode`: nothing — an image or link written inside code is
 *   not a node of that kind at all, so its syntax stays in the count, as the
 *   DOM shows it literally.
 *
 * Inline emphasis delimiters are left alone — see `occurrenceIndexIn`.
 */
function unrenderedRanges(stripped: string): ByteRange[] {
  const out: ByteRange[] = [];
  const root = fromMarkdown(stripped, MDAST_OPTIONS);
  const definitions: string[] = [];
  const collectDefinitions = (node: MdastNodeWithChildren): void => {
    if (node.type === "definition") {
      const r = nodeRange(node);
      if (r !== null) definitions.push(stripped.slice(r.start, r.end));
    }
    for (const child of node.children ?? []) collectDefinitions(child);
  };
  collectDefinitions(root);
  collectUnrendered(root, stripped, 0, definitions.join("\n\n"), out, 0);
  return out;
}

/** Bound on description-in-description nesting, so a pathological label can't
 *  recurse without end. */
const MAX_DESCRIPTION_DEPTH = 4;

/**
 * Walk `root` (parsed from `text`), appending to `out` every unrendered range
 * shifted by `base` (the offset of `text` within the block source) — see
 * `unrenderedRanges` for the per-kind rule. An image's description is
 * re-parsed and walked with its own `base` when it contains a `[`.
 */
function collectUnrendered(
  root: MdastNodeWithChildren,
  text: string,
  base: number,
  definitionText: string,
  out: ByteRange[],
  depth: number
): void {
  const visit = (node: MdastNodeWithChildren): void => {
    const range = nodeRange(node);
    if (range !== null) {
      switch (node.type) {
        case "html":
        case "definition":
          // Only at the top level. Inside an image DESCRIPTION (depth > 0)
          // the renderer keeps these bytes verbatim in the `alt` (`![<b>x</b>
          // [q](u)](p.png)` → alt "<b>x</b> q"), and the standalone parse of a
          // description applies BLOCK rules a description never has in
          // context — `![[r]: /u [q](x)](p.png)` would read as a definition.
          if (depth > 0) break;
          out.push({ start: base + range.start, end: base + range.end });
          return;
        case "link":
        case "linkReference":
        case "image":
        case "imageReference": {
          const label = (node as LabelledNode).data?.[LABEL_RANGE];
          if (label !== undefined && label.start >= range.start && label.end <= range.end) {
            out.push({ start: base + range.start, end: base + label.start });
            out.push({ start: base + label.end, end: base + range.end });
            const isImage = node.type === "image" || node.type === "imageReference";
            const description = text.slice(label.start, label.end);
            if (isImage && depth < MAX_DESCRIPTION_DEPTH && description.includes("[")) {
              const sub = fromMarkdown(
                definitionText.length > 0 ? `${description}\n\n${definitionText}` : description,
                MDAST_OPTIONS
              );
              const inner: ByteRange[] = [];
              collectUnrendered(sub, description, 0, definitionText, inner, depth + 1);
              for (const r of inner) {
                // Ranges from the appended definitions lie past the description.
                if (r.end <= description.length) {
                  out.push({ start: base + label.start + r.start, end: base + label.start + r.end });
                }
              }
            }
          }
          break; // a link's label children are visible — recurse for images / links nested in them
        }
        default:
          break;
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
}

interface Projection {
  /** The projected text: `source` minus every unrendered byte. */
  text: string;
  /** Map a RAW source offset to its position in `text` (an offset inside a
   *  removed span maps to where that span's remaining neighbours meet). */
  toProjected: (rawOffset: number) => number;
}

/** Memo: the island painter calls `occurrenceIndexIn` once PER SUGGESTION
 *  with the same block source (and once per annotated block with a different
 *  one, on every rebuild), and `pm-suggestion-decor.ts` once per suggestion
 *  with the whole document — the projection is identical each time.
 *  Insertion-ordered `Map`, oldest evicted, bounded by entry count (enough
 *  annotated blocks for one sweep of a large document to stay warm) and by
 *  total source bytes (so a handful of whole-document keys can't pin
 *  megabytes of stale versions; a single source over the budget is still
 *  memoised, alone, until the next miss). */
const PROJECTION_MEMO_MAX_ENTRIES = 128;
const PROJECTION_MEMO_MAX_BYTES = 2 * 1024 * 1024;
const projectionMemo = new Map<string, Projection>();
let projectionMemoBytes = 0;

/**
 * `source` projected to (approximately) the text the renderer shows: the
 * marker spans the render path strips (`renderStrippedSpans` — NOT every
 * comment: one inside a code span is rendered, and stays), plus the ranges
 * `unrenderedRanges` finds in the SAME marker-stripped text the renderer
 * parses (`stripMarkersForRender`), mapped back to raw offsets through the
 * renderer's own map, are removed; a prefix-sum over the removed bytes maps
 * raw offsets into the result. See `occurrenceIndexIn` for why. If the parse
 * throws (it is not expected to), only the stripped marker spans are removed
 * — the pre-#231 count.
 */
function projectSource(source: string): Projection {
  const memo = projectionMemo.get(source);
  if (memo !== undefined) return memo;

  let ranges: ByteRange[] = [...renderStrippedSpans(source)];
  try {
    const stripped = stripMarkersForRender(source);
    for (const r of unrenderedRanges(stripped.text)) {
      ranges.push({ start: stripped.toSourceStart(r.start), end: stripped.toSourceEnd(r.end) });
    }
  } catch {
    ranges = [...renderStrippedSpans(source)];
  }
  // Normalise: sort, clamp, merge overlaps.
  ranges.sort((a, b) => a.start - b.start);
  const merged: ByteRange[] = [];
  for (const r of ranges) {
    const start = Math.max(0, r.start);
    const end = Math.min(source.length, r.end);
    if (end <= start) continue;
    const last = merged[merged.length - 1];
    if (last !== undefined && start <= last.end) last.end = Math.max(last.end, end);
    else merged.push({ start, end });
  }
  // Build the projected text and, per removed span, the raw offset it ends
  // at plus the total bytes removed up to and including it.
  let text = "";
  let cursor = 0;
  const cuts: Array<{ rawStart: number; rawEnd: number; removedBefore: number }> = [];
  let removed = 0;
  for (const r of merged) {
    text += source.slice(cursor, r.start);
    cuts.push({ rawStart: r.start, rawEnd: r.end, removedBefore: removed });
    removed += r.end - r.start;
    cursor = r.end;
  }
  text += source.slice(cursor);
  const toProjected = (raw: number): number => {
    let out = raw;
    for (const c of cuts) {
      if (raw >= c.rawEnd) out -= c.rawEnd - c.rawStart;
      else if (raw > c.rawStart) return c.rawStart - c.removedBefore; // inside the span
      else break;
    }
    return out;
  };

  const projection: Projection = { text, toProjected };
  const bytes = source.length + text.length;
  while (
    projectionMemo.size > 0 &&
    (projectionMemo.size >= PROJECTION_MEMO_MAX_ENTRIES || projectionMemoBytes + bytes > PROJECTION_MEMO_MAX_BYTES)
  ) {
    const oldest = projectionMemo.entries().next().value;
    if (oldest === undefined) break;
    projectionMemo.delete(oldest[0]);
    projectionMemoBytes -= oldest[0].length + oldest[1].text.length;
  }
  projectionMemo.set(source, projection);
  projectionMemoBytes += bytes;
  return projection;
}

/**
 * One unit of matchable rendered text under a block's root, in document
 * order: a `Text` node contributes its data; an `<img>` contributes its ALT
 * text (issue #231). Anything else — a marker chip's element, an inline
 * `<code>`'s wrapper, a `<br>` — is not a unit and contributes nothing, as
 * before; the walk still descends through it to the text inside.
 *
 * Why an image gets a width at all: this walk matches a suggestion's
 * `anchorText` against rendered text, and the fallback the caller retries
 * with is `stripInlineMarkdown`, whose rule for an image is `![alt](url)` →
 * `alt`. Before #231 the DOM walk saw a rendered `<img>` as nothing, so an
 * anchor whose window crossed an image never matched here and the
 * suggestion degraded to a bare chip in Viewing — while Editing and type-over
 * Suggesting had already been taught this exact width in #170
 * (`pm/pm-suggestion-decor.ts`, `collectTextBlocks`). Same direction of fix:
 * an anchor's offsets are BYTE offsets into the markdown source, so the
 * source-side projection may not change — this side moves to meet it. The two
 * agree wherever `stripInlineMarkdown` can parse the label at all (a
 * FORMATTED label is fine: the renderer's `alt` is the label's plain text,
 * `![*em*](x.png)` → `em`, and the strip de-punctuates the raw label to the
 * same string). Where it can't — an escaped `]` or a nested `[…]` in the
 * label — the fallback simply also fails to match, which is the pre-#231 bare
 * chip and never a WRONG anchor: a stored anchor is raw source bytes, not
 * derived from either walk.
 *
 * An `<img>` with an EMPTY `alt` is skipped rather than kept as a zero-width
 * unit — it can't take part in a match, and leaving it out keeps `segments`
 * free of empty entries (the PM walk makes the same choice).
 */
type TextUnit =
  | { kind: "text"; node: Text; text: string }
  | { kind: "image"; node: HTMLImageElement; text: string };

/** Every text unit under `root`, in document order. Simplified: this used to
 *  skip nodes already inside an injected `.dm-suggest-del`/`-ins`
 *  span, because the old implementation called this ONCE PER ITEM,
 *  interleaved with mutating the DOM for earlier items — so later items had
 *  to be shielded from matching text/elements earlier items had already
 *  injected. `applySuggestionSpans` now collects units exactly once, before
 *  any item mutates anything, so `root` is always pristine here and no such
 *  span can exist yet — the filter would be permanently dead. */
function collectTextUnits(root: HTMLElement): TextUnit[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode(n: Node): number {
      if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      // Elements: only <img> is a unit. SKIP (never REJECT) everything else so
      // the walk still descends into its children.
      return (n as Element).tagName === "IMG" ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  const units: TextUnit[] = [];
  let n: Node | null = walker.nextNode();
  while (n) {
    if (n.nodeType === Node.TEXT_NODE) {
      const node = n as Text;
      units.push({ kind: "text", node, text: node.data });
    } else {
      const img = n as HTMLImageElement;
      const alt = img.getAttribute("alt") ?? "";
      if (alt.length > 0) units.push({ kind: "image", node: img, text: alt });
    }
    n = walker.nextNode();
  }
  return units;
}

interface TextSegment {
  unit: TextUnit;
  start: number; // offset within unit.text
  end: number; // offset within unit.text
}

/**
 * Return the start index of the (0-based) `occurrenceIndex`th occurrence of
 * `target` in `text`, using the same overlap-permissive walk as
 * `occurrenceIndexIn` (steps 1 past each match start, not past its length).
 * `text` here is rendered DOM text (the concatenation of eligible Text
 * nodes) — marker HTML-comment envelopes never contribute to it at all
 * (`renderBlockHtml` renders with `skipHtml: true`, and comment nodes aren't
 * `Text` nodes to begin with), which is exactly why `occurrenceIndexIn` has
 * to separately exclude comment-region matches on the source side: the two
 * counts only stay in sync if neither one counts marker-envelope text.
 *
 * Fallback: markdown rendering can change how many times `target` appears in
 * the DOM relative to the source it was counted against — e.g. the anchor
 * text also occurs inside markdown syntax that isn't rendered as text, or
 * formatting splits/merges text nodes so a previously-single occurrence
 * disappears. When the DOM has FEWER than `occurrenceIndex + 1` occurrences,
 * this falls back to the FIRST occurrence (index 0) rather than reporting no
 * match — display-only and best-effort: showing the wrong-but-present
 * occurrence beats silently dropping the decoration. Returns -1 only when
 * `target` doesn't occur in `text` at all.
 */
function nthOccurrenceOrFirst(text: string, target: string, occurrenceIndex: number): number {
  const starts: number[] = [];
  let from = 0;
  while (from <= text.length) {
    const idx = text.indexOf(target, from);
    if (idx === -1) break;
    starts.push(idx);
    from = idx + 1;
  }
  if (starts.length === 0) return -1;
  return starts[occurrenceIndex] ?? starts[0]!;
}

/** A resolved match: the per-unit segments the occurrence covers, plus its
 *  [start, end) offsets in the SAME concatenated pristine text `findSpan` was
 *  called with (text-node data and image alt text alike) — used by
 *  `applySuggestionSpans` for collision detection between items — an `insert`
 *  item's zero-length claim sits at `end` (its `<ins>` is then placed from
 *  the last segment, which coincides). When the raw occurrence begins or ends partway through an image's
 *  alt, `start`/`end` are WIDENED to that image's whole alt span (#231): an
 *  image has no interior positions, the apply step strikes the whole element,
 *  and the claim has to say so or two items could each "own" half of one
 *  picture and nest their `<del>`s. */
interface SpanMatch {
  segments: TextSegment[];
  start: number;
  end: number;
}

/** Find the `occurrenceIndex`th contiguous occurrence of `target` across
 *  `units`' text (in order), possibly spanning several units/element
 *  boundaries. Returns the per-unit segments the match covers plus its
 *  [start, end) offsets in the concatenated text, or null if `target`
 *  doesn't occur at all (see `nthOccurrenceOrFirst` for the fallback when it
 *  occurs fewer than `occurrenceIndex + 1` times). */
function findSpan(units: TextUnit[], target: string, occurrenceIndex: number): (SpanMatch & { at: number }) | null {
  if (target.length === 0) return null;
  let big = "";
  for (const unit of units) big += unit.text;
  const idx = nthOccurrenceOrFirst(big, target, occurrenceIndex);
  if (idx === -1) return null;
  const span = spanBetween(units, idx, idx + target.length);
  return span === null ? null : { ...span, at: idx };
}

/** The per-unit segments covering [idx, matchEnd) of the units' concatenated text, widened to a whole image it touches (see SpanMatch). */
function spanBetween(units: TextUnit[], idx: number, matchEnd: number): SpanMatch | null {
  const unitStarts: number[] = [];
  let total = 0;
  for (const unit of units) {
    unitStarts.push(total);
    total += unit.text.length;
  }
  const segments: TextSegment[] = [];
  let start = idx;
  let end = matchEnd;
  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    const unitStart = unitStarts[i]!;
    const unitEnd = unitStart + unit.text.length;
    const segStart = Math.max(idx, unitStart);
    const segEnd = Math.min(matchEnd, unitEnd);
    if (segStart < segEnd) {
      segments.push({ unit, start: segStart - unitStart, end: segEnd - unitStart });
      if (unit.kind === "image") {
        // Widen the claim to the whole picture (see SpanMatch).
        start = Math.min(start, unitStart);
        end = Math.max(end, unitEnd);
      }
    }
  }
  return segments.length > 0 ? { segments, start, end } : null;
}

function makeSpan(tag: "del" | "ins", id: string): HTMLElement {
  const el = document.createElement(tag);
  el.className = tag === "del" ? "dm-suggest-del" : "dm-suggest-ins";
  el.dataset.dmSuggestionId = id;
  return el;
}

/**
 * Inject display-only del/ins spans into `root`'s rendered DOM for each
 * suggestion in `items` — one rendered block's worth. Never touches the
 * document bytes; `root` is a detached-from-the-model rendered HTML tree.
 *
 * Two-phase, resolve-then-apply: (1) collect `root`'s text units (text nodes
 * and `<img>` alt text — see `TextUnit`) and
 * concatenate them into one string exactly ONCE, before any item mutates
 * anything, then resolve every item's target occurrence against that single
 * pristine snapshot; (2) apply the wraps/inserts, in DESCENDING order of
 * range start. Resolving everything up front — rather than re-scanning the
 * DOM after each item, which is what the old implementation did — is what
 * keeps same-anchor `occurrenceIndex` targeting correct no matter how many
 * earlier items already decorated the block: an item's Nth-occurrence lookup
 * always runs against the full, untouched text, never one shrunk or
 * rearranged by an earlier item's injected span.
 *
 * Collision rule (first come, first served, in `items` order): if a later
 * item's claimed range overlaps a range an earlier item already claimed, the
 * later item is skipped outright — it renders nothing at all, rather than
 * being shifted to a different occurrence. This includes the
 * `occurrenceIndex` fallback path (see `nthOccurrenceOrFirst`): if the
 * fallback-to-first-occurrence range is already claimed, the item is still
 * skipped, not retried against another occurrence. An `insert` item claims
 * only the zero-length POINT right after its anchor (where its lone `<ins>`
 * lands) rather than the anchor's own span. A zero-length point collides with
 * another item's nonzero [start, end) range only when it falls STRICTLY
 * INSIDE it (start < point < end) — sitting exactly at a boundary
 * (point === start or point === end) never collides, which is what lets an
 * `insert` and a `replace`/`delete` anchored at the very SAME occurrence
 * render side by side (the insert's point sits at that range's own `end`).
 * Two zero-length points never collide with each other, regardless of
 * position. See the apply-order note below for why the strictly-inside case
 * matters (not just cosmetic — it's the difference between a boundary point
 * and one that would leave a stale segment reference pointing past the end of
 * a now-truncated text node).
 *
 * Apply order matters: `Range.surroundContents`/`insertNode` can split a text
 * node into (before, matched, after) pieces, but only ever truncates/inserts
 * from the match point FORWARD — text before the match point is untouched
 * and the original `Text` node object keeps that prefix. So mutating the
 * rightmost (highest range-start) item first guarantees every not-yet-applied
 * item's recorded `(node, offset)` segments — which, by construction, sit at
 * or before that same point in document order — stay valid right up until
 * it's their own turn to apply. Ties on `claimStart` (possible between a
 * zero-length point and a range that starts exactly there — two nonzero
 * ranges sharing a start always collide, so never both survive to this
 * point — or between two zero-length points at the same offset, e.g. two
 * inserts at the same anchor; that case is harmless since neither side
 * splits a text node, so the stable sort's relative order is preserved) are
 * broken by DESCENDING `claimEnd`, so the nonzero range always
 * applies before the point tied to its start: applying the point first would
 * split the shared text node exactly at that boundary, leaving the ORIGINAL
 * node object holding only the prefix up to the split — which is shorter
 * than the nonzero range's recorded `end` offset, so its later
 * `range.setEnd` would throw `IndexSizeError` on a node that no longer
 * contains that much text. Applying the (longer) nonzero range first avoids
 * this: it always truncates the original node to *at least* the point's own
 * offset (the point sits at or before the range's end), so the point's later
 * `range.setStart` at that same offset is always a valid (boundary) offset
 * into whatever the original node has left.
 *
 * Image segments (#231) never disturb that argument: striking an image wraps
 * the `<img>` ELEMENT in the `<del>` (see the apply loop), which splits no
 * text node, so every not-yet-applied item's recorded `(node, offset)`
 * segments stay valid. And an image is never shared between two applied
 * items, because `findSpan` widens a match that touches an image's alt to the
 * WHOLE alt span before any claim is made: a nonzero range touching a picture
 * claims all of it, so a second range touching the same picture collides
 * (no nested `<del>`s); and an insert whose anchor ends anywhere inside the
 * alt claims the point at the alt's END, which sits strictly inside any
 * wider range through the picture (collides, skipped) and exactly on the
 * boundary of a range that ends at the picture (allowed). In that allowed
 * case the point applies BEFORE the range (higher `claimStart`), placing its
 * `<ins>` after the still-unwrapped `<img>`, so the range's `<del>` then
 * takes the image's place in front of it — the `<ins>` is never inside the
 * `<del>`, and the order (del, replacement ins, inserted ins) is the same
 * one the text path produces.
 */
export function applySuggestionSpans(root: HTMLElement, items: SuggestionSpanItem[]): void {
  // #1172 Unit 6: an added table row is the one cue that adds an element of
  // its own rather than wrapping rendered nodes. Painting is meant for freshly
  // rendered markup, but a root painted before must not count that row as a
  // body row, nor its text as the table's: drop it so this pass sees the
  // rendered table as it is, and never draws the row twice.
  for (const row of root.querySelectorAll("tr.dm-suggest-added-row")) row.remove();
  const units = collectTextUnits(root);

  interface Resolved {
    item: SuggestionSpanItem;
    segments: TextSegment[];
    /** Set for a table-row item (#1172): the cells it strikes, in column order. */
    cells?: TableCellPaint[];
    /** A table-row item's claims, one per struck cell with text (see `cellClaimsCollide`). */
    cellClaims?: ClaimRange[];
    /** Set for an added table row (#1172 Unit 6): where it goes, resolved before anything moves. */
    addedRow?: AddedRowPaint;
    claimStart: number;
    claimEnd: number;
  }

  // #1172: a table-row item moves each struck cell's WHOLE content into its
  // <del>, so it owns each cell outright, not just the text span between: a
  // point on a cell's boundary (an insert right after that cell's text) would
  // land inside the <del>, so it collides too; an unstruck cell between two
  // struck ones is not claimed at all.
  function cellClaimsCollide(cells: readonly ClaimRange[], start: number, end: number): boolean {
    return cells.some((c) => (start === end ? start >= c.start && start <= c.end : start < c.end && c.start < end));
  }

  function collidesWith(r: Resolved, start: number, end: number, cells?: readonly ClaimRange[]): boolean {
    if (cells !== undefined) {
      if (r.cellClaims !== undefined) return r.cellClaims.some((c) => cellClaimsCollide(cells, c.start, c.end));
      return cellClaimsCollide(cells, r.claimStart, r.claimEnd);
    }
    if (r.cellClaims !== undefined) return cellClaimsCollide(r.cellClaims, start, end);
    return collides(start, end, r.claimStart, r.claimEnd);
  }

  // Two zero-length points never collide with each other. A zero-length
  // point collides with a nonzero range only when it falls STRICTLY inside it
  // — sitting exactly on a boundary (=== start or === end) is not a
  // collision (see the doc comment above for why that boundary case must
  // stay non-colliding, and why the strictly-inside case must not).
  function collides(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
    const aIsPoint = aStart === aEnd;
    const bIsPoint = bStart === bEnd;
    if (aIsPoint && bIsPoint) return false;
    if (aIsPoint) return aStart > bStart && aStart < bEnd;
    if (bIsPoint) return bStart > aStart && bStart < aEnd;
    return aStart < bEnd && bStart < aEnd;
  }

  const resolved: Resolved[] = [];
  /** #1532: the inserted text of an item painted by its changed core. */
  const coreReplacement = new Map<SuggestionSpanItem, string>();
  for (const item of items) {
    if (item.tableRow?.addedRow !== undefined) {
      // It claims no text, so it never collides (a point at -1, like a removed
      // row of blanks): another suggestion on the neighbouring rows still paints.
      const addedRow = resolveAddedRow(root, item.tableRow.bodyRow, item.tableRow.addedRow);
      if (addedRow !== null) resolved.push({ item, segments: [], addedRow, claimStart: -1, claimEnd: -1 });
      continue;
    }
    if (item.tableRow !== undefined) {
      const row = resolveTableRow(root, units, item.tableRow);
      if (row === null) continue;
      if (resolved.some((r) => collidesWith(r, row.claimStart, row.claimEnd, row.claims))) continue;
      resolved.push({
        item,
        segments: [],
        cells: row.cells,
        cellClaims: row.claims,
        claimStart: row.claimStart,
        claimEnd: row.claimEnd,
      });
      continue;
    }
    const raw = findSpan(units, item.anchorText, item.occurrenceIndex);
    let match: SpanMatch | null = raw;
    // #1532: a replace whose quote matched verbatim strikes only its changed
    // core, found inside that occurrence. A stripped-fallback match is not
    // offset-for-offset with the quote, and an empty removed core has no
    // text to strike: both keep the whole quote.
    if (raw !== null && item.op === "replace" && item.changed !== undefined) {
      const { prefix, suffix } = item.changed;
      const from = raw.at + prefix;
      const to = raw.at + item.anchorText.length - suffix;
      const core = to > from ? spanBetween(units, from, to) : null;
      if (core !== null) {
        match = core;
        coreReplacement.set(item, item.replacement.slice(prefix, item.replacement.length - suffix));
      }
    }
    if (match === null) {
      // Raw-anchor miss: the anchor window contains inline markdown syntax
      // the rendered text doesn't (a type-over crossing a `**bold**`
      // boundary, or a window spanning an image). Retry with the syntax-
      // stripped variant at the SAME occurrence index: `occurrenceIndexIn`
      // counts exactly this stripped form when the raw anchor is absent from
      // its projection (an image-spanning window — so of two identical images
      // the one the marker sits on is the one struck, #231), and otherwise a
      // lower bound on the right occurrence (an emphasis-crossing window) —
      // at least as close as the fixed 0 it replaced. See
      // stripInlineMarkdown's doc comment for the strip itself.
      const stripped = stripInlineMarkdown(item.anchorText);
      if (stripped !== item.anchorText && stripped.length > 0) {
        match = findSpan(units, stripped, item.occurrenceIndex);
      }
    }
    if (match === null) continue; // anchor doesn't occur in this root at all — no-op

    const claimStart = item.op === "insert" ? match.end : match.start;
    const claimEnd = match.end;
    if (resolved.some((r) => collidesWith(r, claimStart, claimEnd))) continue;

    resolved.push({ item, segments: match.segments, claimStart, claimEnd });
  }

  // Descending claimStart, ties (see doc comment) broken by descending
  // claimEnd so a nonzero range always applies before a zero-length point
  // tied to its start.
  resolved.sort((a, b) => b.claimStart - a.claimStart || b.claimEnd - a.claimEnd);

  for (const { item, segments, cells, addedRow } of resolved) {
    if (addedRow !== undefined) {
      paintAddedRow(addedRow, item.id);
      continue;
    }
    if (cells !== undefined) {
      for (const cell of cells) paintTableCell(cell, item.id);
      continue;
    }
    if (item.op === "insert") {
      // Anchor itself is untouched; the ins goes right after its last
      // surviving text position.
      const last = segments[segments.length - 1]!;
      const ins = makeSpan("ins", item.id);
      // Display the replacement as it would READ once accepted, not as raw
      // bytes — a cross-boundary type-over's replacement carries surviving
      // inline delimiters (`**`…) from the source window (display-only; the
      // marker payload and what accept splices are untouched).
      ins.textContent = stripInlineMarkdown(item.replacement);
      if (last.unit.kind === "image") {
        // An anchor ending inside an image's alt ends, for the reader, at
        // the picture: the ins goes right after the element.
        last.unit.node.after(ins);
        continue;
      }
      const range = document.createRange();
      range.setStart(last.unit.node, last.end);
      range.collapse(true);
      range.insertNode(ins);
      continue;
    }

    // replace / delete: wrap every covered segment in its own <del> (a
    // segment never crosses an element boundary, so surroundContents is
    // always safe here).
    const dels: HTMLElement[] = [];
    for (const seg of segments) {
      const del = makeSpan("del", item.id);
      if (seg.unit.kind === "image") {
        // An image has no interior positions: a match that touches any of
        // its alt strikes the WHOLE picture — the PM walk clamps to the atom's
        // boundary for the same reason (`localOffsetToPmPos`), and it is the
        // only thing a strike over an image can honestly mean. Wrapping the
        // element moves it (never clones it) and splits no text node.
        seg.unit.node.replaceWith(del);
        del.appendChild(seg.unit.node);
      } else {
        const range = document.createRange();
        range.setStart(seg.unit.node, seg.start);
        range.setEnd(seg.unit.node, seg.end);
        range.surroundContents(del);
      }
      dels.push(del);
    }
    if (item.op === "replace") {
      const ins = makeSpan("ins", item.id);
      // Same display-only stripping rationale as the insert branch above.
      ins.textContent = stripInlineMarkdown(coreReplacement.get(item) ?? item.replacement);
      const lastDel = dels[dels.length - 1]!;
      lastDel.parentNode?.insertBefore(ins, lastDel.nextSibling);
    }
  }
}

/** A [start, end) claim in the concatenated pristine text `applySuggestionSpans` resolves against. */
interface ClaimRange {
  start: number;
  end: number;
}

/** One table cell a row item strikes, and the text it reads after Accept (null: the row is removed). */
interface TableCellPaint {
  cell: HTMLTableCellElement;
  added: string | null;
}

/**
 * Locate a table-row item's cells under `root` (one block's rendered markup,
 * which holds exactly one table when the block is a table) and its claims:
 * each struck cell's text span, in the same concatenated text the other items
 * claim against, so a cell anchor and a row anchor over the same cell cannot
 * both paint it. `claimStart` / `claimEnd` bound them, for the apply order
 * only. Null when the rendered table is not the shape the view was computed
 * for (no such row or column) — then nothing is painted, as for a quote that
 * matches nothing.
 */
function resolveTableRow(
  root: HTMLElement,
  units: readonly TextUnit[],
  paint: TableRowPaint
): { cells: TableCellPaint[]; claims: ClaimRange[]; claimStart: number; claimEnd: number } | null {
  const tables = root.querySelectorAll("table");
  if (tables.length !== 1) return null;
  const tr = (tables[0] as HTMLTableElement).tBodies[0]?.rows[paint.bodyRow];
  if (tr === undefined) return null;
  const cells: TableCellPaint[] = [];
  for (const { column, added } of paint.cells) {
    const cell = tr.cells[column];
    if (cell === undefined) return null;
    cells.push({ cell, added });
  }
  if (cells.length === 0) return null;
  const spans = new Map<HTMLTableCellElement, ClaimRange>();
  let at = 0;
  for (const unit of units) {
    const end = at + unit.text.length;
    const owner = unit.text.length > 0 ? cells.find((c) => c.cell.contains(unit.node)) : undefined;
    if (owner !== undefined) {
      const span = spans.get(owner.cell);
      if (span === undefined) spans.set(owner.cell, { start: at, end });
      else span.end = end;
    }
    at = end;
  }
  const claims = [...spans.values()];
  // Every struck cell is empty (a removed row of blanks): nothing to claim, and
  // a point at -1 sorts last and sits inside no other item's range.
  if (claims.length === 0) return { cells, claims, claimStart: -1, claimEnd: -1 };
  return {
    cells,
    claims,
    claimStart: Math.min(...claims.map((c) => c.start)),
    claimEnd: Math.max(...claims.map((c) => c.end)),
  };
}

/** Strike a cell's content and show what it reads after Accept, as the text path does for a quote. */
function paintTableCell({ cell, added }: TableCellPaint, id: string): void {
  if (cell.childNodes.length > 0) {
    // Reparent, never rewrite: the cell's own nodes move into the <del>.
    const del = makeSpan("del", id);
    while (cell.firstChild !== null) del.appendChild(cell.firstChild);
    cell.appendChild(del);
  }
  if (added !== null && added.length > 0) {
    const ins = makeSpan("ins", id);
    ins.textContent = added;
    cell.appendChild(ins);
  }
}

/** Where an added table row goes, and what it holds (see {@link TableRowPaint}). */
interface AddedRowPaint {
  table: HTMLTableElement;
  /** The body row it goes before; null to append. */
  before: HTMLTableRowElement | null;
  /** Each column's `text-align` (from the header cell), "" for none. */
  align: string[];
  texts: string[];
}

/**
 * Locate an added row's place under `root` (which holds exactly one table, as
 * for `resolveTableRow`). The reference row is taken now, before any item
 * paints, so a row inserted later in the same pass cannot shift it. Null when
 * the rendered table has no header row or fewer body rows than the index.
 */
function resolveAddedRow(root: HTMLElement, bodyRow: number, texts: readonly string[]): AddedRowPaint | null {
  const tables = root.querySelectorAll("table");
  if (tables.length !== 1) return null;
  const table = tables[0] as HTMLTableElement;
  const header = table.tHead?.rows[0];
  if (header === undefined || header.cells.length === 0) return null;
  const rows = table.tBodies[0]?.rows;
  const count = rows?.length ?? 0;
  if (!Number.isInteger(bodyRow) || bodyRow < 0 || bodyRow > count) return null;
  return {
    table,
    before: bodyRow < count ? rows![bodyRow]! : null,
    align: [...header.cells].map((cell) => cell.style.textAlign || cell.getAttribute("align") || ""),
    texts: [...header.cells].map((_, i) => texts[i] ?? ""),
  };
}

/** Insert the added row: one cell per header column, each holding its text in an `<ins>` (an empty cell's stays empty). */
function paintAddedRow({ table, before, align, texts }: AddedRowPaint, id: string): void {
  const tr = document.createElement("tr");
  tr.className = "dm-suggest-added-row";
  tr.dataset.dmSuggestionId = id;
  texts.forEach((text, i) => {
    const td = document.createElement("td");
    const textAlign = align[i] ?? "";
    if (textAlign !== "") td.style.textAlign = textAlign;
    const ins = makeSpan("ins", id);
    ins.textContent = text;
    td.appendChild(ins);
    tr.appendChild(td);
  });
  // A header-only table renders no <tbody>; the row then starts one.
  const tbody = before?.parentElement ?? table.tBodies[0] ?? table.appendChild(document.createElement("tbody"));
  tbody.insertBefore(tr, before);
}
