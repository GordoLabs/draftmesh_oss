import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";
import type { AuthProvider, AuthProviderContext } from "@draftmesh/server/auth/provider";
import { createBuiltinAuthProvider } from "@draftmesh/server/auth/providers/builtin";
import { hashSessionToken, mintSessionToken } from "@draftmesh/server/auth/session-token";

const OWNER_EMAIL = "owner@example.com";
const OWNER_PW = "correct horse battery staple";
const DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Harness: a real MetaStore, the provider, and an http server that routes to it.
// ---------------------------------------------------------------------------

/** A minimal cookie jar: name → value, applying Max-Age=0 as a delete. */
class Jar {
  readonly values = new Map<string, string>();
  apply(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (/;\s*Max-Age=0(\s*;|$)/i.test(line) || value === "") this.values.delete(name);
      else this.values.set(name, value);
    }
  }
  header(): string {
    return [...this.values].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  clone(): Jar {
    const j = new Jar();
    for (const [k, v] of this.values) j.values.set(k, v);
    return j;
  }
}

interface Harness {
  meta: MetaStore;
  provider: AuthProvider;
  logs: string[];
  installId: string;
  base: string;
  get(path: string, jar?: Jar): Promise<{ res: Response; body: string }>;
  post(path: string, fields: Record<string, string>, jar?: Jar): Promise<{ res: Response; body: string }>;
  close(): Promise<void>;
}

async function startHarness(opts: { publicOrigin?: string } = {}): Promise<Harness> {
  const meta = await openSqliteMetaStore(":memory:");
  const installId = await meta.install.id();
  const logs: string[] = [];
  let port = 0;
  const ctx: AuthProviderContext = {
    meta,
    installId,
    publicOrigin: () => opts.publicOrigin ?? `http://127.0.0.1:${port}`,
    log: (line) => logs.push(line),
  };
  const provider = createBuiltinAuthProvider(ctx);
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

  const send = async (path: string, init: RequestInit, jar?: Jar) => {
    const headers = new Headers(init.headers);
    if (jar && jar.values.size > 0) headers.set("cookie", jar.header());
    const res = await fetch(base + path, { ...init, headers, redirect: "manual" });
    const body = await res.text();
    jar?.apply(res);
    return { res, body };
  };

  return {
    meta,
    provider,
    logs,
    installId,
    base,
    get: (path, jar) => send(path, { method: "GET" }, jar),
    post: (path, fields, jar) =>
      send(
        path,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
          body: new URLSearchParams(fields).toString(),
        },
        jar,
      ),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await meta.close();
    },
  };
}

function hiddenField(html: string, name: string): string {
  const m = new RegExp(`name="${name}" value="([^"]*)"`).exec(html);
  if (!m || m[1] === undefined) throw new Error(`no hidden field ${name}`);
  return m[1];
}

function setupUrlFrom(logs: string[]): string {
  const line = [...logs].reverse().find((l) => l.includes("/auth/setup?token="));
  if (!line) throw new Error("no setup url logged");
  return line.trim();
}

function pathOf(url: string): string {
  const u = new URL(url);
  return u.pathname + u.search;
}

/** A fake request carrying only what the provider reads. */
function fakeReq(init: { cookie?: string; url?: string }): http.IncomingMessage {
  return { headers: init.cookie ? { cookie: init.cookie } : {}, url: init.url ?? "/", method: "GET" } as unknown as http.IncomingMessage;
}

/** start() → GET the setup link → POST the form. Returns the signed-in jar. */
async function setupOwner(h: Harness, input: { email?: string; displayName?: string; password?: string } = {}): Promise<Jar> {
  await h.provider.start();
  const jar = new Jar();
  const page = await h.get(pathOf(setupUrlFrom(h.logs)), jar);
  expect(page.res.status).toBe(200);
  const password = input.password ?? OWNER_PW;
  const done = await h.post(
    "/auth/setup",
    {
      csrf: hiddenField(page.body, "csrf"),
      token: hiddenField(page.body, "token"),
      email: input.email ?? OWNER_EMAIL,
      displayName: input.displayName ?? "Owner",
      password,
      confirm: password,
    },
    jar,
  );
  expect(done.res.status).toBe(303);
  return jar;
}

async function loginForm(h: Harness, jar: Jar, returnTo?: string): Promise<string> {
  const q = returnTo === undefined ? "" : `?return_to=${encodeURIComponent(returnTo)}`;
  const page = await h.get(`/auth/login${q}`, jar);
  expect(page.res.status).toBe(200);
  return page.body;
}

// ---------------------------------------------------------------------------

describe("builtin provider: start() and the setup link", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it("logs a one-time setup link, and a restart replaces it (the old token stops working)", async () => {
    await h.provider.start();
    expect(h.logs[0]).toBe(
      "DraftMesh has no owner yet. Open this link to create the owner account (one use, valid 24 hours):",
    );
    const first = setupUrlFrom(h.logs);
    expect(first.startsWith(`${h.base}/auth/setup?token=`)).toBe(true);

    await h.provider.start(); // restart
    const second = setupUrlFrom(h.logs);
    expect(second).not.toBe(first);
    expect(h.logs.filter((l) => l.includes("/auth/setup?token="))).toHaveLength(2);

    // The old link still renders a form, but claiming with it fails.
    const jar = new Jar();
    const page = await h.get(pathOf(first), jar);
    expect(page.res.status).toBe(200);
    const res = await h.post(
      "/auth/setup",
      {
        csrf: hiddenField(page.body, "csrf"),
        token: hiddenField(page.body, "token"),
        email: OWNER_EMAIL,
        displayName: "Owner",
        password: OWNER_PW,
        confirm: OWNER_PW,
      },
      jar,
    );
    expect(res.res.status).toBe(400);
    expect(res.body).toContain("This setup link is no longer valid. Restart the server to print a new one.");
    expect(await h.meta.members.list()).toHaveLength(0);
  });

  it("start() prints nothing once an owner exists", async () => {
    await setupOwner(h);
    const before = h.logs.length;
    await h.provider.start();
    expect(h.logs.length).toBe(before);
  });

  it("GET /auth/setup without a token says where the link is and renders no form", async () => {
    const { res, body } = await h.get("/auth/setup");
    expect(res.status).toBe(200);
    expect(body).toContain("Open the setup link printed in the server's terminal.");
    expect(body).not.toContain("<form");
  });
});

describe("builtin provider: owner setup", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it("GET form sets a csrf cookie and embeds it; POST signs the owner in", async () => {
    await h.provider.start();
    const jar = new Jar();
    const page = await h.get(pathOf(setupUrlFrom(h.logs)), jar);
    expect(page.res.status).toBe(200);
    const formCsrf = hiddenField(page.body, "csrf");
    expect(jar.values.get("dm_csrf")).toBe(formCsrf);
    expect(page.body).toContain('autocomplete="new-password"');

    const done = await h.post(
      "/auth/setup",
      {
        csrf: formCsrf,
        token: hiddenField(page.body, "token"),
        email: OWNER_EMAIL,
        displayName: "Ada Owner",
        password: OWNER_PW,
        confirm: OWNER_PW,
      },
      jar,
    );
    expect(done.res.status).toBe(303);
    expect(done.res.headers.get("location")).toBe("/");
    const setCookies = done.res.headers.getSetCookie();
    const session = setCookies.find((c) => c.startsWith("dm_session="));
    const csrf = setCookies.find((c) => c.startsWith("dm_csrf="));
    expect(session).toMatch(/HttpOnly/);
    expect(csrf).toBeDefined();
    expect(csrf).not.toMatch(/HttpOnly/);
    // The session's csrf replaced the pre-session form csrf.
    expect(jar.values.get("dm_csrf")).not.toBe(formCsrf);

    const me = await h.provider.me(fakeReq({ cookie: jar.header() }));
    expect(me).not.toBeNull();
    if (!me || !me.signedIn) throw new Error("expected signed in");
    expect(me.user.email).toBe(OWNER_EMAIL);
    expect(me.user.name).toBe("Ada Owner");
    expect(me.organizationId).toBe(h.installId);
    expect(me.organizationId).not.toBeNull();
    expect(me.organizationName).toBeNull();

    const members = await h.meta.members.list();
    expect(members).toHaveLength(1);
    expect(members[0]?.role).toBe("owner");
    expect(me.user.id).toBe(members[0]?.id);

    const again = await h.get("/auth/setup");
    expect(again.res.status).toBe(302);
    expect(again.res.headers.get("location")).toBe("/auth/login");
    const withToken = await h.get(pathOf(setupUrlFrom(h.logs)));
    expect(withToken.res.status).toBe(302);
  });

  it("me() without a session is signed out", async () => {
    expect(await h.provider.me(fakeReq({}))).toEqual({ signedIn: false });
    expect(await h.provider.me(fakeReq({ cookie: `dm_session=${mintSessionToken()}` }))).toEqual({ signedIn: false });
  });

  it("POST with a csrf field that differs from the cookie → 403 and no member", async () => {
    await h.provider.start();
    const jar = new Jar();
    const page = await h.get(pathOf(setupUrlFrom(h.logs)), jar);
    const res = await h.post(
      "/auth/setup",
      {
        csrf: mintSessionToken(),
        token: hiddenField(page.body, "token"),
        email: OWNER_EMAIL,
        displayName: "Owner",
        password: OWNER_PW,
        confirm: OWNER_PW,
      },
      jar,
    );
    expect(res.res.status).toBe(403);
    expect(res.res.headers.getSetCookie().some((c) => c.startsWith("dm_session="))).toBe(false);
    expect(await h.meta.members.list()).toHaveLength(0);
  });

  it("POST with no csrf cookie at all → 403 (a field alone is not enough)", async () => {
    await h.provider.start();
    const page = await h.get(pathOf(setupUrlFrom(h.logs)), new Jar());
    const res = await h.post("/auth/setup", {
      csrf: hiddenField(page.body, "csrf"),
      token: hiddenField(page.body, "token"),
      email: OWNER_EMAIL,
      displayName: "Owner",
      password: OWNER_PW,
      confirm: OWNER_PW,
    });
    expect(res.res.status).toBe(403);
    expect(await h.meta.members.list()).toHaveLength(0);
  });

  it("a used setup token → 400 with the restart message", async () => {
    await h.provider.start();
    const url = pathOf(setupUrlFrom(h.logs));
    const jar = new Jar();
    const page = await h.get(url, jar);
    const fields = {
      csrf: hiddenField(page.body, "csrf"),
      token: hiddenField(page.body, "token"),
      email: OWNER_EMAIL,
      displayName: "Owner",
      password: OWNER_PW,
      confirm: OWNER_PW,
    };
    const first = await h.post("/auth/setup", fields, jar);
    expect(first.res.status).toBe(303);
    const second = await h.post(
      "/auth/setup",
      { ...fields, csrf: jar.values.get("dm_csrf") ?? "", email: "other@example.com" },
      jar,
    );
    expect(second.res.status).toBe(400);
    expect(second.body).toContain("This setup link is no longer valid. Restart the server to print a new one.");
    expect(await h.meta.members.list()).toHaveLength(1);
  });

  it("mismatched confirmation → 400 form, nothing created", async () => {
    await h.provider.start();
    const jar = new Jar();
    const page = await h.get(pathOf(setupUrlFrom(h.logs)), jar);
    const res = await h.post(
      "/auth/setup",
      {
        csrf: hiddenField(page.body, "csrf"),
        token: hiddenField(page.body, "token"),
        email: OWNER_EMAIL,
        displayName: "Owner",
        password: OWNER_PW,
        confirm: `${OWNER_PW}!`,
      },
      jar,
    );
    expect(res.res.status).toBe(400);
    expect(res.body).toContain("The two passwords do not match.");
    expect(res.body).toContain(`value="${OWNER_EMAIL}"`);
    expect(await h.meta.members.list()).toHaveLength(0);
  });
});

describe("builtin provider: sign-in, sign-out, redirects", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it("GET /auth/login before setup → 302 /auth/setup; signInRedirect follows setup state", async () => {
    const res = await h.get("/auth/login");
    expect(res.res.status).toBe(302);
    expect(res.res.headers.get("location")).toBe("/auth/setup");
    expect(await h.provider.signInRedirect(fakeReq({ url: "/docs?x=1" }))).toBe("/auth/setup");

    await setupOwner(h);
    expect(await h.provider.signInRedirect(fakeReq({ url: "/docs?x=1" }))).toBe(
      `/auth/login?return_to=${encodeURIComponent("/docs?x=1")}`,
    );
    expect(await h.provider.signInRedirect(fakeReq({ url: "//evil.example/x" }))).toBe(
      `/auth/login?return_to=${encodeURIComponent("/")}`,
    );
  });

  it("login: wrong password → 401; right password → 303 to a sanitized return_to; signed-in GET → 302", async () => {
    await setupOwner(h);

    const jar = new Jar();
    const form = await loginForm(h, jar, "/docs?x=1");
    expect(hiddenField(form, "return_to")).toBe("/docs?x=1");
    expect(form).toContain('autocomplete="current-password"');
    const csrf = hiddenField(form, "csrf");

    const wrong = await h.post(
      "/auth/login",
      { csrf, return_to: "/docs?x=1", email: OWNER_EMAIL, password: "not the password at all" },
      jar,
    );
    expect(wrong.res.status).toBe(401);
    expect(wrong.body).toContain("Email or password is incorrect.");
    expect(wrong.res.headers.getSetCookie().some((c) => c.startsWith("dm_session="))).toBe(false);

    const right = await h.post(
      "/auth/login",
      { csrf, return_to: "/docs?x=1", email: OWNER_EMAIL, password: OWNER_PW },
      jar,
    );
    expect(right.res.status).toBe(303);
    expect(right.res.headers.get("location")).toBe("/docs?x=1");
    expect(await h.provider.authenticate(fakeReq({ cookie: jar.header() }))).not.toBeNull();

    const already = await h.get(`/auth/login?return_to=${encodeURIComponent("/docs?x=1")}`, jar);
    expect(already.res.status).toBe(302);
    expect(already.res.headers.get("location")).toBe("/docs?x=1");
    const alreadyBare = await h.get("/auth/login", jar);
    expect(alreadyBare.res.headers.get("location")).toBe("/");
  });

  it("login: an off-site return_to (query or hidden field) lands on /", async () => {
    await setupOwner(h);
    const jar = new Jar();
    const form = await loginForm(h, jar, "//evil.example");
    expect(hiddenField(form, "return_to")).toBe("/");
    const res = await h.post(
      "/auth/login",
      { csrf: hiddenField(form, "csrf"), return_to: "//evil.example", email: OWNER_EMAIL, password: OWNER_PW },
      jar,
    );
    expect(res.res.status).toBe(303);
    expect(res.res.headers.get("location")).toBe("/");
  });

  it("login mints a new session each time and never reuses the cookie the browser sent", async () => {
    const ownerJar = await setupOwner(h);
    const before = ownerJar.values.get("dm_session");
    // A signed-in browser posting the login form directly still gets a fresh session.
    const res = await h.post(
      "/auth/login",
      { csrf: ownerJar.values.get("dm_csrf") ?? "", email: OWNER_EMAIL, password: OWNER_PW },
      ownerJar,
    );
    expect(res.res.status).toBe(303);
    expect(ownerJar.values.get("dm_session")).toBeDefined();
    expect(ownerJar.values.get("dm_session")).not.toBe(before);
  });

  it("login CSRF: a cross-site form post with no matching cookie → 403 and no session", async () => {
    await setupOwner(h);
    const res = await h.post("/auth/login", { csrf: mintSessionToken(), email: OWNER_EMAIL, password: OWNER_PW });
    expect(res.res.status).toBe(403);
    expect(res.res.headers.getSetCookie()).toHaveLength(0);
  });

  it("login is rate limited → 429", async () => {
    await setupOwner(h);
    const jar = new Jar();
    const csrf = hiddenField(await loginForm(h, jar), "csrf");
    let last = 0;
    for (let i = 0; i < 11; i++) {
      const r = await h.post("/auth/login", { csrf, email: OWNER_EMAIL, password: "wrong password here" }, jar);
      last = r.res.status;
      if (last === 429) {
        expect(r.body).toContain("Too many sign-in attempts");
        break;
      }
      expect(last).toBe(401);
    }
    expect(last).toBe(429);
  });

  it("logout: correct csrf revokes the session and clears both cookies", async () => {
    const jar = await setupOwner(h);
    const cookie = jar.header();
    const res = await h.post("/auth/logout", { csrf: jar.values.get("dm_csrf") ?? "" }, jar);
    expect(res.res.status).toBe(303);
    expect(res.res.headers.get("location")).toBe("/auth/login");
    const cleared = res.res.headers.getSetCookie();
    expect(cleared.some((c) => c.startsWith("dm_session=;") && /Max-Age=0/.test(c))).toBe(true);
    expect(cleared.some((c) => c.startsWith("dm_csrf=;") && /Max-Age=0/.test(c))).toBe(true);
    expect(await h.provider.authenticate(fakeReq({ cookie }))).toBeNull();
    expect(await h.provider.me(fakeReq({ cookie }))).toEqual({ signedIn: false });
  });

  it("logout: wrong csrf → 403 and the session keeps working", async () => {
    const jar = await setupOwner(h);
    const res = await h.post("/auth/logout", { csrf: mintSessionToken() }, jar);
    expect(res.res.status).toBe(403);
    expect(res.res.headers.getSetCookie()).toHaveLength(0);
    expect(await h.provider.authenticate(fakeReq({ cookie: jar.header() }))).not.toBeNull();

    // A field that matches the cookie but not the session (a planted cookie) is refused too.
    const planted = mintSessionToken();
    const tampered = jar.clone();
    tampered.values.set("dm_csrf", planted);
    const res2 = await h.post("/auth/logout", { csrf: planted }, tampered);
    expect(res2.res.status).toBe(403);
    expect(await h.provider.authenticate(fakeReq({ cookie: jar.header() }))).not.toBeNull();
  });

  it("logout without a session → 303 /auth/login with clears", async () => {
    const res = await h.post("/auth/logout", { csrf: "whatever" });
    expect(res.res.status).toBe(303);
    expect(res.res.headers.get("location")).toBe("/auth/login");
    expect(res.res.headers.getSetCookie()).toHaveLength(2);
  });
});

describe("builtin provider: invites", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  async function createInvite(email: string | null, role: "editor" | "commenter", expiresIn = DAY): Promise<string> {
    const owner = (await h.meta.members.list())[0];
    if (!owner) throw new Error("no owner");
    const raw = mintSessionToken();
    await h.meta.invites.create({
      tokenHash: hashSessionToken(raw),
      email,
      role,
      createdBy: owner.id,
      expiresAt: Date.now() + expiresIn,
    });
    return raw;
  }

  it("GET shows the role; POST creates the member with that role; the used token → 410", async () => {
    await setupOwner(h);
    const token = await createInvite(null, "commenter");
    const jar = new Jar();
    const page = await h.get(`/auth/invite?token=${encodeURIComponent(token)}`, jar);
    expect(page.res.status).toBe(200);
    expect(page.body).toContain("<strong>commenter</strong>");
    expect(page.body).not.toMatch(/name="email"[^>]*readonly/);

    const done = await h.post(
      "/auth/invite",
      {
        csrf: hiddenField(page.body, "csrf"),
        token: hiddenField(page.body, "token"),
        email: "new@example.com",
        displayName: "New Person",
        password: "another good password",
        confirm: "another good password",
      },
      jar,
    );
    expect(done.res.status).toBe(303);
    expect(done.res.headers.get("location")).toBe("/");
    const member = await h.meta.members.getByEmail("new@example.com");
    expect(member?.role).toBe("commenter");
    const me = await h.provider.me(fakeReq({ cookie: jar.header() }));
    expect(me && me.signedIn && me.user.email).toBe("new@example.com");

    const used = await h.get(`/auth/invite?token=${encodeURIComponent(token)}`);
    expect(used.res.status).toBe(410);
  });

  it("an email-bound invite pre-fills the email read-only; an expired or unknown token → 410", async () => {
    await setupOwner(h);
    const bound = await createInvite("bound@example.com", "editor");
    const page = await h.get(`/auth/invite?token=${encodeURIComponent(bound)}`);
    expect(page.res.status).toBe(200);
    expect(page.body).toMatch(/name="email"[^>]*value="bound@example.com"[^>]*readonly/);
    expect(page.body).toContain("<strong>editor</strong>");

    const expired = await createInvite(null, "editor", -1000);
    const gone = await h.get(`/auth/invite?token=${encodeURIComponent(expired)}`);
    expect(gone.res.status).toBe(410);
    expect(gone.body).toContain("expired");

    const unknown = await h.get(`/auth/invite?token=${mintSessionToken()}`);
    expect(unknown.res.status).toBe(410);
    const none = await h.get("/auth/invite");
    expect(none.res.status).toBe(410);
  });

  it("POST errors re-render the form with a message (400)", async () => {
    await setupOwner(h);
    const token = await createInvite("bound@example.com", "editor");
    const jar = new Jar();
    const page = await h.get(`/auth/invite?token=${encodeURIComponent(token)}`, jar);
    const res = await h.post(
      "/auth/invite",
      {
        csrf: hiddenField(page.body, "csrf"),
        token,
        email: "someone-else@example.com",
        displayName: "Someone",
        password: "another good password",
        confirm: "another good password",
      },
      jar,
    );
    expect(res.res.status).toBe(400);
    expect(res.body).toContain("This invitation is for a different email address.");
    expect(res.body).toContain("<form");
    expect(await h.meta.members.getByEmail("someone-else@example.com")).toBeNull();
  });
});

describe("builtin provider: https public origin", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness({ publicOrigin: "https://draftmesh.example" });
  });
  afterEach(async () => {
    await h.close();
  });

  it("uses __Host- cookie names with Secure", async () => {
    await h.provider.start();
    expect(setupUrlFrom(h.logs).startsWith("https://draftmesh.example/auth/setup?token=")).toBe(true);
    const jar = new Jar();
    const page = await h.get(pathOf(setupUrlFrom(h.logs)), jar);
    const formCookie = page.res.headers.getSetCookie()[0] ?? "";
    expect(formCookie.startsWith("__Host-dm_csrf=")).toBe(true);
    expect(formCookie).toMatch(/Secure/);

    const done = await h.post(
      "/auth/setup",
      {
        csrf: hiddenField(page.body, "csrf"),
        token: hiddenField(page.body, "token"),
        email: OWNER_EMAIL,
        displayName: "Owner",
        password: OWNER_PW,
        confirm: OWNER_PW,
      },
      jar,
    );
    expect(done.res.status).toBe(303);
    const set = done.res.headers.getSetCookie();
    const session = set.find((c) => c.startsWith("__Host-dm_session="));
    const csrf = set.find((c) => c.startsWith("__Host-dm_csrf="));
    expect(session).toMatch(/Secure/);
    expect(session).toMatch(/HttpOnly/);
    expect(csrf).toMatch(/Secure/);
    expect(set.some((c) => c.startsWith("dm_session="))).toBe(false);
    const me = await h.provider.me(fakeReq({ cookie: jar.header() }));
    expect(me?.signedIn).toBe(true);
  });
});
