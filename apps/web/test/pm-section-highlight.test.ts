// @vitest-environment jsdom
//
// Issue #160 (round-2): the section-landing highlight as a ProseMirror NODE
// DECORATION (pm-section-highlight.ts), tested directly against a live editor.
//
// Round 1 stamped `dm-section-highlight` onto the rendered heading element
// itself; PM's DOM observer saw a foreign attribute mutation inside content it
// owns, re-rendered the node, and the cue vanished within a tick. A decoration
// IS PM's own rendering, so this file's central claim is DURABILITY: the class
// is still on the heading after a settle, and it goes away only when the
// caller clears it. The 1200ms flash timing belongs to document-view.tsx, not
// here — this module only knows set and clear.

import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { pmExtensions } from "../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../src/editor/pm/md-to-pm";
import {
  SectionHighlightExtension,
  clearPmSectionHighlight,
  setPmSectionHighlight,
} from "../src/editor/pm/pm-section-highlight";

// Same minimal layout polyfills the other PM specs install — jsdom has no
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

const SOURCE = "# Title\n\nIntro body.\n\n## My Section\n\nSection body.\n";

let editor: Editor | null = null;

function makeEditor(): Editor {
  const extensions = [...pmExtensions(), SectionHighlightExtension];
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, extensions, content: "" });
  // Load the real projected doc (rather than HTML) so positions match what
  // document-view.tsx computes from `parseMarkdownToPm`.
  const parsed = parseMarkdownToPm(SOURCE, e.schema);
  e.view.dispatch(e.state.tr.replaceWith(0, e.state.doc.content.size, parsed.doc.content));
  editor = e;
  return e;
}

/** Accumulated top-level offset of child `index` — the same arithmetic the
 *  reveal does before calling `setPmSectionHighlight`. */
function posOfChild(doc: Editor["state"]["doc"], index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = "";
});

describe("pm-section-highlight", () => {
  it("decorates exactly the named node, and the class SURVIVES a settle (round-1 revert regression)", async () => {
    const e = makeEditor();
    const targetIndex = 2; // 0 h1, 1 p, 2 h2 "My Section", 3 p
    const doc = e.state.doc;
    expect(doc.child(targetIndex).textContent).toBe("My Section");
    const pos = posOfChild(doc, targetIndex);

    setPmSectionHighlight(e.view, pos, pos + doc.child(targetIndex).nodeSize);

    const highlighted = e.view.dom.querySelectorAll(".dm-section-highlight");
    expect(highlighted.length).toBe(1);
    expect(highlighted[0]!.tagName.toLowerCase()).toBe("h2");
    expect(highlighted[0]!.textContent).toBe("My Section");

    // The round-1 failure mode, made explicit: let PM's DOM observer run, and
    // the decoration must still be there — and on a node that is still in the
    // document, not an orphan.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const after = e.view.dom.querySelector(".dm-section-highlight");
    expect(after).not.toBeNull();
    expect(after!.textContent).toBe("My Section");
    expect(after!.isConnected).toBe(true);
  });

  it("survives an unrelated document transaction (the decoration is mapped, not dropped)", () => {
    const e = makeEditor();
    const doc = e.state.doc;
    const pos = posOfChild(doc, 2);
    setPmSectionHighlight(e.view, pos, pos + doc.child(2).nodeSize);

    // Type into the LAST paragraph, after the highlighted heading.
    const endOfDoc = e.state.doc.content.size - 1;
    e.view.dispatch(e.state.tr.insertText("!", endOfDoc));

    const after = e.view.dom.querySelector(".dm-section-highlight");
    expect(after).not.toBeNull();
    expect(after!.textContent).toBe("My Section");
  });

  it("replaces the previous highlight rather than accumulating", () => {
    const e = makeEditor();
    const doc = e.state.doc;
    setPmSectionHighlight(e.view, posOfChild(doc, 0), posOfChild(doc, 0) + doc.child(0).nodeSize);
    setPmSectionHighlight(e.view, posOfChild(doc, 2), posOfChild(doc, 2) + doc.child(2).nodeSize);

    const highlighted = e.view.dom.querySelectorAll(".dm-section-highlight");
    expect(highlighted.length).toBe(1);
    expect(highlighted[0]!.textContent).toBe("My Section");
  });

  it("clearPmSectionHighlight removes it", () => {
    const e = makeEditor();
    const doc = e.state.doc;
    setPmSectionHighlight(e.view, posOfChild(doc, 2), posOfChild(doc, 2) + doc.child(2).nodeSize);
    expect(e.view.dom.querySelector(".dm-section-highlight")).not.toBeNull();

    clearPmSectionHighlight(e.view);
    expect(e.view.dom.querySelector(".dm-section-highlight")).toBeNull();
  });

  it("neither set nor clear changes the document (display-only, safe under suggest capture)", () => {
    const e = makeEditor();
    const doc = e.state.doc;
    const before = doc.toJSON();
    setPmSectionHighlight(e.view, posOfChild(doc, 2), posOfChild(doc, 2) + doc.child(2).nodeSize);
    expect(e.state.doc.toJSON()).toEqual(before);
    clearPmSectionHighlight(e.view);
    expect(e.state.doc.toJSON()).toEqual(before);
  });
});
