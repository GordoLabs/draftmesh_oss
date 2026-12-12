// Phase 6 acceptance, Docker-free: /mcp OAuth on a composed OSS host (provider oidc, the fake
// issuer). A real MCP SDK client discovers the authorization server through the protected-resource
// metadata, an issuer-minted access token for the owner's linked subject reaches `whoami` as an
// oauth caller, and the refusals (wrong audience, unknown subject) answer as p6-interfaces §10 says.
// dm_ bearers keep working beside it; a host whose issuer offers no registration is bearer-only.
import * as fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../../../test/helpers/fake-oidc-issuer.js";
import { createInstanceAdmin } from "../../src/oss/instance-admin.js";
import { bootHost, createTestBrowser, decodeHtml, rawRequest, setupLinkFrom, type BootedHost, type RawReply } from "./e2e-browser.js";

const ADA = { sub: "user-1", email: "ada@example.com", emailVerified: true, name: "Ada Lovelace" } as const;
const clients: Client[] = [];
const hosts: BootedHost[] = [];
const issuers: FakeOidcIssuer[] = [];

afterAll(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  for (const h of hosts.splice(0)) {
    await h.close().catch(() => {});
    fs.rmSync(h.cwd, { recursive: true, force: true });
  }
  for (const i of issuers.splice(0)) await i.close().catch(() => {});
});

function oidcEnv(issuer: FakeOidcIssuer): Record<string, string> {
  return {
    DRAFTMESH_AUTH_PROVIDER: "oidc",
    DRAFTMESH_OIDC_ISSUER: issuer.issuer,
    DRAFTMESH_OIDC_CLIENT_ID: issuer.clientId,
    DRAFTMESH_OIDC_CLIENT_SECRET: issuer.clientSecret ?? "",
  };
}

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1.0.0" } },
});

function rawMcp(origin: string, bearer?: string): Promise<RawReply> {
  return rawRequest(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: INITIALIZE,
  });
}

async function connect(origin: string, bearer: string): Promise<Client> {
  const client = new Client({ name: "mcp-oauth-e2e", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  clients.push(client);
  return client;
}

async function whoami(client: Client): Promise<Record<string, unknown>> {
  const result = (await client.callTool({ name: "whoami", arguments: {} })) as CallToolResult;
  const first = result.content[0];
  if (result.isError === true || first === undefined || first.type !== "text") {
    throw new Error(`whoami failed: ${JSON.stringify(result.content)}`);
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("/mcp OAuth with a registration-capable issuer", () => {
  let issuer: FakeOidcIssuer;
  let host: BootedHost;
  let origin: string;
  let ownerId: string;

  beforeAll(async () => {
    issuer = await startFakeOidcIssuer({ registration: true, user: { ...ADA } });
    issuers.push(issuer);
    host = await bootHost({ env: oidcEnv(issuer) });
    hosts.push(host);
    origin = host.origin;

    // The owner signs in through the browser, which links subject user-1 to the owner row.
    const b = createTestBrowser();
    const landing = await b.go(setupLinkFrom(host.log));
    const m = /href="([^"]*continue=1[^"]*)"/.exec(landing.text);
    if (m === null) throw new Error(`no Continue link:\n${landing.text}`);
    const done = await b.go(new URL(decodeHtml(m[1]!), origin).toString());
    expect(done.url).toBe(`${origin}/`);
    const owner = (await host.server.meta.members.list()).find((row) => row.role === "owner");
    expect(owner?.email).toBe("ada@example.com");
    ownerId = owner!.id;
  });

  it("1. client discovery: PRM names the issuer (no scopes_supported); the issuer advertises registration", async () => {
    const prm = await discoverOAuthProtectedResourceMetadata(new URL(`${origin}/mcp`));
    expect(prm.resource).toBe(`${origin}/mcp`);
    expect(prm.authorization_servers?.[0]).toBe(issuer.issuer);
    expect(prm.scopes_supported).toBeUndefined();

    const as = await discoverAuthorizationServerMetadata(issuer.issuer);
    expect(as).toBeDefined();
    expect(as!.registration_endpoint).toBe(`${issuer.issuer}/register`);
  });

  it("2. an unauthenticated POST /mcp is a 401 pointing at the protected-resource metadata", async () => {
    const r = await rawMcp(origin);
    expect(r.status).toBe(401);
    const challenge = String(r.headers["www-authenticate"] ?? "");
    expect(challenge).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
    expect(challenge).not.toContain("error=");
  });

  it("3. an issuer-minted token for the owner's subject: MCP connect, whoami is oauth on behalf of the owner", async () => {
    const token = await issuer.mintAccessToken({ sub: "user-1", aud: `${origin}/mcp`, azp: "dyn-1" });
    const client = await connect(origin, token);
    const me = await whoami(client);
    expect(me["credential"]).toBe("oauth");
    expect((me["onBehalfOf"] as { principalId: string }).principalId).toBe(ownerId);
  });

  it("4. a token for the wrong audience (the sign-in client id) → 401 invalid_token", async () => {
    const token = await issuer.mintAccessToken({ sub: "user-1", aud: issuer.clientId });
    const r = await rawMcp(origin, token);
    expect(r.status).toBe(401);
    const challenge = String(r.headers["www-authenticate"] ?? "");
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("5. a valid token whose subject is not a member → 403 not_a_member, and no member row appears", async () => {
    const before = (await host.server.meta.members.list()).length;
    const token = await issuer.mintAccessToken({ sub: "stranger", aud: `${origin}/mcp` });
    const r = await rawMcp(origin, token);
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body)).toMatchObject({ code: "forbidden", reason: "not_a_member" });
    expect((await host.server.meta.members.list()).length).toBe(before);
  });

  it("6. a dm_agt_ agent token still works on /mcp beside OAuth", async () => {
    const admin = createInstanceAdmin({ meta: host.server.meta, publicOrigin: () => origin, providerKind: "oidc" });
    const { rawToken } = await admin.createAgent({ name: "e2e-bot", worksFor: null, createdBy: ownerId });
    expect(rawToken.startsWith("dm_agt_")).toBe(true);
    const client = await connect(origin, rawToken);
    const me = await whoami(client);
    expect(me["credential"]).toBe("api_token");
    expect((me["principal"] as { kind: string }).kind).toBe("agent");
  });
});

describe("/mcp on an oidc host whose issuer offers no registration (bearer-only)", () => {
  let issuer: FakeOidcIssuer;
  let host: BootedHost;

  beforeAll(async () => {
    issuer = await startFakeOidcIssuer({ registration: false, user: { ...ADA } });
    issuers.push(issuer);
    host = await bootHost({ env: oidcEnv(issuer) });
    hosts.push(host);
  });

  it("7. PRM is a 404 and a valid-looking JWT gets the bare 401", async () => {
    for (const p of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const prm = await rawRequest(`${host.origin}${p}`, { headers: { accept: "application/json" } });
      expect(prm.status, p).toBe(404);
      expect(JSON.parse(prm.body)).toMatchObject({ code: "not_found" });
    }
    const token = await issuer.mintAccessToken({ sub: "user-1", aud: `${host.origin}/mcp` });
    const r = await rawMcp(host.origin, token);
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toBe('Bearer realm="draftmesh"');
  });
});
