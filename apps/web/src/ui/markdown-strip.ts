// What the RENDER path removes before it parses — issue #208 part A.
//
// ---------------------------------------------------------------------------
// WHY THIS IS NARROWER THAN `stripMarkers`. `packages/engine/src/docs/
// strip-markers.ts` owns THE strip rule, and it is deliberately generous: it
// removes every span `parseMarkers` reports, which feeds `contentHash`
// (approval pinning) and document export. In both of those, removing a byte
// too many is CONSERVATIVE — a hash that also ignores a stray comment is still
// a stable hash.
//
// On a render surface the same generosity is the bug we are fixing. Two ways
// the parser-driven span list reaches past what a markdown renderer would ever
// have hidden:
//
//   1. `parseMarkers` reports an annotation for ANY html comment, including the
//      legacy `<!-- plain text -->` form. Inside a fenced code block or an
//      inline code span, markdown renders those bytes as VISIBLE TEXT —
//      `architecture/reference/marker-format.md` shows the canonical envelope
//      in a fenced example, and removing it deletes the example.
//   2. `commentEndAt` pairs an unmatched `<!--` with the NEXT `-->` anywhere
//      later in the document, so a `<!--` typed inside a code span opens a
//      "span" that runs across arbitrary prose until some later close. On
//      `acceptance/acceptance_comments.md` that span is 167 bytes of real
//      procedure text.
//
// Measured over the project's own workspace before this narrowing existed,
// stripping the full span list removed rendered prose from 7 of 29
// marker-bearing documents and added it to none.
//
// THE RULE: strip only the marker bytes that markdown itself would have parsed
// as html — i.e. exactly the bytes `skipHtml` was already going to drop. That
// keeps every gain of part A (see below) and cannot delete anything the reader
// would otherwise have seen, because an `html` node is by definition not
// rendered.
//
// Both hazards above are display hazards, not render-surface hazards, so the
// scan and the intersection LIVE IN THE ENGINE (`packages/engine/src/docs/
// strip-markers.ts`): the ⌘K snippet path hit hazard 2 on the very same
// document and now applies the same rule via `stripMarkerBytesInWindow`. One
// notion of a marker byte; only the choice of what to intersect it with (all
// marker spans here, all comment regions there) is per-caller.
//
// WHAT PART A STILL FIXES. CommonMark HTML block kind 2: a `<!--` at the start
// of a line opens a block that runs to the END of the line containing `-->`.
// So the html NODE is wider than the marker span, and `skipHtml` dropped the
// prose sharing that line:
//
//   "- **R3.** … are d\n<!-- @draftmesh… --> Pilot partners are listed in …"
//
// rendered with no "Pilot partners" sentence, and
//
//   "- <!-- @draftmesh… -->**R3.** Invitations"
//
// rendered as an EMPTY list item. Intersecting keeps the marker removal and
// leaves the prose, which then re-parses as the prose it is. `skipHtml` stays
// on as the gate for every other html node (and for degraded marker-shaped
// spans, which the parser leaves in prose and the strip therefore keeps).
//
// The cost is one extra markdown parse per render, skipped entirely when the
// document holds no markers at all — which is most rendered blocks.
// ---------------------------------------------------------------------------

import type { MarkerSpan, StrippedMarkerMap } from "@draftmesh/engine/docs/strip-markers";
import {
  htmlNodeRanges,
  individualMarkerSpans,
  intersectSpans,
  stripSpansWithMap,
} from "@draftmesh/engine/docs/strip-markers";

/**
 * The subset of {@link markerSpans} that markdown would have parsed as html.
 *
 * The intersection and the `html` node scan both live in the engine's
 * `strip-markers.ts`, because the ⌘K snippet path needs the SAME narrowing for
 * the same two reasons (issue #208 part D): `stripMarkerBytesInWindow`
 * intersects those ranges with `findCommentRegions`. One notion of a marker
 * byte, two callers — only the choice of what to intersect it WITH is local.
 *
 * Both inputs are ascending and non-overlapping, so the intersections come out
 * ascending and non-overlapping too — what {@link stripSpansWithMap} requires.
 */
export function renderStrippedSpans(content: string): MarkerSpan[] {
  // `true`: a marker that closes an earlier markdown comment keeps its `-->`
  // (#1490), or the re-parse would hide the rest of the document.
  const spans = individualMarkerSpans(content, () => true, true);
  if (spans.length === 0) return spans;
  const html = htmlNodeRanges(content);
  const rendered: MarkerSpan[] = [];

  const append = (span: MarkerSpan): void => {
    const last = rendered[rendered.length - 1];
    if (last !== undefined && span.start <= last.end) {
      if (span.end > last.end) last.end = span.end;
    } else {
      rendered.push({ start: span.start, end: span.end });
    }
  };

  for (const span of spans) {
    const hidden = intersectSpans([span], html);
    if (hidden.length === 0) continue;

    // Each individual span widens only a spaces/tabs-indented, single-line,
    // own-line envelope. Markdown's html node begins at `<!--`, so intersection
    // alone would put those indentation bytes back. Once the html intersection
    // has proved THIS envelope is hidden (and not a fenced/code example), retain
    // its authoritative widened span and consume the whole own line.
    const opener = content.indexOf("<!--", span.start);
    const widenedPrefix = opener >= span.start && opener < span.end
      ? content.slice(span.start, opener)
      : "";
    if (widenedPrefix.length > 0 && /^[ \t]+$/u.test(widenedPrefix)) {
      append(span);
    } else {
      for (const hiddenSpan of hidden) append(hiddenSpan);
    }
  }
  return rendered;
}

/**
 * Marker-free-enough text for a render surface, plus the map back to RAW
 * document offsets that keeps `data-sourcepos` speaking one coordinate system.
 *
 * The mapping machinery is the engine's — only the choice of WHICH spans to
 * remove is local, for the reasons at the top of this file.
 */
export function stripMarkersForRender(content: string): StrippedMarkerMap {
  return stripSpansWithMap(content, renderStrippedSpans(content));
}
