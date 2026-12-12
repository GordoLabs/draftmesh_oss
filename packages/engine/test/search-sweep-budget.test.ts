/**
 * Issue #228: the text sweep's per-sweep WALL-CLOCK BUDGET.
 *
 * Before this, one text query cost one `runExtraction` per extractable
 * document with nothing bounding the total — and the `gref` extractor is
 * network-backed, so N cold Google references meant N serial Drive round
 * trips inside a single request. `EXTRACT_TIMEOUT_MS` bounds ONE document;
 * nothing bounded the sweep.
 *
 * These pin the four properties that make the budget worth having:
 *   - it actually stops the sweep (a slow extractor cannot run it forever);
 *   - what it found so far is still returned, ranked, rather than discarded;
 *   - it SAYS SO — `partial: true` plus an exact `notSearched` count, which
 *     is the difference between an honest short answer and a silent wrong one;
 *   - "name" mode is never budgeted and never reports `partial`, because it
 *     reads nothing and runs on every keystroke.
 */
import { describe, it, expect } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import { searchDocs, SEARCH_SWEEP_BUDGET_MS, type SearchSweepSource } from "../src/docs/search.js";
import {
  createExtractionCache,
  createExtractorRegistry,
  type DocTextExtraction,
} from "../src/docs/extract.js";
import type { DocPageQuery, DocResult, ReadResult } from "../src/docs/doc-store.js";

const REF = JSON.stringify({ url: "https://docs.google.com/document/d/f1/edit", doc_id: "f1" });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `count` pointer documents, all identical, at predictable paths. */
function refWorkspace(count: number): Record<string, string> {
  const docs: Record<string, string> = {};
  for (let i = 0; i < count; i += 1) docs[`refs/doc-${String(i).padStart(3, "0")}.gdoc`] = REF;
  return docs;
}

function makeSource(
  docs: Record<string, string>,
  onRead?: (path: string) => void
): SearchSweepSource {
  const paths = Object.keys(docs);
  return {
    async list(query: DocPageQuery): Promise<DocResult<DocListPage>> {
      const start = query.cursor === null ? 0 : Number(query.cursor);
      const slice = paths.slice(start, start + query.pageSize);
      const next = start + query.pageSize < paths.length ? String(start + query.pageSize) : null;
      return { ok: true, value: { docs: slice.map((path) => ({ path })), nextCursor: next } };
    },
    async read(path: string): Promise<DocResult<ReadResult>> {
      onRead?.(path);
      return {
        ok: true,
        value: {
          encoding: "text",
          path,
          content: docs[path] as string,
          markers: [],
          degradedCount: 0,
          duplicateIdCount: 0,
          versionId: "v1",
          contentHash: "h",
        },
      };
    },
  };
}

/** A `gref` extractor that takes `delayMs` per call — the network stand-in. */
function slowSeam(delayMs: number, text: string): DocTextExtraction {
  const registry = createExtractorRegistry();
  registry.register("gref", {
    async extract() {
      await sleep(delayMs);
      return { text };
    },
  });
  return { registry, cache: createExtractionCache() };
}

describe("text sweep wall-clock budget (issue #228)", () => {
  it("stops at the deadline and reports partial + how many it never reached", async () => {
    // 20 references at ~20ms each is ~400ms of extraction; a 120ms budget can
    // only reach a handful, so the sweep must cut and say so.
    const out = await searchDocs(
      makeSource(refWorkspace(20)),
      { query: "quarterly", mode: "text" },
      { extraction: slowSeam(20, "quarterly revenue plan"), workspaceId: "ws1", sweepBudgetMs: 120 }
    );

    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.partial).toBe(true);
    expect(out.value.notSearched).toBeGreaterThan(0);
    // Exact, not approximate: `notSearched` counts the tail of a materialized
    // list, so hits-searched + not-searched is the whole workspace. Every doc
    // matches here, so every doc the sweep REACHED is a hit.
    expect(out.value.hits.length + (out.value.notSearched ?? 0)).toBe(20);
    // It did real work before stopping — a budget that returns nothing would
    // be a timeout wearing a different name.
    expect(out.value.hits.length).toBeGreaterThan(0);
  });

  it("never reads the documents past the deadline", async () => {
    const read: string[] = [];
    const out = await searchDocs(
      makeSource(refWorkspace(20), (p) => read.push(p)),
      { query: "quarterly", mode: "text" },
      { extraction: slowSeam(20, "quarterly revenue plan"), workspaceId: "ws1", sweepBudgetMs: 120 }
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    // The point of the budget is the WORK not done, not merely the answer
    // returned early: the reads stop too, and they stop at a prefix.
    expect(read.length).toBe(20 - (out.value.notSearched ?? 0));
    expect(read.length).toBeLessThan(20);
    expect(read).toEqual([...read].sort());
  });

  it("leaves an ordinary complete sweep untouched — no partial, no notSearched", async () => {
    const out = await searchDocs(
      makeSource({ "a.md": "quarterly revenue", "b.md": "nothing here" }),
      { query: "quarterly", mode: "text" },
      { sweepBudgetMs: 5_000 }
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.hits.map((h) => h.path)).toEqual(["a.md"]);
    // ABSENT, not `false`: the wire shape for "the sweep finished" is the one
    // an older daemon also sends.
    expect("partial" in out.value).toBe(false);
    expect("notSearched" in out.value).toBe(false);
  });

  it("does not budget name mode, which reads nothing", async () => {
    // A budget already in the past: text mode would return zero documents
    // searched, name mode must be unaffected because it never reads.
    const out = await searchDocs(
      makeSource(refWorkspace(20)),
      { query: "doc", mode: "name" },
      { sweepBudgetMs: 0 }
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.hits.length).toBeGreaterThan(0);
    expect("partial" in out.value).toBe(false);
  });

  it("a zero budget stops text mode before the first document", async () => {
    const read: string[] = [];
    const out = await searchDocs(
      makeSource(refWorkspace(4), (p) => read.push(p)),
      { query: "quarterly", mode: "text" },
      { extraction: slowSeam(1, "quarterly"), sweepBudgetMs: 0 }
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(read).toEqual([]);
    expect(out.value.hits).toEqual([]);
    expect(out.value.partial).toBe(true);
    expect(out.value.notSearched).toBe(4);
  });

  it("ships a default budget under the web client's own 10s abort", () => {
    // The budget is only useful if the SERVER gives up before the CLIENT does
    // — otherwise it can never be reached in the surface that motivated it.
    // apps/web/src/workspaces/search-store.ts arms a 10_000ms abort on text.
    expect(SEARCH_SWEEP_BUDGET_MS).toBeLessThan(10_000);
    expect(SEARCH_SWEEP_BUDGET_MS).toBeGreaterThan(1_000);
  });
});
