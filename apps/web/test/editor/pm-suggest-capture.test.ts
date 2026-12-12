import { describe, it, expect } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { history, undo, redo } from "@tiptap/pm/history";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import {
  buildDeleteCaptureTr,
  buildTypeOverTr,
  suggestCapturePlugins,
} from "../../src/editor/pm/pm-suggest-capture";
import { stripPendingSuggestions } from "../../src/editor/pm/pm-suggest-strip";

const schema = buildPmSchema();

function makeState(doc: PMNode): EditorState {
  return EditorState.create({ schema, doc, plugins: [...suggestCapturePlugins(), history()] });
}

/** Apply a builder's output, failing loudly (not silently) if it unexpectedly returned null. */
function apply(state: EditorState, tr: Transaction | null): EditorState {
  if (tr === null) throw new Error("expected a transaction, got null");
  return state.apply(tr);
}

/** Run a PM history command (undo/redo) headlessly and return the resulting state. */
function runCommand(
  state: EditorState,
  command: (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean
): EditorState {
  let result = state;
  const ok = command(state, (tr) => {
    result = state.apply(tr);
  });
  if (!ok) throw new Error("command returned false (nothing to run)");
  return result;
}

/**
 * Compact mark-layout string for readable assertions: a text run prints as
 * `[ins:"x"]` / `[del:"y"]` / plain text, a markerChip prints as `{chip}`,
 * top-level blocks are joined with `¶`.
 */
function describeNode(node: PMNode): string {
  if (node.isText) {
    const text = node.text ?? "";
    if (schema.marks.suggestIns!.isInSet(node.marks)) return `[ins:"${text}"]`;
    if (schema.marks.suggestDel!.isInSet(node.marks)) return `[del:"${text}"]`;
    return text;
  }
  if (node.type.name === "markerChip") return "{chip}";
  let out = "";
  node.content.forEach((child) => {
    out += describeNode(child);
  });
  return out;
}

function describeDoc(doc: PMNode): string {
  const blocks: string[] = [];
  doc.forEach((child) => blocks.push(describeNode(child)));
  return blocks.join("¶");
}

function countMarkerChips(doc: PMNode): number {
  let n = 0;
  doc.descendants((node) => {
    if (node.type.name === "markerChip") n += 1;
  });
  return n;
}

describe("pm-suggest-capture", () => {
  it("typing stamps suggestIns via an appended transaction; adjacent original text stays unmarked; typing at the run's tail extends it", () => {
    const { doc } = parseMarkdownToPm("Hello world\n", schema);
    const state0 = makeState(doc);

    // "Hello world": H1 e2 l3 l4 o5 ' '6 w7 o8 r9 l10 d11 — inserting a plain
    // (unmarked) char at 7 lands between "Hello " and "world".
    const result = state0.applyTransaction(state0.tr.insert(7, schema.text("X")));
    expect(result.transactions.length).toBe(2); // root insert + the stamping appendTransaction
    let state = result.state;
    expect(describeDoc(state.doc)).toBe('Hello [ins:"X"]world');

    // A second plain (unmarked) insert right after the ins run's tail must
    // extend the same run, not create a second adjacent one.
    state = apply(state, state.tr.insert(8, schema.text("Y")));
    expect(describeDoc(state.doc)).toBe('Hello [ins:"XY"]world');
  });

  it("Backspace (dir -1) del-marks the original char without deleting it; caret ends before the span", () => {
    const { doc } = parseMarkdownToPm("Hello world\n", schema);
    const state = makeState(doc);

    const from = 11; // the 'd' of "world"
    const to = 12;
    const tr = buildDeleteCaptureTr(state, from, to, -1);
    expect(tr).not.toBeNull();
    const next = apply(state, tr);

    expect(describeDoc(next.doc)).toBe('Hello worl[del:"d"]');
    expect(next.doc.textBetween(0, next.doc.content.size)).toBe(doc.textBetween(0, doc.content.size));
    expect(next.selection.empty).toBe(true);
    expect(next.selection.from).toBe(from);
  });

  it("Delete forward (dir +1) del-marks the original char without deleting it; caret ends after the span", () => {
    const { doc } = parseMarkdownToPm("Hello world\n", schema);
    const state = makeState(doc);

    const from = 1; // the 'H' of "Hello"
    const to = 2;
    const tr = buildDeleteCaptureTr(state, from, to, 1);
    expect(tr).not.toBeNull();
    const next = apply(state, tr);

    expect(describeDoc(next.doc)).toBe('[del:"H"]ello world');
    expect(next.selection.empty).toBe(true);
    expect(next.selection.from).toBe(to);
  });

  it("retraction: backspacing into a pending suggestIns actually removes it; full retraction restores the original doc exactly", () => {
    const { doc: originalDoc } = parseMarkdownToPm("Hello world\n", schema);
    let state = makeState(originalDoc);

    // Type "helllo" (a typo) as a fresh unmarked insert at the very start —
    // the stamp plugin marks the whole run suggestIns.
    let tr = state.tr.insert(1, schema.text("helllo"));
    tr = tr.setSelection(TextSelection.create(tr.doc, 7));
    state = apply(state, tr);
    expect(describeDoc(state.doc)).toBe('[ins:"helllo"]Hello world');

    // Backspace x3 from the tail: each one actually removes ins text
    // (retraction), never del-marks it.
    for (let i = 0; i < 3; i++) {
      const pos = state.selection.from;
      const bsTr = buildDeleteCaptureTr(state, pos - 1, pos, -1);
      expect(bsTr).not.toBeNull();
      state = apply(state, bsTr);
    }
    expect(describeDoc(state.doc)).toBe('[ins:"hel"]Hello world');

    // Full retraction: keep backspacing until every ins char is gone. Since
    // no suggestDel mark was ever added along the way, the doc must come back
    // byte-for-byte (and mark-for-mark) identical to the original.
    let guard = 0;
    while (describeDoc(state.doc) !== "Hello world" && guard < 10) {
      const pos = state.selection.from;
      const bsTr = buildDeleteCaptureTr(state, pos - 1, pos, -1);
      expect(bsTr).not.toBeNull();
      state = apply(state, bsTr);
      guard++;
    }

    expect(state.doc.eq(originalDoc)).toBe(true);
  });

  it("Backspace over already-del text just moves the caret; the del span is untouched (not double-marked)", () => {
    const { doc } = parseMarkdownToPm("Hello world\n", schema);
    let state = makeState(doc);

    const delTr = state.tr.addMark(1, 6, schema.marks.suggestDel!.create());
    state = state.apply(delTr);
    expect(describeDoc(state.doc)).toBe('[del:"Hello"] world');

    const before = state.doc;
    const tr = buildDeleteCaptureTr(state, 5, 6, -1); // the 'o' of "Hello", already del-marked
    expect(tr).not.toBeNull();
    expect(tr!.docChanged).toBe(false); // selection-only — no steps
    const next = apply(state, tr);

    expect(next.doc.eq(before)).toBe(true);
    expect(next.selection.empty).toBe(true);
    expect(next.selection.from).toBe(5);
  });

  it("type-over a pure-original selection: del-marks the original, inserts ins text after it, caret after", () => {
    const { doc } = parseMarkdownToPm("Hello world\n", schema);
    const state = makeState(doc);

    const tr = buildTypeOverTr(state, 1, 6, "new"); // selects "Hello"
    expect(tr).not.toBeNull();
    const next = apply(state, tr);

    expect(describeDoc(next.doc)).toBe('[del:"Hello"][ins:"new"] world');
    expect(next.selection.empty).toBe(true);
    expect(next.selection.from).toBe(6 + "new".length);
  });

  it("type-over a mixed ins+original selection: ins parts are removed, original parts del-marked, insertion after", () => {
    const insMark = schema.marks.suggestIns!.create();
    const para = schema.nodes.paragraph!.create(null, [
      schema.text("aa"),
      schema.text("XX", [insMark]),
      schema.text("bb"),
    ]);
    const doc = schema.nodes.doc!.create(null, [para]);
    const state = makeState(doc);

    // [2,6): 2nd 'a' (plain) + "XX" (ins) + 1st 'b' (plain).
    const tr = buildTypeOverTr(state, 2, 6, "Q");
    expect(tr).not.toBeNull();
    const next = apply(state, tr);

    expect(describeDoc(next.doc)).toBe('a[del:"ab"][ins:"Q"]b');
    expect(next.selection.empty).toBe(true);
    expect(next.selection.from).toBe(4 + 1); // insertAt (4) + "Q".length
  });

  it("type-over an already-del selection: del text is untouched (not double-marked), ins inserted after", () => {
    const delMark = schema.marks.suggestDel!.create();
    const para = schema.nodes.paragraph!.create(null, [schema.text("bb", [delMark])]);
    const doc = schema.nodes.doc!.create(null, [para]);
    const state = makeState(doc);

    const tr = buildTypeOverTr(state, 1, 3, "Q"); // the whole del-marked "bb"
    expect(tr).not.toBeNull();
    const next = apply(state, tr);

    expect(describeDoc(next.doc)).toBe('[del:"bb"][ins:"Q"]');

    let sawBoth = false;
    next.doc.descendants((node) => {
      if (node.isText && schema.marks.suggestIns!.isInSet(node.marks) && schema.marks.suggestDel!.isInSet(node.marks)) {
        sawBoth = true;
      }
    });
    expect(sawBoth).toBe(false);
  });

  it("D-2: a markerChip inside a delete-capture range survives untouched; flanking text is del-marked", () => {
    const chip = schema.nodes.markerChip!.create({
      rawText: "<!--x-->",
      markerId: "m1",
      markerType: "comment",
      author: null,
      principalKind: null,
    });
    const para = schema.nodes.paragraph!.create(null, [schema.text("before"), chip, schema.text("after")]);
    const doc = schema.nodes.doc!.create(null, [para]);
    const state = makeState(doc);

    // "before" b1 e2 f3 o4 r5 e6 (positions 1-7), chip at 7-8, "after" a8 f9 t10 e11 r12 (8-13).
    const tr = buildDeleteCaptureTr(state, 3, 10, -1);
    expect(tr).not.toBeNull();
    const next = apply(state, tr);

    expect(describeDoc(next.doc)).toBe('be[del:"fore"]{chip}[del:"af"]ter');
    expect(countMarkerChips(next.doc)).toBe(1);
    expect(next.doc.childCount).toBe(1);
    expect(next.selection.from).toBe(3);
  });

  it("D-3: a cross-block selection del-marks each block's own covered text; block count and boundaries are preserved", () => {
    const p1 = schema.nodes.paragraph!.create(null, [schema.text("aaaa")]);
    const p2 = schema.nodes.paragraph!.create(null, [schema.text("bbbb")]);
    const doc = schema.nodes.doc!.create(null, [p1, p2]);
    const state = makeState(doc);

    // p1 spans [0,6) text "aaaa" at [1,5); p2 spans [6,12) text "bbbb" at [7,11).
    const tr = buildDeleteCaptureTr(state, 3, 9, 1);
    expect(tr).not.toBeNull();
    const next = apply(state, tr);

    expect(next.doc.childCount).toBe(2);
    expect(next.doc.child(0).type.name).toBe("paragraph");
    expect(next.doc.child(1).type.name).toBe("paragraph");
    expect(describeDoc(next.doc)).toBe('aa[del:"aa"]¶[del:"bb"]bb');
    expect(next.selection.from).toBe(9);
  });

  it("returns null for doc-start Backspace, doc-end Delete, and a Backspace crossing a block boundary", () => {
    const { doc } = parseMarkdownToPm("Hello world\n", schema);
    const state = makeState(doc);
    const size = doc.content.size;

    expect(buildDeleteCaptureTr(state, -1, 0, -1)).toBeNull();
    expect(buildDeleteCaptureTr(state, size, size + 1, 1)).toBeNull();

    const p1 = schema.nodes.paragraph!.create(null, [schema.text("aaaa")]);
    const p2 = schema.nodes.paragraph!.create(null, [schema.text("bbbb")]);
    const twoBlockDoc = schema.nodes.doc!.create(null, [p1, p2]);
    const state2 = makeState(twoBlockDoc);
    const boundaryPos = p1.nodeSize; // 6 — the shared position between p1's end and p2's start
    expect(buildDeleteCaptureTr(state2, boundaryPos, boundaryPos + 1, -1)).toBeNull();
  });

  it("undo/redo: a single undo removes a typed insertion AND its suggestIns stamp together; a full sequence round-trips exactly", () => {
    const { doc: originalDoc } = parseMarkdownToPm("Hello world\n", schema);
    let state = makeState(originalDoc);

    state = apply(state, state.tr.insert(7, schema.text("X")));
    expect(describeDoc(state.doc)).toBe('Hello [ins:"X"]world');

    // If the stamp were a separate history item, one undo would only strip
    // the mark, leaving unmarked "X" — instead it must fully restore the doc.
    state = runCommand(state, undo);
    expect(state.doc.eq(originalDoc)).toBe(true);

    state = runCommand(state, redo);
    expect(describeDoc(state.doc)).toBe('Hello [ins:"X"]world');

    // Continue the scripted sequence: strike "Hello", then type-over "world".
    state = apply(state, buildDeleteCaptureTr(state, 1, 6, -1));
    state = apply(state, buildTypeOverTr(state, 8, 13, "earth"));
    const finalDoc = state.doc;
    expect(describeDoc(finalDoc)).toBe('[del:"Hello"] [ins:"X"][del:"world"][ins:"earth"]');

    let guard = 0;
    while (!state.doc.eq(originalDoc) && guard < 10) {
      state = runCommand(state, undo);
      guard++;
    }
    expect(state.doc.eq(originalDoc)).toBe(true);

    guard = 0;
    while (!state.doc.eq(finalDoc) && guard < 10) {
      state = runCommand(state, redo);
      guard++;
    }
    expect(state.doc.eq(finalDoc)).toBe(true);
  });

  it("Backspace over committed inline-code text del-marks it without dropping the code mark (byte-leak fix)", () => {
    const codeMark = schema.marks.code!.create();
    const para = schema.nodes.paragraph!.create(null, [
      schema.text("a "),
      schema.text("code span", [codeMark]),
      schema.text(" b"),
    ]);
    const doc = schema.nodes.doc!.create(null, [para]);
    const state = makeState(doc);

    // "a " at [1,3), "code span" at [3,12), " b" at [12,14).
    const from = 3;
    const to = from + "code span".length;
    const tr = buildDeleteCaptureTr(state, from, to, -1);
    expect(tr).not.toBeNull();
    const next = apply(state, tr);

    // Backspace del-marks in place — the doc's text is unchanged.
    expect(next.doc.textBetween(0, next.doc.content.size)).toBe(doc.textBetween(0, doc.content.size));

    let sawDelAndCode = false;
    next.doc.nodesBetween(from, to, (node) => {
      if (node.isText && schema.marks.suggestDel!.isInSet(node.marks) && schema.marks.code!.isInSet(node.marks)) {
        sawDelAndCode = true;
      }
      return true;
    });
    expect(sawDelAndCode).toBe(true);
  });

  it("typing strictly inside a code span inherits the code mark, gets stamped suggestIns, and strips back to the original doc", () => {
    const codeMark = schema.marks.code!.create();
    const para = schema.nodes.paragraph!.create(null, [schema.text("`", []), schema.text("ab", [codeMark])]);
    const doc = schema.nodes.doc!.create(null, [para]);
    const originalDoc = doc;
    const state = makeState(doc);

    // "ab" (code-marked) sits at [2,4). insertText at pos 3 (between 'a' and
    // 'b') inherits marksAcross that boundary — i.e. the code mark — which is
    // exactly the mark-inheritance path where the excludes:"_" bug used to
    // silently drop the appended stamp's suggestIns.
    const result = state.applyTransaction(state.tr.insertText("X", 3));
    expect(result.transactions.length).toBe(2); // root insert + the stamping appendTransaction
    const next = result.state;

    let sawInsAndCode = false;
    next.doc.descendants((node) => {
      if (
        node.isText &&
        node.text === "X" &&
        schema.marks.suggestIns!.isInSet(node.marks) &&
        schema.marks.code!.isInSet(node.marks)
      ) {
        sawInsAndCode = true;
      }
    });
    expect(sawInsAndCode).toBe(true);

    const stripped = stripPendingSuggestions(next.doc);
    expect(stripped.eq(originalDoc)).toBe(true);
  });

  it("stamping is idempotent: inserting text that already carries suggestIns produces no extra appended transaction", () => {
    const { doc } = parseMarkdownToPm("Hello world\n", schema);
    const state = makeState(doc);

    const insMark = schema.marks.suggestIns!.create();
    const tr = state.tr.insert(7, schema.text("X", [insMark]));
    const result = state.applyTransaction(tr);

    expect(result.transactions.length).toBe(1); // no appended stamp transaction — already marked
    expect(describeDoc(result.state.doc)).toBe('Hello [ins:"X"]world');
  });
});
