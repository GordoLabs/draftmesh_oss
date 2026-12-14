/**
 * #1642 unit 2, through the hosted store: a cold read of a large document
 * with a stamped open thread, and a comment or reply on one, parse its block
 * table on the worker thread — zero parses on the main thread, and the loop
 * keeps turning meanwhile (a tick counter, never wall-clock). The internal
 * readers that never surface `contextChanged` (the map sweep, the semantic
 * path job) parse nowhere at all.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { anchoredBlockHash, anchoredBlockParses, resetAnchoredBlockCache } from "@draftmesh/engine/docs/anchored-block";
import {
  blockTableWorkerStats,
  configureBlockTableWorker,
  setBlockTableWorkerEnabled,
  stopBlockTableWorker,
} from "@draftmesh/engine/docs/block-table-pool";
import { placementOutlineStats, resetPlacementOutlines } from "@draftmesh/engine/docs/placement-outline";
import { buildReadResult } from "@draftmesh/engine/docs/read-result";
import { refreshWorkspaceMap } from "@draftmesh/engine/docs/workspace-map";
import { refreshPaths, type Embedder, type EmbeddingIndexStore, type StoredIndex } from "@draftmesh/engine/docs/semantic-index";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { createTestVersionBackend, seedSnapshot } from "../helpers/version-store-fixture.js";

const PRINCIPAL: DocPrincipal = { principalId: "p-1642", displayName: "Worker Tester", email: null, principalKind: "user" };

// The worker path is off by default (DRAFTMESH_BLOCK_TABLE_WORKER); these are its tests.
//
// These tests pin ROUTING: a parse the worker can take is done there, never on
// the main thread. The pool also has a wall-clock way out — a caller waits
// 1 s + 10 ms/KiB (~2.2 s for these documents) and then parses synchronously,
// and a request whose expected wait is over that budget is not queued at all.
// That is by design and has its own tests (packages/engine/test/docs/
// block-table-worker.test.ts), but on a loaded 2-vCPU CI runner a 120 KB parse
// can take longer than 2.2 s, and "zero main-thread parses" then failed for a
// reason that is the machine's, not the store's. So the budget is taken out of
// play here, and `workerFallbacks` names the cause if the worker ever does
// hand a parse back.
beforeAll(() => {
  setBlockTableWorkerEnabled(true);
  // Half the 60 s test timeout: a worker that truly stalls still reports `timedOut`.
  configureBlockTableWorker({ timeoutBaseMs: 30_000 });
});

afterAll(() => {
  configureBlockTableWorker({ timeoutBaseMs: undefined });
});

beforeEach(() => {
  resetTipSnapshotCache();
  resetAnchoredBlockCache();
  resetPlacementOutlines();
});

afterEach(async () => {
  await stopBlockTableWorker();
});

/** ~120 KB of realistic Markdown. */
function bigDoc(variant: string): string {
  const out: string[] = [`# Big ${variant}`, ""];
  for (let i = 0; out.join("\n").length < 118_000; i += 1) {
    out.push(
      `## ${i}. Section ${i}`,
      "",
      `Clause ${i} applies here. The parties agree that *notice* is due within ${i} days.`,
      "",
      `- item ${i}a`,
      "",
      "| Part | Rating |",
      "| --- | --- |",
      `| Lid ${i} | IP67 |`,
      ""
    );
  }
  return out.join("\n");
}

/** `base` with a stamped open comment on `quote`, stamped against `against`. */
function stamped(base: string, quote: string, against: string): string {
  const blockHash = anchoredBlockHash(against, { anchor: quote, spliceByteOffset: against.indexOf(quote) + quote.length });
  const envelope = `<!-- @draftmesh${JSON.stringify({
    type: "comment",
    id: "c-1642",
    author: "Elena",
    anchor: quote,
    status: "open",
    payload: { text: "note", blockHash },
  })} -->`;
  const lineEnd = base.indexOf("\n", base.indexOf(quote));
  resetAnchoredBlockCache();
  return `${base.slice(0, lineEnd + 1)}${envelope}\n${base.slice(lineEnd + 1)}`;
}

/** Every way the pool answers "parse it yourself", counted; all zero means the worker took everything. */
function workerFallbacks(): Record<string, number> {
  const { unavailable, queueFull, tooLarge, failed, timedOut, crashed, startFailed, cancelled, heapExceeded } =
    blockTableWorkerStats();
  return { unavailable, queueFull, tooLarge, failed, timedOut, crashed, startFailed, cancelled, heapExceeded };
}

async function ticksDuring<T>(fn: () => Promise<T>): Promise<{ ticks: number; value: T }> {
  let ticks = 0;
  let on = true;
  const tick = (): void => {
    if (!on) return;
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);
  const value = await fn();
  on = false;
  return { ticks, value };
}

async function harness(files: Record<string, string>): Promise<{ store: DocStore; tip: string }> {
  const backend = createTestVersionBackend();
  const tip = await seedSnapshot(backend, files, { message: "seed", author: { name: "Seeder", email: "s@example.com" } });
  const store = createBackendDocStore({
    backend,
    maxDocumentBytes: 512 * 1024,
    workspaceId: "ws-1642",
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "Worker Tester", email: "p-1642@draftmesh.internal" },
  });
  return { store, tip };
}

const BASE = bigDoc("a");
const QUOTE = "Clause 7 applies here.";
const DOC = stamped(BASE, QUOTE, BASE.replace(QUOTE, `${QUOTE} (old)`));

/** Start the worker on something else, so a measurement is a parse, not a worker start. */
async function warmWorker(store: DocStore, path: string): Promise<void> {
  await store.read(path);
  resetAnchoredBlockCache();
}

describe("the hosted store parses a stamped document off the loop (#1642)", () => {
  it("a cold read: zero main-thread parses, the loop turns, and the answer is the synchronous one", async () => {
    const other = stamped(bigDoc("b"), "Clause 3 applies here.", bigDoc("b"));
    const { store } = await harness({ "big.md": DOC, "other.md": other });
    await warmWorker(store, "other.md");
    const before = anchoredBlockParses();
    const fallbacks = workerFallbacks();
    const parsed = blockTableWorkerStats().parsed;
    const { ticks, value: read } = await ticksDuring(() => store.read("big.md"));
    expect(workerFallbacks()).toEqual(fallbacks);
    expect(anchoredBlockParses() - before).toBe(0);
    expect(blockTableWorkerStats().parsed - parsed).toBe(1);
    expect(ticks).toBeGreaterThanOrEqual(20);
    if (!read.ok || read.value.encoding !== "text") throw new Error("read failed");
    expect(read.value.markers[0]?.contextChanged).toBe(true);
    resetAnchoredBlockCache();
    expect(read.value).toEqual(buildReadResult("big.md", DOC, read.value.versionId));
  });

  it("an internal read without thread context parses nowhere and omits contextChanged", async () => {
    const { store } = await harness({ "big.md": DOC });
    const before = anchoredBlockParses();
    const started = blockTableWorkerStats().started;
    const read = await store.read("big.md", { threadContext: false });
    if (!read.ok || read.value.encoding !== "text") throw new Error("read failed");
    expect(read.value.markers[0]?.contextChanged).toBeUndefined();
    expect(anchoredBlockParses() - before).toBe(0);
    expect(blockTableWorkerStats().started).toBe(started);
  });

  it("the map sweep and the semantic path job parse nowhere", async () => {
    const { store } = await harness({ "big.md": DOC, "other.md": stamped(bigDoc("c"), "Clause 3 applies here.", bigDoc("c")) });
    const before = anchoredBlockParses();
    const started = blockTableWorkerStats().started;

    const map = await refreshWorkspaceMap(store, { workspaceId: "ws-1642" });
    expect(map.ok).toBe(true);

    const embedder: Embedder = {
      modelId: "toy",
      async embed(texts: string[]) {
        return texts.map(() => Float32Array.from([1, 0]));
      },
    };
    const index: { saved: StoredIndex } & EmbeddingIndexStore = {
      saved: { modelId: "toy", docs: {} },
      async load() {
        return index.saved;
      },
      async save(_ws: string, next: StoredIndex) {
        index.saved = next;
      },
    };
    const refreshed = await refreshPaths(store, index, embedder, "ws-1642", ["big.md", "other.md"]);
    expect(refreshed.ok && refreshed.value.upserted).toBe(2);

    expect(anchoredBlockParses() - before).toBe(0);
    expect(blockTableWorkerStats().started).toBe(started);
  });

  it("adding a comment and replying to it: zero main-thread parses, the loop turns, stamps land", async () => {
    const plain = bigDoc("d");
    const other = stamped(bigDoc("e"), "Clause 3 applies here.", bigDoc("e"));
    const { store, tip } = await harness({ "big.md": plain, "other.md": other });
    await warmWorker(store, "other.md");
    const before = anchoredBlockParses();
    const fallbacks = workerFallbacks();
    const placement = placementOutlineStats();
    const quote = "Clause 9 applies here.";
    const { ticks, value: added } = await ticksDuring(() =>
      store.addMarker(
        "big.md",
        {
          baseVersionId: tip,
          type: "comment",
          anchor: { quote, spliceByteOffset: plain.indexOf(quote) },
          payload: { text: "Is this final?" },
        },
        PRINCIPAL
      )
    );
    if (!added.ok) throw new Error(`add failed: ${added.error.code}`);
    expect(workerFallbacks()).toEqual(fallbacks);
    expect(anchoredBlockParses() - before).toBe(0);
    // The list-placement parse came from the worker's outline as well.
    expect(placementOutlineStats().misses).toBe(placement.misses);
    expect(placementOutlineStats().hits).toBe(placement.hits + 1);
    expect(ticks).toBeGreaterThanOrEqual(20);
    const blockHash = (added.value.marker.payload as { blockHash?: string }).blockHash;
    expect(blockHash).toBe(anchoredBlockHash(plain, { anchor: quote, spliceByteOffset: plain.indexOf(quote) + quote.length }));

    resetAnchoredBlockCache();
    const replyBefore = anchoredBlockParses();
    const replied = await store.patchMarker(
      "big.md",
      added.value.marker.id,
      { baseVersionId: added.value.versionId, addReply: { text: "Yes." } },
      PRINCIPAL
    );
    if (!replied.ok) throw new Error(`reply failed: ${replied.error.code}`);
    expect(workerFallbacks()).toEqual(fallbacks);
    expect(anchoredBlockParses() - replyBefore).toBe(0);
    expect((replied.value.marker.payload as { blockHash?: string }).blockHash).toBe(blockHash);
  });
});
