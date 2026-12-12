// Crash safety: the write-intent record, roll-forward at reopen, retry of an
// in-process folder-write failure, and the case-folding guard. A "crash" is the
// failAt seam; the crashed store is closed (lock released, nothing flushed) and
// a new store is opened on the same folder.
import { chmod, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedStore } from "@draftmesh/store-kit";
import { probeCaseFolding } from "../src/fs-layer.js";
import { openFsStoreForTest } from "../src/index.js";
import type { FsStoreTestOptions } from "../src/index.js";
import { createWorkingTreeScanner } from "../src/scan.js";
import { diskScanner } from "./fake-scanner.js";

const AUTHOR = { name: "Web User", email: "web@draftmesh.internal" };
const dirs: string[] = [];
const stores: OpenedStore[] = [];
const chmodBack: string[] = [];

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "dm-fs-recovery-"));
  dirs.push(d);
  return d;
}

async function openAt(root: string, test: FsStoreTestOptions): Promise<OpenedStore> {
  const store = await openFsStoreForTest(
    { root, durable: true, watch: false, ctx: { workspaceId: "ws", workspaceName: "T", env: {}, log: () => {} } },
    test
  );
  stores.push(store);
  return store;
}

afterEach(async () => {
  for (const p of chmodBack.splice(0)) await chmod(p, 0o755).catch(() => {});
  for (const s of stores.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const pending = (root: string) => join(root, ".draftmesh", "versions", "pending.json");
const exists = (p: string) => stat(p).then(() => true, () => false);
const text = (root: string, path: string) => readFile(join(root, path), "utf8");

/** Seed a.md = "v1" through a healthy store, then close it. */
async function seeded(): Promise<{ root: string; v1: string }> {
  const root = await tmp();
  const s = await openAt(root, { scanner: null });
  const v1 = await s.backend.commit({ files: { "a.md": "v1" }, message: "v1", author: AUTHOR });
  await s.close();
  return { root, v1 };
}

describe("fs store — crash recovery", () => {
  it("after-intent: reopen leaves head and file unchanged and drops the intent", async () => {
    const { root, v1 } = await seeded();
    const crashed = await openAt(root, { scanner: null, failAt: "after-intent" });
    await expect(crashed.backend.commit({ files: { "a.md": "v2" }, message: "v2", author: AUTHOR })).rejects.toThrow(
      "simulated crash"
    );
    expect(await exists(pending(root))).toBe(true);
    await crashed.close();

    const scanner = diskScanner();
    const s = await openAt(root, { scanner });
    expect(await s.backend.head()).toBe(v1);
    expect(await exists(pending(root))).toBe(false);
    expect(await text(root, "a.md")).toBe("v1");
    expect((await s.backend.log()).entries).toHaveLength(1);
  });

  it("after-log: reopen rolls the folder forward and adopts nothing", async () => {
    const { root, v1 } = await seeded();
    const crashed = await openAt(root, { scanner: null, failAt: "after-log" });
    await expect(
      crashed.backend.commit({ files: { "a.md": "v2", "new/b.md": "b" }, message: "v2", author: AUTHOR })
    ).rejects.toThrow("simulated crash");
    expect(await text(root, "a.md")).toBe("v1");
    await crashed.close();

    const s = await openAt(root, { scanner: diskScanner() });
    const { entries } = await s.backend.log();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ message: "v2", authorName: "Web User" });
    expect(entries[1]!.id).toBe(v1);
    expect(await text(root, "a.md")).toBe("v2");
    expect(await text(root, "new/b.md")).toBe("b");
    expect(await exists(pending(root))).toBe(false);
  });

  it("mid-tree: reopen completes every file of the interrupted commit", async () => {
    const root = await tmp();
    const crashed = await openAt(root, { scanner: null, failAt: "mid-tree" });
    const id = await crashed.backend.commit({
      files: { "one.md": "1", "two.md": "2", "three.md": "3" },
      message: "three files",
      author: AUTHOR,
    });
    const onDisk = (await readdir(root)).filter((n) => !n.startsWith("."));
    expect(onDisk.length).toBeLessThan(3);
    await crashed.close();

    const s = await openAt(root, { scanner: diskScanner() });
    expect(await s.backend.head()).toBe(id);
    expect([await text(root, "one.md"), await text(root, "two.md"), await text(root, "three.md")]).toEqual(["1", "2", "3"]);
    expect((await s.backend.log()).entries).toHaveLength(1);
  });

  it("after-log then a user edit before reopen: the user's bytes stay and are adopted after ours", async () => {
    const { root, v1 } = await seeded();
    const crashed = await openAt(root, { scanner: null, failAt: "after-log" });
    await crashed.backend.commit({ files: { "a.md": "v2" }, message: "v2", author: AUTHOR }).catch(() => {});
    await crashed.close();
    await writeFile(join(root, "a.md"), "user edit");

    const s = await openAt(root, { scanner: diskScanner() });
    expect(await text(root, "a.md")).toBe("user edit");
    const { entries } = await s.backend.log();
    expect(entries.map((e) => [e.authorName, e.message])).toEqual([
      ["filesystem", "Changed outside DraftMesh: 1 file(s)"],
      ["Web User", "v2"],
      ["Web User", "v1"],
    ]);
    expect(await s.backend.readFile!(entries[1]!.id, "a.md")).toBe("v2");
    expect(await s.backend.readFile!("main", "a.md")).toBe("user edit");
    expect(entries[2]!.id).toBe(v1);
  });
});

describe("fs store — crash recovery vs a user deletion", () => {
  it("after-log then the user deletes the file before reopen: the deletion stands and is adopted", async () => {
    const { root, v1 } = await seeded();
    const crashed = await openAt(root, { scanner: null, failAt: "after-log" });
    await crashed.backend.commit({ files: { "a.md": "v2" }, message: "v2", author: AUTHOR }).catch(() => {});
    await crashed.close();
    await unlink(join(root, "a.md"));

    const s = await openAt(root, { scanner: createWorkingTreeScanner() });
    expect(await exists(join(root, "a.md"))).toBe(false);
    const { entries } = await s.backend.log();
    expect(entries.map((e) => [e.authorName, e.message])).toEqual([
      ["filesystem", "Deleted outside DraftMesh: 1 file(s)"],
      ["Web User", "v2"],
      ["Web User", "v1"],
    ]);
    expect(entries[2]!.id).toBe(v1);
    expect(await exists(pending(root))).toBe(false);
  });
});

describe("fs store — crash recovery never re-applies a row that already landed", () => {
  it("mid-tree on new files, then the user deletes the one that landed: it stays deleted and is adopted", async () => {
    const { root, v1 } = await seeded();
    const crashed = await openAt(root, { scanner: null, failAt: "mid-tree" });
    const id = await crashed.backend.commit({ files: { "b.md": "b", "c.md": "c" }, message: "two new", author: AUTHOR });
    await crashed.close();
    const landed: string[] = [];
    for (const p of ["b.md", "c.md"]) if (await exists(join(root, p))) landed.push(p);
    expect(landed).toHaveLength(1);
    const [gone] = landed as [string];
    const other = gone === "b.md" ? "c.md" : "b.md";
    await unlink(join(root, gone));

    const s = await openAt(root, { scanner: createWorkingTreeScanner() });
    expect(await exists(join(root, gone))).toBe(false);
    expect(await text(root, other)).toBe(other === "b.md" ? "b" : "c");
    const { entries } = await s.backend.log();
    expect(entries.map((e) => [e.authorName, e.message])).toEqual([
      ["filesystem", "Deleted outside DraftMesh: 1 file(s)"],
      ["Web User", "two new"],
      ["Web User", "v1"],
    ]);
    expect(entries[1]!.id).toBe(id);
    expect(entries[2]!.id).toBe(v1);
    expect(await s.backend.readFile!("main", gone)).toBeNull();
    expect(await exists(pending(root))).toBe(false);
  });

  it("a removal that landed is not redone when the user puts the parent's bytes back before reopen", async () => {
    const { root } = await seeded();
    const crashed = await openAt(root, { scanner: null, failAt: "mid-tree" });
    await crashed.backend.commit({
      files: { "b.md": "b", "c.md": "c" },
      deletePaths: ["a.md"],
      message: "move",
      author: AUTHOR,
    });
    await crashed.close();
    expect(await exists(join(root, "a.md"))).toBe(false);
    await writeFile(join(root, "a.md"), "v1");

    const s = await openAt(root, { scanner: createWorkingTreeScanner() });
    expect(await text(root, "a.md")).toBe("v1");
    expect([await text(root, "b.md"), await text(root, "c.md")]).toEqual(["b", "c"]);
    expect(await s.backend.readFile!("main", "a.md")).toBe("v1");
    expect((await s.backend.log()).entries[0]).toMatchObject({ authorName: "filesystem" });
  });
});

describe("fs store — in-process folder-write failure", () => {
  async function lockedSetup() {
    const root = await tmp();
    const scanner = diskScanner();
    const s = await openAt(root, { scanner, adoptThrottleMs: 0 });
    await s.backend.commit({ files: { "locked/x.md": "x" }, message: "seed", author: AUTHOR });
    await chmod(join(root, "locked"), 0o555);
    chmodBack.push(join(root, "locked"));
    const saved = await s.backend.commit({ files: { "locked/a.md": "the save" }, message: "save", author: AUTHOR });
    expect(await exists(join(root, "locked/a.md"))).toBe(false);
    expect(await exists(pending(root))).toBe(true);
    return { root, s, saved, scanner };
  }

  it("is never adopted back as a revert; the retry writes the file once it can", async () => {
    const { root, s, saved } = await lockedSetup();
    // Retry still fails: the owed path is excluded from adoption, head stays at the save.
    expect(await s.backend.head()).toBe(saved);
    expect((await s.backend.log()).entries[0]!.authorName).toBe("Web User");

    await chmod(join(root, "locked"), 0o755);
    expect(await s.backend.head()).toBe(saved);
    expect(await text(root, "locked/a.md")).toBe("the save");
    expect(await exists(pending(root))).toBe(false);
    expect((await s.backend.log()).entries.map((e) => e.authorName)).toEqual(["Web User", "Web User"]);
  });

  it("an owed write is carried into the next commit's intent and survives a reopen", async () => {
    const { root, s, saved } = await lockedSetup();
    const next = await s.backend.commit({ files: { "other.md": "other" }, message: "next", author: AUTHOR });
    expect(next).not.toBe(saved);
    expect(await exists(pending(root))).toBe(true);
    await s.close();
    await chmod(join(root, "locked"), 0o755);

    const again = await openAt(root, { scanner: diskScanner() });
    expect(await text(root, "locked/a.md")).toBe("the save");
    expect(await text(root, "other.md")).toBe("other");
    expect((await again.backend.log()).entries.map((e) => e.authorName)).toEqual(["Web User", "Web User", "Web User"]);
    expect(await exists(pending(root))).toBe(false);
  });
});

describe("fs store — an owed write outlives an adoption commit", () => {
  async function owedThenAdopted() {
    const root = await tmp();
    const s = await openAt(root, { scanner: createWorkingTreeScanner(), adoptThrottleMs: 0 });
    await s.backend.commit({ files: { "sub/keep.md": "keep" }, message: "seed", author: AUTHOR });
    await chmod(join(root, "sub"), 0o555);
    chmodBack.push(join(root, "sub"));
    const saved = await s.backend.commit({ files: { "sub/p.md": "my saved work" }, message: "save", author: AUTHOR });
    expect(await exists(join(root, "sub/p.md"))).toBe(false);
    // An outside edit, adopted while the write is still owed: HEAD moves to a filesystem commit.
    await writeFile(join(root, "q.md"), "q");
    const adopted = await s.backend.head();
    expect(adopted).not.toBe(saved);
    expect((await s.backend.log()).entries[0]!.authorName).toBe("filesystem");
    return { root, s, saved };
  }

  it("in-process: the retry still writes the save; nothing is adopted as a deletion", async () => {
    const { root, s } = await owedThenAdopted();
    await chmod(join(root, "sub"), 0o755);
    await s.backend.head();
    expect(await text(root, "sub/p.md")).toBe("my saved work");
    expect(await s.backend.readFile!("main", "sub/p.md")).toBe("my saved work");
    const { entries } = await s.backend.log();
    expect(entries.some((e) => (e.message ?? "").startsWith("Deleted outside DraftMesh"))).toBe(false);
    expect(await exists(pending(root))).toBe(false);
  });

  it("across a restart: the reopen writes the save", async () => {
    const { root, s } = await owedThenAdopted();
    await s.close();
    await chmod(join(root, "sub"), 0o755);
    const again = await openAt(root, { scanner: createWorkingTreeScanner() });
    expect(await text(root, "sub/p.md")).toBe("my saved work");
    expect(await again.backend.readFile!("main", "sub/p.md")).toBe("my saved work");
    expect((await again.backend.log()).entries.some((e) => (e.message ?? "").startsWith("Deleted outside"))).toBe(false);
  });
});

describe("fs store — a retried owed write re-applies only what is still owed", () => {
  it("a user's revert of a path the same commit DID write is not undone by the retry", async () => {
    const root = await tmp();
    const s = await openAt(root, { scanner: createWorkingTreeScanner(), adoptThrottleMs: 0 });
    await s.backend.commit({ files: { "ok.md": "v1", "locked/x.md": "x" }, message: "seed", author: AUTHOR });
    await chmod(join(root, "locked"), 0o555);
    chmodBack.push(join(root, "locked"));
    await s.backend.commit({ files: { "ok.md": "v2", "locked/a.md": "A" }, message: "save", author: AUTHOR });
    expect(await text(root, "ok.md")).toBe("v2");
    expect(await exists(join(root, "locked/a.md"))).toBe(false);

    await writeFile(join(root, "ok.md"), "v1"); // the user reverts ok.md by hand
    await s.backend.head();
    await chmod(join(root, "locked"), 0o755);
    await s.backend.head();

    expect(await text(root, "ok.md")).toBe("v1");
    expect(await s.backend.readFile!("main", "ok.md")).toBe("v1");
    expect(await text(root, "locked/a.md")).toBe("A");
    expect(await s.backend.readFile!("main", "locked/a.md")).toBe("A");
    expect(await exists(pending(root))).toBe(false);
  });
});

describe("fs store — case-folding volume", async () => {
  const probeRoot = await mkdtemp(join(tmpdir(), "dm-fs-probe-"));
  const folds = await probeCaseFolding(probeRoot);
  await rm(probeRoot, { recursive: true, force: true });

  it.skipIf(!folds)("refuses a commit adding Notes.md beside notes.md, writing nothing", async () => {
    const root = await tmp();
    const s = await openAt(root, { scanner: null });
    const first = await s.backend.commit({ files: { "notes.md": "lower" }, message: "one", author: AUTHOR });
    await expect(s.backend.commit({ files: { "Notes.md": "upper" }, message: "two", author: AUTHOR })).rejects.toThrow(
      "version store: notes.md and Notes.md differ only by case on this folder's volume"
    );
    await expect(
      s.backend.commit({ files: { "Docs/a.md": "a", "docs/b.md": "b" }, message: "three", author: AUTHOR })
    ).rejects.toThrow("differ only by case");
    expect(await s.backend.head()).toBe(first);
    expect((await readdir(root)).filter((n) => !n.startsWith("."))).toEqual(["notes.md"]);
    expect(await text(root, "notes.md")).toBe("lower");
    expect(await exists(pending(root))).toBe(false);
    // Changing an existing spelling is still fine.
    await s.backend.commit({ files: { "notes.md": "lower 2" }, message: "four", author: AUTHOR });
    expect(await text(root, "notes.md")).toBe("lower 2");
  });
});
