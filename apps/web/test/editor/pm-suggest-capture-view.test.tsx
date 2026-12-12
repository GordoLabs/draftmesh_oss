// @vitest-environment jsdom
//
// Phase 2b view-props wiring coverage: drives real input gestures (keydown,
// text input, cut, paste, drop) against a live PmEditor mounted with
// `capture="suggest"`, and confirms the resulting doc/telemetry shape.
// Mirrors pm-suggestion-decor.test.tsx's jsdom setup/PmEditor-via-ref
// conventions. `capture` is unreachable from document-view.tsx — this test
// file, not the shipped app, is what exercises it (mirrors how the Phase 2a
// scaffold kept PmEditor itself unreachable until its own mount story).
//
// Mark checks below compare mark TYPE NAMES, never a separately-built
// `Schema` instance's `MarkType` objects: `PmEditor` constructs its own
// internal schema per mounted instance (via `getSchema(extensions)` in
// pm-editor.tsx), so a module-level `buildPmSchema()` here would produce
// distinct (if structurally identical) `MarkType` objects — and
// `MarkType.isInSet` compares by reference, not by name, so cross-schema
// comparisons silently always return false.

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Fragment, Slice } from "@tiptap/pm/model";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../../src/connection/telemetry";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Same minimal polyfills as
// pm-suggestion-decor.test.tsx / marker-chip-pm-node.test.tsx.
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

/** Recording Telemetry stub: captures every emitted (event, tags) pair in order. */
function recordingTelemetry(): {
  telemetry: Telemetry;
  events: { event: WebTelemetryEvent; tags?: TelemetryTags }[];
} {
  const events: { event: WebTelemetryEvent; tags?: TelemetryTags }[] = [];
  return {
    telemetry: {
      emit(event, tags) {
        events.push({ event, tags: tags as TelemetryTags | undefined });
      },
    },
    events,
  };
}

function hasMark(node: PMNode, name: string): boolean {
  return node.marks.some((mark) => mark.type.name === name);
}

/**
 * `EditorProps.handleTextInput`'s 5th `deflt` parameter is the "insert the
 * text unmodified" fallback a handler can call if it declines to intercept.
 * suggestCaptureViewPlugin's handler always fully handles the call (dispatches
 * its own transaction and returns true), so `deflt` is never invoked in these
 * tests — this placeholder exists purely to satisfy the parameter count.
 */
function unusedDeflt(): never {
  throw new Error("test setup: deflt should not be called — the capture handler always handles text input itself");
}

/** Compact mark-layout string, name-based (see the file-header note on why). */
function describeNode(node: PMNode): string {
  if (node.isText) {
    const text = node.text ?? "";
    if (hasMark(node, "suggestIns")) return `[ins:"${text}"]`;
    if (hasMark(node, "suggestDel")) return `[del:"${text}"]`;
    return text;
  }
  let out = "";
  node.content.forEach((child) => {
    out += describeNode(child);
  });
  return out;
}

function describeDoc(doc: PMNode): string {
  const blocks: string[] = [];
  doc.forEach((child) => blocks.push(describeNode(child)));
  return blocks.join("¶");
}

async function mountEditor(props: {
  source?: string;
  mode?: "suggest";
  telemetry?: Telemetry;
}): Promise<{ ref: React.RefObject<PmEditorHandle | null> }> {
  const ref = createRef<PmEditorHandle>();
  await act(async () =>
    render(
      <PmEditor
        ref={ref}
        source={props.source ?? "Hello world\n"}
        mode={props.mode}
        telemetry={props.telemetry}
      />
    )
  );
  return { ref };
}

describe("pm-suggest-capture view wiring", () => {
  it("(1) Backspace after original text del-marks it; text stays in the doc", async () => {
    const { ref } = await mountEditor({ mode: "suggest" });
    const editor = ref.current!.editor!;

    // "Hello world": caret after "Hello" (pos 6, right after the 'o').
    act(() => {
      editor.commands.setTextSelection(6);
    });
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Backspace" });
    });

    expect(describeDoc(editor.state.doc)).toBe('Hell[del:"o"] world');
  });

  it("(2) handleTextInput ins-marks typed text; type-over a selection strikes-then-inserts", async () => {
    const { ref } = await mountEditor({ mode: "suggest" });
    const editor = ref.current!.editor!;

    act(() => {
      editor.view.someProp("handleTextInput", (f) => f(editor.view, 7, 7, "X", unusedDeflt));
    });
    expect(describeDoc(editor.state.doc)).toBe('Hello [ins:"X"]world');

    // Type over "world" — now shifted one position later by the "X" insert.
    const from = editor.state.doc.textContent.indexOf("world") + 1; // +1: doc position 1 is the first character
    const to = from + "world".length;
    act(() => {
      editor.view.someProp("handleTextInput", (f) => f(editor.view, from, to, "earth", unusedDeflt));
    });
    expect(describeDoc(editor.state.doc)).toBe('Hello [ins:"X"][del:"world"][ins:"earth"]');
  });

  it("uses the current native caret when beforeinput beats selectionchange after pointer and End", async () => {
    const { ref } = await mountEditor({ source: "# Heading\n\nTarget paragraph\n", mode: "suggest" });
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.setTextSelection(1);
      editor.view.focus();
    });
    expect(editor.view.hasFocus()).toBe(true);
    expect(editor.state.selection.from).toBe(1);

    const target = editor.view.dom.querySelector("p")?.firstChild;
    if (!(target instanceof Text)) throw new Error("test setup: target paragraph text node missing");
    const native = document.getSelection();
    if (native === null) throw new Error("test setup: native Selection missing");
    const range = document.createRange();
    range.setStart(target, target.data.length);
    range.collapse(true);
    native.removeAllRanges();
    native.addRange(range);

    // ProseMirror's observer may already have queued its 20 ms fallback in
    // this event ordering. A plain `flush()` refuses to run in that state.
    (editor.view as unknown as { domObserver: { flushSoon(): void } }).domObserver.flushSoon();

    // Model selection is deliberately still stale: this is the failing
    // pointer -> End -> beforeinput ordering from issue #705, with no wait
    // and no synthetic selectionchange reconciliation in between.
    expect(editor.state.selection.from).toBe(1);

    const input = new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: "!",
    });
    act(() => {
      editor.view.dom.dispatchEvent(input);
    });

    expect(input.defaultPrevented).toBe(true);
    expect(describeDoc(editor.state.doc)).toBe('Heading¶Target paragraph[ins:"!"]');
    expect(scanPendingRegions(editor.state.doc)).toMatchObject([
      { blockIndex: 1, from: 26, to: 27, segments: [{ kind: "ins", text: "!" }] },
    ]);
  });

  it("uses the current native range for an immediate beforeinput type-over", async () => {
    const { ref } = await mountEditor({ source: "# Heading\n\nTarget paragraph\n", mode: "suggest" });
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.setTextSelection(1);
      editor.view.focus();
    });
    expect(editor.view.hasFocus()).toBe(true);

    const target = editor.view.dom.querySelector("p")?.firstChild;
    if (!(target instanceof Text)) throw new Error("test setup: target paragraph text node missing");
    const native = document.getSelection();
    if (native === null) throw new Error("test setup: native Selection missing");
    const range = document.createRange();
    range.setStart(target, 0);
    range.setEnd(target, "Target".length);
    native.removeAllRanges();
    native.addRange(range);

    expect(editor.state.selection.from).toBe(1);

    const input = new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: "Chosen",
    });
    act(() => {
      editor.view.dom.dispatchEvent(input);
    });

    expect(input.defaultPrevented).toBe(true);
    expect(describeDoc(editor.state.doc)).toBe('Heading¶[del:"Target"][ins:"Chosen"] paragraph');
    expect(scanPendingRegions(editor.state.doc)).toMatchObject([
      {
        blockIndex: 1,
        segments: [
          { kind: "del", text: "Target" },
          { kind: "ins", text: "Chosen" },
        ],
      },
    ]);
  });

  it("(3) Enter is swallowed: doc unchanged, telemetry block-structure", async () => {
    const { telemetry, events } = recordingTelemetry();
    const { ref } = await mountEditor({ mode: "suggest", telemetry });
    const editor = ref.current!.editor!;
    const before = editor.state.doc;

    act(() => {
      editor.commands.setTextSelection(6);
    });
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Enter" });
    });

    expect(editor.state.doc.eq(before)).toBe(true);
    expect(events).toContainEqual({ event: "web.suggest.capture_blocked", tags: { reason: "block-structure" } });
  });

  it("(4) cut writes the selection to the clipboard and del-marks the text (does not remove it)", async () => {
    const { ref } = await mountEditor({ mode: "suggest" });
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 6 }); // "Hello"
    });

    const dataStore: Record<string, string> = {};
    const fakeClipboardEvent = {
      clipboardData: {
        setData: (type: string, value: string) => {
          dataStore[type] = value;
        },
      },
      preventDefault: () => {},
    } as unknown as ClipboardEvent;

    let handled: boolean | void = false;
    act(() => {
      handled = editor.view.someProp("handleDOMEvents", (handlers) => handlers.cut?.(editor.view, fakeClipboardEvent));
    });

    expect(handled).toBe(true);
    expect(dataStore["text/plain"]).toBe("Hello");
    expect(describeDoc(editor.state.doc)).toBe('[del:"Hello"] world');
  });

  it("(5) transformPasted flattens a multi-block slice into a single suggestIns text node; block count is unchanged", async () => {
    const { ref } = await mountEditor({ mode: "suggest" });
    const editor = ref.current!.editor!;

    // Built from the EDITOR's own schema so the slice's node types match
    // what transformPasted's implementation expects to iterate structurally
    // (isText/textBetween don't care about schema identity, but this avoids
    // any doubt).
    const { schema } = editor.state;
    const p1 = schema.nodes.paragraph!.create(null, [schema.text("First")]);
    const p2 = schema.nodes.paragraph!.create(null, [schema.text("Second")]);
    const pastedSlice = new Slice(Fragment.from([p1, p2]), 0, 0);

    const transformed = editor.view.someProp("transformPasted", (f) => f(pastedSlice, editor.view, false));
    expect(transformed).toBeDefined();
    expect(transformed!.content.childCount).toBe(1);
    const onlyChild = transformed!.content.child(0);
    expect(onlyChild.isText).toBe(true);
    expect(onlyChild.text).toBe("First Second");
    expect(hasMark(onlyChild, "suggestIns")).toBe(true);

    const blockCountBefore = editor.state.doc.childCount;
    act(() => {
      editor.view.dispatch(editor.state.tr.replaceWith(7, 7, transformed!.content));
    });
    expect(editor.state.doc.childCount).toBe(blockCountBefore);
    expect(editor.state.doc.textContent).toContain("First Second");
  });

  it("(6) drop is blocked with telemetry", async () => {
    const { telemetry, events } = recordingTelemetry();
    const { ref } = await mountEditor({ mode: "suggest", telemetry });
    const editor = ref.current!.editor!;
    const before = editor.state.doc;

    const fakeDropEvent = { preventDefault: () => {} } as unknown as DragEvent;
    let handled: boolean | void = false;
    act(() => {
      handled = editor.view.someProp("handleDrop", (f) => f(editor.view, fakeDropEvent, Slice.empty, false));
    });

    expect(handled).toBe(true);
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(events).toContainEqual({ event: "web.suggest.capture_blocked", tags: { reason: "drop" } });
  });

  it("(7) a scripted IME composition (partial insert, then a replacing commit) leaves only ins-marked final text — no unmarked leakage", async () => {
    // Real-browser IME QA (actual compositionstart/update/end events) is
    // deferred to a later story's manual/e2e pass — jsdom has no IME. This
    // approximates the shape a composition produces: an interim insert,
    // followed by the browser replacing that interim text with the final
    // committed text via another handleTextInput call over the same range.
    const { ref } = await mountEditor({ mode: "suggest" });
    const editor = ref.current!.editor!;

    // Interim composition text "n" at the caret (position 12, end of "world").
    act(() => {
      editor.view.someProp("handleTextInput", (f) => f(editor.view, 12, 12, "n", unusedDeflt));
    });
    expect(describeDoc(editor.state.doc)).toBe('Hello world[ins:"n"]');

    // Compose-commit: the IME replaces the interim "n" with the final "ñ".
    act(() => {
      editor.view.someProp("handleTextInput", (f) => f(editor.view, 12, 13, "ñ", unusedDeflt));
    });
    expect(describeDoc(editor.state.doc)).toBe('Hello world[ins:"ñ"]');
  });

  it("(8) edit-mode regression: without `capture`, typing is unmarked and Enter splits blocks", async () => {
    const { ref } = await mountEditor({});
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.insertContent("Z");
    });
    expect(editor.state.doc.textContent).toContain("Z");
    let sawAnySuggestMark = false;
    editor.state.doc.descendants((node) => {
      if (node.isText && (hasMark(node, "suggestIns") || hasMark(node, "suggestDel"))) {
        sawAnySuggestMark = true;
      }
    });
    expect(sawAnySuggestMark).toBe(false);

    const blockCountBefore = editor.state.doc.childCount;
    act(() => {
      editor.commands.setTextSelection(6);
    });
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Enter" });
    });
    expect(editor.state.doc.childCount).toBe(blockCountBefore + 1);
  });
});
