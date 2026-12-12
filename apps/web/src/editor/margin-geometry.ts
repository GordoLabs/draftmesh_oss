// #1460 U4 (spec D5, §7 item 9): WHERE a marker's margin chip and gutter badge
// go, as an adapter over whichever surface is showing the document.
//
// The two positioning layers (annotation-margin.tsx's in-place chips,
// marker-body-layer.tsx's numbered badges) used to read CodeMirror geometry
// directly, which is why they were switched off on the ProseMirror surface. They
// now ask a `MarginGeometry` instead:
//
//  - `pmMarginGeometry(editor, getParse)` — the ProseMirror surface, in every
//    mode (View, Suggest, Edit). The marker's anchor is resolved with the same
//    rule the focused-anchor cue lights it with (pm-anchor-range.ts), and the
//    top is `view.coordsAtPos(from)`. A marker whose anchor sits in a block that
//    is still PENDING (progressive projection, #1451 U1b) or in an island is
//    positioned at that block's own rect: this module never hydrates a block —
//    a margin that projected the document to measure it would undo the point of
//    projecting it lazily.
//  - `cmCodeMarginGeometry(view)` — the CodeMirror buffer, for Code mode: the
//    CM coordinates at the resolved anchor.
//
// Every `top` is a DIFFERENCE between two rects read in the same pass — the
// anchor's and the layer's own (`layerTop`, issue #245) — so it is invariant
// under an ancestor region's scroll. `subscribe` reports the changes that move
// an anchor without changing the marker list: a transaction (an edit, a
// hydration slice), a scroll, a resize, an image finishing loading.
//
// #409: a geometry crosses a React prop boundary, so it is a plain object of
// closures — no own property holds the editor or the view (React's DEV props
// walker reads three levels deep, and a CM view parks the window within reach).
// Callers memoize it on the view/editor so its identity is stable.
//
// Never throws: a position that cannot be read is null, and the layer hides
// that marker for the pass.
import type { EditorView } from "@codemirror/view";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorView as PmView } from "@tiptap/pm/view";
import type { Annotation } from "@draftmesh/contracts";

import { anchorRangeFor } from "../workspaces/anchor-range";
import {
  markerPositionContext,
  resolvedAnchorRange,
  type MarkerPositionContext,
} from "./marker-anchor-position";
import type { ParseResult, PmBlockRange } from "./pm/md-to-pm";
import { listItemPosForRange, pmRangeForMarker, pmRangeInBlock } from "./pm/pm-anchor-range";

export interface MarginGeometry {
  /**
   * The vertical offset (px) at which `marker`'s chip or badge belongs, in the
   * coordinate space of the layer drawing it (`layerTop` is that layer's own
   * viewport-relative top), or null when it cannot be placed this pass.
   */
  topFor(marker: Annotation, layerTop: number): number | null;
  /** Call `onChange` whenever positions may have moved; returns the unsubscribe. */
  subscribe(onChange: () => void): () => void;
}

// ---------------------------------------------------------------------------
// CodeMirror (Code mode)
// ---------------------------------------------------------------------------

/** CM geometry at `offset`, relative to `layerTop`, or null. Never throws. */
export function computeTop(view: EditorView, offset: number, layerTop: number): number | null {
  // coordsAtPos can THROW (not just return null) when CM's measurement hits a
  // range it can't read — jsdom's Range has no `getClientRects`. The contract is
  // "never throw", so it falls through to the domAtPos fallback.
  try {
    const coords = view.coordsAtPos(offset);
    if (coords !== null) return coords.top - layerTop;
  } catch {
    // fall through
  }
  // coordsAtPos could not measure the offset (jsdom, or a line CM has not
  // laid out). domAtPos still resolves SOME node there, near the anchor.
  try {
    const { node } = view.domAtPos(offset);
    const el: Element | null = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    if (el === null) return null;
    return el.getBoundingClientRect().top - layerTop;
  } catch {
    return null;
  }
}

/**
 * Issue #465: beside the passage the marker is ABOUT (its resolved anchor), not
 * beside its envelope: CM geometry at the anchor's start; with no resolvable
 * anchor, `computeTop` at `spliceByteOffset`. `ctx` null keeps the pre-#465
 * behaviour.
 */
function cmMarkerTop(
  view: EditorView,
  marker: Annotation,
  layerTop: number,
  ctx: MarkerPositionContext | null
): number | null {
  const range = ctx === null ? null : resolvedAnchorRange(ctx.source, marker, ctx.regions);
  if (ctx === null || range === null) return computeTop(view, marker.spliceByteOffset, layerTop);
  return computeTop(view, range.from, layerTop);
}

/** The CodeMirror buffer's geometry (Code mode). Memoize it on `view`. */
export function cmCodeMarginGeometry(view: EditorView): MarginGeometry {
  // Read once per render pass and shared by every marker in it: the document
  // string and its comment regions. A pass is synchronous,
  // so the context is dropped at the next microtask.
  let passContext: MarkerPositionContext | null | undefined;
  const context = (): MarkerPositionContext | null => {
    if (passContext === undefined) {
      passContext = markerPositionContext(view);
      queueMicrotask(() => {
        passContext = undefined;
      });
    }
    return passContext;
  };
  return {
    topFor: (marker, layerTop) => cmMarkerTop(view, marker, layerTop, context()),
    subscribe(onChange) {
      const scroller = view.scrollDOM;
      scroller.addEventListener("scroll", onChange, { passive: true });
      window.addEventListener("resize", onChange);
      // jsdom has no ResizeObserver — scroll/resize only there.
      const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => onChange());
      observer?.observe(view.dom);
      return () => {
        scroller.removeEventListener("scroll", onChange);
        window.removeEventListener("resize", onChange);
        observer?.disconnect();
      };
    },
  };
}

// ---------------------------------------------------------------------------
// ProseMirror (View, Suggest, Edit)
// ---------------------------------------------------------------------------

/** Where to measure: a text position (`coordsAtPos`) or a node's own box (`nodeDOM`). */
type PmTarget = { pos: number } | { node: number };

interface DocIndex {
  parse: ParseResult;
  source: string;
  /** Absolute position of each top-level child. */
  childPos: number[];
  /**
   * Whether the parse's block map may be used at all (same source, a map for
   * every child of its doc). Each use still checks that `doc.child(i)` IS the
   * parse's node — an edit replaces the nodes it touches, and a trailing empty
   * paragraph (Tiptap's TrailingNode) may follow the last block.
   */
  aligned: boolean;
  /** markerChip id → its position; built on first use. */
  chips: Map<string, number> | null;
  targets: Map<string, PmTarget | null>;
}

/** The index of the block in `blocks` containing `offset` (`[from, to)`), or -1. */
function blockIndexAt(blocks: readonly PmBlockRange[], offset: number): number {
  let lo = 0;
  let hi = blocks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const block = blocks[mid]!;
    if (offset < block.from) hi = mid - 1;
    else if (offset >= block.to) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** A block whose words cannot be searched — measured as a whole instead. */
function isOpaqueChild(node: PMNode, block: PmBlockRange): boolean {
  return block.pending === true || block.editable === false || node.isAtom;
}

function chipPositions(doc: PMNode): Map<string, number> {
  const out = new Map<string, number>();
  doc.descendants((node, pos) => {
    if (node.type.name === "markerChip") {
      const id = node.attrs["markerId"];
      if (typeof id === "string" && id !== "" && !out.has(id)) out.set(id, pos);
      return false;
    }
    return !node.isAtom;
  });
  return out;
}

function resolvePmTarget(doc: PMNode, index: DocIndex, marker: Annotation): PmTarget | null {
  const { parse, source, aligned, childPos } = index;
  /** The top-level child whose source block contains `offset`, when aligned. */
  const alignedChild = (offset: number): number => {
    if (!aligned) return -1;
    const i = blockIndexAt(parse.blocks, offset);
    return i !== -1 && i < doc.childCount && doc.child(i) === parse.doc.child(i) ? i : -1;
  };

  const range = anchorRangeFor(source, marker);
  if (range !== null) {
    const i = alignedChild(range.from);
    if (i !== -1) {
      const node = doc.child(i);
      const block = parse.blocks[i]!;
      // A pending block (never hydrated here) or an island: its own box.
      if (isOpaqueChild(node, block)) return { node: childPos[i]! };
      const match = pmRangeInBlock(node, childPos[i]!, source, block, range);
      if (match !== null) return { pos: match.from };
      // Issue #465: a quote the projected text does not carry verbatim — a
      // list item quoted with its bullet, as the block 💬 records it — still
      // belongs beside its own item, never beside the envelope after the list.
      const item = listItemPosForRange(node, childPos[i]!, source, block, range);
      if (item !== null) return { node: item };
      // The anchor's own block is known, which beats the chip (the envelope
      // follows the block it annotates).
      return { node: childPos[i]! };
    } else {
      // The parse no longer describes the doc (an edit split a block): the
      // unscoped rule over the whole projected doc.
      const match = pmRangeForMarker(doc, marker, source);
      if (match !== null) return { pos: match.from };
    }
  }

  // The marker's own chip, wherever its envelope projected to.
  index.chips ??= chipPositions(doc);
  const chip = index.chips.get(marker.id);
  if (chip !== undefined) return { node: chip };

  // An envelope with no chip of its own — still inside a pending block or an
  // island, or simply not projected as one: the box of the block it sits in.
  // The CodeMirror geometry's last resort is the same (`computeTop` at
  // `spliceByteOffset`), so a marker is never dropped from the margin merely
  // for having no resolvable anchor.
  const envelope = alignedChild(marker.spliceByteOffset);
  if (envelope !== -1) return { node: childPos[envelope]! };
  return null;
}

function nodeTop(view: PmView, pos: number, layerTop: number): number | null {
  try {
    const dom = view.nodeDOM(pos);
    if (!(dom instanceof Element)) return null;
    const top = dom.getBoundingClientRect().top;
    return Number.isFinite(top) ? top - layerTop : null;
  } catch {
    return null;
  }
}

function posTop(view: PmView, pos: number, layerTop: number): number | null {
  try {
    const top = view.coordsAtPos(pos).top;
    if (Number.isFinite(top)) return top - layerTop;
  } catch {
    // jsdom has no Range layout: fall through to the containing element's box.
  }
  try {
    const { node } = view.domAtPos(pos);
    const el: Element | null = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    if (el === null) return null;
    const top = el.getBoundingClientRect().top;
    return Number.isFinite(top) ? top - layerTop : null;
  } catch {
    return null;
  }
}

/**
 * Whether `parse.blocks[i]` describes `parse.doc.child(i)` for every block.
 * #1460 U4: a hydration keeps the live doc as the baseline doc, and the live
 * doc may carry Tiptap's TrailingNode paragraph after a final non-paragraph
 * block — one empty child past the block map that no source byte belongs to.
 * That extra child does not shift any block, so it does not unalign; a shift
 * anywhere else is caught per child by `alignedChild`'s identity check.
 */
function blockMapCoversDoc(parse: ParseResult): boolean {
  const blocks = parse.blocks.length;
  const children = parse.doc.childCount;
  if (children === blocks) return true;
  if (children !== blocks + 1) return false;
  const last = parse.doc.child(children - 1);
  return last.isTextblock && last.content.size === 0;
}

export interface PmMarginGeometryOptions {
  /**
   * The markdown the markers' offsets are in, when that is not `getParse()`'s
   * source (an Edit stretch moves the document but not the projection's
   * baseline). When it differs, the parse's block map is not used and the
   * anchor is resolved over the whole projected doc.
   */
  getSource?: () => string;
}

/**
 * The ProseMirror surface's geometry. `getParse` returns the editor's own
 * projection baseline (`PmEditorHandle.getParse()`): its blocks describe its
 * source and its top-level children are the editor's own nodes wherever no edit
 * has replaced them. Memoize the result on `editor`.
 */
export function pmMarginGeometry(
  editor: Editor,
  getParse: () => ParseResult,
  options: PmMarginGeometryOptions = {}
): MarginGeometry {
  const indexes = new WeakMap<PMNode, DocIndex>();
  const indexFor = (doc: PMNode): DocIndex => {
    const parse = getParse();
    const source = options.getSource?.() ?? parse.source;
    const cached = indexes.get(doc);
    if (cached !== undefined && cached.parse === parse && cached.source === source) return cached;
    const childPos: number[] = [];
    doc.forEach((_child, offset) => childPos.push(offset));
    const index: DocIndex = {
      parse,
      source,
      childPos,
      aligned: source === parse.source && blockMapCoversDoc(parse),
      chips: null,
      targets: new Map(),
    };
    indexes.set(doc, index);
    return index;
  };

  return {
    topFor(marker, layerTop) {
      if (editor.isDestroyed || marker.orphaned === true) return null;
      try {
        const view = editor.view;
        const doc = view.state.doc;
        const index = indexFor(doc);
        const key = JSON.stringify([marker.id, marker.spliceByteOffset, marker.anchor ?? ""]);
        let target = index.targets.get(key);
        if (target === undefined) {
          target = resolvePmTarget(doc, index, marker);
          index.targets.set(key, target);
        }
        if (target === null) return null;
        return "pos" in target ? posTop(view, target.pos, layerTop) : nodeTop(view, target.node, layerTop);
      } catch {
        return null;
      }
    },
    subscribe(onChange) {
      if (editor.isDestroyed) return () => {};
      const view = editor.view;
      const dom = view.dom;
      const notify = (): void => onChange();
      editor.on("transaction", notify);
      const region: EventTarget = dom.closest("[data-dm-doc-scroll]") ?? window;
      region.addEventListener("scroll", notify, { passive: true });
      if (region !== window) window.addEventListener("scroll", notify, { passive: true });
      window.addEventListener("resize", notify);
      // An image finishing loading moves everything below it. `load` does not
      // bubble, so it is caught on the way down.
      dom.addEventListener("load", notify, true);
      const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => onChange());
      observer?.observe(dom);
      return () => {
        editor.off("transaction", notify);
        region.removeEventListener("scroll", notify);
        if (region !== window) window.removeEventListener("scroll", notify);
        window.removeEventListener("resize", notify);
        dom.removeEventListener("load", notify, true);
        observer?.disconnect();
      };
    },
  };
}
