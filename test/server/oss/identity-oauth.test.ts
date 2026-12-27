// Phase 6 contracts: the `oauth` caller arm carries a token posture exactly like a PAT, and the
// local / session / pat outputs are unchanged.
import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { describe, expect, it } from "vitest";
import { docAccessContext } from "../../../apps/daemon/src/docs/access-context.js";
import { ROLE_CAPABILITY } from "@draftmesh/engine/policy/types";
import type { MemberRecord, TokenRecord } from "@draftmesh/platform/meta/meta-store";
import {
  callerId,
  docAccessContextFor,
  oauthGrantId,
  policyPrincipalFor,
  principalHeadersFor,
  TRUSTED_IDENTITY_HEADERS,
  type OAuthGrant,
  type OssCaller,
} from "@draftmesh/server/oss/identity";

const NOW = 1_765_000_000_000;
const EXP = NOW + 3_600_000;

function member(role: MemberRecord["role"], over: Partial<MemberRecord> = {}): MemberRecord {
  return {
    id: "01JMEMBER00000000000000ADA", email: "ada@example.com", displayName: "Ada Lovelace", role,
    passwordHash: null, externalSubject: "oidc:https://id.example.com#ada", createdAt: NOW, disabledAt: null, ...over,
  };
}

function decodeToken(headers: Record<string, string>): unknown {
  return JSON.parse(Buffer.from(headers["x-dm-api-token"]!, "base64url").toString("utf8"));
}

const grant: OAuthGrant = { issuer: "https://id.example.com", clientId: "claude-desktop", expiresAt: EXP };

describe("oauthGrantId", () => {
  it("is oauth_ + the first 24 hex of sha256(issuer \\n clientId)", () => {
    const id = oauthGrantId(grant);
    const expected = "oauth_" + createHash("sha256").update("https://id.example.com\nclaude-desktop").digest("hex").slice(0, 24);
    expect(id).toBe(expected);
    expect(id).toMatch(/^oauth_[0-9a-f]{24}$/);
    expect(id).toHaveLength(30);
  });

  it("is stable, ignores expiry, and changes with clientId or issuer", () => {
    expect(oauthGrantId(grant)).toBe(oauthGrantId({ ...grant, expiresAt: EXP + 1 }));
    expect(oauthGrantId({ ...grant, clientId: "other" })).not.toBe(oauthGrantId(grant));
    expect(oauthGrantId({ ...grant, issuer: "https://id2.example.com" })).not.toBe(oauthGrantId(grant));
  });

  it("differs per member when the grant names one: people share a client id on this server's own OAuth", () => {
    const own = (memberId: string): string => oauthGrantId({ ...grant, memberId });
    expect(own("m1")).toBe(own("m1"));
    expect(own("m1")).not.toBe(own("m2"));
  });

  it("accepts a null clientId (hashed as empty)", () => {
    const id = oauthGrantId({ ...grant, clientId: null });
    expect(id).toBe("oauth_" + createHash("sha256").update("https://id.example.com\n").digest("hex").slice(0, 24));
    expect(id).not.toBe(oauthGrantId(grant));
  });
});

describe("oauth caller posture", () => {
  it.each(["owner", "editor", "commenter"] as const)("%s: x-dm-api-token carries the grant posture", (role) => {
    const m = member(role);
    const caller: OssCaller = { kind: "member", via: "oauth", member: m, grant };
    const headers = principalHeadersFor(caller, "INSTALL");
    expect(headers["x-dm-principal-id"]).toBe(m.id);
    expect(headers["x-dm-principal-email"]).toBe("ada@example.com");
    expect(headers["x-dm-principal-display"]).toBe("Ada Lovelace");
    expect(headers["x-dm-principal-org"]).toBe("INSTALL");
    expect(headers).not.toHaveProperty("x-dm-api-agent");
    expect(decodeToken(headers)).toEqual({
      id: oauthGrantId(grant),
      name: "claude-desktop (OAuth)",
      workspaceId: null,
      capability: ROLE_CAPABILITY[role],
      expiresAt: new Date(EXP).toISOString(),
    });
    for (const name of Object.keys(headers)) expect(TRUSTED_IDENTITY_HEADERS).toContain(name);

    const ctx = docAccessContextFor(caller, "INSTALL");
    expect(ctx.principalId).toBe(m.id);
    expect(ctx.apiToken).toEqual(decodeToken(headers));
    expect(ctx.apiAgent).toBeUndefined();
    // The header round trip agrees with the direct context.
    expect(docAccessContext(headers as IncomingHttpHeaders)).toEqual(ctx);
  });

  it("names a null-client grant generically", () => {
    const caller: OssCaller = { kind: "member", via: "oauth", member: member("editor"), grant: { ...grant, clientId: null } };
    expect(docAccessContextFor(caller, "INSTALL").apiToken?.name).toBe("MCP client (OAuth)");
  });

  it("callerId and policyPrincipalFor treat it as the member", () => {
    const m = member("commenter");
    const caller: OssCaller = { kind: "member", via: "oauth", member: m, grant };
    expect(callerId(caller)).toBe(m.id);
    // The member's role, but not the member in person.
    expect(policyPrincipalFor(caller)).toEqual({ kind: "member", id: m.id, role: "commenter", viaToken: true });
  });
});

describe("local / session / pat outputs", () => {
  const owner = member("owner", { externalSubject: null, passwordHash: "h" });
  const pat: TokenRecord = {
    id: "01JTOKEN000000000000000PAT", kind: "pat", tokenHash: "f".repeat(64), prefix: "dm_pat_abcde",
    name: "laptop", memberId: owner.id, agentId: null, createdBy: owner.id, createdAt: NOW,
    expiresAt: EXP, lastUsedAt: null, revokedAt: null,
  };
  const base = {
    "x-dm-principal-id": owner.id,
    "x-dm-principal-email": "ada@example.com",
    "x-dm-principal-org": "INSTALL",
    "x-dm-principal-display": "Ada Lovelace",
  };

  it("local", () => {
    const local = member("owner", { email: null, displayName: "Local owner", externalSubject: null });
    const caller: OssCaller = { kind: "member", via: "local", member: local };
    expect(principalHeadersFor(caller, "INSTALL")).toEqual({
      "x-dm-principal-id": local.id, "x-dm-principal-email": "", "x-dm-principal-org": "INSTALL",
      "x-dm-principal-display": "Local owner",
    });
    expect(docAccessContextFor(caller, "INSTALL")).toEqual({
      principalId: local.id, organizationId: "INSTALL", callerEmail: null, callerDisplay: "Local owner",
    });
  });

  it("session", () => {
    const caller: OssCaller = { kind: "member", via: "session", member: owner, sessionId: "S1" };
    expect(principalHeadersFor(caller, "INSTALL")).toEqual(base);
    expect(docAccessContextFor(caller, "INSTALL")).toEqual({
      principalId: owner.id, organizationId: "INSTALL", callerEmail: "ada@example.com", callerDisplay: "Ada Lovelace",
    });
  });

  it("pat", () => {
    const caller: OssCaller = { kind: "member", via: "pat", member: owner, token: pat };
    const headers = principalHeadersFor(caller, "INSTALL");
    const posture = { id: pat.id, name: "laptop", workspaceId: null, capability: "edit", expiresAt: new Date(EXP).toISOString() };
    expect(headers).toEqual({ ...base, "x-dm-api-token": Buffer.from(JSON.stringify(posture), "utf8").toString("base64url") });
    expect(docAccessContextFor(caller, "INSTALL")).toEqual({
      principalId: owner.id, organizationId: "INSTALL", callerEmail: "ada@example.com", callerDisplay: "Ada Lovelace",
      apiToken: posture,
    });
    const noExpiry = docAccessContextFor({ ...caller, token: { ...pat, expiresAt: null } }, "INSTALL");
    expect(noExpiry.apiToken).toEqual({ id: pat.id, name: "laptop", workspaceId: null, capability: "edit" });
  });
});
