// ---------------------------------------------------------------------------
// Durable daemon diagnostic log (OBS-001).
//
// The layer metrics.ts' header promises: a size-capped JSONL ring under
// `<stateDir>/logs/`, sibling of `audit/` and with the same posture (0700 dir,
// 0600 files, local-only). One self-describing record per line so a crashed
// write costs exactly one line, never the file.
//
// It is NOT the audit trail. The SessionAuditSink remains the durable
// auth/action record; this is diagnostics, and the two join on `request_id`.
//
// Three disciplines are load-bearing:
//   - A failing sink must never fail a request. Every write error is swallowed
//     after ONE console warning and counted as `obs.sink_write_failed`.
//   - The sink never observes itself. Its own failures go to the metric and
//     the console, never back through `append` — otherwise a broken disk turns
//     into an unbounded write loop.
//   - No backpressure. `append` is fire-and-forget; when the serialized write
//     queue backs up past `maxQueue` the record is DROPPED (and counted as
//     `obs.sink_dropped`) rather than made to wait, because the caller is a
//     request handler.
// ---------------------------------------------------------------------------

import { appendFile, mkdir, open, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { increment } from "./metrics.js";

/** Total ring cap is `maxFileBytes * maxFiles` — 32MB by default. */
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_FILES = 4;
const DEFAULT_MAX_QUEUE = 1000;
/**
 * Issue #1080: the share of each ring file `client` records may fill. A
 * client beacon is the one record kind any signed-in account can mint at
 * will, so without a quota a beacon flood rotated every other tenant's
 * request and error records out of the shared ring. Capped per FILE, the flood
 * can at most make a file rotate 1 / (1 - share) times sooner — never evict.
 */
const DEFAULT_CLIENT_SHARE = 0.25;

const FILE_PREFIX = "diagnostics-";
const FILE_SUFFIX = ".jsonl";

/** Current record-framing version. Additive evolution only, as with the audit sink. */
export const DIAGNOSTIC_RECORD_VERSION = 1;

export type DiagnosticRecordKind = "request" | "error" | "health" | "metrics" | "client";

/** One request's outcome. `status` is the HTTP status, or "aborted" when the client left first. */
export interface RequestDiagnosticRecord {
  kind: "request";
  request_id: string;
  method: string;
  /** SCRUBBED route template (scrubRouteTemplate) — never a document path or a query string. */
  route: string;
  ws: string | null;
  status: number | "aborted";
  duration_ms: number;
  /** Present (and always `true`) only past the slow threshold, so slow requests are greppable. */
  slow?: true;
  /** Cloud host only — mirrors the audit records' identity columns. */
  tenant_id?: string | null;
  principal_id?: string | null;
}

/** A server-side throw, joined to its request record by `request_id`. */
export interface ErrorDiagnosticRecord {
  kind: "error";
  request_id: string;
  /** SCRUBBED route template, same field as the request record's. */
  route: string;
  /** The human route label the caller passed (may name a conflict/error id). */
  label: string;
  ws: string | null;
  name: string;
  message: string;
  stack?: string;
}

export interface InFlightOperation {
  op: "semantic_index_build";
  ws: string;
  docs_swept: number;
  /** Issue #515: a query-led sweep or a save-time path job; absent means a sweep. */
  kind?: "query" | "paths";
}

/** Periodic process-health sample — what the daemon was doing between requests. */
export interface HealthDiagnosticRecord {
  kind: "health";
  event: "boot" | "interval" | "shutdown";
  loop_delay_p50_ms: number;
  loop_delay_max_ms: number;
  rss_bytes: number;
  heap_used_bytes: number;
  external_bytes: number;
  array_buffers_bytes: number;
  repo_volume_free_bytes?: number;
  repo_volume_free_inodes?: number;
  uptime_s: number;
  in_flight: InFlightOperation[];
  /**
   * Issue #492: each Postgres pool's occupancy at the sample, keyed by pool
   * name (`interactive`, `bulk`). Absent on hosts with no database (the local
   * daemon). A sustained non-zero `waiting` means that pool is the bottleneck.
   */
  db_pools?: Record<string, DbPoolSample>;
}

/** One pg pool at one instant: open connections, how many are idle, and callers queued for one. */
export interface DbPoolSample {
  total: number;
  idle: number;
  waiting: number;
}

/** Counter/observation movement since the previous health sample. */
export interface MetricsDiagnosticRecord {
  kind: "metrics";
  counters: Record<string, number>;
  observations: Record<string, { count: number; sum_ms: number; last_ms: number }>;
}

/** Client-side beacon (OBS-002 fills this in; framed here so the kind is stable). */
export interface ClientDiagnosticRecord {
  kind: "client";
  [field: string]: unknown;
}

/** What a caller hands `append`. The sink stamps `v` and `ts`. */
export type DiagnosticRecord =
  | RequestDiagnosticRecord
  | ErrorDiagnosticRecord
  | HealthDiagnosticRecord
  | MetricsDiagnosticRecord
  | ClientDiagnosticRecord;

export interface DiagnosticSink {
  /**
   * Queue one record. Fire-and-forget by contract: it never throws, never
   * awaits the disk, and drops rather than applying backpressure.
   */
  append(record: DiagnosticRecord): void;
  /** Flush everything already queued. Records appended after this are dropped. */
  close(): Promise<void>;
}

export interface DiagnosticLogOptions {
  /** Log directory, e.g. `<stateDir>/logs`. Created on first append, mode 0700. */
  dir: string;
  /** Rotate once the active file would pass this; defaults to 8MB. */
  maxFileBytes?: number;
  /** Files kept in the ring, active included; defaults to 4. */
  maxFiles?: number;
  /** Queued-but-unwritten records past which new ones are dropped; defaults to 1000. */
  maxQueue?: number;
  /**
   * Bytes of `client` records one ring file may hold before further client
   * records are dropped until the next rotation (issue #1080). Defaults to a
   * quarter of `maxFileBytes`. Counted as `obs.beacon_quota_dropped`.
   */
  maxClientBytesPerFile?: number;
  /** Timestamp seam for tests; defaults to () => new Date().toISOString(). */
  now?: () => string;
}

function fileName(index: number): string {
  return `${FILE_PREFIX}${index}${FILE_SUFFIX}`;
}

function errnoCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : undefined;
}

/** Ring index of a log file name, or null if the name isn't one of ours. */
function parseFileIndex(name: string): number | null {
  if (!name.startsWith(FILE_PREFIX) || !name.endsWith(FILE_SUFFIX)) return null;
  const middle = name.slice(FILE_PREFIX.length, name.length - FILE_SUFFIX.length);
  if (!/^\d+$/.test(middle)) return null;
  return Number(middle);
}

export function createDiagnosticLog(opts: DiagnosticLogOptions): DiagnosticSink {
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const maxQueue = opts.maxQueue ?? DEFAULT_MAX_QUEUE;
  const maxClientBytes =
    opts.maxClientBytesPerFile ?? Math.floor(maxFileBytes * DEFAULT_CLIENT_SHARE);
  const now = opts.now ?? (() => new Date().toISOString());

  let activeIndex: number | null = null;
  let activeBytes = 0;
  /**
   * Client-record bytes in the active file THIS process wrote. A restart
   * starts it at zero — over-admitting at most one quota's worth once, which
   * is the cheap side of re-reading the file to count.
   */
  let activeClientBytes = 0;
  let pending = 0;
  let closed = false;
  let warned = false;
  /** The serializer: every write chains off this, so lines never interleave. */
  let queue: Promise<void> = Promise.resolve();

  function activePath(): string {
    return join(opts.dir, fileName(activeIndex as number));
  }

  async function ringIndices(): Promise<number[]> {
    const entries = await readdir(opts.dir).catch(() => [] as string[]);
    return entries
      .map(parseFileIndex)
      .filter((n): n is number => n !== null)
      .sort((a, b) => a - b);
  }

  /** True when the file's final byte is a newline (or the file is empty). */
  async function endsWithNewline(path: string, size: number): Promise<boolean> {
    if (size === 0) return true;
    const handle = await open(path, "r");
    try {
      const buf = Buffer.alloc(1);
      const { bytesRead } = await handle.read(buf, 0, 1, size - 1);
      return bytesRead === 1 && buf[0] === 0x0a;
    } finally {
      await handle.close();
    }
  }

  /**
   * Locate the active file once per process. A crash can leave it ending
   * mid-line; one newline turns that into exactly ONE unparseable line rather
   * than two records glued together, which is what keeps the rest of the file
   * (and every later append) readable.
   */
  async function ensureActive(): Promise<void> {
    if (activeIndex !== null) return;
    await mkdir(opts.dir, { recursive: true, mode: 0o700 });
    const indices = await ringIndices();
    const newest = indices[indices.length - 1];
    if (newest === undefined) {
      activeIndex = 1;
      activeBytes = 0;
      return;
    }
    activeIndex = newest;
    const info = await stat(activePath()).catch(() => null);
    activeBytes = info?.size ?? 0;
    if (!(await endsWithNewline(activePath(), activeBytes))) {
      await appendFile(activePath(), "\n", { mode: 0o600 });
      activeBytes += 1;
    }
  }

  /** Drop the oldest files so the ring holds at most `maxFiles`, active included. */
  async function prune(): Promise<void> {
    const indices = (await ringIndices()).sort((a, b) => b - a);
    // The freshly-rotated-to file has no bytes yet and so is absent from
    // `indices`, but it still occupies a slot in the cap.
    const keep = new Set(indices.slice(0, Math.max(0, maxFiles - 1)));
    for (const index of indices) {
      if (keep.has(index)) continue;
      await unlink(join(opts.dir, fileName(index))).catch((err: unknown) => {
        // ENOENT is the goal already achieved — another prune, or a human with
        // rm, got there first. Anything else (EACCES, EPERM, a read-only
        // mount) means the ring is NOT being capped and will grow past its
        // budget, which is exactly the kind of quiet drift the ring exists to
        // make visible. Counted, never thrown: prune runs inside writeLine and
        // a failing sink must not fail a request.
        if (errnoCode(err) === "ENOENT") return;
        increment("obs.sink_prune_failed");
      });
    }
  }

  async function writeLine(line: string, bytes: number, client: boolean): Promise<void> {
    try {
      await ensureActive();
      // Decided HERE, inside the serialized queue, so the count it reads is
      // the file's real one rather than a guess made at append time. A client
      // record over quota is dropped BEFORE it can trigger a rotation.
      if (client && activeClientBytes + bytes > maxClientBytes) {
        increment("obs.beacon_quota_dropped");
        return;
      }
      if (activeBytes > 0 && activeBytes + bytes > maxFileBytes) {
        activeIndex = (activeIndex as number) + 1;
        activeBytes = 0;
        activeClientBytes = 0;
        await prune();
      }
      await appendFile(activePath(), line, { mode: 0o600 });
      activeBytes += bytes;
      if (client) activeClientBytes += bytes;
    } catch (err) {
      // Deliberately console + metric only: routing this back through `append`
      // would turn a broken disk into an unbounded loop.
      //
      // COUNTER FIRST, and the console line guarded. `obs.sink_write_failed` is
      // the only signal that survives a dead diagnostics disk — every other one
      // is read back out of the ring — so it must not sit behind a
      // `console.warn` that a host may have replaced with something that
      // throws. Ordering it second is how "the disk is gone" became "the daemon
      // is quiet".
      increment("obs.sink_write_failed");
      if (!warned) {
        warned = true;
        try {
          console.warn(
            "[daemon] diagnostic log write failed; further failures are counted only:",
            err
          );
        } catch {
          // A broken console must not cost the counter above.
        }
      }
    }
  }

  return {
    append(record: DiagnosticRecord): void {
      if (closed) return;
      const client = record.kind === "client";
      if (pending >= maxQueue) {
        increment("obs.sink_dropped");
        return;
      }
      // Issue #1080: client records may hold at most half the write queue, so
      // a beacon burst cannot fill it and make the sink drop the request and
      // error records queued behind it.
      if (client && pending >= Math.floor(maxQueue / 2)) {
        increment("obs.beacon_quota_dropped");
        return;
      }
      let line: string;
      try {
        line = JSON.stringify({ v: DIAGNOSTIC_RECORD_VERSION, ts: now(), ...record }) + "\n";
      } catch {
        increment("obs.sink_dropped");
        return;
      }
      const bytes = Buffer.byteLength(line);
      pending += 1;
      queue = queue.then(async () => {
        // TOTAL by construction. `writeLine` guards its own I/O, but its
        // guards are console.warn and increment — seams a host can replace —
        // and a throw from either would leave `queue` a REJECTED promise that
        // every later append chains off, permanently poisoning the sink and
        // making `close()` reject into the daemon's shutdown path.
        //
        // Nothing is counted here, and that is only safe because `writeLine`
        // increments `obs.sink_write_failed` BEFORE it touches the console: a
        // failed write is counted on its way past, so this catch can never be
        // the thing that hides one.
        try {
          await writeLine(line, bytes, client);
        } catch {
          // Intentionally empty: see above.
        } finally {
          pending -= 1;
        }
      });
    },

    async close(): Promise<void> {
      closed = true;
      // Safe to await bare: the chained closure above is total, so `queue` can
      // never be a rejected promise.
      await queue;
    },
  };
}

/**
 * A sink that discards everything. For test compositions and any host that
 * deliberately runs without a state dir — `DaemonDeps.diagnostics` is required
 * so that production wiring is a compile-time fact, not a convention.
 */
export function createNoopDiagnosticLog(): DiagnosticSink {
  return {
    append(): void {},
    async close(): Promise<void> {},
  };
}
