// ---------------------------------------------------------------------------
// Transport failure beacons (OBS-002).
//
// "Can't reach DraftMesh right now." is rendered from about seven different
// catch blocks, and each one has already thrown away what actually happened by
// the time it picks that string. Rather than instrument every store's failure
// classification, this wraps the ONE seam they all share: the `DaemonRequest`
// capability the connection store mints on connect. Every store — document
// view, history, conflicts, identity, both search lanes — receives that
// function and nothing else, so wrapping it at mint time covers all of them
// with zero per-store changes.
//
// Three disciplines, all load-bearing:
//   - It is transparent. The original rejection is rethrown UNCHANGED and the
//     Response object is handed back untouched — never cloned, never read.
//     Every caller's existing classification still sees exactly what it saw.
//   - It never throws. A failure inside the beacon path would convert a
//     handled network error into an unhandled one; `safeEmit` plus a
//     try/catch around the whole observation is what prevents that.
//   - It never observes the beacon endpoint itself. See DIAGNOSTICS_EVENTS_PATH
//     below: without that skip, a down daemon makes every delivery attempt
//     emit a beacon about its own failure, which the exporter queues, retries,
//     and fails again — filling a bounded queue with self-reference and
//     evicting the outage beacons the queue exists to preserve.
// ---------------------------------------------------------------------------

import { DIAGNOSTICS_EVENTS_PATH, scrubRouteTemplate } from "@draftmesh/contracts";
import type { DaemonRequest } from "./connection-store";
import { safeEmit, type Telemetry } from "./telemetry";

/**
 * Was this rejection an abort? The signal is authoritative when the caller
 * supplied one (mirroring connection-store.ts's own `controller.signal.aborted`
 * check); the error's name is the fallback for callers that abort through some
 * other route or run on a runtime that shapes the rejection differently.
 */
function isAbort(err: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) return true;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

/**
 * Wrap a `DaemonRequest` so its transport failures leave a trace.
 *
 * Emits at most one `web.transport.failure` per call, on three conditions:
 * a rejection that was an abort ("aborted"), any other rejection ("refused"),
 * and a response with status >= 500 ("http-5xx", carrying the daemon's
 * `x-request-id` echo as the join key into its diagnostic log). A 4xx is an
 * ANSWER, not a transport failure — the store that asked classifies it, and
 * beaconing it here would double-count every ordinary 404.
 *
 * `telemetry` may be undefined (the connection store's own default is the noop
 * exporter), in which case this is a pass-through with two timestamp reads.
 */
export function withTransportBeacons(
  request: DaemonRequest,
  telemetry: Telemetry | undefined
): DaemonRequest {
  return async (path, init) => {
    // The beacon transport must never beacon about itself.
    if (path === DIAGNOSTICS_EVENTS_PATH) return request(path, init);

    const startedAt = Date.now();

    /** Observation is never allowed to become the failure it observes. */
    function beacon(
      kind: "aborted" | "refused" | "http-5xx",
      requestId?: string | null
    ): void {
      try {
        safeEmit(telemetry, "web.transport.failure", {
          // scrubRouteTemplate cuts at `?`/`#` itself, so a query string
          // cannot survive into the tag even if a caller passes one.
          route: scrubRouteTemplate(path),
          kind,
          elapsedMs: Date.now() - startedAt,
          ...(requestId !== undefined && requestId !== null && requestId !== ""
            ? { requestId }
            : {}),
        });
      } catch {
        // safeEmit already swallows exporter throws; this catches the rest
        // (a hostile `path`, a Date shim) so the caller's own error handling
        // is what runs next, unchanged.
      }
    }

    let response: Response;
    try {
      response = await request(path, init);
    } catch (err) {
      beacon(isAbort(err, init?.signal) ? "aborted" : "refused");
      // Rethrown UNCHANGED: every existing catch block downstream still
      // classifies exactly the value it classified before.
      throw err;
    }

    if (response.status >= 500) {
      let requestId: string | null = null;
      try {
        requestId = response.headers.get("x-request-id");
      } catch {
        requestId = null;
      }
      beacon("http-5xx", requestId);
    }

    // The body is never touched — returning the untouched Response is what
    // keeps this wrapper invisible to callers that read it.
    return response;
  };
}
