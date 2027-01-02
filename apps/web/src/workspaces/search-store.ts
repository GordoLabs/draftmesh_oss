// Command-palette search state machine (SEARCH Phase B + Phase C semantic).
//
// THREE INDEPENDENT HALVES (thirds), one state object:
//
//   nameHits  — computed SYNCHRONOUSLY, client-side, on every keystroke from a
//               caller-supplied doc list (the palette hands over the drained
//               `DocsState.docs`; docs-store loads ALL of a workspace's files
//               when it opens, so the list is already in memory). Zero network,
//               zero latency. See ./fuzzy-name.ts — a deliberate copy of the
//               engine's scorer, kept in lockstep so local ranking matches
//               mode:"name" on the wire.
//
//   textState — a 200ms-debounced POST /v1/workspaces/{ws}/search with
//               mode:"text". Skipped entirely below MIN_TEXT_QUERY_CHARS,
//               because a 1-character content scan reads every file in the
//               workspace to match essentially everything.
//
//   semanticState — a SEPARATE, slower-debounced (500ms) POST with
//               mode:"semantic", gated at MIN_SEMANTIC_QUERY_CHARS. It is a
//               different shape of query from the text sweep: the first one in
//               a workspace makes the host build an embedding index over every
//               document, which is why it gets its own longer debounce AND its
//               own much longer request timeout (see SEMANTIC_TIMEOUT_MS).
//
// The halves never gate each other. A text search that fails — daemon down,
// error envelope, garbage body — leaves `nameHits` exactly as computed. The
// palette must keep showing instant path matches while the content search is
// loading, failed, or disabled. A semantic search that fails leaves BOTH of the
// other halves untouched and is never rendered as an error at all (see
// SearchSemanticState).
//
// Stale-drop: a generation counter increments on every query change and on
// reset(); an in-flight response from an older generation returns without
// touching state (and the superseded request is aborted). Identical to
// docs-store.
//
// RE-ENTRY GUARD: docs-store drains pages while the palette is open, so each
// committed page re-renders the palette, which calls setQuery again with the
// SAME query and a longer docs array. That must NOT restart the debounce timer
// — otherwise a long drain starves the text search forever. Same ws + same
// trimmed query recomputes nameHits and returns, touching neither the timer,
// the in-flight request, nor the generation.
//
// Telemetry: opaque ws id, mode, latency, bucketed hit count, outcome. NEVER
// the query text (it is document prose the user typed) and NEVER a file path.

import {
  SEMANTIC_NOT_AVAILABLE_DETAIL,
  isErrorEnvelope,
  type DocListItem,
  type SearchHit,
  type SearchResponsePage,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import {
  bucketDocCount,
  noopTelemetry,
  type TagsFor,
  type Telemetry,
  type WebTelemetryEvent,
} from "../connection/telemetry";
import { rankNameHits } from "./fuzzy-name";
import type { ListFailure } from "./list-failure";

/** Below this many characters a text search is not worth a full-workspace read. */
export const MIN_TEXT_QUERY_CHARS = 2;
/** Keystroke coalescing window for the text-mode POST. */
export const TEXT_DEBOUNCE_MS = 200;
/**
 * Semantic search is a "did you mean this idea" query, not a substring scan —
 * two characters carry no meaning to embed, and the request is far more
 * expensive than the text sweep, so it starts one character later.
 */
export const MIN_SEMANTIC_QUERY_CHARS = 3;
/**
 * Slower than the text debounce on purpose: semantic is the expensive half, and
 * a user still mid-word gains nothing from a query that will be superseded.
 */
export const SEMANTIC_DEBOUNCE_MS = 500;
/**
 * The FIRST semantic query in a workspace makes the host build an embedding
 * index over every document, which can legitimately take tens of seconds on a
 * large workspace. The 10s text timeout would abort that build's response and
 * make semantic search look permanently unavailable on exactly the workspaces
 * it matters most for, so this call — and ONLY this call — gets 60s.
 */
export const SEMANTIC_TIMEOUT_MS = 60000;

export type SearchTextState =
  | { status: "idle" }
  | { status: "loading" }
  | {
      status: "loaded";
      hits: SearchHit[];
      /**
       * More documents matched than `limit` returned. The endpoint provides
       * this deliberately as the "narrow your query" cue — there is no cursor.
       */
      truncated: boolean;
      /**
       * The sweep ran out of its wall-clock budget before it read every
       * document (issue #228), so these hits come from a PREFIX of the
       * workspace. Absent/false on an ordinary complete sweep.
       *
       * Kept separate from `truncated` all the way to the render, because the
       * two ask the user for opposite things: `truncated` means "narrow the
       * query", `partial` means "the query was fine, try again". Collapsing
       * them would put a suggestion on screen that cannot work.
       */
      partial?: boolean;
      /** Nothing matched as typed; `hits` are for this corrected query. */
      correctedQuery?: string;
      /** How many documents were never reached. Only meaningful with `partial`. */
      notSearched?: number;
    }
  | { status: "failed"; failure: ListFailure };

/**
 * The semantic half, deliberately NARROWER than SearchTextState.
 *
 * EVERY failure collapses into a single `unavailable`: the 400 a host without
 * the feature wired returns, the 501 `feature_unavailable` a host with no
 * embedding model returns, an unreachable daemon, a garbage body, a response in
 * the wrong mode. Semantic results are a bonus lane on top of two halves that
 * already answered — there is nothing here for a user to act on, so the
 * palette renders no banner and no retry: the section is simply absent.
 *
 * This is intent, not laziness. A `failed` variant carrying a ListFailure
 * nobody reads would invite someone to wire an error banner to it, and an error
 * banner for "this host has no embedding model" is noise on every keystroke.
 *
 * The one thing `unavailable` may carry is a `reason` — see the variant. It
 * is a fact about the host, not an error, and the palette only ever uses it
 * to finish a sentence the Documents section was already saying.
 */
export type SearchSemanticState =
  | { status: "idle" }
  | { status: "loading" }
  | {
      status: "loaded";
      hits: SearchHit[];
      truncated: boolean;
      /**
       * Issue #515: the hits were ranked from an index that is still being
       * built, so a relevant document may be missing. Present only as true;
       * the palette says "Still indexing" under a non-empty Related list.
       */
      indexPartial?: true;
    }
  /**
   * The workspace's embedding index is still being built, so there is nothing
   * to rank YET — distinct from `loaded` with no hits, which means the index
   * exists and genuinely matched nothing.
   *
   * This is the one unhappy-ish state the palette DOES render, and the reason
   * is the same one that keeps every other one silent: it is the only one the
   * user can act on, by searching again shortly.
   */
  | { status: "indexing" }
  | {
      status: "unavailable";
      /**
       * The host itself said so, and in which of its two voices (issue #287).
       * Both are the host's own statement handed back through the same door
       * an agent uses, so both are the ONE flavour of `unavailable` the
       * palette puts into words: "No text matches." alone, on a host whose
       * own door just said semantic search is not available, is a lie of
       * omission.
       *
       *   - `not_wired` — the engine's 400 whose `detail` is exactly
       *     `SEMANTIC_NOT_AVAILABLE_DETAIL`: a host composed without a
       *     semantic searcher. Only reachable on a host built that way (test
       *     harnesses, the e2e daemon) — every shipped composition wires one.
       *   - `model_unavailable` — the 501 `feature_unavailable` envelope: the
       *     host has semantic search wired but cannot embed right now (no
       *     model, a failed load — see apps/daemon/src/search/local-embedder.ts,
       *     whose detail is written to be read in a palette footer). This is
       *     what a shipped host actually answers, so without it the sentence
       *     would only ever finish on a harness.
       *
       * Absent for everything else that collapses here — an unreachable
       * daemon, an abort, a garbage body, a 400 with any other detail, a 501
       * without a real envelope. None of those is the host stating anything,
       * so none may be rendered as if it were. Still no banner and no retry
       * either way.
       */
      reason?: SemanticUnavailableReason;
    };

/** See the `unavailable` variant of SearchSemanticState. */
export type SemanticUnavailableReason = "not_wired" | "model_unavailable";

/**
 * Which of the host's two capability statements a non-2xx semantic answer is,
 * or undefined when it is neither — i.e. a failure to stay silent about.
 */
function semanticUnavailableReason(status: number, body: unknown): SemanticUnavailableReason | undefined {
  if (!isErrorEnvelope(body)) return undefined;
  if (status === 400 && body.detail === SEMANTIC_NOT_AVAILABLE_DETAIL) return "not_wired";
  if (status === 501 && body.code === "feature_unavailable") return "model_unavailable";
  return undefined;
}

/**
 * Which SERVER lanes a `setQuery` call may fire. Absent (and each absent field)
 * means enabled — the desktop palette passes nothing and runs all three halves.
 *
 * A disabled lane is not merely unrendered: no timer is armed and no request is
 * made. That distinction is the whole point on a phone, where the semantic lane
 * would otherwise arm a POST with a SIXTY-SECOND abort budget on every third
 * keystroke, and the text lane would read every file in the workspace before
 * the user has asked for anything but a filename.
 */
export interface SearchLanes {
  text?: boolean;
  semantic?: boolean;
  /** Search only under this folder. The caller passes `docs` already narrowed to it. */
  folder?: string;
}

export interface SearchState {
  /** Workspace the current results belong to; null before the first setQuery. */
  ws: string | null;
  /** The raw query as typed (untrimmed) — the palette renders it verbatim. */
  query: string;
  /** Client-side path matches. Always current, never cleared by a text failure. */
  nameHits: SearchHit[];
  textState: SearchTextState;
  /** Independent of textState in every direction — see SearchSemanticState. */
  semanticState: SearchSemanticState;
}

export interface SearchStore {
  getState(): SearchState;
  subscribe(listener: () => void): () => void;
  /**
   * Record a query for `ws` and rank `docs` against it synchronously, then
   * schedule the debounced text search.
   *
   * `docs` is the caller's already-drained document list — this store never
   * fetches it. Never rejects, never throws.
   *
   * `lanes` opts a caller OUT of the server lanes (both default on, which is
   * the desktop palette's behaviour verbatim). It is a PER-CALL argument rather
   * than a constructor dep because "also search inside the documents" is a
   * per-query intent on the mobile surface, not a property of the store; and it
   * participates in the re-entry key below, so turning a lane on for a query
   * already typed really does issue the request.
   */
  setQuery(
    ws: string,
    query: string,
    docs: readonly DocListItem[],
    lanes?: SearchLanes
  ): void;
  /**
   * Clear everything and cancel work in flight — call when the palette closes.
   * Aborts the pending request and drops the pending debounce timer.
   */
  reset(): void;
  /**
   * Resolves when no text request is in flight. Test seam (and a safe thing for
   * a caller to await): it waits out an IN-FLIGHT request, but NOT the debounce
   * timer — advance/await the timer first, then await this.
   *
   * TEXT ONLY. The semantic half has its own settle seam so a test can hold one
   * lane in flight while the other lands — which is the only way to assert the
   * two really are independent.
   */
  whenSettled(): Promise<void>;
  /** whenSettled's semantic twin. Waits out an in-flight semantic request. */
  whenSemanticSettled(): Promise<void>;
}

export interface SearchStoreDeps {
  request: DaemonRequest;
  telemetry?: Telemetry;
  /** Abort the text-search call after this many ms (default 10000). */
  timeoutMs?: number;
  /**
   * Abort the SEMANTIC call after this many ms (default SEMANTIC_TIMEOUT_MS =
   * 60000). Deliberately a separate dep from `timeoutMs`: the first semantic
   * query builds a server-side index, and widening the text timeout to match
   * would make a dead daemon take a minute to report itself.
   */
  semanticTimeoutMs?: number;
  /** Max client-side name hits kept (default 20). */
  nameLimit?: number;
  /** `limit` sent with the text-search body (default 20). */
  textLimit?: number;
  /** `limit` sent with the semantic-search body (default 10). */
  semanticLimit?: number;
  /** Debounce window override (default TEXT_DEBOUNCE_MS). */
  debounceMs?: number;
  /** Semantic debounce override (default SEMANTIC_DEBOUNCE_MS). */
  semanticDebounceMs?: number;
}

const INITIAL: SearchState = {
  ws: null,
  query: "",
  nameHits: [],
  textState: { status: "idle" },
  semanticState: { status: "idle" },
};

/**
 * Validate-then-use parse of one POST /v1/workspaces/{ws}/search body. Returns
 * null when unusable — mirrors parseDocListPage in docs-store.ts, including
 * its treatment of an unusable body as `unreachable` rather than a distinct
 * malformed-response failure, so the palette classifies exactly as the doc list
 * does. snippet/offset/matchCount are optional (absent for name mode) but are
 * rejected when present with the wrong type.
 */
export function parseSearchResponsePage(raw: unknown): SearchResponsePage | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const mode = rec["mode"];
  if (mode !== "name" && mode !== "text" && mode !== "semantic") return null;
  const rawHits = rec["hits"];
  if (!Array.isArray(rawHits)) return null;
  const truncated = rec["truncated"];
  if (typeof truncated !== "boolean") return null;
  // Optional and additive — absent from every name/text response and from any
  // daemon older than the deferred cold build. Present-but-wrong-type is still
  // a malformed body, consistent with snippet/offset/matchCount below.
  const indexing = rec["indexing"];
  if (indexing !== undefined && typeof indexing !== "boolean") return null;
  const reason = rec["reason"];
  if (reason !== undefined && reason !== "model_loading" && reason !== "model_downloading") {
    return null;
  }
  // Same posture as `indexing`: optional, additive, absent from every daemon
  // older than the text sweep's wall-clock budget (issue #228).
  const partial = rec["partial"];
  if (partial !== undefined && typeof partial !== "boolean") return null;
  // Same posture again (issue #515): semantic hits drawn from an index that
  // is still being built.
  const indexPartial = rec["indexPartial"];
  if (indexPartial !== undefined && typeof indexPartial !== "boolean") return null;
  const correctedQuery = rec["correctedQuery"];
  if (correctedQuery !== undefined && typeof correctedQuery !== "string") return null;
  const notSearched = rec["notSearched"];
  if (
    notSearched !== undefined &&
    (typeof notSearched !== "number" || !Number.isInteger(notSearched))
  ) {
    return null;
  }

  const hits: SearchHit[] = [];
  for (const item of rawHits) {
    if (item === null || typeof item !== "object") return null;
    const hitRec = item as Record<string, unknown>;
    const path = hitRec["path"];
    const score = hitRec["score"];
    if (typeof path !== "string") return null;
    if (typeof score !== "number" || !Number.isFinite(score)) return null;
    const snippet = hitRec["snippet"];
    const offset = hitRec["offset"];
    const matchCount = hitRec["matchCount"];
    if (snippet !== undefined && typeof snippet !== "string") return null;
    if (offset !== undefined && (typeof offset !== "number" || !Number.isInteger(offset))) return null;
    if (matchCount !== undefined && typeof matchCount !== "number") return null;
    const hit: SearchHit = { path, score };
    if (typeof snippet === "string") hit.snippet = snippet;
    if (typeof offset === "number") hit.offset = offset;
    if (typeof matchCount === "number") hit.matchCount = matchCount;
    hits.push(hit);
  }
  const page: SearchResponsePage = { mode, hits, truncated };
  if (typeof indexing === "boolean") page.indexing = indexing;
  if (reason === "model_loading" || reason === "model_downloading") page.reason = reason;
  if (typeof partial === "boolean") page.partial = partial;
  if (typeof indexPartial === "boolean") page.indexPartial = indexPartial;
  if (typeof notSearched === "number") page.notSearched = notSearched;
  if (typeof correctedQuery === "string") page.correctedQuery = correctedQuery;
  return page;
}

export function createSearchStore(deps: SearchStoreDeps): SearchStore {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const timeoutMs = deps.timeoutMs ?? 10000;
  const nameLimit = deps.nameLimit ?? 20;
  const textLimit = deps.textLimit ?? 20;
  const debounceMs = deps.debounceMs ?? TEXT_DEBOUNCE_MS;
  // The palette constructs this store with `{ request }` alone, so these
  // defaults ARE the production values — not just test fallbacks.
  const semanticTimeoutMs = deps.semanticTimeoutMs ?? SEMANTIC_TIMEOUT_MS;
  const semanticLimit = deps.semanticLimit ?? 10;
  const semanticDebounceMs = deps.semanticDebounceMs ?? SEMANTIC_DEBOUNCE_MS;

  let state: SearchState = INITIAL;
  const listeners = new Set<() => void>();

  // Stale-drop machinery, as in docs-store: every query change / reset bumps
  // the generation; responses from an older generation touch nothing.
  let generation = 0;
  let activeController: AbortController | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let inflight: Promise<void> | null = null;
  // The semantic lane's own copy of the same three. Shared `generation` (both
  // lanes are superseded by the same query change), separate everything else —
  // separate debounce windows and separate abort timeouts mean one lane's
  // cancellation must never reach into the other's request.
  let semanticController: AbortController | null = null;
  let semanticTimer: ReturnType<typeof setTimeout> | null = null;
  let semanticInflight: Promise<void> | null = null;
  // Identity of the last query the store actually acted on, so a re-render with
  // an unchanged query cannot restart the debounce. NUL-joined because it can
  // never occur in a workspace id or a typed query.
  let lastKey: string | null = null;
  let lastDocs: readonly DocListItem[] = [];

  function setState(next: SearchState): void {
    state = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Subscriber errors are swallowed to preserve state-machine integrity.
      }
    }
  }

  /** Swallow telemetry errors so observers never corrupt state transitions. */
  function safeEmit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
    try {
      telemetry.emit(event, tags as TagsFor<E>);
    } catch {
      // intentionally swallowed
    }
  }

  /** Replace only the text half — nameHits survive every text outcome. */
  function setTextState(next: SearchTextState): void {
    setState({ ...state, textState: next });
  }

  /** Replace only the semantic third — the other two survive every outcome. */
  function setSemanticState(next: SearchSemanticState): void {
    setState({ ...state, semanticState: next });
  }

  // SYMMETRY IS LOAD-BEARING: reset() runs on palette unmount, and a semantic
  // request left live here would keep a 60-SECOND abort timer pointed at a
  // component that no longer exists. Every lane added must be cancelled here.
  function cancelPending(): void {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    activeController?.abort();
    activeController = null;
    if (semanticTimer !== null) {
      clearTimeout(semanticTimer);
      semanticTimer = null;
    }
    semanticController?.abort();
    semanticController = null;
  }

  function searchPath(ws: string): string {
    return `/v1/workspaces/${encodeURIComponent(ws)}/search`;
  }

  async function runTextSearch(gen: number, ws: string, query: string, folder: string | undefined): Promise<void> {
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();

    const fail = (failure: ListFailure): void => {
      // A failed content search NEVER clears nameHits — the palette keeps
      // showing instant path matches and surfaces the failure alongside them.
      setTextState({ status: "failed", failure });
      safeEmit("web.search.query", {
        ws,
        mode: "text",
        outcome: "failed",
        latencyMs: Date.now() - startedAt,
      });
    };

    let res: Response;
    try {
      res = await deps.request(searchPath(ws), {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        // The query travels in the BODY, never the URL — search terms are
        // document prose and must not land in request logs (see http.ts).
        body: JSON.stringify({
          query,
          mode: "text",
          limit: textLimit,
          correctTypos: true,
          ...(folder !== undefined ? { folder } : {}),
        }),
      });
    } catch {
      clearTimeout(timer);
      if (gen !== generation) return; // stale — a newer query owns the state
      fail({ kind: "unreachable" });
      return;
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }
    if (gen !== generation) return; // stale — a newer query owns the state

    if (!res.ok) {
      // Carries the shared envelope (400 bad_request, 404 not_found, …) —
      // rendered verbatim. Unparseable → unreachable, exactly as docs-store.
      fail(isErrorEnvelope(body) ? { kind: "envelope", envelope: body } : { kind: "unreachable" });
      return;
    }

    const page = parseSearchResponsePage(body);
    // The mode must be the one we asked for. A well-formed mode:"name" body
    // would otherwise land in textState.hits — and name hits carry no `offset`
    // by contract, so they would flow into the palette's reveal path as hits
    // that can never reveal. Treated as unreachable, like any other body we
    // cannot use.
    if (page === null || page.mode !== "text") {
      fail({ kind: "unreachable" });
      return;
    }

    // A corrected query names files too: "postgress" finds use-postgres.md.
    if (page.correctedQuery !== undefined && state.nameHits.length === 0) {
      setState({ ...state, nameHits: rankNameHits(lastDocs, page.correctedQuery, nameLimit) });
    }
    setTextState({
      status: "loaded",
      hits: page.hits,
      truncated: page.truncated,
      ...(page.correctedQuery !== undefined ? { correctedQuery: page.correctedQuery } : {}),
      ...(page.partial === true
        ? {
            partial: true,
            ...(page.notSearched !== undefined ? { notSearched: page.notSearched } : {}),
          }
        : {}),
    });
    safeEmit("web.search.query", {
      ws,
      mode: "text",
      outcome: "loaded",
      latencyMs: Date.now() - startedAt,
      hitCountBucket: bucketDocCount(page.hits.length),
    });
  }

  /**
   * The semantic lane. Structurally parallel to runTextSearch, with two
   * deliberate differences: its own 60s abort budget, and NO failure taxonomy —
   * every unhappy path ends in the same payload-free `unavailable`, because the
   * palette has nothing different to say about any of them.
   */
  async function runSemanticSearch(gen: number, ws: string, query: string, folder: string | undefined): Promise<void> {
    const controller = new AbortController();
    semanticController = controller;
    // The long budget lives HERE, not in the shared `timeoutMs`: this is the
    // request that may be waiting on a first-time index build.
    const timer = setTimeout(() => controller.abort(), semanticTimeoutMs);
    const startedAt = Date.now();

    const unavailable = (reason?: SemanticUnavailableReason): void => {
      setSemanticState(reason === undefined ? { status: "unavailable" } : { status: "unavailable", reason });
      safeEmit("web.search.query", {
        ws,
        mode: "semantic",
        outcome: "failed",
        latencyMs: Date.now() - startedAt,
      });
    };

    let res: Response;
    try {
      res = await deps.request(searchPath(ws), {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        // Body, never the URL — same privacy rule as the text lane.
        body: JSON.stringify({
          query,
          mode: "semantic",
          limit: semanticLimit,
          ...(folder !== undefined ? { folder } : {}),
        }),
      });
    } catch {
      clearTimeout(timer);
      if (gen !== generation) return; // stale — a newer query owns the state
      unavailable();
      return;
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }
    if (gen !== generation) return; // stale — a newer query owns the state

    // A host with semantic search unwired answers 400 bad_request; a host with
    // no embedding model answers 501 feature_unavailable. BOTH are ordinary
    // host states, not errors the user can fix, so neither gets an envelope
    // message surfaced — they collapse with everything else. Both are
    // remembered as WHICH host state, though: each is the host stating a fact
    // about itself in its own words, and the palette repeats it (issue #287).
    // The 400 must carry the engine's exact detail (any other 400 is a request
    // problem); the 501 must be a real envelope with the code (a bare 501 is
    // an unknown failure, not the host speaking).
    if (!res.ok) {
      unavailable(semanticUnavailableReason(res.status, body));
      return;
    }

    const page = parseSearchResponsePage(body);
    // parseSearchResponsePage accepts all three modes, so the mode guard is
    // ours to make: a text-mode body landing in semanticState would duplicate
    // the Documents section under a "Related" heading.
    if (page === null || page.mode !== "semantic") {
      unavailable();
      return;
    }

    if (page.indexing === true) {
      setSemanticState({ status: "indexing" });
      safeEmit("web.search.query", {
        ws,
        mode: "semantic",
        outcome: "loaded",
        latencyMs: Date.now() - startedAt,
        hitCountBucket: bucketDocCount(0),
      });
      return;
    }

    setSemanticState({
      status: "loaded",
      hits: page.hits,
      truncated: page.truncated,
      ...(page.indexPartial === true ? { indexPartial: true as const } : {}),
    });
    safeEmit("web.search.query", {
      ws,
      mode: "semantic",
      outcome: "loaded",
      latencyMs: Date.now() - startedAt,
      hitCountBucket: bucketDocCount(page.hits.length),
    });
  }

  function setQuery(
    ws: string,
    query: string,
    docs: readonly DocListItem[],
    lanes?: SearchLanes
  ): void {
    const trimmed = query.trim();
    const textLane = lanes?.text ?? true;
    const semanticLane = lanes?.semantic ?? true;
    // The lane flags are PART of a query's identity here. Without them, turning
    // the text lane on for the query already on screen would hit the re-entry
    // guard below and never issue the request the user just asked for.
    // Prefixed onto the workspace half of the key (the NUL still separates the
    // query, which is the only half that can contain arbitrary text).
    const folder = lanes?.folder;
    const laneKey = `${ws}::${textLane ? "t" : "-"}${semanticLane ? "s" : "-"}::${folder ?? ""}`;
    lastDocs = docs;
    const key = `${laneKey}\u0000${trimmed}`;

    // Re-entry guard: the palette re-renders (and re-calls) as docs-store drains
    // pages. Same workspace, same query → refresh the ranking against the longer
    // doc list and leave the debounce/generation/in-flight request alone.
    if (key === lastKey) {
      const typed = rankNameHits(docs, trimmed, nameLimit);
      const corrected = state.textState.status === "loaded" ? state.textState.correctedQuery : undefined;
      const nameHits =
        typed.length === 0 && corrected !== undefined ? rankNameHits(docs, corrected, nameLimit) : typed;
      setState({ ...state, query, nameHits });
      return;
    }
    lastKey = key;

    generation += 1;
    const gen = generation;
    cancelPending();

    // Name ranking runs for ANY non-empty query, including a single character —
    // it reads nothing but paths already in memory. Only the POST is gated.
    const nameHits = rankNameHits(docs, trimmed, nameLimit);

    // The two server lanes have DIFFERENT floors (2 vs 3 chars), so a
    // 2-character query legitimately runs the text sweep with semantic idle.
    const wantsText = textLane && trimmed.length >= MIN_TEXT_QUERY_CHARS;
    const wantsSemantic = semanticLane && trimmed.length >= MIN_SEMANTIC_QUERY_CHARS;

    setState({
      ws,
      query,
      nameHits,
      textState: wantsText ? { status: "loading" } : { status: "idle" },
      semanticState: wantsSemantic ? { status: "loading" } : { status: "idle" },
    });

    if (wantsSemantic) {
      semanticTimer = setTimeout(() => {
        semanticTimer = null;
        if (gen !== generation) return; // superseded while the timer was pending
        const run = runSemanticSearch(gen, ws, trimmed, folder)
          .catch(() => {
            if (gen !== generation) return;
            setSemanticState({ status: "unavailable" });
          })
          .finally(() => {
            if (semanticInflight === run) semanticInflight = null;
          });
        semanticInflight = run;
      }, semanticDebounceMs);
    }

    if (!wantsText) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (gen !== generation) return; // superseded while the timer was pending
      // .catch net keeps the never-rejects contract; runTextSearch is written
      // not to throw, so this is last-resort only.
      const run = runTextSearch(gen, ws, trimmed, folder)
        .catch(() => {
          if (gen !== generation) return;
          setTextState({ status: "failed", failure: { kind: "unreachable" } });
        })
        .finally(() => {
          if (inflight === run) inflight = null;
        });
      inflight = run;
    }, debounceMs);
  }

  function reset(): void {
    generation += 1;
    cancelPending();
    lastKey = null;
    inflight = null;
    semanticInflight = null;
    setState(INITIAL);
  }

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setQuery,
    reset,
    whenSettled: () => inflight ?? Promise.resolve(),
    whenSemanticSettled: () => semanticInflight ?? Promise.resolve(),
  };
}
