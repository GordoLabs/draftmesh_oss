import { inflateSync } from "node:zlib";

type PdfObject = { dict: string; data: Buffer | null };
type ToUnicode = Map<number, string>;

export type PdfTextRun = { fontSize: number; x: number; y: number };

/**
 * The text a pdfkit-produced PDF carries, decoded the way pdftotext and
 * copy-paste decode it — through each embedded font's ToUnicode CMap — so an
 * assertion sees what a reader sees: the right letters, a □ placeholder, or
 * U+FFFD for a glyph the map cannot name, never the wrong Latin letter the
 * standard-14 WinAnsi fonts used to produce (#626).
 *
 * Deliberately minimal, like the zip reader in export-document.test.ts: it
 * reads pdfkit's own output (a direct numeric /Length, FlateDecode, Identity-H
 * CID fonts with bfrange CMaps, one text object per line), not PDF in general.
 * Text objects on one baseline are joined directly; a new baseline starts a
 * new line.
 */
export function extractPdfText(bytes: Uint8Array): string {
  const buf = Buffer.from(bytes);
  const objects = parseObjects(buf);
  const fontMaps = new Map<number, ToUnicode | null>();
  for (const [num, obj] of objects) {
    if (!/\/Type\s*\/Font\b/.test(obj.dict) || /\/Subtype\s*\/CIDFontType/.test(obj.dict)) continue;
    const toUnicode = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(obj.dict);
    if (toUnicode === null) {
      fontMaps.set(num, null); // a standard-14 font: one byte per character
      continue;
    }
    const cmap = objects.get(Number(toUnicode[1]));
    if (cmap?.data == null) throw new Error(`font ${num}: ToUnicode stream ${toUnicode[1]} missing`);
    fontMaps.set(num, parseCmap(cmap.data.toString("latin1")));
  }
  return pageOrder(objects)
    .map((num) => {
      const page = objects.get(num);
      if (page === undefined) throw new Error(`page object ${num} missing`);
      return pageText(objects, page, fontMaps);
    })
    .join("\n");
}

/** The /BaseFont names the PDF declares (subset-prefixed for embedded fonts). */
export function pdfFontNames(bytes: Uint8Array): string[] {
  const text = Buffer.from(bytes).toString("latin1");
  return [...new Set([...text.matchAll(/\/BaseFont\s*\/([^\s/>]+)/g)].map((m) => m[1] ?? ""))];
}

/**
 * Positioned text runs from pdfkit page content streams. This intentionally
 * exposes only the font size and text matrix origin needed by layout tests;
 * text decoding remains the job of extractPdfText above.
 */
export function pdfTextRuns(bytes: Uint8Array): PdfTextRun[] {
  const objects = parseObjects(Buffer.from(bytes));
  const runs: PdfTextRun[] = [];
  for (const num of pageOrder(objects)) {
    const page = objects.get(num);
    if (page === undefined) throw new Error(`page object ${num} missing`);
    const contents = /\/Contents\s+(\[[^\]]*\]|\d+\s+0\s+R)/.exec(page.dict);
    const streams =
      contents === null
        ? []
        : [...(contents[1] ?? "").matchAll(/(\d+)\s+0\s+R/g)].map((ref) => Number(ref[1]));
    const content = streams.map((stream) => objects.get(stream)?.data?.toString("latin1") ?? "").join("\n");
    for (const block of content.matchAll(/BT([\s\S]*?)ET/g)) {
      const body = block[1] ?? "";
      const tf = /\/\w+\s+([\d.]+)\s+Tf/.exec(body);
      const tm = /1\s+0\s+0\s+1\s+(-?[\d.]+)\s+(-?[\d.]+)\s+Tm/.exec(body);
      if (tf !== null && tm !== null) {
        runs.push({ fontSize: Number(tf[1]), x: Number(tm[1]), y: Number(tm[2]) });
      }
    }
  }
  return runs;
}

function parseObjects(buf: Buffer): Map<number, PdfObject> {
  // latin1 maps each byte to one code unit, so string offsets are byte offsets.
  const text = buf.toString("latin1");
  const objects = new Map<number, PdfObject>();
  const header = /(\d+)\s+0\s+obj\b/g;
  let m: RegExpExecArray | null;
  while ((m = header.exec(text)) !== null) {
    const num = Number(m[1]);
    const dictStart = text.indexOf("<<", m.index + m[0].length);
    const objEnd = text.indexOf("endobj", m.index);
    // A bare string or number object has no dictionary.
    if (dictStart === -1 || (objEnd !== -1 && dictStart > objEnd)) continue;
    const dictEnd = matchDict(text, dictStart);
    const dict = text.slice(dictStart, dictEnd);
    let data: Buffer | null = null;
    const stream = /^\s*stream(\r\n|\n)/.exec(text.slice(dictEnd, dictEnd + 12));
    if (stream !== null) {
      const length = /\/Length\s+(\d+)(?!\s+0\s+R)/.exec(dict);
      if (length === null) throw new Error(`object ${num}: indirect or missing /Length`);
      const start = dictEnd + stream[0].length;
      const end = start + Number(length[1]);
      data = buf.subarray(start, end);
      if (/\/Filter\s*\/FlateDecode/.test(dict)) data = inflateSync(data);
      // Binary stream bytes can spell "N 0 obj"; resume after them.
      header.lastIndex = end;
    }
    objects.set(num, { dict, data });
  }
  return objects;
}

/** Index just past the `>>` that closes the dictionary opening at `start`. */
function matchDict(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text.startsWith("<<", i)) {
      depth++;
      i++;
    } else if (text.startsWith(">>", i)) {
      depth--;
      i++;
      if (depth === 0) return i + 1;
    }
  }
  throw new Error("unbalanced dictionary");
}

function parseCmap(cmap: string): ToUnicode {
  const map: ToUnicode = new Map();
  // Destinations are UTF-16BE units, space-separated for a ligature or an
  // astral character ("0066 0069" is "fi").
  const utf16 = (hex: string): string =>
    String.fromCharCode(...hex.trim().split(/\s+/).map((unit) => parseInt(unit, 16)));
  // pdfkit writes `<lo> <hi> [<dst> <dst> …]` ranges, 256 glyphs a chunk.
  for (const range of cmap.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*\[([^\]]*)\]/gi)) {
    let gid = parseInt(range[1] ?? "0", 16);
    for (const dst of (range[3] ?? "").matchAll(/<([0-9a-f ]+)>/gi)) map.set(gid++, utf16(dst[1] ?? ""));
  }
  for (const section of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/gi)) {
    for (const pair of (section[1] ?? "").matchAll(/<([0-9a-f]+)>\s*<([0-9a-f ]+)>/gi)) {
      map.set(parseInt(pair[1] ?? "0", 16), utf16(pair[2] ?? ""));
    }
  }
  return map;
}

/** Reading order from the page tree's /Kids. */
function pageOrder(objects: Map<number, PdfObject>): number[] {
  for (const obj of objects.values()) {
    if (!/\/Type\s*\/Pages\b/.test(obj.dict)) continue;
    const kids = /\/Kids\s*\[([^\]]*)\]/.exec(obj.dict);
    if (kids !== null) return [...(kids[1] ?? "").matchAll(/(\d+)\s+0\s+R/g)].map((kid) => Number(kid[1]));
  }
  throw new Error("no /Pages object");
}

function pageText(objects: Map<number, PdfObject>, page: PdfObject, fontMaps: Map<number, ToUnicode | null>): string {
  const resourcesRef = /\/Resources\s+(\d+)\s+0\s+R/.exec(page.dict);
  const resources = resourcesRef !== null ? (objects.get(Number(resourcesRef[1]))?.dict ?? "") : page.dict;
  const fonts = new Map<string, number>();
  for (const ref of resources.matchAll(/\/(\w+)\s+(\d+)\s+0\s+R/g)) {
    const num = Number(ref[2]);
    if (fontMaps.has(num)) fonts.set(ref[1] ?? "", num);
  }
  const contents = /\/Contents\s+(\[[^\]]*\]|\d+\s+0\s+R)/.exec(page.dict);
  const streams = contents === null ? [] : [...(contents[1] ?? "").matchAll(/(\d+)\s+0\s+R/g)].map((r) => Number(r[1]));
  const content = streams.map((num) => objects.get(num)?.data?.toString("latin1") ?? "").join("\n");

  let font: ToUnicode | null | undefined;
  let lastY: number | null = null;
  let out = "";
  for (const block of content.matchAll(/BT([\s\S]*?)ET/g)) {
    const body = block[1] ?? "";
    const tf = /\/(\w+)\s+[\d.]+\s+Tf/.exec(body);
    if (tf !== null) {
      const ref = fonts.get(tf[1] ?? "");
      font = ref === undefined ? undefined : fontMaps.get(ref);
    }
    const tm = /(-?[\d.]+)\s+(-?[\d.]+)\s+Tm/.exec(body);
    const y: number | null = tm !== null ? Number(tm[2]) : lastY;
    let run = "";
    for (const str of body.matchAll(/<([0-9a-fA-F]+)>|\(((?:\\.|[^\\)])*)\)/g)) {
      run += str[1] !== undefined ? decodeHex(str[1], font) : decodeLiteral(str[2] ?? "");
    }
    if (out !== "" && (lastY === null || y === null || Math.abs(y - lastY) > 0.01)) out += "\n";
    out += run;
    lastY = y;
  }
  return out;
}

function decodeHex(hex: string, font: ToUnicode | null | undefined): string {
  // No CMap: a standard-14 font, one WinAnsi byte per character (latin1 is
  // close enough for what the tests assert on).
  if (font == null) return Buffer.from(hex, "hex").toString("latin1");
  let out = "";
  for (let i = 0; i + 4 <= hex.length; i += 4) {
    out += font.get(parseInt(hex.slice(i, i + 4), 16)) ?? "�";
  }
  return out;
}

function decodeLiteral(literal: string): string {
  const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
  return literal.replace(/\\(\d{1,3}|.)/g, (_match, esc: string) =>
    /^\d/.test(esc) ? String.fromCharCode(parseInt(esc, 8)) : (escapes[esc] ?? esc)
  );
}
