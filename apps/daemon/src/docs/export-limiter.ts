// ---------------------------------------------------------------------------
// Bounded document export (issue #1064).
//
// `exportDocument` (marker strip, mdast parse, docx/pdfkit layout) runs on the
// daemon's one event loop: a 256 KiB document costs ~0.7-1.4 s of it, and the
// export route had no queue, cache or throttle, so a few dozen parallel
// exports from one account stalled reads, saves, sync, MCP and health probes
// for every tenant on the host. This module puts that work behind:
//
//   - a small CONCURRENCY limit (default 1 — the droplet has one vCPU, and a
//     second main-thread render only interleaves with the first);
//   - a BOUNDED queue; a request that finds it full is refused at once with a
//     Retry-After instead of piling up behind the renders already waiting;
//   - a hard per-job DEADLINE covering queue wait and render. A render cannot
//     be pre-empted on the main thread, so a job past its deadline keeps its
//     slot until it actually settles (the bound stays honest) — the caller is
//     answered, and a late result still lands in the cache for its retry. A
//     job that CAN stop is told to (issue #1501): `render` receives an
//     `AbortSignal` that aborts at the deadline, and the workspace zip export
//     — reads and deflates across many ticks — stops at its next step
//     instead of running its whole tree for a caller already answered. A job
//     that answers its caller ITSELF, over time, ends the deadline at its
//     first byte (`job.endDeadline()`): the workspace zip's download is then
//     bounded by the route's own stall and absolute timers, not by a deadline
//     that would cut off every slow-but-moving client the same way on retry;
//   - a short-TTL CACHE keyed by (workspace, path, versionId, format) plus a
//     hash of the content actually rendered, so the repeat download of an
//     unchanged version costs one hash, not one layout. Bounded by entries
//     and bytes.
//
// Moving rendering into worker_threads is the follow-up that also removes the
// per-render stall itself; see the issue. In-memory and per-process, like
// every other limiter on the single-instance host.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import type { ExportResult } from "@draftmesh/engine/export/export-document";

export interface ExportLimiterOptions {
  concurrency?: number;
  /** Jobs that may wait for a slot; one more is refused. */
  maxQueue?: number;
  /** Deadline from admission (queue wait + render). */
  timeoutMs?: number;
  cacheTtlMs?: number;
  cacheMaxEntries?: number;
  cacheMaxBytes?: number;
  now?: () => number;
}

export const DEFAULT_EXPORT_LIMITS = {
  concurrency: 1,
  maxQueue: 2,
  timeoutMs: 30_000,
  cacheTtlMs: 60_000,
  cacheMaxEntries: 32,
  cacheMaxBytes: 64 * 1024 * 1024,
} as const;

export type ExportRunOutcome =
  | { kind: "ok"; file: ExportResult; cached: boolean }
  /** The queue is full; nothing was started. */
  | { kind: "busy"; retryAfterMs: number }
  /** The deadline passed; a running render still finishes into the cache. */
  | { kind: "timeout"; retryAfterMs: number };

/** What a running job may ask of the limiter (issue #1501). */
export interface ExportJob {
  /**
   * End this job's deadline: from here the job answers its caller itself (a
   * stream) and must bound its own remaining time — the slot stays held
   * until `render` settles. Returns false, changing nothing, when the
   * deadline has already passed (the caller was answered `timeout`).
   */
  endDeadline(): boolean;
}

/**
 * The workspace zip stream's own bounds once its first byte is out (issue
 * #1501): torn down when nothing moves — no chunk taken by the socket and no
 * file read completed — for `stallMs`, and at `maxMs` whatever is moving.
 * `maxMs` is the import upload's hour (#1506): a 1 GiB zip is admitted both
 * ways, and what a client can send in that time it can also receive; the
 * stall window is what catches a client that has gone.
 */
export const ZIP_EXPORT_STREAM_LIMITS = {
  stallMs: 30_000,
  maxMs: 60 * 60_000,
} as const;

export interface ExportLimiter {
  /**
   * `render`'s signal aborts when the job's deadline passes; a render that
   * ignores it runs on, as before. A render that never calls
   * `job.endDeadline()` is bounded exactly as it was before the handle existed.
   */
  run(key: string, render: (deadline: AbortSignal, job: ExportJob) => Promise<ExportResult>): Promise<ExportRunOutcome>;
  /** Test seam. */
  stats(): { active: number; queued: number; cached: number };
}

export interface ExportCacheKeyInput {
  workspaceId: string;
  docPath: string;
  versionId: string;
  format: string;
  content: string;
  /**
   * Issue #1186 (spec D11): present when the export appends a Sign-off
   * record, which prints the export minute in the reader's zone. `zone` is
   * the RESOLVED zone id and `fallback` whether it was the UTC fallback (the
   * record labels the two differently, so they are two entries); `minute` is
   * `Math.floor(now / 60000)`. Absent, the key is exactly what it was before
   * the record existed.
   */
  record?: { zone: string; fallback: boolean; minute: number };
}

/**
 * The cache key. The content hash makes a hit independent of whether the
 * store's `versionId` pins these exact bytes for every caller: two reads that
 * rendered different text can never share an entry.
 */
export function exportCacheKey(input: ExportCacheKeyInput): string {
  const contentHash = createHash("sha256").update(input.content).digest("hex");
  const parts: unknown[] = [input.workspaceId, input.docPath, input.versionId, input.format, contentHash];
  if (input.record !== undefined) {
    parts.push({ zone: input.record.zone, fallback: input.record.fallback, minute: input.record.minute });
  }
  return JSON.stringify(parts);
}

/** The abort reason a render's signal carries once its deadline has passed. */
export class ExportDeadlineError extends Error {
  readonly code = "export_deadline";
  constructor() {
    super("export: the job's deadline passed");
    this.name = "ExportDeadlineError";
  }
}

interface Waiter {
  start: () => void;
  deadline: number;
  expire: () => void;
}

export function createExportLimiter(opts: ExportLimiterOptions = {}): ExportLimiter {
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_EXPORT_LIMITS.concurrency);
  const maxQueue = Math.max(0, opts.maxQueue ?? DEFAULT_EXPORT_LIMITS.maxQueue);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EXPORT_LIMITS.timeoutMs;
  const cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_EXPORT_LIMITS.cacheTtlMs;
  const cacheMaxEntries = opts.cacheMaxEntries ?? DEFAULT_EXPORT_LIMITS.cacheMaxEntries;
  const cacheMaxBytes = opts.cacheMaxBytes ?? DEFAULT_EXPORT_LIMITS.cacheMaxBytes;
  const now = opts.now ?? (() => Date.now());

  let active = 0;
  const queue: Waiter[] = [];
  // Insertion-ordered: the first key is the oldest entry.
  const cache = new Map<string, { file: ExportResult; expiresAt: number }>();
  let cacheBytes = 0;

  const dropEntry = (key: string): void => {
    const entry = cache.get(key);
    if (entry === undefined) return;
    cache.delete(key);
    cacheBytes -= entry.file.bytes.byteLength;
  };

  const cacheGet = (key: string): ExportResult | undefined => {
    const entry = cache.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= now()) {
      dropEntry(key);
      return undefined;
    }
    return entry.file;
  };

  const cachePut = (key: string, file: ExportResult): void => {
    // An empty result is a job that answered its caller itself (the workspace
    // zip streams to the socket, #1501); holding it would only push a real
    // render out of the entry bound.
    if (cacheTtlMs <= 0 || file.bytes.byteLength === 0 || file.bytes.byteLength > cacheMaxBytes) return;
    dropEntry(key);
    cache.set(key, { file, expiresAt: now() + cacheTtlMs });
    cacheBytes += file.bytes.byteLength;
    while (cache.size > cacheMaxEntries || cacheBytes > cacheMaxBytes) {
      const oldest = cache.keys().next();
      if (oldest.done === true) break;
      dropEntry(oldest.value);
    }
  };

  const release = (): void => {
    active -= 1;
    while (queue.length > 0 && active < concurrency) {
      const next = queue.shift()!;
      if (next.deadline <= now()) {
        // Answered already by its timer; never start work nobody waits for.
        next.expire();
        continue;
      }
      active += 1;
      next.start();
    }
  };

  // A render's own duration is unknowable up front; a few seconds is the
  // order of one layout, capped by the deadline so a short test bound holds.
  const retryAfter = (): number => Math.max(1_000, Math.min(timeoutMs, 5_000));

  return {
    run(key, render) {
      const hit = cacheGet(key);
      if (hit !== undefined) return Promise.resolve({ kind: "ok", file: hit, cached: true });
      if (active >= concurrency && queue.length >= maxQueue) {
        return Promise.resolve({ kind: "busy", retryAfterMs: retryAfter() });
      }

      return new Promise<ExportRunOutcome>((resolve, reject) => {
        const deadline = now() + timeoutMs;
        let settled = false;
        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn();
        };
        const deadlinePassed = new AbortController();
        const timedOut = (): void => {
          // Abort first, so the job sees the deadline before the caller's
          // `timeout` answer runs.
          deadlinePassed.abort(new ExportDeadlineError());
          finish(() => resolve({ kind: "timeout", retryAfterMs: retryAfter() }));
        };
        const timer = setTimeout(() => {
          const queued = queue.indexOf(waiter);
          if (queued !== -1) queue.splice(queued, 1);
          timedOut();
        }, timeoutMs);
        timer.unref?.();
        const job: ExportJob = {
          endDeadline: () => {
            if (settled || deadlinePassed.signal.aborted) return false;
            clearTimeout(timer);
            return true;
          },
        };

        const start = (): void => {
          // Yield one macrotask first so I/O already queued (health probes,
          // other tenants' reads) runs between back-to-back renders.
          setImmediate(() => {
            // A queued twin of a job that just finished is served its bytes.
            const twin = cacheGet(key);
            if (twin !== undefined) {
              finish(() => resolve({ kind: "ok", file: twin, cached: true }));
              release();
              return;
            }
            let running: Promise<ExportResult>;
            try {
              running = render(deadlinePassed.signal, job);
            } catch (err) {
              running = Promise.reject(err);
            }
            running
              .then(
                (file) => {
                  cachePut(key, file);
                  finish(() => resolve({ kind: "ok", file, cached: false }));
                },
                // The renderer's own failure travels to the route's 500 path.
                (err: unknown) => finish(() => reject(err))
              )
              .finally(release);
          });
        };
        const waiter: Waiter = { start, deadline, expire: timedOut };

        if (active < concurrency) {
          active += 1;
          start();
        } else {
          queue.push(waiter);
        }
      });
    },
    stats() {
      return { active, queued: queue.length, cached: cache.size };
    },
  };
}
