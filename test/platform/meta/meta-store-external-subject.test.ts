// Phase 6 contracts: MetaStore external-subject operations (getByExternalSubject, update with
// externalSubject, claimOwner / acceptInvite with an external credential), SQLite :memory:.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  KV_INSTALL,
  MetaConflictError,
  type MetaConflictReason,
  type MetaStore,
  type NewCredentialedMember,
  type NewSession,
} from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";

const DAY = 24 * 60 * 60 * 1000;
const SUB = "oidc:https://id.example.com#user-1";

async function expectConflict(p: Promise<unknown>, reason: MetaConflictReason): Promise<void> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(MetaConflictError);
  expect((err as MetaConflictError).reason).toBe(reason);
}

function sessionInput(tokenHash: string, now = Date.now()): Omit<NewSession, "memberId"> {
  return { tokenHash, csrf: `csrf-${tokenHash}`, expiresAt: now + DAY, userAgent: "vitest" };
}

let store: MetaStore;

beforeEach(async () => {
  store = await openSqliteMetaStore(":memory:");
});

afterEach(async () => {
  await store.close().catch(() => undefined);
});

async function putSetup(hash: string, expiresAt: number) {
  await store.kv.put(KV_INSTALL, "setup", JSON.stringify({ hash, expiresAt }), null);
}

describe("members.getByExternalSubject", () => {
  it("finds an exact match only (disabled members too)", async () => {
    const m = await store.members.create({ email: "a@example.com", displayName: "A", role: "editor", externalSubject: SUB });
    expect((await store.members.getByExternalSubject(SUB))?.id).toBe(m.id);
    expect(await store.members.getByExternalSubject(SUB.slice(0, -1))).toBeNull();
    expect(await store.members.getByExternalSubject("oidc:https://id.example.com#")).toBeNull();
    expect(await store.members.getByExternalSubject(SUB.toUpperCase())).toBeNull();
    expect(await store.members.getByExternalSubject("")).toBeNull();
    await store.members.update(m.id, { disabledAt: Date.now() });
    expect((await store.members.getByExternalSubject(SUB))?.disabledAt).not.toBeNull();
  });
});

describe("members.update externalSubject", () => {
  it("sets and clears it; a clash → external_subject_taken", async () => {
    const a = await store.members.create({ email: "a@example.com", displayName: "A", role: "editor", passwordHash: "h" });
    const b = await store.members.create({ email: "b@example.com", displayName: "B", role: "editor", passwordHash: "h" });
    expect((await store.members.update(a.id, { externalSubject: SUB }))?.externalSubject).toBe(SUB);
    expect((await store.members.getByExternalSubject(SUB))?.id).toBe(a.id);
    await expectConflict(store.members.update(b.id, { externalSubject: SUB }), "external_subject_taken");
    expect((await store.members.get(b.id))?.externalSubject).toBeNull();
    expect((await store.members.update(a.id, { externalSubject: null }))?.externalSubject).toBeNull();
    expect(await store.members.getByExternalSubject(SUB)).toBeNull();
    expect((await store.members.update(b.id, { externalSubject: SUB }))?.externalSubject).toBe(SUB);
  });

  it("a clash rolls back the other fields of the same patch", async () => {
    await store.members.create({ email: "a@example.com", displayName: "A", role: "editor", externalSubject: SUB });
    const b = await store.members.create({ email: "b@example.com", displayName: "B", role: "editor", passwordHash: "h" });
    await expectConflict(store.members.update(b.id, { displayName: "Renamed", externalSubject: SUB }), "external_subject_taken");
    expect((await store.members.get(b.id))?.displayName).toBe("B");
  });
});

describe("members.linkExternalSubject (compare-and-set)", () => {
  const OTHER = "oidc:https://id.example.com#user-2";
  const FOREIGN = "workos:client_1#user_9";

  it("sets the subject only while it still holds the expected value", async () => {
    const m = await store.members.create({ email: "m@x.io", displayName: "M", role: "editor", passwordHash: "scrypt$x" });
    expect((await store.members.linkExternalSubject(m.id, null, SUB))?.externalSubject).toBe(SUB);
    // A second writer that also read null loses, and the first link stands.
    expect(await store.members.linkExternalSubject(m.id, null, OTHER)).toBeNull();
    expect((await store.members.get(m.id))?.externalSubject).toBe(SUB);
    // A writer that read the current value wins.
    expect((await store.members.linkExternalSubject(m.id, SUB, OTHER))?.externalSubject).toBe(OTHER);
    expect((await store.members.get(m.id))?.passwordHash).toBe("scrypt$x");
  });

  it("replaces a foreign-namespace subject when that is what was read", async () => {
    const m = await store.members.create({ email: "m@x.io", displayName: "M", role: "editor", externalSubject: FOREIGN });
    expect(await store.members.linkExternalSubject(m.id, null, SUB)).toBeNull();
    expect((await store.members.linkExternalSubject(m.id, FOREIGN, SUB))?.externalSubject).toBe(SUB);
  });

  it("an unknown id → null; a subject held by another member → external_subject_taken", async () => {
    expect(await store.members.linkExternalSubject("01UNKNOWN", null, SUB)).toBeNull();
    await store.members.create({ email: "a@x.io", displayName: "A", role: "editor", externalSubject: SUB });
    const b = await store.members.create({ email: "b@x.io", displayName: "B", role: "editor", passwordHash: "scrypt$x" });
    await expectConflict(store.members.linkExternalSubject(b.id, null, SUB), "external_subject_taken");
    expect((await store.members.get(b.id))?.externalSubject).toBeNull();
  });
});

describe("claimOwner with an external subject", () => {
  const claim = (now: number, member: NewCredentialedMember) =>
    store.claimOwner({ setupTokenHash: "setup-hash", now, member, session: sessionInput("sess-owner", now) });

  it("creates a credentialed owner", async () => {
    const now = Date.now();
    await putSetup("setup-hash", now + 60_000);
    const r = await claim(now, { email: "Boss@Example.com", displayName: "Boss", externalSubject: SUB });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.member).toMatchObject({ email: "boss@example.com", role: "owner", passwordHash: null, externalSubject: SUB });
    expect(await store.members.countCredentialedOwners()).toBe(1);
    expect(await store.kv.get(KV_INSTALL, "setup")).toBeNull();
  });

  it("upgrades the credential-less local owner in place", async () => {
    const local = await store.ensureLocalOwner("Local owner");
    const now = Date.now();
    await putSetup("setup-hash", now + 60_000);
    const r = await claim(now, { email: "boss@example.com", displayName: "Boss", externalSubject: SUB });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.member).toMatchObject({ id: local.id, email: "boss@example.com", displayName: "Boss", externalSubject: SUB, passwordHash: null });
    expect(await store.members.list()).toHaveLength(1);
    expect(await store.members.countCredentialedOwners()).toBe(1);
  });

  it("a subject clash leaves the setup row and owner count unchanged (insert path)", async () => {
    await store.members.create({ email: "e@example.com", displayName: "E", role: "editor", externalSubject: SUB });
    const now = Date.now();
    await putSetup("setup-hash", now + 60_000);
    await expectConflict(claim(now, { email: "boss@example.com", displayName: "Boss", externalSubject: SUB }), "external_subject_taken");
    expect(await store.kv.get(KV_INSTALL, "setup")).not.toBeNull();
    expect(await store.members.countCredentialedOwners()).toBe(0);
    expect(await store.members.getByEmail("boss@example.com")).toBeNull();
    expect(await store.sessions.getByTokenHash("sess-owner")).toBeNull();
  });

  it("a subject clash on the upgrade path rolls back too", async () => {
    const local = await store.ensureLocalOwner("Local owner");
    await store.members.create({ email: "e@example.com", displayName: "E", role: "editor", externalSubject: SUB });
    const now = Date.now();
    await putSetup("setup-hash", now + 60_000);
    await expectConflict(claim(now, { email: "boss@example.com", displayName: "Boss", externalSubject: SUB }), "external_subject_taken");
    expect(await store.kv.get(KV_INSTALL, "setup")).not.toBeNull();
    expect(await store.members.countCredentialedOwners()).toBe(0);
    expect(await store.members.get(local.id)).toMatchObject({ email: null, displayName: "Local owner", externalSubject: null });
  });

  it("the builtin password path still works", async () => {
    const now = Date.now();
    await putSetup("setup-hash", now + 60_000);
    const r = await claim(now, { email: "boss@example.com", displayName: "Boss", passwordHash: "pw" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.member).toMatchObject({ passwordHash: "pw", externalSubject: null, role: "owner" });
  });

  it.each([
    ["no credential", { email: "b@example.com", displayName: "B" }],
    ["both credentials", { email: "b@example.com", displayName: "B", passwordHash: "pw", externalSubject: SUB }],
    ["empty subject", { email: "b@example.com", displayName: "B", externalSubject: "" }],
    ["empty password", { email: "b@example.com", displayName: "B", passwordHash: "" }],
  ])("throws TypeError for %s, before touching the setup row", async (_label, member) => {
    const now = Date.now();
    await putSetup("setup-hash", now + 60_000);
    await expect(claim(now, member as unknown as NewCredentialedMember)).rejects.toThrow(TypeError);
    await expect(claim(now, member as unknown as NewCredentialedMember)).rejects.toThrow("member needs exactly one credential");
    expect(await store.kv.get(KV_INSTALL, "setup")).not.toBeNull();
    expect(await store.members.list()).toHaveLength(0);
  });
});

describe("acceptInvite with an external subject", () => {
  async function invite(tokenHash: string) {
    const creator = (await store.members.getByEmail("owner@example.com"))
      ?? (await store.members.create({ email: "owner@example.com", displayName: "Owner", role: "owner", passwordHash: "h" }));
    return store.invites.create({ tokenHash, email: null, role: "commenter", createdBy: creator.id, expiresAt: Date.now() + DAY });
  }
  const accept = (tokenHash: string, member: NewCredentialedMember, now = Date.now()) =>
    store.acceptInvite({ inviteTokenHash: tokenHash, now, member, session: sessionInput(`sess-${tokenHash}`, now) });

  it("creates the member with passwordHash null", async () => {
    const inv = await invite("i1");
    const r = await accept("i1", { email: "Guest@example.com", displayName: "Guest", externalSubject: SUB });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.member).toMatchObject({ email: "guest@example.com", role: "commenter", passwordHash: null, externalSubject: SUB });
    expect(r.invite).toMatchObject({ id: inv.id, acceptedBy: r.member.id });
  });

  it("a subject clash rolls back and leaves the invite unaccepted", async () => {
    await store.members.create({ email: "e@example.com", displayName: "E", role: "editor", externalSubject: SUB });
    await invite("i2");
    await expectConflict(accept("i2", { email: "guest@example.com", displayName: "Guest", externalSubject: SUB }), "external_subject_taken");
    expect((await store.invites.getByTokenHash("i2"))?.acceptedAt).toBeNull();
    expect(await store.members.getByEmail("guest@example.com")).toBeNull();
    expect(await store.sessions.getByTokenHash("sess-i2")).toBeNull();
  });

  it("the builtin password path still works", async () => {
    await invite("i3");
    const r = await accept("i3", { email: "guest@example.com", displayName: "Guest", passwordHash: "pw" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.member).toMatchObject({ passwordHash: "pw", externalSubject: null });
  });

  it.each([
    ["no credential", { email: "g@example.com", displayName: "G" }],
    ["both credentials", { email: "g@example.com", displayName: "G", passwordHash: "pw", externalSubject: SUB }],
    ["empty subject", { email: "g@example.com", displayName: "G", externalSubject: "" }],
  ])("throws TypeError for %s, leaving the invite unaccepted", async (_label, member) => {
    await invite("i4");
    await expect(accept("i4", member as unknown as NewCredentialedMember)).rejects.toThrow(TypeError);
    expect((await store.invites.getByTokenHash("i4"))?.acceptedAt).toBeNull();
  });
});
