// ---------------------------------------------------------------------------
// Issue #440: the hosted agent doors listed, described and pointed agents at
// tools their credential could never call.
//
//   - tools/list carried list_docs / read_workspace_map / query_markers /
//     search_docs to every agent credential (all refused, forbidden /
//     agent_enumeration_ceiling), and save_doc / decide_suggestion to agents
//     whose grants stop at `suggest`;
//   - initialize's instructions told the agent to START with
//     read_workspace_map and the map resource;
//   - a refused resources/read came back as JSON-RPC -32603 (internal error);
//   - nothing let an agent learn its own grants without being refused first.
//
// Each is asserted here against the adapter alone — the door's surface says
// what it refuses (`servesWorkspaceMaps: false`, `reachesDocOp`) and supplies
// `whoami`; apps/daemon/test/mcp-cloud-agent-reach.test.ts pins that the
// hosted surfaces say it from the credential's real reach.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createDraftmeshMcpServer, workspaceMapResourceUri } from "../src/server.js";
import { createServerInstructions, GRANT_FILTERED_LIST_NOTE } from "../src/instructions.js";
import type { DocOp, McpSurface, McpWhoami } from "../src/surface.js";
import { createFakeSurface, WORKSPACES, WS_ID } from "./fake-surface.js";

const WORKSPACE_GRAINED = ["list_docs", "read_workspace_map", "query_markers", "search_docs"];

/** A ceiling in the choke-point's own order, the way the hosted door computes it. */
function reachUpTo(ceiling: "view" | "comment" | "suggest" | "edit", decide = false) {
  const need: Record<DocOp, number> = {
    read: 0,
    read_version: 0,
    history: 0,
    mentionables: 1,
    approval_answer: 0,
    marker_comment: 1,
    marker_suggest: 2,
    marker_decide: 3,
    approval: 3,
    save: 3,
    rollback: 3,
    memory_entry: 0,
    memory_decide: 3,
    delete: 3,
    restore: 3,
  };
  const rank = ["view", "comment", "suggest", "edit"].indexOf(ceiling);
  return (op: DocOp): boolean => rank >= need[op] && (op !== "marker_decide" || decide);
}

const WHOAMI: McpWhoami = {
  principal: { principalId: "01AGENT", displayName: "Aria", kind: "agent" },
  credential: "standing",
  grants: [{ workspaceId: WS_ID, docPath: "specs/a.md", capability: "suggest", decide: false }],
  note: "Open each docPath with read_doc.",
};

/** The standing-agent door's shape: grant-only, decide-capable wording, whoami. */
function agentSurface(overrides: Partial<McpSurface> = {}): McpSurface {
  return Object.assign(
    createFakeSurface({
      servesWorkspaceMaps: false,
      supportsDecide: {},
      resolveError: {
        ok: false,
        error: { code: "forbidden", reason: "agent_enumeration_ceiling", capability: "suggest" },
      },
    }),
    {
      decideSuggestionGrantedBy: "document-owner" as const,
      whoami: async () => ({ ok: true as const, value: WHOAMI }),
    },
    overrides
  );
}

async function withClient<T>(surface: McpSurface, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "0.0.0" });
  client.onerror = () => {};
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

async function toolNames(surface: McpSurface): Promise<string[]> {
  return withClient(surface, async (client) => (await client.listTools()).tools.map((t) => t.name));
}

describe("issue #440: tools/list is filtered to what the credential can call", () => {
  it("omits every workspace-grained tool on a door that refuses workspace-grained resolves", async () => {
    const names = await toolNames(agentSurface());
    for (const name of WORKSPACE_GRAINED) expect(names, name).not.toContain(name);
    for (const name of ["list_workspaces", "read_doc", "read_asset", "describe_doc", "whoami"]) {
      expect(names, name).toContain(name);
    }
  });

  it("keeps them on a door that can enumerate (the local daemon, the OAuth connector)", async () => {
    const names = await toolNames(createFakeSurface());
    for (const name of WORKSPACE_GRAINED) expect(names, name).toContain(name);
    expect(names).not.toContain("whoami");
  });

  it("drops save_doc and decide_suggestion for a credential whose grants stop at suggest", async () => {
    const names = await toolNames(agentSurface({ reachesDocOp: reachUpTo("suggest") }));
    expect(names).not.toContain("save_doc");
    expect(names).not.toContain("decide_suggestion");
    for (const name of ["suggest_edit", "add_comment", "reply_to_marker", "request_sign_off"]) {
      expect(names, name).toContain(name);
    }
  });

  it("lists save_doc at edit, and decide_suggestion only where decide is granted", async () => {
    const edit = await toolNames(agentSurface({ reachesDocOp: reachUpTo("edit") }));
    expect(edit).toContain("save_doc");
    expect(edit).not.toContain("decide_suggestion");
    const decide = await toolNames(agentSurface({ reachesDocOp: reachUpTo("edit", true) }));
    expect(decide).toContain("save_doc");
    expect(decide).toContain("decide_suggestion");
  });

  it("leaves a view-only credential read tools and nothing that writes", async () => {
    const names = await toolNames(agentSurface({ reachesDocOp: reachUpTo("view") }));
    for (const name of [
      "add_comment", "ask_question", "reply_to_marker", "answer_question", "set_marker_status",
      "suggest_edit", "decide_suggestion", "request_sign_off", "save_doc", "describe_doc",
    ]) {
      expect(names, name).not.toContain(name);
    }
    for (const name of ["list_workspaces", "read_doc", "read_doc_version", "read_history", "find_questions"]) {
      expect(names, name).toContain(name);
    }
  });

  it("rejects a hand-crafted call to an unlisted tool at the protocol layer", async () => {
    const surface = agentSurface({ reachesDocOp: reachUpTo("suggest") });
    const outcome = await withClient(surface, async (client) => {
      try {
        return await client.callTool({
          name: "save_doc",
          arguments: { workspaceId: WS_ID, path: "specs/a.md", content: "x" },
        });
      } catch (err) {
        return err;
      }
    });
    // Either shape is the protocol refusing an unknown tool — never a store call.
    const refused =
      outcome instanceof McpError ||
      ((outcome as CallToolResult).isError === true &&
        JSON.stringify((outcome as CallToolResult).content).includes("does not offer"));
    expect(refused).toBe(true);
  });
});

describe("issue #440: initialize points agents only at tools they can call", () => {
  it("never tells a grant-only door to start with the map, list or search", async () => {
    const surface = agentSurface({ reachesDocOp: reachUpTo("suggest") });
    const instructions = await withClient(surface, async (client) => client.getInstructions() ?? "");
    expect(instructions).toBe(createServerInstructions(surface));
    for (const refused of [
      "read_workspace_map", "draftmesh://", "list_docs", "nextCursor", "search_docs",
      "Text search", "save_doc",
      "decide_suggestion removes",
    ]) {
      expect(instructions, refused).not.toContain(refused);
    }
    expect(instructions).toContain("Start with whoami");
    expect(instructions).toContain("by path only");
    expect(instructions).toContain("suggest_edit");
    expect(instructions).toContain("list_workspaces shows them");
  });

  it("says read-only, and nothing about writing, to a view-only credential", () => {
    const instructions = createServerInstructions(agentSurface({ reachesDocOp: reachUpTo("view") }));
    expect(instructions).toContain("read-only");
    for (const tool of ["suggest_edit", "add_comment", "ask_question", "save_doc"]) {
      expect(instructions, tool).not.toContain(tool);
    }
  });

  it("names decide_suggestion again once a grant carries decide", () => {
    const instructions = createServerInstructions(
      agentSurface({ reachesDocOp: reachUpTo("edit", true) })
    );
    expect(instructions).toContain("decide_suggestion removes marker");
    expect(instructions).toContain("Use save_doc only when direct changes are requested");
  });

  it("tells a grant-filtered door its list is a snapshot to re-fetch after a grant change", () => {
    // Review of #440: a client lists tools once per connection and this door
    // cannot announce a change, so an agent that connected before its grant
    // was raised holds a list without the tool it may now call.
    for (const cap of ["view", "suggest", "edit"] as const) {
      expect(createServerInstructions(agentSurface({ reachesDocOp: reachUpTo(cap) })), cap).toContain(
        GRANT_FILTERED_LIST_NOTE
      );
    }
    expect(createServerInstructions(agentSurface({ reachesDocOp: () => false }))).toContain(
      GRANT_FILTERED_LIST_NOTE
    );
    expect(createServerInstructions({})).not.toContain(GRANT_FILTERED_LIST_NOTE);
  });

  it("keeps the enumerating doors' guidance byte-identical", () => {
    const text = createServerInstructions({});
    expect(text).toContain(
      "Start with list_workspaces, then read_workspace_map (also draftmesh://workspaces/{workspaceId}/map)."
    );
    expect(text).not.toContain("whoami");
  });
});

describe("issue #440: whoami", () => {
  it("answers the surface's identity and grants, verbatim", async () => {
    const result = await withClient(agentSurface(), (client) =>
      client.callTool({ name: "whoami", arguments: {} })
    );
    expect((result as CallToolResult).isError).toBeFalsy();
    const first = (result as CallToolResult).content[0];
    expect(first?.type).toBe("text");
    expect(JSON.parse((first as { text: string }).text)).toEqual(WHOAMI);
  });

  it("reaches the agent as the shared envelope when the host cannot answer", async () => {
    const surface = agentSurface({
      whoami: async () => ({ ok: false as const, error: { code: "server_error" as const } }),
    });
    const result = (await withClient(surface, (client) =>
      client.callTool({ name: "whoami", arguments: {} })
    )) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      code: "server_error",
      retryable: true,
    });
  });
});

describe("issue #440: a refused map resource", () => {
  it("is not listed, and a direct read carries the refusal instead of -32603", async () => {
    const surface = agentSurface();
    await withClient(surface, async (client) => {
      expect((await client.listResources()).resources).toEqual([]);
      try {
        await client.readResource({ uri: workspaceMapResourceUri(WS_ID) });
        throw new Error("expected the read to be refused");
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const refusal = err as McpError;
        expect(refusal.code).toBe(ErrorCode.InvalidRequest);
        expect(refusal.code).not.toBe(ErrorCode.InternalError);
        expect(refusal.data).toMatchObject({
          code: "forbidden",
          reason: "agent_enumeration_ceiling",
          retryable: false,
        });
        expect(refusal.message).toContain("never a listing");
      }
    });
  });

  it("still reports a host failure as an internal error", async () => {
    const surface = createFakeSurface({
      resolveError: { ok: false, error: { code: "server_error" } },
    });
    await withClient(surface, async (client) => {
      await expect(client.readResource({ uri: workspaceMapResourceUri(WS_ID) })).rejects.toMatchObject({
        code: ErrorCode.InternalError,
      });
    });
  });
});

describe("issue #707 F15: mixed grants — a '*' in one workspace, document grants in another", () => {
  const DOC_ONLY_WS = "01DOCONLYWORKSPACE0000000000";

  /** Two listed workspaces; the door serves maps on WS_ID only. */
  function mixedSurface() {
    const fake = createFakeSurface();
    const second = { ...WORKSPACES[0]!, ws: DOC_ONLY_WS, path: "/Users/maya/doc-only" };
    const surface: McpSurface = Object.assign(fake, {
      listWorkspaces: async () => ({ ok: true as const, value: [WORKSPACES[0]!, second] }),
      servesWorkspaceMap: (workspaceId: string) => workspaceId === WS_ID,
    });
    return { fake, surface };
  }

  it("resources/list probes only the workspace the door serves maps on", async () => {
    const { fake, surface } = mixedSurface();
    await withClient(surface, async (client) => {
      const uris = (await client.listResources()).resources.map((r) => r.uri);
      expect(uris).toEqual([workspaceMapResourceUri(WS_ID)]);
    });
    const probed = fake.resolveCalls.map((call) => call.workspaceId);
    expect(probed).toContain(WS_ID);
    expect(probed).not.toContain(DOC_ONLY_WS);
  });

  it("refuses every workspace-grained tool on the doc-only workspace locally, with not_found", async () => {
    const { fake, surface } = mixedSurface();
    const calls: [string, Record<string, unknown>][] = [
      ["read_workspace_map", { workspaceId: DOC_ONLY_WS }],
      ["list_docs", { workspaceId: DOC_ONLY_WS }],
      ["query_markers", { workspaceId: DOC_ONLY_WS }],
      ["search_docs", { workspaceId: DOC_ONLY_WS, query: "memory", mode: "text" }],
    ];
    await withClient(surface, async (client) => {
      for (const [name, args] of calls) {
        const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
        expect(result.isError, name).toBe(true);
        const text = (result.content[0] as { text: string }).text;
        expect(text.startsWith("{"), `${name}: ${text}`).toBe(true);
        expect(JSON.parse(text), name).toMatchObject({
          code: "not_found",
        });
      }
      // The served workspace still reads through the resolver.
      const served = (await client.callTool({
        name: "read_workspace_map",
        arguments: { workspaceId: WS_ID },
      })) as CallToolResult;
      expect(served.isError).not.toBe(true);
    });
    const resolved = fake.resolveCalls.map((call) => call.workspaceId);
    expect(resolved).not.toContain(DOC_ONLY_WS);
    expect(resolved).toContain(WS_ID);
  });
});
