// The fs CommitGraphLayer: the history file, blobs and the folder lock.
import { spawn } from "node:child_process";
import { fstatSync } from "node:fs";
import { appendFile, mkdtemp, open as fsOpen, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCommitGraphBackend, decodeStoredCommit, encodeStoredCommit, sha256Hex } from "@draftmesh/store-kit";
import { StoreOpenError } from "@draftmesh/store-kit";
import { openFsLayer } from "../src/fs-layer.js";
import type { FsLayer } from "../src/fs-layer.js";

const AUTHOR = { name: "Tester", email: "tester@draftmesh.internal" };
const dirs: string[] = [];
const layers: FsLayer[] = [];

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "dm-fs-layer-"));
  dirs.push(d);
  return d;
}

async function open(root: string, log: (l: string) => void = () => {}): Promise<FsLayer> {
  const layer = await openFsLayer({ root, log });
  layers.push(layer);
  return layer;
}

const backendOver = (layer: FsLayer, root: string) =>
  createCommitGraphBackend({ layer, lockKey: `fs-layer-test:${root}`, log: () => {} });

const logPath = (root: string) => join(root, ".draftmesh", "versions", "log.jsonl");

afterEach(async () => {
  vi.restoreAllMocks();
  for (const l of layers.splice(0)) await l.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function seed(root: string, n: number): Promise<string[]> {
  const layer = await open(root);
  const b = backendOver(layer, root);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await b.commit({ files: { [`f${i}.md`]: `v${i}` }, message: `c${i}`, author: AUTHOR }));
  await layer.close();
  return ids;
}

describe("fs layer — history file", () => {
  it("a reopened layer sees the same head, log and blobs", async () => {
    const root = await tmp();
    const layer = await open(root);
    const b = backendOver(layer, root);
    const a = await b.commit({ files: { "a.md": "one" }, message: "first", author: AUTHOR });
    const c = await b.commit({ files: { "a.md": "two", "img.bin": new Uint8Array([0, 255, 1]) }, message: "second", author: AUTHOR });
    const logBefore = await b.log();
    await layer.close();

    const again = await open(root);
    const b2 = backendOver(again, root);
    expect(await b2.head()).toBe(c);
    expect(await b2.log()).toEqual(logBefore);
    expect(await b2.readFile!(a, "a.md")).toBe("one");
    expect(await b2.readFile!("main", "a.md")).toBe("two");
    expect(Buffer.from((await b2.readFile!("main", "img.bin")) as Uint8Array)).toEqual(Buffer.from([0, 255, 1]));
    const head = await again.readHead({ fresh: true });
    expect(head).toEqual({ commitId: c, seq: 2, token: String((await stat(logPath(root))).size) });
  });

  it("a torn last line (no newline) is truncated and logged", async () => {
    const root = await tmp();
    const ids = await seed(root, 2);
    const goodSize = (await stat(logPath(root))).size;
    await appendFile(logPath(root), '{"v":1,"id":"01J');
    const lines: string[] = [];
    const layer = await open(root, (l) => lines.push(l));
    expect((await layer.readHead({ fresh: true }))?.commitId).toBe(ids[1]);
    expect((await stat(logPath(root))).size).toBe(goodSize);
    expect(lines.some((l) => l.includes("torn last line"))).toBe(true);
    // Still appendable after the truncation.
    const b = backendOver(layer, root);
    const next = await b.commit({ files: { "z.md": "z" }, message: "after", author: AUTHOR });
    await layer.close();
    const again = await open(root);
    expect((await again.readHead({ fresh: true }))?.commitId).toBe(next);
  });

  it("an undecodable last line is truncated and logged", async () => {
    const root = await tmp();
    const ids = await seed(root, 2);
    const goodSize = (await stat(logPath(root))).size;
    await appendFile(logPath(root), "not json\n");
    const lines: string[] = [];
    const layer = await open(root, (l) => lines.push(l));
    expect((await layer.readHead({ fresh: true }))?.commitId).toBe(ids[1]);
    expect((await stat(logPath(root))).size).toBe(goodSize);
    expect(lines.some((l) => l.includes("line 3"))).toBe(true);
  });

  it("a damaged line that is not the last refuses to open (misconfigured), naming the line", async () => {
    const root = await tmp();
    await seed(root, 3);
    const text = await readFile(logPath(root), "utf8");
    const rows = text.split("\n");
    rows[1] = rows[1]!.slice(0, 20);
    await writeFile(logPath(root), rows.join("\n"));
    const err = await openFsLayer({ root, log: () => {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreOpenError);
    expect((err as StoreOpenError).reason).toBe("misconfigured");
    expect((err as StoreOpenError).message).toContain("damaged at line 2");
    // The refusal released the lock: once repaired, the folder opens.
    await writeFile(logPath(root), text);
    await open(root);
  });

  it("a parent-chain break refuses to open", async () => {
    const root = await tmp();
    const ids = await seed(root, 3);
    const rows = (await readFile(logPath(root), "utf8")).split("\n");
    const c = decodeStoredCommit(rows[1]!);
    rows[1] = encodeStoredCommit({ ...c, parent: ids[2]! });
    await writeFile(logPath(root), rows.join("\n"));
    const err = await openFsLayer({ root, log: () => {} }).catch((e: unknown) => e);
    expect((err as StoreOpenError).reason).toBe("misconfigured");
    expect((err as StoreOpenError).message).toContain("line 2");
  });
});

describe("fs layer — a failed append is rolled back", () => {
  /** The FileHandle prototype, so the log's append handle can be made to fail. */
  async function fileHandleProto(root: string): Promise<FileHandle> {
    const fh = await fsOpen(logPath(root), "r");
    const proto = Object.getPrototypeOf(fh) as FileHandle;
    await fh.close();
    return proto;
  }
  const isLog = async (root: string) => {
    const ino = (await stat(logPath(root))).ino;
    return (fh: FileHandle): boolean => fstatSync(fh.fd).ino === ino;
  };
  const enospc = () => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });

  it("a short write then ENOSPC: the half line is cut back; the next commit survives a reopen", async () => {
    const root = await tmp();
    const layer = await open(root);
    const b = backendOver(layer, root);
    const v1 = await b.commit({ files: { "a.md": "v1" }, message: "v1", author: AUTHOR });
    const proto = await fileHandleProto(root);
    const onLog = await isLog(root);
    const realWrite = proto.write;
    let armed = true;
    vi.spyOn(proto, "write").mockImplementation(function (this: FileHandle, ...args: unknown[]) {
      const [buf, off, len] = args as [Buffer, number, number];
      if (armed && onLog(this)) {
        if (len > 4) return (realWrite as (...a: unknown[]) => unknown).call(this, buf, off, Math.floor(len / 2));
        armed = false;
        return Promise.reject(enospc());
      }
      return (realWrite as (...a: unknown[]) => unknown).apply(this, args);
    } as never);
    await expect(b.commit({ files: { "a.md": "v2" }, message: "v2", author: AUTHOR })).rejects.toThrow("ENOSPC");
    vi.restoreAllMocks();
    const v3 = await b.commit({ files: { "a.md": "v3" }, message: "v3", author: AUTHOR });
    await layer.close();

    const again = await open(root);
    const b2 = backendOver(again, root);
    expect(await b2.head()).toBe(v3);
    expect((await b2.log()).entries.map((e) => e.id)).toEqual([v3, v1]);
    expect(await b2.readFile!("main", "a.md")).toBe("v3");
  });

  it("fsync EIO: the whole line is cut back, so the next commit does not fork the log", async () => {
    const root = await tmp();
    const layer = await open(root);
    const b = backendOver(layer, root);
    const v1 = await b.commit({ files: { "a.md": "v1" }, message: "v1", author: AUTHOR });
    const proto = await fileHandleProto(root);
    const onLog = await isLog(root);
    const realSync = proto.sync;
    let armed = true;
    vi.spyOn(proto, "sync").mockImplementation(function (this: FileHandle) {
      if (armed && onLog(this)) {
        armed = false;
        return Promise.reject(Object.assign(new Error("EIO: i/o error"), { code: "EIO" }));
      }
      return realSync.call(this);
    });
    await expect(b.commit({ files: { "a.md": "v2" }, message: "v2", author: AUTHOR })).rejects.toThrow("EIO");
    vi.restoreAllMocks();
    const v3 = await b.commit({ files: { "a.md": "v3" }, message: "v3", author: AUTHOR });
    await layer.close();

    const again = await open(root);
    const b2 = backendOver(again, root);
    expect((await b2.log()).entries.map((e) => e.id)).toEqual([v3, v1]);
  });

  it("when the cut-back fails too, every later publish is refused until reopen", async () => {
    const root = await tmp();
    const layer = await open(root);
    const b = backendOver(layer, root);
    const v1 = await b.commit({ files: { "a.md": "v1" }, message: "v1", author: AUTHOR });
    const proto = await fileHandleProto(root);
    const onLog = await isLog(root);
    const realSync = proto.sync;
    vi.spyOn(proto, "sync").mockImplementation(function (this: FileHandle) {
      if (onLog(this)) return Promise.reject(Object.assign(new Error("EIO: i/o error"), { code: "EIO" }));
      return realSync.call(this);
    });
    vi.spyOn(proto, "truncate").mockImplementation(() =>
      Promise.reject(Object.assign(new Error("EIO: i/o error"), { code: "EIO" }))
    );
    await expect(b.commit({ files: { "a.md": "v2" }, message: "v2", author: AUTHOR })).rejects.toThrow("EIO");
    vi.restoreAllMocks();
    await expect(b.commit({ files: { "a.md": "v3" }, message: "v3", author: AUTHOR })).rejects.toThrow(
      "reopen the workspace"
    );
    await layer.close();

    // The un-cut line is complete on disk, but the save was reported as failed: the reopen cuts it back
    // (log.cut), so it never reappears in history, and the next commit extends v1.
    const cut = join(root, ".draftmesh", "versions", "log.cut");
    expect(await stat(cut).then(() => true, () => false)).toBe(true);
    const again = await open(root);
    const b2 = backendOver(again, root);
    expect((await b2.log()).entries.map((e) => e.id)).toEqual([v1]);
    expect(await b2.readFile!("main", "a.md")).toBe("v1");
    expect(await stat(cut).then(() => true, () => false)).toBe(false);
    const v4 = await b2.commit({ files: { "a.md": "v4" }, message: "v4", author: AUTHOR });
    await again.close();
    const third = await open(root);
    expect((await backendOver(third, root).log()).entries.map((e) => e.id)).toEqual([v4, v1]);
  });
});

describe("fs layer — blobs", () => {
  it("equal bytes are stored once", async () => {
    const root = await tmp();
    const layer = await open(root);
    const b = backendOver(layer, root);
    await b.commit({ files: { "a.md": "same bytes" }, message: "a", author: AUTHOR });
    await b.commit({ files: { "b.md": "same bytes" }, message: "b", author: AUTHOR });
    const sha = sha256Hex(Buffer.from("same bytes"));
    const dir = join(root, ".draftmesh", "versions", "objects", sha.slice(0, 2));
    expect((await readdir(dir)).filter((n) => n === sha)).toHaveLength(1);
    expect(await layer.hasBlob(sha)).toBe(true);
    const objects = await readdir(join(root, ".draftmesh", "versions", "objects"));
    expect(objects.some((n) => n.startsWith(".tmp-"))).toBe(false);
  });

  it("a blob whose bytes no longer match its address is a read error", async () => {
    const root = await tmp();
    const layer = await open(root);
    const b = backendOver(layer, root);
    await b.commit({ files: { "a.md": "original" }, message: "a", author: AUTHOR });
    const sha = sha256Hex(Buffer.from("original"));
    await writeFile(join(root, ".draftmesh", "versions", "objects", sha.slice(0, 2), sha), "tampered");
    await expect(layer.getBlob(sha)).rejects.toThrow(`store: corrupt blob ${sha}`);
    await expect(b.readFile!("main", "a.md")).rejects.toThrow("corrupt blob");
  });
});

describe("fs layer — folder lock", () => {
  const lockPath = (root: string) => join(root, ".draftmesh", "versions", "lock");

  it("a live foreign pid holding the lock refuses with location_in_use", async () => {
    const root = await tmp();
    await (await open(root)).close();
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},5000)"], { stdio: "ignore" });
    try {
      await writeFile(lockPath(root), JSON.stringify({ pid: child.pid, startedAt: Date.now() }));
      const err = await openFsLayer({ root, log: () => {} }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StoreOpenError);
      expect((err as StoreOpenError).reason).toBe("location_in_use");
      expect((err as StoreOpenError).message).toBe(`${root} is already served by another DraftMesh process (pid ${child.pid}).`);
    } finally {
      child.kill();
    }
  });

  it("a second open in the same process hits the lock", async () => {
    const root = await tmp();
    await open(root);
    const err = await openFsLayer({ root, log: () => {} }).catch((e: unknown) => e);
    expect((err as StoreOpenError).reason).toBe("location_in_use");
  });

  it("a dead pid's lock is reclaimed", async () => {
    const root = await tmp();
    await (await open(root)).close();
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const pid = child.pid!;
    await new Promise<void>((r) => child.on("exit", () => r()));
    await writeFile(lockPath(root), JSON.stringify({ pid, startedAt: 1 }));
    await open(root);
    const held = JSON.parse(await readFile(lockPath(root), "utf8")) as { pid: number };
    expect(held.pid).toBe(process.pid);
  });

  it("close removes the lock only while it still holds our record", async () => {
    const root = await tmp();
    const layer = await open(root);
    await layer.close();
    await expect(stat(lockPath(root))).rejects.toMatchObject({ code: "ENOENT" });

    const second = await open(root);
    const foreign = JSON.stringify({ pid: 999999, startedAt: 5 });
    await writeFile(lockPath(root), foreign);
    await second.close();
    expect(await readFile(lockPath(root), "utf8")).toBe(foreign);
  });

  it("a layer whose folder another server took refuses to publish, and leaves the history as it is", async () => {
    const root = await tmp();
    const b = backendOver(await open(root), root);
    await b.commit({ files: { "a.md": "1" }, message: "a", author: AUTHOR });
    const before = await readFile(logPath(root), "utf8");
    await writeFile(lockPath(root), JSON.stringify({ pid: process.pid, startedAt: 7 }));
    await expect(b.commit({ files: { "a.md": "2" }, message: "b", author: AUTHOR })).rejects.toThrow("another DraftMesh server");
    expect(await readFile(logPath(root), "utf8")).toBe(before);
  });

  it("a layer refuses to publish over a history another server extended and left", async () => {
    const root = await tmp();
    const b = backendOver(await open(root), root);
    await b.commit({ files: { "a.md": "1" }, message: "a", author: AUTHOR });
    await appendFile(logPath(root), "x\n");
    const after = await readFile(logPath(root), "utf8");
    await expect(b.commit({ files: { "a.md": "2" }, message: "b", author: AUTHOR })).rejects.toThrow("another DraftMesh server");
    expect(await readFile(logPath(root), "utf8")).toBe(after);
  });
});
