// Phase 4 (p4-interfaces §7.3): whoami and list_people report what the caller
// may do on a path, as the host's policy reports it.
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpMayReport, McpPeople, McpSurface, McpWhoami } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";

async function withClient(surface: McpSurface, fn: (client: Client) => Promise<void>) {
  const server = createDraftmeshMcpServer(surface, { name: "test", version: "1" });
  const client = new Client({ name: "Aria", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  try { await fn(client); } finally { await client.close(); await server.close(); }
}
function body(result: unknown): Record<string, unknown> {
  const block = (result as CallToolResult).content[0];
  if (block?.type !== "text") throw new Error("missing text");
  return JSON.parse(block.text) as Record<string, unknown>;
}

const MAY: McpMayReport = {
  workspaceId: WS_ID,
  path: "spec.md",
  role: "collaborator",
  actions: { approve: "human_required", decide: "allow" } as McpMayReport["actions"],
  policy: "file",
};

const PHASE2: McpWhoami = {
  principal: { principalId: "agent-1", displayName: "release-bot", kind: "agent" },
  credential: "api_token",
  grants: [],
  worksFor: { principalId: "m-dana", displayName: "Dana" },
  note: "Role collaborator on this DraftMesh server.",
};

function whoamiSurface() {
  const whoami = vi.fn(async (input?: { workspaceId?: string; path?: string }) => ({
    ok: true as const,
    value: input?.workspaceId !== undefined ? { ...PHASE2, may: { ...MAY, workspaceId: input.workspaceId } } : PHASE2,
  }));
  return { whoami, surface: Object.assign(createFakeSurface(), { whoami }) };
}

describe("whoami", () => {
  it("with no input answers the Phase 2 shape plus worksFor, and asks the host for no workspace", async () => {
    const { whoami, surface } = whoamiSurface();
    await withClient(surface, async (client) => {
      const who = body(await client.callTool({ name: "whoami", arguments: {} }));
      expect(who).toEqual(PHASE2);
      expect(who).not.toHaveProperty("may");
    });
    expect(whoami).toHaveBeenCalledWith(undefined);
  });

  it("with workspaceId and path passes both through and includes may.actions.approve", async () => {
    const { whoami, surface } = whoamiSurface();
    await withClient(surface, async (client) => {
      const who = body(await client.callTool({ name: "whoami", arguments: { workspaceId: WS_ID, path: "spec.md" } }));
      expect((who.may as McpMayReport).actions.approve).toBe("human_required");
      expect((who.may as McpMayReport).workspaceId).toBe(WS_ID);
    });
    expect(whoami).toHaveBeenCalledWith({ workspaceId: WS_ID, path: "spec.md" });
  });

  it("refuses a path without a workspaceId as bad_request, without asking the host", async () => {
    const { whoami, surface } = whoamiSurface();
    await withClient(surface, async (client) => {
      const result = await client.callTool({ name: "whoami", arguments: { path: "spec.md" } });
      expect((result as CallToolResult).isError).toBe(true);
      expect(body(result).code).toBe("bad_request");
      expect(body(result).detail).toBe("path needs workspaceId");
    });
    expect(whoami).not.toHaveBeenCalled();
  });

  it("returns a host refusal of the workspace as the error", async () => {
    const surface = Object.assign(createFakeSurface(), {
      whoami: async () => ({ ok: false as const, error: { code: "not_found" as const } }),
    });
    await withClient(surface, async (client) => {
      const result = await client.callTool({ name: "whoami", arguments: { workspaceId: "ws-other" } });
      expect((result as CallToolResult).isError).toBe(true);
      expect(body(result).code).toBe("not_found");
    });
  });
});

describe("list_people", () => {
  it("passes the path and returns each person's role and may, and the caller's report", async () => {
    const people: McpPeople = {
      people: [
        { name: "Dana", kind: "user", principalId: "m-dana", role: "owner", may: { decide: "allow", answer: "allow", approve: "allow" }, canDecide: true, signOff: "allowed" },
        { name: "release-bot", kind: "agent", principalId: "agent-1", role: "reviewer", may: { decide: "deny", answer: "allow", approve: "human_required" }, canDecide: false, signOff: "when_asked" },
      ],
      caller: MAY,
    };
    const listPeople = vi.fn(async () => ({ ok: true as const, value: people }));
    const surface = Object.assign(createFakeSurface(), { listPeople });
    await withClient(surface, async (client) => {
      const result = body(await client.callTool({ name: "list_people", arguments: { workspaceId: WS_ID, path: "spec.md" } }));
      expect(result).toEqual(people);
      expect((result.people as McpPeople["people"])[1]?.may?.approve).toBe("human_required");
      expect((result.caller as McpMayReport).role).toBe("collaborator");
    });
    expect(listPeople).toHaveBeenCalledWith({ workspaceId: WS_ID, path: "spec.md" });
  });
});
