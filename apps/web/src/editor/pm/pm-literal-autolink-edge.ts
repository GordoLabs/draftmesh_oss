// #1456 (one-model editor U3.1, spec D3): a caret at the right edge of a GFM
// autolink literal types OUTSIDE it.
//
// The link mark is inclusive (Tiptap's Link sets `inclusive` from its
// `autolink` option, on here), so a character typed at a link's end joins the
// link. For a link written `[text](href)` or `<url>` that is pre-existing
// behaviour. For a literal (`https://x.test/a`, `mdAutolink: "literal"`) it
// is wrong twice over: in the source the URL simply ends there, and the link
// text no longer implies its URL, so the save rewrites the bare URL as
// `[https://x.test/a.](https://x.test/a)`. So when the selection is a caret
// right after a literal link (the character before carries it, the one after
// does not), the caret's stored marks drop that link, and the typed text
// arrives unmarked. pm-block-serialize.ts then writes it after the bare URL
// when GFM reads the result back the same (`.`, `)`), and writes the link as
// `<url>` when GFM would take the character into the URL (a letter).
import { Extension } from "@tiptap/core";
import type { Mark } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey } from "@tiptap/pm/state";

export const literalAutolinkEdgeKey = new PluginKey("dmLiteralAutolinkEdge");

/**
 * The marks a caret at a literal autolink's right edge should type with: the
 * caret's marks without that link. Null when the selection is not such a
 * caret, or its stored marks already leave the link out.
 */
export function literalEdgeStoredMarks(state: EditorState): readonly Mark[] | null {
  const selection = state.selection;
  if (!selection.empty) return null;
  const $pos = selection.$from;
  const before = $pos.nodeBefore;
  if (before === null || !before.isText) return null;
  const link = before.marks.find((mark) => mark.type.name === "link" && mark.attrs["mdAutolink"] === "literal");
  if (link === undefined) return null;
  const after = $pos.nodeAfter;
  if (after !== null && link.isInSet(after.marks)) return null;
  const marks = state.storedMarks ?? $pos.marks();
  if (!link.isInSet(marks)) return null;
  return link.removeFromSet(marks);
}

/**
 * #1456: true when the selection touches a GFM autolink literal
 * (`mdAutolink: "literal"`): a caret inside or at the edge of one (its
 * marks), or a range holding text that carries one. GFM has no way to write
 * a bare URL that is not a link (mdast-util-gfm-autolink-literal links it
 * whatever escapes wrote it), so unlinking one is not offered: the toolbar's
 * Link button is disabled over one, and `unsetLink` is a no-op on it.
 */
export function selectionHasLiteralAutolink(state: EditorState): boolean {
  const isLiteral = (mark: Mark): boolean => mark.type.name === "link" && mark.attrs["mdAutolink"] === "literal";
  const { from, to, empty, $from } = state.selection;
  if (empty) return (state.storedMarks ?? $from.marks()).some(isLiteral) || ($from.nodeBefore?.marks.some(isLiteral) ?? false);
  let found = false;
  state.doc.nodesBetween(from, to, (node) => {
    if (found) return false;
    if (node.isText && node.marks.some(isLiteral)) found = true;
    return !found;
  });
  return found;
}

/** The toolbar's title for its disabled Link button over a literal (`selectionHasLiteralAutolink`). */
export const LITERAL_AUTOLINK_UNLINK_TITLE = "A web address is always a link in Markdown";

export const LiteralAutolinkEdge = Extension.create({
  name: "literalAutolinkEdge",

  // #1456: Tiptap's Link `unsetLink`, refused over a literal
  // (`selectionHasLiteralAutolink`); otherwise exactly Link's own command.
  // Registered after StarterKit's Link, so this definition is the one the
  // editor's commands carry. (Link's `toggleLink` is left as it is: nothing
  // in the app calls it, and the toolbar unlinks through `unsetLink`.)
  addCommands() {
    return {
      unsetLink:
        () =>
        ({ state, chain }) => {
          if (selectionHasLiteralAutolink(state)) return false;
          return chain().unsetMark("link", { extendEmptyMarkRange: true }).setMeta("preventAutolink", true).run();
        },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: literalAutolinkEdgeKey,
        appendTransaction: (_transactions, _oldState, newState) => {
          const marks = literalEdgeStoredMarks(newState);
          return marks === null ? null : newState.tr.setStoredMarks(marks);
        },
      }),
    ];
  },
});
