// #1460 U4 (spec §7 item 12, the copy-selection e2e): what a plain-text copy
// out of the reading surface puts on the clipboard — the text the reader
// selected, as the page shows it, never the document's bytes.
//
//  - A marker chip is chrome: its glyph is not prose, so it contributes nothing
//    (pasted elsewhere a 💬 would read as part of the sentence).
//  - In View an inline HTML token contributes nothing either: the reading
//    surface has always dropped inline HTML (markdown-view.tsx `skipHtml`).
//    Editing and Suggesting keep the tag as written (`HtmlInline.renderText`),
//    which a markdown paste reads back as the same token.
//  - An image contributes its alt text, a hard break a newline.
//  - An island or a not-yet-projected block contributes what is drawn for it:
//    the island's rendered text when the caller can read it off the page, else
//    its bytes with the marker envelopes hidden (as drawn).
//  - Blocks are joined as the page lays them out: a blank line between
//    paragraphs and other blocks, one line between list items (and between the
//    blocks inside one item), a tab between table cells and a line per row.
//
// Pure over a fragment: `pmVisibleText` reads no view. The extension wires it
// as the editor's `clipboardTextSerializer` in View, ahead of Tiptap's own.
import { Extension } from "@tiptap/core";
import type { Fragment, Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { stripMarkerCommentsForDisplay } from "./pm-schema";
import type { PmMode } from "./pm-mode";

export interface VisibleTextOptions {
  /** View drops inline HTML; the editing modes keep the tag (default false). */
  dropHtmlInline?: boolean;
  /**
   * The drawn text of a block atom (an island's rendered content), or null to
   * fall back to its bytes. Only consulted for block atoms.
   */
  atomText?: (node: PMNode) => string | null;
}

const LIST_NAMES = new Set(["bulletList", "orderedList"]);

function rawTextOf(node: PMNode): string {
  const raw = node.attrs["rawText"];
  return typeof raw === "string" ? raw : "";
}

function inlineText(node: PMNode, options: VisibleTextOptions): string {
  if (node.isText) return node.text ?? "";
  switch (node.type.name) {
    case "markerChip":
      return "";
    case "htmlInline":
      return options.dropHtmlInline === true ? "" : rawTextOf(node);
    case "image": {
      const alt = node.attrs["alt"];
      return typeof alt === "string" ? alt : "";
    }
    case "hardBreak":
      return "\n";
    default:
      return node.textContent;
  }
}

function blockText(node: PMNode, options: VisibleTextOptions): string {
  if (node.isTextblock) {
    let out = "";
    node.content.forEach((child) => {
      out += inlineText(child, options);
    });
    return out;
  }
  if (node.isAtom) {
    const drawn = options.atomText?.(node) ?? null;
    if (drawn !== null) return drawn;
    if (node.type.name === "opaqueBlock" || node.type.name === "pendingBlock") {
      return stripMarkerCommentsForDisplay(rawTextOf(node));
    }
    return node.textContent;
  }
  return contentText(node.content, node.type.name, options);
}

function separatorFor(parentName: string): string {
  if (parentName === "tableRow") return "\t";
  if (parentName === "table" || parentName === "listItem" || LIST_NAMES.has(parentName)) return "\n";
  return "\n\n";
}

function contentText(fragment: Fragment, parentName: string, options: VisibleTextOptions): string {
  const parts: string[] = [];
  let inline = "";
  let inlineOpen = false;
  fragment.forEach((child) => {
    if (child.isInline) {
      inline += inlineText(child, options);
      inlineOpen = true;
      return;
    }
    if (inlineOpen) {
      parts.push(inline);
      inline = "";
      inlineOpen = false;
    }
    parts.push(blockText(child, options));
  });
  if (inlineOpen) parts.push(inline);
  return parts.join(separatorFor(parentName));
}

/** The visible text of `fragment` (a copied slice's content), as described above. */
export function pmVisibleText(fragment: Fragment, options: VisibleTextOptions = {}): string {
  return contentText(fragment, "doc", options);
}

/** The drawn text of a block atom of `view`'s doc: an island's rendered content. */
function drawnAtomText(view: EditorView, node: PMNode): string | null {
  if (node.type.name !== "opaqueBlock") return null;
  let found = -1;
  view.state.doc.descendants((candidate, pos) => {
    if (found !== -1) return false;
    if (candidate === node) {
      found = pos;
      return false;
    }
    return !candidate.isAtom;
  });
  if (found === -1) return null;
  const dom = view.nodeDOM(found);
  const content = dom instanceof HTMLElement ? dom.querySelector<HTMLElement>(".pm-island-content") : null;
  if (content === null) return null;
  const drawn = (content as HTMLElement & { innerText?: string }).innerText;
  return typeof drawn === "string" ? drawn : content.textContent;
}

export interface ClipboardTextOptions {
  getMode: () => PmMode;
}

/**
 * The reading surface's plain-text copy. Consulted before Tiptap's own
 * serializer (priority), and only in View: the editing modes keep Tiptap's,
 * whose output a paste back into the editor is built around.
 */
export const ClipboardTextExtension = Extension.create<ClipboardTextOptions>({
  name: "dmClipboardText",
  priority: 1000,

  addOptions() {
    return { getMode: () => "edit" as PmMode };
  },

  addProseMirrorPlugins() {
    const { getMode } = this.options;
    return [
      new Plugin({
        key: new PluginKey("dmClipboardText"),
        props: {
          clipboardTextSerializer(slice, view) {
            if (getMode() !== "view") return "";
            return pmVisibleText(slice.content, {
              dropHtmlInline: true,
              atomText: (node) => drawnAtomText(view, node),
            });
          },
        },
      }),
    ];
  },
});
