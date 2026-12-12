// ---------------------------------------------------------------------------
// search_docs (SEARCH-001 Phase A) as an MCP tool.
//
// The RANKING and matching rules are the engine's, pinned by
// packages/engine/test/search.test.ts. What is asserted here is the adapter's
// half: the tool is advertised, its schema is closed, it resolves the store
// WORKSPACE-grained (so a doc-scoped grant fails closed exactly as it does for
// list_docs), it passes the parsed body straight through without re-validating
// it, and every engine failure reaches the agent as the shared error envelope.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { SearchHit, SearchResponsePage } from "@draftmesh/contracts";
import type { SemanticSearcher } from "@draftmesh/engine/docs/search";
import { createExtractionCache, createExtractorRegistry } from "@draftmesh/engine/docs/extract";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID, type FakeSurface } from "./fake-surface.js";

const CORPUS: Record<string, string> = {
  "notes/api-spec.md": "The API spec covers auth. The API is versioned.",
  "notes/meeting.md": "We discussed the api and then lunch.",
  "archive/old.md": "Nothing relevant here.",
};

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

function payload(result: CallToolResult): unknown {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") throw new Error("expected a text block");
  return JSON.parse(first.text);
}

async function search(
  surface: FakeSurface,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  return withClient(
    surface,
    async (client) =>
      (await client.callTool({
        name: "search_docs",
        arguments: { workspaceId: WS_ID, ...args },
      })) as CallToolResult
  );
}

describe("search_docs registration", () => {
  it("is advertised as a read tool with a closed schema", async () => {
    const tool = await withClient(createFakeSurface(), async (client) =>
      (await client.listTools()).tools.find((t) => t.name === "search_docs")
    );
    expect(tool).toBeDefined();
    expect(
      (tool!.inputSchema as { additionalProperties?: unknown }).additionalProperties
    ).toBe(false);
    // The reserved third mode must be DESCRIBED, or an agent will read the
    // enum, call it, and treat the refusal as a bug rather than a not-yet.
    expect(JSON.stringify(tool)).toContain("semantic");
  });
});

describe("search_docs name mode", () => {
  it("ranks path matches and never reads a document", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await search(surface, { query: "apispec", mode: "name", verbose: true });
    expect(result.isError).toBeFalsy();
    const page = payload(result) as SearchResponsePage;
    expect(page.mode).toBe("name");
    expect(page.truncated).toBe(false);
    expect(page.hits.map((h) => h.path)).toEqual(["notes/api-spec.md"]);
    // Name mode is path-only by construction — the hit carries no content-derived
    // field, which is the observable proof that read() was never called.
    const hit = page.hits[0] as SearchHit;
    expect(hit.score).toBeGreaterThan(0);
    expect(hit.snippet).toBeUndefined();
    expect(hit.offset).toBeUndefined();
    expect(hit.matchCount).toBeUndefined();
  });

  it("honours limit and reports truncation", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await search(surface, { query: "md", mode: "name", limit: 1 });
    const page = payload(result) as SearchResponsePage;
    expect(page.hits).toHaveLength(1);
    expect(page.truncated).toBe(true);
  });
});

describe("search_docs text mode", () => {
  it("returns a snippet, an offset and a match count, best first", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await search(surface, { query: "api", mode: "text", verbose: true });
    const page = payload(result) as SearchResponsePage;
    expect(page.mode).toBe("text");
    // Two mentions outrank one, so the spec sorts above the meeting note.
    expect(page.hits.map((h) => h.path)).toEqual(["notes/api-spec.md", "notes/meeting.md"]);
    const top = page.hits[0] as SearchHit;
    expect(top.matchCount).toBe(2);
    expect(top.offset).toBe(CORPUS["notes/api-spec.md"]!.indexOf("API"));
    expect(top.snippet).toContain("API spec covers auth");
    // The offset indexes the content read_doc returns, so it points AT the match.
    expect(
      CORPUS["notes/api-spec.md"]!.slice(top.offset!, top.offset! + 3).toLowerCase()
    ).toBe("api");
  });

  it("ANDs the terms of a multi-word query", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await search(surface, { query: "api lunch", mode: "text" });
    const page = payload(result) as SearchResponsePage;
    expect(page.hits.map((h) => h.path)).toEqual(["notes/meeting.md"]);
  });
});

describe("search_docs semantic mode (SEARCH-001 Phase C)", () => {
  interface Seen {
    workspaceId: string;
    query: string;
    limit: number;
    /** Paths the searcher could see through the store it was handed. */
    visible: string[];
  }

  // The same recording-stub shape the /v1 route test uses
  // (apps/daemon/test/docs/search-route.test.ts): deliberately UN-truncated
  // and unsorted, because sorting and cutting to `limit` are searchDocs' job.
  function makeRecordingSearcher(seen: Seen[]): SemanticSearcher {
    return {
      async search({ source, workspaceId, query, limit }) {
        const page = await source.list({ pageSize: 500, cursor: null });
        if (!page.ok) return page;
        const visible = page.value.docs.map((d) => d.path);
        seen.push({ workspaceId, query, limit, visible });
        return {
          ok: true,
          value: {
            hits: visible.map((path, i) => ({
              path,
              score: (i + 1) / 10,
              snippet: `about ${path}`,
              offset: i,
            })),
          },
        };
      },
    };
  }

  it("advertises semantic as available when the surface carries a searcher", async () => {
    const seen: Seen[] = [];
    const surface = createFakeSurface({
      searchCorpus: CORPUS,
      semantic: makeRecordingSearcher(seen),
    });
    const tool = await withClient(surface, async (client) =>
      (await client.listTools()).tools.find((t) => t.name === "search_docs")
    );
    expect(JSON.stringify(tool)).not.toContain("not available");
    expect(JSON.stringify(tool)).toContain("meaning");
  });

  it("answers with the searcher's hits, ranked and shaped by the engine", async () => {
    // The /v1 route's own semantic test makes the same three claims over the
    // same searchDocs call — this is the tool-vs-route parity bar.
    const seen: Seen[] = [];
    const surface = createFakeSurface({
      searchCorpus: CORPUS,
      semantic: makeRecordingSearcher(seen),
    });
    const result = await search(surface, { query: "how is auth versioned", mode: "semantic", verbose: true });
    expect(result.isError).toBeFalsy();
    const page = payload(result) as SearchResponsePage;
    expect(page.mode).toBe("semantic");
    // Highest score first — the engine sorted, the stub did not.
    expect(page.hits[0]!.score).toBeGreaterThan(page.hits[page.hits.length - 1]!.score);
    for (const hit of page.hits) {
      expect(hit.snippet).toBe(`about ${hit.path}`);
      expect(hit.offset).toBeDefined();
    }
  });

  it("hands the searcher the call's workspace id and the RESOLVED store", async () => {
    const seen: Seen[] = [];
    const surface = createFakeSurface({
      searchCorpus: CORPUS,
      semantic: makeRecordingSearcher(seen),
    });
    await search(surface, { query: "auth", mode: "semantic", limit: 7 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.workspaceId).toBe(WS_ID);
    expect(seen[0]!.limit).toBe(7);
    // Visibility is the resolved store's — the same workspace-grained
    // resolution name/text mode gets, so every scoping decorator applies.
    expect(seen[0]!.visible.sort()).toEqual(Object.keys(CORPUS).sort());
    expect(surface.resolveCalls).toEqual([{ workspaceId: WS_ID, ctx: {} }]);
  });

  it("forwards retryable model startup verbatim rather than reading it as no-match", async () => {
    const surface = createFakeSurface({
      searchCorpus: CORPUS,
      semantic: {
        search: async () => ({
          ok: true,
          value: { hits: [], indexing: true, reason: "model_loading" as const },
        }),
      },
    });
    const result = await search(surface, { query: "auth", mode: "semantic" });
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toMatchObject({
      mode: "semantic",
      hits: [],
      indexing: true,
      reason: "model_loading",
    });
  });

  it("preserves a warm-up retry delay in a retryable transient envelope", async () => {
    const surface = createFakeSurface({
      searchCorpus: CORPUS,
      semantic: {
        search: async () => ({
          ok: false,
          error: {
            code: "server_error" as const,
            detail: "Semantic search model is restarting; retry in 5 seconds.",
          },
        }),
      },
    });

    const result = await search(surface, { query: "auth", mode: "semantic" });
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({
      code: "server_error",
      action: "retry_transient",
      retryable: true,
      detail: "Semantic search model is restarting; retry in 5 seconds.",
    });
  });
});

describe("search_docs failure modes", () => {
  it("refuses semantic mode with the shared bad_request envelope", async () => {
    // Not a silent downgrade to a text scan: an agent that asked for
    // meaning-matching must not be handed substring hits and told they are it.
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await search(surface, { query: "auth policy", mode: "semantic" });
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({
      code: "bad_request",
      action: "fix_request",
      retryable: false,
      detail: "semantic search is not available",
    });
  });

  it("rejects an unknown key and an unknown mode at the schema", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    for (const args of [
      { query: "api", mode: "text", unknownKey: 1 },
      { query: "api", mode: "vibes" },
      { query: "api", mode: "text", limit: 201 },
      { query: "api" },
    ]) {
      const result = await search(surface, args);
      expect(result.isError, `${JSON.stringify(args)} was accepted`).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain("Input validation error");
    }
    // Schema rejection precedes resolution — no store is reached.
    expect(surface.resolveCalls).toEqual([]);
  });

  it("leaves query validation to the engine rather than duplicating it", async () => {
    // A whitespace-only query passes `.min(1)` at the schema and is rejected by
    // searchDocs on the TRIMMED string. Two validators would disagree here.
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await search(surface, { query: "   ", mode: "text" });
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({
      code: "bad_request",
      detail: "query must not be empty",
    });
  });

  it("fails closed on an unknown workspace, workspace-grained", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await withClient(
      surface,
      async (client) =>
        (await client.callTool({
          name: "search_docs",
          arguments: { workspaceId: "nope", query: "api", mode: "text" },
        })) as CallToolResult
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "not_found", retryable: false });
    // No docPath/docOp: search is workspace-grained like list_docs, so a
    // document-scoped grant gets that same not_found instead of a store.
    expect(surface.resolveCalls).toEqual([{ workspaceId: "nope", ctx: {} }]);
  });
});

describe("search_docs never warms a Google snapshot (issue #232)", () => {
  // The warm hook is read_doc's alone. A sweep touches every document in the
  // workspace, so warming from here would turn one text search into a Drive
  // export per reference — the property apps/daemon's snapshot-warm-path test
  // pins on the daemon side, pinned here at the adapter that owns the hook.
  const POINTER = JSON.stringify({
    url: "https://docs.google.com/presentation/d/deck-1/edit",
    doc_id: "deck-1",
  });

  it("sweeps a .gdoc pointer with a gref extractor registered and warms nothing", async () => {
    const registry = createExtractorRegistry();
    registry.register("gref", { extract: async () => ({ text: "Roadmap" }) });
    const surface = createFakeSurface({
      searchCorpus: { "notes/plain.md": "nothing here", "refs/deck.gdoc": POINTER },
      extraction: { registry, cache: createExtractionCache() },
      warmExtraction: {},
    });
    const result = await search(surface, { query: "presentation", mode: "text" });
    const page = payload(result) as SearchResponsePage;
    // The sweep really did reach the pointer document …
    expect(page.hits.map((h) => h.path)).toEqual(["refs/deck.gdoc"]);
    // … and still asked for no warm.
    expect(surface.warmCalls).toEqual([]);
  });
});
