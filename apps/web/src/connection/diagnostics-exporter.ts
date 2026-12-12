// ---------------------------------------------------------------------------
// The Telemetry seam's first real exporter (OBS-002).
//
// telemetry.ts has shipped a typed event vocabulary and `noopTelemetry` ("no
// exporter wired yet") since the connection store was written. This is the
// exporter: it batches every emitted event — the new transport beacons and the
// events already emitted across the app, `web.search.query` and the rest — to
// the daemon's POST /v1/diagnostics/events, on an interval and on the page
// lifecycle edges.
//
// Four disciplines:
//   - It never rejects into UI code. `emit` is synchronous enqueue; delivery
//     happens on a timer, and every failure is swallowed (safeEmit's
//     discipline, applied to the exporter itself).
//   - It never emits telemetry about itself. Its own delivery failures are
//     counted, not beaconed — otherwise a down daemon is an unbounded loop.
//     (The other half of that guard is in transport-beacons.ts, which skips
//     the beacon endpoint's own path.)
//   - It queues before it can deliver. Until `bind()` supplies a connected
//     DaemonRequest there is nowhere to send, so events accumulate — which is
//     exactly the story's "beacons survive the daemon being down": the first
//     requests after a restart carry the record of the outage.
//   - It is bounded. Past `maxQueue` the OLDEST event is evicted and counted;
//     the count rides out on the next delivered batch as `dropped`, so a
//     beacon storm is visible in aggregate rather than silently lossy. The
//     same eviction rule applies to requeued events after a failed POST, so a
//     retry and a fresh emit can never disagree about what gets dropped.
//
// Deliberately NOT `fetch(..., {keepalive:true})`. A lifecycle flush that
// loses the race to page teardown is acceptable here: these are diagnostics,
// and the alternative is a second transport that bypasses the authed
// DaemonRequest capability (and therefore the bearer token) entirely. The
// queue lives in memory only — nothing is persisted across page loads.
// ---------------------------------------------------------------------------

import {
  DIAGNOSTICS_EVENTS_PATH,
  DIAGNOSTICS_MAX_BATCH_EVENTS,
  type WebTelemetryBatchWire,
  type WebTelemetryEventWire,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "./connection-store";
import type { TagsFor, Telemetry, WebTelemetryEvent } from "./telemetry";
import { recordSupportActivity } from "../support/recent-activity";

const DEFAULT_FLUSH_INTERVAL_MS = 10_000;
const DEFAULT_MAX_QUEUE = 200;

export interface DiagnosticsExporterDeps {
  /** Interval between delivery attempts; defaults to 10s. */
  flushIntervalMs?: number;
  /** Queued-but-undelivered events past which the OLDEST is evicted; defaults to 200. */
  maxQueue?: number;
  /** Timestamp seam for tests; defaults to () => new Date().toISOString(). */
  now?: () => string;
}

export interface DiagnosticsExporter extends Telemetry {
  /**
   * Supply the connected request capability. Called at the connected
   * transition; everything queued before this point is delivered by the next
   * flush. Binding again (a reconnect) replaces the capability and keeps the
   * queue.
   */
  bind(request: DaemonRequest): void;
  /** Deliver everything queued, one batch at a time. Never rejects. */
  flush(): Promise<void>;
  /** Stop the timer and remove the lifecycle listeners. For tests and teardown. */
  dispose(): void;
}

export function createDiagnosticsExporter(
  deps: DiagnosticsExporterDeps = {}
): DiagnosticsExporter {
  const flushIntervalMs = deps.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const maxQueue = deps.maxQueue ?? DEFAULT_MAX_QUEUE;
  const now = deps.now ?? (() => new Date().toISOString());

  let queue: WebTelemetryEventWire[] = [];
  /** Evicted since the last DELIVERED batch — reported once, then reset. */
  let dropped = 0;
  let request: DaemonRequest | null = null;
  let disposed = false;
  /** Serializes delivery so two flushes can't post the same events twice. */
  let inflight: Promise<void> | null = null;

  /** Evict from the FRONT past the bound — the same rule for fresh emits and requeues. */
  function trim(): void {
    while (queue.length > maxQueue) {
      queue.shift();
      dropped += 1;
    }
  }

  async function deliverOnce(): Promise<boolean> {
    const send = request;
    if (send === null || queue.length === 0) return false;

    const batch = queue.slice(0, DIAGNOSTICS_MAX_BATCH_EVENTS);
    const reportedDropped = dropped;
    // Remove optimistically so a concurrent emit lands behind this batch;
    // a failed POST puts them back at the FRONT (see below).
    queue = queue.slice(batch.length);

    const body: WebTelemetryBatchWire = {
      events: batch,
      ...(reportedDropped > 0 ? { dropped: reportedDropped } : {}),
    };

    /** accepted = stored; rejected = terminal 4xx; transient = 5xx or a throw. */
    let outcome: "accepted" | "rejected" | "transient";
    try {
      const res = await send(DIAGNOSTICS_EVENTS_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      // A 4xx is TERMINAL: the batch is malformed or over-cap, and requeueing
      // it would retry the same rejection forever. Only a 5xx (or a transport
      // throw) is transient enough to be worth keeping.
      outcome = res.status < 400 ? "accepted" : res.status < 500 ? "rejected" : "transient";
    } catch {
      outcome = "transient";
    }

    if (outcome !== "transient") {
      // Only clear what this batch actually reported — an eviction that
      // happened while the POST was in flight must still be reported later.
      dropped -= reportedDropped;
      if (dropped < 0) dropped = 0;
      // A terminal rejection is still a LOSS. Rolling it into the drop count
      // is what keeps it from vanishing silently: the batch is gone either
      // way, but the next delivered batch says how much went with it. (The
      // 32KB byte cap can trip before the 50-event cap on fat-tagged events,
      // so this path is reachable without a client bug.)
      if (outcome === "rejected") dropped += batch.length;
      return queue.length > 0;
    }

    // Undelivered: back to the front, in order, then re-apply the bound. The
    // count is left intact so the next successful batch still reports it.
    queue = [...batch, ...queue];
    trim();
    return false;
  }

  async function flush(): Promise<void> {
    if (inflight !== null) return inflight;
    inflight = (async () => {
      try {
        // Bounded by the queue draining or a failure — deliverOnce returns
        // false the moment there is nothing more to send or the POST failed.
        while (await deliverOnce()) {
          /* keep draining */
        }
      } catch {
        // Delivery must never reject into a caller (an interval tick, a
        // lifecycle handler, or a test awaiting flush()).
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  const timer: ReturnType<typeof setInterval> = setInterval(() => {
    void flush();
  }, flushIntervalMs);
  // Node's timers keep the event loop alive; a diagnostics heartbeat must
  // never be the reason a process (or a test runner) refuses to exit.
  (timer as unknown as { unref?: () => void }).unref?.();

  /** Guarded so a node-environment test (no document/window) composes fine. */
  const onVisibility = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      void flush();
    }
  };
  const onPageHide = (): void => {
    void flush();
  };

  const hasDocument = typeof document !== "undefined";
  const hasWindow = typeof window !== "undefined";
  if (hasDocument) document.addEventListener("visibilitychange", onVisibility);
  if (hasWindow) window.addEventListener("pagehide", onPageHide);

  return {
    emit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
      if (disposed) return;
      const record: WebTelemetryEventWire = {
        name: event,
        at: now(),
        ...(tags !== undefined ? { tags: tags as WebTelemetryEventWire["tags"] } : {}),
      };
      recordSupportActivity(record.name, record.at);
      queue.push(record);
      trim();
    },

    bind(next: DaemonRequest): void {
      request = next;
    },

    flush,

    dispose(): void {
      disposed = true;
      clearInterval(timer);
      if (hasDocument) document.removeEventListener("visibilitychange", onVisibility);
      if (hasWindow) window.removeEventListener("pagehide", onPageHide);
    },
  };
}
