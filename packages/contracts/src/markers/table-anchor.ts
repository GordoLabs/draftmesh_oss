import { findCommentRegions, type CommentRegion } from "./anchor.js";
import { TABLE_DELIMITER_RE } from "./heading-match.js";

// ---------------------------------------------------------------------------
// Table-safe anchoring (#1172 slice 1, spec table-editing-and-row-anchors D3/D4).
//
// A marker on a table cell is placed on its own line AFTER the whole table
// (`resolveTableSafeOffset`), and every later resolution takes the occurrence
// of its quote whose end is nearest at or before the marker (`nearOffset`).
// So a quote that repeats inside the table resolves to its LAST copy there,
// whichever copy was selected. Uniqueness within the table is therefore the
// whole requirement: the rules below pick a quote that occurs exactly once in
// the table's lines, and the engine refuses (create) or stales (read, Accept)
// a quote that does not.
//
// A table is a GFM header row plus delimiter row and the `|` lines after them,
// inside the contiguous block of `|` lines `resolveTableSafeOffset` walks past.
// Lines that hold only marker comments are never rows. Prose, list items and
// headings that merely contain a `|` are not tables, and are left alone.
// ---------------------------------------------------------------------------

/** A table's rows: `start` is the first row's line start, `end` the last row's line end (before its "\n"). */
export interface TableSpan {
  start: number;
  end: number;
}

interface Line {
  start: number;
  /** Exclusive, before the "\n". A trailing "\r" is excluded too. */
  end: number;
}

function lineAt(source: string, offset: number): Line & { next: number } {
  const start = source.lastIndexOf("\n", offset - 1) + 1;
  const nl = source.indexOf("\n", offset);
  const rawEnd = nl === -1 ? source.length : nl;
  const end = rawEnd > start && source[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
  return { start, end, next: nl === -1 ? source.length : nl + 1 };
}

/** The region holding `idx`, or null. `regions` is in document order (as `findCommentRegions` returns it). */
function regionAt(regions: readonly CommentRegion[], idx: number): CommentRegion | null {
  let lo = 0;
  let hi = regions.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const region = regions[mid] as CommentRegion;
    if (idx < region.start) hi = mid - 1;
    else if (idx >= region.end) lo = mid + 1;
    else return region;
  }
  return null;
}

function inRegion(regions: readonly CommentRegion[], idx: number): boolean {
  return regionAt(regions, idx) !== null;
}

function skipSpaces(source: string, from: number, to: number): number {
  let i = from;
  while (i < to && (source[i] === " " || source[i] === "\t")) i += 1;
  return i;
}

/**
 * A non-blank line whose every non-space character sits in a comment region.
 * Jumps region to region rather than testing each character, so a read that
 * walks a stack of marker lines stays linear in the lines it visits.
 */
function isMarkerLine(source: string, line: Line, regions: readonly CommentRegion[]): boolean {
  let i = skipSpaces(source, line.start, line.end);
  if (i >= line.end) return false;
  while (i < line.end) {
    const region = regionAt(regions, i);
    if (region === null) return false;
    i = skipSpaces(source, region.end, line.end);
  }
  return true;
}

function hasPipe(source: string, line: Line): boolean {
  const at = source.indexOf("|", line.start);
  return at !== -1 && at < line.end;
}

function isPipeLine(source: string, line: Line, regions: readonly CommentRegion[]): boolean {
  return hasPipe(source, line) && !isMarkerLine(source, line, regions);
}

function isDelimiterRow(source: string, line: Line): boolean {
  return hasPipe(source, line) && TABLE_DELIMITER_RE.test(source.slice(line.start, line.end));
}

/**
 * The GFM table whose header or body rows include the line holding `offset`,
 * or null. The block of contiguous `|` lines is the extent
 * `resolveTableSafeOffset` walks; within it the table starts at a header row
 * followed by a delimiter row with the same cell count, so a heading, list or
 * prose line containing a `|` is never a table, nor a row of the one below it.
 */
export function tableSpanAt(
  source: string,
  offset: number,
  regions: readonly CommentRegion[] = findCommentRegions(source),
): TableSpan | null {
  const clamped = Math.max(0, Math.min(offset, source.length));
  const at = lineAt(source, clamped);
  if (!isPipeLine(source, at, regions)) return null;
  let first: Line & { next: number } = at;
  while (first.start > 0) {
    const prev = lineAt(source, first.start - 1);
    if (!isPipeLine(source, prev, regions)) break;
    first = prev;
  }
  let header: Line | null = null;
  for (let line = first; line.start <= at.start && line.next < source.length; ) {
    const next = lineAt(source, line.next);
    if (!isPipeLine(source, next, regions)) break;
    if (isDelimiterRow(source, next) && rowCells(source, line).length === rowCells(source, next).length) {
      header = line;
      break;
    }
    line = next;
  }
  if (header === null || header.start > at.start) return null;
  let last: Line & { next: number } = at;
  while (last.next < source.length) {
    const line = lineAt(source, last.next);
    if (!isPipeLine(source, line, regions)) break;
    last = line;
  }
  return { start: header.start, end: last.end };
}

/**
 * The table that a marker starting at `markerOffset` directly follows: the
 * marker begins its own line, and only marker lines separate that line from
 * the table's last row. Null otherwise.
 *
 * Every marker in one stack follows the same table, so a caller resolving
 * many markers passes one `cache` (keyed by line start) and the stack is
 * walked once in total rather than once per marker.
 */
export function tableBeforeMarker(
  source: string,
  markerOffset: number,
  regions: readonly CommentRegion[] = findCommentRegions(source),
  cache?: Map<number, TableSpan | null>,
): TableSpan | null {
  const clamped = Math.max(0, Math.min(markerOffset, source.length));
  let lineStart = source.lastIndexOf("\n", clamped - 1) + 1;
  for (let i = skipSpaces(source, lineStart, clamped); i < clamped; ) {
    const region = regionAt(regions, i);
    if (region === null) return null;
    i = skipSpaces(source, region.end, clamped);
  }
  const visited: number[] = [];
  let result: TableSpan | null = null;
  while (lineStart > 0) {
    const cached = cache?.get(lineStart);
    if (cached !== undefined) {
      result = cached;
      break;
    }
    visited.push(lineStart);
    const prev = lineAt(source, lineStart - 1);
    if (isPipeLine(source, prev, regions)) {
      result = tableSpanAt(source, prev.start, regions);
      break;
    }
    if (!isMarkerLine(source, prev, regions)) break;
    lineStart = prev.start;
  }
  if (cache !== undefined) for (const start of visited) cache.set(start, result);
  return result;
}

/** Occurrences of `quote` lying wholly inside `span`, outside comment regions. */
export function countQuoteInSpan(
  source: string,
  quote: string,
  span: TableSpan,
  regions: readonly CommentRegion[] = findCommentRegions(source),
): number {
  return countQuoteEndingIn(source, quote, span.start - 1, span.end, regions);
}

/** Occurrences of `quote` whose end falls in `(after, upTo]` and whose start is outside comment regions. */
function countQuoteEndingIn(
  source: string,
  quote: string,
  after: number,
  upTo: number,
  regions: readonly CommentRegion[],
): number {
  if (quote === "") return 0;
  let count = 0;
  let at = source.indexOf(quote, Math.max(0, after - quote.length + 1));
  while (at !== -1 && at + quote.length <= upTo) {
    if (at + quote.length > after && !inRegion(regions, at)) count += 1;
    at = source.indexOf(quote, at + 1);
  }
  return count;
}

/**
 * The read and Accept rule (D4): a marker that directly follows a table, whose
 * quote has more than one copy ending inside that table, cannot be told apart
 * from a marker on another copy, so its anchor is ambiguous. The copies
 * counted are exactly those nearest-before resolution can pick: any whose end
 * falls after the table's start and at or before the marker, which includes a
 * quote that runs into the last row's newline or crosses the table's top edge.
 * Create refuses the same shape, so the three paths agree.
 */
export function isAmbiguousTableQuote(
  source: string,
  quote: string | undefined,
  markerOffset: number,
  regions: readonly CommentRegion[] = findCommentRegions(source),
  cache?: Map<number, TableSpan | null>,
): boolean {
  if (quote === undefined || quote === "") return false;
  const table = tableBeforeMarker(source, markerOffset, regions, cache);
  return table !== null && countQuoteEndingIn(source, quote, table.start, markerOffset, regions) > 1;
}

/** The refusal detail a create, scoped write or carry answers for an ambiguous table quote. */
export const AMBIGUOUS_TABLE_QUOTE_DETAIL =
  "The quoted text appears more than once in this table, so the marker would attach to a different cell. Quote the whole row, or a longer passage that occurs once in the table.";

interface Cell {
  /** The segment between pipes. */
  start: number;
  end: number;
  /** The segment trimmed of spaces and tabs. */
  contentStart: number;
  contentEnd: number;
}

/** Cells of the row line [start, end), split on unescaped `|` (GFM: `\|` never splits, even in code). */
function rowCells(source: string, line: Line): Cell[] {
  const pipes: number[] = [];
  for (let i = line.start; i < line.end; i++) {
    if (source[i] === "\\") {
      i += 1;
      continue;
    }
    if (source[i] === "|") pipes.push(i);
  }
  let first = line.start;
  while (first < line.end && (source[first] === " " || source[first] === "\t")) first += 1;
  let last = line.end;
  while (last > first && (source[last - 1] === " " || source[last - 1] === "\t")) last -= 1;
  const bounds: number[] = [];
  if (pipes[0] !== first) bounds.push(first - 1);
  bounds.push(...pipes);
  if (pipes[pipes.length - 1] !== last - 1) bounds.push(last);
  const cells: Cell[] = [];
  for (let k = 0; k + 1 < bounds.length; k++) {
    const start = (bounds[k] as number) + 1;
    const end = bounds[k + 1] as number;
    let contentStart = start;
    while (contentStart < end && (source[contentStart] === " " || source[contentStart] === "\t")) contentStart += 1;
    let contentEnd = end;
    while (contentEnd > contentStart && (source[contentEnd - 1] === " " || source[contentEnd - 1] === "\t")) contentEnd -= 1;
    cells.push({ start, end, contentStart, contentEnd });
  }
  return cells;
}

/**
 * The cell contents of one table row line, trimmed of their padding, split
 * the way {@link tableCellAt} splits them (`\|` never splits). For a surface
 * that draws a row it does not hold in a source (#1172 Unit 3: the row as it
 * would read after Accept). `line` holds no "\n"; a trailing "\r" is dropped.
 */
export function tableRowCells(line: string): string[] {
  const end = line.endsWith("\r") ? line.length - 1 : line.length;
  return rowCells(line, { start: 0, end }).map((c) => line.slice(c.contentStart, c.contentEnd));
}

/** Whether `line` is a GFM delimiter row (`| --- | :-: |`, edge pipes optional). */
export function isTableDelimiterLine(line: string): boolean {
  return line.includes("|") ? TABLE_DELIMITER_RE.test(line) : false;
}

/** A table cell located by {@link tableCellAt}. Offsets index `source`. */
export interface TableCellAt {
  table: TableSpan;
  /** The row line, without its "\n" (or "\r\n"). */
  rowStart: number;
  rowEnd: number;
  /** The cell's content, trimmed of its padding. Empty when the cell is. */
  contentStart: number;
  contentEnd: number;
  /** 0-based column of the cell in its row. */
  column: number;
  /** Cells in this row, and in the header row. A ragged row has a different count. */
  rowCellCount: number;
  headerCellCount: number;
}

/**
 * The body or header cell of a GFM table holding `offset`, or null when the
 * offset is not inside a table cell (the delimiter row, a pipe, or outside
 * any table). Used by surfaces that redline one cell (#1172 Unit 2): the
 * cell's content span is what a typed replacement substitutes, so the
 * padding and the row's other cells keep their bytes.
 */
export function tableCellAt(
  source: string,
  offset: number,
  regions: readonly CommentRegion[] = findCommentRegions(source),
): TableCellAt | null {
  const table = tableSpanAt(source, offset, regions);
  if (table === null) return null;
  const row = lineAt(source, Math.max(0, Math.min(offset, source.length)));
  if (isDelimiterRow(source, row)) return null;
  const cells = rowCells(source, row);
  const column = cells.findIndex((c) => offset >= c.start && offset <= c.end);
  const cell = cells[column];
  if (cell === undefined) return null;
  return {
    table,
    rowStart: row.start,
    rowEnd: row.end,
    contentStart: cell.contentStart,
    contentEnd: cell.contentEnd,
    column,
    rowCellCount: cells.length,
    headerCellCount: rowCells(source, lineAt(source, table.start)).length,
  };
}

export type TableSafeAnchorRule = "selection" | "cell" | "row" | "rows";

export type TableSafeAnchorResult =
  /** The hint does not start on a table row: the caller's ordinary anchoring applies. */
  | { status: "not_in_table" }
  /** No rule yields a quote that occurs once in the table. */
  | { status: "ambiguous"; table: TableSpan }
  | { status: "anchor"; quote: string; start: number; end: number; rule: TableSafeAnchorRule; table: TableSpan };

/**
 * The table-safe anchor rule (D3), shared by every surface that anchors a
 * selection inside a table. `hint` is the selection's source span. The first
 * of these that occurs exactly once in the table's lines (outside comment
 * regions) wins:
 *
 * 1. the selected text, when it lies within one cell's content;
 * 2. that cell's whole content;
 * 3. the row line (where a selection spanning cells of one row starts);
 * 4. the contiguous row lines (where a selection spanning rows starts).
 *
 * A candidate that overlaps a comment region (a marker inside a cell) never
 * qualifies.
 *
 * A selection that leaves the table is not a table anchor: it is
 * `ambiguous`, so the caller falls back to its whole-block rule.
 */
export function tableSafeAnchor(
  source: string,
  hint: { start: number; end: number },
  regions: readonly CommentRegion[] = findCommentRegions(source),
): TableSafeAnchorResult {
  const start = Math.max(0, Math.min(hint.start, hint.end, source.length));
  let end = Math.min(source.length, Math.max(hint.start, hint.end));
  // A selection that ends just past a row's newline still ends on that row.
  if (end > start && source[end - 1] === "\n") end -= 1;
  if (end > start && source[end - 1] === "\r") end -= 1;
  const table = tableSpanAt(source, start, regions);
  if (table === null) return { status: "not_in_table" };
  if (end > table.end) return { status: "ambiguous", table };

  // A quote may not hold marker bytes: a cell or row carrying a marker
  // comment is never a candidate (removing that marker would orphan the
  // anchor, and a payload over it would delete the comment).
  const unique = (from: number, to: number): boolean =>
    to > from &&
    !regions.some((r) => r.start < to && r.end > from) &&
    countQuoteInSpan(source, source.slice(from, to), table, regions) === 1;
  const anchor = (from: number, to: number, rule: TableSafeAnchorRule): TableSafeAnchorResult => ({
    status: "anchor",
    quote: source.slice(from, to),
    start: from,
    end: to,
    rule,
    table,
  });

  const firstRow = lineAt(source, start);
  const lastRow = lineAt(source, end);
  if (firstRow.start === lastRow.start) {
    const isDelimiter = TABLE_DELIMITER_RE.test(source.slice(firstRow.start, firstRow.end));
    const cell = isDelimiter
      ? undefined
      : rowCells(source, firstRow).find((c) => start >= c.start && end <= c.end);
    if (cell !== undefined) {
      if (start >= cell.contentStart && end <= cell.contentEnd && unique(start, end)) {
        return anchor(start, end, "selection");
      }
      if (unique(cell.contentStart, cell.contentEnd)) return anchor(cell.contentStart, cell.contentEnd, "cell");
    }
    if (unique(firstRow.start, firstRow.end)) return anchor(firstRow.start, firstRow.end, "row");
    return { status: "ambiguous", table };
  }
  if (unique(firstRow.start, lastRow.end)) return anchor(firstRow.start, lastRow.end, "rows");
  return { status: "ambiguous", table };
}
