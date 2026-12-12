// ---------------------------------------------------------------------------
// Issue #142 acceptance, end to end: with a fixture extractor registered for
// the real "docx" descriptor row, a binary document's extracted text is
// findable through search (text AND semantic, on both the /v1 route and the
// MCP door, from ONE extraction singleton) and returned by read_doc — while a
// corrupt binary doc degrades to `extractionUnavailable` without failing any
// sweep or tool call.
//
// The hosted host over a real socket, content seeded as sync-ref commits; only the
// embedder is a deterministic toy (repo convention — the real one downloads
// ~23MB of weights) and the index store is in-memory.
//
// The MCP `read_doc` / `search_docs` halves rode the local daemon's `/v1/mcp`
// door, deleted in #1407; the MCP server's own extraction handling is pinned
// in packages/mcp/test/server-extract.test.ts.
// ---------------------------------------------------------------------------

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SearchResponsePage } from "@draftmesh/contracts";
import {
  createExtractionCache,
  createExtractorRegistry,
} from "@draftmesh/engine/docs/extract";
import {
  createSemanticSearcher,
  type Embedder,
  type EmbeddingIndexStore,
  type StoredIndex,
} from "@draftmesh/engine/docs/semantic-index";
import {
  createFixtureExtractor,
  corruptDocBytes,
  fixtureDocBytes,
} from "../../../test/helpers/fixture-extractor.js";
import { startHostedTestHost, type HostedTestHost } from "../../../test/daemon/hosted-helpers.js";

const REPORT_BYTES = fixtureDocBytes("Q3 Report", "revenue grew in the third quarter");

let host: HostedTestHost;
let workspaceId: string;
let searcher: ReturnType<typeof createSemanticSearcher>;

/** Bag-of-words embedder over a fixed vocabulary — ranking is arithmetic. */
const VOCAB = ["revenue", "quarter", "widget", "pipeline"];
const toyEmbedder: Embedder = {
  modelId: "toy-v1",
  async embed(texts: string[]): Promise<Float32Array[]> {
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

function memoryIndexStore(): EmbeddingIndexStore {
  const indexes = new Map<string, StoredIndex>();
  return {
    async load(ws) {
      return indexes.get(ws) ?? null;
    },
    async save(ws, index) {
      indexes.set(ws, index);
    },
  };
}

async function v1Search(body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  const res = await host.client("POST", `/v1/workspaces/${workspaceId}/search`, body);
  return { status: res.status, body: await res.json() };
}

beforeAll(async () => {
  // Content lands as sync-ref commits once the host is up.
  const seeds: Array<[string, string | Uint8Array]> = [];
  seeds.push(["notes.md", "# Notes\n\nThe widget pipeline.\n"]);
  seeds.push(["report.docx", Buffer.from(REPORT_BYTES)]);
  seeds.push(["broken.docx", Buffer.from(corruptDocBytes())]);

  // The process singleton, exactly as an entrypoint composes it — one
  // registry + cache shared by the semantic sweep, the text sweep and MCP.
  const registry = createExtractorRegistry();
  registry.register("docx", createFixtureExtractor());
  const extraction = { registry, cache: createExtractionCache() };
  searcher = createSemanticSearcher({
    embedder: toyEmbedder,
    indexStore: memoryIndexStore(),
    extraction,
  });

  host = await startHostedTestHost({ semantic: searcher, extraction });
  workspaceId = await host.createWorkspace("Extraction");
  for (const [docPath, content] of seeds) await host.seedDoc(workspaceId, docPath, content);
});

afterAll(async () => {
  await searcher.settle();
  await host.close();
});

describe("text mode", () => {
  it("finds the binary doc via extracted text on /v1: snippet + matchCount, no offset", async () => {
    const route = await v1Search({ query: "revenue", mode: "text" });
    expect(route.status).toBe(200);
    const page = route.body as SearchResponsePage;
    expect(page.hits.map((h) => h.path)).toEqual(["report.docx"]);
    expect(page.hits[0]).toMatchObject({
      snippet: "revenue grew in the third quarter",
      matchCount: 1,
    });
    expect(page.hits[0]).not.toHaveProperty("offset");
  });

  it("the corrupt doc is skipped, never an error", async () => {
    const route = await v1Search({ query: "pipeline", mode: "text" });
    expect(route.status).toBe(200);
    const page = route.body as SearchResponsePage;
    expect(page.hits.map((h) => h.path)).toEqual(["notes.md"]);
  });
});

describe("semantic mode", () => {
  it("finds the binary doc after the index builds — hit carries snippet, no offset", async () => {
    const cold = await v1Search({ query: "revenue this quarter", mode: "semantic" });
    expect(cold.status).toBe(200);
    // The cold query answered immediately and started the build behind it.
    await searcher.settle();
    const warm = await v1Search({ query: "revenue this quarter", mode: "semantic" });
    expect(warm.status).toBe(200);
    const page = warm.body as SearchResponsePage;
    const hit = page.hits.find((h) => h.path === "report.docx");
    expect(hit).toBeDefined();
    expect(hit?.snippet).toBe("revenue grew in the third quarter");
    expect(hit).not.toHaveProperty("offset");
  });
});
