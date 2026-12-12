// Document-list state machine for the picked workspace (WEB-002).
//
// open(ws): GET /v1/workspaces/{ws}/docs → loading → loaded | failed, then
// drains every remaining page automatically — opening a workspace loads ALL of
// its files. Paging is a wire detail, not a user-facing concept: there is no
// "Load more" affordance.
// loadMore(): follows the server-issued opaque nextCursor until it is null
// (explicit exhaustion) — a cursor is NEVER synthesized or decoded client-side.
// Existing docs stay rendered while a follow-up page is in flight, so the drain
// never blocks interaction; each page is committed as it lands.
//
// Stale-drop: a generation counter increments on every open(); responses from
// a previous generation are dropped silently (no state change, no telemetry),
// so switching workspaces mid-fetch can never bleed a late page across
// (the previous in-flight request is also aborted).
//
// Accumulation keys on doc path with a seen-set, so duplicate paths across
// pages can never produce duplicate rows (defensive — the daemon pages by
// keyset, but the seam is untrusted).
//
// Mid-load failure (WEB-007 NFR §67): when page 1 succeeds but page N (N>1)
// fails, the accumulated docs from pages 1..N-1 are KEPT (status remains
// "loaded") and `loadMoreFailure` is set so callers can surface a retry banner
// on the partial subtree. retry() on a loaded+loadMoreFailure state re-issues
// loadMore (not open), preserving accumulated docs and the stored cursor.
// Discarding to "failed" here would violate the "never discard-to-empty" NFR.
//
// Telemetry: opaque ws id, 1-based page number, latency, bucketed doc count.
// File paths NEVER appear in tags.

import { isErrorEnvelope, type DocListItem, type DocListPage } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import {
  bucketDocCount,
  noopTelemetry,
  type TagsFor,
  type Telemetry,
  type WebTelemetryEvent,
} from "../connection/telemetry";
import { readDocsCache, writeDocsCache } from "./docs-cache";
import type { ListFailure } from "./list-failure";
import { parseKnowledgeDocFacts } from "./knowledge-view";

export type DocsState =
  | { status: "idle" }
  | { status: "loading"; ws: string }
  | {
      status: "loaded";
      ws: string;
      docs: DocListItem[];
      nextCursor: string | null;
      loadingMore: boolean;
      /**
       * Set when a loadMore() call fails AFTER at least one page succeeded.
       * The partial docs array (pages 1..N-1) is preserved — never discarded.
       * Callers should surface a node-scoped retry banner. Cleared on retry
       * (which re-issues loadMore) or on open() (full restart).
       * Undefined when no loadMore failure is in effect.
       */
      loadMoreFailure?: ListFailure;
      /**
       * Stale-while-revalidate: these docs came from the localStorage cache
       * (docs-cache.ts) and a full background fetch is still in flight. The
       * list renders immediately (no spinner) and is swapped wholesale when
       * the drain completes. Callers that need a COMPLETE list (rather than a
       * renderable one) must treat `revalidating === true` as still-loading.
       * Undefined on every cold-fetched state.
       */
      revalidating?: boolean;
    }
  | { status: "failed"; ws: string; failure: ListFailure };

export interface DocsStore {
  getState(): DocsState;
  subscribe(listener: () => void): () => void;
  /** Load the first page for a workspace. Aborts/drops any previous fetch. Never rejects. */
  open(ws: string): Promise<void>;
  /**
   * Follow the stored server-issued nextCursor until it is null, committing
   * each page as it lands. Called automatically by open(); exposed so retry()
   * can resume an interrupted drain. No-op when not loaded, exhausted
   * (nextCursor null), or already loading more. Never rejects.
   */
  loadMore(): Promise<void>;
  /**
   * Re-run the failed step:
   * - When status is "failed" (page-1 failure): re-opens the workspace;
   *   accumulation restarts from page 1.
   * - When status is "loaded" with `loadMoreFailure` set (mid-load failure):
   *   re-issues loadMore against the stored cursor; partial accumulation kept.
   * No-op in all other states. Never rejects.
   */
  retry(): Promise<void>;
  /**
   * Issue #450: silently re-list `ws` because its set of paths changed (a
   * `workspace.paths.changed` event, or the window regaining focus).
   *
   * Unlike open(), the list on screen STAYS on screen — no flip to "loading",
   * no `revalidating` flag — while a complete fresh drain runs off-state, then
   * is swapped in wholesale (and written to the warm cache). A failed re-list
   * keeps the current list and surfaces nothing: this is a background hint,
   * and the tree's own retry banner belongs to open()'s failures.
   *
   * A drain already in flight (open(), a paging drain, another refresh) may
   * have fetched its pages before the change landed, so the refresh is
   * QUEUED behind it and runs once it settles rather than being dropped.
   * No-op when this store holds another workspace or has never loaded (idle
   * or failed). Never rejects.
   */
  refresh(ws: string): Promise<void>;
}

export interface DocsStoreDeps {
  request: DaemonRequest;
  telemetry?: Telemetry;
  /** Abort each page call after this many ms (default 5000). */
  timeoutMs?: number;
  /**
   * Omitted → no pageSize param is sent (the daemon defaults to 100). The
   * shells pass {@link WORKSPACE_DOC_LIST_PAGE_SIZE}; tests use small values.
   */
  pageSize?: number;
}

/**
 * Issue #507: the page size every workspace-listing surface asks for. A drain
 * fetches its pages serially and commits nothing until the last one lands, so
 * the daemon's 100-row default made a 2,000-document workspace 20 sequential
 * round trips before the tree could paint. This is the daemon's own ceiling
 * (`MAX_PAGE_SIZE` in `apps/daemon/src/parse.ts`; a larger value is clamped
 * to it, never refused), which turns that into 2.
 */
export const WORKSPACE_DOC_LIST_PAGE_SIZE = 1000;

/**
 * Validate-then-use parse of one GET /v1/workspaces/{ws}/docs body. Returns
 * null when unusable. byteSize/modifiedAt/createdAt are optional — tolerated
 * absent, but rejected when present with the wrong type. createdAt is absent
 * routinely (cloud host, filesystems without birthtime), not just for
 * forward compat.
 */
export function parseDocListPage(raw: unknown): DocListPage | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const rawDocs = rec["docs"];
  const nextCursor = rec["nextCursor"];
  if (!Array.isArray(rawDocs)) return null;
  if (nextCursor !== null && typeof nextCursor !== "string") return null;
  const docs: DocListItem[] = [];
  for (const item of rawDocs) {
    if (item === null || typeof item !== "object") return null;
    const docRec = item as Record<string, unknown>;
    const path = docRec["path"];
    if (typeof path !== "string") return null;
    const byteSize = docRec["byteSize"];
    const modifiedAt = docRec["modifiedAt"];
    const createdAt = docRec["createdAt"];
    // #406: the workspace map's title, when the host already held one (see
    // DocListItem.title). Carried through rather than dropped — the desktop
    // landing and the ⌘K palette print a document's title where they have it
    // and its file name where they don't, and re-deriving a title client-side
    // from the path would manufacture the very "untitled" guess the contract
    // forbids. Same validate-then-use rule as its four siblings: a wrong TYPE
    // rejects the page rather than silently blanking one row.
    const title = docRec["title"];
    if (byteSize !== undefined && typeof byteSize !== "number") return null;
    if (modifiedAt !== undefined && typeof modifiedAt !== "string") return null;
    if (createdAt !== undefined && typeof createdAt !== "string") return null;
    if (title !== undefined && typeof title !== "string") return null;
    const doc: DocListItem = { path };
    if (typeof byteSize === "number") doc.byteSize = byteSize;
    if (typeof modifiedAt === "string") doc.modifiedAt = modifiedAt;
    if (typeof createdAt === "string") doc.createdAt = createdAt;
    if (typeof title === "string") doc.title = title;
    const knowledge = parseKnowledgeDocFacts(docRec["knowledge"]);
    if (knowledge !== undefined) doc.knowledge = knowledge;
    docs.push(doc);
  }
  return { docs, nextCursor };
}

/** Field-wise equality of two listings, in order (issue #450's no-op re-list). */
function sameDocs(a: readonly DocListItem[], b: readonly DocListItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined) return false;
    if (
      x.path !== y.path ||
      x.byteSize !== y.byteSize ||
      x.modifiedAt !== y.modifiedAt ||
      x.createdAt !== y.createdAt ||
      x.title !== y.title ||
      JSON.stringify(x.knowledge) !== JSON.stringify(y.knowledge)
    ) {
      return false;
    }
  }
  return true;
}

export function createDocsStore(deps: DocsStoreDeps): DocsStore {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const timeoutMs = deps.timeoutMs ?? 5000;

  let state: DocsState = { status: "idle" };
  const listeners = new Set<() => void>();

  // Stale-drop machinery: every open() bumps the generation; in-flight
  // responses from older generations return without touching anything.
  let generation = 0;
  let activeController: AbortController | null = null;
  // De-dupe accumulator for the current generation's pages.
  let seenPaths = new Set<string>();
  // 1-based count of successfully loaded pages for the current generation.
  let pagesLoaded = 0;
  // Issue #450: a refresh() is in flight / was asked for while a drain was in
  // flight and must run once it settles (see refresh()).
  let refreshInFlight = false;
  let refreshQueued = false;
  // The in-flight refresh's promise, so a Retry/loadMore that lands while it
  // drains joins it instead of starting a second drain over the shared
  // seenPaths (which made the refresh skip — and drop — the rows the resumed
  // drain had already accumulated).
  let refreshPromise: Promise<void> | null = null;

  function setState(next: DocsState): void {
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

  function docsPath(ws: string, cursor: string | null): string {
    const params = new URLSearchParams();
    if (deps.pageSize !== undefined) params.set("pageSize", String(deps.pageSize));
    // Only ever the server-issued cursor from the previous page's body —
    // never constructed or decoded client-side.
    if (cursor !== null) params.set("cursor", cursor);
    const query = params.toString();
    return `/v1/workspaces/${encodeURIComponent(ws)}/docs${query === "" ? "" : `?${query}`}`;
  }

  /**
   * Fetch one page and classify it. Returns null when this call lost the
   * generation race (drop silently — no state change, no telemetry).
   */
  async function fetchPage(
    gen: number,
    ws: string,
    cursor: string | null
  ): Promise<{ kind: "page"; page: DocListPage } | { kind: "failure"; failure: ListFailure } | null> {
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(docsPath(ws, cursor), { signal: controller.signal });
    } catch {
      clearTimeout(timer);
      if (gen !== generation) return null;
      return { kind: "failure", failure: { kind: "unreachable" } };
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }
    if (gen !== generation) return null;

    if (!res.ok) {
      // Includes 404 not_found (unknown ws) and 400 bad_request — both carry
      // the shared envelope, rendered verbatim. Unparseable → unreachable.
      if (isErrorEnvelope(body)) {
        return { kind: "failure", failure: { kind: "envelope", envelope: body } };
      }
      return { kind: "failure", failure: { kind: "unreachable" } };
    }

    const page = parseDocListPage(body);
    if (page === null) {
      return { kind: "failure", failure: { kind: "unreachable" } };
    }
    return { kind: "page", page };
  }

  /** Append a page's docs, skipping any path already accumulated. */
  function accumulate(existing: DocListItem[], page: DocListPage): DocListItem[] {
    const docs = [...existing];
    for (const doc of page.docs) {
      if (seenPaths.has(doc.path)) continue;
      seenPaths.add(doc.path);
      docs.push(doc);
    }
    return docs;
  }

  /**
   * Persist the current doc list, but only when it is the COMPLETE, freshly
   * drained list for `ws` and this drain still owns the state. The generation
   * check keeps a superseded drain from caching a list nobody is looking at.
   */
  function maybePersist(gen: number, ws: string): void {
    if (gen !== generation) return;
    const current = state;
    if (current.status !== "loaded") return;
    if (current.ws !== ws) return;
    if (current.nextCursor !== null) return;
    if (current.loadMoreFailure !== undefined) return;
    if (current.revalidating === true) return;
    writeDocsCache(ws, current.docs);
  }

  /**
   * Stale-while-revalidate drain: fetch page 1..N entirely OFF-state, then hand
   * the finished list back. Nothing is committed mid-drain, so the cached list
   * stays on screen (no flash to a one-page-short list) until the fresh list
   * replaces it wholesale.
   */
  async function drainFresh(
    gen: number,
    ws: string
  ): Promise<
    { kind: "docs"; docs: DocListItem[] } | { kind: "failure"; failure: ListFailure } | null
  > {
    let docs: DocListItem[] = [];
    let cursor: string | null = null;
    for (;;) {
      const startedAt = Date.now();
      const result = await fetchPage(gen, ws, cursor);
      if (result === null) return null; // stale — a newer open() owns the state
      if (result.kind === "failure") return result;
      docs = accumulate(docs, result.page);
      pagesLoaded += 1;
      safeEmit("web.docs.list", {
        ws,
        page: pagesLoaded,
        latencyMs: Date.now() - startedAt,
        docCountBucket: bucketDocCount(docs.length),
      });
      cursor = result.page.nextCursor;
      if (cursor === null) return { kind: "docs", docs };
    }
  }

  async function doOpen(ws: string): Promise<void> {
    generation += 1;
    const gen = generation;
    // Abort the superseded fetch; its handlers drop on the generation check.
    activeController?.abort();
    seenPaths = new Set<string>();
    pagesLoaded = 0;

    // Warm cache: render the previously drained list immediately (zero
    // spinner), then revalidate in the background. NOTE seenPaths is
    // deliberately NOT seeded from the cache — the revalidation drain
    // accumulates from scratch.
    const cached = readDocsCache(ws);
    if (cached !== null) {
      setState({
        status: "loaded",
        ws,
        docs: cached.docs,
        nextCursor: null,
        loadingMore: false,
        revalidating: true,
      });
      const fresh = await drainFresh(gen, ws);
      if (fresh === null) return; // stale — a newer open() owns the state
      if (fresh.kind === "failure") {
        // Keep showing cached data (never discard-to-empty) and surface the
        // failure through the existing signal so the retry banner appears.
        setState({
          status: "loaded",
          ws,
          docs: cached.docs,
          nextCursor: null,
          loadingMore: false,
          loadMoreFailure: fresh.failure,
        });
        return;
      }
      setState({
        status: "loaded",
        ws,
        docs: fresh.docs,
        nextCursor: null,
        loadingMore: false,
      });
      maybePersist(gen, ws);
      return;
    }

    setState({ status: "loading", ws });

    const startedAt = Date.now();
    const result = await fetchPage(gen, ws, null);
    if (result === null) return; // stale — a newer open() owns the state
    if (result.kind === "failure") {
      setState({ status: "failed", ws, failure: result.failure });
      return;
    }

    // `{ docs: [], nextCursor: null }` is loaded-empty — success, not an error.
    const docs = accumulate([], result.page);
    pagesLoaded = 1;
    setState({ status: "loaded", ws, docs, nextCursor: result.page.nextCursor, loadingMore: false });
    safeEmit("web.docs.list", {
      ws,
      page: pagesLoaded,
      latencyMs: Date.now() - startedAt,
      docCountBucket: bucketDocCount(docs.length),
    });

    // Opening a workspace loads ALL of its files — no user-facing "Load more".
    // Page 1 is already rendered above, so the remaining pages stream in behind
    // an interactive tree; a mid-drain failure still keeps what landed and
    // surfaces the retry affordance (loadMoreFailure).
    if (result.page.nextCursor !== null) {
      await doLoadMore();
    }
    maybePersist(gen, ws);
  }

  async function doLoadMore(): Promise<void> {
    // Drain every remaining page in one go. Paging stays on the wire (the
    // daemon still answers a page at a time, and the cursor is still only ever
    // the server-issued one), but it is no longer a user-facing concept: a
    // workspace opens to ALL of its files. Each page is committed to state as
    // it lands, so the tree fills in progressively and stays interactive
    // instead of blocking on the last page.
    for (;;) {
      const current = state;
      // Exhausted (nextCursor null) means no further fetch is possible.
      if (current.status !== "loaded" || current.nextCursor === null || current.loadingMore) return;
      const gen = generation;
      // Existing docs stay rendered while the next page is in flight.
      setState({ ...current, loadingMore: true });

      const startedAt = Date.now();
      const result = await fetchPage(gen, current.ws, current.nextCursor);
      if (result === null) return; // stale — a newer open() owns the state
      if (result.kind === "failure") {
        // NFR §67 "never discard-to-empty": page N failure keeps the partial tree
        // (pages 1..N-1) and surfaces a node-scoped retry affordance via
        // loadMoreFailure. loadingMore is cleared so the UI is responsive.
        // The stored nextCursor is preserved so retry() can resume the drain.
        setState({
          status: "loaded",
          ws: current.ws,
          docs: current.docs,
          nextCursor: current.nextCursor,
          loadingMore: false,
          loadMoreFailure: result.failure,
        });
        return;
      }

      const docs = accumulate(current.docs, result.page);
      pagesLoaded += 1;
      setState({
        status: "loaded",
        ws: current.ws,
        docs,
        nextCursor: result.page.nextCursor,
        loadingMore: false,
      });
      safeEmit("web.docs.list", {
        ws: current.ws,
        page: pagesLoaded,
        latencyMs: Date.now() - startedAt,
        docCountBucket: bucketDocCount(docs.length),
      });
      // Loop: the freshly-stored cursor drives the next iteration, and the
      // nextCursor === null guard at the top terminates on exhaustion.
    }
  }

  /** A drain that may have read its pages before a path-set change landed. */
  function drainInFlight(): boolean {
    if (refreshInFlight) return true;
    const current = state;
    if (current.status === "loading") return true;
    if (current.status !== "loaded") return false;
    if (current.loadingMore || current.revalidating === true) return true;
    // Pages remain and no failure stopped the drain: open()'s drain is still
    // walking the cursor.
    return current.nextCursor !== null && current.loadMoreFailure === undefined;
  }

  async function doRefresh(ws: string): Promise<void> {
    const current = state;
    if (current.status !== "loaded" || current.ws !== ws) return;
    generation += 1;
    const gen = generation;
    activeController?.abort();
    seenPaths = new Set<string>();
    pagesLoaded = 0;
    refreshInFlight = true;
    try {
      const fresh = await drainFresh(gen, ws);
      if (fresh === null) return; // stale — a newer open()/refresh owns the state
      if (fresh.kind === "failure") return; // keep the list on screen; a hint only
      const shown = state;
      // A re-list that changed nothing (the focus fallback, mostly) keeps the
      // current array so subscribers memoized on it do not re-derive the tree.
      if (
        shown.status === "loaded" &&
        shown.ws === ws &&
        shown.nextCursor === null &&
        shown.loadMoreFailure === undefined &&
        sameDocs(shown.docs, fresh.docs)
      ) {
        return;
      }
      setState({ status: "loaded", ws, docs: fresh.docs, nextCursor: null, loadingMore: false });
      maybePersist(gen, ws);
    } finally {
      if (gen === generation) refreshInFlight = false;
    }
  }

  /** Run a refresh queued behind a drain, once nothing is draining. */
  function flushQueuedRefresh(): void {
    if (!refreshQueued || drainInFlight()) return;
    refreshQueued = false;
    const current = state;
    if (current.status === "loaded") void refresh(current.ws);
  }

  function refresh(ws: string): Promise<void> {
    const current = state;
    if (current.status === "idle" || current.status === "failed" || current.ws !== ws) {
      return Promise.resolve();
    }
    if (drainInFlight()) {
      refreshQueued = true;
      return Promise.resolve();
    }
    const run: Promise<void> = doRefresh(ws)
      .catch(() => {
        // Last-resort: doRefresh is written never to throw. Keep the list.
      })
      .finally(() => {
        if (refreshPromise === run) refreshPromise = null;
        flushQueuedRefresh();
      });
    refreshPromise = run;
    return run;
  }

  /**
   * A refresh is draining the whole listing from page 1: a resumed drain
   * (loadMore / a mid-load Retry) would race it over the shared seenPaths, so
   * join it instead. The refresh swaps in the complete list (clearing any
   * retry banner) or, on failure, leaves the banner up for another Retry.
   */
  function joinInFlightRefresh(): Promise<void> | null {
    return refreshInFlight ? refreshPromise : null;
  }

  // The .catch nets keep the "never rejects" contract; doOpen/doLoadMore are
  // written to never throw, so these are last-resort only.
  function open(ws: string): Promise<void> {
    // A fresh open() re-lists from scratch, so it satisfies any refresh that
    // was waiting — unless the change lands while ITS drain is in flight, in
    // which case refresh() queues again.
    refreshQueued = false;
    refreshInFlight = false;
    return doOpen(ws)
      .catch(() => {
        setState({ status: "failed", ws, failure: { kind: "unreachable" } });
      })
      .finally(flushQueuedRefresh);
  }

  function loadMore(): Promise<void> {
    const joined = joinInFlightRefresh();
    if (joined !== null) return joined;
    // Snapshot the loaded state before the async call so the catch handler can
    // preserve partial docs (consistent with the doLoadMore failure path).
    const preState = state.status === "loaded" ? state : null;
    const gen = generation;
    return doLoadMore()
      .then(() => {
        // A resumed drain (retry after a mid-load failure) also warms the cache
        // once it finally reaches exhaustion.
        if (preState !== null) maybePersist(gen, preState.ws);
        flushQueuedRefresh();
      })
      .catch(() => {
        if (preState !== null) {
          // Last-resort: preserve partial docs rather than discarding to "failed".
          setState({
            status: "loaded",
            ws: preState.ws,
            docs: preState.docs,
            nextCursor: preState.nextCursor,
            loadingMore: false,
            loadMoreFailure: { kind: "unreachable" },
          });
        }
      });
  }

  function retry(): Promise<void> {
    if (state.status === "failed") {
      // Page-1 failure: re-open from scratch (accumulation restarts from page 1).
      return open(state.ws);
    }
    if (
      state.status === "loaded" &&
      state.loadMoreFailure !== undefined &&
      state.nextCursor === null
    ) {
      // Revalidation failure over a warm cache: there is no cursor to resume
      // from (the cached list is complete-but-stale), so re-open, which itself
      // re-enters the stale-while-revalidate path and keeps the tree rendered.
      return open(state.ws);
    }
    if (state.status === "loaded" && state.loadMoreFailure !== undefined) {
      const joined = joinInFlightRefresh();
      if (joined !== null) return joined;
      // Mid-load failure (NFR §67): re-issue loadMore against the stored cursor,
      // keeping the partial docs already accumulated. Clear the failure flag so
      // the banner dismisses optimistically while the fetch is in flight.
      setState({ ...state, loadMoreFailure: undefined, loadingMore: false });
      return loadMore();
    }
    return Promise.resolve();
  }

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open,
    loadMore,
    retry,
    refresh,
  };
}
