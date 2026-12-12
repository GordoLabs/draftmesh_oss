// #1457 (one-model editor U3.2, unit C): block children in list items. A
// blockquote, a GFM table and a code block inside a list item are projected
// editable and accepted by ARM 1 (the serializer writes the source bytes back):
//  - a quote is a real blockquote node under the item;
//  - a table is a real table node, laid out over its lines with the item's
//    indent taken off (md-to-pm.ts convertNestedTable);
//  - a fenced or indented code block is the read-only `listCodeBlock` atom,
//    its dedented lines verbatim (convertNestedCode).
// Edits keep every byte they do not touch, the code atom's bytes are never
// written by an edit, and a suggestion or a comment inside a task item or a
// quote in a list anchors on the right source bytes.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import type { Root, RootContent } from "mdast";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import {
  acceptConvertedArm,
  parseMarkdownFragment,
  parseMarkdownToPm,
  textblockContentSpans,
  type ParseResult,
} from "../../src/editor/pm/md-to-pm";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { mdastFingerprint } from "../../src/editor/pm/pm-mdast-fingerprint";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { snapshotRegionPayload, type SuggestPayloadDescriptor } from "../../src/editor/pm/pm-suggest-payload";
import { pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import { tableRowAtSelection } from "../../src/editor/pm/pm-table-view";
import { TextSelection } from "@tiptap/pm/state";

const schema = buildPmSchema();

beforeAll(() => {
  // md-to-pm.ts warns once per degraded block in DEV.
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
});

const QUOTE = "- An item that quotes:\n\n  > the quoted line\n  > and a second line\n- next item";
const TABLE = "- Results for the run:\n\n  | Step | Time |\n  | ---- | ---- |\n  | one  | 2s   |\n  | two  | 3s   |";
const FENCED = "- Run this:\n\n  ```sh\n  make build\n\n  make test\n  ```\n\n  then this.";
const INDENTED = "1. Run this:\n\n       make build\n\n   then this.";
const TIGHT = "- a\n  > q\n  ```\n  x\n  ```\n  | h |\n  | - |\n  | c |\n- b";
const TASK_QUOTE = "- [ ] buy the milk\n  > from the corner shop\n- [x] done item";
const NESTED = "- outer\n  - inner\n\n    > nested quote\n\n    | k | v |\n    | - | - |\n    | a | b |";

/** The arm that accepts top-level block `index` of `source`, or null for an island. */
function armOf(source: string, index = 0): number | null {
  const parse = parseMarkdownToPm(source, schema);
  const range = parse.blocks[index]!;
  if (!range.editable) return null;
  return acceptConvertedArm(schema, parse.doc.child(index), source.slice(range.from, range.to))?.arm ?? null;
}

/** The document position just after the first occurrence of `needle` in a text node. */
function posAfter(doc: PMNode, needle: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && node.text!.includes(needle)) {
      found = pos + node.text!.indexOf(needle) + needle.length;
      return false;
    }
    return true;
  });
  if (found === -1) throw new Error(`no text ${needle}`);
  return found;
}

/** The document position at the start of the first occurrence of `needle` in a text node. */
function posAt(doc: PMNode, needle: string): number {
  return posAfter(doc, needle) - needle.length;
}

function insertAt(parse: ParseResult, pos: number, text: string): string {
  const state = EditorState.create({ schema, doc: parse.doc });
  return serializeDocument(parse, state.apply(state.tr.insertText(text, pos)).doc);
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

function findNode(doc: PMNode, name: string): PMNode | null {
  let found: PMNode | null = null;
  doc.descendants((node) => {
    if (found !== null) return false;
    if (node.type.name === name) {
      found = node;
      return false;
    }
    return true;
  });
  return found;
}

describe("#1457 block children in list items: projection (arm 1)", () => {
  it.each([
    ["a quote in an item", QUOTE],
    ["a table in an item", TABLE],
    ["a fenced code block in an item", FENCED],
    ["an indented code block in an ordered item", INDENTED],
    ["a quote, a fence and a table tight under one item", TIGHT],
    ["a quote under a task item", TASK_QUOTE],
    ["a quote and a table in a nested item", NESTED],
    // Mixed gaps: one blank, one tight. The tight gap stays tight (the
    // item's children join with a blank line only when every gap has one).
    ["an item with a blank gap then a tight nested list", "- a\n\n  b\n  - c"],
    ["an item with an indented code block then a tight paragraph", "- a\n\n      code\n  after"],
  ])("%s is editable, arm 1, and a no-op save is byte-identical", (_label, block) => {
    const source = `# Title\n\n${block}\n\nAfter.\n`;
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[1]!.editable).toBe(true);
    expect(parse.blocks[1]!.reprojected).toBeUndefined();
    expect(armOf(source, 1)).toBe(1);
    expect(serializeBlockNode(parse.doc.child(1))).toBe(block);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  });

  it("the CRLF form of each saves byte-identical (CRLF lists are not arm 1, as before #1457)", () => {
    for (const block of [QUOTE, TABLE, FENCED, TIGHT]) {
      const crlf = `${block.replace(/\n/g, "\r\n")}\r\n\r\nAfter.\r\n`;
      const parse = parseMarkdownToPm(crlf, schema);
      expect(serializeDocument(parse, parse.doc), JSON.stringify(crlf)).toBe(crlf);
    }
  });

  it("the code block is a read-only listCodeBlock atom holding its dedented lines", () => {
    const parse = parseMarkdownToPm(FENCED, schema);
    const code = findNode(parse.doc, "listCodeBlock")!;
    expect(code).not.toBeNull();
    expect(code.isAtom).toBe(true);
    expect(code.isTextblock).toBe(false);
    expect(code.textContent).toBe("");
    expect(code.attrs["rawText"]).toBe("```sh\nmake build\n\nmake test\n```");
    // Rendered as <pre><code> of its code (#1460 U4: fences off; the bytes
    // ride on data-md-raw), never editable.
    const spec = code.type.spec.toDOM!(code) as unknown as [string, Record<string, string>, [string, string]];
    expect(spec[0]).toBe("pre");
    expect(spec[1]["contenteditable"]).toBe("false");
    expect(spec[1]["data-md-raw"]).toBe("```sh\nmake build\n\nmake test\n```");
    expect(spec[2]).toEqual(["code", "make build\n\nmake test"]);
  });

  it("a top-level listCodeBlock (after a lift or a paste) writes its raw text", () => {
    const code = schema.nodes.listCodeBlock!.create({ rawText: "```\nx\n```" });
    expect(serializeBlockNode(code)).toBe("```\nx\n```");
  });

  it.each([
    ["an unclosed fence", "- a\n\n  ```\n  x"],
    ["a code block under a quote in an item", "- a\n\n  > ```\n  > x\n  > ```"],
    ["a marker envelope inside the code", '- a\n\n  ```\n  <!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"hi"}}-->\n  ```'],
    ["a tab in a code line's indent", "- a\n\n  ```\n  \tx\n  ```"],
    ["a table under a quote in an item", "- a\n\n  > | h |\n  > | - |\n  > | c |"],
  ])("%s stays an island", (_label, block) => {
    const parse = parseMarkdownToPm(block, schema);
    expect(parse.blocks[0]!.editable).toBe(false);
    expect(serializeDocument(parse, parse.doc)).toBe(block);
  });

  it("mdast-to-pm builds the same doc, and the nested cells' spans are their bytes", () => {
    for (const block of [QUOTE, TABLE, FENCED, INDENTED, TIGHT, TASK_QUOTE, NESTED]) {
      const source = `Intro.\n\n${block}\n`;
      const built = buildPmWithSpans(source, schema);
      expect(built.doc.eq(parseMarkdownToPm(source, schema).doc), block).toBe(true);
    }
    const source = `Intro.\n\n${TABLE}\n`;
    const built = buildPmWithSpans(source, schema);
    const texts: string[] = [];
    built.doc.descendants((node) => {
      if (node.isText) {
        const span = built.spans.get(node)!;
        texts.push(source.slice(span.from, span.to));
      }
      return true;
    });
    expect(texts).toEqual(["Intro.", "Results for the run:", "Step", "Time", "one", "2s", "two", "3s"]);
  });

  it("textblockContentSpans maps a nested table's body-row cells to their bytes", () => {
    const spans = textblockContentSpans(TABLE)!;
    expect(spans.map((s) => (s === null ? null : TABLE.slice(s.from, s.to)))).toEqual([
      "Results for the run:",
      "Step",
      "Time",
      "one",
      "2s",
      "two",
      "3s",
    ]);
    const nested = textblockContentSpans(NESTED)!;
    expect(nested.map((s) => (s === null ? null : NESTED.slice(s.from, s.to)))).toEqual([
      "outer",
      "inner",
      "nested quote",
      "k",
      "v",
      "a",
      "b",
    ]);
  });
});

describe("#1457 block children in list items: edits", () => {
  it("an edit in a paragraph inside a quote in a list changes only those bytes", () => {
    const source = `# Title\n\n${QUOTE}\n\nAfter.\n`;
    const parse = parseMarkdownToPm(source, schema);
    const out = insertAt(parse, posAfter(parse.doc, "second"), " typed");
    expect(out).toBe(source.replace("second line", "second typed line"));
    expect(shape(parseBlockMdast(out))).toEqual(shape(parseBlockMdast(source)));
  });

  it("an edit in a cell of a table in a list changes only those bytes", () => {
    const source = `# Title\n\n${TABLE}\n\nAfter.\n`;
    const parse = parseMarkdownToPm(source, schema);
    const out = insertAt(parse, posAfter(parse.doc, "two"), "X");
    expect(out).toBe(source.replace("| two  |", "| twoX  |"));
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[1]!.editable).toBe(true);
    expect(armOf(out, 1)).toBe(1);
    expect(shape(parseBlockMdast(out))).toEqual(shape(parseBlockMdast(source)));
  });

  it("a `|` typed into a nested cell is written `\\|` and the table keeps its shape", () => {
    const source = `${TABLE}\n`;
    const parse = parseMarkdownToPm(source, schema);
    const out = insertAt(parse, posAfter(parse.doc, "one"), "|");
    expect(out).toBe(source.replace("| one  |", "| one\\|  |"));
    const reloaded = parseMarkdownToPm(out, schema);
    expect(reloaded.blocks[0]!.editable).toBe(true);
    expect(findNode(reloaded.doc, "table")!.childCount).toBe(3);
  });

  it("the code atom's bytes are untouched by an edit to its sibling paragraph", () => {
    for (const [block, needle, from, to] of [
      [FENCED, "then", "then this", "then X this"],
      [INDENTED, "then", "then this", "then X this"],
      [TIGHT, "a", "- a\n", "- a X\n"],
    ] as const) {
      const source = `# Title\n\n${block}\n\nAfter.\n`;
      const parse = parseMarkdownToPm(source, schema);
      const out = insertAt(parse, posAfter(parse.doc, needle), " X");
      expect(out, block).toBe(source.replace(block, block.replace(from, to)));
      const code = findNode(parseMarkdownToPm(out, schema).doc, "listCodeBlock")!;
      expect(code.attrs["rawText"]).toBe(findNode(parse.doc, "listCodeBlock")!.attrs["rawText"]);
      expect(shape(parseBlockMdast(out))).toEqual(shape(parseBlockMdast(source)));
    }
  });

  it("a whole-block rewrite (an item added after a code atom) keeps the code's bytes and its neighbours", () => {
    const source = `${FENCED}\n\nAfter.\n`;
    const parse = parseMarkdownToPm(source, schema);
    const list = parse.doc.child(0);
    const added = schema.nodes.listItem!.create(null, schema.nodes.paragraph!.create(null, schema.text("new")));
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insert(list.nodeSize - 1, added)).doc;
    const out = serializeDocument(parse, edited);
    expect(out.startsWith("- Run this:\n\n  ```sh\n  make build\n\n  make test\n  ```\n\n  then this.\n")).toBe(true);
    expect(out).toContain("- new");
    expect(shape(parseBlockMdast(out)).kinds).toEqual(["list", "paragraph"]);
    expect(shape(parseBlockMdast(out)).neighbours).toEqual(shape(parseBlockMdast(source)).neighbours);
  });

  it("a nested table has no row menu (row commands and row suggestions stay top-level only)", () => {
    const parse = parseMarkdownToPm(TABLE, schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const inCell = state.apply(state.tr.setSelection(TextSelection.create(state.doc, posAfter(state.doc, "one"))));
    expect(tableRowAtSelection(inCell)).toBeNull();
    const top = parseMarkdownToPm("| h |\n| - |\n| c |", schema);
    const topState = EditorState.create({ schema, doc: top.doc });
    const inTopCell = topState.apply(topState.tr.setSelection(TextSelection.create(topState.doc, posAfter(topState.doc, "c"))));
    expect(tableRowAtSelection(inTopCell)).not.toBeNull();
  });

  it("a pasted task list keeps its items' task state", () => {
    const fragment = parseMarkdownFragment("- [ ] one\n- [x] two\n", schema);
    const list = fragment.child(0);
    expect(list.child(0).attrs["checked"]).toBe(false);
    expect(list.child(1).attrs["checked"]).toBe(true);
    expect(serializeBlockNode(list)).toBe("- [ ] one\n- [x] two");
  });
});

describe("#1457 block children in list items: anchoring", () => {
  function captureState(doc: PMNode): EditorState {
    return EditorState.create({ schema, doc, plugins: suggestCapturePlugins() });
  }

  function suggestOver(source: string, needle: string, text: string): SuggestPayloadDescriptor {
    const parse = parseMarkdownToPm(source, schema);
    const state0 = captureState(parse.doc);
    const from = posAt(state0.doc, needle);
    const tr = buildTypeOverTr(state0, from, from + needle.length, text);
    if (tr === null) throw new Error("buildTypeOverTr returned null");
    const state = state0.apply(tr);
    const regions = scanPendingRegions(state.doc);
    expect(regions).toHaveLength(1);
    const result = snapshotRegionPayload(state.doc, regions[0]!, parse);
    if (result === null) throw new Error("no descriptor");
    return result;
  }

  /** The source after Accept splices `d` at its anchor (the TAIL convention). */
  function spliced(source: string, d: SuggestPayloadDescriptor): string {
    return source.slice(0, d.spliceByteOffset - d.anchor.length) + (d.replacement ?? "") + source.slice(d.spliceByteOffset);
  }

  it("a suggestion inside a task item anchors on its text, never the checkbox", () => {
    const source = `${TASK_QUOTE}\n`;
    const d = suggestOver(source, "milk", "bread");
    expect(d.blockFallback).toBe(false);
    expect(source.slice(d.spliceByteOffset - d.anchor.length, d.spliceByteOffset)).toBe(d.anchor);
    expect(d.anchor).toContain("milk");
    expect(d.anchor).not.toContain("[ ]");
    expect(spliced(source, d)).toBe(source.replace("milk", "bread"));
  });

  it("a suggestion inside a quote in a list anchors on the quoted bytes (second line, past the `  > ` prefix)", () => {
    const source = `${QUOTE}\n`;
    const d = suggestOver(source, "second", "2nd");
    expect(d.blockFallback).toBe(false);
    expect(source.slice(d.spliceByteOffset - d.anchor.length, d.spliceByteOffset)).toBe(d.anchor);
    expect(spliced(source, d)).toBe(source.replace("second", "2nd"));
  });

  it("a suggestion inside a quote under a task item anchors on the quoted bytes", () => {
    const source = `${TASK_QUOTE}\n`;
    const d = suggestOver(source, "corner", "bakery");
    expect(spliced(source, d)).toBe(source.replace("corner", "bakery"));
  });

  it("a suggestion in a cell of a table in a list anchors on the cell, its row keeping the item's indent", () => {
    const source = `${TABLE}\n`;
    const d = suggestOver(source, "two", "deux");
    expect(spliced(source, d)).toBe(source.replace("| two  |", "| deux  |"));
    const after = parseMarkdownToPm(spliced(source, d), schema);
    expect(after.blocks[0]!.editable).toBe(true);
    expect(findNode(after.doc, "table")!.childCount).toBe(3);
  });

  it("a comment inside a task item quotes its own bytes", () => {
    const source = `${TASK_QUOTE}\n`;
    const parse = parseMarkdownToPm(source, schema);
    const from = posAt(parse.doc, "milk");
    expect(pmSelectionToAnchor(parse.doc, from, from + "milk".length, parse)).toEqual({
      ok: true,
      hint: { quote: "milk", spliceByteOffset: source.indexOf("milk") },
    });
  });

  it("a comment inside a quote in a list quotes its own bytes, across the `  > ` prefix", () => {
    const source = `${QUOTE}\n`;
    const parse = parseMarkdownToPm(source, schema);
    const from = posAt(parse.doc, "second");
    expect(pmSelectionToAnchor(parse.doc, from, from + "second".length, parse)).toEqual({
      ok: true,
      hint: { quote: "second", spliceByteOffset: source.indexOf("second") },
    });
    // A selection from the first quoted line into the second quotes the
    // source bytes between them, the `  > ` prefix included.
    const start = posAt(parse.doc, "line");
    const end = posAfter(parse.doc, "second");
    const result = pmSelectionToAnchor(parse.doc, start, end, parse);
    expect(result).toEqual({
      ok: true,
      hint: { quote: "line\n  > and a second", spliceByteOffset: source.indexOf("line\n") },
    });
  });

  it("a comment in a cell of a table in a list quotes the cell's bytes", () => {
    const source = `${TABLE}\n`;
    const parse = parseMarkdownToPm(source, schema);
    const from = posAt(parse.doc, "two");
    expect(pmSelectionToAnchor(parse.doc, from, from + 3, parse)).toEqual({
      ok: true,
      hint: { quote: "two", spliceByteOffset: source.indexOf("two") },
    });
  });
});
