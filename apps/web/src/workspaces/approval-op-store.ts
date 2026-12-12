// Approval-write state machine (feat-2026-07-16-signoff).
//
// submit(): POST …/docs/{path}/approvals → posting → succeeded | content-changed | failed.
//
// The 412 path is where the feature's integrity lives, and it is DELIBERATELY
// not a blanket retry (retryIfMarkerStale has previously masked a real 412
// bug — see version-gate-per-document): on 412 the store re-reads the doc and
// compares contentHash. Unchanged (someone merely commented) → retry ONCE
// with the fresh base: the decision still refers to the prose the reviewer
// read. Changed → refuse and report `content-changed`: silently approving
// bytes the reviewer never read is the exact failure this feature prevents.
// The retry that comes back 412 AGAIN splits on the DECISION — `approved`
// reports `content-changed` (integrity first), `changes_requested` stays a
// retryable failure so the user's typed note keeps a send path. See the arm at
// the bottom of doSubmit.
//
// 412 detection is keyed off the HTTP status code, not envelope validation —
// a 412 is a 412 regardless of whether its body happens to satisfy
// isErrorEnvelope's strict shape check. This mirrors the daemon's own
// precondition_failed → 412 mapping (SYNC_ERRORS) and keeps the stale-vs-
// failed split robust even against a malformed/partial error body.
//
// Generation counter: reset() bumps the generation so a late response from an
// op issued before a doc-switch is dropped silently.

import { isErrorEnvelope } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { noopTelemetry, type Telemetry } from "../connection/telemetry";
import type { ListFailure } from "./list-failure";
import { docReadPath, parseDocReadBody } from "./doc-read-store";

export type ApprovalDecision = "approved" | "changes_requested";

export type ApprovalOpState =
  | { status: "idle" }
  | { status: "posting"; ws: string; path: string; decision: ApprovalDecision }
  | {
      status: "succeeded";
      ws: string;
      path: string;
      decision: ApprovalDecision;
      versionId: string;
      contentHash: string;
      /**
       * Issue #887 D10.4: the cloud host stamped the approval it just minted
       * `seat: "reviewer"` — recorded, but not an approval of the document
       * until an author approves. Absent for every author (and every local
       * daemon), so an author's success state is unchanged.
       */
      seat?: "reviewer";
    }
  | { status: "content-changed"; ws: string; path: string; decision: ApprovalDecision }
  | { status: "failed"; ws: string; path: string; decision: ApprovalDecision; failure: ListFailure };

export interface ApprovalSubmitArgs {
  ws: string;
  path: string;
  decision: ApprovalDecision;
  note?: string;
  baseVersionId: string;
  /** The contentHash of the doc the reviewer is looking at (from the doc read). */
  expectedContentHash: string;
}

export interface ApprovalOpStore {
  getState(): ApprovalOpState;
  subscribe(listener: () => void): () => void;
  submit(args: ApprovalSubmitArgs): Promise<void>;
  reset(): void;
}

export interface ApprovalOpStoreDeps {
  request: DaemonRequest;
  telemetry?: Telemetry;
  timeoutMs?: number;
}

export function approvalsPath(ws: string, path: string): string {
  return `${docReadPath(ws, path)}/approvals`;
}

interface PostOutcome {
  kind: "ok" | "stale" | "failed";
  versionId?: string;
  contentHash?: string;
  /** The seat stamp on OUR minted marker (see mintedApprovalSeat). */
  seat?: "reviewer";
  failure?: ListFailure;
  /**
   * The 412's own error envelope, when it carried one. Only the `stale` arm
   * sets it, and only one caller reads it: the second-stale changes-requested
   * arm at the bottom of doSubmit, which reports a retryable failure and would
   * otherwise have to fabricate `unreachable` — naming connectivity for a
   * document that is simply churning. The daemon already described this
   * condition; render its words rather than inventing worse ones.
   */
  staleEnvelope?: ListFailure;
}

/**
 * Read the seat of THIS write's approval by the host's markerId and stamped
 * principal when supplied (foreign edits can duplicate IDs). Older hosts
 * omit the ID, so retain their timestamp/decision heuristic as a fallback.
 * With an ID, never borrow another principal's seat because of clock skew.
 */
export function mintedApprovalSeat(body: unknown, decision: ApprovalDecision): "reviewer" | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const approvals = record["approvals"];
  if (!Array.isArray(approvals)) return undefined;
  const markerId = record["markerId"];
  const hasMarkerId = typeof markerId === "string" && markerId !== "";
  const markerPrincipalId = record["markerPrincipalId"];
  let newest: { at: number; payload: Record<string, unknown> } | null = null;
  for (const candidate of approvals as unknown[]) {
    if (candidate === null || typeof candidate !== "object") continue;
    const rec = candidate as Record<string, unknown>;
    if (hasMarkerId && rec["id"] !== markerId) continue;
    if (hasMarkerId && typeof markerPrincipalId === "string" && rec["principalId"] !== markerPrincipalId) continue;
    const payload = rec["payload"];
    if (payload === null || typeof payload !== "object") continue;
    const p = payload as Record<string, unknown>;
    if (p["decision"] !== decision) continue;
    if (hasMarkerId) return p["seat"] === "reviewer" ? "reviewer" : undefined;
    const at = typeof rec["timestamp"] === "string" ? Date.parse(rec["timestamp"]) : Number.NaN;
    const when = Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
    if (newest === null || when >= newest.at) newest = { at: when, payload: p };
  }
  return newest?.payload["seat"] === "reviewer" ? "reviewer" : undefined;
}

export function createApprovalOpStore(deps: ApprovalOpStoreDeps): ApprovalOpStore {
  const telemetry = deps.telemetry ?? noopTelemetry;
  void telemetry; // reserved: no approval events in the WebTelemetryEvent union yet
  const timeoutMs = deps.timeoutMs ?? 5000;

  let state: ApprovalOpState = { status: "idle" };
  const listeners = new Set<() => void>();
  let generation = 0;

  function setState(next: ApprovalOpState): void {
    state = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // subscriber errors never corrupt the state machine
      }
    }
  }

  async function postOnce(args: ApprovalSubmitArgs): Promise<PostOutcome> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(approvalsPath(args.ws, args.path), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: args.decision,
          ...(args.note !== undefined && args.note !== "" ? { note: args.note } : {}),
          baseVersionId: args.baseVersionId,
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
    if (res.ok) {
      const rec = (body ?? {}) as Record<string, unknown>;
      // versionId is load-bearing: a 200 with a missing/mistyped versionId
      // would "succeed" with "", and a "" versionId feeds
      // lastApprovalAdoptRef's dedup in document-view — a second such
      // success would then silently skip the adopt-refresh. Treat it as a
      // malformed response rather than a silent success (final-review Minor
      // #6). contentHash stays lenient (missing → "") — it only drives the
      // staleness badge, not a dedup key.
      if (typeof rec["versionId"] !== "string") {
        return { kind: "failed", failure: { kind: "malformed-response" } };
      }
      const versionId = rec["versionId"];
      const contentHash = typeof rec["contentHash"] === "string" ? rec["contentHash"] : "";
      const seat = mintedApprovalSeat(body, args.decision);
      return { kind: "ok", versionId, contentHash, ...(seat === undefined ? {} : { seat }) };
    }
    if (res.status === 412) {
      return {
        kind: "stale",
        staleEnvelope: isErrorEnvelope(body)
          ? { kind: "envelope", envelope: body }
          : { kind: "malformed-response" },
      };
    }
    const failure: ListFailure = isErrorEnvelope(body)
      ? { kind: "envelope", envelope: body }
      : { kind: "malformed-response" };
    return { kind: "failed", failure };
  }

  /**
   * Re-read the doc for its current contentHash + versionId. Classifies
   * failures the same way `postOnce` does — transport throw → unreachable;
   * a non-2xx error envelope → envelope; a non-2xx non-envelope body or an
   * unparseable/contract-invalid 2xx body → malformed-response. Collapsing
   * these into one generic failure would mislabel e.g. a 500 server_error as
   * "unreachable" (connectivity/retry advice), which `list-failure.ts`
   * reserves for actual transport failures.
   */
  async function reRead(
    ws: string,
    path: string
  ): Promise<{ kind: "ok"; contentHash: string; versionId: string } | { kind: "failed"; failure: ListFailure }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(docReadPath(ws, path), { signal: controller.signal, cache: "no-store" });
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
    const parsed = parseDocReadBody(body);
    if (parsed === null) {
      return { kind: "failed", failure: { kind: "malformed-response" } };
    }
    return { kind: "ok", contentHash: parsed.contentHash, versionId: parsed.versionId };
  }

  async function doSubmit(args: ApprovalSubmitArgs): Promise<void> {
    if (state.status === "posting") return; // inflight dedup — UI also disables buttons
    generation += 1;
    const gen = generation;
    const { ws, path, decision } = args;
    setState({ status: "posting", ws, path, decision });

    const first = await postOnce(args);
    if (gen !== generation) return;

    if (first.kind === "ok") {
      setState({
        status: "succeeded",
        ws,
        path,
        decision,
        versionId: first.versionId ?? "",
        contentHash: first.contentHash ?? "",
        ...(first.seat === undefined ? {} : { seat: first.seat }),
      });
      return;
    }
    if (first.kind === "failed") {
      setState({ status: "failed", ws, path, decision, failure: first.failure ?? { kind: "unreachable" } });
      return;
    }

    // 412: hash-gated recovery.
    const reread = await reRead(ws, path);
    if (gen !== generation) return;
    if (reread.kind === "failed") {
      setState({ status: "failed", ws, path, decision, failure: reread.failure });
      return;
    }
    const fresh = reread;
    if (fresh.contentHash !== args.expectedContentHash) {
      // The prose changed underneath the reviewer — refuse (AC9).
      setState({ status: "content-changed", ws, path, decision });
      return;
    }
    // Someone merely commented: retry exactly ONCE with the fresh base (AC8).
    const second = await postOnce({ ...args, baseVersionId: fresh.versionId });
    if (gen !== generation) return;
    if (second.kind === "ok") {
      setState({
        status: "succeeded",
        ws,
        path,
        decision,
        versionId: second.versionId ?? "",
        contentHash: second.contentHash ?? "",
        ...(second.seat === undefined ? {} : { seat: second.seat }),
      });
      return;
    }
    if (second.kind === "stale") {
      // A SECOND base race. The first 412 was explained (the hash was
      // unchanged, so someone merely commented) and the retry carried the base
      // that re-read produced; coming back stale again means the document moved
      // AGAIN while that retry was in flight.
      //
      // Be precise about what this arm knows. The re-read found the hash
      // UNCHANGED and the retry never read again, so it is NOT established that
      // the prose moved. What IS established is that the base keeps moving
      // under this decision faster than one retry can catch it.
      //
      // WHICH LEAVES A DECISION-SHAPED FORK, because the two decisions do not
      // want the same thing from that fact:
      //
      //   approved          — INTEGRITY FIRST. An approval vouches for bytes.
      //     Re-sending a frozen snapshot against a base that keeps moving is
      //     exactly the signature the reviewer must not put on prose they have
      //     not read, so the honest next step is "read it again" and
      //     `content-changed` is the state that says so on this surface and the
      //     desktop one (ui/approval-controls.tsx). It refuses Retry by design
      //     (pending-action-store's retry gate).
      //
      //   changes_requested — SEND PATH FIRST. A changes-request REJECTS the
      //     bytes; it makes no claim about them, so a moving base impugns
      //     nothing. What it does carry is the user's TYPED NOTE, and
      //     `content-changed` refuses retry — which would strand that note with
      //     no way to reach the requester at all, the one outcome worse than a
      //     resend. It stays a retryable failure, and the retry re-reads a fresh
      //     base (pending-action-store's refreshBase) rather than resending this
      //     one.
      //
      // The failure carries the 412's OWN envelope, not a fabricated
      // `unreachable`: the daemon described this condition, and naming
      // connectivity for a churning document is the lie this arm was written to
      // stop telling.
      if (decision === "approved") {
        setState({ status: "content-changed", ws, path, decision });
        return;
      }
      setState({
        status: "failed",
        ws,
        path,
        decision,
        failure: second.staleEnvelope ?? { kind: "malformed-response" },
      });
      return;
    }
    setState({
      status: "failed",
      ws,
      path,
      decision,
      failure: second.failure ?? { kind: "unreachable" },
    });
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
        setState({ status: "failed", ws: args.ws, path: args.path, decision: args.decision, failure: { kind: "unreachable" } });
      }),
    reset(): void {
      generation += 1;
      setState({ status: "idle" });
    },
  };
}
