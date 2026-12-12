// ---------------------------------------------------------------------------
// Pinned sweep reads + the derived per-document cache (issues #514, #506).
//
// The two whole-workspace sweeps that read content — `searchDocs` (text mode,
// ./search.ts) and `sweepMarkers` (./marker-query.ts) — drive a store's own
// `read()` once per document. Each of those reads resolves HEAD again (the fs
// host: two `gitHead` calls, each a packed-refs read plus up to four ref
// paths; the cloud host: a live `backend.head`) and then runs
// `buildReadResult` — marker parse, anchor resolution, a sha256 — before the
// sweep even looks at the text. The ⌘K palette fires a text query 200 ms after
// every typing pause and the shell's inbox sweeps markers per workspace, so an
// unchanged workspace was re-parsed from scratch on every keystroke pause.
//
// Two seams fix that without widening what a sweep can see:
//
//   1. `SweepReadSeam` — a host's way to resolve HEAD ONCE per sweep and hand
//      back each document's raw text at that pinned state, plus a content
//      address (the git blob oid) and a LAZY `read()` that builds exactly the
//      `ReadResult` the store's `read` would have answered. Resolving once is
//      also the stronger consistency: every document comes from one state.
//
//   2. `derivedFor` — a process-scope, byte-capped cache of what a sweep
//      derives from one document's text (search: the marker-masked, lowercased
//      haystack; markers: the parsed annotations), keyed by (scope, path,
//      content address). A document whose bytes did not change is never
//      re-parsed; a changed one misses on its new address and is re-derived.
//      Nothing is ever invalidated: an address names immutable bytes, so an
//      entry can be evicted but never stale. A rebuild is just misses.
//
// SCOPING — why the seam is keyed to the store's own `read` by IDENTITY. The
// scoping decorators build stores by spreading `...store` (see ./search.ts's
// header), so any optional member rides a spread un-scoped. A seam that read
// documents behind the decorator's back would be the fail-OPEN hazard that
// header warns about: `scopeStoreToSection` overrides `read` to project one
// section of one document, and inherits everything else. So a sweep uses the
// seam ONLY when `source.sweepReads.readsAs === source.read` — the seam vouches
// for exactly one `read` function, and a decorator that replaces `read`
// (section scope, path pin, a view wrapper) silently drops back to the
// per-document `read` path, which is today's behavior. The same identity rule
// gates the pinned LISTING against `listAll`, so a decorator that narrowed
// enumeration could never be widened by it either.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { increment } from "@draftmesh/platform/obs/metrics";
import type { DocResult, ReadResult, SweepListItem } from "./doc-store.js";

/** One document as a pinned sweep reader sees it. */
export interface SweepDoc {
  /**
   * The content address `derivedFor` keys on — the stored blob's git oid, or a
   * hash of the text where the host has no oid. Absent → nothing derived from
   * this document is cached (the per-document `read` fallback leaves it unset,
   * so that path behaves exactly as it always did).
   */
  key?: string;
  /**
   * The document's text when `read()` would answer an `encoding: "text"`
   * result — the SAME string as that result's `content` — else null.
   */
  text: string | null;
  /**
   * The full `ReadResult` the store's `read(path)` answers at the pinned
   * state. Lazy: this is the marker parse the cache exists to skip.
   */
  read(): ReadResult;
  /**
   * The `contentHash` `read()` would carry, for a text document, WITHOUT the
   * rest of `read()` (#1642: its marker stamping can run a whole-document
   * block parse). Offered only by a host that vouches the two are equal for
   * these exact bytes; a reader that needs only text and hash prefers it.
   */
  contentHash?(): string;
}

/** A sweep's reader over ONE resolved HEAD. */
export interface PinnedSweepReader {
  /** The `derivedFor` namespace — one per workspace per host. */
  readonly scope: string;
  /**
   * The workspace version every document of this reader comes from (the one
   * HEAD it resolved), the `versionId` each `read()` carries. Optional: a
   * host that cannot name it leaves it out, and a sweep that wants a version
   * then names only a HEAD its caller read before enumerating.
   */
  readonly versionId?: string;
  /**
   * The document at the pinned state. Errors are exactly the ones the store's
   * `read(path)` would answer (not_found, payload_too_large, …), so the sweeps
   * skip exactly the documents they skipped before.
   */
  load(path: string): Promise<DocResult<SweepDoc>>;
  /**
   * The enumeration at the SAME pinned state, where the host can offer it.
   * Used only when the source's `listAll` is the one the seam vouches for
   * (`SweepReadSeam.listsAs`).
   */
  listAll?(): Promise<DocResult<SweepListItem[]>>;
}

/** A host's pinned-read seam. See the header for the identity rule. */
export interface SweepReadSeam {
  /** The ONE `read` this seam is equivalent to. */
  readonly readsAs: (path: string) => Promise<DocResult<ReadResult>>;
  /** The ONE `listAll` the reader's own `listAll` is equivalent to, if any. */
  readonly listsAs?: () => Promise<DocResult<SweepListItem[]>>;
  /**
   * Resolve HEAD once. `null` means "no pinned state to offer" (e.g. the
   * resolve failed) — the sweep then reads per document exactly as before, so
   * a failure surfaces the way it always did.
   */
  open(): Promise<PinnedSweepReader | null>;
}

/** What a sweep needs from its source to read documents. */
export interface SweepReadSource {
  read(path: string): Promise<DocResult<ReadResult>>;
  listAll?(): Promise<DocResult<SweepListItem[]>>;
  sweepReads?: SweepReadSeam;
}

/** A sweep's reader, and whether its enumeration is pinned too. */
export interface OpenedSweep {
  reader: PinnedSweepReader;
  /** Present only when the seam vouches for the source's own `listAll`. */
  listAll?: () => Promise<DocResult<SweepListItem[]>>;
}

/**
 * The reader a sweep should use: the host's pinned one when the seam vouches
 * for this source's `read`, else a per-document adapter over `source.read`.
 */
export async function openSweepReads(source: SweepReadSource): Promise<OpenedSweep> {
  const seam = source.sweepReads;
  if (seam !== undefined && seam.readsAs === source.read) {
    const pinned = await seam.open();
    if (pinned !== null) {
      increment("docs.sweep.pinned");
      const pinnedList = pinned.listAll;
      return {
        reader: pinned,
        ...(pinnedList !== undefined && seam.listsAs !== undefined && seam.listsAs === source.listAll
          ? { listAll: () => pinnedList.call(pinned) }
          : {}),
      };
    }
  }
  return { reader: perDocumentReader(source) };
}

/** Today's path: one `read()` per document, nothing cached. */
function perDocumentReader(source: SweepReadSource): PinnedSweepReader {
  return {
    scope: "",
    async load(path) {
      const read = await source.read(path);
      if (!read.ok) return read;
      const value = read.value;
      return {
        ok: true,
        value: { text: value.encoding === "text" ? value.content : null, read: () => value },
      };
    },
  };
}

/**
 * A content address for text a host has no blob oid for. Prefixed so it can
 * never be mistaken for (or collide with) a stored blob oid in the same scope.
 */
export function textContentKey(text: string): string {
  return `t:${createHash("sha1").update(text, "utf8").digest("hex")}`;
}

/** The git blob oid of `bytes` — the fs host's content address. */
export function gitBlobKey(bytes: Uint8Array): string {
  return `b:${createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex")}`;
}

/**
 * How long a content sweep runs between yields to the event loop (#1642) —
 * the budget the semantic and map sweeps already keep.
 */
export const SWEEP_YIELD_BUDGET_MS = 15;

/**
 * A sweep's loop guard (#1642). A pinned reader's `load` resolves from memory,
 * so a sweep that awaits it never leaves the microtask queue: a cold marker
 * sweep (the inbox) ran every document's `buildReadResult` — each a possible
 * whole-document block parse — in ONE macrotask, a stall the size of the
 * workspace. Awaited once per document, this lets timers and sockets in
 * whenever the sweep has held the loop for `budgetMs`, so a stall is bounded
 * by one document's work. `Date.now`, like the semantic sweep's guard: a test
 * on fake timers freezes it and the sweep never waits on a faked immediate.
 */
export function sweepYielder(budgetMs: number = SWEEP_YIELD_BUDGET_MS): () => Promise<void> {
  let lastYield = Date.now();
  return async () => {
    if (Date.now() - lastYield < budgetMs) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    lastYield = Date.now();
  };
}

/** Thrown-free marker for a sweep its caller abandoned (the request closed). */
export const SWEEP_ABORTED_DETAIL = "sweep aborted: the request closed";

/** The DocResult an aborted sweep answers — never serialized by a route. */
export function sweepAborted<T>(): DocResult<T> {
  increment("docs.sweep.aborted");
  return { ok: false, error: { code: "server_error", detail: SWEEP_ABORTED_DETAIL } };
}

// ---------------------------------------------------------------------------
// The derived cache
// ---------------------------------------------------------------------------

/**
 * Budgets. The haystack is the dominant entry — UTF-16, so ~2× the text's
 * length — so a scope's cap is roughly "the prose of a 16 MB workspace". A
 * workspace bigger than that thrashes its own entries, never another's: each
 * scope is capped separately, and the process total evicts whole
 * least-recently-swept scopes' oldest entries first.
 */
const DEFAULT_MAX_BYTES_PER_SCOPE = 32 * 1024 * 1024;
const DEFAULT_MAX_BYTES_TOTAL = 128 * 1024 * 1024;

interface Entry {
  key: string;
  value: unknown;
  bytes: number;
}

interface ScopeEntries {
  /** `${kind}\0${path}` → the ONE entry held for it (the newest address). */
  entries: Map<string, Entry>;
  bytes: number;
}

let maxBytesPerScope = DEFAULT_MAX_BYTES_PER_SCOPE;
let maxBytesTotal = DEFAULT_MAX_BYTES_TOTAL;
/** Insertion-ordered by last use, so the first scope is the coldest. */
const scopes = new Map<string, ScopeEntries>();
let totalBytes = 0;
let hits = 0;
let misses = 0;

/**
 * The value `derive` computes from this document's text, cached under
 * (kind, scope, path, key). Without a key (the per-document fallback, or an
 * empty scope) `derive` simply runs — caching is an optimization the caller
 * opted into by supplying an address.
 *
 * ONE entry per (kind, scope, path): a new address REPLACES the old one, so an
 * edited document cannot accumulate dead versions. `bytes` is the caller's
 * estimate of the entry's retained size; an entry over the scope cap is
 * computed and returned but never stored.
 *
 * Callers must treat the returned value as IMMUTABLE — it is shared with every
 * later sweep that hits.
 */
export function derivedFor<T>(
  kind: string,
  scope: string,
  path: string,
  key: string | undefined,
  derive: () => { value: T; bytes: number }
): T {
  if (key === undefined || scope === "") return derive().value;
  const slot = `${kind}\0${path}`;
  const held = scopes.get(scope);
  const entry = held?.entries.get(slot);
  if (held !== undefined && entry !== undefined && entry.key === key) {
    // Refresh recency at both levels.
    held.entries.delete(slot);
    held.entries.set(slot, entry);
    scopes.delete(scope);
    scopes.set(scope, held);
    hits += 1;
    return entry.value as T;
  }
  misses += 1;
  const derived = derive();
  const bytes = derived.bytes + slot.length * 2 + key.length * 2;
  if (bytes > maxBytesPerScope) return derived.value;

  const target = held ?? { entries: new Map<string, Entry>(), bytes: 0 };
  if (entry !== undefined) {
    target.entries.delete(slot);
    target.bytes -= entry.bytes;
    totalBytes -= entry.bytes;
  }
  target.entries.set(slot, { key, value: derived.value, bytes });
  target.bytes += bytes;
  totalBytes += bytes;
  scopes.delete(scope);
  scopes.set(scope, target);

  // Per-scope cap: this scope's own oldest entries go first.
  evictWithin(target, () => target.bytes > maxBytesPerScope);
  // Process cap: the coldest scopes' oldest entries.
  for (const [name, other] of scopes) {
    if (totalBytes <= maxBytesTotal) break;
    evictWithin(other, () => totalBytes > maxBytesTotal);
    if (other.entries.size === 0) scopes.delete(name);
  }
  return derived.value;
}

function evictWithin(held: ScopeEntries, over: () => boolean): void {
  for (const [slot, entry] of held.entries) {
    if (!over()) break;
    held.entries.delete(slot);
    held.bytes -= entry.bytes;
    totalBytes -= entry.bytes;
  }
}

/** Counters for tests and the health sample: derive calls are `misses`. */
export function derivedDocCacheStats(): { hits: number; misses: number; bytes: number; scopes: number } {
  return { hits, misses, bytes: totalBytes, scopes: scopes.size };
}

/** Test-only: drop everything and restore (or override) the budgets. */
export function resetDerivedDocCache(budgets?: { maxBytesPerScope?: number; maxBytesTotal?: number }): void {
  scopes.clear();
  totalBytes = 0;
  hits = 0;
  misses = 0;
  maxBytesPerScope = budgets?.maxBytesPerScope ?? DEFAULT_MAX_BYTES_PER_SCOPE;
  maxBytesTotal = budgets?.maxBytesTotal ?? DEFAULT_MAX_BYTES_TOTAL;
}
