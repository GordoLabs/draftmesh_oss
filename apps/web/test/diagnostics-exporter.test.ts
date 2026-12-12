import { describe, it, expect, vi, afterEach } from "vitest";
import { createDiagnosticsExporter } from "../src/connection/diagnostics-exporter";
import type { DaemonRequest } from "../src/connection/connection-store";

interface Posted {
  path: string;
  body: { events: Array<{ name: string; at: string; tags?: Record<string, unknown> }>; dropped?: number };
}

/** A DaemonRequest that records every POST and answers with a scripted status. */
function capturing(statuses: number[] = []): {
  request: DaemonRequest;
  posts: Posted[];
  calls: number;
} {
  const posts: Posted[] = [];
  const state = { calls: 0 };
  const request: DaemonRequest = (path, init) => {
    const status = statuses[state.calls] ?? 204;
    state.calls += 1;
    posts.push({ path, body: JSON.parse(init?.body ?? "{}") as Posted["body"] });
    if (status === 0) return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve(new Response(null, { status }));
  };
  return {
    request,
    posts,
    get calls() {
      return state.calls;
    },
  };
}

const disposers: Array<() => void> = [];
function track<T extends { dispose(): void }>(e: T): T {
  disposers.push(() => e.dispose());
  return e;
}
afterEach(() => {
  while (disposers.length > 0) disposers.pop()?.();
  vi.useRealTimers();
});

describe("createDiagnosticsExporter", () => {
  it("posts a batch to the beacon endpoint with name/at/tags", async () => {
    const sink = capturing();
    const exporter = track(createDiagnosticsExporter({ now: () => "2026-07-31T00:00:00.000Z" }));
    exporter.bind(sink.request);

    exporter.emit("web.search.query", {
      ws: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      mode: "text",
      outcome: "loaded",
      latencyMs: 12,
    });
    await exporter.flush();

    expect(sink.posts).toHaveLength(1);
    expect(sink.posts[0]?.path).toBe("/v1/diagnostics/events");
    expect(sink.posts[0]?.body.events).toEqual([
      {
        name: "web.search.query",
        at: "2026-07-31T00:00:00.000Z",
        tags: { ws: "01ARZ3NDEKTSV4RRFFQ69G5FAV", mode: "text", outcome: "loaded", latencyMs: 12 },
      },
    ]);
    // Nothing was dropped, so the field is absent rather than 0.
    expect(sink.posts[0]?.body.dropped).toBeUndefined();
  });

  it("emits an event with no tags as a tagless record", async () => {
    const sink = capturing();
    const exporter = track(createDiagnosticsExporter());
    exporter.bind(sink.request);

    exporter.emit("web.connect.attempt");
    await exporter.flush();

    expect(sink.posts[0]?.body.events[0]).toMatchObject({ name: "web.connect.attempt" });
    expect(sink.posts[0]?.body.events[0]).not.toHaveProperty("tags");
  });

  it("splits into batches of at most 50 events per POST", async () => {
    const sink = capturing();
    const exporter = track(createDiagnosticsExporter({ maxQueue: 1000 }));
    exporter.bind(sink.request);

    for (let i = 0; i < 120; i += 1) exporter.emit("web.connect.attempt");
    await exporter.flush();

    expect(sink.posts.map((p) => p.body.events.length)).toEqual([50, 50, 20]);
  });

  it("evicts the OLDEST past the queue bound and reports the count once", async () => {
    const sink = capturing();
    const exporter = track(
      createDiagnosticsExporter({ maxQueue: 3, now: () => "2026-07-31T00:00:00.000Z" })
    );

    // Five events into a three-deep queue: the first two are evicted.
    exporter.emit("web.connect.attempt");
    exporter.emit("web.connect.connected", { latencyMs: 1 });
    exporter.emit("web.docs.list", { ws: "w", page: 1, latencyMs: 2, docCountBucket: "1-10" });
    exporter.emit("web.history.page", { ws: "w", page: 2, trigger: "manual" });
    exporter.emit("web.rollback.success", { ws: "w", outcome: "restored" });

    exporter.bind(sink.request);
    await exporter.flush();

    expect(sink.posts).toHaveLength(1);
    expect(sink.posts[0]?.body.dropped).toBe(2);
    // The three SURVIVORS are the newest three, in order.
    expect(sink.posts[0]?.body.events.map((e) => e.name)).toEqual([
      "web.docs.list",
      "web.history.page",
      "web.rollback.success",
    ]);

    // Reported once: a second delivery does not repeat the count.
    exporter.emit("web.connect.attempt");
    await exporter.flush();
    expect(sink.posts[1]?.body.dropped).toBeUndefined();
  });

  it("queues before bind(), then delivers on the first flush after connecting", async () => {
    const sink = capturing();
    const exporter = track(createDiagnosticsExporter());

    // The daemon is not reachable yet — there is nowhere to send.
    exporter.emit("web.transport.failure", {
      route: "/v1/workspaces",
      kind: "refused",
      elapsedMs: 30,
    });
    exporter.emit("web.connect.unreachable", { reason: "network" });
    await exporter.flush();
    expect(sink.posts).toEqual([]);

    // The daemon comes back: the outage's own beacons are the first thing it hears.
    exporter.bind(sink.request);
    await exporter.flush();

    expect(sink.posts).toHaveLength(1);
    expect(sink.posts[0]?.body.events.map((e) => e.name)).toEqual([
      "web.transport.failure",
      "web.connect.unreachable",
    ]);
  });

  it("requeues on a failed POST and delivers when the endpoint recovers", async () => {
    // First two attempts fail (transport throw, then 503); the third succeeds.
    const sink = capturing([0, 503, 204]);
    const exporter = track(createDiagnosticsExporter());
    exporter.bind(sink.request);

    exporter.emit("web.connect.attempt");
    exporter.emit("web.connect.unreachable", { reason: "network" });

    await exporter.flush();
    await exporter.flush();
    expect(sink.calls).toBe(2);

    await exporter.flush();
    // Nothing was lost across the two failures.
    const delivered = sink.posts[2];
    expect(delivered?.body.events.map((e) => e.name)).toEqual([
      "web.connect.attempt",
      "web.connect.unreachable",
    ]);

    // Drained: a further flush posts nothing.
    await exporter.flush();
    expect(sink.calls).toBe(3);
  });

  it("does NOT requeue a batch the daemon rejected as malformed (4xx is terminal)", async () => {
    const sink = capturing([400]);
    const exporter = track(createDiagnosticsExporter());
    exporter.bind(sink.request);

    exporter.emit("web.connect.attempt");
    await exporter.flush();
    expect(sink.calls).toBe(1);

    // Retrying the same rejection forever would be the loop this avoids.
    await exporter.flush();
    expect(sink.calls).toBe(1);
  });

  it("counts a terminally-rejected batch as dropped rather than losing it silently", async () => {
    // 400 first (the 32KB byte cap can trip before the 50-event cap), then 204.
    const sink = capturing([400, 204]);
    const exporter = track(createDiagnosticsExporter());
    exporter.bind(sink.request);

    exporter.emit("web.connect.attempt");
    exporter.emit("web.connect.attempt");
    await exporter.flush();
    expect(sink.posts[0]?.body.events).toHaveLength(2);

    // The two events are gone — but the NEXT delivered batch says so.
    exporter.emit("web.connect.unreachable", { reason: "network" });
    await exporter.flush();
    expect(sink.posts[1]?.body.dropped).toBe(2);

    // And reported once, like every other eviction.
    const sinkAgain = capturing();
    exporter.bind(sinkAgain.request);
    exporter.emit("web.connect.attempt");
    await exporter.flush();
    expect(sinkAgain.posts[0]?.body.dropped).toBeUndefined();
  });

  it("keeps requeued events under the bound rather than growing without limit", async () => {
    const sink = capturing([0, 0, 0, 0, 0, 0, 0, 0]);
    const exporter = track(createDiagnosticsExporter({ maxQueue: 4 }));
    exporter.bind(sink.request);

    for (let i = 0; i < 10; i += 1) {
      exporter.emit("web.connect.attempt");
      await exporter.flush();
    }

    // Every attempt failed, so nothing was ever delivered — but the queue is
    // still capped, which is what the last post's event count proves.
    for (const post of sink.posts) {
      expect(post.body.events.length).toBeLessThanOrEqual(4);
    }
  });

  it("flushes on the interval timer", async () => {
    vi.useFakeTimers();
    const sink = capturing();
    const exporter = track(createDiagnosticsExporter({ flushIntervalMs: 1000 }));
    exporter.bind(sink.request);
    exporter.emit("web.connect.attempt");

    expect(sink.posts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sink.posts).toHaveLength(1);
  });

  it("stops the timer and ignores further emits after dispose()", async () => {
    vi.useFakeTimers();
    const sink = capturing();
    const exporter = createDiagnosticsExporter({ flushIntervalMs: 1000 });
    exporter.bind(sink.request);

    exporter.dispose();
    exporter.emit("web.connect.attempt");
    await vi.advanceTimersByTimeAsync(5000);

    expect(sink.posts).toEqual([]);
  });

  it("never rejects when the bound request throws synchronously", async () => {
    const exporter = track(createDiagnosticsExporter());
    exporter.bind(() => {
      throw new Error("transport exploded");
    });
    exporter.emit("web.connect.attempt");

    await expect(exporter.flush()).resolves.toBeUndefined();
  });

  it("composes in a node environment with no document/window", () => {
    // The guards are what let this module be constructed under vitest's
    // default node environment at all.
    expect(typeof document).toBe("undefined");
    expect(() => track(createDiagnosticsExporter())).not.toThrow();
  });
});
