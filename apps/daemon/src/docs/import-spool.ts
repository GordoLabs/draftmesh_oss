// ---------------------------------------------------------------------------
// Issue #1506 (specs/workspace-export-import-design.md D13): a workspace
// import never holds its archive in memory. The body is written to a file as
// it arrives — at most one chunk held, the cap checked per chunk, the request
// paused while each write lands — and the archive is then read back from that
// file by position, one entry at a time (`openWorkspaceArchive`).
//
// One private directory per request (mkdtemp, the file inside at 0600), so
// `dispose` removes everything the request wrote however it ends.
// ---------------------------------------------------------------------------

import type * as http from "node:http";
import { lstat, mkdtemp, open, readdir, rm, stat, statfs } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { ArchiveByteSource } from "@draftmesh/engine/export/workspace-archive";

/**
 * An import upload's bounds once it is exempt from the server's whole-request
 * timeout: no bytes for `stallMs` and it is torn down; `maxMs` in all, moving
 * or not. An hour carries 1 GiB at a little over 2.3 Mbit/s.
 */
export const IMPORT_UPLOAD_LIMITS = {
  stallMs: 30_000,
  maxMs: 60 * 60_000,
} as const;

/**
 * After an import is refused while its body is still arriving, how much of
 * that body is read and thrown away so the answer reaches the client (#1506).
 * Closing a socket with unread bytes in it resets the connection, and a client
 * still uploading then sees ECONNRESET instead of the answer; reading on for a
 * bounded while lets it read the answer first. Past either bound the socket is
 * destroyed: the answer has been out for seconds, or for tens of MiB. A client
 * fast enough to pass the byte bound at once is held, unread, for `lingerMs`
 * before its socket goes: the reset must not overtake an answer it has not
 * yet had the chance to read.
 */
export const IMPORT_REFUSAL_DRAIN = {
  maxBytes: 32 * 1024 * 1024,
  maxMs: 5_000,
  lingerMs: 1_000,
} as const;

/**
 * While spooling, the spool volume's free space is re-read after every this
 * many bytes, and the upload stops at the headroom floor (#1506 D15): a body
 * with no declared length, or a disk another writer is filling, never takes
 * the volume to zero.
 */
export const IMPORT_SPOOL_ROOM_CHECK_BYTES = 16 * 1024 * 1024;

/**
 * A spool directory is only ever this old when its process was killed: an
 * import's upload is bounded by `IMPORT_UPLOAD_LIMITS.maxMs`, and the margin
 * covers staging its entries after the last byte (which writes nothing to the
 * spool). Another replica's live spool on a shared directory is younger.
 */
export const IMPORT_SPOOL_STALE_MARGIN_MS = 60 * 60_000;

/** The name `createImportSpool` gives its directory (mkdtemp's six-character suffix). */
const SPOOL_DIR_NAME = /^dm-import-[A-Za-z0-9]{6}$/u;

export interface ImportSpool {
  /** The request's private directory; removed by `dispose`. */
  readonly dir: string;
  /** The spooled file inside it. */
  readonly path: string;
  /** Bytes written so far (the archive's size once `spoolRequestBody` is done). */
  readonly bytes: number;
  /** Write `chunk` after the bytes already spooled; one call at a time. */
  append(chunk: Uint8Array): Promise<void>;
  /** Positional reads over the spooled bytes, for `openWorkspaceArchive`. */
  source(): ArchiveByteSource;
  /** Close the file and remove the directory. Idempotent; never throws. */
  dispose(): Promise<void>;
}

export async function createImportSpool(root: string): Promise<ImportSpool> {
  const dir = await mkdtemp(join(root, "dm-import-"));
  const path = join(dir, "archive.zip");
  let handle: FileHandle;
  try {
    handle = await open(path, "wx+", 0o600);
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  let bytes = 0;
  let disposed: Promise<void> | null = null;
  return {
    dir,
    path,
    get bytes() {
      return bytes;
    },
    async append(chunk: Uint8Array): Promise<void> {
      let at = 0;
      while (at < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, at, chunk.byteLength - at, bytes + at);
        at += bytesWritten;
      }
      bytes += chunk.byteLength;
    },
    source(): ArchiveByteSource {
      const size = bytes;
      return {
        size,
        read: async (position, length) => {
          const want = Math.max(0, Math.min(length, size - position));
          const out = Buffer.alloc(want);
          let filled = 0;
          while (filled < want) {
            const { bytesRead } = await handle.read(out, filled, want - filled, position + filled);
            if (bytesRead === 0) break;
            filled += bytesRead;
          }
          return new Uint8Array(out.buffer, out.byteOffset, filled);
        },
      };
    },
    dispose() {
      disposed ??= (async () => {
        await handle.close().catch(() => {});
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      })();
      return disposed;
    },
  };
}

/**
 * Free bytes on the volume that holds `dir`, or null when the platform cannot
 * say (the caller then admits, and a full disk fails the write instead).
 */
export async function spoolFreeBytes(dir: string): Promise<number | null> {
  try {
    const s = await statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/**
 * Remove spool directories under `root` that a killed process left behind:
 * only names `createImportSpool` makes, only real directories, and only when
 * neither the directory nor its archive has changed for `olderThanMs`.
 * Resolves with the names removed; never throws.
 */
export async function sweepStaleImportSpools(
  root: string,
  opts: { olderThanMs: number; now?: () => number }
): Promise<string[]> {
  const now = (opts.now ?? Date.now)();
  const removed: string[] = [];
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!SPOOL_DIR_NAME.test(name)) continue;
    const dir = join(root, name);
    try {
      const own = await lstat(dir);
      if (!own.isDirectory()) continue;
      const archive = await stat(join(dir, "archive.zip")).catch(() => null);
      const newest = Math.max(own.mtimeMs, archive?.mtimeMs ?? 0);
      if (now - newest <= opts.olderThanMs) continue;
      await rm(dir, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // Gone already, or not ours to read: leave it.
    }
  }
  return removed;
}

/**
 * Read and discard what is left of `req`'s body, at most `maxBytes` of it and
 * for at most `maxMs`. Resolves `ended` when the body ended inside the bounds,
 * `cut` when a bound passed first (the caller destroys the socket), `gone`
 * when the client went away. Past `maxBytes` nothing more is read, and `cut`
 * waits until `lingerMs` (at most `maxMs`) has passed since the drain began.
 * Never throws.
 */
export function drainRequestBody(
  req: http.IncomingMessage,
  limits: { maxBytes: number; maxMs: number; lingerMs: number }
): Promise<"ended" | "cut" | "gone"> {
  return new Promise((resolve) => {
    if (req.complete || req.readableEnded) {
      req.resume();
      resolve("ended");
      return;
    }
    if (req.destroyed) {
      resolve("gone");
      return;
    }
    const startedAt = Date.now();
    let drained = 0;
    let settled = false;
    let linger: ReturnType<typeof setTimeout> | undefined;
    const done = (how: "ended" | "cut" | "gone"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(linger);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onGone);
      req.off("error", onGone);
      req.off("close", onGone);
      resolve(how);
    };
    const onData = (chunk: Buffer): void => {
      if (linger !== undefined) return;
      drained += chunk.byteLength;
      if (drained <= limits.maxBytes) return;
      // Stop reading: the client's sends back up, and nothing resets yet.
      req.pause();
      const left = Math.min(limits.lingerMs, limits.maxMs) - (Date.now() - startedAt);
      linger = setTimeout(() => done("cut"), Math.max(0, left));
      linger.unref?.();
    };
    const onEnd = (): void => done("ended");
    const onGone = (): void => done(req.complete ? "ended" : "gone");
    const timer = setTimeout(() => done("cut"), limits.maxMs);
    timer.unref?.();
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("aborted", onGone);
    req.on("error", onGone);
    req.on("close", onGone);
    req.resume();
  });
}

export type SpoolOutcome =
  | { ok: true; bytes: number }
  /** The body passed `maxBytes`; the request is paused, nothing past the cap was kept. */
  | { ok: false; why: "too_large" }
  /** No bytes for the stall window, or the absolute cap passed. */
  | { ok: false; why: "stalled" }
  /** The client went away (or the request errored) before the body ended. */
  | { ok: false; why: "gone" }
  /** The spool volume is full, or down to its headroom floor. */
  | { ok: false; why: "no_room" }
  | { ok: false; why: "write_failed"; error: unknown };

/**
 * Write `req`'s body to `spool`, a chunk at a time: the request is paused
 * while each chunk's write lands, so the socket's own backpressure holds the
 * client and nothing here keeps more than one chunk. Settles exactly once; on
 * any refusal the request stays paused and the caller decides how to answer.
 */
export function spoolRequestBody(
  req: http.IncomingMessage,
  spool: ImportSpool,
  opts: {
    maxBytes: number;
    stallMs: number;
    maxMs: number;
    gone: AbortSignal;
    /**
     * Re-read the volume's free space after every `everyBytes` spooled and
     * stop at `floorBytes` (`no_room`), before the next chunk is read. A
     * `freeBytes` of null (the platform cannot say) admits.
     */
    room?: { freeBytes: () => Promise<number | null>; floorBytes: number; everyBytes: number };
  }
): Promise<SpoolOutcome> {
  return new Promise<SpoolOutcome>((resolve) => {
    let total = 0;
    let sinceRoomCheck = 0;
    let settled = false;
    const startedAt = Date.now();
    let lastProgressAt = startedAt;
    let watchdog: ReturnType<typeof setTimeout> | undefined;

    const finish = (outcome: SpoolOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onGone);
      req.off("error", onGone);
      opts.gone.removeEventListener("abort", onGone);
      if (!outcome.ok) req.pause();
      resolve(outcome);
    };
    // The write of the last chunk may still be landing: a stream that has
    // seen its end emits `end` even while paused, so the body is complete
    // only once that write is.
    let writing: Promise<void> = Promise.resolve();
    const onGone = (): void => finish({ ok: false, why: "gone" });
    const onEnd = (): void => {
      void writing.then(() => finish({ ok: true, bytes: total }));
    };
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      lastProgressAt = Date.now();
      total += chunk.byteLength;
      if (total > opts.maxBytes) {
        finish({ ok: false, why: "too_large" });
        return;
      }
      req.pause();
      writing = spool.append(chunk).then(
        async () => {
          if (settled) return;
          lastProgressAt = Date.now();
          const room = opts.room;
          if (room !== undefined) {
            sinceRoomCheck += chunk.byteLength;
            if (sinceRoomCheck >= room.everyBytes) {
              sinceRoomCheck = 0;
              const free = await room.freeBytes().catch(() => null);
              if (settled) return;
              // The next interval is written before the next check, so it must fit
              // above the floor too: the floor is never crossed, not merely noticed.
              if (free !== null && free < room.floorBytes + room.everyBytes) {
                finish({ ok: false, why: "no_room" });
                return;
              }
            }
          }
          req.resume();
        },
        (error: unknown) => {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          finish(code === "ENOSPC" || code === "EDQUOT" ? { ok: false, why: "no_room" } : { ok: false, why: "write_failed", error });
        }
      );
    };
    const watch = (): void => {
      if (settled) return;
      const now = Date.now();
      const left = Math.min(opts.stallMs - (now - lastProgressAt), opts.maxMs - (now - startedAt));
      if (left <= 0) {
        finish({ ok: false, why: "stalled" });
        return;
      }
      watchdog = setTimeout(watch, left);
      watchdog.unref?.();
    };

    if (opts.gone.aborted || req.destroyed) {
      finish({ ok: false, why: "gone" });
      return;
    }
    if (req.readableEnded) {
      finish({ ok: true, bytes: 0 });
      return;
    }
    opts.gone.addEventListener("abort", onGone, { once: true });
    req.on("aborted", onGone);
    req.on("error", onGone);
    req.on("end", onEnd);
    req.on("data", onData);
    watch();
    req.resume();
  });
}
