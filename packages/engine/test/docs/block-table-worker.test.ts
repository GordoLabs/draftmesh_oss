/**
 * #1642 unit 2: the anchored-block parse runs on a worker thread
 * (block-table-pool.ts), warmed by the async read and write paths before the
 * synchronous `buildReadResult` / `computeAddMarker` runs.
 *
 *   - The worker's table is the synchronous table, for every document shape
 *     (a seeded fuzz: lists, nested quotes, tables, fences hiding headings,
 *     front matter, HTML blocks, setext headings, CRLF, BOM, surrogate pairs),
 *     so a stored `blockHash` cannot depend on which thread parsed.
 *   - A warmed cold read performs ZERO main-thread parses, and the loop keeps
 *     turning while the worker parses (a tick counter, never wall-clock).
 *   - Single-flight, a bounded queue, a crash, a worker that cannot start and
 *     a shutdown each fall back to the synchronous parse; none fails a read.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { getCount } from "@draftmesh/platform/obs/metrics";
import {
  anchoredBlockHash,
  anchoredBlockParses,
  blockTable,
  resetAnchoredBlockCache,
  warmAnchoredBlocks,
} from "../../src/docs/anchored-block.js";
import {
  BLOCK_TABLE_WORKER_OLD_GENERATION_MB,
  MAX_OFF_THREAD_CHARS,
  MAX_WORKER_PARSE_MB,
  estimateParseHeapMb,
  blockTableWorkerForTest,
  blockTableWorkerStats,
  configureBlockTableWorker,
  parseBlockTableOffThread,
  parseRenderedOutlineOffThread,
  setBlockTableWorkerEnabled,
  stopBlockTableWorker,
} from "../../src/docs/block-table-pool.js";
import { listMarkerPlacement } from "../../src/docs/list-marker-placement.js";
import { decodeRenderedOutline } from "../../src/docs/block-table-parse.mjs";
import {
  OUTLINE_CACHE_BUDGET_BYTES,
  flatOutlineBytes,
  placementOutlineStats,
  resetPlacementOutlines,
  warmPlacementOutline,
} from "../../src/docs/placement-outline.js";
import { buildReadResult } from "../../src/docs/read-result.js";
import { renderedMarkdownPrefix } from "../../src/docs/strip-markers.js";
import { computeAddMarker, listPlacementQuery } from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";

// The worker path is off by default (DRAFTMESH_BLOCK_TABLE_WORKER); these
// tests are of the path itself. block-table-worker-off.test.ts holds the off side.
beforeAll(() => {
  setBlockTableWorkerEnabled(true);
});

afterEach(async () => {
  configureBlockTableWorker({
    url: undefined,
    maxQueued: undefined,
    timeoutBaseMs: undefined,
    timeoutPerKibMs: undefined,
    idleMs: undefined,
    recycleHeapMb: undefined,
    maxParseMb: undefined,
    initialMsPerMb: undefined,
    maxWorkerHeapMb: undefined,
    heapPollMs: undefined,
    startBackoffMs: undefined,
    maxChars: undefined,
  });
  await stopBlockTableWorker();
  resetAnchoredBlockCache();
  resetPlacementOutlines();
});

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The worker's table for `text`, as `warmAnchoredBlocks` asks for it. */
async function workerTable(text: string): Promise<Int32Array | null> {
  return parseBlockTableOffThread(sha(text), text, renderedMarkdownPrefix(text).contentStart);
}

// ---------------------------------------------------------------------------
// Fuzzed documents
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FRAGMENTS: Array<(n: number) => string> = [
  (n) => `Plain paragraph ${n} with *emphasis*, \`code\` and a [link](#x${n}).`,
  (n) => `Lazy paragraph ${n}\ncontinues here 🎉 and 𝔘nicode.`,
  (n) => `# Heading ${n}`,
  (n) => `Setext heading ${n}\n===`,
  (n) => `Another setext ${n}\n---`,
  (n) => `- item ${n}\n- item two\n  - nested ${n}\n    1. deep\n- [x] task ${n}`,
  (n) => `1. first ${n}\n2. second\n\n   continued paragraph in item`,
  (n) => `> quote ${n}\n> > nested quote\n> back out\nlazy line`,
  (n) => `| A | B |\n| --- | :-: |\n| ${n} | x \\| y |\n| emoji 🎉 | \`|\` |`,
  (n) => "```md\n# fake heading " + n + "\n\n- fake list\n```",
  (n) => `~~~\ncode ${n}\n~~~`,
  (n) => `    indented code ${n}\n    more`,
  (n) => `<div>\n\nhtml block ${n}\n\n</div>`,
  (n) => `<!-- a plain comment ${n} -->`,
  (n) => `[ref${n}]: https://example.com/${n} "Title"`,
  (n) => `Footnote use[^f${n}].\n\n[^f${n}]: The note ${n}.`,
  (n) => `***\nAfter a break ${n}\twith a tab.`,
  (n) => `Text with trailing spaces ${n}   \nhard break.`,
];

function fuzzDoc(seed: number): string {
  const rand = mulberry32(seed);
  const parts: string[] = [];
  if (rand() < 0.3) parts.push(`---\ntitle: Doc ${seed}\n---`);
  const count = 4 + Math.floor(rand() * 20);
  for (let i = 0; i < count; i += 1) {
    const fragment = FRAGMENTS[Math.floor(rand() * FRAGMENTS.length)]!;
    parts.push(fragment(seed * 100 + i));
  }
  let doc = parts.join(rand() < 0.2 ? "\n" : "\n\n") + "\n";
  if (rand() < 0.3) doc = doc.replace(/\n/gu, "\r\n");
  if (rand() < 0.15) doc = `﻿${doc}`;
  return doc;
}

describe("the worker parses exactly what the main thread parses (#1642)", () => {
  it("equal tables over 120 fuzzed documents, transferred intact", async () => {
    for (let seed = 1; seed <= 120; seed += 1) {
      const doc = fuzzDoc(seed);
      const fromWorker = await workerTable(doc);
      expect(fromWorker, `seed ${seed}`).not.toBeNull();
      expect(Array.from(fromWorker!), `seed ${seed}`).toEqual(Array.from(blockTable(doc)));
    }
    expect(blockTableWorkerStats().started).toBe(1);
  });

  it("equal hashes for every anchor, whichever thread filled the cache", async () => {
    for (let seed = 200; seed < 230; seed += 1) {
      const doc = fuzzDoc(seed);
      const rand = mulberry32(seed);
      const anchors: Array<{ anchor: string; spliceByteOffset: number }> = [];
      for (let i = 0; i < 25; i += 1) {
        const from = Math.floor(rand() * (doc.length - 4));
        const to = Math.min(doc.length, from + 1 + Math.floor(rand() * 24));
        anchors.push({ anchor: doc.slice(from, to), spliceByteOffset: to });
      }
      resetAnchoredBlockCache();
      const sync = anchors.map((a) => anchoredBlockHash(doc, a));
      resetAnchoredBlockCache();
      await warmAnchoredBlocks("fuzz.md", doc, { forWrite: true });
      const before = anchoredBlockParses();
      const warmed = anchors.map((a) => anchoredBlockHash(doc, a));
      expect(anchoredBlockParses() - before, `seed ${seed}`).toBe(0);
      expect(warmed, `seed ${seed}`).toEqual(sync);
    }
  });

  it("list placement from the worker's outline equals placement from a fresh parse, for every anchor", async () => {
    let inItems = 0;
    for (let seed = 300; seed < 340; seed += 1) {
      const doc = fuzzDoc(seed);
      const shift = renderedMarkdownPrefix(doc).contentStart;
      const flat = await parseRenderedOutlineOffThread(sha(doc), doc, shift);
      expect(flat, `seed ${seed}`).not.toBeNull();
      const root = decodeRenderedOutline(flat!.nodes, flat!.types);
      const rand = mulberry32(seed);
      const ends = [...doc.matchAll(/item|nested|deep|task/gu)].map((m) => m.index! + m[0].length);
      for (let i = 0; i < 20; i += 1) ends.push(1 + Math.floor(rand() * (doc.length - 1)));
      for (const end of ends) {
        const quote = doc.slice(Math.max(0, end - 1 - Math.floor(rand() * 12)), end);
        const fresh = listMarkerPlacement(doc, end, quote);
        const outlineOf = (text: string) => (text === doc ? { root, shift } : undefined);
        expect(listMarkerPlacement(doc, end, quote, outlineOf), `seed ${seed} end ${end}`).toEqual(fresh);
        if (fresh !== null) inItems += 1;
      }
    }
    // The fuzz really did place markers inside list items, not only outside.
    expect(inItems).toBeGreaterThan(20);
  });

  it("the outline carries no text", async () => {
    const doc = "# Secret title\n\n- secret item [link](https://secret.example)\n\n`secret code`\n";
    const root = await parseRenderedOutlineOffThread(sha(doc), doc, 0);
    expect(JSON.stringify(root)).not.toMatch(/secret/iu);
  });

  it("a worker-filled hash is sha256 over exactly the stripped block (golden)", async () => {
    const para = `Our paper: 12 months' fees. Their redline: 3 months. Counsel to advise whether a connector that\ncauses data loss is "direct damages".`;
    const doc = `---\ntitle: MSA\n---\n### 7.1 Liability cap\n\n${para}\n\n### 9 Termination 🎉\n\nEither party.\n`;
    await warmAnchoredBlocks("msa.md", doc, { forWrite: true });
    const before = anchoredBlockParses();
    const quote = "Their redline: 3 months.";
    expect(anchoredBlockHash(doc, { anchor: quote, spliceByteOffset: doc.indexOf(quote) + quote.length })).toBe(
      `sha256:${sha(para)}`
    );
    expect(anchoredBlockParses() - before).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The read and write paths
// ---------------------------------------------------------------------------

/** ~120 KB of realistic Markdown. */
function bigDoc(variant: string): string {
  const out: string[] = [`# Big ${variant}`, ""];
  for (let i = 0; out.join("\n").length < 118_000; i += 1) {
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

/** `base` with a stamped open comment on `quote`, written against `stampedAgainst`. */
function stamped(base: string, quote: string, stampedAgainst = base): string {
  const blockHash = anchoredBlockHash(stampedAgainst, { anchor: quote, spliceByteOffset: stampedAgainst.indexOf(quote) + quote.length });
  const envelope = `<!-- @draftmesh${JSON.stringify({
    type: "comment",
    id: "c-1",
    author: "Elena",
    anchor: quote,
    status: "open",
    payload: { text: "note", blockHash },
  })} -->`;
  const lineEnd = base.indexOf("\n", base.indexOf(quote));
  // Stamping parsed `stampedAgainst` on this thread; start the reader cold.
  resetAnchoredBlockCache();
  return `${base.slice(0, lineEnd + 1)}${envelope}\n${base.slice(lineEnd + 1)}`;
}

/** Run `fn`, counting how many times the loop turned (setImmediate) meanwhile. */
async function ticksDuring(fn: () => Promise<void>): Promise<number> {
  let ticks = 0;
  let on = true;
  const tick = (): void => {
    if (!on) return;
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);
  await fn();
  on = false;
  return ticks;
}

describe("a warmed cold read never parses on the loop (#1642)", () => {
  it("a ~120 KB stamped document: zero main-thread parses, and the loop keeps turning", async () => {
    const base = bigDoc("a");
    // Stamped against an older paragraph, so the read reports contextChanged.
    const older = base.replace("Clause 7 applies here.", "Clause 7 applies here. (old)");
    const doc = stamped(base, "Clause 7 applies here.", older);
    expect(doc.length).toBeGreaterThan(110_000);

    // The synchronous read, for reference: one parse, and the loop cannot turn.
    resetAnchoredBlockCache();
    const syncBefore = anchoredBlockParses();
    let syncRead: ReturnType<typeof buildReadResult> | undefined;
    const syncTicks = await ticksDuring(async () => {
      syncRead = buildReadResult("big.md", doc, "v1");
    });
    expect(anchoredBlockParses() - syncBefore).toBe(1);
    expect(syncTicks).toBeLessThanOrEqual(1);

    // Warm a fresh worker on another document first, so the measurement is
    // the parse, not the worker's start.
    await warmAnchoredBlocks("other.md", stamped(bigDoc("b"), "Clause 3 applies here."));
    resetAnchoredBlockCache();
    const before = anchoredBlockParses();
    const parsedBefore = blockTableWorkerStats().parsed;
    const ticks = await ticksDuring(() => warmAnchoredBlocks("big.md", doc));
    const read = buildReadResult("big.md", doc, "v1");
    expect(anchoredBlockParses() - before).toBe(0);
    expect(blockTableWorkerStats().parsed - parsedBefore).toBe(1);
    // A whole-document parse takes tens of ms at the very least; the loop
    // turned throughout it, where the synchronous read above allowed one turn.
    expect(ticks).toBeGreaterThanOrEqual(20);
    expect(read.markers[0]?.contextChanged).toBe(true);
    expect(read).toEqual(syncRead);
  });

  it("a read with no stamped open thread sends nothing to the worker", async () => {
    const doc = bigDoc("c");
    const started = blockTableWorkerStats().started;
    await warmAnchoredBlocks("plain.md", doc);
    await warmAnchoredBlocks("page.html", stamped(doc, "Clause 2 applies here."));
    expect(blockTableWorkerStats().started).toBe(started);
  });

  it("adding a comment to a large document parses on the worker, and stamps the same hash", async () => {
    const ELENA: AuthorStamp = {
      marker: { author: "Elena", principalId: "01ELENA", principalKind: "user" },
      commitAuthor: { name: "Elena", email: "elena@e.local" },
      usedFallback: true,
    };
    const doc = bigDoc("d");
    const quote = "Clause 9 applies here.";
    const body = {
      baseVersionId: "v",
      type: "comment" as const,
      anchor: { quote, spliceByteOffset: doc.indexOf(quote) },
      payload: { text: "Is this final?" },
    };
    resetAnchoredBlockCache();
    const syncAdd = computeAddMarker(doc, body, ELENA, "big.md", { docVersionId: "v" });

    resetAnchoredBlockCache();
    const ticks = await ticksDuring(async () => {
      await Promise.all([warmPlacementOutline("big.md", doc), warmAnchoredBlocks("big.md", doc, { forWrite: true })]);
    });
    const before = anchoredBlockParses();
    const placement = placementOutlineStats();
    const added = computeAddMarker(doc, body, ELENA, "big.md", { docVersionId: "v" });
    expect(anchoredBlockParses() - before).toBe(0);
    // The placement parse came from the worker's outline too.
    expect(placementOutlineStats()).toMatchObject({ hits: placement.hits + 1, misses: placement.misses });
    expect(ticks).toBeGreaterThanOrEqual(20);
    if (!added.ok || !syncAdd.ok) throw new Error("add failed");
    const blockHash = (added.marker.payload as { blockHash?: string }).blockHash;
    expect(blockHash).toMatch(/^sha256:/);
    expect(blockHash).toBe((syncAdd.marker.payload as { blockHash?: string }).blockHash);
  });
});

describe("the worker's lifecycle falls back, never fails (#1642)", () => {
  it("concurrent requests for one text share one parse", async () => {
    const doc = stamped(bigDoc("e"), "Clause 4 applies here.");
    const parsed = blockTableWorkerStats().parsed;
    await Promise.all([warmAnchoredBlocks("e.md", doc), warmAnchoredBlocks("e.md", doc), warmAnchoredBlocks("e.md", doc)]);
    expect(blockTableWorkerStats().parsed - parsed).toBe(1);
  });

  it("a burst past the queue bound degrades to the synchronous parse", async () => {
    configureBlockTableWorker({ maxQueued: 1 });
    const a = stamped(bigDoc("f"), "Clause 4 applies here.");
    const b = stamped(bigDoc("g"), "Clause 4 applies here.");
    const full = getCount("docs.anchored_block.worker_queue_full");
    await Promise.all([warmAnchoredBlocks("a.md", a), warmAnchoredBlocks("b.md", b)]);
    expect(getCount("docs.anchored_block.worker_queue_full") - full).toBe(1);
    const before = anchoredBlockParses();
    buildReadResult("a.md", a, "v");
    buildReadResult("b.md", b, "v");
    expect(anchoredBlockParses() - before).toBe(1);
  });

  it("a crashed worker answers its in-flight request (a fresh worker or the fallback), and the next one restarts it", async () => {
    await warmAnchoredBlocks("w.md", stamped(bigDoc("h"), "Clause 4 applies here."));
    const { generation, crashed } = blockTableWorkerStats();
    const doc = stamped(bigDoc("i"), "Clause 5 applies here.");
    const pending = warmAnchoredBlocks("i.md", doc);
    await blockTableWorkerForTest()!.terminate();
    await pending;
    expect(blockTableWorkerStats().crashed).toBe(crashed + 1);
    expect(blockTableWorkerStats().pending).toBe(0);
    // Killed before it started `i`, the job went to a fresh worker; killed on
    // it, it fell back. Either way the read answers, with at most one parse here.
    const before = anchoredBlockParses();
    expect(buildReadResult("i.md", doc, "v").markers).toHaveLength(1);
    expect(anchoredBlockParses() - before).toBeLessThanOrEqual(1);

    const next = stamped(bigDoc("j"), "Clause 6 applies here.");
    await warmAnchoredBlocks("j.md", next);
    expect(blockTableWorkerStats().generation).toBeGreaterThan(generation);
    const after = anchoredBlockParses();
    buildReadResult("j.md", next, "v");
    expect(anchoredBlockParses() - after).toBe(0);
  });

  it("a worker that cannot start is counted, backs off without respawning, and reads still answer", async () => {
    configureBlockTableWorker({ url: new URL("./no-such-block-table-worker.mjs", import.meta.url) });
    const failed = getCount("docs.anchored_block.worker_start_failed");
    const doc = stamped(bigDoc("k"), "Clause 4 applies here.");
    await warmAnchoredBlocks("k.md", doc);
    expect(getCount("docs.anchored_block.worker_start_failed") - failed).toBe(1);
    const started = blockTableWorkerStats().started;
    const unavailable = getCount("docs.anchored_block.worker_unavailable");
    await warmAnchoredBlocks("l.md", stamped(bigDoc("l"), "Clause 4 applies here."));
    expect(blockTableWorkerStats().started).toBe(started);
    expect(getCount("docs.anchored_block.worker_unavailable") - unavailable).toBe(1);
    const before = anchoredBlockParses();
    expect(buildReadResult("k.md", doc, "v").markers).toHaveLength(1);
    expect(anchoredBlockParses() - before).toBe(1);
  });

  it("shutdown terminates the worker; a later read starts a new generation", async () => {
    await warmAnchoredBlocks("m.md", stamped(bigDoc("m"), "Clause 4 applies here."));
    const { generation } = blockTableWorkerStats();
    expect(blockTableWorkerStats().running).toBe(true);
    await stopBlockTableWorker();
    expect(blockTableWorkerStats().running).toBe(false);
    await warmAnchoredBlocks("n.md", stamped(bigDoc("n"), "Clause 4 applies here."));
    expect(blockTableWorkerStats()).toMatchObject({ running: true, generation: generation + 1 });
  });

  it("the table the worker returns holds offsets only", async () => {
    const table = await workerTable("# Secret title\n\nSecret body.\n");
    expect(table).toBeInstanceOf(Int32Array);
    expect(Array.from(table!)).toEqual(Array.from(blockTable("# Secret title\n\nSecret body.\n")));
  });
});

// ---------------------------------------------------------------------------
// Fix round: memory, a lost reply, a deep document
// ---------------------------------------------------------------------------

const ELENA_STAMP: AuthorStamp = {
  marker: { author: "Elena", principalId: "01ELENA", principalKind: "user" },
  commitAuthor: { name: "Elena", email: "elena@e.local" },
  usedFallback: true,
};

function commentOn(doc: string, quote: string) {
  return {
    baseVersionId: "v",
    type: "comment" as const,
    anchor: { quote, spliceByteOffset: doc.indexOf(quote) },
    payload: { text: "note" },
  };
}

/** What `addMarker` does: warm placement (with its query) and the block table, then transform. */
async function warmedAdd(path: string, doc: string, quote: string) {
  const body = commentOn(doc, quote);
  await Promise.all([
    warmPlacementOutline(path, doc, listPlacementQuery(doc, body, path)),
    warmAnchoredBlocks(path, doc, { forWrite: true }),
  ]);
  return computeAddMarker(doc, body, ELENA_STAMP, path, { docVersionId: "v" });
}

/** Documents that are nothing but nested one-word list items: the outline's worst shape. */
function listsDoc(variant: string, items: number): string {
  return Array.from({ length: items }, (_, i) => `- ${variant}\n  - b\n    - c ${i}`).join("\n") + "\n";
}

describe("the outline is small, flat and bounded (#1642 fix round)", () => {
  it("encodes 16 bytes per block: under 1 KB per KB of ordinary prose, under 8 KB per KB at worst", async () => {
    const prose = bigDoc("p");
    // As dense as the worker gate admits (`estimateParseHeapMb`).
    const lists = listsDoc("a", 1500);
    for (const [doc, perKb] of [[prose, 1024], [lists, 8 * 1024]] as const) {
      const flat = await parseRenderedOutlineOffThread(sha(doc), doc, 0);
      expect(flat).not.toBeNull();
      expect(flatOutlineBytes(flat!) / (doc.length / 1024)).toBeLessThan(perKb);
    }
  });

  it("retains no more than its byte budget after many distinct large documents", async () => {
    for (let n = 0; n < 14; n += 1) await warmPlacementOutline("l.md", listsDoc(`v${n}`, 1500));
    const { cachedBytes, cached } = placementOutlineStats();
    expect(cachedBytes).toBeLessThanOrEqual(OUTLINE_CACHE_BUDGET_BYTES);
    expect(cached).toBeLessThan(14);
  });

  it("a comment in a list item: both placement parses come from the worker, and the add is the synchronous one", async () => {
    const doc = bigDoc("q");
    const quote = "item 9a";
    resetPlacementOutlines();
    const sync = computeAddMarker(doc, commentOn(doc, quote), ELENA_STAMP, "q.md", { docVersionId: "v" });
    const before = placementOutlineStats();
    const parsesBefore = anchoredBlockParses();
    const warmed = await warmedAdd("q.md", doc, quote);
    const after = placementOutlineStats();
    // The document's outline and the trial's: two hits, no parse on this thread.
    expect(after.hits - before.hits).toBe(2);
    expect(after.misses).toBe(before.misses);
    expect(anchoredBlockParses() - parsesBefore).toBe(0);
    if (!sync.ok || !warmed.ok) throw new Error("add failed");
    const norm = (r: { newContent: string; marker: { id: string; timestamp?: string } }) =>
      r.newContent.split(r.marker.id).join("ID").split(r.marker.timestamp ?? "\u0000").join("TS");
    expect(norm(warmed)).toBe(norm(sync));
    expect(warmed.marker.spliceByteOffset).toBe(sync.marker.spliceByteOffset);
  });

  it("a document over the worker's size cap is never sent: it parses synchronously, as before", async () => {
    const doc = `${bigDoc("r")}\n${"Filler prose for size.\n\n".repeat(1000)}`;
    expect(doc.length).toBeGreaterThan(MAX_OFF_THREAD_CHARS);
    const { tooLarge, started } = blockTableWorkerStats();
    await warmPlacementOutline("r.md", doc);
    expect(blockTableWorkerStats()).toMatchObject({ tooLarge: tooLarge + 1, started });
  });

  it("a worker left holding a large heap is recycled once idle; one that parsed small texts stays warm", async () => {
    configureBlockTableWorker({ idleMs: 60_000, recycleHeapMb: 48 });
    await warmPlacementOutline("s.md", "# small\n\n- one\n");
    const { generation } = blockTableWorkerStats();
    for (let n = 0; n < 3; n += 1) await warmPlacementOutline("s.md", `# small ${n}\n\n- one\n`);
    await new Promise((resolve) => setTimeout(resolve, 700));
    // Four small parses, one isolate, still warm for the next.
    expect(blockTableWorkerStats()).toMatchObject({ running: true, generation });
    expect(blockTableWorkerStats().lastHeapMb).toBeLessThanOrEqual(48);
    const { idleStopped } = blockTableWorkerStats();
    await warmPlacementOutline("big.md", bigDoc("s"));
    expect(blockTableWorkerStats().lastHeapMb).toBeGreaterThan(48);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(blockTableWorkerStats()).toMatchObject({ running: false, idleStopped: idleStopped + 1 });
  });

  it("gates on the estimated parse heap: a dense 100 KB text is never sent, an ordinary 120 KB one is", async () => {
    const dense = "- a\n".repeat(25_600);
    const paragraphs = "a\n\n".repeat(34_000);
    // Measured: 100 KB of `- a` lines needs ~300 MB of heap to parse, one-letter paragraphs ~3 MB per KB.
    expect(estimateParseHeapMb(dense)).toBeGreaterThan(300);
    expect(estimateParseHeapMb(paragraphs)).toBeGreaterThan(MAX_WORKER_PARSE_MB);
    const ordinary = bigDoc("g");
    expect(estimateParseHeapMb(ordinary)).toBeLessThanOrEqual(MAX_WORKER_PARSE_MB);
    const { tooLarge, started, parsed } = blockTableWorkerStats();
    await warmPlacementOutline("dense.md", dense);
    await warmPlacementOutline("paras.md", paragraphs);
    expect(blockTableWorkerStats()).toMatchObject({ tooLarge: tooLarge + 2, started, parsed });
    await warmPlacementOutline("ordinary.md", ordinary);
    expect(blockTableWorkerStats().parsed).toBe(parsed + 1);
  });

  it("a request the worker would not reach within its budget falls back at once", async () => {
    // As if the worker had been timed at a second per estimated MB.
    configureBlockTableWorker({ initialMsPerMb: 1_000 });
    const { queueFull, started } = blockTableWorkerStats();
    await warmPlacementOutline("w.md", bigDoc("w"));
    expect(blockTableWorkerStats()).toMatchObject({ queueFull: queueFull + 1, started, pending: 0, timedOut: 0 });
  });
});

describe("no reply is waited on longer than its budget (#1642 fix round)", () => {
  const DEEP = (n: number) => `${">".repeat(1500)} deep text ${n} here\n\nAn ordinary paragraph.\n`;

  it("a 1,500-deep blockquote: the worker refuses its outline at once, the add falls back, nothing pending", async () => {
    const doc = DEEP(0);
    const failed = getCount("docs.anchored_block.worker_parse_failed");
    const before = blockTableWorkerStats();
    const placement = placementOutlineStats();
    const t0 = Date.now();
    const added = await warmedAdd("deep.md", doc, "ordinary paragraph");
    expect(added.ok).toBe(true);
    expect(getCount("docs.anchored_block.worker_parse_failed") - failed).toBe(1);
    expect(placementOutlineStats().misses - placement.misses).toBe(1);
    expect(blockTableWorkerStats()).toMatchObject({ timedOut: before.timedOut, pending: 0 });
    // Nowhere near the old 30 s wait (or this round's 1 s budget): no timeout fired.
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it("sixteen deep adds, in a row and at once, leave the pool free for a seventeenth ordinary read", async () => {
    for (let n = 1; n <= 16; n += 1) expect((await warmedAdd("deep.md", DEEP(n), "ordinary paragraph")).ok).toBe(true);
    expect(blockTableWorkerStats().timedOut).toBe(0);
    // At once, some wait past their budget behind the others (a deep parse is
    // slow) and fall back; none is left holding a slot.
    const adds = await Promise.all(Array.from({ length: 16 }, (_, n) => warmedAdd("deep.md", DEEP(100 + n), "ordinary paragraph")));
    expect(adds.every((a) => a.ok)).toBe(true);
    const stats = blockTableWorkerStats();
    expect(stats.pending).toBe(0);
    const doc = stamped(bigDoc("t"), "Clause 4 applies here.");
    const parsed = stats.parsed;
    const queueFull = stats.queueFull;
    await warmAnchoredBlocks("t.md", doc);
    expect(blockTableWorkerStats().parsed - parsed).toBe(1);
    expect(blockTableWorkerStats().queueFull).toBe(queueFull);
    const before = anchoredBlockParses();
    buildReadResult("t.md", doc, "v");
    expect(anchoredBlockParses() - before).toBe(0);
  });

  it("an answer the main thread cannot read fails the request into the fallback at once", async () => {
    configureBlockTableWorker({ url: new URL("./fixtures/block-table-unreadable-worker.mjs", import.meta.url) });
    const crashed = getCount("docs.anchored_block.worker_crashed");
    const { timedOut } = blockTableWorkerStats();
    const doc = stamped(bigDoc("u"), "Clause 4 applies here.");
    await warmAnchoredBlocks("u.md", doc);
    expect(getCount("docs.anchored_block.worker_crashed") - crashed).toBe(1);
    expect(blockTableWorkerStats()).toMatchObject({ pending: 0, timedOut });
    const before = anchoredBlockParses();
    expect(buildReadResult("u.md", doc, "v").markers).toHaveLength(1);
    expect(anchoredBlockParses() - before).toBe(1);
  });

  it("a request given up on before the worker reached it is cancelled where it waits, not parsed and not killed for", async () => {
    configureBlockTableWorker({
      url: new URL("./fixtures/block-table-silent-worker.mjs", import.meta.url),
      timeoutBaseMs: 100,
      timeoutPerKibMs: 10,
      initialMsPerMb: 0.01,
    });
    const crashed = getCount("docs.anchored_block.worker_crashed");
    const { cancelled } = blockTableWorkerStats();
    // The first holds the (blocked) worker; the second waits behind it with a far shorter budget.
    const first = warmAnchoredBlocks("long.md", stamped(bigDoc("y"), "Clause 4 applies here."));
    await warmAnchoredBlocks("short.md", stamped("# Short\n\nClause 4 applies here.\n", "Clause 4 applies here."));
    expect(blockTableWorkerStats().cancelled).toBe(cancelled + 1);
    expect(getCount("docs.anchored_block.worker_crashed")).toBe(crashed);
    expect(blockTableWorkerStats().running).toBe(true);
    await first;
    expect(getCount("docs.anchored_block.worker_crashed") - crashed).toBe(1);
  });

  it("a caller's timeout terminates the worker on its text BEFORE the caller's own synchronous parse", async () => {
    configureBlockTableWorker({
      url: new URL("./fixtures/block-table-silent-worker.mjs", import.meta.url),
      timeoutBaseMs: 300,
      timeoutPerKibMs: 0,
      // Admit both despite the short budget: the silent worker stands for a parse that overruns.
      initialMsPerMb: 0.1,
    });
    const { timedOut } = blockTableWorkerStats();
    const crashed = getCount("docs.anchored_block.worker_crashed");
    const a = stamped(bigDoc("v"), "Clause 4 applies here.");
    const b = stamped(bigDoc("w"), "Clause 4 applies here.");
    // What the worker was doing at the moment each caller got its answer.
    const atAnswer = new Map<string, { running: boolean; generation: number; exiting: number }>();
    const warm = (path: string, doc: string) =>
      warmAnchoredBlocks(path, doc).then(() => {
        const { running, generation, exiting } = blockTableWorkerStats();
        atAnswer.set(path, { running, generation, exiting });
      });
    const pending = [warm("v.md", a), warm("w.md", b)];
    // `a` is posted at once, to this worker; `b` waits behind it.
    const onA = blockTableWorkerStats().generation;
    await Promise.all(pending);
    const after = blockTableWorkerStats();
    expect(after.timedOut - timedOut).toBe(2);
    expect(after.pending).toBe(0);
    // The caller on `a` — the text the worker was parsing — was answered only
    // once that worker had been terminated and had exited; `b` never left the
    // queue, so it could fall back at once.
    const answeredA = atAnswer.get("v.md")!;
    expect(answeredA.running && answeredA.generation === onA).toBe(false);
    expect(answeredA.exiting).toBe(0);
    expect(atAnswer.has("w.md")).toBe(true);
    expect(getCount("docs.anchored_block.worker_crashed") - crashed).toBe(1);
    // So the fallback's synchronous parse is the only parse of `a` left running.
    const before = anchoredBlockParses();
    buildReadResult("v.md", a, "v");
    expect(anchoredBlockParses() - before).toBe(1);
    // And the real worker serves the next request.
    configureBlockTableWorker({ url: undefined, timeoutBaseMs: undefined, timeoutPerKibMs: undefined, initialMsPerMb: undefined });
    await stopBlockTableWorker();
    const parsed = blockTableWorkerStats().parsed;
    await warmAnchoredBlocks("x.md", stamped(bigDoc("x"), "Clause 4 applies here."));
    expect(blockTableWorkerStats().parsed - parsed).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Round 3: the estimate, the heap backstop, the learned rate, the release
// ---------------------------------------------------------------------------

describe("estimateParseHeapMb counts every container and every blank line (#1642 round 3)", () => {
  const lines = (line: string, chars = 128 * 1024) => line.repeat(Math.floor(chars / line.length));
  it("counts every list marker on a line, not only the first", () => {
    for (const k of [8, 16]) {
      const nested = lines(`${"- ".repeat(k)}a\n`);
      expect(estimateParseHeapMb(nested), `${k} markers`).toBeGreaterThan(320);
      expect(estimateParseHeapMb(nested)).toBeLessThan(500);
      expect(estimateParseHeapMb(nested)).toBeGreaterThan(MAX_WORKER_PARSE_MB);
    }
    expect(estimateParseHeapMb(lines(`${"1. ".repeat(8)}a\n`))).toBeGreaterThan(MAX_WORKER_PARSE_MB);
  });

  it("counts quote nesting and mixed `> -` containers", () => {
    expect(estimateParseHeapMb(lines("> > > > > > > > a\n"))).toBeGreaterThan(MAX_WORKER_PARSE_MB);
    expect(estimateParseHeapMb(lines(`${"- > ".repeat(8)}a\n`))).toBeGreaterThan(MAX_WORKER_PARSE_MB);
    expect(estimateParseHeapMb(lines("- > > > > > > > > a\n"))).toBeGreaterThan(MAX_WORKER_PARSE_MB);
  });

  it("charges runs of blank lines", () => {
    const blank = `a\n${"\n".repeat(128 * 1024 - 4)}b\n`;
    expect(estimateParseHeapMb(blank)).toBeGreaterThan(200);
    expect(estimateParseHeapMb(lines("a\n\n\n\n\n\n\n\n"))).toBeGreaterThan(MAX_WORKER_PARSE_MB);
  });

  it("still admits 128 KB of ordinary structured prose", () => {
    const structured = bigDoc("est");
    expect(estimateParseHeapMb(structured)).toBeGreaterThan(100);
    expect(estimateParseHeapMb(structured)).toBeLessThanOrEqual(MAX_WORKER_PARSE_MB);
    // A thematic break or emphasis at a line start is not a list marker.
    expect(estimateParseHeapMb("---\n*a*\n")).toBeLessThan(BASE_SMALL);
  });
});
const BASE_SMALL = 12;

describe("the worker's own heap is a backstop to the estimate (#1642 round 3)", () => {
  it("a worker past its heap bound is terminated and its caller falls back, as on a timeout", async () => {
    configureBlockTableWorker({ maxWorkerHeapMb: 1, heapPollMs: 5 });
    const exceeded = getCount("docs.anchored_block.worker_heap_exceeded");
    const doc = stamped(bigDoc("hb"), "Clause 4 applies here.");
    await warmAnchoredBlocks("hb.md", doc);
    expect(getCount("docs.anchored_block.worker_heap_exceeded") - exceeded).toBe(1);
    expect(blockTableWorkerStats()).toMatchObject({ pending: 0, exiting: 0 });
    expect(blockTableWorkerStats().heapExceeded).toBeGreaterThanOrEqual(1);
    const before = anchoredBlockParses();
    expect(buildReadResult("hb.md", doc, "v").markers).toHaveLength(1);
    expect(anchoredBlockParses() - before).toBe(1);
  });

  it("a run of large parses on one warm worker never trips it: the worker collects between jobs", async () => {
    // Vitest's NODE_OPTIONS carries --max-old-space-size, which overrides the
    // worker's resourceLimits — the case the backstop exists for — so without
    // the worker's own collection garbage from earlier parses piles past it.
    const crashed = blockTableWorkerStats().crashed;
    const exceeded = blockTableWorkerStats().heapExceeded;
    for (let n = 0; n < 8; n += 1) {
      const parsed = blockTableWorkerStats().parsed;
      await warmAnchoredBlocks(`run${n}.md`, stamped(bigDoc(`run${n}`), "Clause 4 applies here."));
      expect(blockTableWorkerStats().parsed, `parse ${n}`).toBe(parsed + 1);
      expect(blockTableWorkerStats().lastHeapMb, `parse ${n}`).toBeLessThan(BLOCK_TABLE_WORKER_OLD_GENERATION_MB);
    }
    expect(blockTableWorkerStats().heapExceeded).toBe(exceeded);
    expect(blockTableWorkerStats().crashed).toBe(crashed);
  });
});

describe("a slow learned rate recovers (#1642 round 3)", () => {
  it("from 40 ms/MB, a 64 KB document is admitted again within a few ordinary reads", async () => {
    configureBlockTableWorker({ initialMsPerMb: 40 });
    let admittedAt = -1;
    for (let n = 0; n < 10 && admittedAt === -1; n += 1) {
      const doc = stamped(`${bigDoc(`r${n}`).slice(0, 64 * 1024)}\n\nClause 4 applies here.\n`, "Clause 4 applies here.");
      const parsed = blockTableWorkerStats().parsed;
      await warmAnchoredBlocks(`r${n}.md`, doc);
      if (blockTableWorkerStats().parsed > parsed) admittedAt = n;
    }
    expect(admittedAt).toBeGreaterThanOrEqual(0);
    expect(admittedAt).toBeLessThan(10);
    expect(blockTableWorkerStats().msPerMb).toBeLessThanOrEqual(20);
  });
});

describe("timed-out callers are released one per turn of the loop (#1642 round 3)", () => {
  it("a burst that times out together falls back one caller per turn, not all at once", async () => {
    configureBlockTableWorker({
      url: new URL("./fixtures/block-table-silent-worker.mjs", import.meta.url),
      timeoutBaseMs: 200,
      timeoutPerKibMs: 0,
      initialMsPerMb: 0.01,
      maxQueued: 8,
    });
    let turns = 0;
    let on = true;
    const tick = (): void => {
      if (!on) return;
      turns += 1;
      setImmediate(tick);
    };
    setImmediate(tick);
    const answeredOnTurn: number[] = [];
    const docs = Array.from({ length: 6 }, (_, n) => stamped(`# T${n}\n\nClause ${n} applies here.\n`, `Clause ${n} applies here.`));
    await Promise.all(docs.map((doc, n) => warmAnchoredBlocks(`t${n}.md`, doc).then(() => answeredOnTurn.push(turns))));
    on = false;
    expect(blockTableWorkerStats().timedOut).toBeGreaterThanOrEqual(6);
    expect(answeredOnTurn).toHaveLength(6);
    // Each caller answered on a later turn than the one before it.
    for (let i = 1; i < answeredOnTurn.length; i += 1) expect(answeredOnTurn[i]!).toBeGreaterThan(answeredOnTurn[i - 1]!);
  });
});
