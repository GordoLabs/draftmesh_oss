// ---------------------------------------------------------------------------
// The fs store's CommitGraphLayer (p3-interfaces §5): history kept under
// `<root>/.draftmesh/versions/`.
//
//   log.jsonl            one encodeStoredCommit line per commit, append-only, fsync'd.
//                        HEAD = the last complete line; its token = the log's byte length.
//   objects/<aa>/<sha>   content-addressed blobs (file bytes and tree manifests).
//   lock                 {"pid","startedAt"}: one DraftMesh process per folder. Its holder rewrites
//                        the same bytes every couple of seconds (the heartbeat) and before each publish.
//   log.cut              present only after an append failed and could not be cut back: the byte
//                        length the log is cut to at the next open (that append never happened).
//
// The log is loaded once at open and indexed in memory; this process is the
// only writer (the lock), so publishHead's compare-and-set is an in-memory
// check and a lost race can only be a bug. Appending the log line (and its
// fsync) is the commit point.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, mkdir, open, readFile, readdir, rename, rm, stat, truncate, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  COMMIT_ID,
  SHA256_HEX,
  StoreOpenError,
  decodeStoredCommit,
  encodeStoredCommit,
  sha256Hex,
} from "@draftmesh/store-kit";
import type { CommitGraphLayer, HeadRecord, PublishResult, StoreLog, StoredCommit } from "@draftmesh/store-kit";

export const VERSIONS_DIR = join(".draftmesh", "versions");

export interface FsLayer extends CommitGraphLayer {
  readonly versionsDir: string;
  /** True when `id` is a line of the history file (published), not merely stored and pending. */
  isPublished(id: string): boolean;
  /** Close the append handle and release the folder lock (only if it is still ours). Idempotent. */
  close(): Promise<void>;
}

export interface FsLayerOptions {
  /** The working-tree root (already resolved; the layer lives at <root>/.draftmesh/versions). */
  root: string;
  log: StoreLog;
  /** Test seam: runs right after a log line is appended and fsync'd (crash injection). */
  afterLogAppended?(): void;
}

const errCode = (err: unknown): string | undefined =>
  typeof err === "object" && err !== null ? ((err as { code?: unknown }).code as string | undefined) : undefined;

const randomSuffix = (): string => randomBytes(8).toString("hex");

/** fsync a directory so a rename/create inside it is durable. Best effort: some platforms refuse. */
export async function fsyncDir(dir: string): Promise<void> {
  let fh: FileHandle | null = null;
  try {
    fh = await open(dir, fsConstants.O_RDONLY);
    await fh.sync();
  } catch {
    // EISDIR / EINVAL / EPERM on platforms that cannot fsync a directory.
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function writeAll(fh: FileHandle, buf: Buffer): Promise<void> {
  let off = 0;
  while (off < buf.byteLength) {
    const { bytesWritten } = await fh.write(buf, off, buf.byteLength - off);
    if (bytesWritten <= 0) throw new Error("store: short write");
    off += bytesWritten;
  }
}

/**
 * Write bytes to `target` atomically: a temp file in `tmpDir`, fsync, rename. Resolves the temp file's
 * {size, mtimeMs, ino} taken from its fd before the rename (a rename keeps all three), so a caller can tell
 * whether the path still holds exactly what was written.
 */
export async function writeFileAtomic(
  tmpDir: string,
  tmpPrefix: string,
  target: string,
  bytes: Uint8Array
): Promise<{ size: number; mtimeMs: number; ino: number }> {
  const tmp = join(tmpDir, `${tmpPrefix}${randomSuffix()}`);
  let fh: FileHandle | null = null;
  try {
    fh = await open(tmp, "wx", 0o644);
    await writeAll(fh, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    await fh.sync();
    const st = await fh.stat();
    await fh.close();
    fh = null;
    await rename(tmp, target);
    return { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
  } catch (err) {
    await fh?.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return errCode(err) === "EPERM";
  }
}

interface LockRecord {
  pid: number;
  startedAt: number;
}

function parseLock(text: string): LockRecord | null {
  try {
    const v = JSON.parse(text) as unknown;
    if (typeof v !== "object" || v === null) return null;
    const { pid, startedAt } = v as { pid?: unknown; startedAt?: unknown };
    if (typeof pid !== "number" || typeof startedAt !== "number") return null;
    return { pid, startedAt };
  } catch {
    return null;
  }
}

/** A lock record that cannot be parsed is treated as held (a writer mid-create) for this long after its mtime. */
const LOCK_GRACE_MS = 5000;

/**
 * A server in a container is always pid 1, so a lock left by a killed container names the pid of the very
 * server reading it: the pid alone cannot tell a leftover from a live server in another container on the
 * same volume. The holder therefore rewrites its lock every `heartbeatMs`, and a lock naming our own pid
 * that this process does not hold is a leftover only once it has gone untouched for `observeMs`. Watching
 * for a change, not comparing the mtime with our clock, keeps clock differences out of it.
 */
export interface LockTiming {
  heartbeatMs: number;
  observeMs: number;
  pollMs: number;
}
const LOCK_TIMING: LockTiming = { heartbeatMs: 2000, observeMs: 8000, pollMs: 500 };

interface HeldLock {
  /** The record this process wrote. Empty while the lock is still being taken. */
  text: string;
  /** Another server's record was seen at the path. Permanent: what we loaded may be out of date. */
  lost: boolean;
  released: boolean;
  beat: ReturnType<typeof setInterval> | null;
  /** The last check started; the next one, and the release, wait for it. */
  checking: Promise<unknown>;
}

/** The locks this process holds or is taking, by lock path. */
const ownLocks = new Map<string, HeldLock>();

const LOCK_SETTLE_TRIES = 40;
const LOCK_SETTLE_MS = 25;

/**
 * Whether the lock at the path is still ours; if so, beat it. The bytes are rewritten rather than the
 * times set, because a mount can refuse explicit times on a file it lets us write. A contender may move
 * our lock aside for a moment (see acquireFolderLock) and put back a copy, so this goes by path, not by
 * an open handle, and puts a missing lock back itself unless another server took the name first.
 */
async function checkHeldLock(own: HeldLock, versionsDir: string, lockPath: string): Promise<boolean> {
  for (let i = 0; i < LOCK_SETTLE_TRIES; i++) {
    if (own.lost || own.released) return false;
    let fh: FileHandle | null = null;
    try {
      fh = await open(lockPath, "r+");
      const text = await fh.readFile("utf8");
      if (text === own.text) {
        await fh.write(Buffer.from(text, "utf8"), 0, null, 0);
        return true;
      }
      if (parseLock(text) !== null) {
        own.lost = true;
        return false;
      }
      // Half-written: someone is creating it or putting it back.
    } catch (err) {
      if (errCode(err) !== "ENOENT") throw err;
      try {
        await createLockExclusive(versionsDir, lockPath, own.text);
        return true;
      } catch (createErr) {
        if (errCode(createErr) !== "EEXIST") throw createErr;
      }
    } finally {
      await fh?.close().catch(() => {});
    }
    await new Promise<void>((resolve) => setTimeout(resolve, LOCK_SETTLE_MS));
  }
  throw new Error("store: the workspace folder's lock cannot be read");
}

/** Whether this process still holds the folder's lock (and beat it). Checks run one at a time. */
export function confirmFolderLock(versionsDir: string): Promise<boolean> {
  const lockPath = join(versionsDir, "lock");
  const own = ownLocks.get(lockPath);
  if (own === undefined) return Promise.resolve(false);
  const check = own.checking.then(() => checkHeldLock(own, versionsDir, lockPath));
  own.checking = check.catch(() => {});
  return check;
}

function startHeartbeat(versionsDir: string, everyMs: number): ReturnType<typeof setInterval> {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void confirmFolderLock(versionsDir)
      .catch(() => {}) // the next beat, or the next publish, tries again
      .finally(() => {
        busy = false;
      });
  }, everyMs);
  timer.unref();
  return timer;
}

/** Whether the lock stays exactly as it was (same bytes, same mtime) for `timing.observeMs`. */
async function lockUntouched(lockPath: string, text: string, mtimeMs: number, timing: LockTiming): Promise<boolean> {
  for (let waited = 0; waited < timing.observeMs; waited += timing.pollMs) {
    await new Promise<void>((resolve) => setTimeout(resolve, timing.pollMs));
    if ((await stat(lockPath)).mtimeMs !== mtimeMs) return false;
    if ((await readFile(lockPath, "utf8")) !== text) return false;
  }
  return true;
}

const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"]);

/**
 * Create `lockPath` holding exactly `text`, failing with EEXIST when it exists. The record is written and
 * fsync'd under a temp name first and link()ed into place, so no reader ever sees a half-written lock.
 * (A volume without hard links falls back to an exclusive create.)
 */
async function createLockExclusive(versionsDir: string, lockPath: string, text: string): Promise<void> {
  const tmp = join(versionsDir, `.lock-${randomSuffix()}`);
  let fh: FileHandle | null = null;
  try {
    fh = await open(tmp, "wx", 0o644);
    await writeAll(fh, Buffer.from(text, "utf8"));
    await fh.sync();
    await fh.close();
    fh = null;
    try {
      await link(tmp, lockPath);
    } catch (err) {
      if (!LINK_UNSUPPORTED.has(errCode(err) ?? "")) throw err;
      await writeFile(lockPath, text, { flag: "wx", mode: 0o644 });
    }
  } finally {
    await fh?.close().catch(() => {});
    await unlink(tmp).catch(() => {});
  }
}

/**
 * Take `<versions>/lock` for this process, or refuse with location_in_use.
 *
 * A dead holder's record is taken over atomically: the stale lock is RENAMED to a unique name (only one
 * contender can move a given file), and its moved bytes are compared with the record judged dead. A
 * mismatch means a racing contender had already replaced it with its own live record: that record is
 * put back (link, never clobbering) and this attempt starts over — and then sees a live holder.
 */
export async function acquireFolderLock(
  versionsDir: string,
  root: string,
  timing: LockTiming = LOCK_TIMING
): Promise<LockRecord> {
  const lockPath = join(versionsDir, "lock");
  if (ownLocks.has(lockPath)) {
    throw new StoreOpenError(
      `${root} is already served by another DraftMesh process (pid ${process.pid}).`,
      "location_in_use"
    );
  }
  // Claimed before the first await, so two opens in this process never judge each other's record.
  const own: HeldLock = { text: "", lost: false, released: false, beat: null, checking: Promise.resolve() };
  ownLocks.set(lockPath, own);
  try {
    const record = await takeFolderLock(versionsDir, lockPath, root, timing);
    own.text = JSON.stringify(record);
    own.beat = startHeartbeat(versionsDir, timing.heartbeatMs);
    return record;
  } catch (err) {
    ownLocks.delete(lockPath);
    throw err;
  }
}

async function takeFolderLock(
  versionsDir: string,
  lockPath: string,
  root: string,
  timing: LockTiming
): Promise<LockRecord> {
  const mine: LockRecord = { pid: process.pid, startedAt: Date.now() };
  const mineText = JSON.stringify(mine);
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await createLockExclusive(versionsDir, lockPath, mineText);
      return mine;
    } catch (err) {
      if (errCode(err) !== "EEXIST") throw err;
    }
    let heldText: string;
    let heldMtimeMs: number;
    try {
      heldText = await readFile(lockPath, "utf8");
      heldMtimeMs = (await stat(lockPath)).mtimeMs;
    } catch (err) {
      if (errCode(err) === "ENOENT") continue; // released between our create and read: try again
      throw err;
    }
    const held = parseLock(heldText);
    let live = held !== null && pidAlive(held.pid);
    if (held !== null && held.pid === process.pid) {
      // Our pid, but not our lock (acquireFolderLock checked): see LockTiming.
      try {
        live = !(await lockUntouched(lockPath, heldText, heldMtimeMs, timing));
      } catch (err) {
        if (errCode(err) === "ENOENT") continue; // released while we watched: try again
        throw err;
      }
    }
    if (held !== null && live) {
      throw new StoreOpenError(
        `${root} is already served by another DraftMesh process (pid ${held.pid}).`,
        "location_in_use"
      );
    }
    // Unreadable and recent: a writer may still be creating it (an older DraftMesh wrote it in place). Held.
    if (held === null && Date.now() - heldMtimeMs < LOCK_GRACE_MS) break;
    // A dead (or long-unreadable) holder: move its record aside, then check what was moved.
    const aside = join(versionsDir, `.lock-stale-${randomSuffix()}`);
    try {
      await rename(lockPath, aside);
    } catch (err) {
      if (errCode(err) === "ENOENT") continue; // another contender moved it first
      throw err;
    }
    let moved: string | null = null;
    try {
      moved = await readFile(aside, "utf8");
    } catch {
      moved = null;
    }
    if (moved !== heldText) {
      // Not (provably) the record judged dead: a contender's fresh lock, perhaps. Put it back (never over
      // another) and re-check. If it cannot be put back, the moved file is left where it is — never deleted
      // unchecked — and this open refuses: another process may hold the folder.
      let restored = false;
      try {
        await link(aside, lockPath);
        restored = true;
      } catch (err) {
        if (moved !== null && LINK_UNSUPPORTED.has(errCode(err) ?? "")) {
          restored = await writeFile(lockPath, moved, { flag: "wx", mode: 0o644 }).then(() => true, () => false);
        }
      }
      if (!restored) {
        throw new StoreOpenError(`${root} is already served by another DraftMesh process.`, "location_in_use");
      }
    }
    await unlink(aside).catch(() => {});
  }
  throw new StoreOpenError(`${root} is already served by another DraftMesh process.`, "location_in_use");
}

/** Remove the lock only when it still holds our record. */
export async function releaseFolderLock(versionsDir: string, mine: LockRecord): Promise<void> {
  const lockPath = join(versionsDir, "lock");
  const own = ownLocks.get(lockPath);
  if (own !== undefined) {
    // A check still running could put the lock back after the unlink below.
    own.released = true;
    if (own.beat !== null) clearInterval(own.beat);
    await own.checking;
  }
  try {
    const held = parseLock(await readFile(lockPath, "utf8"));
    if (held === null || held.pid !== mine.pid || held.startedAt !== mine.startedAt) return;
    await unlink(lockPath);
  } catch {
    // Already gone, or unreadable: nothing of ours to release.
  } finally {
    ownLocks.delete(lockPath);
  }
}

function damaged(line: number): StoreOpenError {
  return new StoreOpenError(
    `The DraftMesh history file is damaged at line ${line}; restore it from backup or move .draftmesh/versions aside.`,
    "misconfigured"
  );
}

interface LoadedLog {
  ids: string[];
  commits: Map<string, StoredCommit>;
  size: number;
}

/**
 * Apply `log.cut` (left by an append that failed and could not be cut back in process): cut the log back to
 * the length it records, durably, then remove the marker — before the log is parsed or appended to, so a
 * marker can never cut off a later commit. A marker past the end of the log is just removed.
 */
async function applyCutMarker(versionsDir: string, logPath: string, log: StoreLog): Promise<void> {
  const cutPath = join(versionsDir, "log.cut");
  let text: string;
  try {
    text = await readFile(cutPath, "utf8");
  } catch (err) {
    if (errCode(err) === "ENOENT") return;
    throw err;
  }
  const want = /^\d+$/.test(text.trim()) ? Number(text.trim()) : null;
  let have: number;
  try {
    have = (await stat(logPath)).size;
  } catch (err) {
    if (errCode(err) !== "ENOENT") throw err;
    have = 0;
  }
  if (want !== null && Number.isSafeInteger(want) && want < have) {
    const fh = await open(logPath, "r+");
    try {
      await fh.truncate(want);
      await fh.sync();
    } finally {
      await fh.close().catch(() => {});
    }
    log(`store: removed a history line whose save had been reported as failed (${have - want} bytes)`);
  }
  await unlink(cutPath);
  await fsyncDir(versionsDir);
}

/** Read and validate log.jsonl, truncating a torn last line. */
async function loadLog(logPath: string, log: StoreLog): Promise<LoadedLog> {
  let buf: Buffer;
  try {
    buf = await readFile(logPath);
  } catch (err) {
    if (errCode(err) === "ENOENT") return { ids: [], commits: new Map(), size: 0 };
    throw err;
  }
  const ids: string[] = [];
  const commits = new Map<string, StoredCommit>();
  let good = 0; // byte length of the validated prefix
  let start = 0;
  let lineNo = 0;
  while (start < buf.byteLength) {
    lineNo++;
    const nl = buf.indexOf(0x0a, start);
    const isLast = nl === -1 || nl === buf.byteLength - 1;
    if (nl === -1) {
      // A torn last line (no trailing newline): the append never completed.
      log(`store: dropped a torn last line (line ${lineNo}) from the history file`);
      break;
    }
    let commit: StoredCommit | null = null;
    try {
      commit = decodeStoredCommit(buf.subarray(start, nl).toString("utf8"));
    } catch {
      commit = null;
    }
    if (commit === null) {
      if (isLast) {
        log(`store: dropped an unreadable last line (line ${lineNo}) from the history file`);
        break;
      }
      throw damaged(lineNo);
    }
    const prev = ids.length === 0 ? null : ids[ids.length - 1]!;
    if (commit.parent !== prev || commit.seq !== ids.length + 1 || commits.has(commit.id)) throw damaged(lineNo);
    ids.push(commit.id);
    commits.set(commit.id, commit);
    good = nl + 1;
    start = nl + 1;
  }
  if (good < buf.byteLength) await truncate(logPath, good);
  return { ids, commits, size: good };
}

/** Remove temp files a crash left in objects/ (never referenced). */
async function sweepTemps(objectsDir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(objectsDir);
  } catch {
    return;
  }
  await Promise.all(names.filter((n) => n.startsWith(".tmp-")).map((n) => unlink(join(objectsDir, n)).catch(() => {})));
}

/** Open (creating if needed) the layer at <root>/.draftmesh/versions: lock, load, index. */
export async function openFsLayer(opts: FsLayerOptions): Promise<FsLayer> {
  const versionsDir = join(opts.root, VERSIONS_DIR);
  const objectsDir = join(versionsDir, "objects");
  const logPath = join(versionsDir, "log.jsonl");
  await mkdir(objectsDir, { recursive: true });
  const lock = await acquireFolderLock(versionsDir, opts.root);
  let appendFd: FileHandle | null = null;
  let loaded: LoadedLog;
  try {
    await applyCutMarker(versionsDir, logPath, opts.log);
    loaded = await loadLog(logPath, opts.log);
    appendFd = await open(logPath, "a", 0o644);
    await fsyncDir(versionsDir);
    await sweepTemps(objectsDir);
  } catch (err) {
    await appendFd?.close().catch(() => {});
    await releaseFolderLock(versionsDir, lock);
    throw err;
  }

  const { ids, commits } = loaded;
  let size = loaded.size;
  const pending = new Map<string, StoredCommit>();
  let closed: Promise<void> | null = null;
  /** An append failed and could not be cut back: refuse every later publish until reopened. */
  let broken = false;

  const blobPath = (sha: string): string => join(objectsDir, sha.slice(0, 2), sha);
  const currentHead = (): HeadRecord | null => {
    if (ids.length === 0) return null;
    return { commitId: ids[ids.length - 1]!, seq: ids.length, token: String(size) };
  };

  return {
    versionsDir,
    isPublished(id) {
      return commits.has(id);
    },
    async putBlob(sha256, bytes) {
      if (!SHA256_HEX.test(sha256)) throw new Error("store: malformed blob address");
      if (sha256Hex(bytes) !== sha256) throw new Error("store: blob bytes do not match their address");
      const target = blobPath(sha256);
      try {
        await stat(target);
        return;
      } catch (err) {
        if (errCode(err) !== "ENOENT") throw err;
      }
      const dir = join(objectsDir, sha256.slice(0, 2));
      await mkdir(dir, { recursive: true });
      await writeFileAtomic(objectsDir, ".tmp-", target, bytes);
      await fsyncDir(dir);
    },
    async getBlob(sha256) {
      if (!SHA256_HEX.test(sha256)) return null;
      let bytes: Buffer;
      try {
        bytes = await readFile(blobPath(sha256));
      } catch (err) {
        if (errCode(err) === "ENOENT") return null;
        throw err;
      }
      if (sha256Hex(bytes) !== sha256) throw new Error(`store: corrupt blob ${sha256}`);
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },
    async hasBlob(sha256) {
      if (!SHA256_HEX.test(sha256)) return false;
      try {
        await stat(blobPath(sha256));
        return true;
      } catch (err) {
        if (errCode(err) === "ENOENT") return false;
        throw err;
      }
    },
    async putCommit(commit) {
      if (!COMMIT_ID.test(commit.id)) throw new Error("store: malformed commit id");
      const held = commits.get(commit.id) ?? pending.get(commit.id);
      if (held !== undefined) {
        if (encodeStoredCommit(held) !== encodeStoredCommit(commit)) {
          throw new Error(`store: commit ${commit.id} already holds other content`);
        }
        return;
      }
      pending.set(commit.id, commit);
    },
    async getCommit(id) {
      return commits.get(id) ?? pending.get(id) ?? null;
    },
    async readHead() {
      return currentHead();
    },
    async publishHead(next, expected): Promise<PublishResult> {
      if (closed !== null || appendFd === null) throw new Error("store: the history file is closed");
      if (broken) {
        throw new Error("store: an earlier append to the history file could not be undone; reopen the workspace to repair it");
      }
      const cur = currentHead();
      if ((expected?.commitId ?? null) !== (cur?.commitId ?? null)) return { ok: false, current: cur };
      const commit = pending.get(next.commitId) ?? null;
      if (commit === null || commit.seq !== next.seq || commit.seq !== ids.length + 1 || commit.parent !== (cur?.commitId ?? null)) {
        throw new Error("store: publishHead names a commit that does not extend HEAD");
      }
      const line = Buffer.from(`${encodeStoredCommit(commit)}\n`, "utf8");
      // Another server may have taken the folder (its lock on a shared volume, see LockTiming), and may even
      // have written and left. Appending to a history we did not load would damage it.
      if (!(await confirmFolderLock(versionsDir)) || (await appendFd.stat()).size !== size) {
        throw new Error("store: another DraftMesh server has used this workspace folder; restart this one to load its changes");
      }
      try {
        await writeAll(appendFd, line);
        await appendFd.sync();
      } catch (err) {
        // The append did not complete (short write, ENOSPC, EIO on fsync): cut the log back to the
        // last complete line, so the next append never lands after a partial or unacknowledged one.
        // If even that fails, no further append is safe until the folder is reopened (loadLog repairs).
        try {
          await appendFd.truncate(size);
          await appendFd.sync();
        } catch {
          broken = true;
          // Record the length to cut back to at the next open, so the line — complete on disk, perhaps —
          // never reappears as a save after the caller was told it failed.
          try {
            await writeFileAtomic(versionsDir, ".cut-", join(versionsDir, "log.cut"), Buffer.from(String(size), "utf8"));
            await fsyncDir(versionsDir);
          } catch {
            throw new Error(
              "store: a write to the history file failed and could not be undone; whether this save was kept is unknown until the workspace is reopened",
              { cause: err }
            );
          }
        }
        throw err;
      }
      size += line.byteLength;
      ids.push(commit.id);
      commits.set(commit.id, commit);
      pending.delete(commit.id);
      opts.afterLogAppended?.();
      return { ok: true, head: currentHead()! };
    },
    close() {
      closed ??= (async () => {
        await appendFd?.close().catch(() => {});
        appendFd = null;
        await releaseFolderLock(versionsDir, lock);
      })();
      return closed;
    },
  };
}

/** True when the volume holding `versionsDir` folds case (`.CaseProbe` is visible as `.caseprobe`). */
export async function probeCaseFolding(versionsDir: string): Promise<boolean> {
  const upper = join(versionsDir, ".CaseProbe");
  const lower = join(versionsDir, ".caseprobe");
  await rm(upper, { force: true });
  await rm(lower, { force: true });
  await writeFile(upper, "");
  try {
    await stat(lower);
    return true;
  } catch {
    return false;
  } finally {
    await rm(upper, { force: true });
  }
}
