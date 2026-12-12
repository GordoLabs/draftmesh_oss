// dm_agt_ / dm_pat_ bearer verification (p2-interfaces §9, last paragraph).
//
// The SQLite MetaStore is not in this checkout yet, so the MetaStore here is an in-file Map-backed
// fake that implements exactly the members verifyBearer reads (members.get, agents.get,
// tokens.getByHash, tokens.touch).
import type * as http from "node:http";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import type {
  AgentRecord, MemberRecord, MetaStore, TokenKind, TokenRecord,
} from "@draftmesh/platform/meta/meta-store";
import { newAgentId, newMemberId } from "@draftmesh/server/oss/identity";
import { hashSessionToken, mintAgentToken, mintApiToken } from "@draftmesh/server/auth/session-token";
import { TOKEN_TOUCH_INTERVAL_MS, bearerFrom, verifyBearer } from "../../src/oss/bearer-auth.js";

const T0 = 1_800_000_000_000;

function fakeMeta() {
  const members = new Map<string, MemberRecord>();
  const agents = new Map<string, AgentRecord>();
  const tokens = new Map<string, TokenRecord>();
  const touches: Array<{ id: string; at: number }> = [];
  let touchFails = false;
  const meta = {
    kind: "sqlite",
    durable: false,
    members: { get: async (id: string) => members.get(id) ?? null },
    agents: { get: async (id: string) => agents.get(id) ?? null },
    tokens: {
      getByHash: async (hash: string) => tokens.get(hash) ?? null,
      touch: async (id: string, at: number) => {
        touches.push({ id, at });
        if (touchFails) throw new Error("touch failed");
      },
    },
  } as unknown as MetaStore;

  function addMember(patch: Partial<MemberRecord> = {}): MemberRecord {
    const m: MemberRecord = {
      id: newMemberId(), email: "member@example.com", displayName: "Member", role: "editor",
      passwordHash: null, externalSubject: null, createdAt: T0, disabledAt: null, ...patch,
    };
    members.set(m.id, m);
    return m;
  }
  function addAgent(patch: Partial<AgentRecord> = {}): AgentRecord {
    const a: AgentRecord = {
      id: newAgentId(), name: "Scribe", role: "reviewer", worksFor: null, createdBy: "x",
      createdAt: T0, disabledAt: null, ...patch,
    };
    agents.set(a.id, a);
    return a;
  }
  /** Stores a token row of `kind` under the hash of `raw` (default: minted with the matching prefix). */
  function addToken(kind: TokenKind, owner: string, patch: Partial<TokenRecord> & { raw?: string } = {}) {
    const { raw: given, ...rowPatch } = patch;
    const raw = given ?? (kind === "agent" ? mintAgentToken() : mintApiToken());
    const row: TokenRecord = {
      id: ulid(), kind, tokenHash: hashSessionToken(raw), prefix: raw.slice(0, 12), name: "t",
      memberId: kind === "pat" ? owner : null, agentId: kind === "agent" ? owner : null,
      createdBy: "x", createdAt: T0, expiresAt: null, lastUsedAt: null, revokedAt: null, ...rowPatch,
    };
    tokens.set(row.tokenHash, row);
    return { raw, row };
  }
  return {
    meta, members, agents, touches, addMember, addAgent, addToken,
    failTouches: () => { touchFails = true; },
  };
}

describe("bearerFrom", () => {
  const h = (authorization: unknown) => ({ authorization } as unknown as http.IncomingHttpHeaders);

  it("takes the credential of a single `Bearer <token>`, scheme case-insensitive", () => {
    expect(bearerFrom(h("Bearer abc"))).toBe("abc");
    expect(bearerFrom(h("bearer dm_agt_x"))).toBe("dm_agt_x");
    expect(bearerFrom(h("BEARER abc"))).toBe("abc");
  });

  it.each([
    ["absent", undefined],
    ["empty", ""],
    ["no credential", "Bearer "],
    ["two spaces", "Bearer  abc"],
    ["internal whitespace", "Bearer a b"],
    ["trailing space", "Bearer abc "],
    ["another scheme", "Basic abc"],
    ["no scheme", "abc"],
    ["array", ["Bearer a", "Bearer b"]],
  ])("%s → null", (_name, value) => {
    expect(bearerFrom(h(value))).toBeNull();
  });
});

describe("verifyBearer", () => {
  it("resolves an agent token to the agent caller", async () => {
    const f = fakeMeta();
    const agent = f.addAgent();
    const { raw, row } = f.addToken("agent", agent.id);
    const caller = await verifyBearer(f.meta, raw, T0);
    expect(caller).toEqual({ kind: "agent", agent, token: row });
  });

  it("resolves a PAT to the member caller (via pat)", async () => {
    const f = fakeMeta();
    const member = f.addMember({ role: "commenter" });
    const { raw, row } = f.addToken("pat", member.id);
    const caller = await verifyBearer(f.meta, raw, T0);
    expect(caller).toEqual({ kind: "member", via: "pat", member, token: row });
  });

  it("accepts only the dm_agt_ and dm_pat_ prefixes", async () => {
    const f = fakeMeta();
    const member = f.addMember();
    // A row stored under the hash of a dm_xyz_ token is still never looked up.
    const { raw } = f.addToken("pat", member.id, { raw: "dm_xyz_" + "a".repeat(43) });
    expect(await verifyBearer(f.meta, raw, T0)).toBeNull();
    expect(await verifyBearer(f.meta, "dm_agt_", T0)).toBeNull();
    expect(await verifyBearer(f.meta, "plain-internal-token", T0)).toBeNull();
    expect(await verifyBearer(f.meta, "DM_AGT_" + "a".repeat(43), T0)).toBeNull();
    expect(await verifyBearer(f.meta, "dm_agt_" + "a".repeat(600), T0)).toBeNull();
  });

  it("refuses a kind/prefix mismatch in both directions", async () => {
    const f = fakeMeta();
    const member = f.addMember();
    const agent = f.addAgent();
    // A PAT row presented with a dm_agt_ prefix.
    const patAsAgent = f.addToken("pat", member.id, { raw: mintAgentToken() });
    expect(await verifyBearer(f.meta, patAsAgent.raw, T0)).toBeNull();
    // An agent row presented with a dm_pat_ prefix.
    const agentAsPat = f.addToken("agent", agent.id, { raw: mintApiToken() });
    expect(await verifyBearer(f.meta, agentAsPat.raw, T0)).toBeNull();
  });

  it("refuses an unknown token", async () => {
    const f = fakeMeta();
    expect(await verifyBearer(f.meta, mintAgentToken(), T0)).toBeNull();
    expect(await verifyBearer(f.meta, mintApiToken(), T0)).toBeNull();
  });

  it("refuses revoked and expired tokens; an unexpired one passes", async () => {
    const f = fakeMeta();
    const agent = f.addAgent();
    const revoked = f.addToken("agent", agent.id, { revokedAt: T0 - 1 });
    expect(await verifyBearer(f.meta, revoked.raw, T0)).toBeNull();
    const expired = f.addToken("agent", agent.id, { expiresAt: T0 });
    expect(await verifyBearer(f.meta, expired.raw, T0)).toBeNull();
    const live = f.addToken("agent", agent.id, { expiresAt: T0 + 1 });
    expect((await verifyBearer(f.meta, live.raw, T0))?.kind).toBe("agent");
    const member = f.addMember();
    const expiredPat = f.addToken("pat", member.id, { expiresAt: T0 - 1000 });
    expect(await verifyBearer(f.meta, expiredPat.raw, T0)).toBeNull();
  });

  it("refuses a disabled member's PAT and a disabled agent's token", async () => {
    const f = fakeMeta();
    const member = f.addMember({ disabledAt: T0 - 1 });
    const pat = f.addToken("pat", member.id);
    expect(await verifyBearer(f.meta, pat.raw, T0)).toBeNull();
    const agent = f.addAgent({ disabledAt: T0 - 1 });
    const agt = f.addToken("agent", agent.id);
    expect(await verifyBearer(f.meta, agt.raw, T0)).toBeNull();
  });

  it("refuses a token whose owner row is missing or unset", async () => {
    const f = fakeMeta();
    const ghostAgent = f.addToken("agent", newAgentId());
    expect(await verifyBearer(f.meta, ghostAgent.raw, T0)).toBeNull();
    const ghostMember = f.addToken("pat", newMemberId());
    expect(await verifyBearer(f.meta, ghostMember.raw, T0)).toBeNull();
    const noOwner = f.addToken("agent", "x", { agentId: null });
    expect(await verifyBearer(f.meta, noOwner.raw, T0)).toBeNull();
  });

  it("touches lastUsedAt at most once per interval per token", async () => {
    const f = fakeMeta();
    const agent = f.addAgent();
    const a = f.addToken("agent", agent.id);
    const b = f.addToken("agent", agent.id);
    await verifyBearer(f.meta, a.raw, T0);
    await verifyBearer(f.meta, a.raw, T0 + 30_000);
    await verifyBearer(f.meta, b.raw, T0 + 30_000);
    await verifyBearer(f.meta, a.raw, T0 + TOKEN_TOUCH_INTERVAL_MS - 1);
    await verifyBearer(f.meta, a.raw, T0 + TOKEN_TOUCH_INTERVAL_MS + 1_000);
    expect(f.touches).toEqual([
      { id: a.row.id, at: T0 },
      { id: b.row.id, at: T0 + 30_000 },
      { id: a.row.id, at: T0 + TOKEN_TOUCH_INTERVAL_MS + 1_000 },
    ]);
  });

  it("never touches on a refusal", async () => {
    const f = fakeMeta();
    const agent = f.addAgent();
    const revoked = f.addToken("agent", agent.id, { revokedAt: T0 });
    await verifyBearer(f.meta, revoked.raw, T0 + 5);
    expect(f.touches).toEqual([]);
  });

  it("a failing touch never fails authentication", async () => {
    const f = fakeMeta();
    f.failTouches();
    const member = f.addMember();
    const pat = f.addToken("pat", member.id);
    expect((await verifyBearer(f.meta, pat.raw, T0))?.kind).toBe("member");
    // Let the rejected touch settle; an unhandled rejection would fail the run.
    await new Promise((r) => setTimeout(r, 5));
    expect(f.touches).toHaveLength(1);
  });
});
