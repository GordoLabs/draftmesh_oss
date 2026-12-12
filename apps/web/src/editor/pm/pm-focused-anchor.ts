// Epic #406 Phase 2 — the FOCUSED thread's anchor, lit on the ProseMirror
// (Editing / Suggesting) surface. The CM6 half is `editor/focused-anchor.ts`;
// this is the same cue over the projected document.
//
// A DECORATION, NOT A CLASS ON THE NODE. The reasoning is pm-section-highlight's
// and is not re-litigated here: PM's DOM observer registers a foreign class on
// a node it owns and re-renders that node, detaching the cue within a tick. A
// decoration IS PM's own rendering.
//
// What IS different from the section highlight: that one decorates a whole
// top-level node, because a deep link names a heading. This one must light up a
// TEXT RANGE inside a block, because a comment quotes a phrase. The mapping
// from a source range to a PM range lives in `pm-anchor-range.ts`, shared with
// the margin geometry (#1460 U4) so a badge sits beside the words lit here.
//
// Display-only: it never touches doc bytes, and both set and clear dispatch a
// doc-unchanged transaction, so they are safe under suggest capture.
import { Extension } from "@tiptap/core";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Annotation } from "@draftmesh/contracts";

import { anchorRangeFor } from "../../workspaces/anchor-range";
import { hydratePendingFor, hydratePendingRangesFor, type ParseResult } from "./md-to-pm";
import { FOCUSED_ANCHOR_CLASS, FOCUSED_ANCHOR_ID_ATTR } from "./focused-anchor-dom";
import { isRowLineQuote } from "./suggestion-spans";
import { pmRangeForMarker, pmRangeInBlock } from "./pm-anchor-range";
import { islandFocusDecoration, tableIslandsIn, type IslandFocus, type TableIsland } from "./pm-island-paint";
import { tableBlocksIn, tableCellContentRange, tableRowsCovering } from "./pm-table-paint";

type FocusedAnchorMeta =
  | { ranges: Array<{ from: number; to: number }>; id: string }
  // #1172: the anchor sits in a table island, which paints the cue itself.
  | { island: TableIsland; focus: IslandFocus }
  | "clear";

const focusedAnchorKey = new PluginKey<DecorationSet>("dmFocusedAnchor");

/**
 * What to light for `marker`: a PM text range, or — when its anchor sits in a
 * table island (#1172), which has no text for the walk above — the island,
 * which paints the cue over its own rendered table.
 */
function focusedAnchorMeta(doc: PMNode, marker: Annotation, source: string, parse: ParseResult | null): FocusedAnchorMeta {
  const range = anchorRangeFor(source, marker);
  if (range !== null) {
    const island = tableIslandsIn(doc, source).find((i) => range.from >= i.from && range.to <= i.to);
    if (island !== undefined) return { island, focus: { id: marker.id, from: range.from, to: range.to, source } };
    // #1172 Unit 4: a row-line anchor in an editable table lights the cells of
    // the row(s) it covers; a cell quote is matched below like any text.
    const rowLine = isRowLineQuote(source.slice(range.from, range.to));
    const table = rowLine ? tableBlocksIn(doc, source).find((t) => range.from >= t.from && range.to <= t.to) : undefined;
    if (table !== undefined) {
      const ranges: Array<{ from: number; to: number }> = [];
      for (const row of tableRowsCovering(table, source, range.from, range.to)) {
        for (let column = 0; column < table.node.child(row).childCount; column++) {
          const cell = tableCellContentRange(table, row, column);
          if (cell !== null && cell.to > cell.from) ranges.push(cell);
        }
      }
      return ranges.length === 0 ? "clear" : { ranges, id: marker.id };
    }
  }
  // #1460 U4: while blocks are still pending, the whole-document rule
  // cannot be trusted — it counts the quote's occurrences over the SOURCE but
  // finds them only in projected text, so an earlier occurrence inside a
  // pending block would shift it. So while any block is pending, resolve
  // inside the anchor's own block, as the margin geometry does, when the
  // parse still describes the doc. A fully projected doc keeps the
  // whole-document rule.
  if (range !== null && parse !== null && parse.source === source && parse.blocks.some((b) => b.pending === true)) {
    const scoped = blockScopedRange(doc, parse, source, range);
    if (scoped !== undefined) return scoped === null ? "clear" : { ranges: [scoped], id: marker.id };
  }
  const pmRange = pmRangeForMarker(doc, marker, source);
  return pmRange === null ? "clear" : { ranges: [pmRange], id: marker.id };
}

/**
 * The anchor's PM range found within its own top-level block, or null when
 * that block does not hold it; undefined when the block cannot be matched to
 * the live doc (an edit split it), so the caller falls back to the
 * whole-document rule.
 */
function blockScopedRange(
  doc: PMNode,
  parse: ParseResult,
  source: string,
  range: { from: number; to: number }
): { from: number; to: number } | null | undefined {
  const index = parse.blocks.findIndex((b) => b.from <= range.from && range.from < b.to);
  if (index < 0 || index >= doc.childCount || index >= parse.doc.childCount) return undefined;
  const node = doc.child(index);
  if (node !== parse.doc.child(index)) return undefined;
  const block = parse.blocks[index]!;
  if (block.pending === true) return null;
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pmRangeInBlock(node, pos, source, block, range);
}

const focusedAnchorPlugin = (): Plugin<DecorationSet> =>
  new Plugin<DecorationSet>({
    key: focusedAnchorKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, set) {
        const meta = tr.getMeta(focusedAnchorKey) as FocusedAnchorMeta | undefined;
        if (meta === "clear") return DecorationSet.empty;
        if (meta !== undefined && "island" in meta) {
          return DecorationSet.create(tr.doc, [islandFocusDecoration(meta.island, meta.focus)]);
        }
        if (meta !== undefined) {
          return DecorationSet.create(
            tr.doc,
            meta.ranges.map((range) =>
              Decoration.inline(range.from, range.to, {
                class: FOCUSED_ANCHOR_CLASS,
                [FOCUSED_ANCHOR_ID_ATTR]: meta.id,
              })
            )
          );
        }
        return set.map(tr.mapping, tr.doc);
      },
    },
    props: {
      decorations(state) {
        return focusedAnchorKey.getState(state);
      },
    },
  });

/**
 * The Tiptap extension carrying the plugin. Adding it to the editor's
 * extension list is the tidy way in; {@link setPmFocusedAnchor} also installs
 * the plugin on demand, so a caller that only has the setter still works.
 */
export const FocusedAnchorExtension = Extension.create({
  name: "dmFocusedAnchor",
  addProseMirrorPlugins() {
    return [focusedAnchorPlugin()];
  },
});

/**
 * Light `marker`'s anchor on the PM surface, or clear the cue with `null`.
 *
 * `source` is the markdown the PM document was projected from — the same string
 * the suggestion decorations are computed against. A marker whose anchor cannot
 * be placed (orphaned, quote gone, an anchor the projection does not contain)
 * clears the cue rather than lighting up an approximation.
 */
export function setPmFocusedAnchor(
  editor: Editor,
  marker: Annotation | null,
  source: string,
  /**
   * #1460 U4: the editor's projection baseline (`PmEditorHandle.getParse()`).
   * Given, only the marker's own block (and its envelope's) is hydrated, and
   * the anchor is resolved within that block; omitted, a document still
   * hydrating is projected whole first.
   */
  getParse?: () => ParseResult
): void {
  if (editor.isDestroyed) return;
  // Install on demand, and only when it is genuinely absent: registering a
  // second plugin under the same key would make PM throw.
  if (focusedAnchorKey.getState(editor.state) === undefined) {
    editor.registerPlugin(focusedAnchorPlugin());
  }

  // #1451 U1b / #1460 U4 (spec D11): a large document still hydrating
  // projects the marker's anchor block — and its envelope's, where the chip
  // sits — here (md-to-pm.ts's hook), so a quote in a not-yet-projected block
  // is found where it really is. Without the baseline, everything (U1b).
  let parse: ParseResult | null = null;
  if (marker !== null) {
    if (getParse === undefined) {
      hydratePendingFor(editor.schema, source);
    } else {
      const range = anchorRangeFor(source, marker);
      const ranges = [{ from: marker.spliceByteOffset, to: marker.spliceByteOffset }];
      if (range !== null) ranges.push(range);
      hydratePendingRangesFor(editor.schema, source, ranges);
      parse = getParse();
    }
  }
  const meta = marker === null ? "clear" : focusedAnchorMeta(editor.state.doc, marker, source, parse);
  editor.view.dispatch(editor.state.tr.setMeta(focusedAnchorKey, meta));
}
