// Request-scoped phase timing (issue #956).
//
// The cloud host's request spans are built AFTER the fact from the request's
// own start time and duration (apps/daemon/src/obs/otel.ts), so a slow write
// shows up in Tempo as one server span with nothing under it: "a comment took
// 1.2 s" and no way to say where. This module is the breakdown. Code on a
// request's path wraps a step in `timePhase(name, fn)`; the HTTP listener opens
// a collector per request (`runWithRequestPhases`) and hands what it collected
// to `recordRequestEnd`, which emits each phase as a child span.
//
// Async context, not plumbing: the steps worth timing live five layers below
// the listener (the doc store, the version index, the commit taps), behind
// seams that carry no request object. AsyncLocalStorage reaches them without
// widening a single signature, and work a request STARTS but does not await
// (the commit taps' promise chains) inherits the same collector — which is
// exactly what lets a trace show tap work overlapping the response.
//
// Off by default and cheap when off: with no collector open, `timePhase` is
// one `getStore()` and a direct call. The listener opens a collector only
// when OTel export is running (the cloud host), so the local daemon never
// pays for it.
//
// Totality: timing must never change what the timed code does. `timePhase`
// returns or throws exactly what `fn` did, and a full or closed collector
// drops the record rather than growing without bound.

import { AsyncLocalStorage } from "node:async_hooks";

/** One timed step, in wall-clock milliseconds (the span clock). */
export interface PhaseRecord {
  name: string;
  startTimeMs: number;
  durationMs: number;
  /** The timed step threw. */
  failed?: true;
}

/**
 * Per-request cap on recorded phases. A history page or a tap loop can time
 * the same step many times; past the cap the per-name TOTALS keep counting
 * (`PhaseCollector.totals`) while individual records are dropped, so a span
 * tree stays readable and memory stays bounded.
 */
export const MAX_PHASES_PER_REQUEST = 64;

export interface PhaseTotal {
  count: number;
  totalMs: number;
}

export class PhaseCollector {
  readonly records: PhaseRecord[] = [];
  readonly totals = new Map<string, PhaseTotal>();
  /** Records dropped by the cap. */
  dropped = 0;
  private closed = false;
  /** Work held until the response is recorded — see `deferUntilResponded`. */
  private readonly afterResponse: Array<() => void> = [];

  /** Queue `task` for `close`; false once closed (the caller runs it itself). */
  defer(task: () => void): boolean {
    if (this.closed) return false;
    this.afterResponse.push(task);
    return true;
  }

  add(record: PhaseRecord): void {
    if (this.closed) return;
    const total = this.totals.get(record.name);
    if (total === undefined) this.totals.set(record.name, { count: 1, totalMs: record.durationMs });
    else {
      total.count += 1;
      total.totalMs += record.durationMs;
    }
    if (this.records.length < MAX_PHASES_PER_REQUEST) this.records.push(record);
    else this.dropped += 1;
  }

  /**
   * Count `durationMs` toward `name`'s total without recording a phase (issue
   * #987): for a wait too frequent to be a span, like a pool acquire.
   */
  addTotal(name: string, durationMs: number): void {
    if (this.closed) return;
    const total = this.totals.get(name);
    if (total === undefined) this.totals.set(name, { count: 1, totalMs: durationMs });
    else {
      total.count += 1;
      total.totalMs += durationMs;
    }
  }

  /**
   * Stop collecting and return what was collected. Called once, when the
   * request's record is written. Work still running after that (a tap that
   * outlives the response) is not part of the response time, and is dropped.
   */
  close(): { records: PhaseRecord[]; totals: Map<string, PhaseTotal>; dropped: number } {
    if (!this.closed) {
      this.closed = true;
      // On the next turn, so the response the caller is writing goes out
      // first; each task is the caller's own and must not throw, but one that
      // does cannot cost the others.
      const tasks = this.afterResponse.splice(0);
      if (tasks.length > 0) {
        setImmediate(() => {
          for (const task of tasks) {
            try {
              task();
            } catch {
              // swallowed: a deferred consumer never fails anything else
            }
          }
        });
      }
    }
    return { records: this.records, totals: this.totals, dropped: this.dropped };
  }
}

const storage = new AsyncLocalStorage<PhaseCollector>();

/** Run `fn` with `collector` as the current request's phase collector. */
export function runWithRequestPhases<T>(collector: PhaseCollector, fn: () => T): T {
  return storage.run(collector, fn);
}

/**
 * Wall-clock milliseconds with sub-millisecond resolution: the span clock is
 * wall time (the server span starts at the listener's `Date.now()`), and a
 * sync transform that takes 0.4 ms must not read as zero.
 */
const wallClock = (): number => performance.timeOrigin + performance.now();
let clock: () => number = wallClock;

/** Test seam: a deterministic clock. Null restores the wall clock. */
export function _setPhaseClockForTests(next: (() => number) | null): void {
  clock = next ?? wallClock;
}

/**
 * Time `fn` as phase `name` of the current request. Outside a request (no
 * collector), or when the collector is closed, this is a plain call.
 *
 * `name` must be a fixed, low-cardinality string (`docs.commit`, not
 * `docs.commit:<path>`): it becomes a span name and a metric label.
 */
export async function timePhase<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const collector = storage.getStore();
  if (collector === undefined) return fn();
  const start = clock();
  try {
    const value = await fn();
    collector.add({ name, startTimeMs: start, durationMs: clock() - start });
    return value;
  } catch (err) {
    collector.add({ name, startTimeMs: start, durationMs: clock() - start, failed: true });
    throw err;
  }
}

/** `timePhase` for synchronous work (a transform, a listener's sync portion). */
export function timePhaseSync<T>(name: string, fn: () => T): T {
  const collector = storage.getStore();
  if (collector === undefined) return fn();
  const start = clock();
  try {
    const value = fn();
    collector.add({ name, startTimeMs: start, durationMs: clock() - start });
    return value;
  } catch (err) {
    collector.add({ name, startTimeMs: start, durationMs: clock() - start, failed: true });
    throw err;
  }
}

/** The phase clock's current reading — the start mark for `recordPhase`. */
export function phaseClock(): number {
  return clock();
}

/**
 * Record a phase that began at `startTimeMs` (a `phaseClock()` reading) and
 * ends now — for a span with no single awaitable to wrap, such as the wait
 * for a mutex, whose end is the moment the guarded callback starts.
 */
export function recordPhase(name: string, startTimeMs: number): void {
  const collector = storage.getStore();
  if (collector === undefined) return;
  collector.add({ name, startTimeMs, durationMs: clock() - startTimeMs });
}

/** Count a totals-only phase on the current request (`PhaseCollector.addTotal`); a no-op outside one. */
export function recordPhaseTotal(name: string, durationMs: number): void {
  storage.getStore()?.addTotal(name, durationMs);
}

/**
 * The current request's collector, or undefined outside one — for a caller
 * whose measurement ENDS in another request's async context (a pg-pool waiter
 * is handed its client from the releasing request's `_pulseQueue`), which must
 * capture the collector when the measurement starts.
 */
export function currentPhaseCollector(): PhaseCollector | undefined {
  return storage.getStore();
}

/**
 * Whether this process's AsyncLocalStorage is the frame-based implementation
 * (AsyncContextFrame): the default from Node 24, which the cloud image runs
 * (#1143), and opt-in on Node 22 through `--experimental-async-context-frame`
 * — a flag Node 26 refuses, so the image no longer passes it.
 *
 * The gate is about cost, measured on Node 22: the older promise-hook ALS made
 * a promise-heavy loop ~3× slower once any `run()` had enabled it, against
 * ~1.15× for the frame-based one — and this collector exists to measure the
 * latency of a 1-vCPU host whose writes are promise-heavy. A process without the frame never opens a collector, so it never
 * enables the hooks at all.
 */
export function requestPhasesSupported(): boolean {
  const flags = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? "").split(/\s+/)];
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 24) return !flags.includes("--no-async-context-frame");
  return flags.includes("--experimental-async-context-frame");
}

/**
 * Run `task` once the current request's response has been recorded, or now
 * when there is no open request (or it has already responded).
 *
 * Issue #956: the commit taps (decision audit, sign-off and mention mail,
 * subscriptions) are started by a commit inside the write's critical section
 * and do not block it — but on a 1-vCPU host their work ran BESIDE the rest of
 * the response path. A traced comment create spent 225 ms in the write's own
 * one-row audit insert (21 ms on a write that wakes no tap) because the two
 * mint-receipt taps were running next to it and all three finished together.
 * Holding the taps' START until the response is out takes that off the
 * user's wait without changing what the taps do.
 *
 * Opened only where the listener opens a collector (the cloud host); a test
 * or composition calling a store directly gets today's behavior exactly.
 */
export function deferUntilResponded(task: () => void): void {
  const collector = storage.getStore();
  if (collector !== undefined && collector.defer(task)) return;
  task();
}
