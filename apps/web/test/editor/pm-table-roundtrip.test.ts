// #1172 Unit 4 (spec table-editing-and-row-anchors D7/D8): GFM tables as
// editable `table` nodes, written back byte-exact with a minimal diff.
//
// Invariant 6 (P1, no-op): every admitted table serializes back to its exact
// slice, and an unchanged document to its exact source. Over 2,000 seeded
// generated tables, each block is either an admitted table that passes P1 or
// an island carrying its slice verbatim — never an editable table that fails.
//
// Invariant 7 (P2, edit one cell): a random edit to one cell leaves every
// other row line, the delimiter row and the edited row's other cells and
// padding byte-identical, reparses to one table of the same shape, and reads
// the edited cell back as its PM text.
//
// Seeds are fixed (mulberry32), so a failure reproduces from its log line.
import { describe, expect, it } from "vitest";
import type { PhrasingContent, Table } from "mdast";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { parseMarkdownToPm, textblockContentSpans } from "../../src/editor/pm/md-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { mulberry32 } from "./suggest-capture-driver";

const schema = buildPmSchema();

function only(source: string): { node: PMNode; slice: string } {
  const parse = parseMarkdownToPm(source, schema);
  expect(parse.blocks).toHaveLength(1);
  return { node: parse.doc.child(0), slice: source.slice(parse.blocks[0]!.from, parse.blocks[0]!.to) };
}

describe("admission (D7)", () => {
  it.each([
    ["a pretty-aligned table", "| Requirement | Owner |\n| :---------- | ----: |\n| Export      |   Raj |\n"],
    ["a table with no edge pipes", "Key | Value\n--- | -----\na | b\n"],
    ["an indented table", "  | a | b |\n  | - | - |\n  | 1 | 2 |\n"],
    ["a CRLF table", "| a | b |\r\n| - | - |\r\n| 1 | 2 |\r\n"],
    ["trailing spaces after the edge pipe", "| a |  \n|---|  \n| x |\t \n"],
    ["a header-only table", "| h |\n|---|\n"],
    ["an empty cell", "| a | b |\n|---|---|\n|   | 2 |\n"],
    ["code with an escaped pipe, marks, a link and an image", "| a | b |\n|---|---|\n| `c\\|d` **b** *i* | [l](u) ![alt](x.png) |\n"],
    ["an escaped pipe in text, CJK and an astral character", "| a | b |\n|---|---|\n| x\\|y | 日本 😀 |\n"],
    // #1456: inline HTML is the `htmlInline` atom, strikethrough the `strike` mark.
    ["raw HTML in a cell", "| a |\n|---|\n| x<br>y |\n"],
    ["a non-marker HTML comment in a cell", "| a |\n|---|\n| x <!-- note --> |\n"],
    ["a strikethrough", "| a |\n|---|\n| ~~x~~ |\n"],
    ["a padded code span", "| a |\n|---|\n| `` x ` y `` |\n"],
  ])("%s becomes an editable table node that round-trips", (_name, source) => {
    const { node, slice } = only(source);
    expect(node.type.name).toBe("table");
    expect(serializeBlockNode(node)).toBe(slice);
  });

  it.each([
    ["a ragged row (too few cells)", "| a | b |\n|---|---|\n| 1 |\n"],
    ["a ragged row (too many cells)", "| a | b |\n|---|---|\n| 1 | 2 | 3 |\n"],
    ["an entity the serializer does not write", "| a |\n|---|\n| x &copy; y |\n"],
    ["a malformed marker envelope in a cell", "| a |\n|---|\n| x <!--@draftmesh{\"id\":--> |\n"],
  ])("%s keeps the table an island of kind Table, its bytes verbatim", (_name, source) => {
    const parse = parseMarkdownToPm(source, schema);
    const node = parse.doc.child(0);
    expect(node.type.name).toBe("opaqueBlock");
    expect(node.attrs["kind"]).toBe("Table");
    expect(node.attrs["rawText"]).toBe(source.slice(parse.blocks[0]!.from, parse.blocks[0]!.to));
  });

  it("carries the layout on the nodes: delimiter row, row edges, cell padding and alignment", () => {
    const { node } = only("  |  a | b|\n  |:--|--:|\n  | x |  |\r\n");
    expect(node.attrs["mdDelimiterRow"]).toBe("  |:--|--:|");
    const header = node.child(0);
    expect(header.attrs).toMatchObject({ mdLead: "|", mdTrail: "|" });
    expect(header.child(0).attrs).toMatchObject({ mdPadBefore: "  ", mdPadAfter: " ", align: "left" });
    expect(header.child(1).attrs).toMatchObject({ mdPadBefore: " ", mdPadAfter: "", align: "right" });
    const body = node.child(1);
    expect(body.attrs).toMatchObject({ mdLead: "  |", mdTrail: "|\r" });
    // An empty cell's content goes after its first padding space.
    expect(body.child(1).attrs).toMatchObject({ mdPadBefore: " ", mdPadAfter: " " });
    expect(body.child(1).content.size).toBe(0);
  });

  it("textblockContentSpans gives each cell's content span, header row first", () => {
    const slice = "| a | bb |\n|---|---|\n|  x |  |";
    const spans = textblockContentSpans(slice);
    expect(spans?.map((span) => (span === null ? null : slice.slice(span.from, span.to)))).toEqual(["a", "bb", "x", ""]);
  });

  it("a nested table (pasted into a list) serializes as its verbatim lines, indented by the list", () => {
    const table = only("| a | b |\n|---|---|\n| 1 | 2 |\n").node;
    const item = schema.nodes.listItem!.create(null, [schema.nodes.paragraph!.create(null, schema.text("item")), table]);
    const list = schema.nodes.bulletList!.create(null, [item]);
    // A table may follow a paragraph line directly, inside an item too.
    expect(serializeBlockNode(list)).toBe("- item\n  | a | b |\n  |---|---|\n  | 1 | 2 |");
  });
});

// --- The generator -----------------------------------------------------------

const CELL_POOL = [
  "a",
  "Yes",
  "No",
  "1.5",
  "x\\|y",
  "**bold**",
  "*em*",
  "_em_",
  "`code`",
  "`c\\|d`",
  "[link](https://example.test)",
  "![alt](img.png)",
  "日本語",
  "😀 emoji",
  "",
  "a<br>b",
  "snake_case_name",
  "#7",
  "-",
  "<!-- @draftmesh{\"type\":\"comment\",\"id\":\"c-gen\",\"author\":\"A\",\"timestamp\":\"2026-10-25T00:00:00.000Z\",\"anchor\":\"Yes\",\"status\":\"open\",\"payload\":{\"text\":\"t\"}} -->",
];

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)]!;
}

function spaces(rand: () => number, max: number): string {
  return " ".repeat(Math.floor(rand() * (max + 1)));
}

/** A random table in the spec's generator space (invariant 6). */
function generateTable(rand: () => number): string {
  const columns = 1 + Math.floor(rand() * 6);
  const bodyRows = Math.floor(rand() * 9);
  const pipes = columns === 1 || rand() < 0.7;
  const eol = rand() < 0.2 ? "\r\n" : "\n";
  const indent = (): string => spaces(rand, 3);
  const pad = (): string => spaces(rand, 2);
  const line = (cells: string[]): string => {
    const body = cells.map((cell) => pad() + cell + pad()).join("|");
    return indent() + (pipes ? `|${body}|${rand() < 0.2 ? " " : ""}` : body);
  };
  const header = Array.from({ length: columns }, (_, i) => (rand() < 0.1 ? "" : `H${i}`));
  const delimiter = Array.from({ length: columns }, () => pick(rand, ["---", ":--", "--:", ":-:", "-"]));
  const rows = [line(header), indent() + (pipes ? `|${delimiter.join("|")}|` : delimiter.join("|"))];
  for (let r = 0; r < bodyRows; r++) {
    let width = columns;
    if (rand() < 0.08) width += rand() < 0.5 ? -1 : 1;
    rows.push(line(Array.from({ length: Math.max(1, width) }, () => pick(rand, CELL_POOL))));
  }
  return rows.join(eol) + eol;
}

describe("invariant 6 (P1): a no-op round trip is byte-identical", () => {
  it("2,000 seeded tables: each is an admitted table that passes P1, or an island carrying its slice", () => {
    const rand = mulberry32(0x1172_0006);
    let admitted = 0;
    for (let i = 0; i < 2000; i++) {
      const source = generateTable(rand);
      const parse = parseMarkdownToPm(source, schema);
      const context = `table #${i}: ${JSON.stringify(source)}`;
      for (let b = 0; b < parse.blocks.length; b++) {
        const node = parse.doc.child(b);
        const slice = source.slice(parse.blocks[b]!.from, parse.blocks[b]!.to);
        if (node.type.name === "table") {
          admitted++;
          expect(serializeBlockNode(node), context).toBe(slice);
        } else if (node.type.name === "opaqueBlock") {
          expect(node.attrs["rawText"], context).toBe(slice);
        }
      }
      expect(serializeDocument(parse, parse.doc), context).toBe(source);
    }
    // The generator really exercises admission, not only islands.
    expect(admitted).toBeGreaterThan(500);
  });
});

// --- Invariant 7 -------------------------------------------------------------

const EDIT_ALPHABET = ["a", "Z", " ", "|", "\\", "*", "_", "`", "<", "😀", "日", "#", "-", ">", "1.", "[", "]", "(", ")", "~", "&"];

function randomCellText(rand: () => number): string {
  const length = Math.floor(rand() * 8);
  let text = "";
  for (let i = 0; i < length; i++) text += pick(rand, EDIT_ALPHABET);
  return text;
}

/** A cell's text as mdast reads it: text, code and HTML values in order (no marks). */
function mdastText(nodes: readonly PhrasingContent[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text" || node.type === "inlineCode" || node.type === "html") out += node.value;
    else if ("children" in node) out += mdastText(node.children as PhrasingContent[]);
  }
  return out;
}

/** The PM positions of every cell of the table at the doc's first child, in order. */
function cellPositions(doc: PMNode): number[] {
  const positions: number[] = [];
  doc.child(0).descendants((node, pos) => {
    if (node.type.name === "tableCell" || node.type.name === "tableHeaderCell") {
      positions.push(1 + pos);
      return false;
    }
    return true;
  });
  return positions;
}

describe("invariant 7 (P2): editing one cell changes that cell's content and nothing else", () => {
  it("seeded edits over generated tables", () => {
    const rand = mulberry32(0x1172_0007);
    let edits = 0;
    for (let i = 0; edits < 1000 && i < 4000; i++) {
      const source = generateTable(rand);
      const parse = parseMarkdownToPm(source, schema);
      if (parse.blocks.length !== 1 || parse.doc.child(0).type.name !== "table") continue;
      const table = parse.doc.child(0);
      const slice = source.slice(parse.blocks[0]!.from, parse.blocks[0]!.to);
      const spans = textblockContentSpans(slice)!;
      const cells = cellPositions(parse.doc);
      expect(spans).toHaveLength(cells.length);

      const target = Math.floor(rand() * cells.length);
      const text = randomCellText(rand);
      const cellPos = cells[target]!;
      const cell = parse.doc.nodeAt(cellPos)!;
      // Typing over a marker chip moves its bytes to the document's end on
      // purpose (pm-serialize.ts's deleted-chip preservation), so P2 edits
      // cells without one.
      let hasChip = false;
      cell.forEach((child) => {
        if (child.type.name === "markerChip") hasChip = true;
      });
      if (hasChip) continue;
      const state = EditorState.create({ schema, doc: parse.doc });
      const tr = state.tr.replaceWith(cellPos + 1, cellPos + 1 + cell.content.size, text === "" ? [] : schema.text(text));
      const output = serializeDocument(parse, tr.doc);
      const context = `edit #${edits}: cell ${target} := ${JSON.stringify(text)} in ${JSON.stringify(source)} -> ${JSON.stringify(output)}`;

      // Every byte outside the edited cell's content is unchanged — except
      // the edge pipe a pipe-less row's blanked first or last cell needs
      // (pm-block-serialize.ts's renderTableRow), checked by the reparse below.
      let ordinalInRow = target;
      let row = 0;
      while (ordinalInRow >= table.child(row).childCount) ordinalInRow -= table.child(row++).childCount;
      const rowNode = table.child(row);
      const needsEdgePipe =
        text.trim() === "" &&
        ((ordinalInRow === 0 && !String(rowNode.attrs["mdLead"]).includes("|")) ||
          (ordinalInRow === rowNode.childCount - 1 && !String(rowNode.attrs["mdTrail"]).includes("|")));
      if (!needsEdgePipe) {
        const before = source.slice(0, parse.blocks[0]!.from) + slice.slice(0, spans[target]!.from);
        const after = slice.slice(spans[target]!.to) + source.slice(parse.blocks[0]!.to);
        expect(output.startsWith(before), context).toBe(true);
        expect(output.endsWith(after), context).toBe(true);
        const written = output.slice(before.length, output.length - after.length);
        expect(written.includes("\n") || written.includes("\r"), context).toBe(false);
      }

      // It reparses as one table of the same shape, the edited cell reading
      // back as its PM text (GFM trims a cell's outer whitespace).
      const newSlice = output.slice(parse.blocks[0]!.from, output.length - source.slice(parse.blocks[0]!.to).length);
      expect(newSlice.split("\n").length, context).toBe(slice.split("\n").length);
      const root = parseBlockMdast(newSlice);
      expect(root.children.map((c) => c.type), context).toEqual(["table"]);
      const reparsed = root.children[0] as Table;
      expect(reparsed.children.map((row) => row.children.length), context).toEqual(
        Array.from({ length: table.childCount }, (_, r) => table.child(r).childCount)
      );
      let ordinal = 0;
      for (const row of reparsed.children) {
        for (const parsedCell of row.children) {
          if (ordinal++ === target) expect(mdastText(parsedCell.children), context).toBe(text.trim());
        }
      }
      edits++;
    }
    expect(edits).toBe(1000);
  });

  it("a pipe-less table's first cell keeps line-start syntax escaped, so the row stays in the table", () => {
    const source = "Key | Value\n--- | -----\na | b\n";
    const parse = parseMarkdownToPm(source, schema);
    const cellPos = cellPositions(parse.doc)[2]!;
    const state = EditorState.create({ schema, doc: parse.doc });
    const doc = state.tr.replaceWith(cellPos + 1, cellPos + 2, schema.text("# x")).doc;
    expect(serializeDocument(parse, doc)).toBe("Key | Value\n--- | -----\n\\# x | b\n");
  });

  it("a pipe-less row's blanked first or last cell gets an edge pipe, so the cell stays", () => {
    const source = "a | b\n--|--\nc | d\n";
    const parse = parseMarkdownToPm(source, schema);
    const [, , first, last] = cellPositions(parse.doc);
    const state = EditorState.create({ schema, doc: parse.doc });
    const tr = state.tr.delete(last! + 1, last! + 2);
    tr.delete(first! + 1, first! + 2);
    expect(serializeDocument(parse, tr.doc)).toBe("a | b\n--|--\n| | |\n");
  });
});
