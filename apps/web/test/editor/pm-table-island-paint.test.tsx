// @vitest-environment jsdom
//
// #1172 Unit 3, decoration half (spec table-editing-and-row-anchors D6,
// "Decorations"): under suggest capture a table is an island atom, which the
// inline suggestion and focused-anchor walks cannot reach. The island paints
// both cues over its own rendered table, with the Read surface's passes: a
// cell quote strikes inside its cell, a row-line anchor strikes the row's
// changed cells, and the focused thread lights its row. Fixtures are written
// by the daemon's create path, which places the marker after the whole table.
//
// #1172 Unit 4: in Editing the same table is an editable `table` node. Its
// cells are textblocks the walks do reach, and a row-line anchor is painted
// on the row's cells (pm-table-paint.ts). Unit 5 projects it as a node in
// Suggesting too, so the island case now uses a table Edit cannot admit (raw
// HTML in a cell), which stays an island on both surfaces. Every case runs on
// all three. #1456 made an ordinary inline HTML token (`<br>`) an editable
// `htmlInline` atom, in a cell too, so the island's HTML is one whose bytes
// hold an escaped pipe, which no cell can write back (`\|`).

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import { parseMarkers, type Annotation } from "@draftmesh/contracts";
import { computeAddMarker } from "@draftmesh/engine/docs/marker-ops";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { setPmFocusedAnchor } from "../../src/editor/pm/pm-focused-anchor";
import { FOCUSED_ANCHOR_CLASS } from "../../src/editor/pm/focused-anchor-dom";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const STAMP = {
  marker: { author: "Aria", principalId: "01ARIA", principalKind: "agent" as const },
  commitAuthor: { name: "Aria", email: "aria@example.test" },
  usedFallback: false,
};

const TABLE = [
  "# Requirements",
  "",
  "Yes, prose says Yes too.",
  "",
  "| ID | Requirement | Status |",
  "| --- | --- | --- |",
  "| R1 | Export keeps the record | Yes |",
  "| R2 | Guest links expire | No |",
  "| R3 | Tables can be redlined | Yes |",
  "",
  "After.",
  "",
].join("\n");
const R3 = "| R3 | Tables can be redlined | Yes |";
/** The same table with raw HTML holding an escaped pipe in a cell: never admitted as a table node, so an island on every surface. */
const TABLE_ISLAND = TABLE.replace("| R1 | Export keeps the record | Yes |", '| R1 | Export keeps <abbr title="a\\|b">the</abbr> record | Yes |');

type Payload = { op: "replace"; replacement: string } | { op: "delete" } | { op: "insert"; replacement: string };

function suggest(content: string, quote: string, payload: Payload): { content: string; marker: Annotation } {
  const at = content.indexOf(quote);
  const added = computeAddMarker(
    content,
    { type: "suggestion", baseVersionId: "v1", anchor: { quote, spliceByteOffset: at + quote.length }, payload },
    STAMP,
    "specs/r.md"
  );
  if (!added.ok) throw new Error(`computeAddMarker refused the fixture: ${added.code}`);
  const marker = parseMarkers(added.newContent).annotations.find((m) => m.id === added.marker.id);
  if (marker === undefined) throw new Error("the new marker did not parse");
  return { content: added.newContent, marker };
}

interface Surface {
  name: string;
  /** The fixture this surface shows: the plain table, or the one Edit cannot admit. */
  table: string;
  mount(source: string): Promise<{ ref: React.RefObject<PmEditorHandle | null>; container: HTMLElement }>;
  /** The table's body rows, header excluded. */
  bodyRows(container: HTMLElement): HTMLTableRowElement[];
}

function editableRows(container: HTMLElement): HTMLTableRowElement[] {
  const table = container.querySelector<HTMLTableElement>("table[data-dm-table]");
  if (table === null) throw new Error("no editable table");
  return [...table.rows].filter((row) => row.querySelector("td") !== null);
}

const SURFACES: Surface[] = [
  {
    name: "a table island (Suggesting, a table with HTML in a cell)",
    table: TABLE_ISLAND,
    async mount(source) {
      const ref = createRef<PmEditorHandle>();
      const { container } = await act(async () => render(<PmEditor ref={ref} source={source} mode="suggest" />));
      return { ref, container };
    },
    bodyRows(container) {
      const table = container.querySelector<HTMLTableElement>(".pm-island[data-kind='Table'] table");
      if (table === null) throw new Error("no table island");
      return [...table.tBodies[0]!.rows];
    },
  },
  {
    name: "an editable table (Editing)",
    table: TABLE,
    async mount(source) {
      const ref = createRef<PmEditorHandle>();
      const { container } = await act(async () => render(<PmEditor ref={ref} source={source} />));
      return { ref, container };
    },
    bodyRows: editableRows,
  },
  {
    name: "an editable table (Suggesting, #1172 Unit 5)",
    table: TABLE,
    async mount(source) {
      const ref = createRef<PmEditorHandle>();
      const { container } = await act(async () => render(<PmEditor ref={ref} source={source} mode="suggest" />));
      return { ref, container };
    },
    bodyRows: editableRows,
  },
];

describe.each(SURFACES)("$name", ({ table: TABLE, mount, bodyRows: islandRows }) => {
describe("table suggestions paint (#1172)", () => {
  it("a row-line suggestion strikes only that row's changed cell, never the prose 'Yes'", async () => {
    const { content } = suggest(TABLE, R3, { op: "replace", replacement: "| R3 | Tables can be redlined | Partly |" });
    const { container } = await mount(content);

    const rows = islandRows(container);
    expect(rows[2]!.cells[2]!.querySelector("del.dm-suggest-del")?.textContent).toBe("Yes");
    expect(rows[2]!.cells[2]!.querySelector("ins.dm-suggest-ins")?.textContent).toBe("Partly");
    expect(rows[0]!.querySelector("del, ins")).toBeNull();
    // One strike in the whole editor: the prose paragraph's "Yes" is untouched.
    expect(container.querySelectorAll("del.dm-suggest-del")).toHaveLength(1);
  });

  it("a cell quote strikes inside its cell", async () => {
    const { content } = suggest(TABLE, "Guest links expire", { op: "replace", replacement: "Guest links lapse" });
    const { container } = await mount(content);

    const cell = islandRows(container)[1]!.cells[1]!;
    // #1532 item 1: only the changed core is struck; "Guest links " is shared.
    expect(cell.querySelector("del.dm-suggest-del")?.textContent).toBe("expire");
    expect(cell.querySelector("ins.dm-suggest-ins")?.textContent).toBe("lapse");
    expect(cell.textContent).toContain("Guest links ");
    expect(container.querySelectorAll("del.dm-suggest-del")).toHaveLength(1);
  });

  it("an added row (#1172 Unit 6) is drawn as a row of <ins> cells at its index; the bytes are untouched", async () => {
    const R2 = "| R2 | Guest links expire | No |";
    const { content } = suggest(TABLE, R2, { op: "insert", replacement: "\n| R2a | Guest links can be revoked | No |" });
    const { ref, container } = await mount(content);

    const rows = islandRows(container);
    expect(rows.map((r) => r.cells[0]?.textContent)).toEqual(["R1", "R2", "R2a", "R3"]);
    const added = rows[2]!;
    expect(added.classList.contains("dm-suggest-added-row")).toBe(true);
    expect([...added.cells].map((c) => c.querySelector("ins.dm-suggest-ins")?.textContent)).toEqual([
      "R2a",
      "Guest links can be revoked",
      "No",
    ]);
    expect(container.querySelectorAll("tr.dm-suggest-added-row")).toHaveLength(1);
    expect(container.querySelector("del")).toBeNull();
    expect(ref.current?.serialize()).toBe(content);
  });

  it("an added row survives a repaint (the focused thread changing) exactly once", async () => {
    const R2 = "| R2 | Guest links expire | No |";
    const { content, marker } = suggest(TABLE, R2, { op: "insert", replacement: "\n| R2a | Guest links can be revoked | No |" });
    const { ref, container } = await mount(content);
    const editor = ref.current!.editor!;

    await act(async () => setPmFocusedAnchor(editor, marker, content));
    await act(async () => setPmFocusedAnchor(editor, null, content));
    expect(container.querySelectorAll("tr.dm-suggest-added-row")).toHaveLength(1);
    expect(islandRows(container).map((r) => r.cells[0]?.textContent)).toEqual(["R1", "R2", "R2a", "R3"]);
  });

  it("the table's bytes are untouched: the document serializes back unchanged", async () => {
    const { content } = suggest(TABLE, R3, { op: "replace", replacement: "| R3 | Tables can be redlined | Partly |" });
    const { ref } = await mount(content);
    expect(ref.current?.serialize()).toBe(content);
  });
});

describe("the focused thread lights in the table (#1172)", () => {
  it("a row-anchored thread lights its row, and clears on null", async () => {
    const { content, marker } = suggest(TABLE, R3, { op: "replace", replacement: "| R3 | Tables can be redlined | Partly |" });
    const { ref, container } = await mount(content);
    const editor = ref.current!.editor!;

    await act(async () => setPmFocusedAnchor(editor, marker, content));
    const lit = [...container.querySelectorAll(`.${FOCUSED_ANCHOR_CLASS}`)];
    expect(lit.map((el) => el.textContent)).toEqual(["R3", "Tables can be redlined", "Yes"]);
    for (const el of lit) expect(el.closest("tr")).toBe(islandRows(container)[2]);
    // The strike is repainted with it, not lost.
    expect(islandRows(container)[2]!.cells[2]!.querySelector("ins.dm-suggest-ins")?.textContent).toBe("Partly");

    await act(async () => setPmFocusedAnchor(editor, null, content));
    expect(container.querySelector(`.${FOCUSED_ANCHOR_CLASS}`)).toBeNull();
    expect(islandRows(container)[2]!.cells[2]!.querySelector("del.dm-suggest-del")?.textContent).toBe("Yes");
  });

  it("a cell-anchored thread lights just its cell text", async () => {
    const { content, marker } = suggest(TABLE, "Guest links expire", { op: "replace", replacement: "Guest links lapse" });
    const { ref, container } = await mount(content);

    await act(async () => setPmFocusedAnchor(ref.current!.editor!, marker, content));
    const lit = [...container.querySelectorAll(`.${FOCUSED_ANCHOR_CLASS}`)];
    expect(lit.map((el) => el.textContent).join("")).toBe("Guest links expire");
    expect(lit[0]?.closest("td")).toBe(islandRows(container)[1]!.cells[1]);
  });
});
});
