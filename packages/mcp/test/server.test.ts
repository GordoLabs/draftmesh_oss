import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  LATEST_PROTOCOL_VERSION,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import {
  createDraftmeshMcpServer,
  MCP_PROTOCOL_VERSION,
  MCP_TOOL_NAMES,
} from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { toErrorEnvelope } from "../src/errors.js";
import { resolveAgentIdentity } from "../src/identity.js";
import { refMatchesPrincipal } from "@draftmesh/engine/docs/marker-query";
import {
  createFakeSurface,
  DOC_LIST_PAGE,
  HISTORY_PAGE,
  MARKER,
  READ_RESULT,
  VERSION_RESULT,
  WORKSPACES,
  WS_ID,
  PRINCIPAL,
  type FakeSurface,
} from "./fake-surface.js";

async function connect(surface: McpSurface): Promise<Client> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "0.0.0" });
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

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

describe("protocol pin", () => {
  it("pins the MCP protocol revision the package is written against", () => {
    // Wire-contract NFR. Asserted rather than re-exported so an SDK bump that
    // moves the protocol forward fails here instead of silently changing it.
    expect(MCP_PROTOCOL_VERSION).toBe(LATEST_PROTOCOL_VERSION);
  });
});

describe("tool list", () => {
  it("advertises exactly the v1 tools (ten read + nine write)", async () => {
    const names = await withClient(createFakeSurface(), async (client) =>
      (await client.listTools()).tools.map((t) => t.name).sort()
    );
    expect(names).toEqual([...MCP_TOOL_NAMES].sort());
  });

  it("advertises no share, guest, sync or restore tool, and exactly the four Phase 4 decision tools", async () => {
    // Phase 4 (peer agents) reverses ADR-016 §1 for approve / rename / delete /
    // rollback: they are ordinary tools, and the host's store answers a
    // person-only act with human_required. Share management, guest links,
    // sync and restore still appear in no tool list.
    const forbidden = /(accept|reject|approval|restore|share|guest|sync)/i;
    const names = await withClient(createFakeSurface(), async (client) =>
      (await client.listTools()).tools.map((t) => t.name)
    );
    for (const name of names) {
      expect(name, `tool "${name}" looks like a human-only tool`).not.toMatch(forbidden);
    }
    expect(names.filter((n) => /(decide|approve|rollback|rename|delete)/i.test(n)).sort()).toEqual(
      ["approve_doc", "delete_doc", "rename_doc", "rollback_doc"]
    );
  });

  // ADR-023: decide_suggestion is the ONE owner-grantable exception, and it is
  // door-gated.
  it("adds decide_suggestion ONLY for a door asserting supportsDecideSuggestion", async () => {
    const withDecide = await withClient(
      createFakeSurface({ supportsDecide: {} }),
      async (client) => (await client.listTools()).tools.map((t) => t.name)
    );
    expect(withDecide).toContain("decide_suggestion");

    const withoutDecide = await withClient(createFakeSurface(), async (client) =>
      (await client.listTools()).tools.map((t) => t.name)
    );
    expect(withoutDecide).not.toContain("decide_suggestion");
  });

  it("refuses a hand-crafted decide_suggestion call on a door without the capability", async () => {
    const result = await withClient(createFakeSurface(), (client) =>
      call(client, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        action: "accept",
      })
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("does not offer");
  });

  it("advertises nothing restore-, share- or sync-shaped even on a decide-capable door", async () => {
    // Phase 4: approve_doc / rollback_doc / rename_doc are peer tools now;
    // restore, sharing, guest links and sync stay out of every list.
    const stillForbidden = /(approval|restore|share|guest|sync)/i;
    const names = await withClient(
      createFakeSurface({ supportsDecide: {} }),
      async (client) => (await client.listTools()).tools.map((t) => t.name)
    );
    for (const name of names) {
      expect(name, `tool "${name}" looks like a human-only tool`).not.toMatch(stillForbidden);
    }
  });

  it("uses no git vocabulary in any name, description, or schema", async () => {
    // sync-protocol.md §5: versions are opaque versionIds. Scan what the CLIENT
    // receives, since the shipped schema is generated from zod.
    const tools = await withClient(createFakeSurface(), async (client) =>
      (await client.listTools()).tools
    );
    for (const tool of tools) {
      expect(JSON.stringify(tool), `git vocabulary in tool "${tool.name}"`).not.toMatch(
        /\b(commit|branch|oid|merge)\b/i
      );
    }
  });

  it("declares closed input schemas", async () => {
    const tools = await withClient(createFakeSurface(), async (client) =>
      (await client.listTools()).tools
    );
    for (const tool of tools) {
      expect(
        (tool.inputSchema as { additionalProperties?: unknown }).additionalProperties,
        `tool "${tool.name}" accepts unknown keys`
      ).toBe(false);
    }
  });
});

describe("read tools", () => {
  it("list_workspaces returns the workspace summaries verbatim with verbose", async () => {
    const result = await withClient(createFakeSurface(), (client) =>
      call(client, "list_workspaces", { verbose: true })
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toEqual(WORKSPACES);
  });

  it("list_docs pages and surfaces nextCursor", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, (client) =>
      call(client, "list_docs", { workspaceId: WS_ID, pageSize: 25, cursor: "cursor-1", verbose: true })
    );
    expect(payload(result)).toEqual(DOC_LIST_PAGE);
    expect((payload(result) as { nextCursor: string }).nextCursor).toBe("cursor-2");
    expect(surface.listQueries).toEqual([{ pageSize: 25, cursor: "cursor-1" }]);
  });

  it("list_docs defaults pageSize and cursor like the /v1 route", async () => {
    const surface = createFakeSurface();
    await withClient(surface, (client) => call(client, "list_docs", { workspaceId: WS_ID }));
    expect(surface.listQueries).toEqual([{ pageSize: 100, cursor: null }]);
  });

  it("read_doc returns content, markers, versionId and contentHash", async () => {
    const result = await withClient(createFakeSurface(), (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "spec.md" })
    );
    expect(payload(result)).toEqual(READ_RESULT);
  });

  it("read_doc_version returns the prior version's content", async () => {
    const result = await withClient(createFakeSurface(), (client) =>
      call(client, "read_doc_version", {
        workspaceId: WS_ID,
        path: "spec.md",
        versionId: "v-0",
      })
    );
    expect(payload(result)).toEqual(VERSION_RESULT);
  });

  it("read_history surfaces hasMore and nextCursor", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, (client) =>
      call(client, "read_history", { workspaceId: WS_ID, path: "spec.md", pageSize: 5 })
    );
    expect(payload(result)).toEqual(HISTORY_PAGE);
    expect(surface.historyQueries).toEqual([
      { path: "spec.md", query: { pageSize: 5, cursor: null } },
    ]);
  });

  it("query_markers passes the filters and the calling principal through", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, (client) =>
      call(client, "query_markers", {
        workspaceId: WS_ID,
        assignedTo: "me",
        status: "open",
        type: "question",
      })
    );
    expect((payload(result) as { items: unknown[] }).items).toHaveLength(1);
    expect(surface.markerQueries).toEqual([
      {
        query: { assignedTo: "me", status: "open", type: "question" },
        principal: PRINCIPAL,
      },
    ]);
  });

  it.each([true, false])("query_markers preserves server-reported approval freshness (%s)", async stale => {
    const base = createFakeSurface();
    const items = [{
      docPath: "spec.md",
      marker: { ...MARKER, type: "approval" as const, id: "decision", payload: { decision: "approved", contentHash: "hash-1" } },
      stale,
    }];
    const surface: McpSurface = {
      ...base,
      resolveDocStore: async (workspaceId, ctx) => {
        const resolved = await base.resolveDocStore(workspaceId, ctx);
        if (!resolved.ok) return resolved;
        return { ok: true, value: { ...resolved.value, queryMarkers: async () => ({ ok: true, value: { items } }) } };
      },
    };
    const result = await withClient(surface, client => call(client, "query_markers", { workspaceId: WS_ID }));
    expect(payload(result)).toEqual({ items });
  });

  // Issue #449: on the LOCAL door `principal()` is the machine's human, but
  // every write the agent makes is stamped with its own agent id — so a
  // self-mention followed by `mentions: "me"` found nothing. A door that sets
  // `meIncludesAgentWriteStamp` widens "me" by that stamp (the human stays
  // "me" too); a door that does not is untouched.
  it('query_markers "me" also names the agent\'s own write stamp where the door opts in (issue #449)', async () => {
    const base = createFakeSurface();
    const surface: McpSurface = { ...base, meIncludesAgentWriteStamp: true };
    const server = createDraftmeshMcpServer(
      surface,
      { name: "draftmesh", version: "0.0.0" },
      { declaredAgentName: "MCP agent" }
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-harness", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await call(client, "query_markers", { workspaceId: WS_ID, mentions: "me" });
    } finally {
      await client.close();
    }
    const stamp = resolveAgentIdentity("MCP agent", undefined).principalId;
    expect(stamp).toBe("agent-mcp-agent");
    expect(base.markerQueries).toEqual([
      { query: { mentions: "me" }, principal: { ...PRINCIPAL, aliases: [stamp] } },
    ]);
    const principal = base.markerQueries[0]!.principal;
    // The engine matcher reads the alias: the agent's own stamp and the human
    // are both "me"; a stranger is not.
    expect(refMatchesPrincipal({ name: "MCP agent", principalId: stamp }, "me", principal)).toBe(true);
    expect(refMatchesPrincipal({ name: "Maya", principalId: PRINCIPAL.principalId }, "me", principal)).toBe(true);
    expect(refMatchesPrincipal({ name: "Other", principalId: "agent-other" }, "me", principal)).toBe(false);
  });

  it('query_markers "me" is the surface principal alone where the door does not opt in (issue #449)', async () => {
    const surface = createFakeSurface();
    await withClient(surface, (client) => call(client, "query_markers", { workspaceId: WS_ID, mentions: "me" }));
    expect(surface.markerQueries).toEqual([{ query: { mentions: "me" }, principal: PRINCIPAL }]);
  });

  // INVERSION: the tool enum used to stop at "suggestion", and a
  // `type: "approval"` call was pinned as a schema REJECTION. Both sign-off
  // types are queryable now — the daemon's MARKERS_QUERY_TYPES accepts all
  // six, and "what am I being asked to sign off?" is exactly the question
  // query_markers exists to answer. Writing an "approval" is still impossible
  // through this door; reading one is not the same act.
  it("accepts both sign-off marker types as query filters", async () => {
    for (const type of ["approval_request", "approval"]) {
      const surface = createFakeSurface();
      const result = await withClient(surface, (client) =>
        call(client, "query_markers", { workspaceId: WS_ID, assignedTo: "me", type })
      );
      expect(result.isError, `${type} was rejected`).not.toBe(true);
      expect(surface.markerQueries).toEqual([
        { query: { assignedTo: "me", type }, principal: PRINCIPAL },
      ]);
    }
  });
});

describe("share-grant scoping", () => {
  it("passes docPath + docOp only for document-grained tools", async () => {
    // doc-store.ts: docPath/docOp are ABSENT on workspace-grained operations,
    // which is what keeps a document-scoped share grant from reaching them.
    const surface = createFakeSurface();
    await withClient(surface, async (client) => {
      await call(client, "list_docs", { workspaceId: WS_ID });
      await call(client, "query_markers", { workspaceId: WS_ID });
      await call(client, "search_docs", { workspaceId: WS_ID, query: "spec", mode: "name" });
      await call(client, "read_doc", { workspaceId: WS_ID, path: "spec.md" });
      await call(client, "read_doc_version", {
        workspaceId: WS_ID,
        path: "spec.md",
        versionId: "v-0",
      });
      await call(client, "read_history", { workspaceId: WS_ID, path: "spec.md" });
    });
    expect(surface.resolveCalls.map((c) => c.ctx)).toEqual([
      {},
      {},
      {},
      { docPath: "spec.md", docOp: "read" },
      { docPath: "spec.md", docOp: "read_version" },
      { docPath: "spec.md", docOp: "history" },
    ]);
  });
});

describe("error mapping", () => {
  it("maps an unknown workspace to the shared not_found envelope", async () => {
    const result = await withClient(createFakeSurface(), (client) =>
      call(client, "read_doc", { workspaceId: "nope", path: "spec.md" })
    );
    expect(result.isError).toBe(true);
    // #1181 D4: the message names what was asked for — the caller's own
    // arguments, nothing the store knows.
    expect(payload(result)).toEqual({
      code: "not_found",
      action: "not_found",
      message: "Not found: path spec.md, workspace nope.",
      retryable: false,
    });
  });

  it("maps a DocError from the store, preserving code and retryable", async () => {
    const surface = createFakeSurface({
      readError: { ok: false, error: { code: "payload_too_large", limitMb: 5, detail: "6 MB" } },
    });
    const result = await withClient(surface, (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "big.md" })
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toEqual({
      code: "payload_too_large",
      action: "too_large",
      message: "Document exceeds the size limit (5 MB)",
      retryable: false,
      detail: "6 MB",
    });
  });

  it("maps a listWorkspaces failure to the same envelope", async () => {
    const surface = createFakeSurface({
      listWorkspacesError: { ok: false, error: { code: "unauthorized" } },
    });
    const result = await withClient(surface, (client) => call(client, "list_workspaces", {}));
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "unauthorized", action: "reauth" });
  });

  it("rejects malformed tool input at the schema, never reaching the store", async () => {
    const surface = createFakeSurface();
    await withClient(surface, async (client) => {
      const cases: [string, Record<string, unknown>][] = [
        ["read_doc", { workspaceId: WS_ID }],
        ["list_docs", { workspaceId: WS_ID, unknownKey: 1 }],
        ["query_markers", { workspaceId: WS_ID, status: "nonsense" }],
        ["query_markers", { workspaceId: WS_ID, type: "nonsense" }],
        ["list_workspaces", { workspaceId: WS_ID }],
      ];
      for (const [name, args] of cases) {
        const result = await call(client, name, args);
        expect(result.isError, `${name} accepted malformed input`).toBe(true);
        const text = (result.content[0] as { text: string }).text;
        expect(text).toContain("Input validation error");
      }
    });
    // Schema rejection happens before any resolve — no store is reached.
    expect(surface.resolveCalls).toEqual([]);
  });

  it("maps an unexpected throw to the shared server_error envelope", async () => {
    const surface: McpSurface = {
      ...createFakeSurface(),
      resolveDocStore: async () => {
        throw new Error("/Users/maya/notes/secret.md exploded");
      },
    };
    const result = await withClient(surface, (client) =>
      call(client, "read_doc", { workspaceId: WS_ID, path: "spec.md" })
    );
    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ code: "server_error", retryable: true });
    // The internal message (and the path in it) must not reach the agent.
    expect(JSON.stringify(result)).not.toContain("secret.md");
  });
});

// ---------------------------------------------------------------------------
// #309 D2 / #310 D5: three doors may decide, and each must name ITS OWN
// authority. The
// gate is `supportsDecideSuggestion` on both; `decideSuggestionGrantedBy`
// picks only the wording — so these pin the wording, on the instructions and
// on the tool description, in both directions.
// ---------------------------------------------------------------------------

describe("decide_suggestion wording follows decideSuggestionGrantedBy (#309)", () => {
  const LOCAL_PHRASE = "Agents may accept and reject suggestions";
  const OPT_IN_PHRASE =
    "Agents connected to my account may accept and reject suggestions as me";

  async function decideTool(surface: McpSurface): Promise<{
    description: string;
    instructions: string;
  }> {
    return withClient(surface, async (client) => {
      const tool = (await client.listTools()).tools.find((t) => t.name === "decide_suggestion");
      expect(tool).toBeDefined();
      return {
        description: tool?.description ?? "",
        instructions: client.getInstructions() ?? "",
      };
    });
  }

  it("names the workspace switch, not a document owner, on the local door", async () => {
    const { description, instructions } = await decideTool({
      ...createFakeSurface({ supportsDecide: {} }),
      decideSuggestionGrantedBy: "workspace-switch",
    });

    // The thing a person can actually go and flip, named in both places an
    // agent reads before it calls anything.
    expect(instructions).toContain(LOCAL_PHRASE);
    expect(instructions).toContain("decide_suggestion");
    expect(description).toContain("workspace switch");
    expect(instructions).toContain("Agents panel");
    // `forbidden` here is a switch that is off, not a retryable failure.
    expect(instructions).toContain("forbidden");
    expect(instructions).toContain("not an error to retry");
    // The "only when asked" boundary survives the rewording.
    expect(instructions).toContain("person asked");
    // And the hosted authority is NOT named: a local harness that went asking
    // a "document's owner" for a grant would be asking for something this
    // machine has no row for.
    expect(instructions).not.toContain("document's owner");
    expect(description).not.toContain("document's owner");
    expect(description).not.toContain("OWNER");
    // Nor the connector's account setting: this door has no such account.
    expect(instructions).not.toContain(OPT_IN_PHRASE);
    expect(description).not.toContain(OPT_IN_PHRASE);
  });

  it("uses the same document-owner authority with and without the explicit default", async () => {
    const hosted = await decideTool(createFakeSurface({ supportsDecide: {} }));
    const explicit = await decideTool({
      ...createFakeSurface({ supportsDecide: {} }),
      decideSuggestionGrantedBy: "document-owner",
    });

    // An absent field and the explicit default are the SAME door.
    expect(explicit).toEqual(hosted);
    expect(hosted.instructions).toContain(
      "the document's owner granted you decide permission on that document"
    );
    // The forbidden rule moved to the instructions (#46's room on the tool list).
    expect(hosted.description).toContain("the document's owner granted you decide");
    expect(hosted.instructions).not.toContain(LOCAL_PHRASE);
    expect(hosted.description).not.toContain(LOCAL_PHRASE);
    expect(hosted.instructions).not.toContain(OPT_IN_PHRASE);
    expect(hosted.description).not.toContain(OPT_IN_PHRASE);
  });

  it("names the person's account setting on the OAuth connector door (#310)", async () => {
    const { description, instructions } = await decideTool({
      ...createFakeSurface({ supportsDecide: {} }),
      decideSuggestionGrantedBy: "user-opt-in",
    });

    // The one thing that lifts this door's refusal, named in both places an
    // agent reads before it calls anything.
    expect(instructions).toContain(OPT_IN_PHRASE);
    expect(instructions).toContain("in Settings");
    // The setting remains off until the person enables it.
    expect(instructions).toContain("default-off setting");
    expect(instructions).toContain("decide_suggestion");
    expect(instructions).toContain("on documents you can edit");
    expect(instructions).toContain("assistant acting for the person");
    expect(description).toContain("account opt-in");
    expect(instructions).toContain("Settings");
    // The refusal the caller gets when the setting is off, by name, and the
    // move that works meanwhile.
    expect(instructions).toContain("connector_decide_not_enabled");
    expect(instructions).toContain("capability_too_low");
    expect(instructions).toContain("not an error to retry");
    expect(description).toContain("reply_to_marker");
    // The "only when asked" boundary survives the rewording.
    expect(instructions).toContain("asked you to manage suggestions");

    // Neither other door's authority is named: this connector has no
    // owner-set grant row to ask for, and no per-workspace switch either.
    expect(instructions).not.toContain("document's owner");
    expect(description).not.toContain("document's owner");
    expect(description).not.toContain("OWNER");
    expect(instructions).not.toContain(LOCAL_PHRASE);
    expect(description).not.toContain(LOCAL_PHRASE);
    expect(description).not.toContain("Agents panel");
  });

  it("names the save switch and suggestion alternative without retrying", () => {
    const envelope = toErrorEnvelope({ code: "forbidden", reason: "assistant_save_not_enabled" });
    expect(envelope.reason).toBe("assistant_save_not_enabled");
    expect(envelope.retryable).toBe(false);
    expect(envelope.message).toContain("Agents may save directly");
    expect(envelope.message).toContain("suggest_edit");
    expect(envelope.message).toContain("Agents panel");
  });

  it("hints the switch — not a grant — behind assistant_decide_not_enabled", async () => {
    // The seam that refuses here is the local `resolveDocStore`, not a store,
    // so the envelope is asserted directly: `forbiddenHint` is what turns the
    // shared "you don't have access" into the one move the agent has.
    const envelope = toErrorEnvelope({
      code: "forbidden",
      reason: "assistant_decide_not_enabled",
    });
    expect(envelope.reason).toBe("assistant_decide_not_enabled");
    expect(envelope.retryable).toBe(false);
    expect(envelope.message).toContain(LOCAL_PHRASE);
    expect(envelope.message).toContain("reply_to_marker");
    expect(envelope.message).toContain("Agents panel");
    // No capability ladder to climb: the local door is already full `edit`.
    expect(envelope.message).not.toContain("this call needs");
  });
});

describe("edge cases", () => {
  it("returns empty lists rather than errors", async () => {
    const surface: FakeSurface = createFakeSurface();
    const empty: McpSurface = {
      ...surface,
      listWorkspaces: async () => ({ ok: true, value: [] }),
    };
    const result = await withClient(empty, (client) => call(client, "list_workspaces", {}));
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toEqual([]);
  });
});

describe("agent_allowance_exhausted (issue #429)", () => {
  it("names the cap, the admin door and the reset instant, and is not retryable", () => {
    const envelope = toErrorEnvelope({
      code: "agent_allowance_exhausted",
      detail: { used: 2000, allowance: 2000, credits: 0, periodResetsAt: "2026-10-01T00:00:00.000Z" },
    } as unknown as Parameters<typeof toErrorEnvelope>[0]);
    expect(envelope.code).toBe("agent_allowance_exhausted");
    expect(envelope.retryable).toBe(false);
    expect(envelope.message).toContain("monthly agent allowance is used up (2000 of 2000 actions this month)");
    expect(envelope.message).toContain("Agent actions are not sold");
    expect(envelope.message).not.toContain("Billing & plan");
    expect(envelope.message).toContain("reset at 2026-10-01T00:00:00.000Z");
    // The structured detail passes through for an agent that routes on it.
    expect(envelope.detail).toEqual({ used: 2000, allowance: 2000, credits: 0, periodResetsAt: "2026-10-01T00:00:00.000Z" });
  });

  it("omits — never invents — what a detail-less envelope lacks", () => {
    const envelope = toErrorEnvelope({ code: "agent_allowance_exhausted" });
    expect(envelope.message).toContain("monthly agent allowance is used up. Agent actions are not sold");
    expect(envelope.message).toContain("start of next month (UTC)");
    expect(envelope.message).not.toContain("undefined");
    expect(envelope.message).not.toContain("NaN");
  });

  it("adds nothing to an unrelated code", () => {
    expect(toErrorEnvelope({ code: "forbidden" }).message).not.toContain("agent allowance");
  });
});
