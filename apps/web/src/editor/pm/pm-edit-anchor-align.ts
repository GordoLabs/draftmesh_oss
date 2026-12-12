// Issue #605: anchoring a comment from the EDITING surface.
//
// The popup's PM anchor path (`pmSelectionToAnchor` -> `pmPositionToSourceOffset`)
// indexes `parse.blocks[i]` by the LIVE doc's top-level child index. On the
// Suggesting surface that is safe — nothing can change the doc's block
// structure there. In Editing it is not: the live doc can drift from a
// re-parse of its own serialization in two ways that keep the same bytes:
//
//   • an empty top-level paragraph (an Enter at a block end) serializes to
//     NOTHING (pm-serialize's skip rule), so every later block's live index is
//     one higher than its parse index;
//   • two adjacent lists of the same kind serialize with a `<!---->`
//     separator between them (#1514, so they do not re-parse as ONE list),
//     which re-parses as a read-only block the live doc does not have, so
//     every later block's live index is one LOWER than its parse index.
//
// A raw index would then quote the WRONG block — a comment silently attached
// to text the author never selected. This module is the one choke point every
// Editing-mode PM -> source mapping goes through: drop the empty top-level
// paragraphs (remapping positions across them), then refuse — fail closed,
// `null` — unless what remains lines up with the parse block for block.
// Pure: no view, no DOM, no network.
import type { Node as PMNode } from "@tiptap/pm/model";

import type { ParseResult } from "./md-to-pm";
import { serializeBlockNode } from "./pm-block-serialize";

export interface EditAnchorAlignment {
  /** The live doc with its empty top-level paragraphs removed — top-level
   *  index-aligned with `parse.blocks` (checked). */
  doc: PMNode;
  /** A live-doc position -> the matching position in `doc`, or null when it
   *  sits strictly inside a dropped (empty) paragraph. */
  mapPos: (pos: number) => number | null;
}

function isEmptyTopLevelParagraph(node: PMNode): boolean {
  return node.type.name === "paragraph" && node.content.size === 0;
}

/**
 * Align the live Editing doc to `parse` (the parse of its own current
 * serialization), or null when the two no longer line up block for block.
 * Checks the child count and every child's node type. A type mismatch is safe
 * only when that live child serializes byte-for-byte to the corresponding
 * parsed source block. This admits a normal live paragraph whose trailing
 * space makes the fresh lossless parse an opaque island (#638), without
 * letting an unrelated structural mismatch shift later block indexes.
 * `alignEditSelection` below additionally checks the targeted block's text.
 */
export function alignLiveDocToParse(liveDoc: PMNode, parse: ParseResult): EditAnchorAlignment | null {
  const kept: PMNode[] = [];
  // [start, end) of every dropped child, in live-doc positions.
  const dropped: Array<{ start: number; end: number }> = [];
  let running = 0;
  for (let i = 0; i < liveDoc.childCount; i++) {
    const child = liveDoc.child(i);
    const start = running;
    running += child.nodeSize;
    if (isEmptyTopLevelParagraph(child)) dropped.push({ start, end: running });
    else kept.push(child);
  }
  if (kept.length === 0) return null;
  if (kept.length !== parse.blocks.length || kept.length !== parse.doc.childCount) return null;
  for (let i = 0; i < kept.length; i++) {
    const liveChild = kept[i]!;
    if (liveChild.type.name === parse.doc.child(i).type.name) continue;
    const block = parse.blocks[i]!;
    try {
      if (serializeBlockNode(liveChild) !== parse.source.slice(block.from, block.to)) return null;
    } catch {
      return null;
    }
  }
  // `create`, not `createChecked`: the result is only ever read (walked and
  // sliced), never dispatched, and content validity is the live doc's own.
  const doc = liveDoc.type.create(liveDoc.attrs, kept);
  const mapPos = (pos: number): number | null => {
    let shift = 0;
    for (const d of dropped) {
      if (pos > d.start && pos < d.end) return null;
      if (d.end <= pos) shift += d.end - d.start;
    }
    return pos - shift;
  };
  return { doc, mapPos };
}

/** The top-level child index containing `pos` — boundary-inclusive, first
 *  match wins, the same rule pm-suggest-payload.ts's `findTopLevelBlock` uses. */
function topLevelIndexAt(doc: PMNode, pos: number): number | null {
  let running = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const end = running + doc.child(i).nodeSize;
    if (pos >= running && pos <= end) return i;
    running = end;
  }
  return null;
}

export type EditSelectionAlignment =
  | { ok: true; doc: PMNode; from: number; to: number }
  | { ok: false; reason: "unmappable" };

/**
 * Align a live Editing selection `[from, to]` (a single position when
 * `from === to`) for the popup's anchor mapping. On top of
 * `alignLiveDocToParse`'s structural check, each block an endpoint lands in
 * must carry the same text as its parse counterpart — a count-and-type match
 * can be coincidental, and a wrong quote is worse than no quote.
 */
export function alignEditSelection(
  liveDoc: PMNode,
  from: number,
  to: number,
  parse: ParseResult
): EditSelectionAlignment {
  const aligned = alignLiveDocToParse(liveDoc, parse);
  if (aligned === null) return { ok: false, reason: "unmappable" };
  const f = aligned.mapPos(from);
  const t = aligned.mapPos(to);
  if (f === null || t === null) return { ok: false, reason: "unmappable" };
  for (const pos of [f, t]) {
    const i = topLevelIndexAt(aligned.doc, pos);
    if (i === null) return { ok: false, reason: "unmappable" };
    if (aligned.doc.child(i).textContent !== parse.doc.child(i).textContent) {
      return { ok: false, reason: "unmappable" };
    }
  }
  return { ok: true, doc: aligned.doc, from: f, to: t };
}
