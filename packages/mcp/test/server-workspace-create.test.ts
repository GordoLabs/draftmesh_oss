// create_workspace: a capability-gated lifecycle tool. A host that supplies
// `McpSurface.createWorkspace` advertises it; every other door never lists it
// (the same structural exclusion complete_task and the diagnostics tools use).
// Companion: save_doc's create path (omitted baseVersionId → "" on the wire),
// which is what lets an agent add files to the workspace it just created.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, CREATED_WORKSPACE, WS_ID } from "./fake-surface.js";

async function connect(surface: McpSurface): Promise<Client> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "1.2.3" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function withClient<T>(
  surface: McpSurface,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const client = await connect(surface);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function payload(result: CallToolResult): unknown {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") {
    throw new Error("expected a text content block");
  }
  return JSON.parse(first.text);
}

describe("create_workspace registration", () => {
  it("is absent from tools/list when the surface has no createWorkspace capability", async () => {
    const names = await withClient(createFakeSurface(), async (client) =>
      (await client.listTools()).tools.map((t) => t.name)
    );
    expect(names).not.toContain("create_workspace");
  });

  it("a hand-crafted call without the capability is rejected by the protocol layer", async () => {
    // Not merely absent from the list — unreachable, exactly as an absent
    // complete_task is (server.test.ts).
    const result = await withClient(createFakeSurface(), async (client) =>
      (await client.callTool({
        name: "create_workspace",
        arguments: { name: "Notes" },
      })) as CallToolResult
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("does not offer");
  });

  it("is listed when the surface supplies the capability", async () => {
    const names = await withClient(createFakeSurface({ createWorkspace: {} }), async (client) =>
      (await client.listTools()).tools.map((t) => t.name)
    );
    expect(names).toContain("create_workspace");
  });
});

describe("create_workspace calls", () => {
  it("returns the surface's WorkspaceSummary verbatim and passes the name through", async () => {
    const surface = createFakeSurface({ createWorkspace: {} });
    const result = await withClient(surface, async (client) =>
      (await client.callTool({
        name: "create_workspace",
        arguments: { name: "Meeting Notes" },
      })) as CallToolResult
    );
    expect(result.isError ?? false).toBe(false);
    expect(payload(result)).toEqual(CREATED_WORKSPACE);
    expect(surface.createWorkspaceCalls).toEqual([{ name: "Meeting Notes" }]);
  });

  it("renders a surface failure through the shared error envelope", async () => {
    const surface = createFakeSurface({
      createWorkspace: {
        error: { ok: false, error: { code: "bad_request", detail: "name already taken" } },
      },
    });
    const result = await withClient(surface, async (client) =>
      (await client.callTool({
        name: "create_workspace",
        arguments: { name: "Meeting Notes" },
      })) as CallToolResult
    );
    expect(result.isError).toBe(true);
    const envelope = payload(result) as Record<string, unknown>;
    expect(envelope["code"]).toBe("bad_request");
    expect(envelope["retryable"]).toBe(false);
    expect(envelope["detail"]).toBe("name already taken");
  });

  it("rejects an empty name at the schema", async () => {
    const surface = createFakeSurface({ createWorkspace: {} });
    const result = await withClient(surface, async (client) =>
      (await client.callTool({
        name: "create_workspace",
        arguments: { name: "" },
      })) as CallToolResult
    );
    expect(result.isError).toBe(true);
    expect(surface.createWorkspaceCalls).toEqual([]);
  });
});

describe("save_doc create path", () => {
  it("an omitted baseVersionId reaches the store as the empty string (the wire's create form)", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, async (client) =>
      (await client.callTool({
        name: "save_doc",
        arguments: { workspaceId: WS_ID, path: "new-note.md", content: "# New\n" },
      })) as CallToolResult
    );
    expect(result.isError ?? false).toBe(false);
    expect(surface.saveCalls).toHaveLength(1);
    expect(surface.saveCalls[0]!.body.baseVersionId).toBe("");
    expect(surface.saveCalls[0]!.body.content).toBe("# New\n");
  });

  it("still passes a supplied baseVersionId through unchanged", async () => {
    const surface = createFakeSurface();
    await withClient(surface, async (client) =>
      client.callTool({
        name: "save_doc",
        arguments: {
          workspaceId: WS_ID,
          path: "spec.md",
          baseVersionId: "v-1",
          content: "# Spec v2\n",
        },
      })
    );
    expect(surface.saveCalls).toHaveLength(1);
    expect(surface.saveCalls[0]!.body.baseVersionId).toBe("v-1");
  });
});
