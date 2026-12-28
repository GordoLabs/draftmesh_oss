// Phase 6 acceptance: "a sign-in round trip against Keycloak in a container". The one Docker test of
// the phase. Keycloak 26.0 runs in testcontainers with the `draftmesh` realm imported from
// fixtures/keycloak-realm.json; the OSS host boots with `auth.provider: oidc` against it; a
// browser-less client (a cookie jar plus fetch with manual redirects) submits Keycloak's real HTML
// login form. Asserts: owner bootstrap through the setup link, an uninvited user refused, a Keycloak
// access token carrying the configured audience accepted on /mcp, and sign-out ending at Keycloak.
//
// Skips cleanly (describe.skipIf) when no container runtime answers, or with DRAFTMESH_SKIP_DOCKER=1.
// Never prints the admin token, the client secret or any user token: assertion messages carry
// statuses and paths only.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { composeOssHost } from "../../src/oss/compose-oss-host.js";
import { loadOssConfig } from "../../src/oss/config.js";
import type { OssServerHandle } from "../../src/oss/types.js";

async function containerRuntimeAvailable(): Promise<boolean> {
  if (process.env.DRAFTMESH_SKIP_DOCKER === "1") return false;
  try {
    const { getContainerRuntimeClient } = await import("testcontainers");
    await getContainerRuntimeClient();
    return true;
  } catch {
    return false;
  }
}
/** CI's Docker suites set this: a suite that would skip itself fails instead. */
const requireDocker = process.env.DM_TEST_REQUIRE_DOCKER === "1";
const dockerUp = await containerRuntimeAvailable();
if (requireDocker && !dockerUp) throw new Error("DM_TEST_REQUIRE_DOCKER=1, but no container runtime answered");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REALM_JSON = path.join(HERE, "fixtures", "keycloak-realm.json");
const KEYCLOAK_IMAGE = "quay.io/keycloak/keycloak:26.0";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * A minimal browser: one cookie jar per hostname (browsers scope cookies by host, not port), and
 * fetch with manual redirects. Cookies marked `Secure` are KEPT and SENT on http:// loopback hosts,
 * as browsers treat loopback as a secure context (Keycloak marks some of its cookies Secure).
 */
class Browser {
  private readonly jars = new Map<string, Map<string, string>>();

  cookie(url: string, name: string): string | undefined {
    return this.jars.get(new URL(url).hostname)?.get(name);
  }

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const u = new URL(url);
    const jar = this.jars.get(u.hostname);
    const headers = new Headers(init.headers);
    if (jar !== undefined && jar.size > 0) {
      headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    this.store(u.hostname, res.headers.getSetCookie());
    return res;
  }

  private store(host: string, setCookies: string[]): void {
    let jar = this.jars.get(host);
    if (jar === undefined) {
      jar = new Map();
      this.jars.set(host, jar);
    }
    for (const line of setCookies) {
      const [pair = "", ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let expired = value === "";
      for (const a of attrs) {
        const [k = "", v = ""] = a.split("=");
        const key = k.trim().toLowerCase();
        if (key === "max-age" && Number(v.trim()) <= 0) expired = true;
        if (key === "expires") {
          const at = Date.parse(v.trim());
          if (Number.isFinite(at) && at <= Date.now()) expired = true;
        }
      }
      if (expired) jar.delete(name);
      else jar.set(name, value);
    }
  }
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&#x3D;/gi, "=")
    .replace(/&#61;/g, "=")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** The Keycloak login form's action. The 26.0 default theme names it `kc-form-login`; fall back to
 *  the first `<form method="post">` whose action targets `login-actions/authenticate`. */
function loginFormAction(html: string): { action: string; byId: boolean } {
  const forms = [...html.matchAll(/<form\b[^>]*>/gi)].map((m) => m[0]);
  const attr = (tag: string, name: string): string | null => {
    const m = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i").exec(tag);
    return m?.[1] ?? null;
  };
  const byId = forms.find((f) => attr(f, "id") === "kc-form-login");
  const chosen =
    byId ??
    forms.find(
      (f) => (attr(f, "method") ?? "").toLowerCase() === "post" && (attr(f, "action") ?? "").includes("login-actions/authenticate"),
    );
  const action = chosen !== undefined ? attr(chosen, "action") : null;
  if (action === null) throw new Error("Keycloak login page: no login form found");
  return { action: unescapeHtml(action), byId: byId !== undefined };
}

describe.skipIf(!dockerUp)("oidc against Keycloak (docker)", () => {
  // Typed loosely so nothing outside this describe touches testcontainers.
  let container:
    | {
        stop(): Promise<unknown>;
        getHost(): string;
        getMappedPort(p: number): number;
        exec(cmd: string[]): Promise<{ exitCode: number }>;
      }
    | undefined;
  let host: OssServerHandle | undefined;
  let tmp: string | undefined;
  let skipReason: string | null = null;
  let issuer = "";
  let kcBase = "";
  let origin = "";
  let setupLink = "";
  const logs: string[] = [];
  /** Ada's browser, signed in by the bootstrap test and signed out by the logout test. */
  const ada = new Browser();

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import("testcontainers");
    const realmJson = fs.readFileSync(REALM_JSON, "utf8");
    const started = await new GenericContainer(KEYCLOAK_IMAGE)
      .withEnvironment({ KC_BOOTSTRAP_ADMIN_USERNAME: "admin", KC_BOOTSTRAP_ADMIN_PASSWORD: "admin" })
      .withCopyContentToContainer([{ content: realmJson, target: "/opt/keycloak/data/import/draftmesh.json" }])
      .withCommand(["start-dev", "--import-realm"])
      .withExposedPorts(8080)
      .withWaitStrategy(Wait.forHttp("/realms/draftmesh/.well-known/openid-configuration", 8080).forStatusCode(200))
      .withStartupTimeout(180_000)
      .start();
    container = started;

    // Keycloak's default `sslRequired: external` refuses plain http from the Docker port mapping
    // (the request arrives from the bridge, not loopback). The imported realm sets `none`; the
    // master realm (admin token below) is relaxed from INSIDE the container, where localhost is
    // trusted. Test-only container, loopback-published; nothing in DraftMesh's config is relaxed.
    const kcadm = "/opt/keycloak/bin/kcadm.sh";
    const login = await started.exec([kcadm, "config", "credentials", "--server", "http://localhost:8080", "--realm", "master", "--user", "admin", "--password", "admin"]);
    expect(login.exitCode, "kcadm config credentials").toBe(0);
    const relax = await started.exec([kcadm, "update", "realms/master", "-s", "sslRequired=NONE"]);
    expect(relax.exitCode, "kcadm update realms/master").toBe(0);

    const kcHost = started.getHost();
    if (!LOOPBACK.has(kcHost)) {
      skipReason = `the container host "${kcHost}" is not loopback; an http issuer is only allowed on loopback`;
      if (requireDocker) throw new Error(skipReason);
      return;
    }
    const hostPart = kcHost.includes(":") && !kcHost.startsWith("[") ? `[${kcHost}]` : kcHost;
    kcBase = `http://${hostPart}:${started.getMappedPort(8080)}`;
    issuer = `${kcBase}/realms/draftmesh`;

    // Keycloak (start-dev) derives its issuer from the request host: ask with exactly that host.
    const disco = await fetch(`${issuer}/.well-known/openid-configuration`);
    expect(disco.status, "keycloak discovery").toBe(200);
    const discovery = (await disco.json()) as Record<string, unknown>;
    expect(discovery.issuer).toBe(issuer);
    expect(typeof discovery.registration_endpoint).toBe("string");
    expect(discovery.registration_endpoint).toBe(`${issuer}/clients-registrations/openid-connect`);

    // Boot DraftMesh against it.
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-keycloak-"));
    const config = await loadOssConfig({
      cwd: tmp,
      env: {
        DRAFTMESH_PORT: "0",
        DRAFTMESH_STORE: "temp:",
        DRAFTMESH_AUTH_PROVIDER: "oidc",
        DRAFTMESH_OIDC_ISSUER: issuer,
        DRAFTMESH_OIDC_CLIENT_ID: "draftmesh",
        DRAFTMESH_OIDC_CLIENT_SECRET: "kc-test-secret",
        DRAFTMESH_OIDC_MCP_AUDIENCE: "draftmesh-mcp",
        DRAFTMESH_OIDC_END_SESSION_ON_LOGOUT: "true",
      },
    });
    host = await composeOssHost(config, { log: (l) => logs.push(l) });
    origin = host.publicOrigin;
    const link = logs.join("\n").match(/https?:\/\/\S+\/auth\/setup\?token=[A-Za-z0-9_-]+/);
    expect(link, "setup link in the boot log").not.toBeNull();
    setupLink = link![0];

    // Now that DraftMesh's origin is known, register its exact redirect URI (never a wildcard) and
    // its exact post-logout landing page with the Keycloak client.
    const adminTok = await fetch(`${kcBase}/realms/master/protocol/openid-connect/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "password", client_id: "admin-cli", username: "admin", password: "admin" }),
    });
    expect(adminTok.status, "POST master token").toBe(200);
    const adminAuth = { authorization: `Bearer ${((await adminTok.json()) as { access_token: string }).access_token}` };
    const list = await fetch(`${kcBase}/admin/realms/draftmesh/clients?clientId=draftmesh`, { headers: adminAuth });
    expect(list.status, "GET admin clients").toBe(200);
    const [client] = (await list.json()) as Array<Record<string, unknown> & { id: string; attributes?: Record<string, string> }>;
    expect(client, "draftmesh client").toBeDefined();
    const put = await fetch(`${kcBase}/admin/realms/draftmesh/clients/${client!.id}`, {
      method: "PUT",
      headers: { ...adminAuth, "content-type": "application/json" },
      body: JSON.stringify({
        ...client,
        redirectUris: [`${origin}/auth/callback`],
        attributes: { ...client!.attributes, "post.logout.redirect.uris": `${origin}/auth/login?signed_out=1` },
      }),
    });
    expect(put.status, "PUT admin client").toBe(204);
  }, 240_000);

  afterAll(async () => {
    try {
      await host?.close();
    } finally {
      try {
        await container?.stop();
      } finally {
        if (tmp !== undefined) fs.rmSync(tmp, { recursive: true, force: true });
        resetTipSnapshotCache();
      }
    }
  }, 120_000);

  /** From the IdP authorization URL: load Keycloak's login page, submit it, return the hop back
   *  to DraftMesh's /auth/callback (not yet followed). */
  async function signInAtKeycloak(browser: Browser, authUrl: string, username: string, password: string): Promise<string> {
    let url = authUrl;
    let page: Response | undefined;
    for (let hop = 0; hop < 5; hop += 1) {
      page = await browser.fetch(url);
      if (page.status !== 302 && page.status !== 303) break;
      url = new URL(page.headers.get("location")!, url).toString();
    }
    expect(page!.status, "GET keycloak login page").toBe(200);
    const html = await page!.text();
    const form = loginFormAction(html);
    expect(form.byId, "the 26.0 default theme names the form kc-form-login").toBe(true);
    expect(form.action).toContain("login-actions/authenticate");
    const posted = await browser.fetch(new URL(form.action, url).toString(), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password, credentialId: "" }),
    });
    expect(posted.status, "POST keycloak login form").toBe(302);
    return new URL(posted.headers.get("location")!, url).toString();
  }

  it("owner bootstrap round trip: setup link → Keycloak login → signed in as the owner", async (ctx) => {
    if (skipReason !== null) ctx.skip();
    const pageRes = await ada.fetch(setupLink);
    expect(pageRes.status, "GET /auth/setup").toBe(200);
    expect(await pageRes.text()).toContain("continue=1");

    const start = await ada.fetch(`${setupLink}&continue=1`);
    expect(start.status, "GET /auth/setup&continue=1").toBe(302);
    const authUrl = new URL(start.headers.get("location")!);
    expect(authUrl.origin + authUrl.pathname).toBe(`${issuer}/protocol/openid-connect/auth`);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(authUrl.searchParams.get("nonce")).toBeTruthy();
    expect(authUrl.searchParams.get("state")).toBeTruthy();
    expect(authUrl.searchParams.get("redirect_uri")).toBe(`${origin}/auth/callback`);

    const callback = await signInAtKeycloak(ada, authUrl.toString(), "ada", "ada-pass");
    const cb = new URL(callback);
    expect(cb.origin + cb.pathname).toBe(`${origin}/auth/callback`);
    expect(cb.searchParams.get("code")).toBeTruthy();
    expect(cb.searchParams.get("state")).toBe(authUrl.searchParams.get("state"));

    const landed = await ada.fetch(callback);
    expect(landed.status, "GET /auth/callback").toBe(303);
    expect(landed.headers.get("location")).toBe("/");
    expect(ada.cookie(origin, "dm_session"), "dm_session cookie").toBeTruthy();

    const me = await ada.fetch(`${origin}/v1/auth/me`, { headers: { accept: "application/json" } });
    expect(me.status, "GET /v1/auth/me").toBe(200);
    const body = (await me.json()) as { signedIn: boolean; user?: { email: string; name: string | null } };
    expect(body.signedIn).toBe(true);
    expect(body.user?.email).toBe("ada@example.com");
    expect(body.user?.name ?? "").toMatch(/^Ada\b/);

    const owner = await host!.meta.members.getByEmail("ada@example.com");
    expect(owner?.role).toBe("owner");
    expect(owner?.externalSubject?.startsWith(`oidc:${issuer}#`)).toBe(true);
  }, 60_000);

  it("an uninvited Keycloak user is refused with a 403 page and no member is created", async (ctx) => {
    if (skipReason !== null) ctx.skip();
    const before = (await host!.meta.members.list()).length;
    const eve = new Browser();
    const login = await eve.fetch(`${origin}/auth/login`, { headers: { accept: "text/html" } });
    expect(login.status, "GET /auth/login").toBe(302);
    const authUrl = new URL(login.headers.get("location")!);
    expect(authUrl.origin + authUrl.pathname).toBe(`${issuer}/protocol/openid-connect/auth`);

    const callback = await signInAtKeycloak(eve, authUrl.toString(), "eve", "eve-pass");
    expect(new URL(callback).pathname).toBe("/auth/callback");
    const refused = await eve.fetch(callback);
    expect(refused.status, "GET /auth/callback (eve)").toBe(403);
    expect(await refused.text()).toContain("eve@example.com");
    expect(eve.cookie(origin, "dm_session")).toBeUndefined();

    expect((await host!.meta.members.list()).length).toBe(before);
    expect(await host!.meta.members.getByEmail("eve@example.com")).toBeNull();
  }, 60_000);

  it("someone refused can switch to another account while Keycloak still has their session", async (ctx) => {
    if (skipReason !== null) ctx.skip();
    const browser = new Browser();
    const login = await browser.fetch(`${origin}/auth/login`);
    const refused = await browser.fetch(await signInAtKeycloak(browser, login.headers.get("location")!, "eve", "eve-pass"));
    expect(refused.status, "GET /auth/callback (eve)").toBe(403);

    const again = await browser.fetch(`${origin}/auth/login?switch_account=1`);
    // Keycloak asks for eve's password again, beside a "Restart login" button that leads to an empty form.
    const asked = await browser.fetch(again.headers.get("location")!);
    expect(asked.status, "GET keycloak login page").toBe(200);
    const restart = /location\.href='(\/realms\/draftmesh\/login-actions\/restart[^']*)'/.exec(await asked.text());
    expect(restart, "Restart login").not.toBeNull();
    const landed = await browser.fetch(await signInAtKeycloak(browser, new URL(unescapeHtml(restart![1]!), kcBase).toString(), "ada", "ada-pass"));
    expect(landed.status, "GET /auth/callback (ada)").toBe(303);
    expect(browser.cookie(origin, "dm_session"), "dm_session cookie").toBeTruthy();
  }, 60_000);

  it("a Keycloak access token with the configured audience is accepted on /mcp; a non-member's is 403", async (ctx) => {
    if (skipReason !== null) ctx.skip();
    const mint = async (username: string, password: string): Promise<string> => {
      const r = await fetch(`${issuer}/protocol/openid-connect/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "password",
          client_id: "draftmesh",
          client_secret: "kc-test-secret",
          username,
          password,
          scope: "openid",
        }),
      });
      expect(r.status, `POST token (${username})`).toBe(200);
      return ((await r.json()) as { access_token: string }).access_token;
    };
    const adaToken = await mint("ada", "ada-pass");
    const claims = decodeJwt(adaToken);
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    expect(aud).toContain("draftmesh-mcp");
    expect(claims.iss).toBe(issuer);

    const prm = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
    expect(prm.status, "GET protected-resource metadata").toBe(200);
    const meta = (await prm.json()) as { authorization_servers: string[]; resource: string };
    expect(meta.authorization_servers).toEqual([issuer]);
    expect(meta.resource).toBe(`${origin}/mcp`);

    const initialize = (token: string): Promise<Response> =>
      fetch(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "keycloak-test", version: "0" } },
        }),
      });

    const ok = await initialize(adaToken);
    expect(ok.status, "POST /mcp initialize (ada)").toBe(200);
    expect(await ok.text()).toContain('"serverInfo"');

    const refused = await initialize(await mint("eve", "eve-pass"));
    expect(refused.status, "POST /mcp initialize (eve)").toBe(403);
    const body = (await refused.json()) as { code: string; reason: string };
    expect(body.code).toBe("forbidden");
    expect(body.reason).toBe("not_a_member");

    // A forged token (right shape, wrong signature) is a 401 invalid_token, never a member.
    const [h, p] = adaToken.split(".");
    const forged = await initialize(`${h}.${p}.${Buffer.from("not-the-signature").toString("base64url")}`);
    expect(forged.status, "POST /mcp initialize (forged)").toBe(401);
    expect(forged.headers.get("www-authenticate")).toContain('error="invalid_token"');
  }, 60_000);

  it("sign-out revokes the session and ends at Keycloak's end-session endpoint", async (ctx) => {
    if (skipReason !== null) ctx.skip();
    const csrf = ada.cookie(origin, "dm_csrf");
    expect(csrf, "dm_csrf cookie from the bootstrap test").toBeTruthy();
    const out = await ada.fetch(`${origin}/auth/logout`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin },
      body: new URLSearchParams({ csrf: csrf! }),
    });
    expect(out.status, "POST /auth/logout").toBe(303);
    const loc = new URL(out.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(`${issuer}/protocol/openid-connect/logout`);
    expect(loc.searchParams.get("client_id")).toBe("draftmesh");
    expect(loc.searchParams.get("post_logout_redirect_uri")).toBe(`${origin}/auth/login?signed_out=1`);

    // Keycloak accepts that post-logout URI (an unregistered one is a 400 error page).
    const kc = await ada.fetch(loc.toString());
    expect(kc.status, "GET keycloak logout").toBe(200);

    const me = await ada.fetch(`${origin}/v1/auth/me`, { headers: { accept: "application/json" } });
    expect(me.status, "GET /v1/auth/me after sign-out").toBe(200);
    expect(((await me.json()) as { signedIn: boolean }).signedIn).toBe(false);
  }, 60_000);
});
