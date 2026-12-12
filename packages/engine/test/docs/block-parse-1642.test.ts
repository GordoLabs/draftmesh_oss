/**
 * #1642 / #952: the anchored-block parse (`blockTable`, a whole-document
 * mdast parse) is synchronous on the event loop and cold in every fresh
 * process. These pin WHEN it runs — counted, never timed:
 *
 *   - a read parses only when an open, unorphaned comment or question carries
 *     a stamped `blockHash`, and then once for any number of them;
 *   - the semantic sweep, which never surfaces `contextChanged`, does not parse
 *     when the host vouches a document's `contentHash`;
 *   - the marker sweep lets the loop run between documents, so a cold sweep's
 *     stall is one document's parse, not the workspace's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import { anchoredBlockHash, anchoredBlockParses, MAX_MEASURED_CHARS, resetAnchoredBlockCache } from "../../src/docs/anchored-block.js";
import { buildReadResult } from "../../src/docs/read-result.js";
import { textContentHash } from "../../src/docs/content-hash.js";
import { sweepMarkers, type MarkerSweepSource } from "../../src/docs/marker-query.js";
import { refreshIndex, type Embedder, type EmbeddingIndexStore, type StoredIndex } from "../../src/docs/semantic-index.js";
import { resetDerivedDocCache, type SweepDoc } from "../../src/docs/sweep-reads.js";
import type { DocPrincipal, DocResult, ReadResult } from "../../src/docs/doc-store.js";

const RAJ: DocPrincipal = { principalId: "p-raj", displayName: "Raj", email: "raj@acme.example", principalKind: "user" };

/** A realistic document: headings, prose, lists, a table and fenced code per section. */
function bigDoc(sections: number): string {
  const out: string[] = ["---", "title: Big", "---", ""];
  for (let i = 0; i < sections; i += 1) {
    out.push(
      `## ${i}. Section ${i}`,
      "",
      `Clause ${i} applies here. The parties agree that *notice* is due within ${i} days, see [terms](#t${i}).`,
      "",
      `- item ${i}a`,
      `- item ${i}b with \`code\``,
      "",
      "| Part | Rating |",
      "| --- | --- |",
      `| Lid ${i} | IP67 |`,
      "",
      "```",
      `# not a heading ${i}`,
      "```",
      ""
    );
  }
  return out.join("\n");
}

function envelope(id: string, anchor: string, status: "open" | "resolved", blockHash: string | null, type = "comment"): string {
  const payload = type === "question" ? { prompt: "?" } : { text: "note" };
  return `<!-- @draftmesh${JSON.stringify({
    type,
    id,
    author: "Elena",
    anchor,
    status,
    payload: blockHash === null ? payload : { ...payload, blockHash },
  })} -->`;
}

/** `base` with an own-line marker after the paragraph holding each anchor. */
function withMarkers(base: string, markers: Array<{ anchor: string; status?: "open" | "resolved"; stamp?: boolean; type?: string }>): string {
  let doc = base;
  markers.forEach((m, n) => {
    const hash = m.stamp === false ? null : anchoredBlockHash(base, { anchor: m.anchor, spliceByteOffset: base.indexOf(m.anchor) + m.anchor.length });
    const lineEnd = doc.indexOf("\n", doc.indexOf(m.anchor));
    doc = `${doc.slice(0, lineEnd + 1)}${envelope(`m-${n}`, m.anchor, m.status ?? "open", hash, m.type)}\n${doc.slice(lineEnd + 1)}`;
  });
  return doc;
}

/** Block parses `fn` ran, against a cold cache. */
function parsesDuring(fn: () => void): number {
  resetAnchoredBlockCache();
  const before = anchoredBlockParses();
  fn();
  return anchoredBlockParses() - before;
}

const BASE = bigDoc(120);

beforeEach(() => {
  resetAnchoredBlockCache();
  resetDerivedDocCache();
});

describe("a read parses only for a stamped open thread (#1642)", () => {
  it("a large document with no markers, unstamped markers, or only closed or orphaned stamped ones parses nothing", () => {
    expect(BASE.length).toBeGreaterThan(20_000);
    expect(parsesDuring(() => buildReadResult("big.md", BASE, "v1"))).toBe(0);

    const unstamped = withMarkers(BASE, [{ anchor: "Clause 3 applies here.", stamp: false }]);
    expect(parsesDuring(() => buildReadResult("big.md", unstamped, "v1"))).toBe(0);

    const resolved = withMarkers(BASE, [{ anchor: "Clause 3 applies here.", status: "resolved" }]);
    expect(parsesDuring(() => buildReadResult("big.md", resolved, "v1"))).toBe(0);

    const stamped = withMarkers(BASE, [{ anchor: "Clause 3 applies here." }]);
    const orphaned = stamped.replace("Clause 3 applies here.", "Clause 3 was rewritten.");
    const read = buildReadResult("big.md", orphaned, "v1");
    expect(read.encoding === "text" && read.markers[0]?.orphaned).toBe(true);
    expect(parsesDuring(() => buildReadResult("big.md", orphaned, "v1"))).toBe(0);

    // A suggestion is never measured; an HTML page never carries a stamp.
    const suggestion = withMarkers(BASE, [{ anchor: "Clause 4 applies here.", type: "suggestion" }]);
    expect(parsesDuring(() => buildReadResult("big.md", suggestion, "v1"))).toBe(0);
    expect(parsesDuring(() => buildReadResult("big.html", stamped, "v1"))).toBe(0);
  });

  it("any number of stamped open threads cost one parse, and a marker-only change reuses it", () => {
    const anchors = Array.from({ length: 40 }, (_, i) => ({ anchor: `Clause ${i * 3} applies here.` }));
    const doc = withMarkers(BASE, anchors);
    expect(parsesDuring(() => buildReadResult("big.md", doc, "v1"))).toBe(1);
    const before = anchoredBlockParses();
    // Warm: the same prose (here with one thread resolved) parses nothing.
    buildReadResult("big.md", doc, "v2");
    buildReadResult("big.md", doc.replace('"status":"open"', '"status":"resolved"'), "v3");
    expect(anchoredBlockParses() - before).toBe(0);
  });

  it("a stamped thread in a document over the measured size parses nothing and shows no state", () => {
    const filler = "Filler line of prose for size.\n\n".repeat(Math.ceil(MAX_MEASURED_CHARS / 30));
    // Stamped while the document was small; it has since grown past the cap.
    const doc = `${withMarkers(BASE, [{ anchor: "Clause 3 applies here." }])}\n${filler}`;
    expect(doc).toContain('"blockHash":"sha256:');
    let read: ReadResult | undefined;
    expect(parsesDuring(() => (read = buildReadResult("big.md", doc, "v1")))).toBe(0);
    expect(read?.encoding === "text" && read.markers[0]?.contextChanged).toBeUndefined();
  });
});

/** A pinned sweep source over `docs`, as the cloud host offers it. */
function pinnedSource(docs: Record<string, string>, opts: { vouchHash: boolean; loads?: string[] }): MarkerSweepSource {
  const read = async (path: string): Promise<DocResult<ReadResult>> => {
    const text = docs[path];
    return text === undefined ? { ok: false, error: { code: "not_found" } } : { ok: true, value: buildReadResult(path, text, "v1") };
  };
  const list = async (): Promise<DocResult<DocListPage>> => ({
    ok: true,
    value: { docs: Object.keys(docs).map((path) => ({ path })), nextCursor: null },
  });
  return {
    list,
    read,
    sweepReads: {
      readsAs: read,
      open: async () => ({
        scope: "test:ws",
        async load(path: string): Promise<DocResult<SweepDoc>> {
          opts.loads?.push(`load:${path}`);
          const text = docs[path];
          if (text === undefined) return { ok: false, error: { code: "not_found" } };
          const doc: SweepDoc = { key: `t:${path}:${text.length}`, text, read: () => buildReadResult(path, text, "v1") };
          if (opts.vouchHash) doc.contentHash = () => textContentHash(path, text);
          return { ok: true, value: doc };
        },
      }),
    },
  };
}

function memoryIndexStore(): EmbeddingIndexStore & { saved: StoredIndex | null } {
  const store = {
    saved: null as StoredIndex | null,
    async load() {
      return store.saved;
    },
    async save(_ws: string, index: StoredIndex) {
      store.saved = index;
    },
  };
  return store;
}

const EMBEDDER: Embedder = {
  modelId: "toy",
  async embed(texts: string[]) {
    return texts.map(() => Float32Array.from([1, 0]));
  },
};

describe("the semantic sweep skips the block parse it never shows (#1642)", () => {
  const docs = {
    "a.md": withMarkers(BASE, [{ anchor: "Clause 1 applies here." }]),
    "b.md": withMarkers(bigDoc(30), [{ anchor: "Clause 2 applies here." }]),
  };

  it("indexes by the host-vouched hash without parsing, and the hash is the read's own", async () => {
    const store = memoryIndexStore();
    const before = anchoredBlockParses();
    const refreshed = await refreshIndex(pinnedSource(docs, { vouchHash: true }), store, EMBEDDER, "ws");
    expect(refreshed.ok).toBe(true);
    expect(anchoredBlockParses() - before).toBe(0);
    for (const [path, text] of Object.entries(docs)) {
      expect(store.saved?.docs[path]?.contentHash).toBe(buildReadResult(path, text, "v1").contentHash);
    }
  });

  it("without the vouched hash it still reads in full, as before (the counter sees the parse)", async () => {
    const before = anchoredBlockParses();
    expect((await refreshIndex(pinnedSource(docs, { vouchHash: false }), memoryIndexStore(), EMBEDDER, "ws")).ok).toBe(true);
    expect(anchoredBlockParses() - before).toBe(2);
  });
});

describe("the marker sweep yields the loop between documents (#1642)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lets a pending immediate run between two documents' derivations", async () => {
    // Every clock read is past the yield budget, so every document yields.
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 100));
    const log: string[] = [];
    const docs = Object.fromEntries(
      [0, 1, 2, 3].map((n) => [`d${n}.md`, withMarkers(bigDoc(4), [{ anchor: `Clause ${n} applies here.` }])])
    );
    let done = false;
    const tick = (): void => {
      if (done) return;
      log.push("tick");
      setImmediate(tick);
    };
    setImmediate(tick);
    const result = await sweepMarkers(pinnedSource(docs, { vouchHash: true, loads: log }), {}, RAJ);
    done = true;
    expect(result.ok && result.value.items).toHaveLength(4);
    const loads = log.flatMap((entry, i) => (entry.startsWith("load:") ? [i] : []));
    expect(loads).toHaveLength(4);
    for (let n = 1; n < loads.length; n += 1) {
      expect(log.slice(loads[n - 1]! + 1, loads[n]!), `between load ${n - 1} and ${n}`).toContain("tick");
    }
  });
});
