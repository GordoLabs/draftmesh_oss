// Issue #1501: `BackendDocStore.exportSnapshot` is a LISTING plus a reader for
// one file, never the tree. Postgres-free: the in-memory version store behind a
// spy, with the version store's `blobEntries` seam, with only `blobOids`, and
// with neither.

import { describe, expect, it } from "vitest";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { contentByteLength } from "@draftmesh/engine/version/file-content";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10]);
const FILES: Record<string, string | Uint8Array> = {
  "a.md": "# A\n",
  "notes/b.md": "# B, with a bit more in it\n",
  "img/logo.png": PNG,
  "data/stats.json": '{"n":1}\n',
  // Not a workspace export path: never listed, never read.
  "scratch.txt": "not a document\n",
};
// The store sorts its listing itself (by code unit), so this order is the store's, not the backend's.
const EXPORTED = ["a.md", "data/stats.json", "img/logo.png", "notes/b.md"];

/** What the store asked the backend to READ, by method. */
interface Reads {
  snapshotBlobs: number;
  readFile: string[];
  readBlob: { oid: string; cache: boolean | undefined }[];
}

/** The seam without the sync-only members the version store rejects (#1407). */
type SpiedBackend = Omit<VersionBackend, "branch" | "threeWayMerge" | "setRef" | "stageSnapshot">;

async function harness(mode: "version-store" | "oids-only" | "bare-minimum") {
  const inner = createTestVersionBackend();
  const head = await inner.commit({ files: FILES, message: "seed", author: { name: "T", email: "t@example.com" } });

  const reads: Reads = { snapshotBlobs: 0, readFile: [], readBlob: [] };
  const spied: SpiedBackend = {
    commit: (input) => inner.commit(input),
    log: (opts) => inner.log(opts),
    diff: (a, b) => inner.diff(a, b),
    head: (ref) => inner.head(ref),
    parentOf: (ref) => inner.parentOf(ref),
    snapshot: async (ref, opts) => {
      const tree = await inner.snapshot(ref, opts);
      reads.snapshotBlobs += Object.keys(tree).length;
      return tree;
    },
    readFile: async (ref, path) => {
      reads.readFile.push(path);
      return inner.readFile(ref, path);
    },
  };
  if (mode !== "bare-minimum") {
    spied.blobOids = (ref, opts) => inner.blobOids(ref, opts);
  }
  if (mode === "version-store") {
    // The version store's pair: sizes from its rows, one blob by address.
    spied.readBlob = async (oid, opts) => {
      reads.readBlob.push({ oid, cache: opts?.cache });
      return inner.readBlob(oid, opts);
    };
    spied.blobEntries = (ref, opts) => inner.blobEntries(ref, opts);
  }
  const store = createBackendDocStore({
    backend: spied as VersionBackend,
    maxDocumentBytes: 1024 * 1024,
    workspaceId: "01WSEXPORTSTOREAAAAAAAAAAA",
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "T", email: "t@example.com" },
  });
  return { store, reads, head };
}

describe("BackendDocStore.exportSnapshot lists without reading (#1501)", () => {
  it("over the version store: every path with its recorded size, and zero content reads", async () => {
    const { store, reads, head } = await harness("version-store");
    const result = await store.exportSnapshot!(null);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.versionId).toBe(head);
    expect(result.value.files).toEqual(EXPORTED.map((path) => ({ path, bytes: contentByteLength(FILES[path]!) })));
    expect(reads).toEqual({ snapshotBlobs: 0, readFile: [], readBlob: [] });

    // One file per read, by its blob address, and never retained by a plaintext cache.
    expect(await result.value.read("notes/b.md")).toBe(FILES["notes/b.md"]);
    expect(Buffer.from((await result.value.read("img/logo.png")) as Uint8Array).equals(Buffer.from(PNG))).toBe(true);
    expect(reads.readBlob).toHaveLength(2);
    expect(reads.readBlob.every((r) => r.cache === false)).toBe(true);
    expect(reads.snapshotBlobs).toBe(0);
    expect(reads.readFile).toEqual([]);
  });

  it("over a backend with blobOids but no sizes: the paths with unknown sizes, zero content reads, then one file per read", async () => {
    const { store, reads } = await harness("oids-only");
    const result = await store.exportSnapshot!(null);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.files).toEqual(EXPORTED.map((path) => ({ path, bytes: null })));
    expect(reads).toEqual({ snapshotBlobs: 0, readFile: [], readBlob: [] });
    expect(await result.value.read("a.md")).toBe("# A\n");
    expect(reads.readFile).toEqual(["a.md"]);
    expect(reads.snapshotBlobs).toBe(0);
  });

  it("over a backend with neither listing seam: the snapshot filter admits no blob", async () => {
    const { store, reads } = await harness("bare-minimum");
    const result = await store.exportSnapshot!(null);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.files).toEqual(EXPORTED.map((path) => ({ path, bytes: null })));
    expect(reads).toEqual({ snapshotBlobs: 0, readFile: [], readBlob: [] });
  });

  it("an unlisted path is a thrown read, never an empty file", async () => {
    const { store } = await harness("oids-only");
    const result = await store.exportSnapshot!(null);
    if (!result.ok) throw new Error("export failed");
    await expect(result.value.read("missing.md")).rejects.toThrow();
  });
});
