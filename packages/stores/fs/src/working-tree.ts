// ---------------------------------------------------------------------------
// The fs store's working tree: applying a commit's changes to the user's
// folder, the write-intent record (`pending.json`) that makes a crash
// mid-write recoverable, and the roll-forward that recovery runs.
//
// Commit order (inside the kit's critical section):
//   blobs (fsync) → pending.json (intent) → log line (COMMIT POINT) → folder writes → pending.json removed.
// Each folder write that lands is recorded in `pending.done` (one line per path,
// tagged with the intent's id), so recovery never re-applies a write that already
// landed: a new file the user deleted after it was written stays deleted.
// A crash before the log line leaves the folder untouched (the intent is
// discarded); a crash after it is rolled forward per path, but only where the
// disk still agrees with the PARENT — anything else is a user edit made after
// the crash, and the disk wins (adoption records it).
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { mkdir, open, readFile, realpath, rmdir, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { isRefusedSyncLocation } from "@draftmesh/contracts";
import { isValidPath, sha256Hex } from "@draftmesh/store-kit";
import type { StoreLog, TreeEntry } from "@draftmesh/store-kit";
import { fsyncDir, writeFileAtomic } from "./fs-layer.js";
import type { StatIndex, StatKey } from "./scan-types.js";

const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const keyOf = (st: Pick<Stats, "size" | "mtimeMs" | "ino">): StatKey => ({ size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
const sameKey = (a: StatKey, b: StatKey): boolean => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;

/** [path, the entry the commit writes (null = deleted), the parent's sha256 at that path (null = absent)]. */
export type IntentEntry = [string, TreeEntry | null, string | null];

export interface Intent {
  commitId: string;
  /** Set by writeIntent: tags this record's lines in `pending.done`. */
  id?: string;
  changes: IntentEntry[];
  /** Entries of an EARLIER commit whose tree write failed and is still owed (same disk-agrees-with-parent rule). */
  carried?: IntentEntry[];
}

/** Test seam: a simulated process crash at a point of the commit sequence. */
export class SimulatedCrash extends Error {
  constructor(at: string) {
    super(`fs store: simulated crash (${at})`);
    this.name = "SimulatedCrash";
  }
}

const errCode = (err: unknown): string | undefined =>
  typeof err === "object" && err !== null ? ((err as { code?: unknown }).code as string | undefined) : undefined;

/** A path the folder may hold as itself: valid, and never a dot segment / refused location. */
export function isFolderPath(path: string): boolean {
  return isValidPath(path) && !isRefusedSyncLocation(path);
}

function isTreeEntry(x: unknown): x is TreeEntry {
  if (typeof x !== "object" || x === null) return false;
  const e = x as Record<string, unknown>;
  return (
    typeof e.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(e.sha256) &&
    typeof e.bytes === "number" &&
    (e.enc === "utf8" || e.enc === "binary")
  );
}

function parseEntries(x: unknown): IntentEntry[] | null {
  if (!Array.isArray(x)) return null;
  const out: IntentEntry[] = [];
  for (const row of x) {
    if (!Array.isArray(row) || row.length !== 3) return null;
    const [path, entry, parent] = row as unknown[];
    if (typeof path !== "string" || !isFolderPath(path)) return null;
    if (entry !== null && !isTreeEntry(entry)) return null;
    if (parent !== null && (typeof parent !== "string" || !/^[0-9a-f]{64}$/.test(parent))) return null;
    out.push([path, entry as TreeEntry | null, parent as string | null]);
  }
  return out;
}

export interface WorkingTreeOptions {
  /** realpath of the working-tree root. */
  root: string;
  versionsDir: string;
  index: StatIndex;
  log: StoreLog;
  getBlob(sha256: string): Promise<Uint8Array | null>;
}

export interface ApplyOptions {
  /** "force": write the commit's bytes (in-process). "recover": only where the disk still holds the parent's bytes. */
  mode: "force" | "recover";
  /** Test seam: throw SimulatedCrash after the first of several file writes. */
  crashAfterFirstWrite?: boolean;
}

export interface WorkingTree {
  readonly root: string;
  writeIntent(intent: Intent): Promise<void>;
  /** The record, with the paths `pending.done` says already landed under it. */
  readIntent(): Promise<(Intent & { done: ReadonlySet<string> }) | null>;
  clearIntent(): Promise<void>;
  /** Apply entries to the folder. Returns the paths whose write/removal failed (the intent must be kept). */
  apply(entries: readonly IntentEntry[], opts: ApplyOptions): Promise<string[]>;
  /** The regular file at path hashed through one fd (null: absent; "other": not a file, unreadable, or changed while read). */
  fileState(path: string): Promise<{ sha256: string; key: StatKey } | null | "other">;
}

export function createWorkingTree(opts: WorkingTreeOptions): WorkingTree {
  const { root, versionsDir, index, log } = opts;
  const pendingPath = join(versionsDir, "pending.json");
  const donePath = join(versionsDir, "pending.done");
  /** The id of the intent record on disk (null: none, or one written before ids). */
  let activeId: string | null = null;
  const loggedOutside = new Set<string>();

  const abs = (path: string): string => join(root, ...path.split("/"));
  const inside = (real: string): boolean => real === root || real.startsWith(root + sep);

  /** The realpath of the nearest existing ancestor directory of `path` is inside root. */
  async function contained(path: string): Promise<boolean> {
    let dir = dirname(abs(path));
    for (;;) {
      try {
        const real = await realpath(dir);
        return inside(real);
      } catch (err) {
        if (errCode(err) !== "ENOENT" && errCode(err) !== "ENOTDIR") return false;
        const up = dirname(dir);
        if (up === dir) return false;
        dir = up;
      }
    }
  }

  function outside(path: string): void {
    if (loggedOutside.has(path)) return;
    loggedOutside.add(path);
    log(`store: skipped "${path}" — its folder resolves outside the workspace folder`);
  }

  /**
   * The regular file at path, hashed through one fd: its sha256 and the StatKey taken from that fd before the
   * read. null when absent; "other" for a directory / symlink / unreadable, or a file that changed while read.
   */
  async function diskState(path: string): Promise<{ sha256: string; key: StatKey } | null | "other"> {
    let fh: FileHandle;
    try {
      fh = await open(abs(path), OPEN_FLAGS);
    } catch (err) {
      if (errCode(err) === "ENOENT" || errCode(err) === "ENOTDIR") return null;
      return "other";
    }
    try {
      const before = await fh.stat();
      if (!before.isFile()) return "other";
      const buf = await fh.readFile();
      const after = await fh.stat();
      const key = keyOf(before);
      if (!sameKey(key, keyOf(after)) || buf.byteLength !== before.size) return "other";
      return { sha256: sha256Hex(buf), key };
    } catch {
      return "other";
    } finally {
      await fh.close().catch(() => {});
    }
  }

  async function diskSha(path: string): Promise<string | null | "other"> {
    const d = await diskState(path);
    return d === null || d === "other" ? d : d.sha256;
  }

  /**
   * Record `sha256` at path only while the path still has the StatKey of the bytes DraftMesh wrote or read.
   * An outside write in between leaves no entry, so the next scan reads the file instead of trusting it.
   */
  async function record(path: string, sha256: string, key: StatKey): Promise<void> {
    try {
      const st = await stat(abs(path));
      if (sameKey(keyOf(st), key)) {
        index.set(path, { stat: key, sha256 });
        return;
      }
    } catch {
      // gone: nothing to record
    }
    index.delete(path);
  }

  async function pruneEmptyParents(path: string): Promise<void> {
    let dir = dirname(abs(path));
    while (dir !== root && dir.startsWith(root + sep)) {
      try {
        await rmdir(dir);
      } catch {
        return; // not empty, gone, or not ours to remove
      }
      dir = dirname(dir);
    }
  }

  async function remove(path: string, parentSha: string | null, mode: ApplyOptions["mode"]): Promise<boolean> {
    if (mode === "recover") {
      const now = await diskSha(path);
      if (now === null) {
        index.delete(path);
        return true;
      }
      if (now !== parentSha) return true; // a user edit since: the disk wins
    }
    try {
      await unlink(abs(path));
    } catch (err) {
      if (errCode(err) !== "ENOENT") throw err;
    }
    index.delete(path);
    await pruneEmptyParents(path);
    return true;
  }

  async function write(path: string, entry: TreeEntry, parentSha: string | null, mode: ApplyOptions["mode"]): Promise<void> {
    if (mode === "recover") {
      const state = await diskState(path);
      if (state !== null && state !== "other" && state.sha256 === entry.sha256) {
        await record(path, entry.sha256, state.key);
        return; // already the new bytes
      }
      const now = state === null || state === "other" ? state : state.sha256;
      // Only where the disk still holds the parent's bytes (null === null: a new file). Anything else is a
      // user edit since — including a deletion of a file the parent had: the disk wins (adoption records it).
      if (now !== parentSha) return;
    }
    const bytes = await opts.getBlob(entry.sha256);
    if (bytes === null) throw new Error(`store: no blob ${entry.sha256} for "${path}"`);
    const target = abs(path);
    const dir = dirname(target);
    await mkdir(dir, { recursive: true });
    // Re-check after mkdir: a folder created under a symlink would resolve elsewhere.
    if (!inside(await realpath(dir))) throw new Error(`store: "${path}" resolves outside the workspace folder`);
    const written = await writeFileAtomic(dir, ".dm-tmp-", target, bytes);
    await fsyncDir(dir);
    await record(path, entry.sha256, written);
  }

  /**
   * Record that the row for `path` has landed under the current intent. Best effort: a row left unrecorded
   * falls back to the disk-agrees-with-parent rule on recovery.
   */
  async function markDone(path: string): Promise<void> {
    if (activeId === null) return;
    let fh: FileHandle | null = null;
    try {
      fh = await open(donePath, "a", 0o644);
      await fh.write(`${JSON.stringify([activeId, path])}\n`);
      await fh.sync();
    } catch (err) {
      log(`store: could not record the folder write of "${path}": ${errCode(err) ?? "error"}`);
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  async function readDone(id: string): Promise<Set<string>> {
    const out = new Set<string>();
    let text: string;
    try {
      text = await readFile(donePath, "utf8");
    } catch {
      return out;
    }
    for (const line of text.split("\n")) {
      try {
        const v = JSON.parse(line) as unknown;
        if (Array.isArray(v) && v.length === 2 && v[0] === id && typeof v[1] === "string") out.add(v[1]);
      } catch {
        // a torn last line (or an empty one): ignored
      }
    }
    return out;
  }

  return {
    root,
    fileState: diskState,
    async writeIntent(intent) {
      const id = randomBytes(8).toString("hex");
      const record: Intent = { ...intent, id };
      await writeFileAtomic(versionsDir, ".pending-", pendingPath, Buffer.from(JSON.stringify(record), "utf8"));
      await fsyncDir(versionsDir);
      activeId = id;
      // The lines of the record this one replaced no longer match its id; drop them.
      await unlink(donePath).catch(() => {});
    },
    async readIntent() {
      let text: string;
      try {
        text = await readFile(pendingPath, "utf8");
      } catch (err) {
        if (errCode(err) === "ENOENT") return null;
        throw err;
      }
      try {
        const v = JSON.parse(text) as Record<string, unknown>;
        const changes = parseEntries(v.changes);
        const carried = v.carried === undefined ? [] : parseEntries(v.carried);
        if (typeof v.commitId !== "string" || changes === null || carried === null) throw new Error("shape");
        const id = typeof v.id === "string" && v.id.length > 0 ? v.id : null;
        activeId = id;
        const done = id === null ? new Set<string>() : await readDone(id);
        return { commitId: v.commitId, ...(id !== null ? { id } : {}), changes, ...(carried.length > 0 ? { carried } : {}), done };
      } catch {
        log("store: discarded an unreadable write-intent record (pending.json)");
        await unlink(pendingPath).catch(() => {});
        return null;
      }
    },
    async clearIntent() {
      await unlink(pendingPath).catch((err: unknown) => {
        if (errCode(err) !== "ENOENT") throw err;
      });
      activeId = null;
      await unlink(donePath).catch(() => {});
      await fsyncDir(versionsDir);
    },
    async apply(entries, applyOpts) {
      const failed: string[] = [];
      const deletions = entries.filter((e) => e[1] === null);
      const writes = entries.filter((e) => e[1] !== null);
      for (const [path, , parentSha] of deletions) {
        if (!isFolderPath(path)) continue;
        if (!(await contained(path))) {
          outside(path);
          continue;
        }
        try {
          await remove(path, parentSha, applyOpts.mode);
        } catch (err) {
          failed.push(path);
          log(`store: could not remove "${path}" from the folder: ${errCode(err) ?? "error"}`);
          continue;
        }
        await markDone(path);
      }
      let written = 0;
      for (const [path, entry, parentSha] of writes) {
        if (!isFolderPath(path)) continue;
        if (!(await contained(path))) {
          outside(path);
          continue;
        }
        try {
          await write(path, entry!, parentSha, applyOpts.mode);
        } catch (err) {
          failed.push(path);
          log(`store: could not write "${path}" to the folder: ${errCode(err) ?? (err instanceof Error ? err.message : "error")}`);
          continue;
        }
        await markDone(path);
        written++;
        if (applyOpts.crashAfterFirstWrite === true && written === 1 && writes.length > 1) {
          throw new SimulatedCrash("mid-tree");
        }
      }
      return failed;
    },
  };
}
