// #1514: two lists the editor shows apart must stay apart in the saved bytes.
// Two lists of the same kind and marker (`-` and `-`, `1.` and `1.`) with only
// blank lines between them are ONE list to a CommonMark parser, so a save that
// leaves them next to each other (a block between them deleted, a new list
// inserted after one) reloaded as a single list. The saved bytes are parsed
// with mdast-util-from-markdown + gfm (never an approximation of the parser)
// and their block structure compared with the edited PM document's.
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

/** Block structure of saved bytes; a paragraph is listed with its text. Html (the separator) is left out. */
function mdShape(node: Nodes): string {
  switch (node.type) {
    case "root":
    case "listItem":
    case "blockquote":
    case "list": {
      const tag = node.type === "list" ? (node.ordered === true ? "ol" : "ul") : node.type === "listItem" ? "item" : node.type;
      return `${tag}(${(node.children as Nodes[]).map(mdShape).filter((s) => s !== "").join(",")})`;
    }
    case "paragraph":
      return `p[${(node.children as Nodes[]).map((c) => ("value" in c ? String(c.value) : "?")).join("")}]`;
    case "heading":
      return "heading";
    case "code":
      return `code[${node.value}]`;
    default:
      return "";
  }
}

/** The same structure for a PM document. */
function pmShape(node: PMNode): string {
  switch (node.type.name) {
    case "doc":
    case "listItem":
    case "blockquote":
    case "bulletList":
    case "orderedList": {
      const tag = { doc: "root", listItem: "item", blockquote: "blockquote", bulletList: "ul", orderedList: "ol" }[node.type.name];
      const kids: string[] = [];
      node.forEach((child) => {
        const shape = pmShape(child);
        if (shape !== "") kids.push(shape);
      });
      return `${tag}(${kids.join(",")})`;
    }
    case "paragraph":
      return node.childCount === 0 ? "" : `p[${node.textContent}]`;
    case "heading":
      return "heading";
    case "codeBlock":
      return `code[${node.textContent}]`;
    default:
      return "";
  }
}

/** A list of one item per entry of `texts`, bullet or ordered. */
function list(texts: readonly string[], ordered = false): PMNode {
  const items = texts.map((text) => schema.nodes.listItem!.createChecked(null, [schema.nodes.paragraph!.createChecked(null, schema.text(text))]));
  return (ordered ? schema.nodes.orderedList! : schema.nodes.bulletList!).createChecked(null, items);
}

/** The index of the top-level child whose text is exactly `text`. */
function indexOf(doc: PMNode, text: string): number {
  let at = -1;
  doc.forEach((child, _offset, index) => {
    if (at < 0 && child.textContent === text) at = index;
  });
  if (at < 0) throw new Error(`no block ${JSON.stringify(text)}`);
  return at;
}

/** Insert `node` as a new top-level block right after the block whose text is `text`. */
function insertAfter(doc: PMNode, text: string, node: PMNode): PMNode {
  const index = indexOf(doc, text);
  let pos = 0;
  for (let i = 0; i <= index; i++) pos += doc.child(i).nodeSize;
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.insert(pos, node)).doc;
}

/** Remove the top-level block whose text is `text`. */
function remove(doc: PMNode, text: string): PMNode {
  const index = indexOf(doc, text);
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.delete(pos, pos + doc.child(index).nodeSize)).doc;
}

/** Save `edit(parse.doc)` and check the saved bytes hold the edited structure. */
function save(source: string, edit: (doc: PMNode) => PMNode): { saved: string; edited: PMNode } {
  const parse = parseMarkdownToPm(source, schema);
  const edited = edit(parse.doc);
  const saved = serializeDocument(parse, edited);
  expect(mdShape(parseMd(saved)), JSON.stringify(saved)).toBe(pmShape(edited));
  return { saved, edited };
}

describe("#1514: two adjacent lists of the same marker stay two lists on save", () => {
  it("deleting the paragraph between two `-` lists keeps them two lists", () => {
    const { saved } = save("- a\n\nP\n\n- b\n", (doc) => remove(doc, "P"));
    expect(saved).toBe("- a\n\n<!---->\n\n- b\n");
    // The reload shows both lists, the separator as a read-only block between them.
    const reload = parseMarkdownToPm(saved, schema);
    const kids: string[] = [];
    reload.doc.forEach((child) => kids.push(child.type.name));
    expect(kids).toEqual(["bulletList", "opaqueBlock", "bulletList"]);
  });

  it.each([
    ["`*` lists", "* a\n\nP\n\n* b\n", "* a\n\n<!---->\n\n* b\n"],
    ["`+` lists", "+ a\n\nP\n\n+ b\n", "+ a\n\n<!---->\n\n+ b\n"],
    ["`1.` lists", "1. a\n\nP\n\n1. b\n", "1. a\n\n<!---->\n\n1. b\n"],
    ["`1)` lists", "1) a\n\nP\n\n1) b\n", "1) a\n\n<!---->\n\n1) b\n"],
    ["an ordered list starting past one", "1. a\n\nP\n\n3. b\n", "1. a\n\n<!---->\n\n3. b\n"],
    ["lists of several items", "- a\n- b\n\nP\n\n- c\n- d\n", "- a\n- b\n\n<!---->\n\n- c\n- d\n"],
    ["lists holding nested lists", "- a\n  - n\n\nP\n\n- b\n  - m\n", "- a\n  - n\n\n<!---->\n\n- b\n  - m\n"],
    ["indented lists", "  - a\n\nP\n\n - b\n", "  - a\n\n<!---->\n\n - b\n"],
  ])("deleting the paragraph between two %s keeps them apart", (_name, source, expected) => {
    const { saved } = save(source, (doc) => remove(doc, "P"));
    expect(saved).toBe(expected);
  });

  // #1514 verify: emptying the block between two lists (its text deleted, the
  // paragraph left: the first Backspace of removing it, or an autosave
  // between) leaves only blank lines between the lists in the saved bytes.
  it.each([
    ["`-` lists", "- a\n\nP\n\n- b\n", "- a\n\n\n\n<!---->\n\n- b\n"],
    ["`1.` lists", "1. a\n\nP\n\n2. b\n", "1. a\n\n\n\n<!---->\n\n2. b\n"],
  ])("emptying the paragraph between two %s keeps them apart", (_name, source, expected) => {
    const { saved } = save(source, (doc) => {
      const index = indexOf(doc, "P");
      let pos = 0;
      for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
      const state = EditorState.create({ schema, doc });
      return state.apply(state.tr.delete(pos + 1, pos + 1 + "P".length)).doc;
    });
    expect(saved).toBe(expected);
  });

  it("deleting a heading between two lists keeps them apart", () => {
    save("- a\n\n## H\n\n- b\n", (doc) => remove(doc, "H"));
  });

  it("deleting two blocks leaves three lists apart, a separator at each seam", () => {
    const { saved } = save("- a\n\nP\n\n- b\n\nQ\n\n- c\n", (doc) => remove(remove(doc, "P"), "Q"));
    expect(saved).toBe("- a\n\n<!---->\n\n- b\n\n<!---->\n\n- c\n");
  });

  it.each([
    ["a bullet list", list(["n"]), "- a\n\n<!---->\n\n- n\n\nAfter.\n"],
    ["a list of several items", list(["n", "o"]), "- a\n\n<!---->\n\n- n\n- o\n\nAfter.\n"],
  ])("%s inserted right after a `-` list stays its own list", (_name, node, expected) => {
    const { saved } = save("- a\n\nAfter.\n", (doc) => insertAfter(doc, "a", node));
    expect(saved).toBe(expected);
  });

  it("an ordered list inserted right after a `1.` list stays its own list", () => {
    const { saved } = save("1. a\n\nAfter.\n", (doc) => insertAfter(doc, "a", list(["n"], true)));
    expect(saved).toBe("1. a\n\n<!---->\n\n1. n\n\nAfter.\n");
  });

  it("an edited list left next to a same-marker list stays apart", () => {
    const parse = parseMarkdownToPm("- a\n\nP\n\n- b\n", schema);
    const state = EditorState.create({ schema, doc: remove(parse.doc, "P") });
    // Type at the end of the first item's text: the first list is DIRTY.
    const edited = state.apply(state.tr.insertText("!", 1 + 1 + 1 + "a".length)).doc;
    const saved = serializeDocument(parse, edited);
    expect(mdShape(parseMd(saved))).toBe(pmShape(edited));
    expect(saved).toBe("- a!\n\n<!---->\n\n- b\n");
  });

  it("a read-only list left next to a same-marker list stays apart", () => {
    // A list whose last item holds an unclosed fence is a read-only block.
    const source = "- a\n- b\n  ```\n  x\nPara\n\n- c\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.doc.child(0).type.name).toBe("opaqueBlock");
    const edited = remove(parse.doc, "Para");
    const saved = serializeDocument(parse, edited);
    expect(saved.endsWith("\n\n<!---->\n\n- c\n")).toBe(true);
    const md = parseMd(saved).children;
    expect(md.map((n) => n.type)).toEqual(["list", "html", "list"]);
  });

  it("a CRLF document writes the separator with its own line endings", () => {
    const parse = parseMarkdownToPm("- a\r\n\r\nP\r\n\r\n- b\r\n", schema);
    // CRLF blocks are read-only, so the middle one is removed by position.
    expect(parse.doc.childCount).toBe(3);
    const state = EditorState.create({ schema, doc: parse.doc });
    const from = parse.doc.child(0).nodeSize;
    const edited = state.apply(state.tr.delete(from, from + parse.doc.child(1).nodeSize)).doc;
    const saved = serializeDocument(parse, edited);
    expect(saved).toBe("- a\r\n\r\n<!---->\r\n\r\n- b\r\n");
    expect(mdShape(parseMd(saved))).toBe("root(ul(item(p[a])),ul(item(p[b])))");
  });

  it.each([
    ["`-` then `*`", "- a\n\nP\n\n* b\n", "- a\n\n* b\n"],
    ["`*` then `+`", "* a\n\nP\n\n+ b\n", "* a\n\n+ b\n"],
    ["bullet then ordered", "- a\n\nP\n\n1. b\n", "- a\n\n1. b\n"],
    ["ordered then bullet", "1. a\n\nP\n\n- b\n", "1. a\n\n- b\n"],
    ["`1.` then `1)`", "1. a\n\nP\n\n1) b\n", "1. a\n\n1) b\n"],
  ])("lists a parser already reads apart need no separator: %s", (_name, source, expected) => {
    const { saved } = save(source, (doc) => remove(doc, "P"));
    expect(saved).toBe(expected);
  });

  it("a paragraph left after a list needs no separator", () => {
    const { saved } = save("- a\n\nP\n\nAfter.\n", (doc) => remove(doc, "P"));
    expect(saved).toBe("- a\n\nAfter.\n");
  });

  it.each(["- a\n\n<!---->\n\n- b\n", "Para\n\n1. a\n\n<!---->\n\n1. b\n\nAfter.\n", "- a\n\n* b\n"])(
    "an unedited document is written back byte for byte: %j",
    (source) => {
      const parse = parseMarkdownToPm(source, schema);
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    }
  );

  it("an edit elsewhere leaves separated lists byte for byte", () => {
    const source = "Para\n\n- a\n\n<!---->\n\n- b\n";
    const parse = parseMarkdownToPm(source, schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insertText("!", 1 + "Para".length)).doc;
    expect(serializeDocument(parse, edited)).toBe("Para!\n\n- a\n\n<!---->\n\n- b\n");
  });
});
