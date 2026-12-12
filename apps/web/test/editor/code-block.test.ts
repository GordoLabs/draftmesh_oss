// #1458 (one-model editor U3.3, spec D3): editable top-level code blocks.
// A fenced or indented code block projects to a `codeBlock` textblock whose
// text is the code as mdast reads it; its fence, info string, closing fence
// (or its absence), indent and line ending ride as attributes, so an
// unchanged block writes its slice and an edited one rewrites only its lines.
import { describe, expect, it } from "vitest";
import type { Code } from "mdast";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import {
  parseMarkdownToPm,
  parseMarkdownToPmProgressive,
  textblockContentSpans,
  type ParseResult,
} from "../../src/editor/pm/md-to-pm";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { hydrateParse } from "../../src/editor/pm/pm-hydrate";
import { spliceSerializeBlock, type SpliceOutcome } from "../../src/editor/pm/pm-splice";
import { pmContainingBlockAnchor, pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import { snapshotRegion } from "../../src/editor/pm/pm-suggest-payload";
import { buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { stripPendingSuggestions } from "../../src/editor/pm/pm-suggest-strip";
import { compareTopLevel, spanInvariantViolations } from "./roundtrip-helpers";

const schema = buildPmSchema();

/** Absolute PM position of top-level child `index`. */
function posOf(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

/** The index of the only code block in `parse`. */
function codeIndex(parse: ParseResult): number {
  const indices: number[] = [];
  parse.doc.forEach((child, _offset, index) => {
    if (child.type.name === "codeBlock") indices.push(index);
  });
  expect(indices).toHaveLength(1);
  return indices[0]!;
}

/** The code block's mdast value, read from the whole document. */
function mdastCode(source: string): Code {
  const codes = parseBlockMdast(source).children.filter((child): child is Code => child.type === "code");
  expect(codes).toHaveLength(1);
  return codes[0]!;
}

/** Replace the code block's text with `text` and serialize the document. */
function rewrite(parse: ParseResult, index: number, text: string): string {
  const node = parse.doc.child(index);
  const from = posOf(parse.doc, index) + 1;
  const state = EditorState.create({ schema, doc: parse.doc });
  const tr = text === "" ? state.tr.delete(from, from + node.content.size) : state.tr.replaceWith(from, from + node.content.size, schema.text(text));
  return serializeDocument(parse, tr.doc);
}

/** Insert `text` at `offset` in the code block's text and serialize. */
function insertAt(parse: ParseResult, index: number, offset: number, text: string): { out: string; doc: PMNode } {
  const state = EditorState.create({ schema, doc: parse.doc });
  const doc = state.apply(state.tr.insertText(text, posOf(parse.doc, index) + 1 + offset)).doc;
  return { out: serializeDocument(parse, doc), doc };
}

const EDITABLE_SHAPES: Record<string, string> = {
  backtick: "Intro.\n\n```\nconst a = 1;\n```\n\nAfter.\n",
  tilde: "~~~\nx ~~~ y\n~~~\n",
  "longer fence, longer close": "````\n```\nnested fence\n```\n``````\n",
  "info string with spaces and attributes": "```ts  title=\"a b\" {1,3}  \ncode();\n```\n",
  "tilde info with a backtick": "~~~ js `x`\ncode\n~~~\n",
  "empty, no line": "```\n```\n",
  "empty, one blank line": "```\n\n```\n",
  "two blank lines": "```\n\n\n```\n",
  "blank lines and trailing spaces": "```\nline one   \n\n\n  indented  \n\t tab\n```\n",
  "closing fence indent and trailing spaces": "```js\nx\n  ```   \n\nnext\n",
  "indented, spaces": "Para.\n\n    one\n      two\n\n    three\n\nAfter.\n",
  "indented, tab": "\tone\n\t\ttwo\n",
  "indented, blank line with spaces": "    a\n  \n    b\n",
  "indented, whitespace-only line": "    a\n      \n    b\n",
  "unclosed at end, no newline": "Text.\n\n```py\nprint(1)",
  "unclosed at end, trailing newlines": "Text.\n\n```\nprint(1)\n\n\n",
  "unclosed, empty": "```\n",
  "CRLF fenced": "Intro.\r\n\r\n```js\r\nfoo\r\n\r\nbar\r\n```\r\n\r\nAfter.\r\n",
  "CRLF indented": "Intro.\r\n\r\n    foo\r\n    bar\r\n\r\nAfter.\r\n",
};

describe("projection: code blocks are editable and lossless (#1458)", () => {
  for (const [name, source] of Object.entries(EDITABLE_SHAPES)) {
    it(`${name}: one editable codeBlock, text = mdast value, bytes unchanged`, () => {
      const parse = parseMarkdownToPm(source, schema);
      const index = codeIndex(parse);
      const block = parse.blocks[index]!;
      const node = parse.doc.child(index);
      expect(block.editable).toBe(true);
      expect(block.reprojected).toBeUndefined();
      const value = mdastCode(source).value.replace(/\r\n/g, "\n");
      expect(node.textContent).toBe(value);
      // No-op save, and a forced whole-block rewrite of a fresh copy.
      expect(serializeDocument(parse, parse.doc)).toBe(source);
      const slice = source.slice(block.from, block.to);
      expect(serializeBlockNode(schema.nodeFromJSON(node.toJSON()))).toBe(slice);
      // The span builder agrees, and its spans hold.
      const built = buildPmWithSpans(source, schema);
      expect(compareTopLevel(parse.doc, built.doc).disagreements).toEqual([]);
      expect(spanInvariantViolations(source, built, parse.blocks)).toEqual([]);
    });
  }

  it("the info string is kept verbatim, spacing included", () => {
    const parse = parseMarkdownToPm("```  ts   title=\"x\"  \nx\n```\n", schema);
    expect(parse.doc.child(0).attrs["mdInfo"]).toBe("  ts   title=\"x\"  ");
  });

  const ISLANDS: Record<string, string> = {
    "fence indented 1-3 spaces": "Para.\n\n  ```\n  foo\n bar\n  ```\n",
    "indented block with mixed prefixes": "    one\n\ttwo\n",
    "code in a blockquote": "> ```\n> x\n> ```\n",
    "code in a list item": "- item\n\n  ```\n  x\n  ```\n",
    "mixed line endings": "```\r\na\nb\r\n```\r\n",
  };
  for (const [name, source] of Object.entries(ISLANDS)) {
    it(`${name}: stays an island holding its bytes`, () => {
      const parse = parseMarkdownToPm(source, schema);
      let codeBlocks = 0;
      parse.doc.forEach((child) => {
        if (child.type.name === "codeBlock") codeBlocks++;
      });
      expect(codeBlocks).toBe(0);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
      const built = buildPmWithSpans(source, schema);
      expect(compareTopLevel(parse.doc, built.doc).disagreements).toEqual([]);
    });
  }

  it("progressive projection hydrates a code block to the full parse's node", () => {
    const source = "Intro paragraph.\n\n```js\nconst a = 1;\n```\n\n    indented\n";
    const progressive = parseMarkdownToPmProgressive(source, buildPmSchema(), { eagerChars: 0 });
    const pending = progressive.blocks.flatMap((b, i) => (b.pending === true ? [i] : []));
    expect(pending.length).toBeGreaterThan(0);
    expect(serializeDocument(progressive, progressive.doc)).toBe(source);
    const otherSchema = progressive.doc.type.schema;
    const finished = hydrateParse(otherSchema, progressive, pending).next;
    const full = parseMarkdownToPm(source, schema);
    expect(JSON.stringify(finished.doc.toJSON())).toBe(JSON.stringify(full.doc.toJSON()));
    expect(JSON.stringify(finished.blocks)).toBe(JSON.stringify(full.blocks));
  });

  it("textblockContentSpans: a fenced block's span is its content bytes", () => {
    const slice = "```js\nfoo\n\nbar\n```";
    const spans = textblockContentSpans(slice);
    expect(spans).toHaveLength(1);
    expect(slice.slice(spans![0]!.from, spans![0]!.to)).toBe("foo\n\nbar");
    const empty = textblockContentSpans("```\n```")!;
    expect(empty).toEqual([{ from: 3, to: 3 }]);
    const indented = textblockContentSpans("    a\n    b")!;
    expect(indented).toEqual([{ from: 0, to: 11 }]);
  });
});

describe("editing: only the code's lines change (#1458)", () => {
  it("editing one line leaves the fences and every other line's bytes intact", () => {
    const source = "Intro.\n\n```ts  {1}\nalpha   \n\nbeta\n\tgamma\n````  \n\nAfter.\n";
    const parse = parseMarkdownToPm(source, schema);
    const index = codeIndex(parse);
    const text = parse.doc.child(index).textContent;
    const { out, doc } = insertAt(parse, index, text.indexOf("beta") + 4, "!");
    expect(out).toBe(source.replace("beta\n", "beta!\n"));
    // It reloads as the same editable node.
    const reload = parseMarkdownToPm(out, schema);
    expect(reload.blocks[index]!.editable).toBe(true);
    expect(reload.doc.child(index).eq(doc.child(index))).toBe(true);
  });

  it("the whole-block write is used (codeBlock is not spliced) and is exact", () => {
    const source = "```\na\nb\n```";
    const parse = parseMarkdownToPm(source, schema);
    const { doc } = insertAt(parse, 0, 1, "X");
    const outcomes: SpliceOutcome[] = [];
    expect(spliceSerializeBlock(doc.child(0), parse.doc.child(0), source, schema, (o) => outcomes.push(o))).toBe("```\naX\nb\n```");
    expect(outcomes).toEqual([{ kind: "fallback", reason: "not-spliceable:codeBlock", construct: "codeBlock" }]);
  });

  it("a line that would close the fence lengthens it (backticks)", () => {
    const source = "```js\nx\n```\n\nAfter.\n";
    const parse = parseMarkdownToPm(source, schema);
    const out = rewrite(parse, 0, "x\n```\ny\n`````  ");
    expect(out).toBe("``````js\nx\n```\ny\n`````  \n``````\n\nAfter.\n");
    const reload = parseMarkdownToPm(out, schema);
    expect(reload.doc.child(0).type.name).toBe("codeBlock");
    expect(reload.doc.child(0).textContent).toBe("x\n```\ny\n`````  ");
    expect(reload.doc.child(1).textContent).toBe("After.");
  });

  it("a line that would close the fence lengthens it (tildes, indented closer kept)", () => {
    const source = "~~~\nx\n  ~~~~ \n";
    const parse = parseMarkdownToPm(source, schema);
    const out = rewrite(parse, 0, "~~~~~");
    expect(out).toBe("~~~~~~\n~~~~~\n  ~~~~~~ \n");
    expect(mdastCode(out).value).toBe("~~~~~");
  });

  it("a backtick line inside a tilde fence needs no lengthening", () => {
    const parse = parseMarkdownToPm("~~~\nx\n~~~", schema);
    expect(rewrite(parse, 0, "```")).toBe("~~~\n```\n~~~");
  });

  it("an empty code block and back", () => {
    const parse = parseMarkdownToPm("```sh\nls\n```", schema);
    const emptied = rewrite(parse, 0, "");
    expect(emptied).toBe("```sh\n```");
    const reload = parseMarkdownToPm(emptied, schema);
    expect(reload.doc.child(0).type.name).toBe("codeBlock");
    expect(rewrite(reload, 0, "pwd")).toBe("```sh\npwd\n```");
  });

  it("an indented block keeps its prefix, and falls back to a fence where indentation cannot hold the text", () => {
    const source = "Para.\n\n    one\n  \n    two\n\nAfter.\n";
    const parse = parseMarkdownToPm(source, schema);
    const index = codeIndex(parse);
    expect(insertAt(parse, index, 3, "!").out).toBe("Para.\n\n    one!\n  \n    two\n\nAfter.\n");
    // A leading blank line cannot start indented code; emptying it neither.
    const leading = rewrite(parse, index, "\none");
    expect(leading).toBe("Para.\n\n```\n\none\n```\n\nAfter.\n");
    expect(mdastCode(leading).value).toBe("\none");
    const emptied = rewrite(parse, index, "");
    expect(emptied).toBe("Para.\n\n```\n```\n\nAfter.\n");
    // A backtick line in the fallback fence lengthens it.
    expect(rewrite(parse, index, "\n```")).toBe("Para.\n\n````\n\n```\n````\n\nAfter.\n");
  });

  it("an unclosed fence at the end is closed when a block is added after it", () => {
    for (const source of ["Text.\n\n```\nprint(1)", "Text.\n\n```\nprint(1)\n"]) {
      const parse = parseMarkdownToPm(source, schema);
      const index = codeIndex(parse);
      const end = parse.doc.content.size;
      const doc = parse.doc.copy(parse.doc.content.addToEnd(schema.nodes.paragraph!.create(null, schema.text("Added."))));
      expect(doc.content.size).toBeGreaterThan(end);
      const out = serializeDocument(parse, doc);
      const reload = parseMarkdownToPm(out, schema);
      expect(reload.doc.child(index).textContent).toBe("print(1)");
      expect(reload.doc.child(index + 1).textContent).toBe("Added.");
      expect(reload.blocks[index]!.editable).toBe(true);
    }
    // Untouched, it stays unclosed.
    const alone = "Text.\n\n```\nprint(1)\n";
    const parse = parseMarkdownToPm(alone, schema);
    expect(insertAt(parse, 1, 0, "#").out).toBe("Text.\n\n```\n#print(1)\n");
  });

  it("CRLF: a typed newline is written as CRLF and every other byte is kept", () => {
    const source = "Intro.\r\n\r\n```js\r\nfoo\r\nbar\r\n```\r\n\r\nAfter.\r\n";
    const parse = parseMarkdownToPm(source, schema);
    const index = codeIndex(parse);
    const { out } = insertAt(parse, index, 3, "\nnew");
    expect(out).toBe("Intro.\r\n\r\n```js\r\nfoo\r\nnew\r\nbar\r\n```\r\n\r\nAfter.\r\n");
    const reload = parseMarkdownToPm(out, schema);
    expect(reload.doc.child(index).textContent).toBe("foo\nnew\nbar");
    expect(serializeDocument(reload, reload.doc)).toBe(out);
  });

  it("CRLF indented: an edit keeps the CRLF and the prefix", () => {
    const source = "Intro.\r\n\r\n    foo\r\n    bar\r\n\r\nAfter.\r\n";
    const parse = parseMarkdownToPm(source, schema);
    const index = codeIndex(parse);
    expect(insertAt(parse, index, 3, "\nbaz").out).toBe("Intro.\r\n\r\n    foo\r\n    baz\r\n    bar\r\n\r\nAfter.\r\n");
  });

  it("marks cannot be applied to code text", () => {
    const parse = parseMarkdownToPm("```\ncode\n```", schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const tr = state.tr.addMark(1, 5, schema.marks.bold!.create());
    expect(tr.doc.child(0).firstChild!.marks).toEqual([]);
    expect(schema.nodes.codeBlock!.allowsMarkType(schema.marks.suggestIns!)).toBe(true);
    expect(schema.nodes.codeBlock!.allowsMarkType(schema.marks.link!)).toBe(false);
  });
});

describe("a code block nested by a paste saves (#1458)", () => {
  const code = (text: string, info = "") => schema.nodes.codeBlock!.create({ mdInfo: info }, schema.text(text));
  const para = (text: string) => schema.nodes.paragraph!.create(null, schema.text(text));

  it("inside a list item and inside a quote: written as a fence in the container, nothing lost", () => {
    const source = "- item\n\n> quoted\n";
    const parse = parseMarkdownToPm(source, schema);
    const list = parse.doc.child(0);
    const item = list.child(0);
    const newList = list.copy(list.content.replaceChild(0, item.copy(item.content.addToEnd(code("x\n```\ny", "js title")))));
    const quote = parse.doc.child(1);
    const newQuote = quote.copy(quote.content.addToEnd(code("a\nb")));
    const doc = parse.doc.copy(parse.doc.content.replaceChild(0, newList).replaceChild(1, newQuote));
    const out = serializeDocument(parse, doc);
    const root = parseBlockMdast(out);
    expect(root.children.map((c) => c.type)).toEqual(["list", "blockquote"]);
    const codes: Code[] = [];
    const visit = (n: { type: string; children?: unknown[] }): void => {
      if (n.type === "code") codes.push(n as unknown as Code);
      for (const c of (n.children ?? []) as Array<{ type: string; children?: unknown[] }>) visit(c);
    };
    visit(root as unknown as { type: string; children?: unknown[] });
    expect(codes.map((c) => [c.value, c.lang, c.meta])).toEqual([
      ["x\n```\ny", "js", "title"],
      ["a\nb", null, null],
    ]);
    // Reloaded, the containers are islands holding those bytes.
    const reload = parseMarkdownToPm(out, schema);
    expect(serializeDocument(reload, reload.doc)).toBe(out);
  });
});

describe("anchoring inside code (#1458)", () => {
  it("fenced LF code: a selection anchors to its exact source bytes", () => {
    const source = "Intro.\n\n```js\nconst value = 1;\nreturn value;\n```\n";
    const parse = parseMarkdownToPm(source, schema);
    const index = codeIndex(parse);
    const text = parse.doc.child(index).textContent;
    const start = posOf(parse.doc, index) + 1 + text.indexOf("return value");
    const result = pmSelectionToAnchor(parse.doc, start, start + "return value".length, parse);
    expect(result).toEqual({ ok: true, hint: { quote: "return value", spliceByteOffset: source.indexOf("return value") } });
  });

  it("indented code: no fine anchor; the whole block anchors instead", () => {
    const source = "Intro.\n\n    }\n    x\n    }\n";
    const parse = parseMarkdownToPm(source, schema);
    const index = codeIndex(parse);
    const at = posOf(parse.doc, index) + 1 + 4;
    expect(pmSelectionToAnchor(parse.doc, at, at + 1, parse)).toEqual({ ok: false, reason: "unmappable" });
    const block = parse.blocks[index]!;
    expect(pmContainingBlockAnchor(parse.doc, at, parse)).toEqual({
      quote: source.slice(block.from, block.to),
      spliceByteOffset: block.from,
    });
  });
});

describe("Suggest mode inside code (#1458)", () => {
  function typeOver(source: string, needle: string, replacement: string) {
    const parse = parseMarkdownToPm(source, schema);
    const index = codeIndex(parse);
    const text = parse.doc.child(index).textContent;
    let state = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const from = posOf(parse.doc, index) + 1 + text.indexOf(needle);
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, from + needle.length)));
    const tr = buildTypeOverTr(state, from, from + needle.length, replacement);
    expect(tr).not.toBeNull();
    state = state.apply(tr!);
    const regions = scanPendingRegions(state.doc);
    expect(regions).toHaveLength(1);
    // Stripping the pending marks gives back the source bytes.
    expect(serializeDocument(parse, stripPendingSuggestions(state.doc))).toBe(source);
    return { parse, outcome: snapshotRegion(state.doc, regions[0]!, parse) };
  }

  it("fenced code: a typed suggestion yields a fine descriptor on the code's bytes", () => {
    const source = "Intro.\n\n```js\nlet total = 1;\n```\n";
    const { outcome } = typeOver(source, "total", "sum");
    expect(outcome).toEqual({
      op: "replace",
      anchor: "total",
      replacement: "sum",
      spliceByteOffset: source.indexOf("total") + "total".length,
      blockFallback: false,
    });
  });

  it("fenced code: a suggested line that would close the fence replaces the whole block, fence lengthened", () => {
    const source = "Intro.\n\n```js\nlet total = 1;\n```\n";
    const { parse, outcome } = typeOver(source, "total", "x\n```\ny");
    const block = parse.blocks[codeIndex(parse)]!;
    expect(outcome).toEqual({
      op: "replace",
      anchor: source.slice(block.from, block.to),
      replacement: "````js\nlet x\n```\ny = 1;\n````",
      spliceByteOffset: block.to,
      blockFallback: true,
    });
  });

  it("indented code: the suggestion replaces the whole block", () => {
    const source = "Intro.\n\n    let total = 1;\n";
    const { parse, outcome } = typeOver(source, "total", "sum");
    const block = parse.blocks[codeIndex(parse)]!;
    expect(outcome).toEqual({
      op: "replace",
      anchor: source.slice(block.from, block.to),
      replacement: "    let sum = 1;",
      spliceByteOffset: block.to,
      blockFallback: true,
    });
  });
});
