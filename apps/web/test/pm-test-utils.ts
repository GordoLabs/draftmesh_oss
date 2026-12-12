// jsdom-only test helper for driving the live PM (Tiptap) editor imperatively
// when it's mounted several context layers down (e.g. inside DocumentView)
// and no ref can be threaded to it directly.
//
// Mirrors cm-test-utils.ts's `__cmView` convention: pm-editor.tsx attaches
// the live `Editor` instance to its own contentEditable DOM node as a plain
// `__pmEditor` property (never a module-level global — scoped to that exact
// DOM node) once the editor is ready, and (#1461 U5.1) its `PmEditorHandle`
// beside it as `__pmHandle`. Tests that hold a `PmEditorHandle` ref directly
// (most PmEditor unit tests) don't need this — it exists for full-`<App/>`
// integration tests that render DocumentView and cannot thread a ref down to
// the PmEditor it mounts internally.

import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect } from "vitest";

import type { PmEditorHandle } from "../src/editor/pm/pm-editor";
import { rememberMode } from "../src/ui/doc-mode-memory";
import { getCmView, tryGetCmView } from "./cm-test-utils";

interface PmHostElement extends HTMLElement {
  __pmEditor?: Editor;
  __pmHandle?: PmEditorHandle;
}

/** Locate the live PM `Editor` mounted somewhere under `container` (defaults
 *  to the whole `document`). Throws if none is mounted, so a test that
 *  mis-times this call fails loudly rather than silently no-oping on
 *  `undefined`. */
export function getPmEditor(container: ParentNode = document): Editor {
  const host = container.querySelector<PmHostElement>(".ProseMirror");
  if (host?.__pmEditor == null) {
    throw new Error("getPmEditor: no live PM Editor found — is PmEditor mounted?");
  }
  return host.__pmEditor;
}

/** Same as getPmEditor, but returns null instead of throwing (for call sites
 *  that need to poll via `waitFor` until the editor mounts). */
export function tryGetPmEditor(container: ParentNode = document): Editor | null {
  const host = container.querySelector<PmHostElement>(".ProseMirror");
  return host?.__pmEditor ?? null;
}

/** #1461 U5.1: the live `PmEditorHandle` under `container`, or null. */
export function tryGetPmHandle(container: ParentNode = document): PmEditorHandle | null {
  const host = container.querySelector<PmHostElement>(".ProseMirror");
  return host?.__pmHandle ?? null;
}

/**
 * #1461 U5.1: the document string as the editor in front stands for it —
 * `serialize()` of the mounted PM editor (Read, Suggest, Edit), else the CM6
 * buffer (Code). Throws when neither is mounted, or when serialization failed
 * (`serialize()` returned null), so a test never compares against a
 * placeholder.
 */
export function getDocString(container: ParentNode = document): string {
  const handle = tryGetPmHandle(container);
  if (handle !== null) {
    const markdown = handle.serialize();
    if (markdown === null) throw new Error("getDocString: PmEditor serialize() failed (returned null)");
    return markdown;
  }
  if (tryGetCmView(container) === null) {
    throw new Error("getDocString: neither a PmEditor nor a CM6 editor is mounted");
  }
  return getCmView(container).state.doc.toString();
}

/** The PM position just after the first occurrence of `needle` inside one text node. */
function positionAfterText(doc: PMNode, needle: string): number {
  const found: { pos: number | null } = { pos: null };
  doc.descendants((node, pos) => {
    if (found.pos !== null) return false;
    if (!node.isText) return true;
    const index = (node.text ?? "").indexOf(needle);
    if (index >= 0) found.pos = pos + index + needle.length;
    return false;
  });
  if (found.pos === null) throw new Error(`pmTypeText: no text node contains ${JSON.stringify(needle)}`);
  return found.pos;
}

/**
 * The end of the last textblock that holds content — the editor appends an
 * empty trailing paragraph after some edits (after a list, a code block),
 * which serializes to nothing and is not where "the end of the text" is.
 * Falls back to the last textblock when every one is empty.
 */
function positionAtEnd(doc: PMNode): number {
  const end: { pos: number | null; filled: number | null } = { pos: null, filled: null };
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    end.pos = pos + 1 + node.content.size;
    if (node.content.size > 0) end.filled = end.pos;
    return false;
  });
  const pos = end.filled ?? end.pos;
  if (pos === null) throw new Error("pmTypeText: the document has no textblock to type into");
  return pos;
}

/**
 * #1461 U5.1: type `text` into the live PM editor as a user edit (an
 * ordinary transaction, so `onEdited` fires and `isEdited()` turns true).
 * `at: "end"` types at the end of the last non-empty textblock; `{ after }` right after
 * the first occurrence of that string within one text node. The text is
 * inserted as a text node — never parsed as HTML — so `<`, `&` and `*` stay
 * literal.
 */
export function pmTypeText(
  text: string,
  { at }: { at: "end" | { after: string } },
  container: ParentNode = document
): void {
  const editor = getPmEditor(container);
  const pos = at === "end" ? positionAtEnd(editor.state.doc) : positionAfterText(editor.state.doc, at.after);
  act(() => {
    editor.commands.insertContentAt(pos, { type: "text", text });
  });
}

/**
 * #1461 U5.1: switch a mounted DocumentView to Code (the "Source" button in
 * its inline mode group — not the compact mode menu) and wait until the CM6
 * Code view is in front (PM unmounts in Code).
 */
export async function switchToCode(): Promise<void> {
  const group = screen.getByRole("group", { name: "Document mode" });
  fireEvent.click(within(group).getByRole("button", { name: "Source" }));
  await waitFor(() => {
    expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe("code");
    expect(tryGetCmView()).not.toBeNull();
  });
}

/**
 * #1461 U5.5: wait for the loaded document's surface — ProseMirror's
 * `pm-host` in Read, Suggest and Edit, CodeMirror's `cm-host` in Code (or a
 * non-markdown format). Only one of them is ever mounted; a doc remembered in
 * Code reopens in Code.
 */
export async function findDocSurface(): Promise<Element> {
  return waitFor(() => {
    const pm = document.querySelector('[data-testid="pm-host"]');
    if (pm !== null) {
      // The wrapper mounts a commit before the editor is ready.
      if (tryGetPmHandle(pm) === null) throw new Error("findDocSurface: PmEditor not ready yet");
      return pm;
    }
    const cm = document.querySelector('[data-testid="cm-host"]');
    if (cm === null) throw new Error("findDocSurface: neither pm-host nor cm-host is mounted");
    return cm;
  });
}

/**
 * #1461 U5.2: make the CM6 buffer the live surface before a test types into
 * it. The buffer is live only in Code: Read, Suggest and Edit are the
 * ProseMirror view, and nothing mirrors the hidden buffer into it any more, so
 * a dispatch into it there would change nothing the document stands for.
 * Switches through the overflow menu's "View markdown source" (Code's door on
 * a markdown document) unless already in Code. Synchronous — `fireEvent`
 * runs in act — so it holds under fake timers too.
 */
export function ensureCodeView(): void {
  const indicator = (): string | null | undefined =>
    document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator");
  if (indicator() === "code") return;
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "View markdown source" }));
  // A signed document (or one with open guest comments) asks first (#741 D12).
  const editAnyway = screen.queryByRole("button", { name: "Edit anyway" });
  if (editAnyway !== null) fireEvent.click(editAnyway);
  expect(indicator()).toBe("code");
}

/**
 * #1461 U5.2: undo `ensureCodeView`'s session mode memory for these
 * documents (doc-mode-memory.ts is module-level), so a later case in the same
 * file opens them in Read again. Call from `afterEach`.
 */
export function forgetCodeView(ws: string, paths: readonly string[]): void {
  for (const path of paths) rememberMode(ws, path, "view");
}
