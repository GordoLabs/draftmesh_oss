// ---------------------------------------------------------------------------
// A real, minimal .xlsx builder for tests (issue #145).
//
// Both halves of Excel support — the browser preview grid and the daemon text
// extractor — run the SAME reader (packages/engine/src/docs/ooxml/xlsx.ts), so
// the reader has to be proved against ACTUAL SpreadsheetML: the whole risk of
// the feature is in the zip/XML shape, not in the code above it. The workbook
// is therefore assembled here part-by-part rather than committed as an opaque
// binary, which also keeps every asserted value readable in the test.
//
// What the builder can express is exactly the set of live branches in the
// reader: shared strings (with `xml:space="preserve"`), inline strings,
// numbers, booleans, error codes, formulas with a cached value, self-closing
// empty cells, rows and cells written WITHOUT their `r` reference (openpyxl
// and several exporters omit it), and — `crossedRels` — a workbook whose
// relationship ids and worksheet FILE NAMES both run counter to sheet order,
// which is the everyday shape (`rId3` → `sheet1.xml`) that a reader ignoring
// the rels file silently gets wrong.
// ---------------------------------------------------------------------------

import { zipSync, strToU8 } from "fflate";

export type XlsxCellSpec =
  | string
  | number
  | null
  | { shared: string }
  | { inline: string }
  | { bool: boolean }
  | { error: string }
  | { formula: string; cached: string };

export interface XlsxSheetSpec {
  name: string;
  /** Rows of cells, top to bottom; `null` is an empty (self-closing) cell. */
  rows: XlsxCellSpec[][];
  /** Write `<row>`/`<c>` with no `r` attribute at all. */
  omitRefs?: boolean;
}

export interface XlsxFixtureOptions {
  sheets: XlsxSheetSpec[];
  /** `dc:title` in docProps/core.xml. Omit for a workbook with none. */
  title?: string;
  /**
   * Give relationship ids AND worksheet file names the reverse of sheet
   * order, so tab order can only be right if the rels indirection is honoured.
   */
  crossedRels?: boolean;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

/** 1 → "A", 28 → "AB" (the fixture's own, so the reader's is not its oracle). */
function columnLabel(index: number): string {
  let label = "";
  let n = index;
  while (n > 0) {
    const remainder = (n - 1) % 26;
    label = String.fromCharCode(65 + remainder) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

function cellXml(spec: XlsxCellSpec, ref: string | undefined, pool: string[]): string {
  const at = ref === undefined ? "" : ` r="${ref}"`;
  if (spec === null) return `<c${at}/>`;
  if (typeof spec === "number") return `<c${at}><v>${spec}</v></c>`;
  if (typeof spec === "string" || "shared" in spec) {
    const shared = typeof spec === "string" ? spec : spec.shared;
    let index = pool.indexOf(shared);
    if (index === -1) {
      index = pool.length;
      pool.push(shared);
    }
    return `<c${at} t="s"><v>${index}</v></c>`;
  }
  if ("inline" in spec) {
    return `<c${at} t="inlineStr"><is><t xml:space="preserve">${escapeXml(spec.inline)}</t></is></c>`;
  }
  if ("bool" in spec) return `<c${at} t="b"><v>${spec.bool ? 1 : 0}</v></c>`;
  if ("error" in spec) return `<c${at} t="e"><v>${escapeXml(spec.error)}</v></c>`;
  return `<c${at}><f>${escapeXml(spec.formula)}</f><v>${escapeXml(spec.cached)}</v></c>`;
}

function sheetXml(sheet: XlsxSheetSpec, pool: string[]): string {
  const rows = sheet.rows
    .map((cells, rowAt) => {
      const rowNumber = rowAt + 1;
      const body = cells
        .map((cell, colAt) =>
          cellXml(
            cell,
            sheet.omitRefs === true ? undefined : `${columnLabel(colAt + 1)}${rowNumber}`,
            pool
          )
        )
        .join("");
      const at = sheet.omitRefs === true ? "" : ` r="${rowNumber}"`;
      return `<row${at}>${body}</row>`;
    })
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    // A dimension a naive reader would believe — deliberately absurd, so a
    // reader that sourced its row total from here would say so out loud.
    `<dimension ref="A1:XFD1048576"/><sheetData>${rows}</sheetData></worksheet>`
  );
}

/** A real .xlsx: OPC container, workbook, rels, shared strings, worksheets. */
export function buildXlsx(options: XlsxFixtureOptions): Uint8Array {
  const { sheets, crossedRels = false } = options;
  const count = sheets.length;
  const pool: string[] = [];

  const parts: Record<string, Uint8Array> = {};
  const entries = sheets.map((sheet, at) => {
    const ordinal = crossedRels ? count - at : at + 1;
    return {
      sheet,
      relId: `rId${ordinal}`,
      path: `xl/worksheets/sheet${ordinal}.xml`,
    };
  });

  for (const entry of entries) {
    parts[entry.path] = strToU8(sheetXml(entry.sheet, pool));
  }

  parts["[Content_Types].xml"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      `</Types>`
  );

  parts["_rels/.rels"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
      `</Relationships>`
  );

  parts["xl/workbook.xml"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
      entries
        .map(
          (entry, at) =>
            `<sheet name="${escapeXml(entry.sheet.name)}" sheetId="${at + 1}" r:id="${entry.relId}"/>`
        )
        .join("") +
      `</sheets></workbook>`
  );

  parts["xl/_rels/workbook.xml.rels"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      entries
        .map(
          (entry) =>
            `<Relationship Id="${entry.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/${entry.path.split("/").pop() ?? ""}"/>`
        )
        .join("") +
      `<Relationship Id="rIdShared" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
      `</Relationships>`
  );

  // Written last: the pool is filled while the worksheets are serialised.
  parts["xl/sharedStrings.xml"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${pool.length}" uniqueCount="${pool.length}">` +
      pool.map((value) => `<si><t xml:space="preserve">${escapeXml(value)}</t></si>`).join("") +
      `</sst>`
  );

  parts["docProps/core.xml"] = strToU8(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
      `xmlns:dc="http://purl.org/dc/elements/1.1/">` +
      (options.title === undefined ? "" : `<dc:title>${escapeXml(options.title)}</dc:title>`) +
      `</cp:coreProperties>`
  );

  return zipSync(parts);
}

/** Bytes that are not a zip at all — the "damaged workbook" case. */
export function corruptXlsxBytes(): Uint8Array {
  return strToU8("PK this is not really a workbook");
}

/**
 * A workbook whose sheets are each `perSheetBytes` of worksheet XML — the
 * zip-bomb shape, and the reason `MAX_TOTAL_PART_BYTES` exists.
 *
 * Every sheet is the SAME bytes, so this is cheap to build and compresses to a
 * few hundred KB whatever `sheetCount × perSheetBytes` comes to: a container
 * inside every per-part ceiling that still names gigabytes of parts. Measured
 * against the pre-fix reader, twenty 20 MiB sheets in a 1 MB file grew the
 * process by 803 MiB.
 */
export function buildBloatedXlsx(sheetCount: number, perSheetBytes: number): Uint8Array {
  const chunk = `<row r="1"><c r="A1" t="inlineStr"><is><t>${"x".repeat(1024)}</t></is></c></row>`;
  const body = strToU8(
    `<?xml version="1.0"?><worksheet><sheetData>` +
      chunk.repeat(Math.ceil(perSheetBytes / chunk.length)) +
      `</sheetData></worksheet>`
  );

  const parts: Record<string, Uint8Array> = {};
  const rels: string[] = [];
  const sheetEls: string[] = [];
  for (let at = 1; at <= sheetCount; at += 1) {
    parts[`xl/worksheets/sheet${at}.xml`] = body;
    rels.push(
      `<Relationship Id="rId${at}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${at}.xml"/>`
    );
    sheetEls.push(`<sheet name="S${at}" sheetId="${at}" r:id="rId${at}"/>`);
  }
  parts["xl/workbook.xml"] = strToU8(
    `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      `<sheets>${sheetEls.join("")}</sheets></workbook>`
  );
  parts["xl/_rels/workbook.xml.rels"] = strToU8(
    `<?xml version="1.0"?><Relationships>${rels.join("")}</Relationships>`
  );
  return zipSync(parts, { level: 9 });
}

/** A single sheet of `rows` × `cols` numbered cells, for the cap tests. */
export function buildLargeXlsx(rows: number, cols: number, name = "Big"): Uint8Array {
  const grid: XlsxCellSpec[][] = [];
  for (let r = 0; r < rows; r += 1) {
    const row: XlsxCellSpec[] = [];
    for (let c = 0; c < cols; c += 1) row.push({ inline: `r${r + 1}c${c + 1}` });
    grid.push(row);
  }
  return buildXlsx({ sheets: [{ name, rows: grid }] });
}
