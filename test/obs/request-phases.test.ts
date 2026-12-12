// Issue #956: the request-scoped phase collector behind the cloud host's
// per-step child spans.
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_PHASES_PER_REQUEST,
  PhaseCollector,
  _setPhaseClockForTests,
  currentPhaseCollector,
  deferUntilResponded,
  phaseClock,
  recordPhase,
  recordPhaseTotal,
  runWithRequestPhases,
  timePhase,
  timePhaseSync,
} from "@draftmesh/platform/obs/request-phases";

afterEach(() => {
  _setPhaseClockForTests(null);
});

function steppingClock(step: number): () => number {
  let t = 1_000;
  return () => {
    const now = t;
    t += step;
    return now;
  };
}

describe("request phases (#956)", () => {
  it("is a plain call outside a request", async () => {
    expect(await timePhase("a", async () => 7)).toBe(7);
    expect(timePhaseSync("a", () => 8)).toBe(8);
    expect(() => recordPhase("a", phaseClock())).not.toThrow();
  });

  it("records awaited and synchronous phases with their timings", async () => {
    _setPhaseClockForTests(steppingClock(10));
    const collector = new PhaseCollector();
    await runWithRequestPhases(collector, async () => {
      await timePhase("docs.commit", async () => {});
      timePhaseSync("docs.transform", () => {});
    });
    const { records, totals } = collector.close();
    expect(records).toEqual([
      { name: "docs.commit", startTimeMs: 1_000, durationMs: 10 },
      { name: "docs.transform", startTimeMs: 1_020, durationMs: 10 },
    ]);
    expect(totals.get("docs.commit")).toEqual({ count: 1, totalMs: 10 });
  });

  it("returns and throws exactly what the timed step does, marking failures", async () => {
    const collector = new PhaseCollector();
    const boom = new Error("boom");
    await runWithRequestPhases(collector, async () => {
      await expect(timePhase("x", async () => Promise.reject(boom))).rejects.toBe(boom);
      expect(() =>
        timePhaseSync("y", () => {
          throw boom;
        })
      ).toThrow(boom);
    });
    expect(collector.close().records.map((r) => [r.name, r.failed])).toEqual([
      ["x", true],
      ["y", true],
    ]);
  });

  it("follows work the request starts without awaiting, until the collector closes", async () => {
    const collector = new PhaseCollector();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let detached!: Promise<void>;
    await runWithRequestPhases(collector, async () => {
      void timePhase("tap.early", async () => {});
      detached = timePhase("tap.late", () => gate);
      await Promise.resolve();
    });
    await new Promise((r) => setImmediate(r));
    const { records } = collector.close();
    release();
    await detached;
    expect(records.map((r) => r.name)).toEqual(["tap.early"]);
    expect(collector.records.map((r) => r.name)).toEqual(["tap.early"]);
  });

  it("keeps separate requests' phases apart", async () => {
    const a = new PhaseCollector();
    const b = new PhaseCollector();
    await Promise.all([
      runWithRequestPhases(a, () => timePhase("a.step", () => new Promise((r) => setTimeout(r, 2)))),
      runWithRequestPhases(b, () => timePhase("b.step", () => new Promise((r) => setTimeout(r, 1)))),
    ]);
    expect(a.close().records.map((r) => r.name)).toEqual(["a.step"]);
    expect(b.close().records.map((r) => r.name)).toEqual(["b.step"]);
  });

  it("caps records but keeps counting totals", async () => {
    const collector = new PhaseCollector();
    await runWithRequestPhases(collector, async () => {
      for (let i = 0; i < MAX_PHASES_PER_REQUEST + 5; i++) await timePhase("history.hit", async () => {});
    });
    const { records, totals, dropped } = collector.close();
    expect(records).toHaveLength(MAX_PHASES_PER_REQUEST);
    expect(dropped).toBe(5);
    expect(totals.get("history.hit")?.count).toBe(MAX_PHASES_PER_REQUEST + 5);
  });

  it("records a phase from a start mark (the mutex wait's shape)", () => {
    _setPhaseClockForTests(steppingClock(25));
    const collector = new PhaseCollector();
    runWithRequestPhases(collector, () => {
      const start = phaseClock();
      recordPhase("docs.lock_wait", start);
    });
    expect(collector.close().records).toEqual([{ name: "docs.lock_wait", startTimeMs: 1_000, durationMs: 25 }]);
  });
});

describe("requestPhasesSupported (#956)", () => {
  it("follows the AsyncContextFrame flag on this Node line", async () => {
    const { requestPhasesSupported } = await import("@draftmesh/platform/obs/request-phases");
    const major = Number(process.versions.node.split(".")[0]);
    const flagged = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? "").split(/\s+/)].includes(
      "--experimental-async-context-frame"
    );
    expect(requestPhasesSupported()).toBe(major >= 24 ? true : flagged);
  });
});

describe("deferUntilResponded (#956)", () => {
  it("runs now outside a request", () => {
    let ran = 0;
    deferUntilResponded(() => ran++);
    expect(ran).toBe(1);
  });

  it("holds work until the request's response is recorded, then runs it in order on the next turn", async () => {
    const collector = new PhaseCollector();
    const ran: string[] = [];
    runWithRequestPhases(collector, () => {
      deferUntilResponded(() => ran.push("a"));
      deferUntilResponded(() => {
        throw new Error("one consumer's throw");
      });
      deferUntilResponded(() => ran.push("b"));
    });
    await new Promise((r) => setImmediate(r));
    expect(ran).toEqual([]);
    collector.close();
    expect(ran).toEqual([]);
    await new Promise((r) => setImmediate(r));
    expect(ran).toEqual(["a", "b"]);
    collector.close();
    await new Promise((r) => setImmediate(r));
    expect(ran).toEqual(["a", "b"]);
  });

  it("runs now once the request has already responded", () => {
    const collector = new PhaseCollector();
    collector.close();
    let ran = 0;
    runWithRequestPhases(collector, () => deferUntilResponded(() => ran++));
    expect(ran).toBe(1);
  });
});

describe("totals-only phases (#987)", () => {
  it("count toward a name's total without recording a phase or touching the cap", async () => {
    const collector = new PhaseCollector();
    await runWithRequestPhases(collector, async () => {
      await timePhase("docs.commit", async () => {});
      recordPhaseTotal("db.pool_wait", 2.5);
      collector.addTotal("db.pool_wait", 1.5);
      recordPhaseTotal("docs.commit", 4);
      expect(currentPhaseCollector()).toBe(collector);
    });
    const { records, totals, dropped } = collector.close();
    expect(records.map((r) => r.name)).toEqual(["docs.commit"]);
    expect(totals.get("db.pool_wait")).toEqual({ count: 2, totalMs: 4 });
    expect(totals.get("docs.commit")?.count).toBe(2);
    expect(dropped).toBe(0);
  });

  it("keeps counting on a collector whose records are full, without counting drops", () => {
    const collector = new PhaseCollector();
    runWithRequestPhases(collector, () => {
      for (let i = 0; i < MAX_PHASES_PER_REQUEST; i++) timePhaseSync("x", () => {});
      for (let i = 0; i < 5; i++) recordPhaseTotal("db.pool_wait", 1);
    });
    const { records, totals, dropped } = collector.close();
    expect(records).toHaveLength(MAX_PHASES_PER_REQUEST);
    expect(dropped).toBe(0);
    expect(totals.get("db.pool_wait")).toEqual({ count: 5, totalMs: 5 });
  });

  it("is a no-op once closed, and outside a request", () => {
    expect(currentPhaseCollector()).toBeUndefined();
    expect(() => recordPhaseTotal("db.pool_wait", 1)).not.toThrow();
    const collector = new PhaseCollector();
    collector.close();
    collector.addTotal("db.pool_wait", 1);
    runWithRequestPhases(collector, () => recordPhaseTotal("db.pool_wait", 1));
    expect(collector.totals.has("db.pool_wait")).toBe(false);
  });
});
