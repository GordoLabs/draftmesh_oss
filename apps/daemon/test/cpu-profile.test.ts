/**
 * The on-demand CPU-profile door (#85, ask 1).
 *
 * A fake inspector session throughout: the point under test is the door's
 * discipline — one profile at a time, a real file on disk with a unique name,
 * a shutdown that discards rather than writes, and a failing profiler that
 * degrades to a counted log instead of taking the daemon with it. Profiling
 * vitest itself would test V8, not this.
 */
import * as os from "node:os";
import * as path from "node:path";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { getCount, reset as resetMetrics } from "@draftmesh/platform/obs/metrics";
import {
  createCpuProfiler,
  parseProfileFileName,
  profileFileName,
  PROFILE_DIRNAME,
  type InspectorSessionLike,
} from "../src/obs/cpu-profile.js";

interface FakeSession extends InspectorSessionLike {
  posts: string[];
  connected: boolean;
  failOn: string | null;
}

function fakeSession(profile: unknown = { nodes: [], samples: [1, 2, 3] }): FakeSession {
  const session: FakeSession = {
    posts: [],
    connected: false,
    failOn: null,
    connect(): void {
      session.connected = true;
    },
    disconnect(): void {
      session.connected = false;
    },
    post(method, callback): void {
      session.posts.push(method);
      if (session.failOn === method) {
        callback(new Error(`inspector refused ${method}`));
        return;
      }
      callback(null, method === "Profiler.stop" ? { profile } : {});
    },
  };
  return session;
}

let stateDir: string;

beforeEach(async () => {
  resetMetrics();
  stateDir = await mkdtemp(path.join(os.tmpdir(), "dm-cpu-profile-"));
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

async function profiles(): Promise<string[]> {
  try {
    return (await readdir(path.join(stateDir, PROFILE_DIRNAME))).sort();
  } catch {
    return [];
  }
}

describe("cpu profiler", () => {
  it("captures for a bounded window and writes a .cpuprofile under the state dir", async () => {
    const session = fakeSession({ nodes: ["hot-loop"] });
    const profiler = createCpuProfiler({
      stateDir,
      createSession: () => session,
      log: () => {},
    });

    const written = await profiler.capture(1);

    expect(written).not.toBeNull();
    expect(path.extname(written as string)).toBe(".cpuprofile");
    expect(session.posts).toEqual(["Profiler.enable", "Profiler.start", "Profiler.stop"]);
    expect(session.connected).toBe(false);
    expect(JSON.parse(await readFile(written as string, "utf8"))).toEqual({ nodes: ["hot-loop"] });
    expect(getCount("obs.cpu_profile_written")).toBe(1);
    await profiler.stop();
  });

  it("refuses a second capture while one is running, rather than cutting it short", async () => {
    const profiler = createCpuProfiler({
      stateDir,
      createSession: () => fakeSession(),
      log: () => {},
    });

    const first = profiler.capture(50);
    expect(profiler.running()).toBe(true);
    expect(await profiler.capture(50)).toBeNull();

    expect(await first).not.toBeNull();
    expect(await profiles()).toHaveLength(1);
    await profiler.stop();
  });

  it("SIGUSR2 toggles: the first signal starts, the second writes", async () => {
    const profiler = createCpuProfiler({
      stateDir,
      createSession: () => fakeSession(),
      log: () => {},
    });
    profiler.start();
    try {
      process.emit("SIGUSR2");
      await settle();
      expect(profiler.running()).toBe(true);
      expect(await profiles()).toEqual([]);

      process.emit("SIGUSR2");
      await settle();
      expect(profiler.running()).toBe(false);
      expect(await profiles()).toHaveLength(1);
    } finally {
      await profiler.stop();
    }
  });

  it("stop() removes the handler and discards an in-flight profile", async () => {
    const profiler = createCpuProfiler({
      stateDir,
      createSession: () => fakeSession(),
      log: () => {},
    });
    profiler.start();
    void profiler.capture(60_000);
    expect(profiler.running()).toBe(true);

    await profiler.stop();

    expect(profiler.running()).toBe(false);
    expect(await profiles()).toEqual([]);
    // The handler is gone: a later signal must not resurrect the profiler.
    process.emit("SIGUSR2");
    await settle();
    expect(profiler.running()).toBe(false);
  });

  it("a refused start is a counted log, never a throw", async () => {
    const session = fakeSession();
    session.failOn = "Profiler.start";
    const lines: string[] = [];
    const profiler = createCpuProfiler({
      stateDir,
      createSession: () => session,
      log: (message) => lines.push(message),
    });

    expect(await profiler.capture(1)).toBeNull();
    expect(profiler.running()).toBe(false);
    expect(session.connected).toBe(false);
    expect(lines.some((line) => line.includes("could not start"))).toBe(true);
    expect(getCount("obs.cpu_profile_failed")).toBe(1);
    await profiler.stop();
  });

  it("an unwritable state dir loses the profile, not the daemon", async () => {
    const profiler = createCpuProfiler({
      // A path under a FILE: mkdir cannot create it, so the write fails.
      stateDir: path.join(__filename, "nope"),
      createSession: () => fakeSession(),
      log: () => {},
    });

    expect(await profiler.capture(1)).toBeNull();
    expect(getCount("obs.cpu_profile_failed")).toBe(1);
    await profiler.stop();
  });
});

/** Let the profiler's promise chain (connect → enable → start) drain. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("profile file names carry the trigger (issue #236)", () => {
  it("a watchdog capture and a SIGUSR2 capture are told apart by name", async () => {
    const at = new Date("2026-09-06T12:34:56.789Z");
    const profiler = createCpuProfiler({
      stateDir,
      createSession: () => fakeSession(),
      log: () => {},
      now: () => at,
    });
    const auto = await profiler.capture(1);
    expect(path.basename(auto as string)).toBe("cpu-2026-09-06T12-34-56-789Z-watchdog.cpuprofile");

    profiler.start();
    try {
      process.emit("SIGUSR2");
      await settle();
      process.emit("SIGUSR2");
      await settle();
    } finally {
      await profiler.stop();
    }
    expect(await profiles()).toContain("cpu-2026-09-06T12-34-56-789Z-signal.cpuprofile");
  });

  it("an explicit trigger on capture() is honoured", async () => {
    const profiler = createCpuProfiler({
      stateDir,
      createSession: () => fakeSession(),
      log: () => {},
    });
    const written = await profiler.capture(1, "signal");
    expect(path.basename(written as string)).toMatch(/-signal\.cpuprofile$/);
    await profiler.stop();
  });

  it("the grammar round-trips, tolerates the pre-#236 shape, and rejects everything else", () => {
    const at = new Date("2026-09-06T12:34:56.789Z");
    const name = profileFileName(at, "watchdog");
    expect(parseProfileFileName(name)).toEqual({ capturedAt: at.toISOString(), trigger: "watchdog" });

    // Written before the trigger rode in the name: still a profile, trigger unknown.
    expect(parseProfileFileName("cpu-2026-09-06T12-34-56-789Z.cpuprofile")).toEqual({
      capturedAt: "2026-09-06T12:34:56.789Z",
      trigger: "unknown",
    });

    // A stamp that is well-formed but not a real instant parses to a null time.
    expect(parseProfileFileName("cpu-2026-13-40T99-99-99-999Z-signal.cpuprofile")).toEqual({
      capturedAt: null,
      trigger: "signal",
    });

    for (const bad of [
      "",
      "cpu-2026-09-06T12-34-56-789Z-watchdog.cpuprofile.tmp",
      "notes.txt",
      "../cpu-2026-09-06T12-34-56-789Z-watchdog.cpuprofile",
      "cpu-2026-09-06T12-34-56-789Z-perf.cpuprofile",
      "cpu-2026-09-06T12:34:56.789Z-watchdog.cpuprofile",
      "CPU-2026-09-06T12-34-56-789Z-watchdog.cpuprofile",
    ]) {
      expect(parseProfileFileName(bad), bad).toBeNull();
    }
  });
});
