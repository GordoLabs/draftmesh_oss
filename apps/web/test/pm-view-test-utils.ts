// jsdom-only helpers for the ProseMirror Read surface (#1460 U4, spec D5).
//
// View (Read) renders through the one mounted PmEditor, `editable: false`. A
// reader's drag there is a native DOM selection, which document-view maps to
// PM positions through `posAtDOM` (`pmSelectionRange`). These helpers build
// that selection over the PM surface's own text nodes, in place of the old
// fabricated `[data-dm-render-root] [data-sourcepos]` fixtures the rendered
// CodeMirror surface needed.
//
// `window.getSelection` is mocked (as the CM-era fixtures did) rather than
// driven through jsdom's Selection: ProseMirror reads `document.getSelection`
// for its own bookkeeping, so the mock reaches only the app code under test.

import { waitFor } from "@testing-library/react";
import { vi } from "vitest";
import type { Editor } from "@tiptap/core";

import { tryGetPmEditor } from "./pm-test-utils";

/** Wait until the PM surface is mounted AND its editor is live. */
export async function waitForPmView(): Promise<{ dom: HTMLElement; editor: Editor }> {
  return waitFor(() => {
    const dom = document.querySelector<HTMLElement>(".ProseMirror");
    const editor = tryGetPmEditor();
    if (dom === null || editor === null) throw new Error("PM surface not ready");
    return { dom, editor };
  });
}

function textNodesUnder(root: Node): Text[] {
  const out: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) out.push(n as Text);
  return out;
}

/** The text node and offset holding character `index` of the concatenated text. */
function pointAt(nodes: readonly Text[], index: number, preferEnd: boolean): { node: Text; offset: number } {
  let base = 0;
  for (const node of nodes) {
    const len = node.data.length;
    if (index < base + len || (preferEnd && index === base + len)) return { node, offset: index - base };
    base += len;
  }
  const last = nodes[nodes.length - 1]!;
  return { node: last, offset: last.data.length };
}

export interface PmViewRangeOptions {
  /** Which occurrence of `quote` (0-based). Default 0. */
  nth?: number;
  /** Extend the range to the end of the first `endQuote` after `quote`'s start (a cross-block selection). */
  endQuote?: string;
  /** The surface to search; defaults to the mounted `.ProseMirror`. */
  root?: HTMLElement;
}

/** A DOM Range over `quote` in the PM surface's rendered text. Throws when absent. */
export function pmViewRange(quote: string, options: PmViewRangeOptions = {}): Range {
  const root = options.root ?? document.querySelector<HTMLElement>(".ProseMirror");
  if (root === null) throw new Error("pmViewRange: no .ProseMirror surface mounted");
  const nodes = textNodesUnder(root);
  const text = nodes.map((n) => n.data).join("");
  let start = -1;
  for (let i = 0, from = 0; i <= (options.nth ?? 0); i++) {
    start = text.indexOf(quote, from);
    if (start === -1) throw new Error(`pmViewRange: occurrence ${i} of "${quote}" not found`);
    from = start + 1;
  }
  let end = start + quote.length;
  if (options.endQuote !== undefined) {
    const at = text.indexOf(options.endQuote, start);
    if (at === -1) throw new Error(`pmViewRange: "${options.endQuote}" not found after "${quote}"`);
    end = at + options.endQuote.length;
  }
  const a = pointAt(nodes, start, false);
  const b = pointAt(nodes, end, true);
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(b.node, b.offset);
  return range;
}

/** Mock `window.getSelection` to a reader's selection of `quote` on the PM surface. */
export function mockPmViewSelection(quote: string, options: PmViewRangeOptions = {}): Range {
  const range = pmViewRange(quote, options);
  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: false,
    rangeCount: 1,
    type: "Range",
    anchorNode: range.startContainer,
    anchorOffset: range.startOffset,
    focusNode: range.endContainer,
    focusOffset: range.endOffset,
    toString: () => range.toString(),
    getRangeAt: () => range,
    removeAllRanges: () => {},
    addRange: () => {},
    containsNode: () => false,
  } as unknown as Selection);
  return range;
}

/** The document minus every `[hidden]` subtree — what a reader can see. The
 *  CodeMirror buffer stays mounted, hidden, behind the PM surface (it is the
 *  source of truth until U5), so its raw bytes are in the DOM but never shown:
 *  "no raw marker bytes" assertions are about this, not the whole tree. */
function visibleClone(): HTMLElement {
  const clone = document.documentElement.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("[hidden]").forEach((el) => el.remove());
  return clone;
}

export function visibleHtml(): string {
  return visibleClone().outerHTML;
}

export function visibleText(): string {
  return visibleClone().querySelector("body")?.textContent ?? "";
}

const BLOCK_SELECTOR = "p, h1, h2, h3, h4, h5, h6, li, td, th, pre, blockquote";

/**
 * The port of the CM-era `mockSelectionWithQuote(quote, blockContent, …)`
 * fixtures: select `quote` inside the PM block whose text `blockText` (its
 * markdown source, syntax and all) describes — so a quote repeated across
 * blocks lands in the block the test meant. Falls back to the first
 * occurrence anywhere on the surface.
 */
export function mockPmViewSelectionInBlock(quote: string, blockText: string): Range {
  const pm = document.querySelector<HTMLElement>(".ProseMirror");
  if (pm === null) throw new Error("mockPmViewSelectionInBlock: no .ProseMirror surface mounted");
  const norm = (t: string): string => t.replace(/\s+/g, " ").trim();
  const source = norm(blockText);
  const candidates = Array.from(pm.querySelectorAll<HTMLElement>(BLOCK_SELECTOR)).filter((el) =>
    (el.textContent ?? "").includes(quote)
  );
  const root =
    candidates.find((el) => {
      const text = norm(el.textContent ?? "");
      return text !== "" && (source.includes(text) || text.includes(source));
    }) ?? candidates[0];
  return mockPmViewSelection(quote, root !== undefined ? { root } : {});
}
