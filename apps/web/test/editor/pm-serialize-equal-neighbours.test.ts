// #1458 verify round 2: clearing a code block next to a run of equal neighbours keeps every recorded gap and line ending (the alignment slides whole runs).
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";

const schema = buildPmSchema();
function posOf(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}
function clear(parse: ParseResult, index: number): PMNode {
  const node = parse.doc.child(index);
  const from = posOf(parse.doc, index) + 1;
  return EditorState.create({ schema, doc: parse.doc }).tr.delete(from, from + node.content.size).doc;
}

describe("alignBlocks slide with a RUN of equal neighbours (#1458 finding h, three blocks)", () => {
  for (const le of ["\n", "\r\n"]) {
    it(`clearing a code block next to TWO identical empty ones keeps every gap (${JSON.stringify(le)})`, () => {
      // Same shape as code-block-bytes.test.ts's two-block case, with one more empty block.
      const source = ["```", "x", "```", "```", "```", "```", "```", "> q", ""].join(le);
      const parse = parseMarkdownToPm(source, schema);
      expect([0, 1, 2].map((i) => parse.doc.child(i).type.name)).toEqual(["codeBlock", "codeBlock", "codeBlock"]);
      const out = serializeDocument(parse, clear(parse, 0));
      expect(out).toBe(source.replace("x" + le, ""));
    });
  }
});
