// The OSS front listener (p2-interfaces §9): header strip, Host allowlist, Origin rule, the three
// authentication branches (none / builtin session / dm_ tokens), /mcp, /auth/*, /v1/auth/me,
// /v1/instance/* and the WebSocket upgrade gate.
//
// Fakes throughout: an inner listener that echoes what it received, a builtin-shaped AuthProvider
// keyed on one cookie value, a none-shaped provider, a recording mcp handler and instance-routes
// handler, and an in-file Map-backed MetaStore (the SQLite MetaStore is not in this checkout).
import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import type { AddressInfo } from "node:net";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  AgentRecord, MemberRecord, MetaStore, SessionRecord, TokenKind, TokenRecord,
} from "@draftmesh/platform/meta/meta-store";
import type { AuthProvider, AuthMeBody } from "@draftmesh/server/auth/provider";
import {
  TRUSTED_IDENTITY_HEADERS, newAgentId, newMemberId, type OssCaller,
} from "@draftmesh/server/oss/identity";
import { hashSessionToken, mintAgentToken, mintApiToken } from "@draftmesh/server/auth/session-token";
import { ROLE_CAPABILITY } from "@draftmesh/engine/policy/types";
import { createOssFront } from "../../src/oss/front-listener.js";
import type { OssFront } from "../../src/oss/types.js";

const INSTALL_ID = "01JINSTALL000000000000000A";
const INTERNAL = "internal-token-0123456789abcdef0123456789abcd";
const GOOD_COOKIE = "dm_session=good-session-0000000";
const NOW = 1_800_000_000_000;

// ---------------------------------------------------------------- fake MetaStore

function fakeMeta() {
  const members = new Map<string, MemberRecord>();
  const agents = new Map<string, AgentRecord>();
  const tokens = new Map<string, TokenRecord>();
  const meta = {
    kind: "sqlite",
    durable: false,
    members: { get: async (id: string) => members.get(id) ?? null },
    agents: { get: async (id: string) => agents.get(id) ?? null },
    tokens: {
      getByHash: async (hash: string) => tokens.get(hash) ?? null,
      touch: async () => {},
    },
  } as unknown as MetaStore;
  const addMember = (patch: Partial<MemberRecord>): MemberRecord => {
    const m: MemberRecord = {
      id: newMemberId(), email: null, displayName: "Someone", role: "editor", passwordHash: null,
      externalSubject: null, createdAt: NOW, disabledAt: null, ...patch,
    };
    members.set(m.id, m);
    return m;
  };
  const addAgent = (patch: Partial<AgentRecord> = {}): AgentRecord => {
    const a: AgentRecord = {
      id: newAgentId(), name: "Scribe", role: "reviewer", worksFor: null, createdBy: "x",
      createdAt: NOW, disabledAt: null, ...patch,
    };
    agents.set(a.id, a);
    return a;
  };
  const addToken = (kind: TokenKind, owner: string, patch: Partial<TokenRecord> = {}) => {
    const raw = kind === "agent" ? mintAgentToken() : mintApiToken();
    const row: TokenRecord = {
      id: ulid(), kind, tokenHash: hashSessionToken(raw), prefix: raw.slice(0, 12), name: "cli",
      memberId: kind === "pat" ? owner : null, agentId: kind === "agent" ? owner : null,
      createdBy: "x", createdAt: NOW, expiresAt: NOW + 86_400_000, lastUsedAt: null, revokedAt: null,
      ...patch,
    };
    tokens.set(row.tokenHash, row);
    return { raw, row };
  };
  return { meta, addMember, addAgent, addToken };
}

const f = fakeMeta();
const owner = f.addMember({ email: "owner@example.com", displayName: "Olive Owner", role: "owner" });
const localOwner = f.addMember({ email: null, displayName: "Local owner", role: "owner" });
const commenter = f.addMember({ email: "cam@example.com", displayName: "Cam Commenter", role: "commenter" });
const agent = f.addAgent({ name: "Scribe" });
const agentToken = f.addToken("agent", agent.id);
const patToken = f.addToken("pat", commenter.id);
const revokedAgentToken = f.addToken("agent", agent.id, { revokedAt: NOW - 1 });
const expiredAgentToken = f.addToken("agent", agent.id, { expiresAt: NOW - 1 });
const disabledAgent = f.addAgent({ name: "Retired", disabledAt: NOW - 1 });
const disabledAgentToken = f.addToken("agent", disabledAgent.id);

const session: SessionRecord = {
  id: "sess-1", tokenHash: "h", memberId: owner.id, csrf: "c", createdAt: NOW, expiresAt: NOW + 1e9,
  lastSeenAt: NOW, revokedAt: null, userAgent: null,
};

// ---------------------------------------------------------------- fake providers

interface ProviderLog { handled: string[]; meCalls: number }

function builtinProvider(log: ProviderLog): AuthProvider {
  const hasGoodCookie = (req: http.IncomingMessage) =>
    String(req.headers.cookie ?? "").split(/;\s*/).includes(GOOD_COOKIE);
  return {
    kind: "builtin",
    browserSessions: true,
    start: async () => {},
    authenticate: async (req) => (hasGoodCookie(req) ? { member: owner, session } : null),
    ownsRoute: (method, pathname) => pathname === "/auth/login" && (method === "GET" || method === "POST"),
    handleRoute: async (req, res) => {
      log.handled.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ handled: true }));
    },
    signInRedirect: async () => "/auth/login",
    me: async (req): Promise<AuthMeBody> => {
      log.meCalls++;
      return hasGoodCookie(req)
        ? { signedIn: true, user: { id: owner.id, email: owner.email ?? "", name: owner.displayName }, organizationId: INSTALL_ID, organizationName: null }
        : { signedIn: false };
    },
    close: async () => {},
  };
}

function noneProvider(log: ProviderLog): AuthProvider {
  return {
    kind: "none",
    browserSessions: false,
    start: async () => {},
    authenticate: async () => null,
    ownsRoute: () => false,
    handleRoute: async () => { throw new Error("none owns no routes"); },
    signInRedirect: async () => null,
    me: async () => { log.meCalls++; return null; },
    close: async () => {},
  };
}

// ---------------------------------------------------------------- harness

interface Seen { url: string; method: string; headers: http.IncomingHttpHeaders }

interface Harness {
  port: number;
  origin: string;
  inner: Seen[];
  mcp: Array<{ caller: OssCaller; headers: http.IncomingHttpHeaders }>;
  instance: Array<{ caller: OssCaller; url: string }>;
  nextCalls: http.IncomingHttpHeaders[];
  /** Every sessionSockets.tag call, in order. */
  tags: Array<{ sessionId: string; memberId: string }>;
  log: ProviderLog;
  mcpBehaviour: { throws: boolean };
  close(): Promise<void>;
}

async function boot(kind: "none" | "builtin"): Promise<Harness> {
  const inner: Seen[] = [];
  const mcp: Harness["mcp"] = [];
  const instance: Harness["instance"] = [];
  const nextCalls: http.IncomingHttpHeaders[] = [];
  const tags: Harness["tags"] = [];
  const log: ProviderLog = { handled: [], meCalls: 0 };
  const mcpBehaviour = { throws: false };
  let port = 0;
  const front: OssFront = createOssFront({
    inner: (req, res) => {
      inner.push({ url: req.url ?? "", method: req.method ?? "", headers: { ...req.headers } });
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ inner: true, url: req.url, headers: req.headers }));
    },
    internalToken: INTERNAL,
    provider: kind === "none" ? noneProvider(log) : builtinProvider(log),
    ...(kind === "none" ? { localOwner: async () => localOwner } : {}),
    meta: f.meta,
    installId: INSTALL_ID,
    publicOrigin: () => `http://127.0.0.1:${port}`,
    mcp: async (req, res, caller) => {
      mcp.push({ caller, headers: { ...req.headers } });
      if (mcpBehaviour.throws) throw new Error("mcp exploded");
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ mcp: true }));
    },
    instanceRoutes: async (req, res, caller) => {
      if (req.url?.startsWith("/v1/instance/nope")) return false;
      instance.push({ caller, url: req.url ?? "" });
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ instance: true }));
      return true;
    },
    sessionSockets: { tag: (_req, tag) => { tags.push(tag); } },
    now: () => NOW,
  });
  const server = http.createServer(front.listener);
  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex) => {
    socket.on("error", () => socket.destroy());
    front.upgrade(req, socket, () => {
      nextCalls.push({ ...req.headers });
      socket.end("HTTP/1.1 299 Next\r\nConnection: close\r\n\r\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    inner, mcp, instance, nextCalls, tags, log, mcpBehaviour,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

interface Res { status: number; headers: http.IncomingHttpHeaders; body: string; json: any }

function send(h: Harness, opts: {
  path: string; method?: string; host?: string; headers?: Record<string, string>; body?: string;
}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: h.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: { host: opts.host ?? `127.0.0.1:${h.port}`, connection: "close", ...opts.headers },
      },
      (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString("utf8")));
        res.on("end", () => {
          let json: unknown = null;
          try { json = JSON.parse(body); } catch { json = null; }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const SPOOFED: Record<string, string> = Object.fromEntries(TRUSTED_IDENTITY_HEADERS.map((name) => [name, "attacker"]));

function decode(value: unknown): any {
  expect(typeof value).toBe("string");
  return JSON.parse(Buffer.from(String(value), "base64url").toString("utf8"));
}

function expectNoPrincipalHeaders(headers: http.IncomingHttpHeaders): void {
  for (const name of TRUSTED_IDENTITY_HEADERS) expect(headers[name], name).toBeUndefined();
}

function expectNoSpoof(headers: http.IncomingHttpHeaders): void {
  for (const name of TRUSTED_IDENTITY_HEADERS) expect(headers[name], name).not.toBe("attacker");
}

function rawUpgrade(h: Harness, headers: Record<string, string>, host?: string): Promise<string> {
  return new Promise((resolve) => {
    const all: Record<string, string> = {
      host: host ?? `127.0.0.1:${h.port}`,
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      ...headers,
    };
    let data = "";
    const socket = net.connect(h.port, "127.0.0.1", () => {
      const lines = ["GET /v1/events HTTP/1.1", ...Object.entries(all).map(([k, v]) => `${k}: ${v}`)];
      socket.write(lines.join("\r\n") + "\r\n\r\n");
    });
    socket.on("data", (c: Buffer) => (data += c.toString("utf8")));
    socket.on("error", () => resolve(data));
    socket.on("close", () => resolve(data));
  });
}

const statusLine = (raw: string) => raw.split("\r\n")[0] ?? "";

// ---------------------------------------------------------------- provider none

describe("OSS front — provider none", () => {
  let h: Harness;
  beforeEach(async () => { h = await boot("none"); });
  afterEach(async () => { await h.close(); });

  it("internal bearer on /v1/info stamps the local owner and forwards the internal bearer", async () => {
    const r = await send(h, { path: "/v1/info", headers: { ...bearer(INTERNAL), ...SPOOFED } });
    expect(r.status).toBe(200);
    const seen = h.inner[0]!.headers;
    expect(seen["x-dm-principal-id"]).toBe(localOwner.id);
    expect(seen["x-dm-principal-org"]).toBe(INSTALL_ID);
    expect(seen["x-dm-principal-email"]).toBe("");
    expect(seen["x-dm-principal-display"]).toBe("Local owner");
    expect(seen.authorization).toBe(`Bearer ${INTERNAL}`);
    expect(seen["x-dm-api-token"]).toBeUndefined();
    expect(seen["x-dm-api-agent"]).toBeUndefined();
    expectNoSpoof(seen);
  });

  it("without a bearer, inner sees NO principal headers (even when the client sent them)", async () => {
    const r = await send(h, { path: "/v1/info", headers: SPOOFED });
    expect(r.status).toBe(200);
    expectNoPrincipalHeaders(h.inner[0]!.headers);
    expect(h.inner[0]!.headers.authorization).toBeUndefined();
  });

  it("a wrong bearer reaches inner untouched and unstamped", async () => {
    await send(h, { path: "/v1/info", headers: { ...bearer("not-the-internal-token"), ...SPOOFED } });
    expectNoPrincipalHeaders(h.inner[0]!.headers);
    expect(h.inner[0]!.headers.authorization).toBe("Bearer not-the-internal-token");
  });

  it("a bearer that is neither internal nor dm_agt_/dm_pat_ passes through untouched", async () => {
    await send(h, { path: "/v1/info", headers: bearer("dm_xyz_" + "a".repeat(43)) });
    expectNoPrincipalHeaders(h.inner[0]!.headers);
  });

  it("the internal bearer stamps nothing off /v1 (discovery and the SPA go to inner as-is)", async () => {
    await send(h, { path: "/__draftmesh/discovery", headers: { "sec-fetch-site": "same-origin", ...SPOOFED } });
    await send(h, { path: "/", headers: { ...bearer(INTERNAL), accept: "text/html" } });
    expect(h.inner).toHaveLength(2);
    for (const s of h.inner) expectNoPrincipalHeaders(s.headers);
  });

  it("GET /v1/auth/me → 404, never consulting the bearer and never reaching inner", async () => {
    const a = await send(h, { path: "/v1/auth/me" });
    const b = await send(h, { path: "/v1/auth/me", headers: bearer(INTERNAL) });
    for (const r of [a, b]) {
      expect(r.status).toBe(404);
      expect(r.json.code).toBe("not_found");
      expect(r.headers["cache-control"]).toBe("no-store");
    }
    expect(h.inner).toHaveLength(0);
    expect(h.log.meCalls).toBe(2);
  });

  it("dm_ tokens work under none too", async () => {
    await send(h, { path: "/v1/workspaces", headers: bearer(agentToken.raw) });
    expect(h.inner[0]!.headers["x-dm-principal-id"]).toBe(agent.id);
  });

  it("/v1/instance/* with the internal bearer is served with the local caller, no Origin needed", async () => {
    const r = await send(h, { path: "/v1/instance/tokens", method: "POST", headers: bearer(INTERNAL), body: "{}" });
    expect(r.status).toBe(200);
    expect(h.instance).toHaveLength(1);
    expect(h.instance[0]!.caller).toEqual({ kind: "member", via: "local", member: localOwner });
  });

  it("/v1/instance/* without the bearer goes to inner (which answers 401) unstamped", async () => {
    await send(h, { path: "/v1/instance/members" });
    expect(h.instance).toHaveLength(0);
    expectNoPrincipalHeaders(h.inner[0]!.headers);
  });

  it("Host evil.example → 421", async () => {
    const r = await send(h, { path: "/v1/info", host: "evil.example", headers: bearer(INTERNAL) });
    expect(r.status).toBe(421);
    expect(h.inner).toHaveLength(0);
  });

  it("upgrade: none calls next() with trusted headers stripped", async () => {
    const raw = await rawUpgrade(h, { ...SPOOFED, "sec-websocket-protocol": `bearer, ${INTERNAL}` });
    expect(statusLine(raw)).toBe("HTTP/1.1 299 Next");
    expect(h.nextCalls).toHaveLength(1);
    expectNoPrincipalHeaders(h.nextCalls[0]!);
    // No session under none: nothing is tagged, so nothing is ever closed on revocation.
    expect(h.tags).toEqual([]);
  });
});

// ---------------------------------------------------------------- provider builtin

describe("OSS front — provider builtin (session)", () => {
  let h: Harness;
  beforeEach(async () => { h = await boot("builtin"); });
  afterEach(async () => { await h.close(); });

  const sessionAndBearer = () => ({ cookie: GOOD_COOKIE, ...bearer(INTERNAL) });

  it("session + internal bearer on /v1/info stamps the member", async () => {
    const r = await send(h, { path: "/v1/info", headers: { ...sessionAndBearer(), ...SPOOFED } });
    expect(r.status).toBe(200);
    const seen = h.inner[0]!.headers;
    expect(seen["x-dm-principal-id"]).toBe(owner.id);
    expect(seen["x-dm-principal-email"]).toBe("owner@example.com");
    expect(seen["x-dm-principal-org"]).toBe(INSTALL_ID);
    expect(seen.authorization).toBe(`Bearer ${INTERNAL}`);
    expectNoSpoof(seen);
    expect(seen["x-dm-api-token"]).toBeUndefined();
  });

  it("a session without the internal bearer → 401", async () => {
    const r = await send(h, { path: "/v1/info", headers: { cookie: GOOD_COOKIE } });
    expect(r.status).toBe(401);
    expect(r.json.code).toBe("unauthorized");
    expect(h.inner).toHaveLength(0);
  });

  it("a session with a wrong bearer → 401", async () => {
    const r = await send(h, { path: "/v1/info", headers: { cookie: GOOD_COOKIE, ...bearer("x".repeat(INTERNAL.length)) } });
    expect(r.status).toBe(401);
  });

  it("the internal bearer without a session → 401", async () => {
    const r = await send(h, { path: "/v1/info", headers: bearer(INTERNAL) });
    expect(r.status).toBe(401);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(h.inner).toHaveLength(0);
  });

  it("a bad session cookie → 401", async () => {
    const r = await send(h, { path: "/v1/info", headers: { cookie: "dm_session=forged", ...bearer(INTERNAL) } });
    expect(r.status).toBe(401);
  });

  it("an HTML navigation without a session → 302 to the provider's sign-in", async () => {
    const root = await send(h, { path: "/", headers: { accept: "text/html" } });
    expect(root.status).toBe(302);
    expect(root.headers.location).toBe("/auth/login");
    const deep = await send(h, { path: "/w/abc/doc.md", headers: { accept: "text/html,*/*" } });
    expect(deep.status).toBe(302);
    const api = await send(h, { path: "/v1/workspaces", headers: { accept: "text/html" } });
    expect(api.status).toBe(302);
    expect(h.inner).toHaveLength(0);
  });

  it("an HTML navigation with a session goes to inner unstamped", async () => {
    await send(h, { path: "/", headers: { accept: "text/html", cookie: GOOD_COOKIE, ...SPOOFED } });
    expect(h.inner).toHaveLength(1);
    expectNoPrincipalHeaders(h.inner[0]!.headers);
  });

  it("/assets/* and /doc-frame/* go to inner without a session", async () => {
    const a = await send(h, { path: "/assets/x.js", headers: { accept: "text/html" } });
    const d = await send(h, { path: "/doc-frame/abc", headers: { accept: "text/html" } });
    const js = await send(h, { path: "/", headers: { accept: "application/json" } });
    expect([a.status, d.status, js.status]).toEqual([200, 200, 200]);
    expect(h.inner.map((s) => s.url)).toEqual(["/assets/x.js", "/doc-frame/abc", "/"]);
  });

  it("discovery: no session → 401; with a session → inner", async () => {
    const no = await send(h, { path: "/__draftmesh/discovery", headers: { "sec-fetch-site": "same-origin" } });
    expect(no.status).toBe(401);
    expect(h.inner).toHaveLength(0);
    const yes = await send(h, { path: "/__draftmesh/discovery", headers: { "sec-fetch-site": "same-origin", cookie: GOOD_COOKIE } });
    expect(yes.status).toBe(200);
    expect(h.inner).toHaveLength(1);
    // Discovery keeps the client's (absent) bearer: host.ts decides what to hand out.
    expect(h.inner[0]!.headers.authorization).toBeUndefined();
  });

  it("GET /v1/health → inner unstamped, with or without a session", async () => {
    await send(h, { path: "/v1/health" });
    await send(h, { path: "/v1/health", headers: { ...sessionAndBearer(), ...SPOOFED } });
    expect(h.inner).toHaveLength(2);
    for (const s of h.inner) expectNoPrincipalHeaders(s.headers);
  });

  it("GET /v1/auth/me → the provider's body, no-store, without the bearer", async () => {
    const r = await send(h, { path: "/v1/auth/me", headers: { cookie: GOOD_COOKIE } });
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.json).toMatchObject({ signedIn: true, organizationId: INSTALL_ID, user: { id: owner.id } });
    const out = await send(h, { path: "/v1/auth/me" });
    expect(out.json).toEqual({ signedIn: false });
    expect(h.inner).toHaveLength(0);
  });

  it("Host evil.example → 421 on /v1/info, /mcp, /auth/login and /v1/auth/me", async () => {
    for (const path of ["/v1/info", "/mcp", "/auth/login", "/v1/auth/me"]) {
      const r = await send(h, {
        path, method: path === "/mcp" ? "POST" : "GET", host: "evil.example",
        headers: { ...sessionAndBearer() },
      });
      expect(r.status, path).toBe(421);
    }
    const ported = await send(h, { path: "/v1/info", host: `evil.example:${h.port}`, headers: sessionAndBearer() });
    expect(ported.status).toBe(421);
    expect(h.inner).toHaveLength(0);
    expect(h.mcp).toHaveLength(0);
    expect(h.log.handled).toHaveLength(0);
    expect(h.log.meCalls).toBe(0);
  });

  it("other loopback Host names are accepted", async () => {
    const r1 = await send(h, { path: "/v1/info", host: `localhost:${h.port}`, headers: sessionAndBearer() });
    const r2 = await send(h, { path: "/v1/info", host: `[::1]:${h.port}`, headers: sessionAndBearer() });
    expect([r1.status, r2.status]).toEqual([200, 200]);
  });

  // ---- /auth/*

  it("POST /auth/login: other-port Origin → 403; missing Origin → 403; same origin → handled", async () => {
    const otherPort = await send(h, { path: "/auth/login", method: "POST", headers: { origin: "http://127.0.0.1:9999" }, body: "{}" });
    expect(otherPort.status).toBe(403);
    expect(otherPort.json.code).toBe("forbidden");
    const missing = await send(h, { path: "/auth/login", method: "POST", body: "{}" });
    expect(missing.status).toBe(403);
    const nullOrigin = await send(h, { path: "/auth/login", method: "POST", headers: { origin: "null" }, body: "{}" });
    expect(nullOrigin.status).toBe(403);
    expect(h.log.handled).toHaveLength(0);
    const same = await send(h, { path: "/auth/login", method: "POST", headers: { origin: h.origin }, body: "{}" });
    expect(same.status).toBe(200);
    const alias = await send(h, { path: "/auth/login", method: "POST", headers: { origin: `http://localhost:${h.port}` }, body: "{}" });
    expect(alias.status).toBe(200);
    expect(h.log.handled).toEqual(["POST /auth/login", "POST /auth/login"]);
  });

  it("GET /auth/login needs no Origin; unknown /auth/* → 404; nothing reaches inner", async () => {
    const page = await send(h, { path: "/auth/login" });
    expect(page.status).toBe(200);
    const unknown = await send(h, { path: "/auth/elsewhere" });
    expect(unknown.status).toBe(404);
    expect(unknown.json.code).toBe("not_found");
    const unknownPost = await send(h, { path: "/auth/elsewhere", method: "POST", headers: { origin: h.origin } });
    expect(unknownPost.status).toBe(404);
    expect(h.inner).toHaveLength(0);
  });

  // ---- /v1/instance/*

  it("POST /v1/instance/tokens from a session: cross-port Origin → 403; exact origin + bearer → served", async () => {
    const cross = await send(h, {
      path: "/v1/instance/tokens", method: "POST",
      headers: { ...sessionAndBearer(), origin: "http://localhost:3000" }, body: "{}",
    });
    expect(cross.status).toBe(403);
    const noOrigin = await send(h, { path: "/v1/instance/tokens", method: "POST", headers: sessionAndBearer(), body: "{}" });
    expect(noOrigin.status).toBe(403);
    expect(h.instance).toHaveLength(0);
    const ok = await send(h, {
      path: "/v1/instance/tokens", method: "POST",
      headers: { ...sessionAndBearer(), origin: h.origin }, body: "{}",
    });
    expect(ok.status).toBe(200);
    expect(h.instance).toHaveLength(1);
    expect(h.instance[0]!.caller).toEqual({ kind: "member", via: "session", member: owner, sessionId: session.id });
    expect(h.inner).toHaveLength(0);
  });

  it("a session caller on /v1/instance/* still needs the internal bearer", async () => {
    const r = await send(h, { path: "/v1/instance/members", headers: { cookie: GOOD_COOKIE } });
    expect(r.status).toBe(401);
    expect(h.instance).toHaveLength(0);
  });

  it("GET /v1/instance/* from a session needs no Origin; an unknown instance route → 404", async () => {
    const r = await send(h, { path: "/v1/instance/members", headers: sessionAndBearer() });
    expect(r.status).toBe(200);
    const nope = await send(h, { path: "/v1/instance/nope", headers: sessionAndBearer() });
    expect(nope.status).toBe(404);
    expect(nope.json.code).toBe("not_found");
  });

  it("/v1/instance/members with an agent token → routes called with the agent caller", async () => {
    const r = await send(h, { path: "/v1/instance/members", headers: bearer(agentToken.raw) });
    expect(r.status).toBe(200);
    expect(h.instance).toHaveLength(1);
    const caller = h.instance[0]!.caller;
    expect(caller.kind).toBe("agent");
    expect(caller.kind === "agent" && caller.agent.id).toBe(agent.id);
  });

  it("a PAT may POST /v1/instance/* without an Origin (bearer callers skip the Origin rule)", async () => {
    const r = await send(h, { path: "/v1/instance/tokens", method: "POST", headers: bearer(patToken.raw), body: "{}" });
    expect(r.status).toBe(200);
    expect(h.instance[0]!.caller).toMatchObject({ kind: "member", via: "pat", member: { id: commenter.id } });
  });

  // ---- dm_ tokens

  it("dm_agt_ on /v1/workspaces stamps the agent, never the raw secret, and drops the cookie", async () => {
    const r = await send(h, {
      path: "/v1/workspaces",
      headers: { ...bearer(agentToken.raw), cookie: GOOD_COOKIE, ...SPOOFED },
    });
    expect(r.status).toBe(200);
    const seen = h.inner[0]!.headers;
    expect(seen["x-dm-principal-id"]).toBe(agent.id);
    expect(seen["x-dm-principal-display"]).toBe("Scribe");
    expect(seen["x-dm-principal-email"]).toBe("");
    expect(seen["x-dm-principal-org"]).toBe(INSTALL_ID);
    expect(seen.cookie).toBeUndefined();
    expect(seen.authorization).toBe(`Bearer ${INTERNAL}`);
    const apiAgent = decode(seen["x-dm-api-agent"]);
    expect(apiAgent).toEqual({ token: "dm_agt_ref_" + agentToken.row.id, principalId: agent.id, name: "Scribe" });
    expect(apiAgent.token.startsWith("dm_agt_ref_")).toBe(true);
    expect(seen["x-dm-api-token"]).toBeUndefined();
    const secret = agentToken.raw.slice("dm_agt_".length);
    expect(JSON.stringify(seen)).not.toContain(secret);
    expectNoSpoof(seen);
  });

  it.each([
    ["revoked", () => revokedAgentToken.raw],
    ["expired", () => expiredAgentToken.raw],
    ["disabled agent", () => disabledAgentToken.raw],
    ["unknown", () => mintAgentToken()],
    ["malformed", () => "dm_agt_x y"],
  ])("a %s agent token → 401 (never falls back to the cookie)", async (_name, raw) => {
    const r = await send(h, { path: "/v1/workspaces", headers: { authorization: `Bearer ${raw()}`, cookie: GOOD_COOKIE } });
    expect(r.status).toBe(401);
    expect(r.json.code).toBe("unauthorized");
    expect(h.inner).toHaveLength(0);
  });

  it("dm_pat_ stamps the member and x-dm-api-token with the role's capability", async () => {
    const r = await send(h, { path: "/v1/workspaces", headers: bearer(patToken.raw) });
    expect(r.status).toBe(200);
    const seen = h.inner[0]!.headers;
    expect(seen["x-dm-principal-id"]).toBe(commenter.id);
    expect(seen["x-dm-principal-email"]).toBe("cam@example.com");
    const apiToken = decode(seen["x-dm-api-token"]);
    expect(apiToken).toMatchObject({ id: patToken.row.id, workspaceId: null, capability: ROLE_CAPABILITY.commenter });
    expect(apiToken.capability).toBe("comment");
    expect(seen["x-dm-api-agent"]).toBeUndefined();
    expect(JSON.stringify(seen)).not.toContain(patToken.raw.slice("dm_pat_".length));
  });

  it("a dm_ bearer on discovery → 403 api_token_not_permitted", async () => {
    const r = await send(h, {
      path: "/__draftmesh/discovery",
      headers: { ...bearer(agentToken.raw), cookie: GOOD_COOKIE, "sec-fetch-site": "same-origin" },
    });
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ code: "forbidden", reason: "api_token_not_permitted" });
    expect(h.inner).toHaveLength(0);
  });

  // ---- /mcp

  it("/mcp without credentials → 401 with WWW-Authenticate", async () => {
    const r = await send(h, { path: "/mcp", method: "POST", body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toBe('Bearer realm="draftmesh"');
    expect(h.mcp).toHaveLength(0);
  });

  it("/mcp with the internal token, or a cookie only, → 401", async () => {
    const internal = await send(h, { path: "/mcp", method: "POST", headers: bearer(INTERNAL), body: "{}" });
    expect(internal.status).toBe(401);
    const cookie = await send(h, { path: "/mcp", method: "POST", headers: { cookie: GOOD_COOKIE, origin: h.origin }, body: "{}" });
    expect(cookie.status).toBe(401);
    expect(cookie.headers["www-authenticate"]).toBe('Bearer realm="draftmesh"');
    const revoked = await send(h, { path: "/mcp", method: "POST", headers: bearer(revokedAgentToken.raw), body: "{}" });
    expect(revoked.status).toBe(401);
    expect(h.mcp).toHaveLength(0);
  });

  it("/mcp with a valid agent token calls the door with the agent caller (no Origin needed)", async () => {
    const r = await send(h, { path: "/mcp", method: "POST", headers: { ...bearer(agentToken.raw), ...SPOOFED }, body: "{}" });
    expect(r.status).toBe(200);
    expect(h.mcp).toHaveLength(1);
    expect(h.mcp[0]!.caller).toEqual({ kind: "agent", agent, token: agentToken.row });
    expectNoPrincipalHeaders(h.mcp[0]!.headers);
  });

  it("/mcp with a PAT calls the door with the member caller; GET and DELETE allowed, PUT → 405", async () => {
    const get = await send(h, { path: "/mcp", method: "GET", headers: bearer(patToken.raw) });
    const del = await send(h, { path: "/mcp", method: "DELETE", headers: bearer(patToken.raw) });
    expect([get.status, del.status]).toEqual([200, 200]);
    expect(h.mcp[0]!.caller).toMatchObject({ kind: "member", via: "pat", member: { id: commenter.id } });
    const put = await send(h, { path: "/mcp", method: "PUT", headers: bearer(patToken.raw), body: "{}" });
    expect(put.status).toBe(405);
    expect(h.mcp).toHaveLength(2);
  });

  it("/mcp handler throwing before responding → 500 JSON", async () => {
    h.mcpBehaviour.throws = true;
    const r = await send(h, { path: "/mcp", method: "POST", headers: bearer(agentToken.raw), body: "{}" });
    expect(r.status).toBe(500);
    expect(r.json.code).toBe("server_error");
  });

  // ---- upgrade

  it("upgrade with Authorization: Bearer dm_agt_… → 401", async () => {
    const raw = await rawUpgrade(h, { cookie: GOOD_COOKIE, authorization: `Bearer ${agentToken.raw}` });
    expect(statusLine(raw)).toBe("HTTP/1.1 401 Unauthorized");
    expect(h.nextCalls).toHaveLength(0);
  });

  it("upgrade offering a dm_ token as a subprotocol → 401", async () => {
    const raw = await rawUpgrade(h, { cookie: GOOD_COOKIE, "sec-websocket-protocol": `bearer, ${patToken.raw}` });
    expect(statusLine(raw)).toBe("HTTP/1.1 401 Unauthorized");
    expect(h.nextCalls).toHaveLength(0);
  });

  it("upgrade without a session → 401", async () => {
    const raw = await rawUpgrade(h, { "sec-websocket-protocol": `bearer, ${INTERNAL}` });
    expect(statusLine(raw)).toBe("HTTP/1.1 401 Unauthorized");
    expect(h.nextCalls).toHaveLength(0);
  });

  it("upgrade from a foreign Host → 421", async () => {
    const raw = await rawUpgrade(h, { cookie: GOOD_COOKIE }, "evil.example");
    expect(statusLine(raw)).toBe("HTTP/1.1 421 Misdirected Request");
    expect(h.nextCalls).toHaveLength(0);
  });

  it("upgrade with a session → next(), with trusted headers stripped first", async () => {
    const raw = await rawUpgrade(h, { cookie: GOOD_COOKIE, "sec-websocket-protocol": `bearer, ${INTERNAL}`, ...SPOOFED });
    expect(statusLine(raw)).toBe("HTTP/1.1 299 Next");
    expect(h.nextCalls).toHaveLength(1);
    expectNoPrincipalHeaders(h.nextCalls[0]!);
  });

  it("upgrade with a session tags the request with its session and member before next()", async () => {
    const raw = await rawUpgrade(h, { cookie: GOOD_COOKIE, "sec-websocket-protocol": `bearer, ${INTERNAL}` });
    expect(statusLine(raw)).toBe("HTTP/1.1 299 Next");
    expect(h.tags).toEqual([{ sessionId: session.id, memberId: owner.id }]);
  });

  it("a refused upgrade tags nothing", async () => {
    await rawUpgrade(h, { "sec-websocket-protocol": `bearer, ${INTERNAL}` });
    await rawUpgrade(h, { cookie: GOOD_COOKIE, authorization: `Bearer ${agentToken.raw}` });
    expect(h.tags).toEqual([]);
  });
});
