/**
 * Issues #147 + #149: the text sweep's Google-reference arm, gated by
 * POINTER_FORMATS. A `.gdoc`/`.gslides` file on disk is a JSON pointer; the
 * words the reader means are in Google, reached through the #142 extraction
 * seam. The properties pinned here:
 *   - a phrase from the snapshot finds the reference (snippet, and NO offset);
 *   - the arm is STRICTLY ADDITIVE: neither a failed extraction nor a
 *     successful one that misses may skip the doc — the raw pointer is still
 *     searched, so a reference stays findable by its own url/id/owner exactly
 *     as it was before snapshots;
 *   - the extractor is re-asked every sweep, so a re-snapshotted document
 *     becomes findable (POINTER_FORMATS, not a second uncached runner);
 *   - the seam is consulted only for pointer formats, never for markdown.
 */
import { describe, it, expect, vi } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import { searchDocs, type SearchSweepSource } from "../src/docs/search.js";
import {
  createExtractionCache,
  createExtractorRegistry,
  type DocTextExtraction,
} from "../src/docs/extract.js";
import type { DocPageQuery, DocResult, ReadResult } from "../src/docs/doc-store.js";

const DECK_REF = JSON.stringify({
  url: "https://docs.google.com/presentation/d/deck-1/edit",
  doc_id: "deck-1",
});

function makeSource(docs: Record<string, string>): SearchSweepSource {
  const paths = Object.keys(docs);
  return {
    async list(query: DocPageQuery): Promise<DocResult<DocListPage>> {
      const start = query.cursor === null ? 0 : Number(query.cursor);
      const slice = paths.slice(start, start + query.pageSize);
      const next = start + query.pageSize < paths.length ? String(start + query.pageSize) : null;
      return { ok: true, value: { docs: slice.map((path) => ({ path })), nextCursor: next } };
    },
    async read(path: string): Promise<DocResult<ReadResult>> {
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

function seam(extract: (bytes: Uint8Array) => Promise<{ text: string }>): DocTextExtraction {
  const registry = createExtractorRegistry();
  registry.register("gref", { extract });
  return { registry, cache: createExtractionCache() };
}

describe("text search over a Google reference document", () => {
  it("finds the reference by a phrase that only appears in the snapshotted deck", async () => {
    const extraction = seam(async () => ({ text: "Slide 1\nMigration timeline\nSlide 2" }));
    const out = await searchDocs(
      makeSource({ "refs/deck.gslides": DECK_REF }),
      { query: "migration timeline", mode: "text" },
      { extraction, workspaceId: "ws1" }
    );
    expect(out.ok).toBe(true);
    const hits = (out as { value: { hits: { path: string; snippet?: string; offset?: number }[] } })
      .value.hits;
    expect(hits).toHaveLength(1);
    expect(hits[0]?.path).toBe("refs/deck.gslides");
    expect(hits[0]?.snippet).toContain("Migration timeline");
    // No offset: an extracted-text offset indexes a string no surface shows.
    expect(hits[0]?.offset).toBeUndefined();
  });

  it("a match in the POINTER is still found, with its offset, when the snapshot misses", async () => {
    // Rewritten from #149's original, which asserted the extractor was never
    // consulted at all: the reconciled arm has ONE mechanism (POINTER_FORMATS)
    // and always consults it, then falls through. What has to survive is the
    // finding, not the ordering — a reference is never LESS findable than it
    // was before snapshots, and a pointer offset indexes real on-disk bytes.
    const extract = vi.fn(async () => ({ text: "irrelevant" }));
    const out = await searchDocs(
      makeSource({ "refs/deck.gslides": DECK_REF }),
      { query: "presentation", mode: "text" },
      { extraction: seam(extract), workspaceId: "ws1" }
    );
    const hits = (out as { value: { hits: { offset?: number }[] } }).value.hits;
    expect(hits).toHaveLength(1);
    expect(hits[0]?.offset).toBeGreaterThan(0);
  });

  it("an extraction that yields nothing leaves the reference findable by its own text", async () => {
    const extraction = seam(async () => ({ text: "" }));
    const source = makeSource({ "refs/deck.gslides": DECK_REF });
    const miss = await searchDocs(
      source,
      { query: "nowhere", mode: "text" },
      { extraction, workspaceId: "ws1" }
    );
    expect((miss as { value: { hits: unknown[] } }).value.hits).toHaveLength(0);

    const byPointer = await searchDocs(
      source,
      { query: "deck-1", mode: "text" },
      { extraction, workspaceId: "ws1" }
    );
    expect((byPointer as { value: { hits: unknown[] } }).value.hits).toHaveLength(1);
  });

  it("a FAILED extraction leaves the reference findable by its own text too", async () => {
    // The disconnected-connector case, and the reason the extractor THROWS
    // rather than returning empty text: `runExtraction` reports the failure,
    // the sweep falls through, and the pointer still matches.
    const extraction = seam(async () => {
      throw new Error("connector disconnected");
    });
    const out = await searchDocs(
      makeSource({ "refs/deck.gslides": DECK_REF }),
      { query: "deck-1", mode: "text" },
      { extraction, workspaceId: "ws1" }
    );
    expect((out as { value: { hits: unknown[] } }).value.hits).toHaveLength(1);
  });

  it("re-asks the extractor on every sweep, so a re-snapshotted deck becomes findable", async () => {
    // THE ACCEPTANCE LINE: "a phrase from a slide finds it via search_docs
    // AFTER snapshot refresh". A reference file's bytes are a pointer that
    // never changes while the document behind it changes freely, so the seam's
    // content-addressed cache must not apply — which POINTER_FORMATS enforces
    // inside `runExtraction` for every consumer at once. Pinned HERE, at the
    // call site, as well as in extract.ts's own tests: the mechanism living in
    // one place is what makes this hold, and this is the surface where a
    // regression would actually be felt.
    let words = "the old words";
    const extraction = seam(async () => ({ text: words }));
    const source = makeSource({ "refs/deck.gslides": DECK_REF });

    const before = await searchDocs(
      source,
      { query: "new words", mode: "text" },
      { extraction, workspaceId: "ws1" }
    );
    expect((before as { value: { hits: unknown[] } }).value.hits).toHaveLength(0);

    // The deck was edited in Google. The file on disk is byte-identical.
    words = "the new words";

    const after = await searchDocs(
      source,
      { query: "new words", mode: "text" },
      { extraction, workspaceId: "ws1" }
    );
    const hits = (after as { value: { hits: { path: string; snippet?: string }[] } }).value.hits;
    expect(hits).toHaveLength(1);
    expect(hits[0]?.path).toBe("refs/deck.gslides");
    expect(hits[0]?.snippet).toContain("the new words");
  });

  it("with no extraction wired the reference behaves exactly as it did before #149", async () => {
    const out = await searchDocs(makeSource({ "refs/deck.gslides": DECK_REF }), {
      query: "migration",
      mode: "text",
    });
    expect((out as { value: { hits: unknown[] } }).value.hits).toHaveLength(0);
  });

  it("markdown documents never reach the extraction seam", async () => {
    const extract = vi.fn(async () => ({ text: "should not be consulted" }));
    const out = await searchDocs(
      makeSource({ "notes.md": "nothing matching here" }),
      { query: "consulted", mode: "text" },
      { extraction: seam(extract), workspaceId: "ws1" }
    );
    expect((out as { value: { hits: unknown[] } }).value.hits).toHaveLength(0);
    expect(extract).not.toHaveBeenCalled();
  });
});
