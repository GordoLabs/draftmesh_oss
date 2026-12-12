// @vitest-environment jsdom
//
// Regression coverage: an opaqueBlock demoted because a `@draftmesh` marker
// comment is glued directly to following prose (no blank line — e.g.
// `<!-- @draftmesh{...} -->trailing`) must never show the marker's raw
// envelope bytes in its DISPLAYED text, even though the block correctly stays
// opaque and its stored `rawText` (and serialized output) stays byte-exact.
//
// The live PM surface renders islands through pm-editor.tsx's
// OpaqueBlockWithView (pm-islands.ts's buildIslandContent), NOT through
// pm-schema.ts's plain OpaqueBlock.renderHTML — mountEditor below exercises
// that real path, mirroring read-only-islands.test.tsx's conventions.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Polyfill the minimum needed to mount
// (same polyfills as read-only-islands.test.tsx / marker-chip-pm-node.test.tsx).
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: function* () {},
  }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

// Real `@draftmesh` envelope shape, copied verbatim from
// pm-suggest-strip.test.ts's fixture (same canonical envelope used across
// the marker-chip and suggest-capture test suites).
const MARKER =
  '<!--@draftmesh{"type":"comment","id":"c-1","author":"maya","payload":{"text":"note"}}-->';

// Glued shape: a marker comment sits at the very start of its own top-level
// block, directly abutted to trailing prose with no blank line in between
// (`<!-- @draftmesh{...} -->QA-27-pending...`). Lezer's block-kind scan
// (computeBlocks, block-model.ts) classifies a block starting with an HTML
// comment as its own "CommentBlock" kind rather than folding it into
// "Paragraph" — CommentBlock isn't in EDITABLE_KINDS, and md-to-pm.ts's
// tryStandaloneMarkerBlock bails (mixed content: an `html` node PLUS
// trailing text, not exclusively marker(s)) so the block falls through to
// opaque(block.kind), carrying this exact source verbatim as `rawText`.
const GLUED_SOURCE = `Intro paragraph.\n\n${MARKER}QA-27-pending and shipping soon.\n`;

async function mountEditor(source: string): Promise<{ ref: React.RefObject<PmEditorHandle | null>; container: HTMLElement }> {
  const ref = createRef<PmEditorHandle>();
  const { container } = await act(async () => render(<PmEditor ref={ref} source={source} />));
  return { ref, container };
}

describe("opaque island display: glued @draftmesh marker comments", () => {
  it("parses the glued block to a single opaqueBlock with byte-exact rawText (pins the repro shape)", () => {
    const schema = buildPmSchema();
    const result = parseMarkdownToPm(GLUED_SOURCE, schema);

    expect(result.blocks).toHaveLength(2);
    expect(result.blocks[0]!.kind).toBe("Paragraph");
    expect(result.blocks[0]!.editable).toBe(true);
    expect(result.blocks[1]!.editable).toBe(false);
    expect(result.blocks[1]!.kind).toBe("CommentBlock");

    const node = result.doc.child(1);
    expect(node.type.name).toBe("opaqueBlock");
    const expectedSlice = GLUED_SOURCE.slice(result.blocks[1]!.from, result.blocks[1]!.to);
    expect(node.attrs["rawText"]).toBe(expectedSlice);
    expect(expectedSlice).toContain("@draftmesh");
  });

  it("the mounted PM surface displays the prose but never the raw marker comment bytes", async () => {
    const { container } = await mountEditor(GLUED_SOURCE);

    const islands = container.querySelectorAll(".pm-island");
    expect(islands.length).toBe(1);
    const island = islands[0]!;

    const displayed = island.textContent ?? "";
    expect(displayed).not.toContain("<!-- @draftmesh");
    expect(displayed).not.toContain("<!--@draftmesh");
    expect(displayed).not.toContain("@draftmesh");
    expect(displayed).toContain("QA-27-pending and shipping soon.");
  });

  it("round-trip integrity: the parsed doc serializes back to the EXACT original source bytes", () => {
    const schema = buildPmSchema();
    const result = parseMarkdownToPm(GLUED_SOURCE, schema);
    const node = result.doc.child(1);
    const expectedSlice = GLUED_SOURCE.slice(result.blocks[1]!.from, result.blocks[1]!.to);

    expect(serializeBlockNode(node)).toBe(expectedSlice);
    // The attr backing serialization/round-trip must also still carry the
    // marker bytes verbatim — only the DOM display is stripped.
    expect(node.attrs["rawText"]).toContain("@draftmesh");
  });

  it("a non-marker island (a table) still displays its raw source unchanged — no over-stripping", async () => {
    // An entity the serializer does not write keeps the table an island
    // (#1172 Unit 4; raw HTML in a cell is editable since #1456).
    const tableSource = "| A | B |\n| - | - |\n| 1 | 2&copy;3 |\n";
    const { container } = await mountEditor(tableSource);

    const island = container.querySelector('.pm-island[data-kind="Table"]');
    expect(island).not.toBeNull();
    // Table islands render via the markdown-renderable branch (an actual
    // <table>), so assert the underlying data survives, not raw-text equality.
    expect(island!.querySelector("table")).not.toBeNull();
    expect(island!.textContent).toContain("1");
    expect(island!.textContent).toContain("2");
  });

  it("a non-marker HTML-comment island still displays its raw source unchanged (no over-stripping)", async () => {
    // #1456: an INLINE plain comment is an editable `htmlInline` atom now, so
    // the island here is a comment on its own line (an HTML block).
    const plainCommentSource = "<!-- just a plain human note -->\n\nHello world.\n";
    const { container } = await mountEditor(plainCommentSource);

    const island = container.querySelector(".pm-island");
    expect(island).not.toBeNull();
    expect(island!.textContent).toContain("<!-- just a plain human note -->");
  });
});
