// @vitest-environment jsdom
// #1460 U4: Read (View) on the PM surface while a large document still has
// pending (not yet projected) blocks: the margin geometry, and a reader's
// selection that ENDS INSIDE a still-pending block.
//
//  - After any hydration the baseline doc is the live doc, which may carry
//    Tiptap's trailing paragraph past the block map; that must not unalign
//    the margin, or every marker in a still-pending block loses its badge.
//  - A DOM endpoint inside a pending atom's drawn text has no PM position of
//    its own. It must still name that block for hydration (so the selection,
//    a copy and a comment anchor keep its text), and land back on the byte it
//    named once the block is projected — exactly where the block maps
//    positions, approximately (never past the byte) where it does not, at
//    the near edge where it projects no text — and in its own direction.
//  - A hover projects the pending block under the pointer; a press that
//    still lands on one is taken over (the browser starts no selection on a
//    node replaced under its press).
import { Editor, Extension } from "@tiptap/core";
import { parseMarkers, serializeMarker, type Annotation } from "@draftmesh/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { pmMarginGeometry } from "../../src/editor/margin-geometry";

import { parseMarkdownToPmProgressive, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { buildPmSchema, pmExtensions } from "../../src/editor/pm/pm-schema";
import {
  hydrationInputGuardPlugin,
  readOnlyDomSelectionRange,
  startProgressiveHydration,
  type Hydration,
  type HydrationScheduler,
} from "../../src/editor/pm/pm-hydrate";
import { ClipboardTextExtension } from "../../src/editor/pm/pm-clipboard-text";
import { pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import { pmPositionToSourceOffset } from "../../src/editor/pm/pm-suggest-payload";
import { currentPmParseFor, hydratePmSelectionBlocks } from "../../src/ui/document-view";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

const BLOCKS = ["# Title", "Alpha with **bold** text.", "Beta with *em* text.", "Gamma paragraph.", "Last paragraph."];
const SOURCE = BLOCKS.join("\n\n") + "\n";
const idle: HydrationScheduler = { request: () => 0, cancel: () => {} };

let mounted: Editor[] = [];
afterEach(() => {
  for (const e of mounted) e.destroy();
  mounted = [];
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
});

function setup(source: string = SOURCE) {
  const seed = parseMarkdownToPmProgressive(source, buildPmSchema(), { eagerChars: 0 });
  let hydration: Hydration | null = null;
  let parse: ParseResult = seed;
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: [
      ...pmExtensions(),
      ClipboardTextExtension.configure({ getMode: () => "view" }),
      Extension.create({ name: "hydrationGuard", addProseMirrorPlugins: () => [hydrationInputGuardPlugin(() => hydration)] }),
    ],
    content: seed.doc.toJSON(),
    editable: false,
  });
  mounted.push(editor);
  parse = Object.freeze({ ...seed, doc: editor.state.doc });
  hydration = startProgressiveHydration({
    view: editor.view,
    getParse: () => parse,
    setParse: (p) => {
      parse = p;
    },
    scheduler: idle,
  });
  return { editor, getParse: (): ParseResult => parse };
}

function childDom(editor: Editor, index: number): HTMLElement {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += editor.state.doc.child(i).nodeSize;
  return editor.view.nodeDOM(pos) as HTMLElement;
}

function textNodeContaining(root: Node, needle: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    if ((n.textContent ?? "").includes(needle)) return n as Text;
  }
  throw new Error(`no text node holds ${needle}`);
}

/** A drag from "Alpha" (block 1, projected by its mousedown) to just after "Beta with" inside pending block 2. */
function dragIntoPendingBlock(editor: Editor): void {
  childDom(editor, 1).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  const start = textNodeContaining(childDom(editor, 1), "Alpha");
  const pendingText = textNodeContaining(childDom(editor, 2), "Beta with");
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(pendingText, "Beta with".length);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

describe("pmMarginGeometry: a marker in a still-pending block after another block hydrates", () => {
  it("keeps its badge position (the trailing paragraph must not unalign the baseline)", () => {
    const marker = serializeMarker({
      type: "comment",
      id: "m-late",
      author: null,
      status: "open",
      replies: [],
      payload: { text: "x" },
      spliceByteOffset: 0,
      anchor: "Gamma",
    } as unknown as Annotation);
    if (!marker.ok) throw new Error(marker.error);
    const blocks = BLOCKS.slice();
    blocks[3] = `Gamma${marker.marker} paragraph.`;
    blocks.push("- a list\n- as the last block");
    const source = blocks.join("\n\n") + "\n";
    const { editor, getParse } = setup(source);
    const annotation = parseMarkers(source).annotations.find((a) => a.id === "m-late")!;
    const geometry = pmMarginGeometry(editor, getParse, { getSource: () => source });
    // Before any hydration the pending block's box places it.
    expect(geometry.topFor(annotation, 0)).not.toBeNull();
    // The reader presses on block 1 (a View mousedown hydrates just that block).
    childDom(editor, 1).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(getParse().blocks[1]!.pending === true).toBe(false);
    expect(getParse().blocks[3]!.pending).toBe(true);
    // Mechanism: the hydration kept the live doc (with Tiptap's trailing
    // paragraph after the final list) as the baseline doc, one child longer
    // than its block map — which unaligns the margin geometry.
    expect(getParse().doc.childCount).toBeGreaterThan(getParse().blocks.length);
    // Block 3 is still pending: its marker must still have a place in the margin.
    expect(geometry.topFor(annotation, 0)).not.toBeNull();
  });
});

describe("Read hydration: a selection that ends inside a pending block", () => {
  it("the settled-selection hydration projects the pending block the selection ends in", () => {
    const { editor, getParse } = setup();
    dragIntoPendingBlock(editor);
    expect(editor.state.doc.child(2).type.name).toBe("pendingBlock");
    hydratePmSelectionBlocks(editor, SOURCE);
    // The reader selected text inside block 2: it must be projected so the
    // anchor helpers can read it.
    expect(getParse().blocks[2]!.pending === true).toBe(false);
  });

  it("a comment from that selection anchors on the bytes the reader selected (through 'Beta with')", () => {
    const { editor, getParse } = setup();
    dragIntoPendingBlock(editor);
    hydratePmSelectionBlocks(editor, SOURCE);
    const parse = currentPmParseFor(editor, { getParse }, SOURCE);
    const range = readOnlyDomSelectionRange(editor.view)!;
    // The fine anchor refuses a range across blocks; Read takes the source
    // slice between the two mapped endpoints instead (document-view.tsx
    // `currentPmMultiBlockAnchor`), as main's CM View anchored the whole drag.
    const fine = pmSelectionToAnchor(editor.state.doc, range.from, range.to, parse);
    expect(fine.ok ? null : fine.reason).toBe("multi-block");
    const start = pmPositionToSourceOffset(editor.state.doc, range.from, parse);
    const end = pmPositionToSourceOffset(editor.state.doc, range.to, parse);
    expect(start?.offset).toBe(SOURCE.indexOf("Alpha"));
    expect(end?.offset).toBe(SOURCE.indexOf("Beta with") + "Beta with".length);
  });

  it("before hydration the range covers the whole pending block and keeps the byte the endpoint named", () => {
    const { editor } = setup();
    dragIntoPendingBlock(editor);
    const range = readOnlyDomSelectionRange(editor.view)!;
    let blockEnd = 0;
    for (let i = 0; i <= 2; i++) blockEnd += editor.state.doc.child(i).nodeSize;
    expect(editor.state.doc.child(2).type.name).toBe("pendingBlock");
    expect(range.to).toBe(blockEnd);
    expect(range.fromSource).toBeUndefined();
    expect(range.toSource).toBe(SOURCE.indexOf("Beta with") + "Beta with".length);
  });

  it("a hidden marker before the endpoint in the pending block is counted back into the source byte", () => {
    const marker = serializeMarker({
      type: "comment",
      id: "m-hidden",
      author: null,
      status: "open",
      replies: [],
      payload: { text: "x" },
      spliceByteOffset: 0,
      anchor: "Beta",
    } as unknown as Annotation);
    if (!marker.ok) throw new Error(marker.error);
    const blocks = BLOCKS.slice();
    blocks[2] = `Beta${marker.marker} with *em* text.`;
    const source = blocks.join("\n\n") + "\n";
    const { editor } = setup(source);
    childDom(editor, 1).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(editor.state.doc.child(2).type.name).toBe("pendingBlock");
    const start = textNodeContaining(childDom(editor, 1), "Alpha");
    // The drawn text hides the envelope: "Beta with ..." reads as one run.
    const pendingText = textNodeContaining(childDom(editor, 2), "Beta with");
    const drawn = pendingText.textContent ?? "";
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(pendingText, drawn.indexOf(" with") + " with".length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const mapped = readOnlyDomSelectionRange(editor.view)!;
    expect(mapped.toSource).toBe(source.indexOf(" with *em*") + " with".length);
  });

  it("a copy of that selection carries the selected visible text, not the pending block's raw bytes", () => {
    const { editor } = setup();
    dragIntoPendingBlock(editor);
    // Let ProseMirror read the DOM selection, as the browser's selectionchange does.
    document.dispatchEvent(new Event("selectionchange"));
    (editor.view as unknown as { domObserver: { flush(): void } }).domObserver.flush();
    const store: Record<string, string> = {};
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        clearData() {},
        setData(type: string, value: string) {
          store[type] = value;
        },
        getData: (type: string) => store[type] ?? "",
      },
    });
    editor.view.dom.dispatchEvent(event);
    const text = store["text/plain"] ?? "";
    expect(text).toContain("Alpha with bold text.");
    // The part of the drag inside the (pending) block 2 must reach the clipboard.
    expect(text).toContain("Beta with");
  });
});

function firstText(root: Node): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const n = walker.nextNode();
  if (n === null) throw new Error("no text");
  return n as Text;
}

function selectDom(anchor: Node, anchorOffset: number, focus: Node, focusOffset: number): void {
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.setBaseAndExtent(anchor, anchorOffset, focus, focusOffset);
}

/** Let the window's selectionchange handler, then ProseMirror, read the DOM selection. */
function settleSelection(editor: Editor): void {
  document.dispatchEvent(new Event("selectionchange"));
  (editor.view as unknown as { domObserver: { flush(): void } }).domObserver.flush();
}

/**
 * Drag from the start of projected block 0 to `drawnPrefix.length` into
 * pending block `k`'s drawn text, then let the selectionchange handler and
 * ProseMirror read it. Returns the selected text.
 */
function dragEndingIn(source: string, k: number, drawnPrefix: string): { text: string; pendingBefore: boolean } {
  const { editor } = setup(source);
  childDom(editor, 0).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  const pendingBefore = editor.state.doc.child(k).type.name === "pendingBlock";
  const pendingText = firstText(childDom(editor, k));
  expect((pendingText.textContent ?? "").startsWith(drawnPrefix)).toBe(true);
  selectDom(firstText(childDom(editor, 0)), 0, pendingText, drawnPrefix.length);
  settleSelection(editor);
  const { from, to } = editor.state.selection;
  return { text: editor.state.doc.textBetween(from, to, "\n"), pendingBefore };
}

const HEAD = "# Title";

describe("Read: a drag that ends inside a pending block keeps the byte it named, whatever the block", () => {
  it("paragraph with emphasis: ends after the 'b' of bold", () => {
    const r = dragEndingIn(`${HEAD}\n\nAlpha with **bold** text.\n`, 1, "Alpha with **b");
    expect(r.pendingBefore).toBe(true);
    expect(r.text.endsWith("Alpha with b")).toBe(true);
  });

  it("bullet list: ends after 'tw' of the second item", () => {
    const r = dragEndingIn(`${HEAD}\n\n- one\n- two\n\nAfter.\n`, 1, "- one\n- tw");
    expect(r.pendingBefore).toBe(true);
    expect(r.text.endsWith("tw")).toBe(true);
  });

  it("blockquote: ends after 'quoted'", () => {
    const r = dragEndingIn(`${HEAD}\n\n> quoted line here\n\nAfter.\n`, 1, "> quoted");
    expect(r.pendingBefore).toBe(true);
    expect(r.text.endsWith("quoted")).toBe(true);
  });

  it("heading: ends after 'Sub'", () => {
    const r = dragEndingIn(`${HEAD}\n\n## Sub heading\n\nAfter.\n`, 1, "## Sub");
    expect(r.pendingBefore).toBe(true);
    expect(r.text.endsWith("Sub")).toBe(true);
  });

  it("fenced code: ends after 'code l'", () => {
    const r = dragEndingIn(`${HEAD}\n\n\`\`\`\ncode line\n\`\`\`\n\nAfter.\n`, 1, "\`\`\`\ncode l");
    expect(r.pendingBefore).toBe(true);
    expect(r.text.endsWith("code l")).toBe(true);
  });

  it("table: ends after the first 'd' of 'dd'", () => {
    const r = dragEndingIn(`${HEAD}\n\n| h1 | h2 |\n| --- | --- |\n| cc | dd |\n\nAfter.\n`, 1, "| h1 | h2 |\n| --- | --- |\n| cc | d");
    expect(r.pendingBefore).toBe(true);
    expect(r.text.endsWith("d")).toBe(true);
    expect(r.text.endsWith("dd")).toBe(false);
  });

  it("ordered list: ends after 'sec'", () => {
    const r = dragEndingIn(`${HEAD}\n\n1. first\n2. second\n\nAfter.\n`, 1, "1. first\n2. sec");
    expect(r.pendingBefore).toBe(true);
    expect(r.text.endsWith("sec")).toBe(true);
  });

  it("indented list item (arm-3 / anchorsWhole shape): ends after 'tw'", () => {
    const r = dragEndingIn(`${HEAD}\n\n  - one\n  - two\n\nAfter.\n`, 1, "  - one\n  - tw");
    expect(r.pendingBefore).toBe(true);
    expect(r.text.endsWith("tw")).toBe(true);
  });

  it("paragraph with an escape (&amp;, no exact mapping): ends after 'Tom', never the whole block", () => {
    const r = dragEndingIn(`${HEAD}\n\nTom &amp; Jerry run.\n\nAfter.\n`, 1, "Tom");
    expect(r.pendingBefore).toBe(true);
    expect(r.text).toBe("Title\nTom");
  });

  it("an end just past an entity keeps the entity's character, and no more", () => {
    const r = dragEndingIn(`${HEAD}\n\nTom &amp; Jerry run.\n\nAfter.\n`, 1, "Tom &amp; J");
    expect(r.text).toBe("Title\nTom & J");
  });

  it("an end just past a decoded character reference (&copy;) keeps its character", () => {
    const r = dragEndingIn(`${HEAD}\n\nTom &copy; 2024 Jerry run.\n\nAfter.\n`, 1, "Tom &copy; 20");
    expect(r.text).toBe("Title\nTom © 20");
  });

  it("a block that projects no text (a thematic break) takes its near edge: the range does not grow over it", () => {
    const r = dragEndingIn(`${HEAD}\n\n***\n\nAfter.\n`, 1, "**");
    expect(r.pendingBefore).toBe(true);
    expect(r.text).toBe("Title");
  });
});

describe("Read: a START endpoint inside a pending block keeps its byte too", () => {
  it("a start past a decoded character reference (&copy;) does not grow back over it", () => {
    const source = `${HEAD}\n\nTom &copy; 2024 Jerry run.\n\nAfter that.\n`;
    const { editor } = setup(source);
    const drawn = firstText(childDom(editor, 1));
    const after = firstText(childDom(editor, 2));
    selectDom(drawn, "Tom &copy; 2024 ".length, after, "After".length);
    settleSelection(editor);
    const { from, to } = editor.state.selection;
    expect(editor.state.doc.textBetween(from, to, "\n")).toBe("Jerry run.\nAfter");
  });

  it("a start just past an entity begins at the next projected character", () => {
    const source = `${HEAD}\n\nTom &amp; Jerry run.\n\nAfter that.\n`;
    const { editor } = setup(source);
    const drawn = firstText(childDom(editor, 1));
    const after = firstText(childDom(editor, 2));
    selectDom(drawn, "Tom &amp; ".length, after, "After".length);
    settleSelection(editor);
    const { from, to } = editor.state.selection;
    expect(editor.state.doc.textBetween(from, to, "\n")).toBe("Jerry run.\nAfter");
  });
});

describe("Read: a hydration re-applies the live DOM selection as it is", () => {
  it("a BACKWARD selection keeps its direction (an upward drag's anchor stays at the bottom)", () => {
    const { editor, getParse } = setup();
    const top = textNodeContaining(childDom(editor, 0), "Title");
    const bottom = textNodeContaining(childDom(editor, 2), "Beta with");
    // Anchor in block 2 (drawn raw), head up in block 0.
    selectDom(bottom, "Beta".length, top, 0);
    settleSelection(editor);
    expect(getParse().blocks[2]!.pending === true).toBe(false);
    const sel = editor.state.selection;
    expect(sel.anchor).toBeGreaterThan(sel.head);
    // Block 1, wholly inside the range, waits (for a copy or an anchor).
    expect(editor.state.doc.textBetween(sel.from, sel.to, "\n")).toBe("Title\nBeta");
    // A later hydration elsewhere (block 4, below) keeps the direction too.
    const dom = window.getSelection()!;
    const anchorNode = dom.anchorNode;
    const anchorOffset = dom.anchorOffset;
    childDom(editor, 4).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(getParse().blocks[4]!.pending === true).toBe(false);
    expect(editor.state.selection.anchor).toBeGreaterThan(editor.state.selection.head);
    expect(window.getSelection()!.anchorNode).toBe(anchorNode);
    expect(window.getSelection()!.anchorOffset).toBe(anchorOffset);
  });

  it("a collapsed caret is carried into the state, so it is not written back over the DOM", () => {
    const { editor, getParse } = setup();
    // The press on block 1 projects it; the caret lands in its text.
    childDom(editor, 1).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    const text = textNodeContaining(childDom(editor, 1), "Alpha");
    selectDom(text, 3, text, 3);
    // ProseMirror has not read it (no selectionchange yet): its state is stale.
    const caretPos = editor.view.posAtDOM(text, 3);
    expect(editor.state.selection.from).not.toBe(caretPos);
    // A hydration elsewhere now must take the caret, not write the stale state over it.
    childDom(editor, 3).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(getParse().blocks[3]!.pending === true).toBe(false);
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.from).toBe(caretPos);
    expect(window.getSelection()!.anchorNode).toBe(text);
    expect(window.getSelection()!.anchorOffset).toBe(3);
  });
});

/** Where the browser names a caret position (jsdom does not): `at()` answers every point. */
function stubCaretRangeFromPoint(at: () => { node: Node; offset: number }): void {
  Object.defineProperty(document, "caretRangeFromPoint", {
    configurable: true,
    value: () => {
      const p = at();
      const r = document.createRange();
      r.setStart(p.node, p.offset);
      return r;
    },
  });
}

describe("Read: a pointer and a pending block, before the press", () => {
  it("a hover (no button) over a pending block projects that block alone", () => {
    const { editor, getParse } = setup();
    childDom(editor, 2).dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 0 }));
    expect(getParse().blocks[2]!.pending === true).toBe(false);
    expect(getParse().blocks[1]!.pending).toBe(true);
    expect(getParse().blocks[3]!.pending).toBe(true);
    // With a button held it is a drag, not a hover: nothing projected here.
    childDom(editor, 3).dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
    expect(getParse().blocks[3]!.pending).toBe(true);
  });

  it("a press that lands on a still-pending block is taken over: caret where the pointer is, and the drag extends it", () => {
    const { editor, getParse } = setup();
    // Where the browser names a caret position (jsdom does not): block 2's
    // projected text at first, then block 0's.
    let point: () => { node: Node; offset: number } = () => ({ node: textNodeContaining(childDom(editor, 2), "Beta"), offset: 2 });
    stubCaretRangeFromPoint(() => point());
    try {
      const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true, buttons: 1 });
      childDom(editor, 2).dispatchEvent(press);
      expect(getParse().blocks[2]!.pending === true).toBe(false);
      // The browser starts no selection on a node replaced under its press,
      // so the guard does: its default is cancelled and the caret is set.
      expect(press.defaultPrevented).toBe(true);
      const sel = window.getSelection()!;
      const beta = textNodeContaining(childDom(editor, 2), "Beta");
      expect(sel.isCollapsed).toBe(true);
      expect(sel.anchorNode).toBe(beta);
      expect(sel.anchorOffset).toBe(2);
      point = () => ({ node: textNodeContaining(childDom(editor, 0), "Title"), offset: 2 });
      window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientY: -10 }));
      expect(sel.anchorNode).toBe(beta);
      expect(sel.anchorOffset).toBe(2);
      expect(sel.focusNode).toBe(textNodeContaining(childDom(editor, 0), "Title"));
      expect(sel.focusOffset).toBe(2);
      // Released: later moves no longer extend it.
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      point = () => ({ node: beta, offset: 4 });
      window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
      expect(sel.focusOffset).toBe(2);
    } finally {
      Reflect.deleteProperty(document, "caretRangeFromPoint");
    }
  });

  it("a press on a projected block is left to the browser", () => {
    const { editor } = setup();
    stubCaretRangeFromPoint(() => ({ node: textNodeContaining(childDom(editor, 0), "Title"), offset: 1 }));
    try {
      const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      childDom(editor, 0).dispatchEvent(press);
      expect(press.defaultPrevented).toBe(false);
    } finally {
      Reflect.deleteProperty(document, "caretRangeFromPoint");
    }
  });
});
