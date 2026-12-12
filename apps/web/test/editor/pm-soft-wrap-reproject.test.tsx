// @vitest-environment jsdom
//
// Issue #1589 (defect A): an Enter at a soft wrap records the consumed "\n"
// in the right paragraph's session-only `mdSoftWrapBefore` (#1180,
// pm-soft-wrap-join.ts), and the rejoin writes it back. A re-projection
// between the split and the rejoin — `handle.adopt`, reached after a save by
// DocumentView's external-change adopt (AT-35) whenever the refreshed bytes
// differ anywhere from the editor's, by a marker op's canonical bytes, or by a
// restamp refresh — replaced the whole doc with a fresh parse, which never
// carries the attribute. The rejoin then saved `*type*;hourly-by-design`.
//
// These specs mount the real PmEditor, split through the keymap the way a
// keystroke does, adopt exactly the way DocumentView does, then rejoin.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(() => cleanup());

const SOURCE =
  "# Architecture\n\nRetries are per connector *type*;\nhourly-by-design jobs back off.\n\nTail paragraph.\n";
/** What the split at the wrap saves (v5 in the issue). */
const SPLIT =
  "# Architecture\n\nRetries are per connector *type*;\n\nhourly-by-design jobs back off.\n\nTail paragraph.\n";

async function mount(source: string): Promise<{ handle: PmEditorHandle; editor: Editor }> {
  const ref = createRef<PmEditorHandle>();
  await act(async () => render(<PmEditor ref={ref} source={source} mode="edit" />));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  return { handle: ref.current!, editor: ref.current!.editor! };
}

/** The doc position just before the first occurrence of `needle` in the PM text. */
function posOf(e: Editor, needle: string): number {
  let found = -1;
  e.state.doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (!node.isText) return true;
    const at = node.text!.indexOf(needle);
    if (at >= 0) found = pos + at;
    return found < 0;
  });
  if (found < 0) throw new Error(`no ${JSON.stringify(needle)} in the doc`);
  return found;
}

/** Caret at `pos`, then a structural key through the view's keymap, as a keystroke. */
function press(e: Editor, pos: number, name: "Enter" | "Backspace" | "Delete"): void {
  act(() => {
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, pos)));
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
    expect(e.view.someProp("handleKeyDown", (handler) => handler(e.view, event))).toBe(true);
  });
}

/** Split at the soft wrap (caret right after `*type*;`) and check what that saves. */
function splitAtWrap(handle: PmEditorHandle, e: Editor): void {
  press(e, posOf(e, "\n"), "Enter");
  expect(handle.serialize()).toBe(SPLIT);
}

function adopt(handle: PmEditorHandle, content: string): void {
  act(() => handle.adopt(content));
}

describe("issue #1589 — a re-projection between a split and its rejoin keeps the recorded soft wrap", () => {
  it("adopting the saved bytes themselves, then Backspace, restores the original bytes", async () => {
    const { handle, editor: e } = await mount(SOURCE);
    splitAtWrap(handle, e);
    adopt(handle, SPLIT);
    press(e, posOf(e, "hourly"), "Backspace");

    expect(handle.serialize()).toBe(SOURCE);
  });

  it("adopting bytes changed elsewhere (another writer's edit), then Backspace, restores the wrap", async () => {
    const { handle, editor: e } = await mount(SOURCE);
    splitAtWrap(handle, e);
    adopt(handle, SPLIT.replace("Tail paragraph.", "Tail paragraph, edited elsewhere."));
    press(e, posOf(e, "hourly"), "Backspace");

    expect(handle.serialize()).toBe(SOURCE.replace("Tail paragraph.", "Tail paragraph, edited elsewhere."));
  });

  it("adopting bytes with a block inserted above the split, then Delete at the first fragment's end, restores the wrap", async () => {
    const { handle, editor: e } = await mount(SOURCE);
    splitAtWrap(handle, e);
    adopt(handle, SPLIT.replace("# Architecture\n\n", "# Architecture\n\nA new intro.\n\n"));
    // The first fragment ends in the ";" after the emphasis.
    press(e, posOf(e, ";") + 1, "Delete");

    expect(handle.serialize()).toBe(SOURCE.replace("# Architecture\n\n", "# Architecture\n\nA new intro.\n\n"));
  });

  it("blockquote: split, Backspace lifts the paragraph out, adopt, Backspace rejoins with the wrap", async () => {
    // The rejoin partner sits under a different parent (the quote's last
    // paragraph), so "the textblock before it" is matched across parents.
    const quoted = "> Owner: Maya.\n> Reviewed by Claude.\n\nTail paragraph.\n";
    const { handle, editor: e } = await mount(quoted);
    press(e, posOf(e, "\n"), "Enter");
    press(e, posOf(e, "Reviewed"), "Backspace");
    const lifted = handle.serialize()!;
    expect(lifted).toBe("> Owner: Maya.\n\nReviewed by Claude.\n\nTail paragraph.\n");
    adopt(handle, lifted.replace("Tail paragraph.", "Tail, edited elsewhere."));
    press(e, posOf(e, "Reviewed"), "Backspace");

    expect(handle.serialize()).toBe(quoted.replace("Tail paragraph.", "Tail, edited elsewhere."));
  });

  it("the recorded paragraph changed in the adopted bytes: the rejoin adds no wrap", async () => {
    const { handle, editor: e } = await mount(SOURCE);
    splitAtWrap(handle, e);
    const changed = SPLIT.replace("hourly-by-design jobs", "hourly jobs");
    adopt(handle, changed);
    press(e, posOf(e, "hourly"), "Backspace");

    expect(handle.serialize()).toBe(
      "# Architecture\n\nRetries are per connector *type*;hourly jobs back off.\n\nTail paragraph.\n"
    );
  });

  it("the left fragment changed in the adopted bytes: the rejoin adds no wrap", async () => {
    const { handle, editor: e } = await mount(SOURCE);
    splitAtWrap(handle, e);
    adopt(handle, SPLIT.replace("per connector", "per source"));
    press(e, posOf(e, "hourly"), "Backspace");

    expect(handle.serialize()).toBe(
      "# Architecture\n\nRetries are per source *type*;hourly-by-design jobs back off.\n\nTail paragraph.\n"
    );
  });

  it("the boundary is gone in the adopted bytes (already rejoined elsewhere): nothing is recorded", async () => {
    const { handle, editor: e } = await mount(SOURCE);
    splitAtWrap(handle, e);
    adopt(handle, SOURCE);

    e.state.doc.descendants((node) => {
      expect(node.attrs["mdSoftWrapBefore"] ?? "").toBe("");
    });
    expect(handle.serialize()).toBe(SOURCE);
  });

  it("a fresh parse of the same bytes never records a wrap: two paragraphs that were never one still glue", async () => {
    // The guard's invariant: md-to-pm never sets the attribute from source.
    const { handle, editor: e } = await mount(SPLIT);
    adopt(handle, SPLIT);
    press(e, posOf(e, "hourly"), "Backspace");

    expect(handle.serialize()).toBe(
      "# Architecture\n\nRetries are per connector *type*;hourly-by-design jobs back off.\n\nTail paragraph.\n"
    );
  });
});
