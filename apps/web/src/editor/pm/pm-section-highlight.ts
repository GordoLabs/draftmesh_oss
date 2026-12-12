// Issue #160 (consume side, PM surface): the section deep-link's transient
// landing highlight, as a ProseMirror NODE DECORATION instead of a direct DOM
// class mutation. The old CM6 rendered surface stamped `dm-section-highlight`
// straight onto the rendered heading element — safe there because its block
// widgets were inert HTML. Inside PM's managed
// contenteditable it is NOT: PM's DOM observer registers a foreign
// `class`/`tabindex` mutation on a node it owns and re-renders that node,
// silently reverting the cue (measured — the stamped element is detached
// within a tick). A decoration IS PM's own rendering, so nothing reverts it,
// and it survives unrelated transactions via mapping.
//
// Display-only: never touches doc bytes. The 1200ms flash timing is owned by
// the caller (document-view.tsx keeps its one shared timeout ref across both
// surfaces); this module only knows how to set and clear the decoration.
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

type HighlightMeta = { from: number; to: number } | "clear";

const sectionHighlightKey = new PluginKey<DecorationSet>("dmSectionHighlight");

export const SectionHighlightExtension = Extension.create({
  name: "dmSectionHighlight",

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: sectionHighlightKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set) {
            const meta = tr.getMeta(sectionHighlightKey) as HighlightMeta | undefined;
            if (meta === "clear") return DecorationSet.empty;
            if (meta !== undefined) {
              return DecorationSet.create(tr.doc, [
                Decoration.node(meta.from, meta.to, { class: "dm-section-highlight" }),
              ]);
            }
            return set.map(tr.mapping, tr.doc);
          },
        },
        props: {
          decorations(state) {
            return sectionHighlightKey.getState(state);
          },
        },
      }),
    ];
  },
});

/** Highlight the top-level node spanning [from, to) — replaces any previous
 *  section highlight (the plugin holds at most one decoration). Dispatches a
 *  selection-preserving, doc-unchanged transaction, so it is safe in suggest
 *  capture mode (no doc change ⇒ nothing for capture to intercept). */
export function setPmSectionHighlight(view: EditorView, from: number, to: number): void {
  view.dispatch(view.state.tr.setMeta(sectionHighlightKey, { from, to }));
}

/** Clear the section highlight, if any. Callers guard on the editor still
 *  being alive (`!editor.isDestroyed`) — this runs from a timeout. */
export function clearPmSectionHighlight(view: EditorView): void {
  view.dispatch(view.state.tr.setMeta(sectionHighlightKey, "clear"));
}
