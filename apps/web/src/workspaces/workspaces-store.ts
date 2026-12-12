// Workspace-list state machine (WEB-002).
//
// load(): GET /v1/workspaces through the connected DaemonRequest capability →
// loading → loaded | failed. The wire is a raw WorkspaceSummary[] array
// (HOST-002) — `[]` is a loaded (onboarding) state, never a failure.
//
// Classification mirrors the connection store: a non-ok body that validates
// as the shared error envelope is carried verbatim (the UI renders its
// contracts-supplied message); transport throws, timeouts, unparseable error
// bodies, and malformed 200s all collapse to unreachable.
//
// remove(ws): DELETE /v1/workspaces/{ws}. A 200 drops the ws from
// `loaded.workspaces` in place, no reload round-trip.
//
// Issue #76 (T1): a 404 `not_found` is NEVER read as "already gone". The cloud
// host has no remover wired at all (compose-cloud-host.ts registers a
// directory + a creator and no `removeWorkspace`), so DELETE there answers
// 404 `not_found` for a workspace that very much exists — reading that as
// "already gone" makes the row vanish and reappear on the next load(), i.e.
// the store lies to the user. The envelope is surfaced verbatim as a failure
// and the list is left untouched. Any other envelope or a
// transport/malformed-body failure resolves `{ ok: false, failure }` and
// leaves the list untouched, reusing the same `ListFailure` classification as
// load(). Per-ws inflight dedup mirrors doc-save-store.ts's pattern, keyed by
// `ws` so removing two different workspaces concurrently proceeds
// independently.
//
// setSyncEnabled(ws, enabled): PATCH /v1/workspaces/{ws} with
// `{ syncEnabled }` (a per-workspace sync toggle). NOT optimistic — the
// in-memory `syncEnabled` flag is only flipped after a successful response,
// so a failed toggle never shows a row's state the daemon never confirmed.
// Reuses remove()'s per-ws inflight dedup and envelope-vs-unreachable
// classification; the loaded list is updated in place, no reload round-trip.
//
// Each parsed row may also carry the server's storage fact (`storage`, see
// storage-fact.ts). It is attached after the row is built, only when it
// parses; a malformed one is dropped and the row is kept.
//
// Telemetry: count + latency only. Workspace paths NEVER appear in tags —
// the closed EventTagMap enforces the shape at compile time.

import {
  isErrorEnvelope,
  isSkillInstallGate,
  isWorkspaceKind,
  tryParseCapability,
  type SkillInstallGate,
  type WorkspaceKind,
  type WorkspaceLooksLike,
  type WorkspaceSummary,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { noopTelemetry, type TagsFor, type Telemetry, type WebTelemetryEvent } from "../connection/telemetry";
import { parseDeletedFilesField } from "./doc-delete";
import type { ListFailure } from "./list-failure";
import { parseWorkspaceKnowledgeHint } from "./knowledge-view";
import { parseStorageFact, storageFactOf, type WorkspaceStorageFact } from "./storage-fact";

export type WorkspacesState =
  | { status: "loading" }
  | { status: "loaded"; workspaces: WorkspaceSummary[] }
  | { status: "failed"; failure: ListFailure };

/** Result of remove(ws) — never rejects. */
export type RemoveResult = { ok: true } | { ok: false; failure: ListFailure };

/** Result of setSyncEnabled(ws, enabled) — never rejects. */
export type SetSyncEnabledResult = { ok: true } | { ok: false; failure: ListFailure };

/**
 * Result of setKind / setSkillInstallGate (issue #257) — never rejects. On success
 * the loaded list has already been updated, so the caller usually ignores the
 * payload and just reports a failure.
 */
export type WorkspaceFactsResult = { ok: true } | { ok: false; failure: ListFailure };

export interface WorkspacesStore {
  getState(): WorkspacesState;
  subscribe(listener: () => void): () => void;
  /**
   * Load (or retry) the workspace list. In-flight loads are deduped: calling
   * load() while one is running returns the same promise. Never rejects.
   */
  load(): Promise<void>;
  /**
   * Remove a workspace: DELETE /v1/workspaces/{ws}. A 200 resolves
   * `{ ok: true }` and removes `ws` from the loaded list in place. A 404
   * `not_found` is a refusal, not a confirmation (issue #76: the cloud host
   * has no remover), and resolves `{ ok: false, failure }` like any other
   * envelope. Any failure resolves
   * `{ ok: false, failure }` and leaves the list untouched. Never rejects.
   * Concurrent calls for the SAME `ws` are deduped to one request and share
   * the same resolved result; different `ws` values proceed independently.
   */
  remove(ws: string): Promise<RemoveResult>;
  /**
   * Toggle sync for a workspace: PATCH /v1/workspaces/{ws} with
   * `{ syncEnabled: enabled }`. On success, the loaded list's row for `ws`
   * has its `syncEnabled` flag updated in place to `enabled` (NOT
   * optimistic — the flip only happens after the response resolves). Any
   * failure resolves `{ ok: false, failure }` and leaves the list untouched.
   * Never rejects. Concurrent calls for the SAME `ws` are deduped to one
   * request and share the same resolved result; different `ws` values
   * proceed independently.
   */
  setSyncEnabled(ws: string, enabled: boolean): Promise<SetSyncEnabledResult>;
  /**
   * Set (or clear) a workspace's kind: PATCH /v1/workspaces/{ws} with
   * `{ kind }` (issue #257, D1). `null` returns it to "never chosen". NOT
   * optimistic — the row is only retyped after the server confirms, exactly
   * as setSyncEnabled works, so a refused retype never shows a kind the
   * server rejected. Never rejects; per-ws inflight dedup.
   */
  setKind(ws: string, kind: WorkspaceKind | null): Promise<WorkspaceFactsResult>;
  /**
   * Set a skill workspace's install gate: PATCH /v1/workspaces/{ws} with
   * `{ skillInstallGate }` (issue #707, D9). setKind's rule verbatim.
   */
  setSkillInstallGate(ws: string, gate: SkillInstallGate): Promise<WorkspaceFactsResult>;
  /**
   * Reload the list WITHOUT passing through `{status:"loading"}` — the loaded
   * rows stay mounted and are replaced only if the reload succeeds, and a
   * failed refresh leaves the last good list on screen. For everything that
   * happens mid-interaction (a kind adopted from a hint),
   * where load()'s unmount would tear down the control the user just used.
   */
  refresh(): Promise<void>;
  /**
   * Patch `ws`'s session `state` in the loaded list. Local only — issues no
   * request. For callers that just learned the real state from another
   * confirmed response (e.g. a sign-in's 200 body) and would otherwise have to
   * refetch the whole list to stop the row's badge claiming the old state.
   * A refetch is the wrong tool mid-interaction: load() passes through
   * `{status:"loading"}`, which unmounts the rows — including the one whose
   * control is still awaiting its own promise. No-op in any other state, or
   * when `ws` is not in the list.
   */
  applySessionState(ws: string, sessionState: WorkspaceSummary["state"]): void;
  /**
   * Issue #602 (review round 4, R4-2): how many list FETCHES have landed a
   * loaded list. Monotonic; advanced only when a GET /v1/workspaces (load or
   * quiet refresh) succeeds — never by an in-place patch of the loaded list
   * (applySessionState, the sync toggle, setKind, remove, …), which replaces
   * the state object without learning anything new from the daemon. A caller
   * that must know "the list was re-fetched since X" compares generations,
   * never state object identity.
   */
  getFetchGeneration(): number;
}

export interface WorkspacesStoreDeps {
  request: DaemonRequest;
  telemetry?: Telemetry;
  /** Abort the list call after this many ms (default 5000). */
  timeoutMs?: number;
  /**
   * Phase 2 boot seam. While any durable row is still `attaching`, the store
   * quietly polls until the daemon reports its settled availability. Defaults
   * to a 250 ms browser timer; tests may supply a manual scheduler.
   */
  scheduleAttachingRefresh?: (fn: () => void, delayMs: number) => () => void;
}

const SYNC_STATES: ReadonlySet<string> = new Set(["local_only", "signing_in", "synced"]);

/** `looksLike` if it is one of the recognized shapes, else null (= absent). */
function parseLooksLike(raw: unknown): WorkspaceLooksLike | null {
  return raw === "skill" || raw === "page" || raw === "memory" ? raw : null;
}

/**
 * Validate-then-use parse of the GET /v1/workspaces body (a raw array).
 * Returns null when unusable — any bad element rejects the whole response.
 */
export function parseWorkspaceList(raw: unknown): WorkspaceSummary[] | null {
  if (!Array.isArray(raw)) return null;
  const out: WorkspaceSummary[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") return null;
    const rec = item as Record<string, unknown>;
    const ws = rec["ws"];
    const path = rec["path"];
    const state = rec["state"];
    const syncEnabled = rec["syncEnabled"];
    const preexistingGitDetected = rec["preexistingGitDetected"];
    const writesNotice = rec["writesNotice"];
    if (typeof ws !== "string" || typeof path !== "string") return null;
    if (typeof state !== "string" || !SYNC_STATES.has(state)) return null;
    if (typeof syncEnabled !== "boolean") return null;
    if (typeof preexistingGitDetected !== "boolean") return null;
    if (typeof writesNotice !== "string" || writesNotice === "") return null;
    // Additive (shared-workspace listing): absent or unrecognized ⇒ omitted,
    // which every renderer treats as "owner".
    const access = rec["access"];
    const via = rec["via"];
    // Additive (issue #1583): the caller's level on every document of a
    // grant-listed shared row. The `skillInstallGate` rule: an absent
    // or unrecognized value is omitted, never fatal to the list.
    const workspaceCapability = tryParseCapability(rec["workspaceCapability"]);
    // Issue #1648: the caller's authority over this workspace's deleted
    // files. Only the two known values survive; absent offers nothing.
    const deletedFiles = parseDeletedFilesField(rec["deletedFiles"]);
    // Issue #257. Every new field is PERMISSIVE — a server that predates
    // workspace kinds omits them, and a list that failed to parse over an
    // absent kind would take the whole picker down for a field nothing
    // requires. `kind` is required on the type with `null` as its "never
    // chosen" value, so an absent or unrecognized kind reads as null;
    // `looksLike` is OMITTED when absent or unusable, because absent means
    // "not known yet", never "none" (the docCount/entryDoc rule).
    const kind: WorkspaceKind | null = isWorkspaceKind(rec["kind"]) ? rec["kind"] : null;
    const looksLike = parseLooksLike(rec["looksLike"]);
    const knowledge = parseWorkspaceKnowledgeHint(rec["knowledge"]);
    // Phase 3: which store keeps this workspace. Strict and never fatal — a
    // malformed fact is dropped and the row is kept (storage-fact.ts).
    const storage = parseStorageFact(rec["storage"]);
    // Additive (issue #259): the cloud workspace this folder is a copy of.
    // Absent for a folder that never touched the cloud; kept verbatim when
    // present so the picker can flag two folders bound to the same cloud
    // workspace. A present-but-non-string value rejects the response, the
    // same rule every other field here follows.
    const cloudWorkspaceId = rec["cloudWorkspaceId"];
    if (cloudWorkspaceId !== undefined && typeof cloudWorkspaceId !== "string") return null;
    // Additive (issue #707): the skill install gate. Omitted when absent or
    // not a recognized value, never fatal to the list.
    const skillInstallGate = rec["skillInstallGate"];
    // Additive (epic #383 T3.3): when this folder's sync last reached the
    // cloud, ISO-8601. Dropping it here is what made Manage's "Last synced"
    // read "—" on every row and the landing's "synced N ago" clause
    // unreachable, on a field the daemon was sending all along.
    //
    // OMITTED rather than rejecting when absent or not a string, the
    // `skillInstallGate` rule rather than `cloudWorkspaceId`'s: this is
    // a render-only freshness fact that a local-only row, an attaching row and
    // the cloud host all legitimately lack, and a stray value must not cost
    // the caller their whole workspace list. Absent means "not since this
    // daemon started", NEVER "never synced" — every renderer omits the clause
    // rather than printing "never" (see WorkspaceSummary's own comment).
    const lastSyncedAt = rec["lastSyncedAt"];
    // Additive (issue #549): documents held back from upload by an open sync
    // conflict. Render-only (never a telemetry tag). The `lastSyncedAt` rule:
    // a malformed value is dropped, never fatal; non-string entries are
    // filtered and an empty list is omitted (absent means nothing held).
    const rawHeld = rec["heldPaths"];
    // Additive (issue #993): why a cloud-bound row holds no credential. The
    // `lastSyncedAt` rule — an unknown word is dropped, never fatal.
    const rawPaused = rec["syncPausedReason"];
    const syncPausedReason =
      rawPaused === "credential_rejected" ||
      rawPaused === "signed_out" ||
      rawPaused === "detached" ||
      rawPaused === "credential_unreadable"
        ? rawPaused
        : undefined;
    const heldPaths = Array.isArray(rawHeld)
      ? rawHeld.filter((p): p is string => typeof p === "string" && p !== "")
      : [];
    // Additive (issue #707 D6, G10): how THIS device reaches the row. "cloud"
    // is a shared-in workspace the device holds no folder for — every local
    // document route answers 404 for it, so the switcher must show it as a
    // non-openable entry. The `skillInstallGate` rule: absent or
    // unrecognized is omitted (read as "device"), never fatal to the list.
    const reach = rec["reach"];
    const rawAvailability = rec["availability"];
    const availability =
      rawAvailability === undefined
        ? "available"
        : rawAvailability === "available" ||
            rawAvailability === "attaching" ||
            rawAvailability === "unavailable"
          ? rawAvailability
          : null;
    if (availability === null) return null;
    const row: WorkspaceSummary = {
      ws,
      path,
      state: state as WorkspaceSummary["state"],
      syncEnabled,
      availability,
      preexistingGitDetected,
      writesNotice,
      kind,
      ...(looksLike === null ? {} : { looksLike }),
      ...(knowledge === undefined ? {} : { knowledge }),
      ...(access === "shared" || access === "owner" ? { access } : {}),
      ...(via === "grant" || via === "role" ? { via } : {}),
      ...(workspaceCapability !== null ? { workspaceCapability } : {}),
      ...(deletedFiles !== undefined ? { deletedFiles } : {}),
      ...(reach === "cloud" || reach === "device" ? { reach } : {}),
      ...(cloudWorkspaceId !== undefined ? { cloudWorkspaceId } : {}),
      ...(isSkillInstallGate(skillInstallGate) ? { skillInstallGate } : {}),
      ...(typeof lastSyncedAt === "string" && lastSyncedAt !== "" ? { lastSyncedAt } : {}),
      ...(heldPaths.length > 0 ? { heldPaths } : {}),
      ...(syncPausedReason !== undefined ? { syncPausedReason } : {}),
      // Additive (issue #995 §995.5): when this row's sign-in ends. The
      // `lastSyncedAt` rule — a malformed value is dropped, never fatal.
      ...(typeof rec["deviceSessionExpiresAt"] === "string" && rec["deviceSessionExpiresAt"] !== ""
        ? { deviceSessionExpiresAt: rec["deviceSessionExpiresAt"] }
        : {}),
    };
    // §5.1: attached after the row is built, and only when the fact parsed.
    if (storage !== undefined) {
      (row as WorkspaceSummary & { storage?: WorkspaceStorageFact }).storage = storage;
    }
    out.push(row);
  }
  return out;
}

export function createWorkspacesStore(deps: WorkspacesStoreDeps): WorkspacesStore {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const timeoutMs = deps.timeoutMs ?? 5000;
  const scheduleAttachingRefresh =
    deps.scheduleAttachingRefresh ??
    ((fn: () => void, delayMs: number): (() => void) => {
      const timer = setTimeout(fn, delayMs);
      return () => clearTimeout(timer);
    });

  let state: WorkspacesState = { status: "loading" };
  const listeners = new Set<() => void>();
  let inflight: Promise<void> | null = null;
  // R4-2: advanced only by a successful list fetch (see getFetchGeneration).
  let fetchGeneration = 0;
  let cancelAttachingRefresh: (() => void) | null = null;
  // Per-ws inflight dedup for remove() — mirrors doc-save-store.ts's pattern,
  // keyed per-ws so removing two different workspaces proceeds independently.
  const removeInflight = new Map<string, Promise<RemoveResult>>();
  // Per-ws inflight dedup for setSyncEnabled() — same idiom as removeInflight.
  const setSyncEnabledInflight = new Map<string, Promise<SetSyncEnabledResult>>();
  // Per-ws inflight dedup for setKind() — same idiom as setSyncEnabledInflight.
  const setKindInflight = new Map<string, Promise<WorkspaceFactsResult>>();
  // Issue #707: one map per fact, never shared with setKindInflight.
  const setInstallGateInflight = new Map<string, Promise<WorkspaceFactsResult>>();

  function armAttachingRefresh(): void {
    if (
      cancelAttachingRefresh !== null ||
      state.status !== "loaded" ||
      !state.workspaces.some((workspace) => workspace.availability === "attaching")
    ) {
      return;
    }
    cancelAttachingRefresh = scheduleAttachingRefresh(() => {
      cancelAttachingRefresh = null;
      void startLoad(true);
    }, 250);
  }

  function setState(next: WorkspacesState): void {
    cancelAttachingRefresh?.();
    cancelAttachingRefresh = null;
    state = next;
    armAttachingRefresh();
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

  async function doLoad(quiet = false): Promise<void> {
    const startedAt = Date.now();
    if (!quiet) setState({ status: "loading" });

    const controller = new AbortController();
    // The timer stays armed until the body is fully consumed — cleared only
    // after res.json() completes, so an abort mid-body still routes to the
    // unreachable path below.
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request("/v1/workspaces", { signal: controller.signal });
    } catch {
      clearTimeout(timer);
      // Refused, timed out, aborted — all collapse to unreachable. A QUIET
      // refresh keeps the last good list instead: it runs behind a completed
      // interaction, and replacing the rows with an error screen would punish
      // the user for a background call they never asked for.
      if (!quiet) setState({ status: "failed", failure: { kind: "unreachable" } });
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

    if (!res.ok) {
      // A validated envelope is carried verbatim; anything else (e.g. the
      // flat 405 `{ error: … }` quirk, an HTML error page) is unreachable.
      if (quiet) return;
      if (isErrorEnvelope(body)) {
        setState({ status: "failed", failure: { kind: "envelope", envelope: body } });
        return;
      }
      setState({ status: "failed", failure: { kind: "unreachable" } });
      return;
    }

    const workspaces = parseWorkspaceList(body);
    if (workspaces === null) {
      if (!quiet) setState({ status: "failed", failure: { kind: "unreachable" } });
      return;
    }

    // `[]` is loaded (onboarding empty state), never a failure.
    fetchGeneration += 1;
    setState({ status: "loaded", workspaces });
    safeEmit("web.workspaces.list", {
      count: workspaces.length,
      latencyMs: Date.now() - startedAt,
    });
  }

  function startLoad(quiet: boolean): Promise<void> {
    if (inflight !== null) return inflight;
    inflight = doLoad(quiet)
      .catch(() => {
        // doLoad is written to never throw; last-resort net so no uncaught
        // rejection can ever escape a load attempt.
        if (!quiet) setState({ status: "failed", failure: { kind: "unreachable" } });
      })
      .finally(() => {
        inflight = null;
        // A quiet transport failure intentionally kept the last good attaching
        // list. Re-arm here because doLoad did not call setState in that case.
        armAttachingRefresh();
      });
    return inflight;
  }

  function load(): Promise<void> {
    return startLoad(false);
  }

  /** Drop `ws` from the loaded list, if present. No-op in any other state. */
  function dropFromLoaded(ws: string): void {
    if (state.status !== "loaded") return;
    setState({ status: "loaded", workspaces: state.workspaces.filter((w) => w.ws !== ws) });
  }

  async function doRemove(ws: string): Promise<RemoveResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(`/v1/workspaces/${encodeURIComponent(ws)}`, {
        method: "DELETE",
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      safeEmit("web.workspaces.remove", { result: "unreachable" });
      return { ok: false, failure: { kind: "unreachable" } };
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
        safeEmit("web.workspaces.remove", { result: "envelope" });
        return { ok: false, failure: { kind: "envelope", envelope: body } };
      }
      safeEmit("web.workspaces.remove", { result: "unreachable" });
      return { ok: false, failure: { kind: "unreachable" } };
    }

    dropFromLoaded(ws);
    safeEmit("web.workspaces.remove", { result: "ok" });
    return { ok: true };
  }

  /** Set `ws`'s syncEnabled flag to `enabled` in the loaded list, if present. No-op in any other state. */
  function updateSyncEnabledInLoaded(ws: string, enabled: boolean): void {
    if (state.status !== "loaded") return;
    setState({
      status: "loaded",
      workspaces: state.workspaces.map((w) => (w.ws === ws ? { ...w, syncEnabled: enabled } : w)),
    });
  }

  /** Patch `ws`'s session state in the loaded list, if present. See the contract above. */
  function applySessionState(ws: string, sessionState: WorkspaceSummary["state"]): void {
    if (state.status !== "loaded") return;
    if (!state.workspaces.some((w) => w.ws === ws)) return;
    setState({
      status: "loaded",
      workspaces: state.workspaces.map((w) => (w.ws === ws ? { ...w, state: sessionState } : w)),
    });
  }

  async function doSetSyncEnabled(ws: string, enabled: boolean): Promise<SetSyncEnabledResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(`/v1/workspaces/${encodeURIComponent(ws)}`, {
        method: "PATCH",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ syncEnabled: enabled }),
      });
    } catch {
      clearTimeout(timer);
      return { ok: false, failure: { kind: "unreachable" } };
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
        return { ok: false, failure: { kind: "envelope", envelope: body } };
      }
      return { ok: false, failure: { kind: "unreachable" } };
    }

    updateSyncEnabledInLoaded(ws, enabled);
    return { ok: true };
  }

  function setSyncEnabled(ws: string, enabled: boolean): Promise<SetSyncEnabledResult> {
    const existing = setSyncEnabledInflight.get(ws);
    if (existing !== undefined) return existing;
    const promise = doSetSyncEnabled(ws, enabled)
      .catch((): SetSyncEnabledResult => {
        // doSetSyncEnabled is written to never throw; last-resort net so no
        // uncaught rejection can ever escape a setSyncEnabled attempt.
        return { ok: false, failure: { kind: "unreachable" } };
      })
      .finally(() => {
        setSyncEnabledInflight.delete(ws);
      });
    setSyncEnabledInflight.set(ws, promise);
    return promise;
  }

  /**
   * Issue #257: PATCH for one workspace fact. A mutation that answers the
   * refreshed WorkspaceSummary, whose failure classification is doRemove()'s
   * verbatim.
   */
  async function sendFactsMutation(
    path: string,
    init: { method: string; body?: string }
  ): Promise<{ ok: true; body: unknown } | { ok: false; failure: ListFailure }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(path, {
        method: init.method,
        signal: controller.signal,
        ...(init.body === undefined
          ? {}
          : { headers: { "Content-Type": "application/json" }, body: init.body }),
      });
    } catch {
      clearTimeout(timer);
      return { ok: false, failure: { kind: "unreachable" } };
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
      if (isErrorEnvelope(body)) return { ok: false, failure: { kind: "envelope", envelope: body } };
      return { ok: false, failure: { kind: "unreachable" } };
    }
    return { ok: true, body };
  }

  /**
   * Replace `ws`'s row with the daemon's refreshed summary when the response
   * carried one; fall back to `patch` when it did not (an older daemon that
   * answers `{ ok: true }`, or a body we could not parse). Never invents a
   * value the daemon did not confirm — the fallback only applies the field
   * the call itself set.
   */
  function adoptRefreshedRow(ws: string, body: unknown, patch: Partial<WorkspaceSummary>): void {
    if (state.status !== "loaded") return;
    const parsed = parseWorkspaceList([body])?.[0];
    // A PATCH body THINNER than the list body must not strip the row: the
    // parser fills `kind` with null and omits `looksLike` for any field the
    // response leaves out, so adopting a partial answer would drop a fact or
    // an access reading the list already knew about. Only adopt a
    // parsed row that still carries the caller's own access reading.
    const usable =
      parsed !== undefined &&
      parsed.ws === ws &&
      (parsed.access !== undefined ||
        state.workspaces.find((w) => w.ws === ws)?.access === undefined);
    setState({
      status: "loaded",
      workspaces: state.workspaces.map((w) =>
        w.ws === ws ? (usable ? keepStorageFact(w, parsed) : { ...w, ...patch }) : w
      ),
    });
  }

  /**
   * A PATCH answer that carries no storage fact must not wipe the one the
   * list already knew: the store behind a workspace does not change on a
   * retype, and losing it would drop the temp-store notice until the next load.
   */
  function keepStorageFact(previous: WorkspaceSummary, next: WorkspaceSummary): WorkspaceSummary {
    if (storageFactOf(next) !== undefined) return next;
    const known = storageFactOf(previous);
    if (known === undefined) return next;
    const row: WorkspaceSummary & { storage?: WorkspaceStorageFact } = { ...next };
    row.storage = known;
    return row;
  }

  function setKind(ws: string, kind: WorkspaceKind | null): Promise<WorkspaceFactsResult> {
    const existing = setKindInflight.get(ws);
    if (existing !== undefined) return existing;
    const promise = (async (): Promise<WorkspaceFactsResult> => {
      const sent = await sendFactsMutation(`/v1/workspaces/${encodeURIComponent(ws)}`, {
        method: "PATCH",
        body: JSON.stringify({ kind }),
      });
      if (!sent.ok) return { ok: false, failure: sent.failure };
      adoptRefreshedRow(ws, sent.body, { kind });
      return { ok: true };
    })()
      .catch((): WorkspaceFactsResult => ({ ok: false, failure: { kind: "unreachable" } }))
      .finally(() => {
        setKindInflight.delete(ws);
      });
    setKindInflight.set(ws, promise);
    return promise;
  }

  /** setKind's shape for one PATCHed workspace fact (issue #707). */
  function patchFact(
    inflight: Map<string, Promise<WorkspaceFactsResult>>,
    ws: string,
    patch: Partial<WorkspaceSummary>
  ): Promise<WorkspaceFactsResult> {
    const existing = inflight.get(ws);
    if (existing !== undefined) return existing;
    const promise = (async (): Promise<WorkspaceFactsResult> => {
      const sent = await sendFactsMutation(`/v1/workspaces/${encodeURIComponent(ws)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      if (!sent.ok) return { ok: false, failure: sent.failure };
      adoptRefreshedRow(ws, sent.body, patch);
      return { ok: true };
    })()
      .catch((): WorkspaceFactsResult => ({ ok: false, failure: { kind: "unreachable" } }))
      .finally(() => {
        inflight.delete(ws);
      });
    inflight.set(ws, promise);
    return promise;
  }

  function setSkillInstallGate(ws: string, gate: SkillInstallGate): Promise<WorkspaceFactsResult> {
    return patchFact(setInstallGateInflight, ws, { skillInstallGate: gate });
  }

  function refresh(): Promise<void> {
    return doLoad(true).catch(() => {
      // doLoad never throws; a quiet refresh that somehow did must still
      // leave the last good list on screen.
    });
  }

  function remove(ws: string): Promise<RemoveResult> {
    const existing = removeInflight.get(ws);
    if (existing !== undefined) return existing;
    const promise = doRemove(ws)
      .catch((): RemoveResult => {
        // doRemove is written to never throw; last-resort net so no uncaught
        // rejection can ever escape a remove attempt.
        safeEmit("web.workspaces.remove", { result: "unreachable" });
        return { ok: false, failure: { kind: "unreachable" } };
      })
      .finally(() => {
        removeInflight.delete(ws);
      });
    removeInflight.set(ws, promise);
    return promise;
  }

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load,
    remove,
    setSyncEnabled,
    setKind,
    setSkillInstallGate,
    refresh,
    applySessionState,
    getFetchGeneration: () => fetchGeneration,
  };
}
