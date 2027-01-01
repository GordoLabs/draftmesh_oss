// Phase 2 mcp-door: the OSS `/mcp` door over OssDocAccess, driven by a real
// MCP SDK client over Streamable HTTP (p2-interfaces §8, brief p2-mcp-door).
//
// The MetaStore is a small in-test fake of the slices createOssDocAccess reads
// (members / agents / workspaces), and the policy is a ROLE_DEFAULTS
// evaluator: the SQLite MetaStore and the real evaluator were not in the
// checkout when this unit was built (same approach as
// test/server/oss/doc-access.test.ts). A plain http server stands in for the
// front: it routes /mcp to the door with the caller named by `x-test-caller`.

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createMemoryVersionStore } from "@draftmesh/store-memory";
import type { DocResult, DocStore } from "@draftmesh/engine/docs/doc-store";
import {
  ROLE_DEFAULTS,
  isFloorAction,
  type Action,
  type AgentRole,
  type HumanRole,
  type PolicyEvaluator,
  type PolicyPrincipal,
  type PolicyVerdict,
} from "@draftmesh/engine/policy/types";
import type {
  AgentRecord,
  MemberRecord,
  MetaStore,
  NewWorkspace,
  TokenRecord,
  WorkspaceRecord,
} from "@draftmesh/platform/meta/meta-store";
import { createOssDocAccess } from "@draftmesh/server/docs/doc-access";
import type { OssDocAccess } from "@draftmesh/server/docs/doc-access-types";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { memberPrincipal, newAgentId, newMemberId, type OssCaller } from "@draftmesh/server/oss/identity";
import type { MayReport } from "@draftmesh/engine/policy/may-report";
import {
  OSS_MCP_TOOL_POLICY,
  createOssMcpDoor,
  createOssMcpSurface,
  type OssMcpDoorOptions,
} from "../../src/oss/mcp-door.js";

const INSTALL = "01INSTALLINSTALLINSTALLINS";
const BODY = "# Notes\n\nThe quick brown fox jumps over the lazy dog.\n";

// ---------------------------------------------------------------------------
// Policy: ROLE_DEFAULTS, floor actions denied to agents.
// ---------------------------------------------------------------------------

function roleDefaultEvaluator(): PolicyEvaluator {
  const explain = (principal: PolicyPrincipal, action: Action): PolicyVerdict =>
    principal.kind === "agent" && isFloorAction(action)
      ? { decision: "deny", source: "floor", role: principal.role }
      : { decision: ROLE_DEFAULTS[principal.role][action], source: "role", role: principal.role };
  return {
    evaluate: (p, a) => explain(p, a).decision,
    explain: (p, a) => explain(p, a),
    pathScoped: () => false,
  };
}

// ---------------------------------------------------------------------------
// Fake MetaStore
// ---------------------------------------------------------------------------

interface World {
  meta: MetaStore;
  members: Map<string, MemberRecord>;
  agents: Map<string, AgentRecord>;
  workspaces: WorkspaceRecord[];
}

function fakeMeta(): World {
  const members = new Map<string, MemberRecord>();
  const agents = new Map<string, AgentRecord>();
  const workspaces: WorkspaceRecord[] = [];
  const copy = <T extends object>(v: T | undefined): T | null => (v === undefined ? null : { ...v });
  const meta = {
    kind: "sqlite",
    durable: false,
    install: { id: async () => INSTALL },
    members: { get: async (id: string) => copy(members.get(id)), list: async () => [...members.values()] },
    agents: { get: async (id: string) => copy(agents.get(id)), list: async () => [...agents.values()] },
    workspaces: {
      get: async (id: string) => copy(workspaces.find((w) => w.id === id)),
      list: async () => workspaces.map((w) => ({ ...w })),
      create: async (input: NewWorkspace) => {
        const row: WorkspaceRecord = { id: ulid(), ...input, createdAt: Date.now() };
        workspaces.push(row);
        return { ...row };
      },
    },
  } as unknown as MetaStore;
  return { meta, members, agents, workspaces };
}

const now = 1_700_000_000_000;

function member(world: World, role: HumanRole, name: string): MemberRecord {
  const m: MemberRecord = {
    id: newMemberId(),
    email: `${name}@example.test`,
    displayName: name,
    role,
    passwordHash: null,
    externalSubject: null,
    createdAt: now,
    disabledAt: null,
  };
  world.members.set(m.id, m);
  return { ...m };
}

function agent(world: World, role: AgentRole, name: string, owner: MemberRecord): AgentRecord {
  const a: AgentRecord = { id: newAgentId(), name, role, worksFor: owner.id, createdBy: owner.id, createdAt: now, disabledAt: null };
  world.agents.set(a.id, a);
  return { ...a };
}

function token(kind: "pat" | "agent", ownerId: string, name: string): TokenRecord {
  return {
    id: ulid(),
    kind,
    tokenHash: "0".repeat(64),
    prefix: kind === "pat" ? "dm_pat_xxxxx" : "dm_agt_xxxxx",
    name,
    memberId: kind === "pat" ? ownerId : null,
    agentId: kind === "agent" ? ownerId : null,
    createdBy: ownerId,
    createdAt: now,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
  };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  world: World;
  access: OssDocAccess;
  doorOpts: OssMcpDoorOptions;
  ws: WorkspaceRecord;
  owner: MemberRecord;
  commenter: MemberRecord;
  collab: AgentRecord;
  reader: AgentRecord;
  callers: Record<string, OssCaller>;
  port: number;
}

let server: http.Server | null = null;
const clients: Client[] = [];

beforeEach(() => {
  resetTipSnapshotCache();
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  if (server !== null) {
    server.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));
    server = null;
  }
});

function unwrap<T>(result: DocResult<T>, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

async function harness(): Promise<Harness> {
  const world = fakeMeta();
  const versions = createMemoryVersionStore();
  const policy = roleDefaultEvaluator();
  const access = createOssDocAccess({
    meta: world.meta,
    installId: INSTALL,
    openBackend: async (row) => versions.backendFor("oss", row.id),
    describeStore: () => "temporary memory store",
    defaultStore: "temp:",
    maxDocumentBytes: 1_000_000,
    policy,
  });
  const owner = member(world, "owner", "Olive");
  const commenter = member(world, "commenter", "Cora");
  const collab = agent(world, "collaborator", "Collab Bot", owner);
  const reader = agent(world, "reader", "Reader Bot", owner);
  const ws = await world.meta.workspaces.create({ name: "Main", store: "temp:", source: "config", createdBy: null });

  // Seed notes.md as the owner.
  const ownerStore = unwrap(
    await access.resolver.resolve(ws.id, {
      principalId: owner.id,
      organizationId: INSTALL,
      callerEmail: owner.email,
      callerDisplay: owner.displayName,
      docPath: "notes.md",
      docOp: "save",
    }),
    "owner resolve"
  );
  unwrap(await ownerStore.save("notes.md", { content: BODY, baseVersionId: "" }, memberPrincipal(owner)), "seed");

  const callers: Record<string, OssCaller> = {
    collab: { kind: "agent", agent: collab, token: token("agent", collab.id, "collab token") },
    reader: { kind: "agent", agent: reader, token: token("agent", reader.id, "reader token") },
    commenter: { kind: "member", via: "pat", member: commenter, token: token("pat", commenter.id, "cora laptop") },
  };

  let origin = "";
  const doorOpts: OssMcpDoorOptions = { access, installId: INSTALL, publicOrigin: () => origin, policy };
  const door = createOssMcpDoor(doorOpts);
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const which = req.headers["x-test-caller"];
    const caller = typeof which === "string" ? callers[which] : undefined;
    if (url.pathname !== "/mcp" || caller === undefined) {
      res.writeHead(url.pathname === "/mcp" ? 401 : 404).end();
      return;
    }
    // Re-read the caller row, as the front's bearer check does per request.
    const fresh: OssCaller =
      caller.kind === "agent"
        ? { ...caller, agent: world.agents.get(caller.agent.id)! }
        : { ...caller, member: world.members.get(caller.member.id)! };
    door(req, res, fresh).catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500).end(String(err));
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
  return { world, access, doorOpts, ws, owner, commenter, collab, reader, callers, port };
}

async function connect(h: Harness, who: string, clientInfo = { name: "test-agent", version: "1.0.0" }): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${h.port}/mcp`), {
    requestInit: { headers: { "x-test-caller": who } },
  });
  const client = new Client(clientInfo);
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function payload(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") throw new Error("expected a text block");
  return JSON.parse(first.text) as Record<string, unknown>;
}

function ok(result: CallToolResult, what: string): Record<string, unknown> {
  if (result.isError === true) throw new Error(`${what} failed: ${JSON.stringify(result.content)}`);
  return payload(result);
}

/** A tool call that must fail: an isError result, or a protocol-level rejection (unknown tool). */
async function refused(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  try {
    const result = await call(client, name, args);
    expect(result.isError).toBe(true);
    return JSON.stringify(result.content);
  } catch (err) {
    return String(err);
  }
}

async function toolNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map((t) => t.name);
}

async function ownerRead(h: Harness): Promise<{ content: string; versionId: string; store: DocStore }> {
  const store = unwrap(
    await h.access.resolver.resolve(h.ws.id, {
      principalId: h.owner.id,
      organizationId: INSTALL,
      callerEmail: h.owner.email,
      callerDisplay: h.owner.displayName,
      docPath: "notes.md",
      docOp: "read",
    }),
    "owner read resolve"
  );
  const read = unwrap(await store.read("notes.md"), "owner read");
  if (read.encoding !== "text") throw new Error("expected text");
  return { content: read.content, versionId: read.versionId, store };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("OSS /mcp door: tool registration", () => {
  it("lists the document tools for a collaborator agent, and no save_doc for a reader agent", async () => {
    const h = await harness();
    const collabTools = await toolNames(await connect(h, "collab"));
    for (const t of ["list_workspaces", "list_docs", "read_doc", "save_doc", "add_comment", "read_history", "whoami"]) {
      expect(collabTools).toContain(t);
    }
    expect(collabTools).toContain("decide_suggestion");
    // Phase 4: the roster, sign-off requests and the four decision tools.
    for (const t of ["list_people", "request_sign_off", "approve_doc", "rename_doc", "delete_doc", "rollback_doc"]) {
      expect(collabTools).toContain(t);
    }
    // Still unregistered: no diagnostics seam on this door, and only a connected app may create a workspace.
    for (const t of ["create_workspace", "get_health"]) {
      expect(collabTools).not.toContain(t);
    }

    const readerTools = await toolNames(await connect(h, "reader"));
    expect(readerTools).toContain("read_doc");
    expect(readerTools).not.toContain("save_doc");
    expect(readerTools).not.toContain("add_comment");
    expect(readerTools).not.toContain("decide_suggestion");
    // A reader's role allows none of these, so reachesDocOp keeps them out.
    for (const t of ["delete_doc", "rollback_doc"]) expect(readerTools).not.toContain(t);
  });

  it("states the Phase 4 tool policy: the twelve removed tools gone, the four new ones and the roster allowed", () => {
    const policy = OSS_MCP_TOOL_POLICY as Record<string, string>;
    for (const t of ["approve_doc", "rename_doc", "delete_doc", "rollback_doc", "request_sign_off", "list_people"]) {
      expect(policy[t], t).toBe("allow");
    }
    // For connected apps alone (mcp-door-oauth.test.ts): the surface decides.
    expect(policy.create_workspace).toBe("allow");
    expect(policy.get_health).toBe("deny");
    for (const t of [
      "remember", "link_workspace", "unlink_workspace", "relate_workspace", "unrelate_workspace",
      "request_workspace_link", "withdraw_workspace_link_request", "connect_receiver", "receive_review",
      "complete_task", "read_diagnostics",
    ]) {
      expect(policy, t).not.toHaveProperty(t);
    }
  });

  it("registers decide_suggestion from the install-level role default (human_required still registers), worded role-policy", async () => {
    const h = await harness();
    const withVerdict = (decision: "allow" | "deny" | "human_required") =>
      createOssMcpSurface(
        {
          ...h.doorOpts,
          policy: { ...h.doorOpts.policy, evaluate: (p, a, path) => (a === "decide" ? decision : h.doorOpts.policy.evaluate(p, a, path)) },
        },
        h.callers.collab!
      );
    expect(withVerdict("human_required").supportsDecideSuggestion).toBe(true);
    expect(withVerdict("allow").supportsDecideSuggestion).toBe(true);
    expect(withVerdict("deny").supportsDecideSuggestion).toBe(false);
    expect(withVerdict("allow").decideSuggestionGrantedBy).toBe("role-policy");
  });
});

describe("OSS /mcp door: a collaborator agent end to end", () => {
  it("lists, reads, saves, comments and reads history — every write stamped with the agent row", async () => {
    const h = await harness();
    const client = await connect(h, "collab");

    const listed = ok(await call(client, "list_workspaces", {}), "list_workspaces");
    expect(JSON.stringify(listed)).toContain(h.ws.id);

    const docs = ok(await call(client, "list_docs", { workspaceId: h.ws.id }), "list_docs");
    expect(JSON.stringify(docs)).toContain("notes.md");

    const read = ok(await call(client, "read_doc", { workspaceId: h.ws.id, path: "notes.md" }), "read_doc");
    expect(read.content).toBe(BODY);
    expect(typeof read.versionId).toBe("string");

    const edited = BODY + "\nAdded by the agent.\n";
    const saved = ok(
      await call(client, "save_doc", {
        workspaceId: h.ws.id,
        path: "notes.md",
        baseVersionId: read.versionId,
        content: edited,
      }),
      "save_doc"
    );
    expect(typeof saved.versionId).toBe("string");
    expect(saved.versionId).not.toBe(read.versionId);

    // History straight after the save: the seed and the agent's save.
    const history = ok(await call(client, "read_history", { workspaceId: h.ws.id, path: "notes.md" }), "read_history");
    const items = history.items as Array<Record<string, unknown>>;
    expect(Array.isArray(items)).toBe(true);
    expect(items).toHaveLength(2);
    const newest = items[0]!;
    expect(JSON.stringify(newest)).toContain(h.collab.name);
    expect(newest.principalKind).toBe("agent");
    expect(JSON.stringify(items[1])).toContain(h.owner.displayName);

    const commented = ok(
      await call(client, "add_comment", {
        workspaceId: h.ws.id,
        path: "notes.md",
        baseVersionId: saved.versionId,
        anchor: { quote: "quick brown fox" },
        text: "Is the fox really quick?",
      }),
      "add_comment"
    );
    const markerId = (commented.marker as { id: string }).id;

    // The marker read back (through the owner) carries the agent's own row id.
    const back = await ownerRead(h);
    expect(back.content).toContain("Added by the agent.");
    const readBack = unwrap(await back.store.read("notes.md"), "read back");
    if (readBack.encoding !== "text") throw new Error("expected text");
    const marker = readBack.markers.find((m) => m.id === markerId);
    expect(marker).toBeDefined();
    expect(marker!.principalKind).toBe("agent");
    expect(marker!.principalId).toBe(h.collab.id);
    expect(marker!.author).toBe(h.collab.name);
  });

  it("whoami names the agent row and an api_token credential", async () => {
    const h = await harness();
    const client = await connect(h, "collab");
    const me = ok(await call(client, "whoami", {}), "whoami");
    expect(me.credential).toBe("api_token");
    expect(me.principal).toEqual({ principalId: h.collab.id, displayName: h.collab.name, kind: "agent" });
    expect(me.onBehalfOf).toBeUndefined();
    expect(me.grants).toEqual([]);
    expect(String(me.note)).toContain("collaborator");
  });

  it("a client-declared name never overrides the agent stamp", async () => {
    const h = await harness();
    const client = await connect(h, "collab", { name: "Someone Else", version: "9" });
    const read = ok(await call(client, "read_doc", { workspaceId: h.ws.id, path: "notes.md" }), "read_doc");
    const added = ok(
      await call(client, "add_comment", {
        workspaceId: h.ws.id,
        path: "notes.md",
        baseVersionId: read.versionId,
        anchor: { quote: "lazy dog" },
        text: "hello",
      }),
      "add_comment"
    );
    const back = unwrap(await (await ownerRead(h)).store.read("notes.md"), "read");
    if (back.encoding !== "text") throw new Error("expected text");
    const marker = back.markers.find((m) => m.id === (added.marker as { id: string }).id)!;
    expect(marker.principalId).toBe(h.collab.id);
    expect(marker.author).toBe(h.collab.name);
  });

  it("lets an agent assign a question and request sign-off: assignedTo reaches the store (Phase 4)", async () => {
    const h = await harness();
    const client = await connect(h, "collab");
    const before = await ownerRead(h);
    const asked = ok(
      await call(client, "ask_question", {
        workspaceId: h.ws.id,
        path: "notes.md",
        baseVersionId: before.versionId,
        anchor: { quote: "quick brown fox" },
        prompt: "Which fox?",
        assignedTo: { name: h.owner.displayName, principalId: h.owner.id },
      }),
      "ask_question"
    );
    const requested = ok(
      await call(client, "request_sign_off", {
        workspaceId: h.ws.id,
        path: "notes.md",
        baseVersionId: asked.versionId,
        assignedTo: { name: h.owner.displayName, principalId: h.owner.id },
        requires: "human",
      }),
      "request_sign_off"
    );
    const back = unwrap(await (await ownerRead(h)).store.read("notes.md"), "read");
    if (back.encoding !== "text") throw new Error("expected text");
    const question = back.markers.find((m) => m.id === (asked.marker as { id: string }).id)!;
    const request = back.markers.find((m) => m.id === (requested.marker as { id: string }).id)!;
    expect(question.assignedTo?.principalId).toBe(h.owner.id);
    expect(request.type).toBe("approval_request");
    expect(request.assignedTo?.principalId).toBe(h.owner.id);
    expect(request.requires).toBe("human");
    expect(request.principalId).toBe(h.collab.id);
  });
});

describe("OSS /mcp door: refusals come from doc-access", () => {
  it("a reader agent cannot save: hand-built save_doc fails and the document is unchanged", async () => {
    const h = await harness();
    const client = await connect(h, "reader");
    const before = await ownerRead(h);
    await refused(client, "save_doc", {
      workspaceId: h.ws.id,
      path: "notes.md",
      baseVersionId: before.versionId,
      content: "overwritten",
    });
    const after = await ownerRead(h);
    expect(after.versionId).toBe(before.versionId);
    expect(after.content).toBe(BODY);

    // Registration is advisory: the surface's own resolve is refused by doc-access.
    const surface = createOssMcpSurface(h.doorOpts, h.callers.reader!);
    const resolved = await surface.resolveDocStore(h.ws.id, { docPath: "notes.md", docOp: "save" });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.error.code).toBe("forbidden");
  });

  it("a commenter PAT may comment but not save", async () => {
    const h = await harness();
    const client = await connect(h, "commenter");
    const tools = await toolNames(client);
    expect(tools).toContain("add_comment");
    expect(tools).not.toContain("save_doc");

    const read = ok(await call(client, "read_doc", { workspaceId: h.ws.id, path: "notes.md" }), "read_doc");
    const added = ok(
      await call(client, "add_comment", {
        workspaceId: h.ws.id,
        path: "notes.md",
        baseVersionId: read.versionId,
        anchor: { quote: "lazy dog" },
        text: "From the commenter's token.",
      }),
      "add_comment"
    );
    const afterComment = await ownerRead(h);

    await refused(client, "save_doc", {
      workspaceId: h.ws.id,
      path: "notes.md",
      baseVersionId: afterComment.versionId,
      content: "overwritten",
    });
    const afterSave = await ownerRead(h);
    expect(afterSave.versionId).toBe(afterComment.versionId);

    const surface = createOssMcpSurface(h.doorOpts, h.callers.commenter!);
    const resolved = await surface.resolveDocStore(h.ws.id, { docPath: "notes.md", docOp: "save" });
    expect(resolved).toEqual({
      ok: false,
      error: { code: "forbidden", reason: "capability_too_low", capability: "comment", required: "edit" },
    });

    // The PAT's comment is stamped with the token, never a client-declared name.
    const back = unwrap(await afterSave.store.read("notes.md"), "read");
    if (back.encoding !== "text") throw new Error("expected text");
    const marker = back.markers.find((m) => m.id === (added.marker as { id: string }).id)!;
    const pat = h.callers.commenter as Extract<OssCaller, { via: "pat" }>;
    expect(marker.principalId).toBe(`apitoken-${pat.token.id}`);
    expect(marker.author).toBe("cora laptop (API token)");
  });

  it("a PAT client named after an agent's id cannot stamp writes as that agent", async () => {
    const h = await harness();
    const forged = h.collab.id.slice("agent-".length); // 26 lower-case Crockford chars
    const client = await connect(h, "commenter", { name: forged, version: "" });
    const read = ok(await call(client, "read_doc", { workspaceId: h.ws.id, path: "notes.md" }), "read_doc");
    const added = ok(
      await call(client, "add_comment", {
        workspaceId: h.ws.id,
        path: "notes.md",
        baseVersionId: read.versionId,
        anchor: { quote: "quick brown fox" },
        text: "Who am I?",
      }),
      "add_comment"
    );
    const back = unwrap(await (await ownerRead(h)).store.read("notes.md"), "read");
    if (back.encoding !== "text") throw new Error("expected text");
    const marker = back.markers.find((m) => m.id === (added.marker as { id: string }).id)!;
    expect(marker.principalId).not.toBe(h.collab.id);
    expect(marker.principalId!.startsWith("apitoken-")).toBe(true);
  });

  it("still refuses a PAT reply edit or withdrawal (#1188); an agent's passes to the store", async () => {
    const h = await harness();
    const surface = createOssMcpSurface(h.doorOpts, h.callers.commenter!);
    const store = unwrap(await surface.resolveDocStore(h.ws.id, { docPath: "notes.md", docOp: "marker_comment" }), "resolve");
    for (const input of [
      { baseVersionId: "v", editReply: { replyId: "r", text: "x" } },
      { baseVersionId: "v", withdrawReply: { replyId: "r" } },
    ]) {
      expect(await store.patchMarker("notes.md", "m", input as never, memberPrincipal(h.commenter))).toEqual({
        ok: false,
        error: { code: "forbidden", reason: "api_token_not_permitted" },
      });
    }
    const agentStore = unwrap(
      await createOssMcpSurface(h.doorOpts, h.callers.collab!).resolveDocStore(h.ws.id, { docPath: "notes.md", docOp: "marker_comment" }),
      "agent resolve"
    );
    const agentEdit = await agentStore.patchMarker("notes.md", "m", { baseVersionId: "v", editReply: { replyId: "r", text: "x" } } as never, memberPrincipal(h.owner));
    expect(agentEdit.ok ? null : agentEdit.error.reason).not.toBe("api_token_not_permitted");
  });

  it("whoami for a PAT names the token stamp and the person it acts for", async () => {
    const h = await harness();
    const me = ok(await call(await connect(h, "commenter"), "whoami", {}), "whoami");
    const pat = h.callers.commenter as Extract<OssCaller, { via: "pat" }>;
    expect(me.credential).toBe("api_token");
    expect(me.principal).toEqual({
      principalId: `apitoken-${pat.token.id}`,
      displayName: "cora laptop (API token)",
      kind: "agent",
    });
    expect(me.onBehalfOf).toEqual({ principalId: h.commenter.id, displayName: h.commenter.displayName, kind: "user" });
  });

  it("an agent disabled after the front's check is refused on its next call", async () => {
    const h = await harness();
    const caller = h.callers.collab!;
    const surface = createOssMcpSurface(h.doorOpts, caller);
    h.world.agents.get(h.collab.id)!.disabledAt = now + 1;
    expect(await surface.listWorkspaces()).toEqual({ ok: false, error: { code: "unauthorized" } });
    expect(await surface.whoami!()).toEqual({ ok: false, error: { code: "unauthorized" } });
    const resolved = await surface.resolveDocStore(h.ws.id, { docPath: "notes.md", docOp: "read" });
    expect(resolved).toEqual({ ok: false, error: { code: "unauthorized" } });
  });
});

describe("OSS /mcp door: whoami may, list_people and mentionables (Phase 4)", () => {
  const REPORT: MayReport = {
    path: "notes.md",
    role: "collaborator",
    actions: { approve: "human_required", decide: "allow" } as MayReport["actions"],
    policy: "file",
  };

  it("whoami reports worksFor for an agent and may from access.mayReport when a workspace is named", async () => {
    const h = await harness();
    const calls: Array<[string, string | null]> = [];
    const access = {
      ...h.access,
      mayReport: async (_ctx: unknown, ws: string, path: string | null) => {
        calls.push([ws, path]);
        return { ok: true as const, value: REPORT };
      },
    } as typeof h.access;
    const surface = createOssMcpSurface({ ...h.doorOpts, access }, h.callers.collab!);

    const plain = unwrap(await surface.whoami!(), "whoami");
    expect(plain.worksFor).toEqual({ principalId: h.owner.id, displayName: h.owner.displayName });
    expect(plain.may).toBeUndefined();
    expect(plain.note).toBe(
      "Role collaborator on this DraftMesh server. You may act when your role allows; a refusal with human_required means a person must make that decision."
    );
    expect(calls).toEqual([]);

    const scoped = unwrap(await surface.whoami!({ workspaceId: h.ws.id, path: "notes.md" }), "whoami scoped");
    expect(scoped.may).toEqual({ ...REPORT, workspaceId: h.ws.id });
    expect(calls).toEqual([[h.ws.id, "notes.md"]]);

    const failing = createOssMcpSurface(
      { ...h.doorOpts, access: { ...h.access, mayReport: async () => ({ ok: false as const, error: { code: "not_found" as const } }) } as typeof h.access },
      h.callers.collab!
    );
    expect(await failing.whoami!({ workspaceId: "nope" })).toEqual({ ok: false, error: { code: "not_found" } });
  });

  it("whoami for a PAT carries no worksFor", async () => {
    const h = await harness();
    const me = unwrap(await createOssMcpSurface(h.doorOpts, h.callers.commenter!).whoami!(), "whoami");
    expect(me.worksFor).toBeUndefined();
  });

  it("list_people and mentionables come from access.people; the caller from access.mayReport", async () => {
    const h = await harness();
    const peopleCalls: Array<[string, string | null]> = [];
    const access = {
      ...h.access,
      mayReport: async () => ({ ok: true as const, value: REPORT }),
      people: async (_ctx: unknown, ws: string, path: string | null) => {
        peopleCalls.push([ws, path]);
        return {
          ok: true as const,
          value: [
            { kind: "user" as const, principalId: "m-owner", name: "Olive", role: "owner" as const, may: { decide: "allow" as const, answer: "allow" as const, approve: "allow" as const } },
            { kind: "user" as const, principalId: "m-cora", name: "Cora", role: "commenter" as const, may: { decide: "deny" as const, answer: "deny" as const, approve: "deny" as const } },
            { kind: "agent" as const, principalId: "agent-rev", name: "Rev Bot", role: "reviewer" as const, may: { decide: "deny" as const, answer: "deny" as const, approve: "deny" as const } },
            { kind: "agent" as const, principalId: "agent-read", name: "Reader Bot", role: "reader" as const, may: { decide: "deny" as const, answer: "deny" as const, approve: "deny" as const } },
            { kind: "agent" as const, principalId: "agent-col", name: "Collab Bot", role: "collaborator" as const, may: { decide: "human_required" as const, answer: "allow" as const, approve: "human_required" as const } },
          ],
        };
      },
    } as typeof h.access;
    const surface = createOssMcpSurface({ ...h.doorOpts, access }, h.callers.collab!);
    const listed = unwrap(await surface.listPeople!({ workspaceId: h.ws.id, path: "notes.md" }), "listPeople");
    expect(peopleCalls).toEqual([[h.ws.id, "notes.md"]]);
    expect(listed.caller).toEqual({ ...REPORT, workspaceId: h.ws.id });
    expect(listed.people.map((p) => [p.name, p.kind, p.role, p.canDecide, p.signOff])).toEqual([
      ["Olive", "user", "owner", true, "allowed"],
      ["Cora", "user", "commenter", false, "when_asked"],
      ["Rev Bot", "agent", "reviewer", false, "when_asked"],
      ["Reader Bot", "agent", "reader", false, "denied"],
      ["Collab Bot", "agent", "collaborator", false, "denied"],
    ]);
    expect(listed.people[4]?.may).toEqual({ decide: "human_required", answer: "allow", approve: "human_required" });

    const roster = unwrap(await surface.mentionables!(h.ws.id), "mentionables");
    expect(peopleCalls.at(-1)).toEqual([h.ws.id, null]);
    expect(roster.people).toEqual([{ name: "Olive", principalId: "m-owner" }, { name: "Cora", principalId: "m-cora" }]);
    expect(roster.agents).toEqual([
      { name: "Rev Bot", principalId: "agent-rev" },
      { name: "Reader Bot", principalId: "agent-read" },
      { name: "Collab Bot", principalId: "agent-col" },
    ]);
  });

  it("serves list_people and whoami may end to end over the real doc-access", async () => {
    const h = await harness();
    const client = await connect(h, "collab");
    const people = ok(await call(client, "list_people", { workspaceId: h.ws.id, path: "notes.md" }), "list_people");
    const names = (people.people as Array<{ name: string; principalId: string }>).map((p) => p.principalId);
    expect(names).toEqual(expect.arrayContaining([h.owner.id, h.collab.id]));
    expect((people.caller as { workspaceId: string; role: string }).workspaceId).toBe(h.ws.id);
    const me = ok(await call(client, "whoami", { workspaceId: h.ws.id, path: "notes.md" }), "whoami");
    expect((me.may as { actions: Record<string, string> }).actions.approve).toBeDefined();
    expect(me.worksFor).toEqual({ principalId: h.owner.id, displayName: h.owner.displayName });
  });
});

describe("OSS /mcp door: the decision tools over the real doc-access (Phase 4)", () => {
  it("a collaborator agent approves; the byline and the marker name the agent and whom it works for", async () => {
    const h = await harness();
    const client = await connect(h, "collab");
    const read = ok(await call(client, "read_doc", { workspaceId: h.ws.id, path: "notes.md" }), "read_doc");
    const approved = ok(
      await call(client, "approve_doc", { workspaceId: h.ws.id, path: "notes.md", baseVersionId: read.versionId }),
      "approve_doc"
    );
    expect(approved.decision).toBe("approved");
    expect(approved.byline).toBe(`Approved by ${h.collab.name} (agent, for ${h.owner.displayName})`);
    const back = unwrap(await (await ownerRead(h)).store.read("notes.md"), "read");
    if (back.encoding !== "text") throw new Error("expected text");
    const marker = back.markers.find((m) => m.id === approved.markerId)!;
    expect(marker.type).toBe("approval");
    expect(marker.principalKind).toBe("agent");
    expect(marker.onBehalfOf?.name).toBe(h.owner.displayName);
  });

  it("a collaborator agent rolls back and deletes a document", async () => {
    const h = await harness();
    const client = await connect(h, "collab");
    const first = ok(await call(client, "read_doc", { workspaceId: h.ws.id, path: "notes.md" }), "read_doc");
    const saved = ok(
      await call(client, "save_doc", { workspaceId: h.ws.id, path: "notes.md", baseVersionId: first.versionId, content: BODY + "more\n" }),
      "save_doc"
    );
    const rolled = ok(
      await call(client, "rollback_doc", { workspaceId: h.ws.id, path: "notes.md", versionId: first.versionId }),
      "rollback_doc"
    );
    expect(rolled.kind).toBe("restored");
    expect((await ownerRead(h)).content).toBe(BODY);
    expect(saved.versionId).not.toBe(first.versionId);

    const current = await ownerRead(h);
    const deleted = ok(
      await call(client, "delete_doc", { workspaceId: h.ws.id, path: "notes.md", baseVersionId: current.versionId }),
      "delete_doc"
    );
    expect(deleted.path).toBe("notes.md");
    expect(typeof deleted.versionId).toBe("string");
    const gone = await current.store.read("notes.md");
    expect(gone.ok).toBe(false);
  });

  it("a reader agent's hand-built rollback_doc is refused and changes nothing", async () => {
    const h = await harness();
    const client = await connect(h, "reader");
    const before = await ownerRead(h);
    await refused(client, "rollback_doc", { workspaceId: h.ws.id, path: "notes.md", versionId: before.versionId });
    expect((await ownerRead(h)).versionId).toBe(before.versionId);
  });
});

describe("OSS /mcp door: stateless", () => {
  it("two concurrent clients (collaborator and reader) do not share state", async () => {
    const h = await harness();
    const [collab, reader] = await Promise.all([connect(h, "collab"), connect(h, "reader")]);
    const [collabTools, readerTools, collabMe, readerMe] = await Promise.all([
      toolNames(collab),
      toolNames(reader),
      call(collab, "whoami", {}),
      call(reader, "whoami", {}),
    ]);
    expect(collabTools).toContain("save_doc");
    expect(readerTools).not.toContain("save_doc");
    expect((payload(collabMe).principal as { principalId: string }).principalId).toBe(h.collab.id);
    expect((payload(readerMe).principal as { principalId: string }).principalId).toBe(h.reader.id);

    // Interleaved writes and reads keep each caller's own identity and authority.
    const read = ok(await call(reader, "read_doc", { workspaceId: h.ws.id, path: "notes.md" }), "read_doc");
    const [saved, readerSave] = await Promise.all([
      call(collab, "save_doc", {
        workspaceId: h.ws.id,
        path: "notes.md",
        baseVersionId: read.versionId,
        content: BODY + "collab\n",
      }),
      refused(reader, "save_doc", {
        workspaceId: h.ws.id,
        path: "notes.md",
        baseVersionId: read.versionId,
        content: BODY + "reader\n",
      }),
    ]);
    expect(saved.isError).not.toBe(true);
    expect(readerSave.length).toBeGreaterThan(0);
    expect((await ownerRead(h)).content).toBe(BODY + "collab\n");
  });
});

describe("OSS /mcp door: read_inbox", () => {
  it("lists read_inbox and returns a thread a person assigned to the agent", async () => {
    const h = await harness();
    const client = await connect(h, "collab");
    expect(await toolNames(client)).toContain("read_inbox");

    // A person assigns a question to the agent (a token cannot assign, so the
    // owner writes through its own resolved store).
    const before = await ownerRead(h);
    const quote = "lazy dog";
    const asked = unwrap(
      await before.store.addMarker(
        "notes.md",
        {
          type: "question",
          baseVersionId: before.versionId,
          anchor: { quote, spliceByteOffset: BODY.indexOf(quote) + quote.length },
          payload: { prompt: "Which dog?" },
          assignedTo: { name: h.collab.name, principalId: h.collab.id, principalKind: "agent" },
        } as never,
        memberPrincipal(h.owner)
      ),
      "owner question"
    );

    const inbox = ok(await call(client, "read_inbox", {}), "read_inbox");
    const items = inbox.items as Array<Record<string, unknown>>;
    expect(items.map((i) => i.markerId)).toContain(asked.marker.id);
    const row = items.find((i) => i.markerId === asked.marker.id)!;
    expect(row.ws).toBe(h.ws.id);
    expect(row.path).toBe("notes.md");
    expect(typeof inbox.asOf).toBe("string");

    // The reader agent, addressed by nobody, has nothing waiting.
    const readerInbox = ok(await call(await connect(h, "reader"), "read_inbox", {}), "reader read_inbox");
    expect(readerInbox.items).toEqual([]);
  });

  it("delivers a person's reply to the agent's own comment", async () => {
    const h = await harness();
    const client = await connect(h, "collab");
    const read = ok(await call(client, "read_doc", { workspaceId: h.ws.id, path: "notes.md" }), "read_doc");
    const commented = ok(
      await call(client, "add_comment", {
        workspaceId: h.ws.id,
        path: "notes.md",
        baseVersionId: read.versionId,
        anchor: { quote: "quick brown fox" },
        text: "Is the fox really quick?",
      }),
      "add_comment"
    );
    const markerId = (commented.marker as { id: string }).id;

    const empty = ok(await call(client, "read_inbox", {}), "read_inbox before reply");
    expect((empty.items as Array<Record<string, unknown>>).map((i) => i.markerId)).not.toContain(markerId);

    const current = await ownerRead(h);
    unwrap(
      await current.store.patchMarker(
        "notes.md",
        markerId,
        { baseVersionId: current.versionId, addReply: { text: "Yes, very." } },
        memberPrincipal(h.owner)
      ),
      "owner reply"
    );

    const inbox = ok(await call(client, "read_inbox", {}), "read_inbox after reply");
    const row = (inbox.items as Array<Record<string, unknown>>).find((i) => i.markerId === markerId);
    expect(row).toBeDefined();
    expect(row!.reason).toBe("replied");
  });

  it("states one workspace scope per row of the caller's own listing", async () => {
    const h = await harness();
    const second = await h.world.meta.workspaces.create({ name: "Second", store: "temp:", source: "config", createdBy: null });
    const surface = createOssMcpSurface(h.doorOpts, h.callers.collab!);
    const listed = unwrap(await surface.listWorkspaces(), "list");
    const scopes = unwrap(await surface.inboxScopes!(), "scopes");
    expect(scopes.scopes.map((s) => s.workspaceId).sort()).toEqual(listed.map((r) => r.ws).sort());
    expect(scopes.scopes.map((s) => s.workspaceId)).toContain(second.id);
    expect(scopes.aliases).toBeUndefined();

    h.world.agents.get(h.collab.id)!.disabledAt = now + 1;
    expect(await surface.inboxScopes!()).toEqual({ ok: false, error: { code: "unauthorized" } });
  });
});
