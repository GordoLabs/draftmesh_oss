// #1467: a recorded single-newline gap is reused only when the blocks on both
// sides of it kept their original node type. A retyped block next to a
// single-newline gap otherwise saved bytes that reload as one block.
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";

const schema = buildPmSchema();

const reloadTypes = (out: string): string[] => parseBlockMdast(out).children.map((c) => c.type);

const bulletOf = (text: string): PMNode =>
  schema.nodes["bulletList"]!.create(
    null,
    schema.nodes["listItem"]!.create(null, schema.nodes["paragraph"]!.create(null, schema.text(text)))
  );

/** Offset of top-level child `index` in `doc`. */
const offsetOf = (doc: PMNode, index: number): number => {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
};

describe("serializeDocument: a retyped block does not reuse a single-newline gap (#1467)", () => {
  it("a heading turned into a paragraph before the next paragraph stays two paragraphs", () => {
    const source = "# Notes\nSee above.\n";
    const parse = parseMarkdownToPm(source, schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const tr = state.tr.setNodeMarkup(0, schema.nodes["paragraph"]!);
    const out = serializeDocument(parse, tr.doc);
    expect(out).toBe("Notes\n\nSee above.\n");
    expect(reloadTypes(out)).toEqual(["paragraph", "paragraph"]);
  });

  it("a heading turned into a paragraph after a paragraph stays two paragraphs (the current side of the gap)", () => {
    const source = "Para\n# H\n";
    const parse = parseMarkdownToPm(source, schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const tr = state.tr.setNodeMarkup(offsetOf(parse.doc, 1), schema.nodes["paragraph"]!);
    const out = serializeDocument(parse, tr.doc);
    expect(reloadTypes(out)).toEqual(["paragraph", "paragraph"]);
  });

  // The 2026-11-10 team round's fold: a block retyped as a bullet list ahead
  // of a paragraph the source put on the very next line. Reusing that "\n"
  // makes the paragraph a lazy continuation of the list's last item.
  it("a heading retyped as a bullet list does not absorb the next paragraph as a lazy continuation", () => {
    const source = "# Notes\nSee above.\n";
    const parse = parseMarkdownToPm(source, schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const tr = state.tr.replaceWith(0, parse.doc.child(0).nodeSize, bulletOf("Notes"));
    const out = serializeDocument(parse, tr.doc);
    expect(reloadTypes(out)).toEqual(["list", "paragraph"]);
  });

  it("the same fold in the middle of a document after a list", () => {
    const source = "- a\n- b\n# H\nPara\n";
    const parse = parseMarkdownToPm(source, schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const from = offsetOf(parse.doc, 1);
    const tr = state.tr.replaceWith(from, from + parse.doc.child(1).nodeSize, bulletOf("H"));
    const out = serializeDocument(parse, tr.doc);
    expect(reloadTypes(out).at(-1)).toBe("paragraph");
    expect(out.endsWith("\n\nPara\n")).toBe(true);
  });

  it("a dirty block that kept its type keeps its single-newline gap byte for byte", () => {
    const source = "* a\n- b\n";
    const parse = parseMarkdownToPm(source, schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const tr = state.tr.insertText("Z", 3);
    const out = serializeDocument(parse, tr.doc);
    expect(out).toBe("* Za\n- b\n");
    expect(reloadTypes(out)).toEqual(["list", "list"]);
  });

  it("an edited heading keeps its single-newline gap to the paragraph after it", () => {
    const source = "# Notes\nSee above.\n";
    const parse = parseMarkdownToPm(source, schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const tr = state.tr.insertText("My ", 1);
    expect(serializeDocument(parse, tr.doc)).toBe("# My Notes\nSee above.\n");
  });

  it("an untouched document round-trips byte-identical", () => {
    const source = "# Notes\nSee above.\n- a\n- b\n# H\nPara\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  });
});
