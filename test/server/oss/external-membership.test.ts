import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  KV_INSTALL,
  MetaConflictError,
  type InviteRole,
  type MemberRecord,
  type MetaStore,
} from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";
import { cookiePolicyFor } from "@draftmesh/server/auth/oss-cookies";
import { hashSessionToken, mintSessionToken } from "@draftmesh/server/auth/session-token";
import {
  externalSubjectKey,
  UpstreamAuthError,
  type ExternalIdentity,
} from "@draftmesh/server/auth/providers/external-types";
import {
  checkInviteToken,
  checkSetupToken,
  displayNameFor,
  issueMemberSession,
  signInExternal,
  type ExternalSignInIntent,
  type SignInExternalInput,
} from "@draftmesh/server/auth/providers/external-membership";

const ORIGIN = "http://127.0.0.1:4400";
const NS = "oidc:https://id.example.com";
const SUB = "user-123";
const KEY = externalSubjectKey(NS, SUB);
const HOUR = 60 * 60 * 1000;

describe("external membership (signInExternal)", () => {
  let meta: MetaStore;
  let now: number;
  const logs: string[] = [];
  const cookies = cookiePolicyFor(ORIGIN);

  beforeEach(async () => {
    meta = await openSqliteMetaStore(":memory:");
    // Rows the store stamps itself use Date.now(); keep the fixed clock aligned with it.
    now = Date.now();
    logs.length = 0;
  });
  afterEach(async () => {
    await meta.close();
  });

  function identity(over: Partial<ExternalIdentity> = {}): ExternalIdentity {
    return { subject: SUB, email: "ada@example.com", emailVerified: true, displayName: "Ada Lovelace", ...over };
  }

  function run(over: Partial<SignInExternalInput> & { identity?: ExternalIdentity; intent?: ExternalSignInIntent } = {}) {
    return signInExternal({
      meta,
      cookies,
      providerKind: "oidc",
      subjectNamespace: NS,
      identity: identity(),
      intent: { kind: "login" },
      requireVerifiedEmail: true,
      userAgent: "vitest",
      now,
      log: (line) => { logs.push(line); },
      ...over,
    });
  }

  async function owner(): Promise<MemberRecord> {
    const existing = await meta.members.getByEmail("owner@example.com");
    if (existing) return existing;
    return meta.members.create({ email: "owner@example.com", displayName: "Owner", role: "owner", passwordHash: "scrypt$x" });
  }

  async function invite(opts: { email: string | null; role?: InviteRole; expiresAt?: number; createdBy?: string }) {
    const raw = mintSessionToken();
    const createdBy = opts.createdBy ?? (await owner()).id;
    const record = await meta.invites.create({
      tokenHash: hashSessionToken(raw),
      email: opts.email,
      role: opts.role ?? "editor",
      createdBy,
      expiresAt: opts.expiresAt ?? now + HOUR,
    });
    return { raw, record };
  }

  async function putSetup(raw: string, expiresAt = now + HOUR): Promise<void> {
    const existing = await meta.kv.get(KV_INSTALL, "setup");
    await meta.kv.put(KV_INSTALL, "setup", JSON.stringify({ hash: hashSessionToken(raw), expiresAt }), existing?.version ?? null);
  }

  async function activityCount(): Promise<number> {
    return (await meta.activity.list({ limit: 10_000 })).length;
  }

  // 1
  describe("subject match", () => {
    it("issues a session for a member already linked to this subject", async () => {
      const m = await meta.members.create({ email: "old@example.com", displayName: "Old Name", role: "editor", externalSubject: KEY });
      const r = await run({ identity: identity({ email: "new@example.com", displayName: "New Name" }) });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.path).toBe("subject");
      expect(r.issued.member.id).toBe(m.id);
      expect(r.issued.setCookie).toHaveLength(2);
      expect(r.issued.setCookie[0]).toMatch(/^dm_session=/);
      expect(r.issued.setCookie[1]).toMatch(/^dm_csrf=/);
      const raw = r.issued.setCookie[0]!.slice("dm_session=".length, r.issued.setCookie[0]!.indexOf(";"));
      const row = await meta.sessions.getByTokenHash(hashSessionToken(raw));
      expect(row?.memberId).toBe(m.id);
      // Never overwritten from the IdP.
      const after = await meta.members.get(m.id);
      expect(after?.email).toBe("old@example.com");
      expect(after?.displayName).toBe("Old Name");
      const acts = await meta.activity.list({ limit: 100 });
      expect(acts.map((a) => a.action)).toContain("auth.login");
    });

    it("refuses a disabled linked member", async () => {
      await owner();
      const m = await meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: KEY });
      await meta.members.update(m.id, { disabledAt: now });
      const r = await run();
      expect(r).toMatchObject({ ok: false, error: "member_disabled" });
    });
  });

  // 2
  it("refuses a missing or invalid email", async () => {
    expect(await run({ identity: identity({ email: null }) })).toEqual({ ok: false, error: "email_missing", email: null });
    expect(await run({ identity: identity({ email: "not-an-email" }) })).toEqual({ ok: false, error: "email_missing", email: null });
  });

  // 3
  it("refuses an unverified email when verification is required, writing nothing", async () => {
    const { raw } = await invite({ email: null });
    const members = (await meta.members.list()).length;
    const r = await run({
      identity: identity({ emailVerified: false, email: " Ada@Example.COM" }),
      intent: { kind: "invite", inviteTokenHash: hashSessionToken(raw) },
    });
    expect(r).toEqual({ ok: false, error: "email_unverified", email: "ada@example.com" });
    expect((await meta.members.list()).length).toBe(members);
  });

  // 4
  describe("email link", () => {
    it("links a builtin member with the same verified email and keeps the password", async () => {
      const m = await meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "owner", passwordHash: "scrypt$keep" });
      const r = await run();
      expect(r.ok && r.path).toBe("email_link");
      const after = await meta.members.get(m.id);
      expect(after?.externalSubject).toBe(KEY);
      expect(after?.passwordHash).toBe("scrypt$keep");
      const linked = (await meta.activity.list({ limit: 100 })).find((a) => a.action === "auth.linked");
      expect(linked?.detail).toEqual({ provider: "oidc" });
    });

    it("never links an unverified email, even when verification is not required", async () => {
      const m = await meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "owner", passwordHash: "scrypt$keep" });
      const r = await run({ identity: identity({ emailVerified: false }), requireVerifiedEmail: false });
      expect(r).toMatchObject({ ok: false, error: "email_unverified" });
      expect((await meta.members.get(m.id))?.externalSubject).toBeNull();
    });

    it("refuses when another subject in the same namespace holds the member", async () => {
      const m = await meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "owner", externalSubject: `${NS}#other` });
      const r = await run();
      expect(r).toMatchObject({ ok: false, error: "email_taken" });
      expect((await meta.members.get(m.id))?.externalSubject).toBe(`${NS}#other`);
    });

    it("relinks a member whose subject is in a foreign namespace", async () => {
      const m = await meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "owner", externalSubject: "workos:client_x#u1" });
      const r = await run();
      expect(r.ok && r.path).toBe("email_link");
      expect((await meta.members.get(m.id))?.externalSubject).toBe(KEY);
    });

    it("refuses a disabled member found by email", async () => {
      await owner();
      const m = await meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", passwordHash: "x" });
      await meta.members.update(m.id, { disabledAt: now });
      expect(await run()).toMatchObject({ ok: false, error: "member_disabled" });
    });
  });

  // 5
  describe("setup", () => {
    it("claims the owner with a valid setup hash", async () => {
      const raw = mintSessionToken();
      await putSetup(raw);
      const r = await run({ intent: { kind: "setup", setupTokenHash: hashSessionToken(raw) } });
      expect(r.ok && r.path).toBe("setup_claimed");
      if (!r.ok) return;
      expect(r.issued.member.role).toBe("owner");
      expect(r.issued.member.externalSubject).toBe(KEY);
      expect(await meta.members.countCredentialedOwners()).toBe(1);
      expect(await meta.kv.get(KV_INSTALL, "setup")).toBeNull();
    });

    it("upgrades the credential-less owner left by provider none in place", async () => {
      const local = await meta.ensureLocalOwner("Local Owner");
      const raw = mintSessionToken();
      await putSetup(raw);
      const r = await run({ intent: { kind: "setup", setupTokenHash: hashSessionToken(raw) } });
      expect(r.ok && r.path).toBe("setup_claimed");
      const after = await meta.members.get(local.id);
      expect(after?.email).toBe("ada@example.com");
      expect(after?.externalSubject).toBe(KEY);
      expect((await meta.members.list()).length).toBe(1);
    });

    it("refuses a wrong setup hash", async () => {
      await putSetup(mintSessionToken());
      const r = await run({ intent: { kind: "setup", setupTokenHash: hashSessionToken(mintSessionToken()) } });
      expect(r).toMatchObject({ ok: false, error: "invalid_setup_token" });
      expect((await meta.members.list()).length).toBe(0);
    });

    it("already claimed and not invited → not_invited", async () => {
      await owner();
      const raw = mintSessionToken();
      await putSetup(raw);
      const r = await run({ intent: { kind: "setup", setupTokenHash: hashSessionToken(raw) } });
      expect(r).toEqual({ ok: false, error: "not_invited", email: "ada@example.com" });
    });

    it("already claimed with a bound open invite for the email → invite_matched", async () => {
      const o = await owner();
      await invite({ email: "ada@example.com", createdBy: o.id, role: "commenter" });
      const raw = mintSessionToken();
      await putSetup(raw);
      const r = await run({ intent: { kind: "setup", setupTokenHash: hashSessionToken(raw) } });
      expect(r.ok && r.path).toBe("invite_matched");
      if (r.ok) expect(r.issued.member.role).toBe("commenter");
    });
  });

  // 6
  describe("invite link", () => {
    it("accepts an unbound invite with an unverified email when not required", async () => {
      const { raw, record } = await invite({ email: null, role: "commenter" });
      const r = await run({
        identity: identity({ emailVerified: false }),
        requireVerifiedEmail: false,
        intent: { kind: "invite", inviteTokenHash: hashSessionToken(raw) },
      });
      expect(r.ok && r.path).toBe("invite_accepted");
      if (!r.ok) return;
      expect(r.issued.member.role).toBe("commenter");
      expect(r.issued.member.externalSubject).toBe(KEY);
      const acc = (await meta.activity.list({ limit: 100 })).find((a) => a.action === "invite.accepted");
      expect(acc?.detail).toEqual({ inviteId: record.id, provider: "oidc" });
    });

    it("refuses a bound invite with an unverified email, even when not required", async () => {
      const { raw } = await invite({ email: "ada@example.com" });
      const r = await run({
        identity: identity({ emailVerified: false }),
        requireVerifiedEmail: false,
        intent: { kind: "invite", inviteTokenHash: hashSessionToken(raw) },
      });
      expect(r).toMatchObject({ ok: false, error: "email_unverified" });
      expect(await meta.members.getByEmail("ada@example.com")).toBeNull();
    });

    it("refuses a bound invite for a different verified email", async () => {
      const { raw } = await invite({ email: "someone@example.com" });
      const r = await run({ intent: { kind: "invite", inviteTokenHash: hashSessionToken(raw) } });
      expect(r).toMatchObject({ ok: false, error: "email_mismatch" });
    });

    it("maps expired and revoked invites", async () => {
      const expired = await invite({ email: null, expiresAt: now - 1 });
      expect(await run({ intent: { kind: "invite", inviteTokenHash: hashSessionToken(expired.raw) } }))
        .toMatchObject({ ok: false, error: "invite_expired" });
      const revoked = await invite({ email: null });
      await meta.invites.revoke(revoked.record.id, now);
      expect(await run({ intent: { kind: "invite", inviteTokenHash: hashSessionToken(revoked.raw) } }))
        .toMatchObject({ ok: false, error: "invalid_invite" });
    });
  });

  // 7
  describe("login matching", () => {
    it("accepts the NEWEST of two open bound invites and leaves the other open", async () => {
      const o = await owner();
      const older = await invite({ email: "ada@example.com", createdBy: o.id, role: "commenter" });
      const newer = await invite({ email: "ada@example.com", createdBy: o.id, role: "editor" });
      const r = await run();
      expect(r.ok && r.path).toBe("invite_matched");
      if (!r.ok) return;
      expect(r.issued.member.role).toBe("editor");
      expect((await meta.invites.getByTokenHash(newer.record.tokenHash))?.acceptedAt).not.toBeNull();
      expect((await meta.invites.getByTokenHash(older.record.tokenHash))?.acceptedAt).toBeNull();
      const acc = (await meta.activity.list({ limit: 100 })).find((a) => a.action === "invite.accepted");
      expect(acc?.detail).toEqual({ inviteId: newer.record.id, provider: "oidc", matched: "email" });
    });

    it("never matches an unbound invite", async () => {
      await invite({ email: null });
      expect(await run()).toMatchObject({ ok: false, error: "not_invited" });
    });

    it("never matches with an unverified email, even when not required", async () => {
      await invite({ email: "ada@example.com" });
      const r = await run({ identity: identity({ emailVerified: false }), requireVerifiedEmail: false });
      expect(r).toMatchObject({ ok: false, error: "not_invited" });
      expect(await meta.members.getByEmail("ada@example.com")).toBeNull();
    });

    it("never matches an expired bound invite", async () => {
      await invite({ email: "ada@example.com", expiresAt: now - 1 });
      expect(await run()).toMatchObject({ ok: false, error: "not_invited" });
    });
  });

  // 8
  it("refuses the uninvited and writes nothing", async () => {
    await owner();
    const members = (await meta.members.list()).length;
    const acts = await activityCount();
    const r = await run({ identity: identity({ email: " Ada@Example.COM " }) });
    expect(r).toEqual({ ok: false, error: "not_invited", email: "ada@example.com" });
    expect((await meta.members.list()).length).toBe(members);
    expect(await activityCount()).toBe(acts);
  });

  // 9
  describe("non-ASCII case folding (an IdP-verified address that only folds onto another)", () => {
    // U+212A KELVIN SIGN lower-cases to ASCII "k" in JS, so "\u212Aate@corp.com" would fold onto kate@corp.com.
    const KELVIN = "\u212A";

    it("refuses to link a distinct address that folds onto an ASCII member", async () => {
      const kate = await meta.members.create({ email: "kate@corp.com", displayName: "Kate", role: "owner", passwordHash: "scrypt$x" });
      const r = await run({ identity: identity({ subject: "attacker", email: `${KELVIN}ate@corp.com` }) });
      expect(r).toMatchObject({ ok: false, error: "email_unsupported" });
      expect((await meta.members.get(kate.id))?.externalSubject).toBeNull();
      expect(await meta.members.getByExternalSubject(externalSubjectKey(NS, "attacker"))).toBeNull();
    });

    it("refuses to match a bound invite on login, leaving the invite open", async () => {
      const { record } = await invite({ email: "kim@corp.com" });
      const r = await run({ identity: identity({ subject: "attacker2", email: `${KELVIN}im@corp.com` }) });
      expect(r).toMatchObject({ ok: false, error: "email_unsupported" });
      expect((await meta.invites.getByTokenHash(record.tokenHash))?.acceptedAt).toBeNull();
      expect(await meta.members.getByEmail("kim@corp.com")).toBeNull();
    });

    it("refuses a bound invite opened by its link", async () => {
      const { raw, record } = await invite({ email: "kim@corp.com" });
      const r = await run({
        identity: identity({ subject: "attacker2", email: `${KELVIN}im@corp.com` }),
        intent: { kind: "invite", inviteTokenHash: hashSessionToken(raw) },
      });
      expect(r).toMatchObject({ ok: false, error: "email_unsupported" });
      expect((await meta.invites.getByTokenHash(record.tokenHash))?.acceptedAt).toBeNull();
    });

    it("still folds ASCII case: Ada@Example.COM links the member ada@example.com", async () => {
      const ada = await meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", passwordHash: "scrypt$x" });
      const r = await run({ identity: identity({ email: "  Ada@Example.COM " }) });
      expect(r.ok && r.path).toBe("email_link");
      expect((await meta.members.get(ada.id))?.externalSubject).toBe(KEY);
    });

    it("an already linked member still signs in by subject", async () => {
      await meta.members.create({ email: "kate@corp.com", displayName: "Kate", role: "editor", externalSubject: KEY });
      const r = await run({ identity: identity({ email: `${KELVIN}ate@corp.com` }) });
      expect(r.ok && r.path).toBe("subject");
    });
  });

  describe("concurrent email link by two subjects in one namespace", () => {
    it("links exactly one; the other is refused email_taken", async () => {
      const m = await meta.members.create({ email: "m@x.io", displayName: "M", role: "editor", passwordHash: "scrypt$x" });
      // Hold every getByEmail until both sign-ins have read, so both see externalSubject null.
      let waiting: Array<() => void> = [];
      let gated = 0;
      const members: MetaStore["members"] = {
        ...meta.members,
        getByEmail: async (email) => {
          const row = await meta.members.getByEmail(email);
          if (gated < 2) {
            gated++;
            await new Promise<void>((resolve) => {
              waiting.push(resolve);
              if (waiting.length === 2) {
                const all = waiting;
                waiting = [];
                for (const go of all) go();
              }
            });
          }
          return row;
        },
      };
      const store = new Proxy(meta, {
        get(target, prop) {
          if (prop === "members") return members;
          const v = Reflect.get(target, prop, target) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      const [a, b] = await Promise.all([
        run({ meta: store, identity: identity({ subject: "sub-a", email: "m@x.io" }) }),
        run({ meta: store, identity: identity({ subject: "sub-b", email: "m@x.io" }) }),
      ]);
      expect(gated).toBe(2);
      const results = [a, b];
      const linked = results.filter((r) => r.ok);
      expect(linked).toHaveLength(1);
      expect(linked[0]!.ok && linked[0]!.path).toBe("email_link");
      expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, error: "email_taken", email: "m@x.io" }]);
      const winner = a.ok ? "sub-a" : "sub-b";
      expect((await meta.members.get(m.id))?.externalSubject).toBe(externalSubjectKey(NS, winner));
      // The winner's session is the only one for the member.
      const winnerSession = linked[0]!.ok ? linked[0]!.issued.session : null;
      expect(winnerSession?.memberId).toBe(m.id);
    });
  });

  describe("race on the subject", () => {
    function wrapped(acceptInvite: MetaStore["acceptInvite"]): MetaStore {
      return new Proxy(meta, {
        get(target, prop) {
          if (prop === "acceptInvite") return acceptInvite;
          const v = Reflect.get(target, prop, target) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    }

    it("restarts at step 1 after external_subject_taken and finds the subject", async () => {
      const { raw } = await invite({ email: null });
      let calls = 0;
      const store = wrapped(async () => {
        calls++;
        await meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: KEY });
        throw new MetaConflictError("external_subject_taken");
      });
      const r = await run({ meta: store, intent: { kind: "invite", inviteTokenHash: hashSessionToken(raw) } });
      expect(calls).toBe(1);
      expect(r.ok && r.path).toBe("subject");
    });

    it("rethrows when the conflict repeats", async () => {
      const { raw } = await invite({ email: null });
      let calls = 0;
      const store = wrapped(async () => {
        calls++;
        throw new MetaConflictError("external_subject_taken");
      });
      await expect(run({ meta: store, intent: { kind: "invite", inviteTokenHash: hashSessionToken(raw) } }))
        .rejects.toBeInstanceOf(MetaConflictError);
      expect(calls).toBe(2);
    });

    it("does not retry other errors", async () => {
      const { raw } = await invite({ email: null });
      let calls = 0;
      const store = wrapped(async () => {
        calls++;
        throw new Error("boom");
      });
      await expect(run({ meta: store, intent: { kind: "invite", inviteTokenHash: hashSessionToken(raw) } })).rejects.toThrow("boom");
      expect(calls).toBe(1);
    });
  });

  // 10
  describe("display name", () => {
    it("falls back to the local part when the IdP name has a control character", () => {
      expect(displayNameFor(identity({ displayName: "  Ada\u0007 Lovelace " }), "ada@example.com")).toBe("ada");
    });
    it("uses a valid IdP name trimmed", () => {
      expect(displayNameFor(identity({ displayName: "  Ada Lovelace " }), "ada@example.com")).toBe("Ada Lovelace");
    });
    it("uses the local part when the name is absent", async () => {
      const { raw } = await invite({ email: null });
      const r = await run({
        identity: identity({ displayName: null }),
        intent: { kind: "invite", inviteTokenHash: hashSessionToken(raw) },
      });
      expect(r.ok && r.issued.member.displayName).toBe("ada");
    });
    it("caps the local part at 120 code points and falls back to Member when empty", () => {
      const long = "a".repeat(200);
      expect(displayNameFor(identity({ displayName: null }), `${long}@example.com`)).toBe("a".repeat(120));
      expect(displayNameFor(identity({ displayName: null }), "\u0001@example.com")).toBe("Member");
    });
  });

  // 11
  it("throws UpstreamAuthError(id_token_invalid) for a malformed subject", async () => {
    for (const subject of ["", "x".repeat(256), "a\u0000b"]) {
      const p = run({ identity: identity({ subject }) });
      await expect(p).rejects.toBeInstanceOf(UpstreamAuthError);
      await expect(p).rejects.toMatchObject({ reason: "id_token_invalid" });
    }
    // 255 is still fine (refused only by membership).
    expect(await run({ identity: identity({ subject: "x".repeat(255) }) })).toMatchObject({ ok: false, error: "not_invited" });
  });

  it("does not record activity failures as sign-in failures", async () => {
    const m = await meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor", externalSubject: KEY });
    const store = new Proxy(meta, {
      get(target, prop) {
        if (prop === "activity") return { append: async () => { throw new Error("disk full"); }, list: target.activity.list };
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const r = await run({ meta: store });
    expect(r.ok && r.issued.member.id).toBe(m.id);
    expect(logs).toEqual(["auth: could not record activity auth.login"]);
  });

  describe("issueMemberSession", () => {
    it("refuses a disabled member with TypeError", async () => {
      await owner();
      const m = await meta.members.create({ email: "x@example.com", displayName: "X", role: "editor", passwordHash: "h" });
      const disabled = (await meta.members.update(m.id, { disabledAt: now }))!;
      await expect(issueMemberSession(meta, cookies, disabled, null, now)).rejects.toBeInstanceOf(TypeError);
    });
    it("caps the user agent at 512 characters", async () => {
      const m = await owner();
      const issued = await issueMemberSession(meta, cookies, m, "u".repeat(600), now);
      expect(issued.session.userAgent).toHaveLength(512);
    });
  });

  // 12
  describe("checkSetupToken", () => {
    it("accepts the valid token without consuming it", async () => {
      const raw = mintSessionToken();
      await putSetup(raw);
      expect(await checkSetupToken(meta, raw, now)).toEqual({ ok: true, tokenHash: hashSessionToken(raw) });
      expect(await meta.kv.get(KV_INSTALL, "setup")).not.toBeNull();
    });
    it("refuses expired, wrong, missing, oversize and malformed", async () => {
      const raw = mintSessionToken();
      expect(await checkSetupToken(meta, raw, now)).toEqual({ ok: false });
      await putSetup(raw, now);
      expect(await checkSetupToken(meta, raw, now)).toEqual({ ok: false });
      await putSetup(raw);
      expect(await checkSetupToken(meta, mintSessionToken(), now)).toEqual({ ok: false });
      expect(await checkSetupToken(meta, "", now)).toEqual({ ok: false });
      expect(await checkSetupToken(meta, "x".repeat(129), now)).toEqual({ ok: false });
      const existing = await meta.kv.get(KV_INSTALL, "setup");
      await meta.kv.put(KV_INSTALL, "setup", "{not json", existing!.version);
      expect(await checkSetupToken(meta, raw, now)).toEqual({ ok: false });
      const again = await meta.kv.get(KV_INSTALL, "setup");
      await meta.kv.put(KV_INSTALL, "setup", "null", again!.version);
      expect(await checkSetupToken(meta, raw, now)).toEqual({ ok: false });
    });
  });

  describe("allowRegistration", () => {
    it("records a verified, uninvited login as one request: no member, no session", async () => {
      await owner();
      const r = await run({ allowRegistration: true });
      expect(r).toEqual({ ok: false, error: "registration_pending", email: "ada@example.com", code: expect.stringMatching(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/) });
      expect(await run({ allowRegistration: true })).toEqual(r);
      expect(await meta.registrations.list()).toMatchObject([
        { email: "ada@example.com", emailVerified: true, externalSubject: KEY, passwordHash: null },
      ]);
      expect(await meta.members.list()).toHaveLength(1);
      expect((await meta.activity.list({ limit: 100 })).filter((a) => a.action === "registration.requested")).toHaveLength(1);
    });
    it("another subject with the same email gets its own request and code", async () => {
      await owner();
      const loose = { allowRegistration: true, requireVerifiedEmail: false };
      const mallory = await run({ ...loose, identity: identity({ subject: "mallory", emailVerified: false }) });
      const ada = await run(loose);
      if (mallory.ok || ada.ok) throw new Error("signed in");
      expect(ada.code).not.toBe(mallory.code);
      const mine = (await meta.registrations.list()).find((r) => r.code === ada.code);
      expect(mine).toMatchObject({ externalSubject: KEY, emailVerified: true });
      await meta.approveRegistration({ id: mine!.id, role: "editor", now });
      expect((await run(loose)).ok).toBe(true);
      expect((await run({ ...loose, identity: identity({ subject: "mallory", emailVerified: false }) })).ok).toBe(false);
    });
    it("after approval the same subject signs in", async () => {
      await owner();
      await run({ allowRegistration: true });
      const [request] = await meta.registrations.list();
      await meta.approveRegistration({ id: request!.id, role: "commenter", now });
      const r = await run({ allowRegistration: true });
      expect(r).toMatchObject({ ok: true, path: "subject", issued: { member: { role: "commenter" } } });
    });
    it("off: refused as not_invited and nothing is recorded", async () => {
      await owner();
      expect(await run()).toMatchObject({ ok: false, error: "not_invited" });
      expect(await meta.registrations.list()).toEqual([]);
    });
    it("an open invite still wins, and an unverified or bad-invite sign-in records nothing", async () => {
      await owner();
      expect(await run({ allowRegistration: true, identity: identity({ emailVerified: false }) })).toMatchObject({ error: "email_unverified" });
      expect(await run({ allowRegistration: true, intent: { kind: "invite", inviteTokenHash: "nope" } })).toMatchObject({ error: "invalid_invite" });
      expect(await meta.registrations.list()).toEqual([]);
      await invite({ email: "ada@example.com" });
      expect(await run({ allowRegistration: true })).toMatchObject({ ok: true, path: "invite_matched" });
    });
  });

  describe("checkInviteToken", () => {
    it("accepts an open invite without consuming it", async () => {
      const { raw, record } = await invite({ email: "ada@example.com" });
      const r = await checkInviteToken(meta, raw, now);
      expect(r).toMatchObject({ ok: true, tokenHash: hashSessionToken(raw), invite: { id: record.id } });
      expect((await meta.invites.getByTokenHash(record.tokenHash))?.acceptedAt).toBeNull();
    });
    it("maps unknown, revoked, accepted and expired", async () => {
      expect(await checkInviteToken(meta, mintSessionToken(), now)).toEqual({ ok: false, error: "invalid_invite" });
      expect(await checkInviteToken(meta, "", now)).toEqual({ ok: false, error: "invalid_invite" });
      const revoked = await invite({ email: null });
      await meta.invites.revoke(revoked.record.id, now);
      expect(await checkInviteToken(meta, revoked.raw, now)).toEqual({ ok: false, error: "invalid_invite" });
      const accepted = await invite({ email: null });
      expect((await run({ intent: { kind: "invite", inviteTokenHash: hashSessionToken(accepted.raw) } })).ok).toBe(true);
      expect(await checkInviteToken(meta, accepted.raw, now)).toEqual({ ok: false, error: "invalid_invite" });
      const expired = await invite({ email: null, expiresAt: now });
      expect(await checkInviteToken(meta, expired.raw, now)).toEqual({ ok: false, error: "invite_expired" });
    });
  });
});
