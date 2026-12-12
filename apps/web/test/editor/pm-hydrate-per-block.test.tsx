// @vitest-environment jsdom
// #1460 U4 (spec specs/one-model-editor-design.md D11): per-block on-demand
// hydration. A read-only view of a large document projects only what the
// reader touches — the block a pointer lands in, the blocks a copy spans, an
// anchor's, a reveal's, the focused cue's, a suggestion's — and leaves the
// rest pending for the idle slices. An editable view still projects
// everything on its first input, and so does printing. At every state the
// serializer baseline stays in lock-step with the editor doc.
import { Editor, Extension, type AnyExtension } from "@tiptap/core";
import { serializeMarker, type Annotation } from "@draftmesh/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hydratePendingRangeFor,
  parseMarkdownToPm,
  parseMarkdownToPmProgressive,
  type ParseResult,
} from "../../src/editor/pm/md-to-pm";
import { buildPmSchema, pmExtensions } from "../../src/editor/pm/pm-schema";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import {
  hydrationInputGuardPlugin,
  pendingBlockIndicesInRange,
  readOnlyDomSelectionRange,
  startProgressiveHydration,
  type Hydration,
  type HydrationScheduler,
} from "../../src/editor/pm/pm-hydrate";
import { createIslandCodeEditGate, islandExtensions } from "../../src/editor/pm/pm-islands";
import { suggestionDecorExtensions } from "../../src/editor/pm/pm-suggestion-decor";
import { FocusedAnchorExtension, setPmFocusedAnchor } from "../../src/editor/pm/pm-focused-anchor";
import { FOCUSED_ANCHOR_CLASS } from "../../src/editor/pm/focused-anchor-dom";
import { pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import { pmPositionToSourceOffset } from "../../src/editor/pm/pm-suggest-payload";
import { currentPmParseFor, findPmBlockIndexAtOffset, hydratePmSelectionBlocks } from "../../src/ui/document-view";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

const BLOCKS = [
  "# Title",
  "Alpha with **bold** text.",
  "Beta with *em* text.",
  "- one\n- two",
  "Gamma has the repeated phrase here.",
  "Delta has the repeated phrase too.",
  "Last paragraph.",
];
const SOURCE = BLOCKS.join("\n\n") + "\n";

/** An idle scheduler that never runs: only the on-demand paths hydrate. */
const idle: HydrationScheduler = { request: () => 0, cancel: () => {} };

let mounted: Editor[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const e of mounted) e.destroy();
  mounted = [];
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
});

function setup(
  opts: {
    source?: string;
    editable?: boolean;
    extensions?: (getSource: () => string) => AnyExtension[];
    eagerChars?: number;
    /** Mount the live island node view (its `stopEvent` included) with the reading gate on, as Read does. */
    reading?: boolean;
  } = {}
) {
  const source = opts.source ?? SOURCE;
  const seed = parseMarkdownToPmProgressive(source, buildPmSchema(), { eagerChars: opts.eagerChars ?? 0 });
  let hydration: Hydration | null = null;
  let parse: ParseResult = seed;
  const element = document.createElement("div");
  document.body.appendChild(element);
  const base =
    opts.reading === true
      ? [
          ...pmExtensions().filter((extension) => extension.name !== "opaqueBlock"),
          ...islandExtensions({ readingGate: createIslandCodeEditGate(true) }),
        ]
      : pmExtensions();
  const editor = new Editor({
    element,
    extensions: [
      ...base,
      Extension.create({ name: "hydrationGuard", addProseMirrorPlugins: () => [hydrationInputGuardPlugin(() => hydration)] }),
      ...(opts.extensions?.(() => parse.source) ?? []),
    ],
    content: seed.doc.toJSON(),
    editable: opts.editable ?? false,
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
  const getParse = (): ParseResult => parse;
  return { editor, source, getParse, hydration: hydration as Hydration };
}

function pendingIndices(parse: ParseResult): number[] {
  return parse.blocks.flatMap((b, i) => (b.pending === true ? [i] : []));
}

function childPos(editor: Editor, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += editor.state.doc.child(i).nodeSize;
  return pos;
}

function childDom(editor: Editor, index: number): HTMLElement {
  return editor.view.nodeDOM(childPos(editor, index)) as HTMLElement;
}

/** The inv6 shape: lossless, and the baseline's blocks describe the editor's children one for one. */
function expectLockStep(editor: Editor, parse: ParseResult, source: string): void {
  expect(serializeDocument(parse, editor.state.doc)).toBe(source);
  for (let i = 0; i < parse.blocks.length; i++) {
    expect(editor.state.doc.child(i)).toBe(parse.doc.child(i));
    expect(parse.blocks[i]!.pending === true).toBe(editor.state.doc.child(i).type.name === "pendingBlock");
  }
}

function selectDom(startNode: Node, startOffset: number, endNode: Node, endOffset: number): void {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

function textNodeContaining(root: Node, needle: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    if ((n.textContent ?? "").includes(needle)) return n as Text;
  }
  throw new Error(`no text node holds ${needle}`);
}

describe("per-block hydration (#1460 U4)", () => {
  it("pendingBlockIndicesInRange names the pending blocks a source range touches", () => {
    const seed = parseMarkdownToPmProgressive(SOURCE, buildPmSchema(), { eagerChars: 0 });
    const b4 = seed.blocks[4]!;
    expect(pendingBlockIndicesInRange(seed.blocks, b4.from + 3, b4.from + 3)).toEqual([4]);
    expect(pendingBlockIndicesInRange(seed.blocks, seed.blocks[2]!.from, seed.blocks[3]!.to)).toEqual([2, 3]);
    // The first block is projected eagerly, so it is never named.
    expect(pendingBlockIndicesInRange(seed.blocks, 0, 1)).toEqual([]);
  });

  it("a mousedown in a read-only view hydrates only the block under the pointer", () => {
    const { editor, source, getParse } = setup();
    expect(pendingIndices(getParse())).toEqual([1, 2, 3, 4, 5, 6]);
    childDom(editor, 2).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(pendingIndices(getParse())).toEqual([1, 3, 4, 5, 6]);
    expectLockStep(editor, getParse(), source);
    // A touch on another pending block takes that one too, and a press on a
    // projected block takes none.
    childDom(editor, 5).dispatchEvent(new Event("touchstart", { bubbles: true }));
    childDom(editor, 0).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(pendingIndices(getParse())).toEqual([1, 3, 4, 6]);
    expectLockStep(editor, getParse(), source);
  });

  it("a copy hydrates only the blocks the selection spans, and the clipboard carries projected text", () => {
    const { editor, source, getParse } = setup();
    const from = childDom(editor, 2);
    const to = childDom(editor, 3);
    selectDom(from.firstChild!, 0, to, to.childNodes.length);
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
    expect(pendingIndices(getParse())).toEqual([1, 4, 5, 6]);
    expectLockStep(editor, getParse(), source);
    const text = store["text/plain"] ?? "";
    expect(text).toContain("Beta with em text.");
    expect(text).toContain("one");
    expect(text).toContain("two");
    expect(text).not.toContain("*");
    expect(text).not.toContain("Gamma");
  });

  it("a drag out hydrates only the selected blocks too", () => {
    const { editor, source, getParse } = setup();
    const block = childDom(editor, 4);
    selectDom(block.firstChild!, 0, block, block.childNodes.length);
    editor.view.dom.dispatchEvent(new Event("dragstart", { bubbles: true }));
    expect(pendingIndices(getParse())).toEqual([1, 2, 3, 5, 6]);
    expectLockStep(editor, getParse(), source);
  });

  it("a reveal at an offset in a pending block hydrates that block and leaves the others pending", () => {
    const { editor, source, getParse } = setup();
    const handle = { getParse };
    const offset = source.indexOf("Delta has");
    const before = currentPmParseFor(editor, handle, source);
    // Read-only: the baseline itself, still partial — reading it never hydrates.
    expect(before).toBe(getParse());
    const index = findPmBlockIndexAtOffset(before.blocks, offset);
    expect(index).toBe(5);
    expect(index).toBe(findPmBlockIndexAtOffset(parseMarkdownToPm(source, buildPmSchema()).blocks, offset));
    hydratePendingRangeFor(editor.schema, source, offset, offset);
    expect(pendingIndices(getParse())).toEqual([1, 2, 3, 4, 6]);
    expect(editor.state.doc.child(5).type.name).toBe("paragraph");
    expectLockStep(editor, getParse(), source);
  });

  it("an anchor in a hydrated block maps to its own occurrence while a later repeat is still pending", () => {
    const { editor, source, getParse } = setup();
    // The pointer press projects block 4; the drag then selects inside it.
    childDom(editor, 4).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    const text = textNodeContaining(childDom(editor, 4), "repeated phrase");
    const at = (text.textContent ?? "").indexOf("repeated phrase");
    selectDom(text, at, text, at + "repeated phrase".length);
    hydratePmSelectionBlocks(editor, source);
    expect(pendingIndices(getParse())).toEqual([1, 2, 3, 5, 6]);
    const parse = currentPmParseFor(editor, { getParse }, source);
    const range = readOnlyDomSelectionRange(editor.view)!;
    const result = pmSelectionToAnchor(editor.state.doc, range.from, range.to, parse);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.hint.quote).toBe("repeated phrase");
      const first = source.indexOf("repeated phrase");
      expect(result.hint.spliceByteOffset).toBe(first);
    }
    expect(pendingIndices(getParse())).toEqual([1, 2, 3, 5, 6]);
  });

  it("an anchor in a later block maps to ITS occurrence while an earlier repeat is still pending", () => {
    const { editor, source, getParse } = setup();
    childDom(editor, 5).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    const text = textNodeContaining(childDom(editor, 5), "repeated phrase");
    const at = (text.textContent ?? "").indexOf("repeated phrase");
    selectDom(text, at, text, at + "repeated phrase".length);
    hydratePmSelectionBlocks(editor, source);
    // Block 4, holding the earlier occurrence, stays pending.
    expect(pendingIndices(getParse())).toEqual([1, 2, 3, 4, 6]);
    const parse = currentPmParseFor(editor, { getParse }, source);
    const range = readOnlyDomSelectionRange(editor.view)!;
    const second = source.indexOf("repeated phrase", source.indexOf("Delta"));
    const result = pmSelectionToAnchor(editor.state.doc, range.from, range.to, parse);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.hint.quote).toBe("repeated phrase");
      expect(result.hint.spliceByteOffset).toBe(second);
    }
    // Each endpoint maps on its own too (Read's multi-block Comment reads them).
    expect(pmPositionToSourceOffset(editor.state.doc, range.from, parse)?.offset).toBe(second);
    expect(pmPositionToSourceOffset(editor.state.doc, range.to, parse)?.offset).toBe(second + "repeated phrase".length);
  });

  it("the selection's own hydration keeps a live selection over a pending block on its projection", () => {
    const { editor, source, getParse } = setup();
    childDom(editor, 1).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    const start = textNodeContaining(childDom(editor, 1), "Alpha");
    const end = childDom(editor, 2);
    // A drag from projected text into a still-pending block.
    selectDom(start, 0, end, end.childNodes.length);
    hydratePmSelectionBlocks(editor, source);
    expect(pendingIndices(getParse())).toEqual([3, 4, 5, 6]);
    const { from, to } = editor.state.selection;
    expect(editor.state.doc.textBetween(from, to, "\n")).toContain("Beta with em text.");
    expectLockStep(editor, getParse(), source);
  });

  it("an editable keydown still hydrates everything", () => {
    const { editor, source, getParse } = setup({ editable: true });
    editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(pendingIndices(getParse())).toEqual([]);
    expectLockStep(editor, getParse(), source);
  });

  it("an editable pointer press still hydrates everything (the toolbar acts on its selection)", () => {
    const { editor, getParse } = setup({ editable: true });
    childDom(editor, 2).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(pendingIndices(getParse())).toEqual([]);
  });

  it("beforeprint hydrates everything, and cancel withdraws the listener", () => {
    const printed = setup();
    window.dispatchEvent(new Event("beforeprint"));
    expect(pendingIndices(printed.getParse())).toEqual([]);
    expectLockStep(printed.editor, printed.getParse(), printed.source);
    const cancelled = setup();
    cancelled.hydration.cancel();
    window.dispatchEvent(new Event("beforeprint"));
    expect(pendingIndices(cancelled.getParse())).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("the focused-anchor cue hydrates only the marker's block, and lights its own occurrence", () => {
    const { editor, source, getParse } = setup({ extensions: () => [FocusedAnchorExtension] });
    const second = source.indexOf("repeated phrase", source.indexOf("Delta"));
    const marker = {
      type: "comment",
      id: "c-1",
      author: "a",
      status: "open",
      replies: [],
      payload: { text: "…" },
      anchor: "repeated phrase",
      spliceByteOffset: second + "repeated phrase".length,
    } as unknown as Annotation;
    setPmFocusedAnchor(editor, marker, source, getParse);
    expect(pendingIndices(getParse())).toEqual([1, 2, 3, 4, 6]);
    const lit = [...editor.view.dom.querySelectorAll(`.${FOCUSED_ANCHOR_CLASS}`)];
    expect(lit.map((el) => el.textContent).join("")).toBe("repeated phrase");
    expect(childDom(editor, 5).contains(lit[0]!)).toBe(true);
    expectLockStep(editor, getParse(), source);
  });

  it("a suggestion anchored in a pending block hydrates that block, scheduled, so it paints", async () => {
    const suggestion = {
      type: "suggestion",
      id: "s-1",
      author: "a",
      status: "open",
      replies: [],
      anchor: "Delta",
      spliceByteOffset: 0,
      payload: { op: "replace", replacement: "Omega" },
    } as unknown as Annotation;
    const ser = serializeMarker(suggestion);
    if (!ser.ok) throw new Error(ser.error);
    const blocks = BLOCKS.slice();
    blocks[5] = `Delta${ser.marker} has the repeated phrase too.`;
    const source = blocks.join("\n\n") + "\n";
    const { editor, getParse } = setup({ source, extensions: (getSource) => suggestionDecorExtensions({ getSource }) });
    // Nothing happens inside the transaction that built the decorations.
    expect(pendingIndices(getParse())).toEqual([1, 2, 3, 4, 5, 6]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pendingIndices(getParse())).toEqual([1, 2, 3, 4, 6]);
    expect(editor.view.dom.querySelector('[data-dm-suggestion-id="s-1"]')).not.toBeNull();
    expectLockStep(editor, getParse(), source);
  });
});

// #1475: a Read drag that starts on an island (a block the projection refused,
// drawn like ordinary content in Read). The island's node view swallows its
// own events (`stopEvent`), so ProseMirror's handlers never see the press.
// jsdom has no layout and no native drag: the press case stubs a stacked
// layout, and the drag is a scripted DOM selection plus `selectionchange`.
const ISLAND_BLOCKS = [
  "Intro para.",
  // A ragged row: the projection refuses the table, so it is an island.
  "| Island | words |\n| --- | --- |\n| a | b |\n| c |",
  "After one has words.",
  "After two has words.",
  "After three has words.",
  "After four has words.",
];
const ISLAND_SOURCE = ISLAND_BLOCKS.join("\n\n") + "\n";
const ISLAND_EAGER = ISLAND_SOURCE.indexOf("After one");

function islandSetup() {
  const setupResult = setup({ source: ISLAND_SOURCE, reading: true, eagerChars: ISLAND_EAGER });
  const { editor, getParse } = setupResult;
  expect(editor.state.doc.child(1).type.name).toBe("opaqueBlock");
  expect(pendingIndices(getParse())).toEqual([2, 3, 4, 5]);
  const island = childDom(editor, 1);
  expect(island.classList.contains("pm-island")).toBe(true);
  return { ...setupResult, island, islandPos: childPos(editor, 1) };
}

/**
 * Each top-level child of `view.dom` laid out `height` px tall, stacked from
 * the document's top, everything else unmeasured. Returns a scroll: client
 * coordinates are the document's less `scrollY`.
 */
function stubStackedLayout(editor: Editor, height: number): (scrollY: number) => void {
  const root = editor.view.dom;
  let scrolled = 0;
  const rect = (top: number, h: number): DOMRect =>
    ({ x: 0, y: top, top, bottom: top + h, left: 0, right: 800, width: 800, height: h }) as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === root) return rect(-scrolled, root.children.length * height);
    if (this.parentNode === root) return rect(Array.prototype.indexOf.call(root.children, this) * height - scrolled, height);
    return rect(0, 0);
  });
  return (scrollY) => {
    scrolled = scrollY;
  };
}

/** A drag's DOM selection: anchored at `anchor`, extended to `focus` (the browser's own order). */
function dragDom(anchor: Node, anchorOffset: number, focus: Node, focusOffset: number): void {
  window.getSelection()!.setBaseAndExtent(anchor, anchorOffset, focus, focusOffset);
  document.dispatchEvent(new Event("selectionchange"));
}

describe("a Read drag that starts on an island (#1475)", () => {
  it("a press on an island projects ahead, as a press on a paragraph does", () => {
    // 400 px blocks against jsdom's 768 px window: the press band reaches
    // y = 1536, so blocks 2 and 3 (tops 800 and 1200) are ahead and 4 and 5
    // (tops 1600 and 2000) wait for the drag to move.
    const paragraph = islandSetup();
    stubStackedLayout(paragraph.editor, 400);
    textNodeContaining(childDom(paragraph.editor, 0), "Intro").parentElement!.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientY: 450 })
    );
    expect(pendingIndices(paragraph.getParse())).toEqual([4, 5]);
    window.dispatchEvent(new MouseEvent("mouseup", { buttons: 0 }));
    vi.restoreAllMocks();

    const { editor, island, getParse, source } = islandSetup();
    const scrollTo = stubStackedLayout(editor, 400);
    textNodeContaining(island, "Island").parentElement!.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientY: 450 })
    );
    expect(pendingIndices(getParse())).toEqual([4, 5]);
    expectLockStep(editor, getParse(), source);
    // The drag is tracked like a paragraph's: the page scrolls on and a move
    // with the button held projects ahead of the pointer.
    scrollTo(1000);
    window.dispatchEvent(new MouseEvent("mousemove", { buttons: 1, clientY: 700 }));
    window.dispatchEvent(new MouseEvent("mouseup", { buttons: 0 }));
    expect(pendingIndices(getParse())).toEqual([]);
    expectLockStep(editor, getParse(), source);
  });

  it("keeps the island in the selection when the drag reaches a pending block", () => {
    const { editor, island, islandPos, getParse, source } = islandSetup();
    // Chromium's press focuses the island (tabIndex -1); jsdom's does not.
    island.focus();
    const anchor = textNodeContaining(island, "Island");
    const target = childDom(editor, 3).firstChild!;
    dragDom(anchor, 2, target, 5);
    expect(pendingIndices(getParse())).toEqual([2, 4, 5]);
    expectLockStep(editor, getParse(), source);
    const { anchor: stateAnchor, from, to } = editor.state.selection;
    expect(stateAnchor).toBe(islandPos);
    expect(editor.state.doc.slice(from, to).content.firstChild?.type.name).toBe("opaqueBlock");
    // Over the still-pending block between, to the byte the reader reached.
    expect(to).toBeGreaterThan(childPos(editor, 3));
    expect(editor.state.doc.textBetween(childPos(editor, 3), to)).toBe("After");
    // The reader's own anchor is untouched.
    expect(window.getSelection()!.anchorNode).toBe(anchor);
    expect(window.getSelection()!.anchorOffset).toBe(2);

    // The drag moves on, into projected text and then another pending block.
    const projected = textNodeContaining(childDom(editor, 3), "After two");
    dragDom(anchor, 2, projected, 9);
    expect(editor.state.selection.anchor).toBe(islandPos);
    dragDom(anchor, 2, childDom(editor, 5).firstChild!, 4);
    expect(pendingIndices(getParse())).toEqual([2, 4]);
    expect(editor.state.selection.anchor).toBe(islandPos);
    expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to, "\n")).toContain(
      "After two has words."
    );
    expectLockStep(editor, getParse(), source);
  });

  it("keeps the island when an upward drag from it reaches a pending block, on its far edge", () => {
    const source = ["Intro para.", "After one has words.", ISLAND_BLOCKS[1], "Tail para."].join("\n\n") + "\n";
    // Only the first block eager: drag up from the island (projected by a
    // reveal) into the still-pending block above it.
    const { editor, getParse } = setup({ source, reading: true, eagerChars: 0 });
    hydratePendingRangeFor(editor.schema, source, source.indexOf("| Island"), source.indexOf("| Island"));
    expect(pendingIndices(getParse())).toEqual([1, 3]);
    const island = childDom(editor, 2);
    expect(island.classList.contains("pm-island")).toBe(true);
    island.focus();
    dragDom(textNodeContaining(island, "words"), 3, childDom(editor, 1).firstChild!, 6);
    expect(pendingIndices(getParse())).toEqual([3]);
    const { anchor, head } = editor.state.selection;
    const islandEnd = childPos(editor, 2) + editor.state.doc.child(2).nodeSize;
    expect(anchor).toBe(islandEnd);
    // The head on the byte the reader reached in the block above.
    expect(editor.state.doc.textBetween(head, anchor, "\n")).toBe("one has words.");
    expect(editor.state.doc.slice(head, anchor).content.lastChild?.type.name).toBe("opaqueBlock");
    // And the reader's anchor is still where they pressed.
    expect(window.getSelection()!.anchorNode).toBe(textNodeContaining(island, "words"));
  });

  it("ProseMirror's own read of a drag from an island keeps it with nothing pending, and a copy carries it", () => {
    const { editor, getParse } = setup({ source: ISLAND_SOURCE, reading: true, eagerChars: ISLAND_SOURCE.length });
    expect(pendingIndices(getParse())).toEqual([]);
    const island = childDom(editor, 1);
    island.focus();
    dragDom(textNodeContaining(island, "Island"), 2, textNodeContaining(childDom(editor, 3), "After two"), 5);
    const { anchor, from, to } = editor.state.selection;
    expect(anchor).toBe(childPos(editor, 1));
    expect(editor.state.doc.textBetween(from, to, "\n")).toBe("After one has words.\nAfter");
    const store: Record<string, string> = {};
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { clearData() {}, setData: (type: string, value: string) => void (store[type] = value), getData: () => "" },
    });
    editor.view.dom.dispatchEvent(event);
    expect(store["text/html"] ?? "").toContain("Island");
    expect(store["text/plain"] ?? "").toContain("After one has words.");
  });

  it("a drag from a paragraph, with ProseMirror owning the selection, is left to ProseMirror's own write", () => {
    const { editor, getParse } = islandSetup();
    // pm-editor.tsx makes a read-only root focusable; a press on a paragraph focuses it.
    editor.view.dom.setAttribute("tabindex", "-1");
    editor.view.dom.focus();
    window.getSelection()!.setBaseAndExtent(textNodeContaining(childDom(editor, 0), "Intro"), 2, childDom(editor, 3).firstChild!, 5);
    const extend = vi.spyOn(Selection.prototype, "setBaseAndExtent");
    document.dispatchEvent(new Event("selectionchange"));
    expect(pendingIndices(getParse())).toEqual([2, 4, 5]);
    expect(extend).not.toHaveBeenCalled();
    const { from, to } = editor.state.selection;
    expect(editor.state.doc.textBetween(from, to, "\n")).toBe("tro para.\nAfter");
  });

  it("keeps the island when the drag starts in its trailing text (the last cell of its last row)", () => {
    // A point there is one ProseMirror's leaf heuristic puts on the island's
    // END (an ancestor has a previous sibling, none up to the wrapper has a
    // next one), where the island must still be found.
    const source = "Intro para.\n\n| Island | words |\n| --- | --- |\n| c |\n| a | b |\n\nAfter one has words.\n\nAfter two has words.\n";
    const { editor } = setup({ source, reading: true, eagerChars: source.length });
    expect(editor.state.doc.child(1).type.name).toBe("opaqueBlock");
    const island = childDom(editor, 1);
    island.focus();
    const last = textNodeContaining(island, "b");
    dragDom(last, 0, textNodeContaining(childDom(editor, 2), "After one"), 5);
    const { anchor, from, to } = editor.state.selection;
    expect(anchor).toBe(childPos(editor, 1));
    expect(editor.state.doc.slice(from, to).content.firstChild?.type.name).toBe("opaqueBlock");
    expect(editor.state.doc.textBetween(from, to, "\n")).toBe("After");

    // And upward, from the same point to the paragraph above: the island's far edge.
    dragDom(last, 0, textNodeContaining(childDom(editor, 0), "Intro"), 2);
    const up = editor.state.selection;
    expect(up.anchor).toBe(childPos(editor, 1) + editor.state.doc.child(1).nodeSize);
    expect(editor.state.doc.slice(up.from, up.to).content.lastChild?.type.name).toBe("opaqueBlock");
  });

  it("a click inside an island still selects nothing", () => {
    const { editor, island } = islandSetup();
    island.focus();
    const text = textNodeContaining(island, "Island");
    dragDom(text, 2, text, 2);
    expect(editor.state.selection.empty).toBe(true);
  });
});
