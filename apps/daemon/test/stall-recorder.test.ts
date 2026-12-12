// Issue #952: the rolling-profile stall recorder. The window math, the line,
// and the recorder's lifecycle against a fake inspector session and a fake
// clock — no real profiler, no real timers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStallRecorder,
  formatStallLine,
  parseCgroupCpuStat,
  parseProcStatCpu,
  summarizeStallWindow,
  type V8CpuProfile,
} from "../src/obs/stall-recorder.js";
import { parseProfileFileName } from "../src/obs/cpu-profile.js";

// root(1) → handler(2) → parseAll(3); root → (garbage collector)(4); root → (idle)(5)
function nodes(): V8CpuProfile["nodes"] {
  return [
    { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [2, 4, 5] },
    { id: 2, callFrame: { functionName: "handler", url: "file:///app/dist/cloud.mjs", lineNumber: 9 }, children: [3] },
    { id: 3, callFrame: { functionName: "parseAll", url: "file:///app/dist/cloud.mjs", lineNumber: 99 } },
    { id: 4, callFrame: { functionName: "(garbage collector)", url: "", lineNumber: -1 } },
    { id: 5, callFrame: { functionName: "(idle)", url: "", lineNumber: -1 } },
  ];
}

/** Samples every `stepUs` from `startTime`, with the given node ids. */
function profileOf(startTime: number, stepUs: number, ids: number[]): V8CpuProfile {
  return {
    nodes: nodes(),
    startTime,
    endTime: startTime + stepUs * (ids.length + 1),
    samples: ids,
    timeDeltas: ids.map(() => stepUs),
  };
}

describe("summarizeStallWindow", () => {
  it("attributes only the samples inside the window, clipped, by leaf and by stack", () => {
    // Samples at 1..10 ms (each standing for 1 ms): idle, idle, then 6×parseAll, gc, idle.
    const p = profileOf(0, 1000, [5, 5, 3, 3, 3, 3, 3, 3, 4, 5]);
    // Window 2.5ms..9.5ms: half of sample@2 (idle), samples@3..8 (parseAll×6), half of sample@9 (gc).
    const s = summarizeStallWindow(p, 2500, 9500);
    expect(s.windowMs).toBe(7);
    expect(s.sampledMs).toBe(7);
    expect(s.gcMs).toBe(1); // 0.5 ms rounds up
    expect(s.idleMs).toBe(1);
    expect(s.topSelf[0]).toEqual({ frame: "parseAll (cloud.mjs:100)", ms: 6 });
    expect(s.topStacks[0]).toEqual({ stack: "parseAll (cloud.mjs:100) < handler (cloud.mjs:10)", ms: 6 });
  });

  it("counts a gap longer than the sample cap as unsampled, not as the frame before it", () => {
    // parseAll sampled at 1 ms and 2 ms, then the profiler's thread starves
    // until an idle sample at 500 ms; the profile ends at 501 ms.
    const p: V8CpuProfile = { nodes: nodes(), startTime: 0, endTime: 501_000, samples: [3, 3, 5], timeDeltas: [1000, 1000, 498_000] };
    const capped = summarizeStallWindow(p, 0, 500_000, 6000);
    expect(capped.windowMs).toBe(500);
    expect(capped.sampledMs).toBe(7); // 1 ms + 6 ms (capped), the idle sample is past the window
    expect(capped.topSelf).toEqual([{ frame: "parseAll (cloud.mjs:100)", ms: 7 }]);
    // Uncapped, the whole starved gap would be pinned on parseAll.
    expect(summarizeStallWindow(p, 0, 500_000).topSelf[0]!.ms).toBe(499);
  });

  it("is empty for a window outside the profile", () => {
    const s = summarizeStallWindow(profileOf(0, 1000, [3, 3]), 50_000, 60_000);
    expect(s.sampledMs).toBe(0);
    expect(s.topSelf).toEqual([]);
  });
});

describe("parseCgroupCpuStat", () => {
  it("reads the cgroup v2 throttling counters", () => {
    const text = "usage_usec 10\nuser_usec 5\nsystem_usec 5\nnr_periods 7\nnr_throttled 3\nthrottled_usec 4500\n";
    expect(parseCgroupCpuStat(text)).toEqual({ nrThrottled: 3, throttledUsec: 4500 });
  });
  it("is null when the counters are missing (no CPU limit, cgroup v1)", () => {
    expect(parseCgroupCpuStat("usage_usec 10\n")).toBeNull();
    expect(parseCgroupCpuStat("")).toBeNull();
  });
});

describe("parseProcStatCpu", () => {
  it("reads busy (user+nice+system+irq+softirq) and steal from the aggregate cpu line, in ms", () => {
    // user nice system idle iowait irq softirq steal guest guest_nice (USER_HZ = 100)
    const text = "cpu  100 2 30 9000 7 1 4 120 0 0\ncpu0 100 2 30 9000 7 1 4 120 0 0\nintr 1\n";
    expect(parseProcStatCpu(text)).toEqual({ busyMs: 1370, stealMs: 1200, cpus: 1 });
    const two = "cpu  200 0 0 9000 0 0 0 50 0 0\ncpu0 100 0 0 4500 0 0 0 25 0 0\ncpu1 100 0 0 4500 0 0 0 25 0 0\n";
    expect(parseProcStatCpu(two)?.cpus).toBe(2);
  });
  it("is null when there is no cpu line or it is too short to carry steal", () => {
    expect(parseProcStatCpu("intr 1\n")).toBeNull();
    expect(parseProcStatCpu("cpu  1 2 3 4 5 6 7\n")).toBeNull();
    expect(parseProcStatCpu("")).toBeNull();
  });
});

describe("formatStallLine", () => {
  it("names the stall, coverage, cpu, throttling, frames and file", () => {
    const line = formatStallLine({
      stallMs: 812.4,
      summary: {
        windowMs: 812, sampledMs: 790, gcMs: 12, programMs: 3, idleMs: 0,
        topSelf: [{ frame: "parseAll (cloud.mjs:100)", ms: 700 }],
        topStacks: [{ stack: "parseAll (cloud.mjs:100) < handler (cloud.mjs:10)", ms: 700 }],
      },
      cpuMs: 805,
      throttle: { periods: 2, ms: 150 },
      host: { busyMs: 830, stealMs: 0, cpus: 1 },
      file: "cpu-x-stall.cpuprofile",
    });
    expect(line).toBe(
      "[obs] loop stall 812ms: sampled 790/812ms, cpu 805ms, throttled +2 periods/+150ms, host busy +830ms, steal +0ms over 1 vCPU," +
        " gc 12ms, program 3ms, idle 0ms" +
        " | self: parseAll (cloud.mjs:100) 700ms | stacks: 700ms parseAll (cloud.mjs:100) < handler (cloud.mjs:10)" +
        " | profile: cpu-x-stall.cpuprofile"
    );
  });
  it("says n/a rather than zero for unknown cpu and throttling", () => {
    const line = formatStallLine({
      stallMs: 400,
      summary: { windowMs: 400, sampledMs: 0, gcMs: 0, programMs: 0, idleMs: 0, topSelf: [], topStacks: [] },
      cpuMs: null,
      throttle: null,
      host: null,
      file: null,
    });
    expect(line).toContain("cpu n/a, throttle n/a, host n/a");
    expect(line).toContain("self: none | stacks: none | profile: none");
  });
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/** V8's clock runs this far from hrtime's — the recorder must align them. */
const V8_OFFSET_US = 9_000_000_000;

let stateDir: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "dm-stall-"));
});
afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

interface Harness {
  posts: Array<{ method: string; params: object }>;
  /** console.profile / profileEnd calls, in order: "+title" / "-title". */
  profiles: string[];
  lines: string[];
  tick: () => void;
  clockUs: { now: number };
  cpuUs: { now: number };
  /** cpu.stat texts handed out in order; null (or exhausted) means no cgroup file. */
  cgroup: Array<string | null>;
  /** /proc/stat texts, likewise. */
  proc: Array<string | null>;
  disconnected: () => boolean;
  scheduled: () => boolean;
  /** The ended profile, built at profileEnd time from the fake clock. */
  endAnswer: { fn: (nowUs: number) => V8CpuProfile };
}

function harness(overrides: { failOn?: string; minFileIntervalMs?: number; maxFiles?: number; deliver?: boolean } = {}) {
  let disconnected = false;
  let cancelled = false;
  let scheduled = false;
  let finished: ((message: { params: { title?: string; profile: V8CpuProfile } }) => void) | null = null;
  const h: Harness = {
    posts: [],
    profiles: [],
    lines: [],
    tick: () => undefined,
    clockUs: { now: 1_000_000 },
    cpuUs: { now: 0 },
    cgroup: [],
    proc: [],
    disconnected: () => disconnected,
    scheduled: () => scheduled,
    endAnswer: { fn: (nowUs) => profileOf(nowUs - 100_000 + V8_OFFSET_US, 1000, []) },
  };
  const session = {
    connect: (): void => undefined,
    disconnect: (): void => {
      disconnected = true;
    },
    post(method: string, params: object, cb: (err: Error | null, result?: unknown) => void): void {
      h.posts.push({ method, params });
      queueMicrotask(() => (method === overrides.failOn ? cb(new Error("refused")) : cb(null, {})));
    },
    on(_event: string, listener: typeof finished): void {
      finished = listener;
    },
  };
  const recorder = createStallRecorder({
    stateDir,
    stallMs: 300,
    tickMs: 50,
    rotateMs: 30_000,
    samplingIntervalUs: 2000,
    minFileIntervalMs: overrides.minFileIntervalMs ?? 10 * 60_000,
    maxFiles: overrides.maxFiles ?? 10,
    createSession: () => session,
    consoleProfile: (title) => {
      h.profiles.push(`+${title}`);
    },
    consoleProfileEnd: (title) => {
      h.profiles.push(`-${title}`);
      const profile = h.endAnswer.fn(h.clockUs.now);
      // Like V8: the notification is delivered after the call returns.
      if (overrides.deliver !== false) queueMicrotask(() => finished?.({ params: { title, profile } }));
    },
    nowUs: () => h.clockUs.now,
    now: () => new Date(Date.UTC(2026, 9, 14, 2, 42, 0) + h.clockUs.now / 1000),
    log: (line) => h.lines.push(line),
    cpuUsageUs: () => h.cpuUs.now,
    readCgroupCpuStat: () => (h.cgroup.length > 0 ? h.cgroup.shift()! : null),
    readProcStat: () => (h.proc.length > 0 ? h.proc.shift()! : null),
    schedule: (fn) => {
      scheduled = true;
      h.tick = () => {
        if (!cancelled) fn();
      };
      return () => {
        cancelled = true;
      };
    },
  });
  return { h, recorder };
}

/** Advance the fake clock by one on-time tick and run it. */
function onTime(h: Harness, n = 1): void {
  for (let i = 0; i < n; i++) {
    h.clockUs.now += 50_000;
    h.tick();
  }
}

describe("createStallRecorder", () => {
  it("enables the profiler at the configured interval and starts one profile", async () => {
    const { h, recorder } = harness();
    await recorder.start();
    expect(h.posts).toEqual([
      { method: "Profiler.enable", params: {} },
      { method: "Profiler.setSamplingInterval", params: { interval: 2000 } },
    ]);
    expect(h.profiles).toEqual(["+dm-stall-1"]);
    await recorder.stop();
  });

  it("rotates by starting the next profile BEFORE ending the current one, and logs nothing", async () => {
    const { h, recorder } = harness();
    await recorder.start();
    onTime(h, 599);
    expect(h.profiles).toEqual(["+dm-stall-1"]);
    onTime(h); // the profile is now rotateMs old
    expect(h.profiles).toEqual(["+dm-stall-1", "+dm-stall-2", "-dm-stall-1"]);
    await new Promise((r) => setTimeout(r, 5));
    expect(h.lines).toEqual([]);
    await recorder.stop();
  });

  it("on a late tick, names the frames that ran in the stall window, with cpu and throttling across it", async () => {
    const { h, recorder } = harness();
    // start baseline, then each on-time tick reads one; the late tick reads the post-stall value.
    h.cgroup.push(
      "nr_throttled 1\nthrottled_usec 1000\n",
      "nr_throttled 1\nthrottled_usec 1000\n",
      "nr_throttled 1\nthrottled_usec 1000\n",
      "nr_throttled 4\nthrottled_usec 301000\n",
      "nr_throttled 4\nthrottled_usec 301000\n"
    );
    // Same cadence for /proc/stat: the VM was busy 650 ms (all ours) and the
    // hypervisor stole 40 ms across the stall.
    const stat = (busyTicks: number, stealTicks: number): string =>
      `cpu  ${busyTicks} 0 0 5000 0 0 0 ${stealTicks} 0 0\n`;
    h.proc.push(stat(100, 10), stat(100, 10), stat(100, 10), stat(165, 14), stat(165, 14));
    await recorder.start();
    onTime(h);
    const blockStart = h.clockUs.now;
    // The loop blocks for 650 ms; the profile (V8 clock) has parseAll samples
    // through exactly that window and idle samples around it.
    h.endAnswer.fn = (nowUs) => {
      const ids: number[] = [];
      for (let t = blockStart - 100_000; t < nowUs; t += 1000) {
        ids.push(t >= blockStart && t < blockStart + 650_000 ? 3 : 5);
      }
      return profileOf(blockStart - 100_000 + V8_OFFSET_US - 1000, 1000, ids);
    };
    h.clockUs.now += 700_000; // 650 ms late
    h.cpuUs.now += 640_000;
    h.tick();
    expect(h.profiles).toEqual(["+dm-stall-1", "+dm-stall-2", "-dm-stall-1"]);
    await vi.waitFor(() => expect(h.lines).toHaveLength(1));
    const line = h.lines[0]!;
    expect(line).toMatch(/^\[obs\] loop stall 700ms: sampled 700\/700ms, cpu 640ms, throttled \+3 periods\/\+300ms, host busy \+650ms, steal \+40ms over 1 vCPU,/);
    expect(line).toMatch(/self: parseAll \(cloud\.mjs:100\) 650ms/);
    expect(line).toContain("stacks: 650ms parseAll (cloud.mjs:100) < handler (cloud.mjs:10)");
    expect(line).toMatch(/profile: cpu-.*-stall\.cpuprofile$/);
    const files = await readdir(join(stateDir, "profiles"));
    expect(files).toHaveLength(1);
    expect(parseProfileFileName(files[0]!)?.trigger).toBe("stall");
    await recorder.stop();
  });

  it("never measures its own work as lateness: the next tick's baseline is taken after the capture", async () => {
    const { h, recorder } = harness();
    await recorder.start();
    onTime(h);
    h.clockUs.now += 500_000;
    h.tick();
    await vi.waitFor(() => expect(h.lines).toHaveLength(1));
    onTime(h, 5);
    await new Promise((r) => setTimeout(r, 5));
    expect(h.lines).toHaveLength(1);
    await recorder.stop();
  });

  it("rate-limits profile files but never the line, and prunes only its own files", async () => {
    const { h, recorder } = harness({ minFileIntervalMs: 0, maxFiles: 1 });
    await mkdir(join(stateDir, "profiles"), { recursive: true });
    const foreign = "cpu-2026-01-01T00-00-00-000Z-watchdog.cpuprofile";
    await writeFile(join(stateDir, "profiles", foreign), "{}");
    await recorder.start();
    for (let i = 0; i < 2; i++) {
      onTime(h);
      h.clockUs.now += 1_000_000;
      h.tick();
      await vi.waitFor(() => expect(h.lines).toHaveLength(i + 1));
    }
    const files = await readdir(join(stateDir, "profiles"));
    expect(files).toHaveLength(2);
    expect(files).toContain(foreign);
    await recorder.stop();

    const limited = harness();
    await limited.recorder.start();
    for (let i = 0; i < 2; i++) {
      onTime(limited.h);
      limited.h.clockUs.now += 1_000_000;
      limited.h.tick();
      await vi.waitFor(() => expect(limited.h.lines).toHaveLength(i + 1));
    }
    expect(limited.h.lines[1]).toMatch(/profile: none$/);
    await limited.recorder.stop();
  });

  it("says throttle n/a when there is no cgroup cpu.stat, and stops reading it", async () => {
    let reads = 0;
    const { h, recorder } = harness();
    h.cgroup = new Proxy([], { get: (t, k) => (k === "length" ? (reads++, 0) : Reflect.get(t, k)) });
    await recorder.start();
    onTime(h, 3);
    h.clockUs.now += 500_000;
    h.tick();
    await vi.waitFor(() => expect(h.lines).toHaveLength(1));
    expect(h.lines[0]).toContain("throttle n/a, host n/a");
    expect(reads).toBe(1);
    await recorder.stop();
  });

  it("still logs the stall when the ended profile never arrives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { h, recorder } = harness({ deliver: false });
      await recorder.start();
      onTime(h);
      h.clockUs.now += 800_000;
      h.tick();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(h.lines).toHaveLength(1);
      expect(h.lines[0]).toMatch(/^\[obs\] loop stall 800ms: sampled 0\/800ms/);
      await recorder.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop() ends the profile, disconnects, and silences later ticks", async () => {
    const { h, recorder } = harness();
    await recorder.start();
    await recorder.stop();
    expect(h.profiles).toEqual(["+dm-stall-1", "-dm-stall-1"]);
    expect(h.disconnected()).toBe(true);
    h.clockUs.now += 5_000_000;
    h.tick();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.lines).toEqual([]);
  });

  it("a refused enable leaves nothing running and never throws", async () => {
    const { h, recorder } = harness({ failOn: "Profiler.enable" });
    await expect(recorder.start()).resolves.toBeUndefined();
    expect(h.disconnected()).toBe(true);
    expect(h.profiles).toEqual([]);
    expect(h.scheduled()).toBe(false);
  });
});
