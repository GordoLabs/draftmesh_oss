// #1470: emptying a list item's first line must never save bytes that
// CommonMark reads as a different structure. The saved bytes are parsed with
// mdast-util-from-markdown + gfm (never an approximation of the parser) and
// their block structure compared with the edited PM document's.
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";

const schema = buildPmSchema();

const parseMd = (bytes: string) => fromMarkdown(bytes, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });

/**
 * Block structure of saved bytes: list kinds, items, paragraphs, tables,
 * headings, quotes and code, nested. An item is `item` whether or not it is a
 * task (an emptied task item cannot keep its box in GFM: `[ ]` needs text
 * after it), and a table's rows are not listed.
 */
function mdShape(node: Nodes): string {
  let tag: string;
  switch (node.type) {
    case "root":
      tag = "root";
      break;
    case "list":
      tag = node.ordered === true ? "ol" : "ul";
      break;
    case "listItem":
      tag = "item";
      break;
    case "paragraph":
    case "blockquote":
    case "code":
      tag = node.type;
      break;
    case "heading":
      tag = "heading";
      break;
    case "table":
      return "table";
    default:
      return "";
  }
  const kids = "children" in node ? (node.children as Nodes[]).map(mdShape).filter((s) => s !== "") : [];
  return kids.length > 0 ? `${tag}(${kids.join(",")})` : tag;
}

/**
 * The same structure for a PM document. An empty paragraph has no markdown
 * form (an emptied line), so it is not listed. With `wart`, a list's first
 * task item whose first paragraph is empty and not followed by a paragraph is
 * listed with the `[ ]` paragraph U3.2 writes for it (`- [ ]`, which GFM
 * reads as a plain item whose text is `[ ]`).
 */
function pmShape(node: PMNode, wart = false, first = false): string {
  const names: Record<string, string> = {
    doc: "root",
    bulletList: "ul",
    orderedList: "ol",
    listItem: "item",
    paragraph: "paragraph",
    blockquote: "blockquote",
    heading: "heading",
    codeBlock: "code",
    listCodeBlock: "code",
  };
  if (node.type.name === "table") return "table";
  const tag = names[node.type.name];
  if (tag === undefined) return "";
  if (node.type.name === "paragraph") return node.childCount === 0 ? "" : "paragraph";
  const kids: string[] = [];
  node.forEach((child, _offset, index) => {
    const shape = pmShape(child, wart, index === 0);
    if (shape !== "") kids.push(shape);
  });
  if (wart && first && node.type.name === "listItem" && typeof node.attrs["checked"] === "boolean" && node.firstChild?.childCount === 0) {
    let next: PMNode | null = null;
    node.forEach((child) => {
      if (next === null && !(child.type.name === "paragraph" && child.childCount === 0)) next = child;
    });
    if ((next as PMNode | null)?.type.name !== "paragraph") kids.unshift("paragraph");
  }
  return kids.length > 0 ? `${tag}(${kids.join(",")})` : tag;
}

/** Lists and items only: the property the fuzz below holds for every emptied item. */
function listTree(shape: string): string {
  return shape.replace(/\b(paragraph|table|code|blockquote)\b/g, "").replace(/\(,*\)/g, "").replace(/,+/g, ",").replace(/\(,/g, "(").replace(/,\)/g, ")");
}

/** Delete the text of the first paragraph whose text is exactly `text`. */
function emptyParagraph(doc: PMNode, text: string): PMNode {
  let at = -1;
  doc.descendants((node, pos) => {
    if (at >= 0) return false;
    if (node.type.name === "paragraph" && node.textContent === text) at = pos;
    return at < 0;
  });
  if (at < 0) throw new Error(`no paragraph ${JSON.stringify(text)}`);
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.delete(at + 1, at + 1 + doc.nodeAt(at)!.content.size)).doc;
}

/** Positions of every list item whose first paragraph has text. */
function itemsWithText(doc: PMNode): number[] {
  const out: number[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "listItem" && node.firstChild?.type.name === "paragraph" && node.firstChild.content.size > 0) out.push(pos);
    return true;
  });
  return out;
}

/** Empty the first paragraph of the items at `positions` (positions in `doc`), last first so earlier ones stay valid. */
function emptyItems(doc: PMNode, positions: readonly number[]): PMNode {
  const state = EditorState.create({ schema, doc });
  const tr = state.tr;
  for (const pos of [...positions].sort((a, b) => b - a)) {
    const para = doc.nodeAt(pos)!.firstChild!;
    tr.delete(pos + 2, pos + 2 + para.content.size);
  }
  return state.apply(tr).doc;
}

function save(source: string, edit: (doc: PMNode) => PMNode): { saved: string; edited: PMNode } {
  const parse = parseMarkdownToPm(source, schema);
  const edited = edit(parse.doc);
  return { saved: serializeDocument(parse, edited), edited };
}

describe("serializeDocument: an emptied list item's first line keeps the structure (#1470)", () => {
  // The issue's six rows and its first comment's seventh, with the bytes now
  // saved. `shape` is the edited document's structure unless the row says
  // otherwise.
  const rows: Array<{ name: string; source: string; empty: string[]; saved: string; shape?: string }> = [
    {
      // A blank line: an empty item cannot interrupt the paragraph above.
      name: "the list's only item under a paragraph",
      source: "Intro\n- a\n",
      empty: ["a"],
      saved: "Intro\n\n-\n",
    },
    {
      // The item becomes loose: the only form in which the nested empty
      // item is not `a`'s setext underline.
      name: "a nested bullet item",
      source: "- a\n  - b\n",
      empty: ["b"],
      saved: "- a\n\n  -\n",
    },
    {
      name: "a nested ordered item",
      source: "1. a\n   1. b\n",
      empty: ["b"],
      saved: "1. a\n\n   1.\n",
    },
    {
      // An item may start with only one blank line: the next paragraph
      // moves onto the marker line. The empty line has no markdown form.
      name: "an item's first line ahead of a paragraph",
      source: "- a\n\n  b\n",
      empty: ["a"],
      saved: "- b\n",
    },
    {
      name: "an item's first line ahead of a table",
      source: "- a\n\n  | x | y |\n  | - | - |\n",
      empty: ["a"],
      saved: "- | x | y |\n  | - | - |\n",
    },
    {
      // The nested list moves onto the marker line, so the item keeps its
      // gap and its content column still reaches past `para`'s.
      name: "a last item whose content column must stay past the paragraph after the list",
      source: "- x\n-    a\n     - b\n\n   para\n",
      empty: ["a"],
      saved: "- x\n-    - b\n\n   para\n",
    },
    {
      // U3.2 keeps a list's first emptied task item as `- [ ]` (which GFM
      // reads as a plain item whose text is `[ ]`); the nested empty item
      // then needs the blank line, or it is the setext underline of `[ ]`.
      name: "a first task item and its nested item, both emptied",
      source: "- [ ] a\n  - b\n",
      empty: ["a", "b"],
      saved: "- [ ]\n\n  -\n",
      shape: "root(ul(item(paragraph,ul(item))))",
    },
  ];

  for (const row of rows) {
    it(row.name, () => {
      const { saved, edited } = save(row.source, (doc) => row.empty.reduce(emptyParagraph, doc));
      expect(saved).toBe(row.saved);
      const reread = mdShape(parseMd(saved));
      expect(reread).toBe(row.shape ?? pmShape(edited));
      expect(reread).not.toContain("heading");
    });
  }

  it("a list after a paragraph whose first item is emptied keeps a lead the gap carries", () => {
    const { saved, edited } = save("Intro\n - a\n - b\n", (doc) => emptyParagraph(doc, "a"));
    expect(mdShape(parseMd(saved))).toBe(pmShape(edited));
  });

  it("a nested list whose first line is a bare marker, inside a quote", () => {
    const { saved, edited } = save("> - a\n>   - b\n", (doc) => emptyParagraph(doc, "b"));
    expect(mdShape(parseMd(saved))).toBe(pmShape(edited));
  });

  it("an emptied task item ahead of a paragraph keeps its box", () => {
    const { saved } = save("- [ ] a\n\n  b\n", (doc) => emptyParagraph(doc, "a"));
    expect(saved).toBe("- [ ] b\n");
    const item = (parseMd(saved).children[0] as import("mdast").List).children[0]!;
    expect(item.checked).toBe(false);
  });

  it("three emptied items in a row are not written as a thematic break", () => {
    const { saved, edited } = save("- a\n  - b\n    - c\n", (doc) => ["a", "b", "c"].reduce(emptyParagraph, doc));
    expect(mdShape(parseMd(saved))).toBe(pmShape(edited));
  });

  it("an untouched list with an empty item round-trips byte-identical", () => {
    for (const source of ["Intro\n\n-\n", "- a\n\n  -\n", "```\nx\n```\n-\n"]) {
      const parse = parseMarkdownToPm(source, schema);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    }
  });
});

describe("serializeDocument: an emptied item's first line written on its parent's marker line (#1507)", () => {
  const rows: Array<{ name: string; source: string; empty: string[]; saved: string }> = [
    {
      // `2.` cannot interrupt a paragraph, and `x`'s paragraph is still open
      // on the line `1.` opens: `- x\n  1. 2. b` reads `2. b` as `1.`'s text.
      name: "a nested ordered item that follows a paragraph inside its parent item",
      source: "- x\n  1. a\n\n     2. b\n",
      empty: ["a"],
      saved: "- x\n\n  1. 2. b\n",
    },
    {
      name: "the same at the top level, under a paragraph",
      source: "Intro\n1. a\n\n   2. b\n",
      empty: ["a"],
      saved: "Intro\n\n1. 2. b\n",
    },
    {
      name: "an ordinal of 1 written with a leading zero cannot interrupt either",
      source: "- x\n  1. a\n\n     01. b\n",
      empty: ["a"],
      saved: "- x\n\n  1. 01. b\n",
    },
    {
      name: "a chain of three emptied items ending in a nested `2.`",
      source: "- x\n  1. a\n     1. b\n\n        2. c\n",
      empty: ["a", "b"],
      saved: "- x\n\n  1. 1. 2. c\n",
    },
    {
      // On the marker line the nested item's lead would join the outer
      // item's gap (`-    - b`), moving its content column past `p`'s, which
      // then leaves the item. The bare marker is followed by the list, which
      // keeps its own geometry.
      name: "a nested list whose first item has a lead is not moved onto the marker line",
      source: "- a\n     - b\n\n  p\n",
      empty: ["a"],
      saved: "-\n     - b\n\n  p\n",
    },
    {
      // An indented table's or fence's first line cannot move onto the marker
      // line for the same reason; the bare marker is followed by it instead.
      name: "an indented table after the emptied first line",
      source: "- a\n\n     | x |\n     | - |\n\n  p\n",
      empty: ["a"],
      saved: "-\n     | x |\n     | - |\n\n  p\n",
    },
    {
      name: "an indented fence after the emptied first line",
      source: "- a\n\n     ```\n     y\n     ```\n\n  p\n",
      empty: ["a"],
      saved: "-\n     ```\n     y\n     ```\n\n  p\n",
    },
  ];

  for (const row of rows) {
    it(row.name, () => {
      const { saved, edited } = save(row.source, (doc) => row.empty.reduce(emptyParagraph, doc));
      const reread = mdShape(parseMd(saved));
      expect(reread).toBe(pmShape(edited));
      expect(saved).toBe(row.saved);
    });
  }

  it("a list that starts at another number under a heading stays tight when an item is edited", () => {
    const source = "# h\n2. a\n3. b\n";
    const { saved } = save(source, (doc) => {
      let at = -1;
      doc.descendants((node, pos) => {
        if (node.type.name === "text" && node.text === "b") at = pos;
        return at < 0;
      });
      const state = EditorState.create({ schema, doc });
      return state.apply(state.tr.insertText("c", at + 1)).doc;
    });
    expect(saved).toBe("# h\n2. a\n3. bc\n");
  });

  // Every subset of items emptied, for chains of emptied items three levels
  // deep and nested lists after a paragraph inside their parent item.
  const sources = [
    "- a\n  - b\n    - c\n",
    "1. a\n   1. b\n      1. c\n",
    "Intro\n- a\n  - b\n    - c\n",
    "- a\n  - b\n    - c\n      - d\n",
    "- a\n  - b\n    - c\n\n  p\n",
    "- x\n  1. a\n\n     2. b\n",
    "- a\n  1. b\n\n     2. c\n",
    "Intro\n- a\n\n  2. b\n",
    "- x\n  - a\n\n    1. b\n\n       5. c\n",
    "- x\n  1. a\n     1. b\n\n        2. c\n",
    "- a\n     - b\n\n  p\n",
    "- a\n     - b\n     - c\n\n  p\n",
    "- a\n   -    b\n\n  p\n",
    "- a\n   -    b\n\n       p\n",
    "- a\n  -   b\n\n  p\n",
    "- a\n  1.  b\n\n  p\n",
    "- a\n  -   b\n  p\n",
    "Intro\n- a\n     - b\n",
    "- a\n\n     | x |\n     | - |\n\n  p\n",
    "- a\n\n     ```\n     y\n     ```\n\n  p\n",
    "> x\n> 1. a\n>\n>    2. b\n",
  ];
  for (const source of sources) {
    it(`emptying every subset of the items of ${JSON.stringify(source)}`, () => {
      const parse = parseMarkdownToPm(source, schema);
      const positions = itemsWithText(parse.doc);
      expect(positions.length).toBeGreaterThan(0);
      for (let mask = 1; mask < 1 << positions.length; mask++) {
        const edited = emptyItems(
          parse.doc,
          positions.filter((_, i) => (mask & (1 << i)) !== 0),
        );
        const saved = serializeDocument(parse, edited);
        const context = { source, mask, saved };
        expect({ ...context, shape: mdShape(parseMd(saved)) }).toEqual({ ...context, shape: pmShape(edited, true) });
      }
    });
  }
});

describe("serializeDocument: emptying list items never reads back as another structure (#1470, property)", () => {
  const sources = [
    "Intro\n- a\n- b\n",
    "Intro\n1. a\n2. b\n",
    "- a\n  - b\n    - c\n",
    "- a\n  - b\n  - c\n- d\n",
    "1. a\n   1. b\n2. c\n",
    "- [ ] a\n  - [ ] b\n- [x] c\n",
    "Intro\n- [ ] a\n  - b\n",
    "- a\n\n  b\n- c\n",
    "- a\n\n  | x | y |\n  | - | - |\n",
    "- x\n-    a\n     - b\n\n   para\n",
    "> - a\n>   - b\n",
    "> Quote\n> - a\n",
    "Para\n1. a\n   - b\n",
    "* a\n  1. b\n     - c\n",
    "- a\n  > q\n",
    "- a\n  b\n- c\n\n  d\n",
    "# Title\n- a\n- b\nAfter\n",
    "- a\n  - b\n    - c\n      - d\n",
    "1. a\n   - b\n     1. c\n",
    "- a\n\n  ```\n  x\n  ```\n",
    "- a\n\n      code\n- b\n",
    "Para\n- a\n  - b\n- c\n",
    // The last item's column must stay past `para`'s: a fenced code block
    // moves onto the marker line like a list does.
    "- x\n-    a\n\n     ```\n     y\n     ```\n\n   para\n",
  ];

  const subsets = (n: number): number[][] => {
    const out: number[][] = [];
    for (let i = 0; i < n; i++) out.push([i]);
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) out.push([i, j]);
    out.push(Array.from({ length: n }, (_, i) => i));
    return out;
  };

  for (const source of sources) {
    it(`emptying items of ${JSON.stringify(source)}`, () => {
      const parse = parseMarkdownToPm(source, schema);
      const positions = itemsWithText(parse.doc);
      expect(positions.length).toBeGreaterThan(0);
      for (const subset of subsets(positions.length)) {
        const edited = emptyItems(parse.doc, subset.map((i) => positions[i]!));
        const saved = serializeDocument(parse, edited);
        const reread = mdShape(parseMd(saved));
        const context = { source, emptied: subset, saved };
        expect({ ...context, headings: reread.includes("heading") }).toEqual({ ...context, headings: pmShape(edited).includes("heading") });
        expect({ ...context, lists: listTree(reread) }).toEqual({ ...context, lists: listTree(pmShape(edited)) });
        // And the whole block structure, paragraphs and tables included.
        expect({ ...context, shape: reread }).toEqual({ ...context, shape: pmShape(edited, true) });
      }
    });
  }
});
