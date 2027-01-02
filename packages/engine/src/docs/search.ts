// ---------------------------------------------------------------------------
// Workspace search (SEARCH-001 Phase A), built on the sweepMarkers lineage
// (./marker-query.ts): the sweep drives an implementation's OWN list() and
// read() from the outside, so nothing is added to the DocStore interface.
// That is deliberate — the scoping decorators (grant projection, path pin)
// build stores by spreading `...store`, so a new interface method would be
// inherited un-scoped and fail OPEN. Driving list/read from outside means
// search inherits every decorator's scoping for free.
//
// `DocSweepEnumeration.listAll` is the one addition, and it is OPTIONAL for
// exactly that reason. It is a performance seam only: the fs store answers each
// `list` page with a fresh recursive walk, so paging a sweep costs one walk per
// page. Its scoping safety rests on the fallback direction — `enumerateAllDocs`
// uses `listAll` only when present, otherwise it pages `list`:
//   - pinStoreToPath builds a FRESH object literal (no spread), so a pinned
//     store has no `listAll`, and the fallback hits its `list: refused()`.
//     Fails CLOSED, which is the property that matters.
//   - scopeStoreToAgent / scopeStoreToSection spread `...store` but override
//     neither `list` nor `listAll`, so the two stay consistent by construction.
// A decorator that ever narrows `list` MUST narrow or delete `listAll` too.
//
// `sweepReads` (issue #514) is the second optional seam, and it is safe by a
// stronger rule than "remember to override it": a sweep honors it only while
// its `readsAs` IS the source's own `read` (and its pinned listing only while
// `listsAs` is the source's `listAll`). A decorator that replaces `read` —
// section scope, a path pin, a view wrapper — therefore drops back to
// per-document reads without touching the seam. See ./sweep-reads.ts.
//
// Pre-launch posture: a full workspace scan per query, no index. "name" mode
// reads nothing but the path list; "text" mode visits every document once.
// Issue #514 took the per-keystroke re-parse out of that scan without adding an
// index: HEAD is resolved once per sweep (the host's pinned `sweepReads` seam),
// and each document's marker-masked, lowercased haystack is cached by content
// address (./sweep-reads.ts `derivedFor`), so an unchanged document is matched
// without being parsed again. The sweep also honors `deps.signal`: the palette
// abandons a query on every typing pause, and the abandoned sweep now stops.
//
// Upgrade path when the scan stops being free: keep this module's signature
// and swap the body for an inverted index (path/term -> postings) maintained
// on save, with this full-scan sweep retained as the cold-start/rebuild path.
// The same seam carries Phase C: `deps.semantic` is the embedding searcher,
// absent in Phase A.
// ---------------------------------------------------------------------------

import type {
  SearchHit,
  SearchRequestBody,
  SearchResponsePage,
} from "@draftmesh/contracts";
import { SEMANTIC_NOT_AVAILABLE_DETAIL, findMarkerRegions, formatDescriptorForPath } from "@draftmesh/contracts";
import { increment } from "@draftmesh/platform/obs/metrics";
import { enumerateAllDocs } from "./doc-store.js";
import type { DocReadOptions, DocSweepEnumeration, DocResult, ReadResult, SweepListItem } from "./doc-store.js";
import {
  hasExtractor,
  isPointerFormat,
  runExtraction,
  type DocTextExtraction,
} from "./extract.js";
import { stripMarkerBytesInWindow } from "./strip-markers.js";
import { derivedFor, openSweepReads, sweepAborted, sweepYielder } from "./sweep-reads.js";
import type { PinnedSweepReader, SweepReadSeam } from "./sweep-reads.js";
import { createSpellingCorrector } from "./search-spelling.js";

/** The implementation's own list + doc read, which the sweep drives. */
export interface SearchSweepSource extends DocSweepEnumeration {
  read(path: string, opts?: DocReadOptions): Promise<DocResult<ReadResult>>;
  /** Issue #514: the host's pinned-read seam, honored per ./sweep-reads.ts. */
  sweepReads?: SweepReadSeam;
}

/** What a semantic searcher is handed for one query. */
export interface SemanticSearchQuery {
  /** The caller's own scoped store — the searcher pages it exactly as the text sweep does. */
  source: SearchSweepSource;
  /** Which workspace's embedding index this query is against (Phase C persists one per workspace). */
  workspaceId: string;
  /** Already trimmed and length-validated. */
  query: string;
  /**
   * A HINT, not a contract: an implementation may use it to bound work, but
   * must not pre-truncate — `searchDocs` sorts and cuts, which is what keeps
   * `truncated` meaningful.
   */
  limit: number;
}

/**
 * Phase C seam (embedding similarity). Phase A wires nothing here, and a
 * "semantic" request without it is rejected rather than silently downgraded to
 * a text scan — a caller that asked for meaning-matching must not be handed
 * substring hits and told they are the same thing.
 *
 * The implementation gets the same sweep source, so it can page the workspace
 * itself (or ignore it and hit a prebuilt vector store). Scores it returns are
 * 0..1; ordering/truncation is still done here, so every mode shares one.
 *
 * The Phase C implementation is `createSemanticSearcher`
 * (./semantic-index.ts) — a host-level singleton, which is why the workspace
 * arrives per query rather than being bound into the searcher.
 */
/** One index build running right now — what a health sample names (OBS-001). */
export interface SemanticSweepStatus {
  workspaceId: string;
  docsSwept: number;
  /**
   * Whether this sweep is EXECUTING or still waiting for a build slot (MT-009,
   * ADR-020 §5): cold builds are serialized deployment-wide, so a listed sweep
   * is no longer necessarily a running one. Required rather than optional
   * precisely so a reporter cannot omit it and leave "listed" reading as
   * "running" — the ambiguity the field exists to remove. `docsSwept` is
   * always 0 while `queued`.
   */
  state: "queued" | "running";
  /**
   * What is running (issue #515): `query` — a sweep a semantic query led;
   * `paths` — a save-time job re-indexing named documents, whose `docsSwept`
   * counts the paths it has read. Optional and additive: absent means
   * `query`, which is all a reporter that predates path jobs ever runs.
   */
  kind?: "query" | "paths";
}

/** One semantic answer: the ranked hits, plus why they might be empty. */
export interface SemanticSearchResult {
  hits: SearchHit[];
  /**
   * True when `hits` is empty because the workspace has NO INDEX YET — the
   * query started the build and answered without waiting for it.
   *
   * The searcher reports this rather than the caller inferring it, because it
   * cannot be inferred: a warm query also leaves a sweep in flight (the
   * stale-while-revalidate refresh), so "empty and a sweep is running" is true
   * of a warm workspace that simply matched nothing. Only the searcher knows
   * which of the two it just did.
   */
  indexing?: boolean;
  /** The model is being loaded or downloaded in the background. Retry the query. */
  reason?: "model_loading" | "model_downloading";
  /**
   * Issue #515: `hits` came from an index that a build running right now is
   * still ADDING documents to, so a relevant document may be missing. Present
   * only as true; absent on a complete index, including during the warm
   * revalidation every query runs.
   */
  indexPartial?: true;
}

export interface SemanticSearcher {
  search(query: SemanticSearchQuery): Promise<DocResult<SemanticSearchResult>>;
  /**
   * Sweeps in flight, for the daemon's health sample: a cold index build is
   * the longest-running thing this process does off the request path, and a
   * loop-delay spike is only diagnosable next to it.
   *
   * OPTIONAL because only the coalescing implementation
   * (`createSemanticSearcher`) tracks sweeps — a test stub or a future remote
   * searcher honestly has nothing to report, and the sampler treats an absent
   * method as "no sweeps".
   */
  inFlightSweeps?(): SemanticSweepStatus[];
  /**
   * Save-time door (issue #515): a host names the paths a commit changed, and
   * the searcher re-indexes them behind a debounce — only into an existing
   * index, and only while its model is already loaded. Synchronous and
   * O(paths), so it is safe inside a commit's critical section. Optional: a
   * searcher without it simply catches edits on its next query's sweep.
   */
  noteChanged?(workspaceId: string, paths: readonly string[]): void;
  /**
   * Late-binds the host's read-only workspace view that path jobs read
   * through, for a host that builds the searcher before that view exists.
   * The engine's searcher takes it as a dep instead and does not implement
   * this; a host factory that wraps it may.
   */
  bindBackgroundSource?(fn: (workspaceId: string) => Promise<SearchSweepSource | null>): void;
}

export interface SearchDeps {
  semantic?: SemanticSearcher;
  /**
   * The workspace being searched. Required WHENEVER `semantic` is wired (the
   * embedding index is per-workspace); name/text mode use it only to label
   * extraction diagnostics, because the store they are handed is already
   * resolved.
   */
  workspaceId?: string;
  /**
   * Text extraction for binary-format docs (issue #142) — the process
   * singleton, consulted by the text sweep for `encoding: "binary"` paths
   * only. Absent — or absent an extractor for the format — a binary doc is
   * skipped before the read, exactly #139's floor. Text-format paths never
   * consult it (invariant I5).
   */
  extraction?: DocTextExtraction;
  /**
   * Test seam for the text sweep's wall-clock budget (issue #228). Production
   * callers take SEARCH_SWEEP_BUDGET_MS.
   */
  sweepBudgetMs?: number;
  /**
   * The request closed (issue #514): the palette aborts a superseded query on
   * every typing pause, and without this the server kept sweeping for nobody.
   * Checked before each document; an aborted sweep answers `sweepAborted()`
   * and caches nothing partial (every cache entry is one whole document).
   */
  signal?: AbortSignal;
}

const MAX_QUERY_CHARS = 512;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** Same page size the marker sweep uses — the list call is the cheap half. */
const LIST_PAGE_SIZE = 500;

/**
 * The TEXT sweep's WALL-CLOCK BUDGET (issue #228).
 *
 * Until extraction existed, a text sweep was bounded by construction: read N
 * local files, match, done. Two things broke that. `runExtraction` bounds one
 * document at EXTRACT_TIMEOUT_MS (10s) but nothing bounds the SWEEP, and the
 * `gref` extractor (#147/#149) is network-backed — so a workspace with N cold
 * Google references could serialize N Drive round trips inside one query, each
 * up to that per-document ceiling, with no ceiling on the whole.
 *
 * #228 attacks that from both ends. The other end — warming snapshots from the
 * metadata refresh path so a query only ever reads the cache — is the real
 * fix; this is the FLOOR that holds regardless of which extractor is
 * registered next, or how slow a disk gets.
 *
 * Eight seconds, chosen against the CLIENT: the web search store arms a
 * 10-second abort on a text query (apps/web/src/workspaces/search-store.ts),
 * so a budget above that would only ever be reached after the caller had
 * already given up. Eight leaves room to sort, serialize and travel.
 *
 * STOPPING IS HONEST, NOT SILENT: the hits found so far are returned with
 * `partial: true` and the count of documents never reached, so a client can
 * say "some documents were not searched" rather than presenting a prefix of
 * the workspace as the whole of it. Unlike the semantic sweep there is nothing
 * to resume — a text query keeps no state between calls — which is exactly why
 * saying so on the wire is the whole of the fix here.
 *
 * "name" mode is NOT budgeted: it reads nothing, runs on every keystroke, and
 * a deadline there could only ever report a false `partial`.
 */
export const SEARCH_SWEEP_BUDGET_MS = 8_000;
const SNIPPET_CHARS = 160;
/** How much of the snippet window sits BEFORE the match. */
const SNIPPET_LEAD = 40;

/** Characters after which the next character starts a new path/name segment. */
const SEGMENT_SEPARATORS = new Set(["/", "-", "_", ".", " "]);

// Fuzzy-name point budget, per matched character.
const POINT_BASE = 1;
const POINT_CONSECUTIVE = 3;
const POINT_SEGMENT_START = 4;
const POINT_BASENAME = 2;
const POINT_MAX = POINT_BASE + POINT_CONSECUTIVE + POINT_SEGMENT_START + POINT_BASENAME;

function bad(detail: string): DocResult<never> {
  return { ok: false, error: { code: "bad_request", detail } };
}

/**
 * VSCode-palette style fuzzy match of `query` against a full workspace-relative
 * path: every query character must appear in order (a subsequence), and each
 * matched character earns points for being part of a consecutive run, for
 * starting a path/word segment, and for landing in the basename rather than a
 * parent directory.
 *
 * Returns null when the path is not a match at all — a matched path always
 * scores strictly above 0, so null is the ONLY "no match" signal. The result is
 * normalized to 0..1 by the per-character point ceiling, which keeps scores
 * comparable across paths of different lengths.
 */
export function scoreFuzzyName(path: string, query: string): number | null {
  const hay = path.toLowerCase();
  // Spaces are typing noise in a palette query ("api doc" should match
  // "api/doc.md"), not characters to find.
  const needle = query.toLowerCase().replace(/\s+/gu, "");
  if (needle === "" || hay === "") return null;

  const basenameStart = hay.lastIndexOf("/") + 1;
  let points = 0;
  let previous = -2;
  let from = 0;

  for (const ch of needle) {
    const at = hay.indexOf(ch, from);
    if (at === -1) return null;
    let earned = POINT_BASE;
    if (at === previous + 1) earned += POINT_CONSECUTIVE;
    if (at === 0 || SEGMENT_SEPARATORS.has(hay[at - 1] as string)) earned += POINT_SEGMENT_START;
    if (at >= basenameStart) earned += POINT_BASENAME;
    points += earned;
    previous = at;
    from = at + 1;
  }

  return points / (needle.length * POINT_MAX);
}

/**
 * Search matches the document's PROSE, not DraftMesh's own bookkeeping. A
 * marker is an inline `<!-- @draftmesh{…} -->` span carrying comment bodies,
 * replies, quotes and author names; matching it would let a term the prose never
 * says satisfy the AND gate, inflate `matchCount`, and anchor a snippet on
 * serialized JSON. So marker spans are blanked out — replaced, character for
 * character, by spaces — before matching.
 *
 * Length-preserving is the whole point: every offset below is still an index
 * into `content` exactly as `ReadResult.content` returned it, so the web app's
 * reveal logic needs no translation. Spaces are a safe filler because terms are
 * whitespace-split and therefore can never contain (or match across) one.
 *
 * NARROWER THAN "every HTML comment": an ordinary `<!-- note to self -->` is
 * prose the author wrote and stays searchable. Hence `findMarkerRegions` rather
 * than `findCommentRegions`.
 *
 * Exported because semantic chunking (./semantic-index.ts) masks by the same
 * rule for the same reason — two implementations of "what counts as prose"
 * would drift, and text mode and semantic mode would disagree about what a
 * document says.
 */
export function maskMarkers(content: string): string {
  const regions = findMarkerRegions(content);
  if (regions.length === 0) return content;
  let masked = "";
  let at = 0;
  for (const region of regions) {
    masked += content.slice(at, region.start);
    masked += " ".repeat(region.end - region.start);
    at = region.end;
  }
  return masked + content.slice(at);
}

/**
 * Case-insensitive content match. A multi-word query is an AND: every term must
 * occur somewhere in the document's prose, or there is no match at all. The
 * offsets returned are the non-overlapping occurrences of the FIRST term only —
 * it is the term the caller typed first and the one the snippet/reveal is
 * anchored on; reporting a merged multi-term offset list would make `matchCount`
 * meaningless.
 *
 * DraftMesh marker spans are excluded from matching entirely (see
 * `maskMarkers`): they satisfy no term, contribute no offset, and count toward
 * no `matchCount`.
 *
 * Offsets are JS string (UTF-16 code unit) indices into `content` exactly as
 * `ReadResult.content` returned it — NOT byte offsets, and not offsets into
 * some markers-stripped projection — so they can be handed straight to the
 * web app's reveal logic.
 */
export function findTextMatches(content: string, query: string): { offset: number }[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [];
  return matchesInHaystack(searchHaystack(content), terms);
}

/** The whitespace-split, lowercased terms `findTextMatches` ANDs together. */
function queryTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/u).filter((t) => t !== "");
}

/**
 * What a query is matched against — the one per-document derivation the text
 * sweep caches by content address (issue #514), so it has exactly one
 * definition. Mask first, lowercase second: toLowerCase() is not
 * length-preserving for every code point, so masking a lowercased string could
 * slide the spans.
 */
function searchHaystack(content: string): string {
  return maskMarkers(content).toLowerCase();
}

/** `findTextMatches` over an already-derived haystack. `terms` is non-empty. */
function matchesInHaystack(hay: string, terms: readonly string[]): { offset: number }[] {
  if (!terms.every((term) => hay.includes(term))) return [];

  const first = terms[0] as string;
  const offsets: { offset: number }[] = [];
  let at = hay.indexOf(first);
  while (at !== -1) {
    offsets.push({ offset: at });
    at = hay.indexOf(first, at + first.length);
  }
  return offsets;
}

function isSpace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/u.test(ch);
}

/**
 * ~160 characters of context around `offset`, trimmed inward to whitespace so
 * the snippet never starts or ends mid-word, with internal runs of whitespace
 * (including the newlines that make raw markdown unreadable in a result row)
 * collapsed to single spaces. Truncation is silent — no ellipsis — because the
 * caller decides how a clipped snippet is presented.
 *
 * INVARIANT: the snippet always contains the match — EXCEPT where the match
 * itself sits inside a HIDDEN html comment, whose bytes are removed on the way
 * out (see below) and can therefore take the match with them. Word-boundary
 * trimming is adopted only when it actually lands on whitespace — a window with
 * no whitespace on that side (minified `.html`, a long URL, a base64 data URI)
 * is returned untrimmed rather than collapsed to the empty string.
 *
 * MARKER BYTES NEVER REACH THE RESULT ROW (issue #208 part D). The ⌘K palette
 * showed `… same file in the same minute. <!--` because the window is cut at
 * fixed character counts, so it can hold a whole `<!-- @draftmesh… -->`
 * envelope OR a fragment clipped at either edge. All three go — and the clipped
 * cases are decided from the WHOLE document (`stripMarkerBytesInWindow`), never
 * inferred from the fragment. That distinction is the difference between
 * removing marker bytes and eating prose: `the pipeline goes source --> parse
 * --> render` contains an arrow and no marker, and a fragment-shaped guess
 * would have thrown away every word before it.
 *
 * Holding the document is necessary but NOT sufficient, and the second half of
 * that cost us a round: comment REGIONS are not marker bytes, because
 * `findCommentRegions` pairs any `<!--` with the next `-->` anywhere later. A
 * `<!--` typed as prose or inside a code span opened a false region that ran
 * across ~196 bytes of real procedure text on the project's own
 * `acceptance/acceptance_comments.md` — and blanking it took the ⌘K match with
 * it. `stripMarkerBytesInWindow` therefore intersects those regions with the
 * bytes markdown actually parsed as `html`, which is the same narrowing the
 * render path applies (`apps/web/src/ui/markdown-strip.ts`).
 *
 * The hit's `offset` stays a RAW content offset — it is what the client scrolls
 * to — and only the text shown changes. A window that was nothing BUT marker
 * bytes correctly yields an empty snippet.
 */
export function buildSnippet(content: string, offset: number): string {
  const clamped = Math.max(0, Math.min(offset, content.length));
  const windowStart = Math.max(0, clamped - SNIPPET_LEAD);
  const windowEnd = Math.min(content.length, windowStart + SNIPPET_CHARS);
  let start = windowStart;
  let end = windowEnd;

  if (start > 0 && !isSpace(content[start - 1])) {
    let s = start;
    while (s < clamped && !isSpace(content[s - 1])) s += 1;
    if (isSpace(content[s - 1])) start = s;
  }
  if (end < content.length && !isSpace(content[end])) {
    let e = end;
    while (e > clamped && !isSpace(content[e])) e -= 1;
    if (isSpace(content[e])) end = e;
  }
  if (start >= end) {
    start = windowStart;
    end = windowEnd;
  }

  return stripMarkerBytesInWindow(content, start, end)
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Text-mode score: a bounded, strictly increasing function of the match count,
 * so a document mentioning the query five times outranks one mentioning it
 * once without any single document ever reaching 1.0 (which would falsely read
 * as a perfect match).
 */
function textScore(matchCount: number): number {
  return 1 - 1 / (1 + matchCount);
}

/**
 * Full-workspace search sweep over an implementation's own list/read.
 *
 * "name" mode NEVER calls read() — it is path-only by construction, which is
 * what makes it cheap enough to run on every keystroke. "text" mode reads each
 * document once; an unreadable one (e.g. payload_too_large) is skipped, never a
 * sweep failure, exactly as in sweepMarkers.
 *
 * Ranking is global: every match across every page is collected, then sorted by
 * score descending (ties broken by path ascending, so results are stable), and
 * only then truncated to `limit`. Truncating per page would make the returned
 * set depend on list order rather than relevance.
 */
export async function searchDocs(
  source: SearchSweepSource,
  req: SearchRequestBody,
  deps?: SearchDeps
): Promise<DocResult<SearchResponsePage>> {
  const query = req.query.trim();
  if (query.length < 1) return bad("query must not be empty");
  if (query.length > MAX_QUERY_CHARS) return bad(`query must be at most ${MAX_QUERY_CHARS} characters`);

  if (req.mode !== "name" && req.mode !== "text" && req.mode !== "semantic") {
    return bad(`unknown search mode: ${String(req.mode)}`);
  }

  let limit = DEFAULT_LIMIT;
  if (req.limit !== undefined) {
    if (!Number.isInteger(req.limit) || req.limit < 1 || req.limit > MAX_LIMIT) {
      return bad(`limit must be an integer between 1 and ${MAX_LIMIT}`);
    }
    limit = req.limit;
  }

  const prefix = (req.folder ?? "").replace(/\/+$/u, "");
  const inFolder = (path: string): boolean => prefix === "" || path.startsWith(`${prefix}/`);

  let hits: SearchHit[] = [];
  let correctedQuery: string | null = null;
  let indexPartial = false;
  if (req.mode === "semantic") {
    const semantic = deps?.semantic;
    if (semantic === undefined) return bad(SEMANTIC_NOT_AVAILABLE_DETAIL);
    const workspaceId = deps?.workspaceId;
    if (workspaceId === undefined) {
      // Composition bug, not caller error: a host that wired a searcher must
      // also say WHICH workspace is being searched (the index is per-workspace).
      // 500 rather than 400 so it never reads as "fix your request".
      return {
        ok: false,
        error: { code: "server_error", detail: "semantic search is misconfigured: no workspace id" },
      };
    }
    const result = await semantic.search({ source, workspaceId, query, limit });
    if (!result.ok) return result;
    hits = result.value.hits.filter((hit) => inFolder(hit.path));
    // Forwarded verbatim to the wire: an empty answer because the index is
    // still building is a different thing from an empty answer because nothing
    // matched, and only the client can act on the difference.
    if (result.value.indexing === true) {
      increment("docs.search");
      return {
        ok: true,
        value: {
          mode: req.mode,
          hits: [],
          truncated: false,
          indexing: true,
          ...(result.value.reason !== undefined ? { reason: result.value.reason } : {}),
        },
      };
    }
    indexPartial = result.value.indexPartial === true;
  }

  let notSearched = 0;
  if (req.mode !== "semantic") {
    if (deps?.signal?.aborted === true) return sweepAborted();
    const startedAt = Date.now();
    let swept = await sweep(source, req.mode, query, inFolder, deps);
    if (!swept.ok) return swept;
    // Only after a COMPLETE sweep found nothing: a partial one can't say that a
    // word is unknown. All passes share the one wall-clock budget.
    if (req.mode === "text" && req.correctTypos === true && swept.value.hits.length === 0 && swept.value.notSearched === 0) {
      const budget = deps?.sweepBudgetMs ?? SEARCH_SWEEP_BUDGET_MS;
      const remaining = (): SearchDeps => ({ ...deps, sweepBudgetMs: startedAt + budget - Date.now() });
      const corrected = await correctQuery(source, query, inFolder, remaining());
      if (!corrected.ok) return corrected;
      if (corrected.value !== null) {
        const again = await sweep(source, "text", corrected.value, inFolder, remaining());
        if (!again.ok) return again;
        if (again.value.hits.length > 0) {
          correctedQuery = corrected.value;
          swept = again;
        }
      }
    }
    hits = swept.value.hits;
    notSearched = swept.value.notSearched;
  }

  hits.sort((a, b) => (b.score - a.score) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const truncated = hits.length > limit;

  increment("docs.search");
  return {
    ok: true,
    value: {
      mode: req.mode,
      hits: hits.slice(0, limit),
      truncated,
      // Present ONLY when the budget actually bit: a `partial: false` on every
      // ordinary response would train clients (and readers of the wire) to
      // ignore the field, and the older-daemon shape is "absent".
      ...(notSearched > 0 ? { partial: true as const, notSearched } : {}),
      // Semantic mode only (issue #515), and present only as true, for the
      // same reason as `partial` above.
      ...(indexPartial ? { indexPartial: true as const } : {}),
      ...(correctedQuery !== null ? { correctedQuery } : {}),
    },
  };
}

/** What one sweep produced, plus how much of the workspace it never reached. */
interface SweepResult {
  hits: SearchHit[];
  /** 0 on a complete sweep; the count of unread documents when the budget bit. */
  notSearched: number;
}

/** One text document's haystack, derived once per content address (issue #514). */
function cachedHaystack(reader: PinnedSweepReader, path: string, key: string | undefined, content: string): string {
  return derivedFor("search.haystack", reader.scope, path, key, () => {
    const derived = searchHaystack(content);
    return { value: derived, bytes: derived.length * 2 };
  });
}

/**
 * The query with each word the workspace never uses replaced by the closest one
 * it does, or null when there is nothing to correct or a word has no close
 * neighbour. Reads the same cached haystacks the sweep just matched against.
 */
async function correctQuery(
  source: SearchSweepSource,
  query: string,
  inFolder: (path: string) => boolean,
  deps: SearchDeps
): Promise<DocResult<string | null>> {
  const corrector = createSpellingCorrector(queryTerms(query));
  if (!corrector.worthTrying) return { ok: true, value: null };
  const { reader, listAll } = await openSweepReads(source);
  const all = listAll !== undefined ? await listAll() : await enumerateAllDocs(source, LIST_PAGE_SIZE);
  if (!all.ok) return all;
  const deadline = Date.now() + (deps.sweepBudgetMs ?? SEARCH_SWEEP_BUDGET_MS);
  const yieldLoop = sweepYielder();
  for (const doc of all.value) {
    await yieldLoop();
    if (deps.signal?.aborted === true) return sweepAborted();
    if (Date.now() >= deadline) return { ok: true, value: null };
    if (!inFolder(doc.path) || formatDescriptorForPath(doc.path)?.encoding === "binary") continue;
    const loaded = await reader.load(doc.path);
    if (!loaded.ok || loaded.value.text === null) continue;
    corrector.read(cachedHaystack(reader, doc.path, loaded.value.key, loaded.value.text));
  }
  return { ok: true, value: corrector.corrected() };
}

async function sweep(
  source: SearchSweepSource,
  mode: "name" | "text",
  query: string,
  inFolder: (path: string) => boolean,
  deps?: SearchDeps
): Promise<DocResult<SweepResult>> {
  const hits: SearchHit[] = [];
  const signal = deps?.signal;
  // Text mode pins HEAD once for the whole sweep (issue #514); name mode reads
  // nothing, so it opens no reader and enumerates exactly as before.
  let reader: PinnedSweepReader | null = null;
  let pinnedList: (() => Promise<DocResult<SweepListItem[]>>) | undefined;
  if (mode === "text") {
    const opened = await openSweepReads(source);
    reader = opened.reader;
    pinnedList = opened.listAll;
  }
  const all = pinnedList !== undefined ? await pinnedList() : await enumerateAllDocs(source, LIST_PAGE_SIZE);
  if (!all.ok) return all;
  const docs = all.value.filter((doc) => inFolder(doc.path));
  const terms = queryTerms(query);
  // See SEARCH_SWEEP_BUDGET_MS. "name" mode reads nothing, so it is never
  // budgeted — an unreachable deadline rather than a branch at every document.
  const budgetMs = deps?.sweepBudgetMs ?? SEARCH_SWEEP_BUDGET_MS;
  const deadline = mode === "text" ? Date.now() + budgetMs : Number.POSITIVE_INFINITY;
  let reached = 0;
  // #1642: the pinned reader resolves from memory, so without this a text
  // sweep over a cold workspace held the loop for every document's masking.
  const yieldLoop = mode === "text" ? sweepYielder() : null;
  for (const doc of docs) {
    if (yieldLoop !== null) await yieldLoop();
    // A closed request (issue #514) stops before the next document — checked
    // ahead of the budget so an abandoned sweep never logs as a slow one.
    if (signal?.aborted === true) return sweepAborted();
    // Checked BEFORE the work, not after, and once per document rather than
    // inside the arms: what the budget must prevent is STARTING another
    // read-plus-extract cycle, which is the step that can block on a network.
    // `docs` is materialized, so what remains is exact.
    if (Date.now() >= deadline) {
      increment("docs.search.sweep_budget_exhausted");
      console.error("[search] text sweep stopped at its budget", {
        ...(deps?.workspaceId !== undefined ? { workspaceId: deps.workspaceId } : {}),
        budget_ms: budgetMs,
        docs_searched: reached,
        docs_not_searched: docs.length - reached,
      });
      return { ok: true, value: { hits, notSearched: docs.length - reached } };
    }
    reached += 1;
    if (mode === "name" || reader === null) {
      const score = scoreFuzzyName(doc.path, query);
      if (score !== null) hits.push({ path: doc.path, score });
      continue;
    }
    // Binary-format docs are searchable only through the extraction seam
    // (issue #142): with a registered extractor the sweep reads the bytes and
    // matches over extracted text; without one the doc is skipped by
    // DESCRIPTOR, before the read, so a sweep never pays for bytes it cannot
    // use (#139's floor). Hits carry snippet + matchCount but never `offset` —
    // extracted-text offsets index a string no surface can reveal.
    const descriptor = formatDescriptorForPath(doc.path);
    if (descriptor?.encoding === "binary") {
      const extraction = deps?.extraction;
      if (extraction === undefined || extraction.registry.get(descriptor.format) === undefined) {
        increment("docs.search.doc_skipped");
        continue;
      }
      const loaded = await reader.load(doc.path);
      const read = loaded.ok ? loaded.value.read() : null;
      if (read === null || read.encoding !== "binary") {
        increment("docs.search.doc_skipped");
        continue;
      }
      const extracted = await runExtraction(
        extraction,
        descriptor.format,
        read.bytes,
        read.contentHash,
        {
          ...(deps?.workspaceId !== undefined ? { workspaceId: deps.workspaceId } : {}),
          path: doc.path,
        }
      );
      if (!extracted.ok) {
        // Failed extraction skips the doc exactly like an unreadable one —
        // never a sweep failure (spec #142 D6).
        increment("docs.search.doc_skipped");
        continue;
      }
      const matches = findTextMatches(extracted.value.text, query);
      if (matches.length === 0) continue;
      const offset = (matches[0] as { offset: number }).offset;
      hits.push({
        path: doc.path,
        score: textScore(matches.length),
        snippet: buildSnippet(extracted.value.text, offset),
        matchCount: matches.length,
      });
      continue;
    }
    const loaded = await reader.load(doc.path);
    if (!loaded.ok) {
      // Unreadable doc (e.g. payload_too_large) — skip, don't fail the sweep.
      increment("docs.search.doc_skipped");
      continue;
    }
    const sweepDoc = loaded.value;
    const content = sweepDoc.text;
    if (content === null) continue;

    // A TEXT doc whose format has a registered extractor (issues #147 + #149:
    // `gref`, where the stored bytes are a pointer and the prose is the
    // snapshot the extractor fetches) also matches over the EXTRACTED text.
    //
    // STRICTLY ADDITIVE, in both directions. Extraction FAILING is not a skip
    // — the raw pointer is still searched below, so a disconnected Google
    // connector never makes a reference less findable than it was. And
    // extraction SUCCEEDING without a match is not a skip either: a reference
    // stays findable by the words in its own file (its URL, its Drive id, the
    // stored owner) exactly as it was before snapshots, which the extracted
    // text does not contain. Unlike the binary arm, the pointer really is
    // text, so there is always something honest to fall through to.
    const textExtraction = deps?.extraction;
    if (
      descriptor !== undefined &&
      isPointerFormat(descriptor.format) &&
      hasExtractor(textExtraction, descriptor.format)
    ) {
      // The full read (for its contentHash) only on this arm — the plain text
      // arm below never needs the marker parse it costs.
      const read = sweepDoc.read();
      const extracted = await runExtraction(
        textExtraction as DocTextExtraction,
        descriptor.format,
        new TextEncoder().encode(content),
        read.contentHash,
        {
          ...(deps?.workspaceId !== undefined ? { workspaceId: deps.workspaceId } : {}),
          path: doc.path,
        }
      );
      if (extracted.ok) {
        const found = findTextMatches(extracted.value.text, query);
        if (found.length > 0) {
          const at = (found[0] as { offset: number }).offset;
          hits.push({
            path: doc.path,
            score: textScore(found.length),
            snippet: buildSnippet(extracted.value.text, at),
            // No `offset`: extracted-text offsets index a string no surface can
            // reveal — the same rule the binary arm follows (#142 D4).
            matchCount: found.length,
          });
          continue;
        }
      }
    }

    if (terms.length === 0) continue;
    const hay = cachedHaystack(reader, doc.path, sweepDoc.key, content);
    const matches = matchesInHaystack(hay, terms);
    if (matches.length === 0) continue;
    const offset = (matches[0] as { offset: number }).offset;
    hits.push({
      path: doc.path,
      score: textScore(matches.length),
      snippet: buildSnippet(content, offset),
      offset,
      matchCount: matches.length,
    });
  }

  return { ok: true, value: { hits, notSearched: 0 } };
}
