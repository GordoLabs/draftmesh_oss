// ---------------------------------------------------------------------------
// Issue #235 — READ COST of the cloud doc surface.
//
// The regression these cases exist to catch is not "wrong bytes", it is
// "right bytes, paid for by decrypting the whole tree". Every assertion here
// is therefore about WHICH blobs the backend was asked for:
//
//   - the cached read tree is the DOC-SURFACE tree (`isDocSurfacePath`), so a
//     workspace whose ASSET bytes dwarf the 32 MiB retention cap is still
//     cached — the cap only ever sees documents;
//   - every single-document read (an asset, a historical version, the write
//     CAS's base, a rollback source) is ONE blob through `backend.readFile`,
//     never a `snapshot` of that ref;
//   - the write slice's in-mutex tip read carries the same filter, so a save
//     does not decrypt the workspace's images inside the workspace mutex.
//
// `backend.snapshot` on the version store opens (decrypts) every sealed blob it
// materializes, so the snapshot spy (its REFS and its `include` predicate, not
// just its call count) is the real cost signal. The backend here is the
// in-memory version store (no Postgres); the spies sit on its own methods.
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type { MockInstance } from "vitest";
import { randomBytes } from "node:crypto";
import { ulid } from "ulid";
import type { FileContent, VersionBackend } from "@draftmesh/engine/version/backend";
import { toFileContent } from "@draftmesh/engine/version/file-content";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import {
  evictTipSnapshots,
  readDocTipSnapshot,
  resetTipSnapshotCache,
  withTipSnapshot,
} from "@draftmesh/server/docs/tip-snapshot-cache";
import { getCount, reset as resetMetrics } from "@draftmesh/platform/obs/metrics";
import { createTestVersionBackend, seedSnapshot } from "../helpers/version-store-fixture.js";

const PRINCIPAL: DocPrincipal = {
  principalId: "p-read-cost",
  displayName: "Read Cost Tester",
  email: null,
  principalKind: "user",
};

const SEED_AUTHOR = { name: "Sync Seeder", email: "seed@example.com" };

/**
 * A well-formed legacy 40-hex git oid that names nothing here. The version
 * store still accepts that token shape (a `version_alias` row, D11), so it
 * must resolve to not-found, not to an error.
 */
const ABSENT_OID = "0123456789abcdef0123456789abcdef01234567";
/** A well-formed commit ULID (the version store's own id shape) that names nothing here. */
const ABSENT_ULID = ulid();

type SnapshotSpy = MockInstance<VersionBackend["snapshot"]>;
type ReadFileFn = NonNullable<VersionBackend["readFile"]>;

/**
 * `readFile` is OPTIONAL on VersionBackend, so `vi.spyOn` cannot name it
 * directly. Narrow to the shape where it is required — the object is the same
 * one, and every backend built here (the in-memory version store) does
 * implement it.
 */
function spyOnReadFile(backend: VersionBackend): MockInstance<ReadFileFn> {
  expect(backend.readFile).toBeDefined();
  const required = backend as VersionBackend & { readFile: ReadFileFn };
  return vi.spyOn(required, "readFile");
}

beforeEach(() => {
  resetTipSnapshotCache();
  resetMetrics();
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface Harness {
  backend: VersionBackend;
  workspaceId: string;
  /** Every `backend.snapshot` call: refs AND the `include` option. */
  snapshotSpy: SnapshotSpy;
  /** A fresh store over the same backend + workspaceId — i.e. the next request. */
  newStore: () => DocStore;
  /**
   * Commit the accumulated tree as ONE version (`seedSnapshot`). Callers pass
   * the files that CHANGE; the harness carries the rest.
   */
  stage: (files: Record<string, FileContent>) => Promise<string>;
}

async function makeHarness(workspaceId: string): Promise<Harness> {
  const backend: VersionBackend = createTestVersionBackend();
  const snapshotSpy = vi.spyOn(backend, "snapshot");

  const tree: Record<string, FileContent> = {};
  const stage = async (files: Record<string, FileContent>): Promise<string> => {
    Object.assign(tree, files);
    return seedSnapshot(backend, { ...tree }, { message: "seed", author: SEED_AUTHOR });
  };

  const newStore = (): DocStore =>
    createBackendDocStore({
      backend,
      maxDocumentBytes: 1_000_000,
      workspaceId,
      audit: { record: async () => {}, recordRollback: async () => {} },
      fallbackCommitAuthor: { name: "Read Cost Tester", email: "p-read-cost@draftmesh.internal" },
    });

  return { backend, workspaceId, snapshotSpy, newStore, stage };
}

/** Every ref `backend.snapshot` was asked for, in call order. */
function snapshotRefs(spy: SnapshotSpy): string[] {
  const refs: string[] = [];
  for (const call of spy.mock.calls) {
    const [ref] = call;
    refs.push(ref);
  }
  return refs;
}

/** The `include` predicates of every recorded call (undefined = unfiltered). */
function includePredicates(spy: SnapshotSpy): Array<((path: string) => boolean) | undefined> {
  const out: Array<((path: string) => boolean) | undefined> = [];
  for (const call of spy.mock.calls) {
    const opts = call[1];
    out.push(opts?.include);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Assets never enter the cached tree — so the 32 MiB cap never sees them.
// ---------------------------------------------------------------------------

describe("#235 — the cached read tree is documents only", () => {
  it(
    "caches a workspace whose ASSET bytes exceed the 32 MiB entry cap",
    async () => {
      const h = await makeHarness("ws-cost-assets");

      // 5 × 7 MiB of incompressible bytes = 35 MiB of assets, comfortably over
      // MAX_ENTRY_BYTES. randomBytes so nothing here is valid UTF-8 (stored
      // as bytes) and nothing could compress it away.
      const assets: Record<string, FileContent> = {};
      for (let i = 0; i < 5; i += 1) {
        assets[`img/shot-${i}.png`] = toFileContent(randomBytes(7 * 1024 * 1024));
      }
      await h.stage({
        "a.md": "alpha\n",
        "b.md": "bravo\n",
        "c.md": "charlie\n",
        ...assets,
      });
      h.snapshotSpy.mockClear();

      const first = await h.newStore().list({ pageSize: 50, cursor: null });
      const second = await h.newStore().list({ pageSize: 50, cursor: null });

      expect(first.ok && first.value.docs.map((d) => d.path)).toEqual(["a.md", "b.md", "c.md"]);
      expect(second.ok && second.value.docs.map((d) => d.path)).toEqual(["a.md", "b.md", "c.md"]);

      // Retained: the second request did not pay for a second tree decrypt.
      expect(h.snapshotSpy).toHaveBeenCalledTimes(1);
      // ... and the tree it decrypted was documents only.
      const [include] = includePredicates(h.snapshotSpy);
      expect(include).toBeDefined();
      for (const path of Object.keys(assets)) {
        expect(include?.(path)).toBe(false);
      }
      for (const path of ["a.md", "b.md", "c.md"]) {
        expect(include?.(path)).toBe(true);
      }
      // Corroboration: nothing was refused retention for size.
      expect(getCount("docs.tip_snapshot.over_cap.docs")).toBe(0);
    },
    120_000
  );
});

// ---------------------------------------------------------------------------
// 2. readAssetBytes — one blob, never a tree.
// ---------------------------------------------------------------------------

describe("#235 — readAssetBytes reads one blob", () => {
  it("serves exact bytes through readFile and never snapshots", async () => {
    const h = await makeHarness("ws-cost-asset-read");
    const bytes = randomBytes(4096);
    await h.stage({ "a.md": "alpha\n", "img/logo.png": toFileContent(bytes) });

    const store = h.newStore();
    const readAsset = store.readAssetBytes;
    expect(readAsset).toBeDefined();

    const readFileSpy = spyOnReadFile(h.backend);
    h.snapshotSpy.mockClear();

    const got = await readAsset!.call(store, "img/logo.png");
    expect(got.ok).toBe(true);
    if (got.ok) {
      expect(Buffer.from(got.value.bytes).equals(bytes)).toBe(true);
    }

    expect(h.snapshotSpy).toHaveBeenCalledTimes(0);
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(readFileSpy.mock.calls[0]?.[1]).toBe("img/logo.png");
  });

  it("is not_found for an absent asset and for a document path", async () => {
    const h = await makeHarness("ws-cost-asset-gate");
    await h.stage({ "a.md": "alpha\n", "img/logo.png": toFileContent(randomBytes(64)) });

    const store = h.newStore();
    const readAsset = store.readAssetBytes;
    expect(readAsset).toBeDefined();

    const absent = await readAsset!.call(store, "img/missing.png");
    expect(absent.ok).toBe(false);
    expect(!absent.ok && absent.error.code).toBe("not_found");

    // The asset door must never answer with a document's text.
    const doc = await readAsset!.call(store, "a.md");
    expect(doc.ok).toBe(false);
    expect(!doc.ok && doc.error.code).toBe("not_found");
  });
});

// ---------------------------------------------------------------------------
// 3. readVersion — one blob at a historical version.
// ---------------------------------------------------------------------------

describe("#235 — readVersion reads one blob", () => {
  it("reads a historical version through readFile, never snapshotting that ref", async () => {
    const h = await makeHarness("ws-cost-version");
    const v1 = await h.stage({ "a.md": "one\n" });
    await h.stage({ "a.md": "two\n", "b.md": "bravo\n" });

    const readFileSpy = spyOnReadFile(h.backend);
    h.snapshotSpy.mockClear();

    const got = await h.newStore().readVersion("a.md", v1);
    expect(got.ok).toBe(true);
    expect(got.ok && got.value.encoding === "text" && got.value.content).toBe("one\n");

    expect(h.snapshotSpy).toHaveBeenCalledTimes(0);
    expect(readFileSpy.mock.calls.some(([ref, path]) => ref === v1 && path === "a.md")).toBe(true);
  });

  it("is not_found for an unknown versionId (garbage and well-formed alike)", async () => {
    const h = await makeHarness("ws-cost-version-unknown");
    await h.stage({ "a.md": "one\n" });
    const store = h.newStore();

    const garbage = await store.readVersion("a.md", "not-a-version");
    expect(garbage.ok).toBe(false);
    expect(!garbage.ok && garbage.error.code).toBe("not_found");

    const missingOid = await store.readVersion("a.md", ABSENT_OID);
    expect(missingOid.ok).toBe(false);
    expect(!missingOid.ok && missingOid.error.code).toBe("not_found");

    const missingUlid = await store.readVersion("a.md", ABSENT_ULID);
    expect(missingUlid.ok).toBe(false);
    expect(!missingUlid.ok && missingUlid.error.code).toBe("not_found");
  });

  it("is not_found for a path absent in that version", async () => {
    const h = await makeHarness("ws-cost-version-absent-path");
    const v1 = await h.stage({ "a.md": "one\n" });
    await h.stage({ "b.md": "bravo\n" });

    const got = await h.newStore().readVersion("b.md", v1);
    expect(got.ok).toBe(false);
    expect(!got.ok && got.error.code).toBe("not_found");
  });

  it("refuses non-canonical spellings of a path, exactly as read() does", async () => {
    // The single-blob seam resolves a path by tree descent, which tolerates
    // "docs//a.md" and "/docs/a.md"; the store's isSafeRelativePath gate is
    // what keeps readVersion agreeing with read/history on what a path is.
    const h = await makeHarness("ws-cost-version-noncanonical");
    const v1 = await h.stage({ "docs/a.md": "alpha\n" });
    const store = h.newStore();

    for (const spelling of ["docs//a.md", "/docs/a.md", "docs/../docs/a.md"]) {
      const version = await store.readVersion(spelling, v1);
      expect(version.ok, spelling).toBe(false);
      expect(!version.ok && version.error.code, spelling).toBe("not_found");
      const live = await store.read(spelling);
      expect(live.ok, spelling).toBe(false);
    }
    const canonical = await store.readVersion("docs/a.md", v1);
    expect(canonical.ok && canonical.value.encoding === "text" && canonical.value.content).toBe("alpha\n");
  });

  it("round-trips a binary-format document's exact bytes", async () => {
    const h = await makeHarness("ws-cost-version-binary");
    const bytes = randomBytes(2048);
    const v1 = await h.stage({ "deck.docx": toFileContent(bytes) });
    await h.stage({ "deck.docx": toFileContent(randomBytes(2048)) });

    const got = await h.newStore().readVersion("deck.docx", v1);
    expect(got.ok).toBe(true);
    if (got.ok && got.value.encoding === "binary") {
      expect(Buffer.from(got.value.bytes).equals(bytes)).toBe(true);
    } else {
      expect.unreachable("expected a binary version read");
    }
  });
});

// ---------------------------------------------------------------------------
// 4. save() — the CAS base check is one blob at the base version.
// ---------------------------------------------------------------------------

describe("#235 — the save CAS base check reads one blob", () => {
  it("accepts a stale base when THIS document is unchanged, without snapshotting the base", async () => {
    const h = await makeHarness("ws-cost-save-lenient");
    const v1 = await h.stage({ "a.md": "alpha\n", "b.md": "bravo\n" });
    // An unrelated document moves the workspace-global tip.
    const v2 = await h.stage({ "b.md": "bravo edited\n" });
    expect(v2).not.toBe(v1);

    const readFileSpy = spyOnReadFile(h.backend);
    h.snapshotSpy.mockClear();

    const saved = await h.newStore().save("a.md", { content: "alpha edited\n", baseVersionId: v1 }, PRINCIPAL);
    expect(saved.ok).toBe(true);

    // The tip IS legitimately snapshotted (in-mutex CAS read); the stale base
    // must only ever be touched one blob at a time.
    expect(snapshotRefs(h.snapshotSpy)).not.toContain(v1);
    expect(readFileSpy.mock.calls.some(([ref, path]) => ref === v1 && path === "a.md")).toBe(true);
  });

  it("is precondition_failed when the document itself changed between base and tip", async () => {
    const h = await makeHarness("ws-cost-save-stale");
    const v1 = await h.stage({ "a.md": "alpha\n" });
    await h.stage({ "a.md": "alpha from elsewhere\n" });

    const saved = await h.newStore().save("a.md", { content: "mine\n", baseVersionId: v1 }, PRINCIPAL);
    expect(saved.ok).toBe(false);
    expect(!saved.ok && saved.error.code).toBe("precondition_failed");
  });

  it("is precondition_failed (not server_error) for a garbage baseVersionId", async () => {
    const h = await makeHarness("ws-cost-save-garbage");
    await h.stage({ "a.md": "alpha\n" });
    const store = h.newStore();

    const garbage = await store.save("a.md", { content: "mine\n", baseVersionId: "not-a-version" }, PRINCIPAL);
    expect(garbage.ok).toBe(false);
    expect(!garbage.ok && garbage.error.code).toBe("precondition_failed");

    const missingOid = await store.save("a.md", { content: "mine\n", baseVersionId: ABSENT_OID }, PRINCIPAL);
    expect(missingOid.ok).toBe(false);
    expect(!missingOid.ok && missingOid.error.code).toBe("precondition_failed");

    const missingUlid = await store.save("a.md", { content: "mine\n", baseVersionId: ABSENT_ULID }, PRINCIPAL);
    expect(missingUlid.ok).toBe(false);
    expect(!missingUlid.ok && missingUlid.error.code).toBe("precondition_failed");
  });
});

// ---------------------------------------------------------------------------
// 5. rollback — one blob at the chosen version.
// ---------------------------------------------------------------------------

describe("#235 — rollback reads one blob", () => {
  it("restores exact bytes through readFile, never snapshotting the chosen version", async () => {
    const h = await makeHarness("ws-cost-rollback");
    const original = randomBytes(1024);
    const v1 = await h.stage({ "deck.docx": toFileContent(original) });
    await h.stage({ "deck.docx": toFileContent(randomBytes(1024)) });

    const readFileSpy = spyOnReadFile(h.backend);
    h.snapshotSpy.mockClear();

    const rolled = await h.newStore().rollback("deck.docx", v1);
    expect(rolled.ok).toBe(true);
    expect(rolled.ok && rolled.value.kind).toBe("restored");

    expect(snapshotRefs(h.snapshotSpy)).not.toContain(v1);
    expect(readFileSpy.mock.calls.some(([ref, path]) => ref === v1 && path === "deck.docx")).toBe(true);

    // Exact bytes, no UTF-8 round trip (issue #41).
    const after = await h.newStore().read("deck.docx");
    expect(after.ok).toBe(true);
    if (after.ok && after.value.encoding === "binary") {
      expect(Buffer.from(after.value.bytes).equals(original)).toBe(true);
    } else {
      expect.unreachable("expected a binary read after rollback");
    }
  });

  it("is not_found for an unknown versionId (garbage and well-formed alike)", async () => {
    const h = await makeHarness("ws-cost-rollback-unknown");
    await h.stage({ "a.md": "alpha\n" });
    const store = h.newStore();

    const garbage = await store.rollback("a.md", "not-a-version");
    expect(garbage.ok).toBe(false);
    expect(!garbage.ok && garbage.error.code).toBe("not_found");

    const missingOid = await store.rollback("a.md", ABSENT_OID);
    expect(missingOid.ok).toBe(false);
    expect(!missingOid.ok && missingOid.error.code).toBe("not_found");

    const missingUlid = await store.rollback("a.md", ABSENT_ULID);
    expect(missingUlid.ok).toBe(false);
    expect(!missingUlid.ok && missingUlid.error.code).toBe("not_found");
  });
});

// ---------------------------------------------------------------------------
// 6. The write slice's in-mutex read is the target blob, nothing else.
// ---------------------------------------------------------------------------

describe("#235 — the write slice's tip read is doc-surface filtered", () => {
  it("never decrypts assets inside the workspace mutex", async () => {
    // Issue #497 made this strictly stronger: the locked save no longer reads
    // the doc-surface TREE at all (it was filtered, but still every document),
    // only the target blob at the in-lock head — so no asset, and no other
    // document, is decrypted inside the mutex.
    const h = await makeHarness("ws-cost-write-filter");
    const base = await h.stage({
      "x.md": "ex\n",
      "x.png": toFileContent(randomBytes(4096)),
    });
    const readFileSpy = spyOnReadFile(h.backend);
    h.snapshotSpy.mockClear();

    const saved = await h.newStore().save("x.md", { content: "ex edited\n", baseVersionId: base }, PRINCIPAL);
    expect(saved.ok).toBe(true);

    expect(h.snapshotSpy).not.toHaveBeenCalled();
    expect(readFileSpy.mock.calls.map(([, path]) => path)).toEqual(["x.md"]);
  });
});

// ---------------------------------------------------------------------------
// 7. Cache shape isolation.
// ---------------------------------------------------------------------------

describe("#235 — tip-snapshot cache shapes are independent", () => {
  it('keeps "docs" and "wire" entries apart, and evicts both', async () => {
    const ws = "ws-cost-shapes";
    const tip = "tip-oid-shape";
    let docsLoads = 0;
    let wireLoads = 0;

    const loadDocs = async () => {
      docsLoads += 1;
      return { tip, files: { "a.md": "alpha\n" } as Record<string, FileContent> };
    };
    const loadWire = async () => {
      wireLoads += 1;
      return {
        tip,
        files: { "a.md": "alpha\n", "x.png": toFileContent(randomBytes(16)) } as Record<string, FileContent>,
      };
    };

    const docs = await withTipSnapshot(ws, tip, "docs", loadDocs);
    const wire = await withTipSnapshot(ws, tip, "wire", loadWire);

    // Both loaders ran — neither shape was served the other's tree.
    expect(docsLoads).toBe(1);
    expect(wireLoads).toBe(1);
    expect(Object.keys(docs.files)).toEqual(["a.md"]);
    expect(Object.keys(wire.files).sort()).toEqual(["a.md", "x.png"]);

    // Both are now cached.
    await withTipSnapshot(ws, tip, "docs", loadDocs);
    await withTipSnapshot(ws, tip, "wire", loadWire);
    expect(docsLoads).toBe(1);
    expect(wireLoads).toBe(1);

    evictTipSnapshots(ws);
    await withTipSnapshot(ws, tip, "docs", loadDocs);
    await withTipSnapshot(ws, tip, "wire", loadWire);
    expect(docsLoads).toBe(2);
    expect(wireLoads).toBe(2);
  });

  it("readDocTipSnapshot never materializes an asset path", async () => {
    const h = await makeHarness("ws-cost-doc-shape");
    const tip = await h.stage({
      "a.md": "alpha\n",
      "img/logo.png": toFileContent(randomBytes(4096)),
    });

    const snap = await readDocTipSnapshot(h.backend, h.workspaceId, tip);
    expect(Object.keys(snap.files)).toEqual(["a.md"]);
    expect(snap.tip).toBe(tip);
  });
});
