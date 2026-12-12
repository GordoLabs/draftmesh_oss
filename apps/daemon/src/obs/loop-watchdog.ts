// ---------------------------------------------------------------------------
// The event-loop STALL WATCHDOG (#85).
//
// Why this exists: a dev cloud daemon burned its single vCPU for 40+ minutes in
// a runaway main-thread loop and said NOTHING. `/v1/diagnostics/health` would
// have shown the lag to anyone who asked (obs/loop-delay.ts), and the 30s
// `health` records carry it too — but both are pull-shaped, and nobody pulls a
// box they don't yet know is sick. The first signal an operator got was a
// graph of CPU at the wall. This module is the push half: when the loop stops
// turning on schedule, it SAYS SO, in the log the operator is already reading,
// with the background work that was in flight at the time named in the same
// line.
//
// WHAT IT CAN AND CANNOT SEE, stated plainly because it bounds the whole
// design: this is JavaScript on the loop it is watching. A loop that yields —
// a microtask-only sweep, a chatty `await` chain, a timer storm — starves
// everything else but still turns, and the watchdog fires. A loop that NEVER
// yields (a bare `while (true)` with no await) blocks the watchdog's own timer
// too, and no in-process tool can report it; the watchdog will announce the
// stall retroactively when the loop finally releases, and attribution while
// pegged needs out-of-band `perf` on the host. See docs in obs/cpu-profile.ts.
//
// ONE PER PROCESS, and it owns its OWN histogram rather than reading either
// existing one: health-sampler.ts resets its histogram on a 30s cadence tied to
// record emission, and loop-delay.ts deliberately never resets (its `max` is a
// since-boot high-water mark). A watchdog needs "the worst delay in the LAST
// few seconds", which is neither.
// ---------------------------------------------------------------------------

import { monitorEventLoopDelay } from "node:perf_hooks";

/** Version-robust: @types/node renamed the histogram type (IntervalHistogram → ELDHistogram). */
type IntervalHistogram = ReturnType<typeof monitorEventLoopDelay>;
import { increment } from "@draftmesh/platform/obs/metrics";
import type { InFlightOperation } from "@draftmesh/platform/obs/diagnostic-log";

/**
 * How often the watchdog looks. Short enough that a stall is news within a few
 * seconds rather than at the next 30s health sample, long enough that the check
 * itself is free.
 */
const DEFAULT_CHECK_INTERVAL_MS = 5_000;

/**
 * The delay that counts as a stall.
 *
 * 1000ms is chosen against what the loop is FOR, not against a percentile: a
 * request that waits a full second to be picked up is already a user-visible
 * failure, and the semantic sweep's own yield budget is 15ms
 * (SWEEP_YIELD_BUDGET_MS), so healthy background work sits two orders of
 * magnitude below this. A GC pause or a large synchronous save can brush it
 * once; the `consecutive` requirement below is what keeps that from being an
 * alert.
 */
const DEFAULT_STALL_MS = 1_000;

/**
 * How many consecutive stalled checks before the watchdog speaks. Two, so a
 * single unlucky window (a major GC, one oversized document serialized) is
 * absorbed, and anything sustained past ~10 seconds is reported.
 */
const DEFAULT_CONSECUTIVE_CHECKS = 2;

/**
 * Re-log cadence while a stall PERSISTS. The onset line and the recovery line
 * are the important ones; the middle is a heartbeat that proves the daemon is
 * still in it, which is exactly what was missing from the 40-minute incident.
 * One line a minute is legible in a log and cheap in a ring.
 */
const DEFAULT_REPEAT_MS = 60_000;

/** Nanoseconds → milliseconds, at 0.01ms precision (health-sampler.ts' toMs). */
function toMs(nanos: number): number {
  if (!Number.isFinite(nanos) || nanos <= 0) return 0;
  return Math.round(nanos / 1e4) / 100;
}

export interface LoopWatchdogOptions {
  /** Long operations running right now — named in the stall line. */
  inFlight?: () => InFlightOperation[];
  checkIntervalMs?: number;
  stallMs?: number;
  consecutiveChecks?: number;
  repeatMs?: number;
  /**
   * Called ONCE per stall, at onset, after the log line. This is the hook that
   * turns "the daemon told us it was stalling" into "the daemon captured what
   * it was stalling on" — see obs/cpu-profile.ts. Must never throw; a throw is
   * swallowed and counted, because diagnostics must not kill the process they
   * exist to describe.
   */
  onStall?: (info: LoopStall) => void;
  /**
   * Seams for tests: the interval scheduler (returns its own canceller), the
   * clock, and the delay reading. Production omits all three.
   */
  schedule?: (fn: () => void, ms: number) => () => void;
  now?: () => number;
  readDelayMs?: () => number;
  log?: (message: string, detail: Record<string, unknown>) => void;
}

export interface LoopStall {
  /** Worst loop delay observed in the check window that tripped the watchdog. */
  delayMs: number;
  /** What long-running work the daemon believes is in flight. */
  inFlight: InFlightOperation[];
}

export interface LoopWatchdog {
  /** Begin watching. Idempotent. */
  start(): void;
  /** Stop watching. Idempotent; safe before `start`. */
  stop(): void;
}

export function createLoopWatchdog(opts: LoopWatchdogOptions = {}): LoopWatchdog {
  const checkIntervalMs = opts.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
  const stallMs = opts.stallMs ?? DEFAULT_STALL_MS;
  const consecutiveChecks = Math.max(1, opts.consecutiveChecks ?? DEFAULT_CONSECUTIVE_CHECKS);
  const repeatMs = opts.repeatMs ?? DEFAULT_REPEAT_MS;
  const now = opts.now ?? (() => Date.now());
  const log =
    opts.log ??
    ((message: string, detail: Record<string, unknown>): void => {
      console.error(message, detail);
    });
  const schedule =
    opts.schedule ??
    ((fn: () => void, ms: number): (() => void) => {
      const timer = setInterval(fn, ms);
      // The watchdog must never be the reason a process stays alive.
      timer.unref();
      return () => clearInterval(timer);
    });

  // Only allocated when the default reader is used — an injected `readDelayMs`
  // means a test, and a test must not leave a live 10ms libuv timer behind.
  let histogram: IntervalHistogram | null = null;
  const readDelayMs =
    opts.readDelayMs ??
    ((): number => {
      if (histogram === null) return 0;
      const worst = toMs(histogram.max);
      // Each check measures ITS OWN window: without the reset the max is a
      // since-boot high-water mark and one early stall would pin the watchdog
      // on forever.
      histogram.reset();
      return worst;
    });

  let cancel: (() => void) | null = null;
  let started = false;
  let consecutive = 0;
  /** Non-null exactly while a stall is being reported. */
  let stalledSince: number | null = null;
  let lastReportAt = 0;
  let worstThisStall = 0;

  function inFlightOps(): InFlightOperation[] {
    try {
      return opts.inFlight?.() ?? [];
    } catch {
      // The searcher's sweep report is a seam that can throw; a broken reporter
      // must not cost us the stall line, which is the part that matters.
      return [];
    }
  }

  /**
   * TOTAL by contract, exactly as health-sampler.ts' `sample` is: this runs from
   * a bare interval callback, where a throw is an uncaughtException that takes
   * the daemon down.
   */
  function check(): void {
    try {
      const delayMs = readDelayMs();
      const at = now();

      if (delayMs < stallMs) {
        if (stalledSince !== null) {
          increment("obs.loop_stall_recovered");
          log("[obs] event loop recovered", {
            stalled_for_ms: at - stalledSince,
            worst_delay_ms: worstThisStall,
          });
          stalledSince = null;
          worstThisStall = 0;
        }
        consecutive = 0;
        return;
      }

      consecutive += 1;
      worstThisStall = Math.max(worstThisStall, delayMs);
      if (consecutive < consecutiveChecks) return;

      if (stalledSince === null) {
        stalledSince = at;
        lastReportAt = at;
        increment("obs.loop_stall");
        const stall: LoopStall = { delayMs, inFlight: inFlightOps() };
        log("[obs] event loop stalled", {
          delay_ms: delayMs,
          threshold_ms: stallMs,
          in_flight: stall.inFlight,
        });
        try {
          opts.onStall?.(stall);
        } catch {
          increment("obs.loop_stall_hook_failed");
        }
        return;
      }

      if (at - lastReportAt < repeatMs) return;
      lastReportAt = at;
      increment("obs.loop_stall_ongoing");
      log("[obs] event loop still stalled", {
        stalled_for_ms: at - stalledSince,
        delay_ms: delayMs,
        worst_delay_ms: worstThisStall,
        in_flight: inFlightOps(),
      });
    } catch {
      increment("obs.watchdog_failed");
    }
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      if (opts.readDelayMs === undefined) {
        histogram = monitorEventLoopDelay({ resolution: 10 });
        histogram.enable();
      }
      cancel = schedule(check, checkIntervalMs);
    },

    stop(): void {
      if (!started) return;
      started = false;
      cancel?.();
      cancel = null;
      histogram?.disable();
      histogram = null;
      consecutive = 0;
      stalledSince = null;
      worstThisStall = 0;
    },
  };
}
