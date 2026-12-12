// Issue #513: a cloud workspace-map read must not read every document.
//
// The cloud listing has no `modifiedAt`, so the sweep's listing key never
// matched and every `read_workspace_map` read each document through
// `buildReadResult` just to find its `contentHash` unchanged. BackendDocStore
// now lists each document's BLOB oid (on the version store, the sha256 of its
// plaintext) on its sweep enumeration (`listAll`), and the sweep reuses an
// entry built from the same oid without a read. These cases drive the real
// store over the in-memory version store; no Postgres.

import { beforeEach, describe, expect, it } from "vitest";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import {
  createMemoryWorkspaceMapStore,
  readWorkspaceMap,
  refreshWorkspaceMap,
  type MapSweepSource,
} from "@draftmesh/engine/docs/workspace-map";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { resetTipOidCache } from "@draftmesh/server/docs/tip-oid-cache";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";

const SEED_AUTHOR = { name: "Seeder", email: "seed@example.com" };
const PRINCIPAL: DocPrincipal = {
  principalId: "p-513",
  displayName: "Map Reader",
  email: "map-513@example.com",
  principalKind: "user",
};
const DOC_COUNT = 12;
const REQ_ROOT = { path: "", depth: 3, format: "json" as const };

let wsCounter = 0;

beforeEach(() => {
  resetTipSnapshotCache();
  resetTipOidCache();
});

async function makeStore(): Promise<{ store: DocStore; workspaceId: string }> {
  const backend = createTestVersionBackend();
  const files: Record<string, string> = {
    "README.md": "# Handbook\n\nThe handbook every new teammate reads first, before anything else in here.\n",
  };
  for (let i = 0; i < DOC_COUNT; i += 1) {
    files[`notes/doc-${String(i).padStart(2, "0")}.md`] =
      `# Doc ${i}\n\nDocument number ${i} explains one small part of the system in plain prose.\n\n## Detail\n\nMore.\n`;
  }
  // Seeded through `commit`, the path every production write takes.
  await backend.commit({ files, message: "seed", author: SEED_AUTHOR });
  wsCounter += 1;
  const workspaceId = `ws-513-${wsCounter}`;
  const store = createBackendDocStore({
    backend,
    maxDocumentBytes: 1_000_000,
    workspaceId,
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "Map Reader", email: "map@draftmesh.internal" },
  });
  return { store, workspaceId };
}

/** The sweep's view of `store`, with every document read recorded. */
function spied(store: DocStore, opts: { withListAll: boolean }): { source: MapSweepSource; reads: string[] } {
  const reads: string[] = [];
  const source: MapSweepSource = {
    list: (query) => store.list(query),
    ...(opts.withListAll && store.listAll !== undefined ? { listAll: () => store.listAll!() } : {}),
    read: async (path) => {
      reads.push(path);
      return store.read(path);
    },
  };
  return { source, reads };
}

describe("cloud workspace map — unchanged documents are never read (#513)", () => {
  it("lists a blob oid per document on the sweep enumeration, and never on the paged wire listing", async () => {
    const { store } = await makeStore();
    const all = await store.listAll!();
    if (!all.ok) throw new Error("listAll failed");
    expect(all.value).toHaveLength(DOC_COUNT + 1);
    // The version store's blob oid is the sha256 of the plaintext (git's was a 40-hex sha1).
    for (const item of all.value) expect(item.blobOid).toMatch(/^[0-9a-f]{64}$/u);

    const page = await store.list({ pageSize: 500, cursor: null });
    if (!page.ok) throw new Error("list failed");
    // Same rows, same order — minus the internal token.
    expect(page.value.docs).toEqual(all.value.map(({ blobOid: _oid, ...row }) => row));
    for (const row of page.value.docs) expect(row).not.toHaveProperty("blobOid");
  });

  it("a warm map read of N unchanged documents reads none; one save → exactly one read", async () => {
    const { store, workspaceId } = await makeStore();
    const mapStore = createMemoryWorkspaceMapStore();
    const { source, reads } = spied(store, { withListAll: true });

    const cold = await refreshWorkspaceMap(source, { workspaceId, store: mapStore });
    expect(cold.ok).toBe(true);
    expect(reads).toHaveLength(DOC_COUNT + 1);

    reads.length = 0;
    const warm = await readWorkspaceMap(source, REQ_ROOT, { workspaceId, store: mapStore });
    expect(warm.ok).toBe(true);
    expect(reads).toEqual([]);

    const current = await store.read("notes/doc-03.md");
    if (!current.ok) throw new Error("read failed");
    const saved = await store.save(
      "notes/doc-03.md",
      {
        content: "# Doc three, revised\n\nA rewritten opening paragraph that is long enough to be the lead.\n",
        baseVersionId: current.value.versionId,
      },
      PRINCIPAL
    );
    expect(saved.ok).toBe(true);

    reads.length = 0;
    const after = await refreshWorkspaceMap(source, { workspaceId, store: mapStore });
    expect(reads).toEqual(["notes/doc-03.md"]);
    expect(after.ok && after.value.map.docs["notes/doc-03.md"]?.title).toBe("Doc three, revised");

    // …and the save's new oid persisted: the next read is free again.
    reads.length = 0;
    await refreshWorkspaceMap(source, { workspaceId, store: mapStore });
    expect(reads).toEqual([]);
  });

  it("serves the identical map a read-every-document sweep does", async () => {
    const { store, workspaceId } = await makeStore();

    // Keyed on the oid, warm (a second read, served from reuse)…
    const keyed = spied(store, { withListAll: true });
    const keyedStore = createMemoryWorkspaceMapStore();
    await readWorkspaceMap(keyed.source, REQ_ROOT, { workspaceId, store: keyedStore });
    const byOid = await readWorkspaceMap(keyed.source, REQ_ROOT, { workspaceId, store: keyedStore });

    // …against the pre-#513 path: paged list, no oid, every document read.
    const legacy = spied(store, { withListAll: false });
    const legacyStore = createMemoryWorkspaceMapStore();
    await readWorkspaceMap(legacy.source, REQ_ROOT, { workspaceId, store: legacyStore });
    legacy.reads.length = 0;
    const byRead = await readWorkspaceMap(legacy.source, REQ_ROOT, { workspaceId, store: legacyStore });
    expect(legacy.reads).toHaveLength(DOC_COUNT + 1);

    expect(byOid.ok && byRead.ok).toBe(true);
    expect(byOid).toEqual(byRead);
    // The public map output never carries the internal token.
    expect(JSON.stringify(byOid)).not.toContain("blobOid");
  });
});
