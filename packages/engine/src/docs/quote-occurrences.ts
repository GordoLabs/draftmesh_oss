// exactQuoteOccurrences, in a module that reaches nothing but the marker
// envelope parser (#1011): the CLI's `doc suggest --from` counts quote
// occurrences, and stale-rebase.ts pulls marker-ops.ts and the markdown
// parser into every CLI verb. stale-rebase.ts re-exports it.

import { findCommentRegions } from "@draftmesh/contracts";
import type { CommentRegion } from "@draftmesh/contracts";

/**
 * Ascending start indices of every occurrence of `quote` in `content` whose
 * start lies outside every HTML-comment region. Advances by one character, so
 * overlapping occurrences count — exactly mirroring resolveAnchor's
 * `allOutsideOccurrences`. An empty quote has no occurrences.
 */
export function exactQuoteOccurrences(content: string, quote: string): number[] {
  if (quote.length === 0) return [];
  const regions = findCommentRegions(content);
  const out: number[] = [];
  let from = 0;
  while (from <= content.length) {
    const idx = content.indexOf(quote, from);
    if (idx === -1) break;
    if (!insideRegion(regions, idx)) out.push(idx);
    from = idx + 1;
  }
  return out;
}

function insideRegion(regions: readonly CommentRegion[], idx: number): boolean {
  for (const r of regions) {
    if (idx >= r.start && idx < r.end) return true;
    if (r.start > idx) break;
  }
  return false;
}
