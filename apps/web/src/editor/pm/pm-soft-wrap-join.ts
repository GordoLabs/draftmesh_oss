// Issue #1180: joining two paragraphs must not turn their source soft wraps
// into hard breaks.
//
// Since #436 a paragraph's source soft wrap (`hard\nwrapped`) lives in the PM
// doc as a literal "\n" inside a text node, and the serializer writes it back
// verbatim. Tiptap's HardBreak is the schema's `linebreakReplacement`, so
// prosemirror-transform's `join()` (reached by Backspace's joinBackward, by
// Delete's joinForward, and by every other caller of `tr.join`) runs its
// `replaceNewlines` over the WHOLE joined paragraph right after the
// structural join step: every "\n" text char becomes a `hardBreak`, whose
// default `mdRaw` saves as a backslash hard break. Enter then Backspace inside
// a soft-wrapped paragraph therefore saved `Owner: Maya.\\\nReviewed…`, bytes
// the user never typed. (A "\r\n" source line ending loses only its "\r":
// `replaceNewlines` replaces the first char of each match.)
//
// The #436 fix (`pm-dom-parser.ts`) covers only the DOM re-read path, so this
// guard undoes exactly the conversions `join()` appended, after the fact:
//
// - It runs as `appendTransaction`, not as a Backspace/Delete keymap, so it
//   covers every join caller (Mod-Backspace, list joins, Tiptap commands)
//   rather than the two keys someone remembered.
// - It does not remove `linebreakReplacement` from HardBreak: `join()` would
//   then fall back to clearing newlines into spaces (a reflow, still a byte
//   change), and the #436 DOM-parse path relies on the same schema setting.
// - Each conversion `join()` appends is a ReplaceStep of exactly one
//   "\n"/"\r" text char by one linebreak node; nothing else directly after a
//   structural join is touched. (Tiptap's `editor.commands.keyboardShortcut`
//   re-maps a captured multi-step transaction through its own growing
//   mapping, which shifts these conversions onto neighbouring chars; the app
//   never uses it, and the specs drive the keymap through `handleKeyDown` the
//   way a real keystroke does.)
// - A genuine hard break (`x\\\ny`, `x  \ny`, Shift+Enter) survives because it
//   was never created by a step in the run that directly follows a join.
// - The appended transaction joins the same undo event (prosemirror-history
//   groups appended transactions), so one undo returns to the split state.
//
// The split side (found in a real browser, missed by `tr.insertText` specs):
// an Enter exactly at a soft wrap used to leave the "\n" in one fragment's
// text, so the new paragraph read "\nSecond line…" (or the old one
// "Owner: Maya.\n"). That "\n" is the paragraph's first character, inside
// the `white-space: normal` span pm-soft-wrap-display.ts gives it, so it is
// collapsed, invisible whitespace at the start of a line — and Chromium's
// text insertion drops it: typing "x" there turned the DOM into "xSecond…",
// PM's DOM observer read that back as "\n" replaced by "x", and the rejoin
// that should have restored the wrap glued `Owner: Maya.Second line…` on
// disk. So an Enter at a soft wrap now consumes the wrap: neither fragment's
// text keeps it (the split saves as a plain paragraph break), the right
// fragment records it in its `mdSoftWrapBefore` attribute, and the join of
// that paragraph back onto a non-empty predecessor writes it back. The
// attribute is session-only bookkeeping: md-to-pm never sets it, the
// serializer never reads it, a further split never copies it
// (`keepOnSplit: false`, and the split rule below sets the new fragment's
// value explicitly), and undo restores it with the rest of the node.
//
// The rejoin is recognised by its result, not by `join()`'s step shape
// (`mergedWraps`): Backspace between paragraphs under different parents (a
// blockquote's last paragraph and the one a first Backspace lifted out of
// it) rejoins through joinTextblocksAround's plain ReplaceStep, which
// rebuilds the right paragraph without its attributes, so a guard keyed on
// the structural step glued `Owner: Maya.Reviewed…` there.
//
// Undo and redo transactions are left alone: they replay states this guard
// already repaired. Treating an undone rejoin's re-split as a fresh Enter
// cleared the recorded wrap, so the next Backspace glued the words.
//
// Issue #1589: a re-projection (`handle.adopt` in pm-editor.tsx) replaces the
// whole doc with a fresh parse, which never carries the attribute. DocumentView
// re-projects after a save whenever the refreshed bytes differ from the
// editor's anywhere in the document (another writer's commit, a marker op's
// canonical bytes, a restamp), so a split, a save and such a refresh, then
// Backspace, saved `*type*;hourly-by-design`. `softWrapRecordsAcrossReprojection`
// carries each record onto the fresh doc, but only where the recorded
// paragraph AND the textblock before it came through the re-projection
// untouched: the boundary the wrap belongs to is provably the same one. Where
// either changed (or the boundary is gone), the record is dropped and a rejoin
// glues, as for any two paragraphs: a wrap invented between rewritten text
// would be a byte nobody wrote. The record still lives only as long as the
// mounted editor: a reload, a re-open or a Code round-trip re-mounts from the
// saved bytes, where nothing says the two paragraphs were ever one.
import { Extension } from "@tiptap/core";
import type { Mark, Node as PMNode } from "@tiptap/pm/model";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { ReplaceAroundStep, ReplaceStep, Transform } from "@tiptap/pm/transform";
import type { Step } from "@tiptap/pm/transform";
import { mapBlockStartAcrossReprojection, reprojectionRanges } from "./pm-reprojection-selection";

export const SOFT_WRAP_JOIN_RESTORE_META = "dmSoftWrapJoinRestore";

/** The paragraph attribute holding the soft wrap an Enter split consumed. */
export const SOFT_WRAP_BEFORE_ATTR = "mdSoftWrapBefore";

const LINE_ENDINGS: ReadonlySet<string> = new Set(["\n", "\r\n", "\r"]);

/** A `join()` step: a structural ReplaceStep that deletes only the block boundary. */
export function isStructuralJoin(step: Step): step is ReplaceStep {
  if (!(step instanceof ReplaceStep) || step.slice.size !== 0) return false;
  // `structure` is not part of ReplaceStep's public typings; its JSON form is.
  return (step.toJSON() as { structure?: boolean }).structure === true;
}

/**
 * A block split (`tr.split`, from splitBlock / splitListItem): an insertion
 * of nothing but the closing and reopening shells of the split blocks. A
 * paste of open content has a larger slice and is not a split.
 */
function isPureSplit(step: Step): step is ReplaceStep {
  if (!(step instanceof ReplaceStep) || step.from !== step.to) return false;
  const { slice } = step;
  return slice.openStart > 0 && slice.openEnd > 0 && slice.size === slice.openStart + slice.openEnd;
}

function softWrapBefore(node: PMNode): string {
  const value = node.attrs[SOFT_WRAP_BEFORE_ATTR];
  return typeof value === "string" ? value : "";
}

/** Map a position taken right after step `stepIndex` of `transactions[index]` to the batch's final doc. */
function mapToEnd(
  transactions: readonly Transaction[],
  index: number,
  stepIndex: number,
  pos: number,
  assoc: -1 | 1
): number {
  let mapped = transactions[index]!.mapping.slice(stepIndex + 1).map(pos, assoc);
  for (const later of transactions.slice(index + 1)) mapped = later.mapping.map(mapped, assoc);
  return mapped;
}

/** The run of "\r"/"\n" (at most a line ending's two chars) at one end of a textblock. */
function lineEndingRun(block: PMNode, side: "start" | "end"): string {
  const child = side === "start" ? block.firstChild : block.lastChild;
  if (child?.isText !== true) return "";
  const text = child.text ?? "";
  const match = side === "start" ? /^[\r\n]{1,2}/.exec(text) : /[\r\n]{1,2}$/.exec(text);
  return match?.[0] ?? "";
}

/** One repair, positioned in the batch's final doc (`newState.doc`). */
type Repair =
  /** Put back the "\n"/"\r" a join's newline conversion turned into a linebreak node at `pos`. */
  | { kind: "unconvert"; pos: number; char: string; marks: readonly Mark[] }
  /** Write a consumed soft wrap back at a rejoin's join point. */
  | { kind: "restore"; pos: number; text: string }
  /** Remove a soft wrap's chars from one side of an Enter split. */
  | { kind: "consume"; pos: number; to: number; text: string }
  /** Set the right fragment's `mdSoftWrapBefore` (the paragraph node at `pos`). */
  | { kind: "record"; pos: number; text: string };

/**
 * The linebreak node a join's newline conversion created, or null when `step`
 * is not one. `doc` is the document the step applies to.
 */
function conversionOf(
  step: Step,
  doc: PMNode,
  linebreak: PMNode["type"]
): { from: number; char: string; marks: readonly Mark[] } | null {
  if (!(step instanceof ReplaceStep)) return null;
  const { slice, from, to } = step;
  if (slice.openStart !== 0 || slice.openEnd !== 0 || slice.content.childCount !== 1) return null;
  if (slice.content.firstChild?.type !== linebreak) return null;
  if (to - from !== 1) return null;
  const replaced = doc.nodeAt(from);
  if (replaced?.isText !== true) return null;
  const char = doc.textBetween(from, to);
  if (char !== "\n" && char !== "\r") return null;
  return { from, char, marks: replaced.marks };
}

/**
 * The split rule: an Enter whose split point touches a paragraph's soft wrap
 * moves that wrap out of both fragments' text into the right fragment's
 * `mdSoftWrapBefore`; any other split clears the attribute on the new right
 * fragment (splitBlock copies the left node's attrs onto it mid-paragraph).
 */
function splitRepairs(transactions: readonly Transaction[], doc: PMNode, repairs: Repair[]): void {
  transactions.forEach((transaction, index) => {
    if (isHistoryTransaction(transaction)) return;
    transaction.steps.forEach((step, stepIndex) => {
      if (!isPureSplit(step)) return;
      const leftEnd = mapToEnd(transactions, index, stepIndex, step.from, -1);
      const rightStart = mapToEnd(transactions, index, stepIndex, step.from + step.slice.size, 1);
      if (leftEnd < 0 || rightStart > doc.content.size || leftEnd >= rightStart) return;
      const $left = doc.resolve(leftEnd);
      const $right = doc.resolve(rightStart);
      const left = $left.parent;
      const right = $right.parent;
      if (left.type.name !== "paragraph" || right.type.name !== "paragraph") return;
      if ($left.parentOffset !== left.content.size || $right.parentOffset !== 0) return;

      const tail = lineEndingRun(left, "end");
      const head = lineEndingRun(right, "start");
      const wrap = tail + head;
      // Two runs that do not make one line ending are not a soft wrap the
      // split sat on (a paragraph cannot hold a blank line); leave them be.
      if (wrap !== "" && !LINE_ENDINGS.has(wrap)) return;
      if (softWrapBefore(right) !== wrap) repairs.push({ kind: "record", pos: $right.before(), text: wrap });
      if (head !== "") repairs.push({ kind: "consume", pos: rightStart, to: rightStart + head.length, text: head });
      if (tail !== "") repairs.push({ kind: "consume", pos: leftEnd - tail.length, to: leftEnd, text: tail });
    });
  });
}

/** The text a replace step deletes from `doc` (a ReplaceAroundStep keeps its gap). */
function stepRemovedText(step: ReplaceStep | ReplaceAroundStep, doc: PMNode): string {
  if (step instanceof ReplaceAroundStep) {
    return doc.textBetween(step.from, step.gapFrom) + doc.textBetween(step.gapTo, step.to);
  }
  return doc.textBetween(step.from, step.to);
}

/**
 * The soft wraps a step's merge of two paragraphs should get back, positioned
 * in the step's result `after` (the doc `step` produced from `before`).
 *
 * A rejoin is not always `join()`'s structural step. When the paragraphs sit
 * under different parents (a blockquote's last paragraph and the paragraph
 * Backspace lifted out of it), prosemirror-commands' joinTextblocksAround
 * deletes the boundary with a plain ReplaceStep that rebuilds the right
 * paragraph from a slice, dropping its attributes; a selection that spans
 * exactly the boundary does the same through deleteSelection. So this reads
 * the attribute from the step's input and recognises the merge by its
 * result instead of by the step's shape: before, the boundary between two
 * adjacent paragraphs lies inside the step's replaced range; after, the
 * mapped join point sits inside one paragraph with ALL of the left
 * paragraph's content directly before it and ALL of the right one's directly
 * after it. A step that also deleted characters on either side (a selection
 * delete across the boundary) fails that test and gets no wrap back: the
 * user removed text there, and a wrap invented between the survivors would
 * be a byte they never had.
 */
function mergedWraps(step: Step, before: PMNode, after: PMNode): { pos: number; text: string }[] {
  if (!(step instanceof ReplaceStep) && !(step instanceof ReplaceAroundStep)) return [];
  const { from, to } = step;
  if (from === to) return [];
  const blocks: { node: PMNode; start: number }[] = [];
  before.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return true;
    blocks.push({ node, start: pos + 1 });
    return false;
  });
  const wraps: { pos: number; text: string }[] = [];
  for (let i = 1; i < blocks.length; i++) {
    const left = blocks[i - 1]!;
    const right = blocks[i]!;
    const wrap = softWrapBefore(right.node);
    // Only between two paragraphs that both still have content: a wrap
    // at either end of a paragraph would not be a soft wrap any more.
    if (wrap === "" || left.node.type.name !== "paragraph" || right.node.type.name !== "paragraph") continue;
    const leftContent = left.node.content;
    const rightContent = right.node.content;
    if (leftContent.size === 0 || rightContent.size === 0) continue;
    const leftEnd = left.start + leftContent.size;
    if (from > leftEnd || to < right.start) continue;
    // The step must lose no characters: joinTextblocksAround deletes the
    // whole right paragraph and re-inserts its text through the slice, so
    // compare the text it removed with the text it put back. A selection
    // delete that removed characters fails here even when the surviving
    // text happens to repeat what was deleted, which the content test
    // below alone would match by coincidence.
    if (stepRemovedText(step, before) !== step.slice.content.textBetween(0, step.slice.content.size)) continue;
    const pos = step.getMap().map(leftEnd, -1);
    if (pos < 0 || pos > after.content.size) continue;
    const $pos = after.resolve(pos);
    const merged = $pos.parent;
    const offset = $pos.parentOffset;
    if (merged.type.name !== "paragraph" || offset < leftContent.size) continue;
    if (offset + rightContent.size > merged.content.size) continue;
    if (!merged.content.cut(offset - leftContent.size, offset).eq(leftContent)) continue;
    if (!merged.content.cut(offset, offset + rightContent.size).eq(rightContent)) continue;
    wraps.push({ pos, text: wrap });
  }
  return wraps;
}

/**
 * The join rules: undo `join()`'s newline-to-linebreak conversions, and write
 * a soft wrap an earlier Enter consumed back wherever a step merged its
 * paragraph onto its predecessor (`mergedWraps`).
 */
function joinRepairs(
  transactions: readonly Transaction[],
  doc: PMNode,
  linebreak: PMNode["type"] | null,
  repairs: Repair[]
): void {
  transactions.forEach((transaction, index) => {
    if (isHistoryTransaction(transaction)) return;
    let afterJoin = false;
    transaction.steps.forEach((step, stepIndex) => {
      const before = transaction.docs[stepIndex];
      const after = transaction.docs[stepIndex + 1] ?? transaction.doc;
      if (before !== undefined) {
        for (const wrap of mergedWraps(step, before, after)) {
          const pos = mapToEnd(transactions, index, stepIndex, wrap.pos, -1);
          if (pos < 0 || pos > doc.content.size) continue;
          const $pos = doc.resolve(pos);
          if ($pos.parent.type.name !== "paragraph" || $pos.parentOffset === 0) continue;
          if ($pos.parentOffset === $pos.parent.content.size) continue;
          repairs.push({ kind: "restore", pos, text: wrap.text });
        }
      }
      if (isStructuralJoin(step)) {
        afterJoin = true;
        return;
      }
      if (!afterJoin || linebreak === null) return;
      const conversion = before === undefined ? null : conversionOf(step, before, linebreak);
      if (conversion === null) {
        afterJoin = false;
        return;
      }
      const pos = mapToEnd(transactions, index, stepIndex, conversion.from, 1);
      repairs.push({ kind: "unconvert", pos, char: conversion.char, marks: conversion.marks });
    });
  });
}

/** The marks both neighbours of `pos` carry, so a restored wrap sits inside a mark spanning it. */
function sharedMarks(doc: PMNode, pos: number): readonly Mark[] {
  const $pos = doc.resolve(pos);
  const before = $pos.nodeBefore;
  const after = $pos.nodeAfter;
  if (before === null || after === null) return [];
  return before.marks.filter((mark) => mark.isInSet(after.marks));
}

/**
 * Keep source soft wraps through a split-then-rejoin (#1180): consume a wrap
 * an Enter split at, write it back when the two paragraphs are joined again,
 * and undo the newline-to-linebreak conversions ProseMirror's `join()`
 * appended. Returns the repairing transaction, or null when there is
 * nothing to repair.
 */
export function softWrapJoinRestore(
  transactions: readonly Transaction[],
  newState: EditorState
): Transaction | null {
  if (!transactions.some((transaction) => transaction.docChanged)) return null;
  const { schema, doc } = newState;
  const repairs: Repair[] = [];
  if (schema.nodes["paragraph"]?.spec.attrs?.[SOFT_WRAP_BEFORE_ATTR] !== undefined) {
    splitRepairs(transactions, doc, repairs);
  }
  joinRepairs(transactions, doc, schema.linebreakReplacement ?? null, repairs);
  if (repairs.length === 0) return null;

  // Descending order, each position mapped through the repairs already made,
  // so no repair can move a position still to be visited.
  repairs.sort((a, b) => b.pos - a.pos);
  const tr = newState.tr;
  for (const repair of repairs) {
    switch (repair.kind) {
      case "unconvert": {
        const pos = tr.mapping.map(repair.pos, 1);
        if (tr.doc.nodeAt(pos)?.type !== schema.linebreakReplacement) break;
        tr.replaceWith(pos, pos + 1, schema.text(repair.char, repair.marks));
        break;
      }
      case "restore": {
        const pos = tr.mapping.map(repair.pos, -1);
        tr.insert(pos, schema.text(repair.text, sharedMarks(tr.doc, pos)));
        break;
      }
      case "consume": {
        const from = tr.mapping.map(repair.pos, 1);
        const to = tr.mapping.map(repair.to, -1);
        if (to - from !== repair.text.length || tr.doc.textBetween(from, to) !== repair.text) break;
        tr.delete(from, to);
        break;
      }
      case "record": {
        const pos = tr.mapping.map(repair.pos, 1);
        const node = tr.doc.nodeAt(pos);
        if (node?.type.name !== "paragraph") break;
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, [SOFT_WRAP_BEFORE_ATTR]: repair.text });
        break;
      }
    }
  }
  if (!tr.docChanged) return null;
  tr.setMeta(SOFT_WRAP_JOIN_RESTORE_META, true);
  return tr;
}

/**
 * Issue #1589: the soft-wrap records (`mdSoftWrapBefore`) of `oldDoc` that
 * still hold in `newDoc`, a re-projection of it, positioned in `newDoc` (the
 * paragraph's start). A record holds when the recorded paragraph and the
 * textblock directly before it in document order (its rejoin partner — a
 * blockquote's last paragraph for one a Backspace lifted out) are both
 * untouched by the block-aligned diff of the two docs, and their content is
 * equal in `newDoc`. Empty, without diffing, when `oldDoc` records nothing.
 */
export function softWrapRecordsAcrossReprojection(
  oldDoc: PMNode,
  newDoc: PMNode
): { pos: number; text: string }[] {
  const textblocks: { node: PMNode; pos: number }[] = [];
  let recorded = false;
  oldDoc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    textblocks.push({ node, pos });
    if (node.type.name === "paragraph" && softWrapBefore(node) !== "") recorded = true;
    return false;
  });
  if (!recorded) return [];

  // Diff without the records themselves: a fresh parse never carries them,
  // and an attribute-only difference must not read as a change of the block.
  // (`setNodeMarkup` never resizes, so positions are the old doc's.)
  const cleared = new Transform(oldDoc);
  for (const { node, pos } of textblocks) {
    if (softWrapBefore(node) !== "") cleared.setNodeMarkup(pos, undefined, { ...node.attrs, [SOFT_WRAP_BEFORE_ATTR]: "" });
  }
  const ranges = reprojectionRanges(cleared.doc, newDoc);
  const untouched = (from: number, to: number): boolean => {
    for (let i = 0; i < ranges.length; i += 3) {
      const start = ranges[i]!;
      const oldSize = ranges[i + 1]!;
      if (start < to && start + oldSize > from) return false;
    }
    return true;
  };
  const sameContentAt = (old: PMNode, pos: number): PMNode | null => {
    if (pos < 0 || pos >= newDoc.content.size) return null;
    const now = newDoc.nodeAt(pos);
    return now !== null && now.type === old.type && now.content.eq(old.content) ? now : null;
  };

  const records: { pos: number; text: string }[] = [];
  textblocks.forEach(({ node, pos }, index) => {
    const text = softWrapBefore(node);
    if (text === "" || node.type.name !== "paragraph") return;
    const previous = index > 0 ? textblocks[index - 1]! : null;
    if (!untouched(previous?.pos ?? pos, pos + node.nodeSize)) return;
    const newPos = mapBlockStartAcrossReprojection(pos, ranges);
    if (sameContentAt(node, newPos) === null) return;
    if (previous !== null && sameContentAt(previous.node, mapBlockStartAcrossReprojection(previous.pos, ranges)) === null) {
      return;
    }
    records.push({ pos: newPos, text });
  });
  return records;
}

/**
 * Issue #1589: write `softWrapRecordsAcrossReprojection(oldDoc, tr.doc)` onto
 * `tr` — the re-projection's own transaction, so the records ride its metas
 * and history setting.
 */
export function carrySoftWrapRecords(oldDoc: PMNode, tr: Transaction): void {
  for (const { pos, text } of softWrapRecordsAcrossReprojection(oldDoc, tr.doc)) {
    const node = tr.doc.nodeAt(pos);
    if (node?.type.name !== "paragraph") continue;
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, [SOFT_WRAP_BEFORE_ATTR]: text });
  }
}

const softWrapJoinGuardKey = new PluginKey("dmSoftWrapJoinGuard");

/** Installs `softWrapJoinRestore` as an `appendTransaction` plugin. */
export const SoftWrapJoinGuard = Extension.create({
  name: "dmSoftWrapJoinGuard",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: softWrapJoinGuardKey,
        appendTransaction: (transactions, _oldState, newState) => softWrapJoinRestore(transactions, newState),
      }),
    ];
  },
});
