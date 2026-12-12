// #1187: selections inside a source-only island (a table, a code block) on the
// ProseMirror surfaces. The island's NodeView swallows every event, so PM's own
// selection never follows a drag across a table's cells: `pmSelectionToAnchor`
// sees a collapsed or unmappable range and the selection menu used to grey
// every verb with no reason at all. These helpers notice that the native DOM
// selection sits inside one island, so the menu can say why Suggest is locked
// and still offer Comment and Ask, anchored to the table itself.
//
// Pure apart from reading the DOM nodes handed in: no view, no network.
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  findCommentRegions,
  tableCellAt,
  tableSafeAnchor,
  tableSpanAt,
  type TableCellAt,
  type TableSpan,
} from "@draftmesh/contracts";

import { domSelectionToAnchor, type AnchorHint } from "../../workspaces/selection-anchor";
import { anchorFromBlockRange, tableSafeCommentAnchor } from "../anchor-hints";
import { islandLockedReason, leadingSpaceLength, redlinableTableAt } from "./pm-islands";
import { parseBlockMdast } from "./pm-mdast";
import {
  TABLE_AMBIGUOUS_ROW_REASON,
  TABLE_CELL_CANNOT_WRITE_REASON,
  TABLE_MOVED_REASON,
  TABLE_ROW_HAS_MARKER_REASON,
  TABLE_SELECT_ONE_CELL_REASON,
  escapeCellText,
  unescapeCellText,
} from "./pm-table-cell-text";

export interface IslandSelection {
  kind: string;
  rawText: string;
  sourceFrom: number;
}

/** The island whose rendered CONTENT holds `node` — never its notice or button chrome. */
function closestIsland(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : (node?.parentElement ?? null);
  return el?.closest(".pm-island-content")?.closest<HTMLElement>(".pm-island") ?? null;
}

/**
 * The island holding BOTH endpoints of `sel` in its rendered content, when
 * `root` (the PM view's DOM) contains it — else null. A selection that starts
 * in prose and ends in a table is not an island selection; PM's own anchor path
 * judges that one. Nor is one made in the island's notice or button text.
 */
export function islandElementForSelection(sel: Selection | null, root: HTMLElement): HTMLElement | null {
  if (sel === null || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const start = closestIsland(range.startContainer);
  if (start === null || start !== closestIsland(range.endContainer)) return null;
  return root.contains(start) ? start : null;
}

/**
 * The opaqueBlock node rendered by `islandEl`, matched by nth occurrence (the
 * island's index among `root`'s `.pm-island` elements against the doc's
 * opaqueBlocks in document order) rather than by any parse-time index.
 */
export function islandNodeForElement(doc: PMNode, root: HTMLElement, islandEl: HTMLElement): IslandSelection | null {
  const index = Array.from(root.querySelectorAll(".pm-island")).indexOf(islandEl);
  if (index === -1) return null;
  let seen = 0;
  let found: PMNode | null = null;
  doc.descendants((node) => {
    if (found !== null) return false;
    if (node.type.name === "opaqueBlock") {
      if (seen === index) found = node;
      seen++;
      return false;
    }
    return true;
  });
  if (found === null) return null;
  const attrs = (found as PMNode).attrs as { kind?: unknown; rawText?: unknown; sourceFrom?: unknown };
  return {
    kind: typeof attrs.kind === "string" ? attrs.kind : "opaque",
    rawText: typeof attrs.rawText === "string" ? attrs.rawText : "",
    sourceFrom: typeof attrs.sourceFrom === "number" ? attrs.sourceFrom : 0,
  };
}

/** Start of the occurrence of `rawText` in `source` nearest `sourceFrom`, or -1. */
function nearestOccurrence(source: string, rawText: string, sourceFrom: number): number {
  if (rawText.length === 0) return -1;
  let best = -1;
  let bestDist = Infinity;
  for (let idx = source.indexOf(rawText); idx !== -1; idx = source.indexOf(rawText, idx + 1)) {
    const dist = Math.abs(idx - sourceFrom);
    if (dist < bestDist) {
      bestDist = dist;
      best = idx;
    }
  }
  return best;
}

/**
 * The anchor a Comment or Ask on an island selection is written against.
 * The island is located in `source` by its verbatim bytes (its parse-time
 * `sourceFrom` only breaks ties, since it can go stale). A selection that maps
 * cleanly inside those bytes, clear of any marker comment, quotes exactly what
 * was selected; anything else falls back to the whole block, as block-hover
 * commenting does. Null when the island's bytes are no longer in `source`.
 *
 * The fine path also needs the island to sit where it was parsed: its cells'
 * `data-sourcepos` are parse-time offsets, and in Edit mode the NodeView is not
 * rebuilt for the user's own edits, so text typed above the table shifts the
 * source under them. Sliced at stale offsets, a cell could quote its
 * neighbour; the whole block is the honest anchor then.
 */
export function islandCommentAnchor(
  sel: Selection | null,
  source: string,
  island: IslandSelection
): AnchorHint | null {
  const start = nearestOccurrence(source, island.rawText, island.sourceFrom);
  if (start === -1) return null;
  const end = start + island.rawText.length;
  const fine = start === island.sourceFrom ? domSelectionToAnchor(sel, source) : null;
  if (fine?.ok === true) {
    const from = fine.hint.spliceByteOffset;
    const to = from + fine.hint.quote.length;
    const touchesMarker = findCommentRegions(source).some((r) => r.start < to && r.end > from);
    // #1172 Unit 2: inside a table the quote must occur once in it (D3).
    if (from >= start && to <= end && !touchesMarker) return tableSafeCommentAnchor(source, fine.hint);
  }
  return anchorFromBlockRange(source, start, end);
}

/** The payload a cell suggestion submits. */
export type CellSuggestionPayload = { op: "replace"; replacement: string } | { op: "delete" };

/**
 * What the composer's typed text yields: a payload, null when nothing changed
 * or a line break was typed (the composer says so itself), or a refusal with
 * its reason when the row cannot carry the text as written (#1172 Unit 5).
 */
export type CellSuggestionOutcome = CellSuggestionPayload | { refused: string } | null;

export type IslandSuggestTarget =
  | {
      ok: true;
      /** What the marker is written against: the selection, the cell, or its row (spec D3). */
      anchor: AnchorHint;
      /** The text the composer starts from: the selected text or the cell's, with `\|` shown as `|`. */
      cellText: string;
      /** The payload for what the person typed, null when nothing changed or it can't go in a cell, or the reason the row can't carry it. */
      toPayload: (typed: string) => CellSuggestionOutcome;
    }
  | { ok: false; reason: string };

// #1172 Unit 5: the cell-text bytes and reasons moved to pm-table-cell-text.ts
// (the type-over flush needs them without this module's DOM selection code);
// re-exported so existing importers keep working.
export {
  TABLE_AMBIGUOUS_ROW_REASON,
  TABLE_CELL_CANNOT_WRITE_REASON,
  TABLE_CELL_ONE_LINE,
  TABLE_MOVED_REASON,
  TABLE_ROW_HAS_MARKER_REASON,
  TABLE_SELECT_ONE_CELL_REASON,
  escapeCellText,
  unescapeCellText,
} from "./pm-table-cell-text";

/**
 * #1172 Unit 2 (spec D5): Suggest edit on a selection inside one cell of a
 * table island, before tables are editable. The selection maps to source the
 * same way {@link islandCommentAnchor}'s fine path does (and only while the
 * island sits where it was parsed), then takes the table-safe anchor
 * ({@link tableCellSuggestTarget}).
 *
 * Anything else (a code block, a selection across cells or rows, a ragged or
 * unrecognised table, a row that repeats) answers the reason Suggest stays
 * dimmed. `canEditInCodeView` picks the fix that reason offers.
 */
export function islandSuggestTarget(
  sel: Selection | null,
  source: string,
  island: IslandSelection,
  canEditInCodeView: boolean
): IslandSuggestTarget {
  if (island.kind !== "Table") return { ok: false, reason: islandLockedReason(island.kind, canEditInCodeView) };
  const start = nearestOccurrence(source, island.rawText, island.sourceFrom);
  if (start === -1 || start !== island.sourceFrom) return { ok: false, reason: TABLE_MOVED_REASON };
  const end = start + island.rawText.length;
  const table = redlinableTableAt(source, start + leadingSpaceLength(island.rawText));
  if (table === null || table.end > end) {
    return { ok: false, reason: islandLockedReason(island.kind, canEditInCodeView) };
  }
  const fine = domSelectionToAnchor(sel, source);
  if (!fine.ok) return { ok: false, reason: TABLE_SELECT_ONE_CELL_REASON };
  return tableCellSuggestTarget(source, fine.hint.spliceByteOffset, fine.hint.spliceByteOffset + fine.hint.quote.length, table);
}

/**
 * #1172 Unit 5: Suggest edit on a selection inside an editable `table` node
 * (Suggesting projects admitted tables as nodes, so the island path above no
 * longer sees them). `hint` is the PM selection mapped to source
 * (`pmSelectionToAnchor`). Null when the selection does not start on a table
 * row, or runs out of its table: the ordinary prose composer applies.
 * Otherwise the same cell rule as the island path, so a cell is redlined the
 * same way whichever projection shows it.
 */
export function pmTableSuggestTarget(source: string, hint: AnchorHint, canEditInCodeView: boolean): IslandSuggestTarget | null {
  const start = hint.spliceByteOffset;
  const end = start + hint.quote.length;
  const span = tableSpanAt(source, start);
  if (span === null || end > span.end) return null;
  const table = redlinableTableAt(source, span.start);
  if (table === null) return { ok: false, reason: islandLockedReason("Table", canEditInCodeView) };
  return tableCellSuggestTarget(source, start, end, table);
}

/**
 * The shared cell rule (spec D3/D5) for a source selection [from, to) inside
 * `table`, whichever surface made it:
 *
 * - the selected text or the whole cell, when either occurs once in the
 *   table: the payload replaces that quote with the typed text;
 * - else the row line: the payload is the row with the cell's content span
 *   swapped for the typed text, so the padding and the other cells keep
 *   their bytes.
 *
 * A selection across cells or rows, one touching a marker, or a row that
 * repeats (or carries a marker) answers the reason Suggest stays dimmed.
 */
export function tableCellSuggestTarget(source: string, selFrom: number, selTo: number, table: TableSpan): IslandSuggestTarget {
  const regions = findCommentRegions(source);
  // A rendered `|` maps to the source `|` after its backslash: never split a
  // `\|` pair, or the replacement would leave a bare pipe that splits the cell.
  let from = selFrom;
  let to = selTo;
  if (from > 0 && source[from - 1] === "\\" && source[from] === "|") from -= 1;
  if (to > 0 && source[to - 1] === "\\" && source[to] === "|") to += 1;
  if (from < table.start || to > table.end || regions.some((r) => r.start < to && r.end > from)) {
    return { ok: false, reason: TABLE_SELECT_ONE_CELL_REASON };
  }
  const cell = tableCellAt(source, from, regions);
  if (cell === null || to > cell.rowEnd || from < cell.contentStart || to > cell.contentEnd) {
    return { ok: false, reason: TABLE_SELECT_ONE_CELL_REASON };
  }
  const result = tableSafeAnchor(source, { start: from, end: to }, regions);
  if (result.status !== "anchor" || result.rule === "rows") {
    const rowHasMarker = regions.some((r) => r.start < cell.rowEnd && r.end > cell.rowStart);
    return { ok: false, reason: rowHasMarker ? TABLE_ROW_HAS_MARKER_REASON : TABLE_AMBIGUOUS_ROW_REASON };
  }

  const shown = result.rule === "selection" ? result.quote : source.slice(cell.contentStart, cell.contentEnd);
  const cellText = unescapeCellText(shown);
  const anchor: AnchorHint = { quote: result.quote, spliceByteOffset: result.start };
  const toPayload = (typed: string): CellSuggestionOutcome => {
    if (typed === cellText || /[\r\n]/.test(typed)) return null;
    const bytes = escapeCellText(typed);
    // #1172 Unit 5: the row as Accept would leave it must still read as a row
    // of this table with its cell count (a blanked edge cell of a pipe-less
    // row vanishes; `# ` typed into a pipe-less first cell ends the table).
    const [from, to] = result.rule === "selection" ? [result.start, result.end] : [cell.contentStart, cell.contentEnd];
    const newRow = source.slice(cell.rowStart, from) + bytes + source.slice(to, cell.rowEnd);
    if (!rowStaysInTable(source, cell, newRow)) return { refused: TABLE_CELL_CANNOT_WRITE_REASON };
    if (result.rule !== "row") return bytes === "" ? { op: "delete" } : { op: "replace", replacement: bytes };
    return { op: "replace", replacement: newRow };
  };
  return { ok: true, anchor, cellText, toPayload };
}

/**
 * `newRow` (the edited row's line, no "\n") still parses as a row of the
 * table with the header's cell count. GFM reads each body row from its own
 * line against the header, so the header, the delimiter row and this row
 * make a table that reads exactly as the row does in the whole one; an
 * edited header is checked with the delimiter row alone.
 */
function rowStaysInTable(source: string, cell: TableCellAt, newRow: string): boolean {
  return rowLineStaysInTable(source, cell.table, cell.rowStart === cell.table.start, cell.headerCellCount, newRow);
}

/**
 * The check behind {@link rowStaysInTable}, for a row line not yet in the
 * source (#1172 Unit 6: a row inserted below another). `isHeader` says
 * whether `newRow` replaces the header row; otherwise it is read as a body
 * row of `table` against its header and delimiter row.
 */
export function rowLineStaysInTable(
  source: string,
  table: TableSpan,
  isHeader: boolean,
  headerCellCount: number,
  newRow: string,
): boolean {
  const headerEnd = source.indexOf("\n", table.start);
  if (headerEnd === -1 || headerEnd >= table.end) return false;
  const delimiterEnd = source.indexOf("\n", headerEnd + 1);
  const header = source.slice(table.start, headerEnd).replace(/\r$/, "");
  const delimiter = source.slice(headerEnd + 1, delimiterEnd === -1 ? table.end : Math.min(delimiterEnd, table.end)).replace(/\r$/, "");
  const md = isHeader ? `${newRow}\n${delimiter}` : `${header}\n${delimiter}\n${newRow}`;
  const root = parseBlockMdast(md);
  const parsed = root.children.length === 1 && root.children[0]!.type === "table" ? root.children[0] : null;
  if (parsed === null || parsed.children.length !== (isHeader ? 1 : 2)) return false;
  return parsed.children.every((row) => row.children.length === headerCellCount);
}
