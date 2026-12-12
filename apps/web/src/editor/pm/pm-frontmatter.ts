// #1459 (one-model editor U3.4, spec D3): a document's leading YAML
// frontmatter as a read-only atom.
//
// `computeBlocks` (block-model.ts) splits a leading `---`…`---` (or `...`)
// block off as the synthetic "Frontmatter" kind. The projection used to make
// it an `opaqueBlock` island; it is now this `frontmatter` node, which holds
// the block's bytes verbatim (`rawText`) and serializes as them, so it
// round-trips by construction and is never spliced. It is metadata, never
// prose: like the old CM View frontmatter widget, it draws
// nothing and takes no height, and it carries no island chrome.
//
// Read-only by construction:
//  - not selectable (no NodeSelection, so arrow keys and clicks never land on
//    it; `Selection.atStart` is the first real block) and not draggable;
//  - no `parseHTML` rule, so no paste or drop (HTML or in-editor) can create
//    one, and `renderText` is empty, so a copy carries none of its bytes;
//  - `frontmatterGuard` below undoes any transaction that removes, changes,
//    moves or adds one (Backspace at the start of the first block deletes a
//    preceding atom in prosemirror-commands' `joinBackward`; Select-All +
//    Delete, cut and paste-over sweep it), as the island guard does for an
//    `opaqueBlock`. A re-projection (ISLAND_GUARD_BYPASS) and undo/redo are
//    exempt, so a frontmatter edited in code view is adopted, not reverted.
//  - It can only be the document's first child: the projection makes one only
//    for a "Frontmatter" block at offset 0, and the guard removes any other.
//    A paste makes one in exactly one place (pm-paste.ts): text whose leading
//    `---`…`---` lands at the very start of a document that has no
//    frontmatter, since the saved file's frontmatter is exactly those bytes and
//    a reload would read them so. That transaction carries
//    `FRONTMATTER_PASTE_META`, and only then does the guard keep a new first
//    child. Anywhere else a pasted fragment never splits one
//    (`parseMarkdownFragment`).
//
// `PmBlockRange.editable` is true for it, with the thematicBreak's meaning:
// the child is a real projected node owning its bytes, not an `opaqueBlock`
// island or a `pendingBlock`. It is not typeable: having no textblock, no
// position inside it maps to a source offset (pm-suggest-payload.ts
// `computeOffset` finds no textblock), so a selection or suggestion touching
// it is refused as for an island.
import { Node } from "@tiptap/core";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { Slice, type Node as PMNode, type NodeType, type Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { Step } from "@tiptap/pm/transform";

export const FRONTMATTER_NODE = "frontmatter";

/**
 * Transaction meta set by the paste that makes a document's frontmatter at its
 * start (pm-paste.ts); `frontmatterGuard` keeps that new first child.
 */
export const FRONTMATTER_PASTE_META = "dmFrontmatterPaste";

export const FrontmatterNode = Node.create({
  name: FRONTMATTER_NODE,
  group: "block",
  atom: true,
  isolating: true,
  selectable: false,
  draggable: false,

  addAttributes() {
    return {
      // Never rendered (the bytes are metadata) and never read from HTML.
      rawText: { default: "", rendered: false, parseHTML: () => "" },
    };
  },

  // Deliberately no parseHTML: nothing pasted or dropped becomes frontmatter.

  renderHTML() {
    // CM View renders frontmatter as an empty, zero-height widget; so does
    // this (display: none). U4 deletes that widget.
    return ["div", { "data-frontmatter": "", "aria-hidden": "true", contenteditable: "false", style: "display: none" }];
  },

  renderText() {
    return "";
  },
});

/**
 * The frontmatter node for a "Frontmatter" block holding `slice` at `from`, or
 * null (the caller keeps an island): only the document's first block, and
 * only in a schema with the node. md-to-pm.ts and mdast-to-pm.ts both call
 * this, so the two projections agree by construction.
 */
export function convertFrontmatter(schema: Schema, slice: string, from: number): PMNode | null {
  const type = schema.nodes[FRONTMATTER_NODE];
  if (type === undefined || from !== 0 || slice === "") return null;
  return type.create({ rawText: slice });
}

/** The verbatim bytes of a frontmatter node. */
export function frontmatterRawText(node: PMNode): string {
  const rawText = node.attrs["rawText"];
  return typeof rawText === "string" ? rawText : "";
}

/**
 * Keep the document's frontmatter where it is (see the header): after any
 * transaction that is not a re-projection (`bypassMeta`) or an undo/redo, the
 * first child is the frontmatter node the document had before it, unchanged
 * (or, in a document that had none, the one a `FRONTMATTER_PASTE_META` paste
 * put first), and no other frontmatter node exists anywhere. Installed beside the island guard
 * (pm-islands.ts `islandExtensions`), on the live editor only.
 */
export function frontmatterGuard(bypassMeta: string): Plugin {
  return new Plugin({
    key: new PluginKey("frontmatterGuard"),
    appendTransaction(transactions, oldState, newState) {
      // A re-projection, and undo/redo replaying a state the editor already
      // held (an undoable source adopt can change the frontmatter): adopt them.
      if (transactions.some((tr) => tr.getMeta(bypassMeta) === true || isHistoryTransaction(tr))) return null;
      if (!transactions.some((tr) => tr.docChanged)) return null;
      const type = newState.schema.nodes[FRONTMATTER_NODE];
      if (type === undefined) return null;
      const first = oldState.doc.firstChild;
      const original = first !== null && first.type === type ? first : null;
      const doc = newState.doc;
      // A document with no frontmatter gains one only from the paste that
      // lands its YAML at the very start (FRONTMATTER_PASTE_META); it is kept
      // as the first child like an original, and any other is still removed.
      const pasteMeta = original === null && transactions.some((tr) => tr.getMeta(FRONTMATTER_PASTE_META) === true);
      const pasted = pasteMeta && doc.firstChild?.type === type;
      const kept = pasted || (original !== null && doc.firstChild !== null && doc.firstChild.eq(original));
      // Fast path (every keystroke): the first child is as it was and no step
      // brought a frontmatter node in, so none can be anywhere else.
      const firstAsBefore = original === null && !pasted ? doc.firstChild?.type !== type : kept;
      if (firstAsBefore && !transactions.some((tr) => tr.steps.some((step) => stepInserts(step, type)))) return null;
      const strays: Array<{ node: PMNode; pos: number; size: number }> = [];
      doc.descendants((node, pos) => {
        if (node.type === type && !(kept && pos === 0)) strays.push({ node, pos, size: node.nodeSize });
        return !node.isAtom;
      });
      if (kept && strays.length === 0) return null;
      if (original === null && strays.length === 0) return null;
      const tr = newState.tr;
      // Insert first, so removing a stray never leaves the document empty.
      if (original !== null && !kept) tr.insert(0, original);
      // The paste's own node, pushed off the start by another guard's repair
      // in the same transaction (the island guard restoring a swept leading
      // island), goes back to the start rather than losing its bytes.
      else if (pasteMeta && !kept) tr.insert(0, strays[0]!.node);
      for (const stray of strays.reverse()) {
        const from = tr.mapping.map(stray.pos, 1);
        tr.delete(from, from + stray.size);
      }
      return tr;
    },
  });
}

/** True when `step` carries a node of `type` into the document (a replace's slice holds one). */
function stepInserts(step: Step, type: NodeType): boolean {
  const slice = (step as { slice?: unknown }).slice;
  if (!(slice instanceof Slice)) return false;
  let found = false;
  slice.content.descendants((node) => {
    if (node.type === type) found = true;
    return !found && !node.isAtom;
  });
  return found;
}
