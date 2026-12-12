/**
 * Issue #515 phase 1: the semantic index kept warm at SAVE time.
 *
 * - `refreshPaths` re-indexes named documents into an EXISTING index only —
 *   never creating one, never pruning what it did not prove gone, and never
 *   writing when the model refuses an `ifReady` embed.
 * - The searcher's `noteChanged` debounces paths per workspace into path jobs
 *   that share the workspace's writer chain with query-led sweeps and queue at
 *   a two-class gate (interactive before save).
 * - A stale answer served beside a build that is still ADDING documents says
 *   so (`indexPartial`); a warm revalidation never does.
 *
 * Same deterministic term-frequency toy embedder as semantic-index.test.ts.
 */
import { describe, it, expect } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import { getCount, getCounterTags } from "@draftmesh/platform/obs/metrics";
import {
  EmbedderNotReadyError,
  createSemanticSearcher,
  refreshIndex,
  refreshPaths,
  type EmbedOptions,
  type Embedder,
  type EmbeddingIndexStore,
  type StoredIndex,
} from "../src/docs/semantic-index.js";
import { searchDocs, type SearchSweepSource } from "../src/docs/search.js";
import type { DocPageQuery, DocResult, ReadResult } from "../src/docs/doc-store.js";
import { contentHash } from "../src/docs/content-hash.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeSource {
  source: SearchSweepSource;
  reads: string[];
  docs: Record<string, string>;
  /** A read of one of these answers this error code instead of content. */
  errors: Map<string, string>;
  /** A read of one of these waits until `release(path)`. */
  block(path: string): void;
  release(path: string): void;
}

/**
 * A source over a shared `docs` map. `log`, when given, is a cross-source
 * event list each read appends `<label>:<path>` to.
 */
function makeSource(
  docs: Record<string, string>,
  opts: { label?: string; log?: string[] } = {}
): FakeSource {
  const reads: string[] = [];
  const errors = new Map<string, string>();
  const blocked = new Map<string, { promise: Promise<void>; release: () => void }>();
  const fake: FakeSource = {
    reads,
    docs,
    errors,
    block(path) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => (release = resolve));
      blocked.set(path, { promise, release });
    },
    release(path) {
      blocked.get(path)?.release();
      blocked.delete(path);
    },
    source: {
      async list(query: DocPageQuery): Promise<DocResult<DocListPage>> {
        const paths = Object.keys(docs);
        const start = query.cursor === null ? 0 : Number(query.cursor);
        const slice = paths.slice(start, start + query.pageSize);
        const next = start + query.pageSize < paths.length ? String(start + query.pageSize) : null;
        return { ok: true, value: { docs: slice.map((path) => ({ path })), nextCursor: next } };
      },
      async read(path: string): Promise<DocResult<ReadResult>> {
        reads.push(path);
        opts.log?.push(`${opts.label ?? "read"}:${path}`);
        const gate = blocked.get(path);
        if (gate !== undefined) await gate.promise;
        const code = errors.get(path);
        if (code !== undefined) {
          return { ok: false, error: { code } } as unknown as DocResult<ReadResult>;
        }
        const content = docs[path];
        if (content === undefined) return { ok: false, error: { code: "not_found" } };
        return {
          ok: true,
          value: {
            encoding: "text",
            path,
            content,
            markers: [],
            degradedCount: 0,
            duplicateIdCount: 0,
            versionId: "v1",
            contentHash: contentHash(content),
          },
        };
      },
    },
  };
  return fake;
}

const VOCAB = ["alpha", "beta", "gamma", "delta", "epsilon"];

interface FakeEmbedder extends Embedder {
  modelId: string;
  calls: { texts: string[]; opts: EmbedOptions | undefined }[];
  /** Answered by `state()`; undefined means the embedder reports no state. */
  modelState: "idle" | "loading" | "ready" | undefined;
  /** Throw EmbedderNotReadyError on the Nth (1-based) ifReady call, or every one with 0. */
  notReadyOnCall: number | null;
  /** Any batch containing one of these substrings waits for `release`. */
  block(marker: string): void;
  release(marker: string): void;
  log: string[];
}

function makeEmbedder(modelId = "toy-v1", log: string[] = []): FakeEmbedder {
  const blocked = new Map<string, { promise: Promise<void>; release: () => void }>();
  let ifReadyCalls = 0;
  const embedder: FakeEmbedder = {
    modelId,
    calls: [],
    modelState: undefined,
    notReadyOnCall: null,
    log,
    block(marker) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => (release = resolve));
      blocked.set(marker, { promise, release });
    },
    release(marker) {
      blocked.get(marker)?.release();
      blocked.delete(marker);
    },
    state() {
      return embedder.modelState ?? "ready";
    },
    async embed(texts: string[], opts?: EmbedOptions): Promise<Float32Array[]> {
      embedder.calls.push({ texts, opts });
      if (opts?.ifReady === true) {
        ifReadyCalls += 1;
        if (embedder.notReadyOnCall === 0 || embedder.notReadyOnCall === ifReadyCalls) {
          throw new EmbedderNotReadyError();
        }
      }
      const joined = texts.join(" ");
      for (const [marker, gate] of blocked) {
        if (joined.includes(marker)) {
          log.push(`embed-start:${marker}`);
          await gate.promise;
        }
      }
      return texts.map((text) => {
        const vector = new Float32Array(VOCAB.length);
        for (const word of text.toLowerCase().split(/[^a-z]+/u)) {
          const at = VOCAB.indexOf(word);
          if (at !== -1) vector[at] = (vector[at] as number) + 1;
        }
        return vector;
      });
    },
  };
  // A fake that reports no state at all exercises the "trusted" branch.
  return embedder;
}

type Write =
  | { kind: "save"; ws: string }
  | { kind: "changes"; ws: string; upserted: string[]; removed: string[]; complete: boolean };

interface FakeStore extends EmbeddingIndexStore {
  saved: Map<string, StoredIndex>;
  writes: Write[];
  loads: number;
}

function makeStore(): FakeStore {
  const persist = (ws: string, index: StoredIndex): void => {
    store.saved.set(
      ws,
      JSON.parse(
        JSON.stringify(index, (_k, v) => (v instanceof Float32Array ? Array.from(v) : v))
      ) as StoredIndex
    );
  };
  const store: FakeStore = {
    saved: new Map(),
    writes: [],
    loads: 0,
    async load(ws) {
      store.loads += 1;
      return store.saved.get(ws) ?? null;
    },
    async save(ws, index) {
      store.writes.push({ kind: "save", ws });
      persist(ws, index);
    },
    async saveChanges(ws, index, changes) {
      store.writes.push({
        kind: "changes",
        ws,
        upserted: [...changes.upserted].sort(),
        removed: [...changes.removed].sort(),
        complete: changes.complete,
      });
      persist(ws, index);
    },
  };
  return store;
}

function expectOk<T>(result: DocResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}: ${result.error.detail ?? ""}`);
  return result.value;
}

/** Let every already-scheduled continuation run. */
async function drain(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Poll (real timers) until `cond` holds. */
async function until(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function dropped(): { count: number; reason: string | undefined } {
  return {
    count: getCount("docs.search.semantic_paths_batch_dropped"),
    reason: getCounterTags("docs.search.semantic_paths_batch_dropped")?.["reason"],
  };
}

/** Build a warm index for `ws` straight through refreshIndex. */
async function warm(fake: FakeSource, store: FakeStore, embedder: FakeEmbedder, ws = "ws-1") {
  expectOk(await refreshIndex(fake.source, store, embedder, ws));
}

// ---------------------------------------------------------------------------
// refreshPaths
// ---------------------------------------------------------------------------

describe("refreshPaths", () => {
  it("re-embeds only the changed chunk of a named doc and writes it with complete:false", async () => {
    const fake = makeSource({
      "a.md": "# One\nalpha text\n# Two\nbeta text",
      "b.md": "gamma prose",
    });
    const store = makeStore();
    const embedder = makeEmbedder();
    await warm(fake, store, embedder);
    fake.reads.length = 0;
    embedder.calls.length = 0;
    store.writes.length = 0;

    fake.docs["a.md"] = "# One\nalpha text\n# Two\ndelta text";
    const result = expectOk(
      await refreshPaths(fake.source, store, embedder, "ws-1", ["a.md", "a.md"])
    );

    expect(result).toEqual({ outcome: "applied", upserted: 1, removed: 0 });
    // Deduped, and only the named doc is read — the workspace is never listed.
    expect(fake.reads).toEqual(["a.md"]);
    expect(embedder.calls).toEqual([
      { texts: ["# Two\ndelta text"], opts: { priority: "background", ifReady: true } },
    ]);
    expect(store.writes).toEqual([
      { kind: "changes", ws: "ws-1", upserted: ["a.md"], removed: [], complete: false },
    ]);
    // The untouched doc is still in the index.
    expect(Object.keys(store.saved.get("ws-1")?.docs ?? {}).sort()).toEqual(["a.md", "b.md"]);
  });

  it("is a no-op (no_index) on a workspace with no stored index — never creates a one-doc index", async () => {
    const fake = makeSource({ "a.md": "alpha" });
    const store = makeStore();
    const embedder = makeEmbedder();

    const result = expectOk(await refreshPaths(fake.source, store, embedder, "ws-1", ["a.md"]));

    expect(result.outcome).toBe("no_index");
    expect(store.saved.has("ws-1")).toBe(false);
    expect(store.writes).toEqual([]);
    expect(embedder.calls).toEqual([]);
    expect(fake.reads).toEqual([]);
  });

  it("reports model_changed and writes nothing when the stored modelId differs", async () => {
    const fake = makeSource({ "a.md": "alpha" });
    const store = makeStore();
    await warm(fake, store, makeEmbedder("old-model"));
    store.writes.length = 0;
    const embedder = makeEmbedder("new-model");
    fake.docs["a.md"] = "alpha beta";

    const result = expectOk(await refreshPaths(fake.source, store, embedder, "ws-1", ["a.md"]));

    expect(result.outcome).toBe("model_changed");
    expect(store.writes).toEqual([]);
    expect(embedder.calls).toEqual([]);
    expect(store.saved.get("ws-1")?.modelId).toBe("old-model");
  });

  it("removes a stored path whose read answers not_found, leaves an I/O-error path untouched, and ignores not_found for a path the index never had", async () => {
    const fake = makeSource({ "a.md": "alpha", "b.md": "beta", "c.md": "gamma" });
    const store = makeStore();
    const embedder = makeEmbedder();
    await warm(fake, store, embedder);
    store.writes.length = 0;
    const bEntry = store.saved.get("ws-1")?.docs["b.md"];

    delete fake.docs["a.md"];
    fake.errors.set("b.md", "server_error");
    const result = expectOk(
      await refreshPaths(fake.source, store, embedder, "ws-1", ["a.md", "b.md", "ghost.md"])
    );

    expect(result).toEqual({ outcome: "applied", upserted: 0, removed: 1 });
    expect(store.writes).toEqual([
      { kind: "changes", ws: "ws-1", upserted: [], removed: ["a.md"], complete: false },
    ]);
    const docs = store.saved.get("ws-1")?.docs ?? {};
    expect(Object.keys(docs).sort()).toEqual(["b.md", "c.md"]);
    expect(docs["b.md"]).toEqual(bEntry);
  });

  it("removes a stored path whose read answers payload_too_large", async () => {
    const fake = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const store = makeStore();
    const embedder = makeEmbedder();
    await warm(fake, store, embedder);
    fake.errors.set("a.md", "payload_too_large");

    const result = expectOk(await refreshPaths(fake.source, store, embedder, "ws-1", ["a.md"]));

    expect(result.removed).toBe(1);
    expect(Object.keys(store.saved.get("ws-1")?.docs ?? {})).toEqual(["b.md"]);
  });

  it("skips a .json path exactly as a sweep would", async () => {
    const fake = makeSource({ "a.md": "alpha", "data.json": '{"alpha": 1}' });
    const store = makeStore();
    const embedder = makeEmbedder();
    await warm(fake, store, embedder);
    fake.reads.length = 0;
    embedder.calls.length = 0;
    store.writes.length = 0;

    const result = expectOk(await refreshPaths(fake.source, store, embedder, "ws-1", ["data.json"]));

    expect(result.outcome).toBe("noop");
    expect(fake.reads).toEqual([]);
    expect(embedder.calls).toEqual([]);
    expect(store.writes).toEqual([]);
    expect(store.saved.get("ws-1")?.docs["data.json"]).toBeUndefined();
  });

  it("aborts with model_not_ready and writes nothing when embed throws EmbedderNotReadyError", async () => {
    const fake = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const store = makeStore();
    const embedder = makeEmbedder();
    await warm(fake, store, embedder);
    store.writes.length = 0;
    const before = JSON.stringify(store.saved.get("ws-1"));

    // a.md embeds fine; b.md's embed is refused — the whole batch is abandoned.
    fake.docs["a.md"] = "alpha gamma";
    fake.docs["b.md"] = "beta delta";
    embedder.notReadyOnCall = 2;
    const result = expectOk(
      await refreshPaths(fake.source, store, embedder, "ws-1", ["a.md", "b.md"])
    );

    expect(result).toEqual({ outcome: "model_not_ready", upserted: 0, removed: 0 });
    expect(store.writes).toEqual([]);
    expect(JSON.stringify(store.saved.get("ws-1"))).toBe(before);
  });

  it("reports any other embed failure as unavailable, like refreshIndex", async () => {
    const fake = makeSource({ "a.md": "alpha" });
    const store = makeStore();
    const embedder = makeEmbedder();
    await warm(fake, store, embedder);
    fake.docs["a.md"] = "alpha beta";
    embedder.embed = async () => {
      throw new Error("worker crashed");
    };

    const result = await refreshPaths(fake.source, store, embedder, "ws-1", ["a.md"]);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("feature_unavailable");
  });

  it("falls back to a whole save on a store without saveChanges", async () => {
    const fake = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const store = makeStore();
    delete (store as { saveChanges?: unknown }).saveChanges;
    const embedder = makeEmbedder();
    await warm(fake, store, embedder);
    store.writes.length = 0;
    fake.docs["a.md"] = "alpha gamma";

    expectOk(await refreshPaths(fake.source, store, embedder, "ws-1", ["a.md"]));

    expect(store.writes).toEqual([{ kind: "save", ws: "ws-1" }]);
    expect(Object.keys(store.saved.get("ws-1")?.docs ?? {}).sort()).toEqual(["a.md", "b.md"]);
  });
});

describe("refreshIndex onDocEmbedded", () => {
  it("calls onDocEmbedded(true) only for docs absent from the prior index", async () => {
    const fake = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const store = makeStore();
    const embedder = makeEmbedder();
    const cold: boolean[] = [];
    expectOk(
      await refreshIndex(fake.source, store, embedder, "ws-1", { onDocEmbedded: (n) => cold.push(n) })
    );
    expect(cold).toEqual([true, true]);

    fake.docs["a.md"] = "alpha gamma"; // edited: re-embedded, not new
    fake.docs["c.md"] = "delta"; // new
    const warmCalls: boolean[] = [];
    expectOk(
      await refreshIndex(fake.source, store, embedder, "ws-1", {
        onDocEmbedded: (n) => warmCalls.push(n),
      })
    );
    // b.md is unchanged and embeds nothing, so it reports nothing.
    expect(warmCalls).toEqual([false, true]);
    // Sweep embeds are background-class.
    expect(embedder.calls.every((c) => c.opts?.priority === "background")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The searcher's save-time door
// ---------------------------------------------------------------------------

function wire(
  docs: Record<string, string>,
  opts: {
    trailingMs?: number;
    maxWaitMs?: number;
    maxPathsPerBatch?: number;
    background?: "absent" | "null";
  } = {}
) {
  const log: string[] = [];
  const fake = makeSource(docs, { label: "sweep", log });
  const bg = makeSource(docs, { label: "paths", log });
  const store = makeStore();
  const embedder = makeEmbedder("toy-v1", log);
  const sourceCalls: string[] = [];
  const semantic = createSemanticSearcher({
    embedder,
    indexStore: store,
    ...(opts.background === "absent"
      ? {}
      : {
          backgroundSource: async (ws: string) => {
            sourceCalls.push(ws);
            return opts.background === "null" ? null : bg.source;
          },
        }),
    pathDebounce: { trailingMs: opts.trailingMs ?? 10_000, maxWaitMs: opts.maxWaitMs ?? 60_000 },
    ...(opts.maxPathsPerBatch !== undefined ? { maxPathsPerBatch: opts.maxPathsPerBatch } : {}),
  });
  const query = (q = "alpha") => semantic.search({ source: fake.source, workspaceId: "ws-1", query: q, limit: 10 });
  return { log, fake, bg, store, embedder, semantic, sourceCalls, query };
}

describe("noteChanged", () => {
  it("debounces: five notes inside the window produce one batch", async () => {
    const w = wire({ "a.md": "alpha one", "b.md": "beta two" }, { trailingMs: 30, maxWaitMs: 5_000 });
    await warm(w.fake, w.store, w.embedder);
    w.store.writes.length = 0;
    const applied = getCount("docs.search.semantic_paths_batch_applied");
    const noted = getCount("docs.search.semantic_paths_noted");

    w.fake.docs["a.md"] = "alpha one gamma";
    w.fake.docs["b.md"] = "beta two delta";
    // Synchronous, so all five are inside the window whatever the machine load.
    for (const path of ["a.md", "b.md", "a.md", "b.md", "a.md"]) {
      w.semantic.noteChanged("ws-1", [path]);
    }
    expect(w.bg.reads).toEqual([]); // still inside the trailing window

    // The trailing TIMER flushes it — not settle().
    await until(() => getCount("docs.search.semantic_paths_batch_applied") === applied + 1);
    await w.semantic.settle();

    expect(getCount("docs.search.semantic_paths_noted")).toBe(noted + 5);
    expect(getCount("docs.search.semantic_paths_batch_applied")).toBe(applied + 1);
    expect(w.bg.reads.sort()).toEqual(["a.md", "b.md"]);
    expect(w.store.writes).toEqual([
      { kind: "changes", ws: "ws-1", upserted: ["a.md", "b.md"], removed: [], complete: false },
    ]);
    expect(w.sourceCalls).toEqual(["ws-1"]);
  });

  it("flushes at maxWait even while notes keep arriving", async () => {
    const w = wire({ "a.md": "alpha one" }, { trailingMs: 5_000, maxWaitMs: 50 });
    await warm(w.fake, w.store, w.embedder);
    const applied = getCount("docs.search.semantic_paths_batch_applied");
    w.fake.docs["a.md"] = "alpha one gamma";
    // A note every ~10ms keeps re-arming a 5s trailing timer; only the 50ms
    // max-wait can flush the batch while the notes are still arriving.
    let flushedWhileNoting = false;
    for (let i = 0; i < 300; i += 1) {
      w.semantic.noteChanged("ws-1", ["a.md"]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (getCount("docs.search.semantic_paths_batch_applied") > applied) {
        flushedWhileNoting = true;
        break;
      }
    }
    expect(flushedWhileNoting).toBe(true);
    await w.semantic.settle();
  });

  it("drops a batch over maxPathsPerBatch as over_cap and starts no sweep", async () => {
    const w = wire({ "a.md": "alpha", "b.md": "beta", "c.md": "gamma" }, { maxPathsPerBatch: 2 });
    await warm(w.fake, w.store, w.embedder);
    w.store.writes.length = 0;
    w.embedder.calls.length = 0;
    w.fake.reads.length = 0;
    const before = dropped().count;

    w.semantic.noteChanged("ws-1", ["a.md", "b.md", "c.md"]);
    await w.semantic.settle();

    expect(dropped()).toEqual({ count: before + 1, reason: "over_cap" });
    expect(w.semantic.inFlightSweeps()).toEqual([]);
    expect(w.fake.reads).toEqual([]);
    expect(w.bg.reads).toEqual([]);
    expect(w.embedder.calls).toEqual([]);
    expect(w.store.writes).toEqual([]);
  });

  it("drops (model_not_ready) without queueing when embedder.state() is idle, and never calls embed", async () => {
    const w = wire({ "a.md": "alpha" });
    await warm(w.fake, w.store, w.embedder);
    w.embedder.calls.length = 0;
    w.embedder.modelState = "idle";
    const before = dropped().count;

    w.fake.docs["a.md"] = "alpha beta";
    w.semantic.noteChanged("ws-1", ["a.md"]);
    await w.semantic.settle();

    expect(dropped()).toEqual({ count: before + 1, reason: "model_not_ready" });
    expect(w.embedder.calls).toEqual([]);
    expect(w.sourceCalls).toEqual([]); // never got as far as resolving a source
    expect(w.bg.reads).toEqual([]);
  });

  it("drops (model_not_ready) when availability() reports the runtime missing", async () => {
    const w = wire({ "a.md": "alpha" });
    await warm(w.fake, w.store, w.embedder);
    w.embedder.availability = async () => ({ available: false, detail: "no runtime" });
    w.embedder.calls.length = 0;
    const before = dropped().count;

    w.semantic.noteChanged("ws-1", ["a.md"]);
    await w.semantic.settle();

    expect(dropped()).toEqual({ count: before + 1, reason: "model_not_ready" });
    expect(w.embedder.calls).toEqual([]);
  });

  it("is a no-op when backgroundSource is absent; a null source drops as no_source", async () => {
    const absent = wire({ "a.md": "alpha" }, { background: "absent" });
    const noted = getCount("docs.search.semantic_paths_noted");
    absent.semantic.noteChanged("ws-1", ["a.md"]);
    await absent.semantic.settle();
    expect(getCount("docs.search.semantic_paths_noted")).toBe(noted);
    expect(absent.fake.reads).toEqual([]);

    const nulled = wire({ "a.md": "alpha" }, { background: "null" });
    await warm(nulled.fake, nulled.store, nulled.embedder);
    const before = dropped().count;
    nulled.semantic.noteChanged("ws-1", ["a.md"]);
    await nulled.semantic.settle();
    expect(dropped()).toEqual({ count: before + 1, reason: "no_source" });
    expect(nulled.sourceCalls).toEqual(["ws-1"]);
  });

  it("drops as no_index when the workspace has no index, and creates none", async () => {
    const w = wire({ "a.md": "alpha" });
    const before = dropped().count;
    w.semantic.noteChanged("ws-1", ["a.md"]);
    await w.semantic.settle();
    expect(dropped()).toEqual({ count: before + 1, reason: "no_index" });
    expect(w.store.saved.has("ws-1")).toBe(false);
  });
});

describe("writer chain and gate", () => {
  it("a path job queued behind a running sweep for the same workspace runs after it and bumps sweepGeneration", async () => {
    const w = wire({ "a.md": "alpha one", "b.md": "beta two" }, { trailingMs: 1 });
    await warm(w.fake, w.store, w.embedder);

    // S1: a query-led revalidation that blocks embedding the edited a.md.
    w.fake.docs["a.md"] = "alpha one hold-s1";
    w.embedder.block("hold-s1");
    expectOk(await w.query());
    await until(() => w.log.includes("embed-start:hold-s1"));

    // A path job for b.md queues behind S1 on the workspace's chain.
    w.semantic.noteChanged("ws-1", ["b.md"]);
    await until(() => w.semantic.inFlightSweeps().some((s) => s.kind === "paths"));
    await drain();
    expect(w.bg.reads).toEqual([]);

    // Hold the job inside its read once it starts, then let S1 finish.
    w.bg.block("b.md");
    w.embedder.release("hold-s1");
    await until(() => w.bg.reads.includes("b.md"));
    expect(w.log.indexOf("paths:b.md")).toBeGreaterThan(w.log.lastIndexOf("sweep:b.md"));

    // While the job runs, a query loads the index and leads S2, which queues
    // behind the job. The job then writes b.md.
    const loadsBefore = w.store.loads;
    expectOk(await w.query());
    w.fake.docs["b.md"] = "beta two gamma";
    const writesBefore = w.store.writes.length;
    w.bg.release("b.md");
    await w.semantic.settle();

    // The job wrote b.md; S2 did NOT start from the query's pre-job load (the
    // job bumped the generation), so it loaded afresh and found nothing to do.
    expect(w.store.writes.slice(writesBefore)).toEqual([
      { kind: "changes", ws: "ws-1", upserted: ["b.md"], removed: [], complete: false },
    ]);
    // The query's load, then S2's own (the job loaded before `loadsBefore`).
    // Handed the query's load instead, S2 would have loaded once and
    // re-embedded and re-written b.md.
    expect(w.store.loads - loadsBefore).toBe(2);
  });

  it("a sweep queued behind a path job for the same workspace does not reuse the pre-path-job preload", async () => {
    const w = wire({ "a.md": "alpha one", "b.md": "beta two" }, { trailingMs: 1 });
    await warm(w.fake, w.store, w.embedder);

    w.fake.docs["b.md"] = "beta two gamma";
    w.bg.block("b.md");
    w.semantic.noteChanged("ws-1", ["b.md"]);
    await until(() => w.bg.reads.includes("b.md")); // the job is RUNNING

    // The query's load predates the job's write; its sweep must not use it.
    expectOk(await w.query("gamma"));
    const embedsBefore = w.embedder.calls.length;
    w.bg.release("b.md");
    await w.semantic.settle();

    // b.md was embedded exactly once — by the job. A sweep handed the stale
    // preload would have re-embedded it and written it a second time.
    const bEmbeds = w.embedder.calls
      .slice(embedsBefore)
      .filter((c) => c.texts.some((t) => t.includes("beta two gamma")));
    expect(bEmbeds).toHaveLength(1);
    expect(bEmbeds[0]?.opts).toEqual({ priority: "background", ifReady: true });
    expect(
      w.store.writes.filter((write) => write.kind === "changes" && write.upserted.includes("b.md"))
    ).toHaveLength(1);
  });

  it("a query leading a sweep absorbs a pending debounced batch for that workspace", async () => {
    const w = wire({ "a.md": "alpha one", "b.md": "beta two" }, { trailingMs: 10_000 });
    await warm(w.fake, w.store, w.embedder);
    const before = dropped().count;
    const applied = getCount("docs.search.semantic_paths_batch_applied");

    w.fake.docs["b.md"] = "beta two gamma";
    w.semantic.noteChanged("ws-1", ["b.md"]);
    expectOk(await w.query());
    expect(dropped()).toEqual({ count: before + 1, reason: "absorbed_by_sweep" });
    await w.semantic.settle();

    // The sweep indexed the edit; the batch never ran.
    expect(w.bg.reads).toEqual([]);
    expect(w.sourceCalls).toEqual([]);
    expect(getCount("docs.search.semantic_paths_batch_applied")).toBe(applied);
    expect(w.store.saved.get("ws-1")?.docs["b.md"]?.chunks).toHaveLength(1);
    expect(expectOk(await w.query("gamma")).hits.map((h) => h.path)).toEqual(["b.md"]);
  });

  it("a query leading a sweep absorbs a path job queued at the gate", async () => {
    const log: string[] = [];
    const docs1: Record<string, string> = { "a.md": "alpha ws-9" };
    const docs2: Record<string, string> = { "b.md": "beta two" };
    const s1 = makeSource(docs1, { label: "sweep1", log });
    const s2 = makeSource(docs2, { label: "sweep2", log });
    const bg2 = makeSource(docs2, { label: "paths2", log });
    const store = makeStore();
    const embedder = makeEmbedder("toy-v1", log);
    await warm(s2, store, embedder, "ws-2");
    const semantic = createSemanticSearcher({
      embedder,
      indexStore: store,
      backgroundSource: async () => bg2.source,
      pathDebounce: { trailingMs: 1, maxWaitMs: 10 },
    });

    // ws-1's cold build holds the only slot.
    embedder.block("ws-9");
    expectOk(await semantic.search({ source: s1.source, workspaceId: "ws-1", query: "alpha", limit: 10 }));
    await until(() => log.includes("embed-start:ws-9"));
    // ws-2's path job queues at the gate.
    docs2["b.md"] = "beta two gamma";
    semantic.noteChanged("ws-2", ["b.md"]);
    await until(() => semantic.inFlightSweeps().some((s) => s.kind === "paths" && s.state === "queued"));

    const before = dropped().count;
    expectOk(await semantic.search({ source: s2.source, workspaceId: "ws-2", query: "gamma", limit: 10 }));
    expect(dropped()).toEqual({ count: before + 1, reason: "absorbed_by_sweep" });
    expect(semantic.inFlightSweeps().some((s) => s.kind === "paths")).toBe(false);

    embedder.release("ws-9");
    await semantic.settle();
    expect(bg2.reads).toEqual([]);
    expect(
      expectOk(await semantic.search({ source: s2.source, workspaceId: "ws-2", query: "gamma", limit: 10 }))
        .hits.map((h) => h.path)
    ).toEqual(["b.md"]);
  });

  it("gate: a queued interactive sweep is granted the slot before an earlier-queued save job", async () => {
    const log: string[] = [];
    const docs: Record<string, Record<string, string>> = {
      "ws-1": { "a.md": "alpha one" },
      "ws-2": { "b.md": "beta two" },
      "ws-3": { "c.md": "gamma three" },
    };
    const sweepSources = Object.fromEntries(
      Object.entries(docs).map(([ws, d]) => [ws, makeSource(d, { label: `sweep-${ws}`, log })])
    ) as Record<string, FakeSource>;
    const bgSources = Object.fromEntries(
      Object.entries(docs).map(([ws, d]) => [ws, makeSource(d, { label: `paths-${ws}`, log })])
    ) as Record<string, FakeSource>;
    const store = makeStore();
    const embedder = makeEmbedder("toy-v1", log);
    await warm(sweepSources["ws-1"] as FakeSource, store, embedder, "ws-1");
    await warm(sweepSources["ws-2"] as FakeSource, store, embedder, "ws-2");
    const semantic = createSemanticSearcher({
      embedder,
      indexStore: store,
      backgroundSource: async (ws) => bgSources[ws]?.source ?? null,
      pathDebounce: { trailingMs: 1, maxWaitMs: 10 },
    });
    const search = (ws: string, q: string) =>
      semantic.search({ source: (sweepSources[ws] as FakeSource).source, workspaceId: ws, query: q, limit: 10 });

    // ws-1's revalidation holds the slot.
    (docs["ws-1"] as Record<string, string>)["a.md"] = "alpha one hold";
    embedder.block("hold");
    expectOk(await search("ws-1", "alpha"));
    await until(() => log.includes("embed-start:hold"));

    // FIRST: ws-2's save job queues at the gate.
    (docs["ws-2"] as Record<string, string>)["b.md"] = "beta two delta";
    semantic.noteChanged("ws-2", ["b.md"]);
    await until(() =>
      semantic.inFlightSweeps().some((s) => s.workspaceId === "ws-2" && s.kind === "paths" && s.state === "queued")
    );
    // THEN: ws-3's cold, query-led sweep queues at the gate.
    expectOk(await search("ws-3", "gamma"));
    expect(semantic.inFlightSweeps().find((s) => s.workspaceId === "ws-3")?.state).toBe("queued");

    embedder.release("hold");
    await semantic.settle();

    const sweep3 = log.indexOf("sweep-ws-3:c.md");
    const job2 = log.indexOf("paths-ws-2:b.md");
    expect(sweep3).toBeGreaterThan(-1);
    expect(job2).toBeGreaterThan(sweep3);
  });

  it("settle() resolves only after debounced batches and queued path jobs drain", async () => {
    const w = wire({ "a.md": "alpha one", "b.md": "beta two" }, { trailingMs: 10_000 });
    await warm(w.fake, w.store, w.embedder);
    const applied = getCount("docs.search.semantic_paths_batch_applied");

    // A batch still behind a long debounce: settle() flushes and waits it out.
    w.fake.docs["a.md"] = "alpha one gamma";
    w.semantic.noteChanged("ws-1", ["a.md"]);
    await w.semantic.settle();
    expect(getCount("docs.search.semantic_paths_batch_applied")).toBe(applied + 1);
    expect(w.bg.reads).toEqual(["a.md"]);

    // A job queued behind a held sweep: settle() waits for both.
    w.fake.docs["a.md"] = "alpha one hold";
    w.embedder.block("hold");
    expectOk(await w.query());
    await until(() => w.log.includes("embed-start:hold"));
    w.fake.docs["b.md"] = "beta two delta";
    w.semantic.noteChanged("ws-1", ["b.md"]);
    let settled = false;
    const settling = w.semantic.settle().then(() => {
      settled = true;
    });
    await drain();
    expect(settled).toBe(false);
    expect(w.semantic.inFlightSweeps().some((s) => s.kind === "paths")).toBe(true);
    w.embedder.release("hold");
    await settling;
    expect(settled).toBe(true);
    expect(w.bg.reads).toContain("b.md");
    expect(w.semantic.inFlightSweeps()).toEqual([]);
  });

  it("inFlightSweeps reports kind:'paths' for a running path job and kind:'query' for a sweep", async () => {
    const w = wire({ "a.md": "alpha one", "b.md": "beta two" }, { trailingMs: 1 });
    await warm(w.fake, w.store, w.embedder);

    w.fake.docs["b.md"] = "beta two gamma";
    w.bg.block("b.md");
    w.semantic.noteChanged("ws-1", ["b.md"]);
    await until(() => w.bg.reads.includes("b.md"));
    expect(w.semantic.inFlightSweeps()).toEqual([
      { workspaceId: "ws-1", docsSwept: 1, state: "running", kind: "paths" },
    ]);

    // A query leads a sweep, which queues behind the running job.
    expectOk(await w.query());
    expect(
      w.semantic
        .inFlightSweeps()
        .map((s) => [s.kind, s.state])
        .sort()
    ).toEqual([
      ["paths", "running"],
      ["query", "queued"],
    ]);
    w.bg.release("b.md");
    await w.semantic.settle();
    expect(w.semantic.inFlightSweeps()).toEqual([]);
  });

  it("serves query vectors as interactive and path-job batches as background", async () => {
    const w = wire({ "a.md": "alpha one" }, { trailingMs: 1 });
    await warm(w.fake, w.store, w.embedder);
    w.embedder.calls.length = 0;
    expectOk(await w.query("alpha"));
    await w.semantic.settle();
    expect(w.embedder.calls[0]).toEqual({ texts: ["alpha"], opts: { priority: "interactive" } });
  });
});

// ---------------------------------------------------------------------------
// indexPartial
// ---------------------------------------------------------------------------

describe("indexPartial", () => {
  it("stale answer while the in-flight sweep has embedded a new doc carries indexPartial (and searchDocs forwards it)", async () => {
    const w = wire({ "a.md": "alpha one" });
    await warm(w.fake, w.store, w.embedder);
    // A partial index: b.md and c.md are new to it. b.md embeds; c.md holds
    // the build mid-way, as a long cold build would.
    w.fake.docs["b.md"] = "alpha beta";
    w.fake.docs["c.md"] = "alpha hold";
    w.embedder.block("hold");

    // The leading query answers before its sweep has embedded anything (the
    // spec's accepted miss); the NEXT query, served beside it, is flagged.
    expectOk(await w.query());
    await until(() => w.log.includes("embed-start:hold"));

    const second = expectOk(await w.query());
    expect(second.indexPartial).toBe(true);
    expect(second.hits.map((h) => h.path)).toEqual(["a.md"]);
    const page = expectOk(
      await searchDocs(w.fake.source, { query: "alpha", mode: "semantic" }, { semantic: w.semantic, workspaceId: "ws-1" })
    );
    expect(page.indexPartial).toBe(true);

    w.embedder.release("hold");
    await w.semantic.settle();
    const after = expectOk(
      await searchDocs(w.fake.source, { query: "alpha", mode: "semantic" }, { semantic: w.semantic, workspaceId: "ws-1" })
    );
    expect("indexPartial" in after).toBe(false);
  });

  it("stale answer during a warm revalidation that embeds nothing carries no indexPartial", async () => {
    const w = wire({ "a.md": "alpha one", "b.md": "beta two" });
    await warm(w.fake, w.store, w.embedder);
    // Hold the revalidation in its last read so it is in flight when the
    // second query answers.
    w.fake.block("b.md");
    expectOk(await w.query());
    await until(() => w.fake.reads.includes("b.md"));

    const page = expectOk(
      await searchDocs(w.fake.source, { query: "alpha", mode: "semantic" }, { semantic: w.semantic, workspaceId: "ws-1" })
    );
    expect(w.semantic.inFlightSweeps().some((s) => s.kind === "query")).toBe(true);
    expect(page.hits.map((h) => h.path)).toEqual(["a.md"]);
    expect("indexPartial" in page).toBe(false);
    w.fake.release("b.md");
    await w.semantic.settle();
  });

  it("a revalidation that re-embeds one edited (already indexed) doc carries no indexPartial", async () => {
    const w = wire({ "a.md": "alpha one", "b.md": "beta two" });
    await warm(w.fake, w.store, w.embedder);
    w.fake.docs["a.md"] = "alpha one gamma"; // re-embedded, not new
    w.fake.docs["b.md"] = "beta two hold"; // holds the sweep after a.md
    w.embedder.block("hold");
    expectOk(await w.query());
    await until(() => w.log.includes("embed-start:hold"));

    const result = expectOk(await w.query());
    expect(w.semantic.inFlightSweeps().some((s) => s.kind === "query")).toBe(true);
    expect("indexPartial" in result).toBe(false);
    w.embedder.release("hold");
    await w.semantic.settle();
  });
});
