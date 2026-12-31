/**
 * Builtin auth core (p2-interfaces §4): the logic half of email + password sign-in for the OSS
 * server. No HTML and no HTTP routes; `builtin.ts` (auth-pages) serves those on top of this.
 *
 * Security rules this file keeps:
 *  - Passwords are scrypt-hashed (password.ts); session / setup / invite tokens are 256-bit random
 *    values stored only as their sha256 hex (session-token.ts).
 *  - The setup token is single use: MetaStore.claimOwner deletes it in the claim transaction, and a
 *    new issue replaces any previous one.
 *  - Unknown email, disabled member, credential-less member and wrong password are the SAME error
 *    (`invalid_credentials`) after the same amount of scrypt work.
 *  - A request to join is a MetaStore registration, never a member, so it can sign nobody in, and
 *    neither asking nor signing in reveals whether an email is known.
 *  - A password reset link goes only to the member's own address, works once and for an hour, and is
 *    stored only as its hash. Asking for one never reveals whether an email is known.
 *  - Failed logins are rate limited per (remoteKey, email) BEFORE any hashing.
 *  - Nothing here logs or records a password, raw token, or hash.
 */

import { randomInt } from "node:crypto";
import {
  KV_INSTALL,
  MetaConflictError,
  type AcceptInviteResult,
  type ActivityInput,
  type ClaimOwnerResult,
  type InviteRole,
  type MemberRecord,
  type SessionRecord,
} from "@draftmesh/platform/meta/meta-store";
import type {
  AuthenticatedMember,
  AuthProviderContext,
  BuiltinAuthCore,
  BuiltinAuthError,
  BuiltinResult,
  CookiePolicy,
  IssuedSession,
  OutgoingEmail,
} from "../provider.js";
import { cookiePolicyFor } from "../oss-cookies.js";
import { checkPasswordStrength, dummyPasswordHash, hashPassword, verifyPassword } from "../password.js";
import { DEFAULT_SESSION_TTL_MS, hashSessionToken, mintSessionToken } from "../session-token.js";

/** One-time setup link lifetime. */
export const SETUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** Failed-login budget per (remoteKey, email) within the window. */
export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** lastSeenAt is bumped at most this often per session. */
export const SESSION_TOUCH_INTERVAL_MS = 60 * 1000;

/** Most requests to join waiting at once; beyond it new ones are refused until an owner decides some. */
export const REGISTRATION_MAX_PENDING = 200;
/** An undecided request to join is dropped after this long. */
export const REGISTRATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Password reset link lifetime, and how many unused ones a member can hold: at most that many emails an hour. */
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
export const PASSWORD_RESET_MAX_LIVE = 3;

/** No 0/O, 1/I/L or U: the code is read out and compared by people. 30 symbols. */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The code that ties a request to join to the person who sent it, such as "K7QF-3MXD". */
export function mintRegistrationCode(): string {
  const chars = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]!);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

const SESSION_TTL_SECONDS = Math.floor(DEFAULT_SESSION_TTL_MS / 1000);
const MAX_EMAIL_LENGTH = 254;
const MAX_DISPLAY_NAME_CHARS = 120;
const MAX_USER_AGENT_LENGTH = 512;
/** Sweep the in-memory failure map once it holds this many keys. */
const FAILURE_SWEEP_THRESHOLD = 10_000;

const CONTROL_CHARS = /\p{Cc}/u;
const WHITESPACE = /\s/u;

/** Normalised (trimmed, lower-cased) email, or null when it is not a plausible address. */
export function validateEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return null;
  if (WHITESPACE.test(email) || CONTROL_CHARS.test(email)) return null;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@")) return null;
  const domain = email.slice(at + 1);
  const dot = domain.indexOf(".");
  if (dot <= 0 || domain.endsWith(".")) return null;
  return email;
}

/** Trimmed display name, or null when empty, longer than 120 characters, or containing control characters. */
export function validateDisplayName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  const chars = [...name].length;
  if (chars < 1 || chars > MAX_DISPLAY_NAME_CHARS) return null;
  if (CONTROL_CHARS.test(name)) return null;
  return name;
}

interface SetupKvValue { hash: string; expiresAt: number }

type Validated = { ok: true; email: string; displayName: string } | { ok: false; error: BuiltinAuthError };

function validateNewAccount(input: { email: string; displayName: string; password: string }): Validated {
  const email = validateEmail(input.email);
  if (email === null) return { ok: false, error: "invalid_email" };
  const displayName = validateDisplayName(input.displayName);
  if (displayName === null) return { ok: false, error: "invalid_name" };
  if (checkPasswordStrength(input.password) !== "ok") return { ok: false, error: "weak_password" };
  return { ok: true, email, displayName };
}

function capUserAgent(userAgent: string | null): string | null {
  if (typeof userAgent !== "string" || userAgent === "") return null;
  return userAgent.length > MAX_USER_AGENT_LENGTH ? userAgent.slice(0, MAX_USER_AGENT_LENGTH) : userAgent;
}

function isUsableToken(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 512;
}

export function createBuiltinAuthCore(ctx: AuthProviderContext): BuiltinAuthCore {
  const meta = ctx.meta;
  const now = (): number => ctx.now?.() ?? Date.now();
  const cookies = (): CookiePolicy => cookiePolicyFor(ctx.publicOrigin());

  /** key → failure timestamps (ascending) within the window. */
  const failures = new Map<string, number[]>();

  const recentFailures = (key: string, at: number): number[] => {
    const list = failures.get(key);
    if (!list) return [];
    const cutoff = at - LOGIN_FAILURE_WINDOW_MS;
    const live = list.filter((t) => t > cutoff);
    if (live.length === 0) failures.delete(key);
    else if (live.length !== list.length) failures.set(key, live);
    return live;
  };

  const recordFailure = (key: string, at: number): void => {
    const live = recentFailures(key, at);
    live.push(at);
    failures.set(key, live);
    if (failures.size > FAILURE_SWEEP_THRESHOLD) {
      for (const k of [...failures.keys()]) recentFailures(k, at);
    }
  };

  const audit = async (input: ActivityInput): Promise<void> => {
    try {
      await meta.activity.append(input);
    } catch {
      // The sign-in already committed; an audit write failure must not undo it. No secrets here.
      ctx.log(`auth: could not record activity ${input.action}`);
    }
  };

  const issued = (member: MemberRecord, session: SessionRecord, rawToken: string): IssuedSession => {
    const policy = cookies();
    return {
      member,
      session,
      setCookie: [
        policy.serializeSession(rawToken, SESSION_TTL_SECONDS),
        policy.serializeCsrf(session.csrf, SESSION_TTL_SECONDS),
      ],
    };
  };

  const mintSession = (userAgent: string | null, at: number) => {
    const raw = mintSessionToken();
    const csrf = mintSessionToken();
    return {
      raw,
      session: {
        tokenHash: hashSessionToken(raw),
        csrf,
        expiresAt: at + DEFAULT_SESSION_TTL_MS,
        userAgent: capUserAgent(userAgent),
      },
    };
  };

  const productName = ctx.product?.name ?? "DraftMesh";
  const origin = (): string => ctx.publicOrigin().replace(/\/+$/, "");

  const onSessionRevoked = (sessionId: string): void => {
    try {
      ctx.onSessionRevoked?.(sessionId);
    } catch {
      // Closing live connections is best effort; the session is already revoked.
    }
  };

  /** false when it could not be sent. The log says why without the address, the text or the link. */
  const trySend = async (what: string, email: OutgoingEmail): Promise<boolean> => {
    try {
      if (ctx.sendEmail === undefined) throw new Error("email is not set up");
      await ctx.sendEmail(email);
      return true;
    } catch (err) {
      const { code, responseCode } = err as { code?: unknown; responseCode?: unknown };
      const why = [code, responseCode].filter((v) => typeof v === "string" || typeof v === "number").join(" ");
      ctx.log(`auth: could not send ${what} (${why || (err instanceof Error ? err.name : "error")})`);
      return false;
    }
  };

  const sendPasswordReset = async (email: string): Promise<void> => {
    const member = await meta.members.getByEmail(email);
    if (member === null || member.email === null || member.disabledAt !== null || member.passwordHash === null) return;
    const token = mintSessionToken();
    const tokenHash = hashSessionToken(token);
    const at = now();
    const stored = await meta.passwordResets.create({
      tokenHash,
      memberId: member.id,
      now: at,
      expiresAt: at + PASSWORD_RESET_TTL_MS,
      maxLive: PASSWORD_RESET_MAX_LIVE,
    });
    if (!stored) return;
    const sent = await trySend("a password reset email", {
      to: member.email,
      subject: `Reset your ${productName} password`,
      text:
        `Someone asked to reset the password of your ${productName} account at ${origin()}.\n\n` +
        `To choose a new password, open this link. It works once, for one hour:\n\n` +
        `${origin()}/auth/reset?token=${token}\n\n` +
        "If this wasn't you, ignore this email. Your password stays the same.\n",
    });
    // A link nobody received must not count against the next try.
    if (!sent) await meta.passwordResets.remove(tokenHash);
  };

  return {
    cookies,

    async setupRequired(): Promise<boolean> {
      return (await meta.members.countCredentialedOwners()) === 0;
    },

    async issueSetupToken(): Promise<{ token: string; url: string; expiresAt: number }> {
      const token = mintSessionToken();
      const expiresAt = now() + SETUP_TOKEN_TTL_MS;
      const value: SetupKvValue = { hash: hashSessionToken(token), expiresAt };
      const encoded = JSON.stringify(value);
      for (let attempt = 0; ; attempt++) {
        const existing = await meta.kv.get(KV_INSTALL, "setup");
        try {
          await meta.kv.put(KV_INSTALL, "setup", encoded, existing?.version ?? null);
          break;
        } catch (err) {
          if (attempt === 0 && err instanceof MetaConflictError && err.reason === "kv_version") continue;
          throw err;
        }
      }
      return { token, url: `${origin()}/auth/setup?token=${token}`, expiresAt };
    },

    async claimOwner(input): Promise<BuiltinResult<IssuedSession>> {
      if (!isUsableToken(input.setupToken)) return { ok: false, error: "invalid_setup_token" };
      const valid = validateNewAccount(input);
      if (!valid.ok) return valid;
      const passwordHash = await hashPassword(input.password);
      const at = now();
      const { raw, session } = mintSession(input.userAgent, at);
      let result: ClaimOwnerResult;
      try {
        result = await meta.claimOwner({
          setupTokenHash: hashSessionToken(input.setupToken),
          now: at,
          member: { email: valid.email, displayName: valid.displayName, passwordHash },
          session,
        });
      } catch (err) {
        if (err instanceof MetaConflictError && err.reason === "email_taken") return { ok: false, error: "email_taken" };
        throw err;
      }
      if (!result.ok) return { ok: false, error: result.error };
      await audit({ actorId: result.member.id, actorKind: "member", action: "auth.setup_claimed", at });
      return { ok: true, value: issued(result.member, result.session, raw) };
    },

    async login(input): Promise<BuiltinResult<IssuedSession>> {
      const at = now();
      const normalized = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
      const key = `${String(input.remoteKey)}|${normalized}`;
      if (recentFailures(key, at).length >= LOGIN_MAX_FAILURES) return { ok: false, error: "rate_limited" };
      // Count the attempt as a failure BEFORE the first await, so concurrent attempts each take a
      // slot and a burst cannot all pass the check above. A success clears the key.
      recordFailure(key, at);

      const password = typeof input.password === "string" ? input.password : "";
      const fail = (): BuiltinResult<IssuedSession> => ({ ok: false, error: "invalid_credentials" });

      const email = validateEmail(normalized);
      const member = email === null ? null : await meta.members.getByEmail(email);
      if (member === null || member.disabledAt !== null || member.passwordHash === null) {
        // Same scrypt cost as a real check, same error as a wrong password. A waiting request to join is
        // not mentioned either: saying so would tell unknown emails from registered ones.
        await verifyPassword(password, await dummyPasswordHash());
        return fail();
      }
      if (!(await verifyPassword(password, member.passwordHash))) return fail();

      failures.delete(key);
      const { raw, session } = mintSession(input.userAgent, now());
      const created = await meta.sessions.create({ ...session, memberId: member.id });
      await audit({ actorId: member.id, actorKind: "member", action: "auth.login", at: now() });
      return { ok: true, value: issued(member, created, raw) };
    },

    async register(input): Promise<BuiltinResult<{ code: string }>> {
      const valid = validateNewAccount(input);
      if (!valid.ok) return valid;
      // Hash before any lookup, so the time taken does not tell whether the email is known.
      const passwordHash = await hashPassword(input.password);
      const at = now();
      const code = mintRegistrationCode();
      const result = await meta.requestRegistration({
        now: at,
        code,
        member: { email: valid.email, displayName: valid.displayName, passwordHash },
        emailVerified: false,
        maxPending: REGISTRATION_MAX_PENDING,
        expireBefore: at - REGISTRATION_TTL_MS,
      });
      // `full` and `already_member` are not reported. Requests for a member's email take no slot, so an
      // answer that changed when the queue filled up would tell members from strangers. The code of a
      // dropped request matches nothing in the owner's list, so nobody can be approved by mistake.
      if (result.ok && result.created) {
        await audit({
          actorId: null,
          actorKind: "system",
          action: "registration.requested",
          detail: { registrationId: result.registration.id, email: result.registration.email },
          at,
        });
      }
      return { ok: true, value: { code } };
    },

    async requestPasswordReset(rawEmail: string): Promise<BuiltinResult<null>> {
      const email = validateEmail(rawEmail);
      if (email === null) return { ok: false, error: "invalid_email" };
      void sendPasswordReset(email).catch((err: unknown) => {
        ctx.log(`auth: a password reset request failed (${err instanceof Error ? err.name : "error"})`);
      });
      return { ok: true, value: null };
    },

    async passwordResetUsable(resetToken: string): Promise<boolean> {
      return isUsableToken(resetToken) && (await meta.passwordResets.find(hashSessionToken(resetToken), now())) !== null;
    },

    async resetPassword(input): Promise<BuiltinResult<null>> {
      if (!isUsableToken(input.resetToken)) return { ok: false, error: "invalid_reset" };
      const tokenHash = hashSessionToken(input.resetToken);
      // Before any hashing, so a made-up token costs nothing. The store checks again as it uses the token.
      if ((await meta.passwordResets.find(tokenHash, now())) === null) return { ok: false, error: "invalid_reset" };
      if (checkPasswordStrength(input.password) !== "ok") return { ok: false, error: "weak_password" };
      const passwordHash = await hashPassword(input.password);
      const at = now();
      const result = await meta.resetPassword({ tokenHash, passwordHash, now: at });
      if (result === null) return { ok: false, error: "invalid_reset" };
      const { member, revokedSessionIds } = result;
      for (const id of revokedSessionIds) onSessionRevoked(id);
      // Someone who failed to sign in too often and then chose a new password must be able to use it.
      for (const key of [...failures.keys()]) {
        if (key.slice(key.indexOf("|") + 1) === member.email) failures.delete(key);
      }
      await audit({ actorId: member.id, actorKind: "member", action: "auth.password_reset", at });
      if (member.email !== null) {
        void trySend("a password change notice", {
          to: member.email,
          subject: `Your ${productName} password was changed`,
          text:
            `The password of your ${productName} account at ${origin()} was just changed, and every browser was signed out.\n\n` +
            `If this wasn't you, reset it again at ${origin()}/auth/forgot and tell the owner of this ${productName}.\n`,
        });
      }
      return { ok: true, value: null };
    },

    async logout(sessionId: string): Promise<void> {
      await meta.sessions.revoke(sessionId, now());
      onSessionRevoked(sessionId);
    },

    async authenticateCookie(cookieHeader): Promise<AuthenticatedMember | null> {
      const { session: raw } = cookies().read(cookieHeader);
      if (raw === null) return null;
      const session = await meta.sessions.getByTokenHash(hashSessionToken(raw));
      const at = now();
      if (session === null || session.revokedAt !== null || session.expiresAt <= at) return null;
      const member = await meta.members.get(session.memberId);
      if (member === null || member.disabledAt !== null) return null;
      if (at - session.lastSeenAt >= SESSION_TOUCH_INTERVAL_MS) {
        try {
          await meta.sessions.touch(session.id, at);
          return { member, session: { ...session, lastSeenAt: at } };
        } catch {
          // Best effort: a failed bump never fails authentication.
        }
      }
      return { member, session };
    },

    async inviteInfo(inviteToken: string): Promise<BuiltinResult<{ email: string | null; role: InviteRole; expiresAt: number }>> {
      if (!isUsableToken(inviteToken)) return { ok: false, error: "invalid_invite" };
      const invite = await meta.invites.getByTokenHash(hashSessionToken(inviteToken));
      if (invite === null || invite.revokedAt !== null || invite.acceptedAt !== null) {
        return { ok: false, error: "invalid_invite" };
      }
      if (invite.expiresAt <= now()) return { ok: false, error: "invite_expired" };
      return { ok: true, value: { email: invite.email, role: invite.role, expiresAt: invite.expiresAt } };
    },

    async acceptInvite(input): Promise<BuiltinResult<IssuedSession>> {
      if (!isUsableToken(input.inviteToken)) return { ok: false, error: "invalid_invite" };
      const valid = validateNewAccount(input);
      if (!valid.ok) return valid;
      const passwordHash = await hashPassword(input.password);
      const at = now();
      const { raw, session } = mintSession(input.userAgent, at);
      let result: AcceptInviteResult;
      try {
        result = await meta.acceptInvite({
          inviteTokenHash: hashSessionToken(input.inviteToken),
          now: at,
          member: { email: valid.email, displayName: valid.displayName, passwordHash },
          session,
        });
      } catch (err) {
        if (err instanceof MetaConflictError && err.reason === "email_taken") return { ok: false, error: "email_taken" };
        throw err;
      }
      if (!result.ok) return { ok: false, error: result.error };
      await audit({
        actorId: result.member.id,
        actorKind: "member",
        action: "invite.accepted",
        detail: { inviteId: result.invite.id, role: result.invite.role },
        at,
      });
      return { ok: true, value: issued(result.member, result.session, raw) };
    },
  };
}
