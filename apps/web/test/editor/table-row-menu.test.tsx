// @vitest-environment jsdom
//
// #1172 Unit 6 (spec table-editing-and-row-anchors D9 "row menu", D13 a11y):
// the table row menu. A "⋯" button beside the selection's row, named by its
// first cell, portalled outside the ProseMirror DOM; Edit items insert or
// delete exactly one line; Suggest items (and Suggest's row keys) hand the row
// to onSuggestRow and leave the document alone; Mod-Alt-r opens the menu from
// the keyboard and Escape returns focus to the editor.

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { tableRowAtSelection, type TableRowInfo } from "../../src/editor/pm/pm-table-view";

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

const TABLE = "| Owner | Status |\n| :---- | -----: |\n| Raj   | Yes    |\n| Ana   | No     |";
const SOURCE = `Before the table.\n\n${TABLE}\n\nAfter the table.\n`;
// Raj's pads around two empty cells (pm-table-editing.test.tsx's NEW_ROW).
const NEW_ROW = "|    |     |";

/** Mod-Alt-<key>, Mod being Ctrl off a Mac (prosemirror-keymap's rule). */
const MOD = /Mac|iP(hone|[oa]d)/.test(navigator.platform) ? { metaKey: true, altKey: true } : { ctrlKey: true, altKey: true };

type SuggestSpy = (kind: "insert" | "delete", info: TableRowInfo) => void;

async function mount(
  source: string,
  options: { mode?: "suggest"; onSuggestRow?: SuggestSpy } = {}
): Promise<{ editor: Editor; ref: React.RefObject<PmEditorHandle | null>; container: HTMLElement }> {
  const ref = createRef<PmEditorHandle>();
  const { container } = await act(async () =>
    render(
      options.mode === "suggest" ? (
        <PmEditor ref={ref} source={source} mode="suggest" onSuggestRow={options.onSuggestRow} />
      ) : (
        <PmEditor ref={ref} source={source} />
      )
    )
  );
  return { editor: ref.current!.editor!, ref, container };
}

function textPos(doc: PMNode, text: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && node.text!.includes(text)) found = pos + node.text!.indexOf(text);
    return true;
  });
  if (found === -1) throw new Error(`no text ${text}`);
  return found;
}

function select(editor: Editor, at: number): void {
  act(() => {
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
  });
}

function press(editor: Editor, key: string, init: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  let handled = false;
  act(() => {
    handled = editor.view.someProp("handleKeyDown", (f) => f(editor.view, event)) ?? false;
  });
  return handled;
}

function menuButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>("[data-dm-table-row-menu] button[aria-haspopup='menu']");
}

function items(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>("[data-dm-table-row-menu] [role='menuitem']")];
}

function item(label: string): HTMLButtonElement {
  const found = items().find((el) => el.textContent?.startsWith(label));
  if (found === undefined) throw new Error(`no menu item ${label}`);
  return found;
}

/** A real click: mousedown (which the overlay prevents), then click. */
function click(el: HTMLElement): void {
  act(() => {
    fireEvent.mouseDown(el);
    fireEvent.click(el);
  });
}

function lineCount(markdown: string): number {
  return markdown.split("\n").length;
}

function focusEditor(editor: Editor): void {
  act(() => {
    editor.view.focus();
  });
}

describe("the table row menu (#1172 Unit 6)", () => {
  it("draws a button only in a table, named by the row's first cell, outside the ProseMirror DOM", async () => {
    const { editor, container } = await mount(SOURCE);
    select(editor, textPos(editor.state.doc, "Before") + 1);
    expect(menuButton()).toBeNull();

    select(editor, textPos(editor.state.doc, "No") + 1);
    const button = menuButton();
    expect(button).not.toBeNull();
    expect(button!.getAttribute("aria-label")).toBe("Row options: Ana");
    expect(button!.getAttribute("aria-expanded")).toBe("false");
    expect(button!.textContent).toBe("⋯");

    select(editor, textPos(editor.state.doc, "Status") + 1);
    expect(menuButton()!.getAttribute("aria-label")).toBe("Row options: header row, Owner");

    expect(container.querySelector(".ProseMirror [data-dm-table-row-menu]")).toBeNull();
    expect(editor.view.dom.querySelector("[data-dm-table-row-menu]")).toBeNull();

    select(editor, textPos(editor.state.doc, "After") + 1);
    expect(menuButton()).toBeNull();
  });

  describe("Edit", () => {
    it("Insert row below adds exactly one line and leaves the caret in the new row", async () => {
      const { editor, ref } = await mount(SOURCE);
      focusEditor(editor);
      select(editor, textPos(editor.state.doc, "Raj") + 1);
      click(menuButton()!);
      expect(menuButton()!.getAttribute("aria-expanded")).toBe("true");
      expect(document.querySelector("[data-dm-table-row-menu] [role='menu']")).not.toBeNull();
      expect(items().map((el) => el.getAttribute("aria-keyshortcuts"))).toHaveLength(2);

      click(item("Insert row below"));
      const markdown = ref.current!.serialize();
      expect(markdown).toBe(SOURCE.replace("| Raj   | Yes    |\n", `| Raj   | Yes    |\n${NEW_ROW}\n`));
      expect(lineCount(markdown!)).toBe(lineCount(SOURCE) + 1);
      expect(editor.view.dom.contains(document.activeElement)).toBe(true);
      expect(tableRowAtSelection(editor.state)?.rowIndex).toBe(2);
      // The selection sits in the new (second) body row, and the button now names it.
      expect(menuButton()!.getAttribute("aria-label")).toBe("Row options: row 2");
      expect(document.querySelector("[data-dm-table-row-menu] [role='menu']")).toBeNull();
    });

    it("Delete row removes the row's line; on the header it is aria-disabled and does nothing", async () => {
      const { editor, ref } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "Ana") + 1);
      click(menuButton()!);
      expect(item("Delete row").getAttribute("aria-disabled")).toBeNull();
      click(item("Delete row"));
      expect(ref.current!.serialize()).toBe(SOURCE.replace("\n| Ana   | No     |", ""));

      select(editor, textPos(editor.state.doc, "Owner") + 1);
      click(menuButton()!);
      const del = item("Delete row");
      expect(del.getAttribute("aria-disabled")).toBe("true");
      expect(del.getAttribute("title")).toBe("The header row stays");
      const before = ref.current!.serialize();
      click(del);
      expect(ref.current!.serialize()).toBe(before);
    });
  });

  describe("keyboard", () => {
    it("Mod-Alt-r opens the menu on its first item; Escape closes it and returns focus to the editor", async () => {
      const { editor, ref } = await mount(SOURCE);
      focusEditor(editor);
      select(editor, textPos(editor.state.doc, "Raj") + 1);
      expect(press(editor, "r", MOD)).toBe(true);
      expect(document.activeElement).toBe(items()[0]);
      expect(menuButton()!.getAttribute("aria-expanded")).toBe("true");

      act(() => {
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      });
      expect(items()).toHaveLength(0);
      expect(editor.view.dom.contains(document.activeElement)).toBe(true);
      expect(ref.current!.serialize()).toBe(SOURCE);

      // A second press opens it again.
      expect(press(editor, "r", MOD)).toBe(true);
      expect(document.activeElement).toBe(items()[0]);
    });

    it("ArrowDown + Enter activates the second item", async () => {
      const { editor, ref } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "Ana") + 1);
      press(editor, "r", MOD);
      act(() => {
        fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      });
      expect(document.activeElement).toBe(item("Delete row"));
      act(() => {
        fireEvent.keyDown(document.activeElement!, { key: "Enter" });
      });
      expect(ref.current!.serialize()).toBe(SOURCE.replace("\n| Ana   | No     |", ""));
      expect(editor.view.dom.contains(document.activeElement)).toBe(true);
    });

    it("Mod-Alt-r outside a table does nothing", async () => {
      const { editor } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "Before") + 1);
      expect(press(editor, "r", MOD)).toBe(false);
      expect(menuButton()).toBeNull();
    });
  });

  describe("Suggest", () => {
    it("the items hand the row to onSuggestRow and leave the document alone", async () => {
      const spy = vi.fn<SuggestSpy>();
      const { editor, ref } = await mount(SOURCE, { mode: "suggest", onSuggestRow: spy });
      const before = editor.state.doc;
      select(editor, textPos(editor.state.doc, "Raj") + 1);
      click(menuButton()!);
      expect(items().map((el) => el.firstElementChild?.textContent)).toEqual([
        "Suggest a row below",
        "Suggest removing this row",
      ]);
      click(item("Suggest a row below"));
      expect(spy).toHaveBeenLastCalledWith("insert", expect.objectContaining({ rowIndex: 1, firstCellText: "Raj", deletable: true }));
      expect(spy.mock.calls[0]![1]).not.toHaveProperty("openRequest");

      click(menuButton()!);
      click(item("Suggest removing this row"));
      expect(spy).toHaveBeenLastCalledWith("delete", expect.objectContaining({ rowIndex: 1, firstCellText: "Raj" }));
      expect(spy).toHaveBeenCalledTimes(2);

      select(editor, textPos(editor.state.doc, "Owner") + 1);
      click(menuButton()!);
      const del = item("Suggest removing this row");
      expect(del.getAttribute("aria-disabled")).toBe("true");
      click(del);
      expect(spy).toHaveBeenCalledTimes(2);
      // Not just the stripped serialization: no pending suggest mark either.
      expect(editor.state.doc.eq(before)).toBe(true);
      expect(ref.current!.serialize()).toBe(SOURCE);
    });

    it("Mod-Alt-Enter suggests a row below; Mod-Alt-Backspace on the header does not call it", async () => {
      const spy = vi.fn<SuggestSpy>();
      const { editor, ref } = await mount(SOURCE, { mode: "suggest", onSuggestRow: spy });
      const before = editor.state.doc;
      select(editor, textPos(editor.state.doc, "Ana") + 1);
      expect(press(editor, "Enter", MOD)).toBe(true);
      expect(spy).toHaveBeenLastCalledWith("insert", expect.objectContaining({ rowIndex: 2, firstCellText: "Ana" }));
      expect(press(editor, "Backspace", MOD)).toBe(true);
      expect(spy).toHaveBeenLastCalledWith("delete", expect.objectContaining({ rowIndex: 2, firstCellText: "Ana" }));
      expect(editor.state.doc.eq(before)).toBe(true);

      select(editor, textPos(editor.state.doc, "Owner") + 1);
      press(editor, "Backspace", MOD);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(editor.state.doc.eq(before)).toBe(true);

      // Outside a table the key is not this extension's (other handlers may still see it).
      select(editor, textPos(editor.state.doc, "Before") + 1);
      press(editor, "Enter", MOD);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(ref.current!.serialize()).toBe(SOURCE);
    });

    it("without onSuggestRow no Suggest menu is drawn and the keys change nothing", async () => {
      const { editor, ref } = await mount(SOURCE, { mode: "suggest" });
      select(editor, textPos(editor.state.doc, "Raj") + 1);
      expect(menuButton()).toBeNull();
      expect(press(editor, "r", MOD)).toBe(false);
      expect(items()).toHaveLength(0);
      // Not this extension's: the keys fall through to the capture's own Enter / Backspace handling, which
      // never adds or removes a row.
      press(editor, "Enter", MOD);
      press(editor, "Backspace", MOD);
      expect(tableRowAtSelection(editor.state)?.bodyRows).toBe(2);
      expect(ref.current!.serialize()).toBe(SOURCE);
    });

    it("an open menu survives the view turning read-only for a moment (a flush posting), its items disabled meanwhile (verify round 1)", async () => {
      const spy = vi.fn<SuggestSpy>();
      const ref = createRef<PmEditorHandle>();
      const view = (readOnly: boolean) => <PmEditor ref={ref} source={SOURCE} mode="suggest" onSuggestRow={spy} readOnly={readOnly} />;
      const { rerender } = await act(async () => render(view(false)));
      const editor = ref.current!.editor!;
      select(editor, textPos(editor.state.doc, "Raj") + 1);
      focusEditor(editor);
      expect(press(editor, "r", MOD)).toBe(true);
      expect(items()).toHaveLength(2);
      expect(document.activeElement).toBe(items()[0]);

      // Opening the menu blurred the view; a pending type-over flushes on blur and the editor is read-only while it posts.
      await act(async () => rerender(view(true)));
      expect(items()).toHaveLength(2);
      expect(document.activeElement).toBe(items()[0]);
      expect(items().map((el) => el.getAttribute("aria-disabled"))).toEqual(["true", "true"]);
      click(items()[0]!);
      expect(spy).not.toHaveBeenCalled();

      // The post finished: the same menu, enabled again.
      await act(async () => rerender(view(false)));
      expect(items()).toHaveLength(2);
      expect(items().map((el) => el.getAttribute("aria-disabled"))).toEqual([null, null]);
      click(items()[0]!);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0]).toBe("insert");

      // Read-only with nothing open: no button at all.
      select(editor, textPos(editor.state.doc, "Ana") + 1);
      await act(async () => rerender(view(true)));
      expect(menuButton()).toBeNull();
      expect(press(editor, "r", MOD)).toBe(false);
    });
  });
});
