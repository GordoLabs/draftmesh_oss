// Phase 6 (p6-interfaces §6, mcp-door rows): the `oauth` caller on the OSS /mcp door, over the
// REAL createOssDocAccess, the real policy evaluator, an in-memory SQLite MetaStore and the memory
// version store. An OAuth client is an assistant acting for the member — exactly a PAT's posture:
// stamped `apitoken-oauth_…` (non-human), the member in onBehalfOf, the same token refusals.
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createMemoryVersionStore } from "@draftmesh/store-memory";
import type { DocResult } from "@draftmesh/engine/docs/doc-store";
import { isNonHumanStampId } from "@draftmesh/engine/docs/author-stamp";
import { createPolicyEvaluator } from "@draftmesh/engine/policy/evaluate";
import type { MemberRecord, MetaStore, TokenRecord, WorkspaceRecord } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import { createOssDocAccess } from "@draftmesh/server/docs/doc-access";
import type { OssDocAccess } from "@draftmesh/server/docs/doc-access-types";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { memberPrincipal, oauthGrantId, type OAuthGrant, type OssCaller } from "@draftmesh/server/oss/identity";
import { createOssMcpDoor, createOssMcpSurface, writeIdentityFor, type OssMcpDoorOptions } from "../../src/oss/mcp-door.js";

const BODY = "# Notes\n\nThe quick brown fox jumps over the lazy dog.\n";
const NOW = Date.now();

function unwrap<T>(result: DocResult<T>, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

interface World {
  meta: MetaStore;
  access: OssDocAccess;
  doorOpts: OssMcpDoorOptions;
  installId: string;
  ws: WorkspaceRecord;
  member: MemberRecord;
  grant: OAuthGrant;
  oauth: OssCaller;
  pat: OssCaller;
}

let w: World;

async function world(): Promise<World> {
  const meta = await openSqliteMetaStore(":memory:");
  const installId = await meta.install.id();
  const versions = createMemoryVersionStore();
  const policy = createPolicyEvaluator();
  const access = createOssDocAccess({
    meta,
    installId,
    openBackend: async (row) => versions.backendFor("oss", row.id),
    describeStore: () => "temporary memory store",
    defaultStore: "temp:",
    maxDocumentBytes: 1_000_000,
    policy,
  });
  const member = await meta.members.create({
    email: "ada@example.com",
    displayName: "Ada",
    role: "editor",
    externalSubject: "oidc:https://id.example.com#user-1",
  });
  const ws = await meta.workspaces.create({ name: "Main", store: "temp:", source: "config", createdBy: null });
  const seedStore = unwrap(
    await access.resolver.resolve(ws.id, {
      principalId: member.id,
      organizationId: installId,
      callerEmail: member.email,
      callerDisplay: member.displayName,
      docPath: "notes.md",
      docOp: "save",
    }),
    "seed resolve",
  );
  unwrap(await seedStore.save("notes.md", { content: BODY, baseVersionId: "" }, memberPrincipal(member)), "seed");

  const grant: OAuthGrant = { issuer: "https://id.example.com", clientId: "claude-desktop", expiresAt: NOW + 3_600_000 };
  const token: TokenRecord = {
    id: ulid(), kind: "pat", tokenHash: "0".repeat(64), prefix: "dm_pat_xxxxx", name: "ada laptop",
    memberId: member.id, agentId: null, createdBy: member.id, createdAt: NOW, expiresAt: null, lastUsedAt: null, revokedAt: null,
  };
  return {
    meta, access, installId, ws, member, grant,
    doorOpts: { access, installId, publicOrigin: () => "http://127.0.0.1:4400", policy },
    oauth: { kind: "member", via: "oauth", member, grant },
    pat: { kind: "member", via: "pat", member, token },
  };
}

beforeEach(async () => {
  resetTipSnapshotCache();
  w = await world();
});

afterEach(async () => {
  await w.access.close();
  await w.meta.close();
});

describe("OSS /mcp door: the oauth caller", () => {
  it("whoami: credential oauth, an apitoken-oauth_ non-human stamp, the member onBehalfOf, an OAuth note", async () => {
    const me = unwrap(await createOssMcpSurface(w.doorOpts, w.oauth).whoami!(), "whoami");
    expect(me.credential).toBe("oauth");
    expect(me.principal.principalId).toBe(`apitoken-${oauthGrantId(w.grant)}`);
    expect(me.principal.principalId.startsWith("apitoken-oauth_")).toBe(true);
    expect(isNonHumanStampId(me.principal.principalId)).toBe(true);
    expect(me.principal.displayName).toBe("claude-desktop (OAuth)");
    expect(me.principal.kind).toBe("agent");
    expect(me.onBehalfOf).toEqual({ principalId: w.member.id, displayName: "Ada", kind: "user" });
    expect(me.note).toContain("OAuth client acting for Ada, role editor");
    expect(me.note).toContain("Writes are stamped with the client");
  });

  it("createWorkspace: only for a connected app, only when its member may, and decided by doc-access", async () => {
    const createWorkspace: OssMcpDoorOptions["createWorkspace"] = (ctx, { name }) => w.access.createWorkspace(ctx, { name });
    const doorOpts = { ...w.doorOpts, createWorkspace };
    expect(createOssMcpSurface(w.doorOpts, w.oauth).createWorkspace).toBeUndefined();
    expect(createOssMcpSurface(doorOpts, w.pat).createWorkspace).toBeUndefined();

    const surface = createOssMcpSurface(doorOpts, w.oauth);
    const made = unwrap(await surface.createWorkspace!({ name: "Our deployments" }), "create");
    expect(made.path).toBe("Our deployments");
    expect((await w.meta.workspaces.get(made.ws))?.createdBy).toBe(w.member.id);
    expect(await surface.createWorkspace!({ name: "Our deployments" })).toMatchObject({ ok: false, error: { code: "already_exists" } });

    const commenter = await w.meta.members.create({ email: "cy@example.com", displayName: "Cy", role: "commenter", externalSubject: null });
    const reading = { ...w.oauth, member: commenter } as OssCaller;
    expect(createOssMcpSurface(doorOpts, reading).createWorkspace).toBeUndefined();

    // Demoted after the surface was built: doc-access reads the member again.
    await w.meta.members.update(w.member.id, { role: "commenter" });
    expect(await surface.createWorkspace!({ name: "Another" })).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it("writeIdentityFor names the client, or a generic MCP client when the token carries none", () => {
    const id = writeIdentityFor(w.oauth);
    expect(id.name.endsWith("(OAuth)")).toBe(true);
    expect(id.name).toBe("claude-desktop (OAuth)");
    expect(id.principalId).toBe(`apitoken-${oauthGrantId(w.grant)}`);
    const anon = writeIdentityFor({ ...w.oauth, grant: { ...w.grant, clientId: null } } as OssCaller);
    expect(anon.name).toBe("MCP client (OAuth)");
    expect(isNonHumanStampId(anon.principalId)).toBe(true);
  });

  it("resolveDocStore: the real doc-access accepts the oauth_ posture and the doc reads", async () => {
    const surface = createOssMcpSurface(w.doorOpts, w.oauth);
    const store = unwrap(await surface.resolveDocStore(w.ws.id, { docPath: "notes.md", docOp: "read" }), "resolve");
    const read = unwrap(await store.read("notes.md"), "read");
    if (read.encoding !== "text") throw new Error("expected text");
    expect(read.content).toBe(BODY);
  });

  it("a member disabled after the token was verified: whoami answers unauthorized", async () => {
    await w.meta.members.update(w.member.id, { disabledAt: NOW });
    expect(await createOssMcpSurface(w.doorOpts, w.oauth).whoami!()).toEqual({ ok: false, error: { code: "unauthorized" } });
  });

  it("gets a PAT's refusals: a reply edit or withdrawal is api_token_not_permitted", async () => {
    const store = unwrap(
      await createOssMcpSurface(w.doorOpts, w.oauth).resolveDocStore(w.ws.id, { docPath: "notes.md", docOp: "marker_comment" }),
      "resolve",
    );
    for (const input of [
      { baseVersionId: "v", editReply: { replyId: "r", text: "x" } },
      { baseVersionId: "v", withdrawReply: { replyId: "r" } },
    ]) {
      expect(await store.patchMarker("notes.md", "m", input as never, memberPrincipal(w.member))).toEqual({
        ok: false,
        error: { code: "forbidden", reason: "api_token_not_permitted" },
      });
    }
  });

  it("an assignedTo question is decided exactly as for the same member's PAT (policy, not the door)", async () => {
    const outcomes: unknown[] = [];
    for (const caller of [w.pat, w.oauth]) {
      const store = unwrap(
        await createOssMcpSurface(w.doorOpts, caller).resolveDocStore(w.ws.id, { docPath: "notes.md", docOp: "marker_comment" }),
        "resolve",
      );
      const head = unwrap(await store.read("notes.md"), "read");
      const quote = "lazy dog";
      const added = await store.addMarker(
        "notes.md",
        {
          type: "question",
          baseVersionId: head.versionId,
          anchor: { quote, spliceByteOffset: BODY.indexOf(quote) + quote.length },
          payload: { prompt: "Which dog?" },
          assignedTo: { name: "Ada", principalId: w.member.id, principalKind: "user" },
        } as never,
        memberPrincipal(w.member),
      );
      outcomes.push(added.ok ? "ok" : added.error);
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  it("PAT and agent outputs are unchanged", async () => {
    const pat = unwrap(await createOssMcpSurface(w.doorOpts, w.pat).whoami!(), "pat whoami");
    expect(pat.credential).toBe("api_token");
    expect(pat.principal.principalId.startsWith("apitoken-")).toBe(true);
    expect(pat.principal.principalId.startsWith("apitoken-oauth_")).toBe(false);
    expect(pat.principal.displayName).toBe("ada laptop (API token)");
    expect(pat.note).toBe(
      "Role editor on this DraftMesh server. You may act when your role allows; a refusal with human_required means a person must make that decision.",
    );

    const created = await w.meta.agents.create({ name: "Scribe", role: "reviewer", worksFor: w.member.id, createdBy: w.member.id });
    const agentToken: TokenRecord = {
      id: ulid(), kind: "agent", tokenHash: "1".repeat(64), prefix: "dm_agt_xxxxx", name: "agent:Scribe",
      memberId: null, agentId: created.id, createdBy: w.member.id, createdAt: NOW, expiresAt: null, lastUsedAt: null, revokedAt: null,
    };
    const agentCaller: OssCaller = { kind: "agent", agent: created, token: agentToken };
    expect(writeIdentityFor(agentCaller)).toEqual({ name: "Scribe", principalId: created.id });
    const me = unwrap(await createOssMcpSurface(w.doorOpts, agentCaller).whoami!(), "agent whoami");
    expect(me.credential).toBe("api_token");
    expect(me.note.startsWith("Role reviewer on this DraftMesh server.")).toBe(true);
  });
});

describe("OSS /mcp door over a real MCP client: the oauth stamp cannot be chosen by the client", () => {
  let server: http.Server | null = null;
  let client: Client | null = null;
  afterEach(async () => {
    await client?.close().catch(() => {});
    client = null;
    if (server !== null) {
      server.closeAllConnections();
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
  });

  function ok(result: CallToolResult, what: string): Record<string, unknown> {
    const first = result.content[0];
    if (result.isError === true || first === undefined || first.type !== "text") {
      throw new Error(`${what} failed: ${JSON.stringify(result.content)}`);
    }
    return JSON.parse(first.text) as Record<string, unknown>;
  }

  it("whoami and add_comment carry apitoken-oauth_…, even for a client named like an agent id", async () => {
    const door = createOssMcpDoor(w.doorOpts);
    server = http.createServer((req, res) => {
      // Re-read the member per request, as the front's verify does.
      void w.meta.members.get(w.member.id).then((member) =>
        door(req, res, { ...w.oauth, member: member! } as OssCaller).catch((err: unknown) => {
          if (!res.headersSent) res.writeHead(500).end(String(err));
        }),
      );
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const forged = `agent-${ulid().toLowerCase()}`;
    client = new Client({ name: forged, version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    const stamp = `apitoken-${oauthGrantId(w.grant)}`;

    const me = ok((await client.callTool({ name: "whoami", arguments: {} })) as CallToolResult, "whoami");
    expect(me.credential).toBe("oauth");
    expect((me.principal as { principalId: string }).principalId).toBe(stamp);
    expect((me.principal as { displayName: string }).displayName).toBe("claude-desktop (OAuth)");

    const read = ok(
      (await client.callTool({ name: "read_doc", arguments: { workspaceId: w.ws.id, path: "notes.md" } })) as CallToolResult,
      "read_doc",
    );
    const added = ok(
      (await client.callTool({
        name: "add_comment",
        arguments: {
          workspaceId: w.ws.id,
          path: "notes.md",
          baseVersionId: read.versionId,
          anchor: { quote: "quick brown fox" },
          text: "From an OAuth client",
        },
      })) as CallToolResult,
      "add_comment",
    );
    const store = unwrap(
      await createOssMcpSurface(w.doorOpts, w.pat).resolveDocStore(w.ws.id, { docPath: "notes.md", docOp: "read" }),
      "resolve",
    );
    const back = unwrap(await store.read("notes.md"), "read back");
    if (back.encoding !== "text") throw new Error("expected text");
    const marker = back.markers.find((m) => m.id === (added.marker as { id: string }).id)!;
    expect(marker.principalId).toBe(stamp);
    expect(marker.principalId).not.toBe(forged);
    expect(marker.author).toBe("claude-desktop (OAuth)");
  });
});
