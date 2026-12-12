// @vitest-environment jsdom
//
// #1459 (one-model editor U3.4): a document's leading YAML frontmatter is a
// read-only `frontmatter` atom (pm-frontmatter.ts) holding its bytes, not an
// `opaqueBlock` island. It round-trips by construction, draws nothing (as CM
// View draws it), cannot be edited, moved or created in place, and the
// document after it stays editable.

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection, Selection, TextSelection } from "@tiptap/pm/state";
import { Transform } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import {
  parseMarkdownFragment,
  parseMarkdownToPm,
  parseMarkdownToPmProgressive,
  type ParseResult,
} from "../../src/editor/pm/md-to-pm";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { pastedTextSlice } from "../../src/editor/pm/pm-paste";
import { pmPositionToSourceOffset } from "../../src/editor/pm/pm-suggest-payload";
import { pmContainingBlockAnchor, pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import { ISLAND_GUARD_BYPASS } from "../../src/editor/pm/pm-islands";

if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const schema = buildPmSchema();
const golden = (name: string): string => readFileSync(path.join(__dirname, "golden-corpus", name), "utf8");
const FRONTMATTER_MD = golden("frontmatter.md");
const FM = "---\ntitle: Test\ntags:\n  - a\n---\n";
const PARA_FIRST = `${FM}\nFirst paragraph.\n\nSecond paragraph.\n`;

async function mount(source: string, props: { readOnly?: boolean; mode?: "suggest" } = {}) {
  const ref = createRef<PmEditorHandle>();
  const utils = await act(async () => render(<PmEditor ref={ref} source={source} {...props} />));
  return { handle: ref.current!, editor: ref.current!.editor!, ...utils };
}

function posOfChild(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

function key(view: EditorView, name: string): boolean {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  return view.someProp("handleKeyDown", (handler) => handler(view, event)) === true;
}

function pasteEvent(type: "text/plain" | "text/html", data: string): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      types: [type],
      files: [],
      items: [],
      getData: (t: string) => (t === type || (type === "text/plain" && t === "Text") ? data : ""),
    },
  });
  return event;
}

/** A paste event carrying both text/html (not ProseMirror's own) and text/plain, as an editor or a browser copy does. */
function pasteBothEvent(html: string, text: string): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      types: ["text/html", "text/plain"],
      files: [],
      items: [],
      getData: (t: string) => (t === "text/html" ? html : t === "text/plain" || t === "Text" ? text : ""),
    },
  });
  return event;
}

/** Top-level node types, without empty paragraphs (which serialize to nothing). */
function blockTypes(doc: PMNode): string[] {
  const types: string[] = [];
  doc.forEach((node) => {
    if (!(node.type.name === "paragraph" && node.content.size === 0)) types.push(node.type.name);
  });
  return types;
}

/** The saved bytes reload as the document the editor showed: same frontmatter, same blocks. */
function expectReloadMatches(doc: PMNode, out: string): void {
  const reloaded = parseMarkdownToPm(out, schema).doc;
  expect(blockTypes(reloaded)).toEqual(blockTypes(doc));
  const fm = (d: PMNode): string | null => (d.firstChild?.type.name === "frontmatter" ? (d.firstChild.attrs["rawText"] as string) : null);
  expect(fm(reloaded)).toBe(fm(doc));
}

function frontmatterCount(doc: PMNode): number {
  let n = 0;
  doc.descendants((node) => {
    if (node.type.name === "frontmatter") n++;
  });
  return n;
}

/** The parse's first child is the frontmatter atom holding `fm`, and the two projections agree. */
function expectAtom(parse: ParseResult, fm: string): void {
  expect(parse.doc.child(0).type.name).toBe("frontmatter");
  expect(parse.doc.child(0).attrs["rawText"]).toBe(fm);
  expect(parse.blocks[0]).toMatchObject({ kind: "Frontmatter", editable: true, from: 0, to: fm.length });
  expect(buildPmWithSpans(parse.source, schema).doc.eq(parse.doc)).toBe(true);
}

/** Insert "X" at the first text position of top-level block `index` and serialize. */
function editBlock(parse: ParseResult, index: number): string {
  const start = posOfChild(parse.doc, index);
  let at: number | null = null;
  parse.doc.nodesBetween(start, start + parse.doc.child(index).nodeSize, (node, pos) => {
    if (at === null && node.isText) at = pos + 1;
    return at === null;
  });
  expect(at).not.toBeNull();
  return serializeDocument(parse, new Transform(parse.doc).insert(at!, schema.text("X")).doc);
}

/** An edit to block `index` changes only that block's bytes. */
function expectOnlyBlockChanged(source: string, index: number): void {
  const parse = parseMarkdownToPm(source, schema);
  const out = editBlock(parse, index);
  const block = parse.blocks[index]!;
  expect(out).not.toBe(source);
  expect(out.slice(0, block.from)).toBe(source.slice(0, block.from));
  const tail = source.length - block.to;
  expect(out.slice(out.length - tail)).toBe(source.slice(block.to));
  expect(out.slice(block.from, out.length - tail).replace("X", "")).toBe(source.slice(block.from, block.to));
}

describe("frontmatter atom: projection", () => {
  it("golden-corpus/frontmatter.md projects the atom and round-trips byte for byte", async () => {
    const parse = parseMarkdownToPm(FRONTMATTER_MD, schema);
    const end = FRONTMATTER_MD.indexOf("---\n", 4) + 4;
    expectAtom(parse, FRONTMATTER_MD.slice(0, end));
    expect(serializeBlockNode(parse.doc.child(0))).toBe(FRONTMATTER_MD.slice(0, end));
    expect(serializeDocument(parse, parse.doc)).toBe(FRONTMATTER_MD);
    // A deep copy (fresh identity, so the block is dirty) still writes its bytes.
    expect(serializeBlockNode(schema.nodeFromJSON(parse.doc.child(0).toJSON()))).toBe(FRONTMATTER_MD.slice(0, end));
    const { handle } = await mount(FRONTMATTER_MD);
    expect(handle.serialize()).toBe(FRONTMATTER_MD);
  });

  it.each([
    ["CRLF", "---\r\na: b\r\n---\r\n\r\n# Heading\n", "---\r\na: b\r\n---\r\n", 1],
    ["the `...` closer", "---\na: b\n...\n\nPara text\n", "---\na: b\n...\n", 1],
    ["the `...` closer, no blank line after", "---\na: b\n...\nPara text\n", "---\na: b\n...\n", 1],
    ["an empty body", "---\n\n---\n\nPara text\n", "---\n\n---\n", 1],
    ["a block directly after it", "---\na: b\n---\n# Heading\n", "---\na: b\n---\n", 1],
    ["trailing spaces on the closer", "---\na: b\n---  \n\nPara text\n", "---\na: b\n---  \n", 1],
  ])("%s: the atom, a no-op save is identical, an edit after it changes only that block", (_name, source, fm, after) => {
    const parse = parseMarkdownToPm(source, schema);
    expectAtom(parse, fm);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
    expect(parse.blocks[after]!.editable).toBe(true);
    expectOnlyBlockChanged(source, after);
  });

  it.each([
    ["with a trailing newline", "---\na: b\n---\n"],
    ["without a trailing newline", "---\na: b\n---"],
    ["CRLF, without a trailing newline", "---\r\na: b\r\n---"],
  ])("a document that is only frontmatter, %s, round-trips and mounts", async (_name, source) => {
    const parse = parseMarkdownToPm(source, schema);
    expectAtom(parse, source);
    expect(parse.doc.childCount).toBe(1);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
    const { handle } = await mount(source);
    expect(handle.serialize()).toBe(source);
  });

  it("`---\\n---` is not frontmatter (FRONTMATTER_RE needs a line between): two rules, unchanged", () => {
    const source = "---\n---\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks.map((b) => [b.kind, parse.doc.child(parse.blocks.indexOf(b)).type.name])).toEqual([
      ["HorizontalRule", "thematicBreak"],
      ["HorizontalRule", "thematicBreak"],
    ]);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  });

  it("a leading BOM is never frontmatter (computeBlocks anchors it at `---`): projected as on main, byte for byte", () => {
    // golden-corpus/leading-bom.md: the BOM glues to the heading line, which
    // Lezer reads as a paragraph: an island, as before #1459.
    const bomFile = golden("leading-bom.md");
    const p1 = parseMarkdownToPm(bomFile, schema);
    expect(p1.blocks.map((b) => [b.kind, b.editable])).toEqual([
      ["Paragraph", false],
      ["Paragraph", true],
      ["Paragraph", true],
      ["BulletList", true],
    ]);
    expect(serializeDocument(p1, p1.doc)).toBe(bomFile);
    expect(buildPmWithSpans(bomFile, schema).doc.eq(p1.doc)).toBe(true);

    const bomFm = "﻿---\na: b\n---\n\n# Heading\n";
    const p2 = parseMarkdownToPm(bomFm, schema);
    expect(frontmatterCount(p2.doc)).toBe(0);
    expect(p2.blocks.map((b) => [b.kind, b.editable])).toEqual([
      ["SetextHeading2", false],
      ["ATXHeading1", true],
    ]);
    expect(serializeDocument(p2, p2.doc)).toBe(bomFm);
    expect(buildPmWithSpans(bomFm, schema).doc.eq(p2.doc)).toBe(true);
    expectOnlyBlockChanged(bomFm, 1);
  });

  it("a progressive parse projects the frontmatter eagerly: it is always block 0", () => {
    const source = `${FM}\n${"Paragraph of text.\n\n".repeat(50)}`;
    const progressive = parseMarkdownToPmProgressive(source, schema, { eagerChars: 0 });
    expect(progressive.doc.child(0).type.name).toBe("frontmatter");
    expect(progressive.blocks[0]!.pending).toBeUndefined();
    expect(progressive.doc.child(1).type.name).toBe("pendingBlock");
    expect(serializeDocument(progressive, progressive.doc)).toBe(source);
  });

  it("a pasted fragment's leading `---…---` is not frontmatter: it is what it reads as without the split", () => {
    const text = "---\na: b\n---\n\n# Pasted\n";
    const fragment = parseMarkdownFragment(text, schema);
    const types: string[] = [];
    fragment.forEach((node) => types.push(node.type.name));
    expect(types).toEqual(["thematicBreak", "heading", "heading"]);
    // Mid-document (the start of the second block) it never is.
    const twoParas = schema.nodes.doc!.createChecked(null, [
      schema.nodes.paragraph!.create(null, schema.text("One.")),
      schema.nodes.paragraph!.create(null, schema.text("Two.")),
    ]);
    const mid = pastedTextSlice(text, twoParas.resolve(twoParas.child(0).nodeSize + 1), false, schema, { frontmatterAtStart: true });
    expect(frontmatterCount(schema.nodes.doc!.createChecked(null, mid.content))).toBe(0);
    // At the very start of a document without frontmatter it is, only when
    // the caller allows it (Suggesting mode does not).
    const empty = schema.nodes.doc!.createChecked(null, [schema.nodes.paragraph!.create()]);
    expect(frontmatterCount(schema.nodes.doc!.createChecked(null, pastedTextSlice(text, empty.resolve(1), false, schema).content))).toBe(0);
    const atStart = pastedTextSlice(text, empty.resolve(1), false, schema, { frontmatterAtStart: true });
    expect(atStart.content.firstChild!.type.name).toBe("frontmatter");
    expect(atStart.content.firstChild!.attrs["rawText"]).toBe("---\na: b\n---\n");
    expect(atStart.content.childCount).toBe(2);
    // A document that already has frontmatter: the paste's YAML is not.
    const withFm = parseMarkdownToPm(PARA_FIRST, schema).doc;
    const afterAtom = pastedTextSlice(text, withFm.resolve(posOfChild(withFm, 1) + 1), false, schema, { frontmatterAtStart: true });
    expect(frontmatterCount(schema.nodes.doc!.createChecked(null, afterAtom.content))).toBe(0);
  });

  it("no position touching the atom maps to the source: anchors and suggestions are refused as for an island", () => {
    const parse = parseMarkdownToPm(PARA_FIRST, schema);
    const doc = parse.doc;
    const afterFm = posOfChild(doc, 1);
    expect(pmPositionToSourceOffset(doc, 0, parse)).toBeNull();
    expect(pmContainingBlockAnchor(doc, 0, parse)).toBeNull();
    const result = pmSelectionToAnchor(doc, 0, afterFm + 4, parse);
    expect(result.ok).toBe(false);
    // Inside the first paragraph, anchoring works as before.
    const inside = pmSelectionToAnchor(doc, afterFm + 1, afterFm + 6, parse);
    expect(inside).toEqual({ ok: true, hint: { quote: "First", spliceByteOffset: PARA_FIRST.indexOf("First") } });
  });
});

describe("frontmatter atom: the live editor", () => {
  it.each([
    ["edit", {}],
    ["read-only", { readOnly: true }],
    ["suggest", { mode: "suggest" as const }],
  ])("%s mode: drawn as nothing, with no island chrome", async (_mode, props) => {
    const { container, editor } = await mount(FRONTMATTER_MD, props);
    expect(editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(container.querySelector(".pm-island")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
    const el = container.querySelector("[data-frontmatter]") as HTMLElement;
    expect(el).not.toBeNull();
    expect(el.style.display).toBe("none");
    expect(el.getAttribute("aria-hidden")).toBe("true");
    expect(el.getAttribute("contenteditable")).toBe("false");
    expect(el.textContent).toBe("");
    expect(el.childElementCount).toBe(0);
    expect(container.textContent).not.toContain("title:");
  });

  it("takes no caret stop: the first position is in the first real block, and nothing above it is selectable", async () => {
    const { editor } = await mount(PARA_FIRST);
    const doc = editor.state.doc;
    const start = Selection.atStart(doc);
    expect(start).toBeInstanceOf(TextSelection);
    expect(start.$from.parent.textContent).toBe("First paragraph.");
    const firstBlock = posOfChild(doc, 1);
    expect(Selection.findFrom(doc.resolve(firstBlock), -1)).toBeNull();
    expect(Selection.findFrom(doc.resolve(firstBlock), -1, false)).toBeNull();
    // ArrowUp / ArrowLeft at the start of the first block never land a
    // selection on the atom.
    for (const name of ["ArrowUp", "ArrowLeft"]) {
      act(() => {
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, firstBlock + 1)));
      });
      act(() => {
        key(editor.view, name);
      });
      expect(editor.state.selection).not.toBeInstanceOf(NodeSelection);
      expect(editor.state.selection.from).toBe(firstBlock + 1);
    }
    expect(schema.nodes.frontmatter!.spec.selectable).toBe(false);
    expect(schema.nodes.frontmatter!.spec.draggable).toBe(false);
  });

  it.each([
    ["a paragraph", PARA_FIRST],
    ["a heading", FRONTMATTER_MD],
  ])("Backspace at the start of the first block (%s) neither deletes nor merges the atom", async (_name, source) => {
    const { editor, handle } = await mount(source);
    const first = posOfChild(editor.state.doc, 1);
    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, first + 1)));
    });
    act(() => {
      key(editor.view, "Backspace");
    });
    expect(editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    expect(handle.serialize()).toBe(source);
    // The caret stays at the start of the first block.
    expect(editor.state.selection.from).toBe(first + 1);
    act(() => {
      editor.commands.joinBackward();
    });
    expect(handle.serialize()).toBe(source);
  });

  it("Select-All + Delete, type-over and cut keep the atom, first and unchanged", async () => {
    const fmEnd = FRONTMATTER_MD.indexOf("---\n", 4) + 4;
    const fm = FRONTMATTER_MD.slice(0, fmEnd);

    const a = await mount(FRONTMATTER_MD);
    act(() => {
      a.editor.commands.selectAll();
      a.editor.commands.deleteSelection();
    });
    expect(a.editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(frontmatterCount(a.editor.state.doc)).toBe(1);
    expect(a.handle.serialize()!.startsWith(fm)).toBe(true);
    expect(a.handle.serialize()).not.toContain("Runbook\n\nThis");
    cleanup();

    const b = await mount(FRONTMATTER_MD);
    act(() => {
      b.editor.commands.selectAll();
    });
    act(() => {
      b.editor.view.dispatch(b.editor.state.tr.insertText("typed"));
    });
    expect(b.editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(b.handle.serialize()).toBe(`${fm}\ntyped\n`);
    cleanup();

    const c = await mount(FRONTMATTER_MD);
    act(() => {
      c.editor.commands.selectAll();
    });
    const clipboard = new Map<string, string>();
    const cut = new Event("cut", { bubbles: true, cancelable: true });
    Object.defineProperty(cut, "clipboardData", {
      value: { clearData: () => clipboard.clear(), setData: (t: string, v: string) => clipboard.set(t, v), getData: (t: string) => clipboard.get(t) ?? "" },
    });
    act(() => {
      c.editor.view.dom.dispatchEvent(cut);
    });
    expect(c.editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(c.handle.serialize()!.startsWith(fm)).toBe(true);
    // A copy of the atom carries none of its bytes.
    expect(clipboard.get("text/plain") ?? "").not.toContain("title:");
    expect(clipboard.get("text/html") ?? "").not.toContain("title:");
    // Pasting that HTML back creates no second frontmatter.
    act(() => {
      c.editor.view.dom.dispatchEvent(pasteEvent("text/html", clipboard.get("text/html") ?? ""));
    });
    expect(frontmatterCount(c.editor.state.doc)).toBe(1);
    expect(c.editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(c.handle.serialize()!.startsWith(fm)).toBe(true);
  });

  it("paste-over and a pasted `---…---` never replace, move or add frontmatter", async () => {
    const { editor, handle } = await mount(PARA_FIRST);
    act(() => {
      editor.commands.selectAll();
    });
    act(() => {
      editor.view.dom.dispatchEvent(pasteEvent("text/plain", "---\nx: y\n---\n\n# Pasted\n"));
    });
    expect(editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(editor.state.doc.child(0).attrs["rawText"]).toBe(FM);
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    const out = handle.serialize()!;
    expect(out.startsWith(FM)).toBe(true);
    expect(out).toContain("# Pasted");
    // The pasted lines are a rule and a setext heading, in the file and on reload.
    const reloaded = parseMarkdownToPm(out, schema);
    expect(frontmatterCount(reloaded.doc)).toBe(1);
    expect(reloaded.doc.child(0).attrs["rawText"]).toBe(FM);
    expect(reloaded.doc.child(1).type.name).toBe("thematicBreak");
  });

  it("a transaction that moves, changes or adds a frontmatter node is undone; a re-projection is adopted", async () => {
    const { editor, handle } = await mount(PARA_FIRST);
    const fmNode = editor.state.doc.child(0);
    // Moved (what a drop would do).
    act(() => {
      const tr = editor.state.tr.delete(0, fmNode.nodeSize);
      tr.insert(tr.doc.content.size, fmNode);
      editor.view.dispatch(tr);
    });
    expect(editor.state.doc.child(0).eq(fmNode)).toBe(true);
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    expect(handle.serialize()).toBe(PARA_FIRST);
    // Changed in place.
    act(() => {
      editor.view.dispatch(editor.state.tr.setNodeMarkup(0, undefined, { rawText: "---\nhacked: 1\n---\n" }));
    });
    expect(handle.serialize()).toBe(PARA_FIRST);
    // A second one inserted after the first block.
    act(() => {
      editor.view.dispatch(editor.state.tr.insert(posOfChild(editor.state.doc, 2), schema.nodes.frontmatter!.create({ rawText: "---\nz: 1\n---\n" })));
    });
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    expect(handle.serialize()).toBe(PARA_FIRST);
    // A re-projection (ISLAND_GUARD_BYPASS) is not reverted.
    const next = PARA_FIRST.replace("title: Test", "title: Changed");
    const parse = parseMarkdownToPm(next, editor.schema);
    act(() => {
      const tr = editor.state.tr.replaceWith(0, editor.state.doc.content.size, parse.doc.content);
      tr.setMeta(ISLAND_GUARD_BYPASS, true);
      editor.view.dispatch(tr);
    });
    expect(editor.state.doc.child(0).attrs["rawText"]).toBe(FM.replace("title: Test", "title: Changed"));
  });

  it("a frontmatter edited in code view is adopted on re-projection, not reverted", async () => {
    const ref = createRef<PmEditorHandle>();
    await act(async () => render(<PmEditor ref={ref} source={PARA_FIRST} />));
    const next = PARA_FIRST.replace("title: Test", "title: Changed");
    await act(async () => {
      ref.current!.adopt(next);
    });
    expect(ref.current!.editor!.state.doc.child(0).attrs["rawText"]).toBe(FM.replace("title: Test", "title: Changed"));
    expect(ref.current!.serialize()).toBe(next);
  });

  it.each([
    ["Backspace at the start of the first block", "backspace"],
    ["Select-All + Delete", "selectAllDelete"],
  ])("Suggest mode: %s leaves the atom first, once and unchanged", async (_name, gesture) => {
    const { editor, handle } = await mount(PARA_FIRST, { mode: "suggest" });
    if (gesture === "backspace") {
      act(() => {
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, posOfChild(editor.state.doc, 1) + 1)));
      });
      act(() => {
        key(editor.view, "Backspace");
      });
    } else {
      act(() => {
        editor.commands.selectAll();
      });
      act(() => {
        key(editor.view, "Backspace");
      });
    }
    expect(editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(editor.state.doc.child(0).attrs["rawText"]).toBe(FM);
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    expect(handle.serialize()!.startsWith(FM)).toBe(true);
  });

  it("undo after a repaired edit lands on a state the editor held: the source, one frontmatter", async () => {
    const { editor, handle } = await mount(PARA_FIRST);
    act(() => {
      editor.commands.selectAll();
      editor.commands.deleteSelection();
    });
    expect(handle.serialize()).not.toBe(PARA_FIRST);
    act(() => {
      editor.commands.undo();
    });
    expect(handle.serialize()).toBe(PARA_FIRST);
    expect(frontmatterCount(editor.state.doc)).toBe(1);

    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, posOfChild(editor.state.doc, 1) + 1)));
    });
    act(() => {
      key(editor.view, "Backspace");
    });
    act(() => {
      editor.commands.undo();
    });
    expect(handle.serialize()).toBe(PARA_FIRST);
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    expect(editor.state.doc.child(0).type.name).toBe("frontmatter");
  });

  it("a delete across an editable table (the table guard's own repair) keeps the atom", async () => {
    const source = `${FM}\nIntro.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter.\n`;
    const { editor, handle } = await mount(source);
    expect(editor.state.doc.child(2).type.name).toBe("table");
    act(() => {
      editor.commands.selectAll();
      editor.commands.deleteSelection();
    });
    expect(editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    expect(handle.serialize()!.startsWith(FM)).toBe(true);
  });

  it("the document after it stays editable: typing in the first block changes only that block", async () => {
    const { editor, handle } = await mount(FRONTMATTER_MD);
    const first = posOfChild(editor.state.doc, 1);
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("New ", first + 1));
    });
    expect(handle.serialize()).toBe(FRONTMATTER_MD.replace("# Storage Service Runbook", "# New Storage Service Runbook"));
  });
});

describe("frontmatter atom: a paste that lands at the start of a document without one", () => {
  const YAML = "---\nx: y\n---\n";
  const PASTED = `${YAML}\n# Pasted\n`;

  function caretAt(editor: PmEditorHandle["editor"], pos: number): void {
    act(() => {
      editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, pos)));
    });
  }

  function paste(editor: PmEditorHandle["editor"], event: Event): void {
    act(() => {
      editor!.view.dom.dispatchEvent(event);
    });
  }

  it.each([
    ["a nested map", "---\ntitle: Plan\nauthor:\n  name: Ann\n  email: ann@example.com\n---\n\n# Heading\n\nBody.\n"],
    ["a simple scalar", "---\ntitle: Plan\n---\n\n# Heading\n\nBody.\n"],
  ])("a whole file (%s) pasted into an empty document: its frontmatter is the atom, saved byte for byte", async (_n, pasted) => {
    const { editor, handle } = await mount("");
    paste(editor, pasteEvent("text/plain", pasted));
    const fm = pasted.slice(0, pasted.indexOf("\n---\n") + 5);
    expect(editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(editor.state.doc.child(0).attrs["rawText"]).toBe(fm);
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    const out = handle.serialize()!;
    expect(out.startsWith(fm)).toBe(true);
    expect(out.trimEnd()).toBe(pasted.trimEnd());
    expectReloadMatches(editor.state.doc, out);
  });

  it("at the start of the first paragraph: the atom goes first, the save reloads as shown, undo removes it, and typing stays after it", async () => {
    const source = "Hello world.\n\nSecond.\n";
    const { editor, handle } = await mount(source);
    caretAt(editor, 1);
    paste(editor, pasteEvent("text/plain", PASTED));
    expect(editor.state.doc.child(0).type.name).toBe("frontmatter");
    expect(editor.state.doc.child(0).attrs["rawText"]).toBe(YAML);
    const out = handle.serialize()!;
    expect(out).toBe(`${YAML}\n# Pasted\n\nHello world.\n\nSecond.\n`);
    expectReloadMatches(editor.state.doc, out);

    // Typing at the first caret stop, and Backspace there, stay after it.
    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(Selection.atStart(editor.state.doc)));
    });
    act(() => {
      key(editor.view, "Backspace");
    });
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("New "));
    });
    expect(editor.state.doc.child(0).attrs["rawText"]).toBe(YAML);
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    expect(handle.serialize()).toBe(`${YAML}\n# New Pasted\n\nHello world.\n\nSecond.\n`);

    // Undo the typing, then the paste: the atom goes with it.
    act(() => {
      editor.commands.undo();
    });
    act(() => {
      editor.commands.undo();
    });
    expect(frontmatterCount(editor.state.doc)).toBe(0);
    expect(handle.serialize()).toBe(source);
  });

  it("YAML alone, pasted at the start: the atom and the document after it", async () => {
    const source = "Hello world.\n\nSecond.\n";
    const { editor, handle } = await mount(source);
    caretAt(editor, 1);
    paste(editor, pasteEvent("text/plain", YAML));
    const out = handle.serialize()!;
    expect(out).toBe(`${YAML}\n${source}`);
    expectReloadMatches(editor.state.doc, out);
  });

  it("a document whose first block is a heading: the pasted blocks go in front of it whole", async () => {
    const source = "# Title\n\nHello.\n";
    const { editor, handle } = await mount(source);
    caretAt(editor, 1);
    paste(editor, pasteEvent("text/plain", PASTED));
    const out = handle.serialize()!;
    expect(out).toBe(`${YAML}\n# Pasted\n\n# Title\n\nHello.\n`);
    expectReloadMatches(editor.state.doc, out);
  });

  it.each([
    ["Select-All", (editor: NonNullable<PmEditorHandle["editor"]>) => editor.commands.selectAll()],
    ["a text selection from the first position", (editor: NonNullable<PmEditorHandle["editor"]>) =>
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 7)))],
  ])("a paste replacing %s makes the frontmatter and reloads as shown", async (_n, select) => {
    const source = "Hello world.\n\nSecond.\n";
    const { editor, handle } = await mount(source);
    act(() => {
      select(editor);
    });
    paste(editor, pasteEvent("text/plain", PASTED));
    expect(editor.state.doc.child(0).attrs["rawText"]).toBe(YAML);
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    const out = handle.serialize()!;
    expect(out.startsWith(`${YAML}\n# Pasted\n`)).toBe(true);
    expect(out).not.toContain("\n\n\n");
    expect(out.includes("Hello")).toBe(false);
    expectReloadMatches(editor.state.doc, out);
  });

  it("Select-All over a leading island: the island guard restores the island, and the pasted frontmatter still goes first", async () => {
    const { editor, handle } = await mount("<div>\nx\n</div>\n\nPara.\n");
    expect(editor.state.doc.child(0).type.name).toBe("opaqueBlock");
    act(() => {
      editor.commands.selectAll();
    });
    paste(editor, pasteEvent("text/plain", PASTED));
    expect(editor.state.doc.child(0).attrs["rawText"]).toBe(YAML);
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    expect(editor.state.doc.child(1).type.name).toBe("opaqueBlock");
    const out = handle.serialize()!;
    expect(out.startsWith(`${YAML}\n<div>\nx\n</div>\n`)).toBe(true);
    expect(out).toContain("# Pasted");
    expectReloadMatches(editor.state.doc, out);
  });

  it("anywhere but the start, and in a document that already has frontmatter, the YAML is what it reads as without the split", async () => {
    const mid = await mount("Hello world.\n\nSecond.\n");
    caretAt(mid.editor, posOfChild(mid.editor.state.doc, 1) + 1);
    paste(mid.editor, pasteEvent("text/plain", PASTED));
    expect(frontmatterCount(mid.editor.state.doc)).toBe(0);
    expect(mid.editor.state.doc.child(1).type.name).toBe("thematicBreak");
    expectReloadMatches(mid.editor.state.doc, mid.handle.serialize()!);
    cleanup();

    const { editor, handle } = await mount(PARA_FIRST);
    caretAt(editor, posOfChild(editor.state.doc, 1) + 1);
    paste(editor, pasteEvent("text/plain", PASTED));
    expect(editor.state.doc.child(0).attrs["rawText"]).toBe(FM);
    expect(frontmatterCount(editor.state.doc)).toBe(1);
    expect(editor.state.doc.child(1).type.name).toBe("thematicBreak");
    const out = handle.serialize()!;
    expect(out.startsWith(`${FM}\n---\n\nx: y\n`)).toBe(true);
    expectReloadMatches(editor.state.doc, out);
  });

  it("a text/html clipboard whose text/plain starts with frontmatter pastes as the text does; ProseMirror's own HTML does not", async () => {
    const source = "Hello world.\n";
    const { editor, handle } = await mount(source);
    caretAt(editor, 1);
    paste(editor, pasteBothEvent("<pre>---\nx: y\n---</pre><h1>Pasted</h1>", PASTED));
    expect(editor.state.doc.child(0).attrs["rawText"]).toBe(YAML);
    const out = handle.serialize()!;
    expect(out).toBe(`${YAML}\n# Pasted\n\nHello world.\n`);
    expectReloadMatches(editor.state.doc, out);
    cleanup();

    const own = await mount(source);
    caretAt(own.editor, 1);
    paste(own.editor, pasteBothEvent('<p data-pm-slice="1 1 []">x: y</p>', PASTED));
    expect(frontmatterCount(own.editor.state.doc)).toBe(0);
  });

  it("a text drop never makes frontmatter: the clipboard text parser (which a drop also runs) never splits it", async () => {
    const { editor } = await mount("Hello world.\n");
    const view = editor.view;
    const slice = view.someProp("clipboardTextParser", (parse) => parse(PASTED, view.state.doc.resolve(1), false, view));
    expect(slice).toBeDefined();
    expect(frontmatterCount(editor.schema.nodes.doc!.createChecked(null, slice!.content))).toBe(0);
    expect(slice!.content.firstChild!.type.name).toBe("thematicBreak");
  });

  it("at the start of a leading code block the YAML is code text, from a text or an HTML clipboard", async () => {
    for (const event of [() => pasteEvent("text/plain", PASTED), () => pasteBothEvent("<pre>x</pre>", PASTED)]) {
      const { editor } = await mount("```\ncode\n```\n\nPara.\n");
      expect(editor.state.doc.child(0).type.name).toBe("codeBlock");
      caretAt(editor, 1);
      paste(editor, event());
      expect(frontmatterCount(editor.state.doc)).toBe(0);
      expect(editor.state.doc.child(0).type.name).toBe("codeBlock");
      expect(editor.state.doc.child(0).textContent).toContain("x: y");
      cleanup();
    }
  });

  it("Suggesting mode never makes frontmatter: the pasted text arrives as a suggestion", async () => {
    const { editor } = await mount("Hello world.\n", { mode: "suggest" });
    caretAt(editor, 1);
    paste(editor, pasteEvent("text/plain", PASTED));
    expect(frontmatterCount(editor.state.doc)).toBe(0);
    expect(editor.state.doc.textContent).toContain("x: y");
  });

  it("a leading `---` rule that a later `---` line would turn into frontmatter is saved as `***`", async () => {
    // Rule, paragraph, rule pasted as HTML into an empty document: the bytes
    // `---\n\nx: y\n\n---` would reload as a hidden frontmatter atom.
    const { editor, handle } = await mount("");
    paste(editor, pasteEvent("text/html", "<hr><p>x: y</p><hr><h1>Pasted</h1>"));
    const out = handle.serialize()!;
    expect(out.startsWith("***\n\nx: y\n\n---\n")).toBe(true);
    expectReloadMatches(editor.state.doc, out);
    // The same through an edit: a document opening with a rule gains a
    // closing `---` line.
    const parse = parseMarkdownToPm("---\n\nx: y\n", schema);
    expect(blockTypes(parse.doc)).toEqual(["thematicBreak", "paragraph"]);
    const edited = new Transform(parse.doc).insert(parse.doc.content.size, schema.nodes.thematicBreak!.create()).doc;
    const saved = serializeDocument(parse, edited);
    expect(saved).toBe("***\n\nx: y\n\n---\n");
    expectReloadMatches(edited, saved);
  });
});
