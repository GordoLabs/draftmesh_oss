// @vitest-environment jsdom
//
// #1485: making a code block in Edit, on the real PmEditor. ``` (or ~~~, an
// info string optional) alone in a paragraph, then Enter, turns that
// paragraph into an editable `codeBlock`; so do the "/" menu's Code block item
// and the toolbar's Code block button (pm-slash-menu.test.tsx,
// prose-toolbar-toggle.test.tsx). The new block is written as a fresh fence
// and reloads as an editable code block; every other block keeps its bytes.
// Nothing converts where code would be read-only or an island once reloaded
// (a list item, a quote), where the conversion would drop a comment or
// formatting, or outside Edit.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";

import { PmEditor, type PmEditorHandle, type PmEditorProps } from "../../src/editor/pm/pm-editor";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"note"}} -->';

async function mount(
  source: string,
  props: Partial<PmEditorProps> = {}
): Promise<{ ref: RefObject<PmEditorHandle | null>; editor: Editor }> {
  const ref = createRef<PmEditorHandle>();
  await act(async () => {
    render(<PmEditor ref={ref} source={source} {...props} />);
  });
  const editor = ref.current?.editor;
  if (!editor) throw new Error("editor not mounted");
  return { ref, editor };
}

function caretAt(editor: Editor, pos: number): void {
  act(() => {
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)));
  });
}

function caretAtEnd(editor: Editor): void {
  act(() => {
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
  });
}

/** Type like the browser does: through handleTextInput, falling back to a plain insert. */
function type(editor: Editor, text: string): void {
  const view = editor.view;
  for (const ch of text) {
    act(() => {
      const { from, to } = view.state.selection;
      const deflt = () => view.state.tr.insertText(ch, from, to);
      const handled = view.someProp("handleTextInput", (f) => f(view, from, to, ch, deflt));
      if (!handled) view.dispatch(deflt());
    });
  }
}

/** A real keydown on the editor's DOM, so every plugin's handleKeyDown sees it in order. */
function key(editor: Editor, name: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  act(() => {
    editor.view.dom.dispatchEvent(event);
  });
  return event;
}

/** Top-level node types, minus the empty paragraph StarterKit's TrailingNode keeps after a non-paragraph last block. */
function topTypes(editor: Editor): string[] {
  const doc = editor.state.doc;
  const types: string[] = [];
  doc.forEach((node, _offset, index) => {
    const trailing = index > 0 && index === doc.childCount - 1 && node.type.name === "paragraph" && node.content.size === 0;
    if (!trailing) types.push(node.type.name);
  });
  return types;
}

function codeBlocks(editor: Editor): Array<{ text: string; attrs: Record<string, unknown> }> {
  const found: Array<{ text: string; attrs: Record<string, unknown> }> = [];
  editor.state.doc.forEach((node) => {
    if (node.type.name === "codeBlock") found.push({ text: node.textContent, attrs: node.attrs });
  });
  return found;
}

describe("the fenced-code input rule (#1485)", () => {
  it("``` then Enter on an empty line makes an empty code block with the caret in it", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "```");
    key(editor, "Enter");
    expect(topTypes(editor)).toEqual(["codeBlock"]);
    expect(editor.state.selection.$from.parent.type.name).toBe("codeBlock");
    expect(codeBlocks(editor)[0]).toMatchObject({ text: "", attrs: { mdFence: "```", mdInfo: "", mdClose: "```" } });
  });

  it("the typed code round-trips: written as a fence, reopened as an editable code block", async () => {
    const { ref, editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "```js");
    key(editor, "Enter");
    type(editor, "const a = 1;");
    key(editor, "Enter");
    type(editor, "- not a list");
    const markdown = ref.current!.serialize()!;
    expect(markdown.trimEnd()).toBe("```js\nconst a = 1;\n- not a list\n```");
    cleanup();
    const reopened = await mount(markdown);
    expect(topTypes(reopened.editor)).toEqual(["codeBlock"]);
    expect(codeBlocks(reopened.editor)[0]).toMatchObject({ text: "const a = 1;\n- not a list", attrs: { mdInfo: "js" } });
  });

  it("a tilde fence keeps its characters, and an empty block reopens as a code block", async () => {
    const { ref, editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "~~~~py");
    key(editor, "Enter");
    const markdown = ref.current!.serialize()!;
    expect(markdown.trimEnd()).toBe("~~~~py\n~~~~");
    cleanup();
    const reopened = await mount(markdown);
    expect(topTypes(reopened.editor)).toEqual(["codeBlock"]);
    expect(codeBlocks(reopened.editor)[0]).toMatchObject({ text: "", attrs: { mdFence: "~~~~", mdInfo: "py" } });
  });

  it("a new block between untouched ones changes no other byte (an odd existing fence, a comment)", async () => {
    const source = `Intro with a note.${MARKER}\n\n~~~~ js  \nold();\n~~~~\n\nMiddle *para*.\n\nEnd.\n`;
    const { ref, editor } = await mount(source);
    // Caret at the end of "Middle *para*.", then Enter to open a new paragraph.
    let middleEnd = -1;
    editor.state.doc.forEach((node, offset) => {
      if (node.textContent === "Middle para.") middleEnd = offset + node.nodeSize - 1;
    });
    caretAt(editor, middleEnd);
    key(editor, "Enter");
    type(editor, "```");
    key(editor, "Enter");
    type(editor, "new();");
    expect(codeBlocks(editor).map((c) => c.text)).toEqual(["old();", "new();"]);
    expect(ref.current!.serialize()).toBe(
      `Intro with a note.${MARKER}\n\n~~~~ js  \nold();\n~~~~\n\nMiddle *para*.\n\n\`\`\`\nnew();\n\`\`\`\n\nEnd.\n`
    );
  });

  it.each([
    ["at the end of the document", "Intro.\n", false],
    ["between two paragraphs", "Intro.\n\nAfter.\n", true],
  ])("Backspace right after the rule fires removes the new empty block, %s (the key is never stuck)", async (_where, source, middle) => {
    const { ref, editor } = await mount(source);
    if (middle) caretAt(editor, editor.state.doc.child(0).nodeSize - 1);
    else caretAtEnd(editor);
    key(editor, "Enter");
    type(editor, "```");
    key(editor, "Enter");
    expect(codeBlocks(editor)).toHaveLength(1);
    const before = editor.state.doc;
    key(editor, "Backspace");
    expect(editor.state.doc.eq(before)).toBe(false);
    expect(codeBlocks(editor)).toEqual([]);
    expect(ref.current!.serialize()).not.toContain("```");
  });

  it("undo after the rule fires gives back the paragraph reading ```", async () => {
    const { editor } = await mount("Intro.\n");
    caretAtEnd(editor);
    key(editor, "Enter");
    type(editor, "```");
    key(editor, "Enter");
    expect(codeBlocks(editor)).toHaveLength(1);
    act(() => {
      editor.commands.undo();
    });
    expect(codeBlocks(editor)).toEqual([]);
    expect(editor.state.doc.child(1).type.name).toBe("paragraph");
    expect(editor.state.doc.child(1).textContent).toBe("```");
  });

  it("``` followed by more than an info string is an ordinary Enter", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "```x y");
    key(editor, "Enter");
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).textContent).toBe("```x y");
    expect(codeBlocks(editor)).toEqual([]);
  });

  it("does not convert inside a list item or a quote", async () => {
    for (const source of ["- item\n\n  x", "> quoted\n>\n> x"]) {
      const { editor } = await mount(source);
      // The last paragraph's text is "x": replace it with the fence.
      caretAtEnd(editor);
      const end = editor.state.selection.from;
      act(() => {
        editor.view.dispatch(editor.state.tr.delete(end - 1, end));
      });
      type(editor, "```");
      key(editor, "Enter");
      let code = false;
      editor.state.doc.descendants((node) => {
        if (node.type.name === "codeBlock") code = true;
        return !code;
      });
      expect(code).toBe(false);
      cleanup();
    }
  });

  it("does not convert a paragraph holding a comment after the fence", async () => {
    // Escaped, so the line is a paragraph reading ``` with the comment's chip after it.
    const { editor } = await mount(`\\\`\\\`\\\`${MARKER}\n`);
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    // Caret right after the fence, before the comment's chip.
    caretAt(editor, 4);
    expect(editor.state.doc.firstChild?.textContent).toBe("```");
    const before = editor.state.doc.firstChild!.childCount;
    key(editor, "Enter");
    expect(codeBlocks(editor)).toEqual([]);
    let chips = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "markerChip") chips++;
    });
    expect(before).toBe(2);
    expect(chips).toBe(1);
  });

  it("typing ``` then Enter inside a code block is just code", async () => {
    const { editor } = await mount("```\nx\n```\n");
    caretAt(editor, 2);
    type(editor, "```");
    key(editor, "Enter");
    expect(topTypes(editor)).toEqual(["codeBlock"]);
    expect(codeBlocks(editor)[0]!.text).toBe("x```\n");
  });

  it("in Suggest, ``` then Enter makes no code block", async () => {
    const { editor } = await mount("Para.\n", { mode: "suggest" });
    caretAtEnd(editor);
    type(editor, " ```");
    key(editor, "Enter");
    expect(codeBlocks(editor)).toEqual([]);
  });
});

describe("an existing code block in Edit (#1485)", () => {
  it("takes typing on the PmEditor, and only its lines change", async () => {
    const source = "Intro.\n\n```js\nconst a = 1;\n```\n\nAfter.\n";
    const { ref, editor } = await mount(source, { mode: "edit" });
    const codeStart = editor.state.doc.child(0).nodeSize + 1;
    caretAt(editor, codeStart + "const a = 1;".length);
    key(editor, "Enter");
    type(editor, "const b = 2;");
    expect(ref.current!.serialize()).toBe("Intro.\n\n```js\nconst a = 1;\nconst b = 2;\n```\n\nAfter.\n");
  });
});
