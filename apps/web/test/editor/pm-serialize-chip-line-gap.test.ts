// #1508: a marker comment on its own line between two lines is its own block
// (an html block, which may interrupt a paragraph and ends on its own line),
// shown as a paragraph of chips. Text typed beside the chip keeps it a
// paragraph in the editor, but its bytes now open with text, so they read as
// a paragraph line: written at the single-newline gaps the source recorded
// around the html block, they joined the lines on either side into one
// paragraph. The saved bytes keep the blocks apart, and the marker bytes are
// the source's own.
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";

const schema = buildPmSchema();

const MARKER = '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"note"}} -->';

const reloadTypes = (out: string): string[] => parseBlockMdast(out).children.map((c) => c.type);

/** Offset of top-level child `index` in `doc`. */
const offsetOf = (doc: PMNode, index: number): number => {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
};

/** Type `text` at the start (or end) of top-level child `index`'s content, and save. */
function typeIn(source: string, index: number, text: string, at: "start" | "end" = "start"): string {
  const parse = parseMarkdownToPm(source, schema);
  const state = EditorState.create({ schema, doc: parse.doc });
  const from = offsetOf(parse.doc, index);
  const pos = at === "start" ? from + 1 : from + parse.doc.child(index).nodeSize - 1;
  return serializeDocument(parse, state.tr.insertText(text, pos).doc);
}

describe("serializeDocument: text typed beside a chip on its own line (#1508)", () => {
  it("the source projects the chip line as its own paragraph of one chip", () => {
    const parse = parseMarkdownToPm(`Para\n${MARKER}\nMore\n`, schema);
    expect(parse.doc.childCount).toBe(3);
    expect(parse.doc.child(1).type.name).toBe("paragraph");
    expect(parse.doc.child(1).firstChild?.type.name).toBe("markerChip");
  });

  it("text typed before the chip does not join the lines around it into one paragraph", () => {
    const out = typeIn(`Para\n${MARKER}\nMore\n`, 1, "X ");
    expect(out).toBe(`Para\n\nX ${MARKER}\n\nMore\n`);
    expect(reloadTypes(out)).toEqual(["paragraph", "paragraph", "paragraph"]);
  });

  it("keeps the marker bytes exactly as the source wrote them", () => {
    const out = typeIn(`Para\n${MARKER}\nMore\n`, 1, "X ");
    expect(out.split(MARKER).length).toBe(2);
  });

  it("the same at the start of the document, before a paragraph line", () => {
    const out = typeIn(`${MARKER}\nMore\n`, 0, "X ");
    expect(reloadTypes(out)).toEqual(["paragraph", "paragraph"]);
    expect(out).toContain(MARKER);
  });

  it("the same after a heading, before a paragraph line", () => {
    const out = typeIn(`# H\n${MARKER}\nMore\n`, 1, "X ");
    expect(reloadTypes(out)).toEqual(["heading", "paragraph", "paragraph"]);
  });

  it("text typed after the chip keeps the html block its own line, at the recorded gaps", () => {
    // The line still opens with the comment, so it is still an html block,
    // which ends on its own line: the source's gaps are still true of it.
    const out = typeIn(`Para\n${MARKER}\nMore\n`, 1, " Y", "end");
    expect(out).toBe(`Para\n${MARKER} Y\nMore\n`);
    expect(reloadTypes(out)).toEqual(["paragraph", "html", "paragraph"]);
  });

  it("an edit to the paragraph above keeps the recorded gaps", () => {
    const out = typeIn(`Para\n${MARKER}\nMore\n`, 0, "My ");
    expect(out).toBe(`My Para\n${MARKER}\nMore\n`);
  });

  it("an untouched document round-trips byte-identical", () => {
    const source = `Para\n${MARKER}\nMore\n`;
    const parse = parseMarkdownToPm(source, schema);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  });
});
