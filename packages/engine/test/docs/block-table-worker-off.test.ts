/**
 * #1642: the block-table worker ships OFF (DRAFTMESH_BLOCK_TABLE_WORKER unset).
 * Off, nothing of the worker path runs: no Worker is constructed, no
 * SharedArrayBuffer allocated, no pool timer set, no pool metric emitted —
 * and every read, comment add and placement parses inline, exactly as before.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { getCount } from "@draftmesh/platform/obs/metrics";

const constructed = vi.hoisted(() => ({ workers: 0 }));
vi.mock("node:worker_threads", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:worker_threads")>();
  class CountingWorker extends original.Worker {
    constructor(...args: ConstructorParameters<typeof original.Worker>) {
      constructed.workers += 1;
      super(...args);
    }
  }
  return { ...original, Worker: CountingWorker };
});

import {
  anchoredBlockHash,
  anchoredBlockParses,
  resetAnchoredBlockCache,
  warmAnchoredBlocks,
} from "../../src/docs/anchored-block.js";
import {
  blockTableWorkerEnabled,
  blockTableWorkerStats,
  setBlockTableWorkerEnabled,
  stopBlockTableWorker,
} from "../../src/docs/block-table-pool.js";
import { placementOutlineFor, placementOutlineStats, warmPlacementOutline } from "../../src/docs/placement-outline.js";
import { buildReadResult } from "../../src/docs/read-result.js";
import { computeAddMarker, listPlacementQuery } from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";

const ELENA: AuthorStamp = {
  marker: { author: "Elena", principalId: "01ELENA", principalKind: "user" },
  commitAuthor: { name: "Elena", email: "elena@e.local" },
  usedFallback: true,
};

function bigDoc(): string {
  const out: string[] = ["# Big", ""];
  for (let i = 0; out.join("\n").length < 100_000; i += 1) {
    out.push(`## ${i}`, "", `Clause ${i} applies here.`, "", `- item ${i}a`, `- item ${i}b`, "");
  }
  return out.join("\n");
}

function stamped(base: string, quote: string): string {
  const blockHash = anchoredBlockHash(base, { anchor: quote, spliceByteOffset: base.indexOf(quote) + quote.length });
  const envelope = `<!-- @draftmesh${JSON.stringify({ type: "comment", id: "c-1", author: "E", anchor: quote, status: "open", payload: { text: "n", blockHash } })} -->`;
  const at = base.indexOf("\n", base.indexOf(quote)) + 1;
  resetAnchoredBlockCache();
  return `${base.slice(0, at)}${envelope}\n${base.slice(at)}`;
}

afterEach(async () => {
  vi.useRealTimers();
  setBlockTableWorkerEnabled(false);
  await stopBlockTableWorker();
});

describe("DRAFTMESH_BLOCK_TABLE_WORKER off (the default)", () => {
  it("constructs no worker, allocates no shared memory, sets no timer: every path parses inline", async () => {
    expect(blockTableWorkerEnabled()).toBe(false);
    const RealSab = globalThis.SharedArrayBuffer;
    let sharedBuffers = 0;
    globalThis.SharedArrayBuffer = class extends RealSab {
      constructor(length: number) {
        sharedBuffers += 1;
        super(length);
      }
    } as typeof SharedArrayBuffer;
    const metrics = ["worker_queue_full", "worker_timeout", "worker_too_large", "worker_unavailable", "sync_parse"].map(
      (m) => [m, getCount(`docs.anchored_block.${m}`)] as const
    );
    vi.useFakeTimers();
    try {
      const doc = stamped(bigDoc(), "Clause 7 applies here.");
      // A read.
      const parses = anchoredBlockParses();
      await warmAnchoredBlocks("d.md", doc);
      expect(buildReadResult("d.md", doc, "v").markers).toHaveLength(1);
      expect(anchoredBlockParses() - parses).toBe(1); // inline, as before #1642
      // A comment add in a list item (both placement parses) and its stamp.
      const plain = bigDoc();
      const quote = "item 9a";
      const body = { baseVersionId: "v", type: "comment" as const, anchor: { quote, spliceByteOffset: plain.indexOf(quote) }, payload: { text: "x" } };
      await Promise.all([
        warmPlacementOutline("d.md", plain, listPlacementQuery(plain, body, "d.md")),
        warmAnchoredBlocks("d.md", plain, { forWrite: true }),
      ]);
      expect(computeAddMarker(plain, body, ELENA, "d.md", { docVersionId: "v" }).ok).toBe(true);
      // The outline lookup itself does nothing (no hash, no count).
      const lookups = placementOutlineStats();
      expect(placementOutlineFor(plain)).toBeUndefined();
      expect(placementOutlineStats()).toEqual(lookups);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      globalThis.SharedArrayBuffer = RealSab;
    }
    expect(constructed.workers).toBe(0);
    expect(sharedBuffers).toBe(0);
    expect(blockTableWorkerStats()).toMatchObject({ started: 0, parsed: 0, queueFull: 0, tooLarge: 0, running: false });
    for (const [m, before] of metrics) {
      // sync_parse is the inline parse's own counter (it existed before the worker); the pool's are untouched.
      if (m !== "sync_parse") expect(getCount(`docs.anchored_block.${m}`), m).toBe(before);
    }
  });

  it("the same calls do construct the worker once the switch is on (the spy is live)", async () => {
    setBlockTableWorkerEnabled(true);
    const before = constructed.workers;
    await warmAnchoredBlocks("d.md", stamped(bigDoc(), "Clause 3 applies here."));
    expect(constructed.workers).toBe(before + 1);
    expect(blockTableWorkerStats().parsed).toBe(1);
  });
});
