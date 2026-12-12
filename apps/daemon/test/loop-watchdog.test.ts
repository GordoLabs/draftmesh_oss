/**
 * The event-loop stall watchdog (#85).
 *
 * The incident this guards against was silent for 40 minutes, so every case
 * here is about what the daemon SAYS and when: nothing while healthy, once at
 * onset with the in-flight work named, a bounded heartbeat while it persists,
 * and a recovery line with the duration. The delay reading, the clock and the
 * scheduler are all injected, so these are statements about the watchdog's
 * decision logic rather than about timer luck.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { getCount, reset as resetMetrics } from "@draftmesh/platform/obs/metrics";
import { createLoopWatchdog } from "../src/obs/loop-watchdog.js";

interface Harness {
  tick: () => void;
  lines: { message: string; detail: Record<string, unknown> }[];
  /** Advance the fake clock, in ms. */
  advance: (ms: number) => void;
  setDelay: (ms: number) => void;
  stop: () => void;
}

function harness(
  opts: {
    inFlight?: () => { op: "semantic_index_build"; ws: string; docs_swept: number }[];
    onStall?: () => void;
    consecutiveChecks?: number;
    repeatMs?: number;
  } = {}
): Harness {
  const lines: { message: string; detail: Record<string, unknown> }[] = [];
  let clock = 1_000;
  let delay = 0;
  let fire: (() => void) | null = null;

  const watchdog = createLoopWatchdog({
    checkIntervalMs: 5_000,
    stallMs: 1_000,
    ...(opts.consecutiveChecks !== undefined ? { consecutiveChecks: opts.consecutiveChecks } : {}),
    ...(opts.repeatMs !== undefined ? { repeatMs: opts.repeatMs } : {}),
    ...(opts.inFlight !== undefined ? { inFlight: opts.inFlight } : {}),
    ...(opts.onStall !== undefined ? { onStall: opts.onStall } : {}),
    now: () => clock,
    readDelayMs: () => delay,
    log: (message, detail) => lines.push({ message, detail }),
    schedule: (fn) => {
      fire = fn;
      return () => {
        fire = null;
      };
    },
  });
  watchdog.start();

  return {
    tick: () => fire?.(),
    lines,
    advance: (ms) => {
      clock += ms;
    },
    setDelay: (ms) => {
      delay = ms;
    },
    stop: () => watchdog.stop(),
  };
}

describe("loop watchdog", () => {
  beforeEach(() => {
    resetMetrics();
  });

  it("says nothing while the loop is turning", () => {
    const h = harness();
    h.setDelay(12);
    for (let i = 0; i < 10; i += 1) {
      h.advance(5_000);
      h.tick();
    }
    expect(h.lines).toEqual([]);
    expect(getCount("obs.loop_stall")).toBe(0);
    h.stop();
  });

  it("reports the stall only after consecutive checks, and names the work in flight", () => {
    const h = harness({
      inFlight: () => [{ op: "semantic_index_build", ws: "ws-1", docs_swept: 412 }],
    });
    h.setDelay(4_500);

    h.advance(5_000);
    h.tick();
    // One bad window is a GC pause, not an incident.
    expect(h.lines).toEqual([]);

    h.advance(5_000);
    h.tick();
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]?.message).toContain("stalled");
    expect(h.lines[0]?.detail["delay_ms"]).toBe(4_500);
    expect(h.lines[0]?.detail["in_flight"]).toEqual([
      { op: "semantic_index_build", ws: "ws-1", docs_swept: 412 },
    ]);
    expect(getCount("obs.loop_stall")).toBe(1);
    h.stop();
  });

  it("fires the capture hook once per stall, not once per check", () => {
    let captures = 0;
    const h = harness({ onStall: () => (captures += 1), repeatMs: 60_000 });
    h.setDelay(9_000);
    for (let i = 0; i < 6; i += 1) {
      h.advance(5_000);
      h.tick();
    }
    expect(captures).toBe(1);
    h.stop();
  });

  it("keeps a heartbeat while stalled, at the repeat cadence", () => {
    const h = harness({ repeatMs: 60_000 });
    h.setDelay(2_000);
    // Onset.
    h.advance(5_000);
    h.tick();
    h.advance(5_000);
    h.tick();
    expect(h.lines).toHaveLength(1);

    // Well inside the repeat window: still one line.
    h.advance(5_000);
    h.tick();
    expect(h.lines).toHaveLength(1);

    h.advance(60_000);
    h.tick();
    expect(h.lines).toHaveLength(2);
    expect(h.lines[1]?.message).toContain("still stalled");
    expect(getCount("obs.loop_stall_ongoing")).toBe(1);
    h.stop();
  });

  it("announces recovery with how long it lasted and how bad it got", () => {
    const h = harness();
    h.setDelay(3_000);
    h.advance(5_000);
    h.tick();
    h.advance(5_000);
    h.tick();
    h.setDelay(20_000);
    h.advance(5_000);
    h.tick();

    h.setDelay(5);
    h.advance(5_000);
    h.tick();

    const last = h.lines.at(-1);
    expect(last?.message).toContain("recovered");
    expect(last?.detail["worst_delay_ms"]).toBe(20_000);
    expect(last?.detail["stalled_for_ms"]).toBe(10_000);
    expect(getCount("obs.loop_stall_recovered")).toBe(1);
    h.stop();
  });

  it("re-arms: a second stall reports again", () => {
    const h = harness();
    const stall = (): void => {
      h.setDelay(3_000);
      h.advance(5_000);
      h.tick();
      h.advance(5_000);
      h.tick();
    };
    stall();
    h.setDelay(1);
    h.advance(5_000);
    h.tick();
    stall();
    expect(getCount("obs.loop_stall")).toBe(2);
    h.stop();
  });

  it("survives a throwing in-flight reporter and a throwing capture hook", () => {
    const h = harness({
      inFlight: () => {
        throw new Error("searcher exploded");
      },
      onStall: () => {
        throw new Error("profiler exploded");
      },
    });
    h.setDelay(3_000);
    h.advance(5_000);
    h.tick();
    h.advance(5_000);
    h.tick();

    // The stall line is the part that must survive; the broken seam degrades
    // to an empty list and a counted hook failure.
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]?.detail["in_flight"]).toEqual([]);
    expect(getCount("obs.loop_stall_hook_failed")).toBe(1);
    h.stop();
  });

  it("stop() is idempotent and silences further checks", () => {
    const h = harness();
    h.stop();
    h.stop();
    h.setDelay(9_000);
    h.tick();
    expect(h.lines).toEqual([]);
  });
});
