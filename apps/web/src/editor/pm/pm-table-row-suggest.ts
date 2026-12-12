// #1172 Unit 6 (spec table-editing-and-row-anchors D9, Suggest column):
// "insert row below" and "delete row" as suggestions on an editable table.
//
// - Insert: anchor = the row line, op `insert`, replacement = EOL + the new
//   row line. The daemon inserts after the quote, so the new line lands
//   between the row line and its own EOL. Below the HEADER the anchor is the
//   delimiter row instead: inserting after the header line would put the new
//   row above the delimiter and break the table.
// - Delete: anchor = EOL + the row line (the preceding line's EOL, so the
//   line vanishes cleanly even when it is the table's last), op `delete`.
//
// Both quotes must occur once in the table (D3/D4, `tableSafeAnchor` answering
// the row rule) and never carry marker bytes. Pure: no DOM, no view.
import type { Node as PMNode } from "@tiptap/pm/model";
import { findCommentRegions, tableRowCells, tableSafeAnchor, tableSpanAt, type TableSpan } from "@draftmesh/contracts";

import type { AnchorHint } from "../../workspaces/selection-anchor";
import { rowLineStaysInTable } from "./pm-island-anchor";
import {
  TABLE_AMBIGUOUS_ROW_REASON,
  TABLE_CELL_CANNOT_WRITE_REASON,
  TABLE_CELL_ONE_LINE,
  TABLE_HEADER_ROW_REASON,
  TABLE_ROW_HAS_MARKER_REASON,
  escapeCellText,
  unescapeCellText,
} from "./pm-table-cell-text";
import { tableBlocksIn } from "./pm-table-paint";
import type { TableRowInfo } from "./pm-table-view";

/** A table row located in the source. Offsets are JS-string indices into `source`. */
export interface TableRowSourceSpan {
  table: TableSpan;
  /** The row line, no EOL, no `\r`. */
  rowStart: number;
  rowEnd: number;
  /**
   * The EOL that precedes the row line. The header row has none inside the
   * table, so for it this is the header line's own terminator (the delimiter
   * row always follows it).
   */
  eol: "\n" | "\r\n";
  isHeader: boolean;
  /** Unescaped display text per header column. */
  headerCells: string[];
}

/** The [start, end) of each line of `source` in [from, to), `end` before any `\r`. */
function linesIn(source: string, from: number, to: number): Array<{ start: number; end: number }> {
  const lines: Array<{ start: number; end: number }> = [];
  let start = from;
  while (start <= to) {
    const nl = source.indexOf("\n", start);
    const rawEnd = nl === -1 || nl > to ? to : nl;
    const end = rawEnd > start && source[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
    lines.push({ start, end });
    if (nl === -1 || nl >= to) break;
    start = nl + 1;
  }
  return lines;
}

/**
 * Where the row `info` names sits in `source`: the table holding
 * `info.tablePos` (located by its own bytes, `tableBlocksIn`), then its line
 * (header = line 0, body row r = line r + 1; line 1 is the delimiter row).
 * Null when that table is not found in `source` (stale) or the line is not a
 * row of a GFM table there: the caller shows TABLE_MOVED_REASON.
 */
export function tableRowSourceSpan(doc: PMNode, source: string, info: TableRowInfo): TableRowSourceSpan | null {
  const block = tableBlocksIn(doc, source).find((b) => b.pos === info.tablePos);
  if (block === undefined || info.rowIndex < 0 || info.rowIndex >= block.node.childCount) return null;
  // `block.from` is where the header row's bytes begin, which is after the
  // table's indent (the header's mdLead carries none; md-to-pm.ts reads the
  // indent of every other row, but the header's sits before the table slice).
  // The row lines, the header's included, start at their real line start, so
  // an indented table's header is the line `tableSpanAt` reports.
  const headerStart = source.lastIndexOf("\n", block.from - 1) + 1;
  if (!/^[ \t]*$/.test(source.slice(headerStart, block.from))) return null;
  const lines = linesIn(source, headerStart, block.to);
  const lineIndex = info.rowIndex === 0 ? 0 : info.rowIndex + 1;
  const line = lines[lineIndex];
  const headerLine = lines[0];
  if (line === undefined || headerLine === undefined) return null;
  const table = tableSpanAt(source, line.start);
  if (table === null || table.start !== headerLine.start) return null;
  const isHeader = info.rowIndex === 0;
  let eol: "\n" | "\r\n";
  if (isHeader) {
    eol = source[headerLine.end] === "\r" ? "\r\n" : "\n";
  } else {
    if (source[line.start - 1] !== "\n") return null;
    eol = source[line.start - 2] === "\r" ? "\r\n" : "\n";
  }
  const headerCells = tableRowCells(source.slice(headerLine.start, headerLine.end)).map(unescapeCellText);
  return { table, rowStart: line.start, rowEnd: line.end, eol, isHeader, headerCells };
}

/** What the composer's typed row yields: the insert payload, null while every cell is empty, or a refusal with its reason. */
export type RowSuggestionOutcome = { op: "insert"; replacement: string } | { refused: string } | null;

export type TableRowSuggestTarget =
  | {
      ok: true;
      kind: "insert";
      anchor: AnchorHint;
      header: string[];
      /** "" per column: the composer starts from an empty row. */
      cells: string[];
      toPayload: (cells: string[]) => RowSuggestionOutcome;
    }
  | {
      ok: true;
      kind: "delete";
      anchor: AnchorHint;
      header: string[];
      /** The row's cells, unescaped. */
      cells: string[];
      payload: { op: "delete" };
    }
  | { ok: false; reason: string };

interface RowShape {
  lead: string;
  trail: string;
  pads: Array<{ before: string; after: string }>;
}

/** The row line's lead, trail and per-cell padding, split on unescaped `|` the way the contracts' row split does. */
function rowShape(line: string): RowShape {
  const pipes: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") {
      i += 1;
      continue;
    }
    if (line[i] === "|") pipes.push(i);
  }
  const isSpace = (ch: string | undefined): boolean => ch === " " || ch === "\t";
  let first = 0;
  while (first < line.length && isSpace(line[first])) first += 1;
  let last = line.length;
  while (last > first && isSpace(line[last - 1])) last -= 1;
  const bounds: number[] = [];
  if (pipes[0] !== first) bounds.push(first - 1);
  bounds.push(...pipes);
  if (pipes[pipes.length - 1] !== last - 1) bounds.push(last);
  const pads: Array<{ before: string; after: string }> = [];
  for (let k = 0; k + 1 < bounds.length; k++) {
    const start = bounds[k]! + 1;
    const end = bounds[k + 1]!;
    let contentStart = start;
    while (contentStart < end && isSpace(line[contentStart])) contentStart += 1;
    let contentEnd = end;
    while (contentEnd > contentStart && isSpace(line[contentEnd - 1])) contentEnd -= 1;
    pads.push({ before: line.slice(start, contentStart), after: line.slice(contentEnd, end) });
  }
  const leadEnd = bounds[0]! + 1;
  const trailStart = bounds[bounds.length - 1]!;
  return { lead: line.slice(0, leadEnd), trail: line.slice(trailStart), pads };
}

/**
 * The anchor and payload for inserting a row below `span`'s row, or deleting
 * it, as a suggestion (spec D9). Refused when the row line repeats in the
 * table or carries a marker (D3/D4), and for deleting the header.
 */
export function tableRowSuggestTarget(
  source: string,
  span: TableRowSourceSpan,
  kind: "insert" | "delete",
): TableRowSuggestTarget {
  if (kind === "delete" && span.isHeader) return { ok: false, reason: TABLE_HEADER_ROW_REASON };
  const regions = findCommentRegions(source);
  const { rowStart, rowEnd, eol } = span;
  const precedingEol = span.isHeader ? 0 : eol.length;
  if (regions.some((r) => r.start < rowEnd && r.end > rowStart - precedingEol)) {
    return { ok: false, reason: TABLE_ROW_HAS_MARKER_REASON };
  }
  const rowLine = source.slice(rowStart, rowEnd);
  const unique = (start: number, end: number): boolean => {
    const result = tableSafeAnchor(source, { start, end }, regions);
    return result.status === "anchor" && result.start === start && result.end === end;
  };
  if (!unique(rowStart, rowEnd)) return { ok: false, reason: TABLE_AMBIGUOUS_ROW_REASON };
  const header = span.headerCells;

  if (kind === "delete") {
    return {
      ok: true,
      kind: "delete",
      anchor: { quote: eol + rowLine, spliceByteOffset: rowStart - eol.length },
      header,
      cells: tableRowCells(rowLine).map(unescapeCellText),
      payload: { op: "delete" },
    };
  }

  // Below the header the new row must follow the delimiter row.
  let anchor: AnchorHint = { quote: rowLine, spliceByteOffset: rowStart };
  if (span.isHeader) {
    const delimiterStart = rowEnd + eol.length;
    const nl = source.indexOf("\n", delimiterStart);
    let delimiterEnd = nl === -1 ? source.length : nl;
    if (delimiterEnd > delimiterStart && source[delimiterEnd - 1] === "\r") delimiterEnd -= 1;
    if (!unique(delimiterStart, delimiterEnd)) return { ok: false, reason: TABLE_AMBIGUOUS_ROW_REASON };
    anchor = { quote: source.slice(delimiterStart, delimiterEnd), spliceByteOffset: delimiterStart };
  }

  const shape = rowShape(rowLine);
  const toPayload = (cells: string[]): RowSuggestionOutcome => {
    if (cells.some((c) => /[\r\n]/.test(c))) return { refused: TABLE_CELL_ONE_LINE };
    if (cells.every((c) => c.trim() === "")) return null;
    const contents = header.map((_h, i) => escapeCellText((cells[i] ?? "").trim()));
    const written = contents.map((content, i) => {
      const pad = shape.pads[i] ?? { before: " ", after: " " };
      return pad.before + content + pad.after;
    });
    let lead = shape.lead;
    let trail = shape.trail;
    // The serializer's edge-pipe rule (renderTableRow): a pipe-less row
    // whose first or last cell is blank gets that edge pipe, or the cell
    // would vanish.
    if (!lead.includes("|") && contents[0]!.trim() === "") lead += "|";
    if (!trail.includes("|") && contents.at(-1)!.trim() === "") trail = "|" + trail;
    const newRow = lead + written.join("|") + trail;
    if (!rowLineStaysInTable(source, span.table, false, header.length, newRow)) {
      return { refused: TABLE_CELL_CANNOT_WRITE_REASON };
    }
    return { op: "insert", replacement: eol + newRow };
  };
  return { ok: true, kind: "insert", anchor, header, cells: header.map(() => ""), toPayload };
}
