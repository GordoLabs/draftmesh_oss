// #1451 U2 (spec D2), switched on by #1455: the splice serializer for a dirty
// block (pm-splice.ts). Synthetic repros of what the whole-block fallback
// rewrites, each asserting the exact bytes: an untouched run's source survives
// (an entity beside a one-character bold word), edits inside marks, in list
// items, quotes and headings, CRLF, the #760 legacy pin, and the cases that
// MUST fall back to `serializeBlockNode` bytes with the probe's reason
// counted. A spliced block loads back editable (md-to-pm.ts acceptance arm 3).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { convertNode, findMarkerChips, parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { LEGACY_SERIALIZATION_ATTR, serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { IGNORED_PROBE_ATTRS, type SpliceOutcome, spliceSerializeBlock } from "../../src/editor/pm/pm-splice";
import { equalIgnoring } from "../../src/editor/pm/pm-probe";
import { editBlock, hasTextDescendant } from "./roundtrip-helpers";

const schema = buildPmSchema();
const GOLDEN_DIR = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "golden-corpus");

beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
});

/** The one top-level block of `source`, projected as the editor projects it (editable, or the test is wrong). */
function projected(source: string): { parse: ParseResult; node: PMNode } {
  const parse = parseMarkdownToPm(source, schema);
  expect(parse.blocks).toHaveLength(1);
  expect(parse.blocks[0]!.editable, `${JSON.stringify(source)} must be editable`).toBe(true);
  return { parse, node: parse.doc.child(0) };
}

/**
 * `slice` converted with no acceptance at all (the shape the corpus's
 * "unprobed" measurement produces): for a source the projection accepts, the
 * node it mounts; for one it refuses, the node it would have mounted.
 */
function forced(slice: string): PMNode {
  const root = parseBlockMdast(slice);
  expect(root.children).toHaveLength(1);
  return convertNode(schema, root.children[0]!, slice, findMarkerChips(slice));
}

/** Insert `text` at the first occurrence of `anchor` (after it) inside the one-block doc holding `block`. */
function typeAfter(block: PMNode, anchor: string, text: string): PMNode {
  const doc = schema.nodes.doc!.create(null, [block]);
  const state = EditorState.create({ schema, doc });
  let at = -1;
  doc.descendants((node, pos) => {
    if (at >= 0) return false;
    if (node.isText) {
      const index = (node.text ?? "").indexOf(anchor);
      if (index >= 0) at = pos + index + anchor.length;
    }
    return at < 0;
  });
  expect(at, `anchor ${JSON.stringify(anchor)} not found`).toBeGreaterThanOrEqual(0);
  return state.apply(state.tr.insertText(text, at)).doc.child(0);
}

/** Delete the first occurrence of `text` inside the one-block doc holding `block`. */
function deleteText(block: PMNode, text: string): PMNode {
  const doc = schema.nodes.doc!.create(null, [block]);
  const state = EditorState.create({ schema, doc });
  let from = -1;
  doc.descendants((node, pos) => {
    if (from >= 0) return false;
    if (node.isText) {
      const index = (node.text ?? "").indexOf(text);
      if (index >= 0) from = pos + index;
    }
    return from < 0;
  });
  expect(from, `text ${JSON.stringify(text)} not found`).toBeGreaterThanOrEqual(0);
  return state.apply(state.tr.delete(from, from + text.length)).doc.child(0);
}

/** Toggle bold over the first occurrence of `text` (plain text only). */
function boldText(block: PMNode, text: string): PMNode {
  const doc = schema.nodes.doc!.create(null, [block]);
  const state = EditorState.create({ schema, doc });
  let from = -1;
  doc.descendants((node, pos) => {
    if (from >= 0) return false;
    if (node.isText) {
      const index = (node.text ?? "").indexOf(text);
      if (index >= 0) from = pos + index;
    }
    return from < 0;
  });
  expect(from).toBeGreaterThanOrEqual(0);
  return state.apply(state.tr.addMark(from, from + text.length, schema.marks.bold!.create())).doc.child(0);
}

function splice(current: PMNode, original: PMNode, slice: string): { out: string; outcomes: SpliceOutcome[] } {
  const outcomes: SpliceOutcome[] = [];
  const out = spliceSerializeBlock(current, original, slice, schema, (o) => outcomes.push(o));
  return { out, outcomes };
}

/** #1455: what a spliced block's bytes load back as: the one block, and whether it is editable. */
function reloaded(bytes: string): { editable: boolean; node: PMNode } {
  const parse = parseMarkdownToPm(bytes, schema);
  expect(parse.blocks).toHaveLength(1);
  return { editable: parse.blocks[0]!.editable, node: parse.doc.child(0) };
}

const SPLICED = [{ kind: "spliced", construct: expect.any(String) }];

describe("spliceSerializeBlock: an untouched run keeps its source bytes", () => {
  it("an HTML entity beside a one-character bold word survives an edit in the bold word", () => {
    // An island before #1455 (the whole-block render writes `a\&b` and
    // `d'e`); editable now, because those bytes re-project to the same node
    // (acceptance arm 3). Editing the bold word keeps both entities byte for
    // byte, where serializeBlockNode rewrites them, and the spliced bytes
    // load back as the editable block that wrote them.
    const slice = "a&amp;b **c** d&#x27;e";
    const { node: original } = projected(slice);
    expect(original.eq(forced(slice))).toBe(true);
    const current = typeAfter(original, "c", "x");
    const { out, outcomes } = splice(current, original, slice);
    expect(out).toBe("a&amp;b **cx** d&#x27;e");
    expect(outcomes).toEqual(SPLICED);
    expect(serializeBlockNode(current)).not.toBe(out);
    const back = reloaded(out);
    expect(back.editable).toBe(true);
    expect(back.node.eq(current)).toBe(true);
  });

  it("an entity in the run AFTER the edited one survives too, through serializeDocument's dirty branch", () => {
    const slice = "see &nbsp;**b**&#x27;s end";
    const source = `# Title\n\n${slice}\n\nAfter.\n`;
    const parse: ParseResult = parseMarkdownToPm(source, schema);
    // Editable since #1455 (it re-projects), holding the node the probe-free projection gives.
    expect(parse.blocks[1]!.editable).toBe(true);
    const original = parse.doc.child(1);
    expect(original.eq(forced(slice))).toBe(true);
    const edited = parse.doc.copy(parse.doc.content.replaceChild(1, typeAfter(original, "b", "old")));
    const outcomes: SpliceOutcome[] = [];
    const out = serializeDocument(parse, edited, { spliceObserver: (o) => outcomes.push(o) });
    expect(out).toBe("# Title\n\nsee &nbsp;**bold**&#x27;s end\n\nAfter.\n");
    expect(outcomes).toEqual(SPLICED);
  });

  it("a splice the whole-block serializer would not write reloads editable (the U2 reload gate is gone)", () => {
    // The corpus's three U2 "rewrites": a space typed before a closing `**`
    // must be `&#x20;` to stay bold (inside the edited run, so it is written
    // either way). The whole-block render ALSO encodes the untouched space
    // after the `**`; the splice keeps it. Before #1455 those bytes loaded
    // back as an island, so U2's reload gate refused the splice; now the
    // projection accepts bytes that re-project (arm 3), so the splice stands
    // and the block stays editable on reload.
    const source = "**b** (more)";
    const { node } = projected(source);
    const current = typeAfter(node, "b", "x ");
    const whole = serializeBlockNode(current);
    expect(whole).toBe("**bx&#x20;**&#x20;(more)");
    const spliced = splice(current, node, source);
    expect(spliced).toMatchObject({ out: "**bx&#x20;** (more)", outcomes: SPLICED });
    // The probe's claim holds, and the projection agrees with it.
    const root = parseBlockMdast(spliced.out);
    expect(convertNode(schema, root.children[0]!, spliced.out, findMarkerChips(spliced.out)).eq(current)).toBe(true);
    const back = reloaded(spliced.out);
    expect(back.editable).toBe(true);
    expect(back.node.eq(current)).toBe(true);
  });

  it("edits inside bold, emphasis and link text render only that group", () => {
    const cases: Array<[string, string, string, string]> = [
      ["x **bold** y", "bold", "er", "x **bolder** y"],
      ["x *em* y", "em", "ph", "x *emph* y"],
      ["x __bold__ _em_ y", "em", "z", "x __bold__ _emz_ y"],
      ['x [link text](http://u "t") y', "link", " to", 'x [link to text](http://u "t") y'],
      ["x `code` y", "co", "o", "x `coode` y"],
    ];
    for (const [source, anchor, text, expected] of cases) {
      const { node } = projected(source);
      const current = typeAfter(node, anchor, text);
      const { out, outcomes } = splice(current, node, source);
      expect(out, source).toBe(expected);
      expect(outcomes, source).toEqual(SPLICED);
    }
  });

  it("a mark toggled inside a run renders that run with the block's delimiters", () => {
    const source = "plain words here **b**";
    const { node } = projected(source);
    const { out, outcomes } = splice(boldText(node, "words"), node, source);
    expect(out).toBe("plain **words** here **b**");
    expect(outcomes).toEqual(SPLICED);
  });

  it("deleting a whole group merges the neighbours into one rendered run", () => {
    const source = "a **b** c";
    const { node } = projected(source);
    const current = deleteText(node, "b");
    const { out, outcomes } = splice(current, node, source);
    expect(out).toBe("a  c");
    expect(outcomes).toEqual(SPLICED);
  });

  it("an edit in one list item leaves the other items and the blank lines between them verbatim", () => {
    const source = "- one and *more*\n\n- two **b**\n\n- three";
    const { node } = projected(source);
    const current = typeAfter(node, "two", "x");
    const { out, outcomes } = splice(current, node, source);
    expect(out).toBe("- one and *more*\n\n- twox **b**\n\n- three");
    expect(outcomes).toEqual(SPLICED);

    const tight = "1. one\n2. two\n3. three";
    const { node: list } = projected(tight);
    expect(splice(typeAfter(list, "three", "!"), list, tight).out).toBe("1. one\n2. two\n3. three!");
  });

  it("an edit in a nested list item keeps the outer item's bytes", () => {
    const source = "- outer\n  - inner one\n  - inner two\n- last";
    const { node } = projected(source);
    const current = typeAfter(node, "inner two", "!");
    const { out, outcomes } = splice(current, node, source);
    expect(out).toBe("- outer\n  - inner one\n  - inner two!\n- last");
    expect(outcomes).toEqual(SPLICED);
  });

  it("an edit in a blockquote paragraph keeps the other paragraphs and the `>` lines", () => {
    const source = "> first\n>\n> second **b**";
    const { node } = projected(source);
    const current = typeAfter(node, "second", "ly");
    const { out, outcomes } = splice(current, node, source);
    expect(out).toBe("> first\n>\n> secondly **b**");
    expect(outcomes).toEqual(SPLICED);
  });

  it("an edit in a heading keeps its `#` lead and a setext underline", () => {
    const atx = "## Title here";
    const { node: h } = projected(atx);
    expect(splice(typeAfter(h, "Title", "s"), h, atx)).toMatchObject({ out: "## Titles here", outcomes: SPLICED });

    const setext = "Title here\n=====";
    const { node: s } = projected(setext);
    expect(splice(typeAfter(s, "Title", "s"), s, setext)).toMatchObject({ out: "Titles here\n=====", outcomes: SPLICED });
  });

  it("a top-level paragraph's trailing whitespace is the current node's bookkeeping", () => {
    const source = "words and **b**   ";
    const { node } = projected(source);
    expect(node.attrs["mdTrailingWhitespace"]).toBe("   ");
    const current = typeAfter(node, "words", "!");
    expect(splice(current, node, source).out).toBe("words! and **b**   ");
  });

  it("CRLF line endings inside an edited paragraph survive untouched", () => {
    // A CRLF block is an island when its `\r` ends the block; the last block
    // of a file without a final newline is editable and keeps its wraps.
    const source = "# T\n\nline one\r\nline two **b** end";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[1]!.editable).toBe(true);
    const node = parse.doc.child(1);
    const slice = source.slice(parse.blocks[1]!.from, parse.blocks[1]!.to);
    const { out, outcomes } = splice(typeAfter(node, "end", "!"), node, slice);
    expect(out).toBe("line one\r\nline two **b** end!");
    expect(outcomes).toEqual(SPLICED);
  });

  for (const fixture of ["mixed-line-endings.md", "tables-crlf.md"]) {
    it(`${fixture}: every editable block edits through serializeDocument with the bytes around it intact`, () => {
      const source = readFileSync(path.join(GOLDEN_DIR, fixture), "utf8");
      const parse = parseMarkdownToPm(source, schema);
      const editable = parse.blocks.map((b, i) => (b.editable && hasTextDescendant(parse.doc, i) ? i : -1)).filter((i) => i >= 0);
      expect(editable.length).toBeGreaterThan(0);
      for (const index of editable) {
        const outcomes: SpliceOutcome[] = [];
        const out = serializeDocument(parse, editBlock(schema, parse.doc, index), { spliceObserver: (o) => outcomes.push(o) });
        const block = parse.blocks[index]!;
        expect(out.startsWith(source.slice(0, block.from))).toBe(true);
        expect(out.endsWith(source.slice(block.to))).toBe(true);
        expect(outcomes).toHaveLength(1);
        const kind = parse.doc.child(index).type.name;
        if (kind === "table") expect(outcomes[0]).toEqual({ kind: "fallback", reason: "not-spliceable:table", construct: "table" });
        else expect(outcomes[0]).toEqual({ kind: "spliced", construct: kind });
      }
    });
  }

  it("a #760 legacy-pinned block renders its changed run with the legacy grouping", () => {
    const source = readFileSync(path.join(GOLDEN_DIR, "pre-760-edit-escapes.md"), "utf8");
    const parse = parseMarkdownToPm(source, schema);
    const index = parse.blocks.findIndex((b) => source.slice(b.from, b.to) === "**a**[**b**](u)");
    expect(index).toBeGreaterThanOrEqual(0);
    const node = parse.doc.child(index);
    expect(node.attrs[LEGACY_SERIALIZATION_ATTR]).toBe(true);
    const current = typeAfter(node, "b", "x");
    const { out, outcomes } = splice(current, node, "**a**[**b**](u)");
    // The bold run is shared across the group boundary, so the whole
    // textblock is one rendered run — with the pinned `marks[0]` grouping; D6
    // would write `**a[bx](u)**`.
    expect(out).toBe("**a**[**bx**](u)");
    expect(outcomes).toEqual(SPLICED);
    expect(out).toBe(serializeBlockNode(current));

    const ordinal = parse.blocks.findIndex((b) => source.slice(b.from, b.to) === "a\n5\\. b");
    const pinned = parse.doc.child(ordinal);
    expect(splice(typeAfter(pinned, "a", "!"), pinned, "a\n5\\. b").out).toBe("a!\n5\\. b");
  });
});

describe("spliceSerializeBlock: the probe and the whole-block fallback", () => {
  it("a changed run with a soft wrap inside a quote falls back (container line prefix) to today's bytes", () => {
    const source = "> line one\n> line two";
    const { node } = projected(source);
    const current = typeAfter(node, "one", "!");
    const { out, outcomes } = splice(current, node, source);
    expect(outcomes).toEqual([{ kind: "fallback", reason: "nested-line-break", construct: "paragraph" }]);
    expect(out).toBe(serializeBlockNode(current));
    expect(out).toBe("> line one!\n> line two");
  });

  it("a removed list item is a structure change: fallback, same bytes as serializeBlockNode", () => {
    const source = "- one\n- two\n- three";
    const { node } = projected(source);
    const doc = schema.nodes.doc!.create(null, [node]);
    const state = EditorState.create({ schema, doc });
    const item = doc.child(0).child(1);
    const from = 1 + doc.child(0).child(0).nodeSize;
    const current = state.apply(state.tr.delete(from, from + item.nodeSize)).doc.child(0);
    expect(current.childCount).toBe(2);
    const { out, outcomes } = splice(current, node, source);
    expect(outcomes).toEqual([{ kind: "fallback", reason: "structure-changed", construct: "bulletList" }]);
    expect(out).toBe(serializeBlockNode(current));
  });

  it("the probe refuses a splice whose bytes read back differently (an `_` run made intraword)", () => {
    const source = "a _b_ c";
    const { node } = projected(source);
    // Deleting the space glues the source `_b_` to "a": `a_b_ c` is no
    // longer emphasis, so the probe fails and the block is written whole.
    const current = deleteText(node, " ");
    const { out, outcomes } = splice(current, node, source);
    expect(outcomes).toEqual([{ kind: "fallback", reason: "probe-mismatch", construct: "paragraph" }]);
    expect(out).toBe(serializeBlockNode(current));
  });

  it("a heading whose level changed is an attribute change: fallback", () => {
    const source = "## Title";
    const { node } = projected(source);
    const current = node.type.create({ ...node.attrs, level: 3 }, node.content, node.marks);
    const { out, outcomes } = splice(current, node, source);
    expect(outcomes).toEqual([{ kind: "fallback", reason: "attrs-changed", construct: "heading" }]);
    expect(out).toBe(serializeBlockNode(current));
    expect(out).toBe("### Title");
  });

  it("tables, rules, islands and a type change never splice", () => {
    const table = "| a | b |\n| - | - |\n| 1 | 2 |";
    const { node: t } = projected(table);
    expect(splice(typeAfter(t, "1", "0"), t, table).outcomes).toEqual([
      { kind: "fallback", reason: "not-spliceable:table", construct: "table" },
    ]);
    const { node: p } = projected("para");
    const heading = schema.nodes.heading!.create({ level: 1 }, p.content);
    expect(splice(heading, p, "para")).toMatchObject({ out: "# para", outcomes: [{ kind: "fallback", reason: "type-changed" }] });
  });

  it("the probe's ignored attributes are exactly the write-profile and session bookkeeping ones", () => {
    // #1458: plus a code block's fence bookkeeping (how it is written; the
    // serializer may lengthen a fence), never its info string; #1457: list
    // item numbering, the tail-column floor and item spread.
    expect([...IGNORED_PROBE_ATTRS].sort()).toEqual([
      "mdBlank",
      "mdClose",
      "mdEmptyLine",
      "mdFence",
      "mdIndent",
      "mdItemLoose",
      "mdItemSpread",
      "mdLegacySerialization",
      "mdLineEnding",
      "mdOrdinal",
      "mdSoftWrapBefore",
      "mdTail",
      "mdTailColumn",
    ]);
    // A session-only soft-wrap note on the current node does not stop a splice.
    const source = "first **b** last";
    const { node } = projected(source);
    const current = typeAfter(node, "last", "!");
    const noted = current.type.create({ ...current.attrs, mdSoftWrapBefore: "\n" }, current.content, current.marks);
    expect(splice(noted, node, source)).toMatchObject({ out: "first **b** last!", outcomes: SPLICED });
  });
});

describe("spliceSerializeBlock: verify round 1 regressions", () => {
  it.each([
    ["a blockquote continuation", "> **a**\n> **b**"],
    ["a list item continuation", "- **a**\n  **b**"],
  ])("a changed group after a line-ending one inside %s keeps its line prefix (falls back)", (_what, slice) => {
    const original = forced(slice);
    const current = typeAfter(original, "b", "x");
    const { out, outcomes } = splice(current, original, slice);
    expect(outcomes).toEqual([{ kind: "fallback", reason: "nested-line-break", construct: "paragraph" }]);
    expect(out).toBe(serializeBlockNode(current));
    // Whatever was written, the container prefix of the second line is there.
    expect(out.split("\n")[1]!.startsWith(slice.split("\n")[1]!.slice(0, 2))).toBe(true);
  });

  it.each([
    ["a blockquote after a backslash hard break", "> a\\\n> **b**"],
    ["a blockquote after a two-space hard break", "> a  \n> **b** x"],
    ["a list item after a backslash hard break", "- a\\\n  **b**"],
  ])("text inserted at the start of a continuation line in %s keeps the line prefix (falls back)", (_what, slice) => {
    const original = forced(slice);
    const doc = schema.nodes.doc!.create(null, [original]);
    const state = EditorState.create({ schema, doc });
    let at = -1;
    doc.descendants((node, pos) => {
      if (at < 0 && node.isText && node.marks.length > 0) at = pos;
      return at < 0;
    });
    const current = state.apply(state.tr.insertText("!", at)).doc.child(0);
    const { out, outcomes } = splice(current, original, slice);
    expect(outcomes).toEqual([{ kind: "fallback", reason: "nested-line-break", construct: "paragraph" }]);
    expect(out).toBe(serializeBlockNode(current));
  });

  it("an unpinned block's splice that only the #760 legacy serializer reproduces reloads editable, and PINNED", () => {
    // U2's reload gate refused this splice (an unpinned block was never to be
    // accepted under the legacy profile). With the gate gone the splice
    // stands: its bytes re-project to the edited node, and the projection
    // reads them back editable. But acceptance arm 2 (the #760 legacy
    // serializer reproduces the slice) runs before arm 3, so the reloaded
    // block is pinned to the pre-#760 serializer for its later fallbacks.
    // Content is safe either way; whether arm 3 should win over arm 2 for a
    // block that was not pinned is an open question (#1455). This asserts
    // today's behaviour so a decision flips it visibly.
    const source = 'Ship **b**[**c**](u)[**tail** c](http://e.test "t") now';
    const { node } = projected(source);
    expect(node.attrs[LEGACY_SERIALIZATION_ATTR]).not.toBe(true);
    const current = deleteText(node, "tail");
    const { out, outcomes } = splice(current, node, source);
    expect(outcomes).toEqual(SPLICED);
    expect(out).toBe('Ship **b**[**c**](u)[ c](http://e.test "t") now');
    expect(out).not.toBe(serializeBlockNode(current));
    const back = reloaded(out);
    expect(back.editable).toBe(true);
    expect(equalIgnoring(back.node, current)).toBe(true);
    expect(back.node.attrs[LEGACY_SERIALIZATION_ATTR]).toBe(true);
  });

  it("serializeDocument always writes a dirty aligned block through the splice (#1455)", () => {
    const source = "# T\n\nsome **bold** text\n";
    const parse = parseMarkdownToPm(source, schema);
    const edited = parse.doc.copy(parse.doc.content.replaceChild(1, typeAfter(parse.doc.child(1), "some", "!")));
    const outcomes: SpliceOutcome[] = [];
    const out = serializeDocument(parse, edited, { spliceObserver: (o) => outcomes.push(o) });
    expect(outcomes).toEqual([{ kind: "spliced", construct: "paragraph" }]);
    expect(out).toBe("# T\n\nsome! **bold** text\n");
    // With no observer the same bytes are written.
    expect(serializeDocument(parse, edited)).toBe(out);
  });
});
