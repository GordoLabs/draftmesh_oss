// Name-only mention/addressee refs on the write tools (issue #106, the
// 2026-09-05 residuals): the door either resolves the name against the
// workspace roster, or says on the RESULT that it reached nobody. It never
// refuses the write — D2 keeps principalId a routing hint.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID, type FakeSurface, type FakeSurfaceOptions } from "./fake-surface.js";

const ROSTER = {
  people: [
    { name: "Raj Mehta", principalId: "p-raj" },
    { name: "Dana Ives", principalId: "p-dana" },
  ],
  agents: [{ name: "Aria", principalId: "p-aria" }],
};

async function withClient<T>(surface: McpSurface, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "1.2.3" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function payload(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") throw new Error("expected a text block");
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function call(
  surface: McpSurface,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  return withClient(
    surface,
    async (client) => (await client.callTool({ name, arguments: args })) as CallToolResult
  );
}

function surfaceWith(options: FakeSurfaceOptions = {}): FakeSurface {
  return createFakeSurface(options);
}

const COMMENT_ARGS = {
  workspaceId: WS_ID,
  path: "spec.md",
  baseVersionId: "v-1",
  anchor: { quote: "Spec" },
  text: "Looks incomplete.",
};

describe("unresolved mentions (issue #106)", () => {
  it("add_comment: with no roster seam, a name-only mention is reported and the write still lands", async () => {
    const surface = surfaceWith();
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj" }],
    });

    expect(result.isError).toBeFalsy();
    const body = payload(result);
    expect(body.unresolvedMentions).toEqual([{ name: "Raj" }]);
    expect(typeof body.unresolvedMentionsNote).toBe("string");
    // The write happened, unchanged: a sticky note is still a valid record.
    expect(surface.addMarkerCalls).toHaveLength(1);
    expect(surface.addMarkerCalls[0]?.input.mentions).toEqual([{ name: "Raj" }]);
  });

  it("add_comment: a roster resolves the first name to the listed person, id and all", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj" }],
    });

    expect(payload(result).unresolvedMentions).toBeUndefined();
    expect(surface.mentionablesCalls).toEqual([WS_ID]);
    expect(surface.addMarkerCalls[0]?.input.mentions).toEqual([
      { name: "Raj Mehta", principalId: "p-raj" },
    ]);
  });

  it("add_comment: an agent on the roster resolves too, and a stranger is reported", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Aria" }, { name: "Nobody" }],
    });

    expect(payload(result).unresolvedMentions).toEqual([{ name: "Nobody" }]);
    expect(surface.addMarkerCalls[0]?.input.mentions).toEqual([
      { name: "Aria", principalId: "p-aria" },
      { name: "Nobody" },
    ]);
  });

  it("add_comment: an ambiguous name is left name-only and reported, never guessed", async () => {
    const surface = surfaceWith({
      mentionables: {
        roster: {
          people: [
            { name: "Raj Mehta", principalId: "p-raj" },
            { name: "Raj Patel", principalId: "p-raj2" },
          ],
        },
      },
    });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj" }],
    });

    expect(payload(result).unresolvedMentions).toEqual([{ name: "Raj" }]);
    expect(surface.addMarkerCalls[0]?.input.mentions).toEqual([{ name: "Raj" }]);
  });

  it("add_comment: a GROUP ref is never reported — it carries a groupId, not a principal", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Legal", groupId: "g-legal" }],
    });

    expect(payload(result).unresolvedMentions).toBeUndefined();
    expect(surface.addMarkerCalls[0]?.input.mentions).toEqual([
      { name: "Legal", groupId: "g-legal" },
    ]);
  });

  it("add_comment: a ref that already carries a principalId is never reported", async () => {
    const surface = surfaceWith();
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj Mehta", principalId: "p-raj" }],
    });
    expect(payload(result).unresolvedMentions).toBeUndefined();
  });

  it("a caller-supplied principalId is never rewritten, even when the roster answers the name", async () => {
    // The ordering guard: `hasPrincipal` is checked BEFORE the roster is
    // consulted. If that ever flips, this door silently re-addresses an
    // explicit routing decision to somebody else — invisibly, on a write that
    // reports success.
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj", principalId: "p-someone-else" }],
    });
    expect(payload(result).unresolvedMentions).toBeUndefined();
    expect(surface.addMarkerCalls[0]?.input.mentions).toEqual([
      { name: "Raj", principalId: "p-someone-else" },
    ]);
  });

  it("does not read the roster at all when nothing on the write needs resolving", async () => {
    // A roster read is a real query on a host that wires one; every write
    // carrying no name-only ref must cost nothing.
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    await call(surface, "add_comment", COMMENT_ARGS);
    await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj Mehta", principalId: "p-raj" }, { name: "Legal", groupId: "g-legal" }],
    });
    expect(surface.mentionablesCalls).toEqual([]);
  });

  it("a failing roster degrades to 'unresolved', never to a failed write", async () => {
    const surface = surfaceWith({
      mentionables: { error: { ok: false, error: { code: "forbidden" } } },
    });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj" }],
    });
    expect(result.isError).toBeFalsy();
    expect(payload(result).unresolvedMentions).toEqual([{ name: "Raj" }]);
  });

  it("a THROWING roster degrades the same way", async () => {
    const surface = surfaceWith({ mentionables: { throws: true } });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj" }],
    });
    expect(result.isError).toBeFalsy();
    expect(payload(result).unresolvedMentions).toEqual([{ name: "Raj" }]);
    expect(surface.addMarkerCalls).toHaveLength(1);
  });

  it("reply_to_marker reports on the patch shape too (it has no ui-link wrapper)", async () => {
    const surface = surfaceWith();
    const result = await call(surface, "reply_to_marker", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-1",
      markerId: "m-1",
      text: "on it",
      mentions: [{ name: "Raj" }],
    });
    expect(result.isError).toBeFalsy();
    expect(payload(result).unresolvedMentions).toEqual([{ name: "Raj" }]);
    expect(surface.patchMarkerCalls).toHaveLength(1);
  });

  it("suggest_edit resolves and reports", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "suggest_edit", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-1",
      anchor: { quote: "Spec" },
      op: "replace",
      replacement: "Specification",
      mentions: [{ name: "Dana" }, { name: "Ghost" }],
    });
    expect(payload(result).unresolvedMentions).toEqual([{ name: "Ghost" }]);
    expect(surface.addMarkerCalls[0]?.input.mentions).toEqual([
      { name: "Dana Ives", principalId: "p-dana" },
      { name: "Ghost" },
    ]);
  });

  it("request_sign_off: an id-less addressee is stamped from the roster", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "request_sign_off", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-1",
      assignedTo: { name: "Raj" },
      note: "§3 please",
    });
    expect(payload(result).unresolvedMentions).toBeUndefined();
    expect(surface.addMarkerCalls[0]?.input.assignedTo).toEqual({
      name: "Raj Mehta",
      principalId: "p-raj",
    });
  });

  it("request_sign_off: an unresolvable addressee is recorded AND reported", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "request_sign_off", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-1",
      assignedTo: { name: "Someone Else" },
    });
    expect(result.isError).toBeFalsy();
    const body = payload(result);
    expect(body.unresolvedMentions).toEqual([{ name: "Someone Else" }]);
    expect(typeof body.unresolvedMentionsNote).toBe("string");
    expect(surface.addMarkerCalls[0]?.input.assignedTo).toEqual({ name: "Someone Else" });
  });

  it("request_sign_off: a name the STORE stored name-only (#944 D2) is reported with the note", async () => {
    // A local store in a cloud-bound workspace with no credential stores the
    // device's own identity name-only and says so on its result.
    const surface = surfaceWith({ storeUnresolved: [{ name: "Robin Lee" }] });
    const result = await call(surface, "request_sign_off", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-1",
      assignedTo: { name: "Robin Lee", principalId: "01KW7KVRYTQ25S1H85D3SBV4HQ" },
    });
    expect(result.isError).toBeFalsy();
    const body = payload(result);
    expect(body.unresolvedMentions).toEqual([{ name: "Robin Lee" }]);
    expect(typeof body.unresolvedMentionsNote).toBe("string");
  });

  it("reply_to_marker: the store's names join the door's own, once each", async () => {
    const surface = surfaceWith({ storeUnresolved: [{ name: "Robin Lee" }, { name: "raj" }] });
    const result = await call(surface, "reply_to_marker", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-1",
      markerId: "c-1",
      text: "cc",
      mentions: [{ name: "Raj" }],
    });
    expect(payload(result).unresolvedMentions).toEqual([{ name: "Raj" }, { name: "Robin Lee" }]);
  });

  it("initialization explains unresolved mentions once for every write tool", async () => {
    const surface = surfaceWith();
    const { tools, instructions } = await withClient(surface, async (client) => ({
      tools: (await client.listTools()).tools,
      instructions: client.getInstructions(),
    }));
    expect(instructions).toContain("unresolvedMentions means the write succeeded");
    expect(instructions).toContain("those names were not notified");
    for (const name of ["add_comment", "reply_to_marker", "suggest_edit", "request_sign_off"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(tool?.description?.length).toBeLessThanOrEqual(300);
    }
  });

  it("never returns an email or a principal id in the field", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "raj@acme.example" }],
    });
    // The typed address answers nobody on a roster of display names.
    expect(payload(result).unresolvedMentions).toEqual([{ name: "raj@acme.example" }]);
    const entries = payload(result).unresolvedMentions as Record<string, unknown>[];
    for (const entry of entries) expect(Object.keys(entry)).toEqual(["name"]);
  });
});
