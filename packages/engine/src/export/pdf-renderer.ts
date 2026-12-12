import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import type {
  BlockContent,
  DefinitionContent,
  FootnoteDefinition,
  List,
  Nodes,
  PhrasingContent,
  Root,
  RootContent,
  Table as MdTable,
} from "mdast";
import type { OptionalPdfFontProvider } from "./pdf-font-provider.js";
import type { OptionalPdfFontFamily } from "./pdf-font-manifest.js";

const PAGE_MARGIN = 54; // 0.75in
const BODY_SIZE = 11;
const CODE_SIZE = 9;
const NOTICE_SIZE = 8.5;
const HEADING_SIZES = [22, 17, 14, 12, 11, 11] as const;

/**
 * The fonts every PDF embeds (#626). pdfkit's built-in standard-14 fonts are
 * metrics-only AFM files whose WinAnsi encoding maps every code point outside
 * Windows-1252 to an unrelated Latin byte: `Ł` came out as `A` and `日` as
 * `e…` — plausible-looking and silently wrong, while Word export of the same
 * document was fine. DejaVu Sans 2.37 (vendored under ./fonts with its
 * license; see fonts/README.md) is one TrueType file per cut covering Latin,
 * Greek, Cyrillic, Armenian, Georgian, most of Hebrew and Arabic, and every
 * symbol the renderer itself emits (☐ ☑ • and the □ placeholder), at about
 * 3 MB for the five cuts. pdfkit subsets each font per document, so a PDF
 * carries only the glyphs it uses.
 *
 * The directory is resolved relative to THIS module so one path serves the
 * source tree (tsx, Vitest, the cloud image) and the published bundle, beside
 * which apps/daemon/build.mjs copies it — the same arrangement as the search
 * worker. A missing directory is a packaging bug and fails loudly (below)
 * rather than falling back to the standard fonts and the bug this fixes.
 */
const FONTS_DIR = new URL("./fonts/", import.meta.url);

type FontKey = "body" | "bold" | "italic" | "boldItalic" | "mono";
type RenderFont = FontKey | OptionalPdfFontFamily;
const FONT_KEYS: readonly FontKey[] = ["body", "bold", "italic", "boldItalic", "mono"];
const FONT_FILES: Record<FontKey, string> = {
  body: "DejaVuSans.ttf",
  bold: "DejaVuSans-Bold.ttf",
  italic: "DejaVuSans-Oblique.ttf",
  boldItalic: "DejaVuSans-BoldOblique.ttf",
  mono: "DejaVuSansMono.ttf",
};
/** pdfkit registration names — also the PostScript names the PDF declares. */
const FONT_NAMES: Record<FontKey, string> = {
  body: "DejaVuSans",
  bold: "DejaVuSans-Bold",
  italic: "DejaVuSans-Oblique",
  boldItalic: "DejaVuSans-BoldOblique",
  mono: "DejaVuSansMono",
};
const OPTIONAL_FONT_NAMES: Record<OptionalPdfFontFamily, string> = {
  cjk: "NotoSansCJKjp-Regular",
  emoji: "NotoEmoji",
};
/** U+25A1 WHITE SQUARE: what a character no cut can draw is shown as. */
const PLACEHOLDER = "□";

type InlineStyle = {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  link?: string;
  superscript?: boolean;
};
type Segment = { text: string; style: InlineStyle };
/** A stretch of text drawn in one cut. */
type Run = { text: string; font: RenderFont };

let fontBytesCache: Record<FontKey, Buffer> | null = null;

/** The five font programs, read once per process. */
function loadFontBytes(): Record<FontKey, Buffer> {
  if (fontBytesCache !== null) return fontBytesCache;
  const loaded = {} as Record<FontKey, Buffer>;
  for (const key of FONT_KEYS) {
    const url = new URL(FONT_FILES[key], FONTS_DIR);
    try {
      loaded[key] = readFileSync(url);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `PDF export fonts are missing: could not read ${fileURLToPath(url)} (${reason}). ` +
          "The fonts/ directory must ship beside the PDF renderer; apps/daemon/build.mjs copies it next to the published bundle."
      );
    }
  }
  fontBytesCache = loaded;
  return loaded;
}

/** The slice of fontkit's font object the coverage check needs. */
interface GlyphCoverage {
  hasGlyphForCodePoint(codePoint: number): boolean;
  layout?(text: string): { glyphs?: Array<{ id?: number; codePoints?: number[] }> };
}

/**
 * The fontkit font behind a registered embedded font. pdfkit exposes no
 * coverage API; it parks the fontkit object on the current font's `.font`
 * (PDFFontFactory.open → EmbeddedFont). That is private, so its shape is
 * checked here and a pdfkit upgrade that moves it fails this way — and in the
 * test that pins the □ notice — rather than quietly skipping the check.
 */
function glyphCoverage(doc: PDFKit.PDFDocument, name: string): GlyphCoverage {
  doc.font(name);
  const current = (doc as unknown as { _font?: { font?: unknown } })._font;
  const font = current?.font;
  if (
    typeof font !== "object" ||
    font === null ||
    typeof (font as { hasGlyphForCodePoint?: unknown }).hasGlyphForCodePoint !== "function"
  ) {
    throw new Error(`pdfkit exposes no glyph coverage for embedded font ${name}; the #626 coverage check needs it`);
  }
  return font as GlyphCoverage;
}

/**
 * Chooses the cut each character is drawn in and remembers what no cut could
 * draw. Per character: the cut the style asks for when it has the glyph; the
 * upright body cut when only it does (the Oblique cuts lack Arabic, the Mono
 * cut lacks most symbols); otherwise the □ placeholder, in the requested cut,
 * with the script it stood in for recorded for the first-page notice. A
 * default-ignorable code point the requested cut lacks (a variation selector,
 * a zero-width joiner) is dropped instead — it has no shape to lose, and
 * borrowing it from another cut would only split the run around nothing.
 */
class FontPlan {
  /** Script or block label → number of characters shown as □. */
  readonly missing = new Map<string, number>();

  private readonly segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });

  constructor(
    private readonly coverage: Record<FontKey, GlyphCoverage>,
    private readonly optional: Partial<Record<OptionalPdfFontFamily, GlyphCoverage>>,
  ) {}

  runs(text: string, preferred: FontKey): Run[] {
    const out: Run[] = [];
    const push = (piece: string, font: RenderFont): void => {
      const last = out[out.length - 1];
      if (last !== undefined && last.font === font) last.text += piece;
      else out.push({ text: piece, font });
    };
    for (const { segment: grapheme } of this.segmenter.segment(text)) {
      const points = [...grapheme].map((ch) => ch.codePointAt(0) ?? 0);
      const cp = points[0] ?? 0;
      // Controls (a line break) are pdfkit's to handle, never glyphs.
      const control = cp < 0x20 || (cp >= 0x7f && cp < 0xa0);
      if (control) {
        push(grapheme, preferred);
      } else if (isEmojiGrapheme(grapheme)) {
        const emoji = this.optional.emoji;
        if (emoji !== undefined && shapesEmojiSequence(emoji, grapheme)) push(grapheme, "emoji");
        else if (points.every((point) => isDefaultIgnorable(point) || this.coverage[preferred].hasGlyphForCodePoint(point))) {
          const drawable = [...grapheme]
            .filter((ch) => !isDefaultIgnorable(ch.codePointAt(0) ?? 0) || this.coverage[preferred].hasGlyphForCodePoint(ch.codePointAt(0) ?? 0))
            .join("");
          if (drawable.length > 0) push(drawable, preferred);
        }
        else {
          const label = grapheme.length > [...grapheme][0]!.length ? "emoji" : scriptLabel(cp);
          this.missing.set(label, (this.missing.get(label) ?? 0) + 1);
          push(PLACEHOLDER, preferred);
        }
      } else if (points.every((point) => isDefaultIgnorable(point) || this.coverage[preferred].hasGlyphForCodePoint(point))) {
        const drawable = [...grapheme]
          .filter((ch) => !isDefaultIgnorable(ch.codePointAt(0) ?? 0) || this.coverage[preferred].hasGlyphForCodePoint(ch.codePointAt(0) ?? 0))
          .join("");
        if (drawable.length > 0) push(drawable, preferred);
      } else if (points.some(isCjkCodePoint)) {
        const cjk = this.optional.cjk;
        if (cjk !== undefined && points.every((point) => isDefaultIgnorable(point) || cjk.hasGlyphForCodePoint(point))) {
          push(grapheme, "cjk");
        } else {
          const label = scriptLabel(cp);
          this.missing.set(label, (this.missing.get(label) ?? 0) + 1);
          push(PLACEHOLDER, preferred);
        }
      } else if (points.every(isDefaultIgnorable)) {
        continue;
      } else if (preferred !== "body" && points.every((point) => isDefaultIgnorable(point) || this.coverage.body.hasGlyphForCodePoint(point))) {
        push(grapheme, "body");
      } else {
        const label = scriptLabel(cp);
        this.missing.set(label, (this.missing.get(label) ?? 0) + 1);
        push(PLACEHOLDER, preferred);
      }
    }
    return out;
  }
}

function isCjkCodePoint(cp: number): boolean {
  return (cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x2e80 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xffef) ||
    (cp >= 0x20000 && cp <= 0x3134f);
}

const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3/u;
function isEmojiGrapheme(text: string): boolean { return EMOJI_RE.test(text); }

function shapesEmojiSequence(font: GlyphCoverage, text: string): boolean {
  const points = [...text].map((ch) => ch.codePointAt(0) ?? 0);
  if (!points.every((cp) => isDefaultIgnorable(cp) || cp === 0x20e3 || font.hasGlyphForCodePoint(cp))) return false;
  const shaped = font.layout?.(text).glyphs;
  if (!Array.isArray(shaped) || shaped.length === 0 || shaped.some((glyph) => !glyph.id)) return false;
  const composed = text.includes("\u200d") || text.includes("\u20e3") || text.includes("\uFE0F") || /\p{Regional_Indicator}{2}/u.test(text) || /\p{Emoji_Modifier}/u.test(text);
  return !composed || shaped.length === 1;
}

/** Unicode Default_Ignorable_Code_Point, the common blocks. */
function isDefaultIgnorable(cp: number): boolean {
  return (
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    (cp >= 0x115f && cp <= 0x1160) ||
    (cp >= 0x17b4 && cp <= 0x17b5) ||
    (cp >= 0x180b && cp <= 0x180f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff0 && cp <= 0xfff8) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe0fff)
  );
}

/**
 * A reader-facing name for the block a placeholder stood in for. The notice
 * can't show the character itself — that is the one thing the fonts can't
 * draw — so it names the script; anything outside this table is named by its
 * code point.
 */
const SCRIPT_LABELS: ReadonlyArray<readonly [lo: number, hi: number, label: string]> = [
  [0x0590, 0x05ff, "Hebrew"],
  [0x0600, 0x06ff, "Arabic"],
  [0x0750, 0x077f, "Arabic"],
  [0x08a0, 0x08ff, "Arabic"],
  [0xfb50, 0xfdff, "Arabic"],
  [0xfe70, 0xfeff, "Arabic"],
  [0x0900, 0x0dff, "Indic scripts"],
  [0x0e00, 0x0e7f, "Thai"],
  [0x0e80, 0x0eff, "Lao"],
  [0x0f00, 0x0fff, "Tibetan"],
  [0x1000, 0x109f, "Myanmar"],
  [0x1780, 0x17ff, "Khmer"],
  [0x1100, 0x11ff, "Korean"],
  [0x3130, 0x318f, "Korean"],
  [0xa960, 0xa97f, "Korean"],
  [0xac00, 0xd7ff, "Korean"],
  [0x3040, 0x30ff, "Japanese kana"],
  [0xff66, 0xff9f, "Japanese kana"],
  [0x2e80, 0x2fdf, "CJK ideographs"],
  [0x3000, 0x303f, "CJK punctuation"],
  [0x31c0, 0x31ef, "CJK ideographs"],
  [0x3200, 0x33ff, "CJK ideographs"],
  [0x3400, 0x4dbf, "CJK ideographs"],
  [0x4e00, 0x9fff, "CJK ideographs"],
  [0xf900, 0xfaff, "CJK ideographs"],
  [0xfe30, 0xfe4f, "CJK punctuation"],
  [0xff00, 0xff65, "fullwidth forms"],
  [0xffa0, 0xffef, "fullwidth forms"],
  [0x20000, 0x3134f, "CJK ideographs"],
  [0x2600, 0x27bf, "symbols"],
  [0x2b00, 0x2bff, "symbols"],
  [0x1f000, 0x1faff, "emoji"],
];

function scriptLabel(cp: number): string {
  for (const [lo, hi, label] of SCRIPT_LABELS) {
    if (cp >= lo && cp <= hi) return label;
  }
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

function renderedText(tree: Root): string {
  const definitions = new Map<string, FootnoteDefinition>();
  const wanted = new Set<string>();
  const pieces: string[] = [];
  const visit = (node: Nodes, emit: boolean): void => {
    if (node.type === "footnoteDefinition") {
      definitions.set(node.identifier, node);
      return;
    }
    if (node.type === "definition" || node.type === "html") return;
    if (node.type === "footnoteReference") wanted.add(node.identifier);
    if (emit && "value" in node && typeof node.value === "string") pieces.push(node.value);
    if (emit && node.type === "image" && node.alt) pieces.push(node.alt);
    if ("children" in node) for (const child of node.children) visit(child, emit);
  };
  for (const node of tree.children) visit(node, true);
  for (const id of wanted) {
    const definition = definitions.get(id);
    if (definition !== undefined) for (const child of definition.children) visit(child, true);
  }
  return pieces.join("\n");
}

/** Render a parsed markdown document to PDF bytes. */
export async function renderPdf(
  tree: Root,
  title: string,
  provider?: OptionalPdfFontProvider,
): Promise<Uint8Array> {
  const text = renderedText(tree);
  const optionalBytes: Partial<Record<OptionalPdfFontFamily, Buffer>> = {};
  if (provider !== undefined) {
    const needed: OptionalPdfFontFamily[] = [];
    if ([...text].some((ch) => isCjkCodePoint(ch.codePointAt(0) ?? 0))) needed.push("cjk");
    if (EMOJI_RE.test(text)) needed.push("emoji");
    await Promise.all(needed.map(async (family) => {
      const bytes = await provider.load(family);
      if (bytes !== null) optionalBytes[family] = Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }));
  }
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "LETTER",
      margins: { top: PAGE_MARGIN, bottom: PAGE_MARGIN, left: PAGE_MARGIN, right: PAGE_MARGIN },
      info: { Title: title },
      // Pages stay addressable until `end()`, so the first page can take the
      // notice once the whole document has been laid out.
      bufferPages: true,
    });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    doc.on("error", reject);

    try {
      const plan = registerFonts(doc, optionalBytes);
      const footnotes = new PdfFootnotes(tree);
      for (const node of tree.children) {
        renderBlock(doc, plan, node, { indent: 0, footnotes });
      }
      footnotes.render(doc, plan);
      if (plan.missing.size > 0) renderNotice(doc, plan);
      doc.end();
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * GFM footnotes for PDF export. Numbers follow first-reference order, matching
 * the reader and Word export; repeated references reuse their number and
 * definitions that nobody cites never enter the Notes section.
 */
class PdfFootnotes {
  private readonly definitions = new Map<string, FootnoteDefinition>();
  private readonly numbers = new Map<string, number>();

  constructor(tree: Root) {
    const collect = (node: Nodes): void => {
      if (node.type === "footnoteDefinition" && !this.definitions.has(node.identifier)) {
        this.definitions.set(node.identifier, node);
      }
      if ("children" in node) for (const child of node.children) collect(child);
    };
    collect(tree);
  }

  reference(identifier: string, style: InlineStyle): Segment {
    const known = this.numbers.get(identifier);
    const number = known ?? this.numbers.size + 1;
    if (known === undefined) this.numbers.set(identifier, number);
    return { text: String(number), style: { ...style, superscript: true } };
  }

  render(doc: PDFKit.PDFDocument, plan: FontPlan): void {
    if (this.numbers.size === 0) return;

    doc.moveDown(0.8);
    renderSegments(doc, plan, [{ text: "Notes", style: { bold: true } }], HEADING_SIZES[1], {
      indent: 0,
      footnotes: this,
    });
    doc.moveDown(0.4);

    // Map iteration includes entries added while rendering a note, so a note
    // first cited by another note is numbered where the citation is met.
    for (const [identifier, number] of this.numbers) {
      const definition = this.definitions.get(identifier);
      const children = definition?.children ?? [];
      const first = children[0];
      const ctx: BlockContext = { indent: 18, footnotes: this };
      if (first?.type === "paragraph") {
        renderSegments(
          doc,
          plan,
          [{ text: `${number}. `, style: { bold: true } }, ...flatten(first.children, {}, this)],
          BODY_SIZE,
          ctx
        );
        doc.moveDown(0.2);
        for (const child of children.slice(1)) renderBlock(doc, plan, child, ctx);
      } else {
        renderSegments(doc, plan, [{ text: `${number}.`, style: { bold: true } }], BODY_SIZE, ctx);
        doc.moveDown(0.2);
        for (const child of children) renderBlock(doc, plan, child, { ...ctx, indent: ctx.indent + 14 });
      }
    }
  }
}

function registerFonts(
  doc: PDFKit.PDFDocument,
  optionalBytes: Partial<Record<OptionalPdfFontFamily, Buffer>>,
): FontPlan {
  const bytes = loadFontBytes();
  const coverage = {} as Record<FontKey, GlyphCoverage>;
  for (const key of FONT_KEYS) {
    doc.registerFont(FONT_NAMES[key], bytes[key]);
    coverage[key] = glyphCoverage(doc, FONT_NAMES[key]);
  }
  const optional: Partial<Record<OptionalPdfFontFamily, GlyphCoverage>> = {};
  for (const family of ["cjk", "emoji"] as const) {
    const bytesForFamily = optionalBytes[family];
    if (bytesForFamily === undefined) continue;
    doc.registerFont(OPTIONAL_FONT_NAMES[family], bytesForFamily);
    optional[family] = glyphCoverage(doc, OPTIONAL_FONT_NAMES[family]);
  }
  doc.font(FONT_NAMES.body);
  return new FontPlan(coverage, optional);
}

const NOTICE_LABEL_LIMIT = 4;

/**
 * The first page says, in its top margin, that some characters are shown as □
 * and which scripts they came from. The PDF is the artifact that travels, so
 * the warning travels with it, above everything it qualifies, without moving
 * the content below it.
 */
function renderNotice(doc: PDFKit.PDFDocument, plan: FontPlan): void {
  const labels = [...plan.missing.keys()];
  const shown =
    labels.slice(0, NOTICE_LABEL_LIMIT).join(", ") + (labels.length > NOTICE_LABEL_LIMIT ? " and more" : "");
  const notice =
    `Characters with no glyph in the PDF export's fonts are shown as ${PLACEHOLDER} (${shown}). ` +
    "Export to Word (.docx) to keep them.";
  doc.switchToPage(0);
  doc.font(FONT_NAMES.italic).fontSize(NOTICE_SIZE).fillColor("#555555");
  doc.text(notice, PAGE_MARGIN, 22, { width: contentWidth(doc) });
  doc.fillColor("black");
}

type BlockContext = { indent: number; quoted?: boolean; footnotes: PdfFootnotes };

function renderBlock(
  doc: PDFKit.PDFDocument,
  plan: FontPlan,
  node: RootContent | BlockContent | DefinitionContent,
  ctx: BlockContext
): void {
  switch (node.type) {
    case "heading": {
      const size = HEADING_SIZES[node.depth - 1] ?? BODY_SIZE;
      doc.moveDown(0.6);
      renderSegments(doc, plan, flatten(node.children, { bold: true }, ctx.footnotes), size, ctx);
      doc.moveDown(0.4);
      return;
    }
    case "paragraph": {
      renderSegments(
        doc,
        plan,
        flatten(node.children, ctx.quoted ? { italic: true } : {}, ctx.footnotes),
        BODY_SIZE,
        ctx
      );
      doc.moveDown(0.5);
      return;
    }
    case "list":
      renderList(doc, plan, node, ctx);
      doc.moveDown(0.3);
      return;
    case "blockquote":
      for (const child of node.children) {
        renderBlock(doc, plan, child, { ...ctx, indent: ctx.indent + 18, quoted: true });
      }
      return;
    case "code": {
      doc.fontSize(CODE_SIZE).fillColor("#333333");
      writeRuns(
        doc,
        plan.runs(node.value === "" ? " " : node.value, "mono"),
        { x: PAGE_MARGIN + ctx.indent + 8, y: doc.y },
        { width: contentWidth(doc) - ctx.indent - 8, lineGap: 1 }
      );
      doc.fillColor("black");
      doc.moveDown(0.6);
      return;
    }
    case "thematicBreak": {
      const y = doc.y + 4;
      doc
        .moveTo(PAGE_MARGIN, y)
        .lineTo(doc.page.width - PAGE_MARGIN, y)
        .lineWidth(0.5)
        .strokeColor("#999999")
        .stroke()
        .strokeColor("black");
      doc.y = y + 8;
      return;
    }
    case "table":
      renderTable(doc, plan, node, ctx);
      doc.moveDown(0.5);
      return;
    case "html":
      return; // raw HTML (incl. non-marker comments) has no PDF shape
    default:
      return; // definition, footnoteDefinition, yaml, …
  }
}

function renderList(doc: PDFKit.PDFDocument, plan: FontPlan, list: List, ctx: BlockContext): void {
  let ordinal = typeof list.start === "number" ? list.start : 1;
  for (const item of list.children) {
    const bullet = list.ordered
      ? `${ordinal}. `
      : item.checked === true
        ? "☑ "
        : item.checked === false
          ? "☐ "
          : "• ";
    ordinal += 1;
    let firstParagraphDone = false;
    for (const child of item.children) {
      if (child.type === "paragraph" && !firstParagraphDone) {
        renderSegments(doc, plan, [{ text: bullet, style: {} }, ...flatten(child.children, {}, ctx.footnotes)], BODY_SIZE, {
          ...ctx,
          indent: ctx.indent + 14,
        });
        doc.moveDown(0.2);
        firstParagraphDone = true;
      } else {
        renderBlock(doc, plan, child, { ...ctx, indent: ctx.indent + 28 });
      }
    }
  }
}

function renderTable(doc: PDFKit.PDFDocument, plan: FontPlan, table: MdTable, ctx: BlockContext): void {
  const colCount = table.children[0]?.children.length ?? 0;
  if (colCount === 0) return;
  const tableWidth = contentWidth(doc) - ctx.indent;
  const colWidth = tableWidth / colCount;
  const cellPad = 4;

  for (const [rowIdx, row] of table.children.entries()) {
    const isHeader = rowIdx === 0;
    const cut: FontKey = isHeader ? "bold" : "body";
    const cells = row.children.map((cell) => {
      const text = segmentsToPlainText(flatten(cell.children, {}, ctx.footnotes));
      return plan.runs(text === "" ? " " : text, cut);
    });
    // Measured in the row's own cut. A run the body cut stands in for is a
    // few percent narrower or wider, so a cell wrapping exactly at its edge
    // can measure one line off — cosmetic, and only for glyphs the bold cut
    // lacks.
    doc.font(FONT_NAMES[cut]).fontSize(BODY_SIZE - 1);
    const rowHeight =
      Math.max(
        BODY_SIZE,
        ...cells.map((runs) =>
          doc.heightOfString(runs.map((run) => run.text).join(""), { width: colWidth - cellPad * 2 })
        )
      ) +
      cellPad * 2;

    if (doc.y + rowHeight > doc.page.height - PAGE_MARGIN) doc.addPage();
    const rowTop = doc.y;
    const left = PAGE_MARGIN + ctx.indent;

    for (const [colIdx, runs] of cells.entries()) {
      const x = left + colIdx * colWidth;
      doc.lineWidth(0.5).strokeColor("#bbbbbb").rect(x, rowTop, colWidth, rowHeight).stroke();
      writeRuns(doc, runs, { x: x + cellPad, y: rowTop + cellPad }, { width: colWidth - cellPad * 2 });
    }
    doc.strokeColor("black");
    doc.y = rowTop + rowHeight;
  }
  doc.x = PAGE_MARGIN;
  doc.font(FONT_NAMES.body).fontSize(BODY_SIZE);
}

/** Flatten phrasing content into styled text segments. */
function flatten(nodes: PhrasingContent[], style: InlineStyle, footnotes: PdfFootnotes): Segment[] {
  const out: Segment[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        // Issue #1179: mdast keeps a soft line ending as "\n" in text.value,
        // and pdfkit draws "\n" as a forced break. A soft wrap reflows like
        // a space (with the line's surrounding spaces); a real hard break is
        // its own `break` node below.
        out.push({ text: node.value.replace(/[ \t]*(?:\r\n|\r|\n)[ \t]*/g, " "), style });
        break;
      case "strong":
        out.push(...flatten(node.children, { ...style, bold: true }, footnotes));
        break;
      case "emphasis":
        out.push(...flatten(node.children, { ...style, italic: true }, footnotes));
        break;
      case "delete":
        out.push(...flatten(node.children, { ...style, strike: true }, footnotes));
        break;
      case "inlineCode":
        // Issue #1179: CommonMark renders a line ending inside a code span as a space.
        out.push({ text: node.value.replace(/\r\n|\r|\n/g, " "), style: { ...style, code: true } });
        break;
      case "break":
        out.push({ text: "\n", style });
        break;
      case "link":
        out.push(...flatten(node.children, { ...style, link: node.url }, footnotes));
        break;
      case "footnoteReference":
        out.push(footnotes.reference(node.identifier, style));
        break;
      case "image":
        out.push({ text: node.alt ? `[image: ${node.alt}]` : "[image]", style: { ...style, italic: true } });
        break;
      case "html":
        break;
      default:
        if ("children" in node) out.push(...flatten(node.children as PhrasingContent[], style, footnotes));
        else if ("value" in node) out.push({ text: String(node.value), style });
        break;
    }
  }
  return out;
}

function segmentsToPlainText(segments: Segment[]): string {
  return segments.map((s) => s.text).join("");
}

function fontFor(style: InlineStyle): FontKey {
  if (style.code) return "mono";
  if (style.bold && style.italic) return "boldItalic";
  if (style.bold) return "bold";
  if (style.italic) return "italic";
  return "body";
}

/**
 * Emit runs as one continued text chain in the current size and colour. `at`
 * positions the first run; later ones must inherit the line state, or
 * `continued` restarts from the margin.
 */
function writeRuns(
  doc: PDFKit.PDFDocument,
  runs: Run[],
  at: { x: number; y: number } | null,
  options: PDFKit.Mixins.TextOptions
): void {
  for (const [idx, run] of runs.entries()) {
    doc.font(fontName(run.font));
    const opts = { ...options, continued: idx < runs.length - 1 };
    if (idx === 0 && at !== null) doc.text(run.text, at.x, at.y, opts);
    else doc.text(run.text, opts);
  }
}

function renderSegments(
  doc: PDFKit.PDFDocument,
  plan: FontPlan,
  segments: Segment[],
  size: number,
  ctx: BlockContext
): void {
  const x = PAGE_MARGIN + ctx.indent;
  const width = contentWidth(doc) - ctx.indent;
  const pieces: Array<Run & { style: InlineStyle }> = [];
  // Issue #1179: pdfkit drops a `continued` piece that is only a line break,
  // so a hard break (a `break` node, "\n") joined its two lines ("alphabeta").
  // Carry it onto the start of the next piece, where pdfkit honours it; a
  // trailing hard break ends the paragraph anyway (CommonMark ignores it).
  let pendingBreak = "";
  for (const seg of segments) {
    for (const run of plan.runs(seg.text, fontFor(seg.style))) {
      if (/^\n+$/.test(run.text)) {
        pendingBreak += run.text;
        continue;
      }
      pieces.push({ ...run, text: pendingBreak + run.text, style: seg.style });
      pendingBreak = "";
    }
  }
  if (pieces.length === 0) {
    doc.font(FONT_NAMES.body).fontSize(size).text(" ", x, doc.y, { width });
    return;
  }
  for (const [idx, piece] of pieces.entries()) {
    doc
      .font(fontName(piece.font))
      .fontSize(piece.style.superscript ? size * 0.72 : piece.style.code ? Math.min(size, CODE_SIZE + 1) : size)
      .fillColor(piece.style.link ? "#1a56b0" : ctx.quoted ? "#555555" : "black");
    const options = {
      width,
      continued: idx < pieces.length - 1,
      underline: Boolean(piece.style.link),
      strike: Boolean(piece.style.strike),
      // Continued text inherits omitted options in pdfkit. Always restore the
      // ordinary top baseline after a superscript so following prose does not
      // remain raised. `mathematical` gives the smaller mark a modest lift;
      // a positive numeric baseline moves it far above the line.
      baseline: piece.style.superscript ? ("mathematical" as const) : ("top" as const),
      ...(piece.style.link ? { link: piece.style.link } : {}),
    };
    // Position only the first piece; later ones must inherit the line
    // state or `continued` restarts from the margin.
    if (idx === 0) doc.text(piece.text, x, doc.y, options);
    else doc.text(piece.text, options);
  }
  doc.fillColor("black");
  doc.x = PAGE_MARGIN;
}

function fontName(font: RenderFont): string {
  return font === "cjk" || font === "emoji" ? OPTIONAL_FONT_NAMES[font] : FONT_NAMES[font];
}

/** Installer validation: parse through the exact PDFKit/fontkit path used by exports and prove representative shaping. */
export function validateOptionalPdfFont(family: OptionalPdfFontFamily, bytes: Uint8Array): void {
  const doc = new PDFDocument({ autoFirstPage: false });
  const name = `DraftMeshValidate-${family}`;
  doc.registerFont(name, Buffer.from(bytes));
  const coverage = glyphCoverage(doc, name);
  const sample = family === "cjk" ? "日本語中文한글" : "🚀❤️1️⃣🇯🇵👩‍💻";
  if (family === "cjk") {
    if (![...sample].every((ch) => coverage.hasGlyphForCodePoint(ch.codePointAt(0) ?? 0))) {
      throw new Error("CJK font lacks the installation probe glyphs");
    }
  } else {
    const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
    for (const { segment } of segmenter.segment(sample)) {
      if (!shapesEmojiSequence(coverage, segment)) throw new Error(`Emoji font cannot shape the installation probe ${segment}`);
    }
  }
  doc.end();
}

function contentWidth(doc: PDFKit.PDFDocument): number {
  return doc.page.width - PAGE_MARGIN * 2;
}
