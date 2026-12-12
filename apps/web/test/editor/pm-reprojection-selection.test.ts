// storage#305 — pure selection mapping across a source-change re-projection.
// Positions are asserted through the text around the caret, never as raw
// numbers, so the cases read as the user would see them.

import { describe, expect, it } from "vitest";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { AllSelection, NodeSelection, Selection, TextSelection } from "@tiptap/pm/state";
import { Transform } from "@tiptap/pm/transform";

import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import {
  mapPositionAcrossReprojection,
  mapSelectionAcrossReprojection,
  reprojectionRanges,
} from "../../src/editor/pm/pm-reprojection-selection";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";

const schema = buildPmSchema();
const doc = (md: string): PMNode => parseMarkdownToPm(md, schema).doc;

/** Position right after the first occurrence of `needle` in a text node. */
function after(d: PMNode, needle: string): number {
  let found = -1;
  d.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isText && typeof node.text === "string") {
      const i = node.text.indexOf(needle);
      if (i >= 0) found = pos + i + needle.length;
    }
    return found < 0;
  });
  if (found < 0) throw new Error(`"${needle}" not found`);
  return found;
}

/** `[textBefore|textAfter]` of a caret inside its textblock. */
function around(d: PMNode, sel: Selection): string {
  const $p = d.resolve(sel.head);
  return `${$p.parent.textBetween(0, $p.parentOffset)}|${$p.parent.textBetween($p.parentOffset, $p.parent.content.size)}`;
}

const OLD = "# T\n\n1. First step.\n2. Surface both versions with a diff.\n3. Third step.\n";
const NEW = "# T\n\n1. First step.\n2. Surface both versions with a diff — AGENT-REWROTE-STEP-TWO.\n3. Third step.\n";

describe("reprojectionRanges", () => {
  it("is empty for equal docs", () => {
    expect(reprojectionRanges(doc(OLD), doc(OLD))).toEqual([]);
  });

  it("finds the one replaced span at character granularity", () => {
    const a = doc(OLD);
    const b = doc(NEW);
    const ranges = reprojectionRanges(a, b);
    // Common prefix ends after "diff", common suffix is the final "." — so
    // the old span is empty and the new span is the inserted text.
    const start = after(a, "with a diff");
    expect(ranges).toEqual([start, 0, " — AGENT-REWROTE-STEP-TWO".length]);
    expect(b.textBetween(start, start + ranges[2]!)).toBe(" — AGENT-REWROTE-STEP-TWO");
  });

  it("clamps the overlap on repeated characters into a pure insertion / deletion", () => {
    expect(reprojectionRanges(doc("aa\n"), doc("aaa\n"))).toEqual([3, 0, 1]);
    expect(reprojectionRanges(doc("aaa\n"), doc("aa\n"))).toEqual([3, 1, 0]);
  });

  it("keeps an edit inside a list and a trailing-paragraph removal as two ranges", () => {
    // StarterKit's trailing-node plugin appends an empty paragraph after a
    // list that ends the mounted doc; the parser never produces one. A single
    // prefix/suffix span would swallow everything from the edit to the end.
    const a = doc(OLD);
    const trailing = a.type.create(a.attrs, a.content.append(Fragment.from(schema.nodes["paragraph"]!.create())));
    expect(trailing.content.size).toBe(a.content.size + 2);
    const b = doc(NEW);
    const ranges = reprojectionRanges(trailing, b);
    const start = after(a, "with a diff");
    expect(ranges).toEqual([start, 0, " — AGENT-REWROTE-STEP-TWO".length, a.content.size, 2, 0]);
  });

  it("a deleted middle block is one range covering exactly that block", () => {
    const a = doc("One.\n\nTwo.\n\nThree.\n");
    const b = doc("One.\n\nThree.\n");
    expect(reprojectionRanges(a, b)).toEqual([6, 6, 0]);
  });
});

describe("mapPositionAcrossReprojection", () => {
  const diff = [10, 4, 10];
  it("keeps positions before the change and at its start", () => {
    expect(mapPositionAcrossReprojection(3, diff)).toBe(3);
    expect(mapPositionAcrossReprojection(10, diff)).toBe(10);
  });
  it("shifts positions at and after the old end by the size delta", () => {
    expect(mapPositionAcrossReprojection(14, diff)).toBe(20);
    expect(mapPositionAcrossReprojection(30, diff)).toBe(36);
  });
  it("collapses positions strictly inside the change to its start (CM6 assoc -1 parity)", () => {
    expect(mapPositionAcrossReprojection(12, diff)).toBe(10);
  });
  it("is the identity with no ranges, and accumulates across ranges", () => {
    expect(mapPositionAcrossReprojection(12, [])).toBe(12);
    expect(mapPositionAcrossReprojection(30, [10, 4, 10, 20, 2, 0])).toBe(34);
  });
});

// #1475: Read keeps an endpoint of a drag that started inside an island on the
// island's outer edge (pm-islands.ts readOnlyAtomEdgeSelection). An adopt
// while that selection stands must keep it there, not push it into the next
// textblock and drop the island.
describe("mapSelectionAcrossReprojection: an island-edge endpoint (#1475)", () => {
  const OLD_ISLAND = "Before one.\n\n<div>island</div>\n\nAfter two.\n";
  const NEW_ISLAND = "Before one.\n\n<div>island</div>\n\nAfter TWO.\n";
  const islandAt = (d: PMNode): { pos: number; end: number } => {
    let pos = -1;
    d.forEach((child, offset) => {
      if (pos < 0 && child.type.name === "opaqueBlock") pos = offset;
    });
    if (pos < 0) throw new Error("no island");
    return { pos, end: pos + d.nodeAt(pos)!.nodeSize };
  };

  it("keeps a backward selection's island-end anchor on the island's far edge", () => {
    const a = doc(OLD_ISLAND);
    const b = doc(NEW_ISLAND);
    expect(islandAt(a).pos).toBeGreaterThan(0);
    const sel = new TextSelection(a.resolve(islandAt(a).end), a.resolve(after(a, "Bef")));
    const mapped = mapSelectionAcrossReprojection(a, b, sel);
    expect(mapped.anchor).toBe(islandAt(b).end);
    expect(mapped.head).toBe(after(b, "Bef"));
    expect(b.slice(mapped.from, mapped.to).content.lastChild?.type.name).toBe("opaqueBlock");
  });

  it("keeps a forward selection's island-start anchor before the island", () => {
    const a = doc(OLD_ISLAND);
    const b = doc(NEW_ISLAND);
    const sel = new TextSelection(a.resolve(islandAt(a).pos), a.resolve(after(a, "Aft")));
    const mapped = mapSelectionAcrossReprojection(a, b, sel);
    expect(mapped.anchor).toBe(islandAt(b).pos);
    expect(mapped.head).toBe(after(b, "Aft"));
    expect(b.slice(mapped.from, mapped.to).content.firstChild?.type.name).toBe("opaqueBlock");
  });

  it("follows an island shifted by an edit above it", () => {
    const a = doc(OLD_ISLAND);
    const b = doc("Before one, longer now.\n\n<div>island</div>\n\nAfter two.\n");
    const sel = new TextSelection(a.resolve(islandAt(a).pos), a.resolve(after(a, "After t")));
    const mapped = mapSelectionAcrossReprojection(a, b, sel);
    expect(mapped.anchor).toBe(islandAt(b).pos);
    expect(mapped.head).toBe(after(b, "After t"));
  });

  it("falls back to the nearest text when the island is gone", () => {
    const a = doc(OLD_ISLAND);
    const b = doc("Before one.\n\nAfter TWO.\n");
    const sel = new TextSelection(a.resolve(islandAt(a).pos), a.resolve(after(a, "After t")));
    const mapped = mapSelectionAcrossReprojection(a, b, sel);
    expect(mapped).toBeInstanceOf(TextSelection);
    expect(b.resolve(mapped.anchor).parent.inlineContent).toBe(true);
    expect(b.resolve(mapped.head).parent.inlineContent).toBe(true);
  });
});

describe("mapSelectionAcrossReprojection", () => {
  it("issue #305: a caret at the end of the rewritten line ends after the inserted text", () => {
    const a = doc(OLD);
    const b = doc(NEW);
    const sel = TextSelection.create(a, after(a, "with a diff."));
    const mapped = mapSelectionAcrossReprojection(a, b, sel);
    expect(mapped.empty).toBe(true);
    expect(around(b, mapped)).toBe("Surface both versions with a diff — AGENT-REWROTE-STEP-TWO.|");
  });

  it("a caret on an untouched earlier line stays exactly where it was", () => {
    const a = doc(OLD);
    const b = doc(NEW);
    const sel = TextSelection.create(a, after(a, "First"));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("First| step.");
  });

  it("a caret on an untouched later line shifts with the insertion", () => {
    const a = doc(OLD);
    const b = doc(NEW);
    const sel = TextSelection.create(a, after(a, "Third"));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("Third| step.");
  });

  it("a caret inside the rewritten span collapses to the span's start", () => {
    const a = doc("Alpha beta gamma.\n");
    const b = doc("Alpha BETA gamma.\n");
    const sel = TextSelection.create(a, after(a, "be"));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("Alpha |BETA gamma.");
  });

  it("a range spanning the change keeps its untouched ends", () => {
    const a = doc("Alpha beta gamma.\n");
    const b = doc("Alpha BETA gamma.\n");
    const sel = TextSelection.create(a, after(a, "Al"), after(a, "gam"));
    const mapped = mapSelectionAcrossReprojection(a, b, sel);
    expect(b.textBetween(mapped.from, mapped.to)).toBe("pha BETA gam");
  });

  it("a caret at the exact insertion point stays before the inserted text (CM6 parity)", () => {
    const a = doc("foo.\n");
    const b = doc("foo. bar.\n");
    const sel = TextSelection.create(a, after(a, "foo."));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("foo.| bar.");
  });

  it("a caret whose block was deleted lands in the nearest surviving text", () => {
    const a = doc("One.\n\nTwo.\n\nThree.\n");
    const b = doc("One.\n\nThree.\n");
    const sel = TextSelection.create(a, after(a, "Tw"));
    const mapped = mapSelectionAcrossReprojection(a, b, sel);
    expect(mapped instanceof TextSelection).toBe(true);
    expect(around(b, mapped)).toBe("|Three.");
  });

  it("equal docs map every selection to itself", () => {
    const a = doc(OLD);
    const b = doc(OLD);
    const sel = TextSelection.create(a, after(a, "with a diff."));
    expect(mapSelectionAcrossReprojection(a, b, sel).head).toBe(sel.head);
    expect(mapSelectionAcrossReprojection(a, b, new AllSelection(a)) instanceof AllSelection).toBe(true);
  });

  it("a node selection on an island survives an edit before it, and a rewrite of it", async () => {
    const island = "<pre data-l=\"js\">\nconst x = 1;\n</pre>\n";
    const a = doc(`Intro.\n\n${island}\nOutro.\n`);
    let islandPos = -1;
    a.descendants((node, pos) => {
      if (islandPos < 0 && node.type.name === "opaqueBlock") islandPos = pos;
      return islandPos < 0;
    });
    expect(islandPos).toBeGreaterThan(0);
    const nodeSel = NodeSelection.create(a, islandPos);

    // An edit BEFORE the island shifts it (and, since island attrs carry
    // source offsets, re-projects it as a not-`eq` node) — still selected.
    const shiftedNew = doc(`Intro CHANGED.\n\n${island}\nOutro.\n`);
    const kept = mapSelectionAcrossReprojection(a, shiftedNew, nodeSel);
    expect(kept instanceof NodeSelection).toBe(true);
    expect((kept as NodeSelection).node.type.name).toBe("opaqueBlock");
    expect(kept.from).toBe(islandPos + " CHANGED".length);

    // The island itself rewritten in place: the rewritten island is selected.
    const rewrittenNew = doc("Intro.\n\n<pre data-l=\"js\">\nconst x = 2;\n</pre>\n\nOutro.\n");
    const rewritten = mapSelectionAcrossReprojection(a, rewrittenNew, nodeSel);
    expect(rewritten instanceof NodeSelection).toBe(true);
    expect(rewritten.from).toBe(islandPos);
    expect(rewrittenNew.nodeAt(rewritten.from)!.type.name).toBe("opaqueBlock");

    // The island deleted and prose in its place: a caret in that prose.
    const goneNew = doc("Intro.\n\nPlain text now.\n\nOutro.\n");
    const gone = mapSelectionAcrossReprojection(a, goneNew, nodeSel);
    expect(gone instanceof NodeSelection).toBe(false);
    expect(gone instanceof TextSelection).toBe(true);
  });

  // Regression cases from the adversarial verify of the first cut: a
  // forward-only pairing walk that stopped at the first island / attr change
  // collapsed every later block into one range.
  it("an island between the edit and the caret leaves the caret alone (verify F3)", () => {
    const a = doc("Intro.\n\n<pre data-l=\"js\">\nconst x = 1;\n</pre>\n\n- one\n- two three four\n");
    const b = doc("Intro rewritten by the agent.\n\n<pre data-l=\"js\">\nconst x = 1;\n</pre>\n\n- one\n- two three four\n");
    const sel = TextSelection.create(a, after(a, "two "));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("two |three four");
    // Only the paragraph edit is a range; the island's shifted sourceFrom is not.
    expect(reprojectionRanges(a, b).length).toBe(3);
  });

  it("untouched prose between two islands is untouched by a change above (verify F1)", () => {
    // Fenced blocks, not `---`: since #760 a rule projects as an editable
    // thematicBreak atom, so it no longer exercises islands (see the twin).
    const body = "Alpha paragraph stays.\n\nBravo paragraph stays.\n\nCharlie paragraph stays.\n";
    const fence = "<pre data-l=\"\">\nfenced island\n</pre>";
    const a = doc(`# Release notes\n\n${fence}\n\n${body}\n${fence}\n\nFooter paragraph.\n`);
    const b = doc(`# Release notes v2\n\n${fence}\n\n${body}\n${fence}\n\nFooter paragraph.\n`);
    expect(a.child(1).type.name).toBe("opaqueBlock");
    const sel = TextSelection.create(a, after(a, "Charlie paragraph stays."));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("Charlie paragraph stays.|");
    expect(reprojectionRanges(a, b)).toEqual([after(a, "# Release notes".slice(2)), 0, 3]);
  });

  it("untouched prose between two rules is untouched by a change above (#760 twin of verify F1)", () => {
    const body = "Alpha paragraph stays.\n\nBravo paragraph stays.\n\nCharlie paragraph stays.\n";
    const a = doc(`# Release notes\n\n---\n\n${body}\n---\n\nFooter paragraph.\n`);
    const b = doc(`# Release notes v2\n\n---\n\n${body}\n---\n\nFooter paragraph.\n`);
    expect(a.child(1).type.name).toBe("thematicBreak");
    const sel = TextSelection.create(a, after(a, "Charlie paragraph stays."));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("Charlie paragraph stays.|");
    expect(reprojectionRanges(a, b)).toEqual([after(a, "# Release notes".slice(2)), 0, 3]);
  });

  it("a node selection on the third fence stays on the third fence when the second is rewritten (verify F2)", () => {
    const a = doc("<pre data-l=\"js\">\na\n</pre>\n\n<pre data-l=\"js\">\nb\n</pre>\n\n<pre data-l=\"js\">\nc\n</pre>\n");
    const b = doc("<pre data-l=\"js\">\na\n</pre>\n\n<pre data-l=\"js\">\nbbbb\n</pre>\n\n<pre data-l=\"js\">\nc\n</pre>\n");
    const third = NodeSelection.create(a, 2);
    expect((third.node.attrs as { rawText: string }).rawText).toContain("c");
    const mapped = mapSelectionAcrossReprojection(a, b, third);
    expect(mapped instanceof NodeSelection).toBe(true);
    expect(((mapped as NodeSelection).node.attrs as { rawText: string }).rawText).toContain("\nc\n");
    // And a selection on the rewritten second fence stays on it.
    const second = mapSelectionAcrossReprojection(a, b, NodeSelection.create(a, 1));
    expect(second instanceof NodeSelection).toBe(true);
    expect(((second as NodeSelection).node.attrs as { rawText: string }).rawText).toContain("bbbb");
  });

  it("a heading demotion above plus an edit below leave a caret between them in place (verify F4)", () => {
    const a = doc("# A\n\nB text\n\nC text\n");
    const b = doc("## A\n\nB text\n\nC TEXT\n");
    const sel = TextSelection.create(a, after(a, "B text"));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("B text|");
    const list = doc("- one\n- two\n\nAfter.\n");
    const ordered = doc("1. one\n2. two\n\nAfter!\n");
    const inList = TextSelection.create(list, after(list, "two"));
    expect(around(ordered, mapSelectionAcrossReprojection(list, ordered, inList))).toBe("two|");
  });

  it("a block inserted in the middle with changes at both ends pairs from the back (two-sided walk)", () => {
    const a = doc("# A\n\nB text\n\nC text\n");
    const b = doc("Para A\n\nX new\n\nB text\n\nC TEXT\n");
    const sel = TextSelection.create(a, after(a, "B text"));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("B text|");
    const inC = TextSelection.create(a, after(a, "C "));
    expect(around(b, mapSelectionAcrossReprojection(a, b, inC))).toBe("C |TEXT");
  });

  it("a block deleted in the middle with changes at both ends keeps a later caret", () => {
    const a = doc("# A\n\nX old\n\nB text\n\nC text\n");
    const b = doc("Para A\n\nB text\n\nC TEXT\n");
    const sel = TextSelection.create(a, after(a, "B text"));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("B text|");
  });

  // Round-2 verify regressions.
  it("a paragraph deleted above a list whose first item was edited leaves a caret in item two (R2 alignment)", () => {
    const a = doc("Intro paragraph that gets deleted.\n\n- item one\n- item two\n\nFooter.\n");
    const b = doc("- item ONE\n- item two\n\nFooter.\n");
    const sel = TextSelection.create(a, after(a, "item two"));
    expect(around(b, mapSelectionAcrossReprojection(a, b, sel))).toBe("item two|");
    const c = doc("New intro.\n\n- item ONE\n- item two\n\nFooter.\n");
    expect(around(c, mapSelectionAcrossReprojection(a, c, sel))).toBe("item two|");
    const d = doc("- item ONE\n- item two\n\nFooter!\n");
    expect(around(d, mapSelectionAcrossReprojection(a, d, sel))).toBe("item two|");
  });

  it("a node selection survives a block inserted directly before it (R2 selection)", () => {
    const a = doc("<pre data-l=\"js\">\na\n</pre>\n\n<pre data-l=\"js\">\nb\n</pre>\n");
    const b = doc("<pre data-l=\"js\">\na\n</pre>\n\n<pre data-l=\"js\">\nNEW\n</pre>\n\n<pre data-l=\"js\">\nb\n</pre>\n");
    const second = NodeSelection.create(a, 1);
    expect((second.node.attrs as { rawText: string }).rawText).toContain("\nb\n");
    const mapped = mapSelectionAcrossReprojection(a, b, second);
    expect(mapped instanceof NodeSelection).toBe(true);
    expect(((mapped as NodeSelection).node.attrs as { rawText: string }).rawText).toContain("\nb\n");
    const p = doc("A.\n\n<pre data-l=\"js\">\nX\n</pre>\n");
    const q = doc("A.\n\n<pre data-l=\"py\">\nY\n</pre>\n\n<pre data-l=\"js\">\nX\n</pre>\n");
    const first = NodeSelection.create(p, after(p, "A.") + 1);
    const kept = mapSelectionAcrossReprojection(p, q, first);
    expect(kept instanceof NodeSelection).toBe(true);
    expect(((kept as NodeSelection).node.attrs as { rawText: string }).rawText).toContain("\nX\n");
  });

  it("a node selection survives a rewritten sibling before it plus an insertion between (R3)", () => {
    const a = doc("<pre data-l=\"py\">\nold\n</pre>\n\n<pre data-l=\"js\">\nb\n</pre>\n");
    const b = doc("<pre data-l=\"py\">\nNEW\n</pre>\n\n<pre data-l=\"js\">\nINSERTED\n</pre>\n\n<pre data-l=\"js\">\nb\n</pre>\n");
    const onB = NodeSelection.create(a, 1);
    expect((onB.node.attrs as { rawText: string }).rawText).toContain("\nb\n");
    const mapped = mapSelectionAcrossReprojection(a, b, onB);
    expect(mapped instanceof NodeSelection).toBe(true);
    expect(((mapped as NodeSelection).node.attrs as { rawText: string }).rawText).toContain("\nb\n");
    // Symmetric: a deletion ending exactly at the node plus an insertion there.
    const c = doc("A.\n\n<pre data-l=\"py\">\nold\n</pre>\n\n<pre data-l=\"js\">\nb\n</pre>\n");
    const d = doc("<pre data-l=\"js\">\nNEW\n</pre>\n\n<pre data-l=\"js\">\nb\n</pre>\n");
    const onBc = NodeSelection.create(c, after(c, "A.") + 2);
    expect((onBc.node.attrs as { rawText: string }).rawText).toContain("\nb\n");
    const mappedC = mapSelectionAcrossReprojection(c, d, onBc);
    expect(mappedC instanceof NodeSelection).toBe(true);
    expect(((mappedC as NodeSelection).node.attrs as { rawText: string }).rawText).toContain("\nb\n");
    // And a node rewritten in place with an insertion right after it stays itself.
    const e = doc("<pre data-l=\"js\">\nX\n</pre>\n\nTail.\n");
    const f = doc("<pre data-l=\"js\">\nX2\n</pre>\n\n<pre data-l=\"js\">\nAFTER\n</pre>\n\nTail.\n");
    const onX = mapSelectionAcrossReprojection(e, f, NodeSelection.create(e, 0));
    expect(onX instanceof NodeSelection).toBe(true);
    expect(((onX as NodeSelection).node.attrs as { rawText: string }).rawText).toContain("X2");
  });

  it("a node selection swallowed by a wider deletion degrades to a caret at the deletion point (R4)", () => {
    const a = doc("Head.\n\nMid.\n\n<pre data-l=\"js\">\nb\n</pre>\n\nTail.\n");
    const b = doc("Head.\n\nTail.\n");
    const onB = NodeSelection.create(a, after(a, "Mid.") + 1);
    expect((onB.node.attrs as { rawText: string }).rawText).toContain("\nb\n");
    const mapped = mapSelectionAcrossReprojection(a, b, onB);
    expect(mapped instanceof NodeSelection).toBe(false);
    expect(around(b, mapped)).toBe("|Tail.");
  });

  it("pending suggestion marks are not edits when told to ignore them (R2 suggest)", () => {
    const src = "Alpha.\n\nThe quick brown fox.\n\nOmega.\n";
    const fresh = doc(src);
    const del = schema.marks["suggestDel"]!;
    const ins = schema.marks["suggestIns"]!;
    const from = after(fresh, "The ");
    const marked = new Transform(fresh).addMark(from, from + "quick brown".length, del.create()).doc;
    const caret = TextSelection.create(marked, after(marked, "bro"));
    const opts = { ignoreMarkNames: ["suggestIns", "suggestDel"] };
    expect(around(fresh, mapSelectionAcrossReprojection(marked, fresh, caret, opts))).toBe("The quick bro|wn fox.");
    // Without the option the marked span reads as a change (the caret collapses to its start).
    expect(around(fresh, mapSelectionAcrossReprojection(marked, fresh, caret))).toBe("The |quick brown fox.");
    // Pending INSERTED text is genuinely absent from the fresh parse: it is a range.
    const withIns = new Transform(fresh).insert(from, schema.text("INSERTED ", [ins.create()])).doc;
    const afterFox = TextSelection.create(withIns, after(withIns, "fox."));
    expect(around(fresh, mapSelectionAcrossReprojection(withIns, fresh, afterFox, opts))).toBe("The quick brown fox.|");
    const insideIns = TextSelection.create(withIns, after(withIns, "INS"));
    expect(around(fresh, mapSelectionAcrossReprojection(withIns, fresh, insideIns, opts))).toBe("The |quick brown fox.");
  });

  it("ranges stay ascending and sum to the size delta on mixed documents", () => {
    const pairs: Array<[string, string]> = [
      ["# A\n\nB text\n\nC text\n", "Para A\n\nX new\n\nB text\n\nC TEXT\n"],
      ["<pre data-l=\"js\">\na\n</pre>\n\n<pre data-l=\"js\">\nb\n</pre>\n\n<pre data-l=\"js\">\nc\n</pre>\n", "<pre data-l=\"js\">\na\n</pre>\n\n<pre data-l=\"js\">\nbbbb\n</pre>\n\n<pre data-l=\"js\">\nc\n</pre>\n"],
      ["- one\n- two\n\nAfter.\n", "1. one\n2. two\n\nAfter!\n"],
      ["One.\n\nTwo.\n\nThree.\n", "Three.\n"],
      ["> q\n\nx\n", "> q2\n\n![i](a.png)\n\nx\n"],
      ["Intro paragraph that gets deleted.\n\n- item one\n- item two\n\nFooter.\n", "- item ONE\n- item two\n\nFooter.\n"],
      ["<pre data-l=\"js\">\na\n</pre>\n\n<pre data-l=\"js\">\nb\n</pre>\n", "<pre data-l=\"js\">\na\n</pre>\n\n<pre data-l=\"js\">\nNEW\n</pre>\n\n<pre data-l=\"js\">\nb\n</pre>\n"],
    ];
    for (const [o, n] of pairs) {
      const a = doc(o);
      const b = doc(n);
      const r = reprojectionRanges(a, b);
      let delta = 0;
      let prevEnd = -1;
      for (let i = 0; i < r.length; i += 3) {
        expect(r[i]!).toBeGreaterThanOrEqual(prevEnd);
        expect(r[i + 1]!).toBeGreaterThanOrEqual(0);
        expect(r[i + 2]!).toBeGreaterThanOrEqual(0);
        prevEnd = r[i]! + r[i + 1]!;
        delta += r[i + 2]! - r[i + 1]!;
      }
      expect(prevEnd).toBeLessThanOrEqual(a.content.size);
      expect(delta).toBe(b.content.size - a.content.size);
    }
  });

  it("never throws for a selection past the new doc's end", () => {
    const a = doc("A long paragraph of text.\n");
    const b = doc("A.\n");
    const sel = TextSelection.create(a, after(a, "text."));
    const mapped = mapSelectionAcrossReprojection(a, b, sel);
    expect(around(b, mapped)).toBe("A.|");
  });
});
