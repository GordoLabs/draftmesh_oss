// Phase 2b: pure, deterministic mapping from a pending suggest-capture region
// (pm-suggest-regions.ts's `PendingRegion`) to a `SuggestionPayload`-shaped
// descriptor the daemon's `addMarker`/`decideSuggestion` (apps/daemon/src/docs
// /markers.ts) can round-trip against — verbatim SOURCE-byte anchors, never PM
// doc/DOM state. No view/network access; every function here is a pure
// function of (doc, region, parse).
//
// Two anchor strategies, tried in order for replace/delete:
//   1. Fine-grained (#1462, one-model editor U6, spec D8): the region's start
//      comes straight from node spans (pm-node-spans.ts `sourceOffsetAt`: the
//      original block's own mdast leaves, a verified per-leaf alignment), and
//      the deleted text `D` is anchored there iff the source holds exactly `D`
//      at that offset. Nothing is searched for.
//   2. Block fallback: when the offset is unmapped or the source differs
//      there (`D` crossed a markdown-syntax boundary, e.g. deleting across a
//      `**bold**` closing delimiter, or an escape), or a deletion would empty
//      a delimited inline node or leave its delimiters no longer flanking
//      (`pm-node-spans.ts` `delimitedDeleteTouch`: quoting D would leave
//      `****` or `**bold **` behind), the whole top-level block
//      is replaced instead — the replacement text is produced by
//      `applyRegion`, a Transform that applies THIS region's edit and reverts
//      every OTHER pending region in the doc back to original, then
//      re-serializes the block. #1466: a block holding a marker envelope
//      (`-->`) is never quoted whole — the host refuses that quote — but on
//      the minimal span the edit changes (`snapshotChangedSpan`), or the
//      region is refused with `PROSE_MARKER_SUGGEST_REASON`.
//
// Insert never needs the block-fallback: its anchor is just a verbatim SOURCE
// slice adjacent to the (exact) insertion point, so it always "occurs" by
// construction. It tries a PRECEDING window first; when that's empty (insert
// at a block/doc start, or immediately after a marker envelope that fills the
// whole preceding window) it falls back to a FOLLOWING window instead and
// emits `replace` (anchor = following text, replacement = typed text + that
// anchor) rather than `insert` with `anchor: ""` — the daemon unconditionally
// orphans an accept whose stored anchor is empty, so an `insert`/`anchor:""`
// card could never be accepted (see `computeInsertFollowingWindow` and
// `snapshotRegionPayload`'s insert branch). Only when NEITHER window has any
// text (a fully empty block/doc) does this fall back to `insert`/`anchor:""`
// as a last resort — a known, narrow v1 limitation.
import type { Node as PMNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import type { Nodes as MdastNode } from "mdast";
import {
  findCommentRegions,
  markdownSafeOffset,
  resolveTableSafeOffset,
  tableSafeAnchor,
  type CommentRegion,
} from "@draftmesh/contracts";
import { inItemMarkersEnabled, listMarkerPlacement } from "@draftmesh/engine/docs/list-marker-placement";

import type { ParseResult, PmBlockRange } from "./md-to-pm";
import { serializeBlockNode } from "./pm-block-serialize";
import { codeBlockAttrsOf, codeBlockSliceIsEmpty, codeBlockTextIsInexact } from "./pm-code-block";
import {
  codeBlockSourceOffset,
  delimitedDeleteTouch,
  findTextblockWithin,
  findTopLevelBlock,
  meetsCommentRegion,
  sourceOffsetAt,
  textblockSourceSpan,
  type TextblockHit,
  type TopLevelHit,
} from "./pm-node-spans";
import { mdastFingerprint } from "./pm-mdast-fingerprint";
import { parseBlockMdast } from "./pm-mdast";
import { spliceSerializeBlock } from "./pm-splice";
import { growWord, insertContext, minimalChangedSpan, tokenAtoms } from "./pm-suggest-min-span";
import { scanPendingRegions, type PendingRegion } from "./pm-suggest-regions";
import { TABLE_AMBIGUOUS_ROW_REASON, TABLE_CANNOT_WRITE_REASON, TABLE_ROW_HAS_MARKER_REASON } from "./pm-table-cell-text";
import { safeEmit, type Telemetry } from "../../connection/telemetry";

/** Maximum number of preceding SOURCE characters an `insert` op's anchor window may span (see `computeInsertAnchorWindow`). */
const INSERT_ANCHOR_MAX_CHARS = 32;

/**
 * Issue #1156: the furthest an insert anchor window may GROW past
 * `INSERT_ANCHOR_MAX_CHARS` to reach a word boundary — to stay unique after
 * its far edge was snapped, or to finish a window that is one long word (see
 * `snapAnchorWindow`). Growth never crosses the block or a marker region
 * either; when no acceptable word boundary lies within this cap, the
 * unsnapped 32-char window is kept.
 */
const INSERT_ANCHOR_GROW_MAX_CHARS = 64;

export interface SuggestPayloadDescriptor {
  op: "replace" | "insert" | "delete";
  /**
   * Verbatim source bytes. May be "" only for the fully-empty-block/doc
   * last-resort insert case (`computeInsertFollowingWindow` also came up
   * empty) — a known, narrow v1 limitation: the daemon unconditionally
   * orphans an accept whose stored anchor is "".
   */
  anchor: string;
  replacement?: string; // present for replace + insert
  /**
   * Absolute source offset of the anchor's END (tail) — or the insertion
   * point itself when `anchor === ""`. This is the SAME convention the
   * daemon's `nearOffset` disambiguation expects VERBATIM on the wire: for
   * `type: "suggestion"` markers, `addMarker` (apps/daemon/src/docs
   * /markers.ts) passes `input.anchor.spliceByteOffset` straight through as
   * `nearOffset` into `reAnchorOffset` -> `resolveAnchor`
   * (packages/contracts/src/markers/anchor.ts), whose `pickNearestOccurrence`
   * measures proximity to an occurrence's END (`occ + quote.length`), never
   * its start — confirmed against apps/daemon/test/docs
   * /suggestion-decide.test.ts, which sets `spliceByteOffset` to
   * `docBody.indexOf(quote) + quote.length` for every replace/delete/insert
   * case. So this field is defined as the TAIL, and callers (e.g. the daemon
   * round-trip test) pass it through UNCHANGED — no adapter arithmetic.
   *
   * NOTE — the CM6 popup selection composer sends a different edge, and both
   * are now correct. The comment/suggestion composer's `AnchorHint`
   * (annotation-controller.ts's `anchorFromCurrentSelection`/
   * `anchorFromBlockRange`, forwarded verbatim by marker-op-store.ts) sets
   * `spliceByteOffset` to the quote's START, because it relies on it as a
   * start locally (`anchorStillValid`, chip/margin positioning). That used to
   * be a live corruption hazard — the daemon recognised only the tail, so a
   * popup-authored marker bound to the FIRST occurrence of its quote rather
   * than the one the author selected (issue #86). `resolveAnchor`'s
   * `nearOffset` is now edge-agnostic: a start, a tail, an interior offset and
   * a marker-adjacent position all resolve to the same occurrence, so neither
   * composer has to adopt the other's convention. This field keeps the TAIL
   * because that is what the daemon round-trip test asserts against.
   */
  spliceByteOffset: number;
  /** True when the fine-grained path failed and the whole-block replace fallback was used. */
  blockFallback: boolean;
  /**
   * #1172 Unit 5: set for a region inside an editable table cell — which
   * table-safe quote (spec D3) the anchor is: the typed-over text, the whole
   * cell's content, or the row line. A table region never takes the
   * whole-block fallback.
   */
  tableRule?: "selection" | "cell" | "row";
}

/**
 * #1172 Unit 5 (spec D10): a region inside a table cell for which no quote
 * occurs once in its table (the row repeats, or a marker sits in it). Nothing
 * is submitted; the pending marks stay so the person can comment instead,
 * and `reason` is what they are told.
 */
export interface SuggestSnapshotRefusal {
  refused: true;
  reason: string;
}

export type SuggestSnapshotOutcome = SuggestPayloadDescriptor | SuggestSnapshotRefusal | null;

// --- Occurrence counts (comment-region aware) ---------------------------------------------------

/**
 * How many occurrences of `needle` `haystack` holds (`haystackAbsoluteStart`
 * is the haystack's absolute offset), excluding any that starts inside a
 * marker HTML-comment region, as the host's `resolveAnchor` counts. A
 * uniqueness count only: since #1462 nothing here LOCATES by searching.
 */
function countOutsideComments(
  haystack: string,
  needle: string,
  commentRegions: readonly CommentRegion[],
  haystackAbsoluteStart = 0
): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  while (from <= haystack.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    const abs = idx + haystackAbsoluteStart;
    if (!commentRegions.some((r) => abs >= r.start && abs < r.end)) count++;
    from = idx + 1;
  }
  return count;
}

// --- #1511: a fine quote the host would accept at a later occurrence ------------------------------

/**
 * #1511: true when the host could accept source [start, end) at another of
 * its occurrences. A suggestion keeps no offset: `addMarker` binds the quote
 * at `spliceByteOffset`, but places the envelope after the paragraph
 * (engine marker-ops.ts `ownLineMarker`), and every later resolution,
 * `decideSuggestion`'s accept included, takes the occurrence whose END is
 * nearest at or before the envelope (`resolveAnchor`'s `nearOffset`). So a
 * single space deleted in `word one more` was accepted at the space before
 * `more`. The envelope never lands before the quote's end, so an earlier
 * occurrence never wins; a later one that starts inside the block may (the
 * envelope lands at the block's end or past it). Counted outside comment
 * regions, as the host counts.
 */
function laterOccurrenceInBlock(
  source: string,
  block: { from: number; to: number },
  start: number,
  end: number,
  commentRegions: readonly CommentRegion[]
): boolean {
  const quote = source.slice(start, end);
  if (quote === "") return false;
  for (let idx = source.indexOf(quote, start + 1); idx !== -1 && idx < block.to; idx = source.indexOf(quote, idx + 1)) {
    if (!commentRegions.some((r) => idx >= r.start && idx < r.end)) return true;
  }
  return false;
}

/**
 * #1532: true when the host would accept source [start, end) at a LATER
 * occurrence. Mirrors where `addMarker` splices a suggestion's envelope
 * (engine marker-ops.ts `markdownSafeSpliceOffset`): the structural nudges
 * at the quote's end, then the in-item line `listMarkerPlacement` picks, else
 * `ownLineMarker`'s landing. That landing is the next line start, or the
 * paragraph's end when no occurrence of the quote ends between the two
 * (`quoteEndsBetween`); either way the only later occurrences ending at or
 * before the envelope, which the accept's `nearOffset` resolution would pick
 * (contracts anchor.ts `pickNearestOccurrence`), end on the quote's own line.
 * A repeat on a later line of the paragraph is therefore accepted in place.
 * No newline after the quote: the envelope goes at the document's end, where
 * every later occurrence could win. Counted outside comment regions, as the
 * host resolves.
 */
function laterOccurrenceWinsAccept(
  source: string,
  start: number,
  end: number,
  commentRegions: readonly CommentRegion[]
): boolean {
  const quote = source.slice(start, end);
  if (quote === "") return false;
  const structural = resolveTableSafeOffset(source, markdownSafeOffset(source, end));
  let landing: number | null = null;
  if (inItemMarkersEnabled()) landing = listMarkerPlacement(source, structural, quote)?.offset ?? null;
  if (landing === null) {
    if (structural === 0 || source[structural - 1] === "\n") {
      landing = structural;
    } else {
      const nl = source.indexOf("\n", structural);
      landing = nl === -1 ? source.length : nl + 1;
    }
  }
  for (let idx = source.indexOf(quote, start + 1); idx !== -1 && idx + quote.length <= landing; idx = source.indexOf(quote, idx + 1)) {
    if (!commentRegions.some((r) => idx >= r.start && idx < r.end)) return true;
  }
  return false;
}

/**
 * #1511: the narrowest part of `block` the host places a quote's envelope
 * within. In a list that is the deepest item holding the whole quote (engine
 * list-marker-placement.ts `listMarkerPlacement`: the envelope goes on its
 * own indented line inside that item, never past it, and items inside a
 * blockquote are not chosen), so an occurrence in a later item can never win
 * the accept, and a quote grown across the item boundary would lose the
 * in-item placement (the host then writes the envelope on its own line
 * between items, splitting the list while the suggestion is pending). The
 * scope starts at the item's text, past its marker, when the quote does. The
 * whole block otherwise.
 */
function placementScope(
  source: string,
  block: PmBlockRange,
  start: number,
  end: number
): { from: number; to: number } {
  // Only a block that opens a list item holds one (a list in a quote is never chosen).
  if (!/^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|\r?\n|$)/.test(source.slice(block.from, block.to))) return block;
  let best: { from: number; to: number } | null = null;
  const visit = (node: MdastNode): void => {
    if (node.type === "blockquote") return;
    if (node.type === "listItem") {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (from !== undefined && to !== undefined && block.from + from <= start && end <= block.from + to && end > block.from + from) {
        // From the item's text, past its marker: a quote that ends where the
        // text starts (`- ` before it) is in no block of the item, and the
        // host then writes the envelope after the item's line instead.
        const text = node.children[0]?.position?.start.offset;
        const textFrom = text !== undefined && block.from + text <= start ? text : from;
        best = { from: block.from + textFrom, to: block.from + to };
      }
    }
    if ("children" in node) for (const child of node.children as MdastNode[]) visit(child);
  };
  visit(parseBlockMdast(source.slice(block.from, block.to)));
  return best ?? block;
}

/**
 * #1514 verify: does the host place an insert anchored by `item`'s windows
 * inside that item? The insert's descriptor takes the preceding window, or the
 * following one when that is empty (`snapshotRegionUnchecked`); the host
 * resolves that quote and asks engine `listMarkerPlacement` at its tail, after
 * the same structural nudges (marker-ops.ts `markdownSafeSpliceOffset`). Null
 * there (no newline after the tail: a last item at the end of a document
 * without a final newline; or a probe that would change the list) means the
 * host places by the block-level rules instead, where a window bounded by the
 * item can repeat an earlier item's text and be refused, so the caller then
 * uses the block's windows.
 */
function hostPlacesInItem(
  source: string,
  item: PmBlockRange,
  insertionPoint: number,
  commentRegions: readonly CommentRegion[]
): boolean {
  if (!inItemMarkersEnabled()) return false;
  const preceding = computeInsertAnchorWindow(source, item, insertionPoint, commentRegions);
  let tail = insertionPoint;
  let quote = preceding.anchor;
  if (quote === "") {
    const following = computeInsertFollowingWindow(source, item, insertionPoint, commentRegions);
    if (following.anchor === "") return false;
    tail = following.end;
    quote = following.anchor;
  }
  const structural = resolveTableSafeOffset(source, markdownSafeOffset(source, tail));
  return listMarkerPlacement(source, structural, quote) !== null;
}

/**
 * #1511: the quote [start, end) grown a word at a time, left first (as
 * `snapshotChangedSpan` grows), never past its placement scope (the block,
 * or the list item the host places within: `placementScope`) or into a
 * comment region, until no later occurrence in that scope can win the host's
 * accept (`laterOccurrenceInBlock`). Unchanged when none can already; null
 * when the scope runs out first. The grown bytes are carried into the
 * replacement verbatim (`widenedDescriptor`), so the accepted bytes do not
 * change.
 */
function widenPastLaterOccurrences(
  source: string,
  block: PmBlockRange,
  start: number,
  end: number,
  commentRegions: readonly CommentRegion[]
): { start: number; end: number } | null {
  if (!laterOccurrenceInBlock(source, block, start, end, commentRegions)) return { start, end };
  const scope = placementScope(source, block, start, end);
  if (!laterOccurrenceInBlock(source, scope, start, end, commentRegions)) return { start, end };
  const slice = source.slice(scope.from, scope.to);
  const atoms = tokenAtoms(slice);
  const blockComments = findCommentRegions(slice);
  let s = start - scope.from;
  let e = end - scope.from;
  for (;;) {
    const left = growWord(slice, s, "left", atoms, blockComments);
    if (left !== s) {
      s = left;
    } else {
      const right = growWord(slice, e, "right", atoms, blockComments);
      if (right === e) return null;
      e = right;
    }
    if (!laterOccurrenceInBlock(source, scope, scope.from + s, scope.from + e, commentRegions)) {
      return { start: scope.from + s, end: scope.from + e };
    }
  }
}

/**
 * #1511: the descriptor for an edit of source [from, to) to `insText`, quoted
 * as the widened [w.start, w.end) around it: a `replace` whose replacement
 * keeps the grown bytes either side. Accepting it writes exactly what the
 * narrow quote would have, at the occurrence the author edited.
 */
function widenedDescriptor(
  source: string,
  w: { start: number; end: number },
  from: number,
  to: number,
  insText: string
): SuggestPayloadDescriptor {
  return {
    op: "replace",
    anchor: source.slice(w.start, w.end),
    replacement: source.slice(w.start, from) + insText + source.slice(to, w.end),
    spliceByteOffset: w.end, // TAIL, per SuggestPayloadDescriptor's convention
    blockFallback: false,
  };
}

// --- Locating a PM position within the parsed block/textblock structure ----------------------

/**
 * #1455/#1458: a top-level block no position inside of which maps to an exact
 * source offset, so it anchors whole: an arm-3 (`reprojected`) block, and a
 * code block whose text is not its source line for line (an indented block's
 * line prefix, CRLF line endings: pm-code-block.ts `codeBlockTextIsInexact`)
 * or which held no code (its empty text sits on the opening fence line, so
 * typed text would land in the info string). A non-empty fenced LF code
 * block's text IS its content bytes, so it anchors finely
 * (`codeBlockSourceOffset`).
 */
function anchorsWhole(block: PmBlockRange, node: PMNode | undefined, source: string): boolean {
  if (block.reprojected === true) return true;
  if (node === undefined || node.type.name !== "codeBlock") return false;
  return codeBlockTextIsInexact(node) || codeBlockSliceIsEmpty(node, source.slice(block.from, block.to));
}

/**
 * #1458: true when accepting `region` in code block `top` needs the block's
 * fence rewritten: the suggested text holds a line that would close the fence
 * (the serializer lengthens it). A fine-grained anchor would splice that text
 * into the source as is and end the code block early, so such a region takes
 * the whole-block replace, whose replacement carries the longer fence.
 */
function codeFenceWouldChange(doc: PMNode, region: PendingRegion, top: PMNode, blockSlice: string): boolean {
  if (top.type.name !== "codeBlock") return false;
  const written = applyRegion(doc, region);
  if (written === null) return false;
  const edgeLines = (bytes: string): string => {
    const first = bytes.split("\n", 1)[0] ?? "";
    return codeBlockAttrsOf(top).mdClose === null ? first : `${first}\u0000${bytes.slice(bytes.lastIndexOf("\n") + 1)}`;
  };
  return edgeLines(written) !== edgeLines(blockSlice);
}

/** The absolute PM position AT `doc.child(index)`. */
function topPosOf(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

/**
 * Core of `pmPositionToSourceOffset`: the blocks no position maps inside of
 * (an island; `anchorsWhole`) answer null, and every other position maps
 * exactly through node spans (pm-node-spans.ts `sourceOffsetAt`) or not at
 * all.
 */
function computeOffset(
  doc: PMNode,
  pos: number,
  parse: ParseResult,
  side: "before" | "after" = "before"
): { offset: number; blockIndex: number } | null {
  const top = findTopLevelBlock(doc, pos);
  if (top === null) return null;
  const block = parse.blocks[top.index];
  if (block === undefined || !block.editable) return null; // island / out of range — unmappable
  // #1455: a block accepted by acceptance arm 3 (md-to-pm.ts `acceptConverted`)
  // anchors whole: a comment is unmappable, a suggestion takes the minimal
  // changed span (`snapshotRegion`). Lifting this gate (spans align arm-3
  // leaves too) changes wire bodies, so it is a follow-up to #1462.
  if (anchorsWhole(block, top.node, parse.source)) return null;
  return sourceOffsetAt(doc, pos, parse, side);
}

/**
 * PM position -> exact absolute source offset within a non-island block,
 * from node spans (#1462, pm-node-spans.ts `sourceOffsetAt`). Null for
 * islands, blocks that anchor whole, and positions that do not map.
 * Exported for the popup-parity story; also the single mechanism
 * `snapshotRegionPayload` uses internally for `region.from`.
 */
export function pmPositionToSourceOffset(
  doc: PMNode,
  pos: number,
  parse: ParseResult
): { offset: number; blockIndex: number } | null {
  return computeOffset(doc, pos, parse);
}

/**
 * #1455: the index of the arm-3 (`reprojected`) block — or, #1458, the
 * indented or CRLF code block (`anchorsWhole`) — whose top-level child
 * of `doc` contains `pos` (the same boundary rule as `computeOffset`), or null
 * when `pos` is in any other block. `pmPositionToSourceOffset` answers null
 * inside such a block, so its consumers ask this to anchor at block level
 * (the block's own range and bytes) instead of refusing outright.
 */
export function pmReprojectedBlockIndex(doc: PMNode, pos: number, parse: ParseResult): number | null {
  const top = findTopLevelBlock(doc, pos);
  if (top === null) return null;
  const block = parse.blocks[top.index];
  return block !== undefined && block.editable && anchorsWhole(block, top.node, parse.source) ? top.index : null;
}

// --- Insert anchor window ----------------------------------------------------------------------

/**
 * Up to `INSERT_ANCHOR_MAX_CHARS` verbatim source characters immediately
 * preceding `insertionPoint`, clamped to `block.from` and shrunk from the
 * left so it never contains any part of a marker-comment region (inserting
 * right after a marker envelope can shrink the window to ""). The far (left)
 * edge is then snapped to a word boundary — see `snapAnchorWindow`.
 */
function computeInsertAnchorWindow(
  source: string,
  block: PmBlockRange,
  insertionPoint: number,
  commentRegions: readonly CommentRegion[]
): { anchor: string; start: number } {
  let start = Math.max(block.from, insertionPoint - INSERT_ANCHOR_MAX_CHARS);
  let moved = true;
  while (moved) {
    moved = false;
    for (const r of commentRegions) {
      if (r.start < insertionPoint && r.end > start) {
        const candidate = Math.min(r.end, insertionPoint);
        if (candidate > start) {
          start = candidate;
          moved = true;
        }
      }
    }
  }
  if (start > insertionPoint) start = insertionPoint;
  start = snapAnchorWindow(source, block, insertionPoint, start, "backward", commentRegions);
  return { anchor: source.slice(start, insertionPoint), start };
}

/**
 * Up to `INSERT_ANCHOR_MAX_CHARS` verbatim source characters immediately
 * FOLLOWING `insertionPoint` (mirrors `computeInsertAnchorWindow`, but
 * forward), clamped to `block.to` and shrunk from the RIGHT so it never
 * contains any part of a marker-comment region, then the far (right) edge
 * snapped to a word boundary (`snapAnchorWindow`). Used only when the
 * PRECEDING window is empty (block/doc start, or right after a marker that
 * fills the whole preceding window) — see `snapshotRegionPayload`'s insert
 * branch and this file's header comment for why.
 */
function computeInsertFollowingWindow(
  source: string,
  block: PmBlockRange,
  insertionPoint: number,
  commentRegions: readonly CommentRegion[]
): { anchor: string; end: number } {
  let end = Math.min(block.to, insertionPoint + INSERT_ANCHOR_MAX_CHARS);
  let moved = true;
  while (moved) {
    moved = false;
    for (const r of commentRegions) {
      if (r.start < end && r.end > insertionPoint) {
        const candidate = Math.max(r.start, insertionPoint);
        if (candidate < end) {
          end = candidate;
          moved = true;
        }
      }
    }
  }
  if (end < insertionPoint) end = insertionPoint;
  end = snapAnchorWindow(source, block, insertionPoint, end, "forward", commentRegions);
  return { anchor: source.slice(insertionPoint, end), end };
}

// --- Insert anchor word-boundary snap (issue #1156) ---------------------------------------------

function isAnchorSpace(code: number): boolean {
  // Every whitespace code unit is in the BMP, so a per-unit test never splits a surrogate pair.
  return /\s/.test(String.fromCharCode(code));
}

function isHighSurrogateUnit(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogateUnit(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Issue #1156: snap an insert anchor window's FAR edge (`edge`; the near edge
 * is always `insertionPoint`) to a word boundary, so a stored anchor never
 * begins (backward) or ends (forward) partway through a word — the card shows
 * the anchor verbatim, and "uggestion shows who proposed it." read as a typo.
 *
 * A "word" is a run of non-whitespace. The edge is already a boundary when it
 * sits on the block edge, on a marker-region edge (what the shrink loop
 * leaves), or next to whitespace on either side; then it is returned as is.
 * Otherwise:
 *   1. Drop the partial word at the far edge (and the whitespace after it).
 *      Kept when non-empty and — if the unsnapped window was UNIQUE in the
 *      source (outside comment regions, as `resolveAnchor` counts) — still
 *      unique. Nothing today requires uniqueness (the tail `spliceByteOffset`
 *      disambiguates via `nearOffset`); this only guarantees snapping never
 *      makes a unique anchor ambiguous.
 *   2. When the snapped window lost uniqueness, or step 1 found no boundary
 *      inside the window at all (it is one long word), grow OUTWARD instead,
 *      one word at a time (first to the start/end of the cut word), up to
 *      `INSERT_ANCHOR_GROW_MAX_CHARS`, never past the block or into a marker
 *      region; the first growth that is acceptable (unique when the raw window
 *      was) wins.
 *   3. Otherwise (no boundary inside the window, or no unique growth within
 *      the cap) keep today's window, moved one unit inward only if its edge
 *      would split a surrogate pair.
 * Snapping never empties a non-empty window (that would flip the op).
 */
function snapAnchorWindow(
  source: string,
  block: PmBlockRange,
  insertionPoint: number,
  edge: number,
  direction: "backward" | "forward",
  commentRegions: readonly CommentRegion[]
): number {
  const back = direction === "backward";
  if (edge === insertionPoint) return edge;
  const limit = back ? block.from : block.to;
  const atRegionEdge = (pos: number): boolean =>
    commentRegions.some((r) => (back ? r.end === pos : r.start === pos));
  if (edge === limit || atRegionEdge(edge)) return edge;
  const outside = back ? source.charCodeAt(edge - 1) : source.charCodeAt(edge);
  const inside = back ? source.charCodeAt(edge) : source.charCodeAt(edge - 1);
  if (Number.isNaN(outside) || Number.isNaN(inside) || isAnchorSpace(outside) || isAnchorSpace(inside)) return edge;

  const slice = (e: number): string => (back ? source.slice(e, insertionPoint) : source.slice(insertionPoint, e));
  const rawCount = countOutsideComments(source, slice(edge), commentRegions);
  const acceptable = (e: number): boolean => {
    const n = countOutsideComments(source, slice(e), commentRegions);
    return rawCount === 1 ? n === 1 : n >= 1;
  };

  // 1. Drop the partial word (and the whitespace after it), inward.
  const step = back ? 1 : -1;
  const unitInside = (pos: number): number => (back ? source.charCodeAt(pos) : source.charCodeAt(pos - 1));
  let snapped = edge;
  while (snapped !== insertionPoint && !isAnchorSpace(unitInside(snapped))) snapped += step;
  while (snapped !== insertionPoint && isAnchorSpace(unitInside(snapped))) snapped += step;
  if (snapped !== insertionPoint && acceptable(snapped)) return snapped;

  // 2. Snapping cost uniqueness, or the window is one word with no boundary
  //    inside it: grow outward one word at a time, within the cap / block /
  //    marker regions. A one-word window whose word fits the cap grows to that
  //    word's start (backward) / end (forward); a longer word falls to 3.
  const unitOutside = (pos: number): number => (back ? source.charCodeAt(pos - 1) : source.charCodeAt(pos));
  // Bounded one past the cap, so a very long word is never walked to its end.
  const canStepOut = (pos: number): boolean =>
    pos !== limit && !atRegionEdge(pos) && Math.abs(insertionPoint - pos) <= INSERT_ANCHOR_GROW_MAX_CHARS;
  let grown = edge;
  for (;;) {
    while (canStepOut(grown) && !isAnchorSpace(unitOutside(grown))) grown -= step;
    if (Math.abs(insertionPoint - grown) > INSERT_ANCHOR_GROW_MAX_CHARS) break;
    // `grown` is now a word start (backward) / word end (forward): a boundary.
    if (acceptable(grown)) return grown;
    if (!canStepOut(grown)) break;
    while (canStepOut(grown) && isAnchorSpace(unitOutside(grown))) grown -= step;
    if (!canStepOut(grown)) break;
  }

  // 3. Keep today's window — but never split a surrogate pair at its edge.
  if (back && isLowSurrogateUnit(source.charCodeAt(edge)) && isHighSurrogateUnit(source.charCodeAt(edge - 1))) {
    return edge + 1;
  }
  if (!back && isHighSurrogateUnit(source.charCodeAt(edge - 1)) && isLowSurrogateUnit(source.charCodeAt(edge))) {
    return edge - 1;
  }
  return edge;
}

// --- Block-fallback replacement text ------------------------------------------------------------

/**
 * Produce the block's replacement markdown for the block-fallback path: a
 * Transform over the WHOLE doc that (a) for THIS region, deletes its
 * del-segments' text and strips the `suggestIns` mark from its ins-segments
 * (keeping their text — they become real content); (b) for every OTHER
 * pending region in the doc, reverts it back to original (deletes its
 * suggestIns spans, strips suggestDel marks back to plain) — then
 * re-serializes `region.blockIndex`'s resulting node. Deletions run in
 * reverse document order (mirrors pm-suggest-strip.ts) so earlier-processed
 * spans never invalidate not-yet-processed ones. Returns null (logging) only
 * on the defensive/unreachable paths (missing marks in the schema, an
 * out-of-range or top-level-atom blockIndex, or a serialize failure).
 */
function applyRegion(doc: PMNode, region: PendingRegion): string | null {
  const resultTop = applyRegionTop(doc, region);
  if (resultTop === null) return null;
  try {
    return serializeBlockNode(resultTop);
  } catch (err) {
    console.error("[pm-suggest-payload] applyRegion: serializeBlockNode failed", err);
    return null;
  }
}

/** The top-level node of `region.blockIndex` after `applyRegion`'s Transform, before serialization (shared with the table path, which serializes the whole table and reads one row's line). */
function applyRegionTop(doc: PMNode, region: PendingRegion): PMNode | null {
  const suggestIns = doc.type.schema.marks["suggestIns"];
  const suggestDel = doc.type.schema.marks["suggestDel"];
  if (!suggestIns || !suggestDel) {
    console.error("[pm-suggest-payload] applyRegion: schema is missing suggestIns/suggestDel — unreachable");
    return null;
  }
  if (region.blockIndex < 0 || region.blockIndex >= doc.childCount) {
    console.error("[pm-suggest-payload] applyRegion: region.blockIndex out of range — unreachable");
    return null;
  }
  const top = doc.child(region.blockIndex);
  // Any top-level atom — an opaqueBlock island or a #760 thematicBreak rule —
  // has no text a region could live in.
  if (top.isAtom) {
    console.error(`[pm-suggest-payload] applyRegion: region inside a top-level ${top.type.name} atom — unreachable`);
    return null;
  }

  const isSameRegion = (r: PendingRegion): boolean =>
    r.blockIndex === region.blockIndex && r.from === region.from && r.to === region.to;

  const toDelete: { from: number; to: number }[] = [];
  for (const seg of region.segments) {
    if (seg.kind === "del") toDelete.push({ from: seg.from, to: seg.to });
  }
  for (const other of scanPendingRegions(doc)) {
    if (isSameRegion(other)) continue;
    for (const seg of other.segments) {
      if (seg.kind === "ins") toDelete.push({ from: seg.from, to: seg.to });
    }
  }
  // Reverse doc order over ORIGINAL positions — see pm-suggest-strip.ts's
  // collectInsSpans doc comment for why right-to-left keeps every
  // not-yet-processed span's recorded [from,to) valid without a mapping.
  toDelete.sort((a, b) => b.from - a.from);

  const tr = new Transform(doc);
  for (const span of toDelete) {
    tr.delete(span.from, span.to);
  }
  // Whatever suggestDel-marked text remains after the deletions above is,
  // by construction, only OTHER regions' del segments (this region's own del
  // segments were just deleted outright) — so a blanket unmark restores them
  // to plain, mirroring stripPendingSuggestions. Symmetrically, whatever
  // suggestIns-marked text remains is only THIS region's own ins segments
  // (every OTHER region's ins spans were just deleted outright).
  tr.removeMark(0, tr.doc.content.size, suggestDel);
  tr.removeMark(0, tr.doc.content.size, suggestIns);

  return tr.doc.child(region.blockIndex);
}

/**
 * #1462: the source offset right after `region`'s last deleted unit (a
 * leaf boundary maps before a closing delimiter), or null when the region
 * deletes nothing or that position does not map. A fine quote D starting at
 * `start` stands exactly on the deleted units only when this is start + |D|.
 */
function deletedEndOffset(doc: PMNode, region: PendingRegion, parse: ParseResult): number | null {
  let end = -1;
  for (const seg of region.segments) {
    if (seg.kind === "del" && seg.to > end) end = seg.to;
  }
  if (end === -1) return null;
  return sourceOffsetAt(doc, end, parse, "before")?.offset ?? null;
}

/**
 * #1462: true when accepting a fine deletion of source [start, end) — the
 * block's slice with those bytes cut — parses to the same block (mdast
 * meaning, pm-mdast-fingerprint.ts) as the block with the region applied,
 * serialized. Asked only for a deletion at a delimited node's content edge
 * (`delimitedDeleteTouch`), or, #1482, beside its delimiters, where the
 * delimiters may stop flanking: the real parser judges, never a hand-written
 * flanking rule.
 */
function fineDeleteKeepsMeaning(
  doc: PMNode,
  region: PendingRegion,
  block: PmBlockRange,
  blockSlice: string,
  start: number,
  end: number
): boolean {
  const written = applyRegion(doc, region);
  if (written === null) return false;
  const accepted = blockSlice.slice(0, start - block.from) + blockSlice.slice(end - block.from);
  try {
    return mdastFingerprint(parseBlockMdast(accepted)) === mdastFingerprint(parseBlockMdast(written));
  } catch {
    return false;
  }
}

/** One non-text mdast node of a block: its kind and depth, the slice offsets it covers, and whether it is inline. */
interface SyntaxNode {
  key: string;
  from: number;
  to: number;
  phrasing: boolean;
}

/** The block nodes whose children are inline (phrasing) content. */
const PHRASING_PARENTS: ReadonlySet<string> = new Set(["paragraph", "heading", "tableCell"]);

/**
 * Every non-text mdast node of a block, by type and depth, in document order,
 * with the [from, to) of the slice it covers (delimiters included): its syntax
 * without its text, and what each node of that syntax spans. Null when the
 * parser gave a node no offsets.
 */
function syntaxNodes(slice: string): SyntaxNode[] | null {
  const out: SyntaxNode[] = [];
  let ok = true;
  type Node = { type: string; children?: unknown; position?: { start: { offset?: number }; end: { offset?: number } } };
  const walk = (node: Node, depth: number, phrasing: boolean): void => {
    if (node.type === "text") return;
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    if (from === undefined || to === undefined) ok = false;
    else out.push({ key: `${depth}:${node.type}`, from, to, phrasing });
    if (Array.isArray(node.children)) {
      const inner = phrasing || PHRASING_PARENTS.has(node.type);
      for (const child of node.children as Node[]) walk(child, depth + 1, inner);
    }
  };
  walk(parseBlockMdast(slice) as Node, 0, false);
  return ok ? out : null;
}

/**
 * #1482: true when accepting a fine replacement (or, start === end, a pure
 * insertion) — the block's slice with source [start, end) replaced by
 * `insText` — keeps every node of the block's syntax (`syntaxNodes`) covering
 * what it covered, moved only by the edit: the delimiters still open and close
 * the same nodes around the same text. Typing a space over `text` in
 * `**bold text**` gives `**bold  **`, which is no longer strong; a space typed
 * at the end of `**bold**` likewise. The kinds alone are not enough: `o `
 * typed over the last `o` of `_foo_ my_var_` leaves an emphasis, but its `_`
 * now closes after `my_var` (`_foo _ my_var_`), so its extent is judged too.
 *
 * Each original offset maps through the edit: before it stays, after it
 * shifts by the length change; a boundary strictly inside the replaced bytes
 * has no image and fails. An insertion exactly at an inline node's boundary
 * is outside it (the fine anchor puts text typed at a content edge inside the
 * delimiters), so the node's start moves past it and its end stays: `_x`
 * inserted before `_em_` gives `_x_em_`, one emphasis over `x_em`, and fails.
 * At a block's boundary the text may land inside (a paragraph grows) or
 * outside, so both images are admitted there. Judged by the real parser,
 * never a hand-written flanking rule.
 *
 * Not judged against the serialized block, as a deletion is: the editor
 * inserts typed text unmarked (pm-suggest-capture.ts `buildTypeOverTr`),
 * while a fine accept writes it inside the surrounding mark, which is the
 * replacement the fine path means (`**bold text**` typed over whole stays
 * strong).
 */
function fineEditKeepsSyntax(block: PmBlockRange, blockSlice: string, start: number, end: number, insText: string): boolean {
  const s = start - block.from;
  const e = end - block.from;
  const accepted = blockSlice.slice(0, s) + insText + blockSlice.slice(e);
  const delta = insText.length - (e - s);
  // The offsets an original boundary `p` may sit at after the edit; `side` is
  // which end of an inline node it is (null: a block's, either image).
  const images = (p: number, side: "from" | "to" | null): number[] => {
    if (s === e) {
      if (p < s) return [p];
      if (p > s) return [p + delta];
      if (side === "from") return [p + delta];
      if (side === "to") return [p];
      return [p, p + delta];
    }
    if (p <= s) return [p];
    if (p >= e) return [p + delta];
    return [];
  };
  try {
    const before = syntaxNodes(blockSlice);
    const after = syntaxNodes(accepted);
    if (before === null || after === null || before.length !== after.length) return false;
    return before.every((n, i) => {
      const m = after[i]!;
      return (
        m.key === n.key &&
        images(n.from, n.phrasing ? "from" : null).includes(m.from) &&
        images(n.to, n.phrasing ? "to" : null).includes(m.to)
      );
    });
  } catch {
    return false;
  }
}

// --- #1172 Unit 5: a region inside an editable table cell (spec D10) --------------------------

const CELL_ROLES: ReadonlySet<string> = new Set(["cell", "header_cell"]);

/** A cell's PM text as its source bytes: every `|` is written `\|` (md-to-pm.ts, #1172 Unit 4). */
function cellSourceForm(text: string): string {
  return text.replace(/\|/g, "\\|");
}

/** The row (0 = header) of the table node holding the textblock at `tb`, or null when `tb` is not a cell. */
function tableRowIndexOf(doc: PMNode, tb: TextblockHit): number | null {
  const $inside = doc.resolve(tb.pos + 1);
  for (let depth = $inside.depth; depth > 0; depth--) {
    if ($inside.node(depth).type.spec["tableRole"] === "row") return $inside.index(depth - 1);
  }
  return null;
}

function refuse(reason: string, telemetry?: Telemetry): SuggestSnapshotRefusal {
  safeEmit(telemetry, "web.suggest.table_anchor", { rule: "refused" });
  return { refused: true, reason };
}

/**
 * The table-safe descriptor for a region whose textblock is a table cell. The
 * quote is the first of these that occurs once in the table (the shared D3
 * rule, `tableSafeAnchor`): the typed-over text `D` when it occurs once in
 * the cell; the cell's whole content; the row line. Never the whole table —
 * when the row line repeats too, or carries a marker, the flush is refused
 * and the pending marks stay.
 *
 * Every replacement is read off the table re-serialized with this region
 * applied and every other pending region reverted (`applyRegionTop`), so a
 * typed `*` or a deleted `**` boundary is written the way the Edit surface
 * would write it, and the row's padding and other cells keep their bytes
 * (spec D8). A pure insert takes the cell or the row: a windowed insert
 * anchor would cross pipes and rows.
 */
function snapshotTableCellRegion(
  doc: PMNode,
  region: PendingRegion,
  parse: ParseResult,
  top: TopLevelHit,
  tb: TextblockHit,
  block: PmBlockRange,
  delText: string,
  insText: string,
  telemetry?: Telemetry
): SuggestSnapshotOutcome {
  const source = parse.source;
  const span = textblockSourceSpan(top, tb, block, parse);
  // `textblockSourceSpan` keeps the whole block only when the cell spans could
  // not be read, which an admitted table never hits; refuse rather than quote
  // the table.
  if (span.from === block.from && span.to === block.to) return refuse(TABLE_CANNOT_WRITE_REASON, telemetry);
  const regions = findCommentRegions(source);
  const rowStart = source.lastIndexOf("\n", span.from - 1) + 1;
  const nl = source.indexOf("\n", span.from);
  let rowEnd = nl === -1 ? source.length : nl;
  if (rowEnd > rowStart && source[rowEnd - 1] === "\r") rowEnd -= 1;

  // Rule 1 needs D to occur exactly once in this cell (as `tableSafeAnchor`
  // counts) and the region's span-derived start (#1462) to hold exactly D's
  // cell form; otherwise (and for a pure insert) the hint is the whole cell,
  // so the shared rule goes straight to the cell and row candidates.
  let fine: { start: number; end: number } | null = null;
  if (delText !== "") {
    const d = cellSourceForm(delText);
    const start = sourceOffsetAt(doc, region.from, parse, "after")?.offset ?? null;
    if (
      start !== null &&
      source.slice(start, start + d.length) === d &&
      deletedEndOffset(doc, region, parse) === start + d.length &&
      countOutsideComments(source.slice(span.from, span.to), d, regions, span.from) === 1 &&
      // Deleting a delimited node's whole content would leave its delimiters
      // behind as text: the cell rule's serialized replacement drops them. (A
      // deletion at the content's edge needs no guard here: the row frame
      // check below sends a fine quote whose serialized row moved a
      // delimiter to the row quote.)
      !(insText === "" && delimitedDeleteTouch(doc, region.from, parse, start, start + d.length) === "covers")
    ) {
      fine = { start, end: start + d.length };
    }
  }
  const result = tableSafeAnchor(source, fine ?? { start: span.from, end: span.to }, regions);
  if (result.status !== "anchor" || result.rule === "rows") {
    const rowHasMarker = regions.some((r) => r.start < rowEnd && r.end > rowStart);
    return refuse(rowHasMarker ? TABLE_ROW_HAS_MARKER_REASON : TABLE_AMBIGUOUS_ROW_REASON, telemetry);
  }
  // Every quote's replacement comes from the serializer: the table with this
  // region applied and every other pending region reverted, its row's line
  // read off (header = line 0, delimiter = line 1, body row r = line r + 1).
  // The fine quote's replacement is then the part of that line standing where
  // the quote stood, so a typed `*`, a blanked edge cell of a pipe-less row
  // (the serializer adds the edge pipe) or line-start syntax typed into a
  // pipe-less first cell (escaped) is written the way the Edit surface would
  // write it, never as bytes that split the row or end the table.
  const rowIndex = tableRowIndexOf(doc, tb);
  const resultTop = applyRegionTop(doc, region);
  if (rowIndex === null || resultTop === null) return refuse(TABLE_CANNOT_WRITE_REASON, telemetry);
  let serialized: string;
  try {
    serialized = serializeBlockNode(resultTop);
  } catch {
    return refuse(TABLE_CANNOT_WRITE_REASON, telemetry);
  }
  let line: string | undefined;
  if (top.node.type.name === "table") {
    line = serialized.split("\n")[rowIndex === 0 ? 0 : rowIndex + 1];
  } else {
    // #1457: a table nested in a list item. The serialized block is the whole
    // list, so the row is the line the source row sits on, and it carries
    // the item's indent like the source line does. Only when every other line
    // of the block is written exactly as the source has it (an arm-1 block,
    // with every other region reverted): otherwise the lines may not align.
    const blockLines = source.slice(block.from, block.to).split("\n");
    const writtenLines = serialized.split("\n");
    const at = source.slice(block.from, rowStart).split("\n").length - 1;
    const aligned =
      block.reprojected !== true &&
      writtenLines.length === blockLines.length &&
      writtenLines.every((written, index) => index === at || written === blockLines[index]);
    if (!aligned) return refuse(TABLE_CANNOT_WRITE_REASON, telemetry);
    line = writtenLines[at];
  }
  if (line === undefined) return refuse(TABLE_CANNOT_WRITE_REASON, telemetry);
  const newRow = line.endsWith("\r") ? line.slice(0, -1) : line;

  const rowDescriptor = (quote: string, end: number): SuggestPayloadDescriptor => {
    safeEmit(telemetry, "web.suggest.table_anchor", { rule: "row" });
    return { op: "replace", anchor: quote, replacement: newRow, spliceByteOffset: end, blockFallback: false, tableRule: "row" };
  };
  if (result.rule === "row") return rowDescriptor(result.quote, result.end);

  // The fine quote or the cell's content: its new bytes are what changed
  // between the row's unchanged prefix and suffix. When the serializer also
  // changed bytes outside the quote (the edge pipe, an escape the rest of the
  // cell now needs), the frame no longer fits and the row quote carries it.
  const prefix = source.slice(rowStart, result.start);
  const suffix = source.slice(result.end, rowEnd);
  if (newRow.length >= prefix.length + suffix.length && newRow.startsWith(prefix) && newRow.endsWith(suffix)) {
    const replacement = newRow.slice(prefix.length, newRow.length - suffix.length);
    const tableRule = fine !== null && result.rule === "selection" ? "selection" : "cell";
    safeEmit(telemetry, "web.suggest.table_anchor", { rule: tableRule });
    return {
      op: replacement === "" ? "delete" : "replace",
      anchor: result.quote,
      ...(replacement === "" ? {} : { replacement }),
      spliceByteOffset: result.end,
      blockFallback: false,
      tableRule,
    };
  }
  const row = tableSafeAnchor(source, { start: rowStart, end: rowEnd }, regions);
  if (row.status === "anchor" && row.rule === "row") return rowDescriptor(row.quote, row.end);
  return refuse(TABLE_AMBIGUOUS_ROW_REASON, telemetry);
}

/**
 * #1456 (one-model editor U3.1): true when a suggestion in top-level block
 * `top` is anchored on its minimal changed span (`snapshotChangedSpan`, as an
 * arm-3 `reprojected` block is) rather than a fine anchor. Not the #1458
 * code-block `anchorsWhole`. The constructs: a code span's remembered fence
 * and padding (or a fence longer than one tick, which any span holding a
 * backtick has), a strike's `~` delimiters, an inline HTML token's raw bytes,
 * a literal autolink the anchor could extend. One clause per reason.
 *
 * #1462 (U6) maps every position in these blocks exactly from node spans
 * (pm-node-spans.ts), so this gate is no longer needed for correctness of the
 * offset; it stays because lifting it moves these regions from changed-span
 * anchors to fine ones and so changes wire bodies. Retiring it is a
 * follow-up issue.
 */
export function anchorsByChangedSpan(top: PMNode): boolean {
  let whole = false;
  top.descendants((node) => {
    if (whole) return false;
    whole =
      node.type.name === "htmlInline" ||
      node.marks.some((mark) => mark.type.name === "code" && (mark.attrs["mdTicks"] != null || mark.attrs["mdPad"] != null)) ||
      // A code span holding a backtick is written with a longer fence even in
      // the library's own form (`` `` `tick `` ``), so its fence backticks
      // are occurrences of the content's.
      (node.isText && (node.text ?? "").includes("`") && node.marks.some((mark) => mark.type.name === "code")) ||
      node.marks.some((mark) => mark.type.name === "link" && mark.attrs["mdAutolink"] === "literal") ||
      node.marks.some((mark) => mark.type.name === "strike");
    return !whole;
  });
  return whole;
}

// --- #1456: the minimal changed span of a block the fine anchor cannot count ----------------

/**
 * The descriptor for a region in an arm-3 (`reprojected`) or `anchorsByChangedSpan`
 * block. The block's new bytes R are written as an Edit save would write them
 * (`spliceSerializeBlock` around the original node, so untouched bytes stay
 * the source's; it falls back to the whole-block render itself), diffed
 * against the block's slice B, and the changed span snapped out of every
 * source token (pm-suggest-min-span.ts). Accepting the quote then yields
 * exactly R, and two regions that do not touch quote disjoint spans.
 *
 * - a span that changes bytes: `replace` (or `delete` when nothing replaces
 *   it), its tail the span's end;
 * - a pure insert: `insert` after the word before it, or (at a line's start,
 *   right after a comment) `replace` of the word after it, as the fine path's
 *   insert does;
 * - `blockFallback: true` only when the span is the whole block.
 *
 * A span that would quote a marker envelope is refused with
 * `PROSE_MARKER_SUGGEST_REASON` (#1466): the host refuses a quote holding
 * one, and a suggestion must never carry a comment's bytes. A refusal, not
 * null: null reads as a dissolved region, which the flush drops unseen.
 *
 * #1466: also the narrower anchor a prose whole-block fallback takes when the
 * block holds a marker envelope (`snapshotRegionUnchecked`'s
 * `proseWholeBlock`).
 */
function snapshotChangedSpan(
  doc: PMNode,
  region: PendingRegion,
  parse: ParseResult,
  block: PmBlockRange,
  commentRegions: readonly CommentRegion[],
  telemetry?: Telemetry
): SuggestSnapshotOutcome {
  const slice = parse.source.slice(block.from, block.to);
  const resultTop = applyRegionTop(doc, region);
  if (resultTop === null) return null;
  let next: string;
  try {
    const original = region.blockIndex < parse.doc.childCount ? parse.doc.child(region.blockIndex) : null;
    next =
      original !== null && original.type === resultTop.type
        ? spliceSerializeBlock(resultTop, original, slice, doc.type.schema)
        : serializeBlockNode(resultTop);
  } catch (err) {
    console.error("[pm-suggest-payload] snapshotChangedSpan: serializing the block failed", err);
    return null;
  }
  const atoms = tokenAtoms(slice);
  const span = minimalChangedSpan(slice, next, atoms);
  if (span === null) {
    console.error("[pm-suggest-payload] snapshotChangedSpan: the region changes no source bytes — nothing to suggest");
    return null;
  }
  const touchesComment = (start: number, end: number): boolean =>
    commentRegions.some((r) => r.start < block.from + end && r.end > block.from + start);
  if (touchesComment(span.start, span.end)) {
    console.error("[pm-suggest-payload] snapshotChangedSpan: the changed span holds a marker envelope — refused");
    return { refused: true, reason: PROSE_MARKER_SUGGEST_REASON };
  }

  // [start, end) of B is the quote; R holds `next.slice(start, end + delta)`
  // in its place (B and R agree outside it), however far it grows.
  const delta = next.length - slice.length;
  let start = span.start;
  let end = span.end;
  const blockComments = findCommentRegions(slice);
  if (start === end) {
    // A pure insert: quote the word beside it.
    const context = insertContext(slice, start, atoms, blockComments);
    if (context === null) {
      console.error("[pm-suggest-payload] snapshotChangedSpan: no text beside the insert to quote — unmappable");
      return null;
    }
    start = context.start;
    end = context.end;
  }
  // The host places a suggestion's envelope after its paragraph and resolves
  // the quote to the occurrence nearest it, so a quote that repeats could
  // edit another occurrence: grow it a word at a time, left first (an insert
  // stays an insert), until it occurs once outside comments (as the fine
  // path's #1156 snap keeps a unique window unique), never into an envelope.
  const unique = (s: number, e: number): boolean =>
    countOutsideComments(parse.source, slice.slice(s, e), commentRegions) === 1;
  while (!unique(start, end)) {
    const left = growWord(slice, start, "left", atoms, blockComments);
    if (left !== start) {
      start = left;
      continue;
    }
    const right = growWord(slice, end, "right", atoms, blockComments);
    if (right === end) break;
    end = right;
  }
  // #1532: growth stalled (a marker envelope on each side, or one and the
  // block's edge) with the quote still repeating. An earlier occurrence never
  // wins the host's accept, nor does a later one ending past where the host
  // splices the envelope; a later one ending before it would (#1511), editing
  // bytes the author never touched. The quote cannot grow past the envelope,
  // so only that region is refused (`laterOccurrenceWinsAccept`).
  if (!unique(start, end) && laterOccurrenceWinsAccept(parse.source, block.from + start, block.from + end, commentRegions)) {
    console.error("[pm-suggest-payload] snapshotChangedSpan: a marker stops the quote short of unique — refused");
    return { refused: true, reason: PROSE_MARKER_SUGGEST_REASON };
  }
  if (touchesComment(start, end)) {
    console.error("[pm-suggest-payload] snapshotChangedSpan: the quote would hold a marker envelope — refused");
    return { refused: true, reason: PROSE_MARKER_SUGGEST_REASON };
  }

  const oldMid = slice.slice(start, end);
  const newMid = next.slice(start, end + delta);
  const whole = start === 0 && end === slice.length;
  const tail = block.from + end; // TAIL, per SuggestPayloadDescriptor's convention
  if (whole) safeEmit(telemetry, "web.suggest.block_fallback", { op: "replace" });
  if (newMid === "") return { op: "delete", anchor: oldMid, spliceByteOffset: tail, blockFallback: whole };
  // Bytes added after an untouched quote: an insert, painted after it.
  if (newMid.length > oldMid.length && newMid.startsWith(oldMid)) {
    return { op: "insert", anchor: oldMid, replacement: newMid.slice(oldMid.length), spliceByteOffset: tail, blockFallback: whole };
  }
  return { op: "replace", anchor: oldMid, replacement: newMid, spliceByteOffset: tail, blockFallback: whole };
}

// --- Main entry point -----------------------------------------------------------------------

/**
 * Pure + deterministic: same (doc, region, parse) -> same descriptor. Returns
 * null when the region has neither del nor ins content (dissolved by an
 * undo, say).
 */
export function snapshotRegionPayload(
  doc: PMNode,
  region: PendingRegion,
  parse: ParseResult,
  telemetry?: Telemetry
): SuggestPayloadDescriptor | null {
  const outcome = snapshotRegion(doc, region, parse, telemetry);
  return outcome !== null && "refused" in outcome ? null : outcome;
}

/**
 * `snapshotRegionPayload` with the refusal kept (#1172 Unit 5): a region in a
 * table cell that no table-safe quote can anchor answers
 * `SuggestSnapshotRefusal` rather than null, so the flush controller can
 * tell the person why nothing was submitted. Everything else is the
 * descriptor, or null for a dissolved region.
 */
/** #1458 verify: a suggestion in code whose quote or replacement holds `-->`, which no marker can carry. */
export const CODE_COMMENT_SUGGEST_REASON =
  "This code holds an HTML comment end (-->), which a suggestion can't carry. Edit the code directly instead.";

/**
 * #1466: a prose suggestion no quote can express without carrying a marker
 * envelope (a comment's or another suggestion's, or any HTML comment end
 * `-->`), which the host refuses in a marker body. Shown while the marks are
 * still on screen and after leaving Suggest strips them, so it says the
 * change was not sent.
 */
export const PROSE_MARKER_SUGGEST_REASON =
  "This change runs into a comment or suggestion marker (or an HTML comment end, -->), which a suggestion can't quote, so it wasn't sent. Comment on the text instead, or make the change in Edit.";

export function snapshotRegion(
  doc: PMNode,
  region: PendingRegion,
  parse: ParseResult,
  telemetry?: Telemetry
): SuggestSnapshotOutcome {
  const outcome = snapshotRegionUnchecked(doc, region, parse, telemetry);
  // #1458 verify: a marker's body may not contain `-->` (the host's
  // serializeMarker injection guard refuses it), so a suggestion whose quote
  // or replacement holds one could never be stored: the add answered
  // bad_request. In code `-->` is ordinary text; #1466: in prose it is a
  // marker envelope the quote could not avoid (`proseWholeBlock`), or literal
  // text. Either way it is refused here, with a reason, never sent to be
  // refused unseen. The one place that guarantees no descriptor carries it.
  if (
    outcome !== null &&
    !("refused" in outcome) &&
    (outcome.anchor.includes("-->") || (outcome.replacement ?? "").includes("-->"))
  ) {
    const inCode =
      region.blockIndex >= 0 && region.blockIndex < doc.childCount && doc.child(region.blockIndex).type.name === "codeBlock";
    return { refused: true, reason: inCode ? CODE_COMMENT_SUGGEST_REASON : PROSE_MARKER_SUGGEST_REASON };
  }
  return outcome;
}

function snapshotRegionUnchecked(
  doc: PMNode,
  region: PendingRegion,
  parse: ParseResult,
  telemetry?: Telemetry
): SuggestSnapshotOutcome {
  let delText = "";
  let insText = "";
  for (const seg of region.segments) {
    if (seg.kind === "del") delText += seg.text;
    else insText += seg.text;
  }
  if (delText === "" && insText === "") return null;

  const block = parse.blocks[region.blockIndex];
  if (block === undefined) {
    console.error("[pm-suggest-payload] snapshotRegionPayload: region.blockIndex out of range in parse — unreachable");
    return null;
  }
  if (region.blockIndex < 0 || region.blockIndex >= doc.childCount) {
    console.error("[pm-suggest-payload] snapshotRegionPayload: region.blockIndex out of range in doc — unreachable");
    return null;
  }
  const top = doc.child(region.blockIndex);
  if (top.isAtom) {
    console.error(
      `[pm-suggest-payload] snapshotRegionPayload: region inside a top-level ${top.type.name} atom — unreachable`
    );
    return null;
  }

  // #1172 Unit 5: a region in a table cell takes the table-safe path — never
  // the whole-block fallback, which would replace the table.
  const topPos = topPosOf(doc, region.blockIndex);
  const cellTb = findTextblockWithin(top, topPos, region.from);
  if (cellTb !== null && CELL_ROLES.has(cellTb.node.type.spec["tableRole"] as string)) {
    return snapshotTableCellRegion(
      doc,
      region,
      parse,
      { node: top, pos: topPos, index: region.blockIndex },
      cellTb,
      block,
      delText,
      insText,
      telemetry
    );
  }

  const commentRegions = findCommentRegions(parse.source);
  const blockSlice = parse.source.slice(block.from, block.to);

  // The whole-block replace (#1458: a code block that anchors whole, and the
  // fine path's last resort below): the block's slice for the block with this
  // region applied. Always `op: "replace"`, so the wire carries the
  // replacement (a `delete` payload carries none).
  const wholeBlock = (): SuggestSnapshotOutcome => {
    const replacement = applyRegion(doc, region);
    if (replacement === null) return null;
    safeEmit(telemetry, "web.suggest.block_fallback", { op: "replace" });
    return { op: "replace", anchor: blockSlice, replacement, spliceByteOffset: block.to, blockFallback: true };
  };
  // #1458: a code block anchors whole when no position in it maps exactly
  // (`anchorsWhole`: indented, CRLF, empty, or arm 3) or when the suggestion
  // would change its fence. A code block never takes #1456's changed-span
  // path below: its text is verbatim source, and its whole-block
  // replacement carries the fence.
  if (top.type.name === "codeBlock" && (anchorsWhole(block, top, parse.source) || codeFenceWouldChange(doc, region, top, blockSlice))) {
    return wholeBlock();
  }

  // #1458 verify: in a fenced LF code block the region's source range is
  // exact (`codeBlockSourceOffset`), never searched for. The host, though,
  // moves a marker out of fenced code to after the block and accepts by the
  // quote's occurrence NEAREST the marker, so a quote that also occurs
  // elsewhere (a `}` line, a newline, the fence itself) could be applied to
  // the wrong bytes. So the quote is the edited text when it occurs once in
  // the document, else the whole code line(s) the region sits on when those
  // occur once, else the whole block. A range that meets code text written
  // like an HTML comment takes the whole block too.
  if (top.type.name === "codeBlock") {
    const insName = doc.type.schema.marks["suggestIns"]?.name ?? "suggestIns";
    const source = parse.source;
    const start = codeBlockSourceOffset(top, topPos, region.from, block, insName);
    const end = start + delText.length;
    if (meetsCommentRegion(commentRegions, start, end) || source.slice(start, end) !== delText) return wholeBlock();
    const occursOnce = (quote: string): boolean =>
      quote !== "" && countOutsideComments(source, quote, commentRegions) === 1;
    if (occursOnce(delText)) {
      const op: "replace" | "delete" = insText !== "" ? "replace" : "delete";
      return {
        op,
        anchor: delText,
        ...(op === "replace" ? { replacement: insText } : {}),
        spliceByteOffset: end,
        blockFallback: false,
      };
    }
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    const newline = source.indexOf("\n", end);
    const lineEnd = Math.min(newline === -1 ? block.to : newline, block.to);
    const line = source.slice(lineStart, lineEnd);
    if (lineStart > block.from && occursOnce(line)) {
      return {
        op: "replace",
        anchor: line,
        replacement: source.slice(lineStart, start) + insText + source.slice(end, lineEnd),
        spliceByteOffset: lineEnd,
        blockFallback: false,
      };
    }
    return wholeBlock();
  }

  // #1466: the prose whole-block replace. A block that holds a marker
  // envelope (a comment chip, another suggestion's envelope in a list, any
  // `-->`) cannot be quoted whole: the host refuses a marker body holding
  // `-->`. Such a block is anchored instead on the minimal span the region's
  // new bytes change (`snapshotChangedSpan`, as an arm-3 block is), which
  // never quotes an envelope and whose accept yields exactly the block with
  // the region applied; when that span itself meets an envelope (the edit
  // straddles a chip) the region is refused with the reason. A block without
  // one keeps the whole-block replace, byte for byte.
  const proseWholeBlock = (): SuggestSnapshotOutcome => {
    if (!blockSlice.includes("-->")) return wholeBlock();
    return (
      snapshotChangedSpan(doc, region, parse, block, commentRegions, telemetry) ?? {
        refused: true,
        reason: PROSE_MARKER_SUGGEST_REASON,
      }
    );
  };

  // #1455: an arm-3 block cannot be anchored inside (`computeOffset` answers
  // null for it). #1456: nor did the pre-#1462 estimate in a block holding
  // bytes it could not count (`anchorsByChangedSpan`). Every region in such a
  // block — delete, replace or pure insert — is anchored on the minimal span
  // its new bytes change (`snapshotChangedSpan`), not on the whole block.
  // The gate is unchanged in U6 so wire bodies stay put; lifting it is a
  // follow-up.
  if (block.reprojected === true || anchorsByChangedSpan(top)) {
    return snapshotChangedSpan(doc, region, parse, block, commentRegions, telemetry);
  }

  // #1462: the region's start comes from node spans, exactly, or not at all.
  // A region outside any textblock was never reachable (logged, null, as
  // before); a start that does not map takes the whole-block replace.
  if (findTextblockWithin(top, topPos, region.from) === null) {
    console.error("[pm-suggest-payload] snapshotRegionPayload: could not locate region.from — unreachable");
    return null;
  }
  // A deletion starts where its first deleted unit's own bytes start (after
  // an opening `**` at a boundary); an insertion sits where text typed there
  // is written (before a closing `**`).
  const start = computeOffset(doc, region.from, parse, delText !== "" ? "after" : "before")?.offset ?? null;

  if (delText !== "") {
    // The fine anchor is D itself, iff the source holds exactly D at the
    // region's start; otherwise D crossed a node, a delimiter or an escape,
    // or the start did not map. The whole-block fallback is always
    // `op: "replace"`: it carries the block with the region applied, and the
    // wire drops a `delete`'s replacement (pm-suggest-flush.ts
    // `payloadFromDescriptor`), so a `delete` here deleted the whole block on
    // accept (#1458 verify).
    if (start === null || parse.source.slice(start, start + delText.length) !== delText) return proseWholeBlock();
    // The deleted units' own source extent must be exactly D, too: a D holding
    // a soft wrap's `\n` matches the bytes at its start, but the wrap runs on
    // through the next line's container prefix (`> `, a list indent), which
    // the quote would leave in the joined line. So the region's END (after
    // its last deleted unit) must map to start + |D|.
    if (deletedEndOffset(doc, region, parse) !== start + delText.length) return proseWholeBlock();
    // A deletion of a delimited inline node's whole content (`**bold**`'s
    // `bold`, an inline code's value, a link's text, nested pairs emptied
    // together) would leave the delimiters as literal text (`****`); one at
    // the content's edge may leave them no longer flanking what remains
    // (`**bold **`). #1482: so may a replacement there (typing a space over
    // `text` in `**bold text**`), and an edit just outside a node that
    // changes the character beside its delimiters (`word _em_` losing its
    // space: an intraword `_` neither opens nor closes). The whole-block
    // replace is serialized, which writes the mark correctly. An edit whose
    // real accept keeps the block's meaning (`word *em*` without its space)
    // or, for a replacement, its syntax (typing over a whole content) stays
    // fine.
    const end = start + delText.length;
    const touch = delimitedDeleteTouch(doc, region.from, parse, start, end);
    if (insText === "") {
      if (touch === "covers") return proseWholeBlock();
      if (touch !== null && !fineDeleteKeepsMeaning(doc, region, block, blockSlice, start, end)) return proseWholeBlock();
    } else if (touch !== null && !fineEditKeepsSyntax(block, blockSlice, start, end, insText)) {
      return proseWholeBlock();
    }
    // #1511: D that occurs again later in its block would be accepted there
    // (the host resolves by the envelope after the paragraph): widen the
    // quote until it cannot, or take the whole block.
    const widened = widenPastLaterOccurrences(parse.source, block, start, end, commentRegions);
    if (widened === null) return proseWholeBlock();
    if (widened.start !== start || widened.end !== end) {
      return widenedDescriptor(parse.source, widened, start, end, insText);
    }
    const op: "replace" | "delete" = insText !== "" ? "replace" : "delete";
    return {
      op,
      anchor: delText,
      ...(op === "replace" ? { replacement: insText } : {}),
      spliceByteOffset: start + delText.length, // TAIL, per SuggestPayloadDescriptor's convention
      blockFallback: false,
    };
  }

  // Pure insert (delText === "", insText !== "").
  if (start === null) return proseWholeBlock();
  const insertionPoint = start;
  // #1482: an insertion at a delimited node's content edge or beside its
  // delimiters (a space typed at the end of `**bold**`) can stop them
  // flanking, as a deletion there can; the real accept is judged the same way.
  if (
    delimitedDeleteTouch(doc, region.from, parse, insertionPoint, insertionPoint) !== null &&
    !fineEditKeepsSyntax(block, blockSlice, insertionPoint, insertionPoint, insText)
  ) {
    return proseWholeBlock();
  }
  // #1511 verify: in a list, an insert's windows stay inside the item that
  // holds the insertion point (`placementScope`): a window reaching back into
  // the item before loses the host's in-item placement, and its envelope then
  // splits the list while the suggestion is pending. Only where the host
  // places in that item (`hostPlacesInItem`); otherwise (#1514 verify: a last
  // item with no newline after it) the block's windows, as before.
  const itemScope = placementScope(parse.source, block, insertionPoint, insertionPoint);
  let windowBlock: PmBlockRange = { ...block, ...itemScope };
  if (itemScope !== block && !hostPlacesInItem(parse.source, windowBlock, insertionPoint, commentRegions)) {
    windowBlock = block;
  }
  const preceding = computeInsertAnchorWindow(parse.source, windowBlock, insertionPoint, commentRegions);
  if (preceding.anchor !== "") {
    // #1511: a window that occurs again later in the block would take the
    // insert there; grown only leftward it stays an insert.
    const widened = widenPastLaterOccurrences(parse.source, block, preceding.start, insertionPoint, commentRegions);
    if (widened === null) return proseWholeBlock();
    if (widened.end !== insertionPoint) return widenedDescriptor(parse.source, widened, insertionPoint, insertionPoint, insText);
    if (widened.start !== preceding.start) {
      return {
        op: "insert",
        anchor: parse.source.slice(widened.start, insertionPoint),
        replacement: insText,
        spliceByteOffset: insertionPoint,
        blockFallback: false,
      };
    }
    return {
      op: "insert",
      anchor: preceding.anchor,
      replacement: insText,
      // TAIL of the anchor === the insertion point itself (the window ends there by construction).
      spliceByteOffset: insertionPoint,
      blockFallback: false,
    };
  }

  // Preceding window is empty (block/doc start, or immediately after a
  // marker envelope that fills the whole preceding window) — an
  // `insert`/`anchor:""` descriptor here would be permanently un-acceptable
  // (the daemon orphans any accept whose stored anchor is ""). Fall back to
  // the FOLLOWING window instead: emit a `replace` whose anchor is the
  // source text right after the insertion point, and whose replacement
  // splices the typed text before that anchored tail — accept then yields
  // exactly "source with insText spliced at the caret point".
  const following = computeInsertFollowingWindow(parse.source, windowBlock, insertionPoint, commentRegions);
  if (following.anchor !== "") {
    // #1511: the same for a following window that occurs again later.
    const widened = widenPastLaterOccurrences(parse.source, block, insertionPoint, following.end, commentRegions);
    if (widened === null) return proseWholeBlock();
    if (widened.start !== insertionPoint || widened.end !== following.end) {
      return widenedDescriptor(parse.source, widened, insertionPoint, insertionPoint, insText);
    }
    return {
      op: "replace",
      anchor: following.anchor,
      replacement: insText + following.anchor,
      spliceByteOffset: following.end, // TAIL of the anchor
      blockFallback: false,
    };
  }

  // Last resort: NEITHER window has any text — a fully empty block/doc.
  // Keep the plain `insert`/`anchor:""` shape. KNOWN V1 LIMITATION: the
  // daemon (apps/daemon/src/docs/markers.ts's decideSuggestion) unconditionally
  // orphans an accept whose stored anchor is "", so a card produced by this
  // corner can never be accepted — surfaced to hardening QA, not fixed here
  // (fixing it would require a daemon change, out of scope).
  return {
    op: "insert",
    anchor: "",
    replacement: insText,
    spliceByteOffset: insertionPoint,
    blockFallback: false,
  };
}
