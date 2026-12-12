// ---------------------------------------------------------------------------
// The LIVE event-loop delay histogram (OBS-003).
//
// A SECOND histogram, deliberately — not a read of the one health-sampler.ts
// owns. That one is reset after every sample so each `health` record measures
// its own 30s interval; a `/v1/diagnostics/health` read that reset it would
// silently blank the next interval's numbers, and one that read it without
// resetting would report "the last 0-30 seconds, depending on when you asked".
//
// This histogram is never reset. `max` is therefore a since-boot high-water
// mark and `p50` a process-wide median — which is the right shape for the
// question this route answers ("is it stalling, and has it?"). Per-interval
// movement is what the ring's `health` records are for.
//
// One per PROCESS, lazily. There is exactly one event loop, so a per-daemon
// instance would be a lie AND a leak: the daemon integration suite composes
// hundreds of hosts, and each enabled histogram is a live 10ms libuv timer.
// (Enabling one does not hold the process open, so nothing has to dispose it.)
// ---------------------------------------------------------------------------

import { monitorEventLoopDelay } from "node:perf_hooks";

/** Version-robust: @types/node renamed the histogram type (IntervalHistogram → ELDHistogram). */
type IntervalHistogram = ReturnType<typeof monitorEventLoopDelay>;

/** Same bucket width the interval sampler uses, so the two figures compare. */
const HISTOGRAM_RESOLUTION_MS = 10;

let histogram: IntervalHistogram | null = null;

/** Nanoseconds → milliseconds at 0.01ms precision (health-sampler.ts' toMs). */
function toMs(nanos: number): number {
  if (!Number.isFinite(nanos) || nanos <= 0) return 0;
  return Math.round(nanos / 1e4) / 100;
}

/**
 * Start measuring, if nothing is yet. Called at composition time rather than on
 * the first read, so that by the time anyone asks for a snapshot the histogram
 * has been watching for the whole life of the daemon — a route that enabled it
 * on first call would report a flat zero exactly when someone is investigating.
 */
export function startLiveLoopDelay(): void {
  if (histogram !== null) return;
  histogram = monitorEventLoopDelay({ resolution: HISTOGRAM_RESOLUTION_MS });
  histogram.enable();
}

export interface LiveLoopDelay {
  p50_ms: number;
  max_ms: number;
}

/** Read without reset. Zeroes before `startLiveLoopDelay` has ever been called. */
export function readLiveLoopDelay(): LiveLoopDelay {
  if (histogram === null) return { p50_ms: 0, max_ms: 0 };
  return { p50_ms: toMs(histogram.percentile(50)), max_ms: toMs(histogram.max) };
}
