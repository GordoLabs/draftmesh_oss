// #1172 Unit 4: where the suggestion and focused-anchor cues land in an
// EDITABLE table (a `table` node, Edit mode) — the table-node counterpart of
// pm-island-paint.ts, which paints a table island.
//
// A cell is a textblock, so a cell quote is found by the ordinary textblock
// walks (pm-suggestion-decor, pm-focused-anchor). A row-line anchor (`| R3 |
// … | Yes |`, or several lines) is not in any textblock's text: the rendered
// cells never show the pipes. So, as on Read and on an island, the cue goes on
// the cells of the row(s) it covers. These helpers locate that table and those
// cells by the table's own bytes, never by searching for a quote.
import type { Node as PMNode } from "@tiptap/pm/model";

import { computeBlocks } from "../block-model";
import { serializeTableNode } from "./pm-block-serialize";

/** An editable table in `doc`, with the [from, to) of its bytes in `source`. */
export interface TableBlock {
  /** PM position at the table node. */
  pos: number;
  node: PMNode;
  from: number;
  to: number;
}

/**
 * Every top-level table node of `doc`, located in `source` by its own bytes.
 * These cues are rebuilt only from a fresh projection (mount, or a
 * re-projection), where a table serializes to exactly its source (cheaply:
 * its rows are cached since the projection's probe). A top-level table is
 * always a whole top-level block of `source` (md-to-pm.ts projects one only
 * from a slice that is exactly one table), so it is located at an occurrence
 * of its text that starts a top-level block, searched for after the previous
 * table (tables keep their order). Another copy of its text can sit inside
 * an island or inside a list item (#1457: an item's table at the same indent
 * as a later top-level one reads as the same bytes), and neither ever starts
 * a top-level block. A table nested in a list item is not painted. A table
 * not found (a stale doc) is left out: painted nothing rather than painted on
 * the wrong cells.
 */
export function tableBlocksIn(doc: PMNode, source: string): TableBlock[] {
  const tables: TableBlock[] = [];
  let pos = 0;
  let cursor = 0;
  // Where each top-level block of `source` starts: parsed on the first table.
  let blockStarts: Set<number> | null = null;
  for (let i = 0; i < doc.childCount; i++) {
    const node = doc.child(i);
    if (node.type.name === "table") {
      let text: string;
      try {
        text = serializeTableNode(node);
      } catch {
        // A table that cannot be written (the editor reports it) gets no cue.
        pos += node.nodeSize;
        continue;
      }
      blockStarts ??= new Set(computeBlocks(source).map((block) => block.from));
      let from = source.indexOf(text, cursor);
      while (from !== -1 && !blockStarts.has(from)) from = source.indexOf(text, from + 1);
      if (from !== -1) {
        tables.push({ pos, node, from, to: from + text.length });
        cursor = from + text.length;
      }
    } else if (node.type.name === "opaqueBlock" || node.type.name === "pendingBlock") {
      // #1460 U4: a still-pending block (pm-hydrate.ts) holds its slice the
      // same way, so a table text repeated inside one is never matched here.
      const { rawText, sourceFrom } = node.attrs as { rawText?: unknown; sourceFrom?: unknown };
      if (typeof rawText === "string" && typeof sourceFrom === "number" && source.startsWith(rawText, sourceFrom)) {
        cursor = Math.max(cursor, sourceFrom + rawText.length);
      }
    }
    pos += node.nodeSize;
  }
  return tables;
}

/** The PM range of the content of cell `column` in row `row` (0 = header), or null when the table has no such cell. */
export function tableCellContentRange(table: TableBlock, row: number, column: number): { from: number; to: number } | null {
  if (row < 0 || row >= table.node.childCount) return null;
  const rowNode = table.node.child(row);
  if (column < 0 || column >= rowNode.childCount) return null;
  let at = table.pos + 1;
  for (let r = 0; r < row; r++) at += table.node.child(r).nodeSize;
  at += 1;
  for (let c = 0; c < column; c++) at += rowNode.child(c).nodeSize;
  const from = at + 1;
  return { from, to: from + rowNode.child(column).content.size };
}

/**
 * The rows (0 = header) whose source lines [from, to) touches inside `table`.
 * The table's second line is its delimiter row, which has no PM row.
 */
export function tableRowsCovering(table: TableBlock, source: string, from: number, to: number): number[] {
  const slice = source.slice(table.from, table.to);
  const lineOf = (offset: number): number => {
    const local = Math.max(0, Math.min(offset - table.from, slice.length));
    let line = 0;
    for (let i = slice.indexOf("\n"); i !== -1 && i < local; i = slice.indexOf("\n", i + 1)) line++;
    return line;
  };
  const rows: number[] = [];
  const last = lineOf(Math.max(from, to - 1));
  for (let line = lineOf(from); line <= last; line++) {
    if (line === 1) continue;
    const row = line === 0 ? 0 : line - 1;
    if (row < table.node.childCount) rows.push(row);
  }
  return rows;
}
