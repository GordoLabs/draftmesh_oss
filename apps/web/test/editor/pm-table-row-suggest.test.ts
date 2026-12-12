// @vitest-environment jsdom
//
// #1172 Unit 6 (spec table-editing-and-row-anchors D9, invariant 13 Suggest
// half): "insert row below" and "delete row" as suggestions. The anchor is
// the row line (insert after it) or EOL + the row line (delete it), unique in
// the table (D3/D4); Accept, applied here the way the daemon applies it,
// yields the table with exactly one line added or removed.
import { describe, expect, it } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";

import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import {
  TABLE_AMBIGUOUS_ROW_REASON,
  TABLE_CELL_CANNOT_WRITE_REASON,
  TABLE_CELL_ONE_LINE,
  TABLE_HEADER_ROW_REASON,
  TABLE_ROW_HAS_MARKER_REASON,
} from "../../src/editor/pm/pm-table-cell-text";
import {
  tableRowSourceSpan,
  tableRowSuggestTarget,
  type TableRowSourceSpan,
  type TableRowSuggestTarget,
} from "../../src/editor/pm/pm-table-row-suggest";
import { tableBlocksIn } from "../../src/editor/pm/pm-table-paint";
import { tableRowAtSelection, type TableRowInfo } from "../../src/editor/pm/pm-table-view";

const schema = buildPmSchema();

const ROWS = ["| Name  | Answer |", "| ----- | ------ |", "| Raj   | Yes    |", "| Kenji | Maybe  |", "| Ana   | No     |"];
const docOf = (eol: string, rows: string[] = ROWS): string => ["# Poll", "", ...rows, "", "Tail."].join(eol) + eol;

/** The info for row `rowIndex` of the `nth` table node, as the row menu would hand it. */
function infoFor(doc: PMNode, nth: number, rowIndex: number): TableRowInfo {
  let seen = 0;
  let tablePos = -1;
  doc.forEach((node, offset) => {
    if (node.type.name === "table" && seen++ === nth) tablePos = offset;
  });
  expect(tablePos).toBeGreaterThanOrEqual(0);
  const table = doc.nodeAt(tablePos)!;
  let rowPos = tablePos + 1;
  for (let r = 0; r < rowIndex; r++) rowPos += table.child(r).nodeSize;
  return {
    tablePos,
    rowPos,
    rowIndex,
    bodyRows: table.childCount - 1,
    firstCellText: table.child(rowIndex).firstChild?.textContent.trim() ?? "",
    deletable: rowIndex > 0,
  };
}

function spanFor(source: string, nth: number, rowIndex: number): TableRowSourceSpan {
  const doc = parseMarkdownToPm(source, schema).doc;
  const span = tableRowSourceSpan(doc, source, infoFor(doc, nth, rowIndex));
  if (span === null) throw new Error("no span");
  return span;
}

/** Accept, the way the daemon applies it (marker-ops.ts computeDecideSuggestion). */
function accept(source: string, target: TableRowSuggestTarget, cells?: string[]): string {
  if (!target.ok) throw new Error(target.reason);
  const { quote, spliceByteOffset: at } = target.anchor;
  expect(source.slice(at, at + quote.length)).toBe(quote);
  if (target.kind === "delete") return source.slice(0, at) + source.slice(at + quote.length);
  const payload = target.toPayload(cells ?? []);
  if (payload === null || "refused" in payload) throw new Error(`no payload: ${JSON.stringify(payload)}`);
  return source.slice(0, at + quote.length) + payload.replacement + source.slice(at + quote.length);
}

/** The body row count of the one table in `source`. */
function bodyRows(source: string): number {
  const tables = parseBlockMdast(source).children.filter((n) => n.type === "table");
  expect(tables).toHaveLength(1);
  return (tables[0] as { children: unknown[] }).children.length - 1;
}

describe("tableRowSourceSpan", () => {
  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("locates the header, first and last body rows (%s)", (_name, eol) => {
    const source = docOf(eol);
    const header = spanFor(source, 0, 0);
    expect(source.slice(header.rowStart, header.rowEnd)).toBe(ROWS[0]);
    expect(header).toMatchObject({ isHeader: true, eol, headerCells: ["Name", "Answer"] });
    const first = spanFor(source, 0, 1);
    expect(source.slice(first.rowStart, first.rowEnd)).toBe(ROWS[2]);
    expect(first).toMatchObject({ isHeader: false, eol });
    const last = spanFor(source, 0, 3);
    expect(source.slice(last.rowStart, last.rowEnd)).toBe(ROWS[4]);
    expect(last.table).toEqual({ start: source.indexOf(ROWS[0]!), end: source.indexOf(ROWS[4]!) + ROWS[4]!.length });
  });

  it("locates the rows of an indented table, the header's line included (verify round 1)", () => {
    // `tableBlocksIn` starts the header at its first byte, after the indent;
    // the header line (and tableSpanAt's table) starts before it.
    const rows = ROWS.map((r) => "   " + r);
    const source = docOf("\n", rows);
    const header = spanFor(source, 0, 0);
    expect(source.slice(header.rowStart, header.rowEnd)).toBe(rows[0]);
    expect(header.table.start).toBe(source.indexOf(rows[0]!));
    const middle = spanFor(source, 0, 2);
    expect(source.slice(middle.rowStart, middle.rowEnd)).toBe(rows[3]);
    // And the suggestions keep the indent: a deleted row's quote carries it, an inserted row's bytes start with it.
    const del = tableRowSuggestTarget(source, middle, "delete");
    expect(del.ok && del.kind === "delete" && del.anchor.quote).toBe("\n" + rows[3]);
    expect(accept(source, del)).toBe(docOf("\n", rows.filter((r) => r !== rows[3])));
    const below = tableRowSuggestTarget(source, header, "insert");
    expect(accept(source, below, ["Bob", "x"])).toBe(docOf("\n", [rows[0]!, rows[1]!, "   | Bob  | x |", ...rows.slice(2)]));
  });

  it("takes the nth table by its position, not the first table with matching text", () => {
    const second = ["| Name  | Answer |", "| ----- | ------ |", "| Zoe   | Yes    |"];
    const source = docOf("\n") + "\n" + second.join("\n") + "\n";
    const span = spanFor(source, 1, 1);
    expect(span.rowStart).toBe(source.indexOf("| Zoe"));
    expect(span.table.start).toBe(source.lastIndexOf("| Name"));
  });

  it("answers the row from a selection in one of its cells (tableRowAtSelection)", () => {
    const source = docOf("\n");
    const doc = parseMarkdownToPm(source, schema).doc;
    const cellPos = infoFor(doc, 0, 2).rowPos + 2;
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, cellPos + 1) });
    const info = tableRowAtSelection(state)!;
    expect(info.rowIndex).toBe(2);
    const span = tableRowSourceSpan(doc, source, info)!;
    expect(source.slice(span.rowStart, span.rowEnd)).toBe(ROWS[3]);
  });

  it("is null when the source moved under the doc", () => {
    const source = docOf("\n");
    const doc = parseMarkdownToPm(source, schema).doc;
    const info = infoFor(doc, 0, 1);
    expect(tableRowSourceSpan(doc, source.replace("Kenji", "Kenny"), info)).toBeNull();
    expect(tableRowSourceSpan(doc, source, { ...info, tablePos: info.tablePos + 1 })).toBeNull();
  });
});

describe("tableRowSuggestTarget: insert below", () => {
  it("anchors on the row line and inserts EOL + the new row after it", () => {
    const source = docOf("\n");
    const span = spanFor(source, 0, 2);
    const target = tableRowSuggestTarget(source, span, "insert");
    if (!target.ok || target.kind !== "insert") throw new Error("expected insert");
    expect(target.anchor).toEqual({ quote: ROWS[3], spliceByteOffset: source.indexOf(ROWS[3]!) });
    expect(target.header).toEqual(["Name", "Answer"]);
    expect(target.cells).toEqual(["", ""]);
    // The anchored row's own padding, as read from its source line.
    expect(target.toPayload(["Bob", "Maybe"])).toEqual({ op: "insert", replacement: "\n| Bob | Maybe  |" });
    const out = accept(source, target, ["Bob", "Maybe"]);
    expect(out).toBe(docOf("\n", [...ROWS.slice(0, 4), "| Bob | Maybe  |", ROWS[4]!]));
    expect(bodyRows(out)).toBe(4);
  });

  it("below the last row lands before the blank line after the table (CRLF)", () => {
    const source = docOf("\r\n");
    const target = tableRowSuggestTarget(source, spanFor(source, 0, 3), "insert");
    expect(target.ok && target.kind === "insert" && target.toPayload(["Bob", "x"])).toEqual({
      op: "insert",
      replacement: "\r\n| Bob   | x     |",
    });
    const out = accept(source, target, ["Bob", "x"]);
    expect(out).toBe(docOf("\r\n", [...ROWS, "| Bob   | x     |"]));
    expect(bodyRows(out)).toBe(4);
  });

  it("below the header anchors on the delimiter row, so the new row is the first body row", () => {
    const source = docOf("\n");
    const target = tableRowSuggestTarget(source, spanFor(source, 0, 0), "insert");
    if (!target.ok || target.kind !== "insert") throw new Error("expected insert");
    expect(target.anchor).toEqual({ quote: ROWS[1], spliceByteOffset: source.indexOf(ROWS[1]!) });
    const out = accept(source, target, ["Bob", "Maybe"]);
    expect(out).toBe(docOf("\n", [...ROWS.slice(0, 2), "| Bob  | Maybe |", ...ROWS.slice(2)]));
    expect(bodyRows(out)).toBe(4);
  });

  it("a compact pipe-less table gets the edge pipe a blank edge cell needs", () => {
    const source = "Key | Value\n--- | -----\na | b\n\nTail.\n";
    const target = tableRowSuggestTarget(source, spanFor(source, 0, 1), "insert");
    if (!target.ok || target.kind !== "insert") throw new Error("expected insert");
    expect(target.anchor).toEqual({ quote: "a | b", spliceByteOffset: source.indexOf("a | b") });
    expect(target.toPayload(["c", "d"])).toEqual({ op: "insert", replacement: "\nc | d" });
    expect(target.toPayload(["", "d"])).toEqual({ op: "insert", replacement: "\n| | d" });
    expect(target.toPayload(["c", ""])).toEqual({ op: "insert", replacement: "\nc | |" });
    for (const cells of [["c", "d"], ["", "d"], ["c", ""]]) expect(bodyRows(accept(source, target, cells))).toBe(2);
  });

  it("escapes a typed pipe, refuses a line break, and is null while every cell is empty", () => {
    const source = docOf("\n");
    const target = tableRowSuggestTarget(source, spanFor(source, 0, 1), "insert");
    if (!target.ok || target.kind !== "insert") throw new Error("expected insert");
    expect(target.toPayload(["a|b", "c"])).toEqual({ op: "insert", replacement: "\n| a\\|b   | c    |" });
    expect(bodyRows(accept(source, target, ["a|b", "c"]))).toBe(4);
    expect(target.toPayload(["a\nb", "c"])).toEqual({ refused: TABLE_CELL_ONE_LINE });
    expect(target.toPayload(["", ""])).toBeNull();
    expect(target.toPayload([" ", ""])).toBeNull();
  });

  it("refuses a row the table would not read back with its cell count", () => {
    const source = "Key | Value\n--- | -----\na | b\n\nTail.\n";
    const target = tableRowSuggestTarget(source, spanFor(source, 0, 1), "insert");
    if (!target.ok || target.kind !== "insert") throw new Error("expected insert");
    expect(target.toPayload(["# h", "x"])).toEqual({ refused: TABLE_CELL_CANNOT_WRITE_REASON });
  });

  it("refuses a row that repeats in the table", () => {
    const source = docOf("\n", [...ROWS, ROWS[2]!]);
    expect(tableRowSuggestTarget(source, spanFor(source, 0, 1), "insert")).toEqual({ ok: false, reason: TABLE_AMBIGUOUS_ROW_REASON });
    expect(tableRowSuggestTarget(source, spanFor(source, 0, 1), "delete")).toEqual({ ok: false, reason: TABLE_AMBIGUOUS_ROW_REASON });
  });

  it("refuses a row a marker sits in", () => {
    const source = docOf("\n");
    const span = spanFor(source, 0, 2);
    const marker = '<!-- @draftmesh{"type":"comment","id":"c-1","anchor":"Kenji"} -->';
    const withMarker = source.slice(0, span.rowEnd - 1) + marker + source.slice(span.rowEnd - 1);
    const moved: TableRowSourceSpan = { ...span, rowEnd: span.rowEnd + marker.length };
    expect(tableRowSuggestTarget(withMarker, moved, "insert")).toEqual({ ok: false, reason: TABLE_ROW_HAS_MARKER_REASON });
    expect(tableRowSuggestTarget(withMarker, moved, "delete")).toEqual({ ok: false, reason: TABLE_ROW_HAS_MARKER_REASON });
  });
});

describe("tableRowSuggestTarget: delete", () => {
  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("quotes EOL + the row line from the preceding EOL (%s), for a middle and the last row", (_name, eol) => {
    const source = docOf(eol);
    for (const [rowIndex, line] of [
      [2, ROWS[3]!],
      [3, ROWS[4]!],
    ] as const) {
      const target = tableRowSuggestTarget(source, spanFor(source, 0, rowIndex), "delete");
      if (!target.ok || target.kind !== "delete") throw new Error("expected delete");
      expect(target.anchor).toEqual({ quote: eol + line, spliceByteOffset: source.indexOf(line) - eol.length });
      expect(target.payload).toEqual({ op: "delete" });
      const out = accept(source, target);
      expect(out).toBe(docOf(eol, ROWS.filter((r) => r !== line)));
      expect(bodyRows(out)).toBe(2);
    }
  });

  it("shows the row's cells, unescaped", () => {
    const source = docOf("\n", [...ROWS.slice(0, 2), "| a\\|b | c |"]);
    const target = tableRowSuggestTarget(source, spanFor(source, 0, 1), "delete");
    expect(target.ok && target.cells).toEqual(["a|b", "c"]);
  });

  it("refuses the header row", () => {
    const source = docOf("\n");
    expect(tableRowSuggestTarget(source, spanFor(source, 0, 0), "delete")).toEqual({ ok: false, reason: TABLE_HEADER_ROW_REASON });
  });
});

describe("#1457: a top-level table with the same bytes as a list item's table", () => {
  // A list whose item holds a table at column 2, then (after a heading ends
  // the list) a top-level table indented 2 spaces with the same cells. The
  // list is an editable bulletList, so the top-level table's text is also
  // found inside the item's table lines; only an occurrence that starts a
  // top-level block is the top-level table.
  const source = "- item\n\n  | a | b |\n  | - | - |\n  | c | d |\n\n# Next\n\n  | a | b |\n  | - | - |\n  | c | d |\n";
  const topRow = source.lastIndexOf("  | c | d |");

  it("the list is editable and the second table is a top-level table node", () => {
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks.map((b) => b.editable)).toEqual([true, true, true]);
    expect(parse.doc.child(2).type.name).toBe("table");
    expect(topRow).not.toBe(source.indexOf("  | c | d |"));
  });

  it("tableBlocksIn locates the top-level table at its own bytes", () => {
    const parse = parseMarkdownToPm(source, schema);
    const tables = tableBlocksIn(parse.doc, source);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.from).toBe(source.lastIndexOf("| a | b |"));
    expect(tables[0]!.to).toBe(source.length - 1);
  });

  it("the Delete-row suggestion on the top-level table anchors on the top-level row", () => {
    const parse = parseMarkdownToPm(source, schema);
    const info = infoFor(parse.doc, 0, 1);
    const span = tableRowSourceSpan(parse.doc, source, info);
    expect(span).not.toBeNull();
    const target = tableRowSuggestTarget(source, span!, "delete");
    expect(target.ok).toBe(true);
    if (!target.ok) return;
    expect(target.anchor.spliceByteOffset).toBe(topRow - 1);
  });
});
