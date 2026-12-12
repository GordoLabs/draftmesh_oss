/**
 * `tableSafeAnchor` — the one table-safe anchor rule every surface shares
 * (#1172 slice 1, spec table-editing-and-row-anchors D3) — and its agreement
 * with the engine's create, read and Accept paths.
 */
import { describe, expect, it } from "vitest";
import {
  findCommentRegions,
  isAmbiguousTableQuote,
  isTableDelimiterLine,
  parseMarkers,
  resolveAnchor,
  tableBeforeMarker,
  tableCellAt,
  tableSafeAnchor,
  tableSpanAt,
  tableRowCells,
} from "@draftmesh/contracts";
import { computeAddMarker, computeDecideSuggestion } from "@draftmesh/engine/docs/marker-ops";
import { buildReadResult } from "@draftmesh/engine/docs/read-result";
import type { AuthorStamp } from "@draftmesh/engine/docs/author-stamp";
import type { AddMarkerBody } from "@draftmesh/engine/docs/doc-store";

const TABLE = [
  "| ID | Owner | Must |",
  "| -- | ----- | ---- |",
  "| R1 | Raj   | Yes  |",
  "| R2 | Noor  | Yes  |",
  "| R3 | Raj   | No   |",
].join("\n");
const DOC = `# Reqs\n\nRaj owns most rows.\n\n${TABLE}\n\nTail.\n`;

function span(text: string, from = 0): { start: number; end: number } {
  const start = DOC.indexOf(text, from);
  if (start === -1) throw new Error(`fixture lacks ${text}`);
  return { start, end: start + text.length };
}

const row = (id: string) => DOC.slice(DOC.indexOf(`| ${id} |`), DOC.indexOf("\n", DOC.indexOf(`| ${id} |`)));

describe("tableSafeAnchor rules", () => {
  it("rule 1: a selection unique in the table is kept as selected", () => {
    const res = tableSafeAnchor(DOC, span("Noo"));
    expect(res).toMatchObject({ status: "anchor", rule: "selection", quote: "Noo" });
  });

  it("rule 2: a repeated selection widens to its cell when the cell is unique", () => {
    // "Ye" repeats (R1, R2); "Yes" cells repeat too, so this must go to the row.
    const r1 = tableSafeAnchor(DOC, span("Ye", DOC.indexOf("| R1 |")));
    expect(r1).toMatchObject({ status: "anchor", rule: "row", quote: row("R1") });
    // "R" is in every ID cell; the R2 cell itself is unique.
    const id = tableSafeAnchor(DOC, { start: DOC.indexOf("R2"), end: DOC.indexOf("R2") + 1 });
    expect(id).toMatchObject({ status: "anchor", rule: "cell", quote: "R2" });
  });

  it("rule 3: a repeated cell widens to its row line", () => {
    const res = tableSafeAnchor(DOC, span("Raj", DOC.indexOf("| R3 |")));
    expect(res).toMatchObject({ status: "anchor", rule: "row", quote: row("R3") });
  });

  it("rule 3: a selection across cells of one row starts at the row", () => {
    const from = DOC.indexOf("R2");
    const res = tableSafeAnchor(DOC, { start: from, end: DOC.indexOf("Noor") + 2 });
    expect(res).toMatchObject({ status: "anchor", rule: "row", quote: row("R2") });
  });

  it("rule 4: a selection across rows anchors the contiguous row lines", () => {
    const res = tableSafeAnchor(DOC, { start: DOC.indexOf("Raj   | Yes"), end: DOC.indexOf("Noor") });
    expect(res).toMatchObject({ status: "anchor", rule: "rows", quote: `${row("R1")}\n${row("R2")}` });
  });

  it("a selection ending just past a row's newline still ends on that row", () => {
    const start = DOC.indexOf("| R3 |");
    const res = tableSafeAnchor(DOC, { start, end: start + row("R3").length + 1 });
    expect(res).toMatchObject({ status: "anchor", rule: "row", quote: row("R3") });
  });

  it("no unique rule is ambiguous", () => {
    const dup = `| A |\n| - |\n| x |\n| x |\n`;
    expect(tableSafeAnchor(dup, { start: dup.indexOf("x"), end: dup.indexOf("x") + 1 }).status).toBe("ambiguous");
  });

  it("a hint outside a table is not a table anchor", () => {
    expect(tableSafeAnchor(DOC, span("Tail")).status).toBe("not_in_table");
    expect(tableSafeAnchor(DOC, span("Raj owns")).status).toBe("not_in_table");
  });

  it("a selection that leaves the table is ambiguous, so the caller uses its block rule", () => {
    const start = DOC.indexOf("| R3 |");
    expect(tableSafeAnchor(DOC, { start, end: DOC.indexOf("Tail") + 2 }).status).toBe("ambiguous");
  });

  it("a copy in prose above the table does not count against uniqueness", () => {
    // "Raj" occurs in the paragraph above; within the table, "Noor" is the only check.
    expect(tableSafeAnchor(DOC, span("Noor"))).toMatchObject({ status: "anchor", rule: "selection", quote: "Noor" });
  });

  it("padding: a selection that includes cell padding widens to the trimmed cell content", () => {
    const start = DOC.indexOf(" Noor ");
    expect(tableSafeAnchor(DOC, { start, end: start + 6 })).toMatchObject({ rule: "cell", quote: "Noor" });
  });

  it("an escaped pipe does not split a cell", () => {
    const doc = `| Cmd | Note |\n| --- | ---- |\n| a \\| b | x |\n| c | x |\n`;
    const start = doc.indexOf("a \\| b");
    expect(tableSafeAnchor(doc, { start, end: start + 1 })).toMatchObject({ rule: "selection", quote: "a" });
    const cell = tableSafeAnchor(doc, { start: start + 4, end: start + 6 });
    expect(cell).toMatchObject({ status: "anchor", quote: " b" });
  });

  it("CRLF rows quote without the carriage return", () => {
    const doc = `| A | B |\r\n| - | - |\r\n| x | 1 |\r\n| x | 2 |\r\n`;
    const start = doc.indexOf("x | 2");
    const res = tableSafeAnchor(doc, { start, end: start + 1 });
    expect(res).toMatchObject({ status: "anchor", rule: "row", quote: "| x | 2 |" });
  });

  it("indented and pipe-less-edge tables", () => {
    const doc = `Intro\n\n   A | B\n   - | -\n   x | 1\n   x | 2\n`;
    const start = doc.indexOf("x | 1");
    expect(tableSafeAnchor(doc, { start, end: start + 1 })).toMatchObject({ rule: "row", quote: "   x | 1" });
    const one = doc.indexOf("1");
    expect(tableSafeAnchor(doc, { start: one, end: one + 1 })).toMatchObject({ rule: "selection", quote: "1" });
  });

  it("marker lines are not rows", () => {
    const marker = '<!-- @draftmesh{"type":"comment","id":"c1","author":"a","anchor":"x | y","payload":{"text":"a|b"}} -->';
    const doc = `| A |\n| - |\n| x |\n${marker}\n`;
    const table = tableSpanAt(doc, doc.indexOf("| x |"));
    expect(table).toEqual({ start: 0, end: doc.indexOf(marker) - 1 });
    expect(tableSpanAt(doc, doc.indexOf(marker))).toBeNull();
  });
});

describe("tableBeforeMarker / isAmbiguousTableQuote", () => {
  const marker = '<!-- @draftmesh{"type":"comment","id":"c1","author":"a","payload":{"text":"t"}} -->';

  it("finds the table directly above, through other marker lines", () => {
    const doc = `${TABLE}\n${marker}\n${marker.replace("c1", "c2")}\nTail.\n`;
    const second = doc.lastIndexOf("<!--");
    expect(tableBeforeMarker(doc, second)).toEqual({ start: 0, end: TABLE.length });
    expect(isAmbiguousTableQuote(doc, "Yes", second)).toBe(true);
    expect(isAmbiguousTableQuote(doc, "Noor", second)).toBe(false);
  });

  it("a blank line or prose between table and marker ends the rule", () => {
    const blank = `${TABLE}\n\n${marker}\n`;
    expect(tableBeforeMarker(blank, blank.indexOf("<!--"))).toBeNull();
    const prose = `${TABLE}\nAfter.\n${marker}\n`;
    expect(tableBeforeMarker(prose, prose.indexOf("<!--"))).toBeNull();
  });

  it("a marker inline at the end of a row is not one that follows the table", () => {
    const doc = `${TABLE} ${marker}\n`;
    expect(tableBeforeMarker(doc, doc.indexOf("<!--"))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Property: over seeded tables full of duplicates, the anchor for a random
// cell, placed by computeAddMarker, resolves on read and Accept to that row.
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VALUES = ["Yes", "No", "Raj", "TBD", "1", "a \\| b", "Yes please", "—"];
const STAMP: AuthorStamp = {
  marker: { author: "Prop", principalId: "01PROP", principalKind: "user" },
  commitAuthor: { name: "Prop", email: "p@e.local" },
  usedFallback: false,
};

function generate(rand: () => number): { doc: string; rows: Array<{ start: number; end: number; cells: Array<{ start: number; end: number }> }> } {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const cols = 1 + Math.floor(rand() * 4);
  const bodyRows = 1 + Math.floor(rand() * 6);
  const eol = rand() < 0.2 ? "\r\n" : "\n";
  const edge = cols === 1 || rand() < 0.8;
  const indent = " ".repeat(Math.floor(rand() * 4));
  const pad = rand() < 0.5 ? " " : "  ";
  const line = (cells: string[]) => indent + (edge ? `|${pad}` : "") + cells.join(`${pad}|${pad}`) + (edge ? `${pad}|` : "");
  const header = Array.from({ length: cols }, (_, i) => `H${i}`);
  const prose = rand() < 0.5 ? `Yes, Raj said No.${eol}${eol}` : "";
  let doc = `# T${eol}${eol}${prose}${line(header)}${eol}${line(header.map(() => "---"))}${eol}`;
  const rows: Array<{ start: number; end: number; cells: Array<{ start: number; end: number }> }> = [];
  for (let r = 0; r < bodyRows; r++) {
    const values = Array.from({ length: cols }, () => pick(VALUES));
    const start = doc.length;
    const cells: Array<{ start: number; end: number }> = [];
    let cursor = start + indent.length + (edge ? 1 + pad.length : 0);
    values.forEach((v, i) => {
      cells.push({ start: cursor, end: cursor + v.length });
      cursor += v.length + (i < values.length - 1 ? pad.length * 2 + 1 : 0);
    });
    doc += line(values);
    rows.push({ start, end: doc.length, cells });
    doc += eol;
  }
  doc += `${eol}Tail.${eol}`;
  return { doc, rows };
}

describe("property: a table-safe anchor binds to its own row on create, read and Accept", () => {
  it("holds over 500 seeded tables", () => {
    const rand = mulberry32(1172);
    let anchored = 0;
    let refused = 0;
    for (let n = 0; n < 500; n++) {
      const { doc, rows } = generate(rand);
      const row = rows[Math.floor(rand() * rows.length)]!;
      const cell = row.cells[Math.floor(rand() * row.cells.length)]!;
      const res = tableSafeAnchor(doc, cell);
      const ctx = `seed 1172 case ${n}\n${doc}`;
      if (res.status !== "anchor") {
        expect(res.status, ctx).toBe("ambiguous");
        // The bare cell text then repeats in the table, and create refuses it.
        const added = computeAddMarker(
          doc,
          { type: "comment", baseVersionId: "", anchor: { quote: doc.slice(cell.start, cell.end), spliceByteOffset: cell.start }, payload: { text: "?" } } as AddMarkerBody,
          STAMP,
          "t.md",
        );
        expect(added.ok, ctx).toBe(false);
        refused += 1;
        continue;
      }
      expect(res.start >= row.start && res.end <= row.end, ctx).toBe(true);
      const added = computeAddMarker(
        doc,
        { type: "suggestion", baseVersionId: "", anchor: { quote: res.quote, spliceByteOffset: res.start }, payload: { op: "replace", replacement: "ZZ" } } as AddMarkerBody,
        STAMP,
        "t.md",
      );
      if (!added.ok) throw new Error(`${ctx}\ncreate refused: ${JSON.stringify(added)}`);
      const marker = parseMarkers(added.newContent).annotations[0]!;
      const resolved = resolveAnchor(added.newContent, res.quote, findCommentRegions(added.newContent), {
        minSurvivingFraction: 1,
        nearOffset: marker.spliceByteOffset,
      });
      expect(resolved.offset, ctx).toBe(res.end);
      expect(buildReadResult("t.md", added.newContent, "v").markers[0]?.orphaned, ctx).toBeUndefined();
      const decided = computeDecideSuggestion(added.newContent, marker.id, "accept", STAMP);
      expect(decided.ok && decided.newContent, ctx).toBe(doc.slice(0, res.start) + "ZZ" + doc.slice(res.end));
      anchored += 1;
    }
    // The generator must exercise both outcomes, or the property is vacuous.
    expect(anchored).toBeGreaterThan(100);
    expect(refused).toBeGreaterThan(20);
  });
});

describe("review round", () => {
  it("CRLF: a selection through a row's \\r\\n still ends on that row", () => {
    const doc = "| a | b |\r\n| - | - |\r\n| x | 1 |\r\n| y | 2 |\r\n\r\nTail\r\n";
    const start = doc.indexOf("| y | 2 |");
    expect(tableSafeAnchor(doc, { start, end: start + "| y | 2 |\r\n".length })).toMatchObject({ rule: "row", quote: "| y | 2 |" });
  });

  it("a block of pipe lines with no delimiter row is not a table", () => {
    const doc = "- use a | b\n- use a | c\n";
    expect(tableSpanAt(doc, 0)).toBeNull();
    expect(tableSafeAnchor(doc, { start: 2, end: 7 }).status).toBe("not_in_table");
  });

  it("the table starts at its header, not at a pipe line above it", () => {
    const doc = "## Pros | Cons\n| Pros | Cons |\n| ---- | ---- |\n| fast | big  |\n";
    expect(tableSpanAt(doc, doc.indexOf("fast"))).toEqual({ start: doc.indexOf("| Pros"), end: doc.length - 1 });
    expect(tableSpanAt(doc, 0)).toBeNull();
  });

  it("a read over thousands of stacked suggestions walks the stack once", () => {
    const rows = Array.from({ length: 300 }, (_, i) => `| R${i} | Yes |`).join("\n");
    const marker = (i: number) =>
      `<!-- @draftmesh{"type":"suggestion","id":"s-${i}","author":"a","anchor":"${i === 0 ? "Yes" : `R${i} |`}","payload":{"op":"replace","replacement":"x"}} -->`;
    const doc = `| ID | Must |\n| -- | ---- |\n${rows}\n${Array.from({ length: 2000 }, (_, i) => marker(i)).join("\n")}\n`;
    const read = buildReadResult("big.md", doc, "v");
    // Every marker in the stack follows the table: "Yes" repeats in it, a row id does not.
    expect(read.markers.find((m) => m.id === "s-299")?.orphaned).toBeUndefined();
    expect(read.markers.find((m) => m.id === "s-0")?.orphaned).toBe(true);
    expect(read.markers.filter((m) => m.orphaned === true).map((m) => m.id)).toEqual(
      read.markers.filter((m) => Number(m.id.slice(2)) === 0 || Number(m.id.slice(2)) >= 300).map((m) => m.id),
    );
  });
});

describe("tableCellAt (#1172 Unit 2)", () => {
  const SOURCE = "Intro.\n\n| ID  | Note      |\n| --- | --- |\n| R1  | a \\| b    |\n| R2  |\n";

  it("returns the cell's trimmed content span, its column and the row's cell counts", () => {
    const at = SOURCE.indexOf("a \\| b");
    const cell = tableCellAt(SOURCE, at + 1);
    expect(cell).not.toBeNull();
    expect(SOURCE.slice(cell!.contentStart, cell!.contentEnd)).toBe("a \\| b");
    expect(SOURCE.slice(cell!.rowStart, cell!.rowEnd)).toBe("| R1  | a \\| b    |");
    expect(cell!.column).toBe(1);
    expect(cell!.rowCellCount).toBe(2);
    expect(cell!.headerCellCount).toBe(2);
  });

  it("reports a ragged row's own cell count, and is null on the delimiter row or outside a table", () => {
    expect(tableCellAt(SOURCE, SOURCE.indexOf("R2"))?.rowCellCount).toBe(1);
    expect(tableCellAt(SOURCE, SOURCE.indexOf("---"))).toBeNull();
    expect(tableCellAt(SOURCE, SOURCE.indexOf("Intro"))).toBeNull();
  });
});

describe("tableSafeAnchor and marker comments (#1172 Unit 2 review)", () => {
  it("never picks a cell or row that holds a marker", () => {
    const marker = '<!-- @draftmesh{"type":"comment","id":"c1"} -->';
    const source = `| ID | Done |\n| --- | --- |\n| R1 | ${marker}Yes |\n| R2 | Yes |\n`;
    const at = source.indexOf("Yes");
    const result = tableSafeAnchor(source, { start: at, end: at + 3 });
    expect(result.status).toBe("ambiguous");
    const r2 = source.indexOf("R2");
    expect(tableSafeAnchor(source, { start: r2, end: r2 + 2 })).toMatchObject({ status: "anchor", quote: "R2" });
  });
});

describe("tableRowCells / isTableDelimiterLine (#1172 Unit 3)", () => {
  it("splits a row line the way tableCellAt does: padding trimmed, \\| kept, edge pipes optional", () => {
    expect(tableRowCells("| R2 | Guest links expire | No |")).toEqual(["R2", "Guest links expire", "No"]);
    expect(tableRowCells("R2 | a \\| b |  ")).toEqual(["R2", "a \\| b"]);
    expect(tableRowCells("|  | x |\r")).toEqual(["", "x"]);
  });

  it("knows a delimiter row from a body row", () => {
    expect(isTableDelimiterLine("| --- | :-: | --: |")).toBe(true);
    expect(isTableDelimiterLine("--- | ---")).toBe(true);
    expect(isTableDelimiterLine("---")).toBe(false);
    expect(isTableDelimiterLine("| R2 | No |")).toBe(false);
  });
});
