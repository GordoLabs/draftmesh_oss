// Epic #406 Phase 2 — WHERE a marker's anchored text actually sits in the
// source, as a JS-string range.
//
// Everything that has ever needed this before worked it out privately and for
// its own surface: `mobile/reader/marker-locate.ts` resolves a marker onto the
// phone reader's rendered prose, `pm/suggestion-spans.ts` resolves a
// SUGGESTION's anchor (which carries its own `anchorFrom`), and the marker chip
// only ever needed the marker's own byte span. The focused-thread cue needs the plain
// case for EVERY marker type, on two different editor surfaces, so it gets one
// definition both can call rather than a third private copy.
//
// ---------------------------------------------------------------------------
// THE RULE: a marker's comment is written IMMEDIATELY AFTER the text it is
// anchored to. So the anchored occurrence is the one that ENDS at
// `spliceByteOffset` — not the first occurrence of the quote in the document,
// and not the nearest one by distance.
// ---------------------------------------------------------------------------
//
// That exact test is the whole answer in the common case, and it is what makes
// a repeated phrase land on the right sentence: "the same words three
// paragraphs up" is not a candidate at all, because it does not end where the
// marker sits.
//
// The ONE fallback is stacked markers. Two comments on the same passage
// serialize as `…anchored text<!-- @draftmesh{…} --><!-- @draftmesh{…} -->`,
// so the second marker's offset is past the first marker's envelope and the
// exact test misses by exactly that envelope's width. Searching BACKWARDS from
// the offset finds the same occurrence. It is bounded to the same block (no
// blank line may sit between the occurrence and the marker), because past a
// block boundary a backwards search is guessing — and a lit span on the wrong
// paragraph is worse than no lit span at all.
//
// JS-STRING INDICES THROUGHOUT. `spliceByteOffset` is named for bytes and is
// not one — it is a JS-string (UTF-16) index, the same coordinate space CM6's
// document, `parseMarkers`, and `commentEndAt` all use. Never run this through
// `TextEncoder`: an emoji earlier in the document would shift every result. No
// regex over the document text carries the `u` flag, for the same reason (a
// surrogate pair collapses from 2 units to 1 under `u` and every later offset
// drifts) — the one regex here tests a short slice for a blank line and its
// indices are never used.
import type { Annotation } from "@draftmesh/contracts";
import { rootBlockSpans } from "@draftmesh/engine/docs/strip-markers";

/** A half-open JS-string range `[from, to)` into the document source. */
export interface AnchorRange {
  from: number;
  to: number;
}

/**
 * A blank line — the block boundary the backwards search may not cross. `\n`
 * then optional horizontal whitespace then `\n`. Deliberately not `\s` (which
 * includes `\n` and would match a single newline's worth of nothing) and
 * deliberately not `u`-flagged (see the header).
 */
const BLANK_LINE_RE = /\n[ \t]*\n/;

/**
 * Issue #465: the one block boundary the backwards search MAY cross. A marker
 * on a list item is written after the WHOLE list (a marker line between two
 * items splits the list in two), and a loose list has blank lines between its
 * items — which are inside the one block, not boundaries. So: the occurrence
 * sits inside a top-level list, and nothing but that list's tail (no blank
 * line) separates the list's end from the marker. The list boundary is the
 * parser's (`rootBlockSpans`), never a line-shape guess; the parse runs only
 * on this rare path.
 */
function markerFollowsItsList(source: string, from: number, to: number, at: number): boolean {
  for (const block of rootBlockSpans(source)) {
    if (block.start > from) return false;
    if (block.type !== "list" || block.end < to) continue;
    return block.end <= at && !BLANK_LINE_RE.test(source.slice(block.end, at));
  }
  return false;
}

/**
 * The source range of the text `marker` is anchored to, or null when there
 * isn't one to paint.
 *
 * Null — never a guess — when:
 *  - the marker carries no `anchor`, or one that is empty/whitespace-only (a
 *    document-level or block-level marker: there is no span to light up);
 *  - the daemon flagged it `orphaned` (its prose is gone; re-anchoring already
 *    failed, and this module is not a second re-anchorer);
 *  - the quote does not occur anywhere at or before the marker's offset;
 *  - the nearest preceding occurrence is in a different block (a loose
 *    list's blank lines are not a boundary — see `markerFollowsItsList`).
 *
 * Callers treat null as "nothing to paint", not as an error.
 */
export function anchorRangeFor(source: string, marker: Annotation): AnchorRange | null {
  const anchor = marker.anchor;
  if (anchor === undefined || anchor.trim().length === 0) return null;
  if (marker.orphaned === true) return null;

  const at = marker.spliceByteOffset;
  if (!Number.isInteger(at) || at < 0 || at > source.length) return null;

  // An occurrence ENDING at or before `at` must START at or before this — and
  // when that is negative the quote is longer than everything preceding the
  // marker, so no such occurrence can exist. (Without this guard
  // `lastIndexOf(anchor, -1)` would happily report an occurrence at 0 that
  // ends AFTER the marker.)
  const latestStart = at - anchor.length;
  if (latestStart < 0) return null;

  const from = source.lastIndexOf(anchor, latestStart);
  if (from === -1) return null;

  // The exact case: the quote ends exactly where the marker begins.
  if (from !== latestStart) {
    // Stacked markers (or any other run of marker envelopes) put bytes between
    // the quote and this marker. Accept that only within the same block.
    const between = source.slice(from + anchor.length, at);
    if (BLANK_LINE_RE.test(between) && !markerFollowsItsList(source, from, from + anchor.length, at)) return null;
  }

  return { from, to: from + anchor.length };
}
