// Members following an organization at the identity provider, over a real MetaStore and a fake directory.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InviteRole, MemberRecord, MetaStore, NewMember } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";
import { createDirectorySync, type DirectorySync } from "@draftmesh/server/auth/providers/directory-sync";
import {
  externalSubjectKey,
  UpstreamAuthError,
  type ExternalIdentity,
  type UpstreamDirectory,
} from "@draftmesh/server/auth/providers/external-types";

const NS = "workos:client_test";

const person = (subject: string, over: Partial<ExternalIdentity> = {}): ExternalIdentity => ({
  subject, email: `${subject}@example.com`, emailVerified: true, displayName: subject.toUpperCase(), ...over,
});

describe("directory sync", () => {
  let meta: MetaStore;
  let org: Map<string, { active: boolean; identity: ExternalIdentity }>;
  let down: boolean;
  let revoked: string[];
  let logs: string[];
  let sync: DirectorySync;
  /** Stands in for `list()`, for an answer that is out of date. */
  let stale: (() => { subject: string; active: boolean }[]) | null;

  const make = (organizationId = "org_example"): DirectorySync => {
    const answer = <T>(value: () => T) => async (): Promise<T> => {
      if (down) throw new UpstreamAuthError("unreachable", "WorkOS member list failed");
      return value();
    };
    const directory: UpstreamDirectory = {
      organizationId,
      joinRole: "commenter",
      isActive: (subject) => answer(() => org.get(subject)?.active === true)(),
      list: answer(() => stale?.() ?? [...org].map(([subject, { active }]) => ({ subject, active }))),
      people: answer(() => [...org.values()].map((p) => p.identity)),
    };
    return createDirectorySync({
      meta, directory, subjectNamespace: NS,
      revokeCredentials: async (id) => { revoked.push(id); },
      log: (line) => { logs.push(line); },
    });
  };

  beforeEach(async () => {
    meta = await openSqliteMetaStore(":memory:");
    org = new Map();
    [down, revoked, logs, stale] = [false, [], [], null];
    sync = make();
    await meta.members.create({ email: "owner@example.com", displayName: "Owner", role: "owner", passwordHash: "scrypt$x" });
  });
  afterEach(() => meta.close());

  const join = (subject: string, over: Partial<ExternalIdentity> = {}): void => {
    org.set(subject, { active: true, identity: person(subject, over) });
  };
  const turnOff = (subject: string): void => { org.get(subject)!.active = false; };
  const member = (subject: string): Promise<MemberRecord | null> => meta.members.getByExternalSubject(externalSubjectKey(NS, subject));
  const add = (over: Partial<NewMember>): Promise<MemberRecord> =>
    meta.members.create({ email: "guest@example.com", displayName: "Guest", role: "editor", ...over });
  const enabled = async (subject: string): Promise<boolean> => (await member(subject))!.disabledAt === null;

  it("makes active people members with the join role, and leaves inactive ones out", async () => {
    join("ada");
    join("bob");
    turnOff("bob");
    await sync.sync();
    expect(await member("ada")).toMatchObject({ email: "ada@example.com", displayName: "ADA", role: "commenter", disabledAt: null });
    expect(await member("bob")).toBeNull();
    expect((await meta.activity.list({ limit: 10 })).map((a) => a.action)).toEqual(["directory.member_added"]);
    await sync.sync();
    expect(await meta.members.list()).toHaveLength(2);
  });

  it("waits for the first owner, so that the setup link still finds nobody here", async () => {
    await meta.close();
    meta = await openSqliteMetaStore(":memory:");
    sync = make();
    join("ada");
    await sync.sync();
    expect(await meta.members.list()).toEqual([]);
  });

  it.each(["turned off", "removed"])("cuts someone %s, and lets them back in with the organization", async (how) => {
    join("ada");
    join("bob");
    await sync.sync();
    if (how === "removed") org.delete("ada");
    else turnOff("ada");
    await sync.sync();
    const { id } = (await member("ada"))!;
    expect(await enabled("ada")).toBe(false);
    expect(revoked).toEqual([id]);
    expect(await enabled("bob")).toBe(true);
    join("ada");
    await sync.sync();
    expect(await enabled("ada")).toBe(true);
    expect((await member("ada"))!.id).toBe(id);
  });

  it("never overrules an owner: disabled by hand stays disabled, enabled by hand stays enabled", async () => {
    join("ada");
    join("bob");
    join("cy");
    await sync.sync();
    await meta.members.update((await member("ada"))!.id, { disabledAt: 1 });
    await sync.sync();
    expect(await enabled("ada")).toBe(false);
    // Off and on again at the organization does not undo what the owner did.
    turnOff("ada");
    await sync.sync();
    join("ada");
    await sync.sync();
    expect(await enabled("ada")).toBe(false);

    turnOff("bob");
    await sync.sync();
    await meta.members.update((await member("bob"))!.id, { disabledAt: null });
    await sync.sync();
    expect(await enabled("bob")).toBe(true);
  });

  it("leaves guests who were never in the organization alone", async () => {
    join("ada");
    await add({ externalSubject: externalSubjectKey(NS, "guest") });
    await add({ email: "password@example.com", passwordHash: "scrypt$x" });
    await sync.sync();
    expect((await meta.members.list()).every((m) => m.disabledAt === null)).toBe(true);
    expect(revoked).toEqual([]);
  });

  it("changes nobody when the provider fails, lists nobody, or lists too few", async () => {
    join("ada");
    join("bob");
    await sync.sync();
    down = true;
    await sync.sync();
    await sync.sync();
    expect(logs.filter((l) => l.includes("will retry"))).toHaveLength(1);
    down = false;
    stale = () => [];
    await sync.sync();
    stale = () => [{ subject: "bob", active: true }];
    await sync.sync();
    expect([await enabled("ada"), await enabled("bob")]).toEqual([true, true]);
    expect(revoked).toEqual([]);
  });

  it("removes nobody because the server was pointed at another organization", async () => {
    join("ada");
    await sync.sync();
    org.clear();
    join("eve");
    sync = make("org_other");
    await sync.sync();
    expect(await enabled("ada")).toBe(true);
    expect(await member("eve")).not.toBeNull();
  });

  it("keeps the last owner, and says so once", async () => {
    const [owner] = await meta.members.list();
    join("boss", { email: "owner@example.com" });
    join("ada");
    await sync.sync();
    expect((await member("boss"))!.id).toBe(owner!.id);
    turnOff("boss");
    await sync.sync();
    await sync.sync();
    expect(await enabled("boss")).toBe(true);
    expect(logs.filter((l) => l.includes("last owner"))).toHaveLength(1);
  });

  it("takes over an existing member by verified address only, keeping their role", async () => {
    await add({ email: "ada@example.com", passwordHash: "scrypt$x" });
    await add({ email: "bob@example.com", passwordHash: "scrypt$x" });
    join("ada");
    join("bob", { emailVerified: false });
    await sync.sync();
    expect((await member("ada"))!.role).toBe("editor");
    expect(await member("bob")).toBeNull();
  });

  it("leaves a person with an open invite to their first sign-in, which gives the invited role", async () => {
    const [owner] = await meta.members.list();
    const role: InviteRole = "editor";
    await meta.invites.create({ tokenHash: "h", email: "ada@example.com", role, createdBy: owner!.id, expiresAt: Date.now() + 60_000 });
    join("ada");
    await sync.sync();
    expect(await member("ada")).toBeNull();
  });

  it("settles one person at sign-in without waiting for a pass", async () => {
    join("ada");
    expect(await sync.settle(person("ada"))).toBe(true);
    expect(await member("ada")).toBeNull();
    await sync.admit(person("ada"));
    expect(await enabled("ada")).toBe(true);
    org.delete("ada");
    expect(await sync.settle(person("ada"))).toBe(false);
    expect(await enabled("ada")).toBe(false);
    down = true;
    await expect(sync.settle(person("ada"))).rejects.toBeInstanceOf(UpstreamAuthError);
  });
});
