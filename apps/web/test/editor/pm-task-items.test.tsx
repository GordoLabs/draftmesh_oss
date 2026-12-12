// @vitest-environment jsdom
//
// #1457 (one-model editor U3.2, unit B): GFM task items on the live PM
// surface (pm-task-items.ts) and the splice's checkbox path (pm-splice.ts).
// Drives the real PmEditor in Edit, read-only and Suggest, and asserts on the
// SERIALIZED markdown, the bytes a save writes: a click on a box rewrites only
// its `[ ]` / `[x]`, Enter in a task item makes a new unticked one, Tab /
// Shift-Tab reset a moved item's lead, and a text edit keeps the box bytes.

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { List } from "mdast";
import { EditorState, TextSelection } from "@tiptap/pm/state";

import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { type SpliceOutcome, spliceSerializeBlock } from "../../src/editor/pm/pm-splice";
import { toggledTaskAttrs } from "../../src/editor/pm/pm-task-items";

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

const schema = buildPmSchema();

beforeAll(() => {
  // md-to-pm.ts warns once per degraded block in DEV.
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
});
afterEach(cleanup);

async function mount(source: string, props: { readOnly?: boolean; mode?: "suggest" } = {}): Promise<PmEditorHandle> {
  const ref = createRef<PmEditorHandle>();
  await act(async () => render(<PmEditor ref={ref} source={source} {...props} />));
  return ref.current!;
}

/** Every listItem in `doc`, with its position, in document order. */
function items(doc: PMNode): Array<{ node: PMNode; pos: number }> {
  const out: Array<{ node: PMNode; pos: number }> = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "listItem") out.push({ node, pos });
    return true;
  });
  return out;
}

/** The end of the text of the first textblock in the item at `itemPos`. */
function endOfItemText(doc: PMNode, itemPos: number): number {
  const item = doc.nodeAt(itemPos)!;
  return itemPos + 1 + item.firstChild!.nodeSize - 1;
}

function boxes(handle: PmEditorHandle): HTMLInputElement[] {
  return Array.from(handle.editor!.view.dom.querySelectorAll<HTMLInputElement>("input.dm-task-checkbox"));
}

function key(handle: PmEditorHandle, keyName: string, shiftKey = false): void {
  act(() => {
    fireEvent.keyDown(handle.editor!.view.dom, { key: keyName, shiftKey });
  });
}

function caret(handle: PmEditorHandle, pos: number): void {
  act(() => {
    const { view } = handle.editor!;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  });
}

// A multi-block document: the list is arm 1, and every other block carries
// bytes a whole-document rewrite would change (an entity, a `*` bullet list
// after it, a setext heading).
const DOC = "Tasks\n=====\n\n  -  [ ] open item\n     more\n  -  [X] done item\n\nSee &amp; *this*.\n\n* other\n";

describe("#1457: the checkbox on the Edit surface", () => {
  it("renders a real checkbox for each task item and none for a plain item", async () => {
    const handle = await mount("- [ ] a\n- [x] b\n\n- plain\n");
    const inputs = boxes(handle);
    expect(inputs).toHaveLength(2);
    expect(inputs.map((i) => i.checked)).toEqual([false, true]);
    expect(inputs.every((i) => !i.disabled)).toBe(true);
    const lis = Array.from(handle.editor!.view.dom.querySelectorAll("li"));
    expect(lis.map((li) => li.getAttribute("data-checked"))).toEqual(["false", "true", null]);
    expect(lis[2]!.querySelector("input")).toBeNull();
    // No edit: the save is the source, byte for byte.
    expect(handle.serialize()).toBe("- [ ] a\n- [x] b\n\n- plain\n");
  });

  it("a click ticks an item: `checked` and `mdCheckbox` in one transaction, and only `[ ]` changes in the file", async () => {
    const handle = await mount(DOC);
    const transactions: number[] = [];
    handle.editor!.on("transaction", ({ transaction }) => {
      if (transaction.docChanged) transactions.push(transaction.steps.length);
    });
    act(() => {
      boxes(handle)[0]!.click();
    });
    expect(transactions).toEqual([1]);
    const first = items(handle.editor!.state.doc)[0]!.node;
    expect(first.attrs["checked"]).toBe(true);
    expect(first.attrs["mdCheckbox"]).toBe("[x]");
    expect(boxes(handle)[0]!.checked).toBe(true);
    expect(handle.serialize()).toBe(DOC.replace("[ ] open", "[x] open"));
  });

  it("unticking an `[X]` item writes `[ ]`, and ticking it back writes `[x]`", async () => {
    const handle = await mount(DOC);
    act(() => {
      boxes(handle)[1]!.click();
    });
    expect(handle.serialize()).toBe(DOC.replace("[X] done", "[ ] done"));
    act(() => {
      boxes(handle)[1]!.click();
    });
    expect(handle.serialize()).toBe(DOC.replace("[X] done", "[x] done"));
  });

  it("is disabled, and a click changes nothing, when the editor is read-only", async () => {
    const handle = await mount(DOC, { readOnly: true });
    expect(boxes(handle).every((i) => i.disabled)).toBe(true);
    // A forced change event (a disabled box fires none in a browser) is refused at click time.
    act(() => {
      const input = boxes(handle)[0]!;
      input.checked = true;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(items(handle.editor!.state.doc)[0]!.node.attrs["checked"]).toBe(false);
    expect(boxes(handle)[0]!.checked).toBe(false);
    expect(handle.serialize()).toBe(DOC);
  });

  it("follows setEditable: disabled when locked after mount, enabled again after", async () => {
    const handle = await mount(DOC);
    act(() => {
      handle.editor!.setEditable(false);
    });
    expect(boxes(handle).every((i) => i.disabled)).toBe(true);
    act(() => {
      const input = boxes(handle)[0]!;
      input.checked = true;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(handle.serialize()).toBe(DOC);
    act(() => {
      handle.editor!.setEditable(true);
    });
    expect(boxes(handle).every((i) => !i.disabled)).toBe(true);
    act(() => {
      boxes(handle)[0]!.click();
    });
    expect(handle.serialize()).toBe(DOC.replace("[ ] open", "[x] open"));
  });

  it("is disabled, and a click changes nothing, under Suggest capture", async () => {
    const handle = await mount(DOC, { mode: "suggest" });
    expect(boxes(handle)).toHaveLength(2);
    expect(boxes(handle).every((i) => i.disabled)).toBe(true);
    act(() => {
      const input = boxes(handle)[0]!;
      input.checked = true;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(items(handle.editor!.state.doc)[0]!.node.attrs["checked"]).toBe(false);
    expect(handle.serialize()).toBe(DOC);
  });
});

describe("#1457: Enter in a task item", () => {
  it("at the end of an item makes a new unchecked task item that keeps the lead and gap", async () => {
    const source = "  -  [x] done item\n\nAfter.\n";
    const handle = await mount(source);
    const editor = handle.editor!;
    const first = items(editor.state.doc)[0]!;
    caret(handle, endOfItemText(editor.state.doc, first.pos));
    key(handle, "Enter");
    const after = items(editor.state.doc);
    expect(after).toHaveLength(2);
    expect(after[0]!.node.attrs["checked"]).toBe(true);
    const fresh = after[1]!.node;
    expect(fresh.attrs["checked"]).toBe(false);
    expect(fresh.attrs["mdCheckbox"]).toBe("[ ]");
    expect(fresh.attrs["mdCheckboxGap"]).toBe(" ");
    expect(fresh.attrs["mdLead"]).toBe("  ");
    expect(fresh.attrs["mdGap"]).toBe("  ");
    expect(fresh.attrs["mdOrdinal"]).toBe(null);
    // The override is not stamped on the paragraph.
    expect(Object.keys(fresh.firstChild!.attrs)).not.toContain("checked");
    // Saved while still empty, the new item is a bare marker: GFM has no
    // form for an empty task item (`- [ ]` alone reloads as a plain item
    // reading "[ ]"), so it reloads as an empty plain item. Its content
    // column is one past the marker, so the lead keeps it at the source's
    // last column (the tail floor).
    const emptySaved = handle.serialize()!;
    expect(emptySaved).toBe("  -  [x] done item\n   -\n\nAfter.\n");
    const emptyList = parseBlockMdast(emptySaved).children[0] as List;
    expect(emptyList.children.map((item) => [item.checked ?? null, item.children.length])).toEqual([
      [true, 1],
      [null, 0],
    ]);
    act(() => {
      editor.commands.insertContent("next");
    });
    expect(handle.serialize()).toBe("  -  [x] done item\n  -  [ ] next\n\nAfter.\n");
    // And it reloads as two task items.
    const reparse = parseMarkdownToPm(handle.serialize()!, schema);
    expect(reparse.blocks[0]!.editable).toBe(true);
    expect(items(reparse.doc).map((i) => i.node.attrs["checked"])).toEqual([true, false]);
  });

  it("in an ordered task list, the new item's number follows from its position", async () => {
    const handle = await mount("1. [x] a\n2. [ ] b\n");
    const editor = handle.editor!;
    caret(handle, endOfItemText(editor.state.doc, items(editor.state.doc)[0]!.pos));
    key(handle, "Enter");
    act(() => {
      editor.commands.insertContent("new");
    });
    expect(handle.serialize()).toBe("1. [x] a\n2. [ ] new\n3. [ ] b\n");
  });

  it("at the start of a ticked item puts an empty unchecked item above it, the item itself unchanged", async () => {
    const handle = await mount("- [x] a\n");
    const editor = handle.editor!;
    const first = items(editor.state.doc)[0]!;
    caret(handle, first.pos + 2);
    key(handle, "Enter");
    const after = items(editor.state.doc);
    expect(after.map((i) => [i.node.attrs["checked"], i.node.attrs["mdCheckbox"], i.node.textContent])).toEqual([
      [false, "[ ]", ""],
      [true, "[x]", "a"],
    ]);
  });

  it("at the start of a ticked item, saved, keeps the new empty FIRST item's box and the list structure", async () => {
    const handle = await mount("- [x] done\n");
    const editor = handle.editor!;
    caret(handle, items(editor.state.doc)[0]!.pos + 2);
    key(handle, "Enter");
    const out = handle.serialize()!;
    // A list's first item keeps its box even when empty: a bare marker there
    // would be a setext underline under a paragraph line above the list. The
    // cost is that `- [ ]` alone reloads as a plain item reading "[ ]".
    expect(out).toBe("- [ ]\n- [x] done\n");
    const list = parseBlockMdast(out).children[0] as List;
    expect(list.children.map((item) => [item.checked ?? null, item.children.length])).toEqual([
      [null, 1],
      [true, 1],
    ]);
  });

  it("on an empty task item behaves as on an empty plain item (the item leaves the list)", async () => {
    const shapeAfterDoubleEnter = async (source: string): Promise<string[]> => {
      const handle = await mount(source);
      const editor = handle.editor!;
      caret(handle, endOfItemText(editor.state.doc, items(editor.state.doc)[0]!.pos));
      key(handle, "Enter");
      key(handle, "Enter");
      const kinds: string[] = [];
      editor.state.doc.forEach((child) => kinds.push(`${child.type.name}:${child.childCount}`));
      cleanup();
      return kinds;
    };
    const task = await shapeAfterDoubleEnter("- [ ] a\n");
    const plain = await shapeAfterDoubleEnter("- a\n");
    expect(task).toEqual(plain);
    expect(task[0]).toBe("bulletList:1");
  });

  it("in a plain item is unchanged: the new item is plain", async () => {
    const handle = await mount("- a\n");
    const editor = handle.editor!;
    caret(handle, endOfItemText(editor.state.doc, items(editor.state.doc)[0]!.pos));
    key(handle, "Enter");
    expect(items(editor.state.doc).map((i) => i.node.attrs["checked"])).toEqual([null, null]);
  });
});

describe("#1457: Tab / Shift-Tab reset the moved item's lead", () => {
  it("sinking an item with a lead clears it; lifting it back clears it again", async () => {
    const handle = await mount(" - a\n - b\n");
    const editor = handle.editor!;
    expect(items(editor.state.doc).map((i) => i.node.attrs["mdLead"])).toEqual([" ", " "]);
    caret(handle, endOfItemText(editor.state.doc, items(editor.state.doc)[1]!.pos));
    key(handle, "Tab");
    let after = items(editor.state.doc);
    // a, then b nested under it.
    expect(after).toHaveLength(2);
    expect(after[0]!.node.childCount).toBe(2);
    expect(after[0]!.node.attrs["mdLead"]).toBe(" ");
    expect(after[1]!.node.attrs["mdLead"]).toBe("");
    // Put a lead back on the nested item, then lift it.
    act(() => {
      const nested = items(editor.state.doc)[1]!;
      editor.view.dispatch(editor.state.tr.setNodeAttribute(nested.pos, "mdLead", "  "));
    });
    caret(handle, endOfItemText(editor.state.doc, items(editor.state.doc)[1]!.pos));
    key(handle, "Tab", true);
    after = items(editor.state.doc);
    expect(after).toHaveLength(2);
    expect(after[0]!.node.childCount).toBe(1);
    expect(after[1]!.node.attrs["mdLead"]).toBe("");
    expect(after[0]!.node.attrs["mdLead"]).toBe(" ");
    const md = handle.serialize()!;
    expect(parseMarkdownToPm(md, schema).doc.child(0).childCount).toBe(2);
  });

  it("a Tab that cannot sink (the first item) leaves its lead alone", async () => {
    const handle = await mount(" - a\n - b\n");
    const editor = handle.editor!;
    caret(handle, endOfItemText(editor.state.doc, items(editor.state.doc)[0]!.pos));
    key(handle, "Tab");
    expect(items(editor.state.doc).map((i) => i.node.attrs["mdLead"])).toEqual([" ", " "]);
    expect(handle.serialize()).toBe(" - a\n - b\n");
  });

  it("a sunk task item keeps its box", async () => {
    const handle = await mount("- [ ] a\n- [x] b\n");
    const editor = handle.editor!;
    caret(handle, endOfItemText(editor.state.doc, items(editor.state.doc)[1]!.pos));
    key(handle, "Tab");
    expect(handle.serialize()).toBe("- [ ] a\n  - [x] b\n");
  });
});

describe("#1457: the splice keeps a task item's box", () => {
  /** Apply `edit` to a one-block doc of `slice`'s projection; splice the result against it. */
  function spliceEdit(slice: string, edit: (state: EditorState) => EditorState): { out: string; outcomes: SpliceOutcome[]; current: PMNode } {
    const parse = parseMarkdownToPm(slice, schema);
    expect(parse.blocks).toHaveLength(1);
    expect(parse.blocks[0]!.editable).toBe(true);
    const original = parse.doc.child(0);
    const current = edit(EditorState.create({ schema, doc: parse.doc })).doc.child(0);
    const outcomes: SpliceOutcome[] = [];
    const out = spliceSerializeBlock(current, original, slice, schema, (o) => outcomes.push(o));
    return { out, outcomes, current };
  }

  function toggleItem(index: number, checked: boolean) {
    return (state: EditorState): EditorState => {
      const { node, pos } = items(state.doc)[index]!;
      return state.apply(state.tr.setNodeMarkup(pos, undefined, toggledTaskAttrs(node, checked)));
    };
  }

  function typeAtEnd(index: number, text: string) {
    return (state: EditorState): EditorState => {
      const { pos } = items(state.doc)[index]!;
      return state.apply(state.tr.insertText(text, endOfItemText(state.doc, pos)));
    };
  }

  // An entity the whole-block serializer would rewrite: the list is editable
  // by re-projection (arm 3), not by reproduction, so a whole-block fallback
  // would change bytes other than the box.
  const ARM3 = "- [ ] a&amp;b\n- [X] c&#x27;d\n  more";

  it("a toggle rewrites only the box bytes, spliced, where the whole-block render would rewrite the entities", () => {
    const { out, outcomes, current } = spliceEdit(ARM3, toggleItem(0, true));
    expect(serializeBlockNode(current)).not.toBe(ARM3.replace("[ ] a", "[x] a"));
    expect(out).toBe(ARM3.replace("[ ] a", "[x] a"));
    expect(outcomes).toEqual([{ kind: "spliced", construct: "bulletList" }]);
  });

  it("unticking an `[X]` item rewrites only its box", () => {
    const { out, outcomes } = spliceEdit(ARM3, toggleItem(1, false));
    expect(out).toBe(ARM3.replace("[X] c", "[ ] c"));
    expect(outcomes).toEqual([{ kind: "spliced", construct: "bulletList" }]);
  });

  // The edited item's text is plain (a run holding an entity is rendered
  // whole when typed into: the splice's own rule, not the box's).
  const EDIT = "- [ ] ab\n- [X] c&#x27;d\n  more";

  it("a text edit in a task item keeps its box bytes (and the other item's `[X]`)", () => {
    const { out, outcomes } = spliceEdit(EDIT, typeAtEnd(0, "z"));
    expect(out).toBe("- [ ] abz\n- [X] c&#x27;d\n  more");
    expect(outcomes).toEqual([{ kind: "spliced", construct: "bulletList" }]);
  });

  it("a toggle plus a text edit in the same item: box and text both, nothing else", () => {
    const { out, outcomes } = spliceEdit(EDIT, (state) => typeAtEnd(0, "!")(toggleItem(0, true)(state)));
    expect(out).toBe("- [x] ab!\n- [X] c&#x27;d\n  more");
    expect(outcomes).toEqual([{ kind: "spliced", construct: "bulletList" }]);
  });

  it("a plain item made a task item is not a box toggle: whole-block fallback", () => {
    const slice = "- a\n- b";
    const { outcomes, out } = spliceEdit(slice, (state) => {
      const { node, pos } = items(state.doc)[0]!;
      return state.apply(state.tr.setNodeMarkup(pos, undefined, toggledTaskAttrs(node, true)));
    });
    expect(outcomes).toEqual([{ kind: "fallback", reason: "attrs-changed", construct: "listItem" }]);
    expect(out).toBe("- [x] a\n- b");
  });

  it("through serializeDocument over a multi-block document, every other byte identical", () => {
    const source = `# Title\n\n${ARM3}\n\nSee &amp; *this*.\n`;
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[1]!.editable).toBe(true);
    const state = EditorState.create({ schema, doc: parse.doc });
    const { node, pos } = items(parse.doc)[0]!;
    const edited = state.apply(state.tr.setNodeMarkup(pos, undefined, toggledTaskAttrs(node, true))).doc;
    const outcomes: SpliceOutcome[] = [];
    expect(serializeDocument(parse, edited, { spliceObserver: (o) => outcomes.push(o) })).toBe(source.replace("[ ] a", "[x] a"));
    expect(outcomes).toEqual([{ kind: "spliced", construct: "bulletList" }]);
  });
});
