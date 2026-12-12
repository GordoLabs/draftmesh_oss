// @vitest-environment jsdom
//
// The focused thread's anchor painted into rendered DOM (epic #406 Phase 2):
// the half of the old CodeMirror focused-anchor module that survived #1460 U4
// (editor/pm/focused-anchor-dom.ts), used by the ProseMirror island painter.
// Its invariant is that the rendered text comes out BYTE-IDENTICAL (splitText
// + reparent only) — selection→anchor resolution reads that text back.

import { describe, expect, it, afterEach } from "vitest";
import {
  FOCUSED_ANCHOR_CLASS,
  paintFocusedAnchorInDom,
  unpaintFocusedAnchor,
} from "../../src/editor/pm/focused-anchor-dom";
import { renderBlockHtml } from "../../src/editor/block-render";

afterEach(() => {
  document.body.innerHTML = "";
});

const ANCHOR = "the file on disk is truth";
const DOC = `DraftMesh holds that ${ANCHOR}, and portability follows.\n`;
const AT = DOC.indexOf(ANCHOR) + ANCHOR.length;

describe("focused-anchor-dom: the rendered pass", () => {
  /** Rendered markup shaped like an island body's: absolute `data-sourcepos` offsets. */
  function renderScope(start: number, end: number, html: string): HTMLElement {
    const root = document.createElement("div");
    root.className = "pm-island";
    root.innerHTML = `<p data-sourcepos="1:1:${start}-1:1:${end}">${html}</p>`;
    document.body.appendChild(root);
    return root;
  }

  it("wraps the anchored words and leaves the block's text byte-identical", () => {
    const source = DOC;
    const root = renderScope(0, source.length, "DraftMesh holds that the file on disk is truth, and portability follows.");
    const before = root.textContent;

    const marks = paintFocusedAnchorInDom(root, source, { from: source.indexOf(ANCHOR), to: AT }, "c-1");

    expect(marks.length).toBe(1);
    expect(marks[0]!.textContent).toBe(ANCHOR);
    expect(marks[0]!.classList.contains(FOCUSED_ANCHOR_CLASS)).toBe(true);
    expect(root.textContent).toBe(before);
  });

  it("picks the occurrence the marker sits on, not the first one in the block", () => {
    const anchor = "the merge path";
    const source = `We rewrote ${anchor} once, and nobody has touched ${anchor} since.\n`;
    const second = source.lastIndexOf(anchor);
    const root = renderScope(0, source.length, source.trimEnd());

    const marks = paintFocusedAnchorInDom(root, source, { from: second, to: second + anchor.length }, "c-1");

    expect(marks.length).toBe(1);
    // The lit run must be the SECOND occurrence: everything before it in the
    // block's text is the lead-in plus the first occurrence.
    const lit = marks[0]!;
    const rendered = root.textContent ?? "";
    expect(rendered.indexOf(lit.textContent ?? "")).toBeLessThan(second);
    const range = document.createRange();
    range.setStart(root, 0);
    range.setEndBefore(lit);
    expect(range.toString().includes(anchor)).toBe(true);
  });

  it("falls back to the projected form when the raw anchor carries inline markdown", () => {
    const anchor = "**never** a sidecar";
    const source = `Markers are ${anchor} store.\n`;
    // The renderer emits <strong>, so the RAW quote is not in the rendered text.
    const root = renderScope(0, source.length, "Markers are <strong>never</strong> a sidecar store.");

    const marks = paintFocusedAnchorInDom(
      root,
      source,
      { from: source.indexOf(anchor), to: source.indexOf(anchor) + anchor.length },
      "c-1"
    );

    expect(marks.length).toBeGreaterThan(0);
    expect(marks.map((m) => m.textContent).join("")).toBe("never a sidecar");
  });

  it("places nothing when no rendered block contains the range", () => {
    const source = DOC;
    const root = renderScope(900, 999, "A different block entirely.");
    expect(paintFocusedAnchorInDom(root, source, { from: 0, to: 5 }, "c-1")).toEqual([]);
    expect(root.querySelector(`.${FOCUSED_ANCHOR_CLASS}`)).toBeNull();
  });

  it("unpaint restores the original DOM, text nodes re-joined", () => {
    const source = DOC;
    const root = renderScope(0, source.length, "DraftMesh holds that the file on disk is truth, and portability follows.");
    const paragraph = root.querySelector("p")!;
    const before = paragraph.textContent;
    const childCountBefore = paragraph.childNodes.length;

    const marks = paintFocusedAnchorInDom(root, source, { from: source.indexOf(ANCHOR), to: AT }, "c-1");
    expect(marks.length).toBe(1);

    unpaintFocusedAnchor(marks);

    expect(paragraph.textContent).toBe(before);
    expect(paragraph.querySelector(`.${FOCUSED_ANCHOR_CLASS}`)).toBeNull();
    expect(paragraph.childNodes.length).toBe(childCountBefore);
  });
});

describe("focused-anchor-dom: table row-line anchors (#1172)", () => {
  const TABLE = "| ID | Status |\n| --- | --- |\n| R1 | Yes |\n| R3 | Yes |\n";
  const ROW = "| R3 | Yes |";

  function renderTable(source: string): HTMLElement {
    const root = document.createElement("div");
    root.className = "pm-island";
    root.innerHTML = renderBlockHtml(source, 0);
    document.body.appendChild(root);
    return root;
  }

  it("lights the text of the anchored row, and only that row, byte-identical", () => {
    const root = renderTable(TABLE);
    const before = root.textContent;
    const from = TABLE.indexOf(ROW);
    const marks = paintFocusedAnchorInDom(root, TABLE, { from, to: from + ROW.length }, "c-row");
    expect(marks.map((m) => m.textContent)).toEqual(["R3", "Yes"]);
    for (const m of marks) expect(m.closest("tr")).toBe(root.querySelector("table")!.tBodies[0]!.rows[1]);
    expect(root.textContent).toBe(before);
  });

  it("lights every row a run of row lines covers", () => {
    const root = renderTable(TABLE);
    const from = TABLE.indexOf("| R1 ");
    const to = TABLE.indexOf(ROW) + ROW.length;
    const marks = paintFocusedAnchorInDom(root, TABLE, { from, to }, "c-rows");
    expect(marks.map((m) => m.textContent)).toEqual(["R1", "Yes", "R3", "Yes"]);
  });

  it("outside a table, a pipe quote the rendered text lacks still lights nothing", () => {
    const source = "Use a | b here.\n";
    const root = document.createElement("div");
    root.innerHTML = `<p data-sourcepos="1:1:0-1:16:16">Rendered differently.</p>`;
    document.body.appendChild(root);
    expect(paintFocusedAnchorInDom(root, source, { from: 0, to: 9 }, "c-1")).toEqual([]);
  });
});
