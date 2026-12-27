// Phase 6 composition (p6-wiring): composeOssHost boots the oidc and workos providers (dynamic
// imports, the authDeps seam), wires /mcp OAuth only for them and only when the upstream describes
// an authorization server, and wires /cli/authorize under EVERY provider. Docker-free: SQLite meta,
// temp: store, the in-process fake OIDC issuer, a fake WorkOS SDK and a stubbed AuthKit fetch.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkosSdkLike } from "@draftmesh/server/auth/providers/external-types";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../../../test/helpers/fake-oidc-issuer.js";
import { composeOssHost, type ComposeOssHostOptions } from "../../src/oss/compose-oss-host.js";
import { loadOssConfig } from "../../src/oss/config.js";
import { ConfigError, type OssServerHandle } from "../../src/oss/types.js";

const WELL_KNOWN = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/mcp",
  "/.well-known/openid-configuration",
];
const BARE = 'Bearer realm="draftmesh"';
const AUTHKIT = "https://example.authkit.app";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  resetTipSnapshotCache();
});

function tempCwd(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-compose-providers-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function boot(
  env: Record<string, string>,
  authDeps?: ComposeOssHostOptions["authDeps"],
): Promise<{ handle: OssServerHandle; logs: string[] }> {
  const logs: string[] = [];
  const config = await loadOssConfig({
    cwd: tempCwd(),
    env: { DRAFTMESH_PORT: "0", DRAFTMESH_STORE: "temp:", ...env },
  });
  const handle = await composeOssHost(config, {
    log: (l) => logs.push(l),
    ...(authDeps !== undefined ? { authDeps } : {}),
  });
  cleanups.push(() => handle.close());
  return { handle, logs };
}

async function get(h: OssServerHandle, p: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${h.publicOrigin}${p}`, { redirect: "manual", ...init, headers: { accept: "application/json", ...init.headers } });
}

async function expectDiscoveryOff(h: OssServerHandle): Promise<void> {
  for (const p of WELL_KNOWN) {
    const r = await get(h, p);
    expect(r.status, p).toBe(404);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(((await r.json()) as { code: string }).code).toBe("not_found");
  }
  const mcp = await get(h, "/mcp", { method: "POST", body: "{}" });
  expect(mcp.status).toBe(401);
  expect(mcp.headers.get("www-authenticate")).toBe(BARE);
}

function fakeWorkosSdk(): WorkosSdkLike {
  return {
    userManagement: {
      getAuthorizationUrl: () => `${AUTHKIT}/authorize`,
      authenticateWithCode: async () => { throw new Error("not used"); },
      getLogoutUrl: () => `${AUTHKIT}/logout`,
    },
  } as unknown as WorkosSdkLike;
}

describe("composeOssHost: oidc", () => {
  let issuer: FakeOidcIssuer;
  afterEach(async () => {
    await issuer?.close();
  });

  const oidcEnv = (i: FakeOidcIssuer): Record<string, string> => ({
    DRAFTMESH_AUTH_PROVIDER: "oidc",
    DRAFTMESH_OIDC_ISSUER: i.issuer,
    DRAFTMESH_OIDC_CLIENT_ID: i.clientId,
    DRAFTMESH_OIDC_CLIENT_SECRET: i.clientSecret ?? "",
  });

  it("with dynamic client registration: boots, prints the callback + setup link, serves /mcp OAuth discovery", async () => {
    issuer = await startFakeOidcIssuer({ registration: true });
    const { handle, logs } = await boot(oidcEnv(issuer));
    const all = logs.join("\n");
    expect(all).toContain("(oidc)");
    expect(all).toContain(`${handle.publicOrigin}/auth/callback`);
    expect(all).toContain(`${handle.publicOrigin}/auth/setup?token=`);

    const me = await get(handle, "/v1/auth/me");
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ signedIn: false });

    const prm = await get(handle, "/.well-known/oauth-protected-resource/mcp");
    expect(prm.status).toBe(200);
    const body = (await prm.json()) as Record<string, unknown>;
    expect(body.authorization_servers).toEqual([issuer.issuer]);
    expect(body.resource).toBe(`${handle.publicOrigin}/mcp`);

    const mcp = await get(handle, "/mcp", { method: "POST", body: "{}" });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate")).toContain(
      `resource_metadata="${handle.publicOrigin}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect((await get(handle, "/.well-known/openid-configuration")).status).toBe(404);
  });

  it("without registration: every well-known path 404s and the /mcp challenge is bare", async () => {
    issuer = await startFakeOidcIssuer({ registration: false });
    const { handle } = await boot(oidcEnv(issuer));
    await expectDiscoveryOff(handle);
  });
});

describe("composeOssHost: workos", () => {
  it("boots on the injected SDK; no authkitDomain → discovery off", async () => {
    let loads = 0;
    const { handle, logs } = await boot(
      { DRAFTMESH_AUTH_PROVIDER: "workos", DRAFTMESH_WORKOS_CLIENT_ID: "client_test123", DRAFTMESH_WORKOS_API_KEY: "sk_test_abc" },
      { loadWorkosSdk: async () => { loads += 1; return fakeWorkosSdk(); } },
    );
    expect(loads).toBe(1);
    expect(logs.join("\n")).toContain("WorkOS");
    expect(logs.join("\n")).not.toContain("sk_test_abc");
    await expectDiscoveryOff(handle);
  });

  it("with an authkitDomain: PRM names the AuthKit issuer; AS metadata is proxied from the stubbed fetch", async () => {
    const fetched: string[] = [];
    const stub: typeof fetch = async (input) => {
      const url = String(input);
      fetched.push(url);
      if (url === `${AUTHKIT}/.well-known/oauth-authorization-server`) {
        return new Response(JSON.stringify({ issuer: AUTHKIT, jwks_uri: `${AUTHKIT}/oauth2/jwks` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const { handle } = await boot(
      {
        DRAFTMESH_AUTH_PROVIDER: "workos",
        DRAFTMESH_WORKOS_CLIENT_ID: "client_test123",
        DRAFTMESH_WORKOS_API_KEY: "sk_test_abc",
        DRAFTMESH_WORKOS_AUTHKIT_DOMAIN: "example.authkit.app",
      },
      { loadWorkosSdk: async () => fakeWorkosSdk(), fetch: stub },
    );
    const prm = await get(handle, "/.well-known/oauth-protected-resource");
    expect(prm.status).toBe(200);
    expect(((await prm.json()) as Record<string, unknown>).authorization_servers).toEqual([AUTHKIT]);
    const as = await get(handle, "/.well-known/oauth-authorization-server");
    expect(as.status).toBe(200);
    expect(((await as.json()) as Record<string, unknown>).issuer).toBe(AUTHKIT);
    expect(fetched.every((u) => u.startsWith(AUTHKIT))).toBe(true);
    const mcp = await get(handle, "/mcp", { method: "POST", body: "{}" });
    expect(mcp.headers.get("www-authenticate")).toContain("resource_metadata=");
  });
});

describe("composeOssHost: workos with an organization", () => {
  type User = { id: string; email: string; emailVerified: boolean; firstName: string | null; lastName: string | null };
  const user = (id: string): User => ({ id, email: `${id}@example.com`, emailVerified: true, firstName: id, lastName: null });

  /** Signs in as `who` from a given start page; the last response and the cookies it left. */
  async function signIn(h: OssServerHandle, start: string): Promise<{ status: number; body: string; cookie: string }> {
    const jar = new Map<string, string>();
    let next = start;
    for (let hop = 0; hop < 5; hop++) {
      const r = await fetch(new URL(next, h.publicOrigin), { redirect: "manual", headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
      for (const line of r.headers.getSetCookie()) {
        const [k = "", v = ""] = line.split(";")[0]!.split("=");
        jar.set(k, v);
      }
      const location = r.headers.get("location");
      if (location === null || location === "/") {
        return { status: r.status, body: await r.text(), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") };
      }
      next = location;
    }
    throw new Error("too many redirects");
  }

  it("lets the organization's people in without an invite, refuses others, and refuses someone removed", async () => {
    const active = new Set(["boss"]);
    let who = "boss";
    const sdk: WorkosSdkLike = {
      userManagement: {
        getAuthorizationUrl: (o) => `${o.redirectUri}?code=c&state=${encodeURIComponent(o.state)}`,
        authenticateWithCode: async () => ({ user: user(who), accessToken: "not-a-jwt" }),
        getLogoutUrl: () => `${AUTHKIT}/logout`,
        listOrganizationMemberships: async (o) => ({
          autoPagination: async () => [...active].filter((id) => o.userId === undefined || o.userId === id).map((userId) => ({ userId, status: "active" })),
        }),
        listUsers: async () => ({ autoPagination: async () => [...active].map(user) }),
      },
    };
    const { handle, logs } = await boot(
      {
        DRAFTMESH_AUTH_PROVIDER: "workos", DRAFTMESH_WORKOS_CLIENT_ID: "client_test123", DRAFTMESH_WORKOS_API_KEY: "sk_test_abc",
        DRAFTMESH_WORKOS_ORGANIZATION_ID: "org_example", DRAFTMESH_WORKOS_JOIN_ROLE: "editor",
      },
      { loadWorkosSdk: async () => sdk },
    );
    const setup = new URL(logs.find((l) => l.includes("/auth/setup?token="))!);
    expect((await signIn(handle, `${setup.pathname}${setup.search}&continue=1`)).status).toBe(303);
    expect((await handle.meta.members.getByEmail("boss@example.com"))!.role).toBe("owner");

    who = "ada";
    const stranger = await signIn(handle, "/auth/login");
    expect(stranger.status).toBe(403);
    expect(stranger.body).toContain("Not a member");
    active.add("ada");
    const ada = await signIn(handle, "/auth/login");
    expect(ada.status).toBe(303);
    expect((await handle.meta.members.getByEmail("ada@example.com"))!.role).toBe("editor");
    const me = async (): Promise<unknown> => (await get(handle, "/v1/auth/me", { headers: { cookie: ada.cookie } })).json();
    expect(await me()).toMatchObject({ signedIn: true });
    const found = await get(handle, "/__draftmesh/discovery", { headers: { cookie: ada.cookie, "sec-fetch-site": "same-origin" } });
    const { token } = (await found.json()) as { token: string };
    const apps = await get(handle, "/v1/instance/connections", { headers: { cookie: ada.cookie, authorization: `Bearer ${token}` } });
    expect(await apps.json()).toMatchObject({ approvedBy: "provider", connections: [] });

    active.delete("ada");
    expect((await signIn(handle, "/auth/login")).body).toContain("Account turned off");
    // The session from before is cut as well.
    expect(await me()).toEqual({ signedIn: false });
  });
});

describe("composeOssHost: none and builtin", () => {
  it.each(["none", "builtin"] as const)("%s: this server is its own authorization server for /mcp", async (provider) => {
    const { handle } = await boot({ DRAFTMESH_AUTH_PROVIDER: provider });
    const prm = await get(handle, "/.well-known/oauth-protected-resource/mcp");
    expect(await prm.json()).toMatchObject({ resource: `${handle.publicOrigin}/mcp`, authorization_servers: [handle.publicOrigin] });
    const as = await get(handle, "/.well-known/oauth-authorization-server");
    expect(await as.json()).toMatchObject({
      issuer: handle.publicOrigin,
      registration_endpoint: `${handle.publicOrigin}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    });
    const mcp = await get(handle, "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("none: /cli/authorize with valid parameters → 200 approval page for the local owner", async () => {
    const { handle } = await boot({ DRAFTMESH_AUTH_PROVIDER: "none" });
    const q = new URLSearchParams({
      redirect_uri: "http://127.0.0.1:5555/callback",
      state: "abcdefghijklmnop",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      name: "test cli",
    });
    const r = await get(handle, `/cli/authorize?${q.toString()}`, { headers: { accept: "text/html" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    const html = await r.text();
    expect(html).toContain("5555");
    // GET /cli/token is not a route: a 404 JSON from the front, never the SPA.
    const tok = await get(handle, "/cli/token");
    expect(tok.status).toBe(404);
  });

  it("builtin: /cli/authorize signed out → redirect to the provider's sign-in (setup while no owner)", async () => {
    const { handle } = await boot({ DRAFTMESH_AUTH_PROVIDER: "builtin" });
    const r = await get(handle, "/cli/authorize?state=x", { headers: { accept: "text/html" } });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toMatch(/^\/auth\/(login|setup)/);
  });
});

describe("composeOssHost: builtin honours server.trustedProxy for the failed-login limiter", () => {
  /** Owner claimed through the setup link; returns a login attempt helper (fresh form + csrf each time). */
  async function bootWithOwner(env: Record<string, string>) {
    const { handle, logs } = await boot({ DRAFTMESH_AUTH_PROVIDER: "builtin", ...env });
    const link = [...logs].reverse().find((l) => l.includes("/auth/setup?token="))!.trim();
    const jar = (res: Response): string =>
      res.headers.getSetCookie().map((c) => c.split(";")[0]!).filter((c) => !c.endsWith("=")).join("; ");
    const field = (html: string, name: string): string => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)![1]!;
    const post = (p: string, cookie: string, body: Record<string, string>, xff?: string) =>
      fetch(`${handle.publicOrigin}${p}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: handle.publicOrigin,
          cookie,
          ...(xff !== undefined ? { "x-forwarded-for": xff } : {}),
        },
        body: new URLSearchParams(body).toString(),
      });
    const setup = await fetch(link, { redirect: "manual" });
    const setupHtml = await setup.text();
    const claimed = await post(new URL(link).pathname, jar(setup), {
      csrf: field(setupHtml, "csrf"),
      token: field(setupHtml, "token"),
      email: "owner@example.com",
      displayName: "Owner",
      password: "correct horse battery staple",
      confirm: "correct horse battery staple",
    });
    expect(claimed.status).toBe(303);
    return async (password: string, xff: string): Promise<number> => {
      const form = await fetch(`${handle.publicOrigin}/auth/login`, { redirect: "manual" });
      const html = await form.text();
      const r = await post("/auth/login", jar(form), { csrf: field(html, "csrf"), email: "owner@example.com", password }, xff);
      await r.body?.cancel();
      return r.status;
    };
  }

  it("DRAFTMESH_TRUSTED_PROXY=true: another client's failures do not lock the owner out", async () => {
    const login = await bootWithOwner({ DRAFTMESH_TRUSTED_PROXY: "true" });
    for (let i = 0; i < 10; i++) expect(await login("wrong wrong wrong", "203.0.113.7")).toBe(401);
    expect(await login("correct horse battery staple", "198.51.100.20")).toBe(303);
  });
});

describe("composeOssHost: close()", () => {
  it("resolves and is idempotent (oidc, with the CLI authorize store and mcp OAuth composed)", async () => {
    const issuer = await startFakeOidcIssuer({ registration: true });
    cleanups.push(() => issuer.close());
    const { handle } = await boot({
      DRAFTMESH_AUTH_PROVIDER: "oidc",
      DRAFTMESH_OIDC_ISSUER: issuer.issuer,
      DRAFTMESH_OIDC_CLIENT_ID: issuer.clientId,
      DRAFTMESH_OIDC_CLIENT_SECRET: issuer.clientSecret ?? "",
    });
    const first = handle.close();
    const second = handle.close();
    expect(second).toBe(first);
    await expect(first).resolves.toBeUndefined();
    await expect(handle.close()).resolves.toBeUndefined();
  });
});

describe("composeOssHost: a provider block missing (defensive)", () => {
  it.each(["oidc", "workos"] as const)("%s without its config block → ConfigError, and the refused boot releases the MetaStore", async (provider) => {
    const cwd = tempCwd();
    const env = { DRAFTMESH_PORT: "0", DRAFTMESH_STORE: "temp:" };
    const base = await loadOssConfig({ cwd, env });
    const broken = { ...base, auth: { provider, allowRegistration: false } };
    const logs: string[] = [];
    await expect(composeOssHost(broken, { log: (l) => logs.push(l) })).rejects.toBeInstanceOf(ConfigError);
    expect(logs.join("\n")).not.toContain("DraftMesh is running");
    // Nothing held open: the same folder boots again.
    const again = await composeOssHost(base, { log: () => {} });
    await again.close();
  });
});
