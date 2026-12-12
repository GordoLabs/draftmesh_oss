// Issue #497, round-1 S1/S2 — the write-through seed must describe the commit
// GIT made, not the commit the caller asked for.
//
// `writeThroughTipSnapshots` seeds the new tip's cache entry as
// `old − deletePaths + written`. That is only a fresh snapshot of the new tip
// when git stored exactly that change. Two proven ways it did not:
//   S1 — a caller's `notes\draft.md` is stored by git under `notes/draft.md`,
//        so the cache served a backslash path git does not hold (a doc that
//        reads fine and 412s on every save) until the entry was dropped;
//   S2 — a persistent index left dirty by an earlier failed commit drops a path
//        the input never named, so the cache kept serving a deleted doc.
// The seed is now validated against `backend.diff(fromTip, toTip)` and falls
// back to the evict (or, once a reader holds the promise, a fresh load) on any
// disagreement. S2's root (the dirty index) is fixed separately in git-ops; the
// divergence is simulated here by a backend whose commit tree differs from its
// input, so this test does not depend on that bug surviving. The backend is the
// in-memory version store (test/helpers/memory-version-backend.ts): the
// validation runs against whatever backend the host composes, and that is now
// the version store.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileContent, VersionBackend } from "@draftmesh/engine/version/backend";
import { contentEquals } from "@draftmesh/engine/version/file-content";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import {
  isDocSurfacePath,
  readDocTipSnapshot,
  resetTipSnapshotCache,
  writeThroughTipSnapshots,
} from "@draftmesh/server/docs/tip-snapshot-cache";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";

const PRINCIPAL: DocPrincipal = {
  principalId: "p-497v",
  displayName: "Validate Tester",
  email: "validate-497@example.com",
  principalKind: "user",
};
const AUTHOR = { name: "Seeder", email: "seed@example.com" };

let wsCounter = 0;

beforeEach(() => {
  resetTipSnapshotCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface Harness {
  ws: string;
  backend: VersionBackend;
  newStore: () => DocStore;
  commit: (files: Record<string, FileContent>, deletePaths?: string[]) => Promise<string>;
}

/**
 * A version-store backend, optionally wrapped so the commit the store makes
 * differs from the input (S2's dirty-index shape).
 */
async function makeHarness(opts: { wrap?: (b: VersionBackend) => VersionBackend } = {}): Promise<Harness> {
  wsCounter += 1;
  const ws = `ws-497v-${wsCounter}`;
  const inner: VersionBackend = createTestVersionBackend();
  const backend = opts.wrap ? opts.wrap(inner) : inner;
  const newStore = (): DocStore =>
    createBackendDocStore({
      backend,
      maxDocumentBytes: 1_000_000,
      workspaceId: ws,
      audit: { record: async () => {}, recordRollback: async () => {} },
      fallbackCommitAuthor: { name: "Validate Tester", email: "p-497v@draftmesh.internal" },
    });
  const commit = (files: Record<string, FileContent>, deletePaths?: string[]): Promise<string> =>
    backend.commit({ files, message: "seed", author: AUTHOR, ref: "main", ...(deletePaths ? { deletePaths } : {}) });
  return { ws, backend, newStore, commit };
}

/** `b` with some methods replaced — a Proxy, so the rest keep their receiver. */
function override(b: VersionBackend, patch: Partial<VersionBackend>): VersionBackend {
  return new Proxy(b, {
    get(target, key, receiver) {
      if (Object.hasOwn(patch, key)) return (patch as Record<PropertyKey, unknown>)[key];
      const value: unknown = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: unknown }, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

async function warm(h: Harness): Promise<void> {
  unwrap(await h.newStore().list({ pageSize: 500, cursor: null }), "list");
}

/** The cached entry for `tip` equals a fresh, uncached doc-surface snapshot. */
async function expectCacheMatchesStore(h: Harness, tip: string): Promise<void> {
  const cached = await readDocTipSnapshot(h.backend, h.ws, tip);
  const fresh = await h.backend.snapshot(tip, { include: isDocSurfacePath });
  expect(Object.keys(cached.files).sort()).toEqual(Object.keys(fresh).sort());
  for (const [path, value] of Object.entries(fresh)) {
    expect(contentEquals(cached.files[path], value), path).toBe(true);
  }
}

describe("#497 write-through is validated against the backend's own diff", () => {
  it("S1: a refused backslash save writes nothing, and the cache stays equal to git (#1261)", async () => {
    const h = await makeHarness();
    const t0 = await h.commit({ "seed.md": "seed\n" });
    await warm(h);
    // Since #1261 a backslash in a document path is refused with `path_refused`
    // BEFORE anything is written (it used to be respelled with "/"), so the
    // write-through must leave the cache exactly where the store is: at t0.
    const refused = await h.newStore().save("notes\\draft.md", { content: "draft\n", baseVersionId: "" }, PRINCIPAL);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect((refused.error as { code: string }).code).toBe("path_refused");
    await expectCacheMatchesStore(h, t0);
    const t2 = unwrap(await h.newStore().save("keep.md", { content: "keep\n", baseVersionId: "" }, PRINCIPAL), "keep").versionId;
    await expectCacheMatchesStore(h, t2);

    // What a user sees no longer depends on the cache's lifetime: neither
    // spelling of the refused path exists.
    const store = h.newStore();
    const listed = unwrap(await store.list({ pageSize: 500, cursor: null }), "list");
    const paths = listed.docs.map((doc) => doc.path);
    expect(paths).toEqual(expect.arrayContaining(["seed.md", "keep.md"]));
    expect(paths).not.toContain("notes/draft.md");
    expect(paths).not.toContain("notes\\draft.md");
    expect((await store.read("notes/draft.md")).ok).toBe(false);
    expect((await store.read("notes\\draft.md")).ok).toBe(false);
  });

  it("S1 (unchanged bytes): a backslash rewrite of an existing doc's exact content never seeds a phantom", async () => {
    // Content-addressed, so the store sees identical bytes and an EMPTY diff —
    // only the per-shape check (the seed changes a path the store did not)
    // can catch it. The engine now refuses a backslash path outright (#1480),
    // so the respelling git used to do is simulated by the backend, as in S2.
    const h = await makeHarness({
      wrap: (b) =>
        override(b, {
          commit: (input) =>
            b.commit({
              ...input,
              files: Object.fromEntries(Object.entries(input.files).map(([path, value]) => [path.replaceAll("\\", "/"), value])),
            }),
        }),
    });
    const t0 = await h.commit({ "notes/draft.md": "same\n", "a.md": "a\n" });
    await readDocTipSnapshot(h.backend, h.ws, t0);
    const t1 = await h.commit({ "notes\\draft.md": "same\n" });
    expect(await h.backend.diff(t0, t1)).toEqual([]);
    await writeThroughTipSnapshots(h.backend, h.ws, { fromTip: t0, toTip: t1, written: { "notes\\draft.md": "same\n" } });
    await expectCacheMatchesStore(h, t1);
  });

  it("S2: a commit that drops a path the input never named does not resurrect it", async () => {
    // A backend whose commit ALSO deletes b.md — the tree a dirty index built.
    let dropB = false;
    const h = await makeHarness({
      wrap: (b) =>
        override(b, {
          commit: (input) =>
            b.commit(dropB ? { ...input, deletePaths: [...(input.deletePaths ?? []), "b.md"] } : input),
        }),
    });
    const t0 = await h.commit({ "a.md": "alpha\n", "b.md": "bravo\n", "keep.md": "keep\n" });
    await warm(h);
    dropB = true;
    const t1 = unwrap(await h.newStore().save("keep.md", { content: "kept\n", baseVersionId: t0 }, PRINCIPAL), "save").versionId;
    dropB = false;
    await expectCacheMatchesStore(h, t1);
    const store = h.newStore();
    expect((await store.read("b.md")).ok).toBe(false);
    const listed = unwrap(await store.list({ pageSize: 500, cursor: null }), "list");
    expect(listed.docs.map((doc) => doc.path)).not.toContain("b.md");
  });

  it("a normal save still seeds: the new tip is served with zero snapshot calls", async () => {
    const h = await makeHarness();
    const t0 = await h.commit({ "a.md": "alpha\n", "b.md": "bravo\n", "img/x.png": new Uint8Array([1, 2, 3]) });
    await warm(h);
    const t1 = unwrap(await h.newStore().save("a.md", { content: "alpha 2\n", baseVersionId: t0 }, PRINCIPAL), "save").versionId;
    // A byte-identical rewrite of b.md is named in `written` but is no change
    // to a content-addressed store (absent from the diff); it must still seed.
    const t2 = await h.commit({ "b.md": "bravo\n", "a.md": "alpha 3\n" });
    await writeThroughTipSnapshots(h.backend, h.ws, { fromTip: t1, toTip: t2, written: { "b.md": "bravo\n", "a.md": "alpha 3\n" } });
    const spy = vi.spyOn(h.backend, "snapshot");
    const cached = await readDocTipSnapshot(h.backend, h.ws, t2);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(cached.files["a.md"]).toBe("alpha 3\n");
    await expectCacheMatchesStore(h, t2);
  });

  it("a diff that throws degrades to the evict and never fails the write", async () => {
    const h = await makeHarness({
      wrap: (b) => override(b, { diff: async () => Promise.reject(new Error("diff exploded")) }),
    });
    const t0 = await h.commit({ "a.md": "alpha\n" });
    await warm(h);
    const t1 = unwrap(await h.newStore().save("a.md", { content: "alpha 2\n", baseVersionId: t0 }, PRINCIPAL), "save").versionId;
    const spy = vi.spyOn(h.backend, "snapshot");
    await expectCacheMatchesStore(h, t1);
    // Evicted, so the cached read rebuilt from the store.
    expect(spy).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Issue #984: the new tip's entry exists before the write-through's first
// await. The ref has already moved when the write-through runs, so a reader
// resolving the new head while the parent/diff checks are in flight must find
// the entry (and share the seed) instead of missing into a full rebuild; and
// when the checks then refuse the seed, the entry it holds must still resolve
// to the store's tree.
// ---------------------------------------------------------------------------

describe("#984 the write-through seed is in place before its checks finish", () => {
  function gate(): { wait: Promise<void>; open: () => void } {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => (open = resolve));
    return { wait, open };
  }

  it("a reader of the new head during the checks shares the seed — no snapshot", async () => {
    const g = gate();
    const h = await makeHarness({
      wrap: (b) =>
        override(b, {
          diff: async (x, y) => {
            await g.wait;
            return b.diff(x, y);
          },
        }),
    });
    const t0 = await h.commit({ "a.md": "alpha\n", "b.md": "bravo\n" });
    await readDocTipSnapshot(h.backend, h.ws, t0);
    const t1 = await h.commit({ "a.md": "alpha 2\n" });

    const spy = vi.spyOn(h.backend, "snapshot");
    const writeThrough = writeThroughTipSnapshots(h.backend, h.ws, {
      fromTip: t0,
      toTip: t1,
      written: { "a.md": "alpha 2\n" },
    });
    // The checks are blocked on the diff; the reader arrives now.
    const read = readDocTipSnapshot(h.backend, h.ws, t1);
    g.open();
    const [, cached] = await Promise.all([writeThrough, read]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(cached.files["a.md"]).toBe("alpha 2\n");
    await expectCacheMatchesStore(h, t1);
  });

  it("a seed the checks refuse still resolves to the store's tree for a reader already holding it", async () => {
    const g = gate();
    const h = await makeHarness({
      wrap: (b) =>
        override(b, {
          parentOf: async (ref) => {
            await g.wait;
            return b.parentOf(ref);
          },
        }),
    });
    const t0 = await h.commit({ "a.md": "alpha\n", "b.md": "bravo\n" });
    await readDocTipSnapshot(h.backend, h.ws, t0);
    // A peer's commit lands between our head resolve and our commit, so the
    // parent guard refuses the seed (it would miss the peer's b.md).
    await h.commit({ "b.md": "bravo from a peer\n" });
    const ours = await h.commit({ "a.md": "ours\n" });

    const writeThrough = writeThroughTipSnapshots(h.backend, h.ws, {
      fromTip: t0,
      toTip: ours,
      written: { "a.md": "ours\n" },
    });
    const read = readDocTipSnapshot(h.backend, h.ws, ours);
    g.open();
    const [, cached] = await Promise.all([writeThrough, read]);
    expect(cached.files["b.md"]).toBe("bravo from a peer\n");
    expect(cached.files["a.md"]).toBe("ours\n");
    await expectCacheMatchesStore(h, ours);
  });
});
