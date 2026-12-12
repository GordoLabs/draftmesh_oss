import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createDraftmeshMcpServer } from "../src/server.js";
import { createServerInstructions } from "../src/instructions.js";
import type { McpPeople, McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";

const people: McpPeople = { people: [
  { name: "Raj", principalId: "p-raj", kind: "user", canDecide: false, signOff: "when_asked" },
  { name: "Legal", groupId: "g-legal", kind: "group", canDecide: false, signOff: "denied" },
], partial: true };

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

describe("list_people", () => {
  it("is absent locally and registered only by a roster binding", async () => {
    await withClient(createFakeSurface(), async (client) => {
      const tools = (await client.listTools()).tools;
      expect(tools.map(t => t.name)).not.toContain("list_people");
      expect(tools.find(t => t.name === "ask_question")?.description).not.toContain("list_people");
    });
  });
  it("forwards the exact document and query and preserves routable ids and partial", async () => {
    const listPeople = vi.fn(async () => ({ ok: true as const, value: people }));
    const surface = Object.assign(createFakeSurface(), { listPeople });
    await withClient(surface, async client => {
      const result = await client.callTool({ name: "list_people", arguments: { workspaceId: WS_ID, path: "spec.md", query: "Raj" } });
      expect(body(result)).toEqual(people);
      expect(listPeople).toHaveBeenCalledWith({ workspaceId: WS_ID, path: "spec.md", query: "Raj" });
      expect(createServerInstructions(surface)).toContain("Look up assignees and mentions with list_people first");
    });
  });
  it("propagates host no-leak refusal and never resolves a store", async () => {
    const surface = Object.assign(createFakeSurface(), {
      listPeople: async () => ({ ok: false as const, error: { code: "not_found" as const } }),
    });
    await withClient(surface, async client => {
      const result = await client.callTool({ name: "list_people", arguments: { workspaceId: WS_ID, path: "private.md" } });
      expect((result as CallToolResult).isError).toBe(true);
      expect(body(result).code).toBe("not_found");
      expect(surface.resolveCalls).toHaveLength(0);
    });
  });
  it("name resolution uses the write's document, and returned ids round trip unchanged", async () => {
    const surface = createFakeSurface();
    const mentionables = vi.fn(async () => ({ ok: true as const, value: { people: [{ name: "Raj", principalId: "p-raj" }] } }));
    Object.assign(surface, { mentionables });
    await withClient(surface, async client => {
      const args = { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1", anchor: { quote: "Spec" }, prompt: "Review?", assignedTo: { name: "Raj" } };
      await client.callTool({ name: "ask_question", arguments: args });
      expect(mentionables).toHaveBeenCalledWith(WS_ID, "spec.md");
      expect(surface.addMarkerCalls[0]?.input.assignedTo).toEqual({ name: "Raj", principalId: "p-raj" });
      mentionables.mockClear();
      await client.callTool({ name: "request_sign_off", arguments: { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1", assignedTo: { name: "Raj", principalId: "p-raj" } } });
      // #1170: a sign-off request reads the roster even for an id-carrying
      // ref (it is the host's word on who is an agent) — and leaves the id be.
      expect(mentionables).toHaveBeenCalledWith(WS_ID, "spec.md");
      expect(surface.addMarkerCalls[1]?.input.assignedTo).toEqual({ name: "Raj", principalId: "p-raj" });
    });
  });
  it("request_sign_off asks an agent on the roster, by name or by id (Phase 4 inverts #1170)", async () => {
    const surface = createFakeSurface();
    const mentionables = vi.fn(async () => ({ ok: true as const, value: {
      people: [{ name: "Raj", principalId: "p-raj" }],
      agents: [{ name: "Sprocket", principalId: "p-sprocket" }],
    } }));
    Object.assign(surface, { mentionables });
    await withClient(surface, async client => {
      const base = { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1" };
      for (const assignedTo of [{ name: "Sprocket" }, { name: "Sprocket", principalId: "p-sprocket" }]) {
        const result = await client.callTool({ name: "request_sign_off", arguments: { ...base, assignedTo } });
        expect((result as CallToolResult).isError).toBeFalsy();
      }
      expect(surface.addMarkerCalls.map((c) => c.input.assignedTo)).toEqual([
        { name: "Sprocket", principalId: "p-sprocket" },
        { name: "Sprocket", principalId: "p-sprocket" },
      ]);
      // A person on the same roster is asked as before.
      await client.callTool({ name: "request_sign_off", arguments: { ...base, assignedTo: { name: "Raj" } } });
      expect(surface.addMarkerCalls[2]?.input.assignedTo).toEqual({ name: "Raj", principalId: "p-raj" });
    });
  });
  it("OAuth whoami echoes this call's exact assistant write identity and the acting human", async () => {
    const surface = Object.assign(createFakeSurface(), {
      whoami: async () => ({ ok: true as const, value: {
        principal: { principalId: "", displayName: "", kind: "agent" as const }, credential: "oauth" as const,
        onBehalfOf: { principalId: "p-human", displayName: "Dana", kind: "user" as const }, scope: "acting-user" as const, grants: [], note: "user scope",
      } }),
    });
    await withClient(surface, async client => {
      const who = body(await client.callTool({ name: "whoami", arguments: {} }));
      await client.callTool({ name: "add_comment", arguments: { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1", anchor: { quote: "Spec" }, text: "hello" } });
      expect(who.principal).toEqual({ principalId: surface.addMarkerCalls[0]?.input.principalId, displayName: surface.addMarkerCalls[0]?.input.author, kind: "agent" });
      expect(who.onBehalfOf).toEqual({ principalId: "p-human", displayName: "Dana", kind: "user" });
    });
  });
});
