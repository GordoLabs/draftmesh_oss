// @vitest-environment jsdom
//
// Issue #465: a comment on a LIST ITEM drew its gutter badge one block low.
//
// The badge was positioned at the marker's own envelope offset. Since #284 the
// envelope follows the block it annotates (and since #465 the whole list), so
// the geometry at that offset is the line AFTER the passage — R4's, or the
// envelope's own, for a comment on R3. The layers now key off the marker's
// RESOLVED ANCHOR. This file covers the shared resolution and the CodeMirror
// (Code mode) geometry; the ProseMirror geometry is margin-geometry.test.tsx's.
// #1460 U4 deleted the rendered CM surface and its `data-sourcepos` row lookup.
//
// jsdom has no layout, so every rect is stubbed: each item's `.cm-line` reports
// a distinct top, the layer itself reports 0, and everything else reports a
// sentinel no badge may land on.

import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { findCommentRegions, parseMarkers, serializeMarker } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";

import { createEditorState } from "../../src/editor/editor-state";
import { cmCodeMarginGeometry } from "../../src/editor/margin-geometry";
import { MarkerBodyLayer } from "../../src/editor/marker-body-layer";
import { AnnotationMargin } from "../../src/editor/annotation-margin";
import { resolvedAnchorRange } from "../../src/editor/marker-anchor-position";

const R1 = "- **R1.** Sign-in works offline.";
const R2 = "- **R2.** A reviewer can comment on any block.";
const R3 = "- **R3.** Invitations expire after seven days.";
const R4 = "- **R4.** Admins can export the audit log.";

/** The comment's envelope bytes, anchored to R3's `li` slice exactly as `anchorFromBlockRange` quotes it. */
function envelope(id = "c-r3"): string {
  const ser = serializeMarker({
    type: "comment",
    id,
    author: "Dana",
    status: "open",
    replies: [],
    anchor: R3,
    payload: { text: "Seven days is too short." },
    spliceByteOffset: 0,
    timestamp: "2026-09-24T00:00:00.000Z",
  } as Annotation);
  if (!ser.ok) throw new Error("serializeMarker failed");
  return ser.marker;
}

/** Since #465: the marker follows the whole list. */
const NEW_SHAPE = `# Requirements\n\n${R1}\n${R2}\n${R3}\n${R4}\n${envelope()}\n\nOut of scope: billing.\n`;
/** Written before #465: the marker line sits BETWEEN R3 and R4. */
const LEGACY_SHAPE = `# Requirements\n\n${R1}\n${R2}\n${R3}\n${envelope()}\n${R4}\n\nOut of scope: billing.\n`;

const SENTINEL_TOP = 999;
/** Per-row tops, keyed by the item's leading text. */
const ROW_TOPS: Array<[string, number]> = [
  ["R1.", 100],
  ["R2.", 120],
  ["R3.", 140],
  ["R4.", 160],
];

function rectAt(top: number): DOMRect {
  return { top, bottom: top + 16, left: 0, right: 0, x: 0, y: top, width: 0, height: 16, toJSON: () => ({}) } as DOMRect;
}

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.classList.contains("dm-marker-body-layer") || this.classList.contains("dm-annotation-margin")) {
      return rectAt(0);
    }
    if (this.classList.contains("cm-line")) {
      const text = this.textContent ?? "";
      for (const [label, top] of ROW_TOPS) if (text.includes(label)) return rectAt(top);
    }
    return rectAt(SENTINEL_TOP);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function mount(doc: string): { view: EditorView; markers: Annotation[] } {
  const view = new EditorView({ state: createEditorState(doc, () => {}), parent: document.body });
  return { view, markers: parseMarkers(doc).annotations };
}

describe("issue #465: resolving a marker to its passage", () => {
  it.each([
    ["new shape (marker after the list)", NEW_SHAPE],
    ["legacy shape (marker between R3 and R4)", LEGACY_SHAPE],
  ])("%s: the anchor resolves to R3, never R4 or the envelope's quoted copy", (_name, doc) => {
    const [m] = parseMarkers(doc).annotations;
    if (m === undefined) throw new Error("no marker parsed");
    const range = resolvedAnchorRange(doc, m, findCommentRegions(doc));
    expect(range).toEqual({ from: doc.indexOf(R3), to: doc.indexOf(R3) + R3.length });
  });

  it("an orphaned or anchorless marker has no range (the layer falls back to its own offset)", () => {
    const [m] = parseMarkers(NEW_SHAPE).annotations;
    if (m === undefined) throw new Error("no marker parsed");
    const regions = findCommentRegions(NEW_SHAPE);
    expect(resolvedAnchorRange(NEW_SHAPE, { ...m, orphaned: true }, regions)).toBeNull();
    expect(resolvedAnchorRange(NEW_SHAPE, { ...m, anchor: undefined }, regions)).toBeNull();
  });
});

describe("issue #465: the gutter badge sits beside the item it belongs to", () => {
  it.each([
    ["new shape (marker after the list)", NEW_SHAPE],
    ["legacy shape (marker between R3 and R4)", LEGACY_SHAPE],
  ])("%s: MarkerBodyLayer aligns badge 1 with R3's row", (_name, doc) => {
    const { view, markers } = mount(doc);
    const { container } = render(
      <MarkerBodyLayer geometry={cmCodeMarginGeometry(view)} markers={markers} onMarkerClick={vi.fn()} />
    );
    const badge = container.querySelector("[data-dm-marker-number='1']") as HTMLElement | null;
    expect(badge).not.toBeNull();
    // Before the fix: positioned at the envelope offset — the sentinel (the
    // envelope's own line) or R4's line, never R3's.
    expect(badge?.style.top).toBe("140px");
    view.destroy();
  });

  it("the in-place chip column uses the same position", () => {
    const { view, markers } = mount(NEW_SHAPE);
    const { container } = render(<AnnotationMargin geometry={cmCodeMarginGeometry(view)} markers={markers} />);
    const chip = container.querySelector(".dm-annotation-margin")?.firstElementChild as HTMLElement | null;
    expect(chip?.style.top).toBe("140px");
    view.destroy();
  });
});
