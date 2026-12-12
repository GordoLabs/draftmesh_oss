// #1458 verify round 2: the alignment slide never pairs a current with an original of another node type, so a recorded single-newline gap is not reused across a changed boundary.
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";

const schema = buildPmSchema();

// A block followed by a paragraph on the very next line (a closing fence or an
// ATX heading needs no blank line after it). In one editing session the user
// deletes that block and duplicates the paragraph (copy, paste below itself).
describe("alignBlocks slide pairs a duplicated paragraph with a deleted block's original", () => {
  for (const source of ["```js\nx\n```\nSee above.\n", "# Notes\nSee above.\n"]) {
    it(`two paragraphs stay two paragraphs: ${JSON.stringify(source)}`, () => {
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.doc.child(1).type.name).toBe("paragraph");
      const state = EditorState.create({ schema, doc: parse.doc });
      const first = parse.doc.child(0);
      const para = parse.doc.child(1);
      // Delete the first block, then paste a copy of the paragraph after it.
      let tr = state.tr.delete(0, first.nodeSize);
      tr = tr.insert(tr.doc.content.size, para.copy(para.content));
      expect(tr.doc.childCount).toBe(2);
      const out = serializeDocument(parse, tr.doc);
      const types = parseBlockMdast(out).children.map((c) => c.type);
      expect(types).toEqual(["paragraph", "paragraph"]);
    });
  }
});
