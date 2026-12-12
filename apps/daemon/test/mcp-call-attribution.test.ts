/**
 * Issue #1003: every MCP request names its JSON-RPC method and, for a
 * tools/call, its tool — closed sets, because both become metric labels.
 * The second half drives the real transport through `serveMcpOverHttp`, so a
 * future SDK that stops dispatching through `onmessage` fails here.
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { McpSurface } from "@draftmesh/mcp";
import { MCP_PROTOCOL_VERSION } from "@draftmesh/mcp";
import { mcpAttribution, noteMcpMessage } from "../src/mcp/call-attribution.js";
import type { McpCallAttribution } from "../src/mcp/call-attribution.js";
import { serveMcpOverHttp } from "../src/mcp/route.js";

function noted(...messages: unknown[]): McpCallAttribution | undefined {
  const req = {} as http.IncomingMessage;
  for (const m of messages) noteMcpMessage(req, m);
  return mcpAttribution(req).mcp;
}

describe("noteMcpMessage (#1003)", () => {
  it("names a spec method, and a registered tool for tools/call", () => {
    expect(noted({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).toEqual({ method: "initialize" });
    expect(noted({ jsonrpc: "2.0", method: "notifications/initialized" })).toEqual({
      method: "notifications/initialized",
    });
    expect(noted({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_doc", arguments: {} } })).toEqual({
      method: "tools/call",
      tool: "read_doc",
    });
  });

  it("collapses anything outside the closed sets, so a caller cannot mint a label", () => {
    expect(noted({ jsonrpc: "2.0", id: 1, method: "x/ws-01JQ7ZK4XW8TQ2N5HB3RVMCF6D" })).toEqual({ method: "other" });
    expect(noted({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tenant-123" } })).toEqual({
      method: "tools/call",
      tool: "unknown",
    });
    expect(noted({ jsonrpc: "2.0", id: 1, method: "tools/call" })).toEqual({ method: "tools/call", tool: "unknown" });
  });

  it("ignores responses and junk, and reads any second call as a batch", () => {
    expect(noted({ jsonrpc: "2.0", id: 1, result: {} }, null, "x", 7)).toBeUndefined();
    expect(
      noted(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_doc" } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "save_doc" } }
      )
    ).toEqual({ method: "batch" });
    expect(
      noted({ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" })
    ).toEqual({ method: "batch" });
  });
});

describe("serveMcpOverHttp attribution (#1003)", () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server !== null) {
      server.closeAllConnections();
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
  });

  async function serve(): Promise<{ port: number; seen: Array<McpCallAttribution | undefined> }> {
    const seen: Array<McpCallAttribution | undefined> = [];
    const surface = {
      listWorkspaces: async () => ({ ok: true as const, value: [] }),
    } as unknown as McpSurface;
    server = http.createServer((req, res) => {
      res.once("finish", () => seen.push(mcpAttribution(req).mcp));
      void serveMcpOverHttp(req, res, surface, {});
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    return { port: (server.address() as AddressInfo).port, seen };
  }

  async function post(port: number, body: unknown): Promise<number> {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify(body),
    });
    await res.text();
    return res.status;
  }

  it("records the method and tool the transport dispatched", async () => {
    const { port, seen } = await serve();
    await post(port, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });
    expect(await post(port, { jsonrpc: "2.0", method: "notifications/initialized" })).toBe(202);
    await post(port, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_workspaces", arguments: {} } });
    await post(port, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "no_such_tool", arguments: {} } });

    expect(seen).toEqual([
      { method: "initialize" },
      { method: "notifications/initialized" },
      { method: "tools/call", tool: "list_workspaces" },
      { method: "tools/call", tool: "unknown" },
    ]);
  });
});
