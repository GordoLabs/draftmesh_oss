// Issue #145: the shared workbook reader, against real SpreadsheetML built in
// test/helpers/xlsx-fixture.ts. This is the suite that matters most — the web
// renderer and the daemon extractor are both thin layers over `readXlsx`, so a
// cell type or an indirection that is wrong here is wrong on both surfaces.

import { describe, expect, it } from "vitest";
import {
  colIndexFromRef,
  colLabel,
  readXlsx,
} from "../../src/docs/ooxml/xlsx.js";
import { decodeXmlText, firstElementText, scanXml } from "../../src/docs/ooxml/xml.js";
import {
  readOoxmlBinaryParts,
  readOoxmlTextParts,
  resolveRelTarget,
} from "../../src/docs/ooxml/zip.js";
import {
  buildBloatedXlsx,
  buildLargeXlsx,
  buildXlsx,
  corruptXlsxBytes,
} from "../../../../test/helpers/xlsx-fixture.js";

function textAt(book: ReturnType<typeof readXlsx>, sheet: number, row: number, col: number): string {
  return book.sheets[sheet]?.rows.find((r) => r.row === row)?.cells.find((c) => c.col === col)?.text ?? "";
}

describe("readXlsx — sheets, order and names", () => {
  it("takes tab order and names from workbook.xml, resolved through the rels file", () => {
    // rIds AND worksheet file names both run counter to sheet order, which is
    // the everyday `rId3 → sheet1.xml` shape. A reader that sorted by file
    // name, or that assumed rId1 is the first sheet, gets this backwards.
    const bytes = buildXlsx({
      crossedRels: true,
      sheets: [
        { name: "Summary", rows: [["alpha"]] },
        { name: "Detail", rows: [["beta"]] },
        { name: "Notes", rows: [["gamma"]] },
      ],
    });

    const book = readXlsx(bytes);

    expect(book.sheets.map((s) => s.name)).toEqual(["Summary", "Detail", "Notes"]);
    expect(textAt(book, 0, 1, 1)).toBe("alpha");
    expect(textAt(book, 1, 1, 1)).toBe("beta");
    expect(textAt(book, 2, 1, 1)).toBe("gamma");
  });

  it("caps the number of sheets and says how many it left out", () => {
    const bytes = buildXlsx({
      sheets: [1, 2, 3, 4].map((n) => ({ name: `S${n}`, rows: [[`v${n}`]] })),
    });

    const book = readXlsx(bytes, { maxSheets: 2 });

    expect(book.sheets.map((s) => s.name)).toEqual(["S1", "S2"]);
    expect(book.sheetsOmitted).toBe(2);
  });

  it("returns the author's dc:title, and nothing when there is none", () => {
    const titled = readXlsx(buildXlsx({ title: "Q3 Model", sheets: [{ name: "A", rows: [["x"]] }] }));
    expect(titled.title).toBe("Q3 Model");

    const untitled = readXlsx(buildXlsx({ sheets: [{ name: "A", rows: [["x"]] }] }));
    expect(untitled.title).toBeUndefined();
  });

  it("throws only for bytes that are not a container at all", () => {
    expect(() => readXlsx(corruptXlsxBytes())).toThrow();
  });
});

describe("readXlsx — cell values", () => {
  const book = readXlsx(
    buildXlsx({
      sheets: [
        {
          name: "Types",
          rows: [
            ["Region", { inline: "Inline value" }, 42],
            [{ bool: true }, { bool: false }, { error: "#DIV/0!" }],
            [{ formula: "SUM(C1:C1)", cached: "42" }, null, { shared: "  padded  " }],
          ],
        },
      ],
    })
  );

  it("resolves shared strings, inline strings and numbers", () => {
    expect(textAt(book, 0, 1, 1)).toBe("Region");
    expect(textAt(book, 0, 1, 2)).toBe("Inline value");
    expect(textAt(book, 0, 1, 3)).toBe("42");
  });

  it("spells booleans out, and keeps an error code as the author sees it", () => {
    expect(textAt(book, 0, 2, 1)).toBe("TRUE");
    expect(textAt(book, 0, 2, 2)).toBe("FALSE");
    expect(textAt(book, 0, 2, 3)).toBe("#DIV/0!");
  });

  it("shows a formula's CACHED value and marks the cell as a formula", () => {
    const cell = book.sheets[0]?.rows.find((r) => r.row === 3)?.cells.find((c) => c.col === 1);
    expect(cell?.text).toBe("42");
    expect(cell?.formula).toBe(true);
    // A plain value cell is not marked.
    expect(book.sheets[0]?.rows[0]?.cells[0]?.formula).toBe(false);
  });

  it("keeps a shared string's preserved whitespace", () => {
    expect(textAt(book, 0, 3, 3)).toBe("  padded  ");
  });

  it("stores rows sparsely: an empty cell occupies nothing", () => {
    const row = book.sheets[0]?.rows.find((r) => r.row === 3);
    expect(row?.cells.map((c) => c.col)).toEqual([1, 3]);
  });

  it("numbers rows and columns by position when the file omits r references", () => {
    const noRefs = readXlsx(
      buildXlsx({
        sheets: [
          {
            name: "Exported",
            omitRefs: true,
            rows: [
              ["a", "b"],
              ["c", "d"],
            ],
          },
        ],
      })
    );

    expect(noRefs.sheets[0]?.rows.map((r) => r.row)).toEqual([1, 2]);
    expect(textAt(noRefs, 0, 2, 2)).toBe("d");
  });
});

describe("readXlsx — caps", () => {
  it("reads the first maxRows rows and still reports the true total", () => {
    const book = readXlsx(buildLargeXlsx(120, 3), { maxRows: 10 });
    const sheet = book.sheets[0];

    expect(sheet?.rows).toHaveLength(10);
    expect(sheet?.rows[9]?.row).toBe(10);
    // Counted past the cap — and NOT taken from <dimension>, which the
    // fixture deliberately writes as A1:XFD1048576.
    expect(sheet?.totalRows).toBe(120);
    expect(sheet?.rowsTruncated).toBe(true);
  });

  it("reads the first maxCols columns and reports the widest column seen", () => {
    const book = readXlsx(buildLargeXlsx(2, 12), { maxCols: 4 });
    const sheet = book.sheets[0];

    expect(sheet?.rows[0]?.cells.map((c) => c.col)).toEqual([1, 2, 3, 4]);
    expect(sheet?.colsTruncated).toBe(true);
    expect(sheet?.totalCols).toBe(12);
  });

  it("states no truncation when everything fit", () => {
    const book = readXlsx(buildLargeXlsx(3, 3));
    expect(book.sheets[0]?.rowsTruncated).toBe(false);
    expect(book.sheets[0]?.colsTruncated).toBe(false);
    expect(book.truncated).toBe(false);
  });

  it("stops at the character budget and reports the workbook as truncated", () => {
    const book = readXlsx(buildLargeXlsx(50, 4), { maxChars: 40 });

    expect(book.truncated).toBe(true);
    const kept = book.sheets[0]?.rows.flatMap((r) => r.cells).reduce((n, c) => n + c.text.length, 0) ?? 0;
    expect(kept).toBeLessThanOrEqual(40);
    // What it did read is still there — a budget stop is a truncation, not a loss.
    expect(kept).toBeGreaterThan(0);
  });

  it("leaves later sheets listed but unread once the budget is gone", () => {
    const book = readXlsx(
      buildXlsx({
        sheets: [
          { name: "First", rows: [[{ inline: "aaaaaaaaaa" }, { inline: "bbbbbbbbbb" }]] },
          { name: "Second", rows: [[{ inline: "cccccccccc" }]] },
        ],
      }),
      { maxChars: 12 }
    );

    expect(book.sheets.map((s) => s.name)).toEqual(["First", "Second"]);
    expect(book.sheets[1]?.unread).toBe(true);
    expect(book.truncated).toBe(true);
  });

  it("marks a sheet unread rather than failing when its part is oversized", () => {
    // Big enough that the worksheet part clears the ceiling while the
    // manifest parts (workbook.xml and its rels) stay well under it — so the
    // tab is still NAMED from a workbook.xml that was read.
    const bytes = buildLargeXlsx(400, 4, "Wide");

    const book = readXlsx(bytes, { maxPartBytes: 4_000 });

    expect(book.sheets[0]).toMatchObject({ name: "Wide", unread: true, rows: [] });
  });

  it("will not inflate a whole workbook's worth of parts because each one fits", () => {
    // The zip-bomb shape: every sheet is comfortably inside `maxPartBytes`,
    // and their SUM is what would take the process out. A per-part ceiling
    // alone let this through — 20 sheets × 20 MiB from a 1 MB file grew the
    // heap by 803 MiB — so the ceiling is on the total, and a sheet past it is
    // an unread tab like any other.
    const bytes = buildBloatedXlsx(20, 2_000_000);
    expect(bytes.length).toBeLessThan(1_000_000);

    const book = readXlsx(bytes, {
      maxPartBytes: 4_000_000,
      maxTotalBytes: 5_000_000,
      // No character budget in the way: the BYTE ceiling has to be what stops
      // this, since a sheet of empty cells would spend no characters at all.
      maxChars: 100_000_000,
    });

    expect(book.sheets).toHaveLength(20);
    // Two sheets fit the 5 MB ceiling; the rest are named and unread.
    expect(book.sheets.filter((sheet) => !sheet.unread)).toHaveLength(2);
    expect(book.sheets.slice(2).every((sheet) => sheet.unread)).toBe(true);
  });

  it("says the workbook is truncated when a MANIFEST part was too large to read", () => {
    // An oversized sharedStrings.xml blanks every text cell in the book. With
    // no tab of its own to carry the news, silence here would be a workbook
    // that claims to be complete while holding only its numbers.
    const bytes = buildXlsx({
      sheets: [{ name: "S", rows: [[{ shared: "z".repeat(6_000) }, { shared: "North" }, 42]] }],
    });

    const book = readXlsx(bytes, { maxPartBytes: 3_000 });

    expect(book.truncated).toBe(true);
    expect(book.sheets[0]?.unread).toBe(false);
    expect(textAt(book, 0, 1, 3)).toBe("42");
    expect(textAt(book, 0, 1, 2)).toBe("");
  });
});

describe("the OOXML primitives", () => {
  it("maps column references both ways", () => {
    expect(colIndexFromRef("A1")).toBe(1);
    expect(colIndexFromRef("AB12")).toBe(28);
    expect(colIndexFromRef("12")).toBe(0);
    expect(colLabel(1)).toBe("A");
    expect(colLabel(28)).toBe("AB");
  });

  it("resolves relationship targets the three ways real files write them", () => {
    expect(resolveRelTarget("xl", "worksheets/sheet1.xml")).toBe("xl/worksheets/sheet1.xml");
    expect(resolveRelTarget("xl/worksheets", "../media/image1.png")).toBe("xl/media/image1.png");
    expect(resolveRelTarget("xl", "/xl/sharedStrings.xml")).toBe("xl/sharedStrings.xml");
  });

  it("decodes the predefined entities and numeric references", () => {
    expect(decodeXmlText("a &lt;b&gt; &amp; &quot;c&quot; &apos;d&apos;")).toBe(`a <b> & "c" 'd'`);
    expect(decodeXmlText("&#65;&#x42;")).toBe("AB");
  });

  it("reports a self-closing element as open-then-close", () => {
    const events: string[] = [];
    scanXml(`<a><b r="1"/></a>`, {
      open: (name) => void events.push(`open:${name}`),
      close: (name) => void events.push(`close:${name}`),
    });
    expect(events).toEqual(["open:a", "open:b", "close:b", "close:a"]);
  });

  it("does not end a tag on a > inside an attribute value", () => {
    const seen: Record<string, string>[] = [];
    scanXml(`<c><f>IF(A1&gt;2,"x","y")</f></c>`, {
      open: (_name, attrs) => void seen.push({ ...attrs }),
    });
    expect(seen).toHaveLength(2);

    const attrs: Record<string, string>[] = [];
    scanXml(`<t v="a>b">x</t>`, { open: (_n, a) => void attrs.push({ ...a }) });
    expect(attrs[0]?.["v"]).toBe("a>b");
  });

  it("skips comments, declarations and CDATA markup while keeping CDATA text", () => {
    let text = "";
    scanXml(`<?xml version="1.0"?><!-- note --><a><![CDATA[raw & <text>]]></a>`, {
      text: (chunk) => void (text += chunk),
    });
    expect(text).toBe("raw & <text>");
  });

  it("stops the scan as soon as a visitor says so", () => {
    const names: string[] = [];
    scanXml("<a><b/><c/></a>", {
      open(name) {
        names.push(name);
        return name !== "b";
      },
    });
    expect(names).toEqual(["a", "b"]);
  });

  it("reads a single element's text without a visitor", () => {
    expect(firstElementText("<x><dc:title>Q3</dc:title></x>", "dc:title")).toBe("Q3");
    expect(firstElementText("<x/>", "dc:title")).toBeUndefined();
  });
});

/**
 * A hand-built zip: ONE stored local entry holding `data`, and a central
 * directory of `names.length` entries that all point at it, each declaring
 * `declaredSize` uncompressed. fflate copies a stored entry's COMPRESSED size
 * and ignores the uncompressed claim, so this is the shape that turns a small
 * file into names × data of memory.
 */
function aliasedStoredZip(data: Uint8Array, names: string[], declaredSize: number): Uint8Array {
  const enc = new TextEncoder();
  const first = enc.encode(names[0] ?? "x");
  const cd = names.map((name) => enc.encode(name));
  const cdSize = cd.reduce((sum, n) => sum + 46 + n.length, 0);
  const localSize = 30 + first.length + data.length;
  const out = new Uint8Array(localSize + cdSize + 22);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint32(18, data.length, true);
  view.setUint32(22, declaredSize, true);
  view.setUint16(26, first.length, true);
  out.set(first, 30);
  out.set(data, 30 + first.length);
  let at = localSize;
  for (const name of cd) {
    view.setUint32(at, 0x02014b50, true);
    view.setUint16(at + 4, 20, true);
    view.setUint16(at + 6, 20, true);
    view.setUint32(at + 20, data.length, true);
    view.setUint32(at + 24, declaredSize, true);
    view.setUint16(at + 28, name.length, true);
    view.setUint32(at + 42, 0, true);
    out.set(name, at + 46);
    at += 46 + name.length;
  }
  view.setUint32(at, 0x06054b50, true);
  view.setUint16(at + 8, cd.length, true);
  view.setUint16(at + 10, cd.length, true);
  view.setUint32(at + 12, cdSize, true);
  view.setUint32(at + 16, localSize, true);
  return out;
}

describe("the declared-size gate — stored entries", () => {
  const data = new TextEncoder().encode("<x>" + "a".repeat(100_000) + "</x>");
  const names = Array.from({ length: 50 }, (_, i) => `word/a${String(i).padStart(2, "0")}.xml`);

  it("charges a stored entry the bytes fflate copies, not the size it declares", () => {
    // One entry claiming 0 bytes over 100 KB of data: the uncompressed claim
    // alone would admit it under any ceiling at all.
    const bytes = aliasedStoredZip(data, names.slice(0, 1), 0);

    const read = readOoxmlBinaryParts(bytes, () => true, {
      maxPartBytes: 50_000,
      maxTotalBytes: 50_000,
    });

    expect(read.parts.size).toBe(0);
    expect(read.oversize).toEqual(["word/a00.xml"]);
  });

  it("bounds directory entries that alias one stored local entry by their sum", () => {
    // Fifty names over one 100 KB entry, each declaring 0: before the gate
    // charged stored entries their copied size this materialised 5 MB from a
    // ~100 KB file, and the shape scales to gigabytes.
    const bytes = aliasedStoredZip(data, names, 0);
    expect(bytes.length).toBeLessThan(110_000);

    const text = readOoxmlTextParts(bytes, () => true, {
      maxPartBytes: 1_000_000,
      maxTotalBytes: 250_000,
    });
    const binary = readOoxmlBinaryParts(bytes, () => true, {
      maxPartBytes: 1_000_000,
      maxTotalBytes: 250_000,
    });

    for (const read of [text, binary]) {
      expect(read.parts.size).toBe(2);
      expect(read.oversize).toHaveLength(48);
      expect(read.bytesRead).toBe(2 * data.length);
    }
  });
});
