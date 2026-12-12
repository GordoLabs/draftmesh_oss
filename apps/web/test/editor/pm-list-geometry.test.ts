// #1457 (one-model editor U3.2): per-item list geometry, per-list bullets and
// task items in the model (pm-schema.ts listItem attributes), the conversion
// (md-to-pm.ts readItemSource) and the serializer (pm-block-serialize.ts's
// list and listItem handlers).
//
//  - every shape below is accepted by arm 1: the serializer writes the source
//    bytes back from the attributes, so a no-op save is byte-identical;
//  - toggling a checkbox changes only the `[ ]` / `[x]` bytes;
//  - an edit the splice cannot place falls back to the whole-block bytes,
//    which must reparse as the same structure AND leave every neighbouring
//    block as it was (a list item owns every following line indented to its
//    content column, so a moved column absorbs or releases a neighbour).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { getAttributesFromExtensions, getSplittedAttributes } from "@tiptap/core";
import type { List, ListItem, Root, RootContent } from "mdast";

import { buildPmSchema, pmExtensions } from "../../src/editor/pm/pm-schema";
import { acceptConvertedArm, parseMarkdownToPm, reprojectBlock, textblockContentSpans } from "../../src/editor/pm/md-to-pm";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { mdastFingerprint } from "../../src/editor/pm/pm-mdast-fingerprint";
import { equalIgnoring } from "../../src/editor/pm/pm-probe";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { compareTopLevel } from "./roundtrip-helpers";

const schema = buildPmSchema();

beforeAll(() => {
  // md-to-pm.ts warns once per degraded block in DEV.
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
});

/** The arm that accepts top-level block `index` of `source`, or null for an island. */
function armOf(source: string, index = 0): number | null {
  const parse = parseMarkdownToPm(source, schema);
  const range = parse.blocks[index]!;
  if (!range.editable) return null;
  return acceptConvertedArm(schema, parse.doc.child(index), source.slice(range.from, range.to))?.arm ?? null;
}

/** Document position of top-level child `index`. */
function posOf(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

/** Positions of every listItem in top-level block `index`, in document order. */
function itemPositions(doc: PMNode, index: number): number[] {
  const start = posOf(doc, index);
  const out: number[] = [];
  doc.nodesBetween(start, start + doc.child(index).nodeSize, (node, pos) => {
    if (node.type.name === "listItem") out.push(pos);
    return true;
  });
  return out;
}

/** The end of the text of the first textblock in the item at `itemPos`. */
function endOfItemText(doc: PMNode, itemPos: number): number {
  const item = doc.nodeAt(itemPos)!;
  return itemPos + 1 + item.firstChild!.nodeSize - 1;
}

/** Top-level block kinds, and each non-list block's meaning, of a whole document. */
function shape(root: Root): { kinds: string[]; neighbours: string[] } {
  return {
    kinds: root.children.map((c: RootContent) => c.type),
    neighbours: root.children
      .filter((c: RootContent) => c.type !== "list")
      .map((c) => mdastFingerprint({ type: "root", children: [c] })),
  };
}

/** The neighbour property: `out` reads as the same top-level blocks as `source`, its neighbours untouched. */
function expectNeighboursKept(source: string, out: string): void {
  expect(shape(parseBlockMdast(out))).toEqual(shape(parseBlockMdast(source)));
}

/** `node` as JSON without the attributes the serializer may rewrite on purpose (a widened or renumbered item, a canonical checkbox). */
function withoutWriteGeometry(node: PMNode): unknown {
  return JSON.parse(JSON.stringify(node.toJSON()), (key, value: unknown) =>
    ["mdGap", "mdLead", "mdCheckbox", "mdOrdinal", "mdTailColumn"].includes(key) ? undefined : value
  );
}

/**
 * Save `edited` against the parse of `source`; the list block must reload
 * editable and as the edited node: exactly (`strict`), or up to the geometry
 * the serializer rewrites on purpose (item count, texts, `checked` and every
 * other attribute still compared).
 */
function saveAndCheck(source: string, edited: PMNode, listIndex = 0, strict = true): string {
  const parse = parseMarkdownToPm(source, schema);
  const out = serializeDocument(parse, edited);
  const reparse = parseMarkdownToPm(out, schema);
  expect(reparse.blocks[listIndex]!.editable).toBe(true);
  if (strict) expect(equalIgnoring(reparse.doc.child(listIndex), edited.child(listIndex))).toBe(true);
  else expect(withoutWriteGeometry(reparse.doc.child(listIndex))).toEqual(withoutWriteGeometry(edited.child(listIndex)));
  return out;
}

/** The listItem attributes a split keeps (Tiptap's own rule, from each attribute's `keepOnSplit`). */
function splitAttrs(item: PMNode): Record<string, unknown> {
  return getSplittedAttributes(getAttributesFromExtensions(pmExtensions()), "listItem", item.attrs);
}

describe("#1457: a no-op save is byte-identical, by arm 1", () => {
  const cases: Array<[string, string]> = [
    ["lead 1", " - a\n - b\n"],
    ["lead 2", "  - a\n  - b\n"],
    ["lead 3", "   - a\n   - b\n"],
    ["mixed leads", "- a\n - b\n  - c\n"],
    ["gap 1", "- a\n- b\n"],
    ["gap 2", "-  a\n-  b\n   more\n"],
    ["gap 3", "-   a\n    more\n"],
    ["gap 4", "*    a\n*    b\n"],
    ["mixed gaps", "- a\n-   b\n    c\n"],
    ["a wide ordered marker", "1.   a\n     more\n2.   b\n"],
    ["a closing-paren delimiter", "1) a\n2) b\n"],
    ["constant ordinals", "1. a\n1. b\n1. c\n"],
    ["zero-padded ordinals", "01. a\n02. b\n"],
    ["a width change 9 to 10", "9. a\n10. b\n    more\n11. c\n"],
    ["a start other than 1", "3. a\n4. b\n"],
    ["nested lists with different bullets", "- a\n  * b\n  * c\n    + d\n- e\n"],
    ["a 4-space nested list", "- a\n    - b\n- c\n"],
    ["a nested ordered list under a wide marker", "10. a\n    1) b\n    2) c\n"],
    ["task items", "- [ ] open\n- [x] done\n- [X] DONE\n"],
    ["task items with gaps", "-  [ ] a\n-   [x] b\n    more\n"],
    ["ordered task items", "1. [ ] a\n2. [x] b\n"],
    ["mixed task and plain items", "- [ ] a\n- plain\n- [x] b\n"],
    ["a task item with a marked start", "- [ ] *a* b\n- [x] **c**\n"],
    ["a nested task list", "- [ ] a\n  - [x] b\n  - c\n"],
    ["a loose task list", "- [ ] a\n\n- [x] b\n"],
    ["an escaped checkbox lookalike", "- \\[ ] not a task\n"],
    // At the end of a document with no final line ending: a list block's
    // slice ends in its last line's `\r` otherwise, which no arm accepts
    // (pre-existing, every block kind).
    ["a CRLF item with a continuation line", "- a\r\n  b"],
  ];
  for (const [what, source] of cases) {
    it(`${what}`, () => {
      expect(armOf(source)).toBe(1);
      const parse = parseMarkdownToPm(source, schema);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    });
  }

  it("a list in a quote, plain and task", () => {
    for (const source of ["> - a\n>   b\n> - c\n", "> - [x] a\n> - [ ] b\n", "> > 1. a\n> >    b\n"]) {
      expect(armOf(source), source).toBe(1);
      const parse = parseMarkdownToPm(source, schema);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    }
  });

  it("the item geometry is on the model", () => {
    const parse = parseMarkdownToPm(" -   a\n - [X] b\n", schema);
    const list = parse.doc.child(0);
    expect(list.child(0).attrs).toMatchObject({ mdLead: " ", mdGap: "   ", checked: null, mdCheckbox: null });
    expect(list.child(1).attrs).toMatchObject({ mdLead: " ", mdGap: " ", checked: true, mdCheckbox: "[X]", mdCheckboxGap: " " });
    const ordered = parseMarkdownToPm("01. a\n", schema).doc.child(0);
    expect(ordered.child(0).attrs["mdOrdinal"]).toBe("01");
  });

  it("a canonical item's attributes are the schema defaults (a new item re-projects equal to itself)", () => {
    const item = parseMarkdownToPm("- a\n", schema).doc.child(0).child(0);
    const fresh = schema.nodes.listItem!.create(null, item.content);
    expect(fresh.attrs).toEqual({ ...item.attrs });
    const ordered = parseMarkdownToPm("1. a\n", schema).doc.child(0).child(0);
    expect({ ...schema.nodes.listItem!.create(null, ordered.content).attrs, mdOrdinal: "1" }).toEqual({ ...ordered.attrs });
  });

  it("CRLF between items: editable by arm 3 (the serializer joins items with LF), and a no-op save keeps every byte", () => {
    const source = "- a\r\n- b";
    expect(armOf(source)).toBe(3);
    const parse = parseMarkdownToPm(source, schema);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  });

  it("the span builder agrees block for block", () => {
    const source = " -   a\n - [X] *b*\n\n10. x\n    1) y\n\n> - [ ] q\n";
    const parse = parseMarkdownToPm(source, schema);
    const built = buildPmWithSpans(source, schema);
    expect(parse.blocks.every((b) => b.editable)).toBe(true);
    expect(compareTopLevel(parse.doc, built.doc).disagreements).toEqual([]);
  });

  it("a task item's first textblock starts at its content, past the checkbox", () => {
    // micromark's own paragraph position starts at `[` when the content does not start with text.
    expect(textblockContentSpans("- [ ] *a*")).toEqual([{ from: 6, to: 9 }]);
    expect(textblockContentSpans("- [x] a\n  b")).toEqual([{ from: 6, to: 11 }]);
    const built = buildPmWithSpans("- [ ] *a*", schema);
    const paragraph = built.doc.child(0).child(0).child(0);
    expect(built.spans.get(paragraph)).toEqual({ from: 6, to: 9 });
  });
});

describe("#1457: shapes the serializer cannot write back stay islands", () => {
  for (const [what, source] of [
    ["a tab after the marker", "-\ta\n"],
    ["a tab after the checkbox", "- [ ]\ta\n"],
    ["two spaces after the checkbox (the second is text)", "- [ ]  a\n"],
    ["content on the line after the checkbox", "- [ ]\n  a\n"],
    ["a list starting on its parent's line", "- - a\n"],
    ["a lead inside a quote", ">  - a\n"],
  ] as const) {
    it(`${what}: an island holding its bytes`, () => {
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks[0]!.editable).toBe(false);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    });
  }
});

describe("#1457: toggling a checkbox writes only the checkbox bytes", () => {
  const source = "# Tasks\n\n  -  [ ] open item\n     more\n  -  [X] done item\n\nAfter.\n";

  function toggle(doc: PMNode, itemIndex: number, attrs: Record<string, unknown>): PMNode {
    const pos = itemPositions(doc, 1)[itemIndex]!;
    const state = EditorState.create({ schema, doc });
    const item = doc.nodeAt(pos)!;
    return state.apply(state.tr.setNodeMarkup(pos, undefined, { ...item.attrs, ...attrs })).doc;
  }

  it("ticking an item (checked and mdCheckbox together)", () => {
    const parse = parseMarkdownToPm(source, schema);
    expect(armOf(source, 1)).toBe(1);
    const edited = toggle(parse.doc, 0, { checked: true, mdCheckbox: "[x]" });
    expect(serializeBlockNode(edited.child(1))).toBe("  -  [x] open item\n     more\n  -  [X] done item");
    expect(saveAndCheck(source, edited, 1)).toBe(source.replace("[ ] open", "[x] open"));
  });

  it("unticking an `[X]` item", () => {
    const parse = parseMarkdownToPm(source, schema);
    const edited = toggle(parse.doc, 1, { checked: false, mdCheckbox: "[ ]" });
    expect(saveAndCheck(source, edited, 1)).toBe(source.replace("[X] done", "[ ] done"));
  });

  it("`checked` alone (stale mdCheckbox) writes the canonical box", () => {
    const parse = parseMarkdownToPm(source, schema);
    const edited = toggle(parse.doc, 1, { checked: false });
    expect(saveAndCheck(source, edited, 1, false)).toBe(source.replace("[X] done", "[ ] done"));
  });
});

describe("#1457: new items re-parse as the same structure", () => {
  it("an item appended with default attributes to a wide-gap list", () => {
    const source = "-   a\n-   b\n\n  para\n";
    const parse = parseMarkdownToPm(source, schema);
    const list = parse.doc.child(0);
    const fresh = schema.nodes.listItem!.create(null, schema.nodes.paragraph!.create(null, schema.text("new")));
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insert(list.nodeSize - 1, fresh)).doc;
    // The new LAST item is widened to the source's last column: written
    // `- new`, it would own the `  para` line on reload.
    const out = saveAndCheck(source, edited, 0, false);
    expect(out).toBe("-   a\n-   b\n-   new\n\n  para\n");
    expectNeighboursKept(source, out);
  });

  it("an item inserted in the middle of an ordered list renumbers the items after it", () => {
    const source = "1. a\n2. b\n3. c\n";
    const parse = parseMarkdownToPm(source, schema);
    const fresh = schema.nodes.listItem!.create(null, schema.nodes.paragraph!.create(null, schema.text("new")));
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insert(itemPositions(parse.doc, 0)[1]!, fresh)).doc;
    const out = saveAndCheck(source, edited);
    expect(out).toBe("1. a\n2. new\n3. b\n4. c\n");
    expect(equalIgnoring(reprojectBlock(schema, out.trimEnd())!, edited.child(0))).toBe(true);
  });

  it("an item appended to a constant `1. 1.` list keeps the numbering constant", () => {
    const source = "1. a\n1. b\n";
    const parse = parseMarkdownToPm(source, schema);
    const fresh = schema.nodes.listItem!.create(null, schema.nodes.paragraph!.create(null, schema.text("c")));
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insert(parse.doc.child(0).nodeSize - 1, fresh)).doc;
    expect(saveAndCheck(source, edited)).toBe("1. a\n1. b\n1. c\n");
  });

  it("a lead that would nest the item under its sibling is not written", () => {
    const source = "- a\n";
    const parse = parseMarkdownToPm(source, schema);
    const fresh = schema.nodes.listItem!.create({ mdLead: "  " }, schema.nodes.paragraph!.create(null, schema.text("b")));
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insert(parse.doc.child(0).nodeSize - 1, fresh)).doc;
    const written = serializeBlockNode(edited.child(0));
    expect(written).toBe("- a\n- b");
    const root = parseBlockMdast(written);
    expect(root.children).toHaveLength(1);
    expect((root.children[0] as { children: unknown[] }).children).toHaveLength(2);
  });

  it("a gap over 4, or with a tab, is written as one space", () => {
    const fresh = (mdGap: string) =>
      schema.nodes.bulletList!.create(null, schema.nodes.listItem!.create({ mdGap }, schema.nodes.paragraph!.create(null, schema.text("a"))));
    expect(serializeBlockNode(fresh("     "))).toBe("- a");
    expect(serializeBlockNode(fresh("\t"))).toBe("- a");
    expect(serializeBlockNode(fresh("  "))).toBe("-  a");
  });

  it("a plain item whose text starts like a checkbox is written with its `[` escaped", () => {
    for (const text of ["[ ] foo", "[x] foo", "[X]\nfoo"]) {
      const list = schema.nodes.bulletList!.create(null, schema.nodes.listItem!.create(null, schema.nodes.paragraph!.create(null, schema.text(text))));
      const written = serializeBlockNode(list);
      expect(written.startsWith("- \\[")).toBe(true);
      const item = (parseBlockMdast(written).children[0] as { children: Array<{ checked?: boolean | null }> }).children[0]!;
      expect(item.checked ?? null).toBe(null);
      expect(equalIgnoring(reprojectBlock(schema, written)!, list)).toBe(true);
    }
  });
});

describe("#1457: a checkbox lookalike typed into a plain item, saved", () => {
  it("reloads as a plain item with the same text", () => {
    const source = "- foo\n- bar\n";
    const parse = parseMarkdownToPm(source, schema);
    const at = itemPositions(parse.doc, 0)[0]! + 2;
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insertText("[ ] ", at)).doc;
    const out = serializeDocument(parse, edited);
    const reparse = parseMarkdownToPm(out, schema);
    expect(reparse.blocks[0]!.editable).toBe(true);
    const item = reparse.doc.child(0).child(0);
    expect(item.attrs["checked"]).toBe(null);
    expect(item.textContent).toBe("[ ] foo");
  });
});

describe("#1457: the neighbour property after a whole-block rewrite", () => {
  it("a wide-gap item keeps the indented paragraph after it a separate block", () => {
    const source = "-   a\n\n  b\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(armOf(source)).toBe(1);
    // Append an item (a structural edit: the whole-block fallback).
    const fresh = schema.nodes.listItem!.create(null, schema.nodes.paragraph!.create(null, schema.text("c")));
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insert(parse.doc.child(0).nodeSize - 1, fresh)).doc;
    const out = saveAndCheck(source, edited, 0, false);
    expectNeighboursKept(source, out);
    expect(out).toBe("-   a\n-   c\n\n  b\n");
  });

  it("deleting a wide last item keeps the indented paragraph after it a separate block", () => {
    const source = "- a\n-   b\n\n  para\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(armOf(source)).toBe(1);
    const [, second] = itemPositions(parse.doc, 0);
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.delete(second!, parse.doc.child(0).nodeSize - 1)).doc;
    const out = saveAndCheck(source, edited, 0, false);
    expect(out).toBe("-   a\n\n  para\n");
    expectNeighboursKept(source, out);
  });

  it("a lazy continuation line in a wide-gap item stays the item's own", () => {
    const source = "-   a\n  b\n\nNext.\n";
    const parse = parseMarkdownToPm(source, schema);
    const fresh = schema.nodes.listItem!.create(null, schema.nodes.paragraph!.create(null, schema.text("c")));
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insert(parse.doc.child(0).nodeSize - 1, fresh)).doc;
    const out = saveAndCheck(source, edited, 0, false);
    expectNeighboursKept(source, out);
  });

  it("Enter at the end of the last item (a split keeping mdLead/mdGap), then typing", () => {
    const source = " -   a\n\n   b\n\nNext.\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(armOf(source)).toBe(1);
    const itemPos = itemPositions(parse.doc, 0)[0]!;
    const item = parse.doc.nodeAt(itemPos)!;
    const attrs = splitAttrs(item);
    expect(attrs).toMatchObject({ mdLead: " ", mdGap: "   " });
    expect(attrs["mdOrdinal"] ?? null).toBe(null);
    const at = endOfItemText(parse.doc, itemPos);
    let state = EditorState.create({ schema, doc: parse.doc });
    state = state.apply(state.tr.split(at, 2, [{ type: schema.nodes.listItem!, attrs }, { type: schema.nodes.paragraph! }]));
    // The new paragraph's content: past two closing and two opening tokens.
    state = state.apply(state.tr.insertText("c", at + 4));
    const out = saveAndCheck(source, state.doc);
    expect(out).toBe(" -   a\n -   c\n\n   b\n\nNext.\n");
    expectNeighboursKept(source, out);
  });

  it("Enter in a task item: the new item is not checked and keeps the item's geometry", () => {
    const source = "-  [x] a\n";
    const parse = parseMarkdownToPm(source, schema);
    const attrs = splitAttrs(parse.doc.child(0).child(0));
    expect(attrs).toMatchObject({ mdGap: "  " });
    expect(attrs["checked"] ?? null).toBe(null);
    expect(attrs["mdCheckbox"] ?? null).toBe(null);
  });

  it("deleting `9.` renumbers `10.` without moving its content column", () => {
    const source = "9. a\n10. b\n\n   x\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(armOf(source)).toBe(1);
    const [first, second] = itemPositions(parse.doc, 0);
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.delete(first!, second!)).doc;
    const out = saveAndCheck(source, edited, 0, false);
    expect(out).toBe("9.  b\n\n   x\n");
    expectNeighboursKept(source, out);
  });

  it("a nested 4-space list keeps its nesting after a structural edit", () => {
    const source = "- a\n    - b\n- c\n\n para\n";
    const parse = parseMarkdownToPm(source, schema);
    const fresh = schema.nodes.listItem!.create(null, schema.nodes.paragraph!.create(null, schema.text("d")));
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insert(parse.doc.child(0).nodeSize - 1, fresh)).doc;
    const out = saveAndCheck(source, edited);
    expect(out).toBe("- a\n    - b\n- c\n- d\n\n para\n");
    expectNeighboursKept(source, out);
  });
});

/**
 * The item structure of a document's first list: per top-level item, how many
 * items its nested lists hold (`- a\n  - b` is [1]). A nesting change, an
 * item absorbed or released, shows here.
 */
function itemTree(markdown: string): number[] {
  const list = parseBlockMdast(markdown).children.find((c): c is List => c.type === "list");
  return (list?.children ?? []).map((item: ListItem) =>
    item.children.filter((c): c is List => c.type === "list").reduce((n, nested) => n + nested.children.length, 0)
  );
}

/** Enter at the end of the first item's text, as Tiptap's splitListItem does it (the split keeps keepOnSplit attrs). */
function enterAtEndOfFirstItem(doc: PMNode): PMNode {
  const itemPos = itemPositions(doc, 0)[0]!;
  const state = EditorState.create({ schema, doc });
  const attrs = splitAttrs(doc.nodeAt(itemPos)!);
  return state.apply(state.tr.split(endOfItemText(doc, itemPos), 2, [{ type: schema.nodes.listItem!, attrs }, { type: schema.nodes.paragraph! }])).doc;
}

describe("#1457: an item whose first line is written empty measures its column one past the marker", () => {
  // An item that starts with a blank line has its content column at the
  // marker + 1 (CommonMark), whatever gap the item was read with, so its
  // continuation lines, the next sibling's lead and the tail floor all use
  // that column; written at the gap's column they would let the item own
  // a following block, or nest the next sibling under it.
  it("deleting a parent item's text in a 3-space-gap list keeps the indented paragraph after the list its own block", () => {
    const source = "-   a\n    - b\n\n  para\n";
    expect(armOf(source)).toBe(1);
    expect(itemTree(source)).toEqual([1]);
    const parse = parseMarkdownToPm(source, schema);
    const itemPos = itemPositions(parse.doc, 0)[0]!;
    const state = EditorState.create({ schema, doc: parse.doc });
    // Delete `a` (the item's whole text): no split, no keymap.
    const out = serializeDocument(parse, state.apply(state.tr.delete(itemPos + 2, itemPos + 3)).doc);
    // #1470: the nested list moves onto the marker line, so the item keeps
    // its gap and its column (4) stays past `para`'s.
    expect(out).toBe("-   - b\n\n  para\n");
    expectNeighboursKept(source, out);
    expect(itemTree(out)).toEqual([1]);
  });

  it("Enter at the end of a parent item in a 3-space-gap list keeps the indented paragraph after the list its own block", () => {
    const source = "-   a\n    - b\n\n  para\n";
    expect(armOf(source)).toBe(1);
    const parse = parseMarkdownToPm(source, schema);
    const out = serializeDocument(parse, enterAtEndOfFirstItem(parse.doc));
    // The edit added an empty item holding `b`; `para` is still its own block.
    // #1470: `b`'s list is written on the new item's marker line.
    expect(out).toBe("-   a\n-   - b\n\n  para\n");
    expectNeighboursKept(source, out);
    expect(itemTree(out)).toEqual([0, 1]);
  });

  it("Enter at the end of an ordered item with a 2-space gap keeps the paragraph after the list its own block", () => {
    const source = "1.  a\n    - b\n\n   para\n";
    expect(armOf(source)).toBe(1);
    const parse = parseMarkdownToPm(source, schema);
    const out = serializeDocument(parse, enterAtEndOfFirstItem(parse.doc));
    expect(out).toBe("1.  a\n2.  - b\n\n   para\n");
    expectNeighboursKept(source, out);
    expect(itemTree(out)).toEqual([0, 1]);
  });

  it("Enter at the end of the first item does not nest the next sibling (written with a lead) under the new empty item", () => {
    const source = "-  a\n  -  b\n";
    expect(armOf(source)).toBe(1);
    expect(itemTree(source)).toEqual([0, 0]);
    const parse = parseMarkdownToPm(source, schema);
    const out = serializeDocument(parse, enterAtEndOfFirstItem(parse.doc));
    // a, the new empty item, b: three siblings. b's lead would reach the
    // empty item's column (2), so it is dropped, and the tail floor keeps b's
    // content column at the source's (5) by widening its gap.
    expect(out).toBe("-  a\n-\n-    b\n");
    expectNeighboursKept(source, out);
    expect(itemTree(out)).toEqual([0, 0, 0]);
  });
});

describe("#1457: an emptied task item is written as a bare marker", () => {
  it("deleting a task item's text writes no checkbox, so it reloads as an empty item, not one reading `[x]`", () => {
    const source = "- [ ] a\n- [x] b\n";
    expect(armOf(source)).toBe(1);
    const parse = parseMarkdownToPm(source, schema);
    let pos = -1;
    parse.doc.descendants((node, p) => {
      if (node.isText && node.text === "b") pos = p;
      return true;
    });
    const state = EditorState.create({ schema, doc: parse.doc });
    const out = serializeDocument(parse, state.apply(state.tr.delete(pos, pos + 1)).doc);
    expect(out).toBe("- [ ] a\n-\n");
    const list = parseBlockMdast(out).children[0] as List;
    expect(list.children).toHaveLength(2);
    expect(list.children[1]!.children).toHaveLength(0);
    expectNeighboursKept(source, out);
  });
});

describe("#1457: an emptied FIRST task item keeps its box (a bare marker under a paragraph line is a setext underline)", () => {
  function deleteText(source: string, text: string): string {
    const parse = parseMarkdownToPm(source, schema);
    let pos = -1;
    parse.doc.descendants((node, p) => {
      if (node.isText && node.text === text) pos = p;
      return true;
    });
    expect(pos).toBeGreaterThanOrEqual(0);
    const state = EditorState.create({ schema, doc: parse.doc });
    return serializeDocument(parse, state.apply(state.tr.delete(pos, pos + text.length)).doc);
  }
  const itemKinds = (md: string): string[] =>
    ((parseBlockMdast(md).children[0] as List).children[0] as ListItem).children.map((c) => c.type);

  it.each([
    ["Intro\n- [ ] a\n", "a", "Intro\n- [ ]\n"],
    ["para\n- [ ] a\n- [ ] b\n", "a", "para\n- [ ]\n- [ ] b\n"],
  ])("top-level list after a paragraph: %j", (source, text, expected) => {
    const out = deleteText(source, text);
    expect(out).toBe(expected);
    expect(parseBlockMdast(out).children.map((c) => c.type)).toEqual(["paragraph", "list"]);
  });

  it.each([
    ["- a\n  - [ ] b\n", "b", "- a\n  - [ ]\n"],
    ["- [x] a\n  - [ ] b\n", "b", "- [x] a\n  - [ ]\n"],
  ])("nested list directly under its parent's text: %j", (source, text, expected) => {
    const out = deleteText(source, text);
    expect(out).toBe(expected);
    expect(itemKinds(out)).toEqual(["paragraph", "list"]);
  });
});
