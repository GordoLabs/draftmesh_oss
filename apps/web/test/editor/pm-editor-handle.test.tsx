// @vitest-environment jsdom
//
// #1461 U5.1: PmEditorHandle's memoized `serialize()`, the edit and
// re-projection events, and the imperative `adopt`. A keystroke serializes
// nothing (#1461 U5.4: there is no per-transaction markdown callback at all);
// `serialize()` does the work once per doc, and not at all for a doc no user
// edit has touched.

import { vi } from "vitest";

// Count every serializeDocument call PmEditor makes, and let a test make it
// throw.
const serializeSpy = vi.hoisted(() => ({ calls: 0, throwNext: null as Error | null }));
vi.mock("../../src/editor/pm/pm-serialize", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/editor/pm/pm-serialize")>();
  return {
    ...original,
    serializeDocument: (...args: Parameters<typeof original.serializeDocument>) => {
      serializeSpy.calls += 1;
      if (serializeSpy.throwNext !== null) throw serializeSpy.throwNext;
      return original.serializeDocument(...args);
    },
  };
});

import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import { PmSerializeError } from "../../src/editor/pm/pm-block-serialize";
import { hasPendingBlocks } from "../../src/editor/pm/pm-hydrate";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { getDocString, pmTypeText, tryGetPmHandle } from "../pm-test-utils";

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

beforeEach(() => {
  serializeSpy.calls = 0;
  serializeSpy.throwNext = null;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SOURCE = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n\n- a\n- b\n";

/** Mount and let Tiptap's deferred `create` (onCreate) fire. */
async function mount(props: Parameters<typeof PmEditor>[0]) {
  const ref = createRef<PmEditorHandle>();
  const result = await act(async () => render(<PmEditor ref={ref} {...props} />));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  return { ref, handle: ref.current!, editor: ref.current!.editor!, ...result };
}

describe("#1461 U5.1 PmEditorHandle.serialize", () => {
  it("an untouched doc returns its source without serializing", async () => {
    const { handle } = await mount({ source: SOURCE });
    serializeSpy.calls = 0;
    expect(handle.isEdited()).toBe(false);
    expect(handle.serialize()).toBe(SOURCE);
    expect(handle.serialize()).toBe(SOURCE);
    expect(serializeSpy.calls).toBe(0);
    // #1461 U5.4: the alias is gone.
    expect("getMarkdown" in handle).toBe(false);
  });

  it("a keystroke serializes nothing, even with onEdited subscribed; two calls on one doc serialize once", async () => {
    const onEdited = vi.fn();
    const { handle } = await mount({ source: SOURCE, onEdited });
    serializeSpy.calls = 0;
    pmTypeText(" More", { at: { after: "First paragraph." } });
    pmTypeText("!", { at: "end" });
    expect(serializeSpy.calls).toBe(0);
    expect(onEdited).toHaveBeenCalledTimes(2);
    expect(handle.isEdited()).toBe(true);
    const first = handle.serialize();
    const second = handle.serialize();
    expect(first).toBe("# Title\n\nFirst paragraph. More\n\nSecond paragraph.\n\n- a\n- b!\n");
    expect(second).toBe(first);
    expect(serializeSpy.calls).toBe(1);
  });

  it("after an edit, serialize() equals serializeDocument over the parse and moves the committed source", async () => {
    const { handle, editor } = await mount({ source: SOURCE });
    pmTypeText(" & <b>*x*</b>", { at: { after: "Second paragraph." } });
    const expected = serializeDocument(handle.getParse(), editor.state.doc);
    expect(expected).toContain("Second paragraph.");
    expect(handle.serialize()).toBe(expected);
    expect(handle.committedSource()).toBe(expected);
  });

  it("edit then undo serializes to the source", async () => {
    const { handle, editor } = await mount({ source: SOURCE });
    pmTypeText("XYZ", { at: { after: "First" } });
    expect(handle.serialize()).not.toBe(SOURCE);
    act(() => {
      editor.commands.undo();
    });
    expect(handle.serialize()).toBe(SOURCE);
  });

  it("a thrown PmSerializeError returns null and reports once per doc", async () => {
    const errors: unknown[] = [];
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { handle } = await mount({ source: SOURCE, onSerializeError: (err) => errors.push(err) });
    pmTypeText("X", { at: "end" });
    serializeSpy.throwNext = new PmSerializeError("node", "mystery", "no handler");
    expect(handle.serialize()).toBeNull();
    expect(handle.serialize()).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(PmSerializeError);
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    // A new doc is a new key: it serializes (and here succeeds) again.
    serializeSpy.throwNext = null;
    pmTypeText("Y", { at: "end" });
    expect(handle.serialize()).toBe("# Title\n\nFirst paragraph.\n\nSecond paragraph.\n\n- a\n- bXY\n");
    expect(errors).toHaveLength(1);
  });
});

describe("#1461 U5.1 isEdited / onEdited", () => {
  // Over the 16 KB eager budget, so blocks start pending and hydrate.
  const LARGE =
    Array.from({ length: 1200 }, (_, i) =>
      i % 5 === 0 ? `- item ${i} with *emphasis*\n- second ${i}` : `Paragraph ${i} with **bold** text.`
    ).join("\n\n") + "\n";

  it("hydration neither sets isEdited nor fires onEdited", async () => {
    const onEdited = vi.fn();
    const { handle, container } = await mount({ source: LARGE, onEdited });
    expect(hasPendingBlocks(handle.getParse())).toBe(true);
    await waitFor(() => expect(container.querySelector("[data-pending-block]")).toBeNull(), { timeout: 10_000 });
    expect(hasPendingBlocks(handle.getParse())).toBe(false);
    expect(onEdited).not.toHaveBeenCalled();
    expect(handle.isEdited()).toBe(false);
    serializeSpy.calls = 0;
    expect(handle.serialize()).toBe(LARGE);
    expect(serializeSpy.calls).toBe(0);
  });

  it("a user edit fires onEdited; a mode change and a re-projection do not", async () => {
    const onEdited = vi.fn();
    const { handle, ref, rerender } = await mount({ source: SOURCE, onEdited });
    await act(async () => {
      rerender(<PmEditor ref={ref} source={SOURCE} onEdited={onEdited} mode="view" />);
    });
    await act(async () => {
      rerender(<PmEditor ref={ref} source={SOURCE} onEdited={onEdited} mode="edit" />);
    });
    expect(onEdited).not.toHaveBeenCalled();
    pmTypeText("X", { at: "end" });
    expect(onEdited).toHaveBeenCalledTimes(1);
    act(() => handle.adopt("Fresh.\n"));
    expect(onEdited).toHaveBeenCalledTimes(1);
    expect(handle.isEdited()).toBe(false);
  });

  it("#1486: a selection-only transaction that a plugin appends a doc change to is not a user edit", async () => {
    const onEdited = vi.fn();
    const { handle, editor } = await mount({ source: SOURCE, onEdited });
    const sizeBefore = editor.state.doc.content.size;
    // The first transaction after the mount gets TrailingNode's empty
    // paragraph after the final list appended to it.
    act(() => {
      editor.commands.setTextSelection(2);
    });
    expect(editor.state.doc.content.size).toBeGreaterThan(sizeBefore);
    expect(onEdited).not.toHaveBeenCalled();
    // The doc did change, so serialize reads it — and it still stands for
    // the source.
    expect(handle.isEdited()).toBe(true);
    expect(handle.serialize()).toBe(SOURCE);
    pmTypeText("X", { at: "end" });
    expect(onEdited).toHaveBeenCalledTimes(1);
  });
});

describe("#1461 U5.1 Suggest", () => {
  it("returns the committed source while pending marks exist", async () => {
    const { handle, editor } = await mount({ source: SOURCE, mode: "suggest" });
    pmTypeText(" typed", { at: { after: "First paragraph." } });
    expect(scanPendingRegions(editor.state.doc).length).toBeGreaterThan(0);
    expect(handle.isEdited()).toBe(true);
    expect(handle.serialize()).toBe(SOURCE);
    expect(handle.committedSource()).toBe(SOURCE);
  });

  it("entering Suggest snapshots the committed source from the Edit doc", async () => {
    const { handle, ref, rerender } = await mount({ source: SOURCE });
    pmTypeText("!", { at: { after: "Title" } });
    // No serialize ran yet: the committed source is still the projection's.
    expect(handle.committedSource()).toBe(SOURCE);
    await act(async () => {
      rerender(<PmEditor ref={ref} source={SOURCE} mode="suggest" />);
    });
    const edited = "# Title!\n\nFirst paragraph.\n\nSecond paragraph.\n\n- a\n- b\n";
    expect(handle.committedSource()).toBe(edited);
    pmTypeText(" more", { at: { after: "Second paragraph." } });
    expect(handle.serialize()).toBe(edited);
  });
});

describe("#1461 U5.1 adopt", () => {
  it("adopt(sameAsLastProjected) after an edit still re-projects (the prevSourceRef trap)", async () => {
    const onReprojected = vi.fn();
    const { handle, editor } = await mount({ source: SOURCE, onReprojected });
    pmTypeText("LOCAL", { at: "end" });
    expect(editor.state.doc.textContent).toContain("LOCAL");
    act(() => handle.adopt(SOURCE));
    expect(editor.state.doc.textContent).not.toContain("LOCAL");
    expect(handle.isEdited()).toBe(false);
    serializeSpy.calls = 0;
    expect(handle.serialize()).toBe(SOURCE);
    expect(serializeSpy.calls).toBe(0);
    // The fast path is sound: whatever a plugin appended to the
    // re-projection (TrailingNode's empty paragraph after the final list)
    // still serializes to the source.
    expect(serializeDocument(handle.getParse(), editor.state.doc)).toBe(SOURCE);
    expect(onReprojected).toHaveBeenCalledWith(SOURCE);
  });

  it("adopt(x, {undoable: true}) is one undo step", async () => {
    const { handle, editor } = await mount({ source: SOURCE });
    pmTypeText("A", { at: "end" });
    const typed = handle.serialize();
    const next = "# Combined\n\nA new body.\n";
    act(() => handle.adopt(next, { undoable: true }));
    expect(handle.serialize()).toBe(next);
    expect(handle.committedSource()).toBe(next);
    act(() => {
      editor.commands.undo();
    });
    expect(handle.serialize()).toBe(typed);
    act(() => {
      editor.commands.undo();
    });
    expect(handle.serialize()).toBe(SOURCE);
  });

  it("a plain adopt stays out of the undo history", async () => {
    const { handle, editor } = await mount({ source: SOURCE });
    act(() => handle.adopt("Adopted.\n"));
    expect(editor.can().undo()).toBe(false);
    expect(handle.serialize()).toBe("Adopted.\n");
  });

  it("onReprojected fires with the source on every adopt", async () => {
    const onReprojected = vi.fn();
    const { handle } = await mount({ source: SOURCE, onReprojected });
    act(() => handle.adopt("One.\n"));
    expect(onReprojected).toHaveBeenLastCalledWith("One.\n");
    act(() => handle.adopt("Two.\n"));
    expect(onReprojected).toHaveBeenLastCalledWith("Two.\n");
    expect(onReprojected).toHaveBeenCalledTimes(2);
    expect(handle.serialize()).toBe("Two.\n");
  });

  it("#1461 U5.5: `source` is read at mount only — a later prop change projects nothing", async () => {
    const onReprojected = vi.fn();
    const { handle, ref, rerender } = await mount({ source: SOURCE, onReprojected });
    await act(async () => {
      rerender(<PmEditor ref={ref} source={"Other.\n"} onReprojected={onReprojected} />);
    });
    expect(onReprojected).not.toHaveBeenCalled();
    expect(handle.serialize()).toBe(SOURCE);
  });
});

describe("#1461 U5.1 test hooks", () => {
  it("__pmHandle backs getDocString", async () => {
    const { container } = await mount({ source: SOURCE });
    expect(tryGetPmHandle(container)).not.toBeNull();
    expect(getDocString(container)).toBe(SOURCE);
    pmTypeText("Q", { at: "end" }, container);
    expect(getDocString(container)).toBe("# Title\n\nFirst paragraph.\n\nSecond paragraph.\n\n- a\n- bQ\n");
  });
});
