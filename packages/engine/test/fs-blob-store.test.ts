// The BlobStore contract over the filesystem implementation the fixture host,
// the cloud-host harness and the restore drill run on (#1407 wave C unit 6),
// plus what only a filesystem store can get wrong: a key that escapes the
// root, and a put a concurrent reader could observe half-written.
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { FsBlobStore, blobObjectKey } from "../src/store/blob-store.js";
import { blobStoreContractCases } from "../src/store/blob-store-contract.js";

const roots: string[] = [];

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dm-fs-blob-"));
  roots.push(root);
  return root;
}

async function listAll(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

describe("FsBlobStore — BlobStore contract", () => {
  for (const c of blobStoreContractCases()) {
    it(c.name, () => c.run(async () => new FsBlobStore(await freshRoot())));
  }
});

describe("FsBlobStore — filesystem specifics", () => {
  it("stores one file per key at <root>/<key>, creating the directories", async () => {
    const root = await freshRoot();
    const store = new FsBlobStore(root);
    const key = blobObjectKey("01TENANT", "a".repeat(64));
    await store.put(key, Buffer.from("sealed"));
    expect(await listAll(root)).toEqual([join(root, "tenants", "01TENANT", "blobs", "a".repeat(64))]);
  });

  it("a second store over the same root reads what the first wrote", async () => {
    const root = await freshRoot();
    await new FsBlobStore(root).put("tenants/t/blobs/x", Buffer.from("persisted"));
    expect((await new FsBlobStore(root).get("tenants/t/blobs/x"))?.toString()).toBe("persisted");
  });

  it.each([
    ["a parent segment", "../escape"],
    ["a nested parent segment", "tenants/../../escape"],
    ["an absolute path", "/etc/passwd"],
    ["an empty key", ""],
    ["an empty segment", "tenants//blobs/x"],
    ["a dot segment", "tenants/./x"],
    ["a trailing slash", "tenants/t/"],
    ["a backslash", "tenants\\..\\escape"],
  ])("refuses a key with %s on every verb", async (_label, key) => {
    const root = await freshRoot();
    const store = new FsBlobStore(join(root, "inner"));
    await expect(store.put(key, Buffer.from("x"))).rejects.toThrow(/refused key/);
    await expect(store.get(key)).rejects.toThrow(/refused key/);
    await expect(store.has(key)).rejects.toThrow(/refused key/);
    await expect(store.delete(key)).rejects.toThrow(/refused key/);
    expect(await listAll(root)).toEqual([]);
  });

  it("list never yields a put still in flight (its temporary file), nor a directory (#1709)", async () => {
    const root = await freshRoot();
    const store = new FsBlobStore(root);
    await store.put("tenants/t/blobs/aa", Buffer.from("a"));
    await store.put("tenants/t/blobs/bb", Buffer.from("b"));
    // What a `put` that has written but not yet renamed leaves on disk.
    await writeFile(join(root, "tenants", "t", "blobs", "cc.tmp-0123456789abcdef"), "half");
    await mkdir(join(root, "tenants", "t", "blobs", "empty-dir"));
    const keys: string[] = [];
    for await (const key of store.list("tenants/t/")) keys.push(key);
    expect(keys.sort()).toEqual(["tenants/t/blobs/aa", "tenants/t/blobs/bb"]);
  });

  it("list of the empty prefix yields every key, and of a root that was never written yields nothing (#1709)", async () => {
    const root = await freshRoot();
    const never = new FsBlobStore(join(root, "never-created"));
    const none: string[] = [];
    for await (const key of never.list("")) none.push(key);
    expect(none).toEqual([]);

    const store = new FsBlobStore(root);
    await store.put("erasures/t/e.json", Buffer.from("{}"));
    await store.put("tenants/t/blobs/aa", Buffer.from("a"));
    const all: string[] = [];
    for await (const key of store.list("")) all.push(key);
    expect(all.sort()).toEqual(["erasures/t/e.json", "tenants/t/blobs/aa"]);
  });

  it.each([
    ["a parent segment", "../"],
    ["a nested parent segment", "tenants/../../"],
    ["an absolute path", "/etc/"],
    ["an empty segment", "tenants//blobs/"],
    ["a dot segment", "tenants/./"],
    ["a backslash", "tenants\\..\\"],
  ])("list refuses a prefix with %s (#1709)", async (_label, prefix) => {
    const root = await freshRoot();
    await writeFile(join(root, "outside.txt"), "not a blob");
    const store = new FsBlobStore(join(root, "inner"));
    await store.put("tenants/t/blobs/aa", Buffer.from("a"));
    const walk = async (): Promise<string[]> => {
      const keys: string[] = [];
      for await (const key of store.list(prefix)) keys.push(key);
      return keys;
    };
    await expect(walk()).rejects.toThrow(/refused prefix/);
  });

  it("put is atomic: no *.tmp-* file remains after 50 puts, and a racing reader never sees a partial object", async () => {
    const root = await freshRoot();
    const store = new FsBlobStore(root);
    const key = "tenants/t/blobs/raced";
    const versions = Array.from({ length: 50 }, (_, i) => Buffer.alloc(64 * 1024 + i, i));
    let reads = 0;
    let writing = true;
    const reader = (async () => {
      while (writing) {
        const got = await store.get(key);
        if (got !== null) {
          reads += 1;
          const fill = got[0];
          // A whole object is one of the versions: its length names its fill byte.
          expect(got.length).toBe(64 * 1024 + (fill ?? 0));
          expect(got.every((b) => b === fill)).toBe(true);
        }
      }
    })();
    for (const bytes of versions) await store.put(key, bytes);
    await Promise.all(versions.map((bytes, i) => store.put(`tenants/t/blobs/k${i}`, bytes)));
    writing = false;
    await reader;
    expect(reads).toBeGreaterThan(0);
    const files = await listAll(root);
    expect(files.filter((f) => f.includes(".tmp-"))).toEqual([]);
    expect(files).toHaveLength(51);
  });

  it("a failed put leaves no temporary file behind", async () => {
    const root = await freshRoot();
    const store = new FsBlobStore(root);
    // A directory where the object should go: the rename onto it fails.
    await store.put("tenants/t/blobs/dir/child", randomBytes(8));
    await expect(store.put("tenants/t/blobs/dir", randomBytes(8))).rejects.toThrow();
    expect((await listAll(root)).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });
});
