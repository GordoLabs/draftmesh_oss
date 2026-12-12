// #1172 Unit 3 (spec table-editing-and-row-anchors D6, invariant 5): the
// table view of a suggestion on a table's rows. Every fixture is written by
// the daemon's own create path (`computeAddMarker`, which places the marker
// after the whole table and refuses a quote that repeats there), and the
// + row is checked against the bytes Accept (`computeDecideSuggestion`)
// actually writes — the card must never draw a row Accept would not produce.

import { describe, expect, it } from "vitest";
import { parseMarkers, tableRowCells, type Annotation } from "@draftmesh/contracts";
import { computeAddMarker, computeDecideSuggestion } from "@draftmesh/engine/docs/marker-ops";
import { tableSuggestionView, tableSuggestionViews, tableViewMarkdown } from "../src/ui/suggestion-table";

const STAMP = {
  marker: { author: "Aria", principalId: "01ARIA", principalKind: "agent" as const },
  commitAuthor: { name: "Aria", email: "aria@example.test" },
  usedFallback: false,
};

const TABLE = [
  "# Requirements",
  "",
  "| ID | Requirement | Status |",
  "| --- | :--- | ---: |",
  "| R1 | Export keeps the signed record | Yes |",
  "| R2 | Guest links expire | No |",
  "| R3 | Tables can be redlined | Yes |",
  "",
  "Prose after the table.",
  "",
].join("\n");

type Op = { op: "replace"; replacement: string } | { op: "delete" } | { op: "insert"; replacement: string };

function suggest(content: string, quote: string, payload: Op, at = content.indexOf(quote)): { content: string; marker: Annotation } {
  const added = computeAddMarker(
    content,
    {
      type: "suggestion",
      baseVersionId: "v1",
      anchor: { quote, spliceByteOffset: at + quote.length },
      payload,
    },
    STAMP,
    "specs/r.md"
  );
  if (!added.ok) throw new Error(`computeAddMarker refused the fixture: ${added.code}`);
  const parsed = parseMarkers(added.newContent).annotations;
  const marker = parsed.find((m) => m.id === added.marker.id);
  if (marker === undefined) throw new Error("the new marker did not parse");
  return { content: added.newContent, marker };
}

/** The cells of the row Accept leaves where `rowId` sits. */
function acceptedRow(content: string, marker: Annotation, rowId: string): string[] | null {
  const decided = computeDecideSuggestion(content, marker.id, "accept", STAMP);
  if (!decided.ok) throw new Error(`accept refused: ${decided.code}`);
  const line = decided.newContent.split("\n").find((l) => l.startsWith(`| ${rowId} `));
  return line === undefined ? null : tableRowCells(line);
}

describe("tableSuggestionView", () => {
  it("a cell replace: the header, the row before and after, and only the changed column", () => {
    const { content, marker } = suggest(TABLE, "Guest links expire", {
      op: "replace",
      replacement: "Guest links expire after 30 days",
    });
    // The precondition: the marker sits after the whole table, not in the row.
    expect(marker.spliceByteOffset).toBeGreaterThan(TABLE.indexOf("| R3 "));

    const view = tableSuggestionView(content, marker);
    expect(view).toEqual({
      kind: "change",
      caption: "Changes row",
      header: ["ID", "Requirement", "Status"],
      align: [null, "left", "right"],
      removed: ["R2", "Guest links expire", "No"],
      added: ["R2", "Guest links expire after 30 days", "No"],
      changed: [1],
      row: 1,
    });
    expect(view?.added).toEqual(acceptedRow(content, marker, "R2"));
  });

  it("a row-line anchor (the D3 widening for a repeated value) changes only that row's cell", () => {
    // `Yes` repeats in the table, so the surface anchors to the whole row.
    const row = "| R3 | Tables can be redlined | Yes |";
    const { content, marker } = suggest(TABLE, row, {
      op: "replace",
      replacement: "| R3 | Tables can be redlined | Partly |",
    });
    const view = tableSuggestionView(content, marker);
    expect(view?.kind).toBe("change");
    expect(view?.removed).toEqual(["R3", "Tables can be redlined", "Yes"]);
    expect(view?.added).toEqual(["R3", "Tables can be redlined", "Partly"]);
    expect(view?.changed).toEqual([2]);
    expect(view?.row).toBe(2);
    expect(view?.added).toEqual(acceptedRow(content, marker, "R3"));
  });

  it("a delete inside a cell and an insert after a cell's text are row changes too", () => {
    const del = suggest(TABLE, " the signed record", { op: "delete" });
    const delView = tableSuggestionView(del.content, del.marker);
    expect(delView?.added).toEqual(["R1", "Export keeps", "Yes"]);
    expect(delView?.added).toEqual(acceptedRow(del.content, del.marker, "R1"));

    const ins = suggest(TABLE, "Guest links expire", { op: "insert", replacement: " weekly" });
    const insView = tableSuggestionView(ins.content, ins.marker);
    expect(insView?.removed).toEqual(["R2", "Guest links expire", "No"]);
    expect(insView?.added).toEqual(["R2", "Guest links expire weekly", "No"]);
    expect(insView?.added).toEqual(acceptedRow(ins.content, ins.marker, "R2"));
  });

  it("emptying a cell is a change of that column, and an escaped pipe stays inside its cell", () => {
    const emptied = suggest(TABLE, "Guest links expire", { op: "replace", replacement: "" });
    expect(tableSuggestionView(emptied.content, emptied.marker)?.added).toEqual(["R2", "", "No"]);

    const piped = suggest(TABLE, "Guest links expire", { op: "replace", replacement: "Guest links expire \\| renew" });
    const view = tableSuggestionView(piped.content, piped.marker);
    expect(view?.added).toEqual(["R2", "Guest links expire \\| renew", "No"]);
    expect(view?.changed).toEqual([1]);
  });

  it("a row added after a row, and a row removed, carry the whole row and every column", () => {
    const row = "| R2 | Guest links expire | No |";
    const add = suggest(TABLE, row, { op: "insert", replacement: "\n| R2a | Guest links can be revoked | No |" });
    const addView = tableSuggestionView(add.content, add.marker);
    expect(addView).toMatchObject({
      kind: "add",
      caption: "Adds row",
      removed: null,
      added: ["R2a", "Guest links can be revoked", "No"],
      changed: [0, 1, 2],
      // The body index the new row takes: after R1 and R2.
      row: 2,
    });
    expect(addView?.added).toEqual(acceptedRow(add.content, add.marker, "R2a"));

    const remove = suggest(TABLE, `${row}\n`, { op: "delete" });
    const removeView = tableSuggestionView(remove.content, remove.marker);
    expect(removeView).toMatchObject({ kind: "remove", caption: "Removes row", added: null, row: 1 });
    expect(removeView?.removed).toEqual(["R2", "Guest links expire", "No"]);
    expect(acceptedRow(remove.content, remove.marker, "R2")).toBeNull();
  });

  it("is null — the card keeps its lanes — wherever a table would not be faithful", () => {
    // Prose, not a table.
    const prose = suggest(TABLE, "Prose after", { op: "replace", replacement: "Text after" });
    expect(tableSuggestionView(prose.content, prose.marker)).toBeNull();
    // The header row.
    const header = suggest(TABLE, "Requirement", { op: "replace", replacement: "Need" }, TABLE.indexOf("Requirement |"));
    expect(tableSuggestionView(header.content, header.marker)).toBeNull();
    // A replacement that changes the row's cell count.
    const ragged = suggest(TABLE, "Guest links expire", { op: "replace", replacement: "Guest | links" });
    expect(tableSuggestionView(ragged.content, ragged.marker)).toBeNull();
    // A replacement that breaks the row onto two lines.
    const split = suggest(TABLE, "Guest links expire", { op: "replace", replacement: "Guest\nlinks" });
    expect(tableSuggestionView(split.content, split.marker)).toBeNull();
    // A padding-only change: nothing visible moved, so Source is the honest view.
    const row = "| R2 | Guest links expire | No |";
    const padding = suggest(TABLE, row, { op: "replace", replacement: "| R2 |  Guest links expire  | No |" });
    expect(tableSuggestionView(padding.content, padding.marker)).toBeNull();
    // Orphaned: the anchor no longer resolves.
    const ok = suggest(TABLE, "Guest links expire", { op: "replace", replacement: "x" });
    expect(tableSuggestionView(ok.content, { ...ok.marker, orphaned: true })).toBeNull();
    // A malformed payload.
    expect(tableSuggestionView(ok.content, { ...ok.marker, payload: { op: "replace" } })).toBeNull();
  });

  it("is null when a marker comment sits on a touched row or the replacement holds one", () => {
    const content = TABLE.replace("| R2 | Guest links expire | No |", "| R2 | Guest links expire <!-- note --> | No |");
    const onMarkerRow = suggest(content, "| R1 | Export keeps the signed record | Yes |\n| R2", {
      op: "replace",
      replacement: "| R1 | Export keeps it | Yes |\n| R2",
    });
    expect(tableSuggestionView(onMarkerRow.content, onMarkerRow.marker)).toBeNull();
    // Create refuses comment bytes in a replacement; a marker written some
    // other way (a hand edit, another client) is still drawn as plain lanes.
    const ok = suggest(TABLE, "Guest links expire", { op: "replace", replacement: "x" });
    const smuggled: Annotation = { ...ok.marker, payload: { op: "replace", replacement: "x <!-- y -->" } };
    expect(tableSuggestionView(ok.content, smuggled)).toBeNull();
  });

  it("CRLF tables read the same", () => {
    const crlf = TABLE.replace(/\n/g, "\r\n");
    const { content, marker } = suggest(crlf, "Guest links expire", { op: "replace", replacement: "Guest links lapse" });
    const view = tableSuggestionView(content, marker);
    expect(view?.removed).toEqual(["R2", "Guest links expire", "No"]);
    expect(view?.added).toEqual(["R2", "Guest links lapse", "No"]);
  });

  it("tableSuggestionViews keys the views by marker id and skips everything else", () => {
    const first = suggest(TABLE, "Guest links expire", { op: "replace", replacement: "Guest links lapse" });
    const second = suggest(first.content, "Prose after", { op: "replace", replacement: "Text after" });
    const markers = parseMarkers(second.content).annotations;
    const views = tableSuggestionViews(second.content, markers);
    expect([...views.keys()]).toEqual([first.marker.id]);
  });
});

describe("tableSuggestionView — review regressions", () => {
  it("both of two suggestions stacked on one cell keep their table, each with its own change", () => {
    const first = suggest(TABLE, "Guest links expire", { op: "replace", replacement: "Guest links expire in 30d" });
    // The second lands below the first; the first's envelope quotes the same text.
    const second = suggest(first.content, "Guest links expire", { op: "replace", replacement: "Links expire" });
    const markers = parseMarkers(second.content).annotations;
    expect(markers).toHaveLength(2);
    for (const m of markers) {
      const view = tableSuggestionView(second.content, m);
      expect(view?.removed).toEqual(["R2", "Guest links expire", "No"]);
      expect(view?.added).toEqual(acceptedRow(second.content, m, "R2"));
    }
  });

  it("a cell value that also appears in a stacked envelope's timestamp or id still resolves to the cell", () => {
    const content = TABLE.replace("| R2 | Guest links expire | No |", "| R2 | 2026 | No |");
    const first = suggest(content, "Export keeps the signed record", { op: "replace", replacement: "Export keeps it" });
    const second = suggest(first.content, "2026", { op: "replace", replacement: "2027" });
    const mine = parseMarkers(second.content).annotations.find((m) => m.anchor === "2026")!;
    expect(tableSuggestionView(second.content, mine)?.added).toEqual(["R2", "2027", "No"]);
  });

  it("a pipe block inside a code fence is never drawn as a table", () => {
    const fenced = ["```", "| A | B |", "| - | - |", "| x | *y* |", "```", ""].join("\n");
    const { content, marker } = suggest(fenced, "*y*", { op: "replace", replacement: "z" });
    expect(tableSuggestionView(content, marker)).toBeNull();
  });
});

/** The document Accept writes, markers stripped of the one decided. */
function accepted(content: string, marker: Annotation): string {
  const decided = computeDecideSuggestion(content, marker.id, "accept", STAMP);
  if (!decided.ok) throw new Error(`accept refused: ${decided.code}`);
  return decided.newContent;
}

/** The table's lines in `content` (from the header to the first non-pipe line). */
function tableLines(content: string): string[] {
  const lines = content.split("\n");
  const start = lines.findIndex((l) => l.startsWith("| ID "));
  const out: string[] = [];
  for (let i = start; i < lines.length && lines[i]!.startsWith("|"); i++) out.push(lines[i]!);
  return out;
}

describe("tableSuggestionView — #1172 Unit 6 row shapes (spec D9)", () => {
  const R1 = "| R1 | Export keeps the signed record | Yes |";
  const R2 = "| R2 | Guest links expire | No |";
  const R3 = "| R3 | Tables can be redlined | Yes |";
  const DELIM = "| --- | :--- | ---: |";

  it.each([
    ["the first body row", R1, 0],
    ["a middle row", R2, 1],
    ["the last row", R3, 2],
  ])("a delete of EOL + %s removes that row, and Accept drops exactly its line", (_name, row, index) => {
    const { content, marker } = suggest(TABLE, `\n${row}`, { op: "delete" });
    const view = tableSuggestionView(content, marker);
    expect(view).toMatchObject({ kind: "remove", caption: "Removes row", added: null, changed: [0, 1, 2], row: index });
    expect(view?.removed).toEqual(tableRowCells(row));
    const after = tableLines(accepted(content, marker));
    expect(after).toEqual(tableLines(TABLE).filter((l) => l !== row));
  });

  it("a CRLF table's delete of CRLF + row is the same remove", () => {
    const crlf = TABLE.replace(/\n/g, "\r\n");
    const { content, marker } = suggest(crlf, `\r\n${R2}`, { op: "delete" });
    const view = tableSuggestionView(content, marker);
    expect(view).toMatchObject({ kind: "remove", row: 1 });
    expect(view?.removed).toEqual(["R2", "Guest links expire", "No"]);
    // And the last row of a CRLF table.
    const last = suggest(crlf, `\r\n${R3}`, { op: "delete" });
    expect(tableSuggestionView(last.content, last.marker)).toMatchObject({ kind: "remove", row: 2 });
  });

  it("an insert of EOL + row after the delimiter row adds the first body row (Edit's insert below the header)", () => {
    const { content, marker } = suggest(TABLE, DELIM, { op: "insert", replacement: "\n| R0 | Accounts exist | Yes |" });
    const view = tableSuggestionView(content, marker);
    expect(view).toMatchObject({ kind: "add", caption: "Adds row", removed: null, row: 0 });
    expect(view?.added).toEqual(["R0", "Accounts exist", "Yes"]);
    expect(tableLines(accepted(content, marker))[2]).toBe("| R0 | Accounts exist | Yes |");
  });

  it("an insert after the last row adds the row at index bodyRows; after a middle row, at its index", () => {
    const last = suggest(TABLE, R3, { op: "insert", replacement: "\n| R4 | Rows can be added | No |" });
    expect(tableSuggestionView(last.content, last.marker)).toMatchObject({ kind: "add", row: 3 });
    expect(acceptedRow(last.content, last.marker, "R4")).toEqual(["R4", "Rows can be added", "No"]);

    const middle = suggest(TABLE, R1, { op: "insert", replacement: "\n| R1a | Inserted | No |" });
    const view = tableSuggestionView(middle.content, middle.marker);
    expect(view).toMatchObject({ kind: "add", row: 1, added: ["R1a", "Inserted", "No"] });
    expect(tableLines(accepted(middle.content, middle.marker))[3]).toBe("| R1a | Inserted | No |");
  });

  it("is null for an insert on the header line: Accept would put the line between the header and the delimiter", () => {
    const header = "| ID | Requirement | Status |";
    const { content, marker } = suggest(TABLE, header, { op: "insert", replacement: "\n| R0 | Accounts exist | Yes |" });
    expect(tableSuggestionView(content, marker)).toBeNull();
    // The bytes the view refuses to draw: the delimiter no longer follows the header.
    expect(tableLines(accepted(content, marker))[1]).toBe("| R0 | Accounts exist | Yes |");
  });

  it("is null for a delete whose row repeats in the table, or that covers only part of the row line", () => {
    // The daemon refuses an ambiguous quote, so make R3's line a second copy of
    // R2's after the fact (the first occurrence of R3 is the table's own line).
    const ok = suggest(TABLE, `\n${R3}`, { op: "delete" });
    const content = ok.content.replace(R3, R2);
    expect(tableLines(content).filter((l) => l === R2)).toHaveLength(2);
    expect(tableSuggestionView(content, { ...ok.marker, anchor: `\n${R2}` })).toBeNull();

    const partial = suggest(TABLE, "\n| R2 | Guest links", { op: "delete" });
    expect(tableSuggestionView(partial.content, partial.marker)).toBeNull();
  });

  it("is null for an insert of a cell's text whose replacement carries an EOL (not a row shape)", () => {
    const { content, marker } = suggest(TABLE, "Guest links expire", { op: "insert", replacement: "\n| x | y | z |" });
    expect(tableSuggestionView(content, marker)).toBeNull();
  });
});

describe("tableViewMarkdown", () => {
  it("writes one GFM table — header, delimiter with the alignments, − row, + row — keeping each cell's escapes", () => {
    const { content, marker } = suggest(TABLE, "Guest links expire", {
      op: "replace",
      replacement: "`a \\| b`",
    });
    const view = tableSuggestionView(content, marker)!;
    expect(tableViewMarkdown(view)).toBe(
      [
        "| ID | Requirement | Status |",
        "| --- | :--- | ---: |",
        "| R2 | Guest links expire | No |",
        "| R2 | `a \\| b` | No |",
      ].join("\n")
    );
  });
});
