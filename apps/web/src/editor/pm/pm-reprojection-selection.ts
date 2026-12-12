// storage#305 — selection survival across a source-change re-projection.
//
// PmEditor's source-change effect (pm-editor.tsx) replaces the WHOLE doc in
// one `replaceWith(0, size, …)` step whenever the `source` prop changes out
// from under a mounted editor (an external on-disk edit adopted through AT-35's
// silent refresh, a marker-op adopt, a combine apply). A whole-document
// ReplaceStep has no unchanged span for ProseMirror's own selection mapping
// to carry the caret through, so every position inside it maps to the END of
// the replacement — the caret jumped to the last block of the document, and
// on the DOM side the browser kept its own caret wherever the mutated text
// node left it. Either way the human's next keystroke landed somewhere they
// never put the caret, and autosaved (issue #305: an agent's rewrite and the
// human's typing garbled into one line, with no conflict to warn anyone).
//
// This module re-derives the selection from a diff of the two docs and maps
// it the way CM6 maps a selection through `adoptCanonicalContent`'s minimal
// change (annotation-controller.ts): positions before a changed span stay
// put, positions at or after its old end shift by the size delta, and
// positions strictly inside it collapse to the span's start — ProseMirror's
// own `StepMap.map(pos, -1)`, which is also `ChangeSet.mapPos(pos, -1)` on
// the CM6 side. The two surfaces therefore agree about where the caret is
// after the same external change.
//
// Why not one prefix/suffix span: the mounted doc legitimately differs from a
// fresh parse of the same source in places a single span cannot express
// alongside the real change. StarterKit's trailing-node plugin appends an
// empty paragraph after a list or island that ends the document, and the
// parser never produces one — so a character-level common suffix stops at the
// document tail and "everything from the first difference to the end" becomes
// the changed span, which swallows a caret sitting one character past the
// real edit. The diff below is block-aligned and recursive instead: at each
// depth, equal children (`unchangedForDiff` — `eq`, blind to an island's
// byte offset) are trimmed from both ends and the rest aligned by longest
// common subsequence; the gaps between aligned blocks are paired index-wise
// and descended into, and only inline content goes through the
// character-level `findDiffStart` / `findDiffEnd` pass. Every changed pair
// yields its own `[start, oldSize, newSize]` StepMap range, so the trailing
// paragraph's deletion and the edit inside item 2 are two independent
// ranges, and a caret in a block the change never touched keeps its place.
// Pure: a function of (oldDoc, newDoc, selection).

import type { Fragment, Node as PMNode } from "@tiptap/pm/model";
import { AllSelection, NodeSelection, Selection, TextSelection } from "@tiptap/pm/state";
import { StepMap, Transform } from "@tiptap/pm/transform";

/**
 * Character-level diff of two fragments that share their start position
 * (`posA` in the old doc, `posB` in the new). `findDiffEnd` scans from the
 * ends independently of `findDiffStart`, so on repeated characters
 * ("aa" → "aaa") the two can overlap; the clamps are prosemirror-view's own
 * (`findDiff` in domchange.ts, minus its DOM-caret preference) and yield a
 * pure insertion / pure deletion at `start` in that case. Pushes one
 * `[start, oldSize, newSize]` range, or nothing when the fragments are equal.
 */
function pushCharacterRange(a: Fragment, b: Fragment, posA: number, posB: number, out: number[]): void {
  const start = a.findDiffStart(b, 0);
  if (start === null) return;
  const end = a.findDiffEnd(b, a.size, b.size);
  // Unreachable: two fragments that differ somewhere differ at some end.
  if (end === null) return;
  let endA = end.a;
  let endB = end.b;
  if (endA < start && a.size < b.size) {
    endB = start + (endB - endA);
    endA = start;
  } else if (endB < start) {
    endA = start + (endA - endB);
    endB = start;
  }
  // The two fragments start at different absolute positions once an earlier
  // range has changed the size; a StepMap wants old-doc starts, and derives
  // the new-doc side from the accumulated size delta of the ranges before
  // it — which is exactly `posB - posA` here.
  void posB;
  out.push(posA + start, endA - start, endB - start);
}

/** Sum of the node sizes of `f`'s children `[from, to)`. */
function sizeBetween(f: Fragment, from: number, to: number): number {
  let size = 0;
  for (let i = from; i < to; i++) size += f.child(i).nodeSize;
  return size;
}

/**
 * "Unchanged" for the purpose of position mapping. `Node.eq`, except that
 * an island (`opaqueBlock`) whose only difference is its `sourceFrom` attr is
 * the same island: that attr is the parser's byte offset, so an edit
 * anywhere BEFORE an island re-projects it as a not-`eq` node although it
 * occupies the same single position in both docs. Treating it as changed
 * would turn every fence, table and HTML block below an edit into a range of
 * its own and — worse — stop the character-level pass at it.
 */
function unchangedForDiff(a: PMNode, b: PMNode): boolean {
  if (a.eq(b)) return true;
  if (a.type !== b.type || a.type.name !== "opaqueBlock") return false;
  const { sourceFrom: _sa, ...restA } = a.attrs;
  const { sourceFrom: _sb, ...restB } = b.attrs;
  const keys = new Set([...Object.keys(restA), ...Object.keys(restB)]);
  for (const k of keys) if (restA[k] !== restB[k]) return false;
  return true;
}

/** True when any child of `f` is a text node — i.e. `f` is inline content. */
function hasText(f: Fragment): boolean {
  for (let i = 0; i < f.childCount; i++) if (f.child(i).isText) return true;
  return false;
}

/**
 * Longest common subsequence of `a[fromA, toA)` and `b[fromB, toB)` under
 * `unchangedForDiff`, as ascending `[i, j]` index pairs. This is what aligns
 * blocks: a block inserted or deleted in the middle, with edits above and
 * below it, must not shift the pairing of everything after it (adversarial
 * verify of the first cut: an index-wise walk paired "Two." with "Three."
 * and put the caret inside a range it had nothing to do with). Bounded: a
 * middle wider than `LCS_CELL_CAP` cells (a pathological document — the
 * trims above it already removed every equal head and tail) gets no matches
 * and falls back to index-wise pairing, which is still position-valid.
 */
const LCS_CELL_CAP = 250_000;
type NodeEq = (a: PMNode, b: PMNode) => boolean;
function lcsMatches(
  a: Fragment,
  b: Fragment,
  fromA: number,
  toA: number,
  fromB: number,
  toB: number,
  eq: NodeEq
): number[][] {
  const n = toA - fromA;
  const m = toB - fromB;
  if (n === 0 || m === 0 || n * m > LCS_CELL_CAP) return [];
  // dp[i][j] = LCS length of a[fromA+i..) and b[fromB+j..)
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    const ca = a.child(fromA + i);
    for (let j = m - 1; j >= 0; j--) {
      const idx = i * width + j;
      if (eq(ca, b.child(fromB + j))) dp[idx] = dp[idx + width + 1]! + 1;
      else dp[idx] = Math.max(dp[idx + width]!, dp[idx + 1]!);
    }
  }
  const out: number[][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const idx = i * width + j;
    if (eq(a.child(fromA + i), b.child(fromB + j))) {
      out.push([fromA + i, fromB + j]);
      i++;
      j++;
    } else if (dp[idx + width]! >= dp[idx + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}

/**
 * One old/new pair of block children that are NOT unchanged: two non-leaf
 * blocks are descended into whatever their types (a demoted heading, a
 * bullet list turned ordered, a heading turned paragraph — a node's type
 * never changes a position, only its content does); any other pair (an
 * island rewritten in place, an image with a new src, a leaf against a
 * block) is one range covering exactly that pair.
 */
function pairBlocks(na: PMNode, nb: PMNode, offA: number, offB: number, out: number[]): void {
  if (unchangedForDiff(na, nb)) return;
  if (!na.isLeaf && !nb.isLeaf) collectRanges(na.content, nb.content, offA + 1, offB + 1, out);
  else out.push(offA, na.nodeSize, nb.nodeSize);
}

/**
 * Alignment levels for block children: first by `unchangedForDiff` (an
 * aligned pair yields nothing), then, inside the gaps that leaves, by node
 * type (an aligned pair is descended into), and inside THOSE gaps index-wise
 * with the one-sided leftover as a pure insertion / deletion. The type level
 * is what keeps "an agent deleted the paragraph above this list and edited
 * its first item" from pairing the paragraph with the list and deleting the
 * whole list out from under a caret in item two (round-2 verify).
 */
const ALIGNMENT_LEVELS: readonly NodeEq[] = [unchangedForDiff, (a, b) => a.type === b.type];

function walkBlocks(
  a: Fragment,
  b: Fragment,
  ia: number,
  endA: number,
  ib: number,
  endB: number,
  offA: number,
  offB: number,
  out: number[],
  level: number
): void {
  if (ia === endA && ib === endB) return;
  const eq = ALIGNMENT_LEVELS[level];
  if (eq === undefined) {
    // Index-wise, then the leftover.
    let i = ia;
    let j = ib;
    while (i < endA && j < endB) {
      const na = a.child(i);
      const nb = b.child(j);
      pairBlocks(na, nb, offA, offB, out);
      offA += na.nodeSize;
      offB += nb.nodeSize;
      i++;
      j++;
    }
    if (i < endA || j < endB) out.push(offA, sizeBetween(a, i, endA), sizeBetween(b, j, endB));
    return;
  }
  const stops = [...lcsMatches(a, b, ia, endA, ib, endB, eq), [endA, endB]];
  let ca = ia;
  let cb = ib;
  for (const stop of stops) {
    const [mi, mj] = stop as [number, number];
    walkBlocks(a, b, ca, mi, cb, mj, offA, offB, out, level + 1);
    offA += sizeBetween(a, ca, mi);
    offB += sizeBetween(b, cb, mj);
    if (mi < endA) {
      const na = a.child(mi);
      const nb = b.child(mj);
      if (level > 0) pairBlocks(na, nb, offA, offB, out);
      offA += na.nodeSize;
      offB += nb.nodeSize;
    }
    ca = mi + 1;
    cb = mj + 1;
  }
}

/**
 * Block-aligned recursive diff (see the module comment). `a` and `b` are the
 * children of two paired parents; `posA`/`posB` are the absolute positions
 * where their content starts in the old / new doc. Ranges are appended in
 * ascending old-doc order, which is what `StepMap` requires.
 *
 * Inline content (any text child) is character-level territory: trim equal
 * children from both ends and hand the middle to `pushCharacterRange`.
 * Block content is trimmed the same way and then aligned by `walkBlocks`.
 */
function collectRanges(a: Fragment, b: Fragment, posA: number, posB: number, out: number[]): void {
  let lead = 0;
  while (lead < a.childCount && lead < b.childCount && unchangedForDiff(a.child(lead), b.child(lead))) lead++;
  let endA = a.childCount;
  let endB = b.childCount;
  while (endA > lead && endB > lead && unchangedForDiff(a.child(endA - 1), b.child(endB - 1))) {
    endA--;
    endB--;
  }
  if (lead === endA && lead === endB) return;

  const offA = posA + sizeBetween(a, 0, lead);
  const offB = posB + sizeBetween(b, 0, lead);

  if (hasText(a) || hasText(b)) {
    const restA = a.cut(offA - posA, offA - posA + sizeBetween(a, lead, endA));
    const restB = b.cut(offB - posB, offB - posB + sizeBetween(b, lead, endB));
    pushCharacterRange(restA, restB, offA, offB, out);
    return;
  }

  walkBlocks(a, b, lead, endA, lead, endB, offA, offB, out, 0);
}

/**
 * `doc` with every mark named in `names` removed — positions unchanged
 * (`removeMark` never resizes). Used to diff a suggest-capture doc, whose
 * pending suggestIns/suggestDel marks the fresh parse never carries, so a
 * marked-but-unchanged span is not mistaken for an edit.
 */
function withoutMarks(doc: PMNode, names: readonly string[]): PMNode {
  const tr = new Transform(doc);
  for (const name of names) {
    const type = doc.type.schema.marks[name];
    if (type !== undefined) tr.removeMark(0, doc.content.size, type);
  }
  return tr.doc;
}

/**
 * The StepMap ranges (`[start, oldSize, newSize]` triples, old-doc starts,
 * ascending) that turn `oldDoc` into `newDoc`. Empty when the docs are
 * equal — a source change that projects to the same doc (e.g. a
 * whitespace-only edit outside any block) still re-projects, and every
 * position is then its own image.
 */
export function reprojectionRanges(oldDoc: PMNode, newDoc: PMNode): number[] {
  const out: number[] = [];
  collectRanges(oldDoc.content, newDoc.content, 0, 0, out);
  return out;
}

/**
 * Map one OLD-doc position to its NEW-doc image with CM6's selection
 * semantics (`assoc = -1`): before a range → unchanged; at or after a range's
 * old end → shifted; strictly inside, or exactly at a pure insertion → the
 * range's start.
 */
export function mapPositionAcrossReprojection(pos: number, ranges: readonly number[]): number {
  if (ranges.length === 0) return pos;
  return new StepMap(ranges).map(pos, -1);
}

/**
 * Where a NODE's start position goes: shifted by every range that ends at or
 * before it — including a pure insertion at exactly that position, which
 * goes before the node and so pushes it. Not `StepMap.map(pos, 1)`: that
 * resolves inside the first range whose old end is `pos` (a sibling
 * rewritten in place right before the node) and never consults the
 * insertion range that follows it, landing on the inserted block (round-3
 * verify). A range that strictly contains `pos` — the node was swallowed by
 * a wider change — collapses it to that range's start, the same `-1`
 * semantics the caret path has; the caller detects that case through
 * `touching` and degrades the selection to a caret there.
 */
function mapNodeStart(pos: number, ranges: readonly number[]): number {
  let delta = 0;
  for (let i = 0; i < ranges.length; i += 3) {
    const start = ranges[i]!;
    const oldSize = ranges[i + 1]!;
    const newSize = ranges[i + 2]!;
    if (start + oldSize <= pos) delta += newSize - oldSize;
    else if (start < pos) return start + delta;
    else break;
  }
  return pos + delta;
}

/**
 * Where the block starting at OLD-doc position `pos` starts in the new doc,
 * under `ranges` from `reprojectionRanges` (`mapNodeStart`'s rule). Only
 * meaningful for a block no range touches; the caller checks that.
 */
export function mapBlockStartAcrossReprojection(pos: number, ranges: readonly number[]): number {
  return mapNodeStart(pos, ranges);
}

/**
 * Whether the node at old position `pos` (size `size`) is the same node after
 * the change: no range touches it, or exactly one covers exactly it (rewritten
 * in place — an island's `rawText` changed). The NodeSelection rule below.
 */
function nodeSurvives(pos: number, size: number, ranges: readonly number[]): boolean {
  const touching: Array<[number, number]> = [];
  for (let i = 0; i < ranges.length; i += 3) {
    const start = ranges[i]!;
    const oldSize = ranges[i + 1]!;
    if (start < pos + size && start + oldSize > pos) touching.push([start, oldSize]);
  }
  return touching.length === 0 || (touching.length === 1 && touching[0]![0] === pos && touching[0]![1] === size);
}

/**
 * #1475: where a TextSelection endpoint that sits on a block atom's OUTER
 * edge goes — before the atom for the range's start, after it for its end,
 * the edges Read's drag from an island leaves (pm-islands.ts
 * `readOnlyAtomEdgeSelection`). The same edge of the same atom in `newDoc`, or
 * null when the endpoint is not on such an edge or the atom did not survive.
 */
function mapAtomEdge(
  oldDoc: PMNode,
  newDoc: PMNode,
  pos: number,
  isStart: boolean,
  ranges: readonly number[]
): number | null {
  const $pos = oldDoc.resolve(pos);
  if ($pos.parent.inlineContent) return null;
  const atom = isStart ? $pos.nodeAfter : $pos.nodeBefore;
  if (atom === null || !atom.isBlock || !atom.isAtom) return null;
  const atomPos = isStart ? pos : pos - atom.nodeSize;
  if (!nodeSurvives(atomPos, atom.nodeSize, ranges)) return null;
  const mapped = mapNodeStart(atomPos, ranges);
  if (mapped < 0 || mapped > newDoc.content.size) return null;
  const now = newDoc.nodeAt(mapped);
  if (now === null || now.type !== atom.type) return null;
  return isStart ? mapped : mapped + now.nodeSize;
}

/**
 * #1475: `selection` mapped with every endpoint on a block atom's outer edge
 * kept on that edge, and any other endpoint as `normal` (the
 * `TextSelection.between` mapping) has it; null when no endpoint is on such an
 * edge, an edge's atom did not survive, or the result would turn round or
 * collapse. `TextSelection.between` would push an edge endpoint into the next
 * textblock, dropping the island from the selection while the DOM still shows
 * it, and nothing writes the state back while focus sits in the island.
 */
function keepAtomEdges(
  oldDoc: PMNode,
  newDoc: PMNode,
  selection: TextSelection,
  ranges: readonly number[],
  normal: Selection
): TextSelection | null {
  if (selection.empty) return null;
  const forward = selection.anchor < selection.head;
  const anchorEdge = mapAtomEdge(oldDoc, newDoc, selection.anchor, forward, ranges);
  const headEdge = mapAtomEdge(oldDoc, newDoc, selection.head, !forward, ranges);
  const anchorOnEdge = !oldDoc.resolve(selection.anchor).parent.inlineContent;
  const headOnEdge = !oldDoc.resolve(selection.head).parent.inlineContent;
  // An edge whose atom is gone (or an endpoint between two non-atom blocks):
  // the nearest-text mapping is all there is.
  if ((anchorOnEdge && anchorEdge === null) || (headOnEdge && headEdge === null)) return null;
  if (anchorEdge === null && headEdge === null) return null;
  const anchor = anchorEdge ?? normal.anchor;
  const head = headEdge ?? normal.head;
  if (forward ? anchor >= head : anchor <= head) return null;
  try {
    return new TextSelection(newDoc.resolve(anchor), newDoc.resolve(head));
  } catch {
    return null;
  }
}

export interface ReprojectionSelectionOptions {
  /**
   * Mark names to ignore when comparing the docs (suggest capture's pending
   * `suggestIns` / `suggestDel`): a span that differs only by such a mark is
   * unchanged for the purpose of position mapping.
   */
  ignoreMarkNames?: readonly string[];
}

/**
 * The selection to install on `newDoc` after re-projecting `oldDoc` into it.
 * Always returns a selection that is valid for `newDoc`: a text selection
 * whose mapped ends no longer sit in inline content is moved to the nearest
 * text position (`TextSelection.between`), a node selection whose node was
 * touched by the change degrades to a caret next to it, and anything else
 * falls back to `Selection.near`. Never throws for any (oldDoc, newDoc,
 * selection) triple — the caller dispatches the result unconditionally.
 */
export function mapSelectionAcrossReprojection(
  oldDoc: PMNode,
  newDoc: PMNode,
  selection: Selection,
  opts?: ReprojectionSelectionOptions
): Selection {
  const ignore = opts?.ignoreMarkNames;
  const ranges =
    ignore !== undefined && ignore.length > 0
      ? reprojectionRanges(withoutMarks(oldDoc, ignore), withoutMarks(newDoc, ignore))
      : reprojectionRanges(oldDoc, newDoc);
  const size = newDoc.content.size;
  const map = (pos: number): number =>
    Math.max(0, Math.min(size, mapPositionAcrossReprojection(pos, ranges)));

  if (selection instanceof AllSelection) return new AllSelection(newDoc);

  if (selection instanceof NodeSelection) {
    // The node's own start is pushed by everything inserted before it, an
    // insertion at exactly that position included — the caret-style `-1`
    // mapping would name the inserted block instead (round-2 verify).
    const from = Math.max(0, Math.min(size, mapNodeStart(selection.from, ranges)));
    const node = newDoc.nodeAt(from);
    // Keep the node selected when it is the same node shifted (no range
    // touches it) or the same node rewritten in place (exactly one range,
    // covering exactly it — an island's `rawText` changed). A range that
    // merely CONTAINS the node means the mapped position collapsed to the
    // range's start, where a different node of the same type may well sit
    // (the previous fence) — that is not "still selected", so it degrades
    // to the nearest text caret instead.
    const touching = [];
    for (let i = 0; i < ranges.length; i += 3) {
      const start = ranges[i]!;
      const oldSize = ranges[i + 1]!;
      if (start < selection.to && start + oldSize > selection.from) touching.push([start, oldSize]);
    }
    const ownRange = touching.length === 1 && touching[0]![0] === selection.from && touching[0]![1] === selection.node.nodeSize;
    if (
      node !== null &&
      node.type === selection.node.type &&
      NodeSelection.isSelectable(node) &&
      (touching.length === 0 || ownRange)
    ) {
      return NodeSelection.create(newDoc, from);
    }
    const $from = newDoc.resolve(from);
    return Selection.findFrom($from, 1, true) ?? Selection.findFrom($from, -1, true) ?? Selection.near($from);
  }

  if (selection instanceof TextSelection) {
    const normal = TextSelection.between(newDoc.resolve(map(selection.anchor)), newDoc.resolve(map(selection.head)));
    return keepAtomEdges(oldDoc, newDoc, selection, ranges, normal) ?? normal;
  }

  return Selection.near(newDoc.resolve(map(selection.head)));
}
