// Phase 6 front-door additions (p6-interfaces §10, §11): /.well-known/* (OAuth discovery or 404,
// never inner), /mcp OAuth access tokens (the ONLY place an `oauth` caller is built; a dm_ bearer
// always wins; a JWT is never tried while OAuth is off), and the browser-approval CLI routes
// /cli/authorize + /cli/token. Real SQLite MetaStore; the real external provider over the fake
// upstream for session cases, the real none provider for none cases; fake cliAuthorize / mcpOAuth.
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { MemberRecord, MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import type { AuthProvider, AuthProviderContext } from "@draftmesh/server/auth/provider";
import { createNoneAuthProvider } from "@draftmesh/server/auth/providers/none";
import { createBuiltinAuthProvider } from "@draftmesh/server/auth/providers/builtin";
import { createExternalAuthProvider } from "@draftmesh/server/auth/providers/external";
import { issueMemberSession } from "@draftmesh/server/auth/providers/external-membership";
import { cookiePolicyFor } from "@draftmesh/server/auth/oss-cookies";
import type { OssCaller } from "@draftmesh/server/oss/identity";
import { createFakeAuthUpstream } from "../../../../test/helpers/fake-auth-upstream.js";
import { createOssFront } from "../../src/oss/front-listener.js";
import { createInstanceAdmin } from "../../src/oss/instance-admin.js";
import type { McpOAuthVerdict, OssCliAuthorize, OssMcpOAuth } from "../../src/oss/types.js";

const INTERNAL = "internal-token-0123456789abcdef0123456789abcd";
const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJl";
const ENABLED_CHALLENGE = 'Bearer realm="draftmesh", resource_metadata="http://x/.well-known/oauth-protected-resource/mcp"';
const BARE = 'Bearer realm="draftmesh"';

type Kind = "external" | "none" | "builtin";

interface FakeOAuth extends OssMcpOAuth {
  verifyCalls: string[];
  challengeCalls: Array<string | undefined>;
  served: string[];
  verdict: McpOAuthVerdict | null;
  serve: boolean;
}

interface Harness {
  port: number;
  origin: string;
  meta: MetaStore;
  member: MemberRecord;
  inner: Array<{ url: string; headers: http.IncomingHttpHeaders }>;
  mcp: Array<{ caller: OssCaller }>;
  cli: Array<{ method: string; path: string; member: MemberRecord | null; cookie: unknown }>;
  oauth: FakeOAuth;
  localOwner: (() => Promise<MemberRecord>) | null;
  close(): Promise<void>;
}

function fakeOAuth(): FakeOAuth {
  const f: FakeOAuth = {
    verifyCalls: [],
    challengeCalls: [],
    served: [],
    verdict: null,
    serve: true,
    authorizationServer: async () => null,
    async serveWellKnown(req, res, pathname) {
      f.served.push(pathname);
      if (!f.serve || !pathname.startsWith("/.well-known/oauth-protected-resource")) return false;
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ fake: pathname }));
      return true;
    },
    async challenge(error) {
      f.challengeCalls.push(error);
      return error === "invalid_token"
        ? 'Bearer realm="draftmesh", error="invalid_token", resource_metadata="http://x/.well-known/oauth-protected-resource/mcp"'
        : ENABLED_CHALLENGE;
    },
    async verify(raw) {
      f.verifyCalls.push(raw);
      return f.verdict ?? { ok: false, status: 401, reason: "invalid_token" };
    },
  };
  return f;
}

const fakeCli = (h: { cli: Harness["cli"] }): OssCliAuthorize => ({
  ownsRoute: (method, pathname) =>
    (pathname === "/cli/authorize" && (method === "GET" || method === "POST")) || (pathname === "/cli/token" && method === "POST"),
  async handle(req, res, ctx) {
    h.cli.push({
      method: req.method ?? "",
      path: new URL(req.url ?? "/", "http://x").pathname,
      member: ctx.member,
      cookie: req.headers.cookie,
    });
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ cli: true }));
  },
});

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close();
});

async function boot(kind: Kind, opts: { oauth?: boolean; cli?: boolean } = {}): Promise<Harness> {
  const meta = await openSqliteMetaStore(":memory:");
  const installId = await meta.install.id();
  let port = 0;
  const publicOrigin = (): string => `http://127.0.0.1:${port}`;
  const ctx: AuthProviderContext = { meta, publicOrigin, installId, log: () => {} };
  let provider: AuthProvider;
  let localOwner: (() => Promise<MemberRecord>) | null = null;
  if (kind === "none") {
    const none = createNoneAuthProvider(ctx, { ownerDisplayName: "Local Owner" });
    await none.start();
    provider = none;
    localOwner = () => none.owner();
  } else if (kind === "builtin") {
    provider = createBuiltinAuthProvider(ctx);
  } else {
    provider = createExternalAuthProvider(ctx, createFakeAuthUpstream(), { requireVerifiedEmail: true });
  }
  const member = await meta.members.create({
    email: "ada@example.com", displayName: "Ada", role: "owner", externalSubject: "oidc:https://idp.test#user-1",
  });
  const h = {
    meta, member, inner: [], mcp: [], cli: [], oauth: fakeOAuth(), localOwner,
  } as unknown as Harness;
  const front = createOssFront({
    inner: (req, res) => {
      h.inner.push({ url: req.url ?? "", headers: { ...req.headers } });
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ inner: true }));
    },
    internalToken: INTERNAL,
    provider,
    ...(localOwner !== null ? { localOwner } : {}),
    meta,
    installId,
    publicOrigin,
    mcp: async (req, res, caller) => {
      h.mcp.push({ caller });
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ mcp: true }));
    },
    instanceRoutes: async () => false,
    ...(opts.cli !== false ? { cliAuthorize: fakeCli(h) } : {}),
    mcpOAuth: opts.oauth === true ? h.oauth : null,
  });
  const server = http.createServer(front.listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  h.port = port;
  h.origin = publicOrigin();
  h.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await provider.close();
    await meta.close();
  };
  harnesses.push(h);
  return h;
}

interface Res { status: number; headers: http.IncomingHttpHeaders; body: string; json: any }

function send(h: Harness, path: string, opts: { method?: string; host?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: h.port,
        method: opts.method ?? "GET",
        path,
        headers: { host: opts.host ?? `127.0.0.1:${h.port}`, accept: "application/json", ...opts.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try { json = JSON.parse(body); } catch { /* not JSON */ }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function sessionCookie(h: Harness): Promise<string> {
  const issued = await issueMemberSession(h.meta, cookiePolicyFor(h.origin), h.member, null, Date.now());
  return issued.setCookie[0]!.split(";")[0]!;
}

const WELL_KNOWN = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration",
  "/.well-known/x",
  "/.well-known",
];

describe("/.well-known/* routing", () => {
  it.each(["external", "none"] as const)("mcpOAuth null (%s): every path → 404 JSON no-store; inner never called", async (kind) => {
    const h = await boot(kind);
    for (const p of WELL_KNOWN) {
      for (const method of ["GET", "HEAD"]) {
        const r = await send(h, p, { method, headers: { accept: "text/html" } });
        expect(r.status, `${method} ${p}`).toBe(404);
        expect(r.headers["cache-control"]).toBe("no-store");
        expect(r.headers["content-type"]).toBe("application/json");
        if (method === "GET") expect(r.json.code).toBe("not_found");
      }
    }
    expect(h.inner).toEqual([]);
  });

  it("enabled: what serveWellKnown writes; a false answer → 404; inner never called", async () => {
    const h = await boot("external", { oauth: true });
    const prm = await send(h, "/.well-known/oauth-protected-resource/mcp");
    expect(prm.status).toBe(200);
    expect(prm.json).toEqual({ fake: "/.well-known/oauth-protected-resource/mcp" });
    const other = await send(h, "/.well-known/openid-configuration");
    expect(other.status).toBe(404);
    expect(other.json.code).toBe("not_found");
    expect(other.headers["cache-control"]).toBe("no-store");
    h.oauth.serve = false;
    expect((await send(h, "/.well-known/oauth-protected-resource")).status).toBe(404);
    expect(h.oauth.served).toEqual([
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/openid-configuration",
      "/.well-known/oauth-protected-resource",
    ]);
    expect(h.inner).toEqual([]);
  });

  it("any other method → 405 Allow GET, HEAD (never reaches serveWellKnown)", async () => {
    const h = await boot("external", { oauth: true });
    for (const method of ["POST", "PUT", "DELETE"]) {
      const r = await send(h, "/.well-known/oauth-protected-resource", { method, body: "{}" });
      expect(r.status).toBe(405);
      expect(r.headers.allow).toBe("GET, HEAD");
    }
    expect(h.oauth.served).toEqual([]);
    expect(h.inner).toEqual([]);
  });

  it("the Host allowlist runs first: a foreign Host → 421 on every new path", async () => {
    const h = await boot("external", { oauth: true });
    for (const p of ["/.well-known/oauth-protected-resource", "/mcp", "/cli/authorize", "/cli/token"]) {
      const r = await send(h, p, { host: "evil.example", headers: { authorization: `Bearer ${JWT}` } });
      expect(r.status, p).toBe(421);
    }
    expect(h.oauth.served).toEqual([]);
    expect(h.oauth.verifyCalls).toEqual([]);
    expect(h.cli).toEqual([]);
  });
});

describe("/scim/* routing", () => {
  it("without directory sync: 404 JSON on every path, never inner or a sign-in page", async () => {
    const h = await boot("external");
    for (const p of ["/scim", "/scim/v2/Users"]) {
      const r = await send(h, p, { headers: { accept: "text/html" } });
      expect(r.status, p).toBe(404);
      expect(r.json.code).toBe("not_found");
    }
    expect((await send(h, "/scim/v2/Users", { host: "evil.example" })).status).toBe(421);
    expect(h.inner).toEqual([]);
  });
});

describe("/mcp challenges and OAuth access tokens", () => {
  it("no bearer, OAuth off → exactly the bare challenge", async () => {
    const h = await boot("external");
    const r = await send(h, "/mcp", { method: "POST", body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toBe(BARE);
  });

  it("no bearer (or a non-JWT bearer), OAuth on → the module's challenge; verify is not called", async () => {
    const h = await boot("external", { oauth: true });
    const none = await send(h, "/mcp", { method: "POST", body: "{}" });
    expect(none.status).toBe(401);
    expect(none.headers["www-authenticate"]).toBe(ENABLED_CHALLENGE);
    const opaque = await send(h, "/mcp", { method: "POST", body: "{}", headers: { authorization: "Bearer not-a-jwt" } });
    expect(opaque.status).toBe(401);
    expect(opaque.headers["www-authenticate"]).toBe(ENABLED_CHALLENGE);
    expect(h.oauth.verifyCalls).toEqual([]);
    expect(h.oauth.challengeCalls).toEqual([undefined, undefined]);
  });

  it("a JWT that verifies → opts.mcp with the oauth caller; the cookie is dropped first", async () => {
    const h = await boot("external", { oauth: true });
    const caller = { kind: "member", via: "oauth", member: h.member, grant: { issuer: "https://idp.test", clientId: "c", expiresAt: Date.now() + 60_000 } } as const;
    h.oauth.verdict = { ok: true, caller };
    const r = await send(h, "/mcp", {
      method: "POST", body: "{}", headers: { authorization: `Bearer ${JWT}`, cookie: await sessionCookie(h) },
    });
    expect(r.status).toBe(200);
    expect(h.oauth.verifyCalls).toEqual([JWT]);
    expect(h.mcp.map((m) => m.caller)).toEqual([caller]);
  });

  it("a verified JWT with a method /mcp does not serve → 405", async () => {
    const h = await boot("external", { oauth: true });
    h.oauth.verdict = { ok: true, caller: { kind: "member", via: "oauth", member: h.member, grant: { issuer: "i", clientId: null, expiresAt: Date.now() + 60_000 } } };
    const r = await send(h, "/mcp", { method: "PUT", body: "{}", headers: { authorization: `Bearer ${JWT}` } });
    expect(r.status).toBe(405);
    expect(h.mcp).toEqual([]);
  });

  it("a JWT refused 401 → challenge(\"invalid_token\"); refused 403 → forbidden with reason", async () => {
    const h = await boot("external", { oauth: true });
    const bad = await send(h, "/mcp", { method: "POST", body: "{}", headers: { authorization: `Bearer ${JWT}` } });
    expect(bad.status).toBe(401);
    expect(bad.headers["www-authenticate"]).toContain('error="invalid_token"');
    expect(h.oauth.challengeCalls).toEqual(["invalid_token"]);

    h.oauth.verdict = { ok: false, status: 403, reason: "not_a_member" };
    const stranger = await send(h, "/mcp", { method: "POST", body: "{}", headers: { authorization: `Bearer ${JWT}` } });
    expect(stranger.status).toBe(403);
    expect(stranger.json.code).toBe("forbidden");
    expect(stranger.json.reason).toBe("not_a_member");
    expect(h.mcp).toEqual([]);
  });

  it("OAuth off + a JWT → the bare 401; nothing verifies it", async () => {
    const h = await boot("external");
    const r = await send(h, "/mcp", { method: "POST", body: "{}", headers: { authorization: `Bearer ${JWT}` } });
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toBe(BARE);
    expect(h.oauth.verifyCalls).toEqual([]);
    expect(h.mcp).toEqual([]);
  });

  it("a dm_pat_ bearer wins over OAuth: the PAT caller, verify never called", async () => {
    const h = await boot("external", { oauth: true });
    const admin = createInstanceAdmin({ meta: h.meta, publicOrigin: () => h.origin, providerKind: "oidc" });
    const pat = await admin.mintPat({ member: h.member, name: "laptop" });
    const r = await send(h, "/mcp", { method: "POST", body: "{}", headers: { authorization: `Bearer ${pat.rawToken}` } });
    expect(r.status).toBe(200);
    expect(h.mcp).toHaveLength(1);
    expect(h.mcp[0]!.caller).toMatchObject({ kind: "member", via: "pat" });
    expect(h.oauth.verifyCalls).toEqual([]);
    // A bad dm_ bearer is a 401 with the enabled challenge, still never a JWT attempt.
    const bad = await send(h, "/mcp", { method: "POST", body: "{}", headers: { authorization: "Bearer dm_pat_nope" } });
    expect(bad.status).toBe(401);
    expect(bad.headers["www-authenticate"]).toBe(ENABLED_CHALLENGE);
    expect(h.oauth.verifyCalls).toEqual([]);
  });

  it("a JWT bearer off /mcp builds no oauth caller: /v1 under a session provider → 401, inner untouched", async () => {
    const h = await boot("external", { oauth: true });
    h.oauth.verdict = { ok: true, caller: { kind: "member", via: "oauth", member: h.member, grant: { issuer: "i", clientId: null, expiresAt: Date.now() + 60_000 } } };
    const signedOut = await send(h, "/v1/info", { headers: { authorization: `Bearer ${JWT}` } });
    expect(signedOut.status).toBe(401);
    const signedIn = await send(h, "/v1/info", { headers: { authorization: `Bearer ${JWT}`, cookie: await sessionCookie(h) } });
    expect(signedIn.status).toBe(401);
    expect(h.inner).toEqual([]);
    expect(h.oauth.verifyCalls).toEqual([]);
  });

  it("a JWT bearer on /v1 under none reaches inner unstamped (inner answers 401 itself)", async () => {
    const h = await boot("none", { oauth: true });
    await send(h, "/v1/info", { headers: { authorization: `Bearer ${JWT}` } });
    expect(h.inner).toHaveLength(1);
    expect(h.inner[0]!.headers["x-dm-api-token"]).toBeUndefined();
    expect(h.inner[0]!.headers["x-dm-principal-id"]).toBeUndefined();
    expect(h.oauth.verifyCalls).toEqual([]);
  });
});

describe("/cli/authorize and /cli/token", () => {
  const QUERY = "?redirect_uri=http%3A%2F%2F127.0.0.1%3A5555%2Fcallback&state=abcdefghijklmnop";

  it("session provider, GET signed out → 302 to sign-in that returns to /cli/authorize?…", async () => {
    const h = await boot("external");
    const r = await send(h, `/cli/authorize${QUERY}`, { headers: { accept: "text/html" } });
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe(`/auth/login?return_to=${encodeURIComponent(`/cli/authorize${QUERY}`)}`);
    expect(h.cli).toEqual([]);
  });

  it("session provider, GET signed in → handle with the session's member", async () => {
    const h = await boot("external");
    const r = await send(h, `/cli/authorize${QUERY}`, { headers: { cookie: await sessionCookie(h) } });
    expect(r.status).toBe(200);
    expect(h.cli).toHaveLength(1);
    expect(h.cli[0]!.member?.id).toBe(h.member.id);
  });

  it("POST without (or with a foreign) Origin → 403 before handle; with the exact Origin → handle", async () => {
    const h = await boot("external");
    const cookie = await sessionCookie(h);
    const body = "request=x&decision=approve";
    const ct = "application/x-www-form-urlencoded";
    expect((await send(h, "/cli/authorize", { method: "POST", body, headers: { cookie, "content-type": ct } })).status).toBe(403);
    expect((await send(h, "/cli/authorize", { method: "POST", body, headers: { cookie, "content-type": ct, origin: "http://evil.example" } })).status).toBe(403);
    expect(h.cli).toEqual([]);
    const ok = await send(h, "/cli/authorize", { method: "POST", body, headers: { cookie, "content-type": ct, origin: h.origin } });
    expect(ok.status).toBe(200);
    expect(h.cli.map((c) => [c.method, c.member?.id])).toEqual([["POST", h.member.id]]);
  });

  it("session provider, POST signed out with Origin → handle with member null (never a redirect)", async () => {
    const h = await boot("external");
    const r = await send(h, "/cli/authorize", { method: "POST", body: "", headers: { origin: h.origin } });
    expect(r.status).toBe(200);
    expect(h.cli.map((c) => c.member)).toEqual([null]);
  });

  it("provider none: GET → handle with the local owner", async () => {
    const h = await boot("none");
    const r = await send(h, `/cli/authorize${QUERY}`, { headers: { accept: "text/html" } });
    expect(r.status).toBe(200);
    const owner = await h.localOwner!();
    expect(h.cli).toHaveLength(1);
    expect(h.cli[0]!.member?.id).toBe(owner.id);
  });

  it.each(["external", "none"] as const)("POST /cli/token (%s): member null and no cookie header reaches handle", async (kind) => {
    const h = await boot(kind);
    const r = await send(h, "/cli/token", {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json", cookie: await sessionCookie(h) },
    });
    expect(r.status).toBe(200);
    expect(h.cli).toEqual([{ method: "POST", path: "/cli/token", member: null, cookie: undefined }]);
  });

  it("an unowned method → 404 JSON (GET /cli/token, DELETE /cli/authorize); inner untouched", async () => {
    const h = await boot("external");
    for (const [method, p] of [["GET", "/cli/token"], ["DELETE", "/cli/authorize"]] as const) {
      const r = await send(h, p, { method, headers: { origin: h.origin } });
      expect(r.status).toBe(404);
      expect(r.json.code).toBe("not_found");
    }
    expect(h.cli).toEqual([]);
    expect(h.inner).toEqual([]);
  });

  it("no cliAuthorize: /cli/authorize falls through to inner (Phase 2 parity)", async () => {
    const h = await boot("external", { cli: false });
    const r = await send(h, `/cli/authorize${QUERY}`);
    expect(r.status).toBe(200);
    expect(h.inner.map((i) => i.url)).toEqual([`/cli/authorize${QUERY}`]);
  });
});

describe("Phase 2 regression: session-provider /v1 rules", () => {
  it.each(["builtin", "external"] as const)("%s: session + internal bearer → inner stamped; session alone → 401; signed-out HTML → 302", async (kind) => {
    const h = await boot(kind);
    const cookie = await sessionCookie(h);
    const ok = await send(h, "/v1/info", { headers: { cookie, authorization: `Bearer ${INTERNAL}` } });
    expect(ok.status).toBe(200);
    expect(h.inner).toHaveLength(1);
    expect(h.inner[0]!.headers["x-dm-principal-id"]).toBe(h.member.id);
    expect(h.inner[0]!.headers["x-dm-api-token"]).toBeUndefined();

    expect((await send(h, "/v1/info", { headers: { cookie } })).status).toBe(401);
    const nav = await send(h, "/v1/info", { headers: { accept: "text/html" } });
    expect(nav.status).toBe(302);
    expect(String(nav.headers.location)).toContain("/auth/login");
    expect(h.inner).toHaveLength(1);
  });
});
