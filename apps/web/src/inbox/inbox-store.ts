// Inbox state machine — one workspace's "waiting on me" list, behind the
// desktop Waiting / Updates sections, the notifications menu and the palette.
//
// Feed: a SINGLE unfiltered sweep, GET /v1/workspaces/{ws}/markers?status=open,
// partitioned client-side (inbox-partition.ts). The query's assignedTo/mentions
// filters cannot express "someone replied to my marker". `type=` IS supported
// by the route (it was once believed to 400 — it does not), but it is still
// never sent: the partition needs approval_request, question, comment, answer
// and suggestion in ONE pass, and one filtered value cannot deliver five.
//
// SCALE CEILING, known and accepted pre-launch: that sweep is unpaginated and
// reads every document in the workspace on every open/refresh. It is fine at
// current workspace sizes and will not be at real ones. The follow-up is a
// server-side inbox endpoint that does the partition where the markers already
// live; this store is deliberately shaped so only the fetch has to change.
//
// Clearing is optimistic and local: clear() hides the row and writes a PENDING
// ledger entry; the caller performs the real write and reports back through
// settle(). Nothing here talks to the daemon except the sweep — the store never
// owns the mutation.
//
// The two ways a cleared row comes back are deliberately different:
//
//   restore(id)          — UNDO. Un-hides the row and drops its ledger rows:
//                          the user changed their mind, so there is nothing to
//                          receipt.
//   settle(id, "failed") — the write did NOT land. Un-hides the row (the task
//                          is still the user's to do) AND keeps the ledger row,
//                          now in state "failed". Both halves are needed: the
//                          honest receipt says the send failed, and the
//                          returned row is what lets them act again. Hiding a
//                          task whose write failed is the one outcome this
//                          store must never produce.

import { isErrorEnvelope } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import type { CurrentPrincipal, IdentityStore } from "../workspaces/identity-store";
import type { ListFailure } from "../workspaces/list-failure";
import { parseAnnotation } from "../workspaces/doc-read-store";
import { isApprovalRequest, partitionInbox, type InboxItem, type InboxSource } from "./inbox-partition";

export interface InboxCounts {
  all: number;
  approval: number;
  /** #250 D6 — open questions waiting on this person. */
  question: number;
  comment: number;
  suggestion: number;
}

/** What the caller told the user they did — the ledger is the receipt strip. */
export type LedgerOutcome =
  | "Approved"
  /**
   * Issue #887 D10.4: an approval the host stamped `seat: "reviewer"`. It is
   * recorded but does not approve the document — an author still has to.
   */
  | "Reviewed · awaiting an author's approval"
  | "Changes requested"
  | "Replied"
  /** #250 D2 — a reply that also resolved the question it answered. */
  | "Answered"
  | "Resolved"
  | "Accepted"
  | "Declined"
  /**
   * A suggestion the user WROTE (not one they decided on). Unreachable today —
   * the only surface that creates suggestions is the reader, which enqueues
   * with `itemId: null` because a passage you just selected has no inbox row.
   * It is in the union so `ledgerOutcomeFor` stays total over PendingAction
   * rather than mapping a create op onto someone else's receipt wording.
   */
  | "Suggested";

export interface LedgerEntry {
  itemId: string;
  docPath: string;
  outcome: LedgerOutcome;
  state: "pending" | "confirmed" | "failed";
  at: number;
}

export type InboxState =
  | { status: "idle" }
  | { status: "loading"; ws: string }
  | {
      status: "loaded";
      ws: string;
      /** Already minus `cleared` — the renderable list. */
      items: InboxItem[];
      /**
       * The RAW sweep rows the partition above was derived from — every open
       * marker in the workspace, addressed to anyone, `type: "approval"`
       * decision records included (epic #406 Phase 2).
       *
       * Published because two surfaces need a fact about the DOCUMENT rather
       * than about this viewer, and the partitioned list cannot answer either:
       *
       *   - the landing's "N open" beside a document, which must be the same
       *     number the document header prints (`doc-activity.ts`) — from the
       *     partition it read "1 open" on a document carrying eight threads
       *     merely because seven of them name somebody else;
       *   - the phone approval card's "you last approved vM", which is read
       *     off the viewer's own approval RECORD — and a record is exactly
       *     what `partitionInbox` refuses to treat as work.
       *
       * NOT filtered by `cleared`: clearing hides a TASK, and these rows are
       * evidence, not tasks. It is the sweep, verbatim.
       */
      sources: InboxSource[];
      /**
       * #1167 D3: the RESOLVED-question sweep's rows, verbatim — what
       * `partitionUpdates` reads for "answered your question". Empty when the
       * store was built without `answeredSweep`, or when that request failed
       * in any way: it is a second, opt-in read and never fails the inbox.
       */
      answered: InboxSource[];
      counts: InboxCounts;
      cleared: ReadonlySet<string>;
      ledger: LedgerEntry[];
      refreshing: boolean;
      /**
       * False until an approval_request marker is seen in the sweep — including
       * one addressed to someone else. The backend does not emit that type yet,
       * so false is the normal case.
       *
       * It does NOT hide the lane: InboxScreen renders every chip
       * unconditionally and uses this flag for the empty-state COPY instead —
       * "sign-off requests aren't available yet" rather than an implied "you
       * cleared them all". A chip that vanishes and reappears as the backend
       * gains the type would be the more confusing surface.
       */
      approvalLaneSupported: boolean;
    }
  | { status: "failed"; ws: string; failure: ListFailure };

export interface InboxStore {
  getState(): InboxState;
  subscribe(listener: () => void): () => void;
  /** Cold load for a workspace. Bumps the generation; late responses drop. Never rejects. */
  open(ws: string): Promise<void>;
  /**
   * Re-sweep in place. Sets `refreshing`; on failure the existing items are
   * KEPT (never blanked to an error screen) and only `refreshing` drops.
   *
   * From a FAILED state on the same `ws` it is the retry: it re-runs a full
   * open-style load, because there is no list to keep and a failed screen with
   * no way out is a dead end. No-op from every other state. Never rejects.
   */
  refresh(ws: string): Promise<void>;
  /** Optimistically hide an item and record a pending ledger entry. */
  clear(item: InboxItem, outcome: LedgerOutcome): void;
  /** Undo a clear(): un-hide and drop the item's ledger entries. */
  restore(itemId: string): void;
  /**
   * Report the real write's result against the pending ledger entry.
   * `"failed"` ALSO un-hides the item — the ledger keeps the failed receipt,
   * and the queue gets the task back so the user can act again.
   */
  settle(itemId: string, state: "confirmed" | "failed", outcome?: LedgerOutcome): void;
  reset(): void;
}

export interface InboxStoreDeps {
  request: DaemonRequest;
  identity: IdentityStore;
  /** Abort the sweep after this many ms (default 10000 — it is a full scan). */
  timeoutMs?: number;
  /**
   * #1167 D3: also sweep `?status=resolved&type=question`, in parallel, for
   * the Updates list's "answered your question" rows. Default false — one
   * request, as before. A second workspace read per refresh, accepted under
   * the scale note in this file's header.
   */
  answeredSweep?: boolean;
  /** #1167 D6: is `ws` a workspace only the viewer can reach? Default: no. */
  isSolo?: (ws: string) => boolean;
  /**
   * #1168: does the viewer's standing on `ws` admit answering any question
   * (`callerCanEdit`)? Default: unknown — the party rule alone decides.
   */
  canEdit?: (ws: string) => boolean;
}

function markersSweepPath(ws: string): string {
  return `/v1/workspaces/${encodeURIComponent(ws)}/markers?status=open`;
}

function answeredSweepPath(ws: string): string {
  return `/v1/workspaces/${encodeURIComponent(ws)}/markers?status=resolved&type=question`;
}

/** Validate-then-use parse of one sweep row. Bad rows are skipped, not fatal. */
function parseSweepItems(body: unknown): InboxSource[] | null {
  if (body === null || typeof body !== "object") return null;
  const raw = (body as Record<string, unknown>)["items"];
  if (!Array.isArray(raw)) return null;
  const items: InboxSource[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const docPath = rec["docPath"];
    if (typeof docPath !== "string" || docPath === "") continue;
    const marker = parseAnnotation(rec["marker"]);
    if (marker === null) continue;
    items.push({
      docPath,
      marker,
      ...(marker.type === "approval" && typeof rec["stale"] === "boolean"
        ? { stale: rec["stale"] }
        : {}),
      // #1166: only the host's literal `true` counts; anything else is "not said".
      ...(rec["askedForCaller"] === true ? { askedForCaller: true } : {}),
    });
  }
  return items;
}

function countLanes(items: readonly InboxItem[]): InboxCounts {
  const counts: InboxCounts = {
    all: items.length,
    approval: 0,
    question: 0,
    comment: 0,
    suggestion: 0,
  };
  for (const item of items) counts[item.lane] += 1;
  return counts;
}

export function createInboxStore(deps: InboxStoreDeps): InboxStore {
  const timeoutMs = deps.timeoutMs ?? 10000;

  let state: InboxState = { status: "idle" };
  const listeners = new Set<() => void>();

  // The unfiltered partition. `state.items` is this minus `cleared`, so
  // restore() can put a row back without re-fetching.
  let allItems: InboxItem[] = [];
  // The sweep the partition above came from, kept verbatim — see InboxState's
  // `sources`. Reset wherever `allItems` is, or a workspace switch would leave
  // the previous workspace's markers answering questions about this one.
  let allSources: InboxSource[] = [];
  // The resolved-question sweep — see InboxState's `answered`. Reset with
  // `allSources`, for the same reason.
  let allAnswered: InboxSource[] = [];
  let cleared = new Set<string>();
  let ledger: LedgerEntry[] = [];
  let approvalLaneSupported = false;

  // Stale-drop: bumped by open() and reset() only. refresh() captures it and
  // additionally re-checks the loaded workspace before committing.
  let generation = 0;
  let activeController: AbortController | null = null;

  function setState(next: InboxState): void {
    state = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Subscriber errors are swallowed to preserve state-machine integrity.
      }
    }
  }

  function visibleItems(): InboxItem[] {
    return allItems.filter((item) => !cleared.has(item.id));
  }

  /** Rebuild the loaded state from the current internals. */
  function commitLoaded(ws: string, refreshing: boolean): void {
    const items = visibleItems();
    setState({
      status: "loaded",
      ws,
      items,
      sources: [...allSources],
      answered: [...allAnswered],
      counts: countLanes(items),
      cleared: new Set(cleared),
      ledger: [...ledger],
      refreshing,
      approvalLaneSupported,
    });
  }

  function currentPrincipal(): CurrentPrincipal | null {
    const identity = deps.identity.getState();
    if (identity.kind === "ready") return identity.principal;
    if (identity.kind === "error") return identity.lastKnown;
    return null;
  }

  /**
   * Run the sweep. Returns null when this call lost the generation race (drop
   * silently — no state change).
   */
  async function sweep(
    gen: number,
    ws: string
  ): Promise<
    | { kind: "items"; items: InboxSource[]; answered: InboxSource[] }
    | { kind: "failure"; failure: ListFailure }
    | null
  > {
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    // Fired FIRST so the open sweep stays the first request a test sees.
    const openRead = readOpen(ws, controller.signal);
    // The answered sweep: any failure at all is an empty list, never the
    // inbox's failure — the open sweep alone decides that.
    const answeredRead: Promise<InboxSource[]> =
      deps.answeredSweep === true ? readAnswered(ws, controller.signal) : Promise.resolve([]);

    const [open, answered] = await Promise.all([openRead, answeredRead]);
    // Cleared only once BOTH have settled, so neither runs without a timeout.
    clearTimeout(timer);
    if (gen !== generation) return null;
    if (open.kind === "unreachable") return { kind: "failure", failure: { kind: "unreachable" } };
    const { res, body } = open;

    if (!res.ok) {
      if (isErrorEnvelope(body)) return { kind: "failure", failure: { kind: "envelope", envelope: body } };
      return { kind: "failure", failure: { kind: "malformed-response" } };
    }

    const items = parseSweepItems(body);
    if (items === null) return { kind: "failure", failure: { kind: "malformed-response" } };
    return { kind: "items", items, answered };
  }

  async function readOpen(
    ws: string,
    signal: AbortSignal
  ): Promise<{ kind: "unreachable" } | { kind: "response"; res: Response; body: unknown }> {
    let res: Response;
    try {
      res = await deps.request(markersSweepPath(ws), { signal });
    } catch {
      return { kind: "unreachable" };
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { kind: "response", res, body };
  }

  async function readAnswered(ws: string, signal: AbortSignal): Promise<InboxSource[]> {
    try {
      const res = await deps.request(answeredSweepPath(ws), { signal });
      if (!res.ok) return [];
      return parseSweepItems(await res.json()) ?? [];
    } catch {
      return [];
    }
  }

  /** Adopt a sweep result: flip lane support, re-partition, keep `cleared`. */
  function adopt(ws: string, source: InboxSource[], answered: InboxSource[]): void {
    if (source.some(({ marker }) => isApprovalRequest(marker))) approvalLaneSupported = true;
    allSources = source;
    allAnswered = answered;
    allItems = partitionInbox(source, currentPrincipal(), {
      solo: deps.isSolo?.(ws) ?? false,
      canEdit: deps.canEdit?.(ws) ?? false,
    });
  }

  async function doOpen(ws: string): Promise<void> {
    generation += 1;
    const gen = generation;
    activeController?.abort();
    allItems = [];
    allSources = [];
    allAnswered = [];
    cleared = new Set<string>();
    ledger = [];
    approvalLaneSupported = false;

    setState({ status: "loading", ws });

    const result = await sweep(gen, ws);
    if (result === null) return; // stale — a newer open()/reset() owns the state
    if (result.kind === "failure") {
      setState({ status: "failed", ws, failure: result.failure });
      return;
    }
    adopt(ws, result.items, result.answered);
    commitLoaded(ws, false);
  }

  async function doRefresh(ws: string): Promise<void> {
    // Retry out of a dead end. A failed load leaves nothing to refresh in
    // place, so this delegates to the cold path — which bumps the generation,
    // aborts anything in flight, and starts from `loading`.
    if (state.status === "failed" && state.ws === ws) return doOpen(ws);
    if (state.status !== "loaded" || state.ws !== ws) return;
    const gen = generation;
    commitLoaded(ws, true);

    const result = await sweep(gen, ws);
    if (result === null) return; // stale
    // A refresh landing after a workspace switch must not write into the new one.
    if (gen !== generation || state.status !== "loaded" || state.ws !== ws) return;
    if (result.kind === "failure") {
      // Never blank the list on a refresh failure — keep what is on screen.
      commitLoaded(ws, false);
      return;
    }
    adopt(ws, result.items, result.answered);
    commitLoaded(ws, false);
  }

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open(ws: string): Promise<void> {
      return doOpen(ws).catch(() => {
        setState({ status: "failed", ws, failure: { kind: "unreachable" } });
      });
    },
    refresh(ws: string): Promise<void> {
      return doRefresh(ws).catch(() => {
        if (state.status === "loaded" && state.ws === ws) commitLoaded(ws, false);
        // A retry that took the doOpen() path left `loading` on screen; an
        // unexpected throw there must land on the failed screen, which at
        // least offers the retry again, rather than spinning forever.
        else if (state.status === "loading" && state.ws === ws)
          setState({ status: "failed", ws, failure: { kind: "unreachable" } });
      });
    },
    clear(item: InboxItem, outcome: LedgerOutcome): void {
      if (state.status !== "loaded") return;
      if (cleared.has(item.id)) return;
      cleared.add(item.id);
      // A settle("failed") puts the row back WITHOUT dropping its receipt, so
      // a second attempt would otherwise stack a new pending row on top of the
      // old failed one and the strip would tell two stories about one task.
      // The newest attempt is the whole truth: drop the superseded rows, the
      // same "one id, one story" rule restore() keeps.
      ledger = [
        ...ledger.filter((entry) => entry.itemId !== item.id),
        { itemId: item.id, docPath: item.docPath, outcome, state: "pending", at: Date.now() },
      ];
      commitLoaded(state.ws, state.refreshing);
    },
    restore(itemId: string): void {
      if (state.status !== "loaded") return;
      if (!cleared.has(itemId)) return;
      cleared.delete(itemId);
      // Drop EVERY row for the id — a clear→restore→clear cycle must not leave
      // an orphaned receipt behind.
      ledger = ledger.filter((entry) => entry.itemId !== itemId);
      commitLoaded(state.ws, state.refreshing);
    },
    settle(itemId: string, next: "confirmed" | "failed", outcome?: LedgerOutcome): void {
      if (state.status !== "loaded") return;
      let changed = false;
      ledger = ledger.map((entry) => {
        if (entry.itemId !== itemId) return entry;
        // Issue #887 D10.4: a LANDED write may correct the receipt it was
        // cleared with — the reviewer-seat stamp is only known once the host
        // has answered. A failed write keeps the words the user was shown.
        const nextOutcome = next === "confirmed" && outcome !== undefined ? outcome : entry.outcome;
        if (entry.state === next && entry.outcome === nextOutcome) return entry;
        changed = true;
        return { ...entry, state: next, outcome: nextOutcome };
      });
      // The write did not land, so the task is still the user's to do: put the
      // row back in the queue while the ledger keeps the failed receipt. The
      // un-clear is its own reason to re-commit — a settle that only un-hides
      // (the ledger row was already "failed") must still re-render.
      if (next === "failed" && cleared.delete(itemId)) changed = true;
      // Settling an id that changed nothing is a silent no-op.
      if (!changed) return;
      commitLoaded(state.ws, state.refreshing);
    },
    reset(): void {
      generation += 1;
      activeController?.abort();
      activeController = null;
      allItems = [];
      allSources = [];
      allAnswered = [];
      cleared = new Set<string>();
      ledger = [];
      approvalLaneSupported = false;
      setState({ status: "idle" });
    },
  };
}
