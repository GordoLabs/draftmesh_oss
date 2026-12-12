// Cloud text search must not re-materialize the workspace tree per document.
//
// BackendDocStore serves every read from `tipSnapshot()`, which is
// `backend.head()` + `backend.snapshot(tip)` — a FULL decrypt of the whole
// workspace tree. `searchDocs(mode:"text")` drives the store's own list+read
// from outside (one read per document), so an uncached tipSnapshot makes a
// single search cost O(N) full-tree decrypts — quadratic in content bytes.
//
// On app.dev that lands as the web app's "Can't reach DraftMesh right now."
// toast: the text lane aborts at 10s (search-store.ts) and an AbortError is
// rendered as `{kind:"unreachable"}`. Name mode is computed client-side and
// never calls the server, which is why only text mode fails.
//
// The gate: `backend.snapshot` is called O(1) times per search, not O(N).

import { describe, it, expect } from "vitest";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { searchDocs } from "@draftmesh/engine/docs/search";
import type { SearchSweepSource } from "@draftmesh/engine/docs/search";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { createTestVersionBackend, seedSnapshot } from "../helpers/version-store-fixture.js";

const SEED_AUTHOR = { name: "Sync Seeder", email: "seed@example.com" };

const DOC_COUNT = 120;

const PRINCIPAL: DocPrincipal = {
  principalId: "p-search-cost",
  displayName: "Cost Probe",
  email: null,
  principalKind: "user",
};

/** Wraps a backend so every snapshot/head call is counted. */
function counting(inner: VersionBackend): { backend: VersionBackend; snapshots: () => number } {
  // Patched IN PLACE rather than wrapped: the backend's other methods close
  // over internal state that a spread/Proxy copy does not carry.
  let snapshots = 0;
  const original = inner.snapshot.bind(inner);
  (inner as { snapshot: VersionBackend["snapshot"] }).snapshot = async (versionId) => {
    snapshots += 1;
    return original(versionId);
  };
  return { backend: inner, snapshots: () => snapshots };
}

async function makeStore(): Promise<{
  source: SearchSweepSource;
  snapshots: () => number;
}> {
  const inner = createTestVersionBackend();

  // Seed the whole tree in ONE commit — the shape an imported workspace
  // arrives in, and it keeps seeding cost out of the measurement.
  const files: Record<string, string> = {};
  for (let i = 0; i < DOC_COUNT; i += 1) {
    files[`notes/doc-${String(i).padStart(3, "0")}.md`] =
      `# Doc ${i}\n\nthis document mentions widget somewhere in its prose.\n`;
  }
  await seedSnapshot(inner, files, { message: "seed", author: SEED_AUTHOR });

  const { backend, snapshots } = counting(inner);
  const store = createBackendDocStore({
    backend,
    maxDocumentBytes: 1_000_000,
    workspaceId: "ws-search-cost",
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "Cost Probe", email: "probe@draftmesh.internal" },
  });

  return { source: store as unknown as SearchSweepSource, snapshots };
}

describe("cloud text search — tree materialization cost", () => {
  it(`does not decrypt the workspace tree once per document (${DOC_COUNT} docs)`, async () => {
    const { source, snapshots } = await makeStore();

    const result = await searchDocs(source, { query: "widget", mode: "text", limit: 50 });

    if (!result.ok) throw new Error(`search failed: ${JSON.stringify(result.error)}`);
    // Sanity: the sweep really did read every document.
    expect(result.value.hits.length).toBe(50);

    // A handful of snapshots (list paging + a re-resolve) is fine; one per
    // document is the defect.
    expect(snapshots()).toBeLessThan(10);
    // ...and the bound is not vacuous: the tip cache's loader really does
    // materialize the tree through `backend.snapshot`.
    expect(snapshots()).toBeGreaterThan(0);
  });

  // The memo's one hazard: a read that follows a write in the same request must
  // not be served the pre-write tree. `commitVersion` clears it.
  it("serves a read after a write from the new tip, not the memoized one", async () => {
    const { source } = await makeStore();
    const store = source as unknown as DocStore;

    const before = await store.read("notes/doc-000.md");
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    const saved = await store.save(
      "notes/doc-000.md",
      { content: "# Doc 0\n\nrewritten prose\n", baseVersionId: before.value.versionId },
      PRINCIPAL
    );
    expect(saved.ok).toBe(true);

    const after = await store.read("notes/doc-000.md");
    expect(after.ok).toBe(true);
    if (!after.ok || after.value.encoding !== "text") throw new Error("expected a text read");
    expect(after.value.content).toContain("rewritten prose");
  });
});
