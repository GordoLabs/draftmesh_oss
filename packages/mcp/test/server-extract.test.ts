// Issue #142 — extracted text through the MCP door.
//
// On a host that wired the extraction seam, read_doc serves the #139 bounded
// metadata envelope PLUS exactly one of `extractedText` (+ title/truncated
// flags) or `extractionUnavailable` — never bytes, never base64, never a tool
// error for a failed extraction. search_docs mode "text" finds a binary doc
// through the same seam, with snippet + matchCount and no offset. A host with
// NO seam keeps the bare #139 envelope (pinned by server-binary-doc.test.ts).

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { binaryContentHash } from "@draftmesh/engine/docs/content-hash";
import {
  createExtractionCache,
  createExtractorRegistry,
  type DocTextExtraction,
} from "@draftmesh/engine/docs/extract";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";
import {
  createFixtureExtractor,
  corruptDocBytes,
  fixtureDocBytes,
} from "../../../test/helpers/fixture-extractor.js";

const REPORT_BYTES = fixtureDocBytes("Q3 Report", "revenue grew in the third quarter");

function fixtureSeam(): DocTextExtraction {
  const registry = createExtractorRegistry();
  registry.register("docx", createFixtureExtractor());
  return { registry, cache: createExtractionCache() };
}

function emptySeam(): DocTextExtraction {
  return { registry: createExtractorRegistry(), cache: createExtractionCache() };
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

function payload(result: CallToolResult): unknown {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") {
    throw new Error("expected a text content block");
  }
  return JSON.parse(first.text);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

describe("read_doc with the extraction seam wired", () => {
  it("serves extracted text and title on the metadata envelope — still no bytes", async () => {
    const surface = createFakeSurface({
      searchCorpus: { "report.docx": REPORT_BYTES },
      extraction: fixtureSeam(),
    });
    const result = await withClient(surface, (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "report.docx" })
    );
    expect(payload(result)).toEqual({
      path: "report.docx",
      encoding: "binary",
      byteSize: REPORT_BYTES.byteLength,
      versionId: "v-bin",
      contentHash: binaryContentHash(REPORT_BYTES),
      extractedText: "revenue grew in the third quarter",
      extractedTitle: "Q3 Report",
    });
  });

  it("issue #147: a .gdoc keeps its pointer content AND carries the snapshot as extractedText", async () => {
    const pointer = JSON.stringify({
      url: "https://docs.google.com/document/d/file-1/edit",
      doc_id: "file-1",
      draftmesh: { metadata: { title: "Q3 Plan" } },
    });
    const registry = createExtractorRegistry();
    registry.register("gref", {
      async extract() {
        return { text: "Q3 Plan\n\n# Snapshot body", title: "Q3 Plan" };
      },
    });
    const surface = createFakeSurface({
      searchCorpus: { "refs/plan.gdoc": pointer },
      extraction: { registry, cache: createExtractionCache() },
    });
    const result = await withClient(surface, (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "refs/plan.gdoc" })
    );
    const body = payload(result) as Record<string, unknown>;
    // The bytes on disk are still the answer to "what is this document" …
    expect(body["content"]).toBe(pointer);
    expect(body["encoding"]).toBe("text");
    // … and the referenced Google Doc's prose rides alongside it.
    expect(body["extractedText"]).toBe("Q3 Plan\n\n# Snapshot body");
    expect(body["extractedTitle"]).toBe("Q3 Plan");
  });

  it("issue #147: a degraded connector says extractionUnavailable, keeping the pointer readable", async () => {
    const pointer = JSON.stringify({ url: "https://docs.google.com/document/d/f/edit", doc_id: "f" });
    const registry = createExtractorRegistry();
    registry.register("gref", {
      async extract() {
        throw new Error("no snapshot available: auth");
      },
    });
    const surface = createFakeSurface({
      searchCorpus: { "refs/plan.gdoc": pointer },
      extraction: { registry, cache: createExtractionCache() },
    });
    const result = await withClient(surface, (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "refs/plan.gdoc" })
    );
    expect(result.isError ?? false).toBe(false);
    const body = payload(result) as Record<string, unknown>;
    expect(body["content"]).toBe(pointer);
    expect(body["extractionUnavailable"]).toBe("extraction_failed");
    expect(body).not.toHaveProperty("extractedText");
  });

  it("issue #147: a markdown doc never reaches the extraction arm", async () => {
    const surface = createFakeSurface({
      searchCorpus: { "notes.md": "# Notes\n\nplain prose" },
      extraction: fixtureSeam(),
    });
    const result = await withClient(surface, (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "notes.md" })
    );
    const body = payload(result) as Record<string, unknown>;
    expect(body).not.toHaveProperty("extractedText");
    expect(body).not.toHaveProperty("extractionUnavailable");
  });

  it("answers extractionUnavailable: no_extractor when the format has none registered", async () => {
    const surface = createFakeSurface({
      searchCorpus: { "report.docx": REPORT_BYTES },
      extraction: emptySeam(),
    });
    const result = await withClient(surface, (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "report.docx" })
    );
    expect(payload(result)).toMatchObject({
      encoding: "binary",
      extractionUnavailable: "no_extractor",
    });
    expect(payload(result)).not.toHaveProperty("extractedText");
  });

  it("answers extractionUnavailable: extraction_failed for a corrupt doc — never a tool error (I3)", async () => {
    const surface = createFakeSurface({
      searchCorpus: { "broken.docx": corruptDocBytes() },
      extraction: fixtureSeam(),
    });
    const result = await withClient(surface, (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "broken.docx" })
    );
    expect(result.isError ?? false).toBe(false);
    expect(payload(result)).toMatchObject({
      encoding: "binary",
      byteSize: corruptDocBytes().byteLength,
      contentHash: binaryContentHash(corruptDocBytes()),
      extractionUnavailable: "extraction_failed",
    });
  });

  it("leaves text documents untouched (I5)", async () => {
    const bare = await withClient(createFakeSurface(), (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "spec.md" })
    );
    const wired = await withClient(createFakeSurface({ extraction: fixtureSeam() }), (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "spec.md" })
    );
    expect(payload(wired)).toEqual(payload(bare));
  });
});

describe("search_docs mode text over a binary doc", () => {
  const CORPUS = {
    "notes.md": "# Notes\n\nnothing relevant here\n",
    "report.docx": REPORT_BYTES,
  };

  it("finds the doc through extracted text: snippet + matchCount, no offset (I6)", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS, extraction: fixtureSeam() });
    const result = await withClient(surface, (client) =>
      call(client, "search_docs", { workspaceId: WS_ID, query: "revenue", mode: "text", verbose: true })
    );
    const page = payload(result) as { hits: Record<string, unknown>[] };
    expect(page.hits.map((h) => h["path"])).toEqual(["report.docx"]);
    expect(page.hits[0]).toMatchObject({
      snippet: "revenue grew in the third quarter",
      matchCount: 1,
    });
    expect(page.hits[0]).not.toHaveProperty("offset");
  });

  it("skips the doc without error when the surface has no seam (#139 floor)", async () => {
    const surface = createFakeSurface({ searchCorpus: CORPUS });
    const result = await withClient(surface, (client) =>
      call(client, "search_docs", { workspaceId: WS_ID, query: "revenue", mode: "text" })
    );
    expect(result.isError ?? false).toBe(false);
    const page = payload(result) as { hits: unknown[] };
    expect(page.hits).toEqual([]);
  });
});
