// Pasting plain-text markdown (issue #649).
//
// ProseMirror's default text/plain paste makes one paragraph per line, so
// `# Heading` pasted from a notes app, a terminal or a chat lands as the
// literal text "# Heading", and the serializer — correctly, for literal
// text — writes it back as `\# Heading`. The file then shows backslashes in
// every other markdown tool, the title reads "# Title", and the escaped bytes
// reach git, the CLI and every agent. Typing the same characters forms a
// heading (the input rules), so a paste must too: the text is run through the
// projection a document load uses (`md-to-pm.ts`), and the blocks it produces
// are what gets inserted. A paste is not a load, so the source-range map is
// skipped and the document's own parse memo is untouched.
//
// Three cases keep ProseMirror's own behaviour, reproduced here because the
// prop has no way to decline:
//   - a "paste as plain text" (Shift held — `plain`), where the person asked
//     for the characters and not the structure: the serializer's escapes are
//     then the honest markdown for a literal `#`;
//   - text with NO block structure — one paragraph's worth, however many
//     lines — which pastes as the characters it is. The projection would
//     trim a leading space off " and so on" pasted mid-sentence and fold
//     line breaks into one paragraph; the default keeps every byte, and the
//     inline paste rules (`**bold**`) already run on it as before;
//   - a whitespace-only paste, which has no blocks to form.
//
// Two props share the work. `clipboardTextParser` supplies the blocks; the
// view then opens the slice as deep as it can, exactly as it does for HTML it
// parsed itself, and `replaceRange` spills an OPEN first block's text into
// the paragraph under the caret — a heading pasted at the end of "Typed line"
// became "Typed linePasted heading". So `transformPasted` (which receives the
// opened slice, and is told the paste was text) closes a first or last block
// that is not a paragraph, and a heading, list, quote or island lands as the
// block it is, whether the caret sits in an empty paragraph, at the end of
// one or in the middle. A paragraph at either edge stays open, so it merges
// into the text around the caret the way a pasted sentence always has.
//
// Both live on a PLUGIN whose place in the plugin list is AFTER the
// suggest-capture plugin's, rather than on the editor's direct props: the
// view runs every `transformPasted` in turn (direct props first, then
// plugins in order), so in Suggesting mode the capture plugin's own hook
// still flattens the result to marked text and this one, seeing a text node
// rather than a block, leaves it alone. Ahead of it, this hook would also be
// the one a `someProp` probe answers with, which is what the capture
// plugin's tests reach for. (Tiptap reverses the extension list when it
// collects plugins, so pm-editor.tsx lists this extension BEFORE the
// capture extension.)
//
// #1459: a document's leading `---`…`---` is its frontmatter, a read-only
// atom (pm-frontmatter.ts), so where a paste LANDS decides whether its own
// leading YAML is frontmatter. At the very start of a document that has none
// (`landsAtDocumentStart`: nothing before the insertion point), the saved
// file's frontmatter would be exactly the pasted bytes, and a reload would
// read them so. `handlePaste` decides it, from the clipboard's text/plain
// whether or not a text/html sits beside it (an editor or a browser adds one;
// ProseMirror's own copy, `data-pm-slice`, pastes as the nodes it was): the
// text is parsed WITH the split, its YAML becomes one `frontmatter` node
// holding the bytes verbatim, and that node is put at position 0 directly
// (`replaceRange` keeps a defining heading's empty shell in front of a closed
// slice) in one transaction marked `FRONTMATTER_PASTE_META`, the one case the
// frontmatter guard keeps a new first child. `clipboardTextParser` never
// splits: ProseMirror also runs it for a text DROP, which carries no such
// meta, so a node it made would be stripped with its bytes. Anywhere else, in
// a code block, and in a document that already has frontmatter, the YAML is
// what it reads as without the split (a rule, a setext heading). Suggesting
// mode never splits: its capture flattens a paste to text, and an atom would
// carry none of the bytes.
//
// The same plugin also scrubs a text/html clipboard (`transformPastedHTML`,
// #1057) before ProseMirror reads it: script-bearing elements, `on*` event
// handlers and `javascript:` / `vbscript:` / non-image `data:` URLs are
// removed in an inert template, so markup copied from an attacker's page
// never reaches a live DOM. The schema's parse rules already drop unknown
// attributes; this is the layer that does not depend on them (or on
// prosemirror-view's own slice-context validation) being right.

import { Extension } from "@tiptap/core";
import type { ResolvedPos, Schema } from "@tiptap/pm/model";
import { Fragment, Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { leadingFrontmatterLength } from "../block-model";
import { parseMarkdownFragment } from "./md-to-pm";
import { FRONTMATTER_NODE, FRONTMATTER_PASTE_META } from "./pm-frontmatter";

/** ProseMirror's default text paste, reproduced: one paragraph per line run, carrying the context marks. */
function plainTextSlice(text: string, $context: ResolvedPos, schema: Schema): Slice {
  const marks = $context.marks();
  const paragraph = schema.nodes.paragraph!;
  const nodes = text
    .split(/(?:\r\n?|\n)+/)
    .map((line) => paragraph.create(null, line === "" ? undefined : schema.text(line, marks)));
  return Slice.maxOpen(Fragment.from(nodes));
}

/**
 * #1459: true when a paste whose selection starts at `$from` lands with
 * nothing before it in the document: at position 0 (an AllSelection, a node
 * selection of the first child) or at the start of the first top-level
 * textblock (which an empty document's one paragraph is). A position inside a
 * leading list, quote or table is not: a block atom cannot go there.
 */
export function landsAtDocumentStart($from: ResolvedPos): boolean {
  if ($from.pos === 0) return true;
  // A code block's text takes a paste as its characters (ProseMirror's own rule).
  if ($from.parent.type.spec.code === true) return false;
  return $from.depth === 1 && $from.index(0) === 0 && $from.parentOffset === 0 && $from.parent.isTextblock;
}

/** True when a paste at `$from` may make the document's frontmatter (see the header). */
function pasteMakesFrontmatter($from: ResolvedPos, schema: Schema): boolean {
  const type = schema.nodes[FRONTMATTER_NODE];
  if (type === undefined || !landsAtDocumentStart($from)) return false;
  return $from.doc.firstChild?.type !== type;
}

/**
 * The `clipboardTextParser` editor prop: what a text/plain paste inserts.
 * Pure — the schema is the view's own, so the nodes are the editor's types.
 * `frontmatterAtStart` lets a paste landing at the start of a document
 * without frontmatter split its leading YAML into a `frontmatter` node
 * (#1459): only `handlePaste` passes it (see the header).
 */
export function pastedTextSlice(
  text: string,
  $context: ResolvedPos,
  plain: boolean,
  schema: Schema,
  options: { frontmatterAtStart?: boolean } = {}
): Slice {
  if (plain || text.trim() === "") return plainTextSlice(text, $context, schema);
  // Line endings first: the projection and the serializer both speak "\n",
  // and a CRLF clipboard (Windows, some terminals) must not reach the file.
  const frontmatter = options.frontmatterAtStart === true && pasteMakesFrontmatter($context, schema);
  const fragment = parseMarkdownFragment(text.replace(/\r\n?/g, "\n"), schema, { frontmatter });
  if (fragment.childCount === 1 && fragment.firstChild?.type.name === "paragraph") {
    return plainTextSlice(text, $context, schema);
  }
  return Slice.maxOpen(fragment);
}

/**
 * The `transformPasted` editor prop's half: a text paste's first or last
 * block, when it is not a paragraph, is closed so it is inserted whole. Any
 * other slice — an HTML paste, a paragraph at the edge — passes through.
 */
export function keepPastedBlocksWhole(slice: Slice, asText: boolean): Slice {
  if (!asText) return slice;
  const first = slice.content.firstChild;
  const last = slice.content.lastChild;
  if (first === null || last === null) return slice;
  const openStart = first.isBlock && first.type.name !== "paragraph" ? 0 : slice.openStart;
  const openEnd = last.isBlock && last.type.name !== "paragraph" ? 0 : slice.openEnd;
  if (openStart === slice.openStart && openEnd === slice.openEnd) return slice;
  return new Slice(slice.content, openStart, openEnd);
}

/** Elements whose only purpose in a clipboard would be to run, frame or restyle something. */
const DROPPED_PASTE_ELEMENTS = "script,iframe,frame,frameset,object,embed,applet,link,base,meta[http-equiv],form";

/** Attributes whose value is a URL a browser may navigate to or load. */
const URL_ATTRIBUTES = new Set(["href", "src", "xlink:href", "action", "formaction", "poster", "background", "srcset"]);

function isDangerousUrl(value: string): boolean {
  // Browsers ignore ASCII whitespace and control characters inside a scheme
  // (`java\tscript:`), so they are stripped before the scheme is compared.
  const compact = value.replace(/[\u0000-\u0020\u007f]+/g, "").toLowerCase();
  if (compact.startsWith("javascript:") || compact.startsWith("vbscript:")) return true;
  return compact.startsWith("data:") && !compact.startsWith("data:image/");
}

/**
 * The `transformPastedHTML` editor prop: the clipboard's HTML with every
 * script-bearing element, event-handler attribute and script URL removed.
 * Parsed in a `<template>` of a detached document, which is inert (nothing
 * loads or runs) and keeps table fragments such as a bare `<tr>` intact.
 */
export function sanitizePastedHtml(html: string): string {
  const template = document.implementation.createHTMLDocument("").createElement("template");
  template.innerHTML = html;
  const root = template.content;
  for (const el of Array.from(root.querySelectorAll(DROPPED_PASTE_ELEMENTS))) el.remove();
  for (const el of Array.from(root.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "srcdoc" || (URL_ATTRIBUTES.has(name) && isDangerousUrl(attr.value))) {
        el.removeAttribute(attr.name);
      }
    }
  }
  return template.innerHTML;
}

/**
 * #1459: the slice to paste as the document's new frontmatter plus what
 * follows it, or null (the paste goes on as ProseMirror parsed it): the
 * clipboard's text/plain, parsed with the split, when it starts with
 * frontmatter and the paste lands at the start of a document without any.
 * A text/html beside it is ignored (ProseMirror prefers it whenever present)
 * unless it is ProseMirror's own copy (`data-pm-slice`), which pastes as the
 * nodes it was.
 */
function frontmatterPasteSlice(view: EditorView, event: ClipboardEvent): Slice | null {
  const type = view.state.schema.nodes[FRONTMATTER_NODE];
  const data = event.clipboardData;
  if (type === undefined || data === null) return null;
  // A "paste as plain text" (Shift held) keeps the characters, as for text.
  const input = (view as unknown as { input?: { shiftKey?: boolean; lastKeyCode?: number | null } }).input;
  if (input?.shiftKey === true && input.lastKeyCode !== 45) return null;
  if (data.getData("text/html").includes("data-pm-slice")) return null;
  let text = data.getData("text/plain").replace(/\r\n?/g, "\n");
  const $from = view.state.selection.$from;
  if (leadingFrontmatterLength(text) === 0 || !pasteMakesFrontmatter($from, view.state.schema)) return null;
  // Just the YAML lines, copied without their final line ending: the atom
  // holds the closing line's newline, as a parse of the saved bytes will read
  // it (the document's first block follows on its own line).
  if (leadingFrontmatterLength(text) === text.length && !text.endsWith("\n")) text += "\n";
  const parsed = keepPastedBlocksWhole(pastedTextSlice(text, $from, false, view.state.schema, { frontmatterAtStart: true }), true);
  return parsed.content.firstChild?.type === type ? parsed : null;
}

/**
 * #1459: paste `slice`, whose first child is a `frontmatter` node, as the
 * document's frontmatter: the rest replaces the selection as any paste does,
 * and the node goes to position 0 itself, in one transaction (one undo step)
 * that the frontmatter guard keeps (`FRONTMATTER_PASTE_META`).
 */
function pasteFrontmatterAtStart(view: EditorView, slice: Slice): void {
  const frontmatter = slice.content.firstChild!;
  const rest = slice.content.cut(frontmatter.nodeSize);
  const tr = view.state.tr;
  const { selection } = tr;
  if (rest.size === 0) {
    if (!selection.empty) tr.deleteSelection();
  } else if (selection.empty && slice.openEnd === 0 && selection.$from.parent.content.size > 0) {
    // Closed blocks at the start of a non-empty first block go in front of it
    // whole: `replaceRange` would keep a defining heading's empty shell first.
    tr.insert(0, rest);
  } else {
    tr.replaceSelection(new Slice(rest, 0, slice.openEnd));
  }
  tr.insert(0, frontmatter);
  tr.setMeta(FRONTMATTER_PASTE_META, true).setMeta("paste", true).setMeta("uiEvent", "paste");
  view.dispatch(tr.scrollIntoView());
}

const plainMarkdownPasteKey = new PluginKey("dmPlainMarkdownPaste");

/** The paste behaviour above, as an extension for pm-editor.tsx's list. */
export const PlainMarkdownPasteExtension = Extension.create<{
  /**
   * #1459: a paste at the start of a document without frontmatter may make it
   * (off in Suggesting mode). #1460 U4: a getter is read on every paste, since
   * the editor changes mode without a remount.
   */
  frontmatterAtStart: boolean | (() => boolean);
}>({
  name: "plainMarkdownPaste",

  addOptions() {
    return { frontmatterAtStart: true };
  },

  addProseMirrorPlugins() {
    const { frontmatterAtStart } = this.options;
    return [
      new Plugin({
        key: plainMarkdownPasteKey,
        props: {
          // Never splits frontmatter: a text drop runs it too (see the header).
          clipboardTextParser: (text, $context, plain, view) => pastedTextSlice(text, $context, plain, view.state.schema),
          transformPasted: (slice, _view, asText) => keepPastedBlocksWhole(slice, asText),
          transformPastedHTML: (html) => sanitizePastedHtml(html),
          handlePaste: (view, event) => {
            const allowed = typeof frontmatterAtStart === "function" ? frontmatterAtStart() : frontmatterAtStart;
            if (!allowed) return false;
            const frontmatterSlice = frontmatterPasteSlice(view, event);
            if (frontmatterSlice === null) return false;
            pasteFrontmatterAtStart(view, frontmatterSlice);
            return true;
          },
        },
      }),
    ];
  },
});
