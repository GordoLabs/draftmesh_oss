// @vitest-environment jsdom
//
// #1460 U4 (spec D5, §7 item 10): View, Suggest and Edit are modes of ONE
// mounted PmEditor. A `mode` prop change reconfigures the live editor in
// place — never a remount — and undo never replays a step across the Suggest
// boundary.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import type { Editor } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import type { Node as PMNode } from "@tiptap/pm/model";

import { PmEditor, type PmEditorHandle, type PmEditorProps } from "../../src/editor/pm/pm-editor";
import type { PmMode } from "../../src/editor/pm/pm-mode";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { createDocRefResolver } from "../../src/workspaces/doc-ref-resolver";
import { detectMac } from "../../src/ui/document-commands";

// jsdom has no layout engine — same minimal polyfills as the other PM tests.
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({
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

const IS_MAC = detectMac();

type MountProps = Omit<PmEditorProps, "mode"> & { mode: PmMode };

async function mount(props: MountProps): Promise<{
  ref: React.RefObject<PmEditorHandle | null>;
  editor: Editor;
  setMode: (mode: PmMode) => Promise<void>;
}> {
  const ref = createRef<PmEditorHandle>();
  let current = props;
  const view = (p: MountProps) => <PmEditor ref={ref} {...p} />;
  const result = await act(async () => render(view(current)));
  const editor = ref.current?.editor;
  if (!editor) throw new Error("editor did not mount");
  return {
    ref,
    editor,
    setMode: async (mode) => {
      current = { ...current, mode };
      await act(async () => result.rerender(view(current)));
    },
  };
}

function hasPendingMarks(doc: PMNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.marks.some((m) => m.type.name === "suggestIns" || m.type.name === "suggestDel")) found = true;
    return !found;
  });
  return found;
}

/** Type `text` at `pos` the way a keystroke reaches the view's text-input props. */
function typeAt(editor: Editor, pos: number, text: string): void {
  const view = editor.view;
  act(() => {
    const handled = view.someProp("handleTextInput", (f) =>
      f(view, pos, pos, text, () => view.state.tr.insertText(text, pos, pos))
    );
    if (handled !== true) view.dispatch(view.state.tr.insertText(text, pos, pos));
  });
}

function click(editor: Editor, pos: number, modifier = false): boolean {
  const event = new MouseEvent("mouseup", {
    button: 0,
    metaKey: modifier && IS_MAC,
    ctrlKey: modifier && !IS_MAC,
  });
  const view = editor.view;
  return view.someProp("handleClick", (f) => f(view, pos, event)) === true;
}

const SOURCE = "Hello world\n";

describe("PmEditor: one mounted editor, a live mode", () => {
  it("edit → suggest → edit → view → edit keeps the same Editor instance and the same doc", async () => {
    const onReady = vi.fn();
    const m = await mount({ source: SOURCE, mode: "edit", onReady });
    const doc = m.editor.state.doc;
    for (const mode of ["suggest", "edit", "view", "edit"] as const) {
      await m.setMode(mode);
      expect(m.ref.current?.editor).toBe(m.editor);
      expect(m.editor.isDestroyed).toBe(false);
      // A mode change is a doc-unchanged meta transaction, never a re-projection.
      expect(m.editor.state.doc).toBe(doc);
    }
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(m.ref.current?.serialize()).toBe(SOURCE);
  });

  it("is not editable in view, and editable again in edit and suggest", async () => {
    const m = await mount({ source: SOURCE, mode: "view" });
    expect(m.editor.isEditable).toBe(false);
    expect(m.editor.view.editable).toBe(false);
    // The root stays focusable, as on the readOnly path.
    expect(m.editor.view.dom.getAttribute("tabindex")).toBe("-1");
    await m.setMode("edit");
    expect(m.editor.view.editable).toBe(true);
    await m.setMode("suggest");
    expect(m.editor.view.editable).toBe(true);
    await m.setMode("view");
    expect(m.editor.view.editable).toBe(false);
  });

  it("readOnly still wins over an editable mode", async () => {
    const m = await mount({ source: SOURCE, mode: "edit", readOnly: true });
    expect(m.editor.view.editable).toBe(false);
  });

  it("suggest captures typing as pending marks; edit, on the same editor, writes it plainly", async () => {
    const m = await mount({ source: SOURCE, mode: "suggest" });
    typeAt(m.editor, 7, "X");
    expect(scanPendingRegions(m.editor.state.doc).length).toBe(1);
    // Stripped serialization: nothing pending ever reaches the buffer.
    expect(m.ref.current?.serialize()).toBe(SOURCE);

    m.ref.current!.leaveSuggest();
    await m.setMode("edit");
    typeAt(m.editor, 7, "Y");
    expect(hasPendingMarks(m.editor.state.doc)).toBe(false);
    expect(m.ref.current?.serialize()).toBe("Hello Yworld\n");

    // And back: Suggest captures again on the same instance.
    await m.setMode("suggest");
    typeAt(m.editor, 1, "Z");
    expect(scanPendingRegions(m.editor.state.doc).length).toBe(1);
    expect(m.ref.current?.serialize()).toBe("Hello Yworld\n");
  });

  it("leaveSuggest flushes, then strips every pending mark without reporting a user edit", async () => {
    const onEdited = vi.fn();
    const onSuggestFlush = vi.fn();
    const m = await mount({ source: SOURCE, mode: "suggest", onEdited, onSuggestFlush });
    typeAt(m.editor, 7, "X");
    // Strike "world" too, so both kinds of pending mark are in the doc.
    const from = m.editor.state.doc.textContent.indexOf("world") + 1;
    act(() => {
      m.editor.commands.setTextSelection({ from, to: from + "world".length });
    });
    act(() => {
      const view = m.editor.view;
      view.someProp("handleKeyDown", (f) => f(view, new KeyboardEvent("keydown", { key: "Delete" })));
    });
    expect(m.editor.state.doc.textContent).toBe("Hello Xworld");
    expect(scanPendingRegions(m.editor.state.doc).length).toBeGreaterThan(0);
    const edits = onEdited.mock.calls.length;
    expect(edits).toBeGreaterThan(0);
    const depth = undoDepth(m.editor.state);
    onSuggestFlush.mockClear();

    act(() => m.ref.current!.leaveSuggest());

    expect(onSuggestFlush).toHaveBeenCalledTimes(1);
    expect(onSuggestFlush.mock.calls[0]![1]).toBe("imperative");
    expect(hasPendingMarks(m.editor.state.doc)).toBe(false);
    expect(m.editor.state.doc.textContent).toBe("Hello world");
    expect(onEdited.mock.calls.length).toBe(edits);
    // Not an undo step.
    expect(undoDepth(m.editor.state)).toBe(depth);
    // Nothing pending: a second call is a no-op.
    const doc = m.editor.state.doc;
    act(() => m.ref.current!.leaveSuggest());
    expect(m.editor.state.doc).toBe(doc);
  });

  it("undo after suggest → edit cannot replay a Suggest-era step", async () => {
    const m = await mount({ source: SOURCE, mode: "suggest" });
    typeAt(m.editor, 7, "X");
    expect(undoDepth(m.editor.state)).toBeGreaterThan(0);

    act(() => m.ref.current!.leaveSuggest());
    await m.setMode("edit");

    expect(undoDepth(m.editor.state)).toBe(0);
    let undone = true;
    act(() => {
      undone = m.editor.commands.undo();
    });
    expect(undone).toBe(false);
    expect(m.editor.state.doc.textContent).toBe("Hello world");
    expect(m.ref.current?.serialize()).toBe(SOURCE);
  });

  it("undo after edit → suggest cannot replay an Edit-era step; a View visit between two Edit stretches keeps it", async () => {
    const m = await mount({ source: SOURCE, mode: "edit" });
    typeAt(m.editor, 7, "Y");
    expect(undoDepth(m.editor.state)).toBe(1);

    await m.setMode("view");
    await m.setMode("edit");
    expect(undoDepth(m.editor.state)).toBe(1);

    await m.setMode("suggest");
    expect(undoDepth(m.editor.state)).toBe(0);
    act(() => {
      m.editor.commands.undo();
    });
    expect(m.editor.state.doc.textContent).toBe("Hello Yworld");
  });

  it("follows a reference on a plain click in view and suggest, and only on ⌘/Ctrl-click in edit", async () => {
    const onFollowLink = vi.fn(() => true);
    const m = await mount({
      source: "See notes.md today.\n",
      mode: "view",
      docRefResolver: createDocRefResolver({ docs: [{ path: "notes.md" }], complete: true }),
      docRefFromPath: "index.md",
      onFollowLink,
    });
    const pos = m.editor.state.doc.textContent.indexOf("notes.md") + 1 + 3;
    const title = (): string | null =>
      m.editor.view.dom.querySelector(".dm-autolink")?.getAttribute("title") ?? null;

    expect(title()).toBe("Open");
    expect(click(m.editor, pos)).toBe(true);
    expect(onFollowLink).toHaveBeenLastCalledWith("/notes.md");

    await m.setMode("edit");
    onFollowLink.mockClear();
    expect(title()).toBe(IS_MAC ? "⌘-click to open" : "Ctrl-click to open");
    expect(click(m.editor, pos)).toBe(false);
    expect(onFollowLink).not.toHaveBeenCalled();
    expect(click(m.editor, pos, true)).toBe(true);
    expect(onFollowLink).toHaveBeenCalledWith("/notes.md");

    await m.setMode("suggest");
    onFollowLink.mockClear();
    expect(title()).toBe("Open");
    expect(click(m.editor, pos)).toBe(true);
    expect(onFollowLink).toHaveBeenCalledWith("/notes.md");
  });
});
