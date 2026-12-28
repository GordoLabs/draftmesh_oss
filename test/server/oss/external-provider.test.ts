import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { KV_INSTALL, type InviteRole, type MemberRecord, type MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";
import type { AuthProviderContext } from "@draftmesh/server/auth/provider";
import { hashSessionToken, mintSessionToken } from "@draftmesh/server/auth/session-token";
import {
  AUTH_FLOW_MAX,
  AUTH_FLOW_TTL_MS,
  AUTH_RATE_WINDOW_MS,
  CALLBACK_RATE_LIMIT,
  EXCHANGE_RATE_LIMIT,
  EXTERNAL_ROUTES,
  FLOW_CREATE_GLOBAL_LIMIT,
  LOGIN_RATE_LIMIT,
  RATE_LIMIT_MAX_KEYS,
  UPSTREAM_EXCHANGE_LIMIT,
  type ExternalRateLimits,
  createExternalAuthProvider,
  flowCookieName,
} from "@draftmesh/server/auth/providers/external";
import {
  externalSubjectKey,
  type ExternalAuthProvider,
  type ExternalIdentity,
} from "@draftmesh/server/auth/providers/external-types";
import { createFakeAuthUpstream, type FakeAuthUpstream } from "../../helpers/fake-auth-upstream.js";

const NS = "oidc:https://idp.test";
const OWNER_EMAIL = "owner@example.com";
const HOUR = 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Harness: a real MetaStore, the provider behind a node:http server, and a cookie-jar "browser".
// ---------------------------------------------------------------------------

interface Resp {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  setCookie: string[];
  location: string | null;
}

class Browser {
  readonly jar = new Map<string, string>();
  constructor(private readonly h: Harness) {}

  cookieHeader(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  apply(res: Resp): void {
    for (const line of res.setCookie) {
      const [pair = ""] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (/;\s*Max-Age=0(\s*;|$)/i.test(line) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  async request(method: string, path: string, opts: { headers?: Record<string, string>; body?: string } = {}): Promise<Resp> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (this.jar.size > 0 && headers["cookie"] === undefined) headers["cookie"] = this.cookieHeader();
    const res = await this.h.raw(method, path, { headers, ...(opts.body !== undefined ? { body: opts.body } : {}) });
    this.apply(res);
    return res;
  }

  get(path: string, headers?: Record<string, string>): Promise<Resp> {
    return this.request("GET", path, headers ? { headers } : {});
  }

  /** GET, then keep following same-origin /auth/* Location headers. Returns every response in order. */
  async follow(path: string, max = 8): Promise<Resp[]> {
    const hops: Resp[] = [];
    let next: string | null = path;
    while (next !== null && hops.length < max) {
      const res = await this.get(next);
      hops.push(res);
      // Only DraftMesh's own auth routes: the app ("/", a return_to) is not served by this harness.
      const target = res.location !== null ? this.h.sameOriginPath(res.location) : null;
      next = target !== null && target.startsWith("/auth/") ? target : null;
    }
    return hops;
  }

  async logout(csrf: string | null): Promise<Resp> {
    return this.request("POST", "/auth/logout", {
      headers: { "content-type": "application/x-www-form-urlencoded", origin: this.h.base },
      body: new URLSearchParams(csrf === null ? {} : { csrf }).toString(),
    });
  }
}

interface Harness {
  meta: MetaStore;
  provider: ExternalAuthProvider;
  upstream: FakeAuthUpstream;
  logs: string[];
  port: number;
  base: string;
  skew: { ms: number };
  raw(method: string, path: string, opts?: { headers?: Record<string, string>; body?: string }): Promise<Resp>;
  sameOriginPath(location: string): string | null;
  browser(): Browser;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];
afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.close();
});

async function startHarness(opts: {
  upstream?: FakeAuthUpstream;
  publicOrigin?: string;
  requireVerifiedEmail?: boolean;
  owner?: boolean;
  trustedProxy?: boolean;
  allowRegistration?: boolean;
  limits?: Partial<ExternalRateLimits>;
} = {}): Promise<Harness> {
  const meta = await openSqliteMetaStore(":memory:");
  const installId = await meta.install.id();
  if (opts.owner !== false) {
    await meta.members.create({ email: OWNER_EMAIL, displayName: "Owner", role: "owner", passwordHash: "scrypt$x" });
  }
  const logs: string[] = [];
  const skew = { ms: 0 };
  let port = 0;
  const upstream = opts.upstream ?? createFakeAuthUpstream();
  const ctx: AuthProviderContext = {
    meta,
    installId,
    publicOrigin: () => opts.publicOrigin ?? `http://127.0.0.1:${port}`,
    log: (line) => logs.push(line),
    now: () => Date.now() + skew.ms,
  };
  const provider = createExternalAuthProvider(ctx, upstream, {
    requireVerifiedEmail: opts.requireVerifiedEmail ?? true,
    ...(opts.trustedProxy !== undefined ? { trustedProxy: opts.trustedProxy } : {}),
    ...(opts.allowRegistration !== undefined ? { allowRegistration: opts.allowRegistration } : {}),
    ...(opts.limits !== undefined ? { limits: opts.limits } : {}),
  });
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    if (provider.ownsRoute(req.method ?? "GET", pathname)) {
      provider.handleRoute(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  const raw: Harness["raw"] = (method, path, o = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path, headers: o.headers ?? {} }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const sc = res.headers["set-cookie"];
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
            setCookie: Array.isArray(sc) ? sc : [],
            location: typeof res.headers.location === "string" ? res.headers.location : null,
          });
        });
      });
      req.on("error", reject);
      if (o.body !== undefined) req.write(o.body);
      req.end();
    });

  const h: Harness = {
    meta,
    provider,
    upstream,
    logs,
    port,
    base,
    skew,
    raw,
    sameOriginPath(location: string): string | null {
      if (location.startsWith("/") && !location.startsWith("//")) return location;
      if (location.startsWith(`${base}/`)) return location.slice(base.length);
      return null;
    },
    browser: () => new Browser(h),
    async close() {
      await provider.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await meta.close();
    },
  };
  harnesses.push(h);
  return h;
}

function identity(over: Partial<ExternalIdentity> = {}): ExternalIdentity {
  return { subject: "user-1", email: "ada@example.com", emailVerified: true, displayName: "Ada Lovelace", ...over };
}

async function ownerId(meta: MetaStore): Promise<string> {
  const owner = await meta.members.getByEmail(OWNER_EMAIL);
  if (owner === null) throw new Error("no owner");
  return owner.id;
}

async function createInvite(meta: MetaStore, email: string | null, role: InviteRole = "editor"): Promise<string> {
  const raw = mintSessionToken();
  await meta.invites.create({
    tokenHash: hashSessionToken(raw),
    email,
    role,
    createdBy: await ownerId(meta),
    expiresAt: Date.now() + HOUR,
  });
  return raw;
}

function setCookieFor(res: Resp, name: string): string | undefined {
  return res.setCookie.find((line) => line.startsWith(`${name}=`));
}

function linkHref(html: string, text: string): string {
  const m = new RegExp(`<a href="([^"]*)">${text}</a>`).exec(html);
  if (!m || m[1] === undefined) throw new Error(`no link "${text}"`);
  return m[1].replace(/&amp;/g, "&");
}

function escapeForTest(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function meReq(browser: Browser): http.IncomingMessage {
  return { headers: { cookie: browser.cookieHeader() }, url: "/" } as unknown as http.IncomingMessage;
}

function methods(up: FakeAuthUpstream, method: string) {
  return up.calls.filter((c) => c.method === method);
}

/** Starts a login flow and returns the 302 (Location on the DraftMesh origin, from the fake). */
async function startLogin(b: Browser, path = "/auth/login"): Promise<Resp> {
  const res = await b.get(path);
  expect(res.status).toBe(302);
  return res;
}

// ---------------------------------------------------------------------------

describe("external provider: start()", () => {
  it("logs the redirect URI and a setup link when there is no owner, and no link once there is one", async () => {
    const h = await startHarness({ owner: false });
    await h.provider.start();
    expect(h.logs.some((l) => l.includes(`Register this redirect URI with it: ${h.base}/auth/callback`))).toBe(true);
    expect(h.logs.some((l) => l.includes("Sign-in: Test IdP (oidc)"))).toBe(true);
    expect(h.logs.some((l) => l.startsWith(`${h.base}/auth/setup?token=`))).toBe(true);
    expect(methods(h.upstream, "start")).toHaveLength(1);

    const h2 = await startHarness();
    await h2.provider.start();
    expect(h2.logs.some((l) => l.includes("/auth/callback"))).toBe(true);
    expect(h2.logs.some((l) => l.includes("/auth/setup?token="))).toBe(false);
  });
});

describe("external provider: setup round trip", () => {
  it("claims the owner through the setup link, with a Lax HttpOnly flow cookie", async () => {
    const h = await startHarness({ owner: false });
    await h.provider.start();
    const link = h.logs.find((l) => l.startsWith(`${h.base}/auth/setup?token=`))!;
    const path = link.slice(h.base.length);
    const b = h.browser();

    const landing = await b.get(path);
    expect(landing.status).toBe(200);
    expect(landing.body).toContain("Continue with Test IdP");
    expect(landing.body).toContain("becomes the owner of this DraftMesh");
    // Opening the link created nothing.
    expect(await h.meta.members.countCredentialedOwners()).toBe(0);
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(0);

    const cont = await b.get(linkHref(landing.body, "Continue with Test IdP"));
    expect(cont.status).toBe(302);
    expect(cont.location).toMatch(new RegExp(`^${h.base}/auth/callback\\?code=[^&]+&state=`));
    expect(cont.headers["referrer-policy"]).toBe("no-referrer");
    const flow = setCookieFor(cont, "dm_auth_flow")!;
    expect(flow).toBeDefined();
    expect(flow).toMatch(/; HttpOnly/);
    expect(flow).toMatch(/; SameSite=Lax/);
    expect(flow).toMatch(/; Max-Age=600/);
    expect(flow).toMatch(/; Path=\//);
    expect(flow).not.toMatch(/Secure/);

    const cb = await b.get(h.sameOriginPath(cont.location!)!);
    expect(cb.status).toBe(303);
    expect(cb.location).toBe("/");
    expect(setCookieFor(cb, "dm_session")).toBeDefined();
    expect(setCookieFor(cb, "dm_csrf")).toBeDefined();
    expect(setCookieFor(cb, "dm_auth_flow")).toMatch(/Max-Age=0/);
    expect(b.jar.has("dm_auth_flow")).toBe(false);

    const me = await h.provider.me(meReq(b));
    expect(me).toMatchObject({ signedIn: true, user: { email: "ada@example.com", name: "Ada Lovelace" } });
    expect(await h.meta.members.countCredentialedOwners()).toBe(1);
    expect(await h.meta.kv.get(KV_INSTALL, "setup")).toBeNull();
    const owner = await h.meta.members.getByEmail("ada@example.com");
    expect(owner?.role).toBe("owner");
    expect(owner?.externalSubject).toBe(externalSubjectKey(NS, "user-1"));

    // The link is spent: the setup page now says it's set up.
    const again = await b.get(path);
    expect(again.status).toBe(200);
    expect(again.body).toContain("Already set up");
  });

  it("refuses a wrong setup token with 410 and starts no flow", async () => {
    const h = await startHarness({ owner: false });
    await h.provider.start();
    const res = await h.browser().get(`/auth/setup?token=${mintSessionToken()}&continue=1`);
    expect(res.status).toBe(410);
    expect(res.body).toContain("This setup link is no longer valid");
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(0);
  });
});

describe("external provider: invited login", () => {
  it("accepts a bound invite on plain login by verified email (role from the invite)", async () => {
    const h = await startHarness();
    await createInvite(h.meta, "bo@example.com", "editor");
    h.upstream.nextSignIn(identity({ subject: "bo-sub", email: "bo@example.com", displayName: "Bo" }));
    const b = h.browser();
    const hops = await b.follow("/auth/login");
    expect(hops.map((r) => r.status)).toEqual([302, 303]);
    const bo = await h.meta.members.getByEmail("bo@example.com");
    expect(bo?.role).toBe("editor");
    expect(bo?.externalSubject).toBe(externalSubjectKey(NS, "bo-sub"));
    expect(await h.provider.me(meReq(b))).toMatchObject({ signedIn: true, user: { email: "bo@example.com" } });
  });

  it("accepts an unbound invite by link without a login hint", async () => {
    const h = await startHarness();
    const token = await createInvite(h.meta, null, "commenter");
    h.upstream.nextSignIn(identity({ subject: "carl-sub", email: "carl@example.com", displayName: "Carl" }));
    const b = h.browser();
    const landing = await b.get(`/auth/invite?token=${encodeURIComponent(token)}`);
    expect(landing.status).toBe(200);
    expect(landing.body).toContain("You&#39;re invited to DraftMesh as commenter.");
    expect(landing.body).toContain("Continue with Test IdP");
    const hops = await b.follow(`/auth/invite?token=${encodeURIComponent(token)}&continue=1`);
    expect(hops.map((r) => r.status)).toEqual([302, 303]);
    const auth = methods(h.upstream, "authorizationUrl");
    expect(auth).toHaveLength(1);
    expect(auth[0]!.detail).not.toHaveProperty("loginHint");
    expect((await h.meta.members.getByEmail("carl@example.com"))?.role).toBe("commenter");
  });

  it("passes a bound invite's email as the login hint", async () => {
    const h = await startHarness();
    const token = await createInvite(h.meta, "dee@example.com");
    h.upstream.nextSignIn(identity({ subject: "dee-sub", email: "dee@example.com", displayName: "Dee" }));
    const b = h.browser();
    const landing = await b.get(`/auth/invite?token=${encodeURIComponent(token)}`);
    expect(landing.body).toContain("as editor for dee@example.com");
    await b.follow(`/auth/invite?token=${encodeURIComponent(token)}&continue=1`);
    expect(methods(h.upstream, "authorizationUrl")[0]!.detail).toMatchObject({ loginHint: "dee@example.com" });
    expect(await h.meta.members.getByEmail("dee@example.com")).not.toBeNull();
  });

  it("answers 410 for an unknown invite token", async () => {
    const h = await startHarness();
    const res = await h.browser().get(`/auth/invite?token=${mintSessionToken()}&continue=1`);
    expect(res.status).toBe(410);
    expect(res.body).toContain("This invitation link is not valid");
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(0);
  });
});

describe("external provider: refusals", () => {
  it("with allowRegistration, an uninvited person is told they are waiting, with no session", async () => {
    const h = await startHarness({ allowRegistration: true });
    h.upstream.nextSignIn(identity({ subject: "eve-sub", email: "eve@example.com" }));
    const last = (await h.browser().follow("/auth/login")).at(-1)!;
    expect(last.status).toBe(403);
    expect(last.body).toContain("eve@example.com is waiting for an owner of this DraftMesh to approve it.");
    expect(setCookieFor(last, "dm_session")).toBeUndefined();
    const [request] = await h.meta.registrations.list();
    expect(last.body).toContain(`Your request code is ${request!.code}.`);
  });

  it("refuses an uninvited person with 403, creating no member and no session", async () => {
    const h = await startHarness();
    const before = (await h.meta.members.list()).length;
    h.upstream.nextSignIn(identity({ subject: "eve-sub", email: "eve@example.com" }));
    const b = h.browser();
    const hops = await b.follow("/auth/login");
    const last = hops.at(-1)!;
    expect(last.status).toBe(403);
    expect(last.body).toContain("eve@example.com is not a member of this DraftMesh. Ask an owner to invite you.");
    expect(linkHref(last.body, "Try a different account")).toBe("/auth/login?signed_out=1");
    expect(setCookieFor(last, "dm_session")).toBeUndefined();
    expect(setCookieFor(last, "dm_auth_flow")).toMatch(/Max-Age=0/);
    expect((await h.meta.members.list()).length).toBe(before);
  });

  it("signs a known subject in again without creating a member", async () => {
    const h = await startHarness();
    await h.meta.members.create({
      email: "ada@example.com",
      displayName: "Ada",
      role: "editor",
      externalSubject: externalSubjectKey(NS, "user-1"),
    });
    const before = (await h.meta.members.list()).length;
    for (let i = 0; i < 2; i++) {
      const b = h.browser();
      const hops = await b.follow("/auth/login");
      expect(hops.at(-1)!.status).toBe(303);
      expect(await h.provider.me(meReq(b))).toMatchObject({ signedIn: true, user: { email: "ada@example.com" } });
    }
    expect((await h.meta.members.list()).length).toBe(before);
  });
});

describe("external provider: refusal pages", () => {
  const T = "Test IdP";
  interface Case {
    error: string;
    status: number;
    copy: string[];
    owner?: boolean;
    /** Arrange, then drive the browser up to (not including) the callback; returns the callback path. */
    run(h: Harness, b: Browser): Promise<string>;
  }
  const loginTo = async (h: Harness, b: Browser): Promise<string> => h.sameOriginPath((await startLogin(b)).location!)!;
  const inviteTo = async (h: Harness, b: Browser, token: string): Promise<string> => {
    const res = await b.get(`/auth/invite?token=${encodeURIComponent(token)}&continue=1`);
    expect(res.status).toBe(302);
    return h.sameOriginPath(res.location!)!;
  };
  const cases: Case[] = [
    {
      error: "member_disabled",
      status: 403,
      copy: ["This account is turned off. Ask an owner of this DraftMesh."],
      async run(h, b) {
        const m = await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
        await h.meta.members.update(m.id, { disabledAt: Date.now() });
        return loginTo(h, b);
      },
    },
    {
      error: "email_missing",
      status: 403,
      copy: [`${T} did not share an email address for your account; DraftMesh needs one.`],
      async run(h, b) {
        h.upstream.nextSignIn(identity({ email: null }));
        return loginTo(h, b);
      },
    },
    {
      error: "email_unverified",
      status: 403,
      copy: [`${T} has not verified the email address on your account.`],
      async run(h, b) {
        h.upstream.nextSignIn(identity({ emailVerified: false }));
        return loginTo(h, b);
      },
    },
    {
      error: "email_taken",
      status: 409,
      copy: ["Another DraftMesh account already uses ada@example.com. Ask an owner."],
      async run(h, b) {
        await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "other-sub") });
        return loginTo(h, b);
      },
    },
    {
      error: "email_mismatch",
      status: 403,
      copy: ["This invitation is for a different email address.", `Sign out of ${T} and use the invited address.`],
      async run(h, b) {
        const token = await createInvite(h.meta, "dee@example.com");
        h.upstream.nextSignIn(identity({ subject: "zed-sub", email: "zed@example.com" }));
        return inviteTo(h, b, token);
      },
    },
    {
      error: "invalid_invite",
      status: 410,
      copy: ["This invitation link is not valid."],
      async run(h, b) {
        const token = await createInvite(h.meta, null);
        const path = await inviteTo(h, b, token);
        const invite = await h.meta.invites.getByTokenHash(hashSessionToken(token));
        await h.meta.invites.revoke(invite!.id, Date.now());
        return path;
      },
    },
    {
      error: "invite_expired",
      status: 410,
      copy: ["This invitation has expired."],
      async run(h, b) {
        const raw = mintSessionToken();
        await h.meta.invites.create({
          tokenHash: hashSessionToken(raw), email: null, role: "editor",
          createdBy: await ownerId(h.meta), expiresAt: Date.now() + 5 * 60_000,
        });
        const path = await inviteTo(h, b, raw);
        h.skew.ms = 6 * 60_000; // the flow (10 min) is still alive; the invite is not
        return path;
      },
    },
    {
      error: "invalid_setup_token",
      status: 410,
      owner: false,
      copy: ["This setup link is no longer valid."],
      async run(h, b) {
        await h.provider.start();
        const link = h.logs.find((l) => l.startsWith(`${h.base}/auth/setup?token=`))!;
        const res = await b.get(`${link.slice(h.base.length)}&continue=1`);
        expect(res.status).toBe(302);
        await h.provider.start(); // a restart prints a new link, replacing the one in flight
        return h.sameOriginPath(res.location!)!;
      },
    },
  ];

  for (const c of cases) {
    it(`${c.error} → ${c.status} with a "Try a different account" link and nothing created`, async () => {
      const h = await startHarness(c.owner === false ? { owner: false } : {});
      const b = h.browser();
      const path = await c.run(h, b);
      const before = (await h.meta.members.list()).length;
      const res = await b.get(path);
      expect(res.status).toBe(c.status);
      for (const fragment of c.copy) expect(res.body).toContain(escapeForTest(fragment));
      expect(linkHref(res.body, "Try a different account")).toBe("/auth/login?signed_out=1");
      expect(setCookieFor(res, "dm_session")).toBeUndefined();
      expect(setCookieFor(res, "dm_auth_flow")).toMatch(/Max-Age=0/);
      expect((await h.meta.members.list()).length).toBe(before);
      expect(h.logs).toContain(`auth: oidc sign-in refused (${c.error})`);
    });
  }
});

describe("external provider: trying a different account after a refusal", () => {
  it("ends the refused account's upstream session, and logs no reference to it", async () => {
    const signOutUrl = "https://api.workos.test/logout?session_id=session_9&return_to=x";
    const up = createFakeAuthUpstream({ kind: "workos", subjectNamespace: "workos:client_123", signOutUrl });
    up.nextSignIn(identity({ subject: "user_09", email: "eve@example.com", sessionRef: "session_9" }));
    const h = await startHarness({ upstream: up });
    const res = (await h.browser().follow("/auth/login")).at(-1)!;
    expect(res.status).toBe(403);
    expect(res.body).toContain(`href="${escapeForTest(signOutUrl)}"`);
    expect(methods(up, "signOutUrl")[0]!.detail).toEqual({
      sessionRef: "session_9",
      postLogoutRedirectUri: `${h.base}/auth/login?signed_out=1`,
      switchAccount: true,
    });
    expect(h.logs.some((l) => l.includes("session_9"))).toBe(false);
  });
});

describe("external provider: callback flow state", () => {
  async function knownAda(h: Harness): Promise<MemberRecord> {
    return h.meta.members.create({
      email: "ada@example.com",
      displayName: "Ada",
      role: "editor",
      externalSubject: externalSubjectKey(NS, "user-1"),
    });
  }

  it("refuses a tampered state with 400 and never calls the upstream", async () => {
    const h = await startHarness();
    await knownAda(h);
    const b = h.browser();
    const start = await startLogin(b);
    const url = new URL(start.location!);
    url.searchParams.set("state", "x".repeat(43));
    const cb = await b.get(url.pathname + url.search);
    expect(cb.status).toBe(400);
    expect(cb.body).toContain("This sign-in attempt expired or was started in another browser.");
    expect(methods(h.upstream, "completeSignIn")).toHaveLength(0);
    expect(setCookieFor(cb, "dm_session")).toBeUndefined();
  });

  it("refuses a missing or duplicated flow cookie with a Try again page", async () => {
    const h = await startHarness();
    await knownAda(h);
    const b = h.browser();
    const start = await startLogin(b);
    const path = h.sameOriginPath(start.location!)!;
    const flowId = b.jar.get("dm_auth_flow")!;

    const missing = await h.browser().get(path);
    expect(missing.status).toBe(400);
    expect(linkHref(missing.body, "Try again")).toBe("/auth/login");

    const dup = await h.raw("GET", path, { headers: { cookie: `dm_auth_flow=${flowId}; dm_auth_flow=${flowId}` } });
    expect(dup.status).toBe(400);
    expect(dup.body).toContain("Try again");
    expect(methods(h.upstream, "completeSignIn")).toHaveLength(0);
  });

  it("refuses a replayed callback (the flow is single use)", async () => {
    const h = await startHarness();
    await knownAda(h);
    const b = h.browser();
    const start = await startLogin(b);
    const path = h.sameOriginPath(start.location!)!;
    const cookie = `dm_auth_flow=${b.jar.get("dm_auth_flow")!}`;
    const first = await h.raw("GET", path, { headers: { cookie } });
    expect(first.status).toBe(303);
    const replay = await h.raw("GET", path, { headers: { cookie } });
    expect(replay.status).toBe(400);
    expect(setCookieFor(replay, "dm_session")).toBeUndefined();
  });

  it("refuses a flow older than 10 minutes", async () => {
    const h = await startHarness();
    await knownAda(h);
    const b = h.browser();
    const start = await startLogin(b);
    h.skew.ms = AUTH_FLOW_TTL_MS + 1000;
    const cb = await b.get(h.sameOriginPath(start.location!)!);
    expect(cb.status).toBe(400);
    expect(cb.body).toContain("expired");
    expect(methods(h.upstream, "completeSignIn")).toHaveLength(0);
  });

  it("shows an IdP error code without looping back to the IdP", async () => {
    const h = await startHarness();
    h.upstream.nextSignIn(null);
    const b = h.browser();
    const hops = await b.follow("/auth/login");
    expect(hops.map((r) => r.status)).toEqual([302, 400]);
    const last = hops[1]!;
    expect(last.location).toBeNull();
    expect(last.body).toContain("Sign-in was cancelled or refused at Test IdP. (access_denied)");
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(1);
    expect(methods(h.upstream, "completeSignIn")).toHaveLength(0);
  });

  it("never shows an IdP error that is not a plain code", async () => {
    const h = await startHarness();
    h.upstream.nextSignIn(null);
    const b = h.browser();
    const start = await startLogin(b);
    const url = new URL(start.location!);
    url.searchParams.set("error", "<b>Bad</b>");
    url.searchParams.set("error_description", "secret-ish description");
    const res = await b.get(url.pathname + url.search);
    expect(res.status).toBe(400);
    expect(res.body).not.toContain("Bad");
    expect(res.body).not.toContain("secret-ish");
  });

  it("refuses a missing code with 400", async () => {
    const h = await startHarness();
    const b = h.browser();
    const start = await startLogin(b);
    const url = new URL(start.location!);
    url.searchParams.delete("code");
    const res = await b.get(url.pathname + url.search);
    expect(res.status).toBe(400);
    expect(methods(h.upstream, "completeSignIn")).toHaveLength(0);
  });
});

describe("external provider: upstream failures", () => {
  it("answers 503 when the IdP is unreachable, storing no flow; a later login works", async () => {
    const h = await startHarness();
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
    h.upstream.failNext("authorizationUrl", "unreachable");
    const b = h.browser();
    const res = await b.get("/auth/login");
    expect(res.status).toBe(503);
    expect(res.body).toContain("Sign-in is unavailable: DraftMesh could not reach Test IdP. Try again in a minute.");
    expect(setCookieFor(res, "dm_auth_flow")).toBeUndefined();
    expect(h.logs).toContain("auth: oidc sign-in unavailable (unreachable)");

    const hops = await b.follow("/auth/login");
    expect(hops.map((r) => r.status)).toEqual([302, 303]);
  });

  it("answers 502 when the code exchange fails", async () => {
    const h = await startHarness();
    h.upstream.failNext("completeSignIn", "id_token_invalid");
    const b = h.browser();
    const hops = await b.follow("/auth/login");
    const last = hops.at(-1)!;
    expect(last.status).toBe(502);
    expect(last.body).toContain("DraftMesh could not confirm your identity with Test IdP.");
    expect(h.logs).toContain("auth: oidc sign-in failed (id_token_invalid)");
    expect(setCookieFor(last, "dm_session")).toBeUndefined();
  });

  it("answers 502 when the identity's subject is malformed", async () => {
    const h = await startHarness();
    h.upstream.nextSignIn(identity({ subject: "bad\nsubject" }));
    const hops = await h.browser().follow("/auth/login");
    expect(hops.at(-1)!.status).toBe(502);
  });
});

describe("external provider: login route", () => {
  async function withAda(): Promise<Harness> {
    const h = await startHarness();
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
    return h;
  }

  it("returns to a sanitized return_to after sign-in", async () => {
    const h = await withAda();
    let hops = await h.browser().follow("/auth/login?return_to=%2Fdoc%2Fx");
    expect(hops.at(-1)!.status).toBe(303);
    expect(hops.at(-1)!.location).toBe("/doc/x");

    hops = await h.browser().follow("/auth/login?return_to=%2F%2Fevil.example");
    expect(hops.at(-1)!.location).toBe("/");
    hops = await h.browser().follow("/auth/login?return_to=%2Fauth%2Flogout");
    expect(hops.at(-1)!.location).toBe("/");
  });

  it("redirects a signed-in browser straight to return_to", async () => {
    const h = await withAda();
    const b = h.browser();
    await b.follow("/auth/login");
    const res = await b.get("/auth/login?return_to=%2Fdoc%2Fy");
    expect(res.status).toBe(302);
    expect(res.location).toBe("/doc/y");
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(1);
  });

  it("moves a non-canonical loopback host to the public origin", async () => {
    const h = await withAda();
    const res = await h.raw("GET", "/auth/login?return_to=%2Fdoc", { headers: { host: `localhost:${h.port}` } });
    expect(res.status).toBe(302);
    expect(res.location).toBe(`http://127.0.0.1:${h.port}/auth/login?return_to=%2Fdoc`);
    expect(setCookieFor(res, "dm_auth_flow")).toBeUndefined();
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(0);
    for (const path of ["/auth/setup?token=x", "/auth/invite?token=x"]) {
      const r = await h.raw("GET", path, { headers: { host: `localhost:${h.port}` } });
      expect(r.status).toBe(302);
      expect(r.location).toBe(`http://127.0.0.1:${h.port}${path}`);
    }
  });

  it("shows the no-owner page without calling the upstream", async () => {
    const h = await startHarness({ owner: false });
    const res = await h.browser().get("/auth/login");
    expect(res.status).toBe(200);
    expect(res.body).toContain("DraftMesh has no owner yet. Open the setup link printed in the server&#39;s terminal.");
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(0);
  });

  it("shows the signed-out page for signed_out=1 instead of redirecting", async () => {
    const h = await withAda();
    const res = await h.browser().get("/auth/login?signed_out=1");
    expect(res.status).toBe(200);
    expect(res.location).toBeNull();
    expect(res.body).toContain("You are signed out of DraftMesh.");
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(0);
    // Signing in again asks which account, so a session left at the upstream can't decide.
    const again = linkHref(res.body, "Sign in again")!;
    expect((await h.browser().get(again)).status).toBe(302);
    expect(methods(h.upstream, "authorizationUrl")[0]!.detail).toMatchObject({ switchAccount: true });
  });

  it("does not ask which account on an ordinary sign-in", async () => {
    const h = await withAda();
    await h.browser().get("/auth/login");
    expect(methods(h.upstream, "authorizationUrl")[0]!.detail).not.toHaveProperty("switchAccount");
  });
});

describe("external provider: logout", () => {
  async function signedIn(h: Harness): Promise<Browser> {
    const b = h.browser();
    const hops = await b.follow("/auth/login");
    expect(hops.at(-1)!.status).toBe(303);
    return b;
  }

  it("requires the session csrf, then revokes and clears", async () => {
    const h = await startHarness();
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
    const b = await signedIn(h);

    const wrong = await b.logout("x".repeat(43));
    expect(wrong.status).toBe(403);
    expect(await h.provider.me(meReq(b))).toMatchObject({ signedIn: true });

    // A csrf cookie the session did not issue (field === cookie, but not the session's) is refused too.
    const forged = "f".repeat(43);
    const planted = await h.raw("POST", "/auth/logout", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: h.base,
        cookie: `dm_session=${b.jar.get("dm_session")!}; dm_csrf=${forged}`,
      },
      body: new URLSearchParams({ csrf: forged }).toString(),
    });
    expect(planted.status).toBe(403);
    expect(await h.provider.me(meReq(b))).toMatchObject({ signedIn: true });

    const csrf = b.jar.get("dm_csrf")!;
    const meBefore = meReq(b);
    const ok = await b.logout(csrf);
    expect(ok.status).toBe(303);
    expect(ok.location).toBe("/auth/login?signed_out=1");
    expect(setCookieFor(ok, "dm_session")).toMatch(/Max-Age=0/);
    expect(setCookieFor(ok, "dm_csrf")).toMatch(/Max-Age=0/);
    expect(await h.provider.me(meBefore)).toEqual({ signedIn: false });
    expect(methods(h.upstream, "signOutUrl")[0]!.detail).toEqual({
      sessionRef: null,
      postLogoutRedirectUri: `${h.base}/auth/login?signed_out=1`,
    });
  });

  it("redirects a signed-out POST to the signed-out page", async () => {
    const h = await startHarness();
    const res = await h.browser().logout(null);
    expect(res.status).toBe(303);
    expect(res.location).toBe("/auth/login?signed_out=1");
  });

  it("sends the browser to the upstream sign-out URL when it has one", async () => {
    const up = createFakeAuthUpstream({ signOutUrl: "https://id.example.com/logout?x=1" });
    const h = await startHarness({ upstream: up });
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
    const b = await signedIn(h);
    const res = await b.logout(b.jar.get("dm_csrf")!);
    expect(res.status).toBe(303);
    expect(res.location).toBe("https://id.example.com/logout?x=1");
    expect(methods(up, "signOutUrl")[0]!.detail).toMatchObject({ postLogoutRedirectUri: `${h.base}/auth/login?signed_out=1` });
  });

  it("hands a workos session reference to sign-out, then deletes it", async () => {
    const up = createFakeAuthUpstream({ kind: "workos", subjectNamespace: "workos:client_123", signOutUrl: "https://api.workos.test/logout" });
    up.nextSignIn(identity({ subject: "user_01", sessionRef: "session_1" }));
    const h = await startHarness({ upstream: up });
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey("workos:client_123", "user_01") });
    const b = await signedIn(h);
    const auth = await h.provider.authenticate(meReq(b));
    expect(auth).not.toBeNull();
    expect((await h.meta.kv.get("auth_session_ref", auth!.session.id))?.value).toBe("session_1");
    expect(h.logs.some((l) => l.includes("session_1"))).toBe(false);

    const res = await b.logout(b.jar.get("dm_csrf")!);
    expect(res.status).toBe(303);
    expect(methods(up, "signOutUrl")[0]!.detail).toMatchObject({ sessionRef: "session_1" });
    expect(await h.meta.kv.get("auth_session_ref", auth!.session.id)).toBeNull();
  });
});

describe("external provider: hardening", () => {
  it("rate-limits callbacks per remote address", async () => {
    const h = await startHarness();
    for (let i = 0; i < CALLBACK_RATE_LIMIT; i++) {
      expect((await h.raw("GET", "/auth/callback?code=x&state=y")).status).toBe(400);
    }
    const over = await h.raw("GET", "/auth/callback?code=x&state=y");
    expect(over.status).toBe(429);
    h.skew.ms = 61_000;
    expect((await h.raw("GET", "/auth/callback?code=x&state=y")).status).toBe(400);
  });

  it("junk callbacks cannot spend a real sign-in's budget (one shared proxy address)", async () => {
    const h = await startHarness();
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
    const ada = h.browser();
    const started = await startLogin(ada);
    for (let i = 0; i <= CALLBACK_RATE_LIMIT; i++) await h.raw("GET", "/auth/callback?state=x&code=y");
    expect((await h.raw("GET", "/auth/callback?state=x&code=y")).status).toBe(429);
    const done = await ada.get(h.sameOriginPath(started.location!)!);
    expect(done.status).toBe(303);
    expect(await h.provider.me(meReq(ada))).toMatchObject({ signedIn: true });
  });

  it("callbacks on flows an attacker minted cannot spend a real sign-in's budget either", async () => {
    const h = await startHarness();
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
    const ada = h.browser();
    const started = await startLogin(ada);
    for (let i = 0; i <= CALLBACK_RATE_LIMIT; i++) {
      const mallory = h.browser();
      await startLogin(mallory);
      expect((await mallory.get("/auth/callback?state=wrong&code=y")).status).toBe(400);
    }
    const done = await ada.get(h.sameOriginPath(started.location!)!);
    expect(done.status).toBe(303);
  });

  it("a 429 does not clear the flow cookie", async () => {
    const h = await startHarness();
    for (let i = 0; i < CALLBACK_RATE_LIMIT; i++) await h.raw("GET", "/auth/callback?state=x&code=y");
    const over = await h.raw("GET", "/auth/callback?state=x&code=y", { headers: { cookie: "dm_auth_flow=not-a-flow" } });
    expect(over.status).toBe(429);
    expect(setCookieFor(over, "dm_auth_flow")).toBeUndefined();
  });

  it("uses the __Host- flow cookie with Secure on an https origin", async () => {
    expect(flowCookieName("https://docs.example.com")).toBe("__Host-dm_auth_flow");
    expect(flowCookieName("http://127.0.0.1:4400")).toBe("dm_auth_flow");
    const h = await startHarness({ publicOrigin: "https://docs.example.com" });
    const res = await h.raw("GET", "/auth/login", { headers: { host: "docs.example.com" } });
    expect(res.status).toBe(302);
    expect(res.location).toMatch(/^https:\/\/docs\.example\.com\/auth\/callback\?/);
    const flow = setCookieFor(res, "__Host-dm_auth_flow");
    expect(flow).toBeDefined();
    expect(flow).toMatch(/; Secure/);
    expect(flow).toMatch(/; Path=\//);
    expect(flow).not.toMatch(/Domain=/i);
  });

  it("escapes IdP-supplied values and the label on every page", async () => {
    const up = createFakeAuthUpstream({ label: "Evil <img src=x onerror=alert(1)>" });
    const h = await startHarness({ upstream: up, owner: false });
    await h.provider.start();
    const link = h.logs.find((l) => l.startsWith(`${h.base}/auth/setup?token=`))!;
    const bodies: string[] = [];
    const landing = await h.browser().get(link.slice(h.base.length));
    bodies.push(landing.body);

    const h2 = await startHarness();
    h2.upstream.nextSignIn(identity({ subject: "x-sub", email: "a+<b>@example.com", displayName: "<script>alert(1)</script>" }));
    const hops = await h2.browser().follow("/auth/login");
    const refused = hops.at(-1)!;
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("a+&lt;b&gt;@example.com");
    bodies.push(refused.body);

    up.failNext("authorizationUrl", "unreachable");
    await h.meta.members.create({ email: OWNER_EMAIL, displayName: "Owner", role: "owner", passwordHash: "scrypt$x" });
    const unavailable = await h.browser().get("/auth/login");
    expect(unavailable.status).toBe(503);
    bodies.push(unavailable.body);

    for (const body of bodies) {
      expect(body).not.toContain("<img");
      expect(body).not.toContain("<script");
      expect(body).not.toContain("<b>");
    }
    expect(landing.body).toContain("Continue with Evil &lt;img src=x onerror=alert(1)&gt;");
  });

  it("never logs the code, state, nonce or verifier", async () => {
    const up = createFakeAuthUpstream();
    const seen: string[] = [];
    const authorizationUrl = up.authorizationUrl.bind(up);
    up.authorizationUrl = async (input) => {
      seen.push(input.state, input.nonce, input.codeChallenge);
      const url = await authorizationUrl(input);
      const code = new URL(url).searchParams.get("code");
      if (code) seen.push(code);
      return url;
    };
    const completeSignIn = up.completeSignIn.bind(up);
    up.completeSignIn = async (input) => {
      seen.push(input.codeVerifier);
      return completeSignIn(input);
    };
    const h = await startHarness({ upstream: up, owner: false });
    await h.provider.start();
    const link = h.logs.find((l) => l.startsWith(`${h.base}/auth/setup?token=`))!;
    const b = h.browser();
    await b.follow(`${link.slice(h.base.length)}&continue=1`);
    // A refused sign-in and a failed exchange log too.
    up.nextSignIn(identity({ subject: "eve", email: "eve@example.com" }));
    await h.browser().follow("/auth/login");
    up.failNext("completeSignIn", "token_exchange_failed");
    await h.browser().follow("/auth/login");

    expect(seen.length).toBeGreaterThanOrEqual(10);
    expect(h.logs.length).toBeGreaterThan(0);
    for (const secret of seen) {
      for (const line of h.logs) expect(line.includes(secret)).toBe(false);
    }
    const session = b.jar.get("dm_session")!;
    for (const line of h.logs) expect(line.includes(session)).toBe(false);
  });
});

describe("external provider: bounded flow creation and upstream exchanges", () => {
  const xff = (addr: string): Record<string, string> => ({ "x-forwarded-for": addr });
  const retryAfter = (res: Resp): number => Number(res.headers["retry-after"]);

  it("sizes the limits so live flows can never be evicted and real bursts fit", () => {
    expect(FLOW_CREATE_GLOBAL_LIMIT * Math.ceil(AUTH_FLOW_TTL_MS / AUTH_RATE_WINDOW_MS)).toBeLessThanOrEqual(AUTH_FLOW_MAX);
    expect(LOGIN_RATE_LIMIT).toBeLessThanOrEqual(FLOW_CREATE_GLOBAL_LIMIT);
    expect(UPSTREAM_EXCHANGE_LIMIT).toBeGreaterThanOrEqual(120);
    expect(RATE_LIMIT_MAX_KEYS).toBeGreaterThan(0);
    // Locking everyone out of code exchanges takes at least as many client keys as locking them
    // out of starting a flow, so the exchange ceiling is never the cheaper target.
    expect(EXCHANGE_RATE_LIMIT).toBeLessThan(LOGIN_RATE_LIMIT);
    expect(UPSTREAM_EXCHANGE_LIMIT / EXCHANGE_RATE_LIMIT).toBeGreaterThanOrEqual(FLOW_CREATE_GLOBAL_LIMIT / LOGIN_RATE_LIMIT);
  });

  it("rate-limits GET /auth/login per client key with 429 + Retry-After, starting no flow", async () => {
    const h = await startHarness({ trustedProxy: true, limits: { loginPerClient: 3 } });
    for (let i = 0; i < 3; i++) expect((await h.browser().get("/auth/login", xff("203.0.113.7"))).status).toBe(302);
    const over = await h.browser().get("/auth/login", xff("203.0.113.7"));
    expect(over.status).toBe(429);
    expect(retryAfter(over)).toBeGreaterThanOrEqual(1);
    expect(retryAfter(over)).toBeLessThanOrEqual(60);
    expect(setCookieFor(over, "dm_auth_flow")).toBeUndefined();
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(3);
    h.skew.ms = AUTH_RATE_WINDOW_MS + 1000;
    expect((await h.browser().get("/auth/login", xff("203.0.113.7"))).status).toBe(302);
  });

  it("limits the setup and invite continue steps too (they start flows)", async () => {
    const h = await startHarness({ trustedProxy: true, limits: { loginPerClient: 1 } });
    const raw = await createInvite(h.meta, null);
    expect((await h.browser().get("/auth/login", xff("203.0.113.7"))).status).toBe(302);
    const invite = await h.browser().get(`/auth/invite?token=${encodeURIComponent(raw)}&continue=1`, xff("203.0.113.7"));
    expect(invite.status).toBe(429);
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(1);
  });

  it("a shared proxy key (loopback/private peer, no server.trustedProxy) is not limited per key: one caller cannot lock every sign-in out", async () => {
    // Behind a TLS proxy without server.trustedProxy every request has the proxy's address. A
    // per-key budget there is one anybody could spend for everybody.
    const h = await startHarness({ limits: { loginPerClient: 1 } });
    for (let i = 0; i < 5; i++) await startLogin(h.browser());
    const raw = await createInvite(h.meta, null);
    expect((await h.browser().get(`/auth/invite?token=${encodeURIComponent(raw)}&continue=1`)).status).toBe(302);
  });

  it("a shared proxy key is still bounded by the global flow ceiling", async () => {
    const h = await startHarness({ limits: { loginPerClient: 1, flowCreateGlobal: 2 } });
    await startLogin(h.browser());
    await startLogin(h.browser());
    const over = await h.browser().get("/auth/login");
    expect(over.status).toBe(429);
    expect(retryAfter(over)).toBeGreaterThanOrEqual(1);
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(2);
  });

  it("ignores X-Forwarded-For without server.trustedProxy", async () => {
    const h = await startHarness({ limits: { callbackPerClient: 1 } });
    expect((await h.raw("GET", "/auth/callback?state=x&code=y", { headers: xff("203.0.113.7") })).status).toBe(400);
    expect((await h.raw("GET", "/auth/callback?state=x&code=y", { headers: xff("198.51.100.4") })).status).toBe(429);
  });

  it("with server.trustedProxy keys on the right-most X-Forwarded-For address (the one the proxy appended)", async () => {
    const h = await startHarness({ trustedProxy: true, limits: { loginPerClient: 1 } });
    expect((await h.browser().get("/auth/login", xff("10.0.0.1, 203.0.113.7"))).status).toBe(302);
    // The entries left of the proxy's are the client's own to write: rotating them changes nothing.
    for (let i = 0; i < 5; i++) {
      expect((await h.browser().get("/auth/login", xff(`10.${i}.${i}.1, 203.0.113.7`))).status).toBe(429);
    }
    // Another client behind the same proxy has its own budget.
    expect((await h.browser().get("/auth/login", xff("203.0.113.7, 198.51.100.4"))).status).toBe(302);
    // IPv6: one /64 is one client.
    expect((await h.browser().get("/auth/login", xff("2001:db8:1:2::1"))).status).toBe(302);
    expect((await h.browser().get("/auth/login", xff("2001:db8:1:2:ffff::9"))).status).toBe(429);
  });

  it("a host rotating X-Forwarded-For prefixes cannot exhaust the global flow ceiling", async () => {
    const h = await startHarness({ trustedProxy: true, limits: { loginPerClient: 2, flowCreateGlobal: 10 } });
    let admitted = 0;
    for (let i = 0; i < 10; i++) {
      if ((await h.browser().get("/auth/login", xff(`10.${i}.${i}.1, 203.0.113.66`))).status === 302) admitted++;
    }
    expect(admitted).toBe(2);
    expect((await h.browser().get("/auth/login", xff("198.51.100.9"))).status).toBe(302);
  });

  it("puts a global ceiling on flow creation, whatever the client keys", async () => {
    const h = await startHarness({ trustedProxy: true, limits: { flowCreateGlobal: 2 } });
    expect((await h.browser().get("/auth/login", xff("203.0.113.1"))).status).toBe(302);
    expect((await h.browser().get("/auth/login", xff("203.0.113.2"))).status).toBe(302);
    const over = await h.browser().get("/auth/login", xff("203.0.113.3"));
    expect(over.status).toBe(429);
    expect(retryAfter(over)).toBeGreaterThanOrEqual(1);
    expect(methods(h.upstream, "authorizationUrl")).toHaveLength(2);
  });

  it("a client key at its own limit spends none of the global flow budget", async () => {
    const h = await startHarness({ trustedProxy: true, limits: { loginPerClient: 1, flowCreateGlobal: 2 } });
    expect((await h.browser().get("/auth/login", xff("203.0.113.1"))).status).toBe(302);
    for (let i = 0; i < 5; i++) expect((await h.browser().get("/auth/login", xff("203.0.113.1"))).status).toBe(429);
    expect((await h.browser().get("/auth/login", xff("203.0.113.2"))).status).toBe(302);
  });

  it("caps upstream code exchanges per minute: 429 + Retry-After, the upstream is not called, the flow survives", async () => {
    const h = await startHarness({ limits: { exchangesGlobal: 2 } });
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
    // Two junk-code exchanges on flows the caller minted spend the budget.
    for (let i = 0; i < 2; i++) {
      const b = h.browser();
      const started = await startLogin(b);
      const url = new URL(started.location!);
      url.searchParams.set("code", "junk");
      expect((await b.get(url.pathname + url.search)).status).toBe(502);
    }
    expect(methods(h.upstream, "completeSignIn")).toHaveLength(2);
    const ada = h.browser();
    const started = await startLogin(ada);
    const over = await ada.get(h.sameOriginPath(started.location!)!);
    expect(over.status).toBe(429);
    expect(retryAfter(over)).toBeGreaterThanOrEqual(1);
    expect(retryAfter(over)).toBeLessThanOrEqual(60);
    expect(methods(h.upstream, "completeSignIn")).toHaveLength(2);
    // The refusal spent nothing: the flow and its cookie are left for a retry.
    expect(setCookieFor(over, "dm_auth_flow")).toBeUndefined();
    // A minute later the SAME callback (Ada's completed IdP round trip) goes through.
    h.skew.ms = AUTH_RATE_WINDOW_MS + 1000;
    expect((await ada.get(h.sameOriginPath(started.location!)!)).status).toBe(303);
    expect(methods(h.upstream, "completeSignIn")).toHaveLength(3);
  });

  it("caps code exchanges per client key, so one key cannot spend the shared exchange budget", async () => {
    const h = await startHarness({ trustedProxy: true, limits: { exchangePerClient: 2, exchangesGlobal: 3 } });
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
    const attacker = xff("203.0.113.66");
    for (let i = 0; i < 5; i++) {
      const b = h.browser();
      const started = await b.get("/auth/login", attacker);
      expect(started.status).toBe(302);
      const url = new URL(started.location!);
      url.searchParams.set("code", "junk");
      const res = await b.get(url.pathname + url.search, attacker);
      expect(res.status).toBe(i < 2 ? 502 : 429);
    }
    expect(methods(h.upstream, "completeSignIn")).toHaveLength(2);
    const ada = h.browser();
    const started = await ada.get("/auth/login", xff("198.51.100.9"));
    expect((await ada.get(h.sameOriginPath(started.location!)!, xff("198.51.100.9"))).status).toBe(303);
  });

  it("a shared proxy key is not capped per key on exchanges (only globally)", async () => {
    const h = await startHarness({ limits: { exchangePerClient: 1 } });
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
    for (let i = 0; i < 3; i++) {
      const b = h.browser();
      const started = await startLogin(b);
      expect((await b.get(h.sameOriginPath(started.location!)!)).status).toBe(303);
    }
  });

  it("a wrong-state callback on a live flow spends no exchange budget", async () => {
    const h = await startHarness({ limits: { exchangesGlobal: 1 } });
    await h.meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: externalSubjectKey(NS, "user-1") });
    for (let i = 0; i < 3; i++) {
      const m = h.browser();
      await startLogin(m);
      expect((await m.get("/auth/callback?state=wrong&code=y")).status).toBe(400);
    }
    const ada = h.browser();
    const started = await startLogin(ada);
    expect((await ada.get(h.sameOriginPath(started.location!)!)).status).toBe(303);
  });

  it("the callback limiter holds a bounded number of client keys; a new key beyond it is refused", async () => {
    const h = await startHarness({ trustedProxy: true, limits: { maxKeys: 2 } });
    expect((await h.raw("GET", "/auth/callback?state=x&code=y", { headers: xff("203.0.113.1") })).status).toBe(400);
    expect((await h.raw("GET", "/auth/callback?state=x&code=y", { headers: xff("203.0.113.2") })).status).toBe(400);
    const fresh = await h.raw("GET", "/auth/callback?state=x&code=y", { headers: xff("203.0.113.3") });
    expect(fresh.status).toBe(429);
    expect(retryAfter(fresh)).toBeGreaterThanOrEqual(1);
    // Keys already held keep their budget.
    expect((await h.raw("GET", "/auth/callback?state=x&code=y", { headers: xff("203.0.113.1") })).status).toBe(400);
    // Once the window passes the expired keys are swept and new ones fit again.
    h.skew.ms = AUTH_RATE_WINDOW_MS + 2000;
    expect((await h.raw("GET", "/auth/callback?state=x&code=y", { headers: xff("203.0.113.3") })).status).toBe(400);
  });

  it("the flow-less callback 429 carries Retry-After", async () => {
    const h = await startHarness();
    for (let i = 0; i < CALLBACK_RATE_LIMIT; i++) await h.raw("GET", "/auth/callback?state=x&code=y");
    const over = await h.raw("GET", "/auth/callback?state=x&code=y");
    expect(over.status).toBe(429);
    expect(retryAfter(over)).toBeGreaterThanOrEqual(1);
  });
});

describe("external provider: AuthProvider members", () => {
  it("signInRedirect encodes the current path; ownsRoute matches exactly the five routes", async () => {
    const h = await startHarness({ owner: false });
    const req = { url: "/doc/x?y=1#s", headers: {} } as unknown as http.IncomingMessage;
    expect(await h.provider.signInRedirect(req)).toBe(`/auth/login?return_to=${encodeURIComponent("/doc/x?y=1#s")}`);
    const bad = { url: "//evil.example", headers: {} } as unknown as http.IncomingMessage;
    expect(await h.provider.signInRedirect(bad)).toBe("/auth/login?return_to=%2F");

    expect([...EXTERNAL_ROUTES].sort()).toEqual(
      ["GET /auth/callback", "GET /auth/invite", "GET /auth/login", "GET /auth/setup", "POST /auth/logout"],
    );
    for (const route of EXTERNAL_ROUTES) {
      const [method, path] = route.split(" ") as [string, string];
      expect(h.provider.ownsRoute(method, path)).toBe(true);
    }
    expect(h.provider.ownsRoute("HEAD", "/auth/login")).toBe(false);
    expect(h.provider.ownsRoute("POST", "/auth/login")).toBe(false);
    expect(h.provider.ownsRoute("POST", "/auth/setup")).toBe(false);
    expect(h.provider.ownsRoute("GET", "/auth/logout")).toBe(false);
    expect(h.provider.kind).toBe("oidc");
    expect(h.provider.browserSessions).toBe(true);
    expect(h.provider.upstream).toBe(h.upstream);
  });

  it("me() is signed out without a session", async () => {
    const h = await startHarness();
    expect(await h.provider.me({ headers: {} } as unknown as http.IncomingMessage)).toEqual({ signedIn: false });
  });

  it("close() closes the upstream", async () => {
    const h = await startHarness();
    await h.provider.close();
    expect(methods(h.upstream, "close")).toHaveLength(1);
  });
});
