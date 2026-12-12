// #1472: a list item's child written after a nested list must stay the outer
// item's child. Joined tight, or indented inside the nested list's last
// item's content column, it is read as part of that nested item: a table's
// lines as lazy text, an indented code atom as a second paragraph. The saved
// bytes are parsed with mdast-util-from-markdown + gfm (never an
// approximation of the parser) and their block structure compared with the
// edited PM document's.
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";

const schema = buildPmSchema();

const parseMd = (bytes: string) => fromMarkdown(bytes, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });

/** Block structure of saved bytes; a code block is listed with its value, a paragraph with its text. */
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
    case "table":
      return `table[${node.children.length}]`;
    default:
      return "";
  }
}

/** The same structure for a PM document (a list code atom's value is its bytes as the parser reads them). */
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
    case "listCodeBlock": {
      const code = parseMd(node.attrs["rawText"] as string).children[0]!;
      return code.type === "code" ? `code[${code.value}]` : "?";
    }
    case "table":
      return `table[${node.childCount}]`;
    default:
      return "";
  }
}

/** A nested list of one item per entry of `texts`, bullet or ordered. */
function nestedList(texts: readonly string[], ordered = false, attrs: Record<string, unknown> = {}): PMNode {
  const items = texts.map((text) =>
    schema.nodes.listItem!.createChecked(attrs, text === "" ? [schema.nodes.paragraph!.createChecked()] : [schema.nodes.paragraph!.createChecked(null, schema.text(text))])
  );
  return (ordered ? schema.nodes.orderedList! : schema.nodes.bulletList!).createChecked(null, items);
}

/** Insert `list` right after the paragraph whose text is exactly `text` (what pasting `- n` at its end leaves). */
function nestAfter(doc: PMNode, text: string, list: PMNode): PMNode {
  let at = -1;
  doc.descendants((node, pos) => {
    if (at < 0 && node.type.name === "paragraph" && node.textContent === text) at = pos + node.nodeSize;
    return at < 0;
  });
  if (at < 0) throw new Error(`no paragraph ${JSON.stringify(text)}`);
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.insert(at, list)).doc;
}

/** Save `source` after nesting `list` under the paragraph `text`, and check the saved bytes hold the edited structure. */
function saveNested(source: string, text: string, list: PMNode): string {
  const parse = parseMarkdownToPm(source, schema);
  for (const block of parse.blocks) expect(block.editable, `editable: ${JSON.stringify(source)}`).toBe(true);
  const edited = nestAfter(parse.doc, text, list);
  const saved = serializeDocument(parse, edited);
  expect(mdShape(parseMd(saved)), JSON.stringify(saved)).toBe(pmShape(edited));
  return saved;
}

describe("#1472: a list item's child after a nested list stays the outer item's", () => {
  it("an indented code atom after a pasted nested list stays the outer item's code", () => {
    const saved = saveNested("# T\n\n- b\n\n      code\n\nAfter.\n", "b", nestedList(["n"]));
    expect(saved).toBe("# T\n\n- b\n\n  -    n\n\n      code\n\nAfter.\n");
    // The reloaded document shows the same read-only atom in the same item.
    const item = parseMarkdownToPm(saved, schema).doc.child(1).child(0);
    expect(item.childCount).toBe(3);
    expect(item.child(2).type.name).toBe("listCodeBlock");
    expect(item.child(2).attrs["rawText"]).toBe("    code");
  });

  it("a table after a pasted nested list in a tight list stays the outer item's table", () => {
    const saved = saveNested("- b\n  | h | i |\n  | - | - |\n  | c | d |\n- z\n", "b", nestedList(["n"]));
    expect(saved).toBe("- b\n  - n\n\n  | h | i |\n  | - | - |\n  | c | d |\n- z\n");
    const item = parseMarkdownToPm(saved, schema).doc.child(0).child(0);
    expect(item.childCount).toBe(3);
    expect(item.child(2).type.name).toBe("table");
  });

  it("a table after a nested list in a loose list is unchanged", () => {
    const saved = saveNested("- b\n\n  | h | i |\n  | - | - |\n  | c | d |\n\n- z\n", "b", nestedList(["n"]));
    expect(saved).toBe("- b\n\n  - n\n\n  | h | i |\n  | - | - |\n  | c | d |\n\n- z\n");
  });

  it("a fenced code atom after a nested list needs no blank line and no wider column", () => {
    const saved = saveNested("- b\n  ```\n  x\n  ```\n- z\n", "b", nestedList(["n"]));
    expect(saved).toBe("- b\n  - n\n  ```\n  x\n  ```\n- z\n");
  });

  it("only the nested list's last item is widened, and no further than the code needs", () => {
    const saved = saveNested("- b\n\n      code\n", "b", nestedList(["m", "n"]));
    expect(saved).toBe("- b\n\n  - m\n  -    n\n\n      code\n");
  });

  it.each([
    ["an ordered nested list", "- b\n\n      code\n", nestedList(["n"], true)],
    ["an ordered outer list", "1. b\n\n       code\n", nestedList(["n"])],
    ["a nested list whose last item is empty", "- b\n\n      code\n", nestedList(["m", ""])],
    ["a nested list of one empty item", "- b\n\n      code\n", nestedList([""])],
    ["a nested task item", "- b\n\n      code\n", nestedList(["n"], false, { checked: false })],
    ["code indented past four", "- b\n\n        deep\n", nestedList(["n"])],
    ["code of several lines", "- b\n\n      code\n\n        deep\n      more\n", nestedList(["n"])],
    ["code of several lines after an empty nested item", "- b\n\n      code\n      more\n", nestedList([""])],
    ["a loose outer list", "- b\n\n      code\n\n- z\n", nestedList(["n"])],
    ["a code atom deeper in", "- a\n  - b\n\n        code\n", nestedList(["n"])],
  ])("the code atom stays the outer item's: %s", (_name, source, list) => {
    saveNested(source, "b", list);
  });

  it("a paragraph after a nested list in a tight item follows a blank line (never the nested item's lazy text)", () => {
    const parse = parseMarkdownToPm("- b\n- z\n", schema);
    const list = nestedList(["n"]);
    let edited = nestAfter(parse.doc, "b", list);
    // A second paragraph in the same item, after the nested list.
    const at = 1 + 1 + 3 + list.nodeSize;
    const state = EditorState.create({ schema, doc: edited });
    edited = state.apply(state.tr.insert(at, schema.nodes.paragraph!.createChecked(null, schema.text("tail")))).doc;
    expect(pmShape(edited)).toBe("root(ul(item(p[b],ul(item(p[n])),p[tail]),item(p[z])))");
    const saved = serializeDocument(parse, edited);
    expect(saved).toBe("- b\n  - n\n\n  tail\n- z\n");
    expect(mdShape(parseMd(saved))).toBe(pmShape(edited));
  });

  it.each([
    ["a table indented under its item", "- b\n\n     | h | i |\n     | - | - |\n     | c | d |\n", nestedList(["n"])],
    ["a fence indented under its item", "- b\n\n     ```\n     x\n     ```\n", nestedList(["n"])],
  ])("the nested item is widened past %s", (_name, source, list) => {
    saveNested(source, "b", list);
  });

  it("a column out of reach ends the nested list with an empty comment, never absorbing the code", () => {
    // Two nested items: the last one's lead stays under the first one's
    // content column (2), so its column tops out at 1 + 1 + 4 = 6, and the
    // code's first line is indented 6.
    const saved = saveNested("- b\n\n        deep\n", "b", nestedList(["m", "n"]));
    expect(saved).toBe("- b\n\n  - m\n   -    n\n\n  <!---->\n\n        deep\n");
  });

  it("indented code of more than one line follows an empty comment (micromark splits it after a closed nested list)", () => {
    // `- b\n\n  -    n\n\n      code\n      more` reads as two code blocks.
    expect(mdShape(parseMd("- b\n\n  -    n\n\n      code\n      more\n"))).toBe("root(ul(item(p[b],ul(item(p[n])),code[code],code[more])))");
    const saved = saveNested("- b\n\n      code\n      more\n", "b", nestedList(["n"]));
    expect(saved).toBe("- b\n\n  - n\n\n  <!---->\n\n      code\n      more\n");
    // The reload is the same content, read-only: never editable prose in `n`.
    expect(parseMarkdownToPm(saved, schema).blocks[0]!.editable).toBe(false);
  });

  it.each([
    "- b\n  - n\n\n  tail\n- z",
    "1. b\n   - n\n\n   tail\n2. z",
    "- b\n  - n\n\n  | h | i |\n  | - | - |\n  | c | d |\n- z",
    "- b\n\n  -    n\n\n      code\n- z",
    "- b\n  - n\n  ```\n  x\n  ```\n- z",
    "- b\n  - n\n  > q\n- z",
  ])("a source that already has the shape is written back byte for byte: %j", (source) => {
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[0]!.editable).toBe(true);
    expect(serializeBlockNode(parse.doc.child(0))).toBe(source);
  });

  it("the whole-block serializer writes the same structure (the splice's fallback)", () => {
    for (const source of ["- b\n\n      code\n", "- b\n  | h | i |\n  | - | - |\n  | c | d |\n- z\n"]) {
      const edited = nestAfter(parseMarkdownToPm(source, schema).doc, "b", nestedList(["n"]));
      expect(mdShape(parseMd(serializeBlockNode(edited.child(0))))).toBe(pmShape(edited));
    }
  });

  // The blank line is only for a line the nested list would take as lazy
  // text: its last leaf block is a paragraph. After any other last block the
  // item is written as it was, so an edit elsewhere in the list leaves it
  // byte for byte (and tight).
  const TABLE = "| h | i |\n| - | - |\n| c | d |\n";
  const indent = (bytes: string, by: number) => bytes.replace(/^(?=.)/gm, " ".repeat(by));
  const NESTED_TAILS: [string, string][] = [
    ["a fence", "    ```\n    f\n    ```\n"],
    ["a table", indent(TABLE, 4)],
    ["a marker-only line", '    <!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"hi"}}-->\n'],
    ["indented code", "\n        f\n"],
    ["a deeper list ending in a fence", "    - d\n      ```\n      f\n      ```\n"],
  ];
  const FOLLOWERS: [string, string][] = [
    ["a paragraph", "  tail\n"],
    ["a table", indent(TABLE, 2)],
  ];
  const UNEDITED = NESTED_TAILS.flatMap(([tailName, tail]) =>
    FOLLOWERS.filter(([followerName]) => !(tailName === "a table" && followerName === "a table")).map(
      ([followerName, follower]) => [`${followerName} after a nested list ending in ${tailName}`, `- b\n  - n\n${tail}${follower}- z\n`] as const
    )
  );

  it.each(UNEDITED)("an edit elsewhere in the list leaves the item byte for byte: %s", (_name, rest) => {
    // The real parser reads the block as the outer item's own, joined tight.
    const item = parseMd(rest).children[0]!;
    expect(item.type === "list" && item.children[0]!.children.length).toBe(3);
    const parse = parseMarkdownToPm(`- a\n${rest}`, schema);
    expect(parse.blocks[0]!.editable).toBe(true);
    const edited = nestAfter(parse.doc, "a", nestedList(["x"]));
    const saved = serializeDocument(parse, edited);
    expect(saved).toBe(`- a\n  - x\n${rest}`);
    expect(serializeBlockNode(edited.child(0)) + "\n").toBe(saved);
  });

  it.each([
    ["a nested paragraph", "- b\n  - n\n"],
    ["a quoted paragraph", "- b\n  - n\n    > q\n"],
    ["a deeper list's paragraph", "- b\n  - n\n    - d\n"],
  ])("a paragraph or a table joined tight is lazy text of %s (so the blank line stays)", (_name, head) => {
    for (const [, follower] of FOLLOWERS) {
      const list = parseMd(`${head}${follower}`).children[0]!;
      expect(list.type === "list" && list.children[0]!.children.length).toBe(2);
    }
  });

  it("a table's rows right under a nested list ending in a table are read as a paragraph, so they follow a blank line", () => {
    expect(mdShape(parseMd(`- b\n  - n\n${indent(TABLE, 4)}${indent(TABLE, 2)}`))).toBe("root(ul(item(p[b],ul(item(p[n],table[2])),p[| h | i |\n| - | - |\n| c | d |])))");
    const rest = `- b\n  - n\n${indent(TABLE, 4)}\n${indent(TABLE, 2)}- z\n`;
    const saved = saveNested(`- a\n${rest}`, "a", nestedList(["x"]));
    expect(saved).toBe(`- a\n  - x\n${rest}`);
  });

  // An empty nested item cannot be widened, and ends only at a blank line: a
  // fence joined tight at its content column would be that item's code.
  it("a fence indented under its item, after a nested list of one empty item, follows a blank line", () => {
    expect(mdShape(parseMd("- b\n\n  -\n    ```\n    x\n    ```\n"))).toBe("root(ul(item(p[b],ul(item(code[x])))))");
    const saved = saveNested("- b\n\n    ```\n    x\n    ```\n", "b", nestedList([""]));
    expect(saved).toBe("- b\n\n  -\n\n    ```\n    x\n    ```\n");
    expect(mdShape(parseMd(saved))).toBe("root(ul(item(p[b],ul(item()),code[x])))");
  });

  it.each([
    ["one empty item, a fence at 3", "- b\n\n     ```\n     x\n     ```\n", nestedList([""])],
    ["a last empty item, a fence at 2", "- b\n\n    ```\n    x\n    ```\n", nestedList(["m", ""])],
    ["a last empty item, a fence at 3", "- b\n\n     ```\n     x\n     ```\n", nestedList(["m", ""])],
    ["two empty items, a fence at 2", "- b\n\n    ```\n    x\n    ```\n", nestedList(["", ""])],
    ["two empty items, a fence at 3", "- b\n\n     ```\n     x\n     ```\n", nestedList(["", ""])],
    ["an ordered empty item, a fence at 3", "- b\n\n     ```\n     x\n     ```\n", nestedList([""], true)],
    ["an ordered empty item, a fence at 2", "- b\n\n    ```\n    x\n    ```\n", nestedList([""], true)],
    ["an empty item in a tight list, a fence at 2", "- b\n    ```\n    x\n    ```\n- z\n", nestedList([""])],
    ["an empty item, a table at 2", `- b\n\n${indent(TABLE, 4)}`, nestedList([""])],
    ["an empty item, a table at 3", `- b\n\n${indent(TABLE, 5)}`, nestedList(["m", ""])],
    ["an empty item in an ordered outer list", "1. b\n\n     ```\n     x\n     ```\n", nestedList([""])],
  ])("the block stays the outer item's after an empty nested item: %s", (_name, source, list) => {
    saveNested(source, "b", list);
  });

  it.each([
    ["one empty item, a fence at 2", "    ```\n    x\n    ```\n", nestedList([""]), "\n  -\n"],
    ["one empty item, a fence at 3", "     ```\n     x\n     ```\n", nestedList([""]), "\n  -\n"],
    ["a last empty item, a fence at 2", "    ```\n    x\n    ```\n", nestedList(["m", ""]), "  - m\n  -\n"],
    ["two empty items, a fence at 3", "     ```\n     x\n     ```\n", nestedList(["", ""]), "\n  -\n  -\n"],
    ["an ordered empty item, a fence at 3", "     ```\n     x\n     ```\n", nestedList([""], true), "\n  1.\n"],
  ])("an outer item that is no longer spread still writes the blank line: %s", (_name, fence, list, nested) => {
    // What a paste that rebuilds the item leaves: no spread on the item, so
    // nothing but this join puts a blank line between the two.
    const parse = parseMarkdownToPm(`- b\n\n${fence}`, schema);
    const nestedDoc = nestAfter(parse.doc, "b", list);
    const state = EditorState.create({ schema, doc: nestedDoc });
    const edited = state.apply(state.tr.setNodeMarkup(1, null, { ...nestedDoc.child(0).child(0).attrs, mdSpread: false, mdItemSpread: false })).doc;
    const saved = serializeDocument(parse, edited);
    expect(saved).toBe(`- b\n${nested}\n${fence}`);
    expect(mdShape(parseMd(saved))).toBe(pmShape(edited));
    expect(mdShape(parseMd(saved))).toMatch(/,code\[x\]\)\)\)$/);
  });

  it("a fence at the outer column after an empty nested item is written as it was (no blank line needed)", () => {
    const saved = saveNested("- b\n  ```\n  x\n  ```\n- z\n", "b", nestedList(["m", ""]));
    expect(saved).toBe("- b\n  - m\n  -\n  ```\n  x\n  ```\n- z\n");
  });
});
