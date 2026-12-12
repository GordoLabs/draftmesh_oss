// #1172 Unit 3 (spec table-editing-and-row-anchors D6, "Decorations"): the
// suggestion and focused-anchor cues inside a TABLE island on the ProseMirror
// surface.
//
// A table is an `opaqueBlock` atom there, so it has no textblocks for the
// inline decoration walks (pm-suggestion-decor, pm-focused-anchor) to match an
// anchor against, and an inline decoration cannot reach inside an atom. The
// island's NodeView renders the table with the same static markup the Read
// surface uses (`renderBlockHtml`, with absolute `data-sourcepos`), so it is
// painted with the Read surface's own passes: `applySuggestionSpans` (a cell
// quote, or a row line through `tableRow`) and `paintFocusedAnchorInDom`.
//
// The two plugins hand their work to the NodeView as NODE decorations whose
// `spec` carries it. `Decoration.eq` compares a node decoration's attrs and
// range, never its spec, so each one also carries a short key of its content
// as an attribute: without it, PM would treat a changed paint as the same
// decoration and never call the NodeView's `update`.
//
// Display-only: the island's `rawText` and every serialization path are
// untouched; only the NodeView's own rendered content is rebuilt.
import type { Node as PMNode } from "@tiptap/pm/model";
import { Decoration } from "@tiptap/pm/view";

import { paintFocusedAnchorInDom } from "./focused-anchor-dom";
import { applySuggestionSpans, type SuggestionSpanItem } from "./suggestion-spans";

const SUGGESTIONS_SPEC = "dmIslandSuggestions";
const FOCUS_SPEC = "dmIslandFocus";

/** The focused thread's anchor, in the markdown `source` the island was projected from. */
export interface IslandFocus {
  id: string;
  from: number;
  to: number;
  source: string;
}

/** A table island in `doc` whose `rawText` still sits at its `sourceFrom` in `source`. */
export interface TableIsland {
  pos: number;
  node: PMNode;
  /** [from, to) of the island's bytes in `source`. */
  from: number;
  to: number;
  rawText: string;
}

/**
 * Every table island whose parse-time `sourceFrom` still locates its bytes in
 * `source`. An island whose offset has gone stale (typing above it since the
 * last projection) is left out, so it is painted nothing rather than painted
 * against the wrong bytes; the next full re-projection refreshes it.
 */
export function tableIslandsIn(doc: PMNode, source: string): TableIsland[] {
  const islands: TableIsland[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "opaqueBlock") return true;
    const { rawText, kind, sourceFrom } = node.attrs as { rawText?: unknown; kind?: unknown; sourceFrom?: unknown };
    if (kind === "Table" && typeof rawText === "string" && rawText.length > 0 && typeof sourceFrom === "number") {
      if (source.startsWith(rawText, sourceFrom)) {
        islands.push({ pos, node, from: sourceFrom, to: sourceFrom + rawText.length, rawText });
      }
    }
    return false;
  });
  return islands;
}

/** A short, stable key of `text` (FNV-1a), for the decoration attribute that makes a changed paint compare unequal. */
function keyOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** The node decoration that paints `items` (already block-relative, as Read's are) inside `island`. */
export function islandSuggestionsDecoration(island: TableIsland, items: SuggestionSpanItem[]): Decoration {
  return Decoration.node(
    island.pos,
    island.pos + island.node.nodeSize,
    { "data-dm-island-suggestions": keyOf(JSON.stringify(items)) },
    { [SUGGESTIONS_SPEC]: items }
  );
}

/** The node decoration that lights `focus` inside `island`. */
export function islandFocusDecoration(island: TableIsland, focus: IslandFocus): Decoration {
  return Decoration.node(
    island.pos,
    island.pos + island.node.nodeSize,
    { "data-dm-island-focus": `${focus.id}:${focus.from}-${focus.to}` },
    { [FOCUS_SPEC]: focus }
  );
}

/** What the island's decorations ask it to paint, and a key that changes exactly when that does. */
export function islandPaintOf(decorations: readonly Decoration[]): {
  suggestions: SuggestionSpanItem[];
  focus: IslandFocus | null;
  key: string;
} {
  const suggestions: SuggestionSpanItem[] = [];
  let focus: IslandFocus | null = null;
  for (const decoration of decorations) {
    const spec = decoration.spec as Record<string, unknown>;
    const items = spec[SUGGESTIONS_SPEC];
    if (Array.isArray(items)) suggestions.push(...(items as SuggestionSpanItem[]));
    const lit = spec[FOCUS_SPEC];
    if (lit !== undefined) focus = lit as IslandFocus;
  }
  const key =
    suggestions.length === 0 && focus === null
      ? ""
      : JSON.stringify([suggestions, focus === null ? null : [focus.id, focus.from, focus.to, keyOf(focus.source)]]);
  return { suggestions, focus, key };
}

/**
 * Paint freshly rendered island `content` (block-relative suggestions, an
 * absolute focused range). Each pass is a cue, never a reason the island
 * fails to draw, so a throw skips only that pass.
 */
export function paintIslandContent(
  content: HTMLElement,
  paint: { suggestions: SuggestionSpanItem[]; focus: IslandFocus | null }
): void {
  if (paint.suggestions.length > 0) {
    try {
      applySuggestionSpans(content, paint.suggestions);
    } catch (err) {
      console.error("[pm-island-paint] applySuggestionSpans threw; suggestion decorations skipped for this island.", err);
    }
  }
  if (paint.focus !== null) {
    try {
      paintFocusedAnchorInDom(content, paint.focus.source, paint.focus, paint.focus.id);
    } catch (err) {
      console.error("[pm-island-paint] painting the focused anchor threw; the cue is skipped.", err);
    }
  }
}
