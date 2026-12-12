// ---------------------------------------------------------------------------
// The anchored-block parse worker's owner (#1642, #952).
//
// `blockTable` is a whole-document mdast parse: 0.3 s for a 120 KB document on
// a laptop core, 1 s and more on dev's shared vCPU, and synchronous wherever
// it runs. The read and write paths are async, so they ask this pool for the
// table before the synchronous `buildReadResult` / `computeAddMarker` runs
// (`warmAnchoredBlocks`); the parse then happens on a worker thread and the
// loop keeps serving. The same worker answers marker placement's text-free
// outline of a document (placement-outline.ts), the other whole-document
// parse every marker add used to run on the loop. Every failure here answers
// `null`, and the caller's synchronous path parses exactly as it always did: a
// read is never failed, only slowed back to the old behaviour, and each such
// fallback is counted.
//
// Lifecycle:
//   - ONE worker per process, started lazily by the first request — never one
//     per request (two replicas share one vCPU on dev). Every admitted job is
//     posted to it at once, so it parses them back to back even while this
//     thread is too busy to answer; it is ref'd only while it has work, and
//     stopped when idle: half a second after a parse that left its heap over
//     `recycleHeapMb`, `idleMs` otherwise, so a run of parses reuses one warm
//     isolate while a large parse's heap is not kept long beside the main
//     thread's own work.
//   - A request is admitted only if the parses ahead of it plus its own are
//     expected (`msPerMb`, learned from the worker's own clock) to finish
//     inside the caller's budget (`budgetMs`: 1 s plus 10 ms per KiB), and at
//     most `maxQueued` wait at once. Otherwise it falls back at once — on the
//     next turn of the loop, one such caller per turn (`fallBack`) — instead of
//     waiting to time out.
//   - When a caller's budget runs out: a job the worker has not started is
//     cancelled where it waits (a flag the worker checks, in memory shared
//     with it) and the caller answered at once; a job it is parsing gets the
//     worker TERMINATED and the caller answered only once the thread has
//     exited — the caller is about to parse that same text synchronously, and
//     the two parses must never hold memory at the same time. Jobs queued
//     behind it move to a fresh worker.
//   - A worker that dies (crash, OOM) fails the job it was on into the
//     fallback and hands the rest to a fresh worker; one whose answer cannot
//     be deserialized here (`messageerror`) fails all of its jobs. One that
//     never came up (the file missing from an image) or keeps dying backs off
//     for `startBackoffMs`, so a broken image costs a counter, not a spawn per
//     read.
//   - `stopBlockTableWorker()` terminates it on host shutdown. Restartable:
//     every start takes the next generation, and a retired worker's late
//     events are ignored, never by a one-way "stopped" latch.
//
// Memory: a parse's heap follows the nodes it builds, so only a text whose
// `estimateParseHeapMb` is at most MAX_WORKER_PARSE_MB (and that is at most
// MAX_OFF_THREAD_CHARS long) is sent; anything denser parses synchronously, as
// it did before. The worker therefore only ever holds a parse the main thread
// would otherwise have held itself, plus its isolate, and no heap is reserved
// for it. The stripped text is posted once (one string copy), and both answers
// are flat Int32Arrays transferred back, with no text in them. Requests for
// the same text (its sha256) share one parse. The worker keeps no text after a
// parse (block-table-worker.mjs).
//
// The file is resolved as `new URL("./block-table-worker.mjs",
// import.meta.url)`: beside this module in source, and beside the host bundle
// in a bundled host (BLOCK_TABLE_WORKER in apps/daemon/bundle-options.mjs; the
// same rule as the PDF fonts).
// ---------------------------------------------------------------------------

import { Worker } from "node:worker_threads";
import { increment } from "@draftmesh/platform/obs/metrics";

/** The worker's file name, beside this module and beside the cloud bundle. */
export const BLOCK_TABLE_WORKER_FILE = "block-table-worker.mjs";

/**
 * The largest text the worker parses: the anchored-block ceiling,
 * MAX_MEASURED_CHARS. A larger document is parsed synchronously, exactly as
 * before this unit.
 */
export const MAX_OFF_THREAD_CHARS = 128 * 1024;

/**
 * A parse's peak heap follows the NODES it builds, not characters. Measured
 * minimum old generation (worker heap, both parses) for 32 KB of each shape:
 * one-letter paragraphs 95 MB, `- a` lines 107 MB, `1. a` lines 91 MB, nested
 * one-word lists 83 MB, `> - a` lines 83 MB, 60-cell table rows 87 MB,
 * four-cell rows 79 MB, headings 55 MB, `[a](b)` links 51 MB — against 35 MB
 * for 32 KB of ordinary structured prose and 79 MB for 128 KB of it. So what
 * is sent is gated on `estimateParseHeapMb`, which over-estimated all 25
 * measurements (19 shapes), and only a text whose estimate is at most
 * MAX_WORKER_PARSE_MB goes to the worker: ordinary documents up to
 * MAX_OFF_THREAD_CHARS pass (128 KB of the structured shape estimates 145),
 * and anything denser parses synchronously, exactly as before this unit.
 */
export const MAX_WORKER_PARSE_MB = 160;

/**
 * The worker's V8 limits: room for a MAX_WORKER_PARSE_MB parse. Node lets a
 * process-wide `--max-old-space-size` (dev's NODE_OPTIONS) override
 * `maxOldGenerationSizeMb`, so where one is set the estimate gate above is
 * what bounds the worker. Since the worker only ever holds a parse the main
 * thread would otherwise have held itself, no heap is reserved for it
 * (infra/compose/app-resources.sh is unchanged by this unit).
 */
export const BLOCK_TABLE_WORKER_OLD_GENERATION_MB = 192;
export const BLOCK_TABLE_WORKER_YOUNG_GENERATION_MB = 8;

/** `estimateParseHeapMb`'s weights, KB of heap; fitted to the measurements above. */
const KB_PER_CHAR = 0.55;
const KB_PER_LINE = 8.5;
const KB_PER_LIST_OR_QUOTE_MARK = 5.5;
const KB_PER_PIPE = 4.5;
const KB_PER_INLINE_MARK = 4;
/** A blank line is no node, but a long run of them still costs the tokenizer (round-3 review). */
const KB_PER_BLANK_LINE = 1.5;
const ESTIMATE_MARGIN = 1.2;
const BASE_PARSE_MB = 10;

/**
 * An upper estimate of the heap a parse of `text` needs, in MB, from one
 * linear scan with no parse. Each non-blank line costs the larger of its
 * characters (long prose lines) and its structure — the line itself, EVERY
 * list and quote marker at its start (`- - > 1. a` is four containers), table
 * pipes and inline punctuation (short, node-dense lines); each blank line a
 * little — summed, with a margin.
 */
export function estimateParseHeapMb(text: string): number {
  let totalKb = 0;
  let len = 0;
  let marks = 0;
  let pipes = 0;
  let inline = 0;
  let lineStart = true;
  let blank = true;
  const endLine = (): void => {
    if (!blank) {
      const structure = KB_PER_LINE + marks * KB_PER_LIST_OR_QUOTE_MARK + pipes * KB_PER_PIPE + inline * KB_PER_INLINE_MARK;
      totalKb += Math.max(len * KB_PER_CHAR, structure);
    } else {
      totalKb += KB_PER_BLANK_LINE;
    }
    len = 0;
    marks = 0;
    pipes = 0;
    inline = 0;
    lineStart = true;
    blank = true;
  };
  const n = text.length;
  for (let i = 0; i < n; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      endLine();
      continue;
    }
    len += 1;
    if (c === 32 || c === 9 || c === 13) continue;
    blank = false;
    if (lineStart) {
      // Every container marker at the start of a line opens a container
      // (`- - - a` is three lists), so keep counting until the first
      // character that is not one: `>`, `-`/`*`/`+` and `N.`/`N)` before a space.
      if (c === 62) {
        marks += 1;
        continue;
      }
      const next = text.charCodeAt(i + 1);
      if ((c === 45 || c === 42 || c === 43) && (next === 32 || next === 9)) {
        marks += 1;
        continue;
      }
      if (c >= 48 && c <= 57) {
        let j = i;
        while (j < n && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57) j += 1;
        const d = text.charCodeAt(j);
        const e = text.charCodeAt(j + 1);
        if ((d === 46 || d === 41) && (e === 32 || e === 9)) {
          marks += 1;
          len += j - i;
          i = j;
          continue;
        }
      }
      lineStart = false;
    }
    if (c === 124) pipes += 1;
    else if (c === 42 || c === 95 || c === 96 || c === 91 || c === 93 || c === 33 || c === 60 || c === 38 || c === 92 || c === 126) inline += 1;
  }
  endLine();
  return BASE_PARSE_MB + (ESTIMATE_MARGIN * totalKb) / 1024;
}

interface PoolConfig {
  /** The worker script; defaults to {@link BLOCK_TABLE_WORKER_FILE} beside this module. */
  url: URL | undefined;
  /** Texts waiting on the worker at once (the one being parsed included); beyond it, the sync parse. */
  maxQueued: number;
  /** A caller's whole wait (queue + parse) is this plus `timeoutPerKibMs` per KiB of text. */
  timeoutBaseMs: number;
  timeoutPerKibMs: number;
  /** An idle worker is terminated after this long, releasing its heap. */
  idleMs: number;
  /** A worker whose heap is over this after a parse is terminated as soon as it is idle. */
  recycleHeapMb: number;
  /** How long a worker that cannot start, or keeps dying, stays off. */
  startBackoffMs: number;
  /** The largest text sent to the worker. */
  maxChars: number;
  /** The largest `estimateParseHeapMb` sent to the worker. */
  maxParseMb: number;
  /** The parse-time estimate before any parse has been timed, in ms per estimated MB. */
  initialMsPerMb: number;
  /** A worker whose own heap passes this while parsing is terminated, and its caller falls back. */
  maxWorkerHeapMb: number;
  /** How often a busy worker's heap is checked against `maxWorkerHeapMb`. */
  heapPollMs: number;
}

/**
 * The warm's wait budget: 1 s plus 10 ms per KiB, 2.3 s for a
 * MAX_OFF_THREAD_CHARS text. Measured parse: 0.35–0.6 s for 128 KB on this
 * repository's 4-core build box under load (worker start included), so the
 * budget is ~4x that — room for dev's slower shared vCPU — while staying an
 * order below a request budget: a warm is an optimisation. A request is only
 * queued when the parses ahead of it plus its own are expected to fit inside
 * its budget (`msPerMb`, learned from the worker's own timings); otherwise it
 * takes the synchronous path at once rather than waiting to time out.
 */
const DEFAULT_CONFIG: PoolConfig = {
  url: undefined,
  maxQueued: 4,
  timeoutBaseMs: 1_000,
  timeoutPerKibMs: 10,
  idleMs: 10_000,
  recycleHeapMb: 64,
  startBackoffMs: 30_000,
  maxChars: MAX_OFF_THREAD_CHARS,
  maxParseMb: MAX_WORKER_PARSE_MB,
  // Measured here: ~3.1 ms per estimated MB (0.45 s for 128 KB of structured
  // prose, estimated at 145 MB). Learned per host from the worker's own
  // timings after its first parse.
  initialMsPerMb: 4,
  maxWorkerHeapMb: BLOCK_TABLE_WORKER_OLD_GENERATION_MB,
  heapPollMs: 50,
};

/**
 * The learned rate's bounds (round-3 review): one slow sample — a busy host,
 * a stall — must not leave the rate so high that every document over 64 KB
 * is refused until restart. It is clamped, and every refusal it causes pulls
 * it a fifth of the way back toward `initialMsPerMb`, so a run of refusals
 * lets the next document through to be timed again.
 */
const MIN_MS_PER_MB = 0.5;
const MAX_MS_PER_MB = 20;
const REFUSAL_RECOVERY = 0.2;

/** Consecutive deaths (crash, timeout) without a good parse before the worker backs off. */
const CRASHES_BEFORE_BACKOFF = 3;
/** Parses estimated below this are not timed for `msPerMb`. */
const MIN_TIMED_PARSE_MB = 32;
/** How long a heavy worker stays for the next parse of a burst before it is recycled. */
const HEAVY_IDLE_MS = 500;

type Kind = "blocks" | "outline";
/** The flat outline block-table-parse.mjs `parseRenderedOutline` answers. */
export interface FlatOutline {
  nodes: Int32Array;
  types: string[];
}
type Answer = Int32Array | FlatOutline;

interface Job {
  id: number;
  kind: Kind;
  text: string;
  shift: number;
  /** `estimateParseHeapMb(text)`. */
  costMb: number;
  /** The caller's wait budget (queue and parse): past it, the caller falls back. */
  timer: ReturnType<typeof setTimeout>;
  /** The worker it was posted to, once posted. */
  postedTo: Live | undefined;
  /** Answered (or abandoned to the fallback): a later answer is dropped. */
  done: boolean;
  resolve(answer: Answer | null): void;
}

/** Slots in the cancel array a worker shares with this thread (more than `maxQueued`). */
const CANCEL_SLOTS = 64;

interface Live {
  worker: Worker;
  generation: number;
  online: boolean;
  dead: boolean;
  /** Its heap was over `recycleHeapMb` after a parse: stop it soon after it goes idle. */
  heavy: boolean;
  idle: ReturnType<typeof setTimeout> | undefined;
  /** While it has work: checks its heap against `maxWorkerHeapMb`. */
  heapPoll: ReturnType<typeof setInterval> | undefined;
  /** Posted to it and not yet answered, in the order it parses them. */
  posted: Job[];
  /**
   * Shared with the worker: `[0]` is the id of the job it is parsing (0 when
   * none), `[1 + id % CANCEL_SLOTS]` is set to an id this thread has given up
   * on, which the worker then skips instead of parsing.
   */
  shared: Int32Array;
}

export interface BlockTableWorkerStats {
  /** Workers started (each start is a new generation). */
  started: number;
  /** Tables and outlines the worker answered. */
  parsed: number;
  /** Requests answered null because no worker could take them (backoff, start failure). */
  unavailable: number;
  /** Requests answered null at once: the queue is full, or would not reach them within their budget. */
  queueFull: number;
  /** Requests never sent: the text is over `maxChars`, or its estimated parse over `maxParseMb`. */
  tooLarge: number;
  /** Requests answered null by a timeout, a worker error reply, an unreadable reply or a death. */
  failed: number;
  /** Requests whose budget ran out (a worker still parsing one is terminated first). */
  timedOut: number;
  /** Workers that died after loading. */
  crashed: number;
  /** Workers that died before loading (`ready`): a missing or broken file. */
  startFailed: number;
  /** Idle workers terminated to release their heap. */
  idleStopped: number;
  /** Callers still waiting on the worker. */
  pending: number;
  /** Whether the worker has work posted to it now. */
  busy: boolean;
  /** Requests given up on before the worker started them: it skips them. */
  cancelled: number;
  /** Workers terminated for passing `maxWorkerHeapMb` mid-parse. */
  heapExceeded: number;
  /** Whether a worker is running now. */
  running: boolean;
  /** The current worker generation (0 before the first start). */
  generation: number;
  /** Workers being terminated (a timeout, an unreadable reply) that have not exited yet. */
  exiting: number;
  /** The worker's heap (MB, committed) after its last parse. */
  lastHeapMb: number;
  /** The learned parse time per estimated MB. */
  msPerMb: number;
}

/**
 * THE switch (`DRAFTMESH_BLOCK_TABLE_WORKER=1`, set once at boot by the
 * cloud host's composition). Off — the default — nothing here runs: no
 * worker, no shared memory, no timer, and `warmAnchoredBlocks` /
 * `warmPlacementOutline` return before looking at the text, so every caller
 * parses inline exactly as before this unit.
 */
let enabled = false;

/** Turn the worker path on or off (the boot switch; tests). Off also stops a running worker. */
export function setBlockTableWorkerEnabled(on: boolean): void {
  enabled = on;
  if (!on) void stopBlockTableWorker();
}

export function blockTableWorkerEnabled(): boolean {
  return enabled;
}

let config: PoolConfig = { ...DEFAULT_CONFIG };
let live: Live | null = null;
let generation = 0;
let nextId = 1;
let disabledUntil = 0;
let consecutiveCrashes = 0;
let msPerMb: number | undefined;
/** Workers told to terminate that have not exited yet. */
let exiting = 0;
let lastHeapMb = 0;
/** Jobs waiting for a worker to be posted to (only while one is being replaced). */
const queue: Job[] = [];
const inflight = new Map<string, Promise<Answer | null>>();
const counts = {
  started: 0, parsed: 0, unavailable: 0, queueFull: 0, tooLarge: 0, failed: 0, timedOut: 0,
  crashed: 0, startFailed: 0, idleStopped: 0, cancelled: 0, heapExceeded: 0,
};

function workerUrl(): URL {
  return config.url ?? new URL(`./${BLOCK_TABLE_WORKER_FILE}`, import.meta.url);
}

function budgetMs(chars: number): number {
  return config.timeoutBaseMs + Math.ceil(chars / 1024) * config.timeoutPerKibMs;
}

function clampRate(rate: number): number {
  return Math.min(MAX_MS_PER_MB, Math.max(MIN_MS_PER_MB, rate));
}

function expectedMs(costMb: number): number {
  return costMb * (msPerMb ?? config.initialMsPerMb);
}

/** Jobs waiting on the worker, in any state. */
function waitingJobs(): Job[] {
  return [...(live?.posted ?? []), ...queue].filter((job) => !job.done);
}

/** How long a request queued now waits before its own parse starts. */
function expectedWaitMs(): number {
  return waitingJobs().reduce((wait, job) => wait + expectedMs(job.costMb), 0);
}

function settle(job: Job, answer: Answer | null): void {
  clearTimeout(job.timer);
  if (job.done) return;
  job.done = true;
  if (answer === null) {
    // Every caller sent back to parse for itself — refused, timed out,
    // cancelled, its worker dead — goes through the one-per-turn release.
    counts.failed += 1;
    releaseOnePerTurn(() => job.resolve(null));
  } else job.resolve(answer);
}

/** Ref the worker while it has work; unref and arm the idle stop when it has none. */
function settleRef(l: Live): void {
  if (l.dead) return;
  if (l.idle !== undefined) {
    clearTimeout(l.idle);
    l.idle = undefined;
  }
  if (l.posted.length > 0 || queue.length > 0) {
    l.worker.ref();
    pollHeap(l);
    return;
  }
  if (l.heapPoll !== undefined) {
    clearInterval(l.heapPoll);
    l.heapPoll = undefined;
  }
  l.worker.unref();
  l.idle = setTimeout(() => {
    if (live !== l || l.posted.length > 0 || queue.length > 0) return;
    counts.idleStopped += 1;
    l.dead = true;
    live = null;
    void l.worker.terminate();
  }, l.heavy ? HEAVY_IDLE_MS : config.idleMs);
  l.idle.unref();
}

/**
 * The backstop behind the estimate (round-3 review): a busy worker's own heap
 * is read every `heapPollMs` (`getHeapStatistics` interrupts the isolate, so
 * it answers mid-parse), and a worker past `maxWorkerHeapMb` is terminated —
 * the job it was on falls back, once the thread has exited, exactly as on a
 * timeout. Needed because a process-wide `--max-old-space-size` overrides the
 * worker's own `resourceLimits`.
 */
function pollHeap(l: Live): void {
  if (l.heapPoll !== undefined) return;
  l.heapPoll = setInterval(() => {
    if (l.dead || l.posted.length === 0) return;
    l.worker.getHeapStatistics().then(
      (stats) => {
        if (l.dead || stats.used_heap_size / 1048576 <= config.maxWorkerHeapMb) return;
        counts.heapExceeded += 1;
        increment("docs.anchored_block.worker_heap_exceeded");
        retire(l, "heap", true);
      },
      () => {}
    );
  }, config.heapPollMs);
  l.heapPoll.unref();
}

/**
 * Hand every waiting job to the worker at once: it parses them back to back
 * from its own port, so it keeps working even while this thread is too busy
 * to answer it.
 */
function pump(): void {
  if (queue.length === 0) return;
  const l = live ?? start();
  if (l === null) {
    // No worker to be had: everything waiting goes back to the sync path.
    for (const job of queue.splice(0)) {
      counts.unavailable += 1;
      increment("docs.anchored_block.worker_unavailable");
      settle(job, null);
    }
    return;
  }
  for (const job of queue.splice(0)) {
    if (job.done) continue;
    job.postedTo = l;
    l.posted.push(job);
    try {
      l.worker.postMessage({ id: job.id, slot: 1 + (job.id % CANCEL_SLOTS), kind: job.kind, text: job.text, shift: job.shift });
    } catch {
      l.posted.pop();
      settle(job, null);
    }
  }
  settleRef(l);
}

/**
 * Retire `l`. Jobs it held that callers still wait on go back to the queue
 * for a fresh worker — except `abandon`, the one being given up on, which
 * answers null. With `terminate` (we are giving up on a worker that is still
 * running: a caller's timeout, an unreadable reply), everything is answered
 * only once the thread has EXITED, so no caller's synchronous fallback ever
 * runs while the worker still parses (and holds the memory of) the same text.
 */
function retire(l: Live, cause: "error" | "exit" | "timeout" | "messageerror" | "heap", terminate = false, abandon?: Job): void {
  if (l.dead) return;
  l.dead = true;
  if (l.idle !== undefined) clearTimeout(l.idle);
  if (l.heapPoll !== undefined) clearInterval(l.heapPoll);
  if (live === l) live = null;
  if (l.online) {
    counts.crashed += cause === "timeout" ? 0 : 1;
    consecutiveCrashes += 1;
    increment("docs.anchored_block.worker_crashed", { cause });
    if (consecutiveCrashes >= CRASHES_BEFORE_BACKOFF) disabledUntil = Date.now() + config.startBackoffMs;
  } else {
    counts.startFailed += 1;
    increment("docs.anchored_block.worker_start_failed");
    disabledUntil = Date.now() + config.startBackoffMs;
  }
  const held = l.posted.splice(0).filter((job) => !job.done);
  // The job it was parsing when it died is the one that killed it: that one
  // falls back; the rest were only queued behind it and get another worker.
  const running = held.find((job) => job.id === Atomics.load(l.shared, 0));
  const release = (): void => {
    for (const job of held) {
      // An unreadable reply cannot be traced to its job: all fall back.
      if (job === abandon || cause === "messageerror" || (cause !== "timeout" && job === running)) settle(job, null);
      else {
        job.postedTo = undefined;
        queue.push(job);
      }
    }
    pump();
  };
  if (terminate) {
    exiting += 1;
    const exited = (): void => {
      exiting -= 1;
      release();
    };
    void l.worker.terminate().then(exited, exited);
  } else release();
}

/**
 * Give up on `job`, whose caller's budget ran out. Not yet started by the
 * worker: it is cancelled where it waits (the worker skips it) and answered
 * now. Being parsed: the worker is terminated and the caller answered once it
 * has exited (`retire`).
 */
function abandon(job: Job): void {
  const l = job.postedTo;
  if (l === undefined || l.dead) {
    const queued = queue.indexOf(job);
    if (queued !== -1) queue.splice(queued, 1);
    settle(job, null);
    return;
  }
  // Cancel first, then look: either the worker sees the cancel before it
  // starts the job and skips it, or this thread sees it started.
  Atomics.store(l.shared, 1 + (job.id % CANCEL_SLOTS), job.id);
  if (Atomics.load(l.shared, 0) === job.id) {
    retire(l, "timeout", true, job);
    return;
  }
  counts.cancelled += 1;
  const at = l.posted.indexOf(job);
  if (at !== -1) l.posted.splice(at, 1);
  settle(job, null);
  settleRef(l);
}

function start(): Live | null {
  if (Date.now() < disabledUntil) return null;
  const shared = new Int32Array(new SharedArrayBuffer(4 * (1 + CANCEL_SLOTS)));
  let worker: Worker;
  try {
    worker = new Worker(workerUrl(), {
      name: "draftmesh-block-table",
      workerData: { shared },
      resourceLimits: {
        maxOldGenerationSizeMb: BLOCK_TABLE_WORKER_OLD_GENERATION_MB,
        maxYoungGenerationSizeMb: BLOCK_TABLE_WORKER_YOUNG_GENERATION_MB,
      },
    });
  } catch {
    counts.startFailed += 1;
    increment("docs.anchored_block.worker_start_failed");
    disabledUntil = Date.now() + config.startBackoffMs;
    return null;
  }
  generation += 1;
  const l: Live = { worker, generation, online: false, dead: false, heavy: false, idle: undefined, heapPoll: undefined, posted: [], shared };
  worker.unref();
  worker.on(
    "message",
    (message: { id?: number; ready?: true; table?: Int32Array; outline?: FlatOutline; error?: string; skipped?: true; heapMb?: number; parseMs?: number }) => {
      if (l.dead) return;
      if (message.ready === true) {
        // The module and its parser loaded: from here a death is a crash.
        l.online = true;
        return;
      }
      const at = l.posted.findIndex((job) => job.id === message.id);
      if (at === -1) return; // abandoned meanwhile
      const job = l.posted.splice(at, 1)[0]!;
      if (message.skipped === true) {
        settle(job, null);
        settleRef(l);
        return;
      }
      if (typeof message.heapMb === "number") {
        lastHeapMb = message.heapMb;
        if (message.heapMb > config.recycleHeapMb) l.heavy = true;
      }
      const answer = message.table instanceof Int32Array
        ? message.table
        : message.outline !== undefined && message.outline.nodes instanceof Int32Array
          ? message.outline
          : undefined;
      if (answer !== undefined) {
        counts.parsed += 1;
        consecutiveCrashes = 0;
        // Learned from the worker's own clock, on parses of some size: this
        // thread's view includes however long it was too busy to read the answer.
        if (typeof message.parseMs === "number" && job.costMb >= MIN_TIMED_PARSE_MB) {
          const observed = message.parseMs / job.costMb;
          msPerMb = clampRate(msPerMb === undefined ? observed : 0.7 * msPerMb + 0.3 * observed);
        }
        settle(job, answer);
      } else {
        increment("docs.anchored_block.worker_parse_failed");
        settle(job, null);
      }
      settleRef(l);
    }
  );
  // A reply that cannot be deserialized on this side: give up on this worker
  // rather than wait for an answer that is never coming.
  worker.on("messageerror", () => retire(l, "messageerror", true));
  worker.on("error", () => retire(l, "error"));
  worker.on("exit", () => retire(l, "exit"));
  counts.started += 1;
  live = l;
  return l;
}

/**
 * The block table of `text` (parsed from `shift`), computed on the worker, or
 * null when the worker cannot take it — the caller then parses synchronously,
 * as before. `key` is the text's sha256: concurrent requests for one text
 * share one parse.
 */
export function parseBlockTableOffThread(key: string, text: string, shift: number): Promise<Int32Array | null> {
  return offThread("blocks", key, text, shift) as Promise<Int32Array | null>;
}

/**
 * The flat, text-free outline of `text`'s parse (block-table-parse.mjs
 * `parseRenderedOutline`) for marker placement, or null — as above.
 */
export function parseRenderedOutlineOffThread(key: string, text: string, shift: number): Promise<FlatOutline | null> {
  return offThread("outline", key, text, shift) as Promise<FlatOutline | null>;
}

/**
 * Answer "parse it yourself" on a later turn of the loop rather than at once,
 * one caller per turn: when a burst of requests falls back together, each
 * synchronous parse then runs in its own turn, with the worker's answers and
 * other requests served between them, instead of all of them back to back.
 */
function fallBack(): Promise<null> {
  return new Promise((resolve) => releaseOnePerTurn(() => resolve(null)));
}

function releaseOnePerTurn(release: () => void): void {
  fallbacks.push(release);
  if (fallbacks.length === 1) setImmediate(releaseFallback);
}

/** Callers told to parse themselves, released one per turn of the loop. */
const fallbacks: Array<() => void> = [];

function releaseFallback(): void {
  fallbacks.shift()?.();
  // Scheduled from the check phase, so it runs on the NEXT turn, after I/O.
  if (fallbacks.length > 0) setImmediate(releaseFallback);
}

function offThread(kind: Kind, textKey: string, text: string, shift: number): Promise<Answer | null> {
  if (!enabled) return Promise.resolve(null);
  const key = `${kind}:${textKey}`;
  const shared = inflight.get(key);
  if (shared !== undefined) return shared;
  const costMb = text.length > config.maxChars ? Number.POSITIVE_INFINITY : estimateParseHeapMb(text);
  if (costMb > config.maxParseMb) {
    counts.tooLarge += 1;
    increment("docs.anchored_block.worker_too_large");
    return fallBack();
  }
  // Only what the worker will reach within the caller's budget is queued:
  // the rest parses synchronously NOW rather than after waiting to time out.
  if (waitingJobs().length >= config.maxQueued) {
    counts.queueFull += 1;
    increment("docs.anchored_block.worker_queue_full");
    return fallBack();
  }
  if (expectedWaitMs() + expectedMs(costMb) > budgetMs(text.length)) {
    counts.queueFull += 1;
    increment("docs.anchored_block.worker_queue_full");
    // Refused on the learned rate: pull it back toward the default, so a
    // rate a slow moment taught cannot refuse every large document for good.
    msPerMb = clampRate((1 - REFUSAL_RECOVERY) * (msPerMb ?? config.initialMsPerMb) + REFUSAL_RECOVERY * DEFAULT_CONFIG.initialMsPerMb);
    return fallBack();
  }
  if (live === null && Date.now() < disabledUntil) {
    counts.unavailable += 1;
    increment("docs.anchored_block.worker_unavailable");
    return fallBack();
  }
  const request = new Promise<Answer | null>((resolve) => {
    const job: Job = {
      id: nextId++,
      kind,
      text,
      shift,
      costMb,
      resolve,
      postedTo: undefined,
      done: false,
      timer: setTimeout(() => {
        // The worker may have answered while this thread was too busy to
        // read it (timers run before I/O): take one look at what has arrived
        // before giving up on it.
        setImmediate(() => {
          if (job.done) return;
          // The caller's budget is spent: it parses synchronously next.
          counts.timedOut += 1;
          increment("docs.anchored_block.worker_timeout");
          abandon(job);
        });
      }, budgetMs(text.length)),
    };
    job.timer.unref();
    queue.push(job);
  });
  inflight.set(key, request);
  void request.then(() => {
    if (inflight.get(key) === request) inflight.delete(key);
  });
  pump();
  return request;
}

/**
 * Terminate the worker (host shutdown). Every waiting request answers null;
 * the next request starts a fresh worker, so this is safe to call at any time.
 */
export async function stopBlockTableWorker(): Promise<void> {
  const l = live;
  live = null;
  disabledUntil = 0;
  consecutiveCrashes = 0;
  const waiting = [...queue.splice(0), ...(l?.posted.splice(0) ?? [])];
  if (l !== null) {
    l.dead = true;
    if (l.idle !== undefined) clearTimeout(l.idle);
    await l.worker.terminate();
  }
  for (const job of waiting) settle(job, null);
}

export function blockTableWorkerStats(): BlockTableWorkerStats {
  return {
    ...counts,
    pending: waitingJobs().length,
    busy: (live?.posted.length ?? 0) > 0,
    running: live !== null,
    generation,
    exiting,
    lastHeapMb,
    msPerMb: msPerMb ?? config.initialMsPerMb,
  };
}

/** Tests only: override the pool's settings (`undefined` restores a default). */
export function configureBlockTableWorker(overrides: Partial<PoolConfig>): void {
  if ("initialMsPerMb" in overrides) msPerMb = undefined;
  config = { ...config, ...overrides };
  for (const k of Object.keys(overrides) as Array<keyof PoolConfig>) {
    if (overrides[k] === undefined) (config as unknown as Record<string, unknown>)[k] = DEFAULT_CONFIG[k];
  }
}

/** Tests only: the running worker, to crash it on purpose. */
export function blockTableWorkerForTest(): Worker | null {
  return live?.worker ?? null;
}
