// @vitest-environment jsdom
//
// STORY-017 (Phase 2b interaction-hardening): editor-level cross-feature
// seam coverage for pm-suggest-capture.ts, beyond pm-suggest-capture.test.ts
// (headless builder unit coverage) and pm-suggest-capture-view.test.tsx (view
// -props wiring for a single gesture at a time). This file drives a live
// PmEditor (mode: "suggest") and pins:
//   1. blocked-gesture UX — Enter, Mod-b, island/chip deletion attempts never
//      corrupt the doc, and records which ones DO/DON'T emit
//      `web.suggest.capture_blocked` (a real gap: some blocked gestures are
//      silent no-ops with no telemetry site at all — see each test's comment).
//   2. cross-block/cross-island/cross-chip delete-capture sweeps (D-3/D-2
//      generalized to the live editor, driven by a real Backspace keydown
//      over a pre-set PM selection rather than the headless builders
//      directly — pm-suggest-capture.test.ts already covers the builders in
//      isolation).
//   3. suggest-capture typing coexisting with an UNRELATED existing
//      suggestion decoration (pm-suggestion-decor.ts) rendered from source.
//
// Mirrors pm-suggest-capture-view.test.tsx's jsdom setup/PmEditor-via-ref
// conventions and mark-name-based comparison rule (a live PmEditor builds its
// own schema per instance, so a module-level `buildPmSchema()`'s MarkType
// instances never `isInSet`-match it — compare by `.type.name` only).

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection } from "@tiptap/pm/state";
import { serializeMarker, type Annotation, type SuggestionOp } from "@draftmesh/contracts";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../../src/connection/telemetry";
import { blockContentRange, posAtOffset } from "./suggest-capture-driver";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Same minimal polyfills as
// pm-suggest-capture-view.test.tsx / pm-suggestion-decor.test.tsx.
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

/** True if any text node in `doc` carries `suggestIns` or `suggestDel`. */
function hasAnyPendingMark(doc: PMNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.isText && (hasMark(node, "suggestIns") || hasMark(node, "suggestDel"))) found = true;
  });
  return found;
}

/** Compact mark-layout string, name-based (mirrors pm-suggest-capture-view.test.tsx's helper). */
function describeNode(node: PMNode): string {
  if (node.isText) {
    const text = node.text ?? "";
    if (hasMark(node, "suggestIns")) return `[ins:"${text}"]`;
    if (hasMark(node, "suggestDel")) return `[del:"${text}"]`;
    return text;
  }
  if (node.type.name === "markerChip") return "{chip}";
  if (node.type.name === "opaqueBlock") return "{island}";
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

/** A genuine `@draftmesh` marker-comment envelope, same shape as marker-chip-pm-node.test.tsx's fixture — produces a plain (non-suggestion) markerChip atom, not a suggestion decoration. */
function commentMarker(id: string): string {
  return `<!--@draftmesh{"type":"comment","id":"${id}","author":"maya","payload":{"text":"note"}}-->`;
}

function suggestionAnnotation(
  id: string,
  op: SuggestionOp,
  replacement: string | undefined,
  anchor: string
): Annotation {
  return {
    type: "suggestion",
    id,
    author: "alice",
    status: "open",
    replies: [],
    anchor,
    spliceByteOffset: 0,
    payload: { op, replacement },
  };
}

/** Serialize `annotation`'s marker envelope. Throws on failure, mirroring pm-suggestion-decor.test.tsx's own helper. */
function marker(annotation: Annotation): string {
  const ser = serializeMarker(annotation);
  if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
  return ser.marker;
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

// ---------------------------------------------------------------------------
// 1. Blocked gestures are no-ops (content-wise); telemetry coverage varies
// ---------------------------------------------------------------------------

describe("STORY-017: blocked suggest-capture gestures never corrupt the doc", () => {
  it("Enter is swallowed with block-structure telemetry, doc unchanged", async () => {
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

  it("Mod-b (toggleBold over a selection) is rejected by the backstop with format-mark telemetry, doc unchanged", async () => {
    const { telemetry, events } = recordingTelemetry();
    const { ref } = await mountEditor({ mode: "suggest", telemetry });
    const editor = ref.current!.editor!;

    // Select "Hello" so toggleBold produces a real AddMarkStep (an empty
    // selection would only set a stored mark for future typing — no
    // transaction step for the backstop to classify at all).
    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 6 });
    });
    const before = editor.state.doc;

    act(() => {
      editor.commands.toggleBold();
    });

    // filterTransaction rejects the AddMarkStep outright — the live editor's
    // state never advances (view.dispatch -> state.apply -> applyTransaction
    // returns the SAME state when a plugin's filterTransaction says no).
    expect(editor.state.doc.eq(before)).toBe(true);
    let sawBold = false;
    editor.state.doc.descendants((node) => {
      if (hasMark(node, "bold")) sawBold = true;
    });
    expect(sawBold).toBe(false);
    expect(events).toContainEqual({ event: "web.suggest.capture_blocked", tags: { reason: "format-mark" } });
  });

  it("an island (opaqueBlock) deletion attempt is a content no-op — NOT reported via capture_blocked telemetry (gap)", async () => {
    const source = "Para one.\n\n<div>\nconst x = 1;\n</div>\n\nPara two.\n";
    const { telemetry, events } = recordingTelemetry();
    const { ref } = await mountEditor({ source, mode: "suggest", telemetry });
    const editor = ref.current!.editor!;

    expect(editor.state.doc.child(1).type.name).toBe("opaqueBlock");
    const islandPos = editor.state.doc.child(0).nodeSize; // start of the opaqueBlock
    const before = editor.state.doc;

    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, islandPos)));
    });
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Backspace" });
    });

    // Content-level invariant: the island survives, doc text is unchanged.
    // The RESULTING selection is deliberately not asserted here — it's a
    // block-atom, so buildDeleteCaptureTr may legitimately either collapse
    // the selection to a TextSelection at the island's edge or return null
    // (both are "no doc change"); pinning one over the other would be
    // brittle. See this test's title: no `web.suggest.capture_blocked` site
    // fires for this gesture at all (verified below) — a real UX gap this
    // story flags rather than fixes (frozen source).
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(editor.state.doc.child(1).type.name).toBe("opaqueBlock");
    expect(events).toEqual([]);
  });

  it("a markerChip deletion attempt is a content no-op — NOT reported via capture_blocked telemetry (gap)", async () => {
    const CHIP_ID = "c-block-1";
    const source = `Before ${commentMarker(CHIP_ID)} after.\n`;
    const { telemetry, events } = recordingTelemetry();
    const { ref } = await mountEditor({ source, mode: "suggest", telemetry });
    const editor = ref.current!.editor!;

    let chipPos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "markerChip") chipPos = pos;
    });
    expect(chipPos).toBeGreaterThan(-1);
    const before = editor.state.doc;

    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, chipPos)));
    });
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Backspace" });
    });

    // Content-level invariant only (see the island test's comment on why the
    // resulting selection isn't pinned): the chip and surrounding text
    // survive untouched.
    expect(editor.state.doc.textContent).toBe(before.textContent);
    let chipStillPresent = false;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "markerChip") chipStillPresent = true;
    });
    expect(chipStillPresent).toBe(true);
    expect(events).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. Cross-block selection sweep -> per-block del regions (D-3, live editor)
// ---------------------------------------------------------------------------

describe("STORY-017: a cross-block delete-capture sweep produces one del region per block", () => {
  it("selecting mid-para1..mid-para2 and pressing Backspace del-marks each paragraph's own covered text; no merge", async () => {
    const source = "First paragraph.\n\nSecond paragraph.\n";
    const { ref } = await mountEditor({ source, mode: "suggest" });
    const editor = ref.current!.editor!;

    const range0 = blockContentRange(editor.state.doc, 0);
    const from = posAtOffset(editor.state.doc, range0.from, range0.to, 5); // mid "First"
    const range1 = blockContentRange(editor.state.doc, 1);
    const to = posAtOffset(editor.state.doc, range1.from, range1.to, 6); // mid "Second"

    act(() => {
      editor.commands.setTextSelection({ from, to });
    });
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Backspace" });
    });

    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).type.name).toBe("paragraph");
    expect(editor.state.doc.child(1).type.name).toBe("paragraph");
    // Both paragraphs contain a del-marked run; no cross-block merge occurred.
    let block0HasDel = false;
    let block1HasDel = false;
    editor.state.doc.child(0).descendants((node) => {
      if (node.isText && hasMark(node, "suggestDel")) block0HasDel = true;
    });
    editor.state.doc.child(1).descendants((node) => {
      if (node.isText && hasMark(node, "suggestDel")) block1HasDel = true;
    });
    expect(block0HasDel).toBe(true);
    expect(block1HasDel).toBe(true);

    const regions = scanPendingRegions(editor.state.doc);
    expect(regions.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 3. Sweep across an island: prose del-marked on each side, island untouched
// ---------------------------------------------------------------------------

describe("STORY-017: a delete-capture sweep spanning an opaqueBlock island leaves the island untouched", () => {
  it("paragraph-island-paragraph: del-marks flank the island; the island node itself is never touched", async () => {
    const source = "Para one.\n\n<div>\nconst x = 1;\n</div>\n\nPara two.\n";
    const { ref } = await mountEditor({ source, mode: "suggest" });
    const editor = ref.current!.editor!;

    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.doc.child(1).type.name).toBe("opaqueBlock");
    const islandRawTextBefore = (editor.state.doc.child(1).attrs as { rawText?: string }).rawText;

    const range0 = blockContentRange(editor.state.doc, 0);
    const from = posAtOffset(editor.state.doc, range0.from, range0.to, 4); // mid "Para one."
    const range2 = blockContentRange(editor.state.doc, 2);
    const to = posAtOffset(editor.state.doc, range2.from, range2.to, 4); // mid "Para two."

    act(() => {
      editor.commands.setTextSelection({ from, to });
    });
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Backspace" });
    });

    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.doc.child(1).type.name).toBe("opaqueBlock");
    expect((editor.state.doc.child(1).attrs as { rawText?: string }).rawText).toBe(islandRawTextBefore);

    let block0HasDel = false;
    let block2HasDel = false;
    editor.state.doc.child(0).descendants((node) => {
      if (node.isText && hasMark(node, "suggestDel")) block0HasDel = true;
    });
    editor.state.doc.child(2).descendants((node) => {
      if (node.isText && hasMark(node, "suggestDel")) block2HasDel = true;
    });
    expect(block0HasDel).toBe(true);
    expect(block2HasDel).toBe(true);

    const regions = scanPendingRegions(editor.state.doc);
    expect(regions.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 4. Sweep across a chip: text del-marked on both sides, chip survives,
//    chip splits the pending region into two
// ---------------------------------------------------------------------------

describe("STORY-017: a delete-capture sweep spanning a markerChip leaves the chip untouched and splits the region", () => {
  it("text-chip-text in one paragraph: del marks both sides, chip survives, scanPendingRegions reports 2 regions", async () => {
    const CHIP_ID = "c-sweep-1";
    const source = `Before ${commentMarker(CHIP_ID)} after.\n`;
    const { ref } = await mountEditor({ source, mode: "suggest" });
    const editor = ref.current!.editor!;

    const range0 = blockContentRange(editor.state.doc, 0);
    // posAtOffset ignores the chip's own zero-length contribution, so offset
    // space is contiguous across "Before " (7 chars) + " after." (7 chars).
    const from = posAtOffset(editor.state.doc, range0.from, range0.to, 3); // mid "Before"
    const to = posAtOffset(editor.state.doc, range0.from, range0.to, 10); // mid " after."

    act(() => {
      editor.commands.setTextSelection({ from, to });
    });
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Backspace" });
    });

    let chipStillPresent = false;
    let sawDel = false;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "markerChip") chipStillPresent = true;
      if (node.isText && hasMark(node, "suggestDel")) sawDel = true;
    });
    expect(chipStillPresent).toBe(true);
    expect(sawDel).toBe(true);
    expect(describeDoc(editor.state.doc)).toContain("{chip}");

    const regions = scanPendingRegions(editor.state.doc);
    expect(regions.length).toBe(2);
    expect(regions.every((r) => r.blockIndex === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. Typing near an existing suggestion decoration
// ---------------------------------------------------------------------------

describe("STORY-017: typing near an existing suggestion decoration forms an independent pending region", () => {
  it("an existing replace-suggestion decoration keeps rendering while an adjacent capture-mode edit forms its own pending ins region", async () => {
    const annotation = suggestionAnnotation("s-existing", "replace", "ship by Q4", "ship by Q3");
    const source = `Plan: ship by Q3${marker(annotation)} for launch.\n`;
    const { ref } = await mountEditor({ source, mode: "suggest" });
    const editor = ref.current!.editor!;

    // Sanity: the existing decoration is present before the new edit.
    const host = editor.view.dom;
    // #1532: the quote and the replacement share `ship by `, so the decoration
    // strikes and inserts only the changed word.
    expect(host.querySelector(".dm-suggest-del")?.textContent).toBe("Q3");
    // ":not(.dm-suggest-pending)" disambiguates the decoration's own `<ins>`
    // widget from a live pending-insertion `<ins>` (pm-suggest-marks.ts
    // renders a pending suggestIns run as `<ins class="dm-suggest-ins
    // dm-suggest-pending">` — the SAME base class the decoration uses).
    expect(host.querySelector(".dm-suggest-ins:not(.dm-suggest-pending)")?.textContent).toBe("Q4");

    // Type immediately BEFORE the anchor text "ship by Q3" (a capture-mode
    // insertion, independent of the decoration, which is rendered from the
    // ORIGINAL source text via a separate decoration pass keyed on content,
    // not PM marks — mirrors pm-suggestion-decor.test.tsx test (f): inserting
    // text before the anchor shifts positions forward without disturbing the
    // decoration's own match).
    const insertAt = editor.state.doc.textContent.indexOf("ship by Q3") + 1;
    act(() => {
      editor.commands.insertContentAt(insertAt, "NEW ");
    });

    let sawIns = false;
    editor.state.doc.descendants((node) => {
      if (node.isText && node.text?.includes("NEW") && hasMark(node, "suggestIns")) sawIns = true;
    });
    expect(sawIns).toBe(true);
    const regions = scanPendingRegions(editor.state.doc);
    expect(regions.some((r) => r.segments.some((s) => s.text.includes("NEW")))).toBe(true);
    // The new pending run renders too, independently of the decoration.
    expect(host.querySelector("ins.dm-suggest-pending")?.textContent).toBe("NEW ");

    // The pre-existing decoration is still rendered (presence-level check).
    // ":not(.dm-suggest-pending)" disambiguates the decoration's own `<ins>`
    // widget from the live pending-insertion `<ins>` above — pm-suggest-marks
    // .ts renders a pending suggestIns run as `<ins class="dm-suggest-ins
    // dm-suggest-pending">`, the SAME base class the decoration uses.
    expect(host.querySelector(".dm-suggest-del")?.textContent).toBe("Q3");
    expect(host.querySelector(".dm-suggest-ins:not(.dm-suggest-pending)")?.textContent).toBe("Q4");
  });
});
