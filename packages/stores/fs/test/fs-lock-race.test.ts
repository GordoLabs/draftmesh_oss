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

const { acquireFolderLock } = await import("../src/fs-layer.js");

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
    const results = await Promise.allSettled([acquireFolderLock(v, "/ws"), acquireFolderLock(v, "/ws")]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toBeInstanceOf(StoreOpenError);
    expect((lost[0]!.reason as StoreOpenError).reason).toBe("location_in_use");
  });

  it("a moved-aside lock that cannot be read back is restored, never deleted: a live holder keeps the folder", async () => {
    const v = await versionsDir();
    const lock = join(v, "lock");
    await writeFile(lock, JSON.stringify({ pid: 999_999, startedAt: 1 }));
    // A contender took the dead record over first: the lock this open moves aside is a live one.
    const live = JSON.stringify({ pid: process.pid, startedAt: 42 });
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
    const live = JSON.stringify({ pid: process.pid, startedAt: 42 });
    const third = JSON.stringify({ pid: process.pid, startedAt: 43 });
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
