// Issues #147 + #149 — a Google reference document through the MCP door.
//
// `read_doc` on a `.gdoc`/`.gslides` returns the file's true content (a JSON
// pointer, because files-on-disk-is-truth) PLUS `extractedText`: what the
// document in Google actually says. The pairing is the point — an agent that
// wanted the pointer still has it, and an agent that wanted the words no
// longer has to be told to open a link it cannot follow.
//
// The field is ADDITIVE and never a tool error. A host with no seam or no
// gref extractor serves exactly the pre-snapshot envelope; a DEGRADED
// connector says so out loud with `extractionUnavailable`, which is #147 D8's
// rule and the reconciled one. (#149 originally omitted the field silently on
// an empty snapshot — but under one shared failure contract the extractor
// throws rather than returning empty text, precisely so an agent can tell
// "this deck has no words" from "we could not reach Google".)

import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  createExtractionCache,
  createExtractorRegistry,
  type DocTextExtraction,
} from "@draftmesh/engine/docs/extract";
import { binaryContentHash } from "@draftmesh/engine/docs/content-hash";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";
import {
  createFixtureExtractor,
  fixtureDocBytes,
} from "../../../test/helpers/fixture-extractor.js";

const DECK_REF = JSON.stringify({
  url: "https://docs.google.com/presentation/d/deck-1/edit",
  doc_id: "deck-1",
});

function grefSeam(text: () => string): DocTextExtraction {
  const registry = createExtractorRegistry();
  registry.register("gref", { extract: async () => ({ text: text() }) });
  return { registry, cache: createExtractionCache() };
}

async function withClient<T>(surface: McpSurface, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function payload(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") throw new Error("expected a text block");
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function readDocResult(surface: McpSurface, path: string): Promise<CallToolResult> {
  return withClient(
    surface,
    async (client) =>
      (await client.callTool({
        name: "read_doc",
        arguments: { workspaceId: WS_ID, path },
      })) as CallToolResult
  );
}

async function readDoc(surface: McpSurface, path: string): Promise<Record<string, unknown>> {
  return payload(await readDocResult(surface, path));
}

describe("read_doc on a Google Slides reference", () => {
  it("returns the pointer content AND the snapshotted slide text", async () => {
    const body = await readDoc(
      createFakeSurface({
        searchCorpus: { "refs/deck.gslides": DECK_REF },
        extraction: grefSeam(() => "Roadmap\nMigration timeline"),
      }),
      "refs/deck.gslides"
    );
    expect(body["content"]).toBe(DECK_REF);
    expect(body["extractedText"]).toBe("Roadmap\nMigration timeline");
    expect(body["extractionUnavailable"]).toBeUndefined();
  });

  it("a DEGRADED connector says so — the pointer still reads, extractionUnavailable says why", async () => {
    // Rewritten from #149's "an empty snapshot omits the field entirely".
    // Under the reconciled failure contract the extractor throws rather than
    // returning empty text, and the honest answer to an agent is that the
    // snapshot is missing — not that the deck is silent. `content` is
    // untouched, and this is never a tool error.
    const registry = createExtractorRegistry();
    registry.register("gref", {
      extract: async () => {
        throw new Error("no snapshot available: disconnected");
      },
    });
    const body = await readDoc(
      createFakeSurface({
        searchCorpus: { "refs/deck.gslides": DECK_REF },
        extraction: { registry, cache: createExtractionCache() },
      }),
      "refs/deck.gslides"
    );
    expect(body["content"]).toBe(DECK_REF);
    expect(body["extractedText"]).toBeUndefined();
    expect(body["extractionUnavailable"]).toBe("extraction_failed");
  });

  it("a host with no gref extractor serves the pre-snapshot envelope", async () => {
    const body = await readDoc(
      createFakeSurface({
        searchCorpus: { "refs/deck.gslides": DECK_REF },
        extraction: { registry: createExtractorRegistry(), cache: createExtractionCache() },
      }),
      "refs/deck.gslides"
    );
    expect(body["content"]).toBe(DECK_REF);
    expect(body["extractedText"]).toBeUndefined();
  });

  it("ordinary markdown never reaches the seam", async () => {
    const extract = vi.fn(async () => ({ text: "should not be consulted" }));
    const registry = createExtractorRegistry();
    registry.register("gref", { extract });
    const body = await readDoc(
      createFakeSurface({
        searchCorpus: { "notes.md": "# Notes" },
        extraction: { registry, cache: createExtractionCache() },
      }),
      "notes.md"
    );
    expect(body["content"]).toBe("# Notes");
    expect(body["extractedText"]).toBeUndefined();
    expect(extract).not.toHaveBeenCalled();
  });

  it("re-reading after the deck changes returns the NEW text — no content-hash pinning", async () => {
    // The pointer's bytes are identical across both reads; only the deck
    // changed. Without POINTER_FORMATS exempting `gref` from the seam's
    // content-addressed cache, this would answer the old text forever.
    let words = "the old words";
    const surface = createFakeSurface({
      searchCorpus: { "refs/deck.gslides": DECK_REF },
      extraction: grefSeam(() => words),
    });
    expect((await readDoc(surface, "refs/deck.gslides"))["extractedText"]).toBe("the old words");
    words = "the new words";
    expect((await readDoc(surface, "refs/deck.gslides"))["extractedText"]).toBe("the new words");
  });
});

// ---------------------------------------------------------------------------
// Issue #232 — an agent's read is the agent's "open".
//
// The gref extractor is CACHE-ONLY by design (#228): it never exports, so
// until the host is TOLD a reference was opened, a daemon no browser talks to
// warms nothing and answers `extractionUnavailable` forever. read_doc now
// calls `McpSurface.warmExtraction` on the pointer branch to say so.
//
// What is asserted here is the ADAPTER's half only — that the hook fires
// exactly once, on hit AND on miss, with the pointer bytes, strictly after
// extraction has answered, and that nothing about the read is delayed, changed
// or failed by it (including by a hook that throws, which the contract forbids
// and the adapter survives anyway). Every negative case below WIRES the hook,
// so an empty `warmCalls` proves the gate ran rather than proving the surface
// had no hook.
// ---------------------------------------------------------------------------
describe("read_doc warms the snapshot it just read (issue #232)", () => {
  it("a HIT warms once with the pointer content, and still serves extractedText", async () => {
    const surface = createFakeSurface({
      searchCorpus: { "refs/deck.gslides": DECK_REF },
      extraction: grefSeam(() => "Roadmap\nMigration timeline"),
      warmExtraction: {},
    });
    const body = await readDoc(surface, "refs/deck.gslides");
    expect(body["extractedText"]).toBe("Roadmap\nMigration timeline");
    expect(surface.warmCalls).toEqual([
      { workspaceId: WS_ID, path: "refs/deck.gslides", content: DECK_REF },
    ]);
  });

  it("a MISS warms too — that is the case the warm exists FOR", async () => {
    // The cold read is the one that must schedule the export: it returns the
    // pointer this time, and the NEXT read gets the prose. A warm that only
    // fired on a hit would never break the cold-forever cycle.
    const registry = createExtractorRegistry();
    registry.register("gref", {
      extract: async () => {
        throw new Error("no snapshot available: not_snapshotted");
      },
    });
    const surface = createFakeSurface({
      searchCorpus: { "refs/deck.gslides": DECK_REF },
      extraction: { registry, cache: createExtractionCache() },
      warmExtraction: {},
    });
    const body = await readDoc(surface, "refs/deck.gslides");
    expect(body["extractionUnavailable"]).toBe("extraction_failed");
    expect(body["content"]).toBe(DECK_REF);
    expect(surface.warmCalls).toEqual([
      { workspaceId: WS_ID, path: "refs/deck.gslides", content: DECK_REF },
    ]);
  });

  it("warms AFTER extraction, never before — the answer is decided from disk", async () => {
    const order: string[] = [];
    const surface = createFakeSurface({
      searchCorpus: { "refs/deck.gslides": DECK_REF },
      extraction: grefSeam(() => {
        order.push("extract");
        return "Roadmap";
      }),
      warmExtraction: { onCall: () => order.push("warm") },
    });
    const body = await readDoc(surface, "refs/deck.gslides");
    expect(body["extractedText"]).toBe("Roadmap");
    expect(order).toEqual(["extract", "warm"]);
  });

  it("a host with NO hook reads the pointer exactly as before", async () => {
    const surface = createFakeSurface({
      searchCorpus: { "refs/deck.gslides": DECK_REF },
      extraction: grefSeam(() => "Roadmap"),
    });
    expect(surface.warmExtraction).toBeUndefined();
    const result = await readDocResult(surface, "refs/deck.gslides");
    expect(result.isError ?? false).toBe(false);
    expect(payload(result)["extractedText"]).toBe("Roadmap");
  });

  it("a hook that THROWS never costs the agent the answer", async () => {
    const surface = createFakeSurface({
      searchCorpus: { "refs/deck.gslides": DECK_REF },
      extraction: grefSeam(() => "Roadmap"),
      warmExtraction: { throws: true },
    });
    const result = await readDocResult(surface, "refs/deck.gslides");
    expect(result.isError ?? false).toBe(false);
    const body = payload(result);
    expect(body["content"]).toBe(DECK_REF);
    expect(body["extractedText"]).toBe("Roadmap");
    expect(surface.warmCalls).toHaveLength(1);
  });

  it("ordinary markdown never warms", async () => {
    const surface = createFakeSurface({
      searchCorpus: { "notes.md": "# Notes" },
      extraction: grefSeam(() => "should not be consulted"),
      warmExtraction: {},
    });
    expect((await readDoc(surface, "notes.md"))["content"]).toBe("# Notes");
    expect(surface.warmCalls).toEqual([]);
  });

  it("a pointer with NO gref extractor registered never warms (the hasExtractor gate)", async () => {
    // Pointer FORMAT alone is not enough: with no extractor there is nothing
    // to warm a snapshot for, and the read is the pre-#147 envelope.
    const surface = createFakeSurface({
      searchCorpus: { "refs/deck.gslides": DECK_REF },
      extraction: { registry: createExtractorRegistry(), cache: createExtractionCache() },
      warmExtraction: {},
    });
    const body = await readDoc(surface, "refs/deck.gslides");
    expect(body["content"]).toBe(DECK_REF);
    expect(body["extractedText"]).toBeUndefined();
    expect(surface.warmCalls).toEqual([]);
  });

  it("a BINARY doc never warms — the warm is the Google reference's, not extraction's", async () => {
    const bytes = fixtureDocBytes("Q3 Report", "revenue grew in the third quarter");
    const registry = createExtractorRegistry();
    registry.register("docx", createFixtureExtractor());
    const surface = createFakeSurface({
      binaryRead: {
        encoding: "binary",
        path: "report.docx",
        bytes,
        byteSize: bytes.byteLength,
        versionId: "v-bin",
        contentHash: binaryContentHash(bytes),
      },
      extraction: { registry, cache: createExtractionCache() },
      warmExtraction: {},
    });
    const body = await readDoc(surface, "report.docx");
    expect(body["extractedText"]).toBe("revenue grew in the third quarter");
    expect(surface.warmCalls).toEqual([]);
  });
});
