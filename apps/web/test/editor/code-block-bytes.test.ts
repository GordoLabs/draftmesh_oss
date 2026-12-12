// #1458 (U3.3 editable code blocks), byte fidelity: the regressions an
// adversarial verify of the build found (a code block judged against the
// document, not only its slice; joins into code; alignment of equal
// neighbours). Each case was red on the build and is an island or correct on
// main.
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { joinBackward, joinForward } from "@tiptap/pm/commands";
import { parseMarkers } from "@draftmesh/contracts/markers/parse";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { codeBlockJoinGuard } from "../../src/editor/pm/pm-code-block";
import { ISLAND_GUARD_BYPASS } from "../../src/editor/pm/pm-islands";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { compareTopLevel } from "./roundtrip-helpers";

const schema = buildPmSchema();

function posOf(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

function setText(parse: ParseResult, index: number, text: string): PMNode {
  const node = parse.doc.child(index);
  const from = posOf(parse.doc, index) + 1;
  const state = EditorState.create({ schema, doc: parse.doc });
  const tr =
    text === ""
      ? state.tr.delete(from, from + node.content.size)
      : state.tr.replaceWith(from, from + node.content.size, schema.text(text));
  return tr.doc;
}

describe("U3.3 code blocks: byte fidelity (#1458 verify)", () => {
  // Lezer reads the BOM as text (a Paragraph), so the CLOSING fence opens a
  // FencedCode block running to the end of the document; micromark strips the
  // BOM and reads one closed code block plus a paragraph. md-to-pm.ts judges
  // the Lezer slice by its own slice-level parse (one `code`) and makes it an
  // editable codeBlock holding "\nAfter paragraph."; the span builder, over
  // the whole document's mdast, islands it. On main FencedCode was not an
  // EDITABLE_KIND, so both sides were islands.
  it("BOM + leading fence: the closing fence and the paragraph after it never project as an editable code block", () => {
    const source = "﻿```js\na\n```\n\nAfter paragraph.\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(parseBlockMdast(source).children.map((c) => c.type)).toEqual(["code", "paragraph"]);
    // No editable code block may hold text the document reads as a paragraph.
    const codeTexts: string[] = [];
    parse.doc.forEach((child) => {
      if (child.type.name === "codeBlock") codeTexts.push(child.textContent);
    });
    expect(codeTexts.filter((t) => t.includes("After paragraph."))).toEqual([]);
    // And the two projections must agree block for block.
    const built = buildPmWithSpans(source, schema);
    expect(compareTopLevel(parse.doc, built.doc).disagreements).toEqual([]);
  });

  // The whole-document marker scan pairs the paragraph's `<!-- @draftmesh{`
  // with the `-->` in the indented code block (JSON whitespace spans the
  // blank line), so the host reads one marker. convertCodeBlock scans only the
  // code slice, sees no envelope, and makes the block editable: typing in the
  // code rewrites bytes inside the marker envelope and the marker is lost.
  it("an indented code block holding the tail of a document-level envelope stays an island, so no edit can destroy the marker", () => {
    const source =
      'Para <!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":\n\n    {"text":"note"}} -->\n';
    expect(parseMarkers(source).annotations).toHaveLength(1);
    const parse = parseMarkdownToPm(source, schema);
    const index = parse.blocks.findIndex((b) => b.kind === "CodeBlock");
    expect(index).toBe(1);
    const node = parse.doc.child(index);
    if (node.type.name !== "codeBlock") return; // an island cannot be edited: the expected behaviour
    const out = serializeDocument(parse, setText(parse, index, "Z" + node.textContent));
    expect(parseMarkers(out).annotations).toHaveLength(1);
  });

  // Backspace at the start of a paragraph after a code block (PM joinBackward,
  // the editor's Backspace chain), and Delete at the end of the code block
  // (joinForward), would merge the paragraph into the code: its marker chip
  // cannot live in code and was dropped, then re-emitted at the END of the
  // document by serializeDocument's lost-chip net. The code block's join guard
  // refuses such a join; a paragraph of plain text still joins.
  const M = '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"note"}} -->';
  const withChip = "```\nabc\n```\n\nAfter " + M + " end.\n\nLast paragraph.\n";
  function stateAt(source: string, pos: (doc: PMNode) => number) {
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.doc.child(0).type.name).toBe("codeBlock");
    expect(parse.doc.child(1).type.name).toBe("paragraph");
    const state = EditorState.create({ schema, doc: parse.doc, plugins: [codeBlockJoinGuard(ISLAND_GUARD_BYPASS)] });
    return { parse, state: state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos(state.doc)))) };
  }
  for (const [name, command, pos] of [
    ["Backspace at the paragraph start", joinBackward, (doc: PMNode) => posOf(doc, 1) + 1],
    ["Delete at the code block end", joinForward, (doc: PMNode) => posOf(doc, 1) - 1],
  ] as const) {
    it(`${name} after code leaves a paragraph holding a marker chip where it is`, () => {
      const { parse, state } = stateAt(withChip, pos);
      let next = state;
      command(state, (tr) => (next = state.apply(tr)));
      const out = serializeDocument(parse, next.doc);
      expect(parseMarkers(out).annotations).toHaveLength(1);
      expect(out.indexOf(M)).toBeLessThan(out.indexOf("Last paragraph."));
      expect(out).toBe(withChip);
    });
  }
  it("Backspace at the start of a plain paragraph after code still joins it into the code", () => {
    const { parse, state } = stateAt("```\nabc\n```\n\nplain\n", (doc) => posOf(doc, 1) + 1);
    let next = state;
    expect(joinBackward(state, (tr) => (next = state.apply(tr)))).toBe(true);
    expect(next.doc.childCount).toBe(1);
    expect(serializeDocument(parse, next.doc)).toBe("```\nabcplain\n```\n");
  });

  // An edit that makes a code block equal to its identical neighbour shifts
  // the LCS alignment; the recorded gaps after the edited block are replaced
  // by "\n\n" (in a CRLF document, a mixed ending), though nothing there changed.
  it("clearing a code block next to an identical empty one keeps the gaps after it", () => {
    for (const le of ["\n", "\r\n"]) {
      const source = ["```", "x", "```", "```", "```", "> q", ""].join(le);
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.doc.child(0).type.name).toBe("codeBlock");
      const out = serializeDocument(parse, setText(parse, 0, ""));
      // Only the cleared line goes; every gap and line ending stays.
      expect(out).toBe(source.replace("x" + le, ""));
    }
  });
});
