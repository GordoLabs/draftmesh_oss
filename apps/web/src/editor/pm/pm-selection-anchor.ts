// Popup parity on the ProseMirror suggest surface: maps a PM selection (or a
// single containing-block position) to a Phase-1 AnchorHint
// (verbatim SOURCE quote + spliceByteOffset), using the SAME position-mapping
// mechanism pm-suggest-payload.ts uses internally (`pmPositionToSourceOffset`)
// — never a fresh PM-position -> source-offset walk. Pure: no view/DOM/network
// access, every function here is a pure function of (doc, range, parse).
//
// `spliceByteOffset` here follows the popup composer's START convention
// (selection-anchor.ts's `AnchorHint`, mirrored by annotation-controller.ts's
// `anchorFromCurrentSelection`/`anchorFromBlockRange`) — NOT the TAIL
// convention pm-suggest-payload.ts's `SuggestPayloadDescriptor` uses for
// suggestion accept/reject. See that file's header comment for why those two
// conventions differ; this module feeds the comment/suggestion popup, so it
// follows the popup's convention.
import type { Node as PMNode } from "@tiptap/pm/model";
import { findCommentRegions } from "@draftmesh/contracts";

import type { AnchorHint } from "../../workspaces/selection-anchor";
import { anchorFromBlockRange } from "../anchor-hints";
import type { ParseResult } from "./md-to-pm";
import { codeBlockAttrsOf, codeBlockContentRange, serializeCodeBlock } from "./pm-code-block";
import { CODE_COMMENT_SUGGEST_REASON, pmPositionToSourceOffset, pmReprojectedBlockIndex } from "./pm-suggest-payload";

export type PmAnchorFailureReason =
  | "empty" // collapsed selection
  | "multi-block" // endpoints map into different top-level blocks
  | "unmappable" // an endpoint cannot be mapped (island, arm-3 block, non-prose, mapping returned null)
  | "marker-span" // the range contains a markerChip node, or its mapped source slice intersects a marker-comment region
  | "pending-region"; // the range intersects text carrying suggestIns/suggestDel marks (user's own pending edit)

export type PmAnchorResult =
  | { ok: true; hint: AnchorHint }
  | { ok: false; reason: PmAnchorFailureReason };

const PENDING_MARK_NAMES = new Set(["suggestIns", "suggestDel"]);

/** True when a text node in `doc`'s [from,to) carries a pending suggestIns/suggestDel mark. */
function hasPendingMark(doc: PMNode, from: number, to: number): boolean {
  let found = false;
  doc.nodesBetween(from, to, (node) => {
    if (found) return false;
    if (node.isText && node.marks.some((m) => PENDING_MARK_NAMES.has(m.type.name))) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

/** True when `doc`'s [from,to) contains a markerChip node. */
function hasMarkerChip(doc: PMNode, from: number, to: number): boolean {
  let found = false;
  doc.nodesBetween(from, to, (node) => {
    if (found) return false;
    if (node.type.name === "markerChip") {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

/** True when any HTML-comment marker region in `parse.source` overlaps `[fromOff, toOff)`. */
function overlapsCommentRegion(source: string, fromOff: number, toOff: number): boolean {
  return findCommentRegions(source).some((r) => r.start < toOff && r.end > fromOff);
}

/**
 * Fine-grained anchor: the verbatim SOURCE slice between the mapped
 * endpoints of a PM selection `[from, to)`. Fails closed (a typed reason,
 * never a thrown error) for every case the popup composer's CM6 selection
 * path didn't have to handle: a collapsed selection, endpoints landing in
 * different top-level blocks, an endpoint that can't be mapped at all (an
 * island), or a range touching a marker chip / marker-comment region / the
 * user's own not-yet-submitted suggestIns/suggestDel edit.
 */
export function pmSelectionToAnchor(
  doc: PMNode,
  from: number,
  to: number,
  parse: ParseResult
): PmAnchorResult {
  if (from === to) return { ok: false, reason: "empty" };

  if (hasPendingMark(doc, from, to)) return { ok: false, reason: "pending-region" };
  if (hasMarkerChip(doc, from, to)) return { ok: false, reason: "marker-span" };

  const start = pmPositionToSourceOffset(doc, from, parse);
  const end = pmPositionToSourceOffset(doc, to, parse);
  if (start === null || end === null) return { ok: false, reason: "unmappable" };
  if (start.blockIndex !== end.blockIndex) return { ok: false, reason: "multi-block" };

  const fromOff = start.offset;
  const toOff = end.offset;
  if (fromOff >= toOff) return { ok: false, reason: "unmappable" };

  if (overlapsCommentRegion(parse.source, fromOff, toOff)) return { ok: false, reason: "marker-span" };
  // #1458: a fenced code block's offsets are computed from its live text, not
  // searched for, so they are trusted only while that text is the source's.
  if (doc.resolve(from).parent.type.name === "codeBlock" && doc.textBetween(from, to) !== parse.source.slice(fromOff, toOff)) {
    return { ok: false, reason: "unmappable" };
  }

  return { ok: true, hint: { quote: parse.source.slice(fromOff, toOff), spliceByteOffset: fromOff } };
}

/**
 * Containing-block fallback anchor for comments: mirrors
 * `annotation-controller.ts`'s `anchorFromBlockRange` block-hover semantics
 * exactly (reused directly, not reimplemented) — quote is the containing
 * block's own verbatim source slice, truncated per
 * `BLOCK_COMMENT_QUOTE_MAX_CHARS`; `spliceByteOffset` is the block's source
 * start. Null when `pos` doesn't map into an editable block (an island).
 *
 * #1455: an arm-3 (`reprojected`) block maps no position inside it
 * (`pmPositionToSourceOffset` is null there), so its anchor is built from the
 * block's own range and raw slice directly, as an island's is (#1187
 * `islandCommentAnchor`): the whole block stays commentable.
 */
export function pmContainingBlockAnchor(doc: PMNode, pos: number, parse: ParseResult): AnchorHint | null {
  const reprojected = pmReprojectedBlockIndex(doc, pos, parse);
  const blockIndex = reprojected ?? pmPositionToSourceOffset(doc, pos, parse)?.blockIndex;
  if (blockIndex === undefined) return null;
  const block = parse.blocks[blockIndex];
  if (block === undefined) return null;
  return anchorFromBlockRange(parse.source, block.from, block.to);
}

/**
 * #1455: the whole-block anchor a Comment or Ask takes when its fine anchor
 * is `unmappable` because the selection sits in an arm-3 (`reprojected`)
 * block: both `from` and `to` in the SAME such block (a selection running
 * from it into another block is refused, never widened across blocks). Null
 * for every other unmappable selection, which stays refused.
 */
export function pmReprojectedSelectionAnchor(doc: PMNode, from: number, to: number, parse: ParseResult): AnchorHint | null {
  const start = pmReprojectedBlockIndex(doc, from, parse);
  if (start === null || pmReprojectedBlockIndex(doc, to, parse) !== start) return null;
  return pmContainingBlockAnchor(doc, from, parse);
}

/** #1458: a code selection's quote is no longer in its code block when the suggestion is submitted. */
export const CODE_SUGGEST_MOVED_REASON = "This code changed while you were writing. Select the text again to suggest an edit.";

/** A composer payload, as `SuggestionComposer` submits it. */
export type CodeSuggestPayload = { op: "replace"; replacement: string } | { op: "delete" } | { op: "insert"; replacement: string };

/**
 * #1458: the anchor and payload a selection-menu "Suggest edit" in a fenced
 * code block submits. The selection's fine anchor holds while accepting it
 * leaves the block exactly as the editor would write it (the typed text
 * closes no fence) and its quote occurs once in the document (the host moves
 * a marker out of fenced code and accepts the occurrence nearest the marker).
 * Otherwise the suggestion becomes the whole-block replace: the block's slice
 * for the block with the edit applied, its fence lengthened where the text
 * needs it (`serializeCodeBlock`). Refused when either side would hold `-->`,
 * which no marker can carry. Null when the quote is not (or no longer) in a
 * code block's content: at open, the payload goes as composed; at submit, a
 * code-origin composer refuses (`CODE_SUGGEST_MOVED_REASON`).
 */
export function pmCodeSuggestRewrite(
  parse: ParseResult,
  hint: AnchorHint,
  payload: CodeSuggestPayload
): { anchor: AnchorHint; payload: CodeSuggestPayload } | { refused: string } | null {
  const source = parse.source;
  const regions = findCommentRegions(source);
  // The composer's hint was taken before pending Suggest-mode typing was
  // flushed: a marker written above it since shifts it. Re-locate the quote
  // at its occurrence nearest the old offset, as the host does.
  let start = hint.spliceByteOffset;
  if (source.slice(start, start + hint.quote.length) !== hint.quote) {
    let best = -1;
    for (let at = source.indexOf(hint.quote); at !== -1 && hint.quote !== ""; at = source.indexOf(hint.quote, at + 1)) {
      if (regions.some((r) => at >= r.start && at < r.end)) continue;
      if (best === -1 || Math.abs(at - hint.spliceByteOffset) < Math.abs(best - hint.spliceByteOffset)) best = at;
    }
    if (best === -1) return null;
    start = best;
  }
  const anchor: AnchorHint = { ...hint, spliceByteOffset: start };
  const end = start + anchor.quote.length;
  const index = parse.blocks.findIndex((b) => b.editable && b.from <= start && end <= b.to);
  if (index === -1 || index >= parse.doc.childCount) return null;
  const node = parse.doc.child(index);
  const block = parse.blocks[index]!;
  if (node.type.name !== "codeBlock") return null;
  const content = codeBlockContentRange(codeBlockAttrsOf(node), node.textContent);
  const contentFrom = block.from + content.from;
  const contentTo = block.from + content.to;
  if (start < contentFrom || end > contentTo || source.slice(start, end) !== anchor.quote) return null;
  const typed = payload.op === "delete" ? "" : payload.op === "insert" ? anchor.quote + payload.replacement : payload.replacement;
  const text = source.slice(contentFrom, start) + typed + source.slice(end, contentTo);
  const edited = node.type.create(node.attrs, text === "" ? [] : [node.type.schema.text(text)]);
  const written = serializeCodeBlock(edited);
  const blockSlice = source.slice(block.from, block.to);
  let occurrences = 0;
  for (let at = source.indexOf(anchor.quote); at !== -1 && occurrences < 2; at = source.indexOf(anchor.quote, at + 1)) {
    if (!regions.some((r) => at >= r.start && at < r.end)) occurrences++;
  }
  const fine = source.slice(block.from, start) + typed + source.slice(end, block.to);
  if (written === fine && occurrences === 1 && !anchor.quote.includes("-->") && !typed.includes("-->")) {
    return { anchor, payload };
  }
  if (blockSlice.includes("-->") || written.includes("-->")) return { refused: CODE_COMMENT_SUGGEST_REASON };
  return { anchor: { quote: blockSlice, spliceByteOffset: block.from }, payload: { op: "replace", replacement: written } };
}
