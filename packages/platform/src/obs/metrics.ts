// In-memory counter registry. The sink is in-memory for now; the
// observability layer will replace it with a real tagged metric backend.

const counts = new Map<string, number>();
const counterTags = new Map<string, Record<string, string>>();

/**
 * A listener told about every counter movement, AFTER the in-memory map has
 * been updated (#897: the cloud host's OTel counter bridge). The registry stays
 * the source of truth for `snapshot()`; a sink is a mirror, never a gate.
 */
export type CounterSink = (name: string, by: number, tags?: Record<string, string>) => void;

// Module-level and deliberately NOT cleared by `reset()`: tests reset the
// counts between cases constantly, and a reset that silently detached the
// export bridge would make every later counter invisible to the ops stack.
const sinks = new Set<CounterSink>();

/** Register a counter sink; returns the function that unregisters it. */
export function registerCounterSink(sink: CounterSink): () => void {
  sinks.add(sink);
  return () => {
    sinks.delete(sink);
  };
}

function notifySinks(name: string, by: number, tags: Record<string, string> | undefined): void {
  if (sinks.size === 0) return;
  for (const sink of sinks) {
    try {
      sink(name, by, tags);
    } catch {
      // A broken sink must never break `increment` — ~1,800 call sites, many
      // on hot or error paths, assume it is total. Dropped silently: logging
      // here could recurse through a sink that itself counts.
    }
  }
}

export function increment(name: string, tags?: Record<string, string>): void {
  counts.set(name, (counts.get(name) ?? 0) + 1);
  if (tags !== undefined) {
    counterTags.set(name, tags);
  }
  notifySinks(name, 1, tags);
}

/**
 * Add a COUNT that was measured elsewhere — today, the browser exporter's
 * "how many beacons I evicted before this batch" (OBS-002/003).
 *
 * Separate from `increment` rather than an extra parameter on it: `increment`'s
 * second positional is `tags`, and a call site that meant "by 5" passing it
 * there would write garbage tags instead of failing. A non-positive or
 * non-finite `by` is a no-op — the value crosses a trust boundary (it is
 * client-asserted), and a counter must never go backwards or become NaN.
 */
export function incrementBy(name: string, by: number, tags?: Record<string, string>): void {
  if (!Number.isFinite(by) || by <= 0) return;
  counts.set(name, (counts.get(name) ?? 0) + by);
  if (tags !== undefined) {
    counterTags.set(name, tags);
  }
  notifySinks(name, by, tags);
}

export function getCount(name: string): number {
  return counts.get(name) ?? 0;
}

export function getCounterTags(name: string): Record<string, string> | undefined {
  return counterTags.get(name);
}

// ---------------------------------------------------------------------------
// Timing / observation registry
// ---------------------------------------------------------------------------

interface ObsEntry {
  count: number;
  sum: number;
  last: number;
  lastTags?: Record<string, string>;
}

const observations = new Map<string, ObsEntry>();

export function record(
  name: string,
  valueMs: number,
  tags?: Record<string, string>
): void {
  const prev = observations.get(name);
  if (prev === undefined) {
    observations.set(name, {
      count: 1,
      sum: valueMs,
      last: valueMs,
      ...(tags !== undefined ? { lastTags: tags } : {}),
    });
  } else {
    observations.set(name, {
      count: prev.count + 1,
      sum: prev.sum + valueMs,
      last: valueMs,
      ...(tags !== undefined ? { lastTags: tags } : {}),
    });
  }
}

export function getObservation(name: string): ObsEntry | undefined {
  return observations.get(name);
}

export function reset(): void {
  counts.clear();
  counterTags.clear();
  observations.clear();
}

// ---------------------------------------------------------------------------
// Draining the registry (OBS-001)
// ---------------------------------------------------------------------------

export interface MetricsSnapshot {
  counters: Record<string, { count: number; tags?: Record<string, string> }>;
  observations: Record<string, { count: number; sum: number; last: number; tags?: Record<string, string> }>;
}

/**
 * Everything currently registered, as plain copied values.
 *
 * The copy is load-bearing for the only consumer that exists: the daemon's
 * health sampler holds the PREVIOUS snapshot across a sample interval to
 * compute deltas, and an aliased entry would silently zero every one of them.
 * Delta arithmetic stays with the sampler — this registry has no notion of
 * "since when".
 */
export function snapshot(): MetricsSnapshot {
  const counters: MetricsSnapshot["counters"] = {};
  for (const [name, count] of counts) {
    const tags = counterTags.get(name);
    counters[name] = { count, ...(tags !== undefined ? { tags: { ...tags } } : {}) };
  }
  const obs: MetricsSnapshot["observations"] = {};
  for (const [name, entry] of observations) {
    obs[name] = {
      count: entry.count,
      sum: entry.sum,
      last: entry.last,
      ...(entry.lastTags !== undefined ? { tags: { ...entry.lastTags } } : {}),
    };
  }
  return { counters, observations: obs };
}
