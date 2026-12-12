// Heading enumeration for the guest-link section picker (STORY-004).
//
// The picker needs a LIST of (label, slug) pairs; `@draftmesh/contracts`
// exposes only the two single-heading primitives (`slugForHeadingAtOffset` to
// produce a slug, `resolveSectionAnchor` to consume one). So the scan below
// finds candidate heading offsets locally — but it deliberately does NOT mint
// slugs itself.
//
// Slug authority stays in contracts, and every candidate is then ROUND-TRIPPED
// through `resolveSectionAnchor`: an entry survives only when the anchor built
// from its slug resolves back to a section starting at exactly the offset the
// scan found. That verification is what makes the produce and consume sides
// agree by construction — the same divergence class
// section-anchor-parity.test.tsx exists to catch, where a locally-derived slug
// (duplicate heading text, a `#` inside a fenced code block, a heading inside
// an HTML comment) points at a DIFFERENT section than the server will resolve.
// A scoped guest link that resolves to the wrong section is an over-exposure
// bug, so this drops anything it cannot prove.

import { listSectionHeadings, resolveSectionAnchor } from "@draftmesh/contracts";

/**
 * What the picker calls a heading with nothing left to show (issue #230).
 *
 * `displayText` is empty for an image-only title and for a heading whose entire
 * line past the `#` is a marker comment. The FIRST such heading in a document
 * slugs to `""` and never reaches the picker at all (see
 * `scanHeadingBoundaries`), but a marker-only heading slugs from the marker
 * bytes, so it is addressable and would otherwise render as a blank `<option>`
 * the user cannot tell apart from any other. Naming it is strictly better than
 * showing the marker JSON, which is what shipped before #230.
 */
export const UNTITLED_HEADING_LABEL = "Untitled section";

function headingLabel(displayText: string): string {
  return displayText.trim() === "" ? UNTITLED_HEADING_LABEL : displayText;
}

export interface DocHeading {
  /** The disambiguated slug — minted by contracts, safe to put on the wire. */
  slug: string;
  /**
   * Display label — contracts' `displayText` (inline markdown stripped AND
   * every HTML comment span removed, issue #230), never its slug text. Never
   * used for resolution.
   *
   * A heading whose whole line past the `#` is a marker comment has an empty
   * `displayText` but a perfectly good slug, so it still reaches the picker;
   * `UNTITLED_HEADING_LABEL` names it rather than rendering a blank `<option>`.
   */
  text: string;
  /** Heading level 1-6, for indenting the picker. */
  level: number;
  /** Source start offset of the heading line. */
  start: number;
}

/**
 * One heading the scan proved is a real section BOUNDARY — contracts resolves
 * a section starting exactly here. `slug` is null when that boundary exists
 * but cannot be named on the wire.
 */
interface HeadingBoundary {
  slug: string | null;
  /** Already display-safe — see `DocHeading.text`. */
  text: string;
  level: number;
  start: number;
  /**
   * Exclusive end of the section contracts resolved for this boundary. Kept so
   * the walk-back below can ask the only question that actually matters —
   * "does this candidate's section contain the offset?" — rather than inferring
   * it from levels alone. Since #161 a section can end at a blockquote or
   * list-item boundary, so a candidate at or before `offset` no longer implies
   * a candidate that CONTAINS `offset`.
   */
  end: number;
}

/**
 * The single scan both exported functions read, so they can never disagree
 * about where a section begins.
 *
 * A candidate is kept only if the anchor built from its slug round-trips to a
 * section starting at exactly this offset — that is what makes the produce and
 * consume sides agree by construction. A candidate that fails the round trip
 * (a `#` inside a fenced block, a heading inside an HTML comment) is dropped
 * ENTIRELY, and correctly so: contracts does not treat it as a boundary
 * either, so the preceding heading's section legitimately extends over it.
 *
 * A candidate that round-trips but whose slug is EMPTY is a different animal
 * and is kept with `slug: null`. github-slugger mints "" for a heading with no
 * slug-able characters — `# ![](cover.png)`, an image-only title — and
 * `tryParseSectionAnchor` rejects a zero-length slug outright
 * (`packages/contracts/src/guest-link.ts`), so it can never go on the wire.
 * It is still a real heading, though, and dropping it outright would let
 * `enclosingHeadingSlug` walk back to a SIBLING heading whose section stops
 * before the user's selection even begins — a scoped link to content they did
 * not choose, which is the exact over-exposure class this module refuses.
 *
 * Only the FIRST such heading is ever slug-less: github-slugger disambiguates
 * the next one to `-1`, which is non-empty and round-trips to itself.
 *
 * Note what stopping there does NOT claim: that the boundary is where the
 * previous section ends. `resolveSectionAnchor` ends a section at the next
 * heading of level <= its own, so an unslug-able heading DEEPER than the one
 * above it sits inside that ancestor's section. `enclosingHeadingSlug` uses
 * exactly that fact to recover a containing section from a deeper unslug-able
 * boundary — see its walk-back — rather than falling straight to the
 * whole-document default.
 *
 * Issue #161: the candidate list now comes from contracts' own
 * `listSectionHeadings` rather than a second ATX-only regex scan here. That is
 * how setext, blockquoted and list-nested headings reach the picker at all —
 * and it removes the standing hazard of two scanners disagreeing about what a
 * heading is. The round trip stays: contracts proposes, contracts verifies.
 */
function scanHeadingBoundaries(source: string): HeadingBoundary[] {
  if (typeof source !== "string" || source === "") return [];

  const boundaries: HeadingBoundary[] = [];
  const seen = new Set<string>();

  for (const heading of listSectionHeadings(source)) {
    // The round-trip: does this slug resolve back to THIS heading?
    const resolved = resolveSectionAnchor(source, {
      kind: "heading",
      slug: heading.slug,
      quote: null,
    });
    if (resolved.status !== "resolved" || resolved.start !== heading.start) continue;
    const addressable = heading.slug !== "" && !seen.has(heading.slug);
    if (addressable) seen.add(heading.slug);
    boundaries.push({
      slug: addressable ? heading.slug : null,
      text: headingLabel(heading.displayText),
      level: heading.level,
      start: heading.start,
      end: resolved.end,
    });
  }

  return boundaries;
}

/**
 * Every heading in `source` that can be addressed by a verified section
 * anchor, in document order. Never throws — an unusable source yields `[]`
 * (the picker then offers whole-document scope only).
 *
 * "Can be addressed" is the whole contract, so a boundary with no usable slug
 * is omitted here — it could never become a link. `enclosingHeadingSlug` still
 * sees it; see `scanHeadingBoundaries` for why that distinction matters.
 */
export function listDocHeadings(source: string): DocHeading[] {
  try {
    const headings: DocHeading[] = [];
    for (const boundary of scanHeadingBoundaries(source)) {
      if (boundary.slug === null) continue;
      headings.push({
        slug: boundary.slug,
        text: boundary.text,
        level: boundary.level,
        start: boundary.start,
      });
    }
    return headings;
  } catch {
    return [];
  }
}

/**
 * The heading whose section encloses `offset` — the LAST boundary whose
 * resolved section actually contains it. Used to seed the section picker from
 * the user's current selection so "Share this section…" opens already scoped to
 * what they had selected.
 *
 * Containment, not "at or before" (issue #161). Before #161 the two were the
 * same thing: every section ran to the next same-or-higher heading, so the last
 * boundary at or before `offset` always contained it. Now a blockquoted or
 * list-nested heading's section stops at its container, so the last boundary
 * before a selection can be one whose section ENDED above that selection —
 * seeding the picker with it would scope a link to a region the user is not
 * even in. Every candidate below is therefore tested against its own resolved
 * range.
 */
export function enclosingHeadingSlug(source: string, offset: number): string | null {
  try {
    // Walks BOUNDARIES, not the addressable list.
    const boundaries = scanHeadingBoundaries(source);
    // Clamp the probe INTO the document before testing containment. A section's
    // `end` is exclusive, so a caret parked at the very end of the buffer
    // (`offset === source.length` — clicking past the last line, or Ctrl-End)
    // is contained by nothing and the picker would silently fall back to
    // whole-document scope. The pre-#161 "last boundary at or before" walk had
    // no such hole; containment must not introduce one. Clamping rather than
    // relaxing the test to `end >= offset` keeps the boundary case honest: at
    // an offset that is exactly one section's end and the next one's start, the
    // NEXT section is the answer, not both.
    const probe = Math.min(offset, Math.max(0, source.length - 1));
    let bestIndex = -1;
    for (let i = 0; i < boundaries.length; i++) {
      const boundary = boundaries[i] as HeadingBoundary;
      if (boundary.start > probe) break;
      if (boundary.end > probe) bestIndex = i;
    }
    if (bestIndex === -1) return null;

    const best = boundaries[bestIndex] as HeadingBoundary;
    if (best.slug !== null) return best.slug;

    // The enclosing heading round-trips but cannot be named on the wire. Its
    // section still sits inside any ancestor of STRICTLY smaller level:
    // `resolveSectionAnchor` ends a section only at the next heading of level
    // <= its own, so a strictly-shallower heading's section spans over this
    // deeper unslug-able one and still contains `offset`. Walk back to the
    // nearest such ancestor and return it.
    //
    // Strictly-smaller is load-bearing. A same-or-deeper-level boundary is a
    // sibling whose own section ends at (or before) this one — its range stops
    // before `offset`, so answering it would scope a link to content the user
    // did not select (the fb0d0317 over-exposure bug). Those are skipped, and
    // run out of strictly-shallower boundaries and the honest answer is the
    // whole-document default (null).
    //
    // The carry-down (lowering the target level when the ancestor is itself
    // unslug-able) is defensive: today at most one boundary is ever slug-less,
    // since github-slugger mints an empty slug only for the FIRST such heading
    // and disambiguates the next to "-1" (which round-trips and is addressable),
    // so a second null ancestor cannot arise. It keeps the walk correct without
    // leaning on that slugger detail.
    //
    // The `end > offset` test is the #161 addition and it subsumes the level
    // rule rather than replacing it: a strictly-shallower ancestor in a
    // DIFFERENT container (an earlier blockquote's `> # Quoted`) passes the
    // level test but its section stopped at that container, so it cannot be the
    // answer. Both tests stand; either failing skips the candidate.
    let carryLevel = best.level;
    for (let i = bestIndex - 1; i >= 0; i--) {
      const boundary = boundaries[i] as HeadingBoundary;
      if (boundary.level >= carryLevel) continue;
      if (boundary.end <= probe) continue;
      if (boundary.slug !== null) return boundary.slug;
      carryLevel = boundary.level;
    }
    return null;
  } catch {
    return null;
  }
}
