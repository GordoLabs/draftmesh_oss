// ---------------------------------------------------------------------------
// The block a comment's anchor sits in, and its hash (#741 D13).
//
// A comment or question records, when it is written and again on every reply,
// the hash of the block of prose its anchor sat in. The read path compares that
// with the block as it stands now: a difference is "the paragraph changed after
// this comment", even though the quote itself survived (Ridgeline 10-20: Dana
// changed "Our paper: 12 months' fees" in the paragraph Elena had anchored
// "Their redline: 3 months." in, and nothing showed).
//
// Two rules, each the existing one:
//   - THE STRIP RULE is the hasher's own (`markerSpans`, which `contentHash`
//     uses), applied to the whole document BEFORE the parse. So a marker-only
//     write — a reply, a resolve, a new comment beside this one — can never
//     move a block hash, exactly as it can never move `contentHash`.
//   - THE BLOCK is the innermost `paragraph`, `heading`, `tableRow` or `code`
//     node from `mdast-util-from-markdown` + GFM over that stripped text (never
//     an approximation of the parser — AGENTS.md, markers). A quote that spans
//     blocks covers every block from the one holding its first character to
//     the one holding its last.
//
// The anchor is resolved by the same exact rule `orphaned` is stamped by
// (`resolveAnchor`, `minSurvivingFraction: 1`, near the marker's own offset),
// so a marker that is not orphaned always has a block to measure, and one that
// is orphaned has none. Pure: bytes in, hash out, no I/O.
//
// Bounded (#1320 review): Markdown documents only — an HTML document's
// "paragraph" would be whatever a Markdown parse makes of HTML, and its marker
// splice is not prose-neutral — and only up to MAX_MEASURED_CHARS of stripped
// text. A cold parse costs ~2.4 ms per KB (measured: 25 ms at 10 KB, 120 ms
// at 50 KB, 300 ms at 128 KB), paid once per prose version per process; above
// the cap the state is unknown and shows nothing, as for an unstamped comment.
//
// That parse is synchronous on the event loop (#1642, #952: dev logged 0.5 to
// 2 s stalls with `fromMarkdown < blockTable` on top, in fresh processes whose
// cache was cold). So it runs only where a stamped comparison is actually
// made and surfaced: `stampContextChanged` builds the index only for an open,
// unorphaned comment or question carrying a `blockHash`, a reader that never
// surfaces `contextChanged` (the semantic sweep) takes the document's text and
// hash without `buildReadResult` (`SweepDoc.contentHash`), and the sweeps that
// do build it yield the loop between documents, so a cold sweep costs one
// document's parse per stall rather than the whole workspace's.
//
// And where it must run, it runs off the loop (#1642 unit 2): the async read
// and write paths `await warmAnchoredBlocks(path, content)` first, which hands
// the parse to a worker thread (block-table-pool.ts) and caches the table, so
// the synchronous `buildReadResult` / `computeAddMarker` that follows finds it.
// The worker runs THIS table's one implementation (block-table-parse.mjs), so
// a hash cannot depend on which thread parsed. Anything the worker cannot take
// falls back to the synchronous parse here, as before, counted
// (`docs.anchored_block.sync_parse`); `anchoredBlockParses()` counts those
// main-thread parses so tests pin that a warmed read performs none.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import type { Annotation, ThreadContextStamp } from "@draftmesh/contracts";
import { docFormatForPath, findCommentRegions, parseMarkers, resolveAnchor } from "@draftmesh/contracts";
import type { CommentRegion } from "@draftmesh/contracts";
import { increment, record } from "@draftmesh/platform/obs/metrics";
import { parseBlockTable } from "./block-table-parse.mjs";
import { blockTableWorkerEnabled, parseBlockTableOffThread } from "./block-table-pool.js";
import { markerSpans, renderedMarkdownPrefix } from "./strip-markers.js";
import type { MarkerSpan } from "./strip-markers.js";

/** Above this many characters of marker-stripped text nothing is measured (see the header). */
export const MAX_MEASURED_CHARS = 128 * 1024;

/** Warms of stripped texts at least this long are timed (`docs.anchored_block.warm_large_ms`). */
const LARGE_WARM_CHARS = 64 * 1024;

/**
 * Whether a document's comments carry a context stamp at all: Markdown only.
 * The write path stamps, the read path compares and the guest list names
 * threads only where this holds.
 */
export function measuresThreadContext(docPath: string): boolean {
  return docFormatForPath(docPath) === "markdown";
}

/**
 * Measured blocks, flattened: `[start, end, depth]` per block in stripped-text
 * offsets. Three ints per block keep a cache entry small and hold no text.
 */
type BlockTable = Int32Array;

/** The anchor-bearing part of an annotation: its quote and its own position. */
export type AnchoredMarker = Pick<Annotation, "anchor" | "spliceByteOffset">;

/**
 * One document's block index, built lazily: the strip and the parse run only
 * when the first marker asks, and once however many markers ask. A read that
 * carries no stamped comment never parses.
 */
export interface AnchoredBlockIndex {
  /** `anchoredBlockHash` for one marker, against this index's content. */
  hashFor(marker: AnchoredMarker): string | null;
}

export function createAnchoredBlockIndex(
  content: string,
  /** The caller's `findCommentRegions(content)`, when it already has it. */
  commentRegions?: readonly CommentRegion[]
): AnchoredBlockIndex {
  let regions: readonly CommentRegion[] | undefined = commentRegions;
  let built: { spans: MarkerSpan[]; stripped: string; blocks: BlockTable | null } | undefined;

  const build = (): { spans: MarkerSpan[]; stripped: string; blocks: BlockTable | null } => {
    if (built !== undefined) return built;
    const { spans, stripped } = stripForMeasure(content);
    built = { spans, stripped, blocks: stripped.length > MAX_MEASURED_CHARS ? null : cachedBlockTable(stripped) };
    return built;
  };

  return {
    hashFor(marker) {
      const quote = marker.anchor;
      if (quote === undefined || quote === "") return null;
      regions ??= findCommentRegions(content);
      const resolved = resolveAnchor(content, quote, regions as CommentRegion[], {
        minSurvivingFraction: 1,
        nearOffset: marker.spliceByteOffset,
      });
      if (resolved.orphaned || resolved.offset === null) return null;
      const rawEnd = resolved.offset;
      const rawStart = rawEnd - quote.length;
      if (rawStart < 0) return null;

      const { spans, stripped, blocks } = build();
      if (blocks === null) return null;
      const first = innermostAt(blocks, toStripped(spans, rawStart));
      const last = innermostAt(blocks, toStripped(spans, rawEnd - 1));
      if (first === -1 || last === -1) return null;
      const from = Math.min(blocks[first * 3]!, blocks[last * 3]!);
      const to = Math.max(blocks[first * 3 + 1]!, blocks[last * 3 + 1]!);
      return `sha256:${createHash("sha256").update(stripped.slice(from, to), "utf8").digest("hex")}`;
    },
  };
}

/**
 * The hash of the marker-stripped text of the block that holds `marker`'s
 * anchor in `content`, or null when there is nothing to measure: no quote, an
 * orphaned quote, a quote outside every measured block (front matter, an HTML
 * block), or a document over MAX_MEASURED_CHARS. Stamped as `blockHash` on a
 * new comment or question and on every reply; compared on read to set
 * `contextChanged`. Callers gate on `measuresThreadContext(path)` first.
 */
export function anchoredBlockHash(content: string, marker: AnchoredMarker): string | null {
  return createAnchoredBlockIndex(content).hashFor(marker);
}

/**
 * Have the block table `buildReadResult` (or, with `forWrite`, a comment add
 * or reply) is about to need for `content` cached, parsing it on the worker
 * thread rather than on the loop (#1642). A no-op when nothing will measure:
 * not Markdown, over MAX_MEASURED_CHARS, already cached, or — for a read — no
 * open comment or question carries a stamped `blockHash`. Never rejects: if
 * the worker cannot answer, the synchronous path parses as it always did.
 */
export async function warmAnchoredBlocks(
  docPath: string,
  content: string,
  opts: { forWrite?: boolean } = {}
): Promise<void> {
  // The worker switch (DRAFTMESH_BLOCK_TABLE_WORKER): off, nothing is looked at.
  if (!blockTableWorkerEnabled()) return;
  if (!measuresThreadContext(docPath)) return;
  if (opts.forWrite !== true && !hasStampedOpenThread(content)) return;
  const { stripped } = stripForMeasure(content);
  if (stripped.length > MAX_MEASURED_CHARS) return;
  const key = strippedKey(stripped);
  if (blockCache.has(key)) return;
  const startedAt = Date.now();
  const table = await parseBlockTableOffThread(key, stripped, renderedMarkdownPrefix(stripped).contentStart);
  if (table !== null && !blockCache.has(key)) remember(key, table);
  // For the dev measurement before the switch goes on: how long a large
  // document's read waited on the warm (worker parse, or the fallback's turn).
  if (stripped.length >= LARGE_WARM_CHARS) record("docs.anchored_block.warm_large_ms", Date.now() - startedAt);
}

/** Whether a read of `content` will compare a stamped block (`stampContextChanged`'s gate, less the orphan check). */
function hasStampedOpenThread(content: string): boolean {
  // The key a stamped payload serializes; a document without it has nothing
  // to compare, and pays no marker parse here.
  if (!content.includes('"blockHash"')) return false;
  return parseMarkers(content).annotations.some(
    (a) =>
      (a.type === "comment" || a.type === "question") &&
      a.status === "open" &&
      typeof (a.payload as ThreadContextStamp | undefined)?.blockHash === "string"
  );
}

/** THE strip rule (`markerSpans`) applied for measuring: the spans and the text without them. */
function stripForMeasure(content: string): { spans: MarkerSpan[]; stripped: string } {
  const spans = markerSpans(content);
  const gaps: string[] = [];
  let cursor = 0;
  for (const s of spans) {
    if (s.start > cursor) gaps.push(content.slice(cursor, s.start));
    cursor = Math.max(cursor, s.end);
  }
  gaps.push(content.slice(cursor));
  return { spans, stripped: gaps.join("") };
}

/** A raw-content index mapped into the stripped text (a removed span collapses to its start). */
function toStripped(spans: readonly MarkerSpan[], raw: number): number {
  let removed = 0;
  for (const s of spans) {
    if (s.start >= raw) break;
    removed += Math.min(s.end, raw) - s.start;
  }
  return raw - removed;
}

/**
 * The block parse, cached by the hash of the stripped text it ran over — the
 * same value `contentHash` reports, so it changes only on a prose edit, and a
 * reply, a resolve or a new comment (all marker-only) reuse it. Budgeted by
 * the bytes of the tables it holds, oldest out first; the tables are block
 * offsets only, never text, so sharing them across workspaces reveals nothing.
 */
const BLOCK_CACHE_BUDGET_BYTES = 8 * 1024 * 1024;
const blockCache = new Map<string, BlockTable>();
let blockCacheBytes = 0;
/** Whole-document block parses this process has run ON THE MAIN THREAD (#1642). */
let blockParses = 0;

/**
 * How many whole-document block parses (`blockTable`) this process has run
 * synchronously on the main thread — the cost #1642 bounds. The worker's
 * parses are not counted here. Tests assert on it instead of timing.
 */
export function anchoredBlockParses(): number {
  return blockParses;
}

/** Empty the block cache, as a fresh process has it. For tests. */
export function resetAnchoredBlockCache(): void {
  blockCache.clear();
  blockCacheBytes = 0;
}

function strippedKey(stripped: string): string {
  return createHash("sha256").update(stripped, "utf8").digest("hex");
}

function cachedBlockTable(stripped: string): BlockTable {
  const key = strippedKey(stripped);
  const hit = blockCache.get(key);
  if (hit !== undefined) {
    blockCache.delete(key);
    blockCache.set(key, hit);
    return hit;
  }
  const table = blockTable(stripped);
  remember(key, table);
  return table;
}

/** Cache `table` under `key`, evicting the oldest tables past the byte budget. */
function remember(key: string, table: BlockTable): void {
  blockCache.set(key, table);
  blockCacheBytes += table.byteLength;
  while (blockCacheBytes > BLOCK_CACHE_BUDGET_BYTES && blockCache.size > 1) {
    const oldest = blockCache.keys().next().value as string;
    blockCacheBytes -= blockCache.get(oldest)!.byteLength;
    blockCache.delete(oldest);
  }
}

/**
 * Every measured block in `text`, in stripped-text offsets, with its nesting
 * depth — synchronously, on this thread. The worker runs the same function.
 * Exported for the worker-vs-sync differential test; callers use the cache.
 */
export function blockTable(text: string): BlockTable {
  blockParses += 1;
  increment("docs.anchored_block.sync_parse");
  return parseBlockTable(text, renderedMarkdownPrefix(text).contentStart);
}

/** The index of the deepest measured block whose `[start, end)` holds `offset`, or -1. */
function innermostAt(blocks: BlockTable, offset: number): number {
  let best = -1;
  for (let i = 0; i * 3 < blocks.length; i += 1) {
    const start = blocks[i * 3]!;
    const end = blocks[i * 3 + 1]!;
    if (start <= offset && offset < end && (best === -1 || blocks[i * 3 + 2]! > blocks[best * 3 + 2]!)) best = i;
  }
  return best;
}
