// ---------------------------------------------------------------------------
// The event-loop STALL RECORDER (issue #952): a CPU-profile flight recorder.
//
// Why the watchdog is not enough. obs/loop-watchdog.ts speaks after TWO
// consecutive 5-second checks over 1 s and then STARTS a profile — right for
// the 40-minute runaway it was built for (#85), and blind to the stall #952 is
// about: one 0.5–2 s block on the dev cloud host, arriving with ordinary user
// traffic (a workspace open, an approval, an MCP call), over before anyone or
// anything could start looking. A profile started after the stall shows the
// recovery, never the cause; and with every trace a single server span and no
// continuous profiling, nothing on the host could name the synchronous work.
//
// So this keeps a sampling profile ALREADY RUNNING, and rotates it (discarding
// the old one) every `rotateMs` so memory stays bounded. A tick every `tickMs`
// measures its own lateness; when one arrives `stallMs` or more late, the loop
// was blocked for that long, and the profile in flight holds the samples taken
// DURING the block. The recorder ends it, cuts the stall's window out of it,
// and logs ONE line naming the frames that ran — plus how much of the window
// the profiler actually sampled, the process CPU it burned, and the container's
// CFS throttling across it. Those three tell the three causes apart:
//
//   our JavaScript   sampled ≈ window, CPU ≈ window, named JS frames
//   garbage collector sampled ≈ window, the time lands on "(garbage collector)"
//   CPU starvation    sampled << window (the profiler's own thread starved too),
//                     CPU << window, and one of three things took the CPU:
//                       the container's own quota  cgroup throttled-time jumps
//                       another process on the VM  host busy >> our cpu
//                       the hypervisor             steal ≈ window × vCPUs
//                                                  (a shared vCPU's noisy
//                                                  neighbour)
//   host busy and steal are SUMS over the VM's vCPUs (the line says how many):
//   on 2 vCPUs, one fully stolen CPU reads steal ≈ window, and another
//   process saturating the other CPU cannot by itself have stalled our thread.
//
// Host busy and steal come from /proc/stat, which a container does NOT get a
// private copy of: inside the app container it is the VM's view, which is
// exactly the view that tells the last two apart. On dev (1 shared vCPU) the
// first stalls this recorder caught were steal-shaped: idle frames, ~0 CPU,
// no throttling, nothing else runnable on the VM.
//
// Rotation and stall detection share ONE timer on purpose. With two, the
// rotation timer and the tick both fire late after a block, in either order,
// and a rotation that ran first would discard the very profile holding the
// stall.
//
// THE PROFILER MUST NEVER FULLY STOP. When a session's last running profile
// ends, V8 disposes its CpuProfiler, and the next start builds a new one and
// re-logs every code object in the heap — measured at 0.15–0.5 s of blocked
// loop on a realistic heap, i.e. the recorder itself would cause the stall it
// hunts. So profiles OVERLAP: each rotation starts the next profile before it
// ends the current one (`console.profile` titles, which share the session's
// one CpuProfiler — sub-millisecond), and the ended profile arrives as a
// `Profiler.consoleProfileFinished` notification. Only the first start, at
// boot before the host listens, pays the code-logging cost.
//
// The full profile (≤ one rotation period) is also written under
// `<stateDir>/profiles` as `cpu-<stamp>-stall.cpuprofile`, rate-limited and
// pruned to the newest few, for a DevTools look on the box when one line is not
// enough. Off unless the composition asks for it (`stallRecorder: true` on
// `composeHost`).
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Session } from "node:inspector";
import { increment, record } from "@draftmesh/platform/obs/metrics";
import { defaultCpuProfileDir, parseProfileFileName, profileFileName } from "./cpu-profile.js";

/** Lateness that counts as a stall. Steady-state loop max on dev is 20–70 ms. */
const DEFAULT_STALL_MS = 300;
/**
 * How often the tick runs; also the resolution of a stall's window. 100 ms is
 * a third of the threshold, and the tick is ~a quarter of the recorder's idle
 * cost at 50 ms (measured, see DEFAULT_SAMPLING_INTERVAL_US).
 */
const DEFAULT_TICK_MS = 100;
/** Profile lifetime before it is discarded and restarted (bounds sample memory). */
const DEFAULT_ROTATE_MS = 30_000;
/** A sample stands for at most this many sampling intervals (see summarizeStallWindow). */
const MAX_SAMPLE_INTERVALS = 3;
/** How long a capture waits for the ended profile to arrive. */
const FINISH_TIMEOUT_MS = 5_000;
/**
 * V8 sampling interval — the recorder's main running cost, paid all the time
 * to explain a rare stall. Measured idle cost (fast laptop core; a shared
 * cloud vCPU pays ~2–3× this): 2 ms ≈ 2.5%, 10 ms ≈ 1.4%, 100 ms ≈ 0.55%.
 * At 2 ms the dev droplet's busy CPU went from ~2.3% to ~8%. 10 ms still puts
 * ≥30 samples inside the shortest stall reported (DEFAULT_STALL_MS), which is
 * plenty to name the frames that dominate it.
 */
const DEFAULT_SAMPLING_INTERVAL_US = 10_000;
/** At most one profile FILE per this long — the log line is never rate-limited. */
const DEFAULT_MIN_FILE_INTERVAL_MS = 10 * 60_000;
/** Newest stall profiles kept on disk; older ones are deleted. */
const DEFAULT_MAX_FILES = 10;
/** Frames listed in the line. */
const TOP_SELF = 8;
const TOP_STACKS = 3;
const STACK_DEPTH = 8;

/** The V8 `Profiler.Profile` fields this module reads. */
export interface V8CpuProfile {
  nodes: Array<{
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number; columnNumber?: number };
    children?: number[];
  }>;
  /** Microseconds, V8's monotonic clock (NOT process.hrtime's — see `captureStall`). */
  startTime: number;
  endTime: number;
  samples?: number[];
  timeDeltas?: number[];
}

export interface StallSummary {
  /** Window length, ms. */
  windowMs: number;
  /** How much of the window the profile's samples cover, ms. */
  sampledMs: number;
  gcMs: number;
  programMs: number;
  idleMs: number;
  /** Leaf frames by self time, heaviest first. */
  topSelf: Array<{ frame: string; ms: number }>;
  /** Whole stacks (leaf first), heaviest first. */
  topStacks: Array<{ stack: string; ms: number }>;
}

const SPECIAL = new Set(["(garbage collector)", "(program)", "(idle)", "(root)"]);

function frameLabel(callFrame: V8CpuProfile["nodes"][number]["callFrame"]): string {
  const name = callFrame.functionName === "" ? "(anonymous)" : callFrame.functionName;
  if (SPECIAL.has(name) || callFrame.url === "") return name;
  // lineNumber is 0-based in the protocol; editors and stack traces are 1-based.
  return `${name} (${basename(callFrame.url)}:${callFrame.lineNumber + 1})`;
}

function round(ms: number): number {
  return Math.round(ms);
}

/**
 * Attribute the profile's samples that fall in `[fromUs, toUs]` (profile
 * clock). Sample i stands for the interval from its timestamp to the next
 * sample's (the last one to `endTime`), at most `maxSampleUs`, clipped to the
 * window — so a window
 * the profiler sampled densely sums to ~its length, and one it could not
 * sample (a starved profiler thread) sums to much less. Pure.
 */
export function summarizeStallWindow(
  profile: V8CpuProfile,
  fromUs: number,
  toUs: number,
  /**
   * The longest a single sample may stand for. A gap longer than this (the
   * profiler's own thread starved, as under CFS throttling) is UNSAMPLED time,
   * not time spent in whatever frame happened to be sampled before it — which
   * is what keeps "sampled << window" a real starvation signal.
   */
  maxSampleUs: number = Number.POSITIVE_INFINITY
): StallSummary {
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);

  const times: number[] = [];
  let t = profile.startTime;
  for (let i = 0; i < samples.length; i++) {
    t += deltas[i] ?? 0;
    times.push(t);
  }

  const selfMs = new Map<string, number>();
  const stackMs = new Map<string, number>();
  let sampledUs = 0;
  let gcUs = 0;
  let programUs = 0;
  let idleUs = 0;
  for (let i = 0; i < samples.length; i++) {
    const start = times[i]!;
    const end = Math.min(i + 1 < times.length ? times[i + 1]! : profile.endTime, start + maxSampleUs);
    const us = Math.min(end, toUs) - Math.max(start, fromUs);
    if (us <= 0) continue;
    const node = byId.get(samples[i]!);
    if (node === undefined) continue;
    sampledUs += us;
    const leaf = frameLabel(node.callFrame);
    if (leaf === "(garbage collector)") gcUs += us;
    else if (leaf === "(program)") programUs += us;
    else if (leaf === "(idle)") idleUs += us;
    selfMs.set(leaf, (selfMs.get(leaf) ?? 0) + us / 1000);

    const frames: string[] = [];
    let cursor: number | undefined = node.id;
    while (cursor !== undefined && frames.length < STACK_DEPTH) {
      const n = byId.get(cursor);
      if (n === undefined) break;
      const label = frameLabel(n.callFrame);
      if (label !== "(root)") frames.push(label);
      cursor = parent.get(cursor);
    }
    const stack = frames.join(" < ");
    stackMs.set(stack, (stackMs.get(stack) ?? 0) + us / 1000);
  }

  const top = (m: Map<string, number>, n: number): Array<[string, number]> =>
    [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    windowMs: round(Math.max(0, toUs - fromUs) / 1000),
    sampledMs: round(sampledUs / 1000),
    gcMs: round(gcUs / 1000),
    programMs: round(programUs / 1000),
    idleMs: round(idleUs / 1000),
    topSelf: top(selfMs, TOP_SELF).map(([frame, ms]) => ({ frame, ms: round(ms) })),
    topStacks: top(stackMs, TOP_STACKS).map(([stack, ms]) => ({ stack, ms: round(ms) })),
  };
}

/**
 * Kernel clock ticks per second for /proc/stat. USER_HZ is fixed at 100 by
 * the Linux ABI on every architecture Node ships for (it is NOT the kernel's
 * HZ); Node exposes no sysconf to read it.
 */
const PROC_STAT_TICKS_PER_SECOND = 100;

/**
 * The aggregate `cpu` line of /proc/stat as milliseconds, plus the vCPU
 * count from the per-CPU lines: `busy` (every
 * non-idle, non-iowait, non-steal state — user, nice, system, irq, softirq)
 * and `steal`. Null when the line is absent or short (a kernel too old to
 * report steal, or not Linux). guest/guest_nice are already inside user/nice
 * and are not added again.
 */
export function parseProcStatCpu(text: string): { busyMs: number; stealMs: number; cpus: number } | null {
  const lines = text.split("\n");
  const line = lines.find((l) => l.startsWith("cpu "));
  if (line === undefined) return null;
  // The aggregate line SUMS every vCPU; the per-CPU lines say how many.
  const cpus = Math.max(1, lines.filter((l) => /^cpu\d+ /.test(l)).length);
  const f = line.trim().split(/\s+/).slice(1).map(Number);
  if (f.length < 8 || f.slice(0, 8).some((n) => !Number.isFinite(n))) return null;
  const [user, nice, system, , , irq, softirq, steal] = f as [number, number, number, number, number, number, number, number];
  const toMs = (ticks: number): number => (ticks * 1000) / PROC_STAT_TICKS_PER_SECOND;
  return { busyMs: toMs(user + nice + system + irq + softirq), stealMs: toMs(steal), cpus };
}

/** cgroup v2 `cpu.stat` throttling counters, or null when absent/unparseable. */
export function parseCgroupCpuStat(text: string): { nrThrottled: number; throttledUsec: number } | null {
  let nrThrottled: number | null = null;
  let throttledUsec: number | null = null;
  for (const line of text.split("\n")) {
    const [key, value] = line.trim().split(/\s+/);
    const n = Number(value);
    if (!Number.isFinite(n)) continue;
    if (key === "nr_throttled") nrThrottled = n;
    else if (key === "throttled_usec") throttledUsec = n;
  }
  return nrThrottled === null || throttledUsec === null ? null : { nrThrottled, throttledUsec };
}

export interface StallLineInput {
  stallMs: number;
  summary: StallSummary;
  /** Process CPU (user+system, all threads) across the window, ms; null when unknown. */
  cpuMs: number | null;
  /** cgroup throttling delta since the previous reading; null off Linux/cgroup v2. */
  throttle: { periods: number; ms: number } | null;
  /**
   * The VM across the window, from /proc/stat: CPU used by anything on it
   * (this process included) and CPU the hypervisor withheld, SUMMED over
   * `cpus` vCPUs — so a fully stolen window reads `cpus × window`. Null off
   * Linux. 10 ms resolution (USER_HZ).
   */
  host: { busyMs: number; stealMs: number; cpus: number } | null;
  /** The written profile file name, or null. */
  file: string | null;
}

/** The one log line. Pure. */
export function formatStallLine(input: StallLineInput): string {
  const s = input.summary;
  const self = s.topSelf.map((f) => `${f.frame} ${f.ms}ms`).join("; ");
  const stacks = s.topStacks.map((f) => `${f.ms}ms ${f.stack}`).join(" || ");
  const cpu = input.cpuMs === null ? "cpu n/a" : `cpu ${round(input.cpuMs)}ms`;
  const throttle =
    input.throttle === null ? "throttle n/a" : `throttled +${input.throttle.periods} periods/+${round(input.throttle.ms)}ms`;
  const host =
    input.host === null
      ? "host n/a"
      : `host busy +${round(input.host.busyMs)}ms, steal +${round(input.host.stealMs)}ms over ${input.host.cpus} vCPU`;
  return (
    `[obs] loop stall ${round(input.stallMs)}ms: sampled ${s.sampledMs}/${s.windowMs}ms, ${cpu}, ${throttle}, ${host}, ` +
    `gc ${s.gcMs}ms, program ${s.programMs}ms, idle ${s.idleMs}ms | self: ${self === "" ? "none" : self} | ` +
    `stacks: ${stacks === "" ? "none" : stacks} | profile: ${input.file ?? "none"}`
  );
}

export interface StallRecorderOptions {
  /** Daemon state dir; profile files go to `<stateDir>/profiles`. */
  stateDir: string;
  stallMs?: number;
  tickMs?: number;
  rotateMs?: number;
  samplingIntervalUs?: number;
  minFileIntervalMs?: number;
  maxFiles?: number;
  /** Test seams. */
  createSession?: () => RecorderSession;
  /** Start / end a titled profile on every enabled session (default: console.profile / console.profileEnd). */
  consoleProfile?: (title: string) => void;
  consoleProfileEnd?: (title: string) => void;
  /** Monotonic microseconds (process.hrtime's clock). */
  nowUs?: () => number;
  now?: () => Date;
  log?: (line: string) => void;
  cpuUsageUs?: () => number;
  /** cgroup v2 cpu.stat text, or null when there is none. Synchronous: see `readThrottleNow`. */
  readCgroupCpuStat?: () => string | null;
  /** /proc/stat text, or null when there is none. Synchronous, for the same reason. */
  readProcStat?: () => string | null;
  /** Interval seam — returns its own canceller. Defaults to an unref'd setInterval. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

/** The inspector surface this module uses. Structural so tests can fake it. */
export interface RecorderSession {
  connect(): void;
  disconnect(): void;
  post(method: string, params: object, callback: (err: Error | null, result?: unknown) => void): void;
  on(event: "Profiler.consoleProfileFinished", listener: (message: { params: { title?: string; profile: V8CpuProfile } }) => void): void;
}

export interface StallRecorder {
  /** Start the rolling profile and the tick. Never rejects. */
  start(): Promise<void>;
  /** Stop the tick and discard the profile. Never rejects. */
  stop(): Promise<void>;
}

const CGROUP_CPU_STAT = "/sys/fs/cgroup/cpu.stat";
const PROC_STAT = "/proc/stat";

interface ThrottleReading {
  nrThrottled: number;
  throttledUsec: number;
}

export function createStallRecorder(opts: StallRecorderOptions): StallRecorder {
  const stallMs = opts.stallMs ?? DEFAULT_STALL_MS;
  const tickMs = opts.tickMs ?? DEFAULT_TICK_MS;
  const rotateMs = opts.rotateMs ?? DEFAULT_ROTATE_MS;
  const samplingIntervalUs = opts.samplingIntervalUs ?? DEFAULT_SAMPLING_INTERVAL_US;
  const minFileIntervalMs = opts.minFileIntervalMs ?? DEFAULT_MIN_FILE_INTERVAL_MS;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const nowUs = opts.nowUs ?? ((): number => Number(process.hrtime.bigint() / 1000n));
  const now = opts.now ?? ((): Date => new Date());
  const log = opts.log ?? ((line: string): void => console.error(line));
  const consoleProfile = opts.consoleProfile ?? ((title: string): void => console.profile(title));
  const consoleProfileEnd = opts.consoleProfileEnd ?? ((title: string): void => console.profileEnd(title));
  const cpuUsageUs =
    opts.cpuUsageUs ??
    ((): number => {
      const u = process.cpuUsage();
      return u.user + u.system;
    });
  const readCgroupCpuStat =
    opts.readCgroupCpuStat ??
    ((): string | null => {
      try {
        return readFileSync(CGROUP_CPU_STAT, "utf8");
      } catch {
        return null;
      }
    });
  const readProcStat =
    opts.readProcStat ??
    ((): string | null => {
      try {
        return readFileSync(PROC_STAT, "utf8");
      } catch {
        return null;
      }
    });
  const schedule =
    opts.schedule ??
    ((fn: () => void, ms: number): (() => void) => {
      const timer = setInterval(fn, ms);
      timer.unref?.();
      return () => clearInterval(timer);
    });
  const createSession = opts.createSession ?? ((): RecorderSession => new Session() as unknown as RecorderSession);
  const profileDir = defaultCpuProfileDir(opts.stateDir);

  let session: RecorderSession | null = null;
  let cancelTick: (() => void) | null = null;
  let stopped = false;
  /** The title of the profile in flight; null when none is. */
  let current: string | null = null;
  let generation = 0;
  let profileStartedUs = 0;
  let lastTickUs = 0;
  let lastTickCpuUs = 0;
  /** Throttle counters as of the last tick; null when there is no cgroup cpu.stat. */
  let lastThrottle: ThrottleReading | null = null;
  /** Latched once cpu.stat is found absent, so a host without one stops looking. */
  let cgroupAbsent = false;
  /** VM CPU counters as of the last tick; null when there is no /proc/stat. */
  let lastHost: { busyMs: number; stealMs: number; cpus: number } | null = null;
  let procStatAbsent = false;
  let lastFileAtMs = Number.NEGATIVE_INFINITY;
  /** Captures waiting for their ended profile, by title. */
  const waiting = new Map<string, (profile: V8CpuProfile) => void>();

  function post(target: RecorderSession, method: string, params: object = {}): Promise<unknown> {
    return new Promise((resolve, reject) => {
      target.post(method, params, (err, result) => {
        if (err) reject(err);
        else resolve(result);
      });
    });
  }

  /**
   * Read the throttle counters NOW. Synchronous on purpose: cpu.stat is a
   * kernel pseudo-file (microseconds, no disk), and an async read's completion
   * could land after a block and contaminate the baseline it is meant to be.
   */
  function readThrottleNow(): ThrottleReading | null {
    if (cgroupAbsent) return null;
    const text = readCgroupCpuStat();
    const parsed = text === null ? null : parseCgroupCpuStat(text);
    if (parsed === null) cgroupAbsent = true;
    return parsed;
  }

  /** /proc/stat NOW; latched off like cpu.stat when there is none (macOS). */
  function readHostNow(): { busyMs: number; stealMs: number; cpus: number } | null {
    if (procStatAbsent) return null;
    const text = readProcStat();
    const parsed = text === null ? null : parseProcStatCpu(text);
    if (parsed === null) procStatAbsent = true;
    return parsed;
  }

  /**
   * End the profile in flight and start the next one — next FIRST, so the
   * session never has zero profiles running (see the header). Synchronous.
   * Returns the ended title, or null when nothing was running.
   */
  function swap(): string | null {
    const ended = current;
    const next = `dm-stall-${++generation}`;
    consoleProfile(next);
    current = next;
    profileStartedUs = nowUs();
    if (ended !== null) consoleProfileEnd(ended);
    return ended;
  }

  function awaitFinished(title: string): Promise<V8CpuProfile | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(title);
        resolve(null);
      }, FINISH_TIMEOUT_MS);
      timer.unref?.();
      waiting.set(title, (profile) => {
        clearTimeout(timer);
        waiting.delete(title);
        resolve(profile);
      });
    });
  }

  /**
   * The late tick's work. The swap and every reading happen synchronously, at
   * the tick, so nothing that runs while the ended profile is delivered or the
   * file written can move the window. V8's profile timestamps run on a clock
   * with an unrelated origin (seconds apart from hrtime on macOS), so the two
   * are aligned at the one instant both sides know: the profile's end, which
   * falls inside the synchronous `console.profileEnd` call.
   */
  function captureStall(
    fromUs: number,
    toUs: number,
    readings: Pick<StallLineInput, "cpuMs" | "throttle" | "host">
  ): void {
    const title = current;
    if (title === null) return;
    const finished = awaitFinished(title);
    const endBeforeUs = nowUs();
    swap();
    const endAfterUs = nowUs();
    void finished
      .then(async (profile) => {
        if (profile === null) {
          increment("obs.stall_recorder_failed", { phase: "finish" });
          log(formatStallLine({ stallMs: (toUs - fromUs) / 1000, summary: emptySummary(toUs - fromUs), ...readings, file: null }));
          return;
        }
        const offset = profile.endTime - (endBeforeUs + endAfterUs) / 2;
        const summary = summarizeStallWindow(
          profile,
          fromUs + offset,
          toUs + offset,
          samplingIntervalUs * MAX_SAMPLE_INTERVALS
        );
        const file = await maybeWrite(profile);
        increment("obs.loop_stall_profiled");
        log(formatStallLine({ stallMs: (toUs - fromUs) / 1000, summary, ...readings, file }));
      })
      .catch(() => increment("obs.stall_recorder_failed", { phase: "capture" }));
  }

  async function maybeWrite(profile: V8CpuProfile): Promise<string | null> {
    const at = now();
    if (at.getTime() - lastFileAtMs < minFileIntervalMs) return null;
    lastFileAtMs = at.getTime();
    const name = profileFileName(at, "stall");
    try {
      await mkdir(profileDir, { recursive: true });
      await writeFile(join(profileDir, name), JSON.stringify(profile), "utf8");
      await prune();
      return name;
    } catch {
      increment("obs.stall_recorder_failed", { phase: "write" });
      return null;
    }
  }

  /** Keep the newest `maxFiles` stall profiles; other triggers' files are not ours to delete. */
  async function prune(): Promise<void> {
    const names = (await readdir(profileDir))
      .filter((name) => parseProfileFileName(name)?.trigger === "stall")
      .sort();
    for (const name of names.slice(0, Math.max(0, names.length - maxFiles))) {
      await rm(join(profileDir, name), { force: true });
    }
  }

  function tick(): void {
    if (stopped || current === null) return;
    const at = nowUs();
    const cpuAt = cpuUsageUs();
    const throttleAt = readThrottleNow();
    const hostAt = readHostNow();
    const lateMs = (at - lastTickUs) / 1000 - tickMs;
    const fromUs = lastTickUs;
    const cpuMs = (cpuAt - lastTickCpuUs) / 1000;
    const throttle =
      throttleAt === null || lastThrottle === null
        ? null
        : {
            periods: throttleAt.nrThrottled - lastThrottle.nrThrottled,
            ms: (throttleAt.throttledUsec - lastThrottle.throttledUsec) / 1000,
          };
    try {
      if (lateMs >= stallMs) {
        record("obs.loop_stall_ms", lateMs);
        const host =
          hostAt === null || lastHost === null
            ? null
            : {
                busyMs: hostAt.busyMs - lastHost.busyMs,
                stealMs: hostAt.stealMs - lastHost.stealMs,
                cpus: hostAt.cpus,
              };
        captureStall(fromUs, at, { cpuMs, throttle, host });
      } else if ((at - profileStartedUs) / 1000 >= rotateMs) {
        swap();
      }
    } catch {
      increment("obs.stall_recorder_failed", { phase: "tick" });
    }
    // The baseline for the NEXT tick is taken after this tick's own work, so a
    // slow swap or log can never be measured as loop lateness.
    lastTickUs = nowUs();
    lastTickCpuUs = cpuUsageUs();
    lastThrottle = readThrottleNow();
    lastHost = readHostNow();
  }

  return {
    async start(): Promise<void> {
      if (session !== null || stopped) return;
      const opened = createSession();
      try {
        opened.connect();
        opened.on("Profiler.consoleProfileFinished", (message) => {
          const title = message.params.title;
          if (title === undefined) return;
          waiting.get(title)?.(message.params.profile);
        });
        await post(opened, "Profiler.enable");
        await post(opened, "Profiler.setSamplingInterval", { interval: samplingIntervalUs });
        if (stopped) throw new Error("stopped during start");
        session = opened;
        // The one expensive start (code-object logging), before the host listens.
        swap();
      } catch {
        // A stop() mid-handshake is not a failure.
        if (!stopped) increment("obs.stall_recorder_failed", { phase: "start" });
        session = null;
        current = null;
        try {
          opened.disconnect();
        } catch {
          /* never connected */
        }
        return;
      }
      lastTickUs = nowUs();
      lastTickCpuUs = cpuUsageUs();
      lastThrottle = readThrottleNow();
      lastHost = readHostNow();
      cancelTick = schedule(tick, tickMs);
    },

    async stop(): Promise<void> {
      stopped = true;
      cancelTick?.();
      cancelTick = null;
      const live = session;
      session = null;
      const ended = current;
      current = null;
      try {
        if (ended !== null) consoleProfileEnd(ended);
      } catch {
        /* discarding anyway */
      }
      try {
        live?.disconnect();
      } catch {
        /* already gone */
      }
    },
  };
}

function emptySummary(windowUs: number): StallSummary {
  return {
    windowMs: round(Math.max(0, windowUs) / 1000),
    sampledMs: 0,
    gcMs: 0,
    programMs: 0,
    idleMs: 0,
    topSelf: [],
    topStacks: [],
  };
}
