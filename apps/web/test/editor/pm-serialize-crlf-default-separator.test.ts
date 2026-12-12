// #1532 item 4: in a CRLF document, a read-only block's recorded range ends on
// its last line's "\r". The default separator (used when the recorded gap no
// longer documents the boundary: the block between two was deleted, a new block
// was inserted, frontmatter is followed by something else) must complete that
// line ending and write the document's own line endings, never a lone "\n"
// (mixed endings) or "\r\r\n".
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";

const schema = buildPmSchema();

function expectCrlfOnly(saved: string): void {
  // Every "\n" is preceded by exactly one "\r", and no "\r" stands alone.
  expect(saved).not.toMatch(/(^|[^\r])\n/);
  expect(saved).not.toMatch(/\r\r/);
  expect(saved).not.toMatch(/\r(?!\n)/);
}

function deleteChild(doc: PMNode, index: number): PMNode {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return EditorState.create({ doc }).tr.delete(pos, pos + doc.child(index).nodeSize).doc;
}

function insertParagraphAt(doc: PMNode, index: number, text: string): PMNode {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return EditorState.create({ doc }).tr.insert(pos, schema.nodes.paragraph!.create(null, schema.text(text))).doc;
}

describe("CRLF default separator after a block whose range ends on its CR (#1532 item 4)", () => {
  it.each([
    ["blockquotes", "> q\r\n\r\nA\r\n\r\n> r\r\n", "> q\r\n\r\n> r\r\n"],
    ["heading then paragraph", "# H\r\n\r\nA\r\n\r\nB\r\n", "# H\r\n\r\nB\r\n"],
    ["indented code then paragraph", "    code\r\n\r\nA\r\n\r\nB\r\n", "    code\r\n\r\nB\r\n"],
  ])("deleting the middle block keeps CRLF (%s)", (_name, source, expected) => {
    const parse = parseMarkdownToPm(source, schema);
    const saved = serializeDocument(parse, deleteChild(parse.doc, 1));
    expect(saved).toBe(expected);
    expectCrlfOnly(saved);
  });

  it("a new paragraph inserted after a read-only block is separated with CRLF", () => {
    const parse = parseMarkdownToPm("> q\r\n\r\nA\r\n", schema);
    const saved = serializeDocument(parse, insertParagraphAt(parse.doc, 1, "New"));
    expect(saved).toBe("> q\r\n\r\nNew\r\n\r\nA\r\n");
    expectCrlfOnly(saved);
  });

  it("frontmatter followed by a block other than its own successor keeps CRLF", () => {
    const parse = parseMarkdownToPm("---\r\na: 1\r\n---\r\n\r\nA\r\n\r\nB\r\n", schema);
    const saved = serializeDocument(parse, deleteChild(parse.doc, 1));
    expect(saved).toBe("---\r\na: 1\r\n---\r\n\r\nB\r\n");
    expectCrlfOnly(saved);
  });

  it("an LF document still uses LF separators", () => {
    const parse = parseMarkdownToPm("> q\n\nA\n\n> r\n", schema);
    expect(serializeDocument(parse, deleteChild(parse.doc, 1))).toBe("> q\n\n> r\n");
  });
});
