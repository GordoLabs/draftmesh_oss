import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type * as http from "node:http";

import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import type { JWK, JWTVerifyGetKey } from "jose";

import type { MemberRecord, MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import type { McpAuthorizationServer } from "@draftmesh/server/auth/providers/external-types";

import {
  AS_METADATA_PATHS,
  NULL_RECHECK_MS,
  PRM_PATHS,
  challengeFor,
  createOssMcpOAuth,
  isJwtShaped,
  protectedResourceMetadata,
} from "../../src/oss/mcp-oauth.js";
import type { OssMcpOAuthOptions } from "../../src/oss/mcp-oauth.js";
import type { OssMcpOAuth } from "../../src/oss/types.js";

const ORIGIN = "https://docs.example.com";
const ISSUER = "https://id.example.com";
const AUDIENCE = "https://docs.example.com/mcp";
const SIGN_IN_CLIENT_ID = "client_signin_123";
const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const BARE = 'Bearer realm="draftmesh"';
const PRM_URL = "https://docs.example.com/.well-known/oauth-protected-resource/mcp";
const AS_DOC = { issuer: ISSUER, registration_endpoint: "https://id.example.com/register" };

let meta: MetaStore;
let member: MemberRecord;
let disabled: MemberRecord;
let privateKey: CryptoKey;
let jwk: JWK;
let otherPrivateKey: CryptoKey;
let logs: string[];
let minted: string[];
let clock: number;

function asStub(overrides: Partial<McpAuthorizationServer> = {}): McpAuthorizationServer {
  return {
    issuer: ISSUER,
    jwksUri: "https://id.example.com/jwks",
    audience: AUDIENCE,
    subjectNamespace: "oidc:https://id.example.com",
    metadata: async () => ({ ...AS_DOC }),
    ...overrides,
  };
}

function localJwks(): JWTVerifyGetKey {
  return createLocalJWKSet({ keys: [jwk] });
}

function make(over: Partial<OssMcpOAuthOptions> & { as?: McpAuthorizationServer | null } = {}): OssMcpOAuth {
  const as = over.as === undefined ? asStub() : over.as;
  return createOssMcpOAuth({
    meta,
    upstream: { mcpAuthorizationServer: async () => as },
    publicOrigin: () => ORIGIN,
    log: (line) => logs.push(line),
    now: () => clock,
    jwks: () => localJwks(),
    ...over,
  });
}

interface TokenOpts {
  iss?: string; aud?: string | string[]; sub?: string | null; exp?: number | null; azp?: string; clientId?: string;
  key?: CryptoKey | Uint8Array; alg?: string;
}

async function mint(o: TokenOpts = {}): Promise<string> {
  const claims: Record<string, unknown> = {};
  if (o.azp !== undefined) claims.azp = o.azp;
  if (o.clientId !== undefined) claims.client_id = o.clientId;
  let b = new SignJWT(claims)
    .setProtectedHeader({ alg: o.alg ?? "RS256", kid: "k1" })
    .setIssuer(o.iss ?? ISSUER)
    .setAudience(o.aud ?? AUDIENCE)
    .setIssuedAt(NOW_S - 10);
  if (o.sub !== null) b = b.setSubject(o.sub ?? "u1");
  if (o.exp !== null) b = b.setExpirationTime(o.exp ?? NOW_S + 300);
  const token = await b.sign(o.key ?? privateKey);
  minted.push(token);
  return token;
}

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

interface Captured { status?: number; headers?: Record<string, string>; body?: string; ended: boolean }
function mockReqRes(method = "GET"): { req: http.IncomingMessage; res: http.ServerResponse; out: Captured } {
  const out: Captured = { ended: false };
  const req = { method, resume() {} } as unknown as http.IncomingMessage;
  const res = {
    writeHead(status: number, headers: Record<string, string>) { out.status = status; out.headers = headers; return this; },
    end(body?: string) { out.ended = true; if (body !== undefined) out.body = body; },
  } as unknown as http.ServerResponse;
  return { req, res, out };
}

beforeEach(async () => {
  logs = [];
  minted = [];
  clock = NOW_MS;
  meta = await openSqliteMetaStore(":memory:");
  member = await meta.members.create({
    email: "u1@example.com", displayName: "User One", role: "editor", externalSubject: "oidc:https://id.example.com#u1",
  });
  disabled = await meta.members.create({
    email: "u2@example.com", displayName: "User Two", role: "editor", externalSubject: "oidc:https://id.example.com#u2",
  });
  disabled = (await meta.members.update(disabled.id, { disabledAt: NOW_MS - 1000 }))!;
  const kp = await generateKeyPair("RS256");
  privateKey = kp.privateKey;
  jwk = { ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256" };
  otherPrivateKey = (await generateKeyPair("RS256")).privateKey;
});

afterEach(async () => {
  // 12. No log line ever contains a raw token minted in this file.
  for (const line of logs) {
    for (const token of minted) expect(line.includes(token)).toBe(false);
    for (const token of minted) {
      const sig = token.split(".")[2]!;
      if (sig !== "") expect(line.includes(sig)).toBe(false);
    }
  }
  await meta.close();
});

describe("disabled (upstream returns null)", () => {
  it("serves no well-known path, bare challenge, and refuses every token", async () => {
    const oauth = make({ as: null });
    expect(await oauth.authorizationServer()).toBeNull();
    for (const path of [...PRM_PATHS, ...AS_METADATA_PATHS, "/.well-known/openid-configuration"]) {
      const { req, res, out } = mockReqRes();
      expect(await oauth.serveWellKnown(req, res, path)).toBe(false);
      expect(out.status).toBeUndefined();
    }
    expect(await oauth.challenge()).toBe(BARE);
    expect(await oauth.challenge("invalid_token")).toBe(BARE);
    expect(await oauth.verify(await mint())).toEqual({ ok: false, status: 401, reason: "invalid_token" });
  });
});

describe("protected-resource metadata", () => {
  it("serves the exact PRM on both paths with no-store and no scopes_supported", async () => {
    const oauth = make();
    for (const path of PRM_PATHS) {
      const { req, res, out } = mockReqRes();
      expect(await oauth.serveWellKnown(req, res, path)).toBe(true);
      expect(out.status).toBe(200);
      expect(out.headers!["Content-Type"]).toBe("application/json");
      expect(out.headers!["Cache-Control"]).toBe("no-store");
      const body = JSON.parse(out.body!) as Record<string, unknown>;
      expect(body).toEqual({
        resource: "https://docs.example.com/mcp",
        authorization_servers: [ISSUER],
        bearer_methods_supported: ["header"],
        resource_name: "DraftMesh",
      });
      expect("scopes_supported" in body).toBe(false);
      expect(JSON.stringify(body)).not.toContain("registration_endpoint");
    }
  });

  it("HEAD writes headers only", async () => {
    const oauth = make();
    const { req, res, out } = mockReqRes("HEAD");
    expect(await oauth.serveWellKnown(req, res, PRM_PATHS[0])).toBe(true);
    expect(out.status).toBe(200);
    expect(out.ended).toBe(true);
    expect(out.body).toBeUndefined();
  });

  it("trailing slashes on the origin never double up", async () => {
    expect(protectedResourceMetadata("https://docs.example.com//", ISSUER).resource).toBe("https://docs.example.com/mcp");
    expect(challengeFor("https://docs.example.com/", true)).toBe(`${BARE}, resource_metadata="${PRM_URL}"`);
    const oauth = make({ publicOrigin: () => "https://docs.example.com/" });
    const { req, res, out } = mockReqRes();
    await oauth.serveWellKnown(req, res, PRM_PATHS[1]);
    expect(JSON.parse(out.body!).resource).toBe("https://docs.example.com/mcp");
  });

  it("asks the upstream with the resource URI", async () => {
    const seen: string[] = [];
    const oauth = make({
      upstream: { mcpAuthorizationServer: async ({ resourceUri }) => { seen.push(resourceUri); return asStub(); } },
      publicOrigin: () => "https://docs.example.com/",
    });
    await oauth.authorizationServer();
    expect(seen).toEqual(["https://docs.example.com/mcp"]);
  });
});

describe("authorization-server metadata proxy", () => {
  it("serves the metadata verbatim with max-age=300 on both paths", async () => {
    const oauth = make();
    for (const path of AS_METADATA_PATHS) {
      const { req, res, out } = mockReqRes();
      expect(await oauth.serveWellKnown(req, res, path)).toBe(true);
      expect(out.status).toBe(200);
      expect(out.headers!["Cache-Control"]).toBe("max-age=300");
      expect(out.headers!["Content-Type"]).toBe("application/json");
      expect(JSON.parse(out.body!)).toEqual(AS_DOC);
    }
  });

  it("answers 503 upstream_unavailable when metadata() throws", async () => {
    const oauth = make({ as: asStub({ metadata: async () => { throw new Error("boom"); } }) });
    const { req, res, out } = mockReqRes();
    expect(await oauth.serveWellKnown(req, res, AS_METADATA_PATHS[0])).toBe(true);
    expect(out.status).toBe(503);
    expect(out.headers!["Cache-Control"]).toBe("no-store");
    expect(JSON.parse(out.body!)).toEqual({ code: "upstream_unavailable" });
  });
});

describe("other well-known paths", () => {
  it("returns false for openid-configuration and unknown paths even when enabled", async () => {
    const oauth = make();
    for (const path of ["/.well-known/openid-configuration", "/.well-known/foo", "/.well-known/oauth-protected-resource/x"]) {
      const { req, res, out } = mockReqRes();
      expect(await oauth.serveWellKnown(req, res, path)).toBe(false);
      expect(out.status).toBeUndefined();
    }
  });
});

describe("challenge", () => {
  it("advertises resource_metadata when enabled, with error before it", async () => {
    const oauth = make();
    expect(await oauth.challenge()).toBe(`${BARE}, resource_metadata="${PRM_URL}"`);
    const withError = await oauth.challenge("invalid_token");
    expect(withError).toBe(`${BARE}, error="invalid_token", resource_metadata="${PRM_URL}"`);
    expect(withError.indexOf('error="invalid_token"')).toBeLessThan(withError.indexOf("resource_metadata="));
  });
});

describe("verify", () => {
  it("accepts a valid token for an existing member", async () => {
    const oauth = make();
    const exp = NOW_S + 300;
    const verdict = await oauth.verify(await mint({ azp: "dyn-1", exp }));
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.caller.kind).toBe("member");
    expect(verdict.caller.via).toBe("oauth");
    expect(verdict.caller.member.id).toBe(member.id);
    expect(verdict.caller.grant).toEqual({ issuer: ISSUER, clientId: "dyn-1", expiresAt: exp * 1000 });
  });

  it("clientId: client_id fallback, null when absent, control chars stripped, truncated", async () => {
    const oauth = make();
    const fallback = await oauth.verify(await mint({ clientId: "cid-2" }));
    expect(fallback.ok && fallback.caller.grant.clientId).toBe("cid-2");
    const none = await oauth.verify(await mint());
    expect(none.ok && none.caller.grant.clientId).toBeNull();
    const dirty = await oauth.verify(await mint({ azp: "a\u0000b\nc" + "x".repeat(400) }));
    expect(dirty.ok).toBe(true);
    if (dirty.ok) {
      expect(dirty.caller.grant.clientId!.startsWith("abc")).toBe(true);
      expect(dirty.caller.grant.clientId!.length).toBe(255);
    }
    const onlyControl = await oauth.verify(await mint({ azp: "\u0001\u0002" }));
    expect(onlyControl.ok && onlyControl.caller.grant.clientId).toBeNull();
  });

  describe("rejections (401 invalid_token)", () => {
    const INVALID = { ok: false, status: 401, reason: "invalid_token" };

    it("wrong iss", async () => {
      expect(await make().verify(await mint({ iss: "https://evil.example.com" }))).toEqual(INVALID);
    });
    it("wrong aud", async () => {
      expect(await make().verify(await mint({ aud: "https://other.example.com/mcp" }))).toEqual(INVALID);
    });
    it("aud equal to the sign-in clientId while the audience is the resource", async () => {
      expect(await make().verify(await mint({ aud: SIGN_IN_CLIENT_ID }))).toEqual(INVALID);
    });
    it("expired beyond tolerance", async () => {
      expect(await make().verify(await mint({ exp: NOW_S - 61 }))).toEqual(INVALID);
    });
    it("HS256-signed, even when a key getter would hand over the HMAC secret", async () => {
      const secret = new TextEncoder().encode("s".repeat(64));
      const local = localJwks();
      const getter: JWTVerifyGetKey = async (header, token) =>
        header.alg === "HS256" ? secret : local(header, token);
      const oauth = make({ jwks: () => getter });
      expect(await oauth.verify(await mint({ alg: "HS256", key: secret }))).toEqual(INVALID);
    });
    it("unsigned alg none", async () => {
      const token = `${b64url({ alg: "none", kid: "k1" })}.${b64url({ iss: ISSUER, aud: AUDIENCE, sub: "u1", exp: NOW_S + 300 })}.`;
      expect(isJwtShaped(token)).toBe(true);
      minted.push(token);
      expect(await make().verify(token)).toEqual(INVALID);
    });
    it("signed by another key with the same kid", async () => {
      expect(await make().verify(await mint({ key: otherPrivateKey }))).toEqual(INVALID);
    });
    it("missing sub", async () => {
      expect(await make().verify(await mint({ sub: null }))).toEqual(INVALID);
    });
    it("missing exp", async () => {
      expect(await make().verify(await mint({ exp: null }))).toEqual(INVALID);
    });
    it("a 300-character sub, or one with control characters", async () => {
      expect(await make().verify(await mint({ sub: "u".repeat(300) }))).toEqual(INVALID);
      expect(await make().verify(await mint({ sub: "u1\u0000" }))).toEqual(INVALID);
    });
    it("not JWT-shaped", async () => {
      const oauth = make();
      expect(await oauth.verify("dm_pat_x")).toEqual(INVALID);
      expect(await oauth.verify("abc")).toEqual(INVALID);
    });
  });

  it("logs a refusal at most once per minute per code, without the token", async () => {
    const oauth = make();
    await oauth.verify(await mint({ iss: "https://evil.example.com" }));
    await oauth.verify(await mint({ iss: "https://evil.example.com" }));
    let refusals = logs.filter((l) => l.startsWith("mcp-oauth: refused a token"));
    expect(refusals).toEqual(["mcp-oauth: refused a token (ERR_JWT_CLAIM_VALIDATION_FAILED)"]);
    clock += 61_000;
    await oauth.verify(await mint({ iss: "https://evil.example.com", exp: NOW_S + 3600 }));
    refusals = logs.filter((l) => l.startsWith("mcp-oauth: refused a token"));
    expect(refusals.length).toBe(2);
  });

  it("clock tolerance: expired by 30 s is still accepted", async () => {
    const verdict = await make().verify(await mint({ exp: NOW_S - 30 }));
    expect(verdict.ok).toBe(true);
  });

  it("not a member → 403 not_a_member; disabled → 403 member_disabled; no rows created", async () => {
    const before = (await meta.members.list()).length;
    const oauth = make();
    expect(await oauth.verify(await mint({ sub: "stranger" }))).toEqual({ ok: false, status: 403, reason: "not_a_member" });
    expect(await oauth.verify(await mint({ sub: "u2" }))).toEqual({ ok: false, status: 403, reason: "member_disabled" });
    expect(disabled.disabledAt).not.toBeNull();
    expect((await meta.members.list()).length).toBe(before);
  });

  it("resolves by namespaced subject only (a different namespace does not match)", async () => {
    const oauth = make({ as: asStub({ subjectNamespace: "workos:client_x" }) });
    expect(await oauth.verify(await mint())).toEqual({ ok: false, status: 403, reason: "not_a_member" });
  });
});

describe("late enable", () => {
  it("re-asks a null after NULL_RECHECK_MS, then caches non-null forever", async () => {
    let calls = 0;
    let answer: McpAuthorizationServer | null = null;
    const oauth = make({ upstream: { mcpAuthorizationServer: async () => { calls++; return answer; } } });

    const [a, b] = await Promise.all([oauth.authorizationServer(), oauth.authorizationServer()]);
    expect(a).toBeNull();
    expect(b).toBeNull();
    expect(calls).toBe(1);

    answer = asStub();
    clock += NULL_RECHECK_MS - 1;
    expect(await oauth.authorizationServer()).toBeNull();
    expect(await oauth.challenge()).toBe(BARE);
    expect(calls).toBe(1);

    clock += 1;
    expect(await oauth.authorizationServer()).not.toBeNull();
    expect(calls).toBe(2);
    expect(await oauth.challenge()).toBe(`${BARE}, resource_metadata="${PRM_URL}"`);

    answer = null;
    clock += 10 * NULL_RECHECK_MS;
    expect(await oauth.authorizationServer()).not.toBeNull();
    expect(calls).toBe(2);
  });

  it("a throwing lookup counts as null and is logged once per window", async () => {
    let calls = 0;
    const oauth = make({
      upstream: { mcpAuthorizationServer: async () => { calls++; throw new TypeError("discovery broke"); } },
    });
    expect(await oauth.authorizationServer()).toBeNull();
    expect(await oauth.authorizationServer()).toBeNull();
    expect(calls).toBe(1);
    expect(logs.filter((l) => l.includes("lookup failed"))).toEqual(["mcp-oauth: authorization server lookup failed (TypeError)"]);
    clock += NULL_RECHECK_MS;
    expect(await oauth.authorizationServer()).toBeNull();
    expect(calls).toBe(2);
    expect(logs.filter((l) => l.includes("lookup failed")).length).toBe(2);
  });
});

describe("isJwtShaped", () => {
  it("classifies dm_ tokens, three segments and oversize strings", () => {
    expect(isJwtShaped("dm_pat_abcdef")).toBe(false);
    expect(isJwtShaped("dm_agt_abc.def")).toBe(false);
    expect(isJwtShaped("aaa.bbb.ccc")).toBe(true);
    expect(isJwtShaped("aaa.bbb.")).toBe(true);
    expect(isJwtShaped("aaa.bbb")).toBe(false);
    expect(isJwtShaped("a.b.c.d")).toBe(false);
    expect(isJwtShaped(`${"a".repeat(4500)}.${"b".repeat(4490)}.c`)).toBe(false);
    expect(isJwtShaped("a".repeat(9000))).toBe(false);
  });
});
