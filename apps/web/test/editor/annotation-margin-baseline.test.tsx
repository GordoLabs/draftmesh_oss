// @vitest-environment jsdom
//
// Issue #245: WHICH BOX a chip's `top` is measured from.
//
// The chips are absolutely positioned children of the margin element, so the
// browser resolves their `top` against that element — and the code measured
// from the EDITOR's box instead. The two coincide only when the margin starts
// exactly where the editor does, which it never did: as a block after the
// editor it was a whole editor-height away, and even as the intended column
// it is inset by the card's padding. Every chip inherited that difference.
//
// jsdom has no layout engine, so both boxes are stubbed here — which is the
// point: the assertion is about which of the two rects the offset comes from,
// and a fake view is the only way to make them differ on purpose.

import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { EditorView } from "@codemirror/view";
import { AnnotationMargin } from "../../src/editor/annotation-margin";
import { cmCodeMarginGeometry } from "../../src/editor/margin-geometry";
import { marker } from "../helpers";

afterEach(cleanup);

/** The card's own top padding — where the margin element actually begins. */
const LAYER_TOP = 40;
/** Where the EDITOR's box begins. Deliberately nowhere near the layer. */
const EDITOR_TOP = -900;
/** Viewport-relative top of the anchored line, as CM reports it. */
const COORDS_TOP = 300;

function rectAt(top: number): DOMRect {
  return { top, bottom: top + 16, left: 0, right: 0, x: 0, y: top, width: 0, height: 16, toJSON: () => ({}) } as DOMRect;
}

function fakeView(): EditorView {
  const dom = document.createElement("div");
  // An INSTANCE method, so it wins over the prototype stub below: this is the
  // editor's box, and it is not the layer's.
  dom.getBoundingClientRect = () => rectAt(EDITOR_TOP);
  const scrollDOM = document.createElement("div");
  return {
    dom,
    scrollDOM,
    coordsAtPos: () => ({ top: COORDS_TOP, bottom: COORDS_TOP + 16, left: 0, right: 0 }),
    domAtPos: () => ({ node: dom, offset: 0 }),
  } as unknown as EditorView;
}

it("positions a chip from the MARGIN's own top, not the editor's", () => {
  // Every real element in the tree — the margin included — reports the card's
  // padding top; only the fake editor reports its own.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => rectAt(LAYER_TOP));

  const { container } = render(
    <AnnotationMargin geometry={cmCodeMarginGeometry(fakeView())} markers={[marker({ id: "c-1", spliceByteOffset: 10 })]} />
  );

  const layer = container.querySelector(".dm-annotation-margin");
  expect(layer).not.toBeNull();
  const chip = (layer as HTMLElement).firstElementChild as HTMLElement;
  expect(chip).not.toBeNull();
  // 300 - 40. The defect's answer was 300 - (-900) = 1200px: a chip a full
  // editor-height below the paragraph it belongs to.
  expect(chip.style.top).toBe(`${COORDS_TOP - LAYER_TOP}px`);
  vi.restoreAllMocks();
});


// ---------------------------------------------------------------------------
// #406 F1: `numbering` — the list the chip numbers are ordinals in.
//
// The panel's filter chips narrow what the margin draws. A number is a
// POSITION IN THE DOCUMENT (it is how a chip addresses its in-prose marker and
// how MarkerBodyLayer numbers the glyph beside the text), so renumbering 1..n
// over the filtered subset would put a chip reading "1" beside a glyph reading
// "3".
// ---------------------------------------------------------------------------

const ALL = [
  marker({ id: "a", type: "comment", status: "open", spliceByteOffset: 10 }),
  marker({ id: "b", type: "comment", status: "open", spliceByteOffset: 20 }),
  marker({ id: "c", type: "comment", status: "open", spliceByteOffset: 30 }),
];

function chipNumbers(container: HTMLElement): Array<[string, string | null]> {
  return Array.from(container.querySelectorAll("[data-dm-marker-id]")).map((el) => [
    el.getAttribute("data-dm-marker-id") ?? "",
    el.getAttribute("data-dm-chip-number"),
  ]);
}

it("numbers a filtered set from `numbering`, not from its own index", () => {
  const { container } = render(
    <AnnotationMargin geometry={cmCodeMarginGeometry(fakeView())} markers={[ALL[1]!, ALL[2]!]} numbering={ALL} />
  );
  expect(chipNumbers(container)).toEqual([
    ["b", "2"],
    ["c", "3"],
  ]);
});

it("numbers itself when `numbering` is absent — every unfiltered caller", () => {
  const { container } = render(<AnnotationMargin geometry={cmCodeMarginGeometry(fakeView())} markers={ALL} />);
  expect(chipNumbers(container)).toEqual([
    ["a", "1"],
    ["b", "2"],
    ["c", "3"],
  ]);
});

it("draws no number at all for a marker `numbering` does not contain", () => {
  // Never "0": a numbered chip is wired to navigate to that number's body
  // marker, and one with no ordinal has none to navigate to.
  const stray = marker({ id: "z", type: "comment", status: "open", spliceByteOffset: 40 });
  const { container } = render(
    <AnnotationMargin geometry={cmCodeMarginGeometry(fakeView())} markers={[stray]} numbering={ALL} />
  );
  expect(chipNumbers(container)).toEqual([["z", null]]);
});
