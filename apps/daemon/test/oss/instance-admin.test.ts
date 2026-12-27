import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { MemberRecord, MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import type { AuthProviderKind } from "@draftmesh/server/auth/provider";
import {
  DEFAULT_AGENT_CREDENTIAL_TTL_MS,
  DEFAULT_API_TOKEN_TTL_MS,
  hashSessionToken,
} from "@draftmesh/server/auth/session-token";

import { InstanceAdminError, createInstanceAdmin } from "../../src/oss/instance-admin.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const ORIGIN = "http://127.0.0.1:4400";

let meta: MetaStore;
let owner: MemberRecord;

beforeEach(async () => {
  meta = await openSqliteMetaStore(":memory:");
  owner = await meta.members.create({ email: "owner@example.com", displayName: "Owner", role: "owner", passwordHash: "x" });
});

afterEach(async () => {
  await meta.close();
});

function admin(providerKind: AuthProviderKind = "builtin") {
  return createInstanceAdmin({ meta, publicOrigin: () => ORIGIN, providerKind, now: () => NOW });
}

async function expectAdminError(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(InstanceAdminError);
  expect((err as InstanceAdminError).code).toBe(code);
}

describe("createAgent", () => {
  it("mints a dm_agt_ token stored only as its hash, with a 12-char prefix and a 365-day expiry", async () => {
    const out = await admin().createAgent({ name: "  Review Bot  ", worksFor: owner.id, createdBy: owner.id });
    expect(out.rawToken.startsWith("dm_agt_")).toBe(true);
    expect(out.agent.name).toBe("Review Bot");
    expect(out.agent.role).toBe("collaborator");
    expect(out.agent.worksFor).toBe(owner.id);
    expect(out.token.kind).toBe("agent");
    expect(out.token.agentId).toBe(out.agent.id);
    expect(out.token.memberId).toBeNull();
    expect(out.token.prefix).toBe(out.rawToken.slice(0, 12));
    expect(out.token.tokenHash).toBe(hashSessionToken(out.rawToken));
    expect(out.token.tokenHash).not.toContain(out.rawToken);
    expect(out.token.name).toBe("agent:Review Bot");
    expect(out.token.expiresAt).toBe(NOW + DEFAULT_AGENT_CREDENTIAL_TTL_MS);

    const stored = await meta.tokens.getByHash(hashSessionToken(out.rawToken));
    expect(stored?.id).toBe(out.token.id);
    expect(await meta.agents.get(out.agent.id)).toMatchObject({ name: "Review Bot", role: "collaborator" });
  });

  it("returns an mcp add command naming /mcp and the token", async () => {
    const out = await admin().createAgent({ name: "bot", worksFor: null, createdBy: owner.id });
    expect(out.mcpCommand).toContain(`${ORIGIN}/mcp`);
    expect(out.mcpCommand).toContain(out.rawToken);
  });

  it("honours an explicit role and ttlDays", async () => {
    const out = await admin().createAgent({ name: "reader-1", role: "reader", worksFor: null, createdBy: owner.id, ttlDays: 30 });
    expect(out.agent.role).toBe("reader");
    expect(out.token.expiresAt).toBe(NOW + 30 * DAY);
  });

  it("refuses a duplicate active name with name_taken", async () => {
    await admin().createAgent({ name: "bot", worksFor: null, createdBy: owner.id });
    await expectAdminError(admin().createAgent({ name: "bot", worksFor: null, createdBy: owner.id }), "name_taken");
  });

  it("refuses bad names with invalid_name", async () => {
    for (const name of ["", "   ", "x".repeat(81), "bad/name", "semi;colon", "emoji 🤖"]) {
      await expectAdminError(admin().createAgent({ name, worksFor: null, createdBy: owner.id }), "invalid_name");
    }
    expect(await meta.agents.list()).toEqual([]);
  });

  it("refuses an unknown role", async () => {
    await expectAdminError(
      admin().createAgent({ name: "bot", role: "owner" as never, worksFor: null, createdBy: owner.id }),
      "invalid_role",
    );
  });
});

describe("revokeMemberCredentials", () => {
  it("revokes sessions and PATs, disables the member's active agents and revokes their tokens; leaves others alone", async () => {
    const member = await meta.members.create({ email: "m@example.com", displayName: "M", role: "editor", passwordHash: "x" });
    const closed: string[] = [];
    const a = createInstanceAdmin({
      meta,
      publicOrigin: () => ORIGIN,
      providerKind: "builtin",
      now: () => NOW,
      onMemberSessionsRevoked: (id) => closed.push(id),
    });
    await meta.sessions.create({ tokenHash: hashSessionToken("s1"), memberId: member.id, csrf: "c", expiresAt: NOW + DAY, userAgent: null });
    const pat = await a.mintPat({ member, name: "laptop" });
    const mine = await a.createAgent({ name: "mine", worksFor: member.id, createdBy: owner.id });
    const retired = await a.createAgent({ name: "retired", worksFor: member.id, createdBy: owner.id });
    await meta.agents.update(retired.agent.id, { disabledAt: NOW - 5 });
    const ownersAgent = await a.createAgent({ name: "owners", worksFor: owner.id, createdBy: owner.id });
    const unowned = await a.createAgent({ name: "unowned", worksFor: null, createdBy: member.id });

    const out = await a.revokeMemberCredentials(member.id, NOW + 1);
    expect(out).toEqual({ revokedSessions: 1, revokedTokens: 1, disabledAgentIds: [mine.agent.id], revokedAgentTokens: 1, revokedApps: 0 });
    expect(closed).toEqual([member.id]);

    expect((await meta.sessions.getByTokenHash(hashSessionToken("s1")))?.revokedAt).toBe(NOW + 1);
    expect((await meta.tokens.getByHash(hashSessionToken(pat.rawToken)))?.revokedAt).toBe(NOW + 1);
    expect((await meta.agents.get(mine.agent.id))?.disabledAt).toBe(NOW + 1);
    expect((await meta.tokens.getByHash(hashSessionToken(mine.rawToken)))?.revokedAt).toBe(NOW + 1);
    // Already disabled: its earlier disable time is kept.
    expect((await meta.agents.get(retired.agent.id))?.disabledAt).toBe(NOW - 5);
    for (const other of [ownersAgent, unowned]) {
      expect((await meta.agents.get(other.agent.id))?.disabledAt).toBeNull();
      expect((await meta.tokens.getByHash(hashSessionToken(other.rawToken)))?.revokedAt).toBeNull();
    }
  });

  it("a throwing session hook never fails the revocation", async () => {
    const member = await meta.members.create({ email: "t@example.com", displayName: "T", role: "editor", passwordHash: "x" });
    const a = createInstanceAdmin({
      meta,
      publicOrigin: () => ORIGIN,
      providerKind: "builtin",
      now: () => NOW,
      onMemberSessionsRevoked: () => {
        throw new Error("boom");
      },
    });
    const agent = await a.createAgent({ name: "bot", worksFor: member.id, createdBy: owner.id });
    const out = await a.revokeMemberCredentials(member.id, NOW);
    expect(out.disabledAgentIds).toEqual([agent.agent.id]);
  });
});

describe("mintPat", () => {
  it("mints a dm_pat_ token for the member with a 90-day default expiry", async () => {
    const out = await admin().mintPat({ member: owner, name: "laptop" });
    expect(out.rawToken.startsWith("dm_pat_")).toBe(true);
    expect(out.token.kind).toBe("pat");
    expect(out.token.memberId).toBe(owner.id);
    expect(out.token.agentId).toBeNull();
    expect(out.token.createdBy).toBe(owner.id);
    expect(out.token.prefix).toBe(out.rawToken.slice(0, 12));
    expect(out.token.tokenHash).toBe(hashSessionToken(out.rawToken));
    expect(out.token.expiresAt).toBe(NOW + DEFAULT_API_TOKEN_TTL_MS);
    expect(out.token.expiresAt).toBe(NOW + 90 * DAY);
  });

  it("accepts ttlDays 1..365 and refuses outside it", async () => {
    expect((await admin().mintPat({ member: owner, name: "a", ttlDays: 1 })).token.expiresAt).toBe(NOW + DAY);
    expect((await admin().mintPat({ member: owner, name: "b", ttlDays: 365 })).token.expiresAt).toBe(NOW + 365 * DAY);
    await expectAdminError(admin().mintPat({ member: owner, name: "c", ttlDays: 0 }), "invalid_ttl");
    await expectAdminError(admin().mintPat({ member: owner, name: "d", ttlDays: 366 }), "invalid_ttl");
    await expectAdminError(admin().mintPat({ member: owner, name: "e", ttlDays: 1.5 }), "invalid_ttl");
  });

  it("refuses an empty or over-long name", async () => {
    await expectAdminError(admin().mintPat({ member: owner, name: "  " }), "invalid_name");
    await expectAdminError(admin().mintPat({ member: owner, name: "x".repeat(81) }), "invalid_name");
  });
});

describe("createInvite", () => {
  it("is unavailable under provider none", async () => {
    const err = await admin("none").createInvite({ email: null, role: "editor", createdBy: owner.id }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InstanceAdminError);
    expect((err as InstanceAdminError).code).toBe("provider_has_no_invites");
    expect((err as InstanceAdminError).message).toBe("Invites need sign-in; this server uses auth.provider none.");
    expect(await meta.invites.list()).toEqual([]);
  });

  it.each(["oidc", "workos"] as const)("under %s (Phase 6) creates an /auth/invite invite", async (kind) => {
    const out = await admin(kind).createInvite({ email: "sso@example.com", role: "editor", createdBy: owner.id });
    expect(out.url.startsWith(`${ORIGIN}/auth/invite?token=`)).toBe(true);
    expect(out.invite.role).toBe("editor");
    expect(await meta.invites.list()).toHaveLength(1);
  });

  it("under builtin returns an /auth/invite url whose token is stored only as a hash", async () => {
    const out = await admin().createInvite({ email: "  New@Example.COM ", role: "commenter", createdBy: owner.id });
    expect(out.url.startsWith(`${ORIGIN}/auth/invite?token=`)).toBe(true);
    const raw = new URL(out.url).searchParams.get("token") ?? "";
    expect(raw.length).toBeGreaterThan(20);
    expect(out.invite.tokenHash).toBe(hashSessionToken(raw));
    expect(out.invite.email).toBe("new@example.com");
    expect(out.invite.role).toBe("commenter");
    expect(out.invite.expiresAt).toBe(NOW + 7 * DAY);
    const rows = await meta.invites.list();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(raw);
    expect(await meta.invites.getByTokenHash(hashSessionToken(raw))).not.toBeNull();
  });

  it("allows no email, and refuses a bad email or role", async () => {
    expect((await admin().createInvite({ email: null, role: "editor", createdBy: owner.id })).invite.email).toBeNull();
    await expectAdminError(admin().createInvite({ email: "not-an-email", role: "editor", createdBy: owner.id }), "invalid_email");
    await expectAdminError(
      admin().createInvite({ email: null, role: "owner" as never, createdBy: owner.id }),
      "invalid_role",
    );
  });
});

describe("activity", () => {
  it("records each creation and never a secret", async () => {
    const a = admin();
    const agent = await a.createAgent({ name: "bot", worksFor: null, createdBy: owner.id });
    const pat = await a.mintPat({ member: owner, name: "laptop" });
    const invite = await a.createInvite({ email: "x@example.com", role: "editor", createdBy: owner.id });
    const inviteRaw = new URL(invite.url).searchParams.get("token") ?? "";

    const rows = await meta.activity.list({ limit: 100 });
    expect(rows.map((r) => r.action)).toEqual(["agent.created", "token.created", "invite.created"]);
    for (const row of rows) {
      expect(row.actorId).toBe(owner.id);
      expect(row.actorKind).toBe("member");
    }
    expect(rows[2]?.detail).toMatchObject({ email: "x@example.com", role: "editor" });

    const json = JSON.stringify(rows);
    expect(json).not.toContain("dm_agt_");
    expect(json).not.toContain("dm_pat_");
    for (const secret of [agent.rawToken, pat.rawToken, inviteRaw]) {
      expect(json).not.toContain(secret);
      expect(json).not.toContain(hashSessionToken(secret));
    }
    expect(json).not.toContain(agent.token.tokenHash);
  });
});
