/**
 * The diagnostics tool over MCP (OBS-003).
 *
 * `get_health` is the door the story exists for: an agent asked "why is
 * DraftMesh slow" must be able to look, not guess. What this file pins is the
 * shape of that door — conditional registration (a host that cannot serve it
 * never advertises it), a closed schema, the snapshot passed through verbatim,
 * and the read-only guidance in the initialization instructions.
 */
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  createDraftmeshMcpServer,
  MCP_DIAGNOSTIC_TOOL_NAMES,
  MCP_TOOL_NAMES,
} from "../src/server.js";
import type { McpSurface, HealthSnapshot } from "../src/surface.js";
import { createFakeSurface } from "./fake-surface.js";

const HEALTH: HealthSnapshot = {
  ok: true,
  uptime_s: 120,
  version: "0.0.0",
  apiVersion: "1",
  deviceId: "device-1",
  loop_delay_p50_ms: 1.2,
  loop_delay_max_ms: 480,
  rss_bytes: 123_456,
  heap_used_bytes: 65_536,
  external_bytes: 4_096,
  array_buffers_bytes: 2_048,
  workspaces: [{ ws: "01J0WORKSPACE0000000000000", availability: "available" }],
  in_flight: [{ op: "semantic_index_build", ws: "01J0WORKSPACE0000000000000", docs_swept: 41 }],
  counters: {
    server_errors: 2,
    slow_requests: 5,
    sink_dropped: 0,
    sink_write_failed: 0,
    beacon_dropped: 3,
    beacon_rejected: 0,
  },
  cloud_sync: { capable: true, bound_workspaces: ["01J0WORKSPACE0000000000000"] },
};

function surfaceWithDiagnostics(): McpSurface {
  return {
    ...createFakeSurface(),
    diagnostics: { health: async () => ({ ok: true, value: HEALTH }) },
  };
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
  if (first === undefined || first.type !== "text") throw new Error("expected a text block");
  return JSON.parse(first.text);
}

describe("diagnostics tools — registration", () => {
  it("registers it ONLY when the surface carries a diagnostics binding", async () => {
    const withBinding = await withClient(surfaceWithDiagnostics(), async (client) =>
      (await client.listTools()).tools.map((t) => t.name).sort()
    );
    expect(withBinding).toEqual([...MCP_TOOL_NAMES, ...MCP_DIAGNOSTIC_TOOL_NAMES].sort());

    const withoutBinding = await withClient(createFakeSurface(), async (client) =>
      (await client.listTools()).tools.map((t) => t.name)
    );
    for (const name of MCP_DIAGNOSTIC_TOOL_NAMES) expect(withoutBinding).not.toContain(name);
    expect(withoutBinding).toHaveLength(MCP_TOOL_NAMES.length);
  });

  it("makes a hand-crafted call unreachable, not merely unlisted, without a binding", async () => {
    // Not merely absent from the list: the protocol layer refuses a tool that
    // was never registered, so a client that read the name somewhere else and
    // tried it anyway still gets nothing.
    const result = (await withClient(createFakeSurface(), (client) =>
      client.callTool({ name: "get_health", arguments: {} })
    )) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("does not offer");
  });

  it("closes its input schema", async () => {
    await withClient(surfaceWithDiagnostics(), async (client) => {
      const tools = (await client.listTools()).tools;
      for (const name of MCP_DIAGNOSTIC_TOOL_NAMES) {
        const tool = tools.find((t) => t.name === name);
        expect(tool, name).toBeDefined();
        expect(tool?.inputSchema.additionalProperties, name).toBe(false);
      }
    });
  });

  it("states its purpose in the description and read-only guidance in the instructions", async () => {
    await withClient(surfaceWithDiagnostics(), async (client) => {
      const tools = (await client.listTools()).tools;
      const health = tools.find((t) => t.name === "get_health")?.description ?? "";
      expect(health).toMatch(/health.*counters/i);
      expect(client.getInstructions() ?? "").toMatch(/diagnostics are read-only/i);
    });
  });
});

describe("diagnostics tools — behavior", () => {
  it("get_health returns the host's snapshot verbatim", async () => {
    const result = await withClient(surfaceWithDiagnostics(), (client) =>
      client.callTool({ name: "get_health", arguments: {} })
    );
    expect(payload(result as CallToolResult)).toEqual(HEALTH);
  });
});
