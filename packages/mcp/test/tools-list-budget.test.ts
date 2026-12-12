import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { CLOUD_TOOLS_LIST_BUDGET_BYTES } from "../src/registry.js";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { hostedSurfaces } from "./helpers/hosted-surfaces.js";

/**
 * These are the three surfaces built by cloud/agent-mcp.ts — the only door
 * there is since #1407 deleted the local daemon door and its stdio shim.
 */
const cloudSurfaces: Record<string, McpSurface> = hostedSurfaces();

async function toolsList(surface: McpSurface): Promise<{ tools: Tool[] }> {
  const server = createDraftmeshMcpServer(surface, { name: "budget-fixture", version: "1" });
  const client = new Client({ name: "budget-fixture", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return await client.listTools();
  } finally {
    await client.close();
    await server.close();
  }
}

function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function toolTable(name: string, tools: Tool[], total: number, budget: number): string {
  const rows = tools
    .map((tool) => ({ name: tool.name, bytes: byteSize(tool) }))
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  const width = Math.max("tool".length, ...rows.map((row) => row.name.length));
  return [
    `${name}: ${total} B (budget ${budget} B)`,
    `${"tool".padEnd(width)}  bytes`,
    `${"-".repeat(width)}  -----`,
    ...rows.map((row) => `${row.name.padEnd(width)}  ${String(row.bytes).padStart(5)}`),
  ].join("\n");
}

describe("tools/list wire budgets", () => {
  it("keeps every cloud posture within budget", async () => {
    const samples = new Map<string, { tools: Tool[] }>();
    for (const [name, surface] of Object.entries(cloudSurfaces)) {
      samples.set(name, await toolsList(surface));
    }

    const failures: string[] = [];
    for (const [name, sample] of samples) {
      const total = byteSize(sample);
      const budget = (CLOUD_TOOLS_LIST_BUDGET_BYTES as Record<string, number>)[name];
      expect(budget, `${name}: no pinned budget`).toBeDefined();
      if (budget === undefined) continue;
      if (total > budget) failures.push(toolTable(name, sample.tools, total, budget));
      for (const tool of sample.tools) {
        expect(tool.description?.length, `${name}: ${tool.name}`).toBeLessThanOrEqual(300);
      }
    }

    expect(failures, failures.join("\n\n")).toEqual([]);
  });

  // ADR-041 D4's 12,000 B target, as product/decisions/2026-11-21-mcp-tool-list-budget.md
  // records it (#943). Two postures are OVER it on the record, not by drift,
  // until that record's tool merges (U3: six workspace-link tools into
  // manage_workspace_links, about 1,891 B; read_doc_version into read_doc,
  // about 296 B) land after its window closes:
  //   - the OAuth connector;
  //   - the WIDEST standing agent ('*' edit + a document decide grant). Since
  //     #707 D4 a '*' rung also lists list_docs, read_workspace_map,
  //     query_markers and search_docs; the fixture used to model a
  //     document-grant-only agent and hid it (round-3 review of read_inbox:
  //     14,063 B on main before read_inbox, 14,161 B after, through the real
  //     hosted door). The merges bring it to about 11,974 B.
  // Every other posture, the document-grants standing agent included, is at
  // or under it. When a known-over posture drops under, this case fails on
  // purpose: update the record and these pins together.
  it("states the 12,000 B target per posture, with the connector and the widest standing agent known over it", async () => {
    const TARGET = 12_000;
    // Phase 4: the four decision tools put the document-grants agent over too.
    const KNOWN_OVER = new Set(["OAuth connector", "standing agent", "standing agent, document grants"]);
    for (const [name, surface] of Object.entries(cloudSurfaces)) {
      const total = byteSize(await toolsList(surface));
      if (KNOWN_OVER.has(name)) expect(total, name).toBeGreaterThan(TARGET);
      else expect(total, name).toBeLessThanOrEqual(TARGET);
    }
  });
});
