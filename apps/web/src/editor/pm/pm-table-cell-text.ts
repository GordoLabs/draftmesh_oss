// #1172 Units 2 and 5: the bytes a table cell's text is written as, and the
// reasons a cell change is refused. Shared by the island composer path
// (pm-island-anchor.ts), the type-over flush (pm-suggest-payload.ts) and the
// composer itself. Pure: no DOM, no ProseMirror.

export const TABLE_SELECT_ONE_CELL_REASON = "Select text inside one table cell to suggest a change to it.";
export const TABLE_AMBIGUOUS_ROW_REASON =
  "This row appears more than once in the table, so a change here could land on the other copy. Comment on it instead.";
export const TABLE_MOVED_REASON = "The table has moved since it was shown. Select the text again to suggest a change.";
export const TABLE_CELL_ONE_LINE = "A table cell holds one line.";
export const TABLE_ROW_HAS_MARKER_REASON =
  "A comment is attached inside this row, so a change here could remove it. Comment on it instead.";
/** #1172 Unit 5: the composer's typed text would split the row or end the table as written (a blanked edge cell of a pipe-less row, `# ` at a pipe-less row's start). */
export const TABLE_CELL_CANNOT_WRITE_REASON =
  "This text can't be written into the cell as typed, so it would break the table. Comment on the row instead.";
/** #1172 Unit 5: the serializer could not write the typed cell as a GFM row (a code span holding a pipe, say). */
export const TABLE_CANNOT_WRITE_REASON =
  "This change can't be written as a table row, so it can't be suggested here. Comment on it instead.";

/** #1172 Unit 6: a row-delete suggestion on the header row (a table cannot lose its header). */
export const TABLE_HEADER_ROW_REASON = "The header row can't be removed. Edit it in code view, or comment on the table.";

/**
 * A typed cell value as source bytes: an unescaped `|` is written `\|`, so it
 * can't split the cell, and a trailing lone `\` is doubled, so it can't escape
 * the pipe that closes the cell.
 */
export function escapeCellText(typed: string): string {
  const bytes = typed.replace(/\\(.)|\|/gs, (m: string, ch: string | undefined) => (ch !== undefined ? m : "\\|"));
  // A trailing lone backslash would escape the pipe that closes the cell.
  const trailing = /\\+$/.exec(bytes)?.[0].length ?? 0;
  return trailing % 2 === 1 ? `${bytes}\\` : bytes;
}

/** Cell source as the person reads it: `\|` shown as `|` (the inverse of {@link escapeCellText}). */
export function unescapeCellText(source: string): string {
  return source.replace(/\\(.)/gs, (m: string, ch: string) => (ch === "|" ? "|" : m));
}
