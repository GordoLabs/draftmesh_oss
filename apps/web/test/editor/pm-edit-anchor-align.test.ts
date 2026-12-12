// #605: pm-edit-anchor-align.ts — the one choke point every Editing-mode
// PM -> source anchor goes through. The live Editing doc can drift from a
// re-parse of its own serialization (empty paragraphs serialize to nothing;
// adjacent lists re-parse with a separator block between them, #1514); the
// helper must realign across the first and FAIL CLOSED on the second, never
// quote a neighbouring block.
import { describe, expect, it } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import { alignEditSelection, alignLiveDocToParse } from "../../src/editor/pm/pm-edit-anchor-align";

const schema = buildPmSchema();

function findPos(doc: PMNode, needle: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && (node.text ?? "").includes(needle)) {
      found = pos + (node.text as string).indexOf(needle);
      return false;
    }
    return true;
  });
  if (found === -1) throw new Error(`findPos: "${needle}" not found`);
  return found;
}

/** Top-level offset where child `i` starts. */
function childStart(doc: PMNode, i: number): number {
  let pos = 0;
  for (let k = 0; k < i; k++) pos += doc.child(k).nodeSize;
  return pos;
}

function withEmptyParagraphAt(doc: PMNode, index: number): PMNode {
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.insert(childStart(doc, index), schema.nodes["paragraph"]!.create())).doc;
}

/** What Editing does after every transaction: the live doc's serialization
 *  becomes the source the anchor is parsed against. */
function reparseOf(orig: ReturnType<typeof parseMarkdownToPm>, live: PMNode) {
  return parseMarkdownToPm(serializeDocument(orig, live), schema);
}

describe("alignLiveDocToParse / alignEditSelection", () => {
  it("no empty paragraphs: identity", () => {
    const parse = parseMarkdownToPm("# Doc\n\nFirst para.\n\nSecond para.\n", schema);
    const aligned = alignLiveDocToParse(parse.doc, parse);
    expect(aligned).not.toBeNull();
    expect(aligned!.doc.childCount).toBe(3);
    for (const pos of [0, 5, 12, parse.doc.content.size]) expect(aligned!.mapPos(pos)).toBe(pos);

    const from = findPos(parse.doc, "Second");
    const result = alignEditSelection(parse.doc, from, from + 6, parse);
    expect(result).toEqual({ ok: true, doc: aligned!.doc, from, to: from + 6 });
  });

  it("an empty paragraph BEFORE the selection is dropped and positions shift across it", () => {
    const orig = parseMarkdownToPm("# Doc\n\nFirst para.\n\nSecond para.\n", schema);
    const live = withEmptyParagraphAt(orig.doc, 2); // between First and Second
    const parse = reparseOf(orig, live);
    expect(live.childCount).toBe(4);
    expect(parse.blocks.length).toBe(3);

    const from = findPos(live, "Second");
    const result = alignEditSelection(live, from, from + "Second".length, parse);
    if (!result.ok) throw new Error("expected aligned");
    expect(result.from).toBe(from - 2); // an empty paragraph's nodeSize
    const anchor = pmSelectionToAnchor(result.doc, result.from, result.to, parse);
    expect(anchor).toEqual({
      ok: true,
      hint: { quote: "Second", spliceByteOffset: parse.source.indexOf("Second") },
    });

    // WITHOUT the alignment the raw live index names the wrong block — the
    // failure this module exists to prevent.
    const raw = pmSelectionToAnchor(live, from, from + "Second".length, parse);
    expect(raw.ok && raw.hint.quote === "Second").toBe(false);
  });

  it("an empty paragraph AFTER the selection leaves its positions alone", () => {
    const orig = parseMarkdownToPm("# Doc\n\nFirst para.\n\nSecond para.\n", schema);
    const live = withEmptyParagraphAt(orig.doc, 3); // at the end
    const parse = reparseOf(orig, live);
    const from = findPos(live, "First");
    const result = alignEditSelection(live, from, from + "First".length, parse);
    if (!result.ok) throw new Error("expected aligned");
    expect(result.from).toBe(from);
    const anchor = pmSelectionToAnchor(result.doc, result.from, result.to, parse);
    expect(anchor).toEqual({
      ok: true,
      hint: { quote: "First", spliceByteOffset: parse.source.indexOf("First") },
    });
  });

  it("a position strictly inside a dropped empty paragraph is unmappable", () => {
    const orig = parseMarkdownToPm("First para.\n\nSecond para.\n", schema);
    const live = withEmptyParagraphAt(orig.doc, 1);
    const parse = reparseOf(orig, live);
    const inside = childStart(live, 1) + 1;
    expect(alignLiveDocToParse(live, parse)!.mapPos(inside)).toBeNull();
    expect(alignEditSelection(live, inside, inside, parse)).toEqual({ ok: false, reason: "unmappable" });
  });

  // #1514: two adjacent same-marker lists no longer re-parse as one — the save
  // writes a `<!---->` separator between them — but the re-parse still has a
  // block the live doc lacks (the separator, a read-only block), so the second
  // list's live index names the separator's parse block. Still fail closed.
  it("two adjacent bullet lists (re-parsed with a separator block the live doc lacks) fail closed", () => {
    const orig = parseMarkdownToPm("- a\n\nmid\n\n- b\n", schema);
    const state = EditorState.create({ schema, doc: orig.doc });
    const start = childStart(orig.doc, 1);
    const live = state.apply(state.tr.delete(start, start + orig.doc.child(1).nodeSize)).doc;
    const parse = reparseOf(orig, live);
    expect(live.childCount).toBe(2);
    expect(parse.source).toBe("- a\n\n<!---->\n\n- b\n");
    const kinds: string[] = [];
    parse.doc.forEach((child) => kinds.push(child.type.name));
    expect(kinds).toEqual(["bulletList", "opaqueBlock", "bulletList"]);

    expect(alignLiveDocToParse(live, parse)).toBeNull();
    const from = findPos(live, "b");
    expect(alignEditSelection(live, from, from + 1, parse)).toEqual({ ok: false, reason: "unmappable" });
  });

  it("an emptied paragraph between two bullet lists fails closed too", () => {
    const orig = parseMarkdownToPm("- a\n\nmid\n\n- b\n", schema);
    const state = EditorState.create({ schema, doc: orig.doc });
    const start = childStart(orig.doc, 1) + 1;
    const live = state.apply(state.tr.delete(start, start + "mid".length)).doc;
    const parse = reparseOf(orig, live);
    expect(live.childCount).toBe(3);
    const kinds: string[] = [];
    parse.doc.forEach((child) => kinds.push(child.type.name));
    expect(kinds).toEqual(["bulletList", "opaqueBlock", "bulletList"]);

    const from = findPos(live, "b");
    expect(alignEditSelection(live, from, from + 1, parse)).toEqual({ ok: false, reason: "unmappable" });
  });

  it("a targeted block whose text differs from its parse counterpart fails closed", () => {
    const parse = parseMarkdownToPm("First para.\n\nSecond para.\n", schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const pos = findPos(parse.doc, "Second");
    const live = state.apply(state.tr.insertText("X", pos)).doc;
    // Same count, same types — only the text disagrees.
    expect(alignLiveDocToParse(live, parse)).not.toBeNull();
    expect(alignEditSelection(live, pos, pos + 3, parse)).toEqual({ ok: false, reason: "unmappable" });
  });

  it("#638/#655: a trailing-space paragraph remains editable and later prose stays quotable", () => {
    const orig = parseMarkdownToPm("", schema);
    const live = schema.nodes.doc!.createChecked(null, [
      schema.nodes.paragraph!.createChecked(null, schema.text("Typed right away. ")),
      schema.nodes.paragraph!.createChecked(null, schema.text("Please review this sentence.")),
    ]);
    const source = serializeDocument(orig, live);
    const parse = parseMarkdownToPm(source, schema);

    expect(source).toBe("Typed right away. \n\nPlease review this sentence.");
    expect(live.child(0).type.name).toBe("paragraph");
    expect(parse.doc.child(0).type.name).toBe("paragraph");

    const islandFrom = findPos(live, "Typed");
    // The freshly typed live node still carries its trailing space as text,
    // while the reparse carries it as mdTrailingWhitespace bookkeeping. The
    // existing #638 alignment therefore still fails closed for this block.
    expect(alignEditSelection(live, islandFrom, islandFrom + "Typed".length, parse)).toEqual({
      ok: false,
      reason: "unmappable",
    });

    const from = findPos(live, "review this sentence");
    const result = alignEditSelection(live, from, from + "review this sentence".length, parse);
    if (!result.ok) throw new Error("expected later paragraph to align");
    expect(pmSelectionToAnchor(result.doc, result.from, result.to, parse)).toEqual({
      ok: true,
      hint: {
        quote: "review this sentence",
        spliceByteOffset: source.indexOf("review this sentence"),
      },
    });
  });

  it("an invisible trailing-whitespace attribute difference still aligns equal prose", () => {
    const parse = parseMarkdownToPm("First para. \n\nSecond para.\n", schema);
    const live = schema.nodes.doc!.createChecked(null, [
      schema.nodes.paragraph!.createChecked(null, schema.text("First para.")),
      schema.nodes.paragraph!.createChecked(null, schema.text("Second para.")),
    ]);

    expect(parse.doc.child(0).type.name).toBe("paragraph");
    expect(alignLiveDocToParse(live, parse)).not.toBeNull();
    const from = findPos(live, "Second");
    expect(alignEditSelection(live, from, from + "Second".length, parse).ok).toBe(true);
  });
});

describe("issue #434 on the PM surfaces: a wrapped list item", () => {
  it("a selection across the wrap quotes the raw source slice, continuation indent included", () => {
    const src = "# Plan\n\n- **R1.** Send the welcome email once the admin\n  completes workspace setup, never before.\n";
    const parse = parseMarkdownToPm(src, schema);
    const from = findPos(parse.doc, "admin");
    const to = findPos(parse.doc, "completes") + "completes workspace setup".length;
    const aligned = alignEditSelection(parse.doc, from, to, parse);
    if (!aligned.ok) throw new Error("expected aligned");
    expect(pmSelectionToAnchor(aligned.doc, aligned.from, aligned.to, parse)).toEqual({
      ok: true,
      hint: { quote: "admin\n  completes workspace setup", spliceByteOffset: src.indexOf("admin\n  completes") },
    });
  });

  it("a selection ending exactly at the wrap stops before the newline", () => {
    const src = "- **R1.** Send the welcome email once the admin\n  completes workspace setup.\n";
    const parse = parseMarkdownToPm(src, schema);
    const from = findPos(parse.doc, "admin");
    expect(pmSelectionToAnchor(parse.doc, from, from + "admin".length, parse)).toEqual({
      ok: true,
      hint: { quote: "admin", spliceByteOffset: src.indexOf("admin") },
    });
    const second = findPos(parse.doc, "completes");
    expect(pmSelectionToAnchor(parse.doc, second, second + "completes".length, parse)).toEqual({
      ok: true,
      hint: { quote: "completes", spliceByteOffset: src.indexOf("completes") },
    });
  });
});

describe("issue #630 on the Editing surface: a selection from the start of a list item's paragraph", () => {
  it("quotes the word, not the list marker, across a dropped empty paragraph", () => {
    const orig = parseMarkdownToPm("# Notes\n\n- alpha\n- beta\n", schema);
    const live = withEmptyParagraphAt(orig.doc, 1);
    const parse = reparseOf(orig, live);
    const from = findPos(live, "beta");
    const aligned = alignEditSelection(live, from, from + "beta".length, parse);
    if (!aligned.ok) throw new Error("expected aligned");
    expect(pmSelectionToAnchor(aligned.doc, aligned.from, aligned.to, parse)).toEqual({
      ok: true,
      hint: { quote: "beta", spliceByteOffset: parse.source.indexOf("beta") },
    });
  });

  it("an empty list item (an Enter at an item's end) never yields a quote", () => {
    const orig = parseMarkdownToPm("- a\n", schema);
    const state = EditorState.create({ schema, doc: orig.doc });
    const endOfA = findPos(orig.doc, "a") + 1;
    const live = state.apply(state.tr.split(endOfA, 2)).doc;
    expect(live.child(0).childCount).toBe(2);
    const parse = reparseOf(orig, live);
    const emptyItem = endOfA + 4; // close paragraph, close item, open item, open paragraph
    // #1532: the saved `- a\n-\n` now reloads as an editable list (it was an
    // island, which made this unmappable), so the selection aligns; the
    // anchor of a caret in the empty item is still no quote at all.
    const aligned = alignEditSelection(live, emptyItem, emptyItem, parse);
    if (!aligned.ok) throw new Error("expected aligned");
    expect(pmSelectionToAnchor(aligned.doc, aligned.from, aligned.to, parse)).toEqual({ ok: false, reason: "empty" });
    // And a word in the item above quotes the word, not its marker.
    const a = findPos(live, "a");
    const word = alignEditSelection(live, a, a + 1, parse);
    if (!word.ok) throw new Error("expected aligned");
    expect(pmSelectionToAnchor(word.doc, word.from, word.to, parse)).toEqual({ ok: true, hint: { quote: "a", spliceByteOffset: 2 } });
  });
});
