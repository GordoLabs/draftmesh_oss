// ---------------------------------------------------------------------------
// Excel (.xlsx) workbook reader (issue #145) — the ONE parse both halves of
// Excel support run: the browser preview grid (apps/web/.../xlsx-renderer.tsx)
// and the daemon text extractor (apps/daemon/src/extractors/xlsx-extractor.ts).
// Sharing it is the point: a spreadsheet whose preview and whose search
// snippet disagree about a cell would be worse than either being absent.
//
// WHAT IT READS, and what it deliberately does not:
//
//   xl/workbook.xml            sheet NAMES and ORDER (the tab strip)
//   xl/_rels/workbook.xml.rels each sheet's r:id → its worksheet part
//   xl/sharedStrings.xml       the string pool cells point into
//   xl/worksheets/sheetN.xml   the cells themselves
//
// NOT read: styles.xml, so NUMBER FORMATS ARE NOT APPLIED — a date is the
// serial number Excel stores, a currency cell is a bare number. That is a
// conscious choice against the "readable, not print-faithful" target: the
// format resolution chain (cellXfs → numFmt → a date/time/currency grammar,
// plus the 1900 leap-year bug) is a feature's worth of code whose failure mode
// is a WRONG date, while showing the stored value is merely a plain one. The
// renderer STATES it rather than leaving a reader to wonder. Also not read:
// charts, pivot tables, images, conditional formatting, merged-cell geometry.
//
// FORMULAS ARE NEVER EVALUATED. A cell with an `<f>` displays its CACHED `<v>`
// — the value Excel last computed — and is flagged so the surface above can
// say so. Recalculation would need a formula engine and would silently differ
// from what the file's own author last saw.
//
// EVERY BOUND IS EXPLICIT, and they compose: parts are size-checked before
// inflation (zip.ts), rows and columns are capped per sheet, sheets are capped
// per workbook, and a whole-workbook CHARACTER budget stops the scan wherever
// it runs out. Nothing here is unbounded, because the input is a stranger's
// zip and `runExtraction`'s timeout can discard work but never cancel it.
// Exceeding a bound is always a REPORTED truncation, never an error and never
// a silent short read.
// ---------------------------------------------------------------------------

import { coreTitleFrom, CORE_PROPS_PATH } from "./core-props.js";
import { scanXml } from "./xml.js";
import { MAX_TOTAL_PART_BYTES, readOoxmlTextParts, resolveRelTarget } from "./zip.js";

const WORKBOOK_PATH = "xl/workbook.xml";
const WORKBOOK_RELS_PATH = "xl/_rels/workbook.xml.rels";
const SHARED_STRINGS_PATH = "xl/sharedStrings.xml";
/** Relationship targets in workbook.xml.rels resolve against `xl/`. */
const WORKBOOK_DIR = "xl";

export interface XlsxCell {
  /** 1-based column index (A = 1). */
  col: number;
  /** The cell's displayed text — a cached value for a formula cell. */
  text: string;
  /** True when the cell carries an `<f>`: the text is a cached result. */
  formula: boolean;
}

export interface XlsxRow {
  /** 1-based row index as the file numbers it — what a reader sees. */
  row: number;
  /** Only cells that had text, ascending by column. Sparse by construction. */
  cells: XlsxCell[];
}

export interface XlsxSheet {
  /** The tab's name as authored. */
  name: string;
  /** Rows within the row cap that had at least one non-empty cell. */
  rows: XlsxRow[];
  /** Highest row index in the sheet, counted past the cap — the "of M". */
  totalRows: number;
  /** Highest column index seen in the rows that were READ. */
  totalCols: number;
  /** Rows beyond `maxRows` exist and were not read. */
  rowsTruncated: boolean;
  /** Cells beyond `maxCols` exist and were not read. */
  colsTruncated: boolean;
  /**
   * The sheet's part could not be read at all — absent from the container,
   * refused for declaring an enormous uncompressed size, or past the point
   * where the character budget stopped the scan. The tab still appears: a
   * named-but-empty tab is honest, a missing one is a lie about the workbook.
   */
  unread: boolean;
}

export interface XlsxWorkbook {
  sheets: XlsxSheet[];
  /** Sheets past `maxSheets`, listed nowhere — stated by the surface. */
  sheetsOmitted: number;
  /** The character budget ran out; some content was not read. */
  truncated: boolean;
  /** The author-set `dc:title`, when the workbook carries one. */
  title?: string;
}

export interface ReadXlsxOptions {
  /** Rows read per sheet. */
  maxRows?: number;
  /** Columns read per row. */
  maxCols?: number;
  /** Sheets read per workbook. */
  maxSheets?: number;
  /** Whole-workbook ceiling on retained cell text; stops the scan when hit. */
  maxChars?: number;
  /** Per-part uncompressed-size ceiling (see zip.ts). */
  maxPartBytes?: number;
  /** Whole-read uncompressed-size ceiling across every part (see zip.ts). */
  maxTotalBytes?: number;
}

/** Defaults are the PREVIEW's caps — the extractor passes its own. */
export const DEFAULT_MAX_ROWS = 500;
export const DEFAULT_MAX_COLS = 50;
export const DEFAULT_MAX_SHEETS = 50;
export const DEFAULT_MAX_CHARS = 1_000_000;

/** "AB12" → 28. Returns 0 when the reference carries no column letters. */
export function colIndexFromRef(ref: string): number {
  let index = 0;
  for (let at = 0; at < ref.length; at += 1) {
    const code = ref.charCodeAt(at);
    if (code >= 65 && code <= 90) index = index * 26 + (code - 64);
    else if (code >= 97 && code <= 122) index = index * 26 + (code - 96);
    else break;
  }
  return index;
}

/** 1 → "A", 28 → "AB". The grid's column headers. */
export function colLabel(index: number): string {
  let label = "";
  let n = index;
  while (n > 0) {
    const remainder = (n - 1) % 26;
    label = String.fromCharCode(65 + remainder) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

/** "AB12" → 12, or 0 when absent. */
function rowIndexFromRef(ref: string): number {
  const digits = ref.replace(/^[A-Za-z]+/u, "");
  const parsed = Number.parseInt(digits, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * The sheet's row count WITHOUT parsing it — a token walk over `<row` starts.
 *
 * This is what makes "showing the first 500 of 12,340 rows" honest while the
 * real scan still stops at row 500: the alternative (scan everything, store
 * only the first N) pays a full parse of a million-row sheet to render fifty.
 * The `<dimension ref>` element is NOT used for this — Excel routinely writes
 * `A1:XFD1048576` there, which would report a fantasy total.
 */
function countRows(xml: string): number {
  let count = 0;
  let maxIndex = 0;
  let at = xml.indexOf("<row");
  while (at !== -1) {
    const next = xml[at + 4];
    if (next === " " || next === ">" || next === "/" || next === "\t" || next === "\n") {
      count += 1;
      const close = xml.indexOf(">", at);
      const head = xml.slice(at, close === -1 ? at + 64 : close);
      const match = /\br="(\d+)"/u.exec(head);
      if (match?.[1] !== undefined) {
        const index = Number.parseInt(match[1], 10);
        if (Number.isFinite(index) && index > maxIndex) maxIndex = index;
      }
    }
    at = xml.indexOf("<row", at + 4);
  }
  // Producers that omit `r` (openpyxl, several exporters) get the count; the
  // scan numbers those rows the same way, so the two agree.
  return Math.max(count, maxIndex);
}

/**
 * The shared-string pool, in index order.
 *
 * `<rPh>` runs are skipped: they carry phonetic READINGS of the neighbouring
 * text (furigana in Japanese workbooks), so including them doubles every such
 * cell with a transliteration nobody typed into it.
 *
 * The pool is often the largest part in a big workbook, so it takes the same
 * character budget as the cells: past it, further entries resolve to "" and
 * the workbook is reported truncated rather than the process paying for an
 * attacker's dictionary.
 */
function readSharedStrings(xml: string, maxChars: number): { strings: string[]; truncated: boolean } {
  const strings: string[] = [];
  let buffer = "";
  let inSi = false;
  let tDepth = 0;
  let phoneticDepth = 0;
  let used = 0;
  let truncated = false;

  scanXml(xml, {
    open(name) {
      if (name === "si") {
        inSi = true;
        buffer = "";
      } else if (name === "rPh" || name === "phoneticPr") phoneticDepth += 1;
      else if (name === "t" && phoneticDepth === 0) tDepth += 1;
    },
    text(text) {
      if (inSi && tDepth > 0) buffer += text;
    },
    close(name) {
      if (name === "t" && tDepth > 0) tDepth -= 1;
      else if ((name === "rPh" || name === "phoneticPr") && phoneticDepth > 0) phoneticDepth -= 1;
      else if (name === "si") {
        inSi = false;
        if (used >= maxChars) {
          truncated = true;
          strings.push("");
          return;
        }
        used += buffer.length;
        strings.push(buffer);
      }
      return;
    },
  });

  return { strings, truncated };
}

interface SheetRef {
  name: string;
  relId: string | undefined;
}

/** Sheet names and order, straight from workbook.xml. */
function readSheetRefs(xml: string): SheetRef[] {
  const sheets: SheetRef[] = [];
  scanXml(xml, {
    open(name, attrs) {
      if (name !== "sheet") return;
      const sheetName = attrs["name"];
      if (sheetName === undefined) return;
      sheets.push({ name: sheetName, relId: attrs["r:id"] ?? attrs["relationships:id"] });
    },
  });
  return sheets;
}

/** r:id → part path. THE indirection: rId3 routinely means sheet1.xml. */
function readRelTargets(xml: string): Map<string, string> {
  const targets = new Map<string, string>();
  scanXml(xml, {
    open(name, attrs) {
      if (name !== "Relationship") return;
      const id = attrs["Id"];
      const target = attrs["Target"];
      if (id === undefined || target === undefined) return;
      if (attrs["TargetMode"] === "External") return;
      targets.set(id, resolveRelTarget(WORKBOOK_DIR, target));
    },
  });
  return targets;
}

interface SheetScan {
  rows: XlsxRow[];
  totalCols: number;
  rowsTruncated: boolean;
  colsTruncated: boolean;
  charsUsed: number;
  budgetHit: boolean;
}

/**
 * Scan one worksheet part into rows.
 *
 * Row and column indices come from each element's `r` reference when it has
 * one and from a running counter when it does not — openpyxl and several
 * spreadsheet exporters omit `r` entirely, and keying off it alone turns their
 * every cell into NaN.
 */
function scanSheet(
  xml: string,
  strings: string[],
  limits: { maxRows: number; maxCols: number; charBudget: number }
): SheetScan {
  const rows: XlsxRow[] = [];
  let totalCols = 0;
  let rowsTruncated = false;
  let colsTruncated = false;
  let charsUsed = 0;
  let budgetHit = false;

  let rowIndex = 0;
  let colIndex = 0;
  let cells: XlsxCell[] = [];

  let cellType = "n";
  let hasFormula = false;
  let valueBuffer = "";
  let inlineBuffer = "";
  let inValue = false;
  let inInline = false;
  let inInlineText = false;

  scanXml(xml, {
    open(name, attrs) {
      switch (name) {
        case "row": {
          const ref = attrs["r"];
          const declared = ref === undefined ? 0 : Number.parseInt(ref, 10);
          rowIndex = Number.isFinite(declared) && declared > 0 ? declared : rowIndex + 1;
          colIndex = 0;
          cells = [];
          if (rowIndex > limits.maxRows) {
            rowsTruncated = true;
            return false;
          }
          return;
        }
        case "c": {
          const ref = attrs["r"];
          const declared = ref === undefined ? 0 : colIndexFromRef(ref);
          colIndex = declared > 0 ? declared : colIndex + 1;
          cellType = attrs["t"] ?? "n";
          hasFormula = false;
          valueBuffer = "";
          inlineBuffer = "";
          return;
        }
        case "f":
          hasFormula = true;
          return;
        case "v":
          inValue = true;
          return;
        case "is":
          inInline = true;
          return;
        case "t":
          if (inInline) inInlineText = true;
          return;
        default:
          return;
      }
    },
    text(text) {
      if (inValue) valueBuffer += text;
      else if (inInlineText) inlineBuffer += text;
      return;
    },
    close(name) {
      switch (name) {
        case "v":
          inValue = false;
          return;
        case "t":
          inInlineText = false;
          return;
        case "is":
          inInline = false;
          return;
        case "c": {
          if (colIndex > totalCols) totalCols = colIndex;
          if (colIndex > limits.maxCols) {
            colsTruncated = true;
            return;
          }
          const text = cellText(cellType, valueBuffer, inlineBuffer, strings);
          if (text.length === 0) return;
          if (charsUsed + text.length > limits.charBudget) {
            budgetHit = true;
            // Keep what this row already held: stopping mid-row must not also
            // discard the cells that were read before the budget ran out.
            if (cells.length > 0) rows.push({ row: rowIndex, cells });
            cells = [];
            return false;
          }
          charsUsed += text.length;
          cells.push({ col: colIndex, text, formula: hasFormula });
          return;
        }
        case "row": {
          if (cells.length > 0) rows.push({ row: rowIndex, cells });
          cells = [];
          return;
        }
        default:
          return;
      }
    },
  });

  return { rows, totalCols, rowsTruncated, colsTruncated, charsUsed, budgetHit };
}

/** One cell's displayed text, by its declared type. */
function cellText(type: string, value: string, inline: string, strings: string[]): string {
  switch (type) {
    case "s": {
      const at = Number.parseInt(value, 10);
      if (!Number.isFinite(at) || at < 0) return "";
      return strings[at] ?? "";
    }
    case "inlineStr":
      return inline;
    case "b":
      // Excel stores booleans as 0/1; a grid full of "1" says nothing.
      return value.trim() === "1" ? "TRUE" : value.trim() === "0" ? "FALSE" : value.trim();
    case "e":
      // An error code (#REF!, #DIV/0!) is what the author's own sheet shows.
      return value.trim();
    default:
      return value.trim();
  }
}

/**
 * Read a workbook. Throws ONLY when the container itself cannot be opened —
 * every other shortfall (a missing part, an unreadable sheet, a blown budget)
 * is reported on the result so the surface above can state it.
 */
export function readXlsx(bytes: Uint8Array, options: ReadXlsxOptions = {}): XlsxWorkbook {
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  const maxCols = options.maxCols ?? DEFAULT_MAX_COLS;
  const maxSheets = options.maxSheets ?? DEFAULT_MAX_SHEETS;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_PART_BYTES;
  const partOpts = options.maxPartBytes === undefined ? {} : { maxPartBytes: options.maxPartBytes };

  // Pass one: the manifest parts. Their names are fixed, so one filter does.
  const manifestPaths = new Set([
    WORKBOOK_PATH,
    WORKBOOK_RELS_PATH,
    SHARED_STRINGS_PATH,
    CORE_PROPS_PATH,
  ]);
  const manifest = readOoxmlTextParts(bytes, (name) => manifestPaths.has(name), {
    ...partOpts,
    maxTotalBytes,
  });
  // The inflation ceiling is on the WHOLE read, so what the manifest spent is
  // gone from what the worksheets may spend.
  let bytesLeft = maxTotalBytes - manifest.bytesRead;

  // A refused MANIFEST part is the one shortfall with no tab of its own to
  // report it: an oversized sharedStrings.xml blanks every text cell in the
  // book, and without this the result would claim to be complete while holding
  // nothing but its numbers. A refused WORKSHEET part needs no flag here — it
  // becomes an `unread` tab, which says so where a reader is looking.
  let truncated = manifest.oversize.length > 0;
  const sharedXml = manifest.parts.get(SHARED_STRINGS_PATH);
  const pool =
    sharedXml === undefined ? { strings: [], truncated: false } : readSharedStrings(sharedXml, maxChars);
  if (pool.truncated) truncated = true;

  const workbookXml = manifest.parts.get(WORKBOOK_PATH);
  const relTargets =
    manifest.parts.get(WORKBOOK_RELS_PATH) === undefined
      ? new Map<string, string>()
      : readRelTargets(manifest.parts.get(WORKBOOK_RELS_PATH) as string);

  // A workbook part that is absent or oversized still leaves the worksheets
  // themselves readable — fall back to the parts that are unambiguously
  // worksheets, named as Excel numbers them, so the file is not a dead end.
  const refs: { name: string; path: string | undefined }[] =
    workbookXml === undefined
      ? manifest.names
          .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/u.test(name))
          .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
          .map((path, at) => ({ name: `Sheet${at + 1}`, path }))
      : readSheetRefs(workbookXml).map((ref) => ({
          name: ref.name,
          path: ref.relId === undefined ? undefined : relTargets.get(ref.relId),
        }));

  const visible = refs.slice(0, maxSheets);
  const sheetsOmitted = refs.length - visible.length;

  // Pass two: ONE WORKSHEET AT A TIME, and only until a budget runs out.
  //
  // Reading them together was the bug this bound exists for: a ~1 MB zip
  // naming fifty 32 MiB sheets is inside every per-part ceiling and still
  // inflates gigabytes in one call, because `unzipSync` hands back every
  // wanted entry at once. Sequentially, the working set is one part; a sheet
  // the character budget will never reach is never inflated at all; and
  // `bytesLeft` stops the walk on a workbook whose sheets are individually
  // modest and collectively enormous. Re-walking the central directory per
  // sheet is the trivial cost this module's header already accounts for.
  let charsLeft = maxChars;
  const sheets: XlsxSheet[] = visible.map((ref) => {
    const unreadSheet: XlsxSheet = {
      name: ref.name,
      rows: [],
      totalRows: 0,
      totalCols: 0,
      rowsTruncated: false,
      colsTruncated: false,
      unread: true,
    };
    // A sheet the budget never reached is a truncation of the WORKBOOK, and is
    // reported as one; a part that is simply absent is not.
    if (charsLeft <= 0) {
      truncated = true;
      return unreadSheet;
    }
    if (ref.path === undefined) return unreadSheet;
    const read = readOoxmlTextParts(bytes, (name) => name === ref.path, {
      ...partOpts,
      maxTotalBytes: bytesLeft,
    });
    bytesLeft -= read.bytesRead;
    const xml = read.parts.get(ref.path);
    // Absent, oversized, or past the container budget — one honest tab either
    // way: a named-but-unread sheet, never a dropped one.
    if (xml === undefined) return unreadSheet;
    const totalRows = countRows(xml);
    const scan = scanSheet(xml, pool.strings, { maxRows, maxCols, charBudget: charsLeft });
    charsLeft -= scan.charsUsed;
    if (scan.budgetHit) truncated = true;
    return {
      name: ref.name,
      rows: scan.rows,
      totalRows: Math.max(totalRows, scan.rows[scan.rows.length - 1]?.row ?? 0),
      totalCols: scan.totalCols,
      rowsTruncated: scan.rowsTruncated || totalRows > maxRows,
      colsTruncated: scan.colsTruncated,
      // A sheet the budget stopped before it yielded a single cell is not an
      // empty sheet, and must not read as one.
      unread: scan.budgetHit && scan.rows.length === 0,
    };
  });

  const title = coreTitleFrom(manifest.parts.get(CORE_PROPS_PATH));
  return {
    sheets,
    sheetsOmitted,
    truncated,
    ...(title === undefined ? {} : { title }),
  };
}
