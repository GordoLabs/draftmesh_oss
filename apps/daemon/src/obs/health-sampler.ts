// ---------------------------------------------------------------------------
// Periodic process-health sampling (OBS-001).
//
// Requests only explain the daemon when it is answering them. The 58-second
// cold semantic build was invisible in every request record: the stall was in
// the event loop and the cause was a background sweep, so the bar for this
// module is that ONE sample shows the loop-delay spike and the in-flight build
// side by side.
//
// Every sample is followed by a `metrics` record carrying what the in-memory
// registry (@draftmesh/platform/obs/metrics) moved since the previous sample —
// which is how counters engine code has been incrementing for months finally
// become inspectable over time. Deltas are computed here, not in the registry:
// "since when" is the sampler's question, not the registry's.
//
// The sampler cannot observe itself: its appends produce no records, and the
// loop-delay histogram is reset after each read so a sample measures its own
// interval rather than all of history.
// ---------------------------------------------------------------------------

import { monitorEventLoopDelay } from "node:perf_hooks";
import { statfs as nodeStatfs } from "node:fs/promises";
import { increment, snapshot, type MetricsSnapshot } from "@draftmesh/platform/obs/metrics";
import type {
  DbPoolSample,
  DiagnosticSink,
  InFlightOperation,
} from "@draftmesh/platform/obs/diagnostic-log";

const DEFAULT_INTERVAL_MS = 30_000;
/** Histogram bucket width. 10ms resolves a stall without paying for precision nobody reads. */
const HISTOGRAM_RESOLUTION_MS = 10;

export interface RepoVolumeSample {
  repo_volume_free_bytes: number;
  repo_volume_free_inodes: number;
}

/** One health sample's readings — the `health` record minus `kind`/`event`. */
export interface HealthSample {
  loop_delay_p50_ms: number;
  loop_delay_max_ms: number;
  rss_bytes: number;
  heap_used_bytes: number;
  external_bytes: number;
  array_buffers_bytes: number;
  repo_volume_free_bytes?: number;
  repo_volume_free_inodes?: number;
  uptime_s: number;
  in_flight: InFlightOperation[];
  db_pools?: Record<string, DbPoolSample>;
}

export interface HealthSamplerOptions {
  diagnostics: DiagnosticSink;
  /** Long operations running right now; defaults to none. */
  inFlight?: () => InFlightOperation[];
  /**
   * Postgres pool occupancy (issue #492), keyed by pool name. Only the cloud
   * host has a database, so absent means no `db_pools` field at all rather
   * than an empty one.
   */
  dbPools?: () => Record<string, DbPoolSample>;
  intervalMs?: number;
  /**
   * Interval seam for tests — returns its own canceller. Defaults to an
   * unref'd `setInterval`, so sampling never holds the process open.
   */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** Test seams for the process-level readings. */
  uptimeS?: () => number;
  memory?: () => NodeJS.MemoryUsage;
  /** Configured repository volume to sample. Absent on local-only hosts. */
  repoRoot?: string;
  /** Async seam for statfs; called at most once at a time. */
  statfs?: (path: string) => Promise<{ bsize: number; bavail: number; ffree: number }>;
  /** Publishes the latest successful sample to the synchronous health surface. */
  onRepoVolume?: (sample: RepoVolumeSample) => void;
  /**
   * Issue #897: told about every boot/interval/shutdown sample AFTER its
   * records are appended — the OTel gauge feed on the cloud host. A throw is
   * swallowed and counted as `obs.sampler_failed`, like every other seam here.
   */
  onSample?: (sample: HealthSample) => void;
}

export interface HealthSampler {
  /** Emit the boot sample and start the interval. Idempotent. */
  start(): void;
  /** Emit the shutdown sample and stop the interval. Idempotent. */
  stop(): void;
}

/** Nanoseconds → milliseconds, at 0.01ms precision. */
function toMs(nanos: number): number {
  if (!Number.isFinite(nanos) || nanos <= 0) return 0;
  return Math.round(nanos / 1e4) / 100;
}

function counterDeltas(
  prev: MetricsSnapshot,
  next: MetricsSnapshot
): { counters: Record<string, number>; observations: Record<string, { count: number; sum_ms: number; last_ms: number }> } {
  const counters: Record<string, number> = {};
  for (const [name, entry] of Object.entries(next.counters)) {
    const delta = entry.count - (prev.counters[name]?.count ?? 0);
    if (delta > 0) counters[name] = delta;
  }

  const observations: Record<string, { count: number; sum_ms: number; last_ms: number }> = {};
  for (const [name, entry] of Object.entries(next.observations)) {
    const before = prev.observations[name];
    const delta = entry.count - (before?.count ?? 0);
    if (delta <= 0) continue;
    observations[name] = {
      count: delta,
      sum_ms: entry.sum - (before?.sum ?? 0),
      // Absolute, not a delta — "the most recent value" has no difference form.
      last_ms: entry.last,
    };
  }

  return { counters, observations };
}

export function createHealthSampler(opts: HealthSamplerOptions): HealthSampler {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const schedule =
    opts.schedule ??
    ((fn: () => void, ms: number): (() => void) => {
      const timer = setInterval(fn, ms);
      timer.unref();
      return () => clearInterval(timer);
    });
  const uptimeS = opts.uptimeS ?? (() => process.uptime());
  const memory = opts.memory ?? (() => process.memoryUsage());

  const histogram = monitorEventLoopDelay({ resolution: HISTOGRAM_RESOLUTION_MS });
  let previous: MetricsSnapshot = snapshot();
  let cancel: (() => void) | null = null;
  let started = false;
  let stopped = false;
  let repoVolume: RepoVolumeSample | undefined;
  let volumePoll: Promise<void> | null = null;

  function pollRepoVolume(): void {
    const repoRoot = opts.repoRoot;
    if (repoRoot === undefined || stopped || volumePoll !== null) return;
    const readStatfs = opts.statfs ?? nodeStatfs;
    const poll = Promise.resolve()
      .then(() => readStatfs(repoRoot))
      .then((stats) => {
        if (stopped) return;
        const next = {
          repo_volume_free_bytes: stats.bsize * stats.bavail,
          repo_volume_free_inodes: stats.ffree,
        };
        repoVolume = next;
        opts.onRepoVolume?.(next);
      })
      .catch(() => {
        // A missing/unmounted volume must not suppress process health or turn
        // the sampler's interval into an unhandled rejection.
        increment("obs.repo_volume_sample_failed");
      })
      .finally(() => {
        if (volumePoll === poll) volumePoll = null;
      });
    volumePoll = poll;
  }

  /**
   * TOTAL by contract. This runs from a bare `setInterval` callback, where a
   * throw is an uncaughtException that takes the daemon down — the diagnostics
   * layer killing the process it exists to describe. All of its seams can
   * throw: `opts.inFlight` reaches the searcher's sweep report, and `memory`
   * and `opts.dbPools` are injectable. Swallowed AND COUNTED, the same bargain
   * the sink makes: `obs.sampler_failed` is what tells an operator the ring's
   * `health` records have holes in them.
   */
  function sample(event: "boot" | "interval" | "shutdown"): void {
    try {
      const usage = memory();
      const reading: HealthSample = {
        loop_delay_p50_ms: toMs(histogram.percentile(50)),
        loop_delay_max_ms: toMs(histogram.max),
        rss_bytes: usage.rss,
        heap_used_bytes: usage.heapUsed,
        external_bytes: usage.external,
        array_buffers_bytes: usage.arrayBuffers,
        ...repoVolume,
        uptime_s: Math.round(uptimeS()),
        in_flight: opts.inFlight?.() ?? [],
        ...(opts.dbPools !== undefined ? { db_pools: opts.dbPools() } : {}),
      };
      opts.diagnostics.append({ kind: "health", event, ...reading });
      // Each sample measures its OWN interval; without this the max is a
      // high-water mark for the process and every later sample repeats it.
      //
      // `reset()` re-baselines on the histogram's NEXT tick, so the one
      // resolution-width interval straddling this call goes unmeasured. At a
      // 30s sample interval that costs ~10ms of the 30s window — an acceptable
      // price for per-interval numbers, but the reason a test has to let the
      // loop turn once before staging a stall.
      histogram.reset();

      const current = snapshot();
      opts.diagnostics.append({ kind: "metrics", ...counterDeltas(previous, current) });
      previous = current;
      // Last, so a throwing observer cannot cost the ring either record above.
      opts.onSample?.(reading);
    } catch {
      increment("obs.sampler_failed");
    }
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      histogram.enable();
      pollRepoVolume();
      sample("boot");
      cancel = schedule(() => {
        pollRepoVolume();
        sample("interval");
      }, intervalMs);
    },

    stop(): void {
      if (!started || stopped) return;
      stopped = true;
      cancel?.();
      cancel = null;
      // `finally`, not sequence: the histogram holds a libuv handle, and
      // leaking it on a shutdown-sample failure would keep the process alive
      // after the daemon believed it had stopped sampling. `sample` is total
      // today, so this guards the invariant rather than a known throw.
      try {
        sample("shutdown");
      } finally {
        histogram.disable();
      }
    },
  };
}
