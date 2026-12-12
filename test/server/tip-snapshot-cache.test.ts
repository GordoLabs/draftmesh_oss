// Process-scope tip-snapshot cache for the cloud doc surface.
//
// The property under test is CROSS-REQUEST, so every case builds a SEPARATE
// store over the SAME backend and workspaceId — that is what a second HTTP
// request looks like (cloud-doc-access.ts constructs the store per request).
// Calling list() twice on ONE store proved nothing: the old store-scoped memo
// already collapsed that.
//
// `backend.snapshot` on the version store decrypts every sealed blob in the
// tree, so the spy count below is the real cost signal: one decrypt per
// distinct head, not one per request.

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { MockInstance } from "vitest";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import {
  DEFAULT_TIP_CACHE_ENTRY_BYTES,
  DEFAULT_TIP_CACHE_TOTAL_BYTES,
  evictTipSnapshots,
  resetTipSnapshotCache,
  setTipSnapshotCacheLimits,
  tipSnapshotCacheLimits,
} from "@draftmesh/server/docs/tip-snapshot-cache";
import { getCount, reset as resetMetrics } from "@draftmesh/platform/obs/metrics";
import { createTestVersionBackend, seedSnapshot } from "../helpers/version-store-fixture.js";

const PRINCIPAL: DocPrincipal = {
  principalId: "p-tip-cache",
  displayName: "Tip Cache Tester",
  email: null,
  principalKind: "user",
};

const SEED_AUTHOR = { name: "Sync Seeder", email: "seed@example.com" };
const WS_ID = "ws-tip-cache";

beforeEach(() => {
  resetTipSnapshotCache();
  resetMetrics();
});

afterEach(() => {
  // Restore the default caps a byte-cap case may have lowered.
  setTipSnapshotCacheLimits();
});

interface Harness {
  backend: VersionBackend;
  snapshotSpy: MockInstance<VersionBackend["snapshot"]>;
  /** A fresh store over the same backend + workspaceId — i.e. the next request. */
  newStore: (workspaceIdOverride?: string) => DocStore;
  seed: (path: string, content: string) => Promise<string>;
}

async function makeHarness(workspaceId = WS_ID): Promise<Harness> {
  const backend = createTestVersionBackend();
  const snapshotSpy = vi.spyOn(backend, "snapshot");

  const files: Record<string, string> = {};
  const seed = async (path: string, content: string): Promise<string> => {
    files[path] = content;
    return seedSnapshot(backend, { ...files }, { message: `seed ${path}`, author: SEED_AUTHOR });
  };

  const newStore = (workspaceIdOverride?: string): DocStore =>
    createBackendDocStore({
      backend,
      maxDocumentBytes: 1_000_000,
      workspaceId: workspaceIdOverride ?? workspaceId,
      audit: { record: async () => {}, recordRollback: async () => {} },
      fallbackCommitAuthor: { name: "Tip Cache Tester", email: "p-tip-cache@draftmesh.internal" },
    });

  return { backend, snapshotSpy, newStore, seed };
}

describe("tip-snapshot cache — cross-request reuse", () => {
  it("serves two separate stores at the same head from ONE backend.snapshot", async () => {
    const h = await makeHarness();
    await h.seed("a.md", "alpha\n");
    await h.seed("b.md", "bravo\n");
    h.snapshotSpy.mockClear();

    const first = await h.newStore().list({ pageSize: 10, cursor: null });
    const second = await h.newStore().list({ pageSize: 10, cursor: null });

    expect(first.ok && first.value.docs.map((d) => d.path)).toEqual(["a.md", "b.md"]);
    expect(second.ok && second.value.docs.map((d) => d.path)).toEqual(["a.md", "b.md"]);
    expect(h.snapshotSpy).toHaveBeenCalledTimes(1);
  });

  it("takes a fresh snapshot once the head moves (a later store sees the new tree)", async () => {
    const h = await makeHarness();
    await h.seed("a.md", "alpha\n");
    h.snapshotSpy.mockClear();

    await h.newStore().list({ pageSize: 10, cursor: null });
    expect(h.snapshotSpy).toHaveBeenCalledTimes(1);

    // A peer instance's write advances the head out of band.
    await h.seed("c.md", "charlie\n");

    const after = await h.newStore().list({ pageSize: 10, cursor: null });
    expect(after.ok && after.value.docs.map((d) => d.path)).toEqual(["a.md", "c.md"]);
    expect(h.snapshotSpy).toHaveBeenCalledTimes(2);
  });

  it("does not share a snapshot across workspace ids", async () => {
    const h = await makeHarness("ws-one");
    await h.seed("a.md", "alpha\n");
    h.snapshotSpy.mockClear();

    await h.newStore().list({ pageSize: 10, cursor: null });
    expect(h.snapshotSpy).toHaveBeenCalledTimes(1);

    // A different workspace key (its own backend) → separate entry.
    const other = await makeHarness("ws-two");
    expect(h.snapshotSpy).toHaveBeenCalledTimes(1);
    void other;

    // Same backend and same head, different workspace key → still a separate
    // entry: the key is the workspace, never the head alone.
    await h.newStore("ws-two").list({ pageSize: 10, cursor: null });
    expect(h.snapshotSpy).toHaveBeenCalledTimes(2);
  });

  it("does not cache a failed snapshot", async () => {
    const h = await makeHarness();
    await h.seed("a.md", "alpha\n");
    h.snapshotSpy.mockClear();
    h.snapshotSpy.mockRejectedValueOnce(new Error("decrypt boom"));

    const failed = await h.newStore().list({ pageSize: 10, cursor: null });
    expect(failed.ok).toBe(false);

    const retried = await h.newStore().list({ pageSize: 10, cursor: null });
    expect(retried.ok && retried.value.docs.map((d) => d.path)).toEqual(["a.md"]);
    expect(h.snapshotSpy).toHaveBeenCalledTimes(2);
  });
});

describe("tip-snapshot cache — eviction", () => {
  it("evicts the workspace's entries (the commit-path hook), forcing a re-read", async () => {
    const h = await makeHarness();
    await h.seed("a.md", "alpha\n");
    h.snapshotSpy.mockClear();

    await h.newStore().list({ pageSize: 10, cursor: null });
    expect(h.snapshotSpy).toHaveBeenCalledTimes(1);

    // What the doc store's commit funnel calls.
    evictTipSnapshots(WS_ID);

    const after = await h.newStore().list({ pageSize: 10, cursor: null });
    expect(after.ok && after.value.docs.map((d) => d.path)).toEqual(["a.md"]);
    expect(h.snapshotSpy).toHaveBeenCalledTimes(2);
  });

  it("evicting a different workspace leaves this one cached", async () => {
    const h = await makeHarness();
    await h.seed("a.md", "alpha\n");
    h.snapshotSpy.mockClear();

    await h.newStore().list({ pageSize: 10, cursor: null });
    evictTipSnapshots("ws-someone-else");
    await h.newStore().list({ pageSize: 10, cursor: null });

    expect(h.snapshotSpy).toHaveBeenCalledTimes(1);
  });

  it("a store's own save evicts, so a later store re-reads the new tree", async () => {
    const h = await makeHarness();
    const base = await h.seed("a.md", "alpha\n");
    h.snapshotSpy.mockClear();

    const writer = h.newStore();
    await writer.list({ pageSize: 10, cursor: null });
    const saved = await writer.save("a.md", { content: "alpha edited\n", baseVersionId: base }, PRINCIPAL);
    expect(saved.ok).toBe(true);

    const read = await h.newStore().read("a.md");
    expect(read.ok && read.value.encoding === "text" && read.value.content).toBe("alpha edited\n");
  });
});

describe("tip-snapshot cache — byte caps (issue #489)", () => {
  /** utf8 bytes the cache charges for a one-file tree: path + content. */
  const treeBytes = (path: string, content: string): number =>
    Buffer.byteLength(path, "utf8") + Buffer.byteLength(content, "utf8");

  it("defaults to 128 MiB per entry and 256 MiB in total", () => {
    expect(DEFAULT_TIP_CACHE_ENTRY_BYTES).toBe(128 * 1024 * 1024);
    expect(DEFAULT_TIP_CACHE_TOTAL_BYTES).toBe(256 * 1024 * 1024);
    expect(tipSnapshotCacheLimits()).toEqual({
      entryBytes: DEFAULT_TIP_CACHE_ENTRY_BYTES,
      totalBytes: DEFAULT_TIP_CACHE_TOTAL_BYTES,
    });
  });

  it("serves a tree above the entry cap but never holds it, and counts it", async () => {
    const content = "x".repeat(200) + "\n";
    setTipSnapshotCacheLimits({ entryBytes: treeBytes("a.md", content) - 1, totalBytes: 10_000 });
    const h = await makeHarness();
    await h.seed("a.md", content);
    h.snapshotSpy.mockClear();

    const first = await h.newStore().list({ pageSize: 10, cursor: null });
    const second = await h.newStore().list({ pageSize: 10, cursor: null });

    expect(first.ok && first.value.docs.map((d) => d.path)).toEqual(["a.md"]);
    expect(second.ok && second.value.docs.map((d) => d.path)).toEqual(["a.md"]);
    // The cliff: every request at this tip decrypts the tree again.
    expect(h.snapshotSpy).toHaveBeenCalledTimes(2);
    expect(getCount("docs.tip_snapshot.over_cap.docs")).toBe(2);
  });

  it("holds the same tree once the entry cap is raised to fit it", async () => {
    const content = "x".repeat(200) + "\n";
    setTipSnapshotCacheLimits({ entryBytes: treeBytes("a.md", content), totalBytes: 10_000 });
    const h = await makeHarness();
    await h.seed("a.md", content);
    h.snapshotSpy.mockClear();

    await h.newStore().list({ pageSize: 10, cursor: null });
    await h.newStore().list({ pageSize: 10, cursor: null });

    expect(h.snapshotSpy).toHaveBeenCalledTimes(1);
    expect(getCount("docs.tip_snapshot.over_cap.docs")).toBe(0);
  });

  it("trims the total least-recently-used first", async () => {
    const content = "y".repeat(300) + "\n";
    const one = treeBytes("a.md", content);
    // Room for one tree, not two.
    setTipSnapshotCacheLimits({ entryBytes: one, totalBytes: one + Math.floor(one / 2) });
    const older = await makeHarness("ws-older");
    const newer = await makeHarness("ws-newer");
    await older.seed("a.md", content);
    await newer.seed("a.md", content);
    older.snapshotSpy.mockClear();
    newer.snapshotSpy.mockClear();

    await older.newStore().list({ pageSize: 10, cursor: null });
    await newer.newStore().list({ pageSize: 10, cursor: null });
    // The newer entry survived the trim; the older one did not.
    await newer.newStore().list({ pageSize: 10, cursor: null });
    await older.newStore().list({ pageSize: 10, cursor: null });

    expect(newer.snapshotSpy).toHaveBeenCalledTimes(1);
    expect(older.snapshotSpy).toHaveBeenCalledTimes(2);
  });

  it("lowering the caps releases entries already held above them", async () => {
    const content = "z".repeat(200) + "\n";
    const h = await makeHarness();
    await h.seed("a.md", content);
    h.snapshotSpy.mockClear();

    await h.newStore().list({ pageSize: 10, cursor: null });
    await h.newStore().list({ pageSize: 10, cursor: null });
    expect(h.snapshotSpy).toHaveBeenCalledTimes(1);

    setTipSnapshotCacheLimits({ entryBytes: 100, totalBytes: 100 });
    await h.newStore().list({ pageSize: 10, cursor: null });
    expect(h.snapshotSpy).toHaveBeenCalledTimes(2);
  });

  it("refuses an entry cap above the total, or a cap that is not a positive integer, and keeps the caps in force", () => {
    setTipSnapshotCacheLimits({ entryBytes: 500, totalBytes: 1_000 });
    expect(() => setTipSnapshotCacheLimits({ entryBytes: 2_000, totalBytes: 1_000 })).toThrow(
      /entryBytes \(2000\) must not exceed totalBytes \(1000\)/
    );
    // Omitting totalBytes means its 256 MiB default, which a 300 MiB entry exceeds.
    expect(() => setTipSnapshotCacheLimits({ entryBytes: 300 * 1024 * 1024 })).toThrow(/must not exceed/);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => setTipSnapshotCacheLimits({ entryBytes: bad, totalBytes: 1_000 })).toThrow(
        /entryBytes must be a positive integer/
      );
      expect(() => setTipSnapshotCacheLimits({ entryBytes: 500, totalBytes: bad })).toThrow(
        /totalBytes must be a positive integer/
      );
    }
    expect(tipSnapshotCacheLimits()).toEqual({ entryBytes: 500, totalBytes: 1_000 });
  });
});
