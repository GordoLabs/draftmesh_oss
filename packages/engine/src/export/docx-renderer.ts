import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  FootnoteReferenceRun,
  HeadingLevel,
  LevelFormat,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import type { IParagraphOptions, ParagraphChild } from "docx";
import type {
  AlignType,
  BlockContent,
  DefinitionContent,
  FootnoteDefinition,
  ListItem,
  Nodes,
  PhrasingContent,
  Root,
  RootContent,
  Table as MdTable,
} from "mdast";

const MONO_FONT = "Courier New";
const NUMBERING_REF = "dm-ordered";

type InlineStyle = {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
  code?: boolean;
};

/** Render a parsed markdown document to .docx bytes. */
export async function renderDocx(tree: Root, title: string): Promise<Uint8Array> {
  const footnotes = new Footnotes(tree);
  const children: (Paragraph | Table)[] = [];
  for (const node of tree.children) {
    children.push(...renderBlock(node, { listLevel: -1, notes: { footnotes } }));
  }

  const doc = new Document({
    title,
    // After the body: a note is numbered by its first reference there.
    footnotes: footnotes.render(),
    numbering: {
      config: [
        {
          reference: NUMBERING_REF,
          levels: [0, 1, 2, 3, 4].map((level) => ({
            level,
            format: LevelFormat.DECIMAL,
            text: `%${level + 1}.`,
            alignment: AlignmentType.START,
            style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
          })),
        },
      ],
    },
    styles: {
      default: {
        document: { run: { font: "Calibri", size: 22 } },
      },
    },
    sections: [{ children }],
  });

  const buffer = await Packer.toBuffer(doc);
  return new Uint8Array(buffer);
}

type WordFootnotes = Record<string, { children: Paragraph[] }>;

/**
 * GFM footnotes as real Word footnotes (#621). They are numbered the way the
 * in-app reader (remark-gfm) numbers them: by first reference, whatever the
 * label (`[^note]` becomes a number too). A later reference to the same note
 * repeats its number in the footnote-reference style rather than minting a
 * second footnote. A definition nobody cites is left out, as the reader
 * leaves it out; a reference with no definition never gets here, because
 * micromark parses `[^x]` as a reference only when `x` is defined, so it
 * stays literal text.
 *
 * Word numbers footnotes itself, in the order their references appear in the
 * body. Numbers are handed out in the order the body is rendered, which is
 * that same order, so the number Word shows and the number a repeated
 * reference prints agree.
 */
class Footnotes {
  /** Definitions by identifier; the first of a duplicated label wins, as in GFM. */
  private readonly definitions = new Map<string, FootnoteDefinition>();
  /** Identifier → note number, in order of first reference. */
  private readonly numbers = new Map<string, number>();

  constructor(tree: Root) {
    // Definitions may sit anywhere, inside a blockquote or a list item too.
    const collect = (node: Nodes): void => {
      if (node.type === "footnoteDefinition" && !this.definitions.has(node.identifier)) {
        this.definitions.set(node.identifier, node);
      }
      if ("children" in node) for (const child of node.children) collect(child);
    };
    collect(tree);
  }

  /** What a reference renders as; `nested` is set inside a note's own text. */
  reference(identifier: string, nested: string[] | undefined): ParagraphChild {
    const known = this.numbers.get(identifier);
    if (known !== undefined) return numberRun(known);
    const number = this.numbers.size + 1;
    this.numbers.set(identifier, number);
    if (nested === undefined) return new FootnoteReferenceRun(number);
    nested.push(identifier);
    return numberRun(number);
  }

  /**
   * The Word footnotes, keyed by number. Word has no footnote inside a
   * footnote, so a note first cited in another note's text takes the next
   * number, printed as text, and is set beneath the footnote that cites it.
   */
  render(): WordFootnotes {
    const cited = this.numbers.size;
    const host = new Map<string, number>();
    const notes = new Map<number, (Paragraph | Table)[]>();
    // A Map's loop also visits entries added while it runs, so a note first
    // cited inside another is numbered where it is met and rendered in turn.
    for (const [identifier, number] of this.numbers) {
      const nested: string[] = [];
      const blocks = (this.definitions.get(identifier)?.children ?? []).flatMap((child) =>
        renderBlock(child, { listLevel: -1, notes: { footnotes: this, nested } }),
      );
      const into = host.get(identifier) ?? number;
      for (const inner of nested) host.set(inner, into);
      // Word's own footnotes put a space after the mark; the library doesn't.
      const lead = number <= cited ? [new TextRun(" ")] : [numberRun(number), new TextRun(" ")];
      notes.set(into, [...(notes.get(into) ?? []), ...leadWith(blocks, lead)]);
    }

    const out: WordFootnotes = {};
    for (const [number, blocks] of notes) {
      // Word ends every story on a paragraph mark, a note's too.
      if (!(blocks[blocks.length - 1] instanceof Paragraph)) blocks.push(noteParagraph());
      // OOXML allows a table in a footnote and docx serializes one; only its
      // typing says Paragraph.
      out[number] = { children: blocks as Paragraph[] };
    }
    return out;
  }
}

/**
 * A footnote number printed as text in the reference style. Superscript is
 * set directly too, for readers that drop character styles.
 */
function numberRun(number: number): TextRun {
  return new TextRun({ text: String(number), style: "FootnoteReference", superScript: true });
}

function noteParagraph(): Paragraph {
  return new Paragraph({ style: "FootnoteText", children: [] });
}

/**
 * `blocks` led by a paragraph carrying `runs` before its text. docx puts the
 * footnote mark at the front of a note's first child, which therefore must be
 * a paragraph: a note that opens with a table, or has no text, gets one.
 */
function leadWith(blocks: (Paragraph | Table)[], runs: TextRun[]): (Paragraph | Table)[] {
  const first = blocks[0];
  const lead = first instanceof Paragraph ? first : noteParagraph();
  // addRunToFront prepends, so the last run goes on first.
  for (const run of [...runs].reverse()) lead.addRunToFront(run);
  return lead === first ? blocks : [lead, ...blocks];
}

/**
 * Where footnote references are being rendered: `nested` is set only inside a
 * note's own text, and collects the notes first cited there.
 */
type NoteScope = { footnotes: Footnotes; nested?: string[] };

type BlockContext = {
  listLevel: number;
  ordered?: boolean;
  quoted?: boolean;
  notes: NoteScope;
};

function renderBlock(node: RootContent | BlockContent | DefinitionContent, ctx: BlockContext): (Paragraph | Table)[] {
  switch (node.type) {
    case "heading": {
      const levels = [
        HeadingLevel.HEADING_1,
        HeadingLevel.HEADING_2,
        HeadingLevel.HEADING_3,
        HeadingLevel.HEADING_4,
        HeadingLevel.HEADING_5,
        HeadingLevel.HEADING_6,
      ] as const;
      return [
        new Paragraph({
          heading: levels[node.depth - 1] ?? HeadingLevel.HEADING_6,
          children: renderInline(node.children, {}, ctx.notes),
        }),
      ];
    }
    case "paragraph":
      return [
        new Paragraph({
          ...(ctx.notes.nested ? { style: "FootnoteText" } : {}),
          ...quoteOptions(ctx),
          children: renderInline(node.children, {}, ctx.notes),
        }),
      ];
    case "list": {
      const out: (Paragraph | Table)[] = [];
      for (const item of node.children) {
        out.push(...renderListItem(item, { ...ctx, listLevel: ctx.listLevel + 1, ordered: node.ordered === true }));
      }
      return out;
    }
    case "blockquote": {
      const out: (Paragraph | Table)[] = [];
      for (const child of node.children) {
        out.push(...renderBlock(child, { ...ctx, quoted: true }));
      }
      return out;
    }
    case "code": {
      const lines = node.value.split("\n");
      return lines.map(
        (line, idx) =>
          new Paragraph({
            ...quoteOptions(ctx),
            spacing: { before: idx === 0 ? 120 : 0, after: idx === lines.length - 1 ? 120 : 0 },
            shading: { fill: "F3F3F3" },
            children: [new TextRun({ text: line === "" ? " " : line, font: MONO_FONT, size: 18 })],
          }),
      );
    }
    case "thematicBreak":
      return [
        new Paragraph({
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "999999" } },
          children: [],
        }),
      ];
    case "table":
      return [renderTable(node, ctx.notes)];
    case "html":
      // Raw HTML (non-marker comments included) has no faithful Word shape.
      return [];
    default:
      // definition, yaml, …: nothing sensible to render. A footnoteDefinition
      // renders as the Word footnote its references point at (Footnotes).
      return [];
  }
}

function quoteOptions(ctx: BlockContext): Partial<IParagraphOptions> {
  if (!ctx.quoted) return {};
  return {
    indent: { left: 720 },
    border: { left: { style: BorderStyle.SINGLE, size: 18, color: "CCCCCC", space: 8 } },
  };
}

function renderListItem(item: ListItem, ctx: BlockContext): (Paragraph | Table)[] {
  const out: (Paragraph | Table)[] = [];
  let firstParagraphDone = false;
  for (const child of item.children) {
    if (child.type === "paragraph") {
      const marker: Partial<IParagraphOptions> = ctx.ordered
        ? { numbering: { reference: NUMBERING_REF, level: Math.min(ctx.listLevel, 4) } }
        : { bullet: { level: Math.min(ctx.listLevel, 4) } };
      const checkbox =
        item.checked === true ? "☑ " : item.checked === false ? "☐ " : "";
      out.push(
        new Paragraph({
          ...(firstParagraphDone ? { indent: { left: 720 * (ctx.listLevel + 1) } } : marker),
          children: [
            ...(checkbox && !firstParagraphDone ? [new TextRun({ text: checkbox })] : []),
            ...renderInline(child.children, {}, ctx.notes),
          ],
        }),
      );
      firstParagraphDone = true;
    } else {
      out.push(...renderBlock(child, ctx));
    }
  }
  return out;
}

function renderTable(node: MdTable, notes: NoteScope): Table {
  const aligns: (AlignType | undefined)[] = node.align ?? [];
  const rows = node.children.map(
    (row, rowIdx) =>
      new TableRow({
        tableHeader: rowIdx === 0,
        children: row.children.map(
          (cell, colIdx) =>
            new TableCell({
              children: [
                new Paragraph({
                  alignment:
                    aligns[colIdx] === "center"
                      ? AlignmentType.CENTER
                      : aligns[colIdx] === "right"
                        ? AlignmentType.RIGHT
                        : AlignmentType.LEFT,
                  children: renderInline(cell.children, rowIdx === 0 ? { bold: true } : {}, notes),
                }),
              ],
            }),
        ),
      }),
  );
  return new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows });
}

function renderInline(nodes: PhrasingContent[], style: InlineStyle, notes: NoteScope): ParagraphChild[] {
  const out: ParagraphChild[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        out.push(makeRun(node.value, style));
        break;
      case "strong":
        out.push(...renderInline(node.children, { ...style, bold: true }, notes));
        break;
      case "emphasis":
        out.push(...renderInline(node.children, { ...style, italics: true }, notes));
        break;
      case "delete":
        out.push(...renderInline(node.children, { ...style, strike: true }, notes));
        break;
      case "inlineCode":
        out.push(makeRun(node.value, { ...style, code: true }));
        break;
      case "break":
        out.push(new TextRun({ break: 1 }));
        break;
      case "link":
        out.push(
          new ExternalHyperlink({
            link: node.url,
            children: renderInline(node.children, style, notes),
          }),
        );
        break;
      case "footnoteReference":
        out.push(notes.footnotes.reference(node.identifier, notes.nested));
        break;
      case "image":
        // Fetching remote images is out of scope; keep the alt text visible.
        out.push(makeRun(node.alt ? `[image: ${node.alt}]` : "[image]", { ...style, italics: true }));
        break;
      case "html":
        break;
      default:
        if ("children" in node) out.push(...renderInline(node.children as PhrasingContent[], style, notes));
        else if ("value" in node) out.push(makeRun(String(node.value), style));
        break;
    }
  }
  return out;
}

function makeRun(text: string, style: InlineStyle): TextRun {
  return new TextRun({
    text,
    bold: style.bold,
    italics: style.italics,
    strike: style.strike,
    ...(style.code ? { font: MONO_FONT, shading: { fill: "F3F3F3" } } : {}),
  });
}
