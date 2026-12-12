// ---------------------------------------------------------------------------
// The parse marker placement reads, off the event loop (#1642).
//
// Adding a marker to a Markdown document asks `listMarkerPlacement`
// (list-marker-placement.ts, #738) whether the anchor sits in a list item, and
// that is a whole-document `fromMarkdown` parse: ~0.3 s for 120 KB on a laptop
// core, synchronous, on every add. The async write paths warm it here first
// (`warmPlacementOutline`), on the block-table worker, and `computeAddMarker`
// then hands the cached outline to `listMarkerPlacement` instead of parsing.
//
// The outline is the SAME parse pruned to what placement reads: the flow
// containers (root, blockquote, list, listItem, footnoteDefinition) and their
// direct children, as flat int32 records (block-table-parse.mjs
// `parseRenderedOutline`). No text, and no inline nodes: 16 bytes per block,
// transferred, and decoded here into the small tree `listMarkerPlacement`
// walks only when an add asks for it.
//
// Is a cache needed at all? The warm and the transform that reads it run in
// the same request, back to back, so what is needed is a hand-off keyed by the
// exact content. It is kept as a cache only so two concurrent adds on one
// document share it; it is bounded by BYTES (OUTLINE_CACHE_BUDGET_BYTES), so
// what it retains is small whatever documents pass through. A miss (an
// unwarmed caller, a document over the worker's size cap, a worker that could
// not answer) parses synchronously exactly as before.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import type { Root } from "mdast";
import { docFormatForPath, supportsMarkers } from "@draftmesh/contracts";
import { decodeRenderedOutline } from "./block-table-parse.mjs";
import { blockTableWorkerEnabled, parseRenderedOutlineOffThread, type FlatOutline } from "./block-table-pool.js";
import { inItemMarkersEnabled, listMarkerPlacement } from "./list-marker-placement.js";
import { renderedMarkdownPrefix } from "./strip-markers.js";

export interface PlacementOutline {
  root: Root;
  shift: number;
}

/**
 * What the cache may hold, in encoded outline bytes. An outline is 16 bytes
 * per block: ~0.8 KB per KB of ordinary prose, up to ~6 KB per KB for a
 * document that is nothing but nested one-word list items — so this holds a
 * few dozen ordinary 128 KB documents, or two of the worst shape.
 */
export const OUTLINE_CACHE_BUDGET_BYTES = 2 * 1024 * 1024;

interface Cached {
  flat: FlatOutline;
  shift: number;
  bytes: number;
}

const outlines = new Map<string, Cached>();
let outlineBytes = 0;
const counts = { hits: 0, misses: 0 };

const keyOf = (content: string): string => createHash("sha256").update(content, "utf8").digest("hex");

/** An outline's retained size: its int32 records plus its type names. */
export function flatOutlineBytes(flat: FlatOutline): number {
  return flat.nodes.byteLength + flat.types.reduce((n, t) => n + t.length * 2, 0);
}

/** Parse `text`'s outline on the worker and cache it; false when the worker could not. */
async function warmText(text: string): Promise<boolean> {
  const key = keyOf(text);
  if (outlines.has(key)) return true;
  const shift = renderedMarkdownPrefix(text).contentStart;
  const flat = await parseRenderedOutlineOffThread(key, text, shift);
  if (flat === null) return false;
  if (outlines.has(key)) return true;
  const bytes = flatOutlineBytes(flat);
  if (bytes > OUTLINE_CACHE_BUDGET_BYTES) return false;
  outlines.set(key, { flat, shift, bytes });
  outlineBytes += bytes;
  while (outlineBytes > OUTLINE_CACHE_BUDGET_BYTES) {
    const oldest = outlines.keys().next().value as string;
    outlineBytes -= outlines.get(oldest)!.bytes;
    outlines.delete(oldest);
  }
  return true;
}

function decoded(text: string): PlacementOutline | undefined {
  const hit = outlines.get(keyOf(text));
  return hit === undefined ? undefined : { root: decodeRenderedOutline(hit.flat.nodes, hit.flat.types), shift: hit.shift };
}

/** Thrown by the dry run below for a text placement wants parsed. */
class NeedOutline {
  constructor(readonly text: string) {}
}

/**
 * Have every parse a marker add on `content` will ask placement for done on
 * the worker and cached: the document's outline and — given `query`
 * (marker-ops.ts `listPlacementQuery`) — the trial document with the probe
 * placed, which placement parses when the anchor sits in a list item. The
 * trial text depends on the first parse, so placement is DRY-RUN against the
 * cache: each text it asks for that is not there is fetched from the worker
 * and the run repeated. A no-op for a format placed without it (HTML,
 * markerless); never rejects. What the worker cannot answer is parsed
 * synchronously by the add, exactly as before.
 */
export async function warmPlacementOutline(
  docPath: string,
  content: string,
  query?: { end: number; quote: string } | null
): Promise<void> {
  // The worker switch (DRAFTMESH_BLOCK_TABLE_WORKER): off, nothing is looked at.
  if (!blockTableWorkerEnabled()) return;
  const format = docFormatForPath(docPath);
  if (format === "html" || !supportsMarkers(format) || !inItemMarkersEnabled()) return;
  if (!(await warmText(content)) || query === undefined || query === null) return;
  // The document and the trial: two texts, so at most two rounds.
  for (let round = 0; round < 2; round += 1) {
    let needed: string;
    try {
      listMarkerPlacement(content, query.end, query.quote, (text) => {
        const hit = decoded(text);
        if (hit === undefined) throw new NeedOutline(text);
        return hit;
      });
      return;
    } catch (err) {
      if (!(err instanceof NeedOutline)) return;
      needed = err.text;
    }
    if (!(await warmText(needed))) return;
  }
}

/** The warmed outline of exactly `text`, decoded, or undefined (the caller parses). */
export function placementOutlineFor(text: string): PlacementOutline | undefined {
  // Switch off: nothing was warmed, so not even a hash — placement parses inline.
  if (!blockTableWorkerEnabled()) return undefined;
  const hit = decoded(text);
  if (hit === undefined) counts.misses += 1;
  else counts.hits += 1;
  return hit;
}

/** Lookups that found a warmed outline, and those that left the caller to parse. */
export function placementOutlineStats(): { hits: number; misses: number; cachedBytes: number; cached: number } {
  return { ...counts, cachedBytes: outlineBytes, cached: outlines.size };
}

/** Empty the cache, as a fresh process has it. For tests. */
export function resetPlacementOutlines(): void {
  outlines.clear();
  outlineBytes = 0;
}
