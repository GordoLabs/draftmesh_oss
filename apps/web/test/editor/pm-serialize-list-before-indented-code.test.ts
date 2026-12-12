// #1509: a list written directly above an indented code block must not absorb
// it. After a blank line, a line indented to a list's last item's content
// column is still that item's, and indented code is at least four spaces in,
// past any ordinary item's column: saved as `- item\n\n    code`, the code
// reloads as a paragraph of the item. The saved bytes are parsed with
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

/** Block structure of saved bytes; a code block is listed with its value, a paragraph with its text. Html (the separator) is left out. */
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

/** The same structure for a PM document (a code block's value is its text). */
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

/** Retype the paragraph `text` as a one-item list holding it (what typing `- ` at its start does). */
function retypeAsList(doc: PMNode, text: string, ordered = false): PMNode {
  const index = indexOf(doc, text);
  const paragraph = doc.child(index);
  const item = schema.nodes.listItem!.createChecked(null, [schema.nodes.paragraph!.createChecked(null, paragraph.content)]);
  return doc.copy(doc.content.replaceChild(index, (ordered ? schema.nodes.orderedList! : schema.nodes.bulletList!).createChecked(null, [item])));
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

describe("#1509: a list above an indented code block never absorbs it", () => {
  it("a new list inserted directly above indented code leaves the code a sibling block", () => {
    const { saved } = save("Para\n\n    code\n", (doc) => insertAfter(doc, "Para", list(["item"])));
    expect(saved).toBe("Para\n\n- item\n\n<!---->\n\n    code\n");
    // The reload shows the same editable code block, never the item's text.
    const reload = parseMarkdownToPm(saved, schema);
    const kids: string[] = [];
    reload.doc.forEach((child) => kids.push(child.type.name));
    expect(kids).toEqual(["paragraph", "bulletList", "opaqueBlock", "codeBlock"]);
    expect(reload.doc.child(3).textContent).toBe("code");
    expect(reload.blocks[3]!.editable).toBe(true);
    expect(reload.doc.child(1).child(0).childCount).toBe(1);
  });

  it("a paragraph retyped as a list directly above indented code leaves the code a sibling block", () => {
    const { saved } = save("# T\n\nPara\n\n    code\n\nAfter.\n", (doc) => retypeAsList(doc, "Para"));
    expect(saved).toBe("# T\n\n- Para\n\n<!---->\n\n    code\n\nAfter.\n");
  });

  it.each([
    ["code of several lines", "Para\n\n    code\n    more\n\nAfter.\n"],
    ["code indented past four", "Para\n\n        deep\n"],
    ["tab-indented code", "Para\n\n\tcode\n"],
    ["code after more than one blank line", "Para\n\n\n\n    code\n"],
    ["code at the end without a final newline", "Para\n\n    code"],
  ])("the code stays a sibling block: %s", (_name, source) => {
    save(source, (doc) => insertAfter(doc, "Para", list(["item"])));
    save(source, (doc) => retypeAsList(doc, "Para"));
  });

  it.each([
    ["an ordered list", list(["item"], true)],
    ["a list of several items", list(["a", "b", "c"])],
    ["an ordered list of ten items (a wider last item)", list(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"], true)],
  ])("the code stays a sibling block after %s", (_name, node) => {
    save("Para\n\n    code\n", (doc) => insertAfter(doc, "Para", node));
  });

  it("deleting the paragraph between a list and indented code leaves the code a sibling block", () => {
    const { saved } = save("- item\n\nPara\n\n    code\n", (doc) => remove(doc, "Para"));
    expect(saved).toBe("- item\n\n<!---->\n\n    code\n");
  });

  it.each([
    ["a list holding #1472's separator and code", "- b\n\n  - n\n\n  <!---->\n\n      code\n      more\n\nPara\n\n    tail\n"],
    ["a list whose last item holds an unclosed fence", "- a\n- b\n  ```\n  x\nPara\n\n    tail\n"],
  ])("deleting the paragraph between a read-only list and indented code leaves the code a sibling block: %s", (_name, source) => {
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.doc.child(0).type.name).toBe("opaqueBlock");
    const edited = remove(parse.doc, "Para");
    const saved = serializeDocument(parse, edited);
    expect(saved.endsWith("\n\n<!---->\n\n    tail\n")).toBe(true);
    const md = parseMd(saved).children;
    const last = md.at(-1);
    expect(last?.type === "code" ? last.value : undefined).toBe("tail");
    expect(md.at(-3)!.type).toBe("list");
  });

  it("a CRLF document writes the separator with its own line endings", () => {
    // A CRLF paragraph is a read-only block; the list is inserted after it.
    const parse = parseMarkdownToPm("Para\r\n\r\n    code\r\n", schema);
    expect(parse.doc.child(1).type.name).toBe("codeBlock");
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insert(parse.doc.child(0).nodeSize, list(["item"]))).doc;
    const saved = serializeDocument(parse, edited);
    expect(saved.endsWith("- item\r\n\r\n<!---->\r\n\r\n    code\r\n")).toBe(true);
    expect(mdShape(parseMd(saved))).toBe("root(p[Para],ul(item(p[item])),code[code])");
  });

  it("a list whose last item already reaches past the code's indent is written as it was", () => {
    // `-    item` has its content at column 5, so the code at 4 is not its.
    expect(mdShape(parseMd("-    item\n\n    code\n"))).toBe("root(ul(item(p[item])),code[code])");
    const parse = parseMarkdownToPm("-    item\n\n    code\n", schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    // Type at the end of the item's text: the list is DIRTY, the code CLEAN, the recorded gap kept.
    const end = 1 + 1 + 1 + "item".length;
    const edited = state.apply(state.tr.insertText("s", end)).doc;
    expect(pmShape(edited)).toBe("root(ul(item(p[items])),code[code])");
    const saved = serializeDocument(parse, edited);
    expect(saved).toBe("-    items\n\n    code\n");
  });

  it.each([
    "- item\n\n<!---->\n\n    code\n",
    "Para\n\n- item\n\n<!---->\n\n    code\n\nAfter.\n",
  ])("an unedited document with the separator is written back byte for byte: %j", (source) => {
    const parse = parseMarkdownToPm(source, schema);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  });

  it("an edit elsewhere leaves a list and its separated code byte for byte", () => {
    const source = "Para\n\n- item\n\n<!---->\n\n    code\n";
    const parse = parseMarkdownToPm(source, schema);
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insertText("!", 1 + "Para".length)).doc;
    expect(serializeDocument(parse, edited)).toBe("Para!\n\n- item\n\n<!---->\n\n    code\n");
  });

  it("deleting the paragraph between two indented code blocks leaves them two blocks", () => {
    // `    a\n\n    b` is one code block: a blank line between indented lines is the code's own.
    const { saved } = save("Intro\n\n    a\n\nPara\n\n    b\n\nAfter.\n", (doc) => remove(doc, "Para"));
    expect(saved).toBe("Intro\n\n    a\n\n<!---->\n\n    b\n\nAfter.\n");
    const reload = parseMarkdownToPm(saved, schema);
    const kids: string[] = [];
    reload.doc.forEach((child) => kids.push(child.type.name));
    expect(kids).toEqual(["paragraph", "codeBlock", "opaqueBlock", "codeBlock", "paragraph"]);
  });

  // #1509 verify: emptying the block between them (its text deleted, the
  // paragraph left) leaves only blank lines between them in the saved bytes.
  it.each([
    ["a list and indented code", "- a\n\nP\n\n    code\n", "- a\n\n\n\n<!---->\n\n    code\n"],
    ["two indented code blocks", "    a\n\nP\n\n    b\n", "    a\n\n\n\n<!---->\n\n    b\n"],
  ])("emptying the paragraph between %s leaves them two blocks", (_name, source, expected) => {
    const { saved } = save(source, (doc) => {
      const index = indexOf(doc, "P");
      let pos = 0;
      for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
      const state = EditorState.create({ schema, doc });
      return state.apply(state.tr.delete(pos + 1, pos + 1 + "P".length)).doc;
    });
    expect(saved).toBe(expected);
  });

  it("a fenced code block next to indented code needs no separator", () => {
    const { saved } = save("```\na\n```\n\nPara\n\n    b\n", (doc) => remove(doc, "Para"));
    expect(saved).toBe("```\na\n```\n\n    b\n");
  });

  it("a fence left open at the end is closed before indented code, with no separator", () => {
    // Moving the open fence above the indented code: its pending close ends it.
    const parse = parseMarkdownToPm("    b\n\n```\na", schema);
    expect(parse.doc.child(1).type.name).toBe("codeBlock");
    const edited = parse.doc.copy(parse.doc.content.replaceChild(0, parse.doc.child(1)).replaceChild(1, parse.doc.child(0)));
    const saved = serializeDocument(parse, edited);
    // The source had no final newline, so neither does the save.
    expect(saved).toBe("```\na\n```\n\n    b");
    expect(mdShape(parseMd(saved))).toBe("root(code[a],code[b])");
  });

  it("a fenced code block after a new list needs no separator", () => {
    const { saved } = save("Para\n\n```\ncode\n```\n", (doc) => insertAfter(doc, "Para", list(["item"])));
    expect(saved).toBe("Para\n\n- item\n\n```\ncode\n```\n");
  });

  it("a paragraph after a new list needs no separator", () => {
    const { saved } = save("Para\n\nAfter.\n", (doc) => insertAfter(doc, "Para", list(["item"])));
    expect(saved).toBe("Para\n\n- item\n\nAfter.\n");
  });
});
