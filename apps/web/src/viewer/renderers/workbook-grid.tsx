// ---------------------------------------------------------------------------
// The read-only workbook grid (issue #145, factored out for #148) — a tab
// strip, one capped grid, and a stated list of everything the render left out.
//
// A `.xlsx` document is parsed in the browser (`xlsx-renderer.tsx`) and
// painted here. (A second producer, a Google Sheet snapshot exported by the
// local daemon's Google connector, went with that connector in #1407 Wave D.)
//
// WHAT IT DOES NOT DO is the same on both surfaces, and it says so rather than
// hiding it: number formats are not applied (a date is the serial number the
// file stores), formulas are not recalculated (each ƒ cell shows the value
// saved with the file — which for a Google Sheet is what Google itself last
// computed), and charts, images, pivot tables, conditional formatting and
// merged-cell geometry are absent entirely.
//
// EVERY CAP IS THE CALLER'S, and every cut is REPORTED. The caps differ by
// producer — the browser parse uses render caps, the wire uses tighter ones,
// because a parsed workbook crossing HTTP as JSON can dwarf the container it
// came from — so this component states the truncation FLAGS the reader
// computed rather than any number of its own. `rowCap` is passed in for the
// one message that must name it.
//
// NOTHING HERE RENDERS UNTRUSTED MARKUP. Cell text is React text, never HTML —
// there is no sanitizer in this file because there is nothing to sanitize, and
// no `dangerouslySetInnerHTML` may ever be added. That rule matters more since
// #148: these cells may come from a spreadsheet nobody in the org authored.
// ---------------------------------------------------------------------------

import { useState } from "react";
import type { JSX } from "react";
import { colLabel } from "@draftmesh/engine/docs/ooxml/xlsx";
import type { XlsxSheet, XlsxWorkbook } from "@draftmesh/engine/docs/ooxml/xlsx";

const numberFormat = new Intl.NumberFormat("en-US");

/** The widest column actually holding something in the rows that were read. */
export function widestColumn(sheet: XlsxSheet): number {
  let widest = 0;
  for (const row of sheet.rows) {
    const last = row.cells[row.cells.length - 1];
    if (last !== undefined && last.col > widest) widest = last.col;
  }
  return widest;
}

function SheetGrid({
  sheet,
  rowCap,
  sourceHint,
}: {
  sheet: XlsxSheet;
  rowCap: number;
  sourceHint: string;
}): JSX.Element {
  if (sheet.unread) {
    return (
      <p data-dm-xlsx-unread className="px-1 py-6 text-sm text-zinc-500">
        This sheet is too large to preview. {sourceHint}
      </p>
    );
  }
  if (sheet.rows.length === 0) {
    // A sheet whose first populated row sits past the cap has nothing to draw
    // and is NOT empty — a workbook that puts its table at row 900 would
    // otherwise be told, flatly, that it holds nothing.
    if (sheet.rowsTruncated) {
      return (
        <p data-dm-xlsx-beyond-cap className="px-1 py-6 text-sm text-zinc-500">
          Nothing on this sheet falls within the first {numberFormat.format(rowCap)} rows; its
          content starts further down. {sourceHint}
        </p>
      );
    }
    return (
      <p data-dm-xlsx-empty-sheet className="px-1 py-6 text-sm text-zinc-500">
        This sheet is empty.
      </p>
    );
  }

  const columns = widestColumn(sheet);

  return (
    <div className="overflow-auto border border-zinc-200">
      <table data-dm-xlsx-grid className="border-collapse text-sm">
        <thead>
          <tr>
            <th className="sticky left-0 z-10 border border-zinc-200 bg-zinc-100 px-2 py-1" />
            {Array.from({ length: columns }, (_, at) => (
              <th
                key={at}
                scope="col"
                className="border border-zinc-200 bg-zinc-100 px-2 py-1 text-xs font-medium text-zinc-500"
              >
                {colLabel(at + 1)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sheet.rows.map((row) => {
            const byColumn = new Map(row.cells.map((cell) => [cell.col, cell]));
            return (
              <tr key={row.row}>
                <th
                  scope="row"
                  className="sticky left-0 z-10 border border-zinc-200 bg-zinc-100 px-2 py-1 text-right text-xs font-normal text-zinc-500"
                >
                  {row.row}
                </th>
                {Array.from({ length: columns }, (_, at) => {
                  const cell = byColumn.get(at + 1);
                  return (
                    <td
                      key={at}
                      {...(cell?.formula === true ? { "data-dm-xlsx-formula": "" } : {})}
                      className="whitespace-pre border border-zinc-200 px-2 py-1 align-top text-zinc-800"
                    >
                      {cell?.formula === true ? (
                        <span className="mr-1 text-zinc-400" title="Formula result, as last saved">
                          ƒ
                        </span>
                      ) : null}
                      {cell?.text ?? ""}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Everything this preview left out or did not compute, in one place. */
export function omissions(book: XlsxWorkbook, sheet: XlsxSheet | undefined): string[] {
  const notes: string[] = [];
  if (sheet !== undefined && sheet.rowsTruncated) {
    notes.push(
      `Showing the first ${numberFormat.format(sheet.rows.length)} of ${numberFormat.format(
        sheet.totalRows
      )} rows on this sheet.`
    );
  }
  if (sheet !== undefined && sheet.colsTruncated) {
    // The drawn width, NOT the column cap: the grid is as wide as its widest
    // stored cell, so a sheet holding A–C plus one stray cell at BZ draws
    // three columns. Naming the cap here would state a number the reader
    // cannot see.
    notes.push(
      `Showing the first ${numberFormat.format(widestColumn(sheet))} of ${numberFormat.format(
        sheet.totalCols
      )} columns on this sheet.`
    );
  }
  if (book.sheetsOmitted > 0) {
    notes.push(`${numberFormat.format(book.sheetsOmitted)} further sheets are not shown.`);
  }
  if (book.truncated) {
    // The reader's workbook-level shortfall — the character budget ran out, or
    // a part it needed (the shared-string pool above all) was too large to
    // read. Both leave cells BLANK rather than absent, so a reader looking at
    // a gap has to be told the gap is ours and not the file's.
    notes.push("Some of this workbook was too large to read; parts of it may be blank here.");
  }
  notes.push("Values are shown as stored — number, date and currency formats are not applied.");
  notes.push("Formulas are not recalculated; each ƒ cell shows the value saved with the file.");
  notes.push("Charts, images and cell formatting are not shown.");
  return notes;
}

export function WorkbookGrid({
  book,
  rowCap,
  sourceHint,
}: {
  book: XlsxWorkbook;
  /** The row cap the CALLER parsed with — named in the "starts further down" copy. */
  rowCap: number;
  /**
   * Where the whole thing lives: "Download the file to open it in Excel." for
   * a `.xlsx` on disk, "Open in Google Sheets for the whole workbook." for a
   * snapshot. Every dead end and the footer point at it, so a capped preview
   * always ends somewhere real.
   */
  sourceHint: string;
}): JSX.Element {
  const [active, setActive] = useState(0);

  if (book.sheets.length === 0) {
    return (
      <p data-dm-xlsx-empty className="text-sm text-zinc-500">
        This workbook has no sheets to preview.
      </p>
    );
  }

  const current = Math.min(active, book.sheets.length - 1);
  const sheet = book.sheets[current];

  return (
    <div data-dm-xlsx-preview>
      <div data-dm-xlsx-tabs role="tablist" aria-label="Sheets" className="mb-3 flex flex-wrap gap-1">
        {book.sheets.map((entry, at) => (
          <button
            key={`${entry.name}-${at}`}
            type="button"
            role="tab"
            aria-selected={at === current}
            onClick={() => setActive(at)}
            className={
              at === current
                ? "rounded-t border border-b-0 border-zinc-300 bg-white px-3 py-1 text-sm font-medium text-zinc-900"
                : "rounded-t border border-transparent px-3 py-1 text-sm text-zinc-500 hover:text-zinc-800"
            }
          >
            {entry.name}
          </button>
        ))}
      </div>

      {sheet === undefined ? null : (
        <SheetGrid sheet={sheet} rowCap={rowCap} sourceHint={sourceHint} />
      )}

      <div data-dm-xlsx-notes className="mt-4 border-t border-zinc-200 pt-3 text-xs text-zinc-500">
        <ul className="list-disc pl-5">
          {omissions(book, sheet).map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
        <p className="mt-1">{sourceHint}</p>
      </div>
    </div>
  );
}
