import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";
import type { AuthProvider, AuthProviderContext } from "@draftmesh/server/auth/provider";
import { createBuiltinAuthProvider } from "@draftmesh/server/auth/providers/builtin";
import {
  BUILTIN_ROUTES,
  PAGE_SECURITY_HEADERS,
  escapeHtml,
  readForm,
  renderInviteForm,
  renderLoginForm,
  renderSetupForm,
  tokensEqual,
} from "@draftmesh/server/auth/providers/builtin-pages";
import { hashSessionToken, mintSessionToken } from "@draftmesh/server/auth/session-token";

const OWNER_EMAIL = "owner@example.com";
const OWNER_PW = "correct horse battery staple";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Captured {
  status: number;
  headers: Headers;
  body: string;
}

interface Harness {
  meta: MetaStore;
  provider: AuthProvider;
  logs: string[];
  base: string;
  /** Every response seen through get/post, for whole-run scans. */
  seen: Captured[];
  get(path: string, cookie?: string): Promise<Captured>;
  post(
    path: string,
    body: string | Record<string, string>,
    opts?: { cookie?: string; contentType?: string; headers?: Record<string, string> },
  ): Promise<Captured>;
  close(): Promise<void>;
}

async function startHarness(opts: { trustedProxy?: boolean } = {}): Promise<Harness> {
  const meta = await openSqliteMetaStore(":memory:");
  const installId = await meta.install.id();
  const logs: string[] = [];
  let port = 0;
  const ctx: AuthProviderContext = {
    meta,
    installId,
    publicOrigin: () => `http://127.0.0.1:${port}`,
    log: (line) => logs.push(line),
  };
  const provider = createBuiltinAuthProvider(ctx, opts);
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
  const seen: Captured[] = [];

  const send = async (path: string, init: RequestInit): Promise<Captured> => {
    const res = await fetch(base + path, { ...init, redirect: "manual" });
    const captured = { status: res.status, headers: res.headers, body: await res.text() };
    seen.push(captured);
    return captured;
  };

  return {
    meta,
    provider,
    logs,
    base,
    seen,
    get: (path, cookie) => send(path, { method: "GET", headers: cookie ? { cookie } : {} }),
    post: (path, body, opts = {}) => {
      const headers: Record<string, string> = {
        "content-type": opts.contentType ?? "application/x-www-form-urlencoded",
        origin: base,
      };
      if (opts.cookie) headers.cookie = opts.cookie;
      Object.assign(headers, opts.headers);
      return send(path, {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : new URLSearchParams(body).toString(),
      });
    },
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

/** name=value pairs from Set-Cookie headers, as a Cookie request header. */
function cookieFrom(headers: Headers, prior = ""): string {
  const jar = new Map<string, string>();
  for (const pair of prior.split(";").map((s) => s.trim()).filter(Boolean)) {
    const eq = pair.indexOf("=");
    jar.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  for (const line of headers.getSetCookie()) {
    const [pair = ""] = line.split(";");
    const eq = pair.indexOf("=");
    const value = pair.slice(eq + 1);
    if (value === "") jar.delete(pair.slice(0, eq));
    else jar.set(pair.slice(0, eq), value);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

function setupPath(logs: string[]): string {
  const line = [...logs].reverse().find((l) => l.includes("/auth/setup?token="));
  if (!line) throw new Error("no setup link");
  const u = new URL(line.trim());
  return u.pathname + u.search;
}

function expectSecurityHeaders(r: Captured, label: string): void {
  for (const [name, value] of Object.entries(PAGE_SECURITY_HEADERS)) {
    expect(r.headers.get(name), `${label}: ${name}`).toBe(value);
  }
  if (r.status < 300 || r.status >= 400) {
    expect(r.headers.get("content-type"), `${label}: content-type`).toBe("text/html; charset=utf-8");
  }
}

// ---------------------------------------------------------------------------

describe("escapeHtml", () => {
  it.each([
    ["plain text", "plain text"],
    ["&", "&amp;"],
    ["<", "&lt;"],
    [">", "&gt;"],
    ['"', "&quot;"],
    ["'", "&#39;"],
    ["`", "&#96;"],
    ["<script>alert('x')</script>", "&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;"],
    ['"><img src=x onerror=alert(1)>', "&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"],
    ["&amp;", "&amp;amp;"],
    ["café ✓", "café ✓"],
    ["", ""],
  ])("%j → %j", (input, expected) => {
    expect(escapeHtml(input)).toBe(expected);
  });

  it("null/undefined → empty, numbers stringify", () => {
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(42)).toBe("42");
  });
});

describe("tokensEqual", () => {
  it("is false for missing, empty or different-length values", () => {
    expect(tokensEqual("abc", "abc")).toBe(true);
    expect(tokensEqual("abc", "abd")).toBe(false);
    expect(tokensEqual("abc", "abcd")).toBe(false);
    expect(tokensEqual("", "")).toBe(false);
    expect(tokensEqual(null, "abc")).toBe(false);
    expect(tokensEqual("abc", undefined)).toBe(false);
  });
});

describe("renderers", () => {
  it("escape every interpolated value and never render a password value", () => {
    const evil = `"><script>alert(1)</script>`;
    const pages = [
      renderSetupForm({ token: evil, csrf: evil, email: evil, displayName: evil, error: evil }),
      renderLoginForm({ csrf: evil, returnTo: evil, email: evil, error: evil }),
      renderInviteForm({ token: evil, csrf: evil, role: "editor", boundEmail: evil, displayName: evil, error: evil }),
      renderInviteForm({ token: evil, csrf: evil, role: "commenter", boundEmail: null, email: evil, displayName: evil }),
    ];
    for (const html of pages) {
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;");
      expect(html).not.toMatch(/type="password"[^>]*value=/);
      expect(html).not.toMatch(/<script/i);
    }
  });

  it("inputs carry autocomplete hints", () => {
    const setup = renderSetupForm({ token: "t", csrf: "c" });
    expect(setup).toContain('autocomplete="email"');
    expect(setup).toContain('autocomplete="name"');
    expect(setup).toContain('autocomplete="new-password"');
    expect(renderLoginForm({ csrf: "c", returnTo: "/" })).toContain('autocomplete="current-password"');
  });
});

describe("ownsRoute", () => {
  it("is true for exactly the seven builtin routes", async () => {
    const h = await startHarness();
    try {
      for (const r of BUILTIN_ROUTES) {
        const [method = "", path = ""] = r.split(" ");
        expect(h.provider.ownsRoute(method, path), r).toBe(true);
      }
      expect(BUILTIN_ROUTES).toHaveLength(7);
      for (const [method, path] of [
        ["GET", "/auth/logout"],
        ["GET", "/auth/callback"],
        ["POST", "/auth/me"],
        ["PUT", "/auth/login"],
        ["GET", "/auth/login/"],
        ["GET", "/v1/auth/me"],
        ["DELETE", "/auth/setup"],
      ] as const) {
        expect(h.provider.ownsRoute(method, path), `${method} ${path}`).toBe(false);
      }
    } finally {
      await h.close();
    }
  });
});

describe("readForm", () => {
  let server: http.Server;
  let base: string;
  let limit: number | undefined;

  beforeEach(async () => {
    limit = undefined;
    server = http.createServer((req, res) => {
      void readForm(req, limit).then((r) => {
        res.writeHead(r.ok ? 200 : r.status, { "content-type": "application/json" });
        res.end(JSON.stringify(r.ok ? r.fields : { status: r.status }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (body: string, contentType: string | null) =>
    fetch(base, { method: "POST", body, headers: contentType === null ? {} : { "content-type": contentType } });

  it("parses urlencoded bodies; repeated fields keep the first value; charset/case tolerated", async () => {
    const r = await post("a=1&b=two+words&a=2&c=%3Cx%3E", "application/x-www-form-urlencoded");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ a: "1", b: "two words", c: "<x>" });
    const r2 = await post("a=1", "Application/X-WWW-Form-Urlencoded; charset=UTF-8");
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ a: "1" });
  });

  it.each([
    ["text/plain", "a=1"],
    ["application/json", '{"a":1}'],
    ["multipart/form-data; boundary=x", "--x--"],
    ["application/x-www-form-urlencodedx", "a=1"],
  ])("415 for content-type %s", async (type, body) => {
    const r = await post(body, type);
    expect(r.status).toBe(415);
  });

  it("415 with no content-type", async () => {
    const r = await fetch(base, { method: "POST", body: new Uint8Array([97, 61, 49]) });
    expect(r.status).toBe(415);
  });

  it("413 over the default 16 KiB (declared length)", async () => {
    const r = await post(`a=${"x".repeat(16 * 1024)}`, "application/x-www-form-urlencoded");
    expect(r.status).toBe(413);
    const ok = await post(`a=${"x".repeat(16 * 1024 - 2)}`, "application/x-www-form-urlencoded");
    expect(ok.status).toBe(200);
  });

  it("413 over a custom limit", async () => {
    limit = 10;
    expect((await post("a=123456789", "application/x-www-form-urlencoded")).status).toBe(413);
    expect((await post("a=1234567", "application/x-www-form-urlencoded")).status).toBe(200);
  });

  it("413 for a chunked body (no Content-Length) that grows past the limit", async () => {
    const url = new URL(base);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: url.hostname, port: url.port, method: "POST", path: "/", headers: { "content-type": "application/x-www-form-urlencoded", "transfer-encoding": "chunked" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.write("a=");
      for (let i = 0; i < 20; i++) req.write("x".repeat(1024));
      req.end();
    });
    expect(status).toBe(413);
  });
});

describe("pages over HTTP", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it("every page and redirect carries the security headers", async () => {
    const results: Array<[string, Captured]> = [];
    results.push(["GET /auth/login before setup", await h.get("/auth/login")]);
    results.push(["GET /auth/setup no token", await h.get("/auth/setup")]);
    await h.provider.start();
    const setupForm = await h.get(setupPath(h.logs));
    results.push(["GET /auth/setup form", setupForm]);
    let cookie = cookieFrom(setupForm.headers);
    results.push(["POST /auth/setup csrf mismatch", await h.post("/auth/setup", { csrf: mintSessionToken() }, { cookie })]);
    results.push(["POST /auth/setup 415", await h.post("/auth/setup", "a=1", { cookie, contentType: "text/plain" })]);
    results.push(["POST /auth/setup 413", await h.post("/auth/setup", `a=${"x".repeat(20_000)}`, { cookie })]);
    const fields = {
      csrf: hiddenField(setupForm.body, "csrf"),
      token: hiddenField(setupForm.body, "token"),
      email: OWNER_EMAIL,
      displayName: "Owner",
      password: OWNER_PW,
      confirm: OWNER_PW,
    };
    results.push(["POST /auth/setup weak", await h.post("/auth/setup", { ...fields, password: "short", confirm: "short" }, { cookie })]);
    const claimed = await h.post("/auth/setup", fields, { cookie });
    results.push(["POST /auth/setup ok", claimed]);
    expect(claimed.status).toBe(303);
    const ownerCookie = cookieFrom(claimed.headers, cookie);
    results.push(["GET /auth/setup after", await h.get("/auth/setup")]);
    results.push(["GET /auth/login signed in", await h.get("/auth/login", ownerCookie)]);

    const loginForm = await h.get("/auth/login");
    results.push(["GET /auth/login form", loginForm]);
    cookie = cookieFrom(loginForm.headers);
    results.push([
      "POST /auth/login 401",
      await h.post("/auth/login", { csrf: hiddenField(loginForm.body, "csrf"), email: OWNER_EMAIL, password: "wrong wrong wrong" }, { cookie }),
    ]);
    results.push(["POST /auth/logout no session", await h.post("/auth/logout", { csrf: "x" })]);
    results.push(["POST /auth/logout bad csrf", await h.post("/auth/logout", { csrf: mintSessionToken() }, { cookie: ownerCookie })]);
    results.push(["GET /auth/invite 410", await h.get(`/auth/invite?token=${mintSessionToken()}`)]);

    const owner = await h.meta.members.getByEmail(OWNER_EMAIL);
    const raw = mintSessionToken();
    await h.meta.invites.create({ tokenHash: hashSessionToken(raw), email: null, role: "editor", createdBy: owner!.id, expiresAt: Date.now() + 60_000 });
    const inviteForm = await h.get(`/auth/invite?token=${raw}`);
    results.push(["GET /auth/invite form", inviteForm]);
    results.push(["POST /auth/invite csrf", await h.post("/auth/invite", { csrf: "nope", token: raw })]);
    results.push(["POST /auth/logout ok", await h.post("/auth/logout", { csrf: hiddenFieldFromCookie(ownerCookie) }, { cookie: ownerCookie })]);

    const statuses = new Set(results.map(([, r]) => r.status));
    for (const s of [200, 302, 303, 400, 401, 403, 410, 413, 415]) expect(statuses.has(s), `status ${s} covered`).toBe(true);
    for (const [label, r] of results) expectSecurityHeaders(r, label);
  });

  it("a signed-in member opening an invite link cross-site keeps the session csrf, so sign-out still works", async () => {
    await h.provider.start();
    const form = await h.get(setupPath(h.logs));
    const cookie = cookieFrom(form.headers);
    const claimed = await h.post(
      "/auth/setup",
      {
        csrf: hiddenField(form.body, "csrf"),
        token: hiddenField(form.body, "token"),
        email: OWNER_EMAIL,
        displayName: "Owner",
        password: OWNER_PW,
        confirm: OWNER_PW,
      },
      { cookie },
    );
    expect(claimed.status).toBe(303);
    const ownerCookie = cookieFrom(claimed.headers, cookie);
    const sessionCsrf = hiddenFieldFromCookie(ownerCookie);
    expect(sessionCsrf).not.toBe("");

    const owner = await h.meta.members.getByEmail(OWNER_EMAIL);
    const raw = mintSessionToken();
    await h.meta.invites.create({ tokenHash: hashSessionToken(raw), email: null, role: "editor", createdBy: owner!.id, expiresAt: Date.now() + 60_000 });

    // Cross-site navigation: the SameSite=Lax session cookie is sent, the Strict csrf cookie is not.
    const sessionOnly = ownerCookie
      .split(";")
      .map((s) => s.trim())
      .filter((p) => /^(?:__Host-)?dm_session=/.test(p))
      .join("; ");
    expect(sessionOnly).not.toBe("");
    const invite = await h.get(`/auth/invite?token=${raw}`, sessionOnly);
    expect(invite.status).toBe(200);
    expect(hiddenField(invite.body, "csrf")).toBe(sessionCsrf);
    const jar = cookieFrom(invite.headers, ownerCookie);
    expect(hiddenFieldFromCookie(jar)).toBe(sessionCsrf);

    // Same-site with both cookies: nothing re-emitted.
    const again = await h.get(`/auth/invite?token=${raw}`, ownerCookie);
    expect(hiddenField(again.body, "csrf")).toBe(sessionCsrf);
    expect(again.headers.getSetCookie()).toEqual([]);

    const out = await h.post("/auth/logout", { csrf: hiddenFieldFromCookie(jar) }, { cookie: jar });
    expect(out.status).toBe(303);
    const rawSession = sessionOnly.slice(sessionOnly.indexOf("=") + 1);
    const session = await h.meta.sessions.getByTokenHash(hashSessionToken(rawSession));
    expect(session?.revokedAt).not.toBeNull();
  });

  it("a display name containing <script> renders escaped when the form is re-rendered", async () => {
    await h.provider.start();
    const form = await h.get(setupPath(h.logs));
    const cookie = cookieFrom(form.headers);
    const name = `<script>alert("pwn")</script>`;
    const r = await h.post(
      "/auth/setup",
      {
        csrf: hiddenField(form.body, "csrf"),
        token: hiddenField(form.body, "token"),
        email: `"><script>alert(2)</script>@example.com`,
        displayName: name,
        password: "short",
        confirm: "short",
      },
      { cookie },
    );
    expect(r.status).toBe(400);
    expect(r.body).not.toMatch(/<script/i);
    expect(r.body).toContain(`value="&lt;script&gt;alert(&quot;pwn&quot;)&lt;/script&gt;"`);
    expect(r.body).toContain("&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;@example.com");
    expect(r.body).not.toContain(name);
  });

  it("no response body ever contains a submitted password", async () => {
    const pw = "Sup3r-Secret <pass> & phrase";
    const wrongPw = "Wr0ng-Secret <pass> & phrase";
    const encoded = [pw, wrongPw, encodeURIComponent(pw), encodeURIComponent(wrongPw), escapeHtml(pw), escapeHtml(wrongPw)];

    await h.provider.start();
    const form = await h.get(setupPath(h.logs));
    let cookie = cookieFrom(form.headers);
    const base = { csrf: hiddenField(form.body, "csrf"), token: hiddenField(form.body, "token"), email: OWNER_EMAIL, displayName: "Owner" };
    await h.post("/auth/setup", { ...base, password: pw, confirm: wrongPw }, { cookie }); // mismatch
    await h.post("/auth/setup", { ...base, email: "not-an-email", password: pw, confirm: pw }, { cookie }); // invalid email
    await h.post("/auth/setup", { ...base, displayName: "", password: pw, confirm: pw }, { cookie }); // invalid name
    await h.post("/auth/setup", { ...base, csrf: "bad", password: pw, confirm: pw }, { cookie }); // csrf
    const ok = await h.post("/auth/setup", { ...base, password: pw, confirm: pw }, { cookie });
    expect(ok.status).toBe(303);
    const ownerCookie = cookieFrom(ok.headers, cookie);

    const login = await h.get("/auth/login?return_to=%2Fdocs");
    cookie = cookieFrom(login.headers);
    const csrf = hiddenField(login.body, "csrf");
    expect((await h.post("/auth/login", { csrf, email: OWNER_EMAIL, password: wrongPw, return_to: "/docs" }, { cookie })).status).toBe(401);
    expect((await h.post("/auth/login", { csrf, email: "nobody@example.com", password: pw }, { cookie })).status).toBe(401);
    expect((await h.post("/auth/login", { csrf, email: OWNER_EMAIL, password: pw, return_to: "/docs" }, { cookie })).status).toBe(303);

    const owner = await h.meta.members.getByEmail(OWNER_EMAIL);
    const raw = mintSessionToken();
    await h.meta.invites.create({ tokenHash: hashSessionToken(raw), email: "bound@example.com", role: "commenter", createdBy: owner!.id, expiresAt: Date.now() + 60_000 });
    const invite = await h.get(`/auth/invite?token=${raw}`);
    cookie = cookieFrom(invite.headers);
    const inv = { csrf: hiddenField(invite.body, "csrf"), token: raw, displayName: "Bound" };
    expect((await h.post("/auth/invite", { ...inv, email: "other@example.com", password: pw, confirm: pw }, { cookie })).status).toBe(400);
    expect((await h.post("/auth/invite", { ...inv, email: "bound@example.com", password: pw, confirm: wrongPw }, { cookie })).status).toBe(400);
    expect((await h.post("/auth/invite", { ...inv, email: "bound@example.com", password: pw, confirm: pw }, { cookie })).status).toBe(303);
    await h.post("/auth/logout", { csrf: hiddenFieldFromCookie(ownerCookie) }, { cookie: ownerCookie });

    expect(h.seen.length).toBeGreaterThan(10);
    for (const r of h.seen) {
      for (const needle of encoded) expect(r.body).not.toContain(needle);
      for (const value of r.headers.values()) for (const needle of encoded) expect(value).not.toContain(needle);
    }
    for (const line of h.logs) for (const needle of encoded) expect(line).not.toContain(needle);
  });
});

// The documented compose/Caddy topology: every request reaches DraftMesh from the proxy (here the
// loopback peer), and the proxy names the client in X-Forwarded-For.
describe("POST /auth/login behind a proxy: the failed-login limiter key", () => {
  const ATTACKER = "203.0.113.7";
  const VICTIM = "198.51.100.20";

  async function claimOwner(h: Harness): Promise<void> {
    await h.provider.start();
    const setupForm = await h.get(setupPath(h.logs));
    const cookie = cookieFrom(setupForm.headers);
    const claimed = await h.post(
      "/auth/setup",
      {
        csrf: hiddenField(setupForm.body, "csrf"),
        token: hiddenField(setupForm.body, "token"),
        email: OWNER_EMAIL,
        displayName: "Owner",
        password: OWNER_PW,
        confirm: OWNER_PW,
      },
      { cookie },
    );
    expect(claimed.status).toBe(303);
  }

  async function login(h: Harness, password: string, from: string): Promise<Captured> {
    const form = await h.get("/auth/login");
    return h.post(
      "/auth/login",
      { csrf: hiddenField(form.body, "csrf"), email: OWNER_EMAIL, password },
      { cookie: cookieFrom(form.headers), headers: { "x-forwarded-for": from } },
    );
  }

  it("with trustedProxy, an attacker's failures for an email do not lock out the member from another client", async () => {
    const h = await startHarness({ trustedProxy: true });
    try {
      await claimOwner(h);
      for (let i = 0; i < 10; i++) expect((await login(h, "wrong wrong wrong", ATTACKER)).status).toBe(401);
      // The attacker's own key is now limited...
      expect((await login(h, "wrong wrong wrong", ATTACKER)).status).toBe(429);
      // ...but the real owner, arriving through the same proxy from their own address, signs in.
      expect((await login(h, OWNER_PW, VICTIM)).status).toBe(303);
    } finally {
      await h.close();
    }
  });

  it("without trustedProxy the forwarded header is ignored: the proxy's key is shared", async () => {
    const h = await startHarness();
    try {
      await claimOwner(h);
      for (let i = 0; i < 10; i++) expect((await login(h, "wrong wrong wrong", ATTACKER)).status).toBe(401);
      expect((await login(h, OWNER_PW, VICTIM)).status).toBe(429);
    } finally {
      await h.close();
    }
  });
});

/** The csrf cookie value from a Cookie header (either name). */
function hiddenFieldFromCookie(cookie: string): string {
  const m = /(?:^|;\s*)(?:__Host-)?dm_csrf=([^;]+)/.exec(cookie);
  return m?.[1] ?? "";
}
