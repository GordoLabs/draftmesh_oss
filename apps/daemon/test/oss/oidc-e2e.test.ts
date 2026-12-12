// Phase 6 acceptance, provider oidc, Docker-free: a full OpenID Connect sign-in round trip on a
// composed OSS host against the in-process fake issuer — owner bootstrap from the printed setup
// link, an invited editor, refusals (uninvited, unverified email), sign-out through the issuer's
// end-session endpoint, and a builtin → oidc switch that links the existing owner.
import * as fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../../../test/helpers/fake-oidc-issuer.js";
import {
  api,
  bootHost,
  createTestBrowser,
  decodeHtml,
  discoverToken,
  sessionCookie,
  setupLinkFrom,
  type BootedHost,
} from "./e2e-browser.js";

const ADA = { sub: "user-1", email: "ada@example.com", emailVerified: true, name: "Ada Lovelace" } as const;
const PASSWORD = "correct horse battery staple 42";

function oidcEnv(issuer: FakeOidcIssuer, extra: Record<string, string> = {}): Record<string, string> {
  return {
    DRAFTMESH_AUTH_PROVIDER: "oidc",
    DRAFTMESH_OIDC_ISSUER: issuer.issuer,
    DRAFTMESH_OIDC_CLIENT_ID: issuer.clientId,
    DRAFTMESH_OIDC_CLIENT_SECRET: issuer.clientSecret ?? "",
    DRAFTMESH_OIDC_END_SESSION_ON_LOGOUT: "true",
    DRAFTMESH_PORT: "0",
    ...extra,
  };
}

/** The "Continue with …" link on a setup / invite landing page, absolute. */
function continueLink(origin: string, html: string): string {
  const m = /href="([^"]*continue=1[^"]*)"/.exec(html);
  if (m === null) throw new Error(`no Continue link in:\n${html.slice(0, 600)}`);
  return new URL(decodeHtml(m[1]!), origin).toString();
}

async function me(origin: string, cookie: string | null): Promise<Record<string, unknown>> {
  const r = await api(origin, "GET", "/v1/auth/me", { cookie });
  expect(r.status, r.body).toBe(200);
  return r.json();
}

describe("provider oidc end to end (fake issuer)", () => {
  let issuer: FakeOidcIssuer;
  let host: BootedHost;
  let origin: string;
  const owner = createTestBrowser();
  let ownerId: string;

  async function ownerBearer(): Promise<string> {
    return discoverToken(owner, origin);
  }

  async function members(): Promise<Array<{ id: string; email: string | null; role: string }>> {
    const r = await api(origin, "GET", "/v1/instance/members", {
      cookie: sessionCookie(owner, origin),
      bearer: await ownerBearer(),
    });
    expect(r.status, r.body).toBe(200);
    return r.json<{ members: Array<{ id: string; email: string | null; role: string }> }>().members;
  }

  async function invite(email: string, role: "editor" | "commenter"): Promise<string> {
    const r = await api(origin, "POST", "/v1/instance/invites", {
      cookie: sessionCookie(owner, origin),
      bearer: await ownerBearer(),
      sendOrigin: true,
      json: { email, role },
    });
    expect(r.status, r.body).toBe(201);
    return r.json<{ url: string }>().url;
  }

  beforeAll(async () => {
    issuer = await startFakeOidcIssuer({ registration: false, endSession: true, user: { ...ADA } });
    host = await bootHost({ env: oidcEnv(issuer) });
    origin = host.origin;
  });

  afterAll(async () => {
    await host?.close();
    await issuer?.close();
    if (host) fs.rmSync(host.cwd, { recursive: true, force: true });
  });

  it("1. owner bootstrap: setup link → Continue → fake IdP → callback → / with a session; the SPA path works", async () => {
    expect(host.log.some((l) => l.includes(`${origin}/auth/callback`))).toBe(true);
    const link = setupLinkFrom(host.log);
    expect(link.startsWith(`${origin}/auth/setup?token=`)).toBe(true);

    const landing = await owner.go(link);
    expect(landing.status).toBe(200);
    expect(landing.text).toContain("Continue with");
    expect(owner.cookie(origin, "dm_session")).toBeNull();

    issuer.setUser({ ...ADA });
    const done = await owner.go(continueLink(origin, landing.text));
    const hopPaths = done.hops.map((h) => new URL(h));
    expect(hopPaths.some((u) => u.origin === new URL(issuer.issuer).origin && u.pathname.endsWith("/authorize"))).toBe(true);
    expect(hopPaths.some((u) => u.origin === origin && u.pathname === "/auth/callback")).toBe(true);
    expect(done.url).toBe(`${origin}/`);
    expect(owner.cookie(origin, "dm_session")).toBeTruthy();
    // The flow cookie was spent at the callback.
    expect(owner.cookie(origin, "dm_auth_flow")).toBeNull();

    const body = await me(origin, sessionCookie(owner, origin));
    expect(body["signedIn"]).toBe(true);
    expect((body["user"] as { email: string }).email).toBe("ada@example.com");
    expect(body["organizationId"]).toBe(host.server.installId);
    ownerId = (body["user"] as { id: string }).id;

    const token = await ownerBearer();
    expect(token).toBe(host.server.internalToken);
    const rows = await api(origin, "GET", "/v1/workspaces", { cookie: sessionCookie(owner, origin), bearer: token });
    expect(rows.status, rows.body).toBe(200);
    expect(Array.isArray(rows.json())).toBe(true);

    const owners = (await members()).filter((m) => m.role === "owner");
    expect(owners.map((m) => m.id)).toEqual([ownerId]);
  });

  it("2. invited editor: an email-bound invite, then a plain /auth/login as that verified email", async () => {
    await invite("bo@example.com", "editor");
    const bo = createTestBrowser();
    issuer.setUser({ sub: "user-2", email: "bo@example.com", emailVerified: true, name: "Bo" });
    const done = await bo.go(`${origin}/auth/login`);
    expect(done.url).toBe(`${origin}/`);
    expect(bo.cookie(origin, "dm_session")).toBeTruthy();
    expect((await me(origin, sessionCookie(bo, origin)))["signedIn"]).toBe(true);

    const listed = (await members()).find((m) => m.email === "bo@example.com");
    expect(listed?.role).toBe("editor");
  });

  it("3. an uninvited person gets a 403 page and no member row", async () => {
    const before = (await members()).length;
    const cy = createTestBrowser();
    issuer.setUser({ sub: "user-3", email: "cy@example.com", emailVerified: true, name: "Cy" });
    const done = await cy.go(`${origin}/auth/login`);
    expect(done.status).toBe(403);
    expect(done.text).toContain("is not a member");
    expect(cy.cookie(origin, "dm_session")).toBeNull();
    expect((await members()).length).toBe(before);
  });

  it("4. a bound invite does not match an unverified email: 403 'has not verified'", async () => {
    await invite("di@example.com", "commenter");
    const before = (await members()).length;
    const di = createTestBrowser();
    issuer.setUser({ sub: "user-4", email: "di@example.com", emailVerified: false, name: "Di" });
    const done = await di.go(`${origin}/auth/login`);
    expect(done.status).toBe(403);
    expect(done.text).toContain("has not verified");
    expect(di.cookie(origin, "dm_session")).toBeNull();
    expect((await members()).length).toBe(before);
  });

  it("5. sign-out: 303 to the issuer's end-session endpoint; the session is dead afterwards", async () => {
    const oldCookie = sessionCookie(owner, origin);
    const csrf = owner.cookie(origin, "dm_csrf");
    expect(csrf).toBeTruthy();
    const issuerOrigin = new URL(issuer.issuer).origin;
    const out = await owner.go(`${origin}/auth/logout`, {
      method: "POST",
      form: { csrf: csrf! },
      origin,
      stopAt: [issuerOrigin],
    });
    expect(out.status).toBe(303);
    expect(out.location).not.toBeNull();
    const target = new URL(out.location!);
    expect(`${target.origin}${target.pathname}`).toBe(`${issuer.issuer}/logout`);
    expect(target.searchParams.get("client_id")).toBe(issuer.clientId);
    expect(target.searchParams.get("post_logout_redirect_uri")).toBe(`${origin}/auth/login?signed_out=1`);
    expect(owner.cookie(origin, "dm_session")).toBeNull();

    // Neither the browser (cookies cleared) nor a replay of the old cookie is signed in.
    expect((await me(origin, sessionCookie(owner, origin)))["signedIn"]).toBe(false);
    expect((await me(origin, oldCookie))["signedIn"]).toBe(false);
  });
});

describe("provider builtin → oidc switch keeps the owner", () => {
  let issuer: FakeOidcIssuer | undefined;
  let host: BootedHost | undefined;
  let cwd: string | undefined;

  afterAll(async () => {
    await host?.close();
    await issuer?.close();
    if (cwd !== undefined) fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("6. an owner claimed under builtin is linked (same member id) by a verified oidc sign-in; no setup link", async () => {
    const builtin = await bootHost({ env: { DRAFTMESH_AUTH_PROVIDER: "builtin" } });
    cwd = builtin.cwd;
    let builtinOwnerId: string;
    try {
      const b = createTestBrowser();
      const page = await b.go(setupLinkFrom(builtin.log));
      expect(page.status).toBe(200);
      const form = b.form(page.text);
      const claimed = await b.go(new URL(form.action || "/auth/setup", builtin.origin).toString(), {
        method: "POST",
        origin: builtin.origin,
        form: {
          ...form.fields,
          email: "ada@example.com",
          displayName: "Ada Lovelace",
          password: PASSWORD,
          confirm: PASSWORD,
        },
        stopAt: [builtin.origin],
      });
      expect(claimed.status, claimed.text).toBe(303);
      const body = await me(builtin.origin, sessionCookie(b, builtin.origin));
      expect(body["signedIn"]).toBe(true);
      builtinOwnerId = (body["user"] as { id: string }).id;
    } finally {
      await builtin.close();
    }

    issuer = await startFakeOidcIssuer({ registration: false, endSession: true, user: { ...ADA } });
    host = await bootHost({ env: oidcEnv(issuer), cwd });
    expect(host.log.some((l) => l.includes("/auth/setup?token="))).toBe(false);

    const browser = createTestBrowser();
    const done = await browser.go(`${host.origin}/auth/login`);
    expect(done.url).toBe(`${host.origin}/`);
    const body = await me(host.origin, sessionCookie(browser, host.origin));
    expect(body["signedIn"]).toBe(true);
    expect((body["user"] as { id: string }).id).toBe(builtinOwnerId);
    const owners = (await host.server.meta.members.list()).filter((m) => m.role === "owner");
    expect(owners.map((m) => m.id)).toEqual([builtinOwnerId]);
  });
});

describe("the e2e test browser's cookie jar", () => {
  it("drops __Host-/__Secure- cookies over http, keeps plain ones, and deletes on Max-Age=0", async () => {
    const http = await import("node:http");
    let step = 0;
    const server = http.createServer((_req, res) => {
      step += 1;
      res.setHeader(
        "set-cookie",
        step === 1
          ? ["__Host-x=1; Path=/; Secure", "__Secure-z=1; Secure", "y=1; Path=/", "w=2; Path=/"]
          : ["w=; Path=/; Max-Age=0"],
      );
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const port = (server.address() as { port: number }).port;
      const origin = `http://127.0.0.1:${port}`;
      const b = createTestBrowser();
      await b.go(`${origin}/`);
      expect(b.cookie(origin, "__Host-x")).toBeNull();
      expect(b.cookie(origin, "__Secure-z")).toBeNull();
      expect(b.cookie(origin, "y")).toBe("1");
      expect(b.cookie(origin, "w")).toBe("2");
      await b.go(`${origin}/`);
      expect(b.cookie(origin, "w")).toBeNull();
      expect(b.cookie(origin, "y")).toBe("1");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
