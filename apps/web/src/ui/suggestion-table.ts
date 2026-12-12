// A table-shaped view of a suggestion on a table's rows (#1172 Unit 3, spec
// table-editing-and-row-anchors D6).
//
// A suggestion anchored in a table carries a cell's text, a row line or a run
// of row lines (the D3 rule), so its raw −/+ lanes are lines of pipes. The
// create path writes such a marker on its own line directly after the whole
// table, so the table is the one `tableBeforeMarker` finds, and the anchored
// copy is the nearest occurrence of the quote ending inside it — outside
// comment regions, so a stacked marker's envelope (which may quote the same
// text) is never mistaken for the cell. That is the rule the read and Accept
// paths apply (`isAmbiguousTableQuote`, `nearOffset`). This module re-reads
// the rows the quote touches, applies the change the way Accept does
// (`computeDecideSuggestion`: replace / delete the quote, insert after it),
// and returns the table's header plus the row before and after, with the
// columns that changed. The card draws that as a small table; anything it
// cannot show faithfully is null, and the card keeps today's lanes:
//
//   - the marker is orphaned, or does not directly follow a table (a pipe
//     block inside a code fence ends at the fence line, so it never does);
//   - the quote is ambiguous in the table, absent from it, or crosses its top;
//   - it is not on a table's body rows (prose, the header, the delimiter row),
//     save the one Phase 3 shape that anchors on the delimiter row: an insert
//     whose replacement is an EOL plus a row, which Accept puts directly after
//     the delimiter (the first body row, as Edit's "insert row below" on the
//     header does). An insert anchored on the HEADER line is null: Accept would
//     put the new line between the header and the delimiter, which is not this
//     table any more;
//   - the change spans rows in a way that is not one changed, added or removed
//     row (Phase 3 rows are exactly one line);
//   - a Phase 3 row delete (the quote is the EOL that precedes a row line, then
//     that whole line, spec D9) that does not cover exactly one whole row line
//     after its EOL (a partial line would join two lines on Accept);
//   - a row it would show is not a row of the same table shape (a cell count
//     that differs from the header's, a blank line, a delimiter row);
//   - a marker comment sits on a touched line, or the replacement holds one;
//   - nothing visible changed (a padding-only edit: Source shows the bytes).
//
// JS-STRING INDICES throughout (never TextEncoder byte offsets).
//
// MOBILE CHUNK: shared with the phone surface through ui/suggestion-change.
// It imports contracts and ui/suggestion-diff only.

import {
  findCommentRegions,
  isAmbiguousTableQuote,
  isTableDelimiterLine,
  tableBeforeMarker,
  tableRowCells,
  type Annotation,
  type CommentRegion,
  type TableSpan,
} from "@draftmesh/contracts";
import { suggestionLanes } from "./suggestion-diff";

export type TableCellAlign = "left" | "center" | "right" | null;
export type TableSuggestionKind = "change" | "add" | "remove";

export interface TableSuggestionView {
  kind: TableSuggestionKind;
  /** "Changes row", "Adds row" or "Removes row". */
  caption: string;
  /** Header cell contents (inline markdown, padding trimmed). */
  header: string[];
  /** Per column, from the delimiter row. */
  align: TableCellAlign[];
  /** The row as it stands (the − row); null when a row is added. */
  removed: string[] | null;
  /** The row after Accept (the + row); null when a row is removed. */
  added: string[] | null;
  /** Columns whose content differs; every column for an added or removed row. */
  changed: number[];
  /**
   * The row's 0-based index among the table's body rows (the rendered
   * `tbody > tr`): the row that changes or is removed, or the index an added
   * row takes. The inline decorations use it to find the row's cells.
   */
  row: number;
}

const CAPTION: Record<TableSuggestionKind, string> = {
  change: "Changes row",
  add: "Adds row",
  remove: "Removes row",
};

interface SourceLine {
  start: number;
  /** Exclusive, before the "\n"; a trailing "\r" is excluded. */
  end: number;
}

function linesOf(source: string, from: number, to: number): SourceLine[] {
  const lines: SourceLine[] = [];
  for (let start = from; start <= to; ) {
    const nl = source.indexOf("\n", start);
    const rawEnd = nl === -1 || nl > to ? to : nl;
    const end = rawEnd > start && source[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
    lines.push({ start, end });
    if (nl === -1 || nl >= to) break;
    start = nl + 1;
  }
  return lines;
}

function splitLines(text: string): string[] {
  return text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function alignOf(cell: string): TableCellAlign {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return null;
}

/** The last copy of `quote` lying wholly inside `table`, outside comment regions. */
function nearestInTable(
  source: string,
  quote: string,
  table: { start: number; end: number },
  regions: readonly CommentRegion[]
): { from: number; to: number } | null {
  const overlaps = (from: number, to: number): boolean => regions.some((r) => r.start < to && r.end > from);
  for (let from = source.lastIndexOf(quote, table.end - quote.length); from >= table.start; ) {
    if (!overlaps(from, from + quote.length)) return { from, to: from + quote.length };
    if (from === 0) break;
    from = source.lastIndexOf(quote, from - 1);
  }
  return null;
}

/** A row line this view may draw: pipes, the header's cell count, not a delimiter. */
function rowOf(line: string, width: number): string[] | null {
  if (line.trim() === "" || !line.includes("|") || isTableDelimiterLine(line)) return null;
  const cells = tableRowCells(line);
  return cells.length === width ? cells : null;
}

/**
 * The table view of `marker`, a suggestion whose offsets index `source`, or
 * null when the card should draw its ordinary lanes. See the file header.
 * `context` lets a caller that walks every marker of `source` share one
 * comment-region scan and table cache across them.
 */
export function tableSuggestionView(
  source: string,
  marker: Annotation,
  context?: { regions: readonly CommentRegion[]; tableCache?: Map<number, TableSpan | null> }
): TableSuggestionView | null {
  const lanes = suggestionLanes(marker);
  if (lanes === null || marker.orphaned === true) return null;
  const quote = marker.anchor;
  const at = marker.spliceByteOffset;
  if (quote === undefined || quote === "" || !Number.isInteger(at) || at < 0 || at > source.length) return null;
  const regions = context?.regions ?? findCommentRegions(source);
  const cache = context?.tableCache;
  const table = tableBeforeMarker(source, at, regions, cache);
  if (table === null || isAmbiguousTableQuote(source, quote, at, regions, cache)) return null;
  const range = nearestInTable(source, quote, table, regions);
  if (range === null) return null;

  const lines = linesOf(source, table.start, table.end);
  const header = lines[0];
  const delimiter = lines[1];
  if (header === undefined || delimiter === undefined) return null;
  const replacement = lanes.added ?? "";
  // #1172 Unit 6 (spec D9): a row delete quotes the EOL before the row line,
  // so the line vanishes cleanly even when it is the table's last. The block
  // it touches is the row line after that EOL, and it must be the whole line.
  const eol = lanes.op === "delete" ? /^\r?\n/.exec(quote)?.[0] ?? "" : "";
  const touchedFrom = range.from + eol.length;
  const first = lines.findIndex((l) => touchedFrom >= l.start && touchedFrom <= l.end);
  const last = lines.findIndex((l) => range.to >= l.start && range.to <= l.end);
  if (first === -1 || last < first) return null;
  if (eol !== "" && (touchedFrom !== lines[first]!.start || range.to !== lines[last]!.end)) return null;
  // A bare "\n" quoted out of a CRLF line would leave its "\r" behind on Accept.
  if (eol === "\n" && source[range.from - 1] === "\r") return null;
  // An insert of a new line right after the delimiter row adds the first body
  // row (Unit 6). Otherwise the header and delimiter rows are not a row change
  // this view can draw.
  const afterDelimiter = lanes.op === "insert" && first === 1 && last === 1 && /^\r?\n/.test(replacement);
  if (first < 2 && !afterDelimiter) return null;

  const blockStart = lines[first]!.start;
  const blockEnd = lines[last]!.end;
  if (regions.some((r) => r.start < blockEnd && r.end > header.start)) return null;

  if (replacement.includes("<!--")) return null;
  const before = source.slice(blockStart, blockEnd);
  const from = touchedFrom - blockStart;
  const to = range.to - blockStart;
  const after =
    lanes.op === "insert"
      ? before.slice(0, to) + replacement + before.slice(to)
      : before.slice(0, from) + (lanes.op === "delete" ? "" : replacement) + before.slice(to);

  // One changed, added or removed line once the common lines are set aside.
  // An EOL-prefixed delete of the whole line leaves no line at all (never one
  // empty line: a bare row-line delete without its EOL does leave one).
  const b = splitLines(before);
  const a = eol !== "" && after === "" ? [] : splitLines(after);
  let head = 0;
  while (head < b.length && head < a.length && b[head] === a[head]) head += 1;
  let tail = 0;
  while (tail < b.length - head && tail < a.length - head && b[b.length - 1 - tail] === a[a.length - 1 - tail]) tail += 1;
  const row = first - 2 + head;
  const removedLines = b.slice(head, b.length - tail);
  const addedLines = a.slice(head, a.length - tail);

  const headerCells = tableRowCells(source.slice(header.start, header.end));
  const width = headerCells.length;
  const align = tableRowCells(source.slice(delimiter.start, delimiter.end)).map(alignOf);
  const every = headerCells.map((_, i) => i);

  if (removedLines.length === 1 && addedLines.length === 1) {
    const removed = rowOf(removedLines[0]!, width);
    const added = rowOf(addedLines[0]!, width);
    if (removed === null || added === null) return null;
    const changed = every.filter((i) => removed[i] !== added[i]);
    if (changed.length === 0) return null;
    return { kind: "change", caption: CAPTION.change, header: headerCells, align, removed, added, changed, row };
  }
  if (removedLines.length === 0 && addedLines.length === 1) {
    const added = rowOf(addedLines[0]!, width);
    if (added === null) return null;
    return { kind: "add", caption: CAPTION.add, header: headerCells, align, removed: null, added, changed: every, row };
  }
  if (removedLines.length === 1 && addedLines.length === 0) {
    const removed = rowOf(removedLines[0]!, width);
    if (removed === null) return null;
    return { kind: "remove", caption: CAPTION.remove, header: headerCells, align, removed, added: null, changed: every, row };
  }
  return null;
}

const DELIMITER: Record<string, string> = { left: ":---", center: ":---:", right: "---:" };

/**
 * The view as one GFM table — header, delimiter, then the − row and/or the +
 * row — so the card renders every cell exactly as the document's own table
 * parser would (inline markdown, `\|` inside code spans, a cell that merely
 * looks like a link definition). Cells are written back as they were read:
 * `tableRowCells` keeps their escapes, so the row reparses to the same cells.
 */
export function tableViewMarkdown(view: TableSuggestionView): string {
  const row = (cells: string[]): string => `| ${cells.join(" | ")} |`;
  const lines = [row(view.header), row(view.header.map((_, i) => DELIMITER[view.align[i] ?? ""] ?? "---"))];
  if (view.removed !== null) lines.push(row(view.removed));
  if (view.added !== null) lines.push(row(view.added));
  return lines.join("\n");
}

/**
 * The table views of every suggestion in `markers` that has one, keyed by
 * marker id. `source` is the text those markers' offsets index (the loaded
 * read, never a live buffer that has moved since).
 */
export function tableSuggestionViews(
  source: string,
  markers: readonly Annotation[]
): Map<string, TableSuggestionView> {
  const views = new Map<string, TableSuggestionView>();
  for (const marker of markers) {
    if (marker.type !== "suggestion" || marker.orphaned === true) continue;
    const view = tableSuggestionView(source, marker);
    if (view !== null) views.set(marker.id, view);
  }
  return views;
}
