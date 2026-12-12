// Issue #465 — WHERE a marker's gutter badge and in-place chip belong: beside
// the passage the marker is ABOUT, not beside the marker's own bytes.
//
// The two layers (marker-body-layer.tsx's numbered badges, annotation-margin's
// in-place chips) used to measure `view.coordsAtPos(marker.spliceByteOffset)`.
// That is the position of the ENVELOPE, and since #284 the envelope sits after
// the block it annotates — after a hard-wrapped paragraph, and (#465) after a
// whole list. On a rendered surface the envelope's own line is hidden, so the
// geometry at that offset is the top of whatever block comes NEXT: a comment on
// R3 of a list drew its badge beside R4, "one block low". A document written
// before #465 still carries its markers BETWEEN items, and those must keep
// resolving to the item above.
//
// So the layers key off the marker's RESOLVED ANCHOR instead:
//
//   1. Which prose occurrence — the daemon's own rule, `resolveAnchor` with
//      `nearOffset` = the marker's position (the occurrence ending nearest
//      at-or-before it, else the nearest following), exact matches only,
//      comment regions excluded. The same call `mobile/reader/marker-locate.ts`
//      and `pm/suggestion-spans.ts` make, so the badge sits beside the passage
//      an accept would edit, and a quote repeated inside another marker's JSON
//      envelope is never a candidate.
//   2. Where that is on screen — the surface's own geometry adapter decides
//      (margin-geometry.ts: ProseMirror in View/Suggest/Edit, CodeMirror in
//      Code). #1460 U4 deleted the rendered CM surface and with it this
//      module's `data-sourcepos` row lookup.
//
// Everything degrades to the old behaviour rather than guessing: no anchor, an
// orphaned marker or a quote that no longer resolves falls back to the
// marker's own position, and a view that cannot even be read (a unit test's
// stub) positions at `spliceByteOffset` exactly as before.
//
// JS-STRING INDICES THROUGHOUT (`spliceByteOffset` is not a byte offset).

import type { EditorView } from "@codemirror/view";
import type { Annotation, CommentRegion } from "@draftmesh/contracts";
import { findCommentRegions, resolveAnchor } from "@draftmesh/contracts";

/**
 * What one render pass of a positioning layer needs, read ONCE and shared by
 * every marker in it — the document string and its comment regions.
 */
export interface MarkerPositionContext {
  source: string;
  regions: CommentRegion[];
}

/**
 * Read the context from a live view, or null when the view cannot be read
 * (the layers then position exactly as they did before #465). Never throws.
 */
export function markerPositionContext(view: EditorView): MarkerPositionContext | null {
  try {
    const source = view.state.doc.toString();
    return { source, regions: findCommentRegions(source) };
  } catch {
    return null;
  }
}

/**
 * The source range of the prose `marker` is anchored to, by the daemon's own
 * `nearOffset` rule (see the header), or null when there is none to key off.
 */
export function resolvedAnchorRange(
  source: string,
  marker: Annotation,
  regions: readonly CommentRegion[]
): { from: number; to: number } | null {
  if (marker.orphaned === true) return null;
  const anchor = marker.anchor;
  if (typeof anchor !== "string" || anchor.trim() === "") return null;
  if (!Number.isInteger(marker.spliceByteOffset)) return null;
  const resolved = resolveAnchor(source, anchor, [...regions], {
    minSurvivingFraction: 1,
    nearOffset: marker.spliceByteOffset,
  });
  if (resolved.offset === null) return null;
  return { from: resolved.offset - anchor.length, to: resolved.offset };
}
