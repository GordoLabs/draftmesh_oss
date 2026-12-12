/**
 * Semantic search core (SEARCH-001 Phase C): chunk boundaries and
 * content-true offsets, hash-driven lazy freshness (what gets re-embedded and
 * what emphatically does not), cosine ranking with one hit per document, and
 * the failure discipline that keeps a dead embedder from becoming a crash — or
 * from touching name/text mode at all.
 *
 * The embedder here is a deterministic term-frequency toy: cosine ordering is
 * therefore predictable by hand, so a ranking assertion is a statement about
 * `rankChunks`, not about a model's mood.
 */
import { describe, it, expect, vi } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import { getCount } from "@draftmesh/platform/obs/metrics";
import {
  MAX_CHUNK_CHARS,
  chunkDoc,
  cosine,
  createSemanticSearcher,
  refreshIndex,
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
  /** Mutate to simulate an edit; the contentHash follows automatically. */
  docs: Record<string, string>;
}

function makeSource(
  docs: Record<string, string>,
  opts: { unreadable?: string[]; pageSize?: number } = {}
): FakeSource {
  const reads: string[] = [];
  const source: SearchSweepSource = {
    async list(query: DocPageQuery): Promise<DocResult<DocListPage>> {
      const paths = Object.keys(docs);
      const start = query.cursor === null ? 0 : Number(query.cursor);
      const size = opts.pageSize ?? query.pageSize;
      const slice = paths.slice(start, start + size);
      const next = start + size < paths.length ? String(start + size) : null;
      return { ok: true, value: { docs: slice.map((path) => ({ path })), nextCursor: next } };
    },
    async read(path: string): Promise<DocResult<ReadResult>> {
      reads.push(path);
      if (opts.unreadable?.includes(path) === true) {
        return { ok: false, error: { code: "payload_too_large", limitMb: 5 } };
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
          // The REAL hash function: markers-stripped, exactly as the daemon
          // computes it — which is what makes the "marker-only edit does not
          // re-embed" case a genuine test rather than a tautology.
          contentHash: contentHash(content),
        },
      };
    },
  };
  return { source, reads, docs };
}

/** A canonical serialized comment marker, as `serializeMarker` writes it. */
function marker(body: string): string {
  const envelope = {
    type: "comment",
    id: `m-${body.length}`,
    author: "Reviewer Name",
    status: "open",
    payload: { text: body },
  };
  return `<!-- @draftmesh${JSON.stringify(envelope)} -->`;
}

/**
 * Term-frequency embedder over a fixed vocabulary. Two texts sharing more
 * vocabulary terms score higher, so "which doc wins" is arithmetic we can do
 * on paper. `modelId` is settable to exercise the model-switch path.
 */
const VOCAB = ["alpha", "beta", "gamma", "delta", "epsilon"];

interface FakeEmbedder extends Embedder {
  /** Every batch handed to embed(), in order — the re-embed spy. */
  calls: string[][];
  modelId: string;
  fail: Error | null;
}

function makeEmbedder(modelId = "toy-v1"): FakeEmbedder {
  const embedder: FakeEmbedder = {
    modelId,
    calls: [],
    fail: null,
    async embed(texts: string[]): Promise<Float32Array[]> {
      embedder.calls.push(texts);
      if (embedder.fail !== null) throw embedder.fail;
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

interface FakeStore extends EmbeddingIndexStore {
  saved: StoredIndex | null;
  /** Every successful save, in order — lets a test inspect checkpoint snapshots. */
  history: StoredIndex[];
  saves: number;
  loadThrows: boolean;
  saveThrows: boolean;
}

function makeStore(): FakeStore {
  const store: FakeStore = {
    saved: null,
    history: [],
    saves: 0,
    loadThrows: false,
    saveThrows: false,
    async load(): Promise<StoredIndex | null> {
      if (store.loadThrows) throw new Error("index unreadable");
      return store.saved;
    },
    async save(_workspaceId: string, index: StoredIndex): Promise<void> {
      store.saves += 1;
      if (store.saveThrows) throw new Error("disk full");
      // Round-trip through JSON the way a real on-disk store would, which also
      // proves ranking works on `number[]` vectors, not just Float32Array.
      store.saved = JSON.parse(
        JSON.stringify(index, (_k, v) => (v instanceof Float32Array ? Array.from(v) : v))
      ) as StoredIndex;
      store.history.push(store.saved);
    },
  };
  return store;
}

function expectOk<T>(result: DocResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}: ${result.error.detail ?? ""}`);
  return result.value;
}

// ---------------------------------------------------------------------------
// chunkDoc
// ---------------------------------------------------------------------------

describe("chunkDoc", () => {
  it("returns nothing for empty or whitespace-only content", () => {
    expect(chunkDoc("")).toEqual([]);
    expect(chunkDoc("   \n\n\t  \n")).toEqual([]);
  });

  it("splits on markdown headings, one chunk per section", () => {
    const content = "# Title\n\nIntro prose.\n\n## Alpha\n\nAlpha body.\n\n### Beta\n\nBeta body.\n";
    const chunks = chunkDoc(content);
    expect(chunks).toHaveLength(3);
    expect(chunks[0]?.text).toBe("# Title\n\nIntro prose.");
    expect(chunks[1]?.text).toBe("## Alpha\n\nAlpha body.");
    expect(chunks[2]?.text).toBe("### Beta\n\nBeta body.");
  });

  it("carries a start offset that indexes the ORIGINAL content", () => {
    const content = "# Title\n\nIntro prose.\n\n## Alpha\n\nAlpha body.\n";
    for (const chunk of chunkDoc(content)) {
      expect(content.slice(chunk.start, chunk.start + chunk.text.length)).toBe(chunk.text);
    }
  });

  it("does not treat a non-heading '#' as a boundary", () => {
    const content = "Prose about C# and #hashtags.\n#not-a-heading\n";
    expect(chunkDoc(content)).toHaveLength(1);
  });

  it("sub-splits a long section at a newline under the cap", () => {
    const line = `${"word ".repeat(20).trim()}\n`; // ~100 chars per line
    const content = `# Big\n\n${line.repeat(40)}`; // ~4000 chars
    const chunks = chunkDoc(content);
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
      expect(content.slice(chunk.start, chunk.start + chunk.text.length)).toBe(chunk.text);
    }
    // No prose is dropped between chunks (offsets are contiguous and ordered).
    for (let i = 1; i < chunks.length; i += 1) {
      expect(chunks[i]?.start).toBeGreaterThan(chunks[i - 1]?.start as number);
    }
  });

  it("sub-splits text with no newlines at a space, never mid-word", () => {
    const content = `${"alphabet ".repeat(400).trim()}`; // ~3600 chars, single line
    const chunks = chunkDoc(content);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
      expect(chunk.text.startsWith("alphabet")).toBe(true);
      expect(chunk.text.endsWith("alphabet")).toBe(true);
    }
  });

  it("hard-splits text containing no whitespace at all rather than looping", () => {
    const content = "x".repeat(2500);
    const chunks = chunkDoc(content);
    expect(chunks).toHaveLength(3);
    expect(chunks[0]?.text.length).toBe(MAX_CHUNK_CHARS);
    expect(chunks[2]?.start).toBe(2000);
  });

  it("masks marker spans out of chunk text while keeping offsets content-true", () => {
    const content = `# Notes\n\nThe prose says alpha. ${marker("gamma reviewer note")}\nMore prose.\n`;
    const chunks = chunkDoc(content);
    expect(chunks).toHaveLength(1);
    const chunk = chunks[0];
    expect(chunk).toBeDefined();
    // The comment body and author never reach the embedder.
    expect(chunk?.text).not.toContain("@draftmesh");
    expect(chunk?.text).not.toContain("gamma reviewer note");
    expect(chunk?.text).not.toContain("Reviewer Name");
    // The prose around it does.
    expect(chunk?.text).toContain("The prose says alpha.");
    expect(chunk?.text).toContain("More prose.");
    // And the offset still indexes the ORIGINAL, marker-bearing content.
    expect(chunk?.start).toBe(0);
    expect(content.slice(chunk?.start as number).startsWith("# Notes")).toBe(true);
  });

  it("advances start past a masked marker that opens a section", () => {
    const prefix = `Intro.\n\n`;
    const content = `${prefix}## Section\n\n${marker("note")} alpha prose here.\n`;
    const chunks = chunkDoc(content);
    expect(chunks).toHaveLength(2);
    const second = chunks[1];
    expect(second?.start).toBe(prefix.length);
    expect(content.slice(second?.start as number, (second?.start as number) + 10)).toBe("## Section");
    expect(second?.text).not.toContain("@draftmesh");
  });

  it("drops a section that is nothing but a masked marker", () => {
    const content = `# Head\n\nalpha prose.\n\n## Empty\n`;
    const markerOnly = `# Head\n\nalpha prose.\n\n${marker("only a comment")}\n`;
    expect(chunkDoc(content)).toHaveLength(2);
    // A marker-only tail contributes no chunk at all (it is not a heading, so
    // it rides the first section, which still has prose).
    expect(chunkDoc(markerOnly)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// cosine
// ---------------------------------------------------------------------------

describe("cosine", () => {
  it("is 1 for identical direction and 0 for orthogonal", () => {
    expect(cosine([1, 0, 0], [2, 0, 0])).toBeCloseTo(1);
    expect(cosine([1, 0, 0], [0, 1, 0])).toBeCloseTo(0);
  });

  it("is 0 — never NaN — for zero, empty, or mismatched vectors", () => {
    expect(cosine([0, 0], [1, 1])).toBe(0);
    expect(cosine([], [])).toBe(0);
    expect(cosine([1, 2, 3], [1, 2])).toBe(0);
  });

  it("ranks Float32Array and number[] identically", () => {
    const a = new Float32Array([1, 1, 0]);
    expect(cosine(a, [1, 1, 0])).toBeCloseTo(cosine([1, 1, 0], [1, 1, 0]));
  });
});

// ---------------------------------------------------------------------------
// refreshIndex — freshness
// ---------------------------------------------------------------------------

describe("refreshIndex", () => {
  it("embeds every doc on a cold index and persists it", async () => {
    const { source } = makeSource({ "a.md": "alpha alpha", "b.md": "beta" });
    const store = makeStore();
    const embedder = makeEmbedder();

    const refreshed = expectOk(await refreshIndex(source, store, embedder, "ws-1"));
    expect(refreshed.embeddedDocs).toBe(2);
    expect(Object.keys(refreshed.index.docs).sort()).toEqual(["a.md", "b.md"]);
    expect(store.saved?.modelId).toBe("toy-v1");
    expect(store.saves).toBe(1);
  });

  it("does NOT re-embed an unchanged doc on the next sweep", async () => {
    const { source } = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const store = makeStore();
    const embedder = makeEmbedder();

    await refreshIndex(source, store, embedder, "ws-1");
    embedder.calls.length = 0;
    const savesAfterFirst = store.saves;

    const second = expectOk(await refreshIndex(source, store, embedder, "ws-1"));
    expect(embedder.calls).toEqual([]);
    expect(second.embeddedDocs).toBe(0);
    // Nothing changed, so nothing is rewritten.
    expect(store.saves).toBe(savesAfterFirst);
    // The reused vectors still rank (they survived the JSON round-trip).
    expect(second.index.docs["a.md"]?.chunks[0]?.vector.length).toBe(VOCAB.length);
  });

  it("re-embeds only the doc whose content hash changed", async () => {
    const fake = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const store = makeStore();
    const embedder = makeEmbedder();

    await refreshIndex(fake.source, store, embedder, "ws-1");
    embedder.calls.length = 0;
    fake.docs["b.md"] = "beta gamma";

    const second = expectOk(await refreshIndex(fake.source, store, embedder, "ws-1"));
    expect(second.embeddedDocs).toBe(1);
    expect(embedder.calls).toEqual([["beta gamma"]]);
  });

  it("does not re-embed for a marker-only edit, and keeps offsets content-true", async () => {
    // The hash is markers-STRIPPED: adding a comment must not cost an embed,
    // but it DOES move every later offset — which is why chunking is redone
    // every sweep and hits never carry a stored offset.
    const before = "# Head\n\nalpha prose.\n\n## Tail\n\nbeta prose.\n";
    const fake = makeSource({ "a.md": before });
    const store = makeStore();
    const embedder = makeEmbedder();

    await refreshIndex(fake.source, store, embedder, "ws-1");
    embedder.calls.length = 0;

    const after = `# Head\n\nalpha prose. ${marker("a reviewer comment")}\n\n## Tail\n\nbeta prose.\n`;
    fake.docs["a.md"] = after;

    const second = expectOk(await refreshIndex(fake.source, store, embedder, "ws-1"));
    // Prose is unchanged → no embedding cost.
    expect(embedder.calls).toEqual([]);
    expect(second.embeddedDocs).toBe(0);
    // But the tail section's offset moved with the marker, and the index says so.
    const tail = second.index.docs["a.md"]?.chunks[1];
    expect(tail?.start).toBe(after.indexOf("## Tail"));
    expect(tail?.start).not.toBe(before.indexOf("## Tail"));
  });

  it("re-embeds only the CHUNKS that changed inside an edited doc", async () => {
    const before = "# One\n\nalpha prose.\n\n## Two\n\nbeta prose.\n\n## Three\n\ngamma prose.\n";
    const fake = makeSource({ "a.md": before });
    const store = makeStore();
    const embedder = makeEmbedder();

    await refreshIndex(fake.source, store, embedder, "ws-1");
    expect(embedder.calls[0]).toHaveLength(3);
    embedder.calls.length = 0;

    fake.docs["a.md"] = before.replace("beta prose.", "beta delta prose.");
    const second = expectOk(await refreshIndex(fake.source, store, embedder, "ws-1"));
    expect(second.embeddedDocs).toBe(1);
    // One batch, one chunk: sections one and three kept their vectors.
    expect(embedder.calls).toEqual([["## Two\n\nbeta delta prose."]]);
    expect(second.index.docs["a.md"]?.chunks).toHaveLength(3);
  });

  it("persists moved offsets even when nothing needed embedding", async () => {
    const before = "# Head\n\nalpha prose.\n\n## Tail\n\nbeta prose.\n";
    const fake = makeSource({ "a.md": before });
    const store = makeStore();
    const embedder = makeEmbedder();
    await refreshIndex(fake.source, store, embedder, "ws-1");
    const savesAfterFirst = store.saves;
    embedder.calls.length = 0;

    const after = `# Head\n\nalpha prose. ${marker("comment")}\n\n## Tail\n\nbeta prose.\n`;
    fake.docs["a.md"] = after;
    await refreshIndex(fake.source, store, embedder, "ws-1");

    expect(embedder.calls).toEqual([]);
    // The vectors did not change, but the offsets did — so the index is rewritten.
    expect(store.saves).toBe(savesAfterFirst + 1);
    expect(store.saved?.docs["a.md"]?.chunks[1]?.start).toBe(after.indexOf("## Tail"));
  });

  it("prunes a deleted doc", async () => {
    const fake = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const store = makeStore();
    const embedder = makeEmbedder();

    await refreshIndex(fake.source, store, embedder, "ws-1");
    delete fake.docs["b.md"];
    embedder.calls.length = 0;

    const second = expectOk(await refreshIndex(fake.source, store, embedder, "ws-1"));
    expect(Object.keys(second.index.docs)).toEqual(["a.md"]);
    expect(embedder.calls).toEqual([]);
    // A prune is a change, so the shrunken index is persisted.
    expect(store.saved && Object.keys(store.saved.docs)).toEqual(["a.md"]);
  });

  it("re-embeds everything when the model id changes", async () => {
    const { source } = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const store = makeStore();
    const embedder = makeEmbedder();

    await refreshIndex(source, store, embedder, "ws-1");
    embedder.calls.length = 0;
    embedder.modelId = "toy-v2";

    const second = expectOk(await refreshIndex(source, store, embedder, "ws-1"));
    expect(second.embeddedDocs).toBe(2);
    expect(second.index.modelId).toBe("toy-v2");
    expect(store.saved?.modelId).toBe("toy-v2");
  });

  it("re-embeds a doc whose stored vectors have the wrong dimensionality", async () => {
    const { source } = makeSource({ "a.md": "alpha" });
    const store = makeStore();
    const embedder = makeEmbedder();
    await refreshIndex(source, store, embedder, "ws-1");
    embedder.calls.length = 0;

    // Same modelId, same text, stale dims (an older build of the same "model").
    const doc = store.saved?.docs["a.md"];
    const priorChunk = doc?.chunks[0];
    if (doc !== undefined && priorChunk !== undefined) {
      doc.chunks[0] = { start: priorChunk.start, textHash: priorChunk.textHash, vector: [1, 0] };
    }

    const second = expectOk(
      await refreshIndex(source, store, embedder, "ws-1", { expectedDim: VOCAB.length })
    );
    expect(second.embeddedDocs).toBe(1);
  });

  it("stores a blank doc as an empty entry and never calls embed([])", async () => {
    const { source } = makeSource({ "blank.md": "   \n\n" });
    const store = makeStore();
    const embedder = makeEmbedder();

    const first = expectOk(await refreshIndex(source, store, embedder, "ws-1"));
    expect(embedder.calls).toEqual([]);
    expect(first.index.docs["blank.md"]?.chunks).toEqual([]);

    // And it does not look perpetually "changed" on the next sweep.
    const second = expectOk(await refreshIndex(source, store, embedder, "ws-1"));
    expect(second.embeddedDocs).toBe(0);
    expect(store.saves).toBe(1);
  });

  it("skips an unreadable doc instead of failing the sweep", async () => {
    const { source } = makeSource({ "a.md": "alpha", "big.md": "beta" }, { unreadable: ["big.md"] });
    const store = makeStore();
    const embedder = makeEmbedder();
    const before = getCount("docs.search.doc_skipped");

    const refreshed = expectOk(await refreshIndex(source, store, embedder, "ws-1"));
    expect(Object.keys(refreshed.index.docs)).toEqual(["a.md"]);
    expect(getCount("docs.search.doc_skipped")).toBe(before + 1);
  });

  it("propagates a list refusal verbatim (pinned, doc-scoped store)", async () => {
    // A doc-scoped share grant pins the store, which refuses list() — semantic
    // search must fail CLOSED with the store's own error, not a rebranded one.
    const source: SearchSweepSource = {
      async list() {
        return { ok: false, error: { code: "forbidden", detail: "doc-scoped grant" } };
      },
      async read() {
        throw new Error("unreachable");
      },
    };
    const embedder = makeEmbedder();
    const result = await refreshIndex(source, makeStore(), embedder, "ws-1");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("forbidden");
      expect(result.error.detail).toBe("doc-scoped grant");
    }
    expect(embedder.calls).toEqual([]);
  });

  it("pages the whole workspace", async () => {
    const docs: Record<string, string> = {};
    for (let i = 0; i < 7; i += 1) docs[`doc-${i}.md`] = "alpha";
    const { source } = makeSource(docs, { pageSize: 2 });

    const refreshed = expectOk(await refreshIndex(source, makeStore(), makeEmbedder(), "ws-1"));
    expect(Object.keys(refreshed.index.docs)).toHaveLength(7);
  });

  it("never embeds json docs (data, not prose)", async () => {
    // The json fixture deliberately contains a VOCAB term, so if it were
    // embedded it would genuinely rank — the assertions below are about the
    // sweep skipping it, not about a toy embedder scoring it at zero.
    const fake = makeSource({ "notes.md": "alpha alpha prose", "data.json": '{"alpha": 42}' });
    const store = makeStore();
    const embedder = makeEmbedder();

    const refreshed = expectOk(await refreshIndex(fake.source, store, embedder, "ws-1"));
    expect(Object.keys(refreshed.index.docs)).toEqual(["notes.md"]);
    expect(refreshed.embeddedDocs).toBe(1);
    // Skipped BEFORE the read, so a json doc costs no I/O either.
    expect(fake.reads).not.toContain("data.json");
    expect(embedder.calls.flat().join(" ")).not.toContain("42");
  });

  it("counts each re-embedded doc", async () => {
    const { source } = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const before = getCount("docs.search.semantic_refresh_embedded");
    await refreshIndex(source, makeStore(), makeEmbedder(), "ws-1");
    expect(getCount("docs.search.semantic_refresh_embedded")).toBe(before + 2);
  });

  it("yields to the event loop during a long sweep instead of monopolizing it", async () => {
    // Every fake here resolves synchronously (microtasks only), which models
    // the worst case: a sweep whose reads are all cache-hits never reaches the
    // event loop's timer/IO phases on its own, and a pending HTTP request
    // would sit unanswered for the whole sweep. The yield budget guarantees
    // macrotasks run. yieldBudgetMs: 0 forces a yield per document so the test
    // is deterministic; production uses a small time budget.
    const docs: Record<string, string> = {};
    for (let i = 0; i < 20; i += 1) docs[`doc-${i}.md`] = `alpha number ${i}`;
    const { source } = makeSource(docs);

    let macrotaskRan = false;
    setTimeout(() => {
      macrotaskRan = true;
    }, 0);

    const refreshed = expectOk(
      await refreshIndex(source, makeStore(), makeEmbedder(), "ws-1", { yieldBudgetMs: 0 })
    );
    expect(Object.keys(refreshed.index.docs)).toHaveLength(20);
    expect(macrotaskRan).toBe(true);
  });

  it("treats an unreadable stored index as a cold start", async () => {
    const { source } = makeSource({ "a.md": "alpha" });
    const store = makeStore();
    store.loadThrows = true;
    const refreshed = expectOk(await refreshIndex(source, store, makeEmbedder(), "ws-1"));
    expect(refreshed.embeddedDocs).toBe(1);
  });

  it("survives a save failure and still returns results", async () => {
    const { source } = makeSource({ "a.md": "alpha" });
    const store = makeStore();
    store.saveThrows = true;
    const refreshed = expectOk(await refreshIndex(source, store, makeEmbedder(), "ws-1"));
    expect(Object.keys(refreshed.index.docs)).toEqual(["a.md"]);
  });

  it("reports an embedder failure as feature_unavailable, not a crash", async () => {
    const { source } = makeSource({ "a.md": "alpha" });
    const embedder = makeEmbedder();
    embedder.fail = new Error("model not downloaded");
    const result = await refreshIndex(source, makeStore(), embedder, "ws-1");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("feature_unavailable");
      expect(result.error.detail).toContain("model not downloaded");
    }
  });

  it("rejects an embedder that returns the wrong number of vectors", async () => {
    const { source } = makeSource({ "a.md": "# One\n\nalpha\n\n# Two\n\nbeta\n" });
    const embedder: Embedder = {
      modelId: "short",
      async embed() {
        return [new Float32Array([1, 0])];
      },
    };
    const result = await refreshIndex(source, makeStore(), embedder, "ws-1");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("feature_unavailable");
  });

  // -------------------------------------------------------------------------
  // Checkpointing — a cold build on a slow host takes minutes, and a deploy
  // SIGTERM mid-sweep used to throw ALL of that work away: the sweep only
  // saved at the end, so every restart re-embedded from zero and the feature
  // sat in "indexing" forever. Periodic checkpoints make a killed build
  // resumable: the next sweep loads the checkpoint as its prior index and
  // per-chunk textHash reuse skips everything already embedded.
  // -------------------------------------------------------------------------
  describe("checkpointing", () => {
    it("persists a partial index every N embedded docs during a cold build", async () => {
      const { source } = makeSource({
        "a.md": "alpha one",
        "b.md": "beta two",
        "c.md": "gamma three",
        "d.md": "delta four",
      });
      const store = makeStore();

      const refreshed = expectOk(
        await refreshIndex(source, store, makeEmbedder(), "ws-1", { checkpointEveryDocs: 2 })
      );
      expect(refreshed.embeddedDocs).toBe(4);
      // The FIRST save happens mid-sweep, holding only the docs embedded so far.
      const first = store.history[0];
      expect(first).toBeDefined();
      expect(Object.keys(first?.docs ?? {}).sort()).toEqual(["a.md", "b.md"]);
      expect(first?.modelId).toBe("toy-v1");
      // The last persisted state is the complete index.
      expect(Object.keys(store.saved?.docs ?? {}).sort()).toEqual(["a.md", "b.md", "c.md", "d.md"]);
    });

    it("resumes a killed build from the checkpoint instead of re-embedding everything", async () => {
      const docs = {
        "a.md": "alpha one",
        "b.md": "beta two",
        "c.md": "gamma three",
        "d.md": "delta four",
        "e.md": "epsilon five",
      };
      const { source } = makeSource(docs);
      const store = makeStore();

      // "Kill" the build on the fifth document batch — a SIGTERM stand-in: the
      // sweep dies partway, but the checkpoints written before it are on disk.
      const dying = makeEmbedder();
      const inner = dying.embed.bind(dying);
      let batches = 0;
      dying.embed = async (texts: string[]): Promise<Float32Array[]> => {
        batches += 1;
        if (batches === 5) throw new Error("SIGTERM");
        return inner(texts);
      };
      const killed = await refreshIndex(source, store, dying, "ws-1", { checkpointEveryDocs: 2 });
      expect(killed.ok).toBe(false);
      // Checkpoints at 2 and 4 embedded docs survived the kill.
      expect(Object.keys(store.saved?.docs ?? {}).sort()).toEqual(["a.md", "b.md", "c.md", "d.md"]);

      // The restarted build embeds ONLY what the checkpoint lacks.
      const healthy = makeEmbedder();
      const resumed = expectOk(await refreshIndex(source, store, healthy, "ws-1"));
      expect(resumed.embeddedDocs).toBe(1);
      expect(healthy.calls).toEqual([["epsilon five"]]);
      expect(Object.keys(resumed.index.docs).sort()).toEqual(Object.keys(docs).sort());
    });

    it("keeps NOT-yet-swept docs in a checkpoint instead of pruning them", async () => {
      // Pruning means "listed the whole workspace and this doc was gone". A
      // checkpoint has NOT listed the whole workspace yet — dropping the
      // unswept docs' prior entries would throw away exactly the embeddings a
      // resume needs (and, served stale, would make live docs unfindable).
      const fake = makeSource({ "a.md": "alpha one", "b.md": "beta two", "c.md": "gamma three" });
      const store = makeStore();
      await refreshIndex(fake.source, store, makeEmbedder(), "ws-1");

      // Edit the FIRST and LAST docs, then kill the build on its second embed
      // batch (c.md) — so the surviving save is the checkpoint taken right
      // after a.md, while b.md and c.md were still unswept.
      fake.docs["a.md"] = "alpha one edited";
      fake.docs["c.md"] = "gamma three edited";
      const dying = makeEmbedder();
      const inner = dying.embed.bind(dying);
      let batches = 0;
      dying.embed = async (texts: string[]): Promise<Float32Array[]> => {
        batches += 1;
        if (batches === 2) throw new Error("SIGTERM");
        return inner(texts);
      };
      const killed = await refreshIndex(fake.source, store, dying, "ws-1", { checkpointEveryDocs: 1 });
      expect(killed.ok).toBe(false);

      const checkpoint = store.saved;
      expect(Object.keys(checkpoint?.docs ?? {}).sort()).toEqual(["a.md", "b.md", "c.md"]);
      // a.md carries its NEW entry, c.md its prior one — resumable either way.
      expect(checkpoint?.docs["a.md"]?.contentHash).toBe(contentHash("alpha one edited"));
      expect(checkpoint?.docs["c.md"]?.contentHash).toBe(contentHash("gamma three"));
    });

    it("still prunes a deleted doc from the COMPLETE index after checkpointing", async () => {
      const fake = makeSource({ "a.md": "alpha one", "b.md": "beta two", "gone.md": "gamma three" });
      const store = makeStore();
      await refreshIndex(fake.source, store, makeEmbedder(), "ws-1");

      delete fake.docs["gone.md"];
      fake.docs["a.md"] = "alpha one edited";
      expectOk(await refreshIndex(fake.source, store, makeEmbedder(), "ws-1", { checkpointEveryDocs: 1 }));
      // The checkpoint kept it (see above), but the finished sweep knows it is gone.
      expect(Object.keys(store.saved?.docs ?? {}).sort()).toEqual(["a.md", "b.md"]);
    });

    it("checkpoints on elapsed time even when the doc cadence is not reached", async () => {
      const { source } = makeSource({ "a.md": "alpha one", "b.md": "beta two" });
      const store = makeStore();
      expectOk(
        await refreshIndex(source, store, makeEmbedder(), "ws-1", {
          checkpointEveryDocs: 999,
          checkpointIntervalMs: 0,
        })
      );
      // Interval 0 → every embedded doc trips the time trigger, so the first
      // save is a one-doc partial.
      expect(Object.keys(store.history[0]?.docs ?? {})).toEqual(["a.md"]);
      expect(Object.keys(store.saved?.docs ?? {}).sort()).toEqual(["a.md", "b.md"]);
    });

    it("never checkpoints a warm sweep that embeds nothing", async () => {
      const { source } = makeSource({ "a.md": "alpha one", "b.md": "beta two" });
      const store = makeStore();
      await refreshIndex(source, store, makeEmbedder(), "ws-1");
      const savesAfterBuild = store.saves;

      expectOk(
        await refreshIndex(source, store, makeEmbedder(), "ws-1", {
          checkpointEveryDocs: 1,
          checkpointIntervalMs: 0,
        })
      );
      expect(store.saves).toBe(savesAfterBuild);
    });

    it("survives a checkpoint save failure and still finishes the build", async () => {
      const { source } = makeSource({ "a.md": "alpha one", "b.md": "beta two" });
      const store = makeStore();
      store.saveThrows = true;
      const refreshed = expectOk(
        await refreshIndex(source, store, makeEmbedder(), "ws-1", { checkpointEveryDocs: 1 })
      );
      expect(refreshed.embeddedDocs).toBe(2);
      expect(Object.keys(refreshed.index.docs).sort()).toEqual(["a.md", "b.md"]);
    });
  });
});

// ---------------------------------------------------------------------------
// Ranking, end to end through searchDocs
// ---------------------------------------------------------------------------

function wire(fake: FakeSource, embedder: FakeEmbedder = makeEmbedder(), store = makeStore()) {
  const semantic = createSemanticSearcher({ embedder, indexStore: store });
  return {
    embedder,
    store,
    /** Wait out any background (stale-while-revalidate) sweep still in flight. */
    settle: () => semantic.settle(),
    async search(query: string, limit?: number) {
      return searchDocs(
        fake.source,
        { query, mode: "semantic", ...(limit === undefined ? {} : { limit }) },
        { semantic, workspaceId: "ws-1" }
      );
    },
    /**
     * Query a workspace whose index is already built.
     *
     * The FIRST semantic query in a workspace deliberately ranks nothing: it
     * starts the index build and answers `indexing: true` immediately, because
     * waiting for a cold build cost minutes and timed the client out. So a test
     * about RANKING has to warm the index first — query, wait out the build,
     * query again. The cold contract itself is asserted separately, below.
     */
    async searchWarm(query: string, limit?: number) {
      await this.search(query);
      await semantic.settle();
      return this.search(query, limit);
    },
  };
}

describe("semantic ranking through searchDocs", () => {
  it("reports an unavailable lazy runtime on every query, then recovers when it is installed", async () => {
    const fake = makeSource({ "a.md": "beta" });
    const base = makeEmbedder();
    let installed = false;
    let state: "idle" | "loading" | "ready" = "idle";
    const embedder: FakeEmbedder = {
      ...base,
      state: () => state,
      availability: async () =>
        installed
          ? { available: true as const }
          : { available: false as const, detail: "semantic search is not installed; run setup" },
      async embed(texts: string[]): Promise<Float32Array[]> {
        state = "ready";
        return base.embed(texts);
      },
    };
    const wired = wire(fake, embedder);

    for (const query of ["alpha", "gamma"]) {
      const result = await wired.search(query);
      expect(result).toEqual({
        ok: false,
        error: {
          code: "feature_unavailable",
          detail: "semantic search is not installed; run setup",
        },
      });
    }
    expect(base.calls).toEqual([]);

    installed = true;
    const loading = expectOk(await wired.search("alpha"));
    expect(loading).toMatchObject({ hits: [], indexing: true, reason: "model_downloading" });
    await wired.settle();
    expect(state).toBe("ready");
    expect(base.calls).toEqual([["alpha"], ["beta"]]);
  });

  it("checks caller visibility before revealing lazy-runtime availability", async () => {
    const fake = makeSource({ "a.md": "beta" });
    fake.source.list = async () => ({ ok: false, error: { code: "not_found" } });
    let availabilityCalls = 0;
    const base = makeEmbedder();
    const embedder: FakeEmbedder = {
      ...base,
      state: () => "idle",
      availability: async () => {
        availabilityCalls += 1;
        return { available: false, detail: "not installed" };
      },
    };

    expect(await wire(fake, embedder).search("alpha")).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
    expect(availabilityCalls).toBe(0);
    expect(base.calls).toEqual([]);
  });

  it("returns a retryable transient error with the embedder's wait hint", async () => {
    const fake = makeSource({ "a.md": "beta" });
    const base = makeEmbedder();
    const embedder: FakeEmbedder = {
      ...base,
      state: () => "idle",
      availability: async () => ({
        available: false,
        detail: "Semantic search model is restarting; retry in 5 seconds.",
        retryable: true,
      }),
    };

    expect(await wire(fake, embedder).search("alpha")).toEqual({
      ok: false,
      error: {
        code: "server_error",
        detail: "Semantic search model is restarting; retry in 5 seconds.",
      },
    });
  });

  it("reports a failed warm-up before one backed-off retry and clears it only on success", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeSource({ "a.md": "alpha beta" });
      const base = makeEmbedder();
      let state: "idle" | "loading" | "ready" = "idle";
      let warmupAttempts = 0;
      const embedder: FakeEmbedder = {
        ...base,
        state: () => state,
        startupReason: async () => "model_loading",
        async embed(texts: string[]): Promise<Float32Array[]> {
          if (state !== "ready") {
            warmupAttempts += 1;
            state = "loading";
            if (warmupAttempts <= 2) {
              state = "idle";
              throw new Error(`native worker failure ${warmupAttempts}`);
            }
            state = "ready";
          }
          return base.embed(texts);
        },
      };
      const wired = wire(fake, embedder);

      expect(expectOk(await wired.search("alpha"))).toMatchObject({
        hits: [],
        indexing: true,
        reason: "model_loading",
      });
      await wired.settle();
      expect(warmupAttempts).toBe(1);

      const allowedList = fake.source.list.bind(fake.source);
      fake.source.list = async () => ({ ok: false, error: { code: "not_found" } });
      expect(await wired.search("alpha")).toEqual({
        ok: false,
        error: { code: "not_found" },
      });
      expect(warmupAttempts).toBe(1);
      fake.source.list = allowedList;

      expect(await wired.search("alpha")).toEqual({
        ok: false,
        error: {
          code: "server_error",
          detail: "Semantic search model is restarting; retry in 5 seconds.",
        },
      });
      expect(warmupAttempts).toBe(1);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(await wired.search("alpha")).toEqual({
        ok: false,
        error: {
          code: "server_error",
          detail: "Semantic search model is restarting; retry in 5 seconds.",
        },
      });
      await wired.settle();
      expect(warmupAttempts).toBe(2);

      // The second native failure is sticky too, uses the next backoff step,
      // and never exposes the raw worker error to the caller.
      expect(await wired.search("alpha")).toEqual({
        ok: false,
        error: {
          code: "server_error",
          detail: "Semantic search model is restarting; retry in 10 seconds.",
        },
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await wired.search("alpha")).toEqual({
        ok: false,
        error: {
          code: "server_error",
          detail: "Semantic search model is restarting; retry in 5 seconds.",
        },
      });
      await wired.settle();
      expect(warmupAttempts).toBe(3);

      const recovered = expectOk(await wired.search("alpha"));
      expect(recovered.hits[0]?.path).toBe("a.md");
      expect(base.calls).toEqual([["alpha"], ["alpha beta"], ["alpha"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not classify a recursive refresh failure as a model warm-up failure", async () => {
    const fake = makeSource({ "a.md": "alpha beta" });
    const originalList = fake.source.list.bind(fake.source);
    let listCalls = 0;
    fake.source.list = async (options) => {
      listCalls += 1;
      if (listCalls === 2) throw new Error("source failed during recursive refresh");
      return originalList(options);
    };

    const base = makeEmbedder();
    let state: "idle" | "ready" = "idle";
    let warmupAttempts = 0;
    const embedder: FakeEmbedder = {
      ...base,
      state: () => state,
      startupReason: async () => "model_loading",
      async embed(texts: string[]): Promise<Float32Array[]> {
        if (state === "idle") {
          warmupAttempts += 1;
          // The first valid vector leaves the model idle to reproduce a later
          // idle query after the recursive source failure. Its next warm-up is
          // a normal attempt and makes the model ready.
          if (warmupAttempts === 2) state = "ready";
        }
        return base.embed(texts);
      },
    };
    const wired = wire(fake, embedder);

    expect(expectOk(await wired.search("alpha"))).toMatchObject({
      hits: [],
      indexing: true,
      reason: "model_loading",
    });
    await wired.settle();
    expect(warmupAttempts).toBe(1);

    // A poisoned model failure would return server_error here. The valid
    // vector cleared model failure state even though its recursive refresh
    // threw, so the next idle query starts the ordinary warm-up contract.
    expect(expectOk(await wired.search("alpha"))).toMatchObject({
      hits: [],
      indexing: true,
      reason: "model_loading",
    });
    await wired.settle();
    expect(warmupAttempts).toBe(2);
    expect(expectOk(await wired.search("alpha")).hits[0]?.path).toBe("a.md");
  });

  it("returns model_downloading immediately while lazy model startup continues", async () => {
    const fake = makeSource({ "a.md": "beta" });
    const base = makeEmbedder();
    let state: "idle" | "loading" | "ready" = "idle";
    let release!: () => void;
    const firstLoad = new Promise<void>((resolve) => {
      release = () => {
        state = "ready";
        resolve();
      };
    });
    const embedder: FakeEmbedder = {
      ...base,
      state: () => state,
      startupReason: async () => "model_downloading",
      async embed(texts: string[]): Promise<Float32Array[]> {
        if (state !== "ready") {
          state = "loading";
          await firstLoad;
        }
        return base.embed(texts);
      },
    };
    const wired = wire(fake, embedder);

    const page = expectOk(await wired.search("alpha"));
    expect(page).toMatchObject({ hits: [], indexing: true, reason: "model_downloading" });
    expect(state).toBe("loading");
    const concurrent = expectOk(await wired.search("gamma"));
    expect(concurrent.reason).toBe("model_downloading");

    release();
    await firstLoad;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await wired.settle();
    expect(state).toBe("ready");
    // One startup query + one document batch. The concurrent query is not
    // queued behind the download and the resumed query reuses its warm vector.
    expect(base.calls).toEqual([["alpha"], ["beta"]]);
  });

  it("returns model_loading while cached lazy-model startup continues", async () => {
    const fake = makeSource({ "a.md": "beta" });
    const base = makeEmbedder();
    let state: "idle" | "loading" | "ready" = "idle";
    let release!: () => void;
    const firstLoad = new Promise<void>((resolve) => {
      release = () => {
        state = "ready";
        resolve();
      };
    });
    const embedder: FakeEmbedder = {
      ...base,
      state: () => state,
      startupReason: async () => "model_loading",
      async embed(texts: string[]): Promise<Float32Array[]> {
        if (state !== "ready") {
          state = "loading";
          await firstLoad;
        }
        return base.embed(texts);
      },
    };
    const wired = wire(fake, embedder);

    expect(expectOk(await wired.search("alpha"))).toMatchObject({
      hits: [],
      indexing: true,
      reason: "model_loading",
    });
    expect(expectOk(await wired.search("gamma")).reason).toBe("model_loading");

    release();
    await firstLoad;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await wired.settle();
    expect(base.calls).toEqual([["alpha"], ["beta"]]);
  });

  it("orders documents by similarity to the query", async () => {
    const fake = makeSource({
      "match.md": "alpha alpha alpha",
      "partial.md": "alpha beta",
      "other.md": "delta epsilon",
    });
    const page = expectOk(await wire(fake).searchWarm("alpha"));
    expect(page.mode).toBe("semantic");
    expect(page.hits.map((h) => h.path)).toEqual(["match.md", "partial.md"]);
    expect(page.hits[0]?.score).toBeGreaterThan(page.hits[1]?.score as number);
    // An unrelated doc scores 0 and is dropped rather than padding the list.
    expect(page.hits.map((h) => h.path)).not.toContain("other.md");
  });

  it("returns at most one hit per document, anchored on its best chunk", async () => {
    const content = "# Intro\n\ndelta epsilon prose.\n\n## Middle\n\nalpha alpha topic.\n\n## End\n\nbeta.\n";
    const fake = makeSource({ "long.md": content });
    const page = expectOk(await wire(fake).searchWarm("alpha"));
    expect(page.hits).toHaveLength(1);
    const hit = page.hits[0];
    expect(hit?.offset).toBe(content.indexOf("## Middle"));
    expect(hit?.snippet).toContain("alpha alpha topic");
    // Offsets are content coordinates the reveal logic can use directly.
    expect(content.slice(hit?.offset as number).startsWith("## Middle")).toBe(true);
  });

  it("keeps scores inside 0..1", async () => {
    const fake = makeSource({ "a.md": "alpha", "b.md": "alpha beta" });
    const page = expectOk(await wire(fake).searchWarm("alpha"));
    for (const hit of page.hits) {
      expect(hit.score).toBeGreaterThan(0);
      expect(hit.score).toBeLessThanOrEqual(1);
    }
  });

  it("truncates at the limit and flags it", async () => {
    const docs: Record<string, string> = {};
    for (let i = 0; i < 5; i += 1) docs[`doc-${i}.md`] = "alpha";
    const fake = makeSource(docs);
    const wired = wire(fake);

    const capped = expectOk(await wired.searchWarm("alpha", 2));
    expect(capped.hits).toHaveLength(2);
    expect(capped.truncated).toBe(true);

    const full = expectOk(await wired.search("alpha", 5));
    expect(full.hits).toHaveLength(5);
    expect(full.truncated).toBe(false);
  });

  it("returns an empty page for an empty workspace", async () => {
    const page = expectOk(await wire(makeSource({})).search("alpha"));
    expect(page.hits).toEqual([]);
    expect(page.truncated).toBe(false);
  });

  it("counts docs.search exactly once for a successful semantic query", async () => {
    const fake = makeSource({ "a.md": "alpha" });
    const before = getCount("docs.search");
    await wire(fake).search("alpha");
    expect(getCount("docs.search")).toBe(before + 1);
  });

  it("does not re-embed unchanged docs across two queries", async () => {
    const fake = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const wired = wire(fake);
    // The cold query returns before its sweep does, so wait the build out
    // before counting what it embedded.
    await wired.search("alpha");
    await wired.settle();
    // The query itself, then one batch per document.
    expect(wired.embedder.calls).toHaveLength(3);

    wired.embedder.calls.length = 0;
    await wired.search("beta");
    await wired.settle();
    // Second query: the query embed and nothing else — the background refresh
    // re-reads every doc but finds nothing whose text it lacks.
    expect(wired.embedder.calls).toEqual([["beta"]]);
  });

  it("coalesces concurrent queries onto ONE sweep of a cold workspace", async () => {
    const docs: Record<string, string> = {};
    // Distinct prose per document (all matching the query) so a document's
    // batch is distinguishable from the bare query batch.
    for (let i = 0; i < 5; i += 1) docs[`doc-${i}.md`] = `alpha topic number ${i}`;
    const fake = makeSource(docs);
    const wired = wire(fake);

    const [first, second] = await Promise.all([wired.search("alpha"), wired.search("alpha")]);
    // Both callers are answered before the single shared sweep completes, so
    // everything below is about that sweep and has to wait for it.
    await wired.settle();

    // Two query embeds (one per caller, before the sweep) + ONE batch per
    // document. Uncoalesced this is 12: each sweep loads before either saves,
    // so every document is embedded once per in-flight query.
    expect(wired.embedder.calls).toHaveLength(7);
    const docBatches = wired.embedder.calls.filter((batch) => batch[0] !== "alpha");
    expect(new Set(docBatches.map((batch) => batch.join())).size).toBe(5);
    // One sweep, one persist — not one full DELETE+upsert per overlapping query.
    expect(wired.store.saves).toBe(1);
    // Each document read exactly once across both queries.
    expect(fake.reads).toHaveLength(5);

    // Both callers are answered identically — and on a COLD workspace that
    // answer is the deferred one: no ranking yet, for leader and joiner alike.
    expect(expectOk(first).hits).toEqual([]);
    expect(expectOk(second).hits).toEqual([]);
    // Once the shared sweep lands, the index it built serves everyone.
    expect(expectOk(await wired.search("alpha")).hits).toHaveLength(5);
  });

  it("does not leave a coalesced sweep behind for the next query", async () => {
    const fake = makeSource({ "a.md": "delta" });
    const wired = wire(fake);
    await Promise.all([wired.search("alpha"), wired.search("alpha")]);
    // Wait the coalesced sweep out explicitly. It used to be finished by the
    // time the next query below was issued purely by microtask luck; MT-009's
    // build gate adds an `await` before `refreshIndex` starts, so a query
    // issued in that window legitimately JOINS the leader (which is what the
    // coalescer is for) and the assertion below would then be about the wrong
    // sweep. What is under test — a spent entry is not left behind — is
    // unchanged, and asserting it after settlement is the honest way to ask.
    await wired.settle();

    // The in-flight entry clears on settlement — a later query starts a FRESH
    // sweep rather than joining a spent one. (The result it serves is the
    // stale-while-revalidate answer; freshness itself is covered below.)
    fake.docs["a.md"] = "alpha alpha";
    expectOk(await wired.search("alpha"));
    await wired.settle();
    const page = expectOk(await wired.search("alpha"));
    expect(page.hits.map((h) => h.path)).toEqual(["a.md"]);
  });

  it("clears the in-flight entry when the sweep FAILS, so the next query retries", async () => {
    const fake = makeSource({ "a.md": "alpha" });
    const wired = wire(fake);
    // Fail the sweep's document batch, not either query embed. Both callers
    // embed their query before either starts sweeping, so calls 1 and 2 are the
    // queries and call 3 is the (single, coalesced) document batch.
    let embeds = 0;
    const inner = wired.embedder.embed.bind(wired.embedder);
    wired.embedder.embed = async (texts: string[]): Promise<Float32Array[]> => {
      embeds += 1;
      if (embeds === 3) throw new Error("model crashed");
      return inner(texts);
    };

    const [a, b] = await Promise.all([wired.search("alpha"), wired.search("alpha")]);
    // NOT an error to either caller. A cold query is answered before its sweep
    // finishes, so the sweep's outcome arrives too late to be that caller's
    // result — the failure is counted
    // (`docs.search.semantic_background_refresh_failed`), not returned. A
    // genuinely dead embedder still fails loudly, because the QUERY embed comes
    // first and never reaches a sweep; this covers the narrower case of a build
    // that dies partway.
    expect(expectOk(a).hits).toEqual([]);
    expect(expectOk(b).hits).toEqual([]);
    await wired.settle();

    // The point of the test: a failed sweep must not poison the workspace. The
    // in-flight entry is cleared on settlement whether it resolved or rejected,
    // so the next query leads a FRESH sweep — which succeeds and, one settle
    // later, ranks normally.
    expect(expectOk(await wired.search("alpha")).hits).toEqual([]);
    await wired.settle();
    const page = expectOk(await wired.search("alpha"));
    expect(page.hits.map((h) => h.path)).toEqual(["a.md"]);
  });

  // A cold build is minutes of work on a real workspace, and the web abandons a
  // semantic request after 60s. Making the first query wait for it therefore
  // guaranteed the Related section would spin and vanish on exactly the
  // workspaces the feature is for — so the build was moved off the query path.
  describe("a workspace with no index yet", () => {
    it("answers immediately with no hits, flagged as indexing", async () => {
      const fake = makeSource({ "a.md": "alpha", "b.md": "alpha beta" });
      const wired = wire(fake);

      const page = expectOk(await wired.search("alpha"));

      expect(page.hits).toEqual([]);
      // The flag is the whole point: without it this is indistinguishable from
      // "nothing in this workspace is related", and the palette renders that
      // silently — which is what users report as the feature being broken.
      expect(page.indexing).toBe(true);
      expect(page.truncated).toBe(false);
    });

    it("builds the index behind that response, so the next query ranks", async () => {
      const fake = makeSource({ "match.md": "alpha alpha", "other.md": "delta" });
      const wired = wire(fake);

      expect(expectOk(await wired.search("alpha")).indexing).toBe(true);
      await wired.settle();

      const page = expectOk(await wired.search("alpha"));
      expect(page.hits.map((h) => h.path)).toEqual(["match.md"]);
      expect(page.indexing).toBeUndefined();
    });

    it("does not flag a WARM workspace that genuinely matches nothing", async () => {
      // The negative case that keeps `indexing` meaningful. A built index with
      // no match must stay silent rather than promising results that will never
      // arrive — so the flag has to track the sweep, not the empty hit list.
      const fake = makeSource({ "a.md": "delta epsilon" });
      const wired = wire(fake);
      await wired.search("alpha");
      await wired.settle();

      const page = expectOk(await wired.search("alpha"));
      expect(page.hits).toEqual([]);
      expect(page.indexing).toBeUndefined();
    });

    it("still fails closed on a pinned store instead of answering empty", async () => {
      // The cold path returns before its sweep, so it can no longer rely on the
      // sweep's own list() refusal to fail the query — the authz probe has to
      // run up front, on this path too. Without it an unauthorized caller gets
      // a cheerful empty success.
      const source: SearchSweepSource = {
        async list() {
          return { ok: false, error: { code: "forbidden" } };
        },
        async read() {
          throw new Error("unreachable");
        },
      };
      const semantic = createSemanticSearcher({ embedder: makeEmbedder(), indexStore: makeStore() });
      const result = await searchDocs(
        source,
        { query: "alpha", mode: "semantic" },
        { semantic, workspaceId: "ws-1" }
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("forbidden");
    });
  });

  it("does not coalesce across workspaces", async () => {
    const fake = makeSource({ "a.md": "alpha" });
    const semantic = createSemanticSearcher({ embedder: makeEmbedder(), indexStore: makeStore() });
    const search = async (workspaceId: string) =>
      searchDocs(fake.source, { query: "alpha", mode: "semantic" }, { semantic, workspaceId });

    const [one, two] = await Promise.all([search("ws-1"), search("ws-2")]);
    expect(expectOk(one).hits).toEqual([]);
    expect(expectOk(two).hits).toEqual([]);
    await semantic.settle();
    // Separate indexes, separate sweeps: the doc is read once for each. Had the
    // two workspaces coalesced, this would be a single read.
    expect(fake.reads).toEqual(["a.md", "a.md"]);
  });

  it("fails cleanly when the embedder is unavailable, and leaves name/text working", async () => {
    const fake = makeSource({ "a.md": "alpha widget" });
    const wired = wire(fake);
    wired.embedder.fail = new Error("no model on this host");
    const metricBefore = getCount("docs.search");

    const failed = await wired.search("alpha");
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe("feature_unavailable");
      expect(failed.error.detail).toContain("no model on this host");
    }
    // A failed semantic query is not a completed search.
    expect(getCount("docs.search")).toBe(metricBefore);

    // The other modes are untouched by the broken embedder.
    const byName = expectOk(await searchDocs(fake.source, { query: "a.md", mode: "name" }));
    expect(byName.hits.map((h) => h.path)).toEqual(["a.md"]);
    const byText = expectOk(await searchDocs(fake.source, { query: "widget", mode: "text" }));
    expect(byText.hits.map((h) => h.path)).toEqual(["a.md"]);
  });

  it("fails closed on a pinned (doc-scoped) store", async () => {
    const source: SearchSweepSource = {
      async list() {
        return { ok: false, error: { code: "forbidden" } };
      },
      async read() {
        throw new Error("unreachable");
      },
    };
    const semantic = createSemanticSearcher({ embedder: makeEmbedder(), indexStore: makeStore() });
    const result = await searchDocs(
      source,
      { query: "alpha", mode: "semantic" },
      { semantic, workspaceId: "ws-1" }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("forbidden");
  });

  it("reflects an edit once the background refresh has landed", async () => {
    // The OLD contract was "the next query sees the edit", because every query
    // waited for a full sweep. Stale-while-revalidate deliberately relaxes it:
    // a warm workspace answers from the stored index immediately and the sweep
    // runs behind the response, so the edit appears once that sweep persists —
    // one settled refresh later, not never.
    const fake = makeSource({ "a.md": "delta", "b.md": "epsilon" });
    const wired = wire(fake);
    expect(expectOk(await wired.search("alpha")).hits).toEqual([]);

    fake.docs["b.md"] = "alpha alpha";
    // The stale answer is served from the pre-edit index…
    expect(expectOk(await wired.search("alpha")).hits).toEqual([]);
    await wired.settle();
    // …and the refresh it kicked off makes the NEXT query fresh.
    const page = expectOk(await wired.search("alpha"));
    expect(page.hits.map((h) => h.path)).toEqual(["b.md"]);
  });

  it("answers from the stored index while the refresh is still embedding", async () => {
    // The reported bug: a cold or stale index build ran ON the query path, so
    // the palette waited (and the daemon starved) for the whole build. With a
    // stored index present, the query must answer immediately and the sweep
    // must run BEHIND the response.
    const fake = makeSource({ "a.md": "alpha prose", "b.md": "beta prose" });
    const wired = wire(fake);
    expectOk(await wired.search("alpha"));
    await wired.settle();

    // An edit that forces the background sweep to EMBED — and that embed hangs
    // until released, standing in for a 58-second build.
    fake.docs["b.md"] = "beta gamma prose";
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inner = wired.embedder.embed.bind(wired.embedder);
    wired.embedder.embed = async (texts: string[]): Promise<Float32Array[]> => {
      if (texts[0] !== "alpha") await gate; // only document batches block
      return inner(texts);
    };

    // Resolves while the build is still gated — this is the fix.
    const page = expectOk(await wired.search("alpha"));
    expect(page.hits.map((h) => h.path)).toEqual(["a.md"]);

    release();
    await wired.settle();
    // The background sweep landed: the edit is in the persisted index now.
    const saved = wired.store.saved?.docs["b.md"];
    expect(saved).toBeDefined();
  });

  it("counts a stale-served query", async () => {
    const fake = makeSource({ "a.md": "alpha" });
    const wired = wire(fake);
    const before = getCount("docs.search.semantic_stale_served");
    expectOk(await wired.search("alpha")); // cold — not a stale serve
    await wired.settle();
    expect(getCount("docs.search.semantic_stale_served")).toBe(before);

    expectOk(await wired.search("alpha"));
    expect(getCount("docs.search.semantic_stale_served")).toBe(before + 1);
    await wired.settle();
  });

  it("serves a stale hit with a FRESH offset and snippet, never the stored offset", async () => {
    // A marker-only edit shifts every later offset without changing the prose
    // hash — the exact case the index header warns about. The stale answer
    // re-reads the HIT documents (only those), so the offset it reveals is
    // true for the file as it stands now.
    const before = "# Head\n\nintro words.\n\n## Tail\n\nalpha prose.\n";
    const fake = makeSource({ "a.md": before });
    const wired = wire(fake);
    expectOk(await wired.search("alpha"));
    await wired.settle();

    const after = `# Head\n\nintro words. ${marker("a comment")}\n\n## Tail\n\nalpha prose.\n`;
    fake.docs["a.md"] = after;

    const page = expectOk(await wired.search("alpha"));
    const hit = page.hits[0];
    expect(hit?.offset).toBe(after.indexOf("## Tail"));
    expect(hit?.offset).not.toBe(before.indexOf("## Tail"));
    expect(hit?.snippet).toContain("alpha prose");
    await wired.settle();
  });

  it("drops a stale hit whose document was deleted", async () => {
    const fake = makeSource({ "keep.md": "alpha here", "gone.md": "alpha there" });
    const wired = wire(fake);
    expectOk(await wired.search("alpha"));
    await wired.settle();

    delete fake.docs["gone.md"];
    const page = expectOk(await wired.search("alpha"));
    expect(page.hits.map((h) => h.path)).toEqual(["keep.md"]);
    await wired.settle();
  });

  it("drops a stale hit whose matched text was edited away", async () => {
    // The stored vector says "this document talked about alpha", but the
    // fresh read shows it no longer does. Serving the hit would rank a
    // document on text it no longer contains; the refresh re-ranks it soon.
    const fake = makeSource({ "a.md": "alpha prose" });
    const wired = wire(fake);
    expectOk(await wired.search("alpha"));
    await wired.settle();

    fake.docs["a.md"] = "delta prose only now";
    const page = expectOk(await wired.search("alpha"));
    expect(page.hits).toEqual([]);
    await wired.settle();
  });

  it("bounds fresh reads by the limit hint without pre-truncating the hit list", async () => {
    const docs: Record<string, string> = {};
    for (let i = 0; i < 5; i += 1) docs[`doc-${i}.md`] = `alpha topic ${i}`;
    const fake = makeSource(docs);
    const embedder = makeEmbedder();
    const store = makeStore();
    const semantic = createSemanticSearcher({ embedder, indexStore: store });
    const query = { source: fake.source, workspaceId: "ws-1", query: "alpha" };

    expectOk(await semantic.search({ ...query, limit: 10 }));
    await semantic.settle();

    // Warm query, limit 2: ALL five hits come back (searchDocs owns the cut,
    // which is what keeps `truncated` honest) but only the top two carry the
    // read-backed snippet/offset — the tail is score-only and sorts below.
    const { hits } = expectOk(await semantic.search({ ...query, limit: 2 }));
    expect(hits).toHaveLength(5);
    expect(hits.filter((h) => h.snippet !== undefined)).toHaveLength(2);
    await semantic.settle();
  });

  it("fails closed on a pinned store even when a warm index exists", async () => {
    // The sweep's fail-closed property comes from pinned stores refusing
    // list(). The stale path never needs a full sweep to answer, so it PROBES
    // list() first — a caller its own store refuses gets the store's error,
    // never another caller's index.
    const fake = makeSource({ "a.md": "alpha" });
    const semantic = createSemanticSearcher({ embedder: makeEmbedder(), indexStore: makeStore() });
    expectOk(await semantic.search({ source: fake.source, workspaceId: "ws-1", query: "alpha", limit: 10 }));
    await semantic.settle();

    const pinned: SearchSweepSource = {
      async list() {
        return { ok: false, error: { code: "forbidden", detail: "doc-scoped grant" } };
      },
      async read() {
        throw new Error("unreachable");
      },
    };
    const result = await semantic.search({ source: pinned, workspaceId: "ws-1", query: "alpha", limit: 10 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("forbidden");
  });

  it("swallows and counts a background refresh failure without failing the stale answer", async () => {
    const fake = makeSource({ "a.md": "alpha", "b.md": "delta" });
    const wired = wire(fake);
    expectOk(await wired.search("alpha"));
    await wired.settle();

    // The edit forces the background sweep to embed, and that embed dies.
    fake.docs["b.md"] = "delta epsilon";
    const inner = wired.embedder.embed.bind(wired.embedder);
    wired.embedder.embed = async (texts: string[]): Promise<Float32Array[]> => {
      if (texts[0] !== "alpha") throw new Error("model crashed mid-build");
      return inner(texts);
    };

    const before = getCount("docs.search.semantic_background_refresh_failed");
    const page = expectOk(await wired.search("alpha"));
    expect(page.hits.map((h) => h.path)).toEqual(["a.md"]);
    await wired.settle();
    expect(getCount("docs.search.semantic_background_refresh_failed")).toBe(before + 1);

    // And the failure did not poison the workspace: with the embedder healthy
    // again, a later refresh lands the edit.
    wired.embedder.embed = inner;
    expectOk(await wired.search("alpha"));
    await wired.settle();
    expect(wired.store.saved?.docs["b.md"]).toBeDefined();
  });

  it("never embeds a marker's comment body", async () => {
    const fake = makeSource({ "a.md": `# Head\n\ndelta prose. ${marker("alpha alpha alpha")}\n` });
    const wired = wire(fake);
    // Query on a term the PROSE uses, so the query batch itself carries no "alpha".
    const page = expectOk(await wired.searchWarm("delta"));
    expect(page.hits.map((h) => h.path)).toEqual(["a.md"]);
    expect(page.hits[0]?.snippet).not.toContain("alpha");
    for (const batch of wired.embedder.calls) {
      for (const text of batch) {
        expect(text).not.toContain("alpha");
        expect(text).not.toContain("@draftmesh");
        expect(text).not.toContain("Reviewer Name");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// The deployment-wide build queue (MT-009, ADR-020 §5)
//
// A cold build peaks around 3.5 GB against 2–4 GB hosts, so two concurrent
// builds take the process down — a breach that exists single-tenant (one user,
// two cold workspaces). These cover the gate that serializes them: no overlap,
// FIFO, stale-while-revalidate untouched, and a crashed sweep that does not
// wedge the queue.
// ---------------------------------------------------------------------------

/** A store that keeps one index PER WORKSPACE, unlike the single-slot fake above. */
function makeMultiStore(): EmbeddingIndexStore & { saved: Map<string, StoredIndex> } {
  const saved = new Map<string, StoredIndex>();
  return {
    saved,
    async load(workspaceId: string): Promise<StoredIndex | null> {
      return saved.get(workspaceId) ?? null;
    },
    async save(workspaceId: string, index: StoredIndex): Promise<void> {
      saved.set(
        workspaceId,
        JSON.parse(
          JSON.stringify(index, (_k, v) => (v instanceof Float32Array ? Array.from(v) : v))
        ) as StoredIndex
      );
    },
  };
}

/**
 * An embedder that BLOCKS every document batch until its workspace is released,
 * and appends `<label>:start` / `<label>:end` to a shared log as it does.
 *
 * The log is what the ordering assertions read: a sampled "were two running at
 * once?" counter can miss an overlap between samples, while interleaved
 * start/end entries cannot lie about it. Query embeds are never gated — a
 * queued build must not stop a query from being answered, which is half of
 * what these tests are about.
 */
function gatedEmbedder(): {
  embedder: FakeEmbedder;
  events: string[];
  release(label: string): void;
  /** Make this workspace's document batch throw instead of resolving. */
  failOn(label: string): void;
} {
  const base = makeEmbedder();
  const events: string[] = [];
  const releases = new Map<string, () => void>();
  const gates = new Map<string, Promise<void>>();
  const failing = new Set<string>();

  function gate(label: string): Promise<void> {
    let existing = gates.get(label);
    if (existing === undefined) {
      existing = new Promise<void>((resolve) => releases.set(label, resolve));
      gates.set(label, existing);
    }
    return existing;
  }

  const inner = base.embed.bind(base);
  base.embed = async (texts: string[]): Promise<Float32Array[]> => {
    const label = texts.join(" ").match(/ws-\d/u)?.[0] ?? null;
    // No workspace marker in the text ⇒ this is a query embed, never gated.
    if (label === null) return inner(texts);
    events.push(`${label}:start`);
    await gate(label);
    if (failing.has(label)) {
      events.push(`${label}:threw`);
      throw new Error(`embedder died sweeping ${label}`);
    }
    events.push(`${label}:end`);
    return inner(texts);
  };

  return {
    embedder: base,
    events,
    release(label: string): void {
      gate(label);
      releases.get(label)?.();
    },
    failOn(label: string): void {
      failing.add(label);
    },
  };
}

/** Let every already-scheduled microtask/timer continuation run. */
async function drain(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe("cold index builds are serialized deployment-wide", () => {
  it("runs one sweep at a time, in arrival order, across workspaces", async () => {
    const gated = gatedEmbedder();
    const store = makeMultiStore();
    const semantic = createSemanticSearcher({ embedder: gated.embedder, indexStore: store });
    const first = makeSource({ "a.md": "alpha prose for ws-1" });
    const second = makeSource({ "b.md": "alpha prose for ws-2" });

    // Sequential awaits, NOT Promise.all: a cold query returns as soon as it
    // has LED its sweep, so awaiting each one in turn is what fixes arrival
    // order deterministically. Under Promise.all the authz probe's await makes
    // lead order a microtask-interleaving accident, and a FIFO assertion on it
    // would be a flake.
    expectOk(await semantic.search({ source: first.source, workspaceId: "ws-1", query: "alpha", limit: 10 }));
    expectOk(await semantic.search({ source: second.source, workspaceId: "ws-2", query: "alpha", limit: 10 }));
    await drain();

    // ws-1 holds the only slot; ws-2 has not embedded anything at all.
    expect(gated.events).toEqual(["ws-1:start"]);
    expect(
      [...semantic.inFlightSweeps()]
        .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))
        .map((s) => [s.workspaceId, s.state])
    ).toEqual([
      ["ws-1", "running"],
      ["ws-2", "queued"],
    ]);
    // A queued sweep has done nothing, and says so.
    expect(semantic.inFlightSweeps().find((s) => s.workspaceId === "ws-2")?.docsSwept).toBe(0);

    gated.release("ws-1");
    await drain();
    // Only now does ws-2 begin — and ws-1's end precedes its start.
    expect(gated.events).toEqual(["ws-1:start", "ws-1:end", "ws-2:start"]);
    expect(semantic.inFlightSweeps().find((s) => s.workspaceId === "ws-2")?.state).toBe("running");

    gated.release("ws-2");
    await semantic.settle();
    expect(gated.events).toEqual(["ws-1:start", "ws-1:end", "ws-2:start", "ws-2:end"]);
    expect(semantic.inFlightSweeps()).toEqual([]);
    // Both indexes actually got built — serialization delays a build, it does
    // not drop one.
    expect(store.saved.has("ws-1")).toBe(true);
    expect(store.saved.has("ws-2")).toBe(true);
  });

  it("still answers from the existing index while a workspace's refresh is queued", async () => {
    const gated = gatedEmbedder();
    const store = makeMultiStore();
    const semantic = createSemanticSearcher({ embedder: gated.embedder, indexStore: store });
    const first = makeSource({ "a.md": "alpha prose for ws-1" });
    const second = makeSource({ "b.md": "alpha prose for ws-2" });

    // Build ws-2's index first, so it has something stale to serve.
    expectOk(await semantic.search({ source: second.source, workspaceId: "ws-2", query: "alpha", limit: 10 }));
    gated.release("ws-2");
    await semantic.settle();

    // Now block the slot with a cold ws-1 build.
    expectOk(await semantic.search({ source: first.source, workspaceId: "ws-1", query: "alpha", limit: 10 }));
    await drain();
    expect(semantic.inFlightSweeps().find((s) => s.workspaceId === "ws-1")?.state).toBe("running");

    // The point: ws-2's query is answered from its stored index RIGHT NOW,
    // even though its own refresh sweep cannot start until ws-1 finishes.
    const page = expectOk(
      await semantic.search({ source: second.source, workspaceId: "ws-2", query: "alpha", limit: 10 })
    );
    expect(page.hits.map((h) => h.path)).toEqual(["b.md"]);
    expect(page.indexing).toBeUndefined();
    await drain();
    expect(semantic.inFlightSweeps().find((s) => s.workspaceId === "ws-2")?.state).toBe("queued");

    gated.release("ws-1");
    gated.release("ws-2");
    await semantic.settle();
  });

  it("releases the slot when a sweep FAILS, so the queue never wedges", async () => {
    // A dead embedder is a HANDLED failure: refreshIndex catches it and
    // returns `unavailable`, so this sweep resolves with `{ok:false}` rather
    // than rejecting. The next case covers the harder, unhandled shape.
    const gated = gatedEmbedder();
    gated.failOn("ws-1");
    const store = makeMultiStore();
    const semantic = createSemanticSearcher({ embedder: gated.embedder, indexStore: store });
    const first = makeSource({ "a.md": "alpha prose for ws-1" });
    const second = makeSource({ "b.md": "alpha prose for ws-2" });

    expectOk(await semantic.search({ source: first.source, workspaceId: "ws-1", query: "alpha", limit: 10 }));
    expectOk(await semantic.search({ source: second.source, workspaceId: "ws-2", query: "alpha", limit: 10 }));
    await drain();

    gated.release("ws-1");
    gated.release("ws-2");
    await semantic.settle();

    // ws-1 died where ws-2 would otherwise have waited forever.
    expect(gated.events).toEqual(["ws-1:start", "ws-1:threw", "ws-2:start", "ws-2:end"]);
    expect(store.saved.has("ws-1")).toBe(false);
    expect(store.saved.has("ws-2")).toBe(true);
    expect(semantic.inFlightSweeps()).toEqual([]);
  });

  it("releases the slot when a sweep THROWS, so the queue never wedges", async () => {
    // The case the `finally` around `releaseSlot()` exists for. `refreshIndex`
    // awaits `source.read` with NO try/catch, so a rejecting read is a sweep
    // that escapes as an unhandled throw rather than returning `{ok:false}` —
    // the only shape that can leak the slot. Move `releaseSlot()` onto the
    // success path and this test times out: ws-2 is handed a slot that ws-1
    // never gave back, so its sweep never starts and `settle()` never
    // resolves.
    const gated = gatedEmbedder();
    const store = makeMultiStore();
    const semantic = createSemanticSearcher({ embedder: gated.embedder, indexStore: store });
    const first = makeSource({ "a.md": "alpha prose for ws-1" });
    const second = makeSource({ "b.md": "alpha prose for ws-2" });

    // ws-1's read blocks (holding the build slot, exactly as a real sweep
    // would) and then rejects. Its `list` is reused verbatim so the authz
    // probe in `search` still answers.
    let releaseRead = (): void => {};
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const dyingSource: SearchSweepSource = {
      list: first.source.list.bind(first.source),
      async read(): Promise<DocResult<ReadResult>> {
        gated.events.push("ws-1:read");
        await readGate;
        gated.events.push("ws-1:threw");
        throw new Error("source died reading ws-1");
      },
    };

    expectOk(await semantic.search({ source: dyingSource, workspaceId: "ws-1", query: "alpha", limit: 10 }));
    expectOk(await semantic.search({ source: second.source, workspaceId: "ws-2", query: "alpha", limit: 10 }));
    await drain();

    // ws-1 owns the slot and ws-2 is behind it — so the release below is the
    // only thing that can let ws-2 run.
    expect(gated.events).toEqual(["ws-1:read"]);
    expect(semantic.inFlightSweeps().find((s) => s.workspaceId === "ws-1")?.state).toBe("running");
    expect(semantic.inFlightSweeps().find((s) => s.workspaceId === "ws-2")?.state).toBe("queued");

    releaseRead();
    gated.release("ws-2");
    await semantic.settle();

    // ws-1 crashed where ws-2 would otherwise have waited forever.
    expect(gated.events).toEqual(["ws-1:read", "ws-1:threw", "ws-2:start", "ws-2:end"]);
    expect(store.saved.has("ws-1")).toBe(false);
    expect(store.saved.has("ws-2")).toBe(true);
    expect(semantic.inFlightSweeps()).toEqual([]);
  });

  it("honours a raised maxConcurrentSweeps", async () => {
    const gated = gatedEmbedder();
    const store = makeMultiStore();
    const semantic = createSemanticSearcher({
      embedder: gated.embedder,
      indexStore: store,
      maxConcurrentSweeps: 2,
    });
    const first = makeSource({ "a.md": "alpha prose for ws-1" });
    const second = makeSource({ "b.md": "alpha prose for ws-2" });

    expectOk(await semantic.search({ source: first.source, workspaceId: "ws-1", query: "alpha", limit: 10 }));
    expectOk(await semantic.search({ source: second.source, workspaceId: "ws-2", query: "alpha", limit: 10 }));
    await drain();

    // Both are executing before either finishes — the option is real, and the
    // default's serialization is therefore a choice this gate is making rather
    // than an accident of the fake's timing.
    expect(gated.events).toEqual(["ws-1:start", "ws-2:start"]);
    expect(semantic.inFlightSweeps().every((s) => s.state === "running")).toBe(true);

    gated.release("ws-1");
    gated.release("ws-2");
    await semantic.settle();
  });

  it("clamps a nonsensical concurrency up to 1 instead of wedging", async () => {
    const gated = gatedEmbedder();
    const semantic = createSemanticSearcher({
      embedder: gated.embedder,
      indexStore: makeMultiStore(),
      maxConcurrentSweeps: 0,
    });
    const first = makeSource({ "a.md": "alpha prose for ws-1" });

    expectOk(await semantic.search({ source: first.source, workspaceId: "ws-1", query: "alpha", limit: 10 }));
    await drain();
    expect(gated.events).toEqual(["ws-1:start"]);

    gated.release("ws-1");
    await semantic.settle();
  });
});

// ---------------------------------------------------------------------------
// The sweep's wall-clock budget — the circuit breaker (#85)
// ---------------------------------------------------------------------------

describe("refreshIndex budget", () => {
  /**
   * `maxDurationMs: 0` trips the check on the very first document, which is the
   * cleanest way to state "the budget is enforced before the work" without
   * making the test wait for a real clock.
   */
  it("stops before the first document when the budget is already spent", async () => {
    const source = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const embedder = makeEmbedder();
    const store = makeStore();

    const value = expectOk(
      await refreshIndex(source.source, store, embedder, "ws", { maxDurationMs: 0 })
    );

    expect(source.reads).toEqual([]);
    expect(embedder.calls).toEqual([]);
    expect(value.index.docs).toEqual({});
  });

  it("keeps what it swept and prunes nothing, so the next sweep resumes", async () => {
    const source = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const embedder = makeEmbedder();
    const store = makeStore();

    // A complete sweep first, so there is a prior index to preserve.
    expectOk(await refreshIndex(source.source, store, embedder, "ws"));
    expect(Object.keys(store.saved?.docs ?? {}).sort()).toEqual(["a.md", "b.md"]);

    // Now both documents change AND the budget expires immediately. The
    // partial result must still carry both prior entries — an unswept path is
    // "not reached", never "deleted".
    source.docs["a.md"] = "gamma";
    source.docs["b.md"] = "delta";
    const value = expectOk(
      await refreshIndex(source.source, store, embedder, "ws", { maxDurationMs: 0 })
    );

    expect(Object.keys(value.index.docs).sort()).toEqual(["a.md", "b.md"]);
    expect(getCount("docs.search.semantic_sweep_budget_exhausted")).toBeGreaterThan(0);
  });

  /**
   * Issue #228 asks the indexing pass to "resume from where it stopped on the
   * next tick rather than dropping the rest". The two cases above pin the
   * halves separately (the budget stops the work; a partial sweep prunes
   * nothing); this pins the PROGRESS property they imply and neither states —
   * that repeated budgeted sweeps converge on a complete index instead of
   * re-doing the same prefix forever.
   */
  it("converges across budgeted sweeps rather than restarting", async () => {
    const docs: Record<string, string> = {};
    for (let i = 0; i < 8; i += 1) docs[`d${i}.md`] = `alpha beta ${i}`;
    const source = makeSource(docs);
    const embedder = makeEmbedder();
    const store = makeStore();

    // A budget so small that each sweep reaches only part of the workspace.
    // Cheap embeddings make "part" a couple of documents; what matters is
    // that the count only ever goes UP.
    let previous = 0;
    for (let tick = 0; tick < 12; tick += 1) {
      const value = expectOk(
        await refreshIndex(source.source, store, embedder, "ws", { maxDurationMs: 1 })
      );
      const indexed = Object.keys(value.index.docs).length;
      expect(indexed).toBeGreaterThanOrEqual(previous);
      previous = indexed;
      if (indexed === 8) break;
    }

    expect(previous).toBe(8);
  });

  it("a complete sweep still prunes a deleted document", async () => {
    const source = makeSource({ "a.md": "alpha", "b.md": "beta" });
    const embedder = makeEmbedder();
    const store = makeStore();

    expectOk(await refreshIndex(source.source, store, embedder, "ws"));
    delete source.docs["b.md"];
    const value = expectOk(await refreshIndex(source.source, store, embedder, "ws"));

    expect(Object.keys(value.index.docs)).toEqual(["a.md"]);
  });
});

// ---------------------------------------------------------------------------
// Issue #505 — the index store's cost per query
//
// A warm query used to load the whole index twice (once for the stale answer,
// once inside the sweep behind it), every checkpoint of a cold build re-wrote
// the whole index so far, and every query swept the workspace even when
// nothing in it had moved. These pin the three engine-side halves of the fix;
// the Postgres half is test/server/search-001-pg-index-store.integration.test.ts.
// ---------------------------------------------------------------------------

/** A single-slot store that also implements the incremental write, recording every call. */
interface IncrementalStore extends FakeStore {
  loads: number;
  writes: ({ kind: "save" } | { kind: "changes"; upserted: string[]; removed: string[]; complete: boolean })[];
}

function makeIncrementalStore(): IncrementalStore {
  const persist = (index: StoredIndex): void => {
    // The same JSON round-trip as `makeStore`.
    store.saved = JSON.parse(
      JSON.stringify(index, (_k, v) => (v instanceof Float32Array ? Array.from(v) : v))
    ) as StoredIndex;
    store.history.push(store.saved);
  };
  const store: IncrementalStore = {
    saved: null,
    history: [],
    saves: 0,
    loadThrows: false,
    saveThrows: false,
    loads: 0,
    writes: [],
    async load(): Promise<StoredIndex | null> {
      store.loads += 1;
      if (store.loadThrows) throw new Error("index unreadable");
      return store.saved;
    },
    async save(_workspaceId: string, index: StoredIndex): Promise<void> {
      store.saves += 1;
      store.writes.push({ kind: "save" });
      if (store.saveThrows) throw new Error("disk full");
      persist(index);
    },
    async saveChanges(_workspaceId, index, changes): Promise<void> {
      store.saves += 1;
      store.writes.push({
        kind: "changes",
        upserted: [...changes.upserted].sort(),
        removed: [...changes.removed].sort(),
        complete: changes.complete,
      });
      if (store.saveThrows) throw new Error("disk full");
      // Same observable effect as a full save — the fake holds one blob.
      persist(index);
    },
  };
  return store;
}

describe("issue #505: incremental index writes", () => {
  it("writes each checkpoint as ONLY the docs embedded since the previous write", async () => {
    const { source } = makeSource({
      "a.md": "alpha one",
      "b.md": "beta two",
      "c.md": "gamma three",
      "d.md": "delta four",
      "e.md": "epsilon five",
      "f.md": "alpha six",
    });
    const store = makeIncrementalStore();

    expectOk(await refreshIndex(source, store, makeEmbedder(), "ws-1", { checkpointEveryDocs: 2 }));

    expect(store.writes).toEqual([
      // A cold index: the store's contents are unknown, so the first write is
      // the full save that establishes them.
      { kind: "save" },
      // Every later checkpoint names only its own two documents — not the
      // four, then six, written so far.
      { kind: "changes", upserted: ["c.md", "d.md"], removed: [], complete: false },
      { kind: "changes", upserted: ["e.md", "f.md"], removed: [], complete: false },
      // The last checkpoint already holds everything: no final write at all.
    ]);
    expect(Object.keys(store.saved?.docs ?? {}).sort()).toEqual([
      "a.md",
      "b.md",
      "c.md",
      "d.md",
      "e.md",
      "f.md",
    ]);
  });

  it("names a deleted doc as removed on the COMPLETE write, and an edited one as upserted", async () => {
    const fake = makeSource({ "a.md": "alpha one", "b.md": "beta two", "gone.md": "gamma three" });
    const store = makeIncrementalStore();
    expectOk(await refreshIndex(fake.source, store, makeEmbedder(), "ws-1"));
    store.writes.length = 0;

    delete fake.docs["gone.md"];
    fake.docs["a.md"] = "alpha one edited";
    expectOk(await refreshIndex(fake.source, store, makeEmbedder(), "ws-1"));

    expect(store.writes).toEqual([
      { kind: "changes", upserted: ["a.md"], removed: ["gone.md"], complete: true },
    ]);
  });

  it("does not claim completeness for a budget-exhausted sweep, and removes nothing", async () => {
    const fake = makeSource({ "a.md": "alpha one", "b.md": "beta two" });
    const store = makeIncrementalStore();
    expectOk(await refreshIndex(fake.source, store, makeEmbedder(), "ws-1"));
    store.writes.length = 0;

    fake.docs["c.md"] = "gamma three";
    const value = expectOk(
      await refreshIndex(fake.source, store, makeEmbedder(), "ws-1", { maxDurationMs: 0 })
    );
    expect(value.settled).toBe(false);
    // Nothing was reached, so nothing changed — and nothing may be pruned.
    expect(store.writes).toEqual([]);
    expect(Object.keys(store.saved?.docs ?? {}).sort()).toEqual(["a.md", "b.md"]);
  });

  it("falls back to a full save after a failed write, because the store's contents are then unknown", async () => {
    const { source } = makeSource({ "a.md": "alpha one", "b.md": "beta two", "c.md": "gamma three" });
    const store = makeIncrementalStore();
    const inner = store.saveChanges?.bind(store);
    let failNext = true;
    store.saveChanges = async (workspaceId, index, changes) => {
      if (failNext) {
        failNext = false;
        store.writes.push({ kind: "changes", upserted: ["<failed>"], removed: [], complete: false });
        throw new Error("connection reset");
      }
      return inner?.(workspaceId, index, changes);
    };

    const value = expectOk(
      await refreshIndex(source, store, makeEmbedder(), "ws-1", { checkpointEveryDocs: 1 })
    );
    expect(store.writes.map((w) => w.kind)).toEqual(["save", "changes", "save"]);
    expect(value.settled).toBe(true);
    expect(Object.keys(store.saved?.docs ?? {}).sort()).toEqual(["a.md", "b.md", "c.md"]);
  });

  it("reports an unsettled sweep when its final write fails", async () => {
    const { source } = makeSource({ "a.md": "alpha one" });
    const store = makeIncrementalStore();
    store.saveThrows = true;
    const value = expectOk(await refreshIndex(source, store, makeEmbedder(), "ws-1"));
    expect(value.settled).toBe(false);
  });

  it("uses a preloaded index instead of loading again", async () => {
    const { source } = makeSource({ "a.md": "alpha one" });
    const store = makeIncrementalStore();
    expectOk(await refreshIndex(source, store, makeEmbedder(), "ws-1"));
    const loadsBefore = store.loads;
    const preloaded = await store.load("ws-1");

    const embedder = makeEmbedder();
    const value = expectOk(
      await refreshIndex(source, store, embedder, "ws-1", { preloaded: { index: preloaded } })
    );
    expect(store.loads).toBe(loadsBefore + 1); // the test's own load, nothing more
    expect(embedder.calls).toEqual([]); // and the preloaded vectors were reused
    expect(value.embeddedDocs).toBe(0);
  });
});

describe("issue #505: one index load per warm query", () => {
  it("hands the query's own load to the sweep behind it", async () => {
    const fake = makeSource({ "a.md": "alpha one", "b.md": "beta two" });
    const store = makeIncrementalStore();
    const semantic = createSemanticSearcher({ embedder: makeEmbedder(), indexStore: store });
    const query = () =>
      searchDocs(fake.source, { query: "alpha", mode: "semantic" }, { semantic, workspaceId: "ws-1" });

    await query();
    await semantic.settle();
    const before = store.loads;

    expect(expectOk(await query()).hits.map((h) => h.path)).toEqual(["a.md"]);
    await semantic.settle();
    // One load answers the query AND seeds the revalidating sweep. It was two.
    expect(store.loads - before).toBe(1);
  });

  it("does not hand on a load taken while another sweep of the workspace was finishing", async () => {
    const fake = makeSource({ "a.md": "alpha one" });
    const store = makeIncrementalStore();
    const semantic = createSemanticSearcher({ embedder: makeEmbedder(), indexStore: store });
    const query = () =>
      searchDocs(fake.source, { query: "alpha", mode: "semantic" }, { semantic, workspaceId: "ws-1" });
    await query();
    await semantic.settle();

    // Query A's load returns the index as it stood; while that load is still
    // resolving, a sweep of the same workspace (led by query B) runs to the
    // end and writes an edit. A must then let its own sweep load afresh.
    fake.docs["a.md"] = "alpha one edited";
    const realLoad = store.load.bind(store);
    let releaseA!: () => void;
    const aLoaded = new Promise<void>((resolve) => (releaseA = resolve));
    let intercept = true;
    store.load = async (workspaceId: string) => {
      const index = await realLoad(workspaceId);
      if (intercept) {
        intercept = false;
        await aLoaded;
      }
      return index;
    };
    const a = query();
    await drain();
    expectOk(await query()); // B: leads and finishes the sweep that writes the edit
    await semantic.settle();
    const writesBefore = store.writes.length;
    releaseA();
    expectOk(await a);
    await semantic.settle();

    // A's sweep started from the FRESH index: the edit B wrote is not re-embedded
    // and re-written as though it were new.
    expect(store.writes.length).toBe(writesBefore);
  });
});

describe("issue #505: skipping the sweep when the workspace head has not moved", () => {
  function wireWithHead(docs: Record<string, string>) {
    const fake = makeSource(docs);
    const store = makeIncrementalStore();
    const embedder = makeEmbedder();
    const state = { head: "head-1" as string | null, headReads: 0 };
    const semantic = createSemanticSearcher({
      embedder,
      indexStore: store,
      workspaceHead: async () => {
        state.headReads += 1;
        return state.head;
      },
    });
    return {
      fake,
      store,
      embedder,
      state,
      semantic,
      query: (q: string) =>
        searchDocs(fake.source, { query: q, mode: "semantic" }, { semantic, workspaceId: "ws-1" }),
    };
  }

  it("answers from the stored index and starts no sweep while the head is unchanged", async () => {
    const w = wireWithHead({ "a.md": "alpha one", "b.md": "beta two" });
    await w.query("gamma");
    await w.semantic.settle(); // the cold build, recorded against head-1
    w.fake.reads.length = 0;
    const skippedBefore = getCount("docs.search.semantic_sweep_skipped_unchanged");

    // "gamma" matches nothing, so the stale path reads no document either:
    // every read below would be the sweep's.
    expect(expectOk(await w.query("gamma")).hits).toEqual([]);
    expect(w.semantic.inFlightSweeps()).toEqual([]);
    await w.semantic.settle();
    expect(w.fake.reads).toEqual([]);
    expect(getCount("docs.search.semantic_sweep_skipped_unchanged")).toBe(skippedBefore + 1);
    // And a warm hit is still ranked from the stored index.
    expect(expectOk(await w.query("alpha")).hits.map((h) => h.path)).toEqual(["a.md"]);
  });

  it("sweeps again once the head moves, and picks up the edit", async () => {
    const w = wireWithHead({ "a.md": "alpha one", "b.md": "beta two" });
    await w.query("gamma");
    await w.semantic.settle();

    w.fake.docs["b.md"] = "gamma two";
    w.state.head = "head-2";
    w.fake.reads.length = 0;
    await w.query("gamma");
    await w.semantic.settle();
    expect(w.fake.reads.sort()).toEqual(["a.md", "b.md"]);
    expect(expectOk(await w.query("gamma")).hits.map((h) => h.path)).toEqual(["b.md"]);
  });

  it("never skips when the head cannot be read", async () => {
    const w = wireWithHead({ "a.md": "alpha one" });
    w.state.head = null;
    await w.query("gamma");
    await w.semantic.settle();
    w.fake.reads.length = 0;
    await w.query("gamma");
    await w.semantic.settle();
    expect(w.fake.reads).toEqual(["a.md"]);
  });

  it("does not record a sweep that failed to persist its index", async () => {
    const w = wireWithHead({ "a.md": "alpha one" });
    await w.query("gamma");
    await w.semantic.settle();
    // An edit whose write fails: the store no longer matches what the sweep
    // saw, so the next query must not trust the head.
    w.fake.docs["a.md"] = "alpha one edited";
    w.state.head = "head-2";
    w.store.saveThrows = true;
    await w.query("gamma");
    await w.semantic.settle();
    w.store.saveThrows = false;
    w.fake.reads.length = 0;
    await w.query("gamma");
    await w.semantic.settle();
    expect(w.fake.reads).toEqual(["a.md"]);
  });
});
