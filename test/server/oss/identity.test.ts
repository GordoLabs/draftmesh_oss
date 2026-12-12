import { describe, expect, it } from "vitest";
import type { IncomingHttpHeaders } from "node:http";
import { isNonHumanStampId } from "@draftmesh/engine/docs/author-stamp";
import { docAccessContext } from "../../../apps/daemon/src/docs/access-context.js";
import { sessionHeaderPrincipal } from "../../../apps/daemon/src/cloud/session-principal.js";
import type { AgentRecord, MemberRecord, TokenRecord } from "@draftmesh/platform/meta/meta-store";
import {
  agentWritePrincipal,
  callerId,
  docAccessContextFor,
  isOssAgentId,
  memberPrincipal,
  newAgentId,
  newMemberId,
  policyPrincipalFor,
  principalHeadersFor,
  TRUSTED_IDENTITY_HEADERS,
  type OssCaller,
} from "@draftmesh/server/oss/identity";

const NOW = 1_765_000_000_000;

function member(role: MemberRecord["role"], over: Partial<MemberRecord> = {}): MemberRecord {
  return {
    id: newMemberId(), email: "ada@example.com", displayName: "Ada Lovelace", role,
    passwordHash: null, externalSubject: null, createdAt: NOW, disabledAt: null, ...over,
  };
}

const agent: AgentRecord = {
  id: newAgentId(), name: "Claude Code", role: "collaborator", worksFor: null,
  createdBy: "01JMEMBER0000000000000000", createdAt: NOW, disabledAt: null,
};

function token(kind: TokenRecord["kind"], over: Partial<TokenRecord> = {}): TokenRecord {
  return {
    id: newMemberId(), kind, tokenHash: "f".repeat(64), prefix: kind === "pat" ? "dm_pat_abcde" : "dm_agt_abcde",
    name: kind === "pat" ? "laptop" : "Claude Code", memberId: null, agentId: null,
    createdBy: "01JMEMBER0000000000000000", createdAt: NOW, expiresAt: null, lastUsedAt: null, revokedAt: null, ...over,
  };
}

const owner = member("owner");
const commenter = member("commenter");
const agentToken = token("agent", { agentId: agent.id });

const callers: Array<[string, OssCaller]> = [
  ["local", { kind: "member", via: "local", member: member("owner", { email: null, displayName: "Local owner" }) }],
  ["session", { kind: "member", via: "session", member: owner, sessionId: "S1" }],
  ["pat (no expiry)", { kind: "member", via: "pat", member: commenter, token: token("pat", { memberId: commenter.id }) }],
  ["pat (expiry)", { kind: "member", via: "pat", member: owner, token: token("pat", { memberId: owner.id, expiresAt: NOW + 86_400_000 }) }],
  ["agent", { kind: "agent", agent, token: agentToken }],
];

describe("OSS agent ids", () => {
  it("newAgentId is an OSS agent id and a non-human stamp id", () => {
    const id = newAgentId();
    expect(isOssAgentId(id)).toBe(true);
    expect(isNonHumanStampId(id)).toBe(true);
  });

  it("mints unique ids", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newAgentId()));
    expect(ids.size).toBe(1000);
  });

  it("rejects a bare ULID, an upper-cased id and a declared-name id", () => {
    const bare = newMemberId();
    expect(isOssAgentId(bare)).toBe(false);
    expect(isOssAgentId(`agent-${bare}`)).toBe(false);
    expect(isOssAgentId(newAgentId().toUpperCase())).toBe(false);
    expect(isOssAgentId("agent-claude-code")).toBe(false);
  });
});

describe("principalHeadersFor / docAccessContextFor", () => {
  it.each(callers)("%s: the header round trip deep-equals the direct context", (_label, caller) => {
    const headers = principalHeadersFor(caller, "INSTALL") as IncomingHttpHeaders;
    const viaHeaders = docAccessContext(headers);
    expect(viaHeaders).toEqual(docAccessContextFor(caller, "INSTALL"));
    expect(viaHeaders.principalId).toBe(callerId(caller));
    expect(viaHeaders.organizationId).toBe("INSTALL");
  });

  it("the pat variant carries the role capability and the ISO expiry only when set", () => {
    const [, noExpiry] = callers[2]!;
    const [, withExpiry] = callers[3]!;
    const a = docAccessContextFor(noExpiry, "INSTALL");
    expect(a.apiToken?.capability).toBe("comment");
    expect(a.apiToken?.workspaceId).toBeNull();
    expect(a.apiToken).not.toHaveProperty("expiresAt");
    const b = docAccessContext(principalHeadersFor(withExpiry, "INSTALL") as IncomingHttpHeaders);
    expect(b.apiToken?.capability).toBe("edit");
    expect(b.apiToken?.expiresAt).toBe(new Date(NOW + 86_400_000).toISOString());
    expect(b.apiAgent).toBeUndefined();
  });

  it("the agent variant names the agent and never carries the raw secret", () => {
    const [, caller] = callers[4]!;
    const headers = principalHeadersFor(caller, "INSTALL");
    const ctx = docAccessContext(headers as IncomingHttpHeaders);
    expect(ctx.apiAgent?.principalId).toBe(agent.id);
    expect(ctx.apiAgent?.token.startsWith("dm_agt_ref_")).toBe(true);
    expect(ctx.apiAgent?.token).toBe(`dm_agt_ref_${agentToken.id}`);
    expect(ctx.apiToken).toBeUndefined();
    expect(headers["x-dm-principal-email"]).toBe("");
    expect(ctx.callerEmail).toBeNull();
  });

  it("session and local variants stamp no api headers", () => {
    for (const [, caller] of callers.slice(0, 2)) {
      const headers = principalHeadersFor(caller, "INSTALL");
      expect(headers).not.toHaveProperty("x-dm-api-token");
      expect(headers).not.toHaveProperty("x-dm-api-agent");
    }
  });

  it("sessionHeaderPrincipal of the agent headers is the agent", () => {
    const [, caller] = callers[4]!;
    const p = sessionHeaderPrincipal(principalHeadersFor(caller, "INSTALL") as IncomingHttpHeaders);
    expect(p?.principalId).toBe(agent.id);
    expect(p?.displayName).toBe(agent.name);
  });

  it("every stamped header is one the front strips", () => {
    for (const [, caller] of callers) {
      for (const name of Object.keys(principalHeadersFor(caller, "INSTALL"))) {
        expect(TRUSTED_IDENTITY_HEADERS).toContain(name);
      }
    }
  });
});

describe("principals", () => {
  it("policyPrincipalFor maps members and agents", () => {
    expect(policyPrincipalFor(callers[1]![1])).toEqual({ kind: "member", id: owner.id, role: "owner" });
    expect(policyPrincipalFor(callers[4]![1])).toEqual({ kind: "agent", id: agent.id, name: agent.name, role: "collaborator" });
  });

  it("agentWritePrincipal stamps a draftmesh.agent email", () => {
    const p = agentWritePrincipal(agent);
    expect(p).toEqual({ principalId: agent.id, displayName: agent.name, email: `${agent.id}@draftmesh.agent`, principalKind: "user" });
    expect(p.email?.endsWith("@draftmesh.agent")).toBe(true);
  });

  it("memberPrincipal mirrors the row", () => {
    expect(memberPrincipal(owner)).toEqual({
      principalId: owner.id, displayName: owner.displayName, email: owner.email, principalKind: "user",
    });
  });
});
