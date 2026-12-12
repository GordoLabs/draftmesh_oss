// ---------------------------------------------------------------------------
// On-demand CPU profiling for a RUNNING daemon (#85, ask 1).
//
// The incident this exists for: a cloud daemon pegged its vCPU for 40+ minutes
// and we could not say which function was doing it. `perf record` was refused
// (`perf_event_paranoid=4`, no passwordless sudo for the `deploy` user), the
// process was started without `--cpu-prof`, and restarting it — the only other
// lever — destroys the very evidence you restarted to collect. So the daemon
// grew its own door.
//
// TWO WAYS IN, and they answer different questions:
//
//   1. SIGUSR2 toggles a profile. First signal starts, second stops and writes.
//      This is the interactive path: `kill -USR2 <pid>` on the box, wait while
//      it misbehaves, signal again, scp the `.cpuprofile` and open it in Chrome
//      DevTools or VS Code. A profile left running is stopped automatically at
//      MAX_PROFILE_MS so a forgotten signal cannot become a second leak.
//
//   2. `capture(ms)` — programmatic, bounded, fire-and-forget. The event-loop
//      watchdog calls it on stall onset (see obs/loop-watchdog.ts), which is
//      the whole point: the NEXT runaway loop profiles ITSELF, unattended, at
//      the moment it starts, and leaves a file behind for whoever arrives an
//      hour later. That is the difference between this incident and the next.
//
// WHY SIGUSR2 AND NOT SIGUSR1: Node reserves SIGUSR1 to start its own inspector
// (`--inspect` at runtime), which opens a debugger port — a thing you do not
// want a signal away on a public droplet. SIGUSR2 is free, and this handler is
// additive: Node installs no default SIGUSR2 behavior.
//
// HONEST LIMIT, and it is the same one the watchdog has: the V8 CPU profiler is
// driven through an inspector session in this process. A loop that never yields
// blocks signal delivery and timer callbacks alike, so neither door opens while
// it is wedged — the profile starts when the loop finally releases. Attribution
// DURING a fully non-yielding stall is an out-of-band problem and needs `perf`
// on the host; that is an ops fix (lower `perf_event_paranoid`, grant the
// deploy user the capability), not something a Node process can grant itself.
// For the far more common starved-but-turning stall, this captures it exactly.
//
// The profile is written under the daemon's state dir, which on the cloud image
// is the MOUNTED VOLUME rather than the ephemeral container layer — a profile
// that disappears on the next deploy would be worth very little.
// ---------------------------------------------------------------------------

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Session } from "node:inspector";
import type { CpuProfileTrigger } from "@draftmesh/contracts";
import { increment } from "@draftmesh/platform/obs/metrics";

/**
 * Hard cap on one profile's duration. The V8 sampling profiler accumulates
 * samples in memory for the whole run, and this daemon has been observed on a
 * 1 vCPU / 2 GB host with no swap — an unbounded profile is a memory risk on
 * exactly the box that needs profiling most. Five minutes is far more than
 * enough to characterize a loop that has been spinning for forty.
 */
const MAX_PROFILE_MS = 5 * 60_000;

/** Where profiles land, under the state dir. */
export const PROFILE_DIRNAME = "profiles";

/** `<stateDir>/profiles` — the one place the profiler writes and the store reads. */
export function defaultCpuProfileDir(stateDir: string): string {
  return join(stateDir, PROFILE_DIRNAME);
}

/**
 * The file-name grammar, in ONE place (issue #236): the profiler writes it,
 * the store (obs/cpu-profile-store.ts) parses it, and the diagnostics door
 * accepts nothing else as a name. `cpu-<stamp>[-<trigger>].cpuprofile`, where
 * the stamp is an ISO instant with `:` and `.` replaced by `-` (filesystem-
 * safe on every platform) and the trigger says what started the capture.
 * The trigger suffix is optional so files written before it existed still
 * list, as `unknown`.
 */
const PROFILE_FILE_RE =
  /^cpu-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(watchdog|signal|stall))?\.cpuprofile$/;

/** The name a profile captured at `at` by `trigger` is written under. */
export function profileFileName(at: Date, trigger: CpuProfileTrigger): string {
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  return `cpu-${stamp}-${trigger}.cpuprofile`;
}

/**
 * Parse a profile file NAME (never a path) back into its parts, or null when
 * it is not one of ours — which is also the answer for anything with a path
 * separator in it, so a route can hand this a raw segment.
 */
export function parseProfileFileName(
  name: string
): { capturedAt: string | null; trigger: CpuProfileTrigger } | null {
  const match = PROFILE_FILE_RE.exec(name);
  if (match === null) return null;
  const stamp = match[1] as string;
  // `2026-09-06T12-34-56-789Z` → `2026-09-06T12:34:56.789Z`: the date part
  // keeps its dashes; the time part's first two become colons and the last
  // becomes the fraction separator.
  const [datePart, timePart] = stamp.split("T") as [string, string];
  const [hh, mm, ss, ms] = timePart.slice(0, -1).split("-") as [string, string, string, string];
  const iso = `${datePart}T${hh}:${mm}:${ss}.${ms}Z`;
  const capturedAt = Number.isNaN(Date.parse(iso)) ? null : iso;
  const trigger = match[2] as "watchdog" | "signal" | "stall" | undefined;
  return { capturedAt, trigger: trigger ?? "unknown" };
}

export interface CpuProfilerOptions {
  /** Daemon state dir; profiles are written to `<stateDir>/profiles`. */
  stateDir: string;
  /** Test seams. */
  now?: () => Date;
  log?: (message: string, detail: Record<string, unknown>) => void;
  /** Session factory seam — tests inject a fake rather than profiling vitest. */
  createSession?: () => InspectorSessionLike;
}

/**
 * The inspector surface actually used. Structural, not `inspector.Session`, so
 * the seam is injectable and so a Node signature change fails here rather than
 * inside `start`.
 */
export interface InspectorSessionLike {
  connect(): void;
  disconnect(): void;
  post(method: string, callback: (err: Error | null, result?: unknown) => void): void;
}

export interface CpuProfiler {
  /** Install the SIGUSR2 handler. Idempotent. */
  start(): void;
  /** Remove the handler and stop (discarding) any profile still running. */
  stop(): Promise<void>;
  /**
   * Profile for `durationMs` (clamped to MAX_PROFILE_MS) and write the result.
   * Resolves with the file path, or null when a profile was already running or
   * the profiler refused — a second caller must never abort the first one's
   * capture. Never rejects: this is called from failure paths. `trigger` is
   * stamped into the file name (issue #236) and defaults to the watchdog,
   * this method's one production caller.
   */
  capture(durationMs: number, trigger?: CpuProfileTrigger): Promise<string | null>;
  /** True while a profile is being collected. */
  running(): boolean;
}

export function createCpuProfiler(opts: CpuProfilerOptions): CpuProfiler {
  const now = opts.now ?? (() => new Date());
  const log =
    opts.log ??
    ((message: string, detail: Record<string, unknown>): void => {
      console.error(message, detail);
    });
  const createSession = opts.createSession ?? ((): InspectorSessionLike => new Session());

  let session: InspectorSessionLike | null = null;
  /** What started the profile in flight — written into its file name. */
  let activeTrigger: CpuProfileTrigger = "unknown";
  /**
   * Set SYNCHRONOUSLY for the window between "a caller asked" and "the session
   * is live". `begin` awaits two inspector round-trips, so without this a
   * second caller arriving in that window — a SIGUSR2 during the watchdog's
   * automatic capture, say — sails past the `session !== null` check, opens its
   * own session and overwrites the handle, orphaning the first profile.
   */
  let opening = false;
  let autoStop: ReturnType<typeof setTimeout> | null = null;
  let installed = false;
  /** Latched by `stop()`; nothing may open a session after it. */
  let closed = false;
  /** The in-flight `begin()`, so `stop()` can wait it out rather than race it. */
  let opener: Promise<boolean> | null = null;

  function post(target: InspectorSessionLike, method: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      target.post(method, (err, result) => {
        if (err) reject(err);
        else resolve(result);
      });
    });
  }

  function begin(trigger: CpuProfileTrigger): Promise<boolean> {
    if (session !== null || opening) return Promise.resolve(false);
    opening = true;
    activeTrigger = trigger;
    opener = openSession().finally(() => {
      opener = null;
    });
    return opener;
  }

  async function openSession(): Promise<boolean> {
    const opened = createSession();
    try {
      opened.connect();
      await post(opened, "Profiler.enable");
      await post(opened, "Profiler.start");
    } catch (err) {
      try {
        opened.disconnect();
      } catch {
        /* a session that never connected has nothing to release */
      }
      increment("obs.cpu_profile_failed", { phase: "start" });
      log("[obs] cpu profile could not start", { err: describe(err) });
      return false;
    } finally {
      opening = false;
    }
    if (closed) {
      // `stop()` landed while the inspector was still handshaking. Release the
      // session rather than publishing it — a profiler that reopens itself
      // after shutdown is exactly the kind of leak this module must not add.
      try {
        opened.disconnect();
      } catch {
        /* already gone */
      }
      return false;
    }
    session = opened;
    increment("obs.cpu_profile_started");
    return true;
  }

  /** Stop and write. `discard` skips the file (shutdown path). */
  async function end(discard: boolean): Promise<string | null> {
    const live = session;
    if (live === null) return null;
    session = null;
    if (autoStop !== null) {
      clearTimeout(autoStop);
      autoStop = null;
    }

    let profile: unknown;
    try {
      const result = (await post(live, "Profiler.stop")) as { profile?: unknown };
      profile = result?.profile;
    } catch (err) {
      increment("obs.cpu_profile_failed", { phase: "stop" });
      log("[obs] cpu profile could not stop", { err: describe(err) });
      profile = undefined;
    } finally {
      try {
        live.disconnect();
      } catch {
        /* already gone */
      }
    }

    if (discard || profile === undefined) return null;

    // `.cpuprofile` is the extension Chrome DevTools and VS Code both open by
    // double-click, and the timestamp is in the NAME so a box that has stalled
    // twice does not overwrite the first answer with the second.
    const dir = defaultCpuProfileDir(opts.stateDir);
    const path = join(dir, profileFileName(now(), activeTrigger));
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(path, JSON.stringify(profile), "utf8");
    } catch (err) {
      increment("obs.cpu_profile_failed", { phase: "write" });
      log("[obs] cpu profile could not be written", { path, err: describe(err) });
      return null;
    }
    increment("obs.cpu_profile_written");
    log("[obs] cpu profile written", { path });
    return path;
  }

  function armAutoStop(ms: number): void {
    if (autoStop !== null) clearTimeout(autoStop);
    autoStop = setTimeout(() => {
      autoStop = null;
      void end(false);
    }, Math.min(Math.max(ms, 0), MAX_PROFILE_MS));
    // A pending profile must never hold a shutting-down daemon open.
    autoStop.unref?.();
  }

  const onSignal = (): void => {
    if (session !== null) {
      void end(false);
      return;
    }
    void begin("signal").then((ok) => {
      if (!ok) return;
      log("[obs] cpu profile started by SIGUSR2", { max_ms: MAX_PROFILE_MS });
      // Even the interactive path is bounded: a signal sent and forgotten must
      // not leave the profiler accumulating samples for the process's life.
      armAutoStop(MAX_PROFILE_MS);
    });
  };

  return {
    start(): void {
      if (installed) return;
      installed = true;
      process.on("SIGUSR2", onSignal);
    },

    async stop(): Promise<void> {
      closed = true;
      // Wait out a handshake in progress, so `stop()` means stopped rather
      // than "stopped, unless a session lands a microtask later".
      await opener?.catch(() => false);
      if (installed) {
        installed = false;
        process.off("SIGUSR2", onSignal);
      }
      // Discard: a shutdown is not a diagnosis, and writing a partial profile
      // during teardown would race the state dir going away underneath it.
      await end(true);
    },

    async capture(durationMs: number, trigger: CpuProfileTrigger = "watchdog"): Promise<string | null> {
      if (session !== null) return null;
      if (!(await begin(trigger))) return null;
      const ms = Math.min(Math.max(durationMs, 0), MAX_PROFILE_MS);
      log("[obs] cpu profile started automatically", { duration_ms: ms, trigger });
      return new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
          void end(false).then(resolve);
        }, ms);
        timer.unref?.();
      });
    },

    running(): boolean {
      return session !== null || opening;
    },
  };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
