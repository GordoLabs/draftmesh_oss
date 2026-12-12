// ---------------------------------------------------------------------------
// Semantic (embedding) search core — SEARCH-001 Phase C.
//
// ARCHITECTURE: embedding COMPUTATION is the only pluggable part. Chunking,
// the index, ranking and freshness all run in-process, on whichever host is
// composing the daemon (loopback or cloud). That split is deliberate:
//   - `Embedder` is a seam because "which model, running where" is a host
//     decision (a bundled local model, a remote API, a stub in tests).
//   - Everything else is host-neutral pure logic, so both hosts rank
//     identically and a future vector store swaps in behind ONE interface
//     (`EmbeddingIndexStore`) rather than forking the ranker.
//
// GRANT SCOPING IS INHERITED, NOT REIMPLEMENTED. The refresh drives the
// caller's own `SearchSweepSource` (a DocStore, already wrapped by the grant
// projection / path pin decorators), exactly as `searchDocs`' text sweep does.
// A doc-scoped (pinned) store refuses `list()`, so semantic search over such a
// grant fails CLOSED with zero new authz code — see ./search.ts's header for
// why nothing may be added to the DocStore interface instead. That inherited
// scoping is also what the per-workspace sweep coalescer in
// `createSemanticSearcher` rests on; its note spells out the assumption.
//
// FRESHNESS IS LAZY, at query time, by content hash:
//   - Every sweep lists the workspace, reads every doc, and CHUNKS every doc.
//     Chunking is pure string work; EMBEDDING is the expensive part, and that
//     is what the hash lets us skip.
//   - A stored VECTOR is reused when the chunk TEXT it was computed from comes
//     back identical (per-chunk hash), and it is then paired with that chunk's
//     FRESH offset. Offsets and snippets therefore always come from this
//     sweep's chunking, never from the stored index. That distinction is
//     load-bearing: `ReadResult.contentHash` is the markers-STRIPPED hash, so
//     adding a comment leaves it unchanged (correctly costing no embedding)
//     while shifting every later offset in the full-content coordinates the
//     palette reveals against. Trusting a stored offset would silently reveal
//     the wrong place.
//   - Docs that vanished are pruned; a `modelId` change discards everything.
//   - A build that is actually EMBEDDING checkpoints its partial index
//     periodically (merged over the prior entries, so nothing is pruned
//     mid-sweep), because a slow host's cold build outlives a deploy: a
//     SIGTERM'd build resumes from the checkpoint via per-chunk hash reuse
//     instead of re-embedding the workspace from zero.
//   - STALE-WHILE-REVALIDATE (createSemanticSearcher): a workspace with a
//     compatible stored index answers from it immediately — fresh snippets
//     and offsets re-read for the hit docs only — while the sweep above runs
//     BEHIND the response.
//   - NO QUERY EVER WAITS FOR A BUILD. A workspace with no index answers
//     `{ hits: [], indexing: true }` in milliseconds and builds behind that
//     response too. Waiting cost minutes on a real workspace and blew through
//     the web's 60s budget, so the first query reported the feature as broken
//     on exactly the workspaces it is most useful for.
//
// Pre-launch posture: brute-force cosine over every chunk, no ANN, no
// pre-filter. Same bet the text sweep makes, revisited at launch planning.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { formatDescriptorForPath, type SearchHit } from "@draftmesh/contracts";
import { increment, incrementBy, record as recordObservation } from "@draftmesh/platform/obs/metrics";
import { enumerateAllDocs } from "./doc-store.js";
import type { BinaryReadResult, DocResult, TextReadResult } from "./doc-store.js";
import { openSweepReads } from "./sweep-reads.js";
import {
  hasExtractor,
  isPointerFormat,
  runExtraction,
  type DocTextExtraction,
} from "./extract.js";
import {
  buildSnippet,
  maskMarkers,
  type SearchSweepSource,
  type SemanticSearcher,
  type SemanticSweepStatus,
} from "./search.js";

// ---------------------------------------------------------------------------
// Seams
// ---------------------------------------------------------------------------

/**
 * The one pluggable piece: turning text into vectors.
 *
 * `modelId` identifies the embedding space, not merely the vendor — any change
 * that would make old vectors incomparable to new ones (different model,
 * different dimensionality, different pooling) MUST change it, because a
 * stored index whose modelId still matches is trusted verbatim.
 *
 * `embed` is batched (one call per document's chunks) and never called with an
 * empty array. Implementations may throw; a throw is contained and reported as
 * `feature_unavailable` (see `refreshIndex`).
 */
export interface Embedder {
  readonly modelId: string;
  /** Optional lazy-model readiness. Absent embedders retain the legacy await behavior. */
  state?(): "idle" | "loading" | "ready";
  /**
   * Truthful reason an idle/loading model is not ready yet. A host that can
   * distinguish cached weights from a fetch reports that distinction here;
   * absent embedders retain the legacy `model_downloading` answer.
   */
  startupReason?(): Promise<"model_loading" | "model_downloading">;
  /**
   * Cheap host capability probe for a lazy model. It is consulted before an
   * idle/loading embedder is reported as starting, and on every query so a
   * runtime installed while the host is running is discovered without a
   * restart. Absent embedders retain the legacy loading behavior.
   */
  availability?(): Promise<
    | { available: true }
    | { available: false; detail: string; retryable?: boolean }
  >;
  /**
   * `opts` is optional and advisory (issue #515): an embedder that ignores it
   * behaves exactly as before. `priority` lets a host serve query vectors ahead
   * of index batches; `ifReady` asks it to refuse — by throwing
   * `EmbedderNotReadyError` — rather than load a model that is not loaded.
   */
  embed(texts: string[], opts?: EmbedOptions): Promise<Float32Array[]>;
}

/** Per-call hints for `Embedder.embed` (issue #515). */
export interface EmbedOptions {
  /**
   * `interactive` is a query vector a person is waiting on; `background` is an
   * index batch (a sweep or a save-time path job). A host with a shared model
   * serves interactive calls first. Absent means interactive.
   */
  priority?: "interactive" | "background";
  /**
   * Only embed if the model is ALREADY loaded. A host that would otherwise
   * spawn or load a model throws `EmbedderNotReadyError` instead. Save-time
   * path jobs pass it: ADR-017 §4 says the model loads only on a semantic
   * query, so a save must never be what loads it.
   */
  ifReady?: boolean;
}

/**
 * Thrown by an embedder honoring `EmbedOptions.ifReady` when its model is not
 * loaded. `refreshPaths` turns it into `model_not_ready` and writes nothing.
 */
export class EmbedderNotReadyError extends Error {
  constructor(message = "embedding model is not loaded") {
    super(message);
    this.name = "EmbedderNotReadyError";
  }
}

/** One chunk's persisted vector plus its offset in ReadResult.content coordinates. */
export interface StoredChunk {
  start: number;
  /**
   * Hash of the exact chunk TEXT this vector was computed from — the identity
   * a reuse decision is made on. `start` cannot serve that role: a
   * marker-only edit moves offsets without changing a word of prose, so
   * matching on offset would re-embed a document that says exactly what it
   * said before. Matching on text also makes reuse per-CHUNK, so editing one
   * paragraph of a long document re-embeds one chunk rather than the document.
   */
  textHash: string;
  /** `number[]` after a JSON round-trip, `Float32Array` in memory — both rank identically. */
  vector: Float32Array | number[];
}

export interface StoredDoc {
  /**
   * A hash that MOVES whenever the indexed text moves — a fast path only: when
   * it still matches AND the chunk shape is unchanged, the whole entry is
   * reused without hashing a single chunk. It is NOT sufficient on its own,
   * because it is markers-STRIPPED (see the header).
   *
   * Normally the doc's own `ReadResult.contentHash`. For a POINTER format
   * (issue #147) it is `extracted:<sha256 of the extracted text>` instead: a
   * `.gdoc`'s stored bytes never change when the Google Doc it names is
   * edited, so keying the fast path on them would reuse vectors from a stale
   * snapshot. The prefix keeps the two kinds of hash from ever colliding.
   */
  contentHash: string;
  chunks: StoredChunk[];
}

/**
 * The persisted index for ONE workspace. Deliberately plain data (no methods,
 * no class) so a store can JSON it to disk, put it in SQLite, or keep it in a
 * Map without the engine caring.
 */
export interface StoredIndex {
  modelId: string;
  docs: Record<string, StoredDoc>;
}

/**
 * Where the index lives between queries. Multi-workspace by construction —
 * hence `workspaceId` on both calls — so a host composes ONE store for all
 * workspaces and may cache in memory behind it.
 *
 * Both calls are best-effort from the engine's point of view: a `load` that
 * throws is treated as a cold start (rebuild), and a `save` that throws is
 * swallowed (the next query re-embeds). Neither may fail a search that
 * otherwise has results.
 */
export interface EmbeddingIndexStore {
  load(workspaceId: string): Promise<StoredIndex | null>;
  save(workspaceId: string, index: StoredIndex): Promise<void>;
  /**
   * INCREMENTAL write (issue #505) — optional, and a performance seam only.
   *
   * `index` is the whole index as it now stands, exactly what `save` would be
   * handed; `changes` says which part of it differs from what this store
   * already holds, so a row store can write those rows and nothing else. The
   * engine calls it ONLY when the store is known to hold its previous write (or
   * the index it loaded) verbatim — never after a failed write, a cold load or
   * a model change, which all go through `save`. A store without it gets
   * `save` every time, which is the pre-#505 behavior (see `writeIndex`).
   */
  saveChanges?(workspaceId: string, index: StoredIndex, changes: IndexChanges): Promise<void>;
}

/** What an incremental write carries beyond the index itself (issue #505). */
export interface IndexChanges {
  /**
   * Paths whose entry is new or differs from the stored one. The store must
   * replace each one WHOLESALE — chunks the new entry lacks are gone.
   */
  upserted: readonly string[];
  /**
   * Paths to delete: on a complete (pruning) sweep, or paths whose absence a
   * read proved (`refreshPaths`, issue #515 — a named doc that answered
   * `not_found` or `payload_too_large`). Either way the store deletes exactly
   * these, whatever `complete` says.
   */
  removed: readonly string[];
  /**
   * True when `index.docs` is the COMPLETE set of the workspace's entries —
   * the finished sweep listed and read everything — so any stored path absent
   * from it may be deleted too. False for a checkpoint or a budget-exhausted
   * sweep, where "absent" means "not reached yet" and must be kept.
   */
  complete: boolean;
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

/** One embeddable unit of a document. */
export interface Chunk {
  /**
   * Offset of the chunk's first character in `ReadResult.content` — the SAME
   * coordinates text mode's `offset` uses, and therefore the ones the web
   * app's reveal logic already understands. Points at real text: leading
   * whitespace (including a masked marker span at the chunk head) is trimmed
   * and `start` advanced past it.
   */
  start: number;
  /** Marker-masked, whitespace-trimmed chunk text — what gets embedded. */
  text: string;
}

/** Upper bound on a chunk's characters. ~1000 chars ≈ 250 tokens — comfortably
 * inside every embedding model's window while still being a coherent passage. */
export const MAX_CHUNK_CHARS = 1000;

/** A markdown ATX heading line: 1–6 '#' then whitespace or end-of-line. */
const HEADING_LINE = /^#{1,6}(?:\s|$)/u;

/**
 * Split a document into embeddable chunks.
 *
 * Boundaries are markdown headings first (a section is the unit a human would
 * call "a topic"), then a size cap: a section longer than `maxChars` is
 * sub-split at the last newline — failing that, the last space — before the
 * cap, so a chunk rarely ends mid-sentence and never mid-word unless the text
 * contains no whitespace at all.
 *
 * MARKER SPANS ARE MASKED OUT before chunking, exactly the way `findTextMatches`
 * masks them and for the same reason: an inline `<!-- @draftmesh{…} -->` span
 * carries comment bodies, replies and author names, which are DraftMesh's
 * bookkeeping rather than the document's prose. Embedding them would let a
 * comment thread pull a document into results the prose does not support.
 * The mask is length-PRESERVING (spaces, character for character), which is
 * what keeps every `start` a true index into the original content.
 *
 * KNOWN IMPRECISION: a `#` line inside a fenced code block reads as a heading
 * and starts a chunk. Harmless — chunks stay content-true and the ranking is
 * unaffected — and not worth a fence parser pre-launch.
 *
 * Pure: no I/O, no state. A whitespace-only (or empty) document yields [].
 */
export function chunkDoc(content: string, maxChars: number = MAX_CHUNK_CHARS): Chunk[] {
  const masked = maskMarkers(content);
  const chunks: Chunk[] = [];

  const emit = (start: number, end: number): void => {
    const raw = masked.slice(start, end);
    const text = raw.trim();
    if (text === "") return;
    const lead = raw.length - raw.trimStart().length;
    chunks.push({ start: start + lead, text });
  };

  // Pass 1: heading-delimited sections.
  const sections: { start: number; end: number }[] = [];
  let sectionStart = 0;
  let at = 0;
  while (at < masked.length) {
    const nl = masked.indexOf("\n", at);
    const lineEnd = nl === -1 ? masked.length : nl;
    if (at > sectionStart && HEADING_LINE.test(masked.slice(at, lineEnd))) {
      sections.push({ start: sectionStart, end: at });
      sectionStart = at;
    }
    if (nl === -1) break;
    at = nl + 1;
  }
  sections.push({ start: sectionStart, end: masked.length });

  // Pass 2: size cap within each section.
  for (const section of sections) {
    let start = section.start;
    while (start < section.end) {
      let end = Math.min(section.end, start + maxChars);
      if (end < section.end) {
        const nl = masked.lastIndexOf("\n", end - 1);
        if (nl > start) {
          end = nl + 1;
        } else {
          const space = masked.lastIndexOf(" ", end - 1);
          if (space > start) end = space + 1;
        }
      }
      emit(start, end);
      start = end;
    }
  }

  return chunks;
}

// ---------------------------------------------------------------------------
// Similarity
// ---------------------------------------------------------------------------

/**
 * Cosine similarity in [-1, 1]. Returns 0 — "no signal", never NaN — for an
 * empty vector, a dimension mismatch, or a zero vector, so one malformed
 * entry can never poison a whole ranking.
 */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// ---------------------------------------------------------------------------
// Freshness
// ---------------------------------------------------------------------------

/** Same page size the marker and text sweeps use — the list call is the cheap half. */
const LIST_PAGE_SIZE = 500;

/**
 * How long the sweep may run between yields to the event loop. The per-doc
 * work (read from cache, chunk, hash) is all CPU: when every read resolves
 * from memory the loop is microtask-only, and a microtask-only sweep starves
 * timers and sockets for its whole duration — on the daemon that reads as
 * "Can't reach DraftMesh" in a palette that only asked a text query. 15ms
 * keeps the loop's other work interactive at a per-doc cost of one clock read.
 */
const SWEEP_YIELD_BUDGET_MS = 15;

/**
 * Checkpoint cadence for a build that is actually EMBEDDING. A cold build of a
 * few hundred docs runs for many minutes on a slow host, and a deploy SIGTERM
 * used to throw the whole sweep away (the only save was at the end) — so a day
 * of deploys kept the feature in "indexing" forever. Both triggers fire only
 * when new embedding work exists to protect: a warm sweep never checkpoints.
 * The doc trigger bounds work-at-risk; the time trigger covers a host so slow
 * that even N docs is many minutes.
 */
const CHECKPOINT_EVERY_EMBEDDED_DOCS = 10;
const CHECKPOINT_INTERVAL_MS = 60_000;

/**
 * The sweep's WALL-CLOCK BUDGET — the circuit breaker (#85).
 *
 * A sweep is the only unbounded background job this process runs, and it is
 * CPU-bound by construction: read, chunk and hash every document, embed what is
 * new. It yields every 15ms so it never wedges the loop, but yielding is not
 * bounding — a sweep that keeps finding work keeps burning the core it shares
 * with the event loop, and on a 1 vCPU host that is indistinguishable from a
 * runaway loop until someone attaches a profiler. #85 is what that looks like:
 * 40 minutes of a pegged vCPU with no way to tell "working" from "spinning".
 *
 * So a sweep gets ten minutes and then stops, deliberately, and says so.
 *
 * STOPPING IS NOT LOSING, which is what makes the budget safe to set: the
 * partial sweep is persisted MERGED OVER the prior index and WITHOUT pruning
 * (an unswept path means "not reached", never "deleted"), so every document
 * embedded inside the budget is kept and the next sweep resumes from it. A
 * workspace too large for one budget therefore converges across sweeps instead
 * of restarting forever — the same property checkpointing already gives a
 * SIGTERM'd build.
 */
const SWEEP_BUDGET_MS = 10 * 60_000;

/** Let the event loop drain its timer/IO phases; microtask-safe on any host. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof setImmediate === "function") setImmediate(() => resolve());
    else setTimeout(() => resolve(), 0);
  });
}

export interface RefreshedIndex {
  /** The index as it now stands (already persisted, if anything changed). */
  index: StoredIndex;
  /**
   * Fresh chunk TEXT per path, positionally aligned with
   * `index.docs[path].chunks`. Present only for docs actually swept this
   * query, which is what lets a hit carry a snippet without a second read.
   */
  texts: Map<string, string[]>;
  /** Documents re-embedded this sweep (0 on a fully warm index). */
  embeddedDocs: number;
  /**
   * Whether this sweep's result may stand for the workspace until its content
   * next moves (issue #505's unchanged-head skip): it listed and read the
   * whole workspace inside its budget, the store holds exactly `index` (no
   * write failed), and nothing it indexed can change WITHOUT the workspace
   * changing — no pointer-format doc (its extracted text lives elsewhere) and
   * no read or extraction that failed for a reason a retry could fix.
   */
  settled: boolean;
}

function unavailable(detail: string, retryable = false): DocResult<never> {
  // A permanent "no model on this host" state remains the ordinary 501. A
  // bounded worker restart is a server-side transient instead, so agents keep
  // the supplied wait hint and retry rather than treating recovery as terminal.
  return {
    ok: false,
    error: { code: retryable ? "server_error" : "feature_unavailable", detail },
  };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Bring the workspace's index up to date and return it alongside this sweep's
 * chunk texts.
 *
 * Reads and re-chunks EVERY document (the list page carries no content hash,
 * so the hash has to come from `read()`, and chunking is what keeps offsets
 * true), but EMBEDS only chunks whose text the index does not already have —
 * embedding is the expensive half. `expectedDim`, when given, additionally
 * forces a re-embed of any stored vector with the wrong dimensionality (a
 * same-modelId store written by an older build).
 *
 * ERROR DISCIPLINE, load-bearing: a `list()`/`read()` failure is the caller's
 * own store speaking (`forbidden` from a pinned store, `payload_too_large`
 * from an oversized doc) and propagates VERBATIM — it is never laundered into
 * an embedding error. Only embedder throws become `feature_unavailable`. An
 * unreadable doc is skipped, exactly as in the text sweep, never fatal.
 */
export async function refreshIndex(
  source: SearchSweepSource,
  store: EmbeddingIndexStore,
  embedder: Embedder,
  workspaceId: string,
  opts: {
    expectedDim?: number;
    yieldBudgetMs?: number;
    /** Progress tick, one per document iterated — drives the sweep's docs-swept count (OBS-001). */
    onDocSwept?: () => void;
    /**
     * Called once per document this sweep actually EMBEDDED (issue #515), with
     * `isNew` true when the index it started from had no entry for that path.
     * A new-doc embed is what tells a cold or resumed build apart from a warm
     * revalidation that only re-embeds edited docs — the `indexPartial` signal.
     */
    onDocEmbedded?: (isNew: boolean) => void;
    /** Checkpoint after this many newly-embedded docs (default 10). */
    checkpointEveryDocs?: number;
    /** Checkpoint when this much time has passed since the last save AND at
     * least one doc embedded since (default 60s). */
    checkpointIntervalMs?: number;
    /** Wall-clock ceiling for one sweep (default 10 min) — see SWEEP_BUDGET_MS. */
    maxDurationMs?: number;
    /**
     * Text extraction for binary-format docs (issue #142). Absent — or absent
     * an extractor for the doc's format — a binary doc is skipped before the
     * read, exactly #139's floor.
     */
    extraction?: DocTextExtraction;
    /**
     * The index the caller ALREADY loaded from `store` for this workspace
     * (issue #505): the searcher's query path loads it to answer
     * stale-while-revalidate, and loading it a second time here was a second
     * full read of the workspace's vectors per query. `{ index: null }` is a
     * successful load that found nothing. The caller vouches that nothing has
     * written the store since — see `createSemanticSearcher`'s generation
     * check. Absent, the sweep loads for itself.
     */
    preloaded?: { index: StoredIndex | null };
  } = {}
): Promise<DocResult<RefreshedIndex>> {
  let stored: StoredIndex | null = null;
  if (opts.preloaded !== undefined) {
    stored = opts.preloaded.index;
  } else {
    try {
      stored = await store.load(workspaceId);
    } catch {
      // An index we cannot read is indistinguishable from one that isn't there
      // yet: rebuild rather than fail a search the user is waiting on.
      stored = null;
      increment("docs.search.semantic_index_load_failed");
    }
  }

  const modelChanged = stored !== null && stored.modelId !== embedder.modelId;
  const prior: Record<string, StoredDoc> = stored !== null && !modelChanged ? stored.docs : {};
  const fresh: Record<string, StoredDoc> = {};
  const texts = new Map<string, string[]>();
  let embeddedDocs = 0;
  /**
   * Paths whose fresh entry differs from what the store holds and has not been
   * written yet — offsets count, not just vectors (issue #505: this set, not
   * the whole index, is what an incremental write sends).
   */
  const unsaved = new Set<string>();
  /**
   * Whether the store is KNOWN to hold `prior` plus every entry written since,
   * verbatim — the precondition for an incremental write. False on a cold or
   * failed load and on a model change (the store may hold rows `prior` does
   * not describe), and after any failed write (a store may fail part-way);
   * `writeIndex` then does a full `save`, which re-establishes it.
   */
  let storeInSync = stored !== null && !modelChanged;
  /** Cleared by anything that would make a later skip of this sweep unsafe. */
  let settled = true;

  const yieldBudgetMs = opts.yieldBudgetMs ?? SWEEP_YIELD_BUDGET_MS;
  let lastYield = Date.now();

  const maxDurationMs = opts.maxDurationMs ?? SWEEP_BUDGET_MS;
  const startedAt = Date.now();
  /** True when the budget cut this sweep short — see SWEEP_BUDGET_MS. */
  let outOfBudget = false;

  // Checkpoint state. A checkpoint persists {...prior, ...fresh}: the merge is
  // load-bearing, because "missing from fresh" means DELETED only after the
  // whole workspace has been listed and read — mid-sweep it mostly means "not
  // swept yet", and pruning those entries would discard exactly the embeddings
  // a resumed build reuses (and make live docs unfindable if served stale).
  // The complete save at the end still prunes. Best-effort like every save: a
  // lost checkpoint costs the resume some re-embedding, never this sweep.
  //
  // Issue #505: a checkpoint WRITES only the docs embedded since the last
  // write (`unsaved`), not the merged index — a 2,000-doc cold build used to
  // re-upsert everything checkpointed so far every 10 docs, ~3.4M row writes.
  const checkpointEveryDocs = opts.checkpointEveryDocs ?? CHECKPOINT_EVERY_EMBEDDED_DOCS;
  const checkpointIntervalMs = opts.checkpointIntervalMs ?? CHECKPOINT_INTERVAL_MS;
  let lastCheckpointAt = Date.now();
  let embedsAtCheckpoint = 0;
  /**
   * Persist `index`: incrementally when the store supports it AND is known to
   * hold everything but `unsaved` (and `removed`), otherwise a full `save`.
   * Throws what the store throws; on success `unsaved` is empty. On failure
   * the store's contents are unknown, so the next write is a full save.
   */
  const writeIndex = async (
    index: StoredIndex,
    removed: readonly string[],
    complete: boolean
  ): Promise<void> => {
    try {
      if (storeInSync && store.saveChanges !== undefined) {
        await store.saveChanges(workspaceId, index, { upserted: [...unsaved], removed, complete });
      } else {
        await store.save(workspaceId, index);
      }
    } catch (err) {
      storeInSync = false;
      throw err;
    }
    storeInSync = true;
    unsaved.clear();
  };
  // Synchronous, so a doc that is NOT due costs zero awaits — the sweep's
  // microtask timing when no checkpoint fires is exactly what it was without
  // checkpointing.
  const checkpointDue = (): boolean => {
    if (embeddedDocs === embedsAtCheckpoint) return false; // nothing new to protect
    return (
      embeddedDocs - embedsAtCheckpoint >= checkpointEveryDocs ||
      Date.now() - lastCheckpointAt >= checkpointIntervalMs
    );
  };
  const saveCheckpoint = async (): Promise<void> => {
    try {
      await writeIndex({ modelId: embedder.modelId, docs: { ...prior, ...fresh } }, [], false);
      increment("docs.search.semantic_index_checkpoint_saved");
    } catch {
      increment("docs.search.semantic_index_save_failed");
    }
    embedsAtCheckpoint = embeddedDocs;
    lastCheckpointAt = Date.now();
  };

  // Issue #1039: the sweep reads every document, so it reads them through the
  // host's pinned reader (issue #514, as the text sweep does) — HEAD resolved
  // once, the listing and every document from that one state, and on the
  // cloud host the cached tip tree. Per-document `source.read` there is one
  // blob decrypt per document now that a single read never uses the tree, so
  // a sweep after every commit would pay the whole tree in blob reads. A
  // source whose seam does not vouch for its `read` reads per document,
  // exactly as before.
  const opened = await openSweepReads(source);
  const all =
    opened.listAll !== undefined ? await opened.listAll() : await enumerateAllDocs(source, LIST_PAGE_SIZE);
  if (!all.ok) return all;
  const ctx: DocIndexContext = {
    read: async (path) => {
      const loaded = await opened.reader.load(path);
      if (!loaded.ok) return loaded;
      // #1642: the index needs only the text and its hash. `read()` would also
      // stamp the markers, which can run a whole-document block parse that
      // nothing here looks at; the host's vouched `contentHash` skips it.
      const { text, contentHash } = loaded.value;
      if (text !== null && contentHash !== undefined) {
        return { ok: true, value: { encoding: "text", content: text, contentHash: contentHash.call(loaded.value) } };
      }
      return { ok: true, value: loaded.value.read() };
    },
    workspaceId,
    embedder,
    extraction: opts.extraction,
    expectedDim: opts.expectedDim,
    embedOptions: { priority: "background" },
    // The budget is checked BEFORE the work, not after: a sweep that is already
    // over must not start another document's read-chunk-hash-embed cycle, which
    // on a large document is the most expensive single step it takes.
    beforeRead: () => {
      if (Date.now() - startedAt >= maxDurationMs) {
        outOfBudget = true;
        return false;
      }
      opts.onDocSwept?.();
      if (Date.now() - lastYield >= yieldBudgetMs) {
        return yieldToEventLoop().then(() => {
          lastYield = Date.now();
          return true;
        });
      }
      return true;
    },
    // A slow extraction just yielded the loop by resolving (macrotask
    // boundary); reset so it is not immediately followed by a skipped yield.
    afterExtraction: () => {
      lastYield = Date.now();
    },
  };
  for (const doc of all.value) {
    const priorDoc = prior[doc.path];
    const step = await indexOneDoc(ctx, doc.path, priorDoc);
    if (step.kind === "stop") break;
    if (step.kind === "skipped") continue;
    if (step.kind === "read_failed") {
      // Issue #505: an oversized or vanished doc fails the same way until the
      // workspace itself changes; anything else (an I/O error) might read on
      // retry, so it must not let the next query skip the sweep.
      if (step.code !== "payload_too_large" && step.code !== "not_found") settled = false;
      continue;
    }
    if (step.kind === "extraction_failed") {
      // An extraction can time out, so a later sweep may succeed (#505).
      settled = false;
      continue;
    }
    if (step.kind === "embed_failed") return step.failure;
    // A pointer's indexed text is another system's document (issue #147): it
    // can change while this workspace does not, so it never settles (#505).
    if (step.pointer) settled = false;
    texts.set(doc.path, step.texts);
    fresh[doc.path] = step.entry;
    if (!step.changed) continue;
    // Anything past here writes a different entry than the one on disk.
    unsaved.add(doc.path);
    if (step.embedded) {
      embeddedDocs += 1;
      opts.onDocEmbedded?.(priorDoc === undefined);
    }
    // A blank doc's entry is written with the rest, never checkpointed alone.
    if (step.entry.chunks.length === 0) continue;
    if (checkpointDue()) await saveCheckpoint();
  }

  // A PARTIAL sweep publishes its work merged over the prior index and prunes
  // nothing: it never finished listing, so "absent from fresh" means "not
  // reached", and treating that as a deletion would throw away exactly the
  // embeddings the next sweep resumes from. A COMPLETE sweep is the only one
  // entitled to say a path is gone. (Same reasoning as the checkpoint merge
  // above — see SWEEP_BUDGET_MS.)
  const index: StoredIndex = {
    modelId: embedder.modelId,
    docs: outOfBudget ? { ...prior, ...fresh } : fresh,
  };
  const removed = outOfBudget ? [] : Object.keys(prior).filter((path) => fresh[path] === undefined);
  // Nothing to write when the store already holds exactly this state: every
  // changed entry was written by a checkpoint (or none changed) and nothing
  // was pruned — pruning is the complete sweep's alone, so it always writes.
  // `!storeInSync` covers a cold index, a model change and a failed
  // checkpoint, all of which need the full save.
  const dirty = unsaved.size > 0 || removed.length > 0 || !storeInSync;
  if (dirty) {
    try {
      await writeIndex(index, removed, !outOfBudget);
    } catch {
      // A failed save costs the NEXT query a re-embed; it must not cost this
      // one its results.
      increment("docs.search.semantic_index_save_failed");
    }
  }
  // Only a sweep the store now reflects verbatim, over the whole workspace,
  // may stand in for the next one (#505).
  if (outOfBudget || !storeInSync) settled = false;

  if (outOfBudget) {
    // Counted AND logged: the counter is what a dashboard sees, and the line is
    // what an operator staring at a hot CPU sees. A sweep that keeps hitting
    // this every time is the signal that the workspace has outgrown the host —
    // which is the sizing question, and lives in its own issue.
    increment("docs.search.semantic_sweep_budget_exhausted");
    console.error("[search] semantic index sweep stopped at its budget", {
      workspaceId,
      budget_ms: maxDurationMs,
      docs_indexed: Object.keys(fresh).length,
      docs_embedded: embeddedDocs,
    });
  }

  return { ok: true, value: { index, texts, embeddedDocs, settled } };
}

// ---------------------------------------------------------------------------
// One document's index step — shared by the sweep and by save-time path jobs
// ---------------------------------------------------------------------------

/**
 * The part of a `ReadResult` indexing reads: the bytes and their hash, never
 * the markers (#1642: a full read's marker stamping is the cost to skip).
 */
type IndexableRead =
  | Pick<TextReadResult, "encoding" | "content" | "contentHash">
  | Pick<BinaryReadResult, "encoding" | "bytes" | "contentHash">;

/** What `indexOneDoc` needs beyond the doc itself. */
interface DocIndexContext {
  /**
   * One document as the store's `read` answers it — the full sweep's pinned
   * reader, or a path job's own `source.read` (it reads only the paths named).
   */
  read: (path: string) => Promise<DocResult<IndexableRead>>;
  workspaceId: string;
  embedder: Embedder;
  extraction: DocTextExtraction | undefined;
  expectedDim: number | undefined;
  embedOptions: EmbedOptions;
  /**
   * Runs after the descriptor skip and before the read — the sweep's budget
   * check, progress tick and event-loop yield. Answering false stops the
   * caller's loop before this doc costs any I/O.
   */
  beforeRead: () => boolean | Promise<boolean>;
  /** Runs once an extraction has resolved (a macrotask boundary). */
  afterExtraction?: () => void;
}

/** One document's outcome. The caller owns every cross-document decision. */
type DocIndexStep =
  /** `beforeRead` said stop. */
  | { kind: "stop" }
  /** Skipped by descriptor policy before any read (json, pointer or binary with no extractor). */
  | { kind: "skipped" }
  | { kind: "read_failed"; code: string }
  | { kind: "extraction_failed" }
  | { kind: "embed_failed"; failure: DocResult<never>; notReady: boolean }
  | {
      kind: "indexed";
      /** The entry as it should now stand (the prior one, verbatim, when unchanged). */
      entry: StoredDoc;
      /** Fresh chunk TEXT, positionally aligned with `entry.chunks`. */
      texts: string[];
      /** The entry differs from `priorDoc` (offsets count, not just vectors). */
      changed: boolean;
      /** At least one chunk was sent to the embedder. */
      embedded: boolean;
      /** A pointer format, whose indexed text lives in another system (#147). */
      pointer: boolean;
    };

/**
 * Read, extract, chunk and (re-)embed ONE document against its prior entry.
 *
 * This is the per-document body `refreshIndex` and `refreshPaths` share (issue
 * #515), so a save-time path job can never drift from what a sweep would have
 * written for the same bytes. It reads and embeds; it writes nothing.
 */
async function indexOneDoc(
  ctx: DocIndexContext,
  path: string,
  priorDoc: StoredDoc | undefined
): Promise<DocIndexStep> {
  // Descriptor-driven skip policy (issue #139 generalizing the json skip,
  // issue #142 replacing the blanket binary skip): JSON docs are data
  // stores, not prose — embedding them costs tokens and pollutes semantic
  // hits with raw data, and Google reference docs (issue #143) are
  // pointers, not prose, so they get the same verdict. A binary-format doc
  // is indexable only when an extractor is registered for its format;
  // otherwise it is skipped BEFORE the read (the #139 floor — the doc costs
  // no I/O and no progress tick, and a previously indexed entry is pruned
  // by a complete sweep, the desired steady state). All of them still appear
  // in name-based listing/search.
  //
  // ISSUE #147 amends the gref verdict: a Google reference is still a
  // pointer, but with a snapshot extractor registered the extractor returns
  // the referenced DOC'S prose, which is exactly what semantic search wants.
  // So gref is skipped only when this host has no extractor for it.
  const descriptor = formatDescriptorForPath(path);
  if (descriptor?.format === "json") return { kind: "skipped" };
  // Gated on binary-or-pointer so a markdown-only sweep never consults the
  // registry at all (invariant I5).
  const pointer = isPointerFormat(descriptor?.format);
  const extractable =
    (descriptor?.encoding === "binary" || pointer) &&
    hasExtractor(ctx.extraction, descriptor?.format);
  if (pointer && !extractable) return { kind: "skipped" };
  const extraction = extractable ? ctx.extraction : undefined;
  if (descriptor?.encoding === "binary" && !extractable) {
    increment("docs.search.doc_skipped");
    return { kind: "skipped" };
  }
  const go = ctx.beforeRead();
  if (go === false || (go !== true && !(await go))) return { kind: "stop" };

  const read: DocResult<IndexableRead> = await ctx.read(path);
  if (!read.ok) {
    // Unreadable doc (e.g. payload_too_large) — skip, don't fail the sweep.
    // It drops out of the index too: without fresh content there is no
    // honest snippet or offset to serve. It re-enters when it reads again.
    increment("docs.search.doc_skipped");
    return { kind: "read_failed", code: read.error.code };
  }
  let indexableText: string;
  if (extraction !== undefined && descriptor !== undefined) {
    // Binary docs hand the extractor their exact stored bytes; a TEXT doc
    // with an extractor (issue #147's gref pointer) hands it the encoded
    // content, which is what the extractor parses to find the reference.
    const bytes =
      read.value.encoding === "binary"
        ? read.value.bytes
        : new TextEncoder().encode(read.value.content);
    const extracted = await runExtraction(
      extraction,
      descriptor.format,
      bytes,
      read.value.contentHash,
      { workspaceId: ctx.workspaceId, path }
    );
    ctx.afterExtraction?.();
    if (!extracted.ok) {
      // Failed extraction skips the doc exactly like an unreadable one: it
      // drops out of the index and re-enters when extraction succeeds after
      // a content change (spec #142 D6).
      increment("docs.search.doc_skipped");
      return { kind: "extraction_failed" };
    }
    indexableText = extracted.value.text;
  } else if (read.value.encoding === "binary") {
    // Unreachable: a binary doc with no extractor was gated above.
    return { kind: "skipped" };
  } else {
    indexableText = read.value.content;
  }

  const chunks = chunkDoc(indexableText);
  const texts = chunks.map((c) => c.text);

  // The entry's hash must MOVE whenever the indexed text moves — that is the
  // whole premise of the fast path below, which reuses stored vectors
  // without hashing a single chunk. For every ordinary format the doc's own
  // `contentHash` has that property. For a POINTER format (issue #147) it
  // does not: the `.gdoc`'s bytes are identical while the Google Doc it
  // names is edited, so an edit that leaves the chunk shape intact (a typo
  // fix, an equal-length word swap) would reuse vectors computed from the
  // PREVIOUS snapshot — a silently stale index. Hash the extracted text
  // instead, which restores the invariant rather than exempting the format.
  const entryHash = pointer ? `extracted:${chunkTextHash(indexableText)}` : read.value.contentHash;

  if (priorDoc !== undefined && isUnchanged(priorDoc, entryHash, chunks, ctx.expectedDim)) {
    return { kind: "indexed", entry: priorDoc, texts, changed: false, embedded: false, pointer };
  }
  if (chunks.length === 0) {
    // A blank document still gets an entry, so its hash matches next sweep
    // and it never looks perpetually "changed". Never `embed([])`.
    return {
      kind: "indexed",
      entry: { contentHash: entryHash, chunks: [] },
      texts,
      changed: true,
      embedded: false,
      pointer,
    };
  }

  // Per-chunk reuse: a chunk whose TEXT the index already has keeps its
  // vector (with its FRESH offset); only genuinely new text is embedded.
  const reusable = new Map<string, Float32Array | number[]>();
  if (priorDoc !== undefined) {
    for (const priorChunk of priorDoc.chunks) {
      if (ctx.expectedDim !== undefined && priorChunk.vector.length !== ctx.expectedDim) continue;
      reusable.set(priorChunk.textHash, priorChunk.vector);
    }
  }
  const hashes = chunks.map((c) => chunkTextHash(c.text));
  const missing: number[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    if (!reusable.has(hashes[i] as string)) missing.push(i);
  }

  const embedded = new Map<number, Float32Array>();
  if (missing.length > 0) {
    let vectors: Float32Array[];
    try {
      vectors = await ctx.embedder.embed(
        missing.map((i) => (chunks[i] as Chunk).text),
        ctx.embedOptions
      );
    } catch (err) {
      return {
        kind: "embed_failed",
        failure: unavailable(`embedding failed: ${describe(err)}`),
        notReady: err instanceof EmbedderNotReadyError,
      };
    }
    if (vectors.length !== missing.length) {
      return {
        kind: "embed_failed",
        failure: unavailable(`embedder returned ${vectors.length} vectors for ${missing.length} chunks`),
        notReady: false,
      };
    }
    missing.forEach((chunkIndex, i) => embedded.set(chunkIndex, vectors[i] as Float32Array));
    increment("docs.search.semantic_refresh_embedded");
  }

  return {
    kind: "indexed",
    entry: {
      contentHash: entryHash,
      chunks: chunks.map((c, i) => ({
        start: c.start,
        textHash: hashes[i] as string,
        vector: (reusable.get(hashes[i] as string) ?? embedded.get(i)) as Float32Array | number[],
      })),
    },
    texts,
    changed: true,
    embedded: missing.length > 0,
    pointer,
  };
}

// ---------------------------------------------------------------------------
// Save-time refresh of named documents (issue #515)
// ---------------------------------------------------------------------------

/** What one `refreshPaths` batch did. */
export interface RefreshedPaths {
  /**
   * `applied` — something changed and was written; `noop` — every named doc
   * already matched the index; `no_index` / `model_changed` — there is no
   * index in this embedding space to keep warm, so nothing was done (a path
   * job never creates one); `model_not_ready` — the embedder refused an
   * `ifReady` embed, and nothing was written.
   */
  outcome: "applied" | "noop" | "no_index" | "model_changed" | "model_not_ready";
  /** Entries written new or changed. */
  upserted: number;
  /** Entries removed because a read proved the doc gone or unindexable. */
  removed: number;
}

/**
 * Bring the named documents' entries up to date in an EXISTING index — the
 * save-time path job (issue #515 D1). It never lists the workspace.
 *
 * Same per-document step as `refreshIndex` (`indexOneDoc`), so a named doc
 * ends up exactly as a sweep would leave it, with one deliberate difference in
 * what counts as proof: a doc that answers `not_found` or `payload_too_large`
 * is removed (the read proved it gone or unindexable, which is what a complete
 * sweep would conclude), but any other read error, a failed extraction or a
 * pre-read descriptor skip leaves its stored entry alone — this batch saw too
 * little to prune it, and the next sweep decides.
 *
 * It NEVER creates an index: no stored index, or one in another embedding
 * space, is a no-op (`no_index` / `model_changed`). A one-document index would
 * turn the next query's honest `indexing: true` into a confident partial
 * answer. It never touches the searcher's settled-head record either; the
 * write it makes is incremental (`complete: false`), so absent paths are kept.
 *
 * Embeds pass `ifReady`: an embedder that would have to load its model throws
 * `EmbedderNotReadyError`, and the whole batch is abandoned as
 * `model_not_ready` with nothing written. Any other embed failure returns
 * `unavailable(...)` exactly as `refreshIndex` does; a failed write is counted
 * and reported as `server_error`.
 *
 * Callers must hold the workspace's writer chain (see
 * `createSemanticSearcher`): the incremental write relies on the store still
 * holding the index this call loaded.
 */
export async function refreshPaths(
  source: SearchSweepSource,
  store: EmbeddingIndexStore,
  embedder: Embedder,
  workspaceId: string,
  paths: readonly string[],
  opts: {
    extraction?: DocTextExtraction;
    expectedDim?: number;
    /** Progress tick, one per named document actually read. */
    onDocRead?: () => void;
  } = {}
): Promise<DocResult<RefreshedPaths>> {
  let stored: StoredIndex | null;
  try {
    stored = await store.load(workspaceId);
  } catch {
    increment("docs.search.semantic_index_load_failed");
    return { ok: true, value: { outcome: "no_index", upserted: 0, removed: 0 } };
  }
  if (stored === null) return { ok: true, value: { outcome: "no_index", upserted: 0, removed: 0 } };
  if (stored.modelId !== embedder.modelId) {
    return { ok: true, value: { outcome: "model_changed", upserted: 0, removed: 0 } };
  }

  let lastYield = Date.now();
  const ctx: DocIndexContext = {
    // #1642: indexing reads text and hash only, never `contextChanged`.
    read: (path) => source.read(path, { threadContext: false }),
    workspaceId,
    embedder,
    extraction: opts.extraction,
    expectedDim: opts.expectedDim,
    embedOptions: { priority: "background", ifReady: true },
    beforeRead: () => {
      opts.onDocRead?.();
      if (Date.now() - lastYield >= SWEEP_YIELD_BUDGET_MS) {
        return yieldToEventLoop().then(() => {
          lastYield = Date.now();
          return true;
        });
      }
      return true;
    },
    afterExtraction: () => {
      lastYield = Date.now();
    },
  };

  const changed: Record<string, StoredDoc> = {};
  const removed: string[] = [];
  const unique = [...new Set(paths)].sort();
  for (const path of unique) {
    const priorDoc = stored.docs[path];
    const step = await indexOneDoc(ctx, path, priorDoc);
    if (step.kind === "embed_failed") {
      if (step.notReady) {
        return { ok: true, value: { outcome: "model_not_ready", upserted: 0, removed: 0 } };
      }
      return step.failure;
    }
    if (step.kind === "read_failed") {
      if (
        (step.code === "not_found" || step.code === "payload_too_large") &&
        priorDoc !== undefined
      ) {
        removed.push(path);
      }
      continue;
    }
    if (step.kind === "indexed" && step.changed) changed[path] = step.entry;
    // "stop" is unreachable (beforeRead never stops); "skipped" and
    // "extraction_failed" leave the stored entry exactly as it was.
  }

  const upserted = Object.keys(changed);
  if (upserted.length === 0 && removed.length === 0) {
    return { ok: true, value: { outcome: "noop", upserted: 0, removed: 0 } };
  }
  const docs: Record<string, StoredDoc> = { ...stored.docs, ...changed };
  for (const path of removed) delete docs[path];
  const index: StoredIndex = { modelId: embedder.modelId, docs };
  try {
    if (store.saveChanges !== undefined) {
      await store.saveChanges(workspaceId, index, { upserted, removed, complete: false });
    } else {
      await store.save(workspaceId, index);
    }
  } catch (err) {
    increment("docs.search.semantic_index_save_failed");
    return {
      ok: false,
      error: { code: "server_error", detail: `semantic index save failed: ${describe(err)}` },
    };
  }
  return {
    ok: true,
    value: { outcome: "applied", upserted: upserted.length, removed: removed.length },
  };
}

/**
 * The whole-document fast path: prose hash unchanged AND the chunk shape
 * identical, so the stored entry is reusable verbatim without hashing a single
 * chunk text. Deliberately conservative — everything it rejects still gets
 * per-chunk reuse, so a false negative costs hashing, never a wrong offset.
 */
function isUnchanged(
  priorDoc: StoredDoc,
  contentHash: string,
  chunks: Chunk[],
  expectedDim: number | undefined
): boolean {
  if (priorDoc.contentHash !== contentHash) return false;
  if (priorDoc.chunks.length !== chunks.length) return false;
  for (let i = 0; i < chunks.length; i += 1) {
    const stored = priorDoc.chunks[i] as StoredChunk;
    if (stored.start !== (chunks[i] as Chunk).start) return false;
    if (expectedDim !== undefined && stored.vector.length !== expectedDim) return false;
  }
  return true;
}

/**
 * Identity of a chunk's embedded text. Not `contentHash` (which is
 * markers-stripped and whole-document) and not the text itself — the index is
 * persisted, and storing every chunk's prose alongside its vector would double
 * the index for no ranking benefit.
 *
 * Exported for the workspace map (issue #246, slice 3), which pairs a fresh
 * chunking against stored vectors by exactly this identity — the same rule
 * `rankStaleHits` applies, so a stale index can never lend a vector to text
 * it was not computed from.
 */
export function chunkTextHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

/**
 * Rank documents against an embedded query: brute-force cosine over every
 * chunk, BEST CHUNK PER DOCUMENT WINS, one hit per document.
 *
 * One-hit-per-doc is a product rule, not an optimization — the palette lists
 * documents, and five chunks of one long document crowding out four other
 * documents is the failure mode users complain about.
 *
 * Score is the cosine CLAMPED to 0..1, not linearly remapped from [-1, 1]: an
 * unrelated document should read as ~0, not 0.5. Non-positive similarities are
 * dropped, which is the only non-arbitrary floor available — a tuned relevance
 * threshold is deliberately NOT invented here.
 *
 * Sorting and truncation are `searchDocs`' job, so every mode shares one.
 */
export function rankChunks(
  queryVector: ArrayLike<number>,
  index: StoredIndex,
  texts: Map<string, string[]>
): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const [path, doc] of Object.entries(index.docs)) {
    const chunkTexts = texts.get(path);
    // Not swept this query (unreadable): no fresh text means no honest snippet.
    if (chunkTexts === undefined) continue;

    let bestScore = 0;
    let bestIndex = -1;
    for (let i = 0; i < doc.chunks.length; i += 1) {
      const similarity = cosine(queryVector, (doc.chunks[i] as StoredChunk).vector);
      if (bestIndex === -1 || similarity > bestScore) {
        bestScore = similarity;
        bestIndex = i;
      }
    }
    if (bestIndex === -1) continue;

    const score = Math.max(0, Math.min(1, bestScore));
    if (score <= 0) continue;
    hits.push({
      path,
      score,
      snippet: buildSnippet(chunkTexts[bestIndex] ?? "", 0),
      // No offset on a binary-format hit (issue #142 D4): extracted-text
      // offsets index a string no surface can reveal, and a wrong-looking
      // reveal is worse than none. The snippet is honest — it is what matched.
      ...(formatDescriptorForPath(path)?.encoding === "binary"
        ? {}
        : { offset: (doc.chunks[bestIndex] as StoredChunk).start }),
    });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// The searcher `searchDocs` consumes
// ---------------------------------------------------------------------------

/**
 * Compose the Phase C searcher: STALE-WHILE-REVALIDATE over the stored index.
 *
 * A workspace with a compatible stored index answers the query from it
 * IMMEDIATELY — ranked on stored vectors, with snippet/offset re-read fresh
 * for just the hit documents — while `refreshIndex` runs BEHIND the response.
 * Only a workspace with no usable index (first-ever query, model change,
 * corrupt file) waits for the full build. This is what keeps the palette
 * responsive on the queries that used to sit behind a 58-second cold build:
 * the wait happens once per workspace per model, not once per staleness.
 *
 * Both dependencies are host-level singletons (a model handle; the daemon's
 * index store), so a host builds ONE searcher at boot and `searchDocs` passes
 * the per-request `workspaceId` through `SearchDeps`.
 *
 * The query is embedded FIRST — a dead embedder then costs one failed call
 * instead of a full workspace sweep, and its dimensionality is what
 * `refreshIndex` validates stored vectors against.
 *
 * Returns ALL positively-scoring documents, deliberately un-truncated: the
 * `limit` in the request is a hint that bounds the stale path's fresh reads,
 * and letting `searchDocs` do the cut is what keeps `truncated` honest.
 *
 * `settle()` resolves when no sweep, debounced path batch or path job is in
 * flight — the seam tests (and any orderly shutdown) use to wait out
 * background refreshes.
 *
 * `noteChanged` (issue #515) is the save-time door: a host names the paths a
 * commit changed, and the searcher keeps an EXISTING index warm for them —
 * see the path-job section inside.
 */
export function createSemanticSearcher(deps: {
  embedder: Embedder;
  indexStore: EmbeddingIndexStore;
  /**
   * How many index sweeps may EXECUTE at once across every workspace this
   * searcher serves — i.e. deployment-wide, since a host builds exactly one
   * searcher at boot.
   *
   * Default 1, and the default is the point (MT-009, ADR-020 §5). A cold build
   * peaks around 3.5 GB against 2–4 GB hosts, so a single build is already at
   * the edge and two concurrent ones take the process down. That breach exists
   * SINGLE-tenant — one user with two cold workspaces reaches it — so
   * serializing everywhere is the fix, not a multi-tenant-only concession.
   *
   * Raising it is an explicit, memory-aware decision by whoever composes the
   * searcher; values below 1 are clamped up, because a 0 would wedge every
   * sweep forever rather than doing anything useful.
   */
  maxConcurrentSweeps?: number;
  /**
   * Text extraction for binary-format docs (issue #142) — the process
   * singleton, threaded into every sweep this searcher leads and into the
   * stale path's fresh reads. Absent, binary docs stay dark to semantic
   * search (#139's floor).
   */
  extraction?: DocTextExtraction;
  /**
   * The workspace's current HEAD — an opaque id that moves whenever any of its
   * documents does (issue #505). Present, a query whose workspace is still at
   * the head its last SETTLED sweep started from (see `RefreshedIndex.settled`)
   * answers from the stored index and starts no sweep at all: that sweep would
   * read, chunk and hash every document to learn that nothing changed. Absent
   * (or answering null, or throwing), every query sweeps, as before.
   *
   * Sound only because this searcher is the index store's one writer in the
   * process — the host builds one — so a head it recorded cannot be
   * outlived by a write it did not see.
   */
  workspaceHead?: (workspaceId: string) => Promise<string | null>;
  /**
   * The host's own read-only view of a workspace, for save-time path jobs
   * (issue #515 D7). `noteChanged` names paths but carries no caller, so a
   * path job reads through this — never through a request's store. Absent,
   * `noteChanged` is a no-op; answering null (an unknown or detached
   * workspace) drops the batch.
   */
  backgroundSource?: (workspaceId: string) => Promise<SearchSweepSource | null>;
  /**
   * Debounce for `noteChanged`: a batch flushes `trailingMs` after the last
   * note, and never later than `maxWaitMs` after the first. Default 2s / 30s.
   */
  pathDebounce?: { trailingMs: number; maxWaitMs: number };
  /**
   * A flushed batch naming more paths than this is dropped (`over_cap`), not
   * split: a bulk change is the next query's sweep's job. Default 64.
   */
  maxPathsPerBatch?: number;
}): SemanticSearcher & {
  settle(): Promise<void>;
  inFlightSweeps(): SemanticSweepStatus[];
  noteChanged(workspaceId: string, paths: readonly string[]): void;
} {
  /**
   * In-flight sweeps, one entry per workspace — the coalescer.
   *
   * Without it, concurrent queries on a cold workspace each run a full
   * independent sweep: `refreshIndex` does load -> sweep -> save, and both
   * sweeps load() before either save()s, so every document is embedded once
   * PER QUERY (and each sweep holds its own full copy of the workspace's prose
   * in `texts` for the life of the query). The web makes that the normal case,
   * not a rare race: aborting the fetch client-side does not cancel server
   * work, so a user typing a phrase behind a debounce leaves several
   * overlapping full-workspace sweeps running.
   *
   * A joiner's result is one sweep old — it sees the leader's snapshot, not a
   * newer one. Acceptable: the index is already lazy-by-content-hash, so
   * "current as of when the query started" is the guarantee either way.
   *
   * AUTHORIZATION NOTE — the invariant this keys on lives in the CALLER's
   * authz layer, not in this file. Coalescing on workspaceId alone assumes
   * every in-flight sweep for that workspace was authorized identically, which
   * holds only because workspace-grained search is OWNER-ONLY: a doc grant
   * authorizes one named document, and a resolve that names no document has
   * nothing it could authorize, so a pinned/projected store never reaches a
   * sweep to be joined. A future store that projects a SUBSET of a workspace
   * to a caller would break that, and this map is where it breaks — such a
   * store must extend the key with the caller's scope identity.
   */
  const inFlight = new Map<string, Promise<DocResult<RefreshedIndex>>>();

  /**
   * Live progress of each in-flight sweep, keyed identically to `inFlight` and
   * torn down on the same `finally` — so "a sweep is listed" and "a sweep is
   * running" can never disagree. A mutable box per sweep, because the counter
   * is bumped from inside `refreshIndex` while the health sampler reads it.
   *
   * `newDocsEmbedded` (issue #515) counts docs this sweep embedded that the
   * index it started from had no entry for. Only a cold or resumed build does
   * that — a warm revalidation re-embeds edited docs, never absent ones — so
   * it is what tells a stale answer it may be missing documents.
   */
  const sweepProgress = new Map<
    string,
    { docsSwept: number; state: "queued" | "running"; newDocsEmbedded: number }
  >();

  /**
   * Finished index writers per workspace (issue #505) — bumped when a sweep
   * ends, by any path, and when a save-time path job ends (#515). A query
   * captures it BEFORE loading the index and hands that load to the sweep it
   * leads only if nothing has finished since: a finished writer may have
   * written the store, and a sweep that started from the older load would
   * re-embed what that one just embedded.
   */
  const sweepGeneration = new Map<string, number>();
  function bumpGeneration(workspaceId: string): void {
    sweepGeneration.set(workspaceId, (sweepGeneration.get(workspaceId) ?? 0) + 1);
  }

  /**
   * The head each workspace's last SETTLED sweep started from, with the
   * embedding space it built in (issue #505; see `deps.workspaceHead`). The
   * head is read BEFORE the sweep lists anything, so an edit landing mid-sweep
   * moves the head past the recorded one and the next query sweeps again.
   */
  const settledAt = new Map<string, { head: string; modelId: string; dim: number }>();

  async function readHead(workspaceId: string): Promise<string | null> {
    if (deps.workspaceHead === undefined) return null;
    try {
      return await deps.workspaceHead(workspaceId);
    } catch {
      // No head means "cannot prove nothing changed" — sweep.
      return null;
    }
  }

  /**
   * The per-workspace WRITER CHAIN (issue #515 D2). Every query-led sweep and
   * every save-time path job for a workspace runs on its chain, one at a time,
   * which is what keeps this searcher the index store's one writer per
   * workspace — the property `workspaceHead`'s skip and the incremental
   * `saveChanges` both rest on. A path job that arrives while a sweep runs
   * waits for it, because the sweep may already have read that path's old
   * bytes.
   *
   * LOCK ORDER is fixed: the chain first, then the gate below. Nothing waits on
   * a chain while holding the gate, so the two cannot deadlock.
   *
   * An idle workspace runs its work in this same synchronous step, so a sweep
   * starts exactly when it did before the chain existed. The stored tail never
   * rejects, and a workspace's entry is removed once its tail is the last link.
   */
  const chains = new Map<string, Promise<void>>();
  function onChain<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    const prev = chains.get(workspaceId);
    const run = prev === undefined ? work() : prev.then(work);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    chains.set(workspaceId, tail);
    void tail.then(() => {
      if (chains.get(workspaceId) === tail) chains.delete(workspaceId);
    });
    return run;
  }

  /**
   * The deployment-wide build gate: a semaphore in front of every index
   * writer, with TWO classes of waiter (issue #515 D4). A queued `interactive`
   * waiter (a query-led sweep) is granted the slot before any queued `save`
   * waiter (a path job), whatever their arrival order; within a class it is
   * FIFO, so a queued workspace can never be starved by a later arrival of its
   * own class.
   *
   * It sits INSIDE the coalescer, not in front of it, and that ordering is what
   * keeps the queue honest: a second query on a workspace whose sweep is merely
   * QUEUED joins that sweep instead of enqueuing a second one, so the queue's
   * depth is workspaces waiting, never queries waiting. And per the chain's
   * lock order, every gate waiter already holds its workspace's chain, so it
   * is runnable the moment it is granted the slot.
   *
   * Stale-while-revalidate is untouched by any of this — a queued sweep blocks
   * only the build, and every query keeps answering from whatever index already
   * exists (or answers `indexing: true` immediately when none does). Queueing
   * therefore delays freshness, never a response.
   */
  const maxConcurrent = Math.max(1, Math.trunc(deps.maxConcurrentSweeps ?? 1));
  let running = 0;
  type GateClass = "interactive" | "save";
  /** A queued waiter; `grant(false)` withdraws it (a path job a sweep absorbed). */
  interface GateWaiter {
    grant(granted: boolean): void;
  }
  const waiting: Record<GateClass, GateWaiter[]> = { interactive: [], save: [] };

  /** Resolves true when the slot is this caller's, false when the wait was withdrawn. */
  function acquireSlot(cls: GateClass, onQueued?: (waiter: GateWaiter) => void): Promise<boolean> {
    if (running < maxConcurrent) {
      running += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: GateWaiter = { grant: resolve };
      waiting[cls].push(waiter);
      onQueued?.(waiter);
    });
  }

  function withdrawWaiter(cls: GateClass, waiter: GateWaiter): void {
    const at = waiting[cls].indexOf(waiter);
    if (at === -1) return; // already granted — the holder sees it was cancelled
    waiting[cls].splice(at, 1);
    waiter.grant(false);
  }

  function releaseSlot(): void {
    const next = waiting.interactive.shift() ?? waiting.save.shift();
    if (next === undefined) {
      running -= 1;
      return;
    }
    // Hand the slot straight over rather than decrementing and re-incrementing
    // — an intervening acquire must not be able to slip past the queue.
    next.grant(true);
  }

  // -------------------------------------------------------------------------
  // Save-time path jobs (issue #515 D3)
  //
  // `noteChanged` collects changed paths per workspace behind a debounce; a
  // flushed batch becomes ONE `refreshPaths` job on the workspace's chain, in
  // the gate's `save` class. A job only keeps an EXISTING index warm while the
  // model is ALREADY loaded: it never creates an index and never loads the
  // model (ADR-017 §3/§4), so everything else is counted and dropped, and the
  // next query's sweep — still the correctness oracle — catches up. Pending
  // batches are in memory only, for the same reason losing them is safe.
  // -------------------------------------------------------------------------
  const trailingMs = Math.max(0, deps.pathDebounce?.trailingMs ?? 2_000);
  const maxWaitMs = Math.max(0, deps.pathDebounce?.maxWaitMs ?? 30_000);
  const maxPathsPerBatch = Math.max(1, Math.trunc(deps.maxPathsPerBatch ?? 64));

  interface PathBatch {
    workspaceId: string;
    paths: Set<string>;
    firstNotedAt: number;
    timer: ReturnType<typeof setTimeout> | null;
    /**
     * `pending` — still collecting behind its debounce; `flushing` — running
     * its pre-checks; `queued` — on the workspace's chain or at the gate;
     * `running` — holds the slot.
     */
    state: "pending" | "flushing" | "queued" | "running";
    /** Absorbed by a sweep before it ran; already counted. */
    cancelled: boolean;
    gateWaiter: GateWaiter | null;
    docsRead: number;
  }
  /** The batch each workspace is collecting into. */
  const pendingBatches = new Map<string, PathBatch>();
  /** Flushed batches not yet finished, per workspace. */
  const pathJobs = new Map<string, Set<PathBatch>>();
  /** Every flushed batch's whole run, for `settle()`. */
  const flushes = new Set<Promise<void>>();

  function dropBatch(
    reason:
      | "model_not_ready"
      | "no_index"
      | "model_changed"
      | "over_cap"
      | "no_source"
      | "absorbed_by_sweep"
      | "failed"
  ): void {
    increment("docs.search.semantic_paths_batch_dropped", { reason });
  }

  /**
   * Whether a path job may embed right now: the model is already loaded and
   * the host can run it. A host whose embedder reports no state is trusted
   * here, and `ifReady` still guards the embed itself.
   */
  async function modelReadyForPathJob(): Promise<boolean> {
    const state = deps.embedder.state?.();
    if (state !== undefined && state !== "ready") return false;
    try {
      const availability = await deps.embedder.availability?.();
      return availability?.available !== false;
    } catch {
      return false;
    }
  }

  function flushBatch(batch: PathBatch): void {
    if (batch.timer !== null) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    if (pendingBatches.get(batch.workspaceId) === batch) pendingBatches.delete(batch.workspaceId);
    batch.state = "flushing";
    let jobs = pathJobs.get(batch.workspaceId);
    if (jobs === undefined) {
      jobs = new Set();
      pathJobs.set(batch.workspaceId, jobs);
    }
    jobs.add(batch);
    const run: Promise<void> = runBatch(batch)
      .catch(() => {
        if (!batch.cancelled) dropBatch("failed");
      })
      .finally(() => {
        const set = pathJobs.get(batch.workspaceId);
        set?.delete(batch);
        if (set !== undefined && set.size === 0) pathJobs.delete(batch.workspaceId);
        flushes.delete(run);
      });
    flushes.add(run);
  }

  async function runBatch(batch: PathBatch): Promise<void> {
    const workspaceId = batch.workspaceId;
    const paths = [...batch.paths];
    // A bulk change (an import, a large pull) is a sweep's work, and only a
    // query may start a sweep — so it waits for one.
    if (paths.length > maxPathsPerBatch) {
      dropBatch("over_cap");
      return;
    }
    const ready = await modelReadyForPathJob();
    if (batch.cancelled) return;
    if (!ready) {
      dropBatch("model_not_ready");
      return;
    }
    const resolveSource = deps.backgroundSource;
    if (resolveSource === undefined) return; // unreachable: noteChanged gates on it
    let source: SearchSweepSource | null;
    try {
      source = await resolveSource(workspaceId);
    } catch {
      if (!batch.cancelled) dropBatch("failed");
      return;
    }
    if (batch.cancelled) return;
    if (source === null) {
      dropBatch("no_source");
      return;
    }
    const jobSource = source;
    batch.state = "queued";
    await onChain(workspaceId, async () => {
      if (batch.cancelled) return;
      const granted = await acquireSlot("save", (waiter) => {
        batch.gateWaiter = waiter;
      });
      batch.gateWaiter = null;
      if (!granted) return; // absorbed while queued at the gate
      if (batch.cancelled) {
        // Absorbed in the instant between the grant and this continuation.
        releaseSlot();
        return;
      }
      batch.state = "running";
      try {
        // The model may have idled out while this job queued.
        if (!(await modelReadyForPathJob())) {
          dropBatch("model_not_ready");
          return;
        }
        const startedAt = Date.now();
        const result = await refreshPaths(jobSource, deps.indexStore, deps.embedder, workspaceId, paths, {
          ...(deps.extraction !== undefined ? { extraction: deps.extraction } : {}),
          onDocRead: () => {
            batch.docsRead += 1;
          },
        });
        recordObservation("docs.search.semantic_paths_batch_ms", Date.now() - startedAt);
        if (!result.ok) {
          dropBatch("failed");
        } else {
          const outcome = result.value.outcome;
          if (outcome === "applied") increment("docs.search.semantic_paths_batch_applied");
          else if (outcome !== "noop") dropBatch(outcome);
        }
      } catch {
        dropBatch("failed");
      } finally {
        releaseSlot();
        // The job may have written the store: no query load taken before this
        // point may be handed to a later sweep as current.
        bumpGeneration(workspaceId);
      }
    });
  }

  /**
   * A query is LEADING a sweep of `workspaceId`, which reads every document:
   * any path batch for it that has not started is redundant, and left queued
   * it would sit on the workspace's chain ahead of the sweep — so an
   * interactive build would wait on a save job that is itself queued at the
   * gate behind other workspaces' builds. A running job is left to finish; the
   * sweep waits for it on the chain.
   */
  function absorbPathWork(workspaceId: string): void {
    const pending = pendingBatches.get(workspaceId);
    if (pending !== undefined) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.timer = null;
      pending.cancelled = true;
      pendingBatches.delete(workspaceId);
      dropBatch("absorbed_by_sweep");
    }
    for (const batch of pathJobs.get(workspaceId) ?? []) {
      if (batch.state === "running" || batch.cancelled) continue;
      batch.cancelled = true;
      if (batch.gateWaiter !== null) {
        withdrawWaiter("save", batch.gateWaiter);
        batch.gateWaiter = null;
      }
      dropBatch("absorbed_by_sweep");
    }
  }

  function noteChanged(workspaceId: string, paths: readonly string[]): void {
    if (deps.backgroundSource === undefined || paths.length === 0) return;
    incrementBy("docs.search.semantic_paths_noted", paths.length);
    const now = Date.now();
    let batch = pendingBatches.get(workspaceId);
    if (batch === undefined) {
      batch = {
        workspaceId,
        paths: new Set(),
        firstNotedAt: now,
        timer: null,
        state: "pending",
        cancelled: false,
        gateWaiter: null,
        docsRead: 0,
      };
      pendingBatches.set(workspaceId, batch);
    }
    for (const path of paths) {
      // Past the cap the batch is dropped whole at flush; collecting more
      // paths would only cost memory.
      if (batch.paths.size > maxPathsPerBatch) break;
      batch.paths.add(path);
    }
    if (batch.timer !== null) clearTimeout(batch.timer);
    const delay = Math.max(0, Math.min(trailingMs, batch.firstNotedAt + maxWaitMs - now));
    const armed = batch;
    const timer = setTimeout(() => {
      armed.timer = null;
      flushBatch(armed);
    }, delay);
    // A pending batch must never hold the process open.
    (timer as unknown as { unref?: () => void }).unref?.();
    batch.timer = timer;
  }

  // One worker/model belongs to this searcher. While its lazy first load is in
  // flight, every request returns the retryable loading page, but only the
  // FIRST request queues inference. Its vector is handed to the resumed search
  // so startup does not embed that query twice; later callers retry normally
  // once state() reports ready.
  let modelWarmup: Promise<void> | null = null;
  let modelWarmupReason: "model_loading" | "model_downloading" | null = null;
  const MODEL_WARMUP_RETRY_BASE_MS = 5_000;
  const MODEL_WARMUP_RETRY_MAX_MS = 30_000;
  let modelWarmupFailure:
    | {
        failures: number;
        retryAt: number;
        reported: boolean;
      }
    | null = null;
  let warmedQuery:
    | {
        source: SearchSweepSource;
        workspaceId: string;
        query: string;
        limit: number;
        vector: Float32Array;
      }
    | null = null;

  function warmupRetryMs(failures: number): number {
    const exponent = Math.min(3, Math.max(0, failures - 1));
    return Math.min(MODEL_WARMUP_RETRY_MAX_MS, MODEL_WARMUP_RETRY_BASE_MS * 2 ** exponent);
  }

  function warmupRetryDetail(retryAt: number): string {
    const retrySeconds = Math.max(1, Math.ceil((retryAt - Date.now()) / 1_000));
    return `Semantic search model is restarting; retry in ${retrySeconds} ${retrySeconds === 1 ? "second" : "seconds"}.`;
  }

  function startModelWarmup(
    source: SearchSweepSource,
    workspaceId: string,
    query: string,
    limit: number,
    reason: "model_loading" | "model_downloading"
  ): void {
    if (modelWarmup !== null) return;
    modelWarmupReason = reason;
    modelWarmup = (async () => {
      let first: Float32Array;
      try {
        const vectors = await deps.embedder.embed([query], { priority: "interactive" });
        const candidate = vectors[0];
        if (candidate === undefined) throw new Error("embedder returned no vector for the query");
        first = candidate;
      } catch {
        const failures = (modelWarmupFailure?.failures ?? 0) + 1;
        modelWarmupFailure = {
          failures,
          retryAt: Date.now() + warmupRetryMs(failures),
          reported: false,
        };
        increment("docs.search.semantic_background_refresh_failed");
        return;
      }

      modelWarmupFailure = null;
      warmedQuery = { source, workspaceId, query, limit, vector: first };
      try {
        await searcher.search({ source, workspaceId, query, limit });
      } catch {
        // The model produced a valid vector. A later source/index failure is
        // still a failed background refresh, but it must not poison model
        // readiness or turn the next idle query into a sticky warm-up error.
        increment("docs.search.semantic_background_refresh_failed");
      }
    })()
      .finally(() => {
        modelWarmup = null;
        modelWarmupReason = null;
      });
  }

  const searcher: SemanticSearcher & {
    settle(): Promise<void>;
    inFlightSweeps(): SemanticSweepStatus[];
    noteChanged(workspaceId: string, paths: readonly string[]): void;
  } = {
    inFlightSweeps(): SemanticSweepStatus[] {
      const statuses: SemanticSweepStatus[] = [...sweepProgress].map(([workspaceId, progress]) => ({
        workspaceId,
        docsSwept: progress.docsSwept,
        state: progress.state,
        kind: "query" as const,
      }));
      // Save-time path jobs (issue #515) report beside sweeps, from their own
      // map: a batch is listed once it is on its workspace's chain, and stops
      // being listed the moment it finishes or a sweep absorbs it.
      for (const [workspaceId, jobs] of pathJobs) {
        for (const job of jobs) {
          const state = job.state;
          if (job.cancelled || state === "pending" || state === "flushing") continue;
          statuses.push({ workspaceId, docsSwept: job.docsRead, state, kind: "paths" });
        }
      }
      return statuses;
    },

    noteChanged,

    async search({ source, workspaceId, query, limit }) {
      let queryVector: Float32Array;
      const modelState = deps.embedder.state?.();
      if (
        warmedQuery !== null &&
        warmedQuery.source === source &&
        warmedQuery.workspaceId === workspaceId &&
        warmedQuery.query === query &&
        warmedQuery.limit === limit
      ) {
        queryVector = warmedQuery.vector;
        warmedQuery = null;
      } else if (modelState !== undefined && modelState !== "ready") {
        // Preserve the authorization probe even on the fast loading answer:
        // a pinned store must fail closed before it can spend shared model or
        // indexing resources on this caller's behalf.
        const probe = await source.list({ pageSize: 1, cursor: null });
        if (!probe.ok) return probe;
        const failure = modelWarmupFailure;
        if (failure !== null) {
          const now = Date.now();
          if (!failure.reported) {
            failure.reported = true;
            // If nobody queried during the original backoff, retain one short
            // acknowledgement window. The failure must be visible at least
            // once before a later call spends resources on another worker.
            if (failure.retryAt <= now) failure.retryAt = now + 1_000;
          } else if (failure.retryAt <= now && modelWarmup === null) {
            // Keep the failure sticky while this one permitted retry runs.
            // Only a valid vector clears it; another failure advances the
            // backoff below, so polling cannot create an opaque rewarm loop.
            failure.retryAt = now + MODEL_WARMUP_RETRY_BASE_MS;
            const retryReason =
              modelWarmupReason ??
              (await deps.embedder.startupReason?.()) ??
              "model_loading";
            startModelWarmup(source, workspaceId, query, limit, retryReason);
          }
          return unavailable(warmupRetryDetail(failure.retryAt), true);
        }
        const availability = await deps.embedder.availability?.();
        if (availability?.available === false) {
          return unavailable(availability.detail, availability.retryable === true);
        }
        const reason =
          modelWarmupReason ??
          (await deps.embedder.startupReason?.()) ??
          "model_downloading";
        startModelWarmup(source, workspaceId, query, limit, reason);
        increment("docs.search.semantic_model_loading_deferred");
        return {
          ok: true,
          value: { hits: [], indexing: true, reason },
        };
      } else {
        try {
          const vectors = await deps.embedder.embed([query], { priority: "interactive" });
          const first = vectors[0];
          if (first === undefined) return unavailable("embedder returned no vector for the query");
          queryVector = first;
        } catch (err) {
          return unavailable(`embedding failed: ${describe(err)}`);
        }
      }

      // Stale-while-revalidate eligibility: a stored index in the SAME
      // embedding space. A load failure is a cold start here exactly as it is
      // in refreshIndex (which counts it when it re-reads).
      //
      // The generation is read BEFORE the load: a sweep finishing while the
      // load is in flight may have written the store underneath it (#505).
      const loadGeneration = sweepGeneration.get(workspaceId) ?? 0;
      let stored: StoredIndex | null = null;
      let loaded = false;
      try {
        stored = await deps.indexStore.load(workspaceId);
        loaded = true;
      } catch {
        stored = null;
      }
      const staleIndex = stored !== null && stored.modelId === deps.embedder.modelId ? stored : null;

      // AUTHZ PROBE, and it must come before the sweep is led: the sweep's
      // fail-closed property lives in pinned stores refusing list(), but
      // NEITHER answering path below reliably surfaces that refusal on its own
      // — the stale path can answer without ever sweeping, and the cold path
      // now returns before its sweep finishes. So this asks the caller's OWN
      // store the same question first, and a refusal propagates verbatim,
      // before any background work starts on this caller's behalf.
      //
      // Unconditional, deliberately: gating it on `staleIndex !== null` (as it
      // was when only the stale path could skip the sweep) let an unauthorized
      // cold query through as an empty success.
      const probe = await source.list({ pageSize: 1, cursor: null });
      if (!probe.ok) return probe;

      // Join an in-flight sweep for this workspace, or lead one. The
      // finally-CHAINED promise is what goes in the map, so every consumer
      // handles the same settled promise — storing the raw one and clearing
      // the entry off a separate `.finally()` would leave that derived promise
      // unhandled, turning a `source.list()` throw (which refreshIndex does
      // not catch) into an unhandledRejection on top of the caller's error.
      //
      // `expectedDim` is the LEADER's query dimensionality. Same host-level
      // embedder singleton for every caller, so it is the same number; if it
      // ever weren't, `cosine` returns 0 on a dimension mismatch, so a joiner
      // degrades to no results rather than wrong ones.
      let sweep = inFlight.get(workspaceId);

      // Issue #505: nothing to revalidate when the workspace has not moved
      // since its last settled sweep — that sweep's index IS current. Only a
      // warm workspace can skip (a cold one has nothing to answer from), and
      // only in the embedding space the record was built in.
      let unchanged = false;
      const record = settledAt.get(workspaceId);
      if (
        sweep === undefined &&
        staleIndex !== null &&
        record !== undefined &&
        record.modelId === deps.embedder.modelId &&
        record.dim === queryVector.length
      ) {
        const head = await readHead(workspaceId);
        unchanged = head !== null && head === record.head;
        // The head read yielded: another query may have led a sweep meanwhile.
        sweep = inFlight.get(workspaceId);
      }
      if (unchanged && sweep === undefined) {
        increment("docs.search.semantic_sweep_skipped_unchanged");
      } else if (sweep === undefined) {
        // This sweep reads every document, so a path batch for the workspace
        // that has not started yet is redundant (issue #515). Same synchronous
        // step as the `inFlight.set` below, so no debounce can fire between.
        absorbPathWork(workspaceId);
        const progress: { docsSwept: number; state: "queued" | "running"; newDocsEmbedded: number } = {
          docsSwept: 0,
          state: "queued",
          newDocsEmbedded: 0,
        };
        sweepProgress.set(workspaceId, progress);
        const loadedIndex = stored;
        sweep = onChain(workspaceId, async () => {
          // Hand this query's load to the sweep only if no index writer has
          // finished since it was taken (see `sweepGeneration`); otherwise the
          // sweep loads for itself. A FAILED load is never handed on —
          // refreshIndex re-reads and counts it. Decided only now that the
          // sweep HOLDS the workspace's chain (issue #515): a path job queued
          // ahead of it may have written the store since the query loaded it.
          const preloaded =
            loaded && (sweepGeneration.get(workspaceId) ?? 0) === loadGeneration
              ? { index: loadedIndex }
              : undefined;
          // Wait for a build slot BEFORE touching the store or the embedder —
          // a queued sweep must hold no workspace prose in memory, which is the
          // entire reason the gate exists.
          await acquireSlot("interactive");
          progress.state = "running";
          try {
            // Read BEFORE the sweep lists anything, and forget the old record
            // first: a sweep that fails or throws proves nothing (#505).
            settledAt.delete(workspaceId);
            const head = await readHead(workspaceId);
            const refreshed = await refreshIndex(source, deps.indexStore, deps.embedder, workspaceId, {
              expectedDim: queryVector.length,
              onDocSwept: () => {
                progress.docsSwept += 1;
              },
              onDocEmbedded: (isNew) => {
                if (isNew) progress.newDocsEmbedded += 1;
              },
              ...(deps.extraction !== undefined ? { extraction: deps.extraction } : {}),
              ...(preloaded !== undefined ? { preloaded } : {}),
            });
            if (refreshed.ok && refreshed.value.settled && head !== null) {
              settledAt.set(workspaceId, {
                head,
                modelId: deps.embedder.modelId,
                dim: queryVector.length,
              });
            }
            return refreshed;
          } finally {
            // `finally`, so a sweep that THROWS (refreshIndex does not catch a
            // `source.list` throw) still hands its slot on. A crashed build
            // must not wedge every other workspace's build forever.
            releaseSlot();
          }
        }).finally(() => {
          // Same synchronous step as the map delete, so a query that sees no
          // sweep in flight also sees this one counted.
          bumpGeneration(workspaceId);
          inFlight.delete(workspaceId);
          sweepProgress.delete(workspaceId);
        });
        inFlight.set(workspaceId, sweep);
      }

      // Detach the sweep behind the response — on EVERY path, cold included.
      // Both continuations are handled (a swallowed failure is still counted),
      // so an abandoned rejection can never surface as an unhandledRejection.
      sweep?.then(
        (refreshed) => {
          if (!refreshed.ok) increment("docs.search.semantic_background_refresh_failed");
        },
        () => {
          increment("docs.search.semantic_background_refresh_failed");
        }
      );

      if (staleIndex === null) {
        // TRULY COLD — and this query does NOT wait for the build.
        //
        // It used to. That made the first semantic query in a workspace cost a
        // full cold build (52s on a 338-doc workspace, over seven minutes on a
        // 3209-doc one) against the web's 60s budget, so on exactly the
        // workspaces semantic search is most useful for, the Related section
        // spun and then vanished — the build's own latency read to the user as
        // the feature being broken.
        //
        // Answering empty immediately is the honest shape: there is no index,
        // so there are no ranked results, and saying so in milliseconds beats
        // saying it after a timeout. The sweep started just above keeps
        // running, and the NEXT query takes the stale-while-revalidate path
        // and answers from it. Callers distinguish this from a genuine
        // no-matches answer via `inFlightSweeps()` — see searchDocs, which
        // turns it into the wire's `indexing` flag.
        increment("docs.search.semantic_cold_deferred");
        return { ok: true, value: { hits: [], indexing: true } };
      }

      // The sweep this answer is served beside (led or joined just above),
      // captured BEFORE ranking: if it finishes meanwhile, it still embedded
      // what the stale index below was missing.
      const servedBeside = sweepProgress.get(workspaceId);
      increment("docs.search.semantic_stale_served");
      const hits = await rankStaleHits(
        queryVector,
        staleIndex,
        source,
        limit,
        workspaceId,
        deps.extraction
      );
      // Issue #515 D10: a sweep that has embedded a document the index had no
      // entry for is a cold or resumed BUILD, so this answer may be missing
      // documents and says so. A warm revalidation re-embeds edited docs only,
      // and never trips it.
      const indexPartial = servedBeside !== undefined && servedBeside.newDocsEmbedded > 0;
      return { ok: true, value: { hits, ...(indexPartial ? { indexPartial: true as const } : {}) } };
    },

    async settle(): Promise<void> {
      // Loops until nothing is left: work in flight can start more work (a
      // warm-up re-runs a search; a sweep's end lets a queued path job run).
      // A batch still behind its debounce is flushed now rather than waited
      // out.
      for (;;) {
        for (const batch of [...pendingBatches.values()]) flushBatch(batch);
        const pending: Promise<unknown>[] = [
          ...(modelWarmup === null ? [] : [modelWarmup]),
          ...inFlight.values(),
          ...flushes,
          ...chains.values(),
        ];
        if (pending.length === 0) return;
        await Promise.allSettled(pending);
      }
    },
  };
  return searcher;
}

/**
 * The stale path's ranking: stored vectors decide the ORDER, but everything a
 * user could act on — the hit's continued existence, its snippet, its offset —
 * is re-read fresh, for the hit documents only.
 *
 * That split is the honesty rule of this module applied under staleness:
 * stored offsets go stale on any marker edit (see the header), so a served
 * offset must come from a fresh chunking of the file as it stands NOW, matched
 * back to the stored chunk by text hash. Three outcomes per candidate:
 *   - text found        → hit with fresh snippet + offset;
 *   - doc unreadable    → dropped (deleted docs must not haunt results);
 *   - text edited away  → dropped (ranking a doc on prose it no longer
 *                         contains is a wrong answer, not a stale one — the
 *                         background refresh re-ranks it in moments).
 *
 * `limit` bounds the fresh reads (the expensive part), not the hit list:
 * candidates past the read budget come back score-only, and `searchDocs`
 * still owns sorting and the cut, so `truncated` stays honest. A dropped
 * candidate frees its read for the next one, so a palette-sized limit
 * survives a batch of deletions.
 */
async function rankStaleHits(
  queryVector: ArrayLike<number>,
  index: StoredIndex,
  source: SearchSweepSource,
  limit: number,
  workspaceId: string,
  extraction?: DocTextExtraction
): Promise<SearchHit[]> {
  const scored: { path: string; score: number; textHash: string }[] = [];
  for (const [path, doc] of Object.entries(index.docs)) {
    let bestScore = 0;
    let bestIndex = -1;
    for (let i = 0; i < doc.chunks.length; i += 1) {
      const similarity = cosine(queryVector, (doc.chunks[i] as StoredChunk).vector);
      if (bestIndex === -1 || similarity > bestScore) {
        bestScore = similarity;
        bestIndex = i;
      }
    }
    if (bestIndex === -1) continue;
    const score = Math.max(0, Math.min(1, bestScore));
    if (score <= 0) continue;
    scored.push({ path, score, textHash: (doc.chunks[bestIndex] as StoredChunk).textHash });
  }
  // Best-first, ties by path — the same order searchDocs will impose, which is
  // what makes "enrich the top of the list" mean the top of the RESULT.
  scored.sort((a, b) => (b.score - a.score) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const hits: SearchHit[] = [];
  let enriched = 0;
  for (const candidate of scored) {
    if (enriched >= limit) {
      hits.push({ path: candidate.path, score: candidate.score });
      continue;
    }
    const read = await source.read(candidate.path, { threadContext: false });
    if (!read.ok) continue;
    let freshText: string;
    let extractedHit = false;
    const descriptor = formatDescriptorForPath(candidate.path);
    if (
      read.value.encoding === "binary" ||
      (isPointerFormat(descriptor?.format) && hasExtractor(extraction, descriptor?.format))
    ) {
      // An extracted candidate re-reads through the same extraction path the
      // sweep indexed it with — the cache (or, for a gref, the snapshot
      // service's disk cache) answers a warm doc without a fresh parse.
      if (extraction === undefined || descriptor === undefined) continue;
      const source =
        read.value.encoding === "binary"
          ? read.value.bytes
          : new TextEncoder().encode(read.value.content);
      const extracted = await runExtraction(
        extraction,
        descriptor.format,
        source,
        read.value.contentHash,
        { workspaceId, path: candidate.path }
      );
      if (!extracted.ok) continue;
      freshText = extracted.value.text;
      extractedHit = true;
    } else {
      freshText = read.value.content;
    }
    const fresh = chunkDoc(freshText).find(
      (chunk) => chunkTextHash(chunk.text) === candidate.textHash
    );
    if (fresh === undefined) continue;
    enriched += 1;
    hits.push({
      path: candidate.path,
      score: candidate.score,
      snippet: buildSnippet(fresh.text, 0),
      // Extracted hits carry no offset — see rankChunks (issue #142 D4).
      ...(extractedHit ? {} : { offset: fresh.start }),
    });
  }
  return hits;
}
