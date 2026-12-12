import { inflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { exportDocument, isExportFormat } from "@draftmesh/engine/export/export-document";
import { extractPdfText, pdfFontNames, pdfTextRuns } from "../helpers/pdf-text.js";
import { contentHash } from "@draftmesh/engine/docs/content-hash";
import type { ExportRecordOptions } from "@draftmesh/engine/export/export-document";

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"secret note"}} -->';

const SAMPLE = `# Quarterly Plan

Some **bold** and *italic* and \`inline code\` and [a link](https://example.com).

${MARKER}

- alpha
- beta

1. first
2. second

> quoted wisdom

\`\`\`js
const x = 1;
\`\`\`

| Col A | Col B |
| ----- | ----- |
| 1     | 2     |

---

The end.
`;

/**
 * Minimal zip entry reader for the .docx assertion — walks local file headers
 * (PK\x03\x04) and inflates the named entry. Enough for jszip-produced
 * archives (sizes present in the local header, methods 0/8); not a general
 * zip implementation.
 */
function readZipEntry(bytes: Uint8Array, entryName: string): string {
  const buf = Buffer.from(bytes);
  let pos = 0;
  while (pos + 30 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
    const method = buf.readUInt16LE(pos + 8);
    const compressedSize = buf.readUInt32LE(pos + 18);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString("utf8");
    const dataStart = pos + 30 + nameLen + extraLen;
    const data = buf.subarray(dataStart, dataStart + compressedSize);
    if (name === entryName) {
      return method === 8 ? inflateRawSync(data).toString("utf8") : data.toString("utf8");
    }
    pos = dataStart + compressedSize;
  }
  throw new Error(`zip entry not found: ${entryName}`);
}

/**
 * The text of each real footnote in word/footnotes.xml, one string per
 * paragraph, keyed by Word footnote id. The separator notes (ids -1 and 0,
 * which carry a `w:type`) are left out.
 */
function footnoteParagraphs(xml: string): Map<number, string[]> {
  const notes = new Map<number, string[]>();
  for (const [, id, body] of xml.matchAll(/<w:footnote w:id="(\d+)">([\s\S]*?)<\/w:footnote>/g)) {
    const paragraphs = [...(body ?? "").matchAll(/<w:p>([\s\S]*?)<\/w:p>/g)].map(([, p]) =>
      [...(p ?? "").matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)]
        .map(([, text]) => text)
        .join("")
        .replace(/\s+/g, " ")
        .trim()
    );
    notes.set(Number(id), paragraphs);
  }
  return notes;
}

/** The footnote ids of the real Word footnote references, in document order. */
function footnoteReferenceIds(xml: string): number[] {
  return [...xml.matchAll(/<w:footnoteReference w:id="(\d+)"\/>/g)].map(([, id]) => Number(id));
}

/** Extracted PDF text with line breaks and runs of spaces collapsed. */
function flatText(bytes: Uint8Array): string {
  return extractPdfText(bytes).replace(/\s+/g, " ");
}

describe("exportDocument", () => {
  it("recognizes exactly docx and pdf as formats", () => {
    expect(isExportFormat("docx")).toBe(true);
    expect(isExportFormat("pdf")).toBe(true);
    expect(isExportFormat("html")).toBe(false);
    expect(isExportFormat("")).toBe(false);
  });

  it("renders a Word document carrying the prose but never the marker payload", async () => {
    const result = await exportDocument(SAMPLE, "docx", { title: "Quarterly Plan" });
    expect(result.contentType).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    expect(result.extension).toBe("docx");
    // .docx is a zip: PK magic.
    expect(result.bytes[0]).toBe(0x50);
    expect(result.bytes[1]).toBe(0x4b);

    const xml = readZipEntry(result.bytes, "word/document.xml");
    for (const expected of ["Quarterly Plan", "bold", "quoted wisdom", "Col A", "The end."]) {
      expect(xml).toContain(expected);
    }
    expect(xml).not.toContain("secret note");
    expect(xml).not.toContain("@draftmesh");
  });

  it("renders a PDF with the %PDF magic and a real body", async () => {
    const result = await exportDocument(SAMPLE, "pdf", { title: "Quarterly Plan" });
    expect(result.contentType).toBe("application/pdf");
    expect(result.extension).toBe("pdf");
    const head = Buffer.from(result.bytes.subarray(0, 5)).toString("utf8");
    expect(head).toBe("%PDF-");
    // A converted document, not an empty shell.
    expect(result.bytes.length).toBeGreaterThan(1000);
    // Marker payloads must not ride along even as raw bytes.
    expect(Buffer.from(result.bytes).includes("secret note")).toBe(false);
    const text = flatText(result.bytes);
    for (const expected of ["Quarterly Plan", "Some bold and italic and inline code and a link.", "• alpha", "1. first", "quoted wisdom", "const x = 1;", "Col A", "The end."]) {
      expect(text).toContain(expected);
    }
  });

  // #613: the PDF renderer now loads lazily, like the Word one. A realistic
  // document exercises every node type the renderers walk through that path.
  it("renders a PDF and a Word file for a realistic document (#613)", async () => {
    const realistic = `# Launch plan 🚀

Intro with a footnote[^1], ~~struck~~ text, a [link](https://example.com) and \`code\`.

${MARKER}

<!-- an ordinary HTML comment -->

<div align="center">raw html block</div>

- top level
  - nested item
    - deeper item
- [ ] open task
- [x] done task

| Left | Centre | Right |
| :--- | :----: | ----: |
| a    | b      | c     |

![diagram](./images/diagram.png)

Non-Latin: 日本語のテキスト, Ελληνικά, العربية.

> A quote with **bold**.

\`\`\`ts
const answer: number = 42;
\`\`\`

***

[^1]: The footnote body.
`;
    const pdf = await exportDocument(realistic, "pdf", { title: "Launch plan" });
    expect(Buffer.from(pdf.bytes.subarray(0, 5)).toString("latin1")).toBe("%PDF-");
    expect(pdf.bytes.length).toBeGreaterThan(1000);
    expect(Buffer.from(pdf.bytes).includes("secret note")).toBe(false);
    const text = flatText(pdf.bytes);
    for (const expected of ["Launch plan □", "nested item", "☐ open task", "☑ done task", "Centre", "Ελληνικά", "[image: diagram]", "const answer: number = 42;", "Notes", "The footnote body."]) {
      expect(text).toContain(expected);
    }

    const docx = await exportDocument(realistic, "docx", { title: "Launch plan" });
    const xml = readZipEntry(docx.bytes, "word/document.xml");
    for (const expected of ["Launch plan", "nested item", "open task", "Centre", "日本語のテキスト"]) {
      expect(xml).toContain(expected);
    }
    expect(xml).not.toContain("secret note");
    // #621: the footnote is a real Word footnote, not a dangling marker.
    expect(footnoteReferenceIds(xml)).toEqual([1]);
    expect(footnoteParagraphs(readZipEntry(docx.bytes, "word/footnotes.xml")).get(1)).toEqual(["The footnote body."]);
  });

  // #621: Word export used to drop GFM footnotes whole — references and
  // definitions alike. They are now real Word footnotes, numbered the way the
  // in-app reader (remark-gfm) numbers them: by first reference.
  describe("Word footnotes (#621)", () => {
    const NOTES = `# Sources

Notes are numbered in citation order[^second], not definition order[^first], word labels work[^Note], and a note cited twice[^first] keeps its number.

A reference with no definition stays literal: [^missing].

[^first]: The *first* note cites [the source](https://example.com/source) and \`a_function()\`.

    It has a second paragraph.

[^second]: Cited before the others. ${MARKER}

[^note]: A word label, numbered like the rest.

[^unused]: Nobody cites this definition.

[^first]: A duplicate definition GFM ignores.
`;

    it("renders each cited definition as a Word footnote, numbered by first reference", async () => {
      const docx = await exportDocument(NOTES, "docx", { title: "Sources" });
      const body = readZipEntry(docx.bytes, "word/document.xml");
      const notesXml = readZipEntry(docx.bytes, "word/footnotes.xml");

      // One real reference per note, in citation order; the second citation
      // of [^first] repeats its number rather than minting a new footnote.
      expect(footnoteReferenceIds(body)).toEqual([1, 2, 3]);
      expect(body).toMatch(
        /<w:rStyle w:val="FootnoteReference"\/><w:vertAlign w:val="superscript"\/><\/w:rPr><w:t xml:space="preserve">2<\/w:t>/
      );
      expect(body).toContain("[^missing]");

      const notes = footnoteParagraphs(notesXml);
      expect([...notes.keys()]).toEqual([1, 2, 3]);
      expect(notes.get(1)).toEqual(["Cited before the others."]);
      expect(notes.get(2)).toEqual([
        "The first note cites the source and a_function().",
        "It has a second paragraph.",
      ]);
      expect(notes.get(3)).toEqual(["A word label, numbered like the rest."]);

      // Inline formatting survives inside the note: emphasis, a live link
      // (its relationship lives beside footnotes.xml) and code.
      const second = /<w:footnote w:id="2">([\s\S]*?)<\/w:footnote>/.exec(notesXml)?.[1] ?? "";
      expect(second).toContain("<w:i/>");
      expect(second).toMatch(/<w:hyperlink [^>]*r:id="[^"]+"/);
      expect(second).toContain("Courier New");
      expect(readZipEntry(docx.bytes, "word/_rels/footnotes.xml.rels")).toContain('Target="https://example.com/source"');
      expect(second).toContain('<w:pStyle w:val="FootnoteText"/>');

      // Uncited and duplicate definitions render nowhere, as in the reader;
      // marker payloads stay out of the notes as they do out of the body.
      for (const xml of [body, notesXml]) {
        expect(xml).not.toContain("Nobody cites");
        expect(xml).not.toContain("duplicate definition");
        expect(xml).not.toContain("secret note");
        expect(xml).not.toContain("@draftmesh");
      }
    });

    it("keeps a note only another note cites, and notes that open with a table or are empty", async () => {
      const md = `Body cites an outer note[^outer], a table note[^grid] and an empty one[^empty].

[^outer]: Outer text cites an inner note[^inner].
[^inner]: Inner text only another note cites.
[^grid]: | Key | Value |
    | --- | ----- |
    | k   | v     |
[^empty]:
`;
      const docx = await exportDocument(md, "docx", { title: "Nested" });
      expect(footnoteReferenceIds(readZipEntry(docx.bytes, "word/document.xml"))).toEqual([1, 2, 3]);
      const notesXml = readZipEntry(docx.bytes, "word/footnotes.xml");
      const notes = footnoteParagraphs(notesXml);
      // Word has no footnote inside a footnote: the inner note takes the next
      // number and is printed under the note that cites it.
      expect(notes.get(1)).toEqual(["Outer text cites an inner note4.", "4 Inner text only another note cites."]);
      expect(notesXml).not.toMatch(/<w:footnoteReference /);
      const grid = /<w:footnote w:id="2">([\s\S]*?)<\/w:footnote>/.exec(notesXml)?.[1] ?? "";
      expect(grid).toContain("<w:tbl>");
      expect(grid).toContain("Value");
      // The footnote mark always has a paragraph to sit in.
      expect(notes.get(3)).toEqual([""]);
      expect(/<w:footnote w:id="3">([\s\S]*?)<\/w:footnote>/.exec(notesXml)?.[1]).toContain("<w:footnoteRef/>");
    });
  });

  describe("PDF footnotes (#667)", () => {
    const NOTES = `# Sources

Citation order wins[^second], then another note[^first], and the same note again[^first]. A word label works too[^Note].

A reference with no definition stays literal: [^missing].

[^first]: The *first* note cites [the source](https://example.com/source) and \`a_function()\`.

    It has a second paragraph.

[^second]: Cited before the others. ${MARKER}

[^note]: A word label, numbered like the rest.

[^unused]: Nobody cites this definition.

[^first]: A duplicate definition GFM ignores.
`;

    it("numbers cited notes by first reference and renders their definitions in a Notes section", async () => {
      const pdf = await exportDocument(NOTES, "pdf", { title: "Sources" });
      const text = flatText(pdf.bytes);
      const [body = "", notes = ""] = text.split("Notes");

      // Reference marks use first-citation order; the repeat of [^first]
      // reuses 2 instead of minting a fourth note.
      expect(body).toMatch(
        /Citation order wins\s*1\s*, then another note\s*2\s*, and the same note again\s*2\s*\./
      );
      expect(body).toMatch(/A word label works too\s*3\s*\./);
      expect(body).toContain("[^missing]");

      expect(notes).toContain("1. Cited before the others.");
      expect(notes).toMatch(/2\. The first note cites the source and a_function\(\)\s*\./);
      expect(notes).toContain("It has a second paragraph.");
      expect(notes).toContain("3. A word label, numbered like the rest.");
      expect(text).not.toContain("Nobody cites this definition.");
      expect(text).not.toContain("duplicate definition");
      expect(text).not.toContain("secret note");
      expect(text).not.toContain("@draftmesh");
    });

    it("restores the ordinary baseline after a superscript reference mark", async () => {
      const pdf = await exportDocument("Before[^x] after.\n\n[^x]: Note.\n", "pdf", { title: "Baseline" });
      const runs = pdfTextRuns(pdf.bytes);
      const superscript = runs.findIndex((run) => Math.abs(run.fontSize - 11 * 0.72) < 0.01);

      expect(superscript).toBeGreaterThan(0);
      const before = runs[superscript - 1];
      const mark = runs[superscript];
      const after = runs[superscript + 1];
      expect(before?.fontSize).toBeCloseTo(11, 2);
      expect(after?.fontSize).toBeCloseTo(11, 2);
      expect(after?.y).toBeCloseTo(before?.y ?? Number.NaN, 2);
      expect(mark?.y).toBeGreaterThan(before?.y ?? Number.POSITIVE_INFINITY);
    });
  });

  it("survives an empty document", async () => {
    const docx = await exportDocument("", "docx", { title: "empty" });
    const pdf = await exportDocument("", "pdf", { title: "empty" });
    expect(docx.bytes.length).toBeGreaterThan(0);
    expect(pdf.bytes.length).toBeGreaterThan(0);
  });

  // #626: pdfkit's standard-14 fonts only know WinAnsi, so `Ł` became `A` and
  // `日` became `e…` — plausible and silently wrong. Every PDF now embeds a
  // Unicode TrueType font, and the text a reader (or pdftotext) gets back is
  // the text that went in.
  describe("PDF text outside Windows-1252 (#626)", () => {
    const SCRIPTS = `# Scripts

Latin-1: café naïve

Latin Ext: Łódź Dvořák

Greek: Καλημέρα

Cyrillic: Привет мир

Typography: “quotes” — dash … ellipsis € ✓

- [ ] open task
- [x] done task

| Name | City |
| ---- | ---- |
| **Dvořák** | Łódź |

\`\`\`
конст x = "ž";
\`\`\`
`;

    it("embeds a Unicode font so Latin Extended, Greek and Cyrillic round-trip", async () => {
      const pdf = await exportDocument(SCRIPTS, "pdf", { title: "Scripts" });
      const text = flatText(pdf.bytes);
      for (const expected of [
        "Latin-1: café naïve",
        "Latin Ext: Łódź Dvořák",
        "Greek: Καλημέρα",
        "Cyrillic: Привет мир",
        "Typography: “quotes” — dash … ellipsis € ✓",
        "☐ open task",
        "☑ done task",
        'конст x = "ž";',
      ]) {
        expect(text).toContain(expected);
      }
      // Table cells go through the same fonts (bold header, body rows).
      expect(text).toContain("Dvořák");
      expect(text).toContain("City");
      // Nothing fell back to a glyph the CMap can't name, nothing was boxed,
      // and no notice was needed.
      expect(text).not.toContain("�");
      expect(text).not.toContain("□");
      expect(text).not.toContain("shown as");

      const fonts = pdfFontNames(pdf.bytes);
      expect(fonts.some((name) => name.endsWith("+DejaVuSans"))).toBe(true);
      expect(fonts.some((name) => name.endsWith("+DejaVuSans-Bold"))).toBe(true);
      expect(fonts.some((name) => name.endsWith("+DejaVuSansMono"))).toBe(true);
      expect(fonts.some((name) => /Helvetica|Courier/.test(name))).toBe(false);
      // A real font program is embedded, not a metrics-only standard font.
      expect(Buffer.from(pdf.bytes).includes("/FontFile2")).toBe(true);
    });

    it("shows characters no cut can draw as □ and says so on the first page", async () => {
      const md = `# Names

CJK: 日本語 中文

Emoji: 🚀 ✅

Fine: Łódź
`;
      const pdf = await exportDocument(md, "pdf", { title: "Names" });
      const text = flatText(pdf.bytes);
      // One visible placeholder per character, never a wrong Latin letter.
      expect(text).toContain("CJK: □□□ □□");
      expect(text).toContain("Emoji: □ □");
      expect(text).toContain("Fine: Łódź");
      expect(text).not.toMatch(/eåg|Ø=Þ/);
      // The notice names the scripts, since it can't draw the characters.
      expect(text).toContain("shown as □ (CJK ideographs, emoji, symbols)");
      expect(text).toContain("Export to Word (.docx) to keep them.");
    });

    it("loads optional font families only when rendered text needs them", async () => {
      const load = vi.fn<(family: "cjk" | "emoji") => Promise<Uint8Array | null>>(async () => null);
      const latin = await exportDocument("Plain Latin text.\n", "pdf", { title: "Latin", pdfFontProvider: { load } });
      expect(load).not.toHaveBeenCalled();
      expect(pdfFontNames(latin.bytes)).toHaveLength(1);

      const fallback = await exportDocument("日本語 👩‍💻 1️⃣ 🇯🇵\n", "pdf", { title: "Fallback", pdfFontProvider: { load } });
      expect(load.mock.calls.map(([family]) => family).sort()).toEqual(["cjk", "emoji"]);
      expect(flatText(fallback.bytes)).toContain("shown as □");
    });

    it("falls back to the upright cut for a glyph the italic cut lacks (Arabic in a quote)", async () => {
      // Blockquotes render italic, and DejaVu Sans Oblique has no Arabic;
      // the Book cut does, so the letters are drawn rather than boxed.
      const pdf = await exportDocument("> العربية\n", "pdf", { title: "quote" });
      const text = extractPdfText(pdf.bytes);
      // Shaping and RTL ordering may reorder the run; every letter is present
      // and nothing was replaced.
      for (const letter of "العربية") expect(text).toContain(letter);
      expect(text).not.toContain("□");
      expect(text).not.toContain("shown as");
      const fonts = pdfFontNames(pdf.bytes);
      expect(fonts.some((name) => name.endsWith("+DejaVuSans"))).toBe(true);
    });

    it("drops an invisible code point no cut has rather than boxing it", async () => {
      // A zero-width joiner inside inline code: the Mono cut lacks U+200D,
      // and it has no shape to lose, so it is neither boxed, noted, nor
      // borrowed from the body cut (which has it).
      const pdf = await exportDocument("`a‍b`\n", "pdf", { title: "zwj" });
      const text = extractPdfText(pdf.bytes);
      expect(text).toContain("ab");
      expect(text).not.toContain("□");
      expect(text).not.toContain("shown as");
    });
  });
});

describe("PDF soft wraps (#1179)", () => {
  async function pdfLines(md: string): Promise<string[]> {
    const pdf = await exportDocument(md, "pdf", { title: "wraps" });
    return extractPdfText(pdf.bytes)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  it("reflows a soft-wrapped paragraph onto one line", async () => {
    const lines = await pdfLines("Owner: Maya.\nReviewed by Claude.\n");
    expect(lines.some((line) => line.includes("Owner: Maya. Reviewed by Claude."))).toBe(true);
    expect(lines).not.toContain("Owner: Maya.");
  });

  it("reflows a soft wrap whose continuation line is indented", async () => {
    const lines = await pdfLines("Owner: Maya.\n   Reviewed by Claude.\n");
    expect(lines.some((line) => line.includes("Owner: Maya. Reviewed by Claude."))).toBe(true);
  });

  it.each([
    ["backslash", "a\\\nb\n"],
    ["two trailing spaces", "a  \nb\n"],
  ])("keeps a %s hard break as two lines", async (_name, md) => {
    const lines = await pdfLines(md);
    expect(lines).toContain("a");
    expect(lines).toContain("b");
  });

  it("keeps one line per command in an indented code block", async () => {
    const lines = await pdfLines("Intro.\n\n    pnpm install\n    pnpm build\n");
    expect(lines).toContain("pnpm install");
    expect(lines).toContain("pnpm build");
  });

  it("keeps one line per command in a fenced code block", async () => {
    const lines = await pdfLines("```sh\npnpm install\npnpm build\n```\n");
    expect(lines).toContain("pnpm install");
    expect(lines).toContain("pnpm build");
  });

  it("renders a line ending inside inline code as a space", async () => {
    const lines = await pdfLines("x `a\nb` y\n");
    expect(lines.some((line) => line.includes("a b"))).toBe(true);
    expect(lines).not.toContain("b");
  });
});

// Issue #1186 (spec D11): with `record` set, a Sign-off record is appended
// after the stripped prose in both formats; without it, nothing is.
describe("exportDocument Sign-off record (#1186)", () => {
  const approval = (hash: string) =>
    `<!-- @draftmesh${JSON.stringify({
      type: "approval",
      id: "01HZXK7M2QW9RT5Y8N3P6B4APR",
      author: "Grace Lee",
      principalId: "01GRACE",
      timestamp: "2026-10-22T12:00:00.000Z",
      anchor: "",
      status: "open",
      payload: { decision: "approved", contentHash: hash, versionId: "v1" },
    })} -->`;
  const doc = (hash: string) => `${SAMPLE}\n${approval(hash)}\n`;
  const SIGNED = doc(contentHash(doc("sha256:placeholder")));
  const record: ExportRecordOptions = {
    docPath: "plans/quarterly.md",
    versions: { ids: ["v2", "v1"], complete: true, text: [false, true] },
    tipVersionId: "v2",
    now: Date.parse("2026-10-22T13:03:00.000Z"),
    timeZone: "America/Chicago",
    host: "cloud",
  };

  it("record appends a Sign-off record to PDF and Word", async () => {
    const docx = await exportDocument(SIGNED, "docx", { title: "Quarterly Plan", record });
    const xml = readZipEntry(docx.bytes, "word/document.xml");
    expect(xml).toContain("Sign-off record");
    expect(xml).toContain("Grace Lee");
    expect(xml).toContain("Approved");
    expect(xml).not.toContain("secret note");
    expect(xml).not.toContain("@draftmesh");

    const pdf = await exportDocument(SIGNED, "pdf", { title: "Quarterly Plan", record });
    const text = flatText(pdf.bytes);
    expect(text).toContain("Sign-off record");
    expect(text).toContain("Grace Lee");
    expect(text).toContain("Approved");
    expect(text).toContain("The end.");
    expect(text.indexOf("The end.")).toBeLessThan(text.indexOf("Sign-off record"));
    expect(text).not.toContain("secret note");
    expect(text).not.toContain("@draftmesh");
  });

  it("without record neither file mentions a sign-off record", async () => {
    const docx = await exportDocument(SIGNED, "docx", { title: "Quarterly Plan" });
    const xml = readZipEntry(docx.bytes, "word/document.xml");
    expect(xml).not.toMatch(/sign-off record/i);
    expect(xml).not.toContain("Grace Lee");

    const pdf = await exportDocument(SIGNED, "pdf", { title: "Quarterly Plan" });
    const text = flatText(pdf.bytes);
    expect(text).not.toMatch(/sign-off record/i);
    expect(text).not.toContain("Grace Lee");
    expect(text).toContain("The end.");
  });
});
