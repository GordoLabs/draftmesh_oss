// Document history state machine for WEB-005 (version history + rollback).
//
// open(ws, path): GET /v1/workspaces/{ws}/docs/{path}/history → loading → loaded | failed.
// loadMore(): follows the server-issued opaque nextCursor until it is null
// (explicit exhaustion) — a cursor is NEVER synthesized or decoded client-side.
// Existing versions stay rendered while a follow-up page is in flight.
//
// rollback(ws, path, versionId): POST .../rollback — an action that never
// mutates store state itself. The caller (DocumentView) decides what to reload
// after inspecting the returned RestoreResult.
//
// Stale-drop: a generation counter increments on every open(); responses from
// a previous generation are dropped silently. rollback uses its own AbortController
// and does NOT share the generation counter — a rollback in flight never aborts
// a concurrent history fetch.
//
// Accumulation keys on versionId with a seen-set so duplicate ids across pages
// can never produce duplicate rows.
//
// Telemetry: opaque ws id, 1-based page number, bucketed version count, and
// the load's `trigger`. File paths, versionId values, cursor values, summaries,
// and principal names NEVER appear in tags.
//
// Two callers open this store and they are not equivalent (issue #206): the
// Version history panel, with a reader looking at it, and DocumentView's
// background paging for a sign-off badge's ordinal, with the panel closed.
// `open()` takes the trigger, `loadMore()` inherits it, and the emits carry it,
// so "a reader looked at version history" stays countable and a failure that
// nobody could see is never tagged as an error state shown. See
// `HistoryLoadTrigger`.

import { isErrorEnvelope } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import {
  bucketDocCount,
  noopTelemetry,
  type TagsFor,
  type Telemetry,
  type WebTelemetryEvent,
} from "../connection/telemetry";
import type { ListFailure } from "./list-failure";
import type { OrdinalVersion } from "./approval-version-ordinal";
import type {
  ApprovedPin,
  VersionHistoryItem,
  VersionHistoryPage,
  VersionHistoryPurged,
  VersionHistorySuggestionDecision,
} from "@draftmesh/engine/history/version-history";
import { parseHistoryPurged } from "./history-rows";

// Re-export as a discriminated union so the UI never inspects raw RestoreOutcome.
export type RestoreResult =
  | { kind: "restored"; versionId: string }
  | { kind: "noop" }
  | { kind: "failure"; failure: ListFailure };

/**
 * A rollback generation token returned by rollback() alongside its result.
 * The caller must pass it to isRollbackCurrent() before acting on the result —
 * if the store was reset() or a new document opened while the rollback was in
 * flight, the token is stale and onRestored must not fire.
 */
export type RollbackToken = { readonly gen: number };

/**
 * What started a history load (issue #206).
 *
 * "manual" — a reader expanded the Version history panel (or hit retry in it).
 * The panel is on screen, so what this store renders is something a person
 * actually sees, and these are the loads WEB-005's panel-usage signal counts.
 *
 * "auto" — DocumentView paged history in the BACKGROUND so a sign-off badge
 * could number its pinned version, with the panel closed. Nothing this load
 * produces is rendered on its own: a failure in particular is invisible, so it
 * must never be reported as an error state having been shown.
 */
export type HistoryLoadTrigger = "manual" | "auto";

export type DocHistoryState =
  | { status: "idle" }
  | { status: "loading"; ws: string; path: string }
  | {
      status: "loaded";
      ws: string;
      path: string;
      versions: VersionHistoryItem[];
      nextCursor: string | null;
      loadingMore: boolean;
      /**
       * When a loadMore() fetch fails, the already-loaded versions stay in
       * place and this field carries the error so the pagination footer can
       * show a localized retry rather than replacing the whole panel.
       * null = no current load-more error.
       */
      loadMoreFailure: ListFailure | null;
      /**
       * The daemon stopped searching older history before filling the page, so
       * `nextCursor` resumes the SEARCH rather than promising more versions.
       * The footer says so instead of claiming older versions are waiting.
       */
      searchTruncated: boolean;
      /**
       * Issue #596: the start of the account's history READ window (the hosted
       * Free tier's 90 days), set when the host withheld older versions. The
       * list then ends with `nextCursor` null although it is NOT the whole
       * history, so counting from its oldest item would misnumber every
       * version — see `historyIsComplete`. null = nothing withheld.
       */
      historyWindowStart?: string | null;
      /**
       * Issue #1563: the approval pins the window withheld, with the host's
       * whole-history numbers (`VersionHistoryPage.approvedPins`). Never
       * history rows: only `ordinalVersions` reads them, so an approval older
       * than the window still prints its "· vN". Absent = none.
       */
      approvedPins?: readonly ApprovedPin[];
      /**
       * Issue #1708: the purges that erased a document at this path, newest
       * first (`VersionHistoryPage.purged`, first page only). Never history
       * rows: there is nothing to preview, compare or restore. Absent = none.
       */
      purged?: readonly VersionHistoryPurged[];
    }
  | { status: "failed"; ws: string; path: string; failure: ListFailure };

/**
 * Is a loaded list the document's WHOLE history? The one test every ordinal
 * caller uses: the cursor is exhausted AND no window withheld older versions
 * (issue #596). A windowed list ends with a null cursor too, and treating it
 * as complete numbered versions from the window's start.
 */
export function historyIsComplete(state: { nextCursor: string | null; historyWindowStart?: string | null }): boolean {
  return state.nextCursor === null && (state.historyWindowStart ?? null) === null;
}

/**
 * The list every approval-ordinal caller numbers from (issue #1563): the
 * loaded versions, then the window's approval pins as bare numbered entries
 * (no `textChange`, so nothing that counts or walks text versions reads past
 * the window through them). A pin the list already holds is not repeated.
 */
export function ordinalVersions(state: {
  versions: readonly VersionHistoryItem[];
  approvedPins?: readonly ApprovedPin[] | undefined;
}): readonly OrdinalVersion[] {
  const pins = state.approvedPins ?? [];
  if (pins.length === 0) return state.versions;
  const listed = new Set(state.versions.map((v) => v.versionId));
  return [
    ...state.versions,
    ...pins
      .filter((p) => !listed.has(p.versionId))
      .map((p) => ({ versionId: p.versionId, versionOrdinal: p.versionOrdinal })),
  ];
}

export interface DocHistoryStore {
  getState(): DocHistoryState;
  subscribe(listener: () => void): () => void;
  /**
   * Load the first history page for a ws+path. Aborts/drops any previous fetch.
   * Never rejects.
   *
   * `trigger` defaults to "manual" — a panel open — so only the background
   * caller has to say what it is. It is remembered for the whole sequence: a
   * `loadMore()` that continues an auto-started load stays "auto".
   */
  open(ws: string, path: string, opts?: { trigger?: HistoryLoadTrigger }): Promise<void>;
  /**
   * Follow the stored server-issued nextCursor for one more page. No-op when
   * not loaded, exhausted (nextCursor null), or already loading more. Never rejects.
   */
  loadMore(): Promise<void>;
  /** Re-run the failed step (re-opens from page 1; accumulation restarts cleanly). */
  retry(): Promise<void>;
  /**
   * POST a restore of the given versionId. Returns a RestoreResult and a
   * RollbackToken — never rejects. Does NOT mutate store state; the caller
   * decides what to reload after. Callers MUST call isRollbackCurrent(token)
   * before acting on the result to guard against doc-switch races.
   */
  rollback(
    ws: string,
    path: string,
    versionId: string
  ): Promise<{ result: RestoreResult; token: RollbackToken }>;
  /**
   * Returns true iff the given token was issued by the most recent rollback()
   * call and the store has not been reset() or re-opened since. Guards
   * onRestored() against clobbering a document opened after the rollback began.
   */
  isRollbackCurrent(token: RollbackToken): boolean;
  /**
   * Reset to idle, abort any in-flight history fetch, and cancel any in-flight
   * rollback. Safe to call across doc-switch.
   */
  reset(): void;
}

export interface DocHistoryStoreDeps {
  request: DaemonRequest;
  telemetry?: Telemetry;
  /** Abort each page call after this many ms (default 5000). */
  timeoutMs?: number;
  /** Omitted → no pageSize param is sent (the daemon defaults to 100). */
  pageSize?: number;
}

/**
 * Build the request path for a prior-version content fetch.
 * Returns `GET /v1/workspaces/{ws}/docs/{docPath}?versionId={versionId}`.
 * The versionId is carried as a query parameter (not a path segment) so it
 * never collides with a real document living under a `versions/` subdirectory.
 * Both the doc path segments and the versionId are individually percent-encoded.
 * The versionId is opaque — round-tripped, never parsed.
 */
export function versionContentPath(ws: string, path: string, versionId: string): string {
  const encodedWs = encodeURIComponent(ws);
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const encodedVersionId = encodeURIComponent(versionId);
  return `/v1/workspaces/${encodedWs}/docs/${encodedPath}?versionId=${encodedVersionId}`;
}

/**
 * Build the request path for a history page, including opaque cursor and
 * optional pageSize. Each path segment is individually percent-encoded.
 * The cursor is round-tripped verbatim — never parsed or decoded.
 */
export function historyPath(
  ws: string,
  path: string,
  cursor: string | null,
  pageSize?: number
): string {
  const encodedWs = encodeURIComponent(ws);
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const params = new URLSearchParams();
  if (pageSize !== undefined) params.set("pageSize", String(pageSize));
  // Only ever the server-issued cursor from the previous page's body —
  // never constructed or decoded client-side.
  if (cursor !== null) params.set("cursor", cursor);
  const query = params.toString();
  return `/v1/workspaces/${encodedWs}/docs/${encodedPath}/history${query === "" ? "" : `?${query}`}`;
}

/**
 * Build the rollback POST path. Each path segment is individually percent-encoded.
 */
export function historyRollbackPath(ws: string, path: string): string {
  const encodedWs = encodeURIComponent(ws);
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `/v1/workspaces/${encodedWs}/docs/${encodedPath}/rollback`;
}

/** The recorded marker-stamp actor of a version (issue #765, spec §4.2/§4.3). */
export interface HistoryActorWire {
  name: string | null;
  principalId?: string;
  principalKind?: "user" | "service_account" | "agent";
  source: "marker-stamp" | "device-claim";
  claim?: "agent" | "disk";
}

/**
 * Keep only the two known actor sources. A device claim additionally needs a
 * recognised claim kind; malformed future values degrade to the pusher row.
 */
export function parseHistoryActor(raw: unknown): HistoryActorWire | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  const source = a["source"];
  if (source !== "marker-stamp" && source !== "device-claim") return null;
  const claim = a["claim"];
  if (source === "device-claim" && claim !== "agent" && claim !== "disk") return null;
  const name = a["name"];
  if (name !== null && typeof name !== "string") return null;
  const rawId = a["principalId"];
  const rawKind = a["principalKind"];
  return {
    name,
    ...(typeof rawId === "string" && rawId.length > 0 ? { principalId: rawId } : {}),
    ...(rawKind === "user" || rawKind === "service_account" || rawKind === "agent"
      ? { principalKind: rawKind }
      : {}),
    source,
    ...(source === "device-claim" ? { claim: claim as "agent" | "disk" } : {}),
  };
}

/** Keep `onBehalfOf` only when `name` and `principalId` are both non-empty strings. */
export function parseHistoryOnBehalfOf(raw: unknown): { name: string; principalId: string } | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const name = o["name"];
  const principalId = o["principalId"];
  if (typeof name !== "string" || name.trim() === "") return null;
  if (typeof principalId !== "string" || principalId.length === 0) return null;
  return { name, principalId };
}

/**
 * The decided suggestion a history row records (#1171), parsed defensively:
 * `action` must be accept|reject and `markerId` a non-empty string or the
 * whole field is dropped (the row then renders as an older host's would).
 * `reason` survives only as a string; `suggestion` only with a known `op` and
 * a string `quote`, and each optional field inside it only with its own type.
 */
export function parseHistorySuggestionDecision(raw: unknown): VersionHistorySuggestionDecision | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const action = o["action"];
  const markerId = o["markerId"];
  if (action !== "accept" && action !== "reject") return null;
  if (typeof markerId !== "string" || markerId.length === 0) return null;
  const reason = o["reason"];
  const suggestion = parseDecidedSuggestion(o["suggestion"]);
  return {
    action,
    markerId,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(suggestion !== null ? { suggestion } : {}),
  };
}

function parseDecidedSuggestion(raw: unknown): NonNullable<VersionHistorySuggestionDecision["suggestion"]> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const op = o["op"];
  const quote = o["quote"];
  if (op !== "replace" && op !== "insert" && op !== "delete") return null;
  if (typeof quote !== "string") return null;
  const str = (key: string): string | undefined => (typeof o[key] === "string" ? (o[key] as string) : undefined);
  const replacement = str("replacement");
  const note = str("note");
  const author = str("author");
  const principalId = str("principalId");
  const kind = o["principalKind"];
  return {
    op,
    quote,
    ...(replacement !== undefined ? { replacement } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(principalId !== undefined ? { principalId } : {}),
    ...(kind === "user" || kind === "service_account" || kind === "agent" ? { principalKind: kind } : {}),
    ...(o["truncated"] === true ? { truncated: true as const } : {}),
  };
}

/**
 * Validate-then-use parse of one GET .../history body. Returns null when unusable.
 * Validates: items is array; each item has string versionId, string when, string
 * whatChanged. createdAt is an optional ISO timestamp for older-host
 * compatibility. hasMore is boolean (tolerated absent, defaulted from nextCursor).
 * nextCursor is null or string.
 */
export function parseVersionHistoryPage(raw: unknown): VersionHistoryPage | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;

  const rawItems = rec["items"];
  if (!Array.isArray(rawItems)) return null;

  const rawNextCursor = rec["nextCursor"];
  if (rawNextCursor !== null && typeof rawNextCursor !== "string") return null;
  const nextCursor: string | null = rawNextCursor ?? null;

  const rawHasMore = rec["hasMore"];
  const hasMore: boolean =
    typeof rawHasMore === "boolean" ? rawHasMore : nextCursor !== null;

  const items: VersionHistoryItem[] = [];
  for (const item of rawItems) {
    if (item === null || typeof item !== "object") return null;
    const m = item as Record<string, unknown>;
    if (typeof m["versionId"] !== "string") return null;
    if (typeof m["when"] !== "string") return null;
    if (typeof m["whatChanged"] !== "string") return null;
    const rawCreatedAt = m["createdAt"];
    const createdAt =
      typeof rawCreatedAt === "string" && Number.isFinite(Date.parse(rawCreatedAt))
        ? rawCreatedAt
        : undefined;
    // principal is the committing author name; tolerated absent (empty string
    // used as fallback so historyRowLabel degrades gracefully on older daemons).
    const principal =
      typeof m["principal"] === "string" ? (m["principal"] as string) : "";
    // principalKind is tolerated absent/unrecognized (same pattern as principal)
    // so an older daemon or a garbage value degrades to undefined rather than
    // crashing the parse.
    const rawKind = m["principalKind"];
    const principalKind =
      rawKind === "user" || rawKind === "service_account" || rawKind === "agent"
        ? rawKind
        : undefined;
    // principalId (issue #207) — the offline guest signal. Tolerated absent
    // (older daemon, real-email author, disk capture) and non-string.
    const rawPrincipalId = m["principalId"];
    const principalId =
      typeof rawPrincipalId === "string" && rawPrincipalId.length > 0
        ? rawPrincipalId
        : undefined;
    // Per-row assurance (issue #207). An older daemon sends nothing and a
    // future one may send a value this build has never heard of; both degrade
    // to undefined, which renders as today's name-only row.
    const rawAttribution = m["attribution"];
    const attribution =
      rawAttribution === "account" ||
      rawAttribution === "self-asserted" ||
      rawAttribution === "guest" ||
      rawAttribution === "agent" ||
      rawAttribution === "disk" ||
      rawAttribution === "system"
        ? rawAttribution
        : undefined;
    // Structured entry classification (issue #45 T2) — tolerated absent or
    // unrecognized (older daemons / garbage values degrade to an ordinary
    // edit row). Both halves must be valid together or neither is kept.
    const rawDecision = m["decision"];
    const decision: "approved" | "changes_requested" | null =
      rawDecision === "approved"
        ? "approved"
        : rawDecision === "changes_requested"
          ? "changes_requested"
          : null;
    const approval =
      m["kind"] === "approval" && decision !== null
        ? { kind: "approval" as const, decision }
        : null;
    // Additive presentation hint (#604). Only literal true survives: absent,
    // false and malformed values all keep the row separate.
    const plainEdit = m["plainEdit"] === true;
    // Host-corroborated device decision. Only literal true survives.
    const deviceRecorded = m["deviceRecorded"] === true;
    // Provenance (issue #765, spec §4.3) — both additive and optional. Parsed
    // defensively; a dropped or absent field renders today's row exactly as
    // an older host's items do.
    const actor = parseHistoryActor(m["actor"]);
    const onBehalfOf = parseHistoryOnBehalfOf(m["onBehalfOf"]);
    // Decided suggestion (#1171) — additive and optional, parsed defensively.
    const suggestionDecision = parseHistorySuggestionDecision(m["suggestionDecision"]);
    // The host's text-change flag and version number (#740 D2/D10). Literal
    // booleans and positive integers only; anything else is absent, which a
    // consumer must treat as unclassified or unnumbered, never as a guess.
    const textChange = typeof m["textChange"] === "boolean" ? m["textChange"] : undefined;
    const rawOrdinal = m["versionOrdinal"];
    const versionOrdinal =
      typeof rawOrdinal === "number" && Number.isSafeInteger(rawOrdinal) && rawOrdinal > 0 ? rawOrdinal : undefined;
    items.push({
      versionId: m["versionId"] as string,
      ...(createdAt !== undefined ? { createdAt } : {}),
      when: m["when"] as string,
      whatChanged: m["whatChanged"] as string,
      principal,
      ...(principalKind !== undefined ? { principalKind } : {}),
      ...(principalId !== undefined ? { principalId } : {}),
      ...(attribution !== undefined ? { attribution } : {}),
      ...(approval !== null ? approval : {}),
      // Issue #1648 (spec §4.4): the row a delete wrote. Only the literal.
      ...(approval === null && m["kind"] === "deleted" ? { kind: "deleted" as const } : {}),
      ...(plainEdit ? { plainEdit: true as const } : {}),
      ...(deviceRecorded ? { deviceRecorded: true as const } : {}),
      ...(actor !== null ? { actor } : {}),
      ...(onBehalfOf !== null ? { onBehalfOf } : {}),
      ...(suggestionDecision !== null ? { suggestionDecision } : {}),
      ...(textChange !== undefined ? { textChange } : {}),
      ...(versionOrdinal !== undefined ? { versionOrdinal } : {}),
    } as VersionHistoryItem);
  }

  // Tolerated absent (older daemons) — absent means the page is a complete
  // answer, which is the pre-existing behaviour.
  const searchTruncated = rec["searchTruncated"] === true;
  // Issue #596: tolerated absent (an unwindowed page, an older host). Only a
  // parseable timestamp survives.
  const rawWindowStart = rec["historyWindowStart"];
  const historyWindowStart =
    typeof rawWindowStart === "string" && Number.isFinite(Date.parse(rawWindowStart)) ? rawWindowStart : undefined;

  // Issue #1563: tolerated absent; only well-formed numbered pins survive.
  const approvedPins: ApprovedPin[] = [];
  const rawPins = rec["approvedPins"];
  if (Array.isArray(rawPins)) {
    for (const raw of rawPins) {
      if (raw === null || typeof raw !== "object") continue;
      const pin = raw as Record<string, unknown>;
      const id = pin["versionId"];
      const n = pin["versionOrdinal"];
      if (typeof id !== "string" || id === "") continue;
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) continue;
      approvedPins.push({ versionId: id, versionOrdinal: n });
    }
  }

  // Issue #1708: tolerated absent (a host without purge, a caller who may
  // not know); only well-formed records survive.
  const purged = parseHistoryPurged(rec["purged"]);

  return {
    items,
    hasMore,
    nextCursor,
    ...(searchTruncated ? { searchTruncated } : {}),
    ...(historyWindowStart !== undefined ? { historyWindowStart } : {}),
    ...(approvedPins.length > 0 ? { approvedPins } : {}),
    ...(purged.length > 0 ? { purged } : {}),
  };
}

export function createDocHistoryStore(deps: DocHistoryStoreDeps): DocHistoryStore {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const timeoutMs = deps.timeoutMs ?? 5000;

  let state: DocHistoryState = { status: "idle" };
  const listeners = new Set<() => void>();

  // Stale-drop machinery: every open() bumps the generation; in-flight
  // responses from older generations return without touching anything.
  let generation = 0;
  let activeController: AbortController | null = null;
  // De-dupe accumulator for the current generation's pages.
  let seenIds = new Set<string>();
  // 1-based count of successfully loaded pages for the current generation.
  let pagesLoaded = 0;
  // What started the current generation (issue #206). `loadMore()` takes no
  // arguments, so the trigger has to be remembered here for its own emit to be
  // truthful about whether a person is watching this load.
  let openTrigger: HistoryLoadTrigger = "manual";

  // Rollback isolation: the rollback AbortController is stored separately so
  // reset() can cancel an in-flight rollback independently of the history fetch.
  // rollbackGeneration increments on every rollback() call AND on every reset(),
  // so isRollbackCurrent() can detect doc-switch races.
  let rollbackController: AbortController | null = null;
  let rollbackGeneration = 0;

  // loadMore inline-error state: when a follow-up page fetch fails we surface
  // a localized error in the pagination footer rather than replacing the entire
  // loaded state (Finding 4 fix). null = no error, non-null = last error.
  // This is tracked in the loaded state as `loadMoreFailure`.
  // DocHistoryState["loaded"] gains an optional loadMoreFailure field — see below.

  function setState(next: DocHistoryState): void {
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

  /**
   * Fetch one history page and classify it. Returns null when this call lost the
   * generation race (drop silently — no state change, no telemetry).
   */
  async function fetchPage(
    gen: number,
    ws: string,
    path: string,
    cursor: string | null
  ): Promise<
    | { kind: "page"; page: VersionHistoryPage }
    | { kind: "failure"; failure: ListFailure }
    | null
  > {
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(historyPath(ws, path, cursor, deps.pageSize), {
        signal: controller.signal,
      });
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
      if (isErrorEnvelope(body)) {
        return { kind: "failure", failure: { kind: "envelope", envelope: body } };
      }
      return { kind: "failure", failure: { kind: "unreachable" } };
    }

    const page = parseVersionHistoryPage(body);
    if (page === null) {
      return { kind: "failure", failure: { kind: "unreachable" } };
    }
    return { kind: "page", page };
  }

  /** Append a page's versions, skipping any versionId already accumulated. */
  function accumulate(
    existing: VersionHistoryItem[],
    page: VersionHistoryPage
  ): VersionHistoryItem[] {
    const versions = [...existing];
    for (const item of page.items) {
      if (seenIds.has(item.versionId)) continue;
      seenIds.add(item.versionId);
      versions.push(item);
    }
    return versions;
  }

  async function doOpen(ws: string, path: string, trigger: HistoryLoadTrigger): Promise<void> {
    generation += 1;
    const gen = generation;
    // Abort the superseded fetch; its handlers drop on the generation check.
    activeController?.abort();
    seenIds = new Set<string>();
    pagesLoaded = 0;
    openTrigger = trigger;
    setState({ status: "loading", ws, path });

    const result = await fetchPage(gen, ws, path, null);
    if (result === null) return; // stale — a newer open() owns the state
    if (result.kind === "failure") {
      setState({ status: "failed", ws, path, failure: result.failure });
      const errorCode =
        result.failure.kind === "envelope"
          ? result.failure.envelope.code
          : "unreachable";
      // Only a "manual" load has the panel on screen, so only it can honestly
      // claim an error state was SHOWN (issue #206). The background badge load
      // still reports its errorCode — the failure is real and worth counting —
      // but it renders nothing, and the tag must not say otherwise.
      safeEmit("web.history.view", {
        ws,
        trigger,
        errorCode,
        ...(trigger === "manual" ? { event: "error-state-shown" as const } : {}),
      });
      return;
    }

    const versions = accumulate([], result.page);
    pagesLoaded = 1;
    setState({
      status: "loaded",
      ws,
      path,
      versions,
      nextCursor: result.page.nextCursor,
      loadingMore: false,
      loadMoreFailure: null,
      searchTruncated: result.page.searchTruncated === true,
      historyWindowStart: result.page.historyWindowStart ?? null,
      ...(result.page.approvedPins !== undefined ? { approvedPins: result.page.approvedPins } : {}),
      ...(result.page.purged !== undefined ? { purged: result.page.purged } : {}),
    });
    safeEmit("web.history.view", { ws, trigger, count: bucketDocCount(versions.length) });
  }

  async function doLoadMore(): Promise<void> {
    const current = state;
    // Exhausted (nextCursor null) means no further fetch is possible.
    if (
      current.status !== "loaded" ||
      current.nextCursor === null ||
      current.loadingMore
    )
      return;
    const gen = generation;
    // Existing versions stay rendered while the next page is in flight.
    // Clear any prior load-more error on a fresh attempt.
    setState({ ...current, loadingMore: true, loadMoreFailure: null });

    const result = await fetchPage(gen, current.ws, current.path, current.nextCursor);
    if (result === null) return; // stale — a newer open() owns the state
    if (result.kind === "failure") {
      // Finding 4 fix: a failed load-more must NOT discard the already-loaded
      // versions. Stay in "loaded" and surface a localized error in the
      // pagination footer. The retry affordance clears the error and retries.
      // (Only doOpen's first-page failure legitimately has nothing to preserve.)
      setState({
        ...current,
        loadingMore: false,
        loadMoreFailure: result.failure,
      });
      return;
    }

    const versions = accumulate(current.versions, result.page);
    pagesLoaded += 1;
    setState({
      status: "loaded",
      ws: current.ws,
      path: current.path,
      versions,
      nextCursor: result.page.nextCursor,
      loadingMore: false,
      loadMoreFailure: null,
      searchTruncated: result.page.searchTruncated === true,
      historyWindowStart: result.page.historyWindowStart ?? null,
      ...(result.page.approvedPins !== undefined
        ? { approvedPins: result.page.approvedPins }
        : current.approvedPins !== undefined
          ? { approvedPins: current.approvedPins }
          : {}),
      // The host sends the purge records on the first page only.
      ...(current.purged !== undefined ? { purged: current.purged } : {}),
    });
    safeEmit("web.history.page", { ws: current.ws, page: pagesLoaded, trigger: openTrigger });
  }

  // The .catch nets keep the "never rejects" contract; doOpen/doLoadMore are
  // written to never throw, so these are last-resort only.
  function open(
    ws: string,
    path: string,
    opts?: { trigger?: HistoryLoadTrigger }
  ): Promise<void> {
    return doOpen(ws, path, opts?.trigger ?? "manual").catch(() => {
      setState({ status: "failed", ws, path, failure: { kind: "unreachable" } });
    });
  }

  function loadMore(): Promise<void> {
    const current = state;
    const ws = current.status === "loaded" ? current.ws : null;
    const path = current.status === "loaded" ? current.path : null;
    return doLoadMore().catch(() => {
      // Last-resort: keep loaded state with localized error rather than
      // transitioning to "failed" (which would blank all already-loaded rows).
      if (ws !== null && path !== null && state.status === "loaded") {
        setState({
          ...(state as Extract<DocHistoryState, { status: "loaded" }>),
          loadingMore: false,
          loadMoreFailure: { kind: "unreachable" },
        });
      }
    });
  }

  function retry(): Promise<void> {
    if (state.status !== "failed") return Promise.resolve();
    // Retry is a button in the panel: always a manual load, whatever started
    // the attempt that failed.
    return open(state.ws, state.path);
  }

  /**
   * POST a restore. Never rejects; never mutates store state.
   * Returns the RestoreResult and the already-minted RollbackToken passed in.
   *
   * Telemetry carries only ws + outcome/errorCode — never versionId, cursor,
   * path, content, or principal names.
   */
  async function doRollback(
    ws: string,
    path: string,
    versionId: string,
    token: RollbackToken
  ): Promise<{ result: RestoreResult; token: RollbackToken }> {
    safeEmit("web.rollback.attempt", { ws });

    // Finding 3 fix: store the rollback controller so reset() can cancel it.
    // It must NOT share activeController — a rollback in flight must not abort
    // a concurrent history fetch (and vice versa).
    rollbackController?.abort();
    const controller = new AbortController();
    rollbackController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const makeResult = (result: RestoreResult): { result: RestoreResult; token: RollbackToken } =>
      ({ result, token });

    let res: Response;
    try {
      res = await deps.request(historyRollbackPath(ws, path), {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ versionId }),
      });
    } catch {
      clearTimeout(timer);
      safeEmit("web.rollback.attempt", { ws, errorCode: "unreachable" });
      return makeResult({ kind: "failure", failure: { kind: "unreachable" } });
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      if (isErrorEnvelope(body)) {
        safeEmit("web.rollback.attempt", { ws, errorCode: body.code });
        return makeResult({ kind: "failure", failure: { kind: "envelope", envelope: body } });
      }
      safeEmit("web.rollback.attempt", { ws, errorCode: "unreachable" });
      return makeResult({ kind: "failure", failure: { kind: "unreachable" } });
    }

    // Parse the 200 body as RestoreOutcome.
    if (body !== null && typeof body === "object") {
      const rec = body as Record<string, unknown>;
      if (rec["kind"] === "restored") {
        const version = rec["version"];
        if (
          version !== null &&
          typeof version === "object" &&
          typeof (version as Record<string, unknown>)["versionId"] === "string"
        ) {
          const newVersionId = (version as Record<string, unknown>)["versionId"] as string;
          safeEmit("web.rollback.success", { ws, outcome: "restored" });
          return makeResult({ kind: "restored", versionId: newVersionId });
        }
      } else if (rec["kind"] === "noop") {
        safeEmit("web.rollback.success", { ws, outcome: "noop" });
        return makeResult({ kind: "noop" });
      }
    }

    // Malformed / unrecognized kind — treat as unreachable.
    safeEmit("web.rollback.attempt", { ws, errorCode: "unreachable" });
    return makeResult({ kind: "failure", failure: { kind: "unreachable" } });
  }

  function rollback(
    ws: string,
    path: string,
    versionId: string
  ): Promise<{ result: RestoreResult; token: RollbackToken }> {
    // Mint the token synchronously before any async work so isRollbackCurrent()
    // is meaningful from the moment rollback() is called.
    rollbackGeneration += 1;
    const token: RollbackToken = { gen: rollbackGeneration };
    return doRollback(ws, path, versionId, token).catch(
      (): { result: RestoreResult; token: RollbackToken } => ({
        result: { kind: "failure", failure: { kind: "unreachable" } },
        token,
      })
    );
  }

  function isRollbackCurrent(token: RollbackToken): boolean {
    return token.gen === rollbackGeneration;
  }

  function reset(): void {
    generation += 1;
    activeController?.abort();
    activeController = null;
    // Finding 3 fix: also abort and clear any in-flight rollback so the
    // continuation in handleConfirmRestore cannot fire onRestored() after
    // a back-nav or doc-switch. Bumping rollbackGeneration ensures
    // isRollbackCurrent() returns false for any token issued before reset().
    rollbackController?.abort();
    rollbackController = null;
    rollbackGeneration += 1;
    seenIds = new Set<string>();
    pagesLoaded = 0;
    setState({ status: "idle" });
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
    rollback,
    isRollbackCurrent,
    reset,
  };
}
