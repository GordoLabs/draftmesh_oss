// @vitest-environment jsdom
//
// #1460 U4 (spec D5, §7 item 9): the margin layers ask a `MarginGeometry`
// where a marker's chip and badge go, so they work over the ProseMirror
// surface in every mode and over the CodeMirror buffer in Code.
//
// jsdom has no layout, so every rect is stubbed by WHAT the element is (a list
// row by its label, a paragraph by its text, a pending block, a chip), and
// `coordsAtPos` answers the rect of whatever block the position falls in. The
// claims are about which element or position each marker is measured at.

import { EditorView as CmView } from "@codemirror/view";
import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findCommentRegions, parseMarkers, serializeMarker } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";

import { cmCodeMarginGeometry, computeTop, pmMarginGeometry } from "../../src/editor/margin-geometry";
import { resolvedAnchorRange } from "../../src/editor/marker-anchor-position";
import { createEditorState } from "../../src/editor/editor-state";
import {
  parseMarkdownToPm,
  parseMarkdownToPmProgressive,
  registerPendingHydration,
  type ParseResult,
} from "../../src/editor/pm/md-to-pm";
import { pmExtensions } from "../../src/editor/pm/pm-schema";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

const R1 = "- **R1.** Sign-in works offline.";
const R2 = "- **R2.** A reviewer can comment on any block.";
const R3 = "- **R3.** Invitations expire after seven days.";
const R4 = "- **R4.** Admins can export the audit log.";

function envelope(anchor: string, id: string): string {
  const ser = serializeMarker({
    type: "comment",
    id,
    author: "Dana",
    status: "open",
    replies: [],
    anchor,
    payload: { text: "A note." },
    spliceByteOffset: 0,
    timestamp: "2026-09-24T00:00:00.000Z",
  } as Annotation);
  if (!ser.ok) throw new Error("serializeMarker failed");
  return ser.marker;
}

const SENTINEL_TOP = 999;
const LAYER_TOP = 10;
/** Rows by a label their text carries. */
const TOPS: Array<[string, number]> = [
  ["R1.", 100],
  ["R2.", 120],
  ["R3.", 140],
  ["R4.", 160],
  ["Out of scope", 200],
  ["Intro paragraph", 40],
  ["Target paragraph", 300],
];
const PENDING_TOP = 700;
const CHIP_TOP = 520;

function rectAt(top: number): DOMRect {
  return { top, bottom: top + 16, left: 0, right: 0, x: 0, y: top, width: 0, height: 16, toJSON: () => ({}) } as DOMRect;
}

function topOfElement(el: Element): number {
  if (el.hasAttribute("data-pending-block")) return PENDING_TOP;
  if (el.hasAttribute("data-marker-chip")) return CHIP_TOP;
  if (el.tagName === "LI" || el.tagName === "P" || /^H\d$/.test(el.tagName)) {
    const text = el.textContent ?? "";
    for (const [label, top] of TOPS) if (text.includes(label)) return top;
  }
  return SENTINEL_TOP;
}

let editor: Editor | null = null;
let cm: CmView | null = null;

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return rectAt(topOfElement(this));
  });
});

afterEach(() => {
  editor?.destroy();
  editor = null;
  cm?.destroy();
  cm = null;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

/** A non-editable PM view (View mode) of `source`, and the baseline its geometry reads. */
function mountPm(source: string, parseWith: "full" | "progressive" = "full"): { editor: Editor; parse: ParseResult } {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, extensions: pmExtensions(), content: "", editable: false });
  const parsed =
    parseWith === "full" ? parseMarkdownToPm(source, e.schema) : parseMarkdownToPmProgressive(source, e.schema, { eagerChars: 40 });
  e.view.dispatch(e.state.tr.replaceWith(0, e.state.doc.content.size, parsed.doc.content));
  editor = e;
  // The inserted nodes are the parse's own, as pm-editor.tsx's re-base makes
  // `parseRef`'s; the live doc also gains Tiptap's trailing paragraph.
  const parse: ParseResult = parsed;
  // coordsAtPos: the rect of the innermost block element the position is in.
  vi.spyOn(e.view, "coordsAtPos").mockImplementation((pos: number) => {
    const { node } = e.view.domAtPos(pos);
    const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    const row = el?.closest("li, p, h1, h2, h3") ?? null;
    const top = row === null ? SENTINEL_TOP : topOfElement(row);
    return { top, bottom: top + 16, left: 0, right: 0 };
  });
  return { editor: e, parse };
}

function only(source: string): Annotation {
  const [m] = parseMarkers(source).annotations;
  if (m === undefined) throw new Error("no marker parsed");
  return m;
}

describe("pmMarginGeometry", () => {
  it("places a marker on a phrase beside that phrase's paragraph", () => {
    const phrase = "Target paragraph";
    const source = `Intro paragraph here.\n\n${phrase} with a quoted phrase.${envelope(phrase, "c-p")}\n\nOut of scope: billing.\n`;
    const { editor: e, parse } = mountPm(source);
    const geometry = pmMarginGeometry(e, () => parse);
    expect(geometry.topFor(only(source), LAYER_TOP)).toBe(300 - LAYER_TOP);
  });

  it.each([
    ["new shape (marker after the list)", (env: string) => `# Requirements\n\n${R1}\n${R2}\n${R3}\n${R4}\n${env}\n\nOut of scope: billing.\n`],
    ["legacy shape (marker between R3 and R4)", (env: string) => `# Requirements\n\n${R1}\n${R2}\n${R3}\n${env}\n${R4}\n\nOut of scope: billing.\n`],
  ])("%s: a comment on a list item sits beside that item, not the next block", (_name, shape) => {
    const source = shape(envelope(R3, "c-r3"));
    const { editor: e, parse } = mountPm(source);
    const geometry = pmMarginGeometry(e, () => parse);
    expect(geometry.topFor(only(source), LAYER_TOP)).toBe(140 - LAYER_TOP);
  });

  it("a phrase inside a list item resolves to the item's row", () => {
    const phrase = "seven days";
    const source = `${R1}\n${R2}\n${R3}${envelope(phrase, "c-ph")}\n${R4}\n`;
    const { editor: e, parse } = mountPm(source);
    const geometry = pmMarginGeometry(e, () => parse);
    expect(geometry.topFor(only(source), LAYER_TOP)).toBe(140 - LAYER_TOP);
  });

  it("a marker in a block that is still pending is placed at that block's box, without hydrating it", () => {
    const phrase = "Target paragraph";
    const filler = Array.from({ length: 6 }, (_, i) => `Filler paragraph number ${i}.`).join("\n\n");
    const source = `Intro paragraph here.\n\n${filler}\n\n${phrase} text.${envelope(phrase, "c-pend")}\n`;
    const { editor: e, parse } = mountPm(source, "progressive");
    expect(parse.blocks.some((b) => b.pending === true)).toBe(true);
    const hydrateAll = vi.fn();
    const unregister = registerPendingHydration(e.schema, source, hydrateAll);
    try {
      const geometry = pmMarginGeometry(e, () => parse);
      expect(geometry.topFor(only(source), LAYER_TOP)).toBe(PENDING_TOP - LAYER_TOP);
      expect(hydrateAll).not.toHaveBeenCalled();
      let pending = 0;
      e.state.doc.forEach((child) => {
        if (child.type.name === "pendingBlock") pending++;
      });
      expect(pending).toBeGreaterThan(0);
    } finally {
      unregister();
    }
  });

  it("an orphaned marker has no position", () => {
    const phrase = "Target paragraph";
    const source = `${phrase} text.${envelope(phrase, "c-o")}\n`;
    const { editor: e, parse } = mountPm(source);
    const geometry = pmMarginGeometry(e, () => parse);
    expect(geometry.topFor({ ...only(source), orphaned: true }, LAYER_TOP)).toBeNull();
  });

  it("an anchor that no longer resolves falls back to the marker's own chip", () => {
    const source = `Intro paragraph here.\n\nSome text${envelope("words that are gone", "c-chip")} after.\n`;
    const { editor: e, parse } = mountPm(source);
    const geometry = pmMarginGeometry(e, () => parse);
    expect(geometry.topFor(only(source), LAYER_TOP)).toBe(CHIP_TOP - LAYER_TOP);
  });

  it("subscribe reports a transaction, and stops after unsubscribe", () => {
    const { editor: e, parse } = mountPm("Intro paragraph here.\n");
    const geometry = pmMarginGeometry(e, () => parse);
    const onChange = vi.fn();
    const unsubscribe = geometry.subscribe(onChange);
    e.view.dispatch(e.state.tr.setMeta("noop", true));
    expect(onChange).toHaveBeenCalledTimes(1);
    unsubscribe();
    e.view.dispatch(e.state.tr.setMeta("noop", true));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("holds no editor or view as a property (issue #409)", () => {
    const { editor: e, parse } = mountPm("Intro paragraph here.\n");
    const geometry = pmMarginGeometry(e, () => parse);
    for (const value of Object.values(geometry)) expect(typeof value).toBe("function");
  });
});

describe("cmCodeMarginGeometry", () => {
  it("measures CM geometry at the resolved anchor, exactly as computeTop does there", () => {
    const source = `# Requirements\n\n${R1}\n${R2}\n${R3}\n${R4}\n${envelope(R3, "c-r3")}\n\nOut of scope: billing.\n`;
    cm = new CmView({ state: createEditorState(source, () => {}), parent: document.body });
    const view = cm;
    // A position-dependent top, so the offset measured at is observable.
    vi.spyOn(view, "coordsAtPos").mockImplementation((pos: number) => ({ top: pos, bottom: pos + 16, left: 0, right: 0 }));
    const m = only(source);
    const range = resolvedAnchorRange(source, m, findCommentRegions(source));
    expect(range).not.toBeNull();
    const geometry = cmCodeMarginGeometry(view);
    expect(geometry.topFor(m, LAYER_TOP)).toBe(computeTop(view, range!.from, LAYER_TOP));
    expect(geometry.topFor(m, LAYER_TOP)).toBe(source.indexOf(R3) - LAYER_TOP);
  });

  it("an anchorless marker falls back to its own offset", () => {
    const source = "Plain text in the buffer.\n";
    cm = new CmView({ state: createEditorState(source, () => {}), parent: document.body });
    const view = cm;
    vi.spyOn(view, "coordsAtPos").mockImplementation((pos: number) => ({ top: pos, bottom: pos + 16, left: 0, right: 0 }));
    const m = { type: "comment", id: "c", author: "a", status: "open", replies: [], payload: { text: "x" }, spliceByteOffset: 7 } as Annotation;
    expect(cmCodeMarginGeometry(view).topFor(m, 0)).toBe(7);
  });
});
