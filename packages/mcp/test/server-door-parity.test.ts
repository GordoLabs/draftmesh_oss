// Issue #1181 (specs/mcp-door-parity-design.md): refusals that name what they
// refuse, the local `whoami` posture, and `list_people`'s agent `path` rule.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createDraftmeshMcpServer, describeUnknownTool, nameWhatWasNotFound } from "../src/server.js";
import type { McpServerOptions } from "../src/server.js";
import type { McpSurface, McpWhoami } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";

async function withClient<T>(
  surface: McpSurface,
  fn: (client: Client) => Promise<T>,
  opts: McpServerOptions = {}
): Promise<T> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" }, opts);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "Aria", version: "1" });
  await Promise.all([server.connect(s), client.connect(c)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function text(result: unknown): string {
  const first = (result as CallToolResult).content[0];
  if (first?.type !== "text") throw new Error("expected a text block");
  return first.text;
}

const LOCAL_WHOAMI: McpWhoami = {
  principal: { principalId: "agent-from-surface", displayName: "surface guess", kind: "agent" },
  credential: "local",
  onBehalfOf: { principalId: "p-maya", displayName: "Maya", kind: "user" },
  grants: [{ workspaceId: WS_ID, docPath: "*", capability: "edit", decide: false }],
  note: "local",
};

describe("unknown tools", () => {
  it("says whether the name is a DraftMesh tool this door does not offer", async () => {
    await withClient(createFakeSurface(), async (client) => {
      const known = (await client.callTool({ name: "whoami", arguments: {} })) as CallToolResult;
      expect(known.isError).toBe(true);
      expect(text(known)).toBe(
        "`whoami` is a DraftMesh tool this door does not offer to this connection. tools/list names the tools it offers."
      );
      const unknown = (await client.callTool({ name: "get_task", arguments: {} })) as CallToolResult;
      expect(text(unknown)).toBe("`get_task` is not a DraftMesh tool. tools/list names the tools this door offers.");
    });
  });

  it("leaves every other SDK tool error alone", () => {
    expect(describeUnknownTool("Tool x disabled", new Set(["x"]))).toBe("Tool x disabled");
  });
});

describe("not_found names the caller's own arguments", () => {
  const notFound: CallToolResult = {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ code: "not_found", action: "not_found", message: "Not found", retryable: false }) }],
  };

  it("names marker, path and workspace, most specific first", () => {
    const named = nameWhatWasNotFound(notFound, { workspaceId: "w1", path: "a.md", markerId: "m1", text: "x" });
    expect(JSON.parse(text(named))).toEqual({
      code: "not_found",
      action: "not_found",
      message: "Not found: marker m1, path a.md, workspace w1.",
      retryable: false,
    });
  });

  it("leaves success, other codes and argument-less calls untouched", () => {
    const ok: CallToolResult = { content: [{ type: "text", text: "{}" }] };
    expect(nameWhatWasNotFound(ok, { workspaceId: "w1" })).toBe(ok);
    const forbidden: CallToolResult = {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ code: "forbidden", message: "No" }) }],
    };
    expect(nameWhatWasNotFound(forbidden, { workspaceId: "w1" })).toBe(forbidden);
    expect(nameWhatWasNotFound(notFound, {})).toBe(notFound);
  });
});

describe("local whoami", () => {
  it("reports the identity the server stamps on writes, as OAuth does", async () => {
    const surface = Object.assign(createFakeSurface(), { whoami: async () => ({ ok: true as const, value: LOCAL_WHOAMI }) });
    const who = await withClient(
      surface,
      async (client) => JSON.parse(text(await client.callTool({ name: "whoami", arguments: {} }))) as McpWhoami,
      { agentIdentity: { name: "Aria", principalId: "agent-aria" } }
    );
    expect(who.credential).toBe("local");
    expect(who.principal).toEqual({ principalId: "agent-aria", displayName: "Aria", kind: "agent" });
    expect(who.onBehalfOf).toEqual(LOCAL_WHOAMI.onBehalfOf);
  });
});

describe("list_people schema", () => {
  it("tells an agent its credential needs the document path", async () => {
    const surface = Object.assign(createFakeSurface(), {
      listPeople: async () => ({ ok: true as const, value: { people: [] } }),
    });
    const tool = await withClient(surface, async (client) =>
      (await client.listTools()).tools.find((t) => t.name === "list_people")
    );
    const path = (tool?.inputSchema.properties as Record<string, { description?: string }>)["path"];
    expect(path?.description).toBe("Document path; required for agent credentials.");
  });
});
