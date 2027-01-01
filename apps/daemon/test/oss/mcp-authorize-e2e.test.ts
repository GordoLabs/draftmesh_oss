// Connecting an app to /mcp with only the server's address, on a composed host with email + password
// sign-in: the MCP SDK's own OAuth client discovers, registers, sends the person to approve, exchanges
// the code, calls a tool and refreshes. Then the refusals, disconnecting, and provider none.
import * as fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { auth, UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { codeChallengeS256, generateCodeVerifier } from "@draftmesh/server/auth/pkce";
import { api, bootHost, createTestBrowser, discoverToken, rawRequest, sessionCookie, setupLinkFrom, type BootedHost, type RawReply, type TestBrowser } from "./e2e-browser.js";

const REDIRECT = "https://app.example.com/oauth/callback";
const PASSWORD = "correct horse battery staple";
const hosts: BootedHost[] = [];
afterAll(async () => {
  for (const h of hosts.splice(0)) {
    await h.close().catch(() => {});
    fs.rmSync(h.cwd, { recursive: true, force: true });
  }
});

/** The SDK's client side, remembering where it would have opened a browser. */
function appProvider(name = "Test App") {
  const state: { client?: unknown; tokens?: { access_token: string; refresh_token?: string }; verifier: string; opened: URL | null } = {
    verifier: "",
    opened: null,
  };
  const provider = {
    redirectUrl: REDIRECT,
    clientMetadata: { client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post" },
    state: () => "state-123",
    clientInformation: () => state.client,
    saveClientInformation: (c: unknown) => void (state.client = c),
    tokens: () => state.tokens,
    saveTokens: (t: { access_token: string; refresh_token?: string }) => void (state.tokens = t),
    redirectToAuthorization: (u: URL) => void (state.opened = u),
    saveCodeVerifier: (v: string) => void (state.verifier = v),
    codeVerifier: () => state.verifier,
  } as unknown as OAuthClientProvider;
  return { provider, state };
}

function form(origin: string, path: string, fields: Record<string, string>): Promise<RawReply> {
  return rawRequest(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

function initialize(origin: string, bearer?: string): Promise<RawReply> {
  return rawRequest(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
    }),
  });
}

async function register(origin: string, body: unknown): Promise<RawReply> {
  return rawRequest(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function authorizeUrl(origin: string, clientId: string, over: Record<string, string> = {}): string {
  return `${origin}/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "s",
    code_challenge: codeChallengeS256("v".repeat(43)),
    code_challenge_method: "S256",
    ...over,
  }).toString()}`;
}

/** Opens the approval page and answers it; the URL the app's browser tab ends on. */
async function decide(b: TestBrowser, origin: string, url: string, decision: "approve" | "deny"): Promise<URL> {
  const page = await b.go(url);
  expect(page.status).toBe(200);
  const f = b.form(page.text);
  const done = await b.go(new URL(f.action, origin).toString(), {
    method: "POST",
    form: { ...f.fields, decision },
    origin,
    stopAt: [new URL(REDIRECT).origin],
  });
  return new URL(done.location ?? "about:blank");
}

async function whoami(origin: string, provider: OAuthClientProvider): Promise<Record<string, unknown>> {
  const client = new Client({ name: "e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider: provider }));
  try {
    const result = (await client.callTool({ name: "whoami", arguments: {} })) as CallToolResult;
    const first = result.content[0];
    if (first === undefined || first.type !== "text") throw new Error("whoami answered no text");
    return JSON.parse(first.text) as Record<string, unknown>;
  } finally {
    await client.close();
  }
}

describe("email + password sign-in", () => {
  let host: BootedHost;
  let origin: string;
  const owner = createTestBrowser();
  const app = appProvider();

  beforeAll(async () => {
    host = await bootHost({ env: { DRAFTMESH_AUTH_PROVIDER: "builtin" } });
    hosts.push(host);
    origin = host.origin;
    const setup = await owner.go(setupLinkFrom(host.log));
    const f = owner.form(setup.text);
    await owner.go(new URL(f.action, origin).toString(), {
      method: "POST",
      origin,
      form: { ...f.fields, displayName: "Ada", name: "Ada", email: "ada@example.com", password: PASSWORD, confirm: PASSWORD },
    });
    expect(sessionCookie(owner, origin)).not.toBeNull();
  });

  it("the MCP SDK connects from the address alone: approve in the browser, then whoami is the app, for the person", async () => {
    // No token: the SDK is sent to discover, register and open a browser.
    await expect(whoami(origin, app.provider)).rejects.toBeInstanceOf(UnauthorizedError);
    const opened = app.state.opened!;
    expect(opened.origin + opened.pathname).toBe(`${origin}/oauth/authorize`);
    expect(opened.searchParams.get("resource")).toBe(`${origin}/mcp`);

    const back = await decide(owner, origin, opened.toString(), "approve");
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("state-123");
    expect(back.searchParams.get("iss")).toBe(origin);

    const code = back.searchParams.get("code")!;
    expect(await auth(app.provider, { serverUrl: `${origin}/mcp`, authorizationCode: code })).toBe("AUTHORIZED");
    const me = await whoami(origin, app.provider);
    expect(me["credential"]).toBe("oauth");
    expect(me["principal"]).toMatchObject({ displayName: "Test App (OAuth)", kind: "agent" });
    expect(me["onBehalfOf"]).toMatchObject({ displayName: "Ada" });
  });

  it("the SDK refreshes an expired access token by itself", async () => {
    const before = app.state.tokens!;
    app.state.tokens = { ...before, access_token: "dm_oat_expired" };
    expect((await whoami(origin, app.provider))["credential"]).toBe("oauth");
    expect(app.state.tokens!.refresh_token).not.toBe(before.refresh_token);
  });

  it("the app creates a workspace for the person, and saves a document there", async () => {
    const client = new Client({ name: "e2e", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider: app.provider }));
    const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
      const first = result.content[0];
      if (result.isError === true || first?.type !== "text") throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
      return JSON.parse(first.text) as Record<string, unknown>;
    };
    try {
      const made = await call("create_workspace", { name: "Our deployments", kind: "project" });
      expect(made).toMatchObject({ path: "Our deployments", kind: "project", access: "owner" });
      await call("save_doc", { workspaceId: made["ws"], path: "deployments.md", content: "# Deployments\n" });
      expect((await call("read_doc", { workspaceId: made["ws"], path: "deployments.md" }))["content"]).toBe("# Deployments\n");
      await expect(call("create_workspace", { name: "Our deployments" })).rejects.toThrow("already_exists");
    } finally {
      await client.close();
    }
  });

  it("the approval page says what the app may do", async () => {
    const opened = new URL(app.state.opened!);
    const page = await owner.go(opened.toString());
    expect(page.text).toContain("<li>Create workspaces</li>");
  });

  it("the token opens /mcp only: not /v1, discovery or the instance routes", async () => {
    const bearer = app.state.tokens!.access_token;
    expect((await initialize(origin, bearer)).status).toBe(200);
    for (const path of ["/v1/workspaces", "/v1/instance/members", "/__draftmesh/discovery"]) {
      expect((await api(origin, "GET", path, { bearer })).status, path).toBe(401);
    }
  });

  it("a signed-out person signs in first and lands back on the approval page", async () => {
    const reg = JSON.parse((await register(origin, { client_name: "Later", redirect_uris: [REDIRECT] })).body) as { client_id: string };
    const b = createTestBrowser();
    const login = await b.go(authorizeUrl(origin, reg.client_id));
    expect(login.url).toContain("/auth/login");
    const f = b.form(login.text);
    const page = await b.go(new URL(f.action, origin).toString(), {
      method: "POST",
      origin,
      form: { ...f.fields, email: "ada@example.com", password: PASSWORD },
    });
    expect(page.url).toContain("/oauth/authorize?");
    expect(page.text).toContain("Connect Later to DraftMesh?");
    expect(page.text).toContain("app.example.com");
  });

  it("deny sends access_denied, and the request can't be answered twice", async () => {
    const reg = JSON.parse((await register(origin, { client_name: "X", redirect_uris: [REDIRECT] })).body) as { client_id: string };
    const back = await decide(owner, origin, authorizeUrl(origin, reg.client_id), "deny");
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("iss")).toBe(origin);
    expect(back.searchParams.get("code")).toBeNull();

    const page = await owner.go(authorizeUrl(origin, reg.client_id));
    const f = owner.form(page.text);
    const post = (extra: { origin?: string }) =>
      owner.go(`${origin}/oauth/authorize`, { method: "POST", form: { ...f.fields, decision: "deny" }, stopAt: [new URL(REDIRECT).origin], ...extra });
    // Another site can't press the button for the person.
    expect((await post({ origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ origin })).location).toContain("access_denied");
    expect((await post({ origin })).status).toBe(400);
  });

  it("a bad request answers with a page and never redirects", async () => {
    const id = (JSON.parse((await register(origin, { redirect_uris: [REDIRECT] })).body) as { client_id: string }).client_id;
    for (const url of [
      authorizeUrl(origin, "nope"),
      authorizeUrl(origin, id, { redirect_uri: "https://evil.example/cb" }),
      authorizeUrl(origin, id, { response_type: "token" }),
      authorizeUrl(origin, id, { code_challenge_method: "plain" }),
      authorizeUrl(origin, id, { resource: "https://other.example/mcp" }),
      `${authorizeUrl(origin, id)}&redirect_uri=https%3A%2F%2Fevil.example%2Fcb`,
    ]) {
      const r = await owner.go(url, { stopAt: ["https://evil.example", new URL(REDIRECT).origin] });
      expect(r.status, url).toBe(400);
      expect(r.location, url).toBeNull();
    }
  });

  it("the app's name is escaped on the approval page", async () => {
    const reg = JSON.parse((await register(origin, { client_name: "<img src=x>", redirect_uris: [REDIRECT] })).body) as { client_id: string };
    const page = await owner.go(authorizeUrl(origin, reg.client_id));
    expect(page.text).not.toContain("<img");
    expect(page.text).toContain("&lt;img src=x&gt;");
  });

  it("registration keeps the usable redirect URIs, refuses when none is, and is always a public client", async () => {
    const ok = await register(origin, {
      client_name: "Editor",
      redirect_uris: ["http://evil.example/cb", "http://127.0.0.1:33418/", "https://vscode.dev/redirect"],
      token_endpoint_auth_method: "client_secret_basic",
    });
    expect(ok.status).toBe(201);
    expect(JSON.parse(ok.body)).toMatchObject({
      redirect_uris: ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"],
      token_endpoint_auth_method: "none",
    });
    const bad = await register(origin, { redirect_uris: ["javascript:alert(1)"] });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body)).toMatchObject({ error: "invalid_redirect_uri" });
  });

  it("a code works once, for its own app, address and verifier", async () => {
    const id = (JSON.parse((await register(origin, { client_name: "C", redirect_uris: [REDIRECT] })).body) as { client_id: string }).client_id;
    const other = (JSON.parse((await register(origin, { client_name: "D", redirect_uris: [REDIRECT] })).body) as { client_id: string }).client_id;
    const verifier = generateCodeVerifier();
    const fresh = async (): Promise<Record<string, string>> => {
      const back = await decide(owner, origin, authorizeUrl(origin, id, { code_challenge: codeChallengeS256(verifier) }), "approve");
      return {
        grant_type: "authorization_code",
        client_id: id,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
        code: back.searchParams.get("code")!,
      };
    };
    const wrong: Record<string, string>[] = [{ client_id: other }, { code_verifier: generateCodeVerifier() }, { redirect_uri: `${REDIRECT}/x` }];
    for (const over of wrong) {
      const good = await fresh();
      expect(JSON.parse((await form(origin, "/oauth/token", { ...good, ...over })).body)).toEqual({ error: "invalid_grant" });
      // The failed try burned it.
      expect((await form(origin, "/oauth/token", good)).status).toBe(400);
    }
    const good = await fresh();
    expect((await form(origin, "/oauth/token", good)).status).toBe(200);
    expect((await form(origin, "/oauth/token", good)).status).toBe(400);
    expect(JSON.parse((await form(origin, "/oauth/token", { grant_type: "password" })).body)).toEqual({ error: "unsupported_grant_type" });
  });

  it("Settings lists the app; disconnecting it stops both its tokens", async () => {
    const cookie = sessionCookie(owner, origin);
    const bearer = await discoverToken(owner, origin);
    const listed = await api(origin, "GET", "/v1/instance/connections", { cookie, bearer });
    const body = listed.json<{ mcpUrl: string; oauth: boolean; connections: { id: string; name: string; redirectHost: string }[] }>();
    expect(body.mcpUrl).toBe(`${origin}/mcp`);
    expect(body.oauth).toBe(true);
    expect(listed.json<{ approvedBy: string }>().approvedBy).toBe("draftmesh");
    const row = body.connections.find((c) => c.name === "Test App")!;
    expect(row.redirectHost).toBe("app.example.com");
    expect(listed.body).not.toMatch(/dm_o[ar]t_|Hash|clientId/);

    const tokens = app.state.tokens!;
    const del = await api(origin, "DELETE", `/v1/instance/connections/${row.id}`, { cookie, bearer, sendOrigin: true });
    expect(del.status).toBe(200);
    const refused = await initialize(origin, tokens.access_token);
    expect(refused.status).toBe(401);
    expect(String(refused.headers["www-authenticate"])).toContain('error="invalid_token"');
    const refresh = await form(origin, "/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token!,
      client_id: (app.state.client as { client_id: string }).client_id,
    });
    expect(JSON.parse(refresh.body)).toEqual({ error: "invalid_grant" });
    expect((await api(origin, "DELETE", `/v1/instance/connections/${row.id}`, { cookie, bearer, sendOrigin: true })).status).toBe(404);
  });

  it("no token, code or state reached the log", () => {
    expect(host.log.join("\n")).not.toMatch(/dm_o[ar]t_|state-123/);
  });
});

describe("no sign-in (this computer only)", () => {
  it("the local owner approves, and the app connects", async () => {
    const host = await bootHost({ env: { DRAFTMESH_AUTH_PROVIDER: "none" } });
    hosts.push(host);
    const app = appProvider("Local App");
    await expect(whoami(host.origin, app.provider)).rejects.toBeInstanceOf(UnauthorizedError);
    const back = await decide(createTestBrowser(), host.origin, app.state.opened!.toString(), "approve");
    await auth(app.provider, { serverUrl: `${host.origin}/mcp`, authorizationCode: back.searchParams.get("code")! });
    expect((await whoami(host.origin, app.provider))["onBehalfOf"]).toMatchObject({ displayName: "Local Owner" });
  });
});
