// MetaStore contract (Phase 2): every behaviour the interface promises, run against both a
// temp-file store and a ":memory:" store (the "memory MetaStore" is the same implementation).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  KV_INSTALL,
  MetaConflictError,
  type MetaConflictReason,
  type MetaStore,
  type NewSession,
} from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";

/** A server-minted id: a Crockford base32 ULID (26 chars, no I/L/O/U). */
const isValidWorkspaceId = (id: string): boolean => /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(id);

const DAY = 24 * 60 * 60 * 1000;

async function expectConflict(p: Promise<unknown>, reason: MetaConflictReason): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(MetaConflictError);
  expect((err as MetaConflictError).reason).toBe(reason);
}

function sessionInput(tokenHash: string, now = Date.now()): Omit<NewSession, "memberId"> {
  return { tokenHash, csrf: `csrf-${tokenHash}`, expiresAt: now + DAY, userAgent: "vitest" };
}

describe.each([["file"], ["memory"]])("MetaStore contract (%s)", (variant: string) => {
  let dir: string;
  let file: string;
  let store: MetaStore;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "dm-meta-contract-"));
    file = variant === "file" ? join(dir, "meta.db") : ":memory:";
    store = await openSqliteMetaStore(file);
  });

  afterEach(async () => {
    await store.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  async function owner(email = "owner@example.com") {
    return store.members.create({ email, displayName: "Owner", role: "owner", passwordHash: "pw-hash" });
  }

  async function putSetup(hash: string, expiresAt: number) {
    await store.kv.put(KV_INSTALL, "setup", JSON.stringify({ hash, expiresAt }), null);
  }

  // ---- install ----

  it("install id is a ULID and stable across calls", async () => {
    const a = await store.install.id();
    const b = await store.install.id();
    expect(a).toBe(b);
    expect(isValidWorkspaceId(a)).toBe(true);
  });

  // ---- members ----

  describe("members", () => {
    it("create/get/getByEmail (case-insensitive) and list in creation order", async () => {
      const a = await store.members.create({ email: "  Alice@Example.COM ", displayName: " Alice ", role: "owner" });
      const b = await store.members.create({ email: "bob@example.com", displayName: "Bob", role: "editor" });
      const c = await store.members.create({ email: "carol@example.com", displayName: "Carol", role: "commenter" });

      expect(a.email).toBe("alice@example.com");
      expect(a.displayName).toBe("Alice");
      expect(a.passwordHash).toBeNull();
      expect(a.externalSubject).toBeNull();
      expect(a.disabledAt).toBeNull();
      expect(isValidWorkspaceId(a.id)).toBe(true);

      expect(await store.members.get(a.id)).toEqual(a);
      expect(await store.members.get("nope")).toBeNull();
      expect(await store.members.getByEmail("ALICE@example.com")).toEqual(a);
      expect(await store.members.getByEmail(" alice@EXAMPLE.com ")).toEqual(a);
      expect(await store.members.getByEmail("missing@example.com")).toBeNull();
      expect((await store.members.list()).map((m) => m.id)).toEqual([a.id, b.id, c.id]);
    });

    it("duplicate email → email_taken (case-insensitive)", async () => {
      await store.members.create({ email: "dup@example.com", displayName: "A", role: "editor" });
      await expectConflict(
        store.members.create({ email: "DUP@example.com", displayName: "B", role: "editor" }),
        "email_taken",
      );
    });

    it("duplicate external subject → external_subject_taken", async () => {
      await store.members.create({ email: "a@example.com", displayName: "A", role: "editor", externalSubject: "sub-1" });
      await expectConflict(
        store.members.create({ email: "b@example.com", displayName: "B", role: "editor", externalSubject: "sub-1" }),
        "external_subject_taken",
      );
    });

    it("allows several members with a null email", async () => {
      await store.members.create({ email: null, displayName: "One", role: "owner" });
      await store.members.create({ email: null, displayName: "Two", role: "editor" });
      expect(await store.members.list()).toHaveLength(2);
    });

    it("update changes fields; unknown id → null; email collision → email_taken", async () => {
      await owner();
      const m = await store.members.create({ email: "e@example.com", displayName: "E", role: "editor" });
      const updated = await store.members.update(m.id, {
        displayName: "Edited",
        role: "commenter",
        passwordHash: "h2",
        email: "New@Example.com",
      });
      expect(updated).toMatchObject({
        id: m.id,
        displayName: "Edited",
        role: "commenter",
        passwordHash: "h2",
        email: "new@example.com",
      });
      expect(await store.members.get(m.id)).toEqual(updated);
      expect(await store.members.update("nope", { displayName: "x" })).toBeNull();
      await expectConflict(store.members.update(m.id, { email: "OWNER@example.com" }), "email_taken");
    });

    it("demoting the last active owner → last_owner", async () => {
      const o = await owner();
      await expectConflict(store.members.update(o.id, { role: "editor" }), "last_owner");
      expect((await store.members.get(o.id))?.role).toBe("owner");
    });

    it("disabling the last active owner → last_owner", async () => {
      const o = await owner();
      await expectConflict(store.members.update(o.id, { disabledAt: Date.now() }), "last_owner");
      expect((await store.members.get(o.id))?.disabledAt).toBeNull();
    });

    it("demoting an owner is fine when another active owner exists", async () => {
      const o1 = await owner("o1@example.com");
      await owner("o2@example.com");
      const r = await store.members.update(o1.id, { role: "editor" });
      expect(r?.role).toBe("editor");
    });

    it("a disabled second owner does not count as another active owner", async () => {
      const o1 = await owner("o1@example.com");
      const o2 = await owner("o2@example.com");
      await store.members.update(o2.id, { disabledAt: Date.now() });
      await expectConflict(store.members.update(o1.id, { role: "commenter" }), "last_owner");
    });

    it("countCredentialedOwners ignores a null-password owner and non-owners", async () => {
      await store.members.create({ email: null, displayName: "Local", role: "owner", passwordHash: null });
      expect(await store.members.countCredentialedOwners()).toBe(0);
      await store.members.create({ email: "ed@example.com", displayName: "Ed", role: "editor", passwordHash: "h" });
      expect(await store.members.countCredentialedOwners()).toBe(0);
      await owner();
      expect(await store.members.countCredentialedOwners()).toBe(1);
      await store.members.create({ email: "sso@example.com", displayName: "S", role: "owner", externalSubject: "s" });
      expect(await store.members.countCredentialedOwners()).toBe(2);
    });
  });

  // ---- invites ----

  describe("invites", () => {
    it("create, getByTokenHash, revoke once, list", async () => {
      const o = await owner();
      const now = Date.now();
      const inv = await store.invites.create({
        tokenHash: "inv-1",
        email: "Guest@Example.com",
        role: "editor",
        createdBy: o.id,
        expiresAt: now + DAY,
      });
      expect(inv).toMatchObject({
        tokenHash: "inv-1",
        email: "guest@example.com",
        role: "editor",
        createdBy: o.id,
        acceptedAt: null,
        acceptedBy: null,
        revokedAt: null,
      });
      expect(await store.invites.getByTokenHash("inv-1")).toEqual(inv);
      expect(await store.invites.getByTokenHash("nope")).toBeNull();

      const inv2 = await store.invites.create({
        tokenHash: "inv-2",
        email: null,
        role: "commenter",
        createdBy: o.id,
        expiresAt: now + DAY,
      });
      expect((await store.invites.list()).map((i) => i.id)).toEqual([inv.id, inv2.id]);

      expect(await store.invites.revoke(inv.id, now)).toBe(true);
      expect(await store.invites.revoke(inv.id, now + 1)).toBe(false);
      expect(await store.invites.revoke("nope", now)).toBe(false);
      expect((await store.invites.getByTokenHash("inv-1"))?.revokedAt).toBe(now);
    });

    it("an invite for owner role is rejected by the schema", async () => {
      const o = await owner();
      await expect(
        store.invites.create({
          tokenHash: "inv-x",
          email: null,
          role: "owner" as never,
          createdBy: o.id,
          expiresAt: Date.now() + DAY,
        }),
      ).rejects.toThrow();
    });
  });

  // ---- sessions ----

  describe("sessions", () => {
    it("create/get/touch/revoke/revokeAllForMember/deleteExpired", async () => {
      const o = await owner();
      const now = Date.now();
      const s1 = await store.sessions.create({ ...sessionInput("s1", now), memberId: o.id });
      expect(s1).toMatchObject({ tokenHash: "s1", memberId: o.id, csrf: "csrf-s1", revokedAt: null, userAgent: "vitest" });
      expect(s1.lastSeenAt).toBe(s1.createdAt);
      expect(await store.sessions.getByTokenHash("s1")).toEqual(s1);
      expect(await store.sessions.getByTokenHash("nope")).toBeNull();

      await store.sessions.touch(s1.id, now + 1000);
      expect((await store.sessions.getByTokenHash("s1"))?.lastSeenAt).toBe(now + 1000);

      expect(await store.sessions.revoke(s1.id, now + 2000)).toBe(true);
      expect(await store.sessions.revoke(s1.id, now + 3000)).toBe(false);
      // Revoked rows are still returned: the caller decides.
      expect((await store.sessions.getByTokenHash("s1"))?.revokedAt).toBe(now + 2000);

      await store.sessions.create({ ...sessionInput("s2", now), memberId: o.id });
      await store.sessions.create({ ...sessionInput("s3", now), memberId: o.id });
      expect(await store.sessions.revokeAllForMember(o.id, now + 4000)).toBe(2);
      expect(await store.sessions.revokeAllForMember(o.id, now + 5000)).toBe(0);

      // Fresh: unexpired and recently revoked rows survive.
      expect(await store.sessions.deleteExpired(now)).toBe(0);
      const expired = await store.sessions.create({ tokenHash: "s4", memberId: o.id, csrf: "c", expiresAt: now - 1, userAgent: null });
      expect(await store.sessions.getByTokenHash("s4")).toEqual(expired);
      expect(await store.sessions.deleteExpired(now)).toBe(1);
      expect(await store.sessions.getByTokenHash("s4")).toBeNull();
      // Long-lived sessions: one revoked > 30 days before the sweep (swept), one revoked recently (kept).
      const oldRevoked = await store.sessions.create({ tokenHash: "s5", memberId: o.id, csrf: "c", expiresAt: now + 100 * DAY, userAgent: null });
      const newRevoked = await store.sessions.create({ tokenHash: "s6", memberId: o.id, csrf: "c", expiresAt: now + 100 * DAY, userAgent: null });
      await store.sessions.revoke(oldRevoked.id, now);
      await store.sessions.revoke(newRevoked.id, now + 10 * DAY);
      // s1..s3 expired (now + 1 day) and s5 revoked 31 days earlier → 4 rows.
      expect(await store.sessions.deleteExpired(now + 31 * DAY)).toBe(4);
      expect(await store.sessions.getByTokenHash("s5")).toBeNull();
      expect((await store.sessions.getByTokenHash("s6"))?.id).toBe(newRevoked.id);
    });
  });

  // ---- agents ----

  describe("agents", () => {
    it("ids are agent-<lower ulid>; get/list", async () => {
      const o = await owner();
      const a = await store.agents.create({ name: "Scout", role: "reader", worksFor: o.id, createdBy: o.id });
      expect(a.id).toMatch(/^agent-[0-9a-hjkmnp-tv-z]{26}$/);
      expect(a).toMatchObject({ name: "Scout", role: "reader", worksFor: o.id, createdBy: o.id, disabledAt: null });
      expect(await store.agents.get(a.id)).toEqual(a);
      expect(await store.agents.get("agent-nope")).toBeNull();
      const b = await store.agents.create({ name: "Other", role: "collaborator", worksFor: null, createdBy: o.id });
      expect((await store.agents.list()).map((x) => x.id)).toEqual([a.id, b.id]);
    });

    it("duplicate active name → agent_name_taken; allowed once the first is disabled", async () => {
      const o = await owner();
      const a = await store.agents.create({ name: "Bot", role: "reviewer", worksFor: null, createdBy: o.id });
      await expectConflict(
        store.agents.create({ name: "Bot", role: "reader", worksFor: null, createdBy: o.id }),
        "agent_name_taken",
      );
      const disabled = await store.agents.update(a.id, { disabledAt: Date.now() });
      expect(disabled?.disabledAt).not.toBeNull();
      const b = await store.agents.create({ name: "Bot", role: "reader", worksFor: null, createdBy: o.id });
      expect(b.id).not.toBe(a.id);
      // Re-enabling the first would collide with the active one.
      await expectConflict(store.agents.update(a.id, { disabledAt: null }), "agent_name_taken");
    });

    it("update fields; unknown id → null", async () => {
      const o = await owner();
      const a = await store.agents.create({ name: "A", role: "reader", worksFor: null, createdBy: o.id });
      const u = await store.agents.update(a.id, { name: "B", role: "collaborator", worksFor: o.id });
      expect(u).toMatchObject({ id: a.id, name: "B", role: "collaborator", worksFor: o.id });
      expect(await store.agents.update("agent-nope", { name: "x" })).toBeNull();
    });
  });

  // ---- tokens ----

  describe("tokens", () => {
    it("CHECK: a pat with an agentId (or no member) is rejected", async () => {
      const o = await owner();
      const a = await store.agents.create({ name: "A", role: "reader", worksFor: null, createdBy: o.id });
      const base = { tokenHash: "t", prefix: "dm_pat_xxxxx", name: "n", createdBy: o.id, expiresAt: null };
      await expect(store.tokens.create({ ...base, kind: "pat", memberId: o.id, agentId: a.id })).rejects.toThrow();
      await expect(store.tokens.create({ ...base, kind: "pat", memberId: null, agentId: null })).rejects.toThrow();
      await expect(store.tokens.create({ ...base, kind: "agent", memberId: o.id, agentId: null })).rejects.toThrow();
      expect(await store.tokens.list()).toEqual([]);
    });

    it("getByHash, list filters, revoke, touch", async () => {
      const o = await owner();
      const a = await store.agents.create({ name: "A", role: "reader", worksFor: null, createdBy: o.id });
      const pat = await store.tokens.create({
        kind: "pat",
        tokenHash: "h-pat",
        prefix: "dm_pat_aaaaa",
        name: "laptop",
        memberId: o.id,
        agentId: null,
        createdBy: o.id,
        expiresAt: null,
      });
      const agt = await store.tokens.create({
        kind: "agent",
        tokenHash: "h-agt",
        prefix: "dm_agt_bbbbb",
        name: "ci",
        memberId: null,
        agentId: a.id,
        createdBy: o.id,
        expiresAt: Date.now() + DAY,
      });
      expect(pat).toMatchObject({ kind: "pat", memberId: o.id, agentId: null, lastUsedAt: null, revokedAt: null });
      expect(await store.tokens.getByHash("h-agt")).toEqual(agt);
      expect(await store.tokens.getByHash("nope")).toBeNull();

      expect((await store.tokens.list()).map((t) => t.id)).toEqual([pat.id, agt.id]);
      expect((await store.tokens.list({ memberId: o.id })).map((t) => t.id)).toEqual([pat.id]);
      expect((await store.tokens.list({ agentId: a.id })).map((t) => t.id)).toEqual([agt.id]);
      expect(await store.tokens.list({ agentId: "agent-none" })).toEqual([]);

      await store.tokens.touch(pat.id, 1234);
      expect((await store.tokens.getByHash("h-pat"))?.lastUsedAt).toBe(1234);

      expect(await store.tokens.revoke(agt.id, 99)).toBe(true);
      expect(await store.tokens.revoke(agt.id, 100)).toBe(false);
      expect(await store.tokens.revoke("nope", 100)).toBe(false);
      expect((await store.tokens.getByHash("h-agt"))?.revokedAt).toBe(99);
    });
  });

  // ---- workspaces ----

  describe("workspaces", () => {
    it("create/get/getByName/list; duplicate name (any case) → workspace_name_taken", async () => {
      const w = await store.workspaces.create({ name: "Docs", store: "temp:", source: "created", createdBy: null });
      expect(isValidWorkspaceId(w.id)).toBe(true);
      expect(w).toMatchObject({ name: "Docs", store: "temp:", source: "created", createdBy: null });
      expect(await store.workspaces.get(w.id)).toEqual(w);
      expect(await store.workspaces.get("nope")).toBeNull();
      expect(await store.workspaces.getByName("docs")).toEqual(w);
      expect(await store.workspaces.getByName("missing")).toBeNull();
      await expectConflict(
        store.workspaces.create({ name: "DOCS", store: "temp:", source: "created", createdBy: null }),
        "workspace_name_taken",
      );
      const w2 = await store.workspaces.create({ name: "Other", store: "file:/x", source: "config", createdBy: null });
      expect((await store.workspaces.list()).map((x) => x.id)).toEqual([w.id, w2.id]);
    });

    it("ensureByName creates, then returns the same id and updates store/source", async () => {
      const a = await store.workspaces.ensureByName({ name: "Team", store: "file:/a", source: "config", createdBy: null });
      const b = await store.workspaces.ensureByName({ name: "Team", store: "file:/a", source: "config", createdBy: null });
      expect(b).toEqual(a);
      const c = await store.workspaces.ensureByName({ name: "team", store: "file:/b", source: "config", createdBy: null });
      expect(c.id).toBe(a.id);
      expect(c.store).toBe("file:/b");
      expect(await store.workspaces.get(a.id)).toEqual(c);

      const created = await store.workspaces.create({ name: "Made", store: "temp:", source: "created", createdBy: null });
      const adopted = await store.workspaces.ensureByName({ name: "Made", store: "temp:", source: "config", createdBy: null });
      expect(adopted.id).toBe(created.id);
      expect(adopted.source).toBe("config");
      expect((await store.workspaces.get(created.id))?.source).toBe("config");
      expect(await store.workspaces.list()).toHaveLength(2);
    });
  });

  // ---- activity ----

  describe("activity", () => {
    it("append/list with afterSeq (exclusive), limit and workspace filter; detail round-trips", async () => {
      const r1 = await store.activity.append({
        actorId: "m1",
        actorKind: "member",
        action: "auth.setup_claimed",
        detail: { nested: { a: [1, "two", null] }, ok: true },
        at: 1000,
      });
      expect(r1).toEqual({
        seq: r1.seq,
        at: 1000,
        actorId: "m1",
        actorKind: "member",
        action: "auth.setup_claimed",
        workspaceId: null,
        path: null,
        detail: { nested: { a: [1, "two", null] }, ok: true },
      });
      const r2 = await store.activity.append({ actorId: null, actorKind: "system", action: "x.y", workspaceId: "W1", path: "a.md" });
      const r3 = await store.activity.append({ actorId: "agent-1", actorKind: "agent", action: "x.z", workspaceId: "W2" });
      expect(r2.seq).toBeGreaterThan(r1.seq);
      expect(r3.seq).toBeGreaterThan(r2.seq);
      expect(r2.detail).toBeNull();
      expect(typeof r2.at).toBe("number");

      expect((await store.activity.list({ limit: 10 })).map((r) => r.seq)).toEqual([r1.seq, r2.seq, r3.seq]);
      expect((await store.activity.list({ limit: 10, afterSeq: r1.seq })).map((r) => r.seq)).toEqual([r2.seq, r3.seq]);
      expect((await store.activity.list({ limit: 1 })).map((r) => r.seq)).toEqual([r1.seq]);
      // limit clamps to at least 1.
      expect(await store.activity.list({ limit: 0 })).toHaveLength(1);
      expect((await store.activity.list({ limit: 10, workspaceId: "W1" })).map((r) => r.seq)).toEqual([r2.seq]);
      expect((await store.activity.list({ limit: 10 }))[0]).toEqual(r1);
    });

    it("limit clamps to 1000", async () => {
      for (let i = 0; i < 1005; i += 1) {
        await store.activity.append({ actorId: null, actorKind: "system", action: "bulk" });
      }
      expect(await store.activity.list({ limit: 5000 })).toHaveLength(1000);
    });
  });

  // ---- kv ----

  describe("kv", () => {
    it("put null-version, conflict on second null put, CAS update, stale version, delete", async () => {
      expect(await store.kv.get("ns", "k")).toBeNull();
      const v1 = await store.kv.put("ns", "k", "one", null);
      expect(v1).toMatchObject({ namespace: "ns", key: "k", value: "one", version: 1 });
      await expectConflict(store.kv.put("ns", "k", "again", null), "kv_version");
      const v2 = await store.kv.put("ns", "k", "two", 1);
      expect(v2).toMatchObject({ value: "two", version: 2 });
      await expectConflict(store.kv.put("ns", "k", "stale", 1), "kv_version");
      await expectConflict(store.kv.put("ns", "absent", "x", 1), "kv_version");
      expect(await store.kv.get("ns", "k")).toEqual(v2);
      expect(await store.kv.delete("ns", "k")).toBe(true);
      expect(await store.kv.delete("ns", "k")).toBe(false);
      expect(await store.kv.get("ns", "k")).toBeNull();
    });
  });

  // ---- compound: ensureLocalOwner ----

  it("ensureLocalOwner is idempotent", async () => {
    const a = await store.ensureLocalOwner("Local owner");
    const b = await store.ensureLocalOwner("Someone else");
    expect(b.id).toBe(a.id);
    expect(a).toMatchObject({ email: null, displayName: "Local owner", role: "owner", passwordHash: null });
    expect(await store.members.list()).toHaveLength(1);
  });

  // ---- compound: claimOwner ----

  describe("claimOwner", () => {
    const claim = (now: number, overrides: { hash?: string; email?: string } = {}) =>
      store.claimOwner({
        setupTokenHash: overrides.hash ?? "setup-hash",
        now,
        member: { email: overrides.email ?? "Boss@Example.com", displayName: "Boss", passwordHash: "pw" },
        session: sessionInput(`sess-${overrides.email ?? "boss"}`, now),
      });

    it("creates the owner and a session, and deletes the setup row; replay → invalid_setup_token", async () => {
      const now = Date.now();
      await putSetup("setup-hash", now + 60_000);
      const r = await claim(now);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.member).toMatchObject({ email: "boss@example.com", role: "owner", passwordHash: "pw", displayName: "Boss" });
      expect(r.session.memberId).toBe(r.member.id);
      expect(await store.sessions.getByTokenHash(r.session.tokenHash)).toEqual(r.session);
      expect(await store.kv.get(KV_INSTALL, "setup")).toBeNull();
      expect(await store.members.countCredentialedOwners()).toBe(1);

      expect(await claim(now)).toEqual({ ok: false, error: "invalid_setup_token" });
    });

    it("wrong hash, expired, or no setup row → invalid_setup_token with no writes", async () => {
      const now = Date.now();
      expect(await claim(now)).toEqual({ ok: false, error: "invalid_setup_token" });
      await putSetup("setup-hash", now);
      expect(await claim(now)).toEqual({ ok: false, error: "invalid_setup_token" });
      await store.kv.delete(KV_INSTALL, "setup");
      await putSetup("setup-hash", now + 60_000);
      expect(await claim(now, { hash: "wrong" })).toEqual({ ok: false, error: "invalid_setup_token" });
      expect(await store.members.list()).toEqual([]);
      expect(await store.kv.get(KV_INSTALL, "setup")).not.toBeNull();
    });

    it("upgrades the credential-less local owner in place (same id)", async () => {
      const now = Date.now();
      const local = await store.ensureLocalOwner("Local");
      await putSetup("setup-hash", now + 60_000);
      const r = await claim(now);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.member.id).toBe(local.id);
      expect(r.member).toMatchObject({ email: "boss@example.com", displayName: "Boss", passwordHash: "pw", role: "owner" });
      expect(await store.members.list()).toHaveLength(1);
    });

    it("a credentialed owner already present → already_claimed, setup row kept", async () => {
      const now = Date.now();
      await owner();
      await putSetup("setup-hash", now + 60_000);
      expect(await claim(now)).toEqual({ ok: false, error: "already_claimed" });
      expect(await store.kv.get(KV_INSTALL, "setup")).not.toBeNull();
    });

    it("email used by another member → email_taken, nothing written", async () => {
      const now = Date.now();
      const local = await store.ensureLocalOwner("Local");
      await store.members.create({ email: "boss@example.com", displayName: "Ed", role: "editor" });
      await putSetup("setup-hash", now + 60_000);
      expect(await claim(now)).toEqual({ ok: false, error: "email_taken" });
      expect(await store.members.get(local.id)).toEqual(local);
      expect(await store.kv.get(KV_INSTALL, "setup")).not.toBeNull();
      expect(await store.sessions.getByTokenHash("sess-boss")).toBeNull();
    });
  });

  // ---- compound: acceptInvite ----

  describe("acceptInvite", () => {
    async function invite(tokenHash: string, opts: { email?: string | null; expiresAt?: number } = {}) {
      const creator = (await store.members.getByEmail("owner@example.com")) ?? (await owner());
      return store.invites.create({
        tokenHash,
        email: opts.email === undefined ? null : opts.email,
        role: "commenter",
        createdBy: creator.id,
        expiresAt: opts.expiresAt ?? Date.now() + DAY,
      });
    }
    const accept = (tokenHash: string, email: string, now = Date.now()) =>
      store.acceptInvite({
        inviteTokenHash: tokenHash,
        now,
        member: { email, displayName: "Guest", passwordHash: "pw" },
        session: sessionInput(`sess-${tokenHash}-${email}`, now),
      });

    it("creates the member with the invite's role, marks it accepted, creates the session", async () => {
      const inv = await invite("i1", { email: "guest@example.com" });
      const now = Date.now();
      const r = await accept("i1", "GUEST@example.com", now);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.member).toMatchObject({ email: "guest@example.com", role: "commenter", passwordHash: "pw" });
      expect(r.invite).toMatchObject({ id: inv.id, acceptedAt: now, acceptedBy: r.member.id });
      expect(r.session.memberId).toBe(r.member.id);
      expect(await store.invites.getByTokenHash("i1")).toEqual(r.invite);
      expect(await store.sessions.getByTokenHash(r.session.tokenHash)).toEqual(r.session);
      // Reuse → invalid_invite; an accepted invite cannot be revoked.
      expect(await accept("i1", "other@example.com")).toEqual({ ok: false, error: "invalid_invite" });
      expect(await store.invites.revoke(inv.id, Date.now())).toBe(false);
    });

    it("unknown, expired, revoked and mismatched invites are refused", async () => {
      expect(await accept("missing", "a@example.com")).toEqual({ ok: false, error: "invalid_invite" });

      await invite("old", { expiresAt: Date.now() - 1 });
      expect(await accept("old", "a@example.com")).toEqual({ ok: false, error: "invite_expired" });

      const rev = await invite("rev");
      await store.invites.revoke(rev.id, Date.now());
      expect(await accept("rev", "a@example.com")).toEqual({ ok: false, error: "invalid_invite" });

      await invite("pinned", { email: "pinned@example.com" });
      expect(await accept("pinned", "someone@example.com")).toEqual({ ok: false, error: "email_mismatch" });

      expect((await store.members.list()).map((m) => m.email)).toEqual(["owner@example.com"]);
    });

    it("an email that is already a member → email_taken with no partial writes", async () => {
      await store.members.create({ email: "taken@example.com", displayName: "T", role: "editor" });
      const inv = await invite("i-taken");
      const before = await store.members.list();
      expect(await accept("i-taken", "Taken@example.com")).toEqual({ ok: false, error: "email_taken" });
      expect(await store.invites.getByTokenHash("i-taken")).toEqual(inv);
      expect((await store.invites.getByTokenHash("i-taken"))?.acceptedAt).toBeNull();
      expect(await store.members.list()).toEqual(before);
      expect(await store.sessions.getByTokenHash("sess-i-taken-Taken@example.com")).toBeNull();
    });
  });

  // ---- compound: createAgentWithToken ----

  it("createAgentWithToken returns linked rows; a name clash writes neither", async () => {
    const o = await owner();
    const { agent, token } = await store.createAgentWithToken({
      agent: { name: "Helper", role: "reviewer", worksFor: o.id, createdBy: o.id },
      token: { tokenHash: "agt-h", prefix: "dm_agt_ccccc", name: "first", createdBy: o.id, expiresAt: null },
    });
    expect(agent.id).toMatch(/^agent-[0-9a-hjkmnp-tv-z]{26}$/);
    expect(token).toMatchObject({ kind: "agent", agentId: agent.id, memberId: null, tokenHash: "agt-h" });
    expect(await store.agents.get(agent.id)).toEqual(agent);
    expect(await store.tokens.getByHash("agt-h")).toEqual(token);

    await expectConflict(
      store.createAgentWithToken({
        agent: { name: "Helper", role: "reader", worksFor: null, createdBy: o.id },
        token: { tokenHash: "agt-h2", prefix: "dm_agt_ddddd", name: "x", createdBy: o.id, expiresAt: null },
      }),
      "agent_name_taken",
    );
    expect(await store.tokens.getByHash("agt-h2")).toBeNull();
    expect(await store.agents.list()).toHaveLength(1);
  });

  // ---- registrations ----

  describe("registrations", () => {
    const ask = (email: string, over: Partial<Parameters<MetaStore["requestRegistration"]>[0]> = {}) =>
      store.requestRegistration({
        now: 1000, code: "CODE-1", member: { email, displayName: " Ada ", passwordHash: "hash-1" },
        emailVerified: false, maxPending: 10, expireBefore: 0, ...over,
      });

    it("records a normalised request that is not a member", async () => {
      const r = await ask(" Ada@Example.com ");
      expect(r).toMatchObject({
        ok: true, created: true,
        registration: { code: "CODE-1", email: "ada@example.com", displayName: "Ada", passwordHash: "hash-1", externalSubject: null, emailVerified: false, createdAt: 1000 },
      });
      expect(await store.members.list()).toEqual([]);
    });

    it("keeps every request for an email, each with its own credential; approving one deletes the rest", async () => {
      await ask("ada@example.com");
      const second = await ask("ADA@example.com", { code: "CODE-2", member: { email: "ADA@example.com", displayName: "Ada", passwordHash: "hash-2" } });
      if (!second.ok) throw new Error(second.error);
      expect(second.created).toBe(true);
      expect((await store.registrations.list()).map((r) => [r.code, r.passwordHash])).toEqual([["CODE-1", "hash-1"], ["CODE-2", "hash-2"]]);
      expect(await store.approveRegistration({ id: second.registration.id, role: "editor", now: 2000 })).toMatchObject({ ok: true, member: { passwordHash: "hash-2" } });
      expect(await store.registrations.list()).toEqual([]);
    });

    it("an external subject gets its own request back, even when full, and never someone else's", async () => {
      const as = (externalSubject: string, code: string, maxPending = 10) =>
        ask("ada@example.com", { code, maxPending, member: { email: "ada@example.com", displayName: "Ada", externalSubject } });
      await as("x#1", "CODE-1");
      expect(await as("x#2", "CODE-2")).toMatchObject({ created: true, registration: { code: "CODE-2" } });
      expect(await as("x#1", "CODE-3", 1)).toMatchObject({ created: false, registration: { code: "CODE-1", externalSubject: "x#1" } });
    });

    it("refuses a member's email, and answers full before looking at the email", async () => {
      await owner("owner@example.com");
      expect(await ask("Owner@example.com")).toEqual({ ok: false, error: "already_member" });
      await ask("ada@example.com");
      for (const email of ["owner@example.com", "ada@example.com", "new@example.com"]) {
        expect(await ask(email, { maxPending: 1 }), email).toEqual({ ok: false, error: "full" });
      }
    });

    it("drops requests older than expireBefore", async () => {
      await ask("old@example.com");
      expect((await ask("new@example.com", { now: 5000, expireBefore: 1001, maxPending: 1 })).ok).toBe(true);
      expect((await store.registrations.list()).map((r) => r.email)).toEqual(["new@example.com"]);
    });

    it("approve creates the member with its credential and deletes the request; it works once", async () => {
      const r = await ask("ada@example.com", { member: { email: "ada@example.com", displayName: "Ada", externalSubject: "oidc:x#1" } });
      if (!r.ok) throw new Error(r.error);
      const done = await store.approveRegistration({ id: r.registration.id, role: "editor", now: 2000 });
      expect(done).toMatchObject({ ok: true, member: { email: "ada@example.com", role: "editor", externalSubject: "oidc:x#1", passwordHash: null, createdAt: 2000 } });
      expect(await store.registrations.list()).toEqual([]);
      expect(await store.approveRegistration({ id: r.registration.id, role: "editor", now: 2000 })).toEqual({ ok: false, error: "not_found" });
    });

    it("accepting an invite clears that person's request", async () => {
      const o = await owner();
      await ask("ada@example.com");
      await store.invites.create({ tokenHash: "inv", email: null, role: "commenter", createdBy: o.id, expiresAt: 9000 });
      const r = await store.acceptInvite({
        inviteTokenHash: "inv", now: 2000,
        member: { email: "ada@example.com", displayName: "Ada", passwordHash: "hash-3" },
        session: sessionInput("s1"),
      });
      expect(r.ok).toBe(true);
      expect(await store.registrations.list()).toEqual([]);
    });

    it("remove returns the row once", async () => {
      const r = await ask("ada@example.com");
      if (!r.ok) throw new Error(r.error);
      expect(await store.registrations.remove(r.registration.id)).toEqual(r.registration);
      expect(await store.registrations.remove(r.registration.id)).toBeNull();
    });
  });

  it("calls after close() throw", async () => {
    await store.close();
    await expect(store.members.list()).rejects.toThrow();
    await expect(store.install.id()).rejects.toThrow();
  });
});
