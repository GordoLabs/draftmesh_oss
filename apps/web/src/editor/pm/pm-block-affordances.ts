// #1460 U4 (spec D5, §7 item 9): the reading surface's hover affordances on
// the ProseMirror view — the block 💬 (WEB-011, "comment on this block") and
// the heading 🔗 (issue #47, "copy link to this heading"). They used to be
// drawn by the rendered CodeMirror widgets (deleted with them); this is the same
// pair, with the same markup, over the projected document.
//
// OUTSIDE THE CONTENTEDITABLE. The buttons live in an overlay layer appended
// beside `view.dom` (its parent), never inside a node PM renders: PM's DOM
// observer reverts a foreign class, attribute or child on a node it owns
// within a tick (AGENTS.md, "Web editor"). The layer is positioned from the
// hovered block's own rect, read when the pointer arrives.
//
// What a click reports — SOURCE offsets, read from the projection's block map
// (`getParse()`), never from the DOM:
//  - a top-level block: its whole range;
//  - inside a list: the innermost list item under the pointer (issue #208
//    part B — a comment on R3 is a comment on R3, not on the whole list),
//    located as the nth list item of the block in document order, matched to
//    the nth `listItem` of the block's own mdast parse, trailing whitespace
//    trimmed, exactly as the CodeMirror widget's `itemRangeAt` quoted the
//    `li`'s `data-sourcepos`. The item is STICKY: only another item re-points it,
//    so the trip from the item to the button never re-anchors the record;
//  - a heading's 🔗: the heading block's source start.
// A block still PENDING (progressive projection, #1451 U1b) offers no button —
// nothing here hydrates — and neither does a child the block map no longer
// describes (an edit replaced it), rather than quote a stale range.
//
// Active only while `isActive()` says so (View); hidden in Suggest and Edit.
// Pointer-only, as before: keyboard and touch users reach both actions through
// the selection menu.
import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import type { ParseResult, PmBlockRange } from "./md-to-pm";
import { LIST_KIND, listItemSourceRanges } from "./pm-anchor-range";

/** `from`/`to`: the block's (or list item's) source range; `buttonRect`: the 💬's own rect. */
export type PmBlockCommentHandler = (from: number, to: number, buttonRect: DOMRect) => void;
export type PmHeadingLinkHandler = (sourceStart: number) => void;

export interface BlockAffordanceOptions {
  /** The editor's projection baseline (`parseRef`); null before it exists. */
  getParse: () => ParseResult | null;
  /** True while the affordances are offered (the View mode). */
  isActive: () => boolean;
  /** Absent → no 💬 (the viewer cannot comment). */
  getOnBlockComment: () => PmBlockCommentHandler | undefined;
  /** Absent → no 🔗. */
  getOnHeadingLink: () => PmHeadingLinkHandler | undefined;
}

/** Lezer heading kinds that offer the 🔗 — as the CodeMirror widgets offered it. */
const HEADING_KIND = /^(?:ATXHeading[1-6]|SetextHeading[12])$/;

const BUTTON_PX = 24;
const INSET_PX = 4;
/** Where the 🔗 sits when the 💬 is also drawn, so the two never overlap. */
const LINK_BESIDE_COMMENT_PX = 34;

const BUTTON_CLASS = [
  "flex h-6 w-6 items-center justify-center rounded text-base",
  "cursor-pointer opacity-60 hover:opacity-100 transition-opacity",
  "focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-1",
].join(" ");

/** The top-level child of `view.dom` containing `target`, or null. */
function topLevelElement(view: EditorView, target: Node | null): HTMLElement | null {
  let el: Node | null = target;
  while (el !== null && el.parentNode !== view.dom) el = el.parentNode;
  return el instanceof HTMLElement ? el : null;
}

interface Hovered {
  node: PMNode;
  /** Absolute position of the top-level child. */
  pos: number;
  el: HTMLElement;
  comment: HTMLButtonElement | null;
  link: HTMLButtonElement | null;
  /** The hovered list item's range, RELATIVE to the block's start (sticky). */
  item: { from: number; to: number } | null;
  itemEl: HTMLElement | null;
}

class BlockAffordancesView {
  private readonly layer: HTMLDivElement;
  private hovered: Hovered | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly options: BlockAffordanceOptions
  ) {
    this.layer = document.createElement("div");
    this.layer.className = "dm-block-affordances";
    this.layer.style.position = "absolute";
    this.layer.style.width = "0";
    this.layer.style.height = "0";
    this.layer.style.zIndex = "20";
    view.dom.addEventListener("mouseover", this.onMouseOver);
    view.dom.addEventListener("mouseleave", this.onLeaveDoc);
    this.layer.addEventListener("mouseleave", this.onLeaveLayer);
  }

  /** Where `hovered.node` sits in the doc now, and its block-map entry; null when unusable. */
  private blockOf(node: PMNode): { index: number; pos: number; block: PmBlockRange; parse: ParseResult } | null {
    const parse = this.options.getParse();
    const doc = this.view.state.doc;
    // A map for every child of the parse's doc; the node itself must still be
    // the parse's (an edit replaces it). The live doc may also end in Tiptap's
    // trailing empty paragraph, which no block describes.
    if (parse === null || parse.blocks.length !== parse.doc.childCount) return null;
    let pos = 0;
    for (let index = 0; index < Math.min(doc.childCount, parse.blocks.length); index++) {
      const child = doc.child(index);
      if (child === node) {
        if (parse.doc.child(index) !== node) return null;
        return { index, pos, block: parse.blocks[index]!, parse };
      }
      pos += child.nodeSize;
    }
    return null;
  }

  private readonly onMouseOver = (event: MouseEvent): void => {
    if (!this.options.isActive()) {
      this.hide();
      return;
    }
    const target = event.target instanceof Node ? event.target : null;
    const el = topLevelElement(this.view, target);
    // The doc's own padding between blocks: keep whatever is shown (sticky).
    if (el === null) return;
    if (this.hovered === null || this.hovered.el !== el) {
      this.hide();
      this.show(el);
    }
    this.trackItem(target);
  };

  private readonly onLeaveDoc = (event: MouseEvent): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && this.layer.contains(next)) return;
    this.hide();
  };

  private readonly onLeaveLayer = (event: MouseEvent): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && this.view.dom.contains(next)) return;
    this.hide();
  };

  private show(el: HTMLElement): void {
    // Outside the contenteditable, beside it. Attached here rather than at
    // construction: the view's DOM is mounted into the page after the editor
    // (and so this plugin view) is created.
    const host = this.view.dom.parentNode;
    if (host === null) return;
    if (this.layer.parentNode !== host) host.appendChild(this.layer);
    const doc = this.view.state.doc;
    let node: PMNode | null = null;
    let pos = 0;
    for (let index = 0; index < doc.childCount; index++) {
      if (this.view.nodeDOM(pos) === el) {
        node = doc.child(index);
        break;
      }
      pos += doc.child(index).nodeSize;
    }
    if (node === null) return;
    const located = this.blockOf(node);
    if (located === null || located.block.pending === true) return;
    const { block } = located;
    const onBlockComment = this.options.getOnBlockComment();
    const onHeadingLink = this.options.getOnHeadingLink();
    const hovered: Hovered = { node, pos, el, comment: null, link: null, item: null, itemEl: null };
    const blockTop = el.getBoundingClientRect();
    const layerRect = this.layer.getBoundingClientRect();
    const place = (btn: HTMLButtonElement, right: number): void => {
      btn.style.position = "absolute";
      btn.style.top = `${Math.round(blockTop.top - layerRect.top + INSET_PX)}px`;
      btn.style.left = `${Math.round(blockTop.right - layerRect.left - right - BUTTON_PX)}px`;
      btn.style.pointerEvents = "auto";
    };

    if (block.kind !== "Frontmatter" && onBlockComment !== undefined) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("aria-label", "Comment on this block");
      btn.setAttribute("data-dm-block-comment-btn", "");
      btn.textContent = "💬";
      btn.className = BUTTON_CLASS;
      place(btn, INSET_PX);
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        const now = this.blockOf(hovered.node);
        const handler = this.options.getOnBlockComment();
        if (now === null || handler === undefined) return;
        const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
        // Whole block until an item has been hovered; then that item stands.
        if (hovered.item !== null) handler(now.block.from + hovered.item.from, now.block.from + hovered.item.to, rect);
        else handler(now.block.from, now.block.to, rect);
      });
      this.layer.appendChild(btn);
      hovered.comment = btn;
    }

    if (HEADING_KIND.test(block.kind) && onHeadingLink !== undefined) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("aria-label", "Copy link to this heading");
      btn.setAttribute("data-dm-heading-link-btn", "");
      btn.textContent = "🔗";
      btn.className = BUTTON_CLASS;
      place(btn, hovered.comment !== null ? LINK_BESIDE_COMMENT_PX : INSET_PX);
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        const now = this.blockOf(hovered.node);
        const handler = this.options.getOnHeadingLink();
        if (now === null || handler === undefined) return;
        handler(now.block.from);
      });
      this.layer.appendChild(btn);
      hovered.link = btn;
    }

    if (hovered.comment !== null || hovered.link !== null) this.hovered = hovered;
  }

  /** Issue #208 part B: point the 💬 at the innermost list item under the pointer. */
  private trackItem(target: Node | null): void {
    const hovered = this.hovered;
    if (hovered === null || hovered.comment === null) return;
    const start = target instanceof Element ? target : (target?.parentElement ?? null);
    const li = start?.closest("li") ?? null;
    if (li === null || !hovered.el.contains(li) || li === hovered.itemEl) return;
    const located = this.blockOf(hovered.node);
    if (located === null || !LIST_KIND.test(located.block.kind)) return;
    const item = this.itemRange(hovered, li as HTMLElement, located);
    if (item === null) return;
    hovered.item = item;
    hovered.itemEl = li as HTMLElement;
    this.alignToItem(hovered.comment, li as HTMLElement);
  }

  private itemRange(
    hovered: Hovered,
    li: HTMLElement,
    located: { pos: number; block: PmBlockRange; parse: ParseResult }
  ): { from: number; to: number } | null {
    const { block, parse } = located;
    // The nth listItem of the block, in document order, whose DOM is `li`.
    let ordinal = -1;
    let count = 0;
    hovered.node.descendants((child, offset) => {
      if (child.type.name !== "listItem") return true;
      if (ordinal === -1 && this.view.nodeDOM(located.pos + 1 + offset) === li) ordinal = count;
      count += 1;
      return true;
    });
    if (ordinal === -1) return null;
    const ranges = listItemSourceRanges(parse.source.slice(block.from, block.to), block.from);
    // The projection's items and the parse's must be the same list, or the
    // ordinal would quote a neighbour: whole-block instead.
    if (ranges.length !== count) return null;
    const range = ranges[ordinal] ?? null;
    if (range === null || range.from < block.from || range.to > block.to) return null;
    return { from: range.from - block.from, to: range.to - block.from };
  }

  /**
   * Slide the 💬 down beside the hovered item (the CodeMirror widget's `alignBtnToItem`)
   * so the trip to it is horizontal. A top of exactly 0 is the real first item,
   * so only non-finite geometry is ignored.
   */
  private alignToItem(btn: HTMLButtonElement, li: HTMLElement): void {
    const hovered = this.hovered;
    if (hovered === null) return;
    const offset = li.getBoundingClientRect().top - hovered.el.getBoundingClientRect().top;
    if (!Number.isFinite(offset)) return;
    const blockTop = hovered.el.getBoundingClientRect().top - this.layer.getBoundingClientRect().top;
    btn.style.top = `${Math.round(blockTop + Math.max(0, offset))}px`;
  }

  hide(): void {
    if (this.hovered === null) return;
    this.hovered.comment?.remove();
    this.hovered.link?.remove();
    this.hovered = null;
  }

  update(): void {
    // A mode switch away from View, or the hovered block replaced (an edit, a
    // re-projection): take the buttons down; the next pointer move redraws.
    if (this.hovered === null) return;
    if (!this.options.isActive() || this.blockOf(this.hovered.node) === null || !this.view.dom.contains(this.hovered.el)) {
      this.hide();
    }
  }

  destroy(): void {
    this.hide();
    this.view.dom.removeEventListener("mouseover", this.onMouseOver);
    this.view.dom.removeEventListener("mouseleave", this.onLeaveDoc);
    this.layer.removeEventListener("mouseleave", this.onLeaveLayer);
    this.layer.remove();
  }
}

export const blockAffordancesKey = new PluginKey("dmBlockAffordances");

export function blockAffordancesPlugin(options: BlockAffordanceOptions): Plugin {
  return new Plugin({
    key: blockAffordancesKey,
    view: (view) => new BlockAffordancesView(view, options),
  });
}

export const BlockAffordancesExtension = Extension.create<BlockAffordanceOptions>({
  name: "dmBlockAffordances",

  addOptions() {
    return {
      getParse: () => null,
      isActive: () => false,
      getOnBlockComment: () => undefined,
      getOnHeadingLink: () => undefined,
    };
  },

  addProseMirrorPlugins() {
    return [blockAffordancesPlugin(this.options)];
  },
});
