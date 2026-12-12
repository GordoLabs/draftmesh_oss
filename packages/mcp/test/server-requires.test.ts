// Phase 4 (p4-interfaces §7.3): `requires` on ask_question and request_sign_off,
// and request_sign_off to an agent (the #1170 refusal is gone).
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";

async function withClient(surface: McpSurface, fn: (client: Client) => Promise<void>) {
  const server = createDraftmeshMcpServer(surface, { name: "test", version: "1" });
  const client = new Client({ name: "Aria", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  try { await fn(client); } finally { await client.close(); await server.close(); }
}

const base = { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1" };
const ask = { ...base, anchor: { quote: "Spec" }, prompt: "Ship it?", assignedTo: { name: "Raj", principalId: "p-raj" } };
const signOff = { ...base, assignedTo: { name: "Raj", principalId: "p-raj" } };

describe("requires", () => {
  it("ask_question and request_sign_off forward it to the store", async () => {
    const surface = createFakeSurface();
    await withClient(surface, async (client) => {
      await client.callTool({ name: "ask_question", arguments: { ...ask, requires: "human" } });
      await client.callTool({ name: "request_sign_off", arguments: { ...signOff, requires: "addressee" } });
      await client.callTool({ name: "ask_question", arguments: ask });
    });
    expect(surface.addMarkerCalls.map((c) => c.input.requires)).toEqual(["human", "addressee", undefined]);
    expect(surface.addMarkerCalls[2]?.input).not.toHaveProperty("requires");
  });

  it("refuses a value outside the enum at the schema, writing nothing", async () => {
    const surface = createFakeSurface();
    await withClient(surface, async (client) => {
      for (const [name, args] of [["ask_question", ask], ["request_sign_off", signOff]] as const) {
        const result = (await client.callTool({ name, arguments: { ...args, requires: "anyone" } })) as CallToolResult;
        expect(result.isError, name).toBe(true);
        expect(JSON.stringify(result.content), name).toMatch(/requires/);
      }
    });
    expect(surface.addMarkerCalls).toHaveLength(0);
  });

  it("request_sign_off to an agent principal id is forwarded, not refused", async () => {
    const surface = createFakeSurface({
      mentionables: { roster: { people: [], agents: [{ name: "Sprocket", principalId: "agent-sprocket" }] } },
    });
    await withClient(surface, async (client) => {
      const result = (await client.callTool({
        name: "request_sign_off",
        arguments: { ...base, assignedTo: { name: "Sprocket", principalId: "agent-sprocket" } },
      })) as CallToolResult;
      expect(result.isError).toBeFalsy();
    });
    expect(surface.addMarkerCalls[0]?.input.assignedTo).toEqual({ name: "Sprocket", principalId: "agent-sprocket" });
    expect(surface.addMarkerCalls[0]?.input.type).toBe("approval_request");
  });

  it("lets the engine's shape refusal (requires: addressee on an agent) flow through unchanged", async () => {
    const surface = createFakeSurface();
    const detail = "requires: addressee needs a person as the addressee";
    const store = (await surface.resolveDocStore(WS_ID, {}));
    if (!store.ok) throw new Error("fixture");
    store.value.addMarker = async () => ({ ok: false, error: { code: "bad_request", detail } });
    await withClient(surface, async (client) => {
      const result = (await client.callTool({
        name: "request_sign_off",
        arguments: { ...base, assignedTo: { name: "Sprocket", principalId: "agent-sprocket" }, requires: "addressee" },
      })) as CallToolResult;
      expect(result.isError).toBe(true);
      const block = result.content[0];
      if (block?.type !== "text") throw new Error("missing text");
      const envelope = JSON.parse(block.text) as Record<string, unknown>;
      expect(envelope.code).toBe("bad_request");
      expect(envelope.detail).toBe(detail);
    });
  });
});
