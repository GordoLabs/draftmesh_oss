// The head_moved re-run's contract (wave D, D4; #1407): only `head_moved` is
// re-run, never `document_moved` or anything else; the backoff stays inside
// 5–100 ms; the budget and the attempt bound end the loop with the last
// head_moved rethrown. The two-instance races live in
// write-gate-two-instances.integration.test.ts.

import { describe, expect, it } from "vitest";
import { DocumentMovedError } from "@draftmesh/engine/version/backend";
import {
  HEAD_MOVED_MAX_ATTEMPTS,
  headMovedBackoffMs,
  retryOnHeadMoved,
} from "@draftmesh/server/docs/head-moved-retry";

const headMoved = (): Error => Object.assign(new Error("head moved"), { code: "head_moved" });

/** A fake clock the fake sleep advances. */
function fakeTime(): { now: () => number; sleep: (ms: number) => Promise<void>; slept: number[] } {
  let t = 0;
  const slept: number[] = [];
  return {
    now: () => t,
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
    },
    slept,
  };
}

describe("retryOnHeadMoved", () => {
  it("re-runs on head_moved until the attempt lands, counting each re-run", async () => {
    const time = fakeTime();
    const stats = { retries: 0, sleptMs: 0 };
    let calls = 0;
    let onRetry = 0;
    const value = await retryOnHeadMoved(
      async () => {
        calls += 1;
        if (calls < 4) throw headMoved();
        return "landed";
      },
      { budgetMs: 15_000, now: time.now, sleep: time.sleep, onRetry: () => (onRetry += 1) },
      stats
    );
    expect(value).toBe("landed");
    expect(calls).toBe(4);
    expect(stats.retries).toBe(3);
    expect(onRetry).toBe(3);
    expect(stats.sleptMs).toBeCloseTo(time.slept.reduce((a, b) => a + b, 0));
  });

  it("never re-runs a document_moved (or any other error)", async () => {
    for (const err of [new DocumentMovedError(["a.md"]), new Error("boom")]) {
      const stats = { retries: 0, sleptMs: 0 };
      let calls = 0;
      await expect(
        retryOnHeadMoved(
          async () => {
            calls += 1;
            throw err;
          },
          { budgetMs: 15_000, ...fakeTime() },
          stats
        )
      ).rejects.toBe(err);
      expect(calls).toBe(1);
      expect(stats).toEqual({ retries: 0, sleptMs: 0 });
    }
  });

  it("rethrows the last head_moved once the budget would be passed", async () => {
    const time = fakeTime();
    const stats = { retries: 0, sleptMs: 0 };
    const errors: Error[] = [];
    const run = retryOnHeadMoved(
      async () => {
        const err = headMoved();
        errors.push(err);
        throw err;
      },
      { budgetMs: 1_000, now: time.now, sleep: time.sleep },
      stats
    );
    const thrown = await run.then(
      () => null,
      (err: unknown) => err
    );
    expect(thrown).toBe(errors.at(-1));
    expect(time.now()).toBeLessThanOrEqual(1_000);
    expect(stats.retries).toBe(errors.length - 1);
    expect(stats.retries).toBeGreaterThan(5);
  });

  it("a 1 ms budget re-runs exactly once (the budget clock starts at the first refusal)", async () => {
    const stats = { retries: 0, sleptMs: 0 };
    let calls = 0;
    await expect(
      retryOnHeadMoved(
        async () => {
          calls += 1;
          throw headMoved();
        },
        { budgetMs: 1, ...fakeTime() },
        stats
      )
    ).rejects.toMatchObject({ code: "head_moved" });
    expect(calls).toBe(2);
    expect(stats.retries).toBe(1);
  });

  it("stops at the attempt bound even when the clock never advances", async () => {
    let calls = 0;
    await expect(
      retryOnHeadMoved(
        async () => {
          calls += 1;
          throw headMoved();
        },
        { budgetMs: 15_000, now: () => 0, sleep: async () => {} },
        { retries: 0, sleptMs: 0 }
      )
    ).rejects.toMatchObject({ code: "head_moved" });
    expect(calls).toBe(HEAD_MOVED_MAX_ATTEMPTS);
  });

  it("backs off 5–25 ms first, growing to at most 100 ms", () => {
    expect(headMovedBackoffMs(0, () => 0)).toBe(5);
    expect(headMovedBackoffMs(0, () => 1)).toBe(25);
    for (let n = 0; n < 50; n++) {
      for (const r of [0, 0.5, 0.999]) {
        const ms = headMovedBackoffMs(n, () => r);
        expect(ms).toBeGreaterThanOrEqual(5);
        expect(ms).toBeLessThanOrEqual(100);
      }
    }
    // Still jittered after many re-runs: never a fixed lockstep wait.
    expect(headMovedBackoffMs(10, () => 0)).toBe(20);
    expect(headMovedBackoffMs(10, () => 1)).toBe(100);
  });
});
