// @vitest-environment jsdom
//
// The focused thread's anchor on the ProseMirror surface (epic #406 Phase 2).
//
// The cue has to land on a TEXT RANGE inside a block — a comment quotes a
// phrase, not a heading — which is what separates this from the section
// highlight next door. So the claims are: the right words light up, the RIGHT
// OCCURRENCE of a repeated phrase lights up (the marker's offset decides, never
// "the first match"), an anchor that cannot be placed lights up nothing rather
// than approximating, and neither set nor clear touches the document.

import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { pmExtensions } from "../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../src/editor/pm/md-to-pm";
import { FocusedAnchorExtension, setPmFocusedAnchor } from "../src/editor/pm/pm-focused-anchor";
import { FOCUSED_ANCHOR_CLASS } from "../src/editor/pm/focused-anchor-dom";

// The same minimal layout polyfills the other PM specs install — jsdom has no
// layout engine and PM's view construction reaches for these.
if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

let editor: Editor | null = null;

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = "";
});

function makeEditor(source: string, withExtension: boolean): Editor {
  const extensions = withExtension ? [...pmExtensions(), FocusedAnchorExtension] : [...pmExtensions()];
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, extensions, content: "" });
  const parsed = parseMarkdownToPm(source, e.schema);
  e.view.dispatch(e.state.tr.replaceWith(0, e.state.doc.content.size, parsed.doc.content));
  editor = e;
  return e;
}

function marker(over: Partial<Annotation> & { anchor: string; spliceByteOffset: number }): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "Maya Chen",
    status: "open",
    replies: [],
    payload: { text: "…" },
    ...over,
  } as Annotation;
}

function litText(e: Editor): string {
  return [...e.view.dom.querySelectorAll(`.${FOCUSED_ANCHOR_CLASS}`)].map((el) => el.textContent ?? "").join("");
}

const ANCHOR = "the file on disk is truth";
const SOURCE = `# Positioning\n\nDraftMesh holds that ${ANCHOR}, and portability follows.\n`;
const AT = SOURCE.indexOf(ANCHOR) + ANCHOR.length;

describe("pm-focused-anchor", () => {
  it("decorates the anchored words inside a paragraph, and clears on null", () => {
    const e = makeEditor(SOURCE, true);

    setPmFocusedAnchor(e, marker({ anchor: ANCHOR, spliceByteOffset: AT }), SOURCE);
    expect(litText(e)).toBe(ANCHOR);

    setPmFocusedAnchor(e, null, SOURCE);
    expect(e.view.dom.querySelector(`.${FOCUSED_ANCHOR_CLASS}`)).toBeNull();
  });

  it("carries the marker id, so the lit span and the selected chip name the same thread", () => {
    const e = makeEditor(SOURCE, true);
    setPmFocusedAnchor(e, marker({ id: "c-42", anchor: ANCHOR, spliceByteOffset: AT }), SOURCE);

    const lit = e.view.dom.querySelector(`.${FOCUSED_ANCHOR_CLASS}`);
    expect(lit?.getAttribute("data-dm-anchor-marker-id")).toBe("c-42");
  });

  it("installs itself when the editor was configured without the extension", () => {
    const e = makeEditor(SOURCE, false);
    setPmFocusedAnchor(e, marker({ anchor: ANCHOR, spliceByteOffset: AT }), SOURCE);
    expect(litText(e)).toBe(ANCHOR);
  });

  it("lights the occurrence the marker sits on, not the first match", () => {
    const anchor = "the merge path";
    const source = `We rewrote ${anchor} once.\n\nNobody has touched ${anchor} since.\n`;
    const second = source.lastIndexOf(anchor);
    const e = makeEditor(source, true);

    setPmFocusedAnchor(e, marker({ anchor, spliceByteOffset: second + anchor.length }), source);

    const lit = e.view.dom.querySelector(`.${FOCUSED_ANCHOR_CLASS}`);
    expect(lit?.textContent).toBe(anchor);
    // It is in the SECOND paragraph — the one the marker's offset falls in.
    expect(lit?.closest("p")?.textContent).toBe(`Nobody has touched ${anchor} since.`);
  });

  it("lights nothing for an anchor it cannot place, rather than approximating", () => {
    const e = makeEditor(SOURCE, true);
    setPmFocusedAnchor(e, marker({ anchor: "words never written", spliceByteOffset: AT }), SOURCE);
    expect(e.view.dom.querySelector(`.${FOCUSED_ANCHOR_CLASS}`)).toBeNull();
  });

  it("lights nothing for an ORPHANED marker", () => {
    const e = makeEditor(SOURCE, true);
    setPmFocusedAnchor(e, marker({ anchor: ANCHOR, spliceByteOffset: AT, orphaned: true }), SOURCE);
    expect(e.view.dom.querySelector(`.${FOCUSED_ANCHOR_CLASS}`)).toBeNull();
  });

  it("replaces the previous anchor rather than accumulating", () => {
    const second = "portability follows";
    const e = makeEditor(SOURCE, true);
    setPmFocusedAnchor(e, marker({ anchor: ANCHOR, spliceByteOffset: AT }), SOURCE);
    setPmFocusedAnchor(
      e,
      marker({ id: "c-2", anchor: second, spliceByteOffset: SOURCE.indexOf(second) + second.length }),
      SOURCE
    );

    expect(e.view.dom.querySelectorAll(`.${FOCUSED_ANCHOR_CLASS}`).length).toBe(1);
    expect(litText(e)).toBe(second);
  });

  it("survives an unrelated document transaction (the decoration is mapped, not dropped)", () => {
    const e = makeEditor(SOURCE, true);
    setPmFocusedAnchor(e, marker({ anchor: ANCHOR, spliceByteOffset: AT }), SOURCE);

    e.view.dispatch(e.state.tr.insertText("!", e.state.doc.content.size - 1));

    expect(litText(e)).toBe(ANCHOR);
  });

  it("neither set nor clear changes the document (display-only, safe under suggest capture)", () => {
    const e = makeEditor(SOURCE, true);
    const before = e.state.doc.toJSON();

    setPmFocusedAnchor(e, marker({ anchor: ANCHOR, spliceByteOffset: AT }), SOURCE);
    expect(e.state.doc.toJSON()).toEqual(before);

    setPmFocusedAnchor(e, null, SOURCE);
    expect(e.state.doc.toJSON()).toEqual(before);
  });
});
