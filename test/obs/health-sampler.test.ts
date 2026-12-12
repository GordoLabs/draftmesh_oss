/**
 * Health sampling (OBS-001) — the half of the log that explains the daemon
 * when it is NOT answering a request.
 *
 * The bar the story sets is the 58-second cold semantic build: one sample must
 * show the event-loop spike and the in-flight index build side by side. Both
 * halves are asserted here, the second against a REAL `createSemanticSearcher`
 * driven by a toy embedder — a hand-rolled `{ search }` stub reports no sweeps
 * by construction, so it could not fail this test.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { getCount, increment, reset } from "@draftmesh/platform/obs/metrics";
import type {
  DiagnosticRecord,
  DiagnosticSink,
  HealthDiagnosticRecord,
  MetricsDiagnosticRecord,
} from "@draftmesh/platform/obs/diagnostic-log";
import { createHealthSampler } from "@draftmesh/daemon/obs/health-sampler";
import { inFlightOperations } from "@draftmesh/daemon/obs/diagnostics-surface";
import {
  createSemanticSearcher,
  type Embedder,
  type StoredIndex,
} from "@draftmesh/engine/docs/semantic-index";
import type { SearchSweepSource } from "@draftmesh/engine/docs/search";
import type { DocResult, ReadResult } from "@draftmesh/engine/docs/doc-store";
import type { DocListPage } from "@draftmesh/contracts";

interface RecordingSink extends DiagnosticSink {
  records: DiagnosticRecord[];
}

function recordingSink(): RecordingSink {
  const records: DiagnosticRecord[] = [];
  return {
    records,
    append(record: DiagnosticRecord): void {
      records.push(record);
    },
    async close(): Promise<void> {},
  };
}

function health(sink: RecordingSink): HealthDiagnosticRecord[] {
  return sink.records.filter((r): r is HealthDiagnosticRecord => r.kind === "health");
}

function metrics(sink: RecordingSink): MetricsDiagnosticRecord[] {
  return sink.records.filter((r): r is MetricsDiagnosticRecord => r.kind === "metrics");
}

/** Interval seam: hand back a tick() the test drives instead of a timer. */
function manualSchedule(): { schedule: (fn: () => void, ms: number) => () => void; tick: () => void } {
  let scheduled: (() => void) | null = null;
  return {
    schedule: (fn) => {
      scheduled = fn;
      return () => {
        scheduled = null;
      };
    },
    tick: () => scheduled?.(),
  };
}

beforeEach(() => {
  reset();
});

describe("createHealthSampler", () => {
  it("samples at boot, at each interval, and at shutdown", () => {
    const sink = recordingSink();
    const { schedule, tick } = manualSchedule();
    const sampler = createHealthSampler({ diagnostics: sink, schedule });

    sampler.start();
    tick();
    sampler.stop();

    expect(health(sink).map((r) => r.event)).toEqual(["boot", "interval", "shutdown"]);
    // Every health sample is followed by its metrics record.
    expect(metrics(sink)).toHaveLength(3);
  });

  it("carries rss, heap, native memory and uptime", () => {
    const sink = recordingSink();
    const { schedule } = manualSchedule();
    createHealthSampler({
      diagnostics: sink,
      schedule,
      memory: () => ({
        rss: 100,
        heapTotal: 80,
        heapUsed: 60,
        external: 40,
        arrayBuffers: 20,
      }),
    }).start();

    const sample = health(sink)[0]!;
    expect(sample.rss_bytes).toBe(100);
    expect(sample.heap_used_bytes).toBe(60);
    expect(sample.external_bytes).toBe(40);
    expect(sample.array_buffers_bytes).toBe(20);
    expect(sample.uptime_s).toBeGreaterThanOrEqual(0);
  });

  it("stops the interval before taking the shutdown sample", () => {
    const sink = recordingSink();
    const { schedule, tick } = manualSchedule();
    const sampler = createHealthSampler({ diagnostics: sink, schedule });
    sampler.start();
    sampler.stop();
    tick();

    expect(health(sink).map((r) => r.event)).toEqual(["boot", "shutdown"]);
  });

  it("reflects a blocked event loop in the next sample's max delay", async () => {
    const sink = recordingSink();
    const { schedule, tick } = manualSchedule();
    const sampler = createHealthSampler({ diagnostics: sink, schedule });
    sampler.start();

    // `monitorEventLoopDelay().reset()` (which the boot sample just did)
    // re-baselines on the NEXT tick and swallows that one interval, so the
    // histogram has to be allowed to turn once before the stall — otherwise
    // the stall is the swallowed interval and nothing is measured.
    await new Promise((resolve) => setTimeout(resolve, 60));

    const busyMs = 400;
    const until = Date.now() + busyMs;
    while (Date.now() < until) {
      // Deliberately synchronous: this IS the stall being measured.
    }
    // Let the loop turn again so the histogram records what it just suffered.
    await new Promise((resolve) => setTimeout(resolve, 100));
    tick();
    sampler.stop();

    const [boot, stalled] = health(sink);
    expect(stalled!.loop_delay_max_ms).toBeGreaterThan(busyMs / 2);
    // The histogram resets per sample, so the boot sample (before the stall)
    // does not carry it and neither does the one after.
    expect(boot!.loop_delay_max_ms).toBeLessThan(busyMs / 2);
    expect(health(sink)[2]!.loop_delay_max_ms).toBeLessThan(busyMs / 2);
  });

  it("reports counter and observation movement since the previous sample", () => {
    const sink = recordingSink();
    const { schedule, tick } = manualSchedule();
    const sampler = createHealthSampler({ diagnostics: sink, schedule });
    sampler.start();

    increment("docs.search.semantic_refresh_embedded");
    increment("docs.search.semantic_refresh_embedded");
    increment("daemon.server_error");
    tick();

    tick();
    sampler.stop();

    const [, afterBump, afterQuiet] = metrics(sink);
    expect(afterBump!.counters["docs.search.semantic_refresh_embedded"]).toBe(2);
    expect(afterBump!.counters["daemon.server_error"]).toBe(1);
    // A delta, not a running total: an unchanged counter drops out entirely.
    expect(afterQuiet!.counters["docs.search.semantic_refresh_embedded"]).toBeUndefined();
  });
});

describe("repository volume in health samples", () => {
  it("publishes statfs capacity without overlapping slow polls", async () => {
    const sink = recordingSink();
    const { schedule, tick } = manualSchedule();
    let resolveStatfs!: (value: { bsize: number; bavail: number; ffree: number }) => void;
    let calls = 0;
    const statfs = () => {
      calls += 1;
      return new Promise<{ bsize: number; bavail: number; ffree: number }>((resolve) => {
        resolveStatfs = resolve;
      });
    };
    let published: { repo_volume_free_bytes: number; repo_volume_free_inodes: number } | undefined;
    const sampler = createHealthSampler({
      diagnostics: sink,
      schedule,
      repoRoot: "/data/repos",
      statfs,
      onRepoVolume: (sample) => { published = sample; },
    });

    sampler.start();
    await new Promise((resolve) => setImmediate(resolve));
    tick();
    tick();
    expect(calls).toBe(1);

    resolveStatfs({ bsize: 4096, bavail: 25, ffree: 7 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(published).toEqual({
      repo_volume_free_bytes: 102_400,
      repo_volume_free_inodes: 7,
    });

    tick();
    expect(health(sink).at(-1)).toMatchObject(published!);
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toBe(2);
    sampler.stop();
  });

  it("contains statfs failures and ignores a late result after stop", async () => {
    const sink = recordingSink();
    const { schedule } = manualSchedule();
    let resolveStatfs!: (value: { bsize: number; bavail: number; ffree: number }) => void;
    const sampler = createHealthSampler({
      diagnostics: sink,
      schedule,
      repoRoot: "/gone",
      statfs: () => new Promise((resolve) => { resolveStatfs = resolve; }),
      onRepoVolume: () => { throw new Error("late sample was published"); },
    });
    sampler.start();
    await new Promise((resolve) => setImmediate(resolve));
    sampler.stop();
    resolveStatfs({ bsize: 1, bavail: 1, ffree: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(health(sink)).toHaveLength(2);

    const failed = createHealthSampler({
      diagnostics: sink,
      schedule: manualSchedule().schedule,
      repoRoot: "/gone",
      statfs: () => { throw new Error("unmounted"); },
    });
    failed.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(getCount("obs.repo_volume_sample_failed")).toBe(1);
    failed.stop();
  });
});

// ---------------------------------------------------------------------------
// Issue #492: Postgres pool occupancy, on the host that has a database.
// ---------------------------------------------------------------------------

describe("db pool occupancy in a health sample", () => {
  it("records each pool's reading AT the sample, not a boot-time copy", () => {
    const sink = recordingSink();
    const { schedule, tick } = manualSchedule();
    let waiting = 0;
    const sampler = createHealthSampler({
      diagnostics: sink,
      schedule,
      dbPools: () => ({
        interactive: { total: 10, idle: 0, waiting },
        bulk: { total: 1, idle: 1, waiting: 0 },
      }),
    });

    sampler.start();
    waiting = 4;
    tick();
    sampler.stop();

    const [boot, saturated] = health(sink);
    expect(boot!.db_pools).toEqual({
      interactive: { total: 10, idle: 0, waiting: 0 },
      bulk: { total: 1, idle: 1, waiting: 0 },
    });
    expect(saturated!.db_pools?.["interactive"]).toEqual({ total: 10, idle: 0, waiting: 4 });
  });

  it("carries no db_pools field at all on a host without a database", () => {
    const sink = recordingSink();
    const { schedule } = manualSchedule();
    createHealthSampler({ diagnostics: sink, schedule }).start();

    expect(health(sink)[0]!).not.toHaveProperty("db_pools");
  });

  it("a throwing pool reading is swallowed and counted, never thrown from the timer", () => {
    const sink = recordingSink();
    const { schedule, tick } = manualSchedule();
    const sampler = createHealthSampler({
      diagnostics: sink,
      schedule,
      dbPools: () => {
        throw new Error("pool gone");
      },
    });

    expect(() => {
      sampler.start();
      tick();
    }).not.toThrow();
    sampler.stop();

    expect(health(sink)).toEqual([]);
    expect(getCount("obs.sampler_failed")).toBe(3);
  });
});

describe("onSample observer (#897)", () => {
  it("receives each sample's fields; a throwing observer is counted and never breaks the tick", () => {
    const sink = recordingSink();
    const { schedule, tick } = manualSchedule();
    const seen: Array<Record<string, unknown>> = [];
    let shouldThrow = false;
    const sampler = createHealthSampler({
      diagnostics: sink,
      schedule,
      uptimeS: () => 42,
      memory: () => ({ rss: 100, heapTotal: 90, heapUsed: 80, external: 70, arrayBuffers: 60 }),
      onSample: (s) => {
        seen.push({ ...s });
        if (shouldThrow) throw new Error("observer broke");
      },
    });

    sampler.start();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      rss_bytes: 100,
      heap_used_bytes: 80,
      external_bytes: 70,
      array_buffers_bytes: 60,
      uptime_s: 42,
      in_flight: [],
    });
    expect(seen[0]).not.toHaveProperty("kind");
    expect(seen[0]).not.toHaveProperty("event");
    expect(typeof seen[0]?.loop_delay_p50_ms).toBe("number");

    shouldThrow = true;
    expect(() => tick()).not.toThrow();
    // The records were appended before the observer ran.
    expect(health(sink)).toHaveLength(2);
    expect(metrics(sink)).toHaveLength(2);
    expect(getCount("obs.sampler_failed")).toBe(1);

    shouldThrow = false;
    tick();
    sampler.stop();
    expect(seen).toHaveLength(4);
    expect(health(sink)).toHaveLength(4);
    expect(getCount("obs.sampler_failed")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// In-flight semantic build — the second half of the 58-second-incident bar.
// ---------------------------------------------------------------------------

const WS = "01J8ZQKX9YB3H4M5N6P7R8T9VW";

/** Deterministic embedder — no model, no weights, no download. */
function toyEmbedder(): Embedder {
  return {
    modelId: "toy-v1",
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((text) => Float32Array.from([text.length % 7, 1]));
    },
  };
}

describe("in-flight semantic sweeps in a health sample", () => {
  it("lists the workspace and docs swept so far while a build is running", async () => {
    let releaseSecondRead: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      releaseSecondRead = resolve;
    });
    let reads = 0;

    const source: SearchSweepSource = {
      async list(): Promise<DocResult<DocListPage>> {
        return {
          ok: true,
          value: { docs: [{ path: "a.md" }, { path: "b.md" }], nextCursor: null },
        };
      },
      async read(path: string): Promise<DocResult<ReadResult>> {
        reads += 1;
        // Hold the sweep open on the second document so a sample lands
        // mid-build, exactly as the cold-index incident did.
        if (reads === 2) await blocked;
        return {
          ok: true,
          value: {
            encoding: "text",
            path,
            content: `contents of ${path}`,
            markers: [],
            degradedCount: 0,
            duplicateIdCount: 0,
            versionId: "v1",
            contentHash: `hash-${path}`,
          },
        };
      },
    };

    const searcher = createSemanticSearcher({
      embedder: toyEmbedder(),
      indexStore: {
        async load() {
          return null;
        },
        async save() {},
      },
    });

    const sink = recordingSink();
    const { schedule } = manualSchedule();
    const sampler = createHealthSampler({
      diagnostics: sink,
      schedule,
      // The SAME mapping local/run.ts and the /v1 health snapshot use.
      inFlight: () => inFlightOperations(searcher.inFlightSweeps()),
    });

    const query = searcher.search({ source, workspaceId: WS, query: "contents", limit: 10 });
    // Let the sweep reach the blocked read before sampling.
    while (reads < 2) await new Promise((resolve) => setImmediate(resolve));

    sampler.start();
    const midBuild = health(sink)[0]!;
    expect(midBuild.in_flight).toStrictEqual([
      { op: "semantic_index_build", ws: WS, docs_swept: 2, kind: "query" },
    ]);

    releaseSecondRead();
    await query;
    await searcher.settle();

    sampler.stop();
    // The sweep is gone from the sample the moment it finishes — "listed" and
    // "running" are torn down together.
    expect(health(sink)[1]!.in_flight).toEqual([]);
  });

  it("an in-flight path job reports kind:'paths'; a sweep without kind omits the field (issue #515)", async () => {
    const docs: Record<string, string> = { "a.md": "alpha words", "b.md": "beta words" };
    let blockB: Promise<void> | null = null;
    let releaseB: () => void = () => {};
    let bReads = 0;
    const source: SearchSweepSource = {
      async list(): Promise<DocResult<DocListPage>> {
        return { ok: true, value: { docs: Object.keys(docs).map((path) => ({ path })), nextCursor: null } };
      },
      async read(path: string): Promise<DocResult<ReadResult>> {
        if (path === "b.md") {
          bReads += 1;
          if (blockB !== null) await blockB;
        }
        const content = docs[path];
        if (content === undefined) return { ok: false, error: { code: "not_found" } };
        return {
          ok: true,
          value: {
            encoding: "text",
            path,
            content,
            markers: [],
            degradedCount: 0,
            duplicateIdCount: 0,
            versionId: "v1",
            contentHash: `hash-${content}`,
          },
        };
      },
    };
    let stored: StoredIndex | null = null;
    const searcher = createSemanticSearcher({
      // A model already loaded: path jobs only ever run against one.
      embedder: { ...toyEmbedder(), state: () => "ready" as const },
      indexStore: {
        async load() {
          return stored;
        },
        async save(_ws, index) {
          stored = index;
        },
      },
      backgroundSource: async () => source,
      pathDebounce: { trailingMs: 0, maxWaitMs: 0 },
    });

    // A query builds the index the path job will keep warm.
    await searcher.search({ source, workspaceId: WS, query: "alpha", limit: 10 });
    await searcher.settle();
    expect(stored).not.toBeNull();

    blockB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const readsBefore = bReads;
    docs["b.md"] = "beta words, edited";
    searcher.noteChanged(WS, ["b.md"]);
    while (bReads === readsBefore) await new Promise((resolve) => setImmediate(resolve));

    const sink = recordingSink();
    const { schedule } = manualSchedule();
    const sampler = createHealthSampler({
      diagnostics: sink,
      schedule,
      inFlight: () => inFlightOperations(searcher.inFlightSweeps()),
    });
    sampler.start();
    expect(health(sink)[0]!.in_flight).toStrictEqual([
      { op: "semantic_index_build", ws: WS, docs_swept: 1, kind: "paths" },
    ]);
    releaseB();
    await searcher.settle();
    sampler.stop();
    expect(health(sink)[1]!.in_flight).toStrictEqual([]);

    // A searcher that predates #515 reports no kind: the entry omits the
    // field rather than carrying an undefined one.
    const [legacy] = inFlightOperations([{ workspaceId: WS, docsSwept: 3, state: "running" }]);
    expect(legacy).toStrictEqual({ op: "semantic_index_build", ws: WS, docs_swept: 3 });
    expect("kind" in legacy!).toBe(false);
  });

  it("reports no in-flight ops when the searcher cannot introspect", () => {
    const sink = recordingSink();
    const { schedule } = manualSchedule();
    createHealthSampler({ diagnostics: sink, schedule }).start();
    expect(health(sink)[0]!.in_flight).toEqual([]);
  });
});
