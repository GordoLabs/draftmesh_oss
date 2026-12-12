import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KV_INSTALL, type MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";
import type { AuthProviderContext, BuiltinAuthCore, IssuedSession } from "@draftmesh/server/auth/provider";
import {
  createBuiltinAuthCore,
  validateDisplayName,
  validateEmail,
} from "@draftmesh/server/auth/providers/builtin-core";
import { hashPassword } from "@draftmesh/server/auth/password";
import { DEFAULT_SESSION_TTL_MS, hashSessionToken, mintSessionToken } from "@draftmesh/server/auth/session-token";

const ORIGIN = "http://127.0.0.1:4400";
const PW = "correct horse battery staple";
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** The Cookie request header a browser would send back for an issued session. */
function cookieHeaderOf(issued: IssuedSession): string {
  return issued.setCookie.map((c) => c.split(";")[0]).join("; ");
}
function rawSessionToken(issued: IssuedSession): string {
  const first = issued.setCookie[0] ?? "";
  return first.slice(first.indexOf("=") + 1, first.indexOf(";"));
}

describe("builtin auth core", () => {
  let meta: MetaStore;
  let ctx: AuthProviderContext;
  let core: BuiltinAuthCore;
  let t: number;
  let origin: string;
  const logs: string[] = [];

  beforeEach(async () => {
    meta = await openSqliteMetaStore(":memory:");
    // Start the fake clock at the real time so rows the store stamps itself line up with it.
    t = Date.now();
    origin = ORIGIN;
    logs.length = 0;
    ctx = {
      meta,
      publicOrigin: () => origin,
      installId: await meta.install.id(),
      log: (line) => { logs.push(line); },
      now: () => t,
    };
    core = createBuiltinAuthCore(ctx);
  });
  afterEach(async () => {
    await meta.close();
  });

  async function claim(over: Partial<{ email: string; displayName: string; password: string }> = {}) {
    const { token } = await core.issueSetupToken();
    return core.claimOwner({
      setupToken: token, email: "Owner@Example.com ", displayName: " Ada Owner ", password: PW,
      userAgent: "vitest", ...over,
    });
  }

  async function claimed(): Promise<IssuedSession> {
    const r = await claim();
    if (!r.ok) throw new Error(`claim failed: ${r.error}`);
    return r.value;
  }

  /** A fresh session for the already-claimed owner. */
  async function claimedLogin(): Promise<IssuedSession> {
    const r = await core.login({ email: "owner@example.com", password: PW, remoteKey: "test", userAgent: null });
    if (!r.ok) throw new Error(`login failed: ${r.error}`);
    return r.value;
  }

  // ------------------------------------------------------------------ setup / claim

  describe("first-run setup", () => {
    it("setupRequired is true initially; the setup url has the documented shape", async () => {
      expect(await core.setupRequired()).toBe(true);
      const issued = await core.issueSetupToken();
      expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(issued.url).toBe(`${ORIGIN}/auth/setup?token=${issued.token}`);
      expect(issued.expiresAt).toBe(t + 24 * HOUR);
      // Only the hash is stored.
      const row = await meta.kv.get(KV_INSTALL, "setup");
      expect(row?.value).not.toContain(issued.token);
      expect(JSON.parse(row?.value ?? "{}")).toEqual({ hash: hashSessionToken(issued.token), expiresAt: t + 24 * HOUR });
    });

    it("uses the public origin at call time", async () => {
      origin = "https://docs.example.com";
      const issued = await core.issueSetupToken();
      expect(issued.url.startsWith("https://docs.example.com/auth/setup?token=")).toBe(true);
      expect(core.cookies().sessionName).toBe("__Host-dm_session");
    });

    it("a second issue invalidates the first token", async () => {
      const first = await core.issueSetupToken();
      const second = await core.issueSetupToken();
      expect(second.token).not.toBe(first.token);
      const stale = await core.claimOwner({ setupToken: first.token, email: "o@example.com", displayName: "O", password: PW, userAgent: null });
      expect(stale).toEqual({ ok: false, error: "invalid_setup_token" });
      const fresh = await core.claimOwner({ setupToken: second.token, email: "o@example.com", displayName: "O", password: PW, userAgent: null });
      expect(fresh.ok).toBe(true);
    });

    it("claim with the current token → owner member, session, two Set-Cookie strings", async () => {
      const issued = await claimed();
      expect(issued.member).toMatchObject({ role: "owner", email: "owner@example.com", displayName: "Ada Owner", disabledAt: null });
      expect(issued.member.passwordHash).toMatch(/^scrypt\$/);
      expect(issued.setCookie).toHaveLength(2);
      const [sessionCookie, csrfCookie] = issued.setCookie as [string, string];
      expect(sessionCookie.startsWith("dm_session=")).toBe(true);
      expect(sessionCookie).toContain("HttpOnly");
      expect(sessionCookie).toContain(`Max-Age=${Math.floor(DEFAULT_SESSION_TTL_MS / 1000)}`);
      expect(csrfCookie).toBe(core.cookies().serializeCsrf(issued.session.csrf, Math.floor(DEFAULT_SESSION_TTL_MS / 1000)));
      expect(issued.session.memberId).toBe(issued.member.id);
      expect(issued.session.expiresAt).toBe(t + DEFAULT_SESSION_TTL_MS);
      expect(issued.session.tokenHash).toBe(hashSessionToken(rawSessionToken(issued)));
      expect(issued.session.userAgent).toBe("vitest");
      // The cookie authenticates.
      const auth = await core.authenticateCookie(cookieHeaderOf(issued));
      expect(auth?.member.id).toBe(issued.member.id);
      expect(auth?.session.id).toBe(issued.session.id);
      // Activity recorded, without secrets.
      const activity = await meta.activity.list({ limit: 50 });
      expect(activity.map((a) => a.action)).toContain("auth.setup_claimed");
      const blob = JSON.stringify(activity);
      expect(blob).not.toContain(rawSessionToken(issued));
      expect(blob).not.toContain(issued.session.tokenHash);
      expect(blob).not.toContain(PW);
    });

    it("a replayed setup token → invalid_setup_token", async () => {
      const { token } = await core.issueSetupToken();
      const ok = await core.claimOwner({ setupToken: token, email: "o@example.com", displayName: "O", password: PW, userAgent: null });
      expect(ok.ok).toBe(true);
      const replay = await core.claimOwner({ setupToken: token, email: "p@example.com", displayName: "P", password: PW, userAgent: null });
      expect(replay).toEqual({ ok: false, error: "invalid_setup_token" });
      expect(await meta.members.list()).toHaveLength(1);
    });

    it("an expired setup token (clock +25h) → invalid_setup_token", async () => {
      const { token } = await core.issueSetupToken();
      t += 25 * HOUR;
      const r = await core.claimOwner({ setupToken: token, email: "o@example.com", displayName: "O", password: PW, userAgent: null });
      expect(r).toEqual({ ok: false, error: "invalid_setup_token" });
      expect(await core.setupRequired()).toBe(true);
    });

    it("garbage setup tokens → invalid_setup_token", async () => {
      await core.issueSetupToken();
      for (const setupToken of ["", "nope", "x".repeat(1000)]) {
        const r = await core.claimOwner({ setupToken, email: "o@example.com", displayName: "O", password: PW, userAgent: null });
        expect(r).toEqual({ ok: false, error: "invalid_setup_token" });
      }
    });

    it("setupRequired is false after a claim; a later token cannot claim again", async () => {
      await claimed();
      expect(await core.setupRequired()).toBe(false);
      const { token } = await core.issueSetupToken();
      const again = await core.claimOwner({ setupToken: token, email: "second@example.com", displayName: "Two", password: PW, userAgent: null });
      expect(again.ok).toBe(false);
      if (!again.ok) expect(["already_claimed", "invalid_setup_token"]).toContain(again.error);
      expect(await meta.members.list()).toHaveLength(1);
    });

    it("a claim after provider none left a local owner upgrades that same member id", async () => {
      const local = await meta.ensureLocalOwner("Local owner");
      expect(await core.setupRequired()).toBe(true);
      const issued = await claimed();
      expect(issued.member.id).toBe(local.id);
      expect(issued.member.email).toBe("owner@example.com");
      expect(await meta.members.list()).toHaveLength(1);
      expect(await core.setupRequired()).toBe(false);
    });

    it("validation errors create no member row and leave the token usable", async () => {
      const cases: Array<[Partial<{ email: string; displayName: string; password: string }>, string]> = [
        [{ email: "not-an-email" }, "invalid_email"],
        [{ email: "a@b" }, "invalid_email"],
        [{ email: "two@@example.com" }, "invalid_email"],
        [{ email: "sp ace@example.com" }, "invalid_email"],
        [{ displayName: "   " }, "invalid_name"],
        [{ displayName: "x".repeat(121) }, "invalid_name"],
        [{ displayName: "bell\u0007" }, "invalid_name"],
        [{ password: "short" }, "weak_password"],
      ];
      const { token } = await core.issueSetupToken();
      for (const [over, error] of cases) {
        const r = await core.claimOwner({
          setupToken: token, email: "o@example.com", displayName: "O", password: PW, userAgent: null, ...over,
        });
        expect(r).toEqual({ ok: false, error });
      }
      expect(await meta.members.list()).toHaveLength(0);
      const ok = await core.claimOwner({ setupToken: token, email: "o@example.com", displayName: "O", password: PW, userAgent: null });
      expect(ok.ok).toBe(true);
    });
  });

  describe("validators", () => {
    it("validateEmail normalises and refuses implausible addresses", () => {
      expect(validateEmail("  Ada@Example.COM ")).toBe("ada@example.com");
      expect(validateEmail("a.b+c@sub.example.co")).toBe("a.b+c@sub.example.co");
      for (const bad of ["", "ada", "@example.com", "ada@", "ada@example", "ada@.com", "ada@example.", "a@b@c.com", "a b@c.com", "a@b\tc.com", `${"a".repeat(250)}@x.com`]) {
        expect(validateEmail(bad)).toBeNull();
      }
    });
    it("validateDisplayName trims and bounds 1..120 characters", () => {
      expect(validateDisplayName("  Ada  ")).toBe("Ada");
      expect(validateDisplayName("😀".repeat(120))).toBe("😀".repeat(120));
      expect(validateDisplayName("x".repeat(121))).toBeNull();
      expect(validateDisplayName("")).toBeNull();
      expect(validateDisplayName("line\nbreak")).toBeNull();
    });
  });

  // ------------------------------------------------------------------ login

  describe("login", () => {
    it("success issues cookies and a session for the member", async () => {
      const owner = await claimed();
      const r = await core.login({ email: " OWNER@example.com", password: PW, remoteKey: "1.2.3.4", userAgent: "ua" });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.value.member.id).toBe(owner.member.id);
      expect(r.value.setCookie).toHaveLength(2);
      expect(r.value.session.id).not.toBe(owner.session.id);
      const auth = await core.authenticateCookie(cookieHeaderOf(r.value));
      expect(auth?.session.id).toBe(r.value.session.id);
      expect((await meta.activity.list({ limit: 50 })).map((a) => a.action)).toContain("auth.login");
    });

    it("wrong password and unknown email are the same invalid_credentials, and log nothing", async () => {
      await claimed();
      const before = (await meta.activity.list({ limit: 50 })).length;
      const wrong = await core.login({ email: "owner@example.com", password: "not the password", remoteKey: "k", userAgent: null });
      const unknown = await core.login({ email: "nobody@example.com", password: PW, remoteKey: "k", userAgent: null });
      const malformed = await core.login({ email: "not an email", password: PW, remoteKey: "k", userAgent: null });
      expect(wrong).toEqual({ ok: false, error: "invalid_credentials" });
      expect(unknown).toEqual({ ok: false, error: "invalid_credentials" });
      expect(malformed).toEqual({ ok: false, error: "invalid_credentials" });
      expect((await meta.activity.list({ limit: 50 })).length).toBe(before);
    });

    it("the 11th attempt after 10 failures is rate_limited even with the right password; the window expiry resets", async () => {
      await claimed();
      for (let i = 0; i < 10; i++) {
        const r = await core.login({ email: "owner@example.com", password: `wrong-${i}-password`, remoteKey: "10.0.0.1", userAgent: null });
        expect(r).toEqual({ ok: false, error: "invalid_credentials" });
      }
      expect(await core.login({ email: "owner@example.com", password: PW, remoteKey: "10.0.0.1", userAgent: null }))
        .toEqual({ ok: false, error: "rate_limited" });
      // Case changes do not dodge the key.
      expect(await core.login({ email: "OWNER@example.com", password: PW, remoteKey: "10.0.0.1", userAgent: null }))
        .toEqual({ ok: false, error: "rate_limited" });
      // Another remote key for the same email is not locked (no per-address-only cap either way).
      expect((await core.login({ email: "owner@example.com", password: PW, remoteKey: "10.0.0.2", userAgent: null })).ok).toBe(true);
      // Still limited just inside the window; rate-limited replies do not extend it.
      t += 15 * MIN - 1;
      expect((await core.login({ email: "owner@example.com", password: PW, remoteKey: "10.0.0.1", userAgent: null })).ok).toBe(false);
      t += 2;
      expect((await core.login({ email: "owner@example.com", password: PW, remoteKey: "10.0.0.1", userAgent: null })).ok).toBe(true);
    });

    it("a concurrent burst cannot outrun the limit", async () => {
      await claimed();
      const burst = await Promise.all(
        Array.from({ length: 15 }, () =>
          core.login({ email: "owner@example.com", password: "wrong password!", remoteKey: "burst", userAgent: null })),
      );
      expect(burst.filter((r) => !r.ok && r.error === "rate_limited")).toHaveLength(5);
      expect(burst.filter((r) => !r.ok && r.error === "invalid_credentials")).toHaveLength(10);
    });

    it("a success clears the key's failure count", async () => {
      await claimed();
      for (let i = 0; i < 9; i++) {
        await core.login({ email: "owner@example.com", password: "wrong password!", remoteKey: "r", userAgent: null });
      }
      expect((await core.login({ email: "owner@example.com", password: PW, remoteKey: "r", userAgent: null })).ok).toBe(true);
      for (let i = 0; i < 9; i++) {
        await core.login({ email: "owner@example.com", password: "wrong password!", remoteKey: "r", userAgent: null });
      }
      expect((await core.login({ email: "owner@example.com", password: PW, remoteKey: "r", userAgent: null })).ok).toBe(true);
    });

    it("a disabled member cannot log in", async () => {
      const owner = await claimed();
      const editor = await meta.members.create({
        email: "ed@example.com", displayName: "Ed", role: "editor", passwordHash: await hashPassword(PW),
      });
      expect((await core.login({ email: "ed@example.com", password: PW, remoteKey: "k", userAgent: null })).ok).toBe(true);
      await meta.members.update(editor.id, { disabledAt: t });
      expect(await core.login({ email: "ed@example.com", password: PW, remoteKey: "k", userAgent: null }))
        .toEqual({ ok: false, error: "invalid_credentials" });
      expect(owner.member.id).not.toBe(editor.id);
    });

    it("a credential-less member (provider-none owner) cannot log in", async () => {
      await meta.ensureLocalOwner("Local owner");
      await meta.members.create({ email: "nopw@example.com", displayName: "No PW", role: "editor", passwordHash: null });
      expect(await core.login({ email: "nopw@example.com", password: PW, remoteKey: "k", userAgent: null }))
        .toEqual({ ok: false, error: "invalid_credentials" });
    });
  });

  // ------------------------------------------------------------------ authenticateCookie

  describe("authenticateCookie", () => {
    it("valid cookie → member; after logout → null", async () => {
      const issued = await claimed();
      const header = cookieHeaderOf(issued);
      expect((await core.authenticateCookie(header))?.member.id).toBe(issued.member.id);
      // Also accepts an array header.
      expect((await core.authenticateCookie(header.split("; ")))?.member.id).toBe(issued.member.id);
      await core.logout(issued.session.id);
      expect(await core.authenticateCookie(header)).toBeNull();
    });

    it("logout calls ctx.onSessionRevoked with the session id after revoking; a throwing hook never fails it", async () => {
      const issued = await claimed();
      const revoked: string[] = [];
      const hooked = createBuiltinAuthCore({ ...ctx, onSessionRevoked: (id) => { revoked.push(id); } });
      await hooked.logout(issued.session.id);
      expect(revoked).toEqual([issued.session.id]);
      expect((await meta.sessions.getByTokenHash(hashSessionToken(rawSessionToken(issued))))?.revokedAt).not.toBeNull();
      expect(await hooked.authenticateCookie(cookieHeaderOf(issued))).toBeNull();

      const second = await claimedLogin();
      const throwing = createBuiltinAuthCore({ ...ctx, onSessionRevoked: () => { throw new Error("boom"); } });
      await expect(throwing.logout(second.session.id)).resolves.toBeUndefined();
      expect(await throwing.authenticateCookie(cookieHeaderOf(second))).toBeNull();
    });

    it("an expired session → null", async () => {
      const issued = await claimed();
      t += DEFAULT_SESSION_TTL_MS - 1;
      expect(await core.authenticateCookie(cookieHeaderOf(issued))).not.toBeNull();
      t += 1;
      expect(await core.authenticateCookie(cookieHeaderOf(issued))).toBeNull();
    });

    it("a disabled member → null", async () => {
      await claimed();
      await meta.members.create({ email: "ed@example.com", displayName: "Ed", role: "editor", passwordHash: await hashPassword(PW) });
      const r = await core.login({ email: "ed@example.com", password: PW, remoteKey: "k", userAgent: null });
      if (!r.ok) throw new Error(r.error);
      expect(await core.authenticateCookie(cookieHeaderOf(r.value))).not.toBeNull();
      await meta.members.update(r.value.member.id, { disabledAt: t });
      expect(await core.authenticateCookie(cookieHeaderOf(r.value))).toBeNull();
    });

    it("a duplicated session cookie name → null", async () => {
      const issued = await claimed();
      const raw = rawSessionToken(issued);
      expect(await core.authenticateCookie(`dm_session=${raw}; dm_session=${raw}`)).toBeNull();
      expect(await core.authenticateCookie(`dm_session=${raw}; dm_session=${mintSessionToken()}`)).toBeNull();
    });

    it("no / unknown / malformed / other-scheme cookie → null", async () => {
      const issued = await claimed();
      const raw = rawSessionToken(issued);
      expect(await core.authenticateCookie(undefined)).toBeNull();
      expect(await core.authenticateCookie("")).toBeNull();
      expect(await core.authenticateCookie(`dm_session=${mintSessionToken()}`)).toBeNull();
      expect(await core.authenticateCookie("dm_session=@@@")).toBeNull();
      expect(await core.authenticateCookie(`__Host-dm_session=${raw}`)).toBeNull();
    });

    it("touches lastSeenAt at most once per minute", async () => {
      const issued = await claimed();
      const header = cookieHeaderOf(issued);
      const hash = issued.session.tokenHash;
      const initial = (await meta.sessions.getByTokenHash(hash))!.lastSeenAt;
      t += 30 * 1000;
      await core.authenticateCookie(header);
      expect((await meta.sessions.getByTokenHash(hash))!.lastSeenAt).toBe(initial);
      t = initial + 61 * 1000;
      const touched = await core.authenticateCookie(header);
      expect(touched?.session.lastSeenAt).toBe(t);
      expect((await meta.sessions.getByTokenHash(hash))!.lastSeenAt).toBe(t);
      const bumpedAt = t;
      t += 59 * 1000;
      await core.authenticateCookie(header);
      expect((await meta.sessions.getByTokenHash(hash))!.lastSeenAt).toBe(bumpedAt);
    });
  });

  // ------------------------------------------------------------------ invites

  describe("invites", () => {
    async function invite(email: string | null, opts: { expiresIn?: number; role?: "editor" | "commenter" } = {}) {
      const owner = (await meta.members.list()).find((m) => m.role === "owner") ?? (await claimed()).member;
      const raw = mintSessionToken();
      const row = await meta.invites.create({
        tokenHash: hashSessionToken(raw), email, role: opts.role ?? "commenter", createdBy: owner.id,
        expiresAt: t + (opts.expiresIn ?? 7 * 24 * HOUR),
      });
      return { raw, row };
    }

    it("inviteInfo then accept → member with the invite role and a session; reuse → invalid_invite", async () => {
      await claimed();
      const { raw, row } = await invite(null, { role: "editor" });
      expect(await core.inviteInfo(raw)).toEqual({ ok: true, value: { email: null, role: "editor", expiresAt: row.expiresAt } });
      const accepted = await core.acceptInvite({ inviteToken: raw, email: "New@Example.com", displayName: "Newbie", password: PW, userAgent: null });
      expect(accepted.ok).toBe(true);
      if (!accepted.ok) return;
      expect(accepted.value.member).toMatchObject({ role: "editor", email: "new@example.com", displayName: "Newbie" });
      expect(accepted.value.setCookie).toHaveLength(2);
      expect((await core.authenticateCookie(cookieHeaderOf(accepted.value)))?.member.id).toBe(accepted.value.member.id);
      expect((await meta.activity.list({ limit: 50 })).map((a) => a.action)).toContain("invite.accepted");
      // Single use.
      expect(await core.inviteInfo(raw)).toEqual({ ok: false, error: "invalid_invite" });
      expect(await core.acceptInvite({ inviteToken: raw, email: "other@example.com", displayName: "O", password: PW, userAgent: null }))
        .toEqual({ ok: false, error: "invalid_invite" });
      // The new member can log in with the chosen password.
      expect((await core.login({ email: "new@example.com", password: PW, remoteKey: "k", userAgent: null })).ok).toBe(true);
    });

    it("an email-bound invite refuses another email with email_mismatch", async () => {
      await claimed();
      const { raw } = await invite("bound@example.com");
      expect((await core.inviteInfo(raw)).ok).toBe(true);
      expect(await core.acceptInvite({ inviteToken: raw, email: "else@example.com", displayName: "E", password: PW, userAgent: null }))
        .toEqual({ ok: false, error: "email_mismatch" });
      const ok = await core.acceptInvite({ inviteToken: raw, email: "BOUND@example.com", displayName: "B", password: PW, userAgent: null });
      expect(ok.ok).toBe(true);
    });

    it("an expired invite → invite_expired", async () => {
      await claimed();
      const { raw } = await invite(null, { expiresIn: HOUR });
      t += HOUR;
      expect(await core.inviteInfo(raw)).toEqual({ ok: false, error: "invite_expired" });
      expect(await core.acceptInvite({ inviteToken: raw, email: "late@example.com", displayName: "L", password: PW, userAgent: null }))
        .toEqual({ ok: false, error: "invite_expired" });
    });

    it("a revoked or unknown invite → invalid_invite", async () => {
      await claimed();
      const { raw, row } = await invite(null);
      await meta.invites.revoke(row.id, t);
      expect(await core.inviteInfo(raw)).toEqual({ ok: false, error: "invalid_invite" });
      expect(await core.inviteInfo(mintSessionToken())).toEqual({ ok: false, error: "invalid_invite" });
      expect(await core.inviteInfo("")).toEqual({ ok: false, error: "invalid_invite" });
    });

    it("accepting with an email already taken → email_taken; validation runs first", async () => {
      await claimed();
      const { raw } = await invite(null);
      expect(await core.acceptInvite({ inviteToken: raw, email: "owner@example.com", displayName: "Dup", password: PW, userAgent: null }))
        .toEqual({ ok: false, error: "email_taken" });
      expect(await core.acceptInvite({ inviteToken: raw, email: "fine@example.com", displayName: "F", password: "short", userAgent: null }))
        .toEqual({ ok: false, error: "weak_password" });
      expect((await meta.members.list()).length).toBe(1);
      expect((await core.acceptInvite({ inviteToken: raw, email: "fine@example.com", displayName: "F", password: PW, userAgent: null })).ok).toBe(true);
    });
  });
});
