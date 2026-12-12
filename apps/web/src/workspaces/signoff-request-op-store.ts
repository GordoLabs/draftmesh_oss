// Sign-off-request write state machine (approval_request, layer 3).
//
// submit(): one POST .../markers per requestee, type "approval_request".
//
// SEQUENTIAL, AND CAS-CHAINED — not a fan-out. Every marker write moves the
// document's HEAD, so each POST's returned versionId becomes the next POST's
// baseVersionId. Issuing them in parallel would send one base to N writes and
// earn N-1 guaranteed 412s: asking three people to sign off would reach one.
//
// STOP ON FIRST FAILURE. Once a POST fails, the base this store holds is the
// last one it was told about and may be stale (a 412 says so outright), so
// continuing would produce failures that say nothing about the remaining
// requestees. The unattempted ones are counted into `failed` alongside the one
// that actually failed, and the single `failure` is the cause that explains
// them all.
//
// `partial` IS A REAL OUTCOME AND IS NOT SUCCESS. Some people were asked and
// others were not; rendering it as success would tell the author their
// document is queued for review by someone who will never see it. It carries
// both lists so the caller can name who still needs asking.
//
// DEVIATION from the layer-3 brief, deliberate: `partial` also carries the
// last successful `versionId`. A partial run MOVED HEAD exactly as a full one
// does, so it must drive the same adopt-refresh (document-view's
// approval-adopt effect) — without a versionId the caller's held base stays
// stale and the very requests just written never render.
//
// No 412 recovery: unlike approval-op-store, a stale base here is simply a
// failure for that requestee. There is no reviewer-read-the-prose invariant to
// protect — the ask is re-issuable, and a silent retry would risk asking the
// same person twice.
//
// cancel(): one PATCH .../markers/{id} {status:"resolved"} — "Cancel request"
// on a card (issue #944 D4). The same close a re-send's retire step sends,
// with the same single 409 retry; every state it produces carries `cancels`.
//
// Generation counter: reset() bumps the generation so a late response from a
// run issued before a doc-switch is dropped silently.

import { isErrorEnvelope, type MarkerRequirement, type PrincipalRef } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import type { ListFailure } from "./list-failure";
import { markerOpPath, markerPatchPath, parseMarkerOpBody } from "./marker-op-store";
import { docReadPath } from "./doc-read-store";

export type SignoffRequestOpState =
  | { status: "idle" }
  | {
      status: "posting";
      ws: string;
      path: string;
      done: number;
      total: number;
      resend?: true;
      cancels?: string;
    }
  | {
      status: "succeeded";
      ws: string;
      path: string;
      versionId: string;
      resend?: true;
      /**
       * Issue #944 D4 — a bare CANCEL: the id of the request this run closed.
       * Like `resend`, it tells the composer (which reads the same store) the
       * outcome is not its own send; unlike `resend`, nothing was asked.
       */
      cancels?: string;
      /**
       * A re-send whose new ask landed but whose cancel of the name-only one
       * it replaces did not (issue #471 D5) — so the old request is still
       * open. NOT a full success, and the surface must say so. `sentTo` names
       * who the new ask went to.
       */
      cancelFailed?: true;
      sentTo?: string;
    }
  | {
      status: "partial";
      ws: string;
      path: string;
      succeeded: PrincipalRef[];
      failed: PrincipalRef[];
      failure: ListFailure;
      /** The last successful write's versionId — HEAD moved, so the caller
       *  must adopt it exactly as it does on `succeeded`. */
      versionId: string;
      resend?: true;
    }
  | {
      status: "failed";
      ws: string;
      path: string;
      /** Empty on a failed cancel — nobody was being asked. */
      failed: PrincipalRef[];
      failure: ListFailure;
      resend?: true;
      /** Issue #944 D4: the request a failed cancel left open. */
      cancels?: string;
    };

/**
 * Doc-scope guard, the same one `markerOpStateForDoc` exists for and for the
 * same reason: `reset()` is called on the ordinary doc-switch route, but that
 * is not the only route into a new document, and a `partial` banner left over
 * from doc A names people who were asked about doc A. Its retry re-seeds the
 * picker, so an unscoped banner is a write into the wrong document waiting to
 * happen, not just wrong text.
 */
export function signoffRequestStateForDoc(
  state: SignoffRequestOpState,
  doc: { ws: string; path: string } | null
): SignoffRequestOpState {
  if (state.status === "idle") return state;
  if (doc === null) return { status: "idle" };
  return state.ws === doc.ws && state.path === doc.path ? state : { status: "idle" };
}

export interface SignoffRequestSubmitArgs {
  ws: string;
  path: string;
  baseVersionId: string;
  requestees: PrincipalRef[];
  note?: string;
  /**
   * Issue #469: the day the sign-off is wanted by, `YYYY-MM-DD`. Sent on
   * EVERY requestee's marker — one ask, one deadline. The desktop composer and
   * the phone's ask sheet both submit through this one store, so there is no
   * second request path for the field to go missing from.
   */
  dueDate?: string;
  /**
   * Issue #471 D5 — a RE-SEND: the id of the open, name-only request this ask
   * replaces. Once every POST has landed, that request is cancelled (status →
   * resolved) on the chain's new base.
   *
   * Why cancel-plus-new rather than a PATCH of `assignedTo`: the engine
   * refuses an `assignedTo` patch on an `approval_request` outright
   * (marker-ops.ts — "reassignment is cancel plus a new request"), and only a
   * NEWLY ADDED request is delivered by the sign-off email tap. The new ask
   * goes FIRST so a failure never leaves the person un-asked. The cancel
   * gets one retry on a 409 (after re-reading the document's head); if it
   * still fails the outcome is `succeeded` with `cancelFailed: true`, which
   * the surface reports — the old request is still open. Once the POST has
   * landed the cancel always runs, even across a reset.
   *
   * Every state this run produces carries `resend: true`, so the composer —
   * which reads the same store — does not mistake it for its own send and
   * clear (or re-seed) a composition the viewer never sent.
   */
  supersedes?: string;
  /**
   * Phase 4: who must decide each request ("human" | "addressee"). Sent on
   * every requestee's marker, and only when set — absent means anyone who can.
   */
  requires?: MarkerRequirement;
}

/**
 * Issue #944 D4 — "Cancel request" on a sign-off card: close one open
 * `approval_request` and ask nobody. The PATCH a re-send's retire step sends
 * (`{baseVersionId, status:"resolved"}`, one re-read and retry on a 409), on
 * its own. The server rates it as a close (the asker, the addressee, `edit`,
 * the owner) and its sign-off tap reads a bare open → resolved flip as
 * `no_decision`, so no email goes out.
 */
export interface SignoffCancelArgs {
  ws: string;
  path: string;
  baseVersionId: string;
  markerId: string;
}

export interface SignoffRequestOpStore {
  getState(): SignoffRequestOpState;
  subscribe(listener: () => void): () => void;
  submit(args: SignoffRequestSubmitArgs): Promise<void>;
  /** Issue #944 D4: cancel one open request (see `SignoffCancelArgs`). */
  cancel(args: SignoffCancelArgs): Promise<void>;
  reset(): void;
}

export interface SignoffRequestOpStoreDeps {
  request: DaemonRequest;
  timeoutMs?: number;
}

type PostOutcome = { kind: "ok"; versionId: string } | { kind: "failed"; failure: ListFailure };

export function createSignoffRequestOpStore(
  deps: SignoffRequestOpStoreDeps
): SignoffRequestOpStore {
  const timeoutMs = deps.timeoutMs ?? 5000;

  let state: SignoffRequestOpState = { status: "idle" };
  const listeners = new Set<() => void>();
  let generation = 0;

  function setState(next: SignoffRequestOpState): void {
    state = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // subscriber errors never corrupt the state machine
      }
    }
  }

  async function postOne(
    args: SignoffRequestSubmitArgs,
    requestee: PrincipalRef,
    baseVersionId: string
  ): Promise<PostOutcome> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(markerOpPath(args.ws, args.path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseVersionId,
          type: "approval_request",
          // Doc-level: the engine ignores this anchor for a request. Sent in
          // the wire's required shape rather than omitted.
          anchor: { quote: "", spliceByteOffset: 0 },
          // contentHash/versionId are the daemon's to stamp — a client-sent
          // pin would be discarded, so none is sent.
          payload: {
            ...(args.note !== undefined && args.note !== "" ? { note: args.note } : {}),
            ...(args.dueDate !== undefined && args.dueDate !== "" ? { dueDate: args.dueDate } : {}),
          },
          assignedTo: requestee,
          ...(args.requires !== undefined ? { requires: args.requires } : {}),
        }),
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      return { kind: "failed", failure: { kind: "unreachable" } };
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
      const failure: ListFailure = isErrorEnvelope(body)
        ? { kind: "envelope", envelope: body }
        : { kind: "malformed-response" };
      return { kind: "failed", failure };
    }
    const parsed = parseMarkerOpBody(body);
    // A 200 whose versionId we cannot read is a failure, not a success: the
    // chain has nothing to advance to, and every later POST would carry a
    // base the daemon has already moved past.
    if (parsed === null) {
      return { kind: "failed", failure: { kind: "malformed-response" } };
    }
    return { kind: "ok", versionId: parsed.versionId };
  }

  /** The `versionId` of a JSON body, or null. */
  function versionIdOf(body: unknown): string | null {
    if (body === null || typeof body !== "object") return null;
    const v = (body as Record<string, unknown>)["versionId"];
    return typeof v === "string" && v !== "" ? v : null;
  }

  /**
   * Cancel the request a re-send replaces (issue #471 D5), or the one a bare
   * cancel names (#944 D4). The PATCH the engine accepts on an
   * `approval_request`: a status flip, nothing else. `stale` is a 409 — a
   * valid but moved-on base, worth one re-read. A refusal carries its
   * envelope, so the bare cancel can say why in the shared wording.
   */
  async function cancelOne(
    args: { ws: string; path: string },
    markerId: string,
    baseVersionId: string
  ): Promise<
    | { kind: "ok"; versionId: string }
    | { kind: "stale"; failure: ListFailure }
    | { kind: "failed"; failure: ListFailure }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await deps.request(markerPatchPath(args.ws, args.path, markerId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseVersionId, status: "resolved" }),
        signal: controller.signal,
      });
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      const failure: ListFailure = isErrorEnvelope(body)
        ? { kind: "envelope", envelope: body }
        : { kind: "malformed-response" };
      if (res.status === 409) return { kind: "stale", failure };
      if (!res.ok) return { kind: "failed", failure };
      // Only the new HEAD is needed — the caller adopts through a refresh.
      const versionId = versionIdOf(body);
      return versionId === null
        ? { kind: "failed", failure: { kind: "malformed-response" } }
        : { kind: "ok", versionId };
    } catch {
      return { kind: "failed", failure: { kind: "unreachable" } };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The document's current versionId, re-read for a cancel's one retry. */
  async function readHead(args: { ws: string; path: string }): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await deps.request(docReadPath(args.ws, args.path), { signal: controller.signal });
      if (!res.ok) return null;
      return versionIdOf(await res.json());
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Close one request: one cancel, and on a 409 one re-read of the document's
   * head and one retry. Shared by a re-send's retire step and the bare
   * cancel, so the two can never disagree about what a cancel is.
   */
  async function closeRequest(
    args: { ws: string; path: string },
    markerId: string,
    base: string
  ): Promise<{ kind: "ok"; versionId: string } | { kind: "failed"; failure: ListFailure }> {
    const first = await cancelOne(args, markerId, base);
    if (first.kind !== "stale") return first;
    const fresh = await readHead(args);
    if (fresh === null) return { kind: "failed", failure: first.failure };
    const second = await cancelOne(args, markerId, fresh);
    return second.kind === "stale" ? { kind: "failed", failure: second.failure } : second;
  }

  /**
   * Retire the superseded request once its replacement has landed.
   * The new versionId on success, null when the old request is still open.
   */
  async function retireSuperseded(
    args: SignoffRequestSubmitArgs,
    base: string
  ): Promise<string | null> {
    const closed = await closeRequest(args, args.supersedes as string, base);
    return closed.kind === "ok" ? closed.versionId : null;
  }

  async function doCancel(args: SignoffCancelArgs): Promise<void> {
    if (state.status === "posting") return; // inflight dedup — UI also disables the button
    if (args.markerId === "") return;
    generation += 1;
    const gen = generation;
    const { ws, path, markerId } = args;
    setState({ status: "posting", ws, path, done: 0, total: 1, cancels: markerId });
    const closed = await closeRequest(args, markerId, args.baseVersionId);
    // A reset (doc switch) drops the report, never the write.
    if (gen !== generation) return;
    if (closed.kind === "failed") {
      setState({ status: "failed", ws, path, failed: [], failure: closed.failure, cancels: markerId });
      return;
    }
    setState({ status: "succeeded", ws, path, versionId: closed.versionId, cancels: markerId });
  }

  async function doSubmit(args: SignoffRequestSubmitArgs): Promise<void> {
    if (state.status === "posting") return; // inflight dedup — UI also disables submit
    if (args.requestees.length === 0) return; // nobody to ask: no write, no state change
    generation += 1;
    const gen = generation;
    const { ws, path } = args;
    const total = args.requestees.length;
    const resend = args.supersedes !== undefined && args.supersedes !== "";
    const tag = resend ? ({ resend: true } as const) : {};
    setState({ status: "posting", ws, path, done: 0, total, ...tag });

    const succeeded: PrincipalRef[] = [];
    let base = args.baseVersionId;
    let lastVersionId = "";

    for (let i = 0; i < total; i++) {
      const requestee = args.requestees[i]!;
      const outcome = await postOne(args, requestee, base);
      if (gen !== generation) {
        // A reset (doc switch) makes this run's STATE stale, not its writes.
        // A re-send whose new ask landed must still retire the one it
        // replaces, or the document is left holding both — nothing about the
        // outcome is reported, because nobody is listening for it any more.
        if (resend && outcome.kind === "ok" && i === total - 1) {
          await retireSuperseded(args, outcome.versionId);
        }
        return;
      }
      if (outcome.kind === "failed") {
        // Everyone from here on is unattempted — reported as failed under the
        // same cause, never silently dropped.
        const failed = args.requestees.slice(i);
        if (succeeded.length === 0) {
          setState({ status: "failed", ws, path, failed, failure: outcome.failure, ...tag });
        } else {
          setState({
            status: "partial",
            ws,
            path,
            succeeded,
            failed,
            failure: outcome.failure,
            versionId: lastVersionId,
            ...tag,
          });
        }
        return;
      }
      succeeded.push(requestee);
      base = outcome.versionId;
      lastVersionId = outcome.versionId;
      setState({ status: "posting", ws, path, done: succeeded.length, total, ...tag });
    }

    if (resend) {
      // The new ask has landed; only now retire the one it replaces. Run to
      // completion whatever happens to the generation meanwhile — only the
      // report is dropped.
      const cancelled = await retireSuperseded(args, lastVersionId);
      if (gen !== generation) return;
      if (cancelled === null) {
        setState({
          status: "succeeded",
          ws,
          path,
          versionId: lastVersionId,
          resend: true,
          cancelFailed: true,
          sentTo: succeeded.map((r) => r.name).join(", "),
        });
        return;
      }
      lastVersionId = cancelled;
    }

    setState({ status: "succeeded", ws, path, versionId: lastVersionId, ...tag });
  }

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    submit: (args) =>
      doSubmit(args).catch(() => {
        setState({
          status: "failed",
          ws: args.ws,
          path: args.path,
          failed: args.requestees,
          failure: { kind: "unreachable" },
          ...(args.supersedes !== undefined && args.supersedes !== ""
            ? { resend: true as const }
            : {}),
        });
      }),
    cancel: (args) =>
      doCancel(args).catch(() => {
        setState({
          status: "failed",
          ws: args.ws,
          path: args.path,
          failed: [],
          failure: { kind: "unreachable" },
          cancels: args.markerId,
        });
      }),
    reset(): void {
      generation += 1;
      setState({ status: "idle" });
    },
  };
}
