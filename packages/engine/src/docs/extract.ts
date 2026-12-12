// ---------------------------------------------------------------------------
// Text extraction seam for binary-format documents (issue #142).
//
// Binary docs (encoding: "binary" descriptor rows — .docx/.xlsx/.pptx) carry
// bytes, not prose, so the search sweeps and MCP read_doc have nothing to
// match or return. This module is the seam that turns those bytes into plain
// text: a per-format extractor REGISTRY (composed at the process entrypoints,
// exactly like the semantic searcher — see apps/daemon/src/search/compose.ts
// for why composition-at-entrypoint is load-bearing), a process-wide CACHE
// keyed by the binary contentHash, and ONE shared runner (`runExtraction`)
// consumed by the semantic sweep, the text sweep, and MCP read_doc — so the
// three surfaces cannot drift on timeout, truncation, or failure semantics.
//
// The seam lives in the ENGINE, not contracts: extractors carry parser
// dependencies, and contracts is imported by every package. No production
// extractor ships in #142 — the registry stays empty until each format's own
// issue registers one at the entrypoint — so shipped behavior for binary docs
// is unchanged (#139's skip-by-descriptor floor) until then.
// ---------------------------------------------------------------------------

import type { DocFormat } from "@draftmesh/contracts";
import { increment } from "@draftmesh/platform/obs/metrics";

/** What an extractor yields. `text` is the only field indexing consumes. */
export interface ExtractedDocText {
  /** Plain text — what the sweeps match/chunk and read_doc returns. */
  text: string;
  /** Surfaced by MCP read_doc when present. */
  title?: string;
  /** Offsets into `text`; carried for future consumers, not yet consumed. */
  sections?: { heading: string; start: number }[];
  /** Set by the RUNNER when text was cut at EXTRACT_MAX_CHARS — never by an extractor. */
  truncated?: true;
}

export interface DocTextExtractor {
  /**
   * Async by contract: a heavy parser may hop to its own worker thread (the
   * worker-embedder pattern); a trivial one may resolve synchronously. An
   * in-loop extractor that blocks past EXTRACT_TIMEOUT_MS is a bug in that
   * extractor — the timeout can only discard its result, not cancel its work.
   */
  extract(bytes: Uint8Array): Promise<ExtractedDocText>;
}

/**
 * Format-keyed extractor lookup. Instantiated once per process at the
 * entrypoints; per-format packages register there. Deliberately NOT a field on
 * the contracts `FormatDescriptor` row — that would drag every parser
 * dependency into the package everything imports.
 */
export interface ExtractorRegistry {
  register(format: DocFormat, extractor: DocTextExtractor): void;
  get(format: DocFormat): DocTextExtractor | undefined;
}

/**
 * POINTER formats (issue #147): `text`-encoding rows whose stored bytes name
 * a document held somewhere else. A `.gdoc` is a few hundred bytes of JSON
 * pointing at a Google Doc; the prose is the snapshot its extractor fetches.
 *
 * Two consequences follow from being on this list, and both are enforced
 * here rather than at the four consumers so they cannot drift:
 *
 *  - The doc takes the EXTRACTION arm despite not being binary. #142 shipped
 *    with binary as the only extractable encoding, so consumers asked "is it
 *    binary?" as a proxy for "does this host extract it?"; the proxy holds
 *    for every format except these.
 *  - Its extraction is NOT content-addressed. The pointer's bytes do not
 *    change when the document it names is edited, so `runExtraction`'s cache
 *    would pin the first result for the process lifetime. The real cache
 *    lives behind the extractor (for gref, the snapshot service's own
 *    `(fileId, modifiedTime)` disk cache).
 */
const POINTER_FORMATS: ReadonlySet<DocFormat> = new Set<DocFormat>(["gref"]);

/** Is `format` a pointer format (see POINTER_FORMATS)? */
export function isPointerFormat(format: DocFormat | undefined): boolean {
  return format !== undefined && POINTER_FORMATS.has(format);
}

/**
 * Does this host extract text for `format`? Asked INSTEAD of
 * `descriptor.encoding === "binary"` wherever a text doc might be a pointer.
 *
 * Consumers must keep gating this call on `isPointerFormat` for text docs:
 * the #142 latency guard says a markdown-only sweep never consults the
 * registry at all, and that invariant is what keeps the common corpus free of
 * per-doc extraction bookkeeping.
 */
export function hasExtractor(
  extraction: DocTextExtraction | undefined,
  format: DocFormat | undefined
): boolean {
  if (extraction === undefined || format === undefined) return false;
  return extraction.registry.get(format) !== undefined;
}

export function createExtractorRegistry(): ExtractorRegistry {
  const extractors = new Map<DocFormat, DocTextExtractor>();
  return {
    register(format, extractor) {
      extractors.set(format, extractor);
    },
    get(format) {
      return extractors.get(format);
    },
  };
}

/**
 * Why an extraction produced no text. "no_extractor" is the shipped steady
 * state (nothing registered for the format) and is never an error;
 * "extraction_failed" is a throw, timeout, or malformed result — counted and
 * logged once per content (see runExtraction).
 */
export type ExtractionFailureReason = "no_extractor" | "extraction_failed";

export type CachedExtraction = ExtractedDocText | { failed: ExtractionFailureReason };

/**
 * Process-wide extraction cache, keyed by the doc's `binaryContentHash`
 * (#139 D4: `sha256:` over exactly the stored bytes). Content-addressed, so:
 * equal bytes on any surface hit one entry; a save that changes bytes changes
 * the key and misses naturally — no invalidation protocol. Failures are
 * cached under the same key so a corrupt doc costs one parse per process
 * lifetime, not one per query, and re-tries automatically when its content
 * changes.
 */
export interface ExtractionCache {
  get(contentHash: string): CachedExtraction | undefined;
  set(contentHash: string, entry: CachedExtraction): void;
}

/**
 * Default char budget for cached extracted text: 32 Mi chars — at least 32
 * max-size (EXTRACT_MAX_CHARS) documents stay warm.
 */
export const EXTRACTION_CACHE_MAX_TOTAL_CHARS = 33_554_432;

/** Negative entries are O(1) each; bounded by count, never by the char budget. */
const MAX_FAILED_ENTRIES = 4096;

export function createExtractionCache(
  opts: { maxTotalChars?: number; maxFailedEntries?: number } = {}
): ExtractionCache {
  const maxTotalChars = opts.maxTotalChars ?? EXTRACTION_CACHE_MAX_TOTAL_CHARS;
  const maxFailedEntries = opts.maxFailedEntries ?? MAX_FAILED_ENTRIES;
  // Map iteration order is insertion order; get() re-inserts, so the first
  // key is always the least-recently-used — a plain-Map LRU.
  const positives = new Map<string, ExtractedDocText>();
  const failures = new Map<string, ExtractionFailureReason>();
  let totalChars = 0;

  return {
    get(contentHash) {
      const hit = positives.get(contentHash);
      if (hit !== undefined) {
        positives.delete(contentHash);
        positives.set(contentHash, hit);
        return hit;
      }
      const failed = failures.get(contentHash);
      if (failed !== undefined) {
        failures.delete(contentHash);
        failures.set(contentHash, failed);
        return { failed };
      }
      return undefined;
    },
    set(contentHash, entry) {
      if ("failed" in entry) {
        positives.delete(contentHash);
        failures.delete(contentHash);
        failures.set(contentHash, entry.failed);
        while (failures.size > maxFailedEntries) {
          const oldest = failures.keys().next().value as string;
          failures.delete(oldest);
        }
        return;
      }
      failures.delete(contentHash);
      const prior = positives.get(contentHash);
      if (prior !== undefined) {
        totalChars -= prior.text.length;
        positives.delete(contentHash);
      }
      positives.set(contentHash, entry);
      totalChars += entry.text.length;
      // Evict least-recently-used until within budget. The just-added entry is
      // spared even when it alone exceeds the budget — eviction only ever
      // costs a re-extract, never a wrong answer.
      while (totalChars > maxTotalChars && positives.size > 1) {
        const oldest = positives.keys().next().value as string;
        const evicted = positives.get(oldest) as ExtractedDocText;
        positives.delete(oldest);
        totalChars -= evicted.text.length;
      }
    },
  };
}

/**
 * The registry + cache pair a host composes once per process and threads to
 * every consumer (both sweeps, MCP read_doc) — the same singleton discipline
 * as the embedder and index store.
 */
export interface DocTextExtraction {
  registry: ExtractorRegistry;
  cache: ExtractionCache;
}

/**
 * Per-extraction wall-clock ceiling (the sync-runner per-op precedent). On
 * timeout the result is discarded and cached as a failure; a worker-backed
 * extractor can truly cancel, an in-loop one that blocks past this is a bug
 * in that extractor.
 *
 * KNOWN LIMIT (issue #1050): no built-in extractor is worker-backed yet, so
 * this is a Promise.race that can only stop WAITING. Synchronous inflation or
 * parsing inside `extract` keeps running after the timeout fires, and an
 * out-of-memory there takes the host process, not one extraction. What bounds
 * that work today is each format's pre-inflation declared-size gate
 * (`ooxml/zip.ts`, shared by docx, xlsx and pptx) — not this timer. Running
 * extraction in a worker_thread with `resourceLimits` is the deferred fix.
 */
export const EXTRACT_TIMEOUT_MS = 10_000;

/**
 * Hard cap on extracted text, chosen for parity with text docs: a text doc's
 * content can never exceed ~1M chars under the 1 MiB text cap, so extraction
 * must not inflate a doc's search/context footprint past what a max-size
 * markdown doc already costs. An xlsx can decompress far beyond its zip size
 * — this is the zip-bomb bound.
 */
export const EXTRACT_MAX_CHARS = 1_000_000;

export type ExtractionOutcome =
  | { ok: true; value: ExtractedDocText }
  | { ok: false; reason: ExtractionFailureReason };

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function extractWithTimeout(
  extractor: DocTextExtractor,
  bytes: Uint8Array,
  timeoutMs: number
): Promise<ExtractedDocText> {
  const work = extractor.extract(bytes);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`extraction timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      }),
    ]);
  } catch (err) {
    // A late settle of the abandoned work promise must not surface as an
    // unhandledRejection after the race has already decided.
    work.catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The one extraction path every surface shares: cache lookup → registered
 * extractor → timeout guard → shape check → truncation → cache write.
 *
 * FAILURE SEMANTICS (spec D6): never fatal. A throw, timeout, or malformed
 * result (non-string `text`) becomes a cached negative entry, one
 * `docs.search.extract_failed` increment and one operator line — at the
 * moment the entry is CREATED, so cache hits never re-count or re-log. A
 * missing extractor is not an error: no counter, no line, no cache write
 * (the O(1) registry lookup answers it fresh, and a registry populated at
 * composition time cannot change under a cached negative).
 *
 * `contentHash` is the caller's `BinaryReadResult.contentHash`
 * (binaryContentHash — sha256 over the exact stored bytes), which is what
 * makes the cache content-addressed across surfaces and saves.
 *
 * `opts.timeoutMs` is a test seam; production callers take the default.
 */
export async function runExtraction(
  extraction: DocTextExtraction,
  format: DocFormat,
  bytes: Uint8Array,
  contentHash: string,
  ctx: { workspaceId?: string; path: string },
  opts: { timeoutMs?: number } = {}
): Promise<ExtractionOutcome> {
  // A POINTER format's extraction is not content-addressed by its own bytes
  // — see POINTER_FORMATS. This cache is skipped for them entirely, positives
  // and negatives alike (a cached negative would make a reference permanently
  // textless once the connector had been down for one query).
  const cacheable = !isPointerFormat(format);
  const cached = cacheable ? extraction.cache.get(contentHash) : undefined;
  if (cached !== undefined) {
    return "failed" in cached
      ? { ok: false, reason: cached.failed }
      : { ok: true, value: cached };
  }

  const extractor = extraction.registry.get(format);
  if (extractor === undefined) return { ok: false, reason: "no_extractor" };

  let raw: ExtractedDocText | undefined;
  let failReason: string | null = null;
  try {
    raw = await extractWithTimeout(extractor, bytes, opts.timeoutMs ?? EXTRACT_TIMEOUT_MS);
  } catch (err) {
    failReason = describe(err);
  }
  if (failReason === null && typeof raw?.text !== "string") {
    failReason = "extractor returned a non-string text";
  }
  if (failReason !== null || raw === undefined) {
    if (cacheable) {
      extraction.cache.set(contentHash, { failed: "extraction_failed" });
      // Counted and logged ONCE per content, at the moment the negative entry
      // is created — cache hits never re-count or re-log.
      increment("docs.search.extract_failed", { format });
      console.error("[search] text extraction failed", {
        ...(ctx.workspaceId !== undefined ? { workspaceId: ctx.workspaceId } : {}),
        path: ctx.path,
        format,
        contentHash,
        reason: failReason ?? "extractor returned nothing",
      });
    }
    // A POINTER format has no negative cache to rate-limit the noise, and its
    // common failure — the Google connector disconnected or the token revoked
    // — is a NORMAL, documented state, not a corrupt document. Logging it
    // would mean one line and one counter per reference per query. It is
    // already surfaced honestly where it matters: `extractionUnavailable` at
    // read_doc, and the raw-pointer fallback in the text sweep.
    return { ok: false, reason: "extraction_failed" };
  }

  const truncated = raw.text.length > EXTRACT_MAX_CHARS;
  const value: ExtractedDocText = {
    text: truncated ? raw.text.slice(0, EXTRACT_MAX_CHARS) : raw.text,
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(Array.isArray(raw.sections) ? { sections: raw.sections } : {}),
    ...(truncated ? { truncated: true as const } : {}),
  };
  if (cacheable) extraction.cache.set(contentHash, value);
  return { ok: true, value };
}
