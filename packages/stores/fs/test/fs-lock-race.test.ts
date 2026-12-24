// The folder lock under a race: two opens judging the same dead record at once must not both win,
// and a lock record that cannot be parsed yet (a writer mid-create) is held, not dead.
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreOpenError } from "@draftmesh/store-kit";

const seam = vi.hoisted(() => ({
  /** Paths whose takeover (unlink / rename-from of the lock) is delayed after the first such call. */
  lockPath: "",
  takeovers: 0,
  /** Runs once, just before the next rename of this path (a contender replacing the lock first). */
  beforeRename: null as null | { path: string; run: () => Promise<void> },
  /** Reads of a moved-aside lock (`.lock-stale-*`) that fail with EIO. */
  failAsideReads: 0,
  /** Runs when such a read fails (before it rejects). */
  onAsideReadFail: null as null | (() => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const delayed = async (p: unknown): Promise<void> => {
    if (seam.lockPath === "" || String(p) !== seam.lockPath) return;
    seam.takeovers++;
    if (seam.takeovers >= 2) await new Promise((r) => setTimeout(r, 30));
  };
  return {
    ...real,
    unlink: async (p: Parameters<typeof real.unlink>[0]) => {
      await delayed(p);
      return real.unlink(p);
    },
    rename: async (a: Parameters<typeof real.rename>[0], b: Parameters<typeof real.rename>[1]) => {
      await delayed(a);
      const hook = seam.beforeRename;
      if (hook !== null && String(a) === hook.path) {
        seam.beforeRename = null;
        await hook.run();
      }
      return real.rename(a, b);
    },
    readFile: (async (p: unknown, ...rest: unknown[]) => {
      if (seam.failAsideReads > 0 && String(p).includes(".lock-stale-")) {
        seam.failAsideReads--;
        await seam.onAsideReadFail?.();
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      return (real.readFile as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof real.readFile,
  };
});

const { acquireFolderLock, confirmFolderLock, releaseFolderLock } = await import("../src/fs-layer.js");

/** A second copy of the module: a server in another container, with the same pid and no shared memory. */
async function otherServer(): Promise<typeof import("../src/fs-layer.js")> {
  vi.resetModules();
  return import("../src/fs-layer.js");
}

const FAST = { heartbeatMs: 20, observeMs: 400, pollMs: 20 };
const inUse = { name: "StoreOpenError", reason: "location_in_use" };
/** A live process that is not this one. */
const LIVE_PID = process.ppid;

const dirs: string[] = [];
afterEach(async () => {
  seam.lockPath = "";
  seam.takeovers = 0;
  seam.beforeRename = null;
  seam.failAsideReads = 0;
  seam.onAsideReadFail = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function versionsDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "dm-fs-lock-"));
  dirs.push(d);
  const v = join(d, ".draftmesh", "versions");
  await mkdir(v, { recursive: true });
  return v;
}

describe("fs layer — folder lock races", () => {
  it("two opens taking over the same dead record: exactly one wins", async () => {
    const v = await versionsDir();
    const lock = join(v, "lock");
    await writeFile(lock, JSON.stringify({ pid: 999_999, startedAt: 1 }));
    seam.lockPath = lock;
    const other = await otherServer();
    const results = await Promise.allSettled([
      acquireFolderLock(v, "/ws", FAST),
      other.acquireFolderLock(v, "/ws", FAST),
    ]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject(inUse);
  });

  it("a moved-aside lock that cannot be read back is restored, never deleted: a live holder keeps the folder", async () => {
    const v = await versionsDir();
    const lock = join(v, "lock");
    await writeFile(lock, JSON.stringify({ pid: 999_999, startedAt: 1 }));
    // A contender took the dead record over first: the lock this open moves aside is a live one.
    const live = JSON.stringify({ pid: LIVE_PID, startedAt: 42 });
    seam.beforeRename = { path: lock, run: () => writeFile(lock, live) };
    seam.failAsideReads = 1;
    const err = await acquireFolderLock(v, "/ws").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreOpenError);
    expect((err as StoreOpenError).reason).toBe("location_in_use");
    expect(await readFile(lock, "utf8")).toBe(live);
  });

  it("a moved-aside lock that cannot be put back (a third holder took the name) refuses, leaving both files", async () => {
    const v = await versionsDir();
    const lock = join(v, "lock");
    await writeFile(lock, JSON.stringify({ pid: 999_999, startedAt: 1 }));
    const live = JSON.stringify({ pid: LIVE_PID, startedAt: 42 });
    const third = JSON.stringify({ pid: LIVE_PID, startedAt: 43 });
    seam.beforeRename = { path: lock, run: () => writeFile(lock, live) };
    seam.failAsideReads = 1;
    // The moved record's read fails, and meanwhile a third holder creates the lock: it cannot be linked back.
    seam.onAsideReadFail = () => writeFile(lock, third, { flag: "wx" });
    const err = await acquireFolderLock(v, "/ws").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreOpenError);
    expect((err as StoreOpenError).reason).toBe("location_in_use");
    expect(await readFile(lock, "utf8")).toBe(third);
    const aside = (await readdir(v)).filter((n) => n.startsWith(".lock-stale-"));
    expect(aside).toHaveLength(1);
    expect(await readFile(join(v, aside[0]!), "utf8")).toBe(live);
  });

  it("an empty (mid-create) lock is held, not dead; a long-empty one is reclaimed", async () => {
    const v = await versionsDir();
    const lock = join(v, "lock");
    await writeFile(lock, "");
    const err = await acquireFolderLock(v, "/ws").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreOpenError);
    expect((err as StoreOpenError).reason).toBe("location_in_use");

    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    const mine = await acquireFolderLock(v, "/ws");
    expect(mine.pid).toBe(process.pid);
  });
});

// In a container the server is always pid 1, so a killed container's lock names the next server's own pid.
describe("fs layer — a lock naming our own pid", () => {
  it("left by a killed server, in the format older versions wrote, is reclaimed", async () => {
    const v = await versionsDir();
    const lock = join(v, "lock");
    await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: 1 }));
    const mine = await acquireFolderLock(v, "/ws", FAST);
    expect(JSON.parse(await readFile(lock, "utf8"))).toEqual(mine);
    expect((await readdir(v)).filter((n) => n.startsWith(".lock-"))).toEqual([]);
    await releaseFolderLock(v, mine);
  });

  it("held by a live server elsewhere is refused and left alone, until that server releases it", async () => {
    const v = await versionsDir();
    const lock = join(v, "lock");
    const other = await otherServer();
    const theirs = await other.acquireFolderLock(v, "/ws", FAST);
    await expect(acquireFolderLock(v, "/ws", FAST)).rejects.toMatchObject(inUse);
    expect(JSON.parse(await readFile(lock, "utf8"))).toEqual(theirs);
    await other.releaseFolderLock(v, theirs);
    const mine = await acquireFolderLock(v, "/ws", FAST);
    expect(mine.pid).toBe(process.pid);
    await releaseFolderLock(v, mine);
  });

  it("released while it is being watched is taken", async () => {
    const v = await versionsDir();
    const lock = join(v, "lock");
    await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: 1 }));
    const opening = acquireFolderLock(v, "/ws", { ...FAST, observeMs: 60_000 });
    await new Promise((r) => setTimeout(r, 100));
    await rm(lock);
    const mine = await opening;
    expect(JSON.parse(await readFile(lock, "utf8"))).toEqual(mine);
    await releaseFolderLock(v, mine);
  });

  it("two servers finding the same leftover: exactly one takes it", async () => {
    const v = await versionsDir();
    await writeFile(join(v, "lock"), JSON.stringify({ pid: process.pid, startedAt: 1 }));
    const other = await otherServer();
    const results = await Promise.allSettled([
      acquireFolderLock(v, "/ws", FAST),
      other.acquireFolderLock(v, "/ws", FAST),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: inUse });
  });

  it("two opens in this process: the second is refused at once, and a release frees the folder", async () => {
    const v = await versionsDir();
    await writeFile(join(v, "lock"), JSON.stringify({ pid: process.pid, startedAt: 1 }));
    const first = acquireFolderLock(v, "/ws", FAST);
    await expect(acquireFolderLock(v, "/ws", FAST)).rejects.toMatchObject(inUse);
    await releaseFolderLock(v, await first);
    await releaseFolderLock(v, await acquireFolderLock(v, "/ws", FAST));
  });

  it("a holder whose lock was moved aside or copied back keeps beating it, so it is still refused to others", async () => {
    const v = await versionsDir();
    const lock = join(v, "lock");
    const mine = await acquireFolderLock(v, "/ws", FAST);
    // What a volume without hard links leaves after a put-back: the same record in a new file.
    await rm(lock);
    await writeFile(lock, JSON.stringify(mine));
    const other = await otherServer();
    await expect(other.acquireFolderLock(v, "/ws", FAST)).rejects.toMatchObject(inUse);
    // Moved aside and not put back: the holder restores it.
    await rm(lock);
    expect(await confirmFolderLock(v)).toBe(true);
    expect(JSON.parse(await readFile(lock, "utf8"))).toEqual(mine);
    await releaseFolderLock(v, mine);
    expect(await readdir(v)).toEqual([]);
  });

  it("a holder that finds another server's lock has lost the folder for good, and leaves that lock alone", async () => {
    const v = await versionsDir();
    const lock = join(v, "lock");
    const mine = await acquireFolderLock(v, "/ws", FAST);
    const theirs = JSON.stringify({ pid: process.pid, startedAt: 7 });
    await writeFile(lock, theirs);
    expect(await confirmFolderLock(v)).toBe(false);
    expect(await readFile(lock, "utf8")).toBe(theirs);
    await rm(lock);
    expect(await confirmFolderLock(v)).toBe(false);
    await releaseFolderLock(v, mine);
    expect(await readdir(v)).toEqual([]);
  });
});
