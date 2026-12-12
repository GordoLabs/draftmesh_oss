// @vitest-environment jsdom
//
// Issue #605 part 2: the "/" Insert block menu on the Editing (PM/Tiptap)
// surface — pm-slash-menu.ts (plugin) + slash-menu.tsx (list), mounted by
// pm-editor.tsx in Editing only.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { PmEditor, type PmEditorHandle, type PmEditorProps } from "../../src/editor/pm/pm-editor";
import { SLASH_ITEMS, filterSlashItems } from "../../src/editor/pm/pm-slash-menu";

// jsdom has no layout engine; polyfill the minimum ProseMirror needs.
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const ALL_LABELS = ["Heading 1", "Heading 2", "Heading 3", "Bulleted list", "Numbered list", "Quote", "Code block"];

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

/** Put a collapsed caret at the end of the textblock containing the doc's last text position. */
function caretAtEnd(editor: Editor): void {
  act(() => {
    const { state } = editor.view;
    const sel = TextSelection.atEnd(state.doc);
    editor.view.dispatch(state.tr.setSelection(sel));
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

function key(editor: Editor, name: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  act(() => {
    editor.view.dom.dispatchEvent(event);
  });
  return event;
}

function menu(): HTMLElement | null {
  return screen.queryByRole("listbox", { name: "Insert block" });
}

function optionLabels(): string[] {
  const list = menu();
  if (!list) return [];
  return within(list)
    .getAllByRole("option")
    .map((o) => o.textContent ?? "");
}

function selectedLabel(): string | null {
  const list = menu();
  if (!list) return null;
  const selected = within(list)
    .getAllByRole("option")
    .find((o) => o.getAttribute("aria-selected") === "true");
  return selected?.textContent ?? null;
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

function text(editor: Editor): string {
  return editor.state.doc.textContent;
}

describe("SLASH_ITEMS matcher", () => {
  it("matches labels, words and aliases by prefix", () => {
    expect(filterSlashItems(SLASH_ITEMS, "").map((i) => i.id)).toHaveLength(7);
    expect(filterSlashItems(SLASH_ITEMS, "code").map((i) => i.id)).toEqual(["codeBlock"]);
    expect(filterSlashItems(SLASH_ITEMS, "h2").map((i) => i.id)).toEqual(["heading2"]);
    expect(filterSlashItems(SLASH_ITEMS, "ul").map((i) => i.id)).toEqual(["bulletList"]);
    expect(filterSlashItems(SLASH_ITEMS, "num").map((i) => i.id)).toEqual(["orderedList"]);
    expect(filterSlashItems(SLASH_ITEMS, "quo").map((i) => i.id)).toEqual(["blockquote"]);
    expect(filterSlashItems(SLASH_ITEMS, "zz")).toEqual([]);
  });

  it("#1589 B: a query may carry a space between words", () => {
    expect(filterSlashItems(SLASH_ITEMS, "heading 2").map((i) => i.id)).toEqual(["heading2"]);
    expect(filterSlashItems(SLASH_ITEMS, "Heading ").map((i) => i.id)).toEqual(["heading1", "heading2", "heading3"]);
    expect(filterSlashItems(SLASH_ITEMS, "numbered l").map((i) => i.id)).toEqual(["orderedList"]);
    expect(filterSlashItems(SLASH_ITEMS, " heading")).toEqual([]);
    expect(filterSlashItems(SLASH_ITEMS, "code block extra")).toEqual([]);
  });
});

describe("PmEditor slash menu (#605)", () => {
  it("typing / at the start of an empty paragraph opens the Insert block menu with the seven items", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "/");
    expect(menu()).not.toBeNull();
    expect(optionLabels()).toEqual(ALL_LABELS);
    expect(selectedLabel()).toBe("Heading 1");
    expect(text(editor)).toBe("/");
  });

  it("/ after a space opens it; / after a letter (and/or, 1/2) does not", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "and/or 1/2");
    expect(menu()).toBeNull();
    expect(text(editor)).toBe("and/or 1/2");
    type(editor, " /");
    expect(menu()).not.toBeNull();
    expect(text(editor)).toBe("and/or 1/2 /");
  });

  it("typing filters (/h2 -> Heading 2 only); a query with no match closes the menu and leaves the literal text", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "/h");
    expect(optionLabels()).toEqual(["Heading 1", "Heading 2", "Heading 3"]);
    type(editor, "2");
    expect(optionLabels()).toEqual(["Heading 2"]);
    type(editor, "x");
    expect(menu()).toBeNull();
    expect(text(editor)).toBe("/h2x");
    expect(topTypes(editor)).toEqual(["paragraph"]);
  });

  it("a space straight after the slash closes the menu", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "/ ");
    expect(menu()).toBeNull();
    expect(text(editor)).toBe("/ ");
  });

  it("#1589 B: /heading 2 keeps the menu open on Heading 2, and Enter applies it", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "/heading");
    expect(optionLabels()).toEqual(["Heading 1", "Heading 2", "Heading 3"]);
    type(editor, " ");
    expect(optionLabels()).toEqual(["Heading 1", "Heading 2", "Heading 3"]);
    type(editor, "2");
    expect(optionLabels()).toEqual(["Heading 2"]);
    key(editor, "Enter");
    expect(menu()).toBeNull();
    expect(topTypes(editor)).toEqual(["heading"]);
    expect(editor.state.doc.firstChild?.attrs.level).toBe(2);
    expect(text(editor)).toBe("");
  });

  it("#1589 B: a non-breaking space counts as the space between words", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "/heading\u00a02");
    expect(optionLabels()).toEqual(["Heading 2"]);
  });

  it("#1589 B: a spaced query that matches nothing closes the menu and leaves prose alone", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "/heading 4");
    expect(menu()).toBeNull();
    expect(text(editor)).toBe("/heading 4");
    expect(topTypes(editor)).toEqual(["paragraph"]);
  });

  it("#1589 B: a doubled space closes the menu (one space between words only)", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "/heading" + " ".repeat(2));
    expect(menu()).toBeNull();
  });

  it("ArrowDown/ArrowUp move the active option (wrapping) and Enter inserts it", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "/");
    key(editor, "ArrowDown");
    expect(selectedLabel()).toBe("Heading 2");
    key(editor, "ArrowUp");
    key(editor, "ArrowUp");
    expect(selectedLabel()).toBe("Code block");
    key(editor, "ArrowUp");
    key(editor, "ArrowUp");
    key(editor, "ArrowUp");
    expect(selectedLabel()).toBe("Bulleted list");
    key(editor, "Enter");
    expect(menu()).toBeNull();
    expect(topTypes(editor)).toEqual(["bulletList"]);
    expect(text(editor)).toBe("");
  });

  it("Escape closes the menu, leaves a literal /, and typing on does not reopen it", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "/");
    expect(menu()).not.toBeNull();
    key(editor, "Escape");
    expect(menu()).toBeNull();
    expect(text(editor)).toBe("/");
    type(editor, "h1");
    expect(menu()).toBeNull();
    expect(text(editor)).toBe("/h1");
    expect(topTypes(editor)).toEqual(["paragraph"]);
  });

  it("Escape and Enter while the menu is open never reach a window keydown listener or StarterKit", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    const onWindowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    try {
      type(editor, "/");
      const esc = key(editor, "Escape");
      expect(esc.defaultPrevented).toBe(true);
      type(editor, " /");
      const enter = key(editor, "Enter");
      expect(enter.defaultPrevented).toBe(true);
      expect(onWindowKey).not.toHaveBeenCalled();
      // StarterKit's Enter would have split the paragraph; the menu ran
      // Heading 1 instead, on the one block.
      expect(topTypes(editor)).toEqual(["heading"]);
      expect(text(editor)).toBe("/ ");
      // With the menu closed, keys reach the window again.
      key(editor, "Escape");
      expect(onWindowKey).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }
  });

  describe("each item inserts its block and removes the /query", () => {
    const cases: Array<{ query: string; nodeType: string; attrs?: Record<string, unknown>; markdown: string }> = [
      { query: "h1", nodeType: "heading", attrs: { level: 1 }, markdown: "# Item" },
      { query: "h2", nodeType: "heading", attrs: { level: 2 }, markdown: "## Item" },
      { query: "h3", nodeType: "heading", attrs: { level: 3 }, markdown: "### Item" },
      { query: "bullet", nodeType: "bulletList", markdown: "- Item" },
      { query: "number", nodeType: "orderedList", markdown: "1. Item" },
      { query: "quote", nodeType: "blockquote", markdown: "> Item" },
      // #1485: a fresh canonical fence.
      { query: "code", nodeType: "codeBlock", markdown: "```\nItem\n```" },
    ];
    for (const c of cases) {
      it(`/${c.query} + Enter -> ${c.nodeType}, round-trips as "${c.markdown}"`, async () => {
        // onEdited is what arms document-view.tsx's autosave, whose save
        // reads serialize().
        const onEdited = vi.fn();
        const { ref, editor } = await mount("", { onEdited });
        caretAtEnd(editor);
        type(editor, `/${c.query}`);
        expect(optionLabels()).toHaveLength(1);
        key(editor, "Enter");
        expect(menu()).toBeNull();
        expect(topTypes(editor)).toEqual([c.nodeType]);
        const top = editor.state.doc.firstChild;
        if (c.attrs) expect(top?.attrs).toMatchObject(c.attrs);
        expect(text(editor)).toBe("");
        // Type into the new block (an EMPTY list/quote re-parses as an island
        // — a known follow-up), then round-trip through markdown.
        type(editor, "Item");
        const markdown = ref.current?.serialize();
        expect(markdown?.trim()).toBe(c.markdown);
        expect(onEdited).toHaveBeenCalled();
        cleanup();
        const reopened = await mount(markdown ?? "");
        expect(reopened.editor.state.doc.firstChild?.type.name).toBe(c.nodeType);
        expect(text(reopened.editor)).toBe("Item");
      });
    }
  });

  it("inside a list item, only items that can apply are offered, and none deletes /query without inserting", async () => {
    const { editor } = await mount("- item");
    caretAtEnd(editor);
    type(editor, " /");
    // A list item's leading paragraph can't become a heading or a quote, and
    // no list type is offered inside a list — so nothing applies and the "/"
    // is ordinary text.
    expect(menu()).toBeNull();
    expect(text(editor)).toBe("item /");
    expect(topTypes(editor)).toEqual(["bulletList"]);
  });

  it("inside a quote, every offered item really inserts", async () => {
    const { editor } = await mount("> quoted");
    caretAtEnd(editor);
    type(editor, " /");
    const offered = optionLabels();
    expect(offered.length).toBeGreaterThan(0);
    key(editor, "Escape");
    for (const label of offered) {
      const fresh = await mount("> quoted");
      caretAtEnd(fresh.editor);
      type(fresh.editor, " /");
      const before = fresh.editor.state.doc.toJSON();
      const list = screen.getAllByRole("listbox", { name: "Insert block" }).at(-1);
      if (!list) throw new Error("menu missing");
      const option = within(list).getByText(label);
      fireEvent.mouseDown(option);
      fireEvent.click(option);
      expect(fresh.editor.state.doc.toJSON()).not.toEqual(before);
      expect(text(fresh.editor)).not.toContain("/");
      cleanup();
    }
  });

  it("Code block is not offered inside a quote or in a paragraph holding a comment (#1485)", async () => {
    const quoted = await mount("> quoted");
    caretAtEnd(quoted.editor);
    type(quoted.editor, " /");
    expect(optionLabels()).not.toContain("Code block");
    cleanup();
    const marker =
      '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"note"}} -->';
    const commented = await mount(`Noted${marker} here`);
    caretAtEnd(commented.editor);
    type(commented.editor, " /");
    expect(optionLabels().length).toBeGreaterThan(0);
    expect(optionLabels()).not.toContain("Code block");
  });

  it("clicking an option inserts the block", async () => {
    const { editor } = await mount("");
    caretAtEnd(editor);
    type(editor, "/");
    const list = menu();
    if (!list) throw new Error("menu missing");
    const option = within(list).getByText("Numbered list");
    const down = fireEvent.mouseDown(option);
    // preventDefault keeps the editor's focus and selection.
    expect(down).toBe(false);
    fireEvent.click(option);
    expect(menu()).toBeNull();
    expect(topTypes(editor)).toEqual(["orderedList"]);
    expect(text(editor)).toBe("");
  });

  it("no menu when mounted with mode=\"suggest\"", async () => {
    const { editor } = await mount("", { mode: "suggest" });
    caretAtEnd(editor);
    type(editor, "/");
    expect(menu()).toBeNull();
    // #1460 U4: installed in every mode (one editor serves them all) and
    // inert outside Edit.
    expect(editor.extensionManager.extensions.some((e) => e.name === "slashMenu")).toBe(true);
  });

  it("no menu when readOnly", async () => {
    const { editor } = await mount("", { readOnly: true });
    caretAtEnd(editor);
    type(editor, "/");
    expect(menu()).toBeNull();
  });

  it("the menu closes when the editor becomes read-only while open", async () => {
    const ref = createRef<PmEditorHandle>();
    const { rerender } = await act(async () => render(<PmEditor ref={ref} source="" />));
    const editor = ref.current?.editor;
    if (!editor) throw new Error("editor not mounted");
    caretAtEnd(editor);
    type(editor, "/");
    expect(menu()).not.toBeNull();
    await act(async () => {
      rerender(<PmEditor ref={ref} source="" readOnly />);
    });
    expect(menu()).toBeNull();
    expect(text(editor)).toBe("/");
  });
});
