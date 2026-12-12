// CWEB-002/004 — BackendDocStore over a VersionBackend.
//
// Runs the FULL shared DocStore contract suite (read + write slices, CWEB-004
// AC3: divergence from FsDocStore = failure) against createBackendDocStore
// over the version-store test fixture (#1407 wave E unit 3), plus the slice
// specifics: the ADR-013 scope predicate, paging cursors, version reads, and
// the size gate. The harness's `seedSnapshot` seeding (a stand-in for
// send-delta) is retained for the legacy-non-md cases that cannot be created
// through the store surface. No Postgres involved — workspace resolution is
// covered by the cloud-host integration suite.

import { describe, it, expect, beforeEach } from "vitest";
import { createTestVersionBackend, seedSnapshot } from "../helpers/version-store-fixture.js";
import type { FileContent, VersionBackend } from "@draftmesh/engine/version/backend";
import { toFileContent } from "@draftmesh/engine/version/file-content";
import {
  docStoreAssetContractCases,
  docStoreContractCases,
} from "@draftmesh/engine/docs/doc-store-contract";
import type { ObservedCommit } from "@draftmesh/engine/docs/doc-store-contract";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import type { CaptureResult } from "@draftmesh/engine/version/commit-audit";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import type { BackendDocStoreOptions } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";

const PRINCIPAL: DocPrincipal = {
  principalId: "p-backend-contract",
  displayName: "Backend Contract Tester",
  email: null,
  principalKind: "user",
};

const SEED_AUTHOR = { name: "Sync Seeder", email: "seed@example.com" };

// The tip-snapshot cache is PROCESS-scope and keyed by (workspaceId, head oid).
// Every case here reuses one constant workspaceId over its own fresh temp repo,
// and two identically-seeded repos can produce the same commit oid — so without
// this reset one case could be served another's tree.
beforeEach(() => {
  resetTipSnapshotCache();
});

interface Harness {
  store: DocStore;
  backend: VersionBackend;
  /** Every commit the store emitted on `onCommit`, oldest first (issue #226). */
  observed: ObservedCommit[];
  /** Every `doc.commit` the store handed its audit sink, oldest first (issue #707). */
  audited: CaptureResult[];
  /** The full commit events (created/deleted lists included), oldest first. */
  commits: Array<{ paths: string[]; createdPaths: string[]; deletedPaths: string[] }>;
  /** stageSnapshot-based seeding — the same write path a sync push uses. */
  seed: (path: string, content: string) => Promise<{ versionId: string }>;
  /** The same seeding for raw BYTES (image assets, issue #73). */
  seedBytes: (path: string, bytes: Uint8Array) => Promise<{ versionId: string }>;
  /** Issue #1648: the same workspace for a caller outside the deleted-file set (`tombstoneReads: false`). */
  walledStore: DocStore;
}

async function makeHarness(opts?: {
  maxDocumentBytes?: number;
  /**
   * Wrap the backend the STORE is built on, leaving `seed` writing through
   * the raw one — so a counter only sees the store's own reads.
   */
  wrapBackend?: (backend: VersionBackend) => VersionBackend;
  /** Issue #1648: build the store with `documentDeletedReason` (default off). */
  documentDeletedReason?: boolean;
}): Promise<Harness> {
  const backend = createTestVersionBackend();

  // stageSnapshot has snapshot-replace semantics (the tree is rebuilt from
  // exactly the given files), so the harness accumulates the full map the
  // way a device's send-delta base does.
  const files: Record<string, FileContent> = {};
  const stage = async (path: string, content: FileContent): Promise<{ versionId: string }> => {
    files[path] = content;
    const versionId = await seedSnapshot(backend, { ...files }, { message: `seed ${path}`, author: SEED_AUTHOR });
    return { versionId };
  };
  const seed = async (path: string, content: string): Promise<{ versionId: string }> => stage(path, content);
  // Assets ride the SAME push-shaped write path, carrying bytes through the
  // canonical toFileContent rule the sync wire applies (issue #73).
  const seedBytes = async (path: string, bytes: Uint8Array): Promise<{ versionId: string }> =>
    stage(path, toFileContent(bytes));

  const observed: ObservedCommit[] = [];
  const audited: CaptureResult[] = [];
  const commits: Harness["commits"] = [];
  const storeOptions: BackendDocStoreOptions = {
      backend: opts?.wrapBackend?.(backend) ?? backend,
      maxDocumentBytes: opts?.maxDocumentBytes ?? 1_000_000,
      ...(opts?.documentDeletedReason === true ? { documentDeletedReason: true } : {}),
      workspaceId: "ws-contract",
      audit: {
        record: async (result) => {
          audited.push(result);
        },
        recordRollback: async () => {},
      },
      fallbackCommitAuthor: { name: "Backend Contract Tester", email: "p-backend-contract@draftmesh.internal" },
      // Issue #226: the commit-observation seam the contract's receipt case
      // reads — the same `onCommit` the cloud fan-out consumes in production.
      onCommit: (commit) => {
        observed.push({ paths: commit.paths, mintedMarkers: commit.mintedMarkers });
        commits.push({ paths: commit.paths, createdPaths: commit.createdPaths, deletedPaths: commit.deletedPaths });
      },
  };
  return {
    backend,
    seed,
    seedBytes,
    observed,
    audited,
    commits,
    store: createBackendDocStore(storeOptions),
    walledStore: createBackendDocStore({ ...storeOptions, tombstoneReads: false }),
  };
}

describe("BackendDocStore — shared DocStore contract suite (FULL, CWEB-004)", () => {
  // Full implementation: no seed hook — every case creates content through
  // the store's own save path, exactly like the FsDocStore contract run.
  const makeContext = async () => {
    const h = await makeHarness();
    // `.markdown` is outside the sync scope this store lists by (ADR-013),
    // even though the local host lists it — the write gate is per host, so
    // the contract's example path is too.
    return {
      store: h.store,
      walledReader: h.walledStore,
      principal: PRINCIPAL,
      observedCommits: () => h.observed,
      unlistablePath: "legacy.markdown",
      // The binary slice's over-cap case (issue #139 I5) needs the cap the
      // harness builds the store with.
      maxDocumentBytes: 1_000_000,
    };
  };

  for (const contractCase of docStoreContractCases()) {
    it(contractCase.name, async () => {
      await contractCase.run(makeContext);
    });
  }
});

// Issue #1648: the delete cases again with `documentDeletedReason` on (what
// U4's flag turns on): a write against a deleted file says so.
describe("BackendDocStore — delete contract cases with documentDeletedReason on (#1648)", () => {
  const makeContext = async () => {
    const h = await makeHarness({ documentDeletedReason: true });
    return {
      store: h.store,
      principal: PRINCIPAL,
      observedCommits: () => h.observed,
      unlistablePath: "legacy.markdown",
      maxDocumentBytes: 1_000_000,
      documentDeletedReason: true,
    };
  };
  for (const contractCase of docStoreContractCases().filter((c) => c.name.includes("(when implemented)"))) {
    it(contractCase.name, async () => {
      await contractCase.run(makeContext);
    });
  }
});

describe("BackendDocStore — remove (issue #707, agent-memory D3)", () => {
  // The contract's remove case passes VACUOUSLY for a store without the
  // method, so the method's presence is pinned here: the cloud decide route
  // answers `feature_unavailable` for a store that lacks it.
  it("implements remove: a new version, the doc.commit audit and commit event name the deletion, history keeps the create", async () => {
    const { store, audited, commits } = await makeHarness();
    expect(typeof store.remove).toBe("function");
    const created = await store.save("memory/t/proposed/2026-01-01-x.md", { content: "x\n", baseVersionId: "" }, PRINCIPAL);
    if (!created.ok) throw new Error("create failed");
    // Another document moves the tip: the per-document base rule still admits
    // the remove against the create's version (save's leniency, not rename's).
    const other = await store.save("other.md", { content: "o\n", baseVersionId: "" }, PRINCIPAL);
    expect(other.ok).toBe(true);
    expect(await store.remove!("memory/t/proposed/2026-01-01-x.md", "")).toEqual({
      ok: false,
      error: { code: "base_required" },
    });
    expect(await store.remove!("notes.txt", created.value.versionId)).toEqual({
      ok: false,
      error: { code: "bad_request" },
    });
    const removed = await store.remove!("memory/t/proposed/2026-01-01-x.md", created.value.versionId);
    if (!removed.ok) throw new Error(`remove failed: ${JSON.stringify(removed)}`);
    expect(audited.at(-1)).toMatchObject({
      versionId: removed.value.versionId,
      changedPaths: ["memory/t/proposed/2026-01-01-x.md"],
      removedPaths: ["memory/t/proposed/2026-01-01-x.md"],
    });
    expect(commits.at(-1)).toEqual({
      paths: ["memory/t/proposed/2026-01-01-x.md"],
      createdPaths: [],
      deletedPaths: ["memory/t/proposed/2026-01-01-x.md"],
    });
    expect(await store.read("memory/t/proposed/2026-01-01-x.md")).toEqual({ ok: false, error: { code: "not_found" } });
    const history = await store.history("memory/t/proposed/2026-01-01-x.md", { pageSize: 10, cursor: null });
    if (!history.ok) throw new Error("history failed");
    expect(history.value.items.map((i) => i.versionId)).toContain(created.value.versionId);
    // A path that never existed is still a 404, with or without a cursor.
    expect(await store.history("never.md", { pageSize: 10, cursor: null })).toEqual({ ok: false, error: { code: "not_found" } });
    expect(await store.history("never.md", { pageSize: 10, cursor: created.value.versionId })).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
    // The survivor is untouched.
    expect((await store.read("other.md")).ok).toBe(true);
  });
});

describe("BackendDocStore — rollback when the document moves under its commit (wave D)", () => {
  /**
   * Land `racer` on plan.md through the raw backend just before the store's
   * FIRST commit, so that commit's compare-and-set sees the document moved.
   */
  async function racedHarness(racer: string) {
    let raced = false;
    let seedRaw: ((path: string, content: string) => Promise<{ versionId: string }>) | null = null;
    const h = await makeHarness({
      wrapBackend: (backend) =>
        new Proxy(backend, {
          get(target, prop) {
            const value: unknown = Reflect.get(target, prop);
            if (typeof value !== "function") return value;
            const bound = (value as (...args: unknown[]) => unknown).bind(target);
            if (prop !== "commit") return bound;
            return async (...args: unknown[]) => {
              if (!raced) {
                raced = true;
                await seedRaw!("plan.md", racer);
              }
              return bound(...args);
            };
          },
        }),
    });
    seedRaw = h.seed;
    return h;
  }

  it("a document that moved to the restored bytes answers noop: concurrent rollbacks converge", async () => {
    const h = await racedHarness("alpha\n");
    const v1 = (await h.seed("plan.md", "alpha\n")).versionId;
    await h.seed("plan.md", "bravo\n");
    expect(await h.store.rollback!("plan.md", v1)).toEqual({ ok: true, value: { kind: "noop" } });
    expect(await h.store.read("plan.md")).toMatchObject({ ok: true, value: { content: "alpha\n" } });
    expect(h.observed).toEqual([]);
  });

  it("a document that moved to other bytes is still the 412: the re-check never overwrites", async () => {
    const h = await racedHarness("charlie\n");
    const v1 = (await h.seed("plan.md", "alpha\n")).versionId;
    await h.seed("plan.md", "bravo\n");
    const refused = await h.store.rollback!("plan.md", v1);
    // Issue #1582: the commit-time refusal names its reason and the head.
    const head = await h.store.read("plan.md");
    expect(refused).toEqual({
      ok: false,
      error: {
        code: "precondition_failed",
        staleReason: "document_moved",
        currentVersionId: head.ok ? head.value.versionId : "",
      },
    });
    expect(!refused.ok && refused.error.stalePath).toBe("plan.md");
    expect(await h.store.read("plan.md")).toMatchObject({ ok: true, value: { content: "charlie\n" } });
    expect(h.observed).toEqual([]);
  });
});

describe("BackendDocStore — issue #206 own-version lookup", () => {
  /**
   * The lookup is resolved BEFORE the workspace mutex (a budget-length walk
   * must never run inside a lock the whole workspace's writes serialize on),
   * which puts it ahead of `readForWrite` — the only thing that establishes
   * the document exists. Without a tip gate of its own, a well-formed path for
   * a document that is not there buys the WORST-CASE walk (nothing can ever
   * match, so it runs the full scan budget, one decrypted tree read each) on
   * its way to a `not_found` that was inevitable.
   *
   * `log` is the walk's only entry point, so counting it counts the walk.
   */
  it("does not walk the log for a well-formed path that does not exist at the tip", async () => {
    let logCalls = 0;
    const { store, seed } = await makeHarness({
      // The encrypting backend is a CLASS instance holding private fields, so
      // neither a `{ ...backend }` spread (its methods are on the prototype,
      // not own properties) nor an `Object.create` delegate (private-field
      // access throws for any `this` that is not the real instance) works. A
      // Proxy handing back methods BOUND TO THE TARGET does.
      wrapBackend: (backend) =>
        new Proxy(backend, {
          get(target, prop) {
            const value: unknown = Reflect.get(target, prop);
            if (typeof value !== "function") return value;
            const bound = (value as (...args: unknown[]) => unknown).bind(target);
            if (prop !== "log") return bound;
            return (...args: unknown[]) => {
              logCalls += 1;
              return bound(...args);
            };
          },
        }),
    });
    // Enough history that a walk would be unmistakable in the count.
    let base = "";
    for (let i = 0; i < 5; i++) {
      base = (await seed("real.md", `# Real\n\nrevision ${i}\n`)).versionId;
    }

    expect(
      await store.recordApproval(
        "ghost.md",
        { decision: "approved", baseVersionId: "" },
        PRINCIPAL
      )
    ).toEqual({ ok: false, error: { code: "not_found" } });
    expect(logCalls).toBe(0);

    // Same for the marker path's approval_request arm.
    expect(
      await store.addMarker(
        "ghost.md",
        {
          type: "approval_request",
          baseVersionId: "",
          // Ignored for a request (it is an obligation over the document) but
          // required by the one wire shape.
          anchor: { quote: "", spliceByteOffset: 0 },
          payload: { note: "please review" },
        },
        PRINCIPAL
      )
    ).toEqual({ ok: false, error: { code: "not_found" } });
    expect(logCalls).toBe(0);

    // The gate is not blanket short-circuiting: a document that DOES exist
    // still resolves its own version — the walk is the whole point of #206.
    const approved = await store.recordApproval(
      "real.md",
      { decision: "approved", baseVersionId: base },
      PRINCIPAL
    );
    expect(approved.ok).toBe(true);
    expect(logCalls).toBeGreaterThan(0);
    // And the record really did pin that own version, not the base it was
    // handed — `base` here IS the tip, so assert on the shape instead: the
    // pin is present and names a version this document's history contains.
    if (!approved.ok) throw new Error("unreachable");
    const record = approved.value.approvals.at(-1);
    expect((record?.payload as { versionId?: unknown } | undefined)?.versionId).toBe(base);
  });
});

describe("BackendDocStore — ADR-013 scope predicate (non-md legacy content)", () => {
  it("excludes non-.md paths from list and read with the sync predicate", async () => {
    const { store, seed } = await makeHarness();
    await seed("notes.md", "md content\n");
    await seed("legacy.txt", "legacy row content\n");
    await seed("image.png", "not-really-a-png\n");

    const list = await store.list({ pageSize: 10, cursor: null });
    expect(list.ok).toBe(true);
    if (list.ok) {
      expect(list.value.docs.map((d) => d.path)).toEqual(["notes.md"]);
    }

    expect(await store.read("legacy.txt")).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
    expect(await store.history("legacy.txt", { pageSize: 10, cursor: null })).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
  });

  it("is case-insensitive on the extension, exactly like the sync scope", async () => {
    const { store, seed } = await makeHarness();
    await seed("README.MD", "caps\n");
    const read = await store.read("README.MD");
    expect(read.ok).toBe(true);
  });

  it("lists and reads Python and shell source as exact, markerless text", async () => {
    const { store, seed } = await makeHarness();
    const python =
      "#!/usr/bin/env python3\r\nprint('café')\r\n" +
      '<!-- @draftmesh{"type":"comment","id":"literal"} -->\r\n';
    const shell = "#!/bin/sh\nprintf '%s\\n' '雪'\n";
    await seed("scripts/check.py", python);
    await seed("scripts/run.sh", shell);

    const listed = await store.list({ pageSize: 10, cursor: null });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.docs.map((doc) => doc.path)).toEqual([
      "scripts/check.py",
      "scripts/run.sh",
    ]);

    for (const [path, content] of [
      ["scripts/check.py", python],
      ["scripts/run.sh", shell],
    ] as const) {
      const read = await store.read(path);
      expect(read.ok).toBe(true);
      if (!read.ok || read.value.encoding !== "text") continue;
      expect(read.value.content).toBe(content);
      expect(read.value.markers).toEqual([]);
      expect(read.value.degradedCount).toBe(0);
      expect(read.value.duplicateIdCount).toBe(0);
    }
  });
});

describe("BackendDocStore — list paging", () => {
  it("pages with the fs implementation's after-path cursor semantics", async () => {
    const { store, seed } = await makeHarness();
    await seed("a.md", "a\n");
    await seed("b.md", "b\n");
    await seed("c.md", "c\n");

    const page1 = await store.list({ pageSize: 2, cursor: null });
    expect(page1.ok).toBe(true);
    if (!page1.ok) return;
    expect(page1.value.docs.map((d) => d.path)).toEqual(["a.md", "b.md"]);
    expect(page1.value.nextCursor).not.toBeNull();

    const page2 = await store.list({ pageSize: 2, cursor: page1.value.nextCursor });
    expect(page2.ok).toBe(true);
    if (!page2.ok) return;
    expect(page2.value.docs.map((d) => d.path)).toEqual(["c.md"]);
    expect(page2.value.nextCursor).toBeNull();
  });

  it("rejects a malformed cursor as bad_request", async () => {
    const { store, seed } = await makeHarness();
    await seed("a.md", "a\n");
    const result = await store.list({ pageSize: 2, cursor: "!!!not-base64url!!!" });
    expect(result).toEqual({ ok: false, error: { code: "bad_request" } });
  });

  it("reports byteSize per doc (modifiedAt omitted — no per-file mtime exists)", async () => {
    const { store, seed } = await makeHarness();
    await seed("a.md", "12345\n");
    const list = await store.list({ pageSize: 10, cursor: null });
    expect(list.ok).toBe(true);
    if (list.ok) {
      expect(list.value.docs[0]).toEqual({ path: "a.md", byteSize: 6 });
    }
  });
});

describe("BackendDocStore — version reads", () => {
  it("readVersion with an unknown versionId is not_found (opaque token, no oracle)", async () => {
    const { store, seed } = await makeHarness();
    await seed("plan.md", "v1\n");
    expect(await store.readVersion("plan.md", "0000000000000000000000000000000000000000")).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
  });

  it("readVersion of a path absent in that version is not_found", async () => {
    const { store, seed } = await makeHarness();
    const v1 = await seed("plan.md", "v1\n");
    await seed("later.md", "added later\n");
    expect(await store.readVersion("later.md", v1.versionId)).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
  });

  it("history with a garbage cursor is bad_request", async () => {
    const { store, seed } = await makeHarness();
    await seed("plan.md", "v1\n");
    const result = await store.history("plan.md", { pageSize: 5, cursor: "no-such-version" });
    expect(result).toEqual({ ok: false, error: { code: "bad_request" } });
  });
});

describe("BackendDocStore — empty workspace and size gate", () => {
  it("an empty workspace (no synced snapshot yet) lists empty and reads not_found", async () => {
    const { store } = await makeHarness();
    expect(await store.list({ pageSize: 10, cursor: null })).toEqual({
      ok: true,
      value: { docs: [], nextCursor: null },
    });
    expect(await store.read("anything.md")).toEqual({ ok: false, error: { code: "not_found" } });
    expect(await store.history("anything.md", { pageSize: 10, cursor: null })).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
  });

  it("read of an over-limit document is payload_too_large with limitMb", async () => {
    const { store, seed } = await makeHarness({ maxDocumentBytes: 8 });
    await seed("big.md", "way more than eight bytes\n");
    expect(await store.read("big.md")).toEqual({
      ok: false,
      error: { code: "payload_too_large", limitMb: 0 },
    });
  });
});

describe("BackendDocStore — asset contract slice (issue #73)", () => {
  const makeContext = async () => {
    const h = await makeHarness();
    return {
      store: h.store,
      seedAsset: async (path: string, bytes: Uint8Array): Promise<void> => {
        await h.seedBytes(path, bytes);
      },
      maxDocumentBytes: 1_000_000,
    };
  };

  for (const contractCase of docStoreAssetContractCases()) {
    it(contractCase.name, async () => {
      await contractCase.run(makeContext);
    });
  }
});
