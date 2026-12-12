// Issue #1064: the export render bound — concurrency, a bounded queue that
// refuses instead of piling up, a hard deadline whose late result still
// lands in the cache, and a short-TTL cache keyed by version AND content.
import { describe, expect, it, vi } from "vitest";
import type { ExportResult } from "@draftmesh/engine/export/export-document";
import { ExportDeadlineError, createExportLimiter, exportCacheKey } from "../src/docs/export-limiter.js";

function file(text = "x"): ExportResult {
  return { bytes: new TextEncoder().encode(text), contentType: "application/pdf", extension: "pdf" };
}

function deferred(): { promise: Promise<ExportResult>; resolve: (f: ExportResult) => void; reject: (e: unknown) => void } {
  let resolve!: (f: ExportResult) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<ExportResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

describe("createExportLimiter (#1064)", () => {
  it("runs one at a time, queues up to maxQueue, and refuses the rest at once", async () => {
    const limiter = createExportLimiter({ concurrency: 1, maxQueue: 1, timeoutMs: 10_000 });
    const jobs = [deferred(), deferred()];
    let started = 0;
    const first = limiter.run("a", () => {
      started += 1;
      return jobs[0]!.promise;
    });
    const second = limiter.run("b", () => {
      started += 1;
      return jobs[1]!.promise;
    });
    const third = await limiter.run("c", () => {
      throw new Error("must never start");
    });
    expect(third.kind).toBe("busy");
    expect(third.kind === "busy" && third.retryAfterMs).toBeGreaterThan(0);

    await tick();
    expect(started).toBe(1);
    expect(limiter.stats()).toMatchObject({ active: 1, queued: 1 });

    jobs[0]!.resolve(file("one"));
    expect((await first).kind).toBe("ok");
    await vi.waitFor(() => expect(started).toBe(2));
    jobs[1]!.resolve(file("two"));
    expect((await second).kind).toBe("ok");
    await vi.waitFor(() => expect(limiter.stats()).toMatchObject({ active: 0, queued: 0 }));
  });

  it("serves a repeat from the cache without rendering, until the TTL lapses", async () => {
    let t = 1_000;
    const limiter = createExportLimiter({ cacheTtlMs: 500, now: () => t });
    let renders = 0;
    const render = async () => {
      renders += 1;
      return file();
    };
    expect(await limiter.run("k", render)).toMatchObject({ kind: "ok", cached: false });
    expect(await limiter.run("k", render)).toMatchObject({ kind: "ok", cached: true });
    expect(renders).toBe(1);
    t += 500;
    expect(await limiter.run("k", render)).toMatchObject({ kind: "ok", cached: false });
    expect(renders).toBe(2);
  });

  it("serves a queued twin from the cache its predecessor just filled", async () => {
    const limiter = createExportLimiter({ concurrency: 1, maxQueue: 1 });
    const job = deferred();
    let renders = 0;
    const render = () => {
      renders += 1;
      return job.promise;
    };
    const first = limiter.run("same", render);
    const twin = limiter.run("same", render);
    job.resolve(file("once"));
    expect(await first).toMatchObject({ kind: "ok", cached: false });
    expect(await twin).toMatchObject({ kind: "ok", cached: true });
    expect(renders).toBe(1);
  });

  it("bounds the cache by entries and bytes, evicting the oldest", async () => {
    const limiter = createExportLimiter({ cacheMaxEntries: 2, cacheMaxBytes: 10 });
    await limiter.run("a", async () => file("aaaa"));
    await limiter.run("b", async () => file("bbbb"));
    await limiter.run("c", async () => file("cccc"));
    expect(limiter.stats().cached).toBe(2);
    expect(await limiter.run("a", async () => file("aaaa"))).toMatchObject({ cached: false });
    // Larger than the whole byte budget: served, never cached.
    await limiter.run("big", async () => file("x".repeat(11)));
    expect(await limiter.run("big", async () => file("y"))).toMatchObject({ cached: false });
  });

  it("answers timeout at the deadline, keeps the slot until the render settles, and caches the late result", async () => {
    const limiter = createExportLimiter({ concurrency: 1, maxQueue: 1, timeoutMs: 30 });
    const job = deferred();
    const outcome = await limiter.run("slow", () => job.promise);
    expect(outcome.kind).toBe("timeout");
    // The render cannot be pre-empted, so the bound stays honest.
    expect(limiter.stats().active).toBe(1);
    job.resolve(file("late"));
    await vi.waitFor(() => expect(limiter.stats().active).toBe(0));
    expect(await limiter.run("slow", () => Promise.reject(new Error("no")))).toMatchObject({
      kind: "ok",
      cached: true,
    });
  });

  it("aborts the job's signal at the deadline, so a job that can stop frees the slot at once (#1501)", async () => {
    const limiter = createExportLimiter({ concurrency: 1, maxQueue: 1, timeoutMs: 30 });
    let seen: AbortSignal | null = null;
    const outcome = await limiter.run(
      "stream",
      (deadline) =>
        new Promise<ExportResult>((_resolve, reject) => {
          seen = deadline;
          deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
        })
    );
    // The caller is answered `timeout`; the job's own rejection is not a second answer.
    expect(outcome.kind).toBe("timeout");
    expect(seen!.aborted).toBe(true);
    expect(seen!.reason).toBeInstanceOf(ExportDeadlineError);
    await vi.waitFor(() => expect(limiter.stats().active).toBe(0));
    // Nothing was cached for the key.
    expect(await limiter.run("stream", async () => file("fresh"))).toMatchObject({ kind: "ok", cached: false });
  });

  it("never caches an empty result: a job that answered its caller itself leaves nothing behind (#1501)", async () => {
    const limiter = createExportLimiter();
    await limiter.run("streamed", async () => file(""));
    expect(limiter.stats().cached).toBe(0);
  });

  it("never aborts the signal of a job that settles inside its deadline", async () => {
    const limiter = createExportLimiter({ timeoutMs: 30 });
    let seen: AbortSignal | null = null;
    await limiter.run("quick", async (deadline) => {
      seen = deadline;
      return file();
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(seen!.aborted).toBe(false);
  });

  it("times out a queued job without ever starting it", async () => {
    const limiter = createExportLimiter({ concurrency: 1, maxQueue: 1, timeoutMs: 30 });
    const blocker = deferred();
    void limiter.run("a", () => blocker.promise);
    let queuedStarted = false;
    const queued = await limiter.run("b", async () => {
      queuedStarted = true;
      return file();
    });
    expect(queued.kind).toBe("timeout");
    blocker.resolve(file());
    await tick();
    await tick();
    expect(queuedStarted).toBe(false);
    expect(limiter.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  it("a job that ends its deadline runs past it, holds its slot until it settles, and is never aborted (#1501)", async () => {
    const limiter = createExportLimiter({ concurrency: 1, maxQueue: 1, timeoutMs: 30 });
    const stream = deferred();
    let ended: boolean | undefined;
    let seen: AbortSignal | undefined;
    const run = limiter.run("zip", (deadline, job) => {
      seen = deadline;
      ended = job.endDeadline();
      return stream.promise;
    });
    await new Promise((r) => setTimeout(r, 90));
    expect(ended).toBe(true);
    expect(seen!.aborted).toBe(false);
    expect(limiter.stats().active).toBe(1);
    // The slot is still held: a second job waits, and ITS deadline still applies.
    expect((await limiter.run("next", async () => file())).kind).toBe("timeout");
    stream.resolve(file("done"));
    expect(await run).toMatchObject({ kind: "ok", cached: false });
    await vi.waitFor(() => expect(limiter.stats()).toMatchObject({ active: 0, queued: 0 }));
  });

  it("endDeadline after the deadline has passed changes nothing and says so (#1501)", async () => {
    const limiter = createExportLimiter({ concurrency: 1, maxQueue: 0, timeoutMs: 20 });
    let ended: boolean | undefined;
    const outcome = await limiter.run("late", async (deadline, job) => {
      await new Promise<void>((resolve) => deadline.addEventListener("abort", () => resolve(), { once: true }));
      ended = job.endDeadline();
      return file();
    });
    expect(outcome.kind).toBe("timeout");
    await vi.waitFor(() => expect(ended).toBe(false));
    await vi.waitFor(() => expect(limiter.stats().active).toBe(0));
  });

  it("rejects with the renderer's own error and frees the slot", async () => {
    const limiter = createExportLimiter({ concurrency: 1, maxQueue: 0 });
    await expect(limiter.run("e", () => Promise.reject(new Error("render failed")))).rejects.toThrow(
      "render failed"
    );
    expect(limiter.stats().active).toBe(0);
    expect((await limiter.run("e2", async () => file())).kind).toBe("ok");
  });

  it("keys on workspace, path, version, format AND the rendered content", () => {
    const base = { workspaceId: "w", docPath: "a.md", versionId: "v1", format: "pdf", content: "# A" };
    const key = exportCacheKey(base);
    expect(exportCacheKey({ ...base })).toBe(key);
    for (const change of [
      { workspaceId: "w2" },
      { docPath: "b.md" },
      { versionId: "v2" },
      { format: "docx" },
      { content: "# B" },
    ]) {
      expect(exportCacheKey({ ...base, ...change })).not.toBe(key);
    }
  });
});
