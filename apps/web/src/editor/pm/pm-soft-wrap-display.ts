// Issue #466: show a source soft wrap as a space on the PM surface.
//
// Since #436 a paragraph's source soft wrap (`hard\nwrapped`) lives in the PM
// doc as a literal "\n" inside a text node — that is what lets an untouched
// block, and a typed-into one, save back byte-identical. But the PM root runs
// under Tiptap's injected `white-space: break-spaces` (ProseMirror needs a
// preserving mode so typed space runs survive), and in that mode a "\n" in
// the DOM is a forced line break. So Suggest and Edit broke the line wherever
// the author's editor had wrapped it, while Read mode (react-markdown, normal
// white-space) reflowed the paragraph — the two views disagreed on layout.
//
// The fix is display-only: an INLINE DECORATION wraps each soft-wrap "\n" in
// a `span.dm-pm-softwrap`, and styles.css gives that span `white-space:
// normal`, where a newline collapses to an ordinary inter-word space. The
// character is still in the doc and in the DOM, so:
//
// - the bytes never change (#436's invariant): the serializer writes the "\n"
//   straight back out, and SourceFaithfulDOMParser still re-reads it as text
//   after a keystroke (a decoration wrapper is not a schema node; its text is
//   parsed as the paragraph's own);
// - the caret steps over it like a space, and Backspace deletes it like one.
//
// Why a decoration rather than a DOM class or a `white-space` rule on `p`:
// PM's DOM observer reverts a foreign mutation on a node it owns, and a
// paragraph-wide `white-space: normal` would also collapse the typed space
// runs PM relies on a preserving mode for. Only the "\n" itself is relaxed.
//
// Decision: this applies to Edit as well as Suggest — both are the one PM
// surface, and a soft wrap is not a line break in the rendered document in
// any mode. Only Code view (raw CM6 source) shows the source line structure.
// A real hard break (`  \n` / `\\\n`) is a hardBreak node rendering `<br>`,
// untouched here. Code blocks (`spec.code`) keep their newlines.
import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export const SOFT_WRAP_CLASS = "dm-pm-softwrap";

const softWrapDisplayKey = new PluginKey<DecorationSet>("dmSoftWrapDisplay");

/** One inline decoration per "\n" inside a non-code textblock's text. */
export function softWrapDecorations(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock && node.type.spec.code === true) return false;
    if (!node.isText) return true;
    const text = node.text ?? "";
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
      decorations.push(Decoration.inline(pos + i, pos + i + 1, { class: SOFT_WRAP_CLASS }));
    }
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

export const SoftWrapDisplay = Extension.create({
  name: "dmSoftWrapDisplay",

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: softWrapDisplayKey,
        state: {
          init: (_config, state) => softWrapDecorations(state.doc),
          // A full rescan only when the doc changed: soft wraps are sparse and
          // the scan is a text walk, so recomputing is simpler and safer than
          // mapping (a typed "\n" in a pasted run must gain its span too).
          apply: (tr, set) => (tr.docChanged ? softWrapDecorations(tr.doc) : set),
        },
        props: {
          decorations(state) {
            return softWrapDisplayKey.getState(state);
          },
        },
      }),
    ];
  },
});
