// ---------------------------------------------------------------------------
// Excel (.xlsx) preview renderer (issue #145) — the browser half of Excel
// support, plugged into the #141 opaque-viewer renderer slot.
//
// THIS FILE IS THE PARSE; the grid it paints into lives in `workbook-grid.tsx`
// (factored out for #148, where a Google Sheet arrives already parsed by the
// daemon and paints through the SAME component). What stays here is what is
// specific to a local file: bounded parsing of the bytes in the browser, the
// damaged-container dead end, and the render caps below.
//
// FIDELITY TARGET IS READABLE, NOT PRINT-FAITHFUL. This is the "can I see what
// this spreadsheet says without leaving DraftMesh" surface; the Download
// button in the shell above is the faithful one — which is why every dead end
// and the footer point back at it. The grid states the rest of what it leaves
// out (number formats, recalculation, charts).
//
// EVERY GRID IS CAPPED (MAX_ROWS × MAX_COLS per sheet), and the cap is stated
// with the true totals beside it — "showing the first 500 of 12,340 rows".
// The cap is not a nicety: a million-row export would otherwise mount a
// million DOM rows and hang the tab. The reader below (shared with the daemon
// extractor, so preview and search cannot disagree) counts the real totals
// without parsing past the cap.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import { readXlsx } from "@draftmesh/engine/docs/ooxml/xlsx";
import type { XlsxWorkbook } from "@draftmesh/engine/docs/ooxml/xlsx";
import type { OpaqueRendererProps } from "../renderer-registry";
import { WorkbookGrid } from "./workbook-grid";

/** Per-sheet render caps. Rows dominate; columns bound a wide export. */
const MAX_ROWS = 500;
const MAX_COLS = 50;
const MAX_SHEETS = 50;

/** Where the whole workbook is, for every capped or dead-ended surface. */
const SOURCE_HINT = "Download the file to open it in Excel.";

type Parsed =
  | { phase: "loading" }
  /** `gen` remounts the grid per parse — see the return below. */
  | { phase: "ready"; book: XlsxWorkbook; gen: number }
  | { phase: "damaged" };

/**
 * The preview. Parsing is synchronous but runs in an EFFECT, not in render:
 * that keeps the first paint the "Preparing preview…" one rather than a
 * blocked frame on a large workbook, and gives the run a cancellation seam
 * when the bytes change or the view unmounts.
 */
export default function XlsxRenderer({ bytes }: OpaqueRendererProps): JSX.Element {
  const [state, setState] = useState<Parsed>({ phase: "loading" });
  const generation = useRef(0);

  useEffect(() => {
    let live = true;
    generation.current += 1;
    const gen = generation.current;
    setState({ phase: "loading" });
    // A microtask, so the loading state paints before the parse blocks.
    void Promise.resolve().then(() => {
      if (!live) return;
      try {
        const book = readXlsx(bytes, {
          maxRows: MAX_ROWS,
          maxCols: MAX_COLS,
          maxSheets: MAX_SHEETS,
        });
        if (live) setState({ phase: "ready", book, gen });
      } catch {
        // Corrupt zip, or not actually a workbook: a stated dead end, never a
        // throw and never bytes rendered as text.
        if (live) setState({ phase: "damaged" });
      }
    });
    return () => {
      live = false;
    };
  }, [bytes]);

  if (state.phase === "loading") {
    return (
      <p data-dm-xlsx-loading className="text-sm text-zinc-500">
        Preparing preview…
      </p>
    );
  }

  if (state.phase === "damaged") {
    return (
      <div data-dm-xlsx-damaged role="status" className="text-sm text-zinc-700">
        <p className="font-medium">This workbook could not be previewed.</p>
        <p className="mt-1 text-zinc-500">
          It may be damaged, or saved in a format DraftMesh cannot read. Download it to open in
          Excel.
        </p>
      </div>
    );
  }

  // A remount per parse (the key) rather than a reset effect: the grid owns
  // which tab is active, and a workbook that replaced another must not inherit
  // its tab index — including when the two happen to have the same sheets.
  return (
    <WorkbookGrid
      key={state.gen}
      book={state.book}
      rowCap={MAX_ROWS}
      sourceHint={SOURCE_HINT}
    />
  );
}
