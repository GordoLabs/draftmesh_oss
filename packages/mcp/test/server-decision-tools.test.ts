// Phase 4 (p4-interfaces §7.2): approve_doc, rename_doc, delete_doc and
// rollback_doc — peer tools whose authority is the host's store, which answers
// a person-only act with human_required.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Annotation } from "@draftmesh/contracts";
import { createDraftmeshMcpServer, MCP_READ_TOOL_NAMES, MCP_TOOL_NAMES } from "../src/server.js";
import { createToolDefinitions } from "../src/registry.js";
import { replaySafeAgentRequest } from "../src/session-errors.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, PRINCIPAL, WS_ID } from "./fake-surface.js";
import type { FakeDecisionOptions } from "./fake-surface.js";

const DECISION_TOOLS = ["approve_doc", "rename_doc", "delete_doc", "rollback_doc"] as const;
const REMOVED_TOOLS = [
  "remember", "link_workspace", "unlink_workspace", "relate_workspace", "unrelate_workspace",
  "request_workspace_link", "withdraw_workspace_link_request", "connect_receiver", "receive_review",
  "complete_task", "read_diagnostics",
];

async function withClient<T>(surface: McpSurface, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = createDraftmeshMcpServer(surface, { name: "test", version: "1" });
  const client = new Client({ name: "release-bot", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function body(result: unknown): Record<string, unknown> {
  const block = (result as CallToolResult).content[0];
  if (block?.type !== "text") throw new Error("missing text");
  return JSON.parse(block.text) as Record<string, unknown>;
}

function surfaceWith(decisions: FakeDecisionOptions = {}) {
  return createFakeSurface({ decisions });
}

const STAMPED = {
  id: "ap-1",
  type: "approval",
  status: "open",
  author: "release-bot",
  principalId: "agent-1",
  principalKind: "agent",
  onBehalfOf: { name: "Dana", principalId: "m-dana" },
  replies: [],
  payload: { decision: "approved" },
  spliceByteOffset: 0,
} as unknown as Annotation;

const HUMAN_REQUIRED = {
  code: "human_required" as const,
  detail: "A person must approve this document: the open sign-off request r1 requires a human.",
  humanRequired: {
    source: "request" as const,
    action: "approve",
    roles: ["owner" as const, "editor" as const],
    markerId: "r1",
    requires: "human" as const,
  },
};

describe("approve_doc", () => {
  it("records an approval (default approved) and returns the stamped byline", async () => {
    const surface = surfaceWith({ approvals: [STAMPED] });
    const result = await withClient(surface, (client) =>
      client.callTool({ name: "approve_doc", arguments: { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1" } })
    );
    expect((result as CallToolResult).isError).toBeFalsy();
    expect(surface.approvalCalls).toEqual([
      { path: "spec.md", input: { decision: "approved", baseVersionId: "v-1" }, principal: PRINCIPAL },
    ]);
    expect(body(result)).toEqual({
      versionId: "v-ap",
      markerId: "ap-1",
      decision: "approved",
      resolvedRequestIds: ["r-1"],
      byline: "Approved by release-bot (agent, for Dana)",
    });
  });

  it("resolves read-rated with docOp approval_answer, like /v1", async () => {
    const surface = surfaceWith({ approvals: [STAMPED] });
    await withClient(surface, (client) =>
      client.callTool({ name: "approve_doc", arguments: { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1" } })
    );
    expect(surface.resolveCalls).toEqual([{ workspaceId: WS_ID, ctx: { docPath: "spec.md", docOp: "approval_answer" } }]);
    expect(createToolDefinitions({}).approve_doc.docOp).toBe("approval_answer");
  });

  it("passes changes_requested and the note through", async () => {
    const surface = surfaceWith({ approvals: [{ ...STAMPED, onBehalfOf: undefined } as Annotation] });
    const result = await withClient(surface, (client) =>
      client.callTool({
        name: "approve_doc",
        arguments: { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1", decision: "changes_requested", note: "fix §2" },
      })
    );
    expect(surface.approvalCalls[0]?.input).toEqual({ decision: "changes_requested", baseVersionId: "v-1", note: "fix §2" });
    expect(body(result).byline).toBe("Changes requested by release-bot (agent)");
  });

  it("re-reads the document for the stamp when the result lacks it, then falls back to the principal", async () => {
    const reread = surfaceWith({ approvals: [], rereadMarkers: [STAMPED] });
    const fromReread = await withClient(reread, (client) =>
      client.callTool({ name: "approve_doc", arguments: { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1" } })
    );
    expect(body(fromReread).byline).toBe("Approved by release-bot (agent, for Dana)");

    const none = surfaceWith({ approvals: [], rereadMarkers: [] });
    const fallback = await withClient(none, (client) =>
      client.callTool({ name: "approve_doc", arguments: { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1" } })
    );
    expect(body(fallback).byline).toBe(`Approved by ${PRINCIPAL.displayName}`);
  });
});

describe("rename_doc, delete_doc, rollback_doc", () => {
  it("call the right store methods with the right arguments and resolves", async () => {
    const surface = surfaceWith();
    await withClient(surface, async (client) => {
      const renamed = await client.callTool({
        name: "rename_doc",
        arguments: { workspaceId: WS_ID, from: "a.md", to: "b/a.md", baseVersionId: "v-1" },
      });
      expect(body(renamed)).toEqual({ versionId: "v-rn", updated: ["index.md"], skipped: [] });
      const deleted = await client.callTool({
        name: "delete_doc",
        arguments: { workspaceId: WS_ID, path: "old.md", baseVersionId: "v-3" },
      });
      expect(body(deleted)).toEqual({ path: "old.md", versionId: "v-del", lastVersionId: "v-3" });
      const rolled = await client.callTool({
        name: "rollback_doc",
        arguments: { workspaceId: WS_ID, path: "spec.md", versionId: "v-0" },
      });
      expect(body(rolled)).toEqual({ kind: "noop" });
    });
    expect(surface.renameCalls).toEqual([{ from: "a.md", to: "b/a.md", baseVersionId: "v-1" }]);
    expect(surface.removeCalls).toEqual([{ path: "old.md", baseVersionId: "v-3" }]);
    expect(surface.rollbackCalls).toEqual([{ path: "spec.md", versionId: "v-0" }]);
    expect(surface.resolveCalls.map((c) => c.ctx)).toEqual([
      {},
      { docPath: "old.md", docOp: "delete" },
      { docPath: "spec.md", docOp: "rollback" },
    ]);
  });

  it("delete_doc on a store with no remove is feature_unavailable", async () => {
    const surface = surfaceWith({ remove: false });
    const result = await withClient(surface, (client) =>
      client.callTool({ name: "delete_doc", arguments: { workspaceId: WS_ID, path: "old.md", baseVersionId: "v-3" } })
    );
    expect((result as CallToolResult).isError).toBe(true);
    expect(body(result).code).toBe("feature_unavailable");
  });
});

describe("human_required reaches the client intact", () => {
  it.each([
    ["approve_doc", { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1" }],
    ["rename_doc", { workspaceId: WS_ID, from: "a.md", to: "b.md", baseVersionId: "v-1" }],
    ["delete_doc", { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1" }],
    ["rollback_doc", { workspaceId: WS_ID, path: "spec.md", versionId: "v-0" }],
  ] as const)("%s", async (name, args) => {
    const surface = surfaceWith({ error: HUMAN_REQUIRED });
    const result = await withClient(surface, (client) => client.callTool({ name, arguments: args }));
    expect((result as CallToolResult).isError).toBe(true);
    const envelope = body(result);
    expect(envelope.code).toBe("human_required");
    expect(envelope.action).toBe("ask_human");
    expect(envelope.detail).toBe(HUMAN_REQUIRED.detail);
    expect(envelope.humanRequired).toEqual(HUMAN_REQUIRED.humanRequired);
  });
});

describe("the Phase 4 tool set", () => {
  it("tools/list contains the four decision tools and none of the twelve removed ones", async () => {
    const names = await withClient(surfaceWith(), async (client) => (await client.listTools()).tools.map((t) => t.name));
    for (const name of DECISION_TOOLS) expect(names, name).toContain(name);
    for (const name of REMOVED_TOOLS) expect(names, name).not.toContain(name);
    for (const name of REMOVED_TOOLS) expect(Object.keys(createToolDefinitions({}))).not.toContain(name);
  });

  it("declares approve_doc in decide and the others in write, ungated, with their resolve ops", () => {
    const defs = createToolDefinitions({});
    expect([defs.approve_doc.group, defs.approve_doc.gate]).toEqual(["decide", null]);
    expect([defs.rename_doc.group, defs.rename_doc.gate, defs.rename_doc.workspaceGrained]).toEqual(["write", null, true]);
    expect([defs.delete_doc.group, defs.delete_doc.docOp]).toEqual(["write", "delete"]);
    expect([defs.rollback_doc.group, defs.rollback_doc.docOp]).toEqual(["write", "rollback"]);
    expect(MCP_TOOL_NAMES).toContain("approve_doc");
  });

  it("keeps the four mutations out of the read list and the replay-safe set", () => {
    for (const name of DECISION_TOOLS) {
      expect(MCP_READ_TOOL_NAMES as readonly string[]).not.toContain(name);
      expect(replaySafeAgentRequest({ method: "tools/call", params: { name, arguments: {} } })).toBe(false);
    }
    expect(replaySafeAgentRequest({ method: "tools/call", params: { name: "read_doc", arguments: {} } })).toBe(true);
  });

  it("is advertised per the door's reach: no delete_doc where delete is unreachable, no rename_doc on a grant-only door", async () => {
    const narrow = Object.assign(surfaceWith(), {
      reachesDocOp: (op: string) => op !== "delete",
      servesWorkspaceMaps: false as const,
    });
    const names = await withClient(narrow, async (client) => (await client.listTools()).tools.map((t) => t.name));
    expect(names).toContain("approve_doc");
    expect(names).toContain("rollback_doc");
    expect(names).not.toContain("delete_doc");
    expect(names).not.toContain("rename_doc");
  });

  it("words decide_suggestion for the role-policy door", async () => {
    const surface = Object.assign(createFakeSurface({ supportsDecide: {} }), { decideSuggestionGrantedBy: "role-policy" as const });
    const tools = await withClient(surface, async (client) => (await client.listTools()).tools);
    expect(tools.find((t) => t.name === "decide_suggestion")?.description).toBe(
      "Accept or reject a suggestion when you have what you need. If a person must decide, the call is refused with human_required — reply in the thread and hand it off."
    );
  });

  it("passes a role-policy decide refusal through without another door's requirement detail", async () => {
    const surface = Object.assign(
      createFakeSurface({
        supportsDecide: { error: { ok: false, error: { code: "forbidden", reason: "capability_too_low", required: "edit" } } as never },
      }),
      { decideSuggestionGrantedBy: "role-policy" as const }
    );
    const result = await withClient(surface, (client) =>
      client.callTool({
        name: "decide_suggestion",
        arguments: { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1", markerId: "s-1", action: "accept" },
      })
    );
    const envelope = body(result);
    expect(envelope.code).toBe("forbidden");
    expect(envelope).not.toHaveProperty("detail");
    expect(String(envelope.message)).not.toContain("allow_decide");
  });
});
