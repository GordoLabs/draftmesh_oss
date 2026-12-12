/**
 * The extraction seam inside the two sweeps (issue #142): the text sweep and
 * `refreshIndex` read a binary doc's bytes only when an extractor is
 * registered for its format, match/chunk over EXTRACTED text, cache by the
 * binary contentHash, and fail non-fatally. Binary hits carry snippet (and
 * matchCount in text mode) but never `offset` (I6); markdown behavior is
 * byte-identical with or without a populated registry (I5).
 */
import { describe, it, expect } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import {
  createExtractionCache,
  createExtractorRegistry,
  type DocTextExtraction,
} from "../src/docs/extract.js";
import {
  createSemanticSearcher,
  refreshIndex,
  type Embedder,
  type EmbeddingIndexStore,
  type StoredIndex,
} from "../src/docs/semantic-index.js";
import { searchDocs, type SearchSweepSource } from "../src/docs/search.js";
import type { DocPageQuery, DocResult, ReadResult } from "../src/docs/doc-store.js";
import { binaryContentHash, contentHash } from "../src/docs/content-hash.js";
import {
  createFixtureExtractor,
  corruptDocBytes,
  fixtureDocBytes,
} from "../../../test/helpers/fixture-extractor.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** A sweep source whose corpus mixes text docs (string) and binary docs (bytes). */
function makeSource(docs: Record<string, string | Uint8Array>): {
  source: SearchSweepSource;
  reads: string[];
} {
  const reads: string[] = [];
  const source: SearchSweepSource = {
    async list(query: DocPageQuery): Promise<DocResult<DocListPage>> {
      const paths = Object.keys(docs);
      const start = query.cursor === null ? 0 : Number(query.cursor);
      const slice = paths.slice(start, start + query.pageSize);
      const next = start + query.pageSize < paths.length ? String(start + query.pageSize) : null;
      return { ok: true, value: { docs: slice.map((path) => ({ path })), nextCursor: next } };
    },
    async read(path: string): Promise<DocResult<ReadResult>> {
      reads.push(path);
      const content = docs[path];
      if (content === undefined) return { ok: false, error: { code: "not_found" } };
      if (content instanceof Uint8Array) {
        return {
          ok: true,
          value: {
            encoding: "binary",
            path,
            bytes: content,
            byteSize: content.byteLength,
            versionId: "v-bin",
            contentHash: binaryContentHash(content),
          },
        };
      }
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
  };
  return { source, reads };
}

/** Term-frequency embedder over a fixed vocabulary — ranking is arithmetic. */
const VOCAB = ["alpha", "beta", "gamma", "delta", "epsilon"];

function makeEmbedder(): Embedder & { calls: string[][] } {
  const embedder = {
    modelId: "toy-v1",
    calls: [] as string[][],
    async embed(texts: string[]): Promise<Float32Array[]> {
      embedder.calls.push(texts);
      return texts.map((text) => {
        const words = text.toLowerCase().split(/[^a-z]+/u);
        const vector = new Float32Array(VOCAB.length);
        for (const word of words) {
          const at = VOCAB.indexOf(word);
          if (at !== -1) vector[at] = (vector[at] as number) + 1;
        }
        return vector;
      });
    },
  };
  return embedder;
}

function makeStore(): EmbeddingIndexStore & { saved: StoredIndex | null } {
  const store = {
    saved: null as StoredIndex | null,
    async load(): Promise<StoredIndex | null> {
      return store.saved;
    },
    async save(_ws: string, index: StoredIndex): Promise<void> {
      store.saved = index;
    },
  };
  return store;
}

/** A registry that records every get() — the I5 latency-guard spy. */
function spyExtraction(): DocTextExtraction & { gets: string[] } {
  const inner = createExtractorRegistry();
  inner.register("docx", createFixtureExtractor());
  const gets: string[] = [];
  return {
    gets,
    cache: createExtractionCache(),
    registry: {
      register: (format, extractor) => inner.register(format, extractor),
      get: (format) => {
        gets.push(format);
        return inner.get(format);
      },
    },
  };
}

function fixtureSeam(): DocTextExtraction {
  const registry = createExtractorRegistry();
  registry.register("docx", createFixtureExtractor());
  return { registry, cache: createExtractionCache() };
}

const REPORT_BYTES = fixtureDocBytes("Q3 Report", "alpha revenue grew this quarter");

// ---------------------------------------------------------------------------
// Text sweep
// ---------------------------------------------------------------------------

describe("text mode over binary docs", () => {
  it("matches extracted text: snippet + matchCount, never offset (I6)", async () => {
    const { source } = makeSource({
      "notes.md": "# Notes\n\nnothing relevant\n",
      "report.docx": REPORT_BYTES,
    });
    const result = await searchDocs(source, { query: "revenue", mode: "text" }, { extraction: fixtureSeam() });
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.hits).toEqual([
      {
        path: "report.docx",
        score: expect.any(Number),
        snippet: "alpha revenue grew this quarter",
        matchCount: 1,
      },
    ]);
    expect(result.value.hits[0]).not.toHaveProperty("offset");
  });

  it("skips binary docs before the read when no extractor is registered (#139 floor)", async () => {
    const { source, reads } = makeSource({
      "notes.md": "# Notes\n\nrevenue is up\n",
      "report.docx": REPORT_BYTES,
    });
    const empty: DocTextExtraction = {
      registry: createExtractorRegistry(),
      cache: createExtractionCache(),
    };
    const result = await searchDocs(source, { query: "revenue", mode: "text" }, { extraction: empty });
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.hits.map((h) => h.path)).toEqual(["notes.md"]);
    expect(reads).not.toContain("report.docx");
  });

  it("I3: a corrupt binary doc is skipped, never a sweep failure", async () => {
    const { source } = makeSource({
      "notes.md": "# Notes\n\nrevenue is up\n",
      "broken.docx": corruptDocBytes(),
    });
    const result = await searchDocs(source, { query: "revenue", mode: "text" }, { extraction: fixtureSeam() });
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.hits.map((h) => h.path)).toEqual(["notes.md"]);
  });

  it("I5: markdown-only results are identical with and without a populated registry, and the registry is never consulted", async () => {
    const docs = {
      "a.md": "# Alpha\n\nrevenue by region\n",
      "b.md": "# Beta\n\nnothing here\n",
    };
    const spy = spyExtraction();
    const bare = await searchDocs(makeSource(docs).source, { query: "revenue", mode: "text" });
    const wired = await searchDocs(makeSource(docs).source, { query: "revenue", mode: "text" }, { extraction: spy });
    expect(wired).toEqual(bare);
    expect(spy.gets).toEqual([]);
  });

  it("I2: two text queries over the same binary content extract once", async () => {
    const { source } = makeSource({ "report.docx": REPORT_BYTES });
    let calls = 0;
    const registry = createExtractorRegistry();
    const fixture = createFixtureExtractor();
    registry.register("docx", {
      extract: (bytes) => {
        calls += 1;
        return fixture.extract(bytes);
      },
    });
    const extraction = { registry, cache: createExtractionCache() };
    await searchDocs(source, { query: "revenue", mode: "text" }, { extraction });
    await searchDocs(source, { query: "quarter", mode: "text" }, { extraction });
    expect(calls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Semantic sweep
// ---------------------------------------------------------------------------

describe("refreshIndex over binary docs", () => {
  const CORPUS = {
    "notes.md": "# Notes\n\nbeta beta beta\n",
    "report.docx": REPORT_BYTES,
  };

  it("indexes an extractable binary doc under its binary contentHash (I6)", async () => {
    const { source } = makeSource(CORPUS);
    const refreshed = await refreshIndex(source, makeStore(), makeEmbedder(), "ws-1", {
      extraction: fixtureSeam(),
    });
    if (!refreshed.ok) throw new Error("expected ok");
    const entry = refreshed.value.index.docs["report.docx"];
    expect(entry).toBeDefined();
    expect(entry?.contentHash).toBe(binaryContentHash(REPORT_BYTES));
    expect(entry?.chunks.length).toBeGreaterThan(0);
    expect(refreshed.value.texts.get("report.docx")).toEqual([
      "alpha revenue grew this quarter",
    ]);
  });

  it("I2: a second sweep with unchanged bytes re-embeds nothing and extracts from cache", async () => {
    const { source } = makeSource(CORPUS);
    const store = makeStore();
    const embedder = makeEmbedder();
    let calls = 0;
    const registry = createExtractorRegistry();
    const fixture = createFixtureExtractor();
    registry.register("docx", {
      extract: (bytes) => {
        calls += 1;
        return fixture.extract(bytes);
      },
    });
    const extraction = { registry, cache: createExtractionCache() };
    const first = await refreshIndex(source, store, embedder, "ws-1", { extraction });
    if (!first.ok) throw new Error("expected ok");
    const second = await refreshIndex(source, store, embedder, "ws-1", { extraction });
    if (!second.ok) throw new Error("expected ok");
    expect(second.value.embeddedDocs).toBe(0);
    expect(calls).toBe(1);
  });

  it("skips binary docs before the read with no extraction wired — the prior entry prunes (#139 floor)", async () => {
    const { source, reads } = makeSource(CORPUS);
    const store = makeStore();
    const first = await refreshIndex(source, store, makeEmbedder(), "ws-1", {
      extraction: fixtureSeam(),
    });
    if (!first.ok) throw new Error("expected ok");
    expect(first.value.index.docs["report.docx"]).toBeDefined();
    reads.length = 0;
    const second = await refreshIndex(source, store, makeEmbedder(), "ws-1", {});
    if (!second.ok) throw new Error("expected ok");
    expect(second.value.index.docs["report.docx"]).toBeUndefined();
    expect(second.value.index.docs["notes.md"]).toBeDefined();
    expect(reads).not.toContain("report.docx");
  });

  it("I3: a corrupt binary doc fails no sweep and leaves markdown entries intact", async () => {
    const { source } = makeSource({ ...CORPUS, "broken.docx": corruptDocBytes() });
    const refreshed = await refreshIndex(source, makeStore(), makeEmbedder(), "ws-1", {
      extraction: fixtureSeam(),
    });
    if (!refreshed.ok) throw new Error("expected ok");
    expect(refreshed.value.index.docs["broken.docx"]).toBeUndefined();
    expect(refreshed.value.index.docs["notes.md"]).toBeDefined();
    expect(refreshed.value.index.docs["report.docx"]).toBeDefined();
  });

  it("I4: the wall-clock budget still stops the sweep before a binary doc's read", async () => {
    const { source, reads } = makeSource(CORPUS);
    const refreshed = await refreshIndex(source, makeStore(), makeEmbedder(), "ws-1", {
      extraction: fixtureSeam(),
      maxDurationMs: 0,
    });
    if (!refreshed.ok) throw new Error("expected ok");
    expect(reads).toEqual([]);
  });

  it("I5: a markdown-only sweep never consults the registry", async () => {
    const spy = spyExtraction();
    const { source } = makeSource({ "a.md": "# Alpha\n\nalpha\n" });
    const refreshed = await refreshIndex(source, makeStore(), makeEmbedder(), "ws-1", {
      extraction: spy,
    });
    if (!refreshed.ok) throw new Error("expected ok");
    expect(spy.gets).toEqual([]);
  });
});

describe("createSemanticSearcher over binary docs", () => {
  it("serves a binary hit with snippet and no offset end-to-end (I6)", async () => {
    const { source } = makeSource({
      "notes.md": "# Notes\n\nbeta beta beta\n",
      "report.docx": REPORT_BYTES,
    });
    const searcher = createSemanticSearcher({
      embedder: makeEmbedder(),
      indexStore: makeStore(),
      extraction: fixtureSeam(),
    });
    const cold = await searcher.search({ source, workspaceId: "ws-1", query: "alpha", limit: 10 });
    if (!cold.ok) throw new Error("expected ok");
    expect(cold.value.indexing).toBe(true);
    await searcher.settle();
    const warm = await searcher.search({ source, workspaceId: "ws-1", query: "alpha", limit: 10 });
    if (!warm.ok) throw new Error("expected ok");
    const hit = warm.value.hits.find((h) => h.path === "report.docx");
    expect(hit).toBeDefined();
    expect(hit?.snippet).toBe("alpha revenue grew this quarter");
    expect(hit).not.toHaveProperty("offset");
    await searcher.settle();
  });
});

// ---------------------------------------------------------------------------
// TEXT-format extraction (issue #147): a `.gdoc` is a pointer whose extractor
// returns the referenced document's snapshot. Both sweeps must take the
// extraction arm for it — the #142 gate asked "is the descriptor binary?",
// which was only ever a proxy for "does this host extract this format?" — and
// both must fall back to the raw pointer when extraction fails, so a
// disconnected Google connector never makes a reference LESS findable.
// ---------------------------------------------------------------------------

const GDOC_POINTER = JSON.stringify({
  url: "https://docs.google.com/document/d/file-1/edit",
  doc_id: "file-1",
  draftmesh: { metadata: { title: "Q3 Plan" } },
});

/** A gref extractor standing in for the daemon's snapshot-backed one. */
function grefSeam(snapshot: () => string | null): DocTextExtraction {
  const registry = createExtractorRegistry();
  registry.register("gref", {
    async extract() {
      const md = snapshot();
      if (md === null) throw new Error("no snapshot available");
      return { text: `Q3 Plan\n\n${md}`, title: "Q3 Plan" };
    },
  });
  return { registry, cache: createExtractionCache() };
}

describe("text-format extraction (gref snapshots)", () => {
  it("text mode matches the snapshot, with snippet and no offset", async () => {
    const { source } = makeSource({ "refs/plan.gdoc": GDOC_POINTER });
    const result = await searchDocs(
      source,
      { query: "epsilon", mode: "text" },
      { extraction: grefSeam(() => "epsilon is the theme of this doc") }
    );
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.hits).toHaveLength(1);
    const hit = result.value.hits[0];
    expect(hit?.path).toBe("refs/plan.gdoc");
    expect(hit?.snippet).toContain("epsilon");
    expect(hit).not.toHaveProperty("offset");
  });

  it("text mode falls back to the raw pointer when no snapshot is available", async () => {
    const { source } = makeSource({ "refs/plan.gdoc": GDOC_POINTER });
    const result = await searchDocs(
      source,
      { query: "Q3 Plan", mode: "text" },
      { extraction: grefSeam(() => null) }
    );
    if (!result.ok) throw new Error("expected ok");
    // The title still lives in the pointer bytes — the reference stays as
    // findable as it was before snapshots existed.
    expect(result.value.hits.map((h) => h.path)).toEqual(["refs/plan.gdoc"]);
    expect(result.value.hits[0]).toHaveProperty("offset");
  });

  it("a host with no gref extractor searches the pointer bytes, unchanged", async () => {
    const { source } = makeSource({ "refs/plan.gdoc": GDOC_POINTER });
    const result = await searchDocs(
      source,
      { query: "Q3 Plan", mode: "text" },
      { extraction: fixtureSeam() }
    );
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.hits.map((h) => h.path)).toEqual(["refs/plan.gdoc"]);
  });

  it("semantic mode indexes the snapshot, and skips the gref with no extractor", async () => {
    const { source } = makeSource({ "refs/plan.gdoc": GDOC_POINTER });
    const withSnapshot = await refreshIndex(source, makeStore(), makeEmbedder(), "ws-1", {
      extraction: grefSeam(() => "beta beta gamma"),
    });
    if (!withSnapshot.ok) throw new Error("expected ok");
    expect(Object.keys(withSnapshot.value.index.docs)).toEqual(["refs/plan.gdoc"]);

    // Same corpus, no gref extractor: the #143 verdict stands — a pointer is
    // not prose, so it never enters the embedding index.
    const withoutSnapshot = await refreshIndex(source, makeStore(), makeEmbedder(), "ws-1", {
      extraction: fixtureSeam(),
    });
    if (!withoutSnapshot.ok) throw new Error("expected ok");
    expect(Object.keys(withoutSnapshot.value.index.docs)).toEqual([]);
  });

  it("a query taken while the connector was down does NOT leave the reference textless", async () => {
    // The negative half of the not-content-addressed rule. `runExtraction`
    // caches failures under the doc's contentHash — for a pointer those bytes
    // never change, so a single failed extraction (connector disconnected,
    // token revoked, Drive down) would pin `extraction_failed` for the life of
    // the process and the snapshot would never be searchable again, even after
    // the connector came back.
    const { source } = makeSource({ "refs/plan.gdoc": GDOC_POINTER });
    let body: string | null = null;
    const seam = grefSeam(() => body);

    const down = await searchDocs(source, { query: "epsilon", mode: "text" }, { extraction: seam });
    if (!down.ok) throw new Error("expected ok");
    expect(down.value.hits).toHaveLength(0);

    body = "epsilon is the theme of this doc";
    const back = await searchDocs(source, { query: "epsilon", mode: "text" }, { extraction: seam });
    if (!back.ok) throw new Error("expected ok");
    expect(back.value.hits.map((h) => h.path)).toEqual(["refs/plan.gdoc"]);
  });

  it("re-embeds when the SNAPSHOT changes though the pointer bytes do not", async () => {
    // The stale-index trap: `isUnchanged` reuses a whole entry's vectors,
    // without hashing a chunk, when the entry hash + chunk count + chunk
    // starts all match. For a pointer those are all identical across an
    // equal-length edit of the referenced document, so an entry keyed on the
    // POINTER's contentHash would serve vectors computed from the previous
    // snapshot forever.
    const { source } = makeSource({ "refs/plan.gdoc": GDOC_POINTER });
    const store = makeStore();
    let body = "alpha beta gamma";
    const seam = grefSeam(() => body);

    const first = await refreshIndex(source, store, makeEmbedder(), "ws-1", { extraction: seam });
    if (!first.ok) throw new Error("expected ok");
    const before = first.value.index.docs["refs/plan.gdoc"]?.chunks[0]?.textHash;
    expect(before).toBeDefined();

    // Same length, same chunk shape, different words.
    body = "delta gamma alpha";
    const second = await refreshIndex(
      source,
      { load: async () => first.value.index, save: async () => {} },
      makeEmbedder(),
      "ws-1",
      { extraction: seam }
    );
    if (!second.ok) throw new Error("expected ok");
    expect(second.value.index.docs["refs/plan.gdoc"]?.chunks[0]?.textHash).not.toBe(before);
  });
});
