// Where a marker's anchored text sits in the PROJECTED document: one rule,
// shared by the focused-anchor cue (pm-focused-anchor.ts) and the margin
// geometry (margin-geometry.ts, #1460 U4), so a margin badge always sits beside
// the words the focused cue lights up.
//
// The mapping walks the textblocks, concatenates each one's inline text with no
// separator, and matches the anchor's occurrence — what `pm-suggestion-decor.ts`
// does for a suggestion's anchor. The occurrence is chosen by
// `occurrenceIndexIn` over the SOURCE, so a phrase that repeats resolves to the
// sentence the comment is about, never simply the first match.
//
// Pure: no view, no DOM, and never a hydration — a caller that needs a pending
// block projected first (the focused cue) does that itself.
import type { Node as PMNode } from "@tiptap/pm/model";
import { findCommentRegions, type Annotation } from "@draftmesh/contracts";
import type { Nodes as MdastNode } from "mdast";

import { anchorRangeFor } from "../../workspaces/anchor-range";
import type { ParseResult, PmBlockRange } from "./md-to-pm";
import { occurrenceIndexIn, stripInlineMarkdown } from "./suggestion-spans";
import { parseBlockMdast } from "./pm-mdast";
import { pmPositionToSourceOffset } from "./pm-suggest-payload";

/** One run of projected text inside a textblock, at its own absolute PM position. */
interface BlockRun {
  text: string;
  pmStart: number;
  /** Absolute PM position just past this run's node. */
  pmEnd: number;
}

interface BlockText {
  runs: BlockRun[];
  text: string;
}

/**
 * Every textblock's text plus the per-run position map, in document order.
 * `offset` is the absolute position of `node`'s content start (0 for a doc).
 *
 * Text nodes contribute their characters one PM position each; an `image` atom
 * contributes its ALT text behind a single position (the renderer shows the
 * alt, and pm-suggestion-decor's walk counts it, so this one must too or the
 * two disagree about which occurrence is which); every other inline atom
 * (`markerChip`) contributes no text at all — which is right, since a marker's
 * envelope is not prose and never appears in an anchor's rendered form.
 */
function collectTextBlocks(node: PMNode, offset = 0): BlockText[] {
  const blocks: BlockText[] = [];
  const visit = (child: PMNode, pos: number): boolean => {
    if (!child.isTextblock) return true;
    const runs: BlockRun[] = [];
    child.content.forEach((inline, inlineOffset) => {
      const pmStart = pos + 1 + inlineOffset;
      if (inline.isText) {
        const text = inline.text ?? "";
        runs.push({ text, pmStart, pmEnd: pmStart + text.length });
        return;
      }
      if (inline.type.name === "image") {
        const alt = typeof inline.attrs["alt"] === "string" ? inline.attrs["alt"] : "";
        if (alt.length > 0) runs.push({ text: alt, pmStart, pmEnd: pmStart + inline.nodeSize });
      }
    });
    blocks.push({ runs, text: runs.map((r) => r.text).join("") });
    return false;
  };
  if (node.isTextblock) visit(node, offset - 1);
  else node.descendants((child, pos) => visit(child, offset + pos));
  return blocks;
}

/**
 * A local offset into `block.text` as an absolute PM position.
 *
 * An ATOM run (an image's alt) has no interior positions: an offset inside it
 * clamps to the atom's own boundary, which keeps the mapping monotonic and
 * means a match that merely touches an image covers the whole image — the only
 * thing a decoration over an atom can honestly mean.
 */
function localOffsetToPmPos(block: BlockText, offset: number): number {
  let acc = 0;
  for (const run of block.runs) {
    if (offset <= acc + run.text.length) {
      const isAtomRun = run.pmEnd - run.pmStart !== run.text.length;
      if (isAtomRun) return offset <= acc ? run.pmStart : run.pmEnd;
      return run.pmStart + (offset - acc);
    }
    acc += run.text.length;
  }
  const last = block.runs[block.runs.length - 1];
  return last ? last.pmEnd : 0;
}

/**
 * The `occurrenceIndex`th (0-based) occurrence of `needle` across `blocks`, in
 * document order. Matches never cross a block boundary — an anchor is
 * block-local. Falls back to the first occurrence anywhere when there are fewer
 * than `occurrenceIndex + 1`; null only when `needle` occurs nowhere.
 */
function resolveInBlocks(
  blocks: readonly BlockText[],
  needle: string,
  occurrenceIndex: number
): { from: number; to: number } | null {
  if (needle.length === 0) return null;
  let remaining = occurrenceIndex;
  let first: { from: number; to: number } | null = null;
  for (const block of blocks) {
    let from = 0;
    while (from <= block.text.length) {
      const idx = block.text.indexOf(needle, from);
      if (idx === -1) break;
      const match = {
        from: localOffsetToPmPos(block, idx),
        to: localOffsetToPmPos(block, idx + needle.length),
      };
      if (first === null) first = match;
      if (remaining === 0) return match;
      remaining--;
      from = idx + 1;
    }
  }
  return first;
}

function matchRaw(blocks: readonly BlockText[], raw: string, occurrence: number): { from: number; to: number } | null {
  let match = resolveInBlocks(blocks, raw, occurrence);
  if (match === null) {
    // The projected doc has no inline delimiters and no marker envelopes, so a
    // raw anchor spanning either simply is not in it. Retry with the same
    // stripped form the suggestion decorations fall back to.
    const stripped = stripInlineMarkdown(raw);
    if (stripped !== raw && stripped.length > 0) match = resolveInBlocks(blocks, stripped, occurrence);
  }
  if (match === null || match.to <= match.from) return null;
  return match;
}

/** Resolve a marker's source anchor onto a PM range, or null when it cannot be placed. */
export function pmRangeForMarker(doc: PMNode, marker: Annotation, source: string): { from: number; to: number } | null {
  const range = anchorRangeFor(source, marker);
  if (range === null) return null;
  const raw = source.slice(range.from, range.to);
  return matchRaw(collectTextBlocks(doc), raw, occurrenceIndexIn(source, raw, range.from));
}

/**
 * The same rule scoped to ONE top-level block: `node` is the projection of the
 * source slice `[blockFrom, blockTo)`, at content position `nodePos` (its own
 * position, as `doc.forEach` reports it), and `[from, to)` is the anchor's
 * source range inside that slice. The occurrence is counted within the slice,
 * so the walk never depends on any other block — one that is still pending, or
 * that an edit has moved.
 *
 * Cheaper than {@link pmRangeForMarker} by the size of the document, which is
 * what lets the margin resolve every marker on every pass.
 */
export function pmRangeInBlock(
  node: PMNode,
  nodePos: number,
  source: string,
  block: { from: number; to: number },
  range: { from: number; to: number }
): { from: number; to: number } | null {
  if (range.from < block.from || range.to > block.to) return null;
  const slice = source.slice(block.from, block.to);
  const raw = source.slice(range.from, range.to);
  const occurrence = occurrenceIndexIn(slice, raw, range.from - block.from);
  return matchRaw(collectTextBlocks(node, nodePos + 1), raw, occurrence);
}

/**
 * #1460 U4: the inverse of `pmPositionToSourceOffset` over ONE top-level block
 * — the position inside `node` (the projection of `block`'s slice of `source`)
 * that source offset `target` names, relative to `node`'s own start (`node`
 * at 0, so its content starts at 1). `side` -1 answers the first position at
 * or after `target` (a range's start), 1 the last at or before it (a range's
 * end), so a range never grows past the bytes it names. Null when the block
 * maps no position (an island, a block anchored whole) or `target` is outside
 * it; the caller keeps its coarser answer.
 *
 * Used to put a reader's selection endpoint that sat inside a still-pending
 * block back on the same byte once that block is projected. The mapping runs
 * over the block alone (its slice as the whole source), so it costs the size
 * of the block, never of the document.
 */
export function pmPosForSourceOffsetInBlock(
  node: PMNode,
  source: string,
  block: PmBlockRange,
  target: number,
  side: -1 | 1
): number | null {
  const slice = source.slice(block.from, block.to);
  const local = target - block.from;
  if (local < 0 || local > slice.length) return null;
  const doc = node.type.schema.topNodeType.create(null, node);
  const parse: ParseResult = { doc, blocks: [{ ...block, from: 0, to: slice.length }], source: slice };
  const offsetAt = (pos: number): number | null => pmPositionToSourceOffset(doc, pos, parse)?.offset ?? null;

  const textblocks: Array<{ from: number; to: number }> = [];
  doc.descendants((child, pos) => {
    if (!child.isTextblock) return true;
    textblocks.push({ from: pos + 1, to: pos + 1 + child.content.size });
    return false;
  });
  if (textblocks.length === 0) return null;

  // The textblock `target` falls in: the last one whose content starts at or
  // before it (a target in syntax between two belongs to the earlier).
  let chosen = -1;
  for (let i = 0; i < textblocks.length; i++) {
    const start = offsetAt(textblocks[i]!.from);
    if (start === null) return null;
    if (start > local) break;
    chosen = i;
  }
  if (chosen === -1) return textblocks[0]!.from;
  const { from, to } = textblocks[chosen]!;

  // Offsets are non-decreasing along a textblock: binary search it.
  let lo = from;
  let hi = to;
  if (side === 1) {
    // The last position whose offset is <= local (`from`'s is, by the choice above).
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const off = offsetAt(mid);
      if (off === null) return null;
      if (off <= local) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  // The first position whose offset is >= local; past the textblock's end
  // (the target sits in syntax after it) the next textblock's start.
  const endOff = offsetAt(to);
  if (endOff === null) return null;
  if (endOff < local) return textblocks[chosen + 1]?.from ?? to;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const off = offsetAt(mid);
    if (off === null) return null;
    if (off >= local) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

const HIDDEN_MARKER_TOKEN = "@draftmesh{";
/** An HTML character reference at the start of a string (named, decimal or hex). */
const CHARACTER_REFERENCE = /^&(?:#\d+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/;

/**
 * #1460 U4: the approximate fallback for {@link pmPosForSourceOffsetInBlock}
 * where that maps no exact position — a block anchored whole, an arm-3 block
 * whose text carries an entity or an escape (`&amp;`, `\*`). Same convention:
 * the answer is relative to `node`'s own start, `side` -1 for a range's start
 * and 1 for its end.
 *
 * It matches the block's VISIBLE raw prefix — the bytes before `target`, with
 * hidden `@draftmesh{` marker comments left out, as a pending block draws them
 * — against the projected text in order, greedily: a projected character
 * counts as before `target` only once a raw character before `target` equals
 * it. Syntax and entity bytes the projection drops (`**`, `- `, `amp;`) never
 * advance it, and a whole character reference counts as the one character it
 * draws, so the answer never lies past the bytes the reader selected — except
 * where a syntax byte happens to equal the next projected character:
 * "Tom &amp; Jerry" up to "Tom" answers just after "Tom", "Alpha **b" just
 * after "Alpha b", "&copy; 20" just after "© 20". Null when the block
 * projects no text at all (an island atom); the caller then takes the
 * block's near edge.
 */
export function approxPmPosForSourceOffsetInBlock(
  node: PMNode,
  source: string,
  block: PmBlockRange,
  target: number,
  side: -1 | 1
): number | null {
  const slice = source.slice(block.from, block.to);
  const local = Math.max(0, Math.min(slice.length, target - block.from));
  // The visible raw prefix: hidden marker envelopes before `target` dropped.
  let prefix = "";
  let cursor = 0;
  for (const region of findCommentRegions(slice)) {
    if (region.start >= local) break;
    const inner = slice.slice(region.start + 4, region.end - 3).trim();
    if (!inner.startsWith(HIDDEN_MARKER_TOKEN)) continue;
    prefix += slice.slice(cursor, region.start);
    cursor = region.end;
  }
  if (cursor < local) prefix += slice.slice(cursor, local);

  // The projected characters in document order, with their positions (`node`
  // at 0, so its content starts at 1); non-text leaves carry none.
  const texts: Array<{ pos: number; text: string }> = [];
  let total = 0;
  node.descendants((child, pos) => {
    if (!child.isText) return true;
    const text = child.text ?? "";
    if (text.length > 0) {
      texts.push({ pos: pos + 1, text });
      total += text.length;
    }
    return false;
  });
  if (total === 0) return null;

  // k = how many projected characters the visible prefix accounts for.
  let k = 0;
  let run = 0;
  let inRun = 0;
  const advance = (): void => {
    k += 1;
    inRun += 1;
    if (inRun === texts[run]!.text.length) {
      run += 1;
      inRun = 0;
    }
  };
  for (let i = 0; i < prefix.length && k < total; i++) {
    const projected = texts[run]!.text[inRun];
    if (prefix[i] === projected) {
      advance();
      continue;
    }
    // A character reference the projection decoded (`&copy;` drawn as ©)
    // never matches literally; left unmatched it would stall `k`, and a
    // start would then fall back over text before it. A whole reference is
    // one projected character. (A literal match is tried first, so `&amp;`
    // and a reference kept verbatim in a code span still match by character.)
    if (prefix[i] === "&" && projected !== "&") {
      const ref = CHARACTER_REFERENCE.exec(prefix.slice(i, i + 40));
      if (ref !== null) {
        advance();
        i += ref[0].length - 1;
      }
    }
  }
  /** The position just before projected character `index` (0-based). */
  const before = (index: number): number => {
    let remaining = index;
    for (const t of texts) {
      if (remaining < t.text.length) return t.pos + remaining;
      remaining -= t.text.length;
    }
    const last = texts[texts.length - 1]!;
    return last.pos + last.text.length;
  };
  // An end sits just AFTER the last character it accounts for (none: before
  // the first); a start just BEFORE the first it does not (all: after the
  // last). Across two textblocks the two differ, which keeps a range tight.
  if (side === 1) return k === 0 ? before(0) : before(k - 1) + 1;
  return before(k);
}

/** Lezer kinds whose items are addressed one by one (issue #208 part B, #465). */
export const LIST_KIND = /^(?:Bullet|Ordered)List$/;

/**
 * The source ranges of every list item in `slice` (one top-level list block
 * starting at `blockFrom`), in document order (preorder: an item before the
 * items nested in it), trailing whitespace trimmed. An item whose trimmed
 * range is empty is null.
 */
export function listItemSourceRanges(slice: string, blockFrom: number): Array<{ from: number; to: number } | null> {
  const out: Array<{ from: number; to: number } | null> = [];
  const visit = (node: MdastNode): void => {
    if (node.type === "listItem") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) out.push(null);
      else {
        let to = end;
        while (to > start && /\s/.test(slice[to - 1] ?? "")) to -= 1;
        out.push(to > start ? { from: blockFrom + start, to: blockFrom + to } : null);
      }
    }
    if ("children" in node) for (const child of node.children) visit(child as MdastNode);
  };
  visit(parseBlockMdast(slice));
  return out;
}

/** The absolute positions of every `listItem` inside top-level `node` (at `nodePos`), in document order. */
export function listItemPositions(node: PMNode, nodePos: number): number[] {
  const out: number[] = [];
  node.descendants((child, offset) => {
    if (child.type.name === "listItem") out.push(nodePos + 1 + offset);
    return true;
  });
  return out;
}

/**
 * Issue #465 on the projected doc: the position of the innermost list item of
 * a top-level list block whose source span contains `[from, to)`, or null. The
 * block's items are matched to the projection's `listItem` nodes by order; a
 * block whose two counts differ answers null rather than a neighbour.
 */
export function listItemPosForRange(
  node: PMNode,
  nodePos: number,
  source: string,
  block: { from: number; to: number; kind: string },
  range: { from: number; to: number }
): number | null {
  if (!LIST_KIND.test(block.kind)) return null;
  const ranges = listItemSourceRanges(source.slice(block.from, block.to), block.from);
  const positions = listItemPositions(node, nodePos);
  if (ranges.length !== positions.length) return null;
  let best = -1;
  for (let i = 0; i < ranges.length; i++) {
    const item = ranges[i];
    if (item == null || item.from > range.from || item.to < range.to) continue;
    const bestItem = best === -1 ? null : ranges[best]!;
    if (bestItem === null || item.to - item.from < bestItem.to - bestItem.from) best = i;
  }
  return best === -1 ? null : positions[best]!;
}
