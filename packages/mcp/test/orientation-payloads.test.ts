// ---------------------------------------------------------------------------
// Issue #999: the three orientation calls answer COMPACT rows by default.
//
// list_workspaces, list_docs and search_docs are the first calls an agent
// makes, and on 0.3.20 they cost more than the document it came to read
// (18 KB / 24 KB / 14 KB against the owner's daemon). This file pins the
// compact defaults as byte ceilings over a fixture shaped like that daemon —
// 28 workspaces carrying the real render-only writesNotice, 25 titled docs —
// so the budget is a gate rather than an aspiration (#383 D6), and pins that
// `verbose: true` still answers the full /v1-equivalent rows.
//
// The CLI reaches these through the same tools (packages/mcp/src/cli/verbs.ts),
// so the CLI and MCP doors stay byte-identical.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { createMemoryWorkspaceMapStore } from "@draftmesh/engine/docs/workspace-map";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { AGENT_SEARCH_DEFAULT_LIMIT, compactSearchPage } from "../src/read-projection.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";

/** Per-row ceilings the issue set; measured rows sit well under them. */
const WORKSPACE_ROW_CEILING_BYTES = 250;
const DOC_ROW_CEILING_BYTES = 90;
const SEARCH_RESULT_CEILING_BYTES = 3_000;

const CLOUD_NOTICE =
  "Served from your cloud sync store. DraftMesh writes only the document versions and annotations you save.";
const LOCAL_NOTICE =
  "DraftMesh writes nothing into this folder except your documents. Version history and sync state live in its own state directory, outside the folder, and no .git, sidecar or index file is ever created here.";

const ulid = (n: number): string => `01M0${String(n).padStart(22, "0")}`;

/** 28 rows like the owner's daemon: a mix of cloud and local, all noticed. */
const WORKSPACE_ROWS: WorkspaceSummary[] = Array.from({ length: 28 }, (_, i) => ({
  ws: i === 0 ? WS_ID : ulid(i),
  path: i % 2 === 0 ? `Workspace ${i}` : `/Users/maya/Projects/workspace-${i}`,
  kind: i % 3 === 0 ? ("project" as const) : null,
  state: i % 2 === 0 ? ("synced" as const) : ("local_only" as const),
  syncEnabled: i % 2 === 0,
  availability: "available" as const,
  preexistingGitDetected: i === 5,
  writesNotice: i % 2 === 0 ? CLOUD_NOTICE : LOCAL_NOTICE,
  looksLike: "page" as const,
  links: [],
}) as WorkspaceSummary);

/** 25 documents with prose that both modes of search can find. */
const CORPUS: Record<string, string> = Object.fromEntries(
  Array.from({ length: 25 }, (_, i) => [
    `specs/2026-10-${String((i % 28) + 1).padStart(2, "0")}-feature-${i}-design.md`,
    `# Feature ${i} design\n\nThe review loop for feature ${i}: an agent drafts, a person signs off, and the review lands in history.\n`,
  ])
);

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

async function callText(surface: McpSurface, name: string, args: Record<string, unknown>): Promise<string> {
  const result = (await withClient(surface, (client) => client.callTool({ name, arguments: args }))) as CallToolResult;
  expect(result.isError).toBeFalsy();
  const first = result.content[0];
  if (first === undefined || first.type !== "text") throw new Error("expected a text block");
  return first.text;
}

async function fixture(): Promise<McpSurface> {
  const map = createMemoryWorkspaceMapStore();
  await map.save(WS_ID, {
    version: 1,
    docs: Object.fromEntries(
      Object.keys(CORPUS).map((path, i) => [
        path,
        { title: `Feature ${i} design`, summary: "", summarySource: "none" as const, headings: [] },
      ])
    ),
  });
  const surface = createFakeSurface({ searchCorpus: CORPUS, workspaceMap: map });
  surface.listWorkspaces = async () => ({ ok: true, value: WORKSPACE_ROWS });
  return surface;
}

const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

describe("list_workspaces (issue #999)", () => {
  it("drops the render-only notice, looksLike and a false preexistingGitDetected, under 250 B a row", async () => {
    const text = await callText(await fixture(), "list_workspaces", {});
    const rows = JSON.parse(text) as Record<string, unknown>[];
    expect(rows).toHaveLength(WORKSPACE_ROWS.length);
    for (const row of rows) {
      expect(row).not.toHaveProperty("writesNotice");
      expect(row).not.toHaveProperty("looksLike");
      // An empty links array is a real "no links" (contract), so it stays.
      expect(row["links"]).toEqual([]);
      expect(row["ws"]).toBeTypeOf("string");
      expect(row["path"]).toBeTypeOf("string");
    }
    // A true preexistingGitDetected is information; only false is dropped.
    expect(rows[5]).toMatchObject({ preexistingGitDetected: true });
    expect(rows[4]).not.toHaveProperty("preexistingGitDetected");
    expect(bytes(text) / rows.length).toBeLessThanOrEqual(WORKSPACE_ROW_CEILING_BYTES);
    // The map-cache decoration still lands on compact rows.
    expect(rows[0]).toMatchObject({ docCount: 25 });
  });

  it("keeps non-empty links", async () => {
    const surface = await fixture();
    const link = { ws: ulid(99), relation: "part_of", direction: "parent", name: "Parent", kind: "project" };
    surface.listWorkspaces = async () => ({
      ok: true,
      value: [{ ...WORKSPACE_ROWS[1]!, links: [link] } as WorkspaceSummary],
    });
    const rows = JSON.parse(await callText(surface, "list_workspaces", {})) as Record<string, unknown>[];
    expect(rows[0]?.["links"]).toEqual([link]);
  });

  it("answers every field with verbose, at least twice the compact size", async () => {
    const surface = await fixture();
    const compact = await callText(surface, "list_workspaces", {});
    const full = await callText(surface, "list_workspaces", { verbose: true });
    const rows = JSON.parse(full) as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({ writesNotice: CLOUD_NOTICE, preexistingGitDetected: false, links: [] });
    expect(bytes(full)).toBeGreaterThan(2 * bytes(compact));
  });
});

describe("list_docs (issue #999)", () => {
  it("answers path and title only, under 90 B a row", async () => {
    const text = await callText(await fixture(), "list_docs", { workspaceId: WS_ID });
    const page = JSON.parse(text) as { docs: Record<string, unknown>[]; nextCursor: string | null };
    expect(page.docs).toHaveLength(25);
    expect(page.nextCursor).toBeNull();
    for (const doc of page.docs) expect(Object.keys(doc).sort()).toEqual(["path", "title"]);
    expect(bytes(text) / page.docs.length).toBeLessThanOrEqual(DOC_ROW_CEILING_BYTES);
  });

  it("keeps sizes and times behind verbose", async () => {
    const text = await callText(await fixture(), "list_docs", { workspaceId: WS_ID, verbose: true });
    const page = JSON.parse(text) as { docs: Record<string, unknown>[] };
    expect(page.docs[0]).toMatchObject({ byteSize: expect.any(Number), modifiedAt: expect.any(String), title: "Feature 0 design" });
  });
});

describe("search_docs (issue #999)", () => {
  it("defaults to 10 hits, rounds scores and drops offset/matchCount", async () => {
    const text = await callText(await fixture(), "search_docs", { workspaceId: WS_ID, query: "review loop", mode: "text" });
    const page = JSON.parse(text) as { hits: Record<string, unknown>[]; truncated?: boolean; mode: string };
    expect(page.mode).toBe("text");
    expect(page.hits).toHaveLength(AGENT_SEARCH_DEFAULT_LIMIT);
    // 25 matched, 10 returned: truncated is said, because hits WERE cut.
    expect(page.truncated).toBe(true);
    for (const hit of page.hits) {
      expect(hit).not.toHaveProperty("offset");
      expect(hit).not.toHaveProperty("matchCount");
      expect(hit["snippet"]).toBeTypeOf("string");
      const score = hit["score"] as number;
      expect(Math.round(score * 1000) / 1000).toBe(score);
    }
    expect(bytes(text)).toBeLessThanOrEqual(SEARCH_RESULT_CEILING_BYTES);
  });

  it("omits truncated when nothing was cut, and honours an explicit limit", async () => {
    const surface = await fixture();
    const one = JSON.parse(
      await callText(surface, "search_docs", { workspaceId: WS_ID, query: "feature-3-design", mode: "name" })
    ) as { hits: unknown[]; truncated?: boolean };
    expect(one).not.toHaveProperty("truncated");
    const all = JSON.parse(
      await callText(surface, "search_docs", { workspaceId: WS_ID, query: "review loop", mode: "text", limit: 50 })
    ) as { hits: unknown[]; truncated?: boolean };
    expect(all.hits).toHaveLength(25);
    expect(all).not.toHaveProperty("truncated");
  });

  it("answers the engine's full hit shape with verbose", async () => {
    const text = await callText(await fixture(), "search_docs", {
      workspaceId: WS_ID,
      query: "review loop",
      mode: "text",
      verbose: true,
    });
    const page = JSON.parse(text) as { hits: Record<string, unknown>[]; truncated: boolean };
    expect(page.truncated).toBe(true);
    expect(page.hits[0]).toMatchObject({ offset: expect.any(Number), matchCount: expect.any(Number) });
  });

  it("passes non-hit response fields through untouched", () => {
    const page = compactSearchPage({
      mode: "semantic",
      hits: [],
      truncated: false,
      indexing: true,
      reason: "model_loading",
    });
    expect(page).toEqual({ mode: "semantic", hits: [], indexing: true, reason: "model_loading" });
  });
});
