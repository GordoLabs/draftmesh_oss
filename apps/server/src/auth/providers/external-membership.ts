/**
 * External sign-in membership policy (Phase 6, p6-external-membership): who may get a session
 * after an `oidc` / `workos` upstream has vouched for an identity. Pure logic over the MetaStore;
 * no HTTP (the external-provider routes call this).
 *
 * Only these get a session: an existing linked member (by subject), an existing member whose
 * VERIFIED email matches, the owner bootstrapping through the printed setup link, or an invited
 * email (by link, or a bound invite matched by VERIFIED email). Anyone else is refused and no row
 * of any kind is created, except that with auth.allowRegistration an uninvited login records a request
 * to join for an owner to decide. That request is not a member and gets no session.
 *
 * Never written to activity detail, logs or errors: the subject, a token, nonce, state or IdP claims.
 */

import {
  KV_INSTALL,
  MetaConflictError,
  type AcceptInviteResult,
  type ActivityInput,
  type ClaimOwnerResult,
  type InviteRecord,
  type MemberRecord,
  type MetaStore,
  type NewSession,
} from "@draftmesh/platform/meta/meta-store";
import type { CookiePolicy, IssuedSession } from "../provider.js";
import { constantTimeEqual } from "../pkce.js";
import { DEFAULT_SESSION_TTL_MS, hashSessionToken, mintSessionToken } from "../session-token.js";
import {
  mintRegistrationCode,
  REGISTRATION_MAX_PENDING,
  REGISTRATION_TTL_MS,
  validateDisplayName,
  validateEmail,
} from "./builtin-core.js";
import {
  externalSubjectKey,
  subjectInNamespace,
  UpstreamAuthError,
  type ExternalIdentity,
  type ExternalProviderKind,
} from "./external-types.js";

export type ExternalSignInIntent =
  | { kind: "login" }
  | { kind: "setup"; setupTokenHash: string }
  | { kind: "invite"; inviteTokenHash: string };

export type ExternalSignInError =
  | "not_invited" | "member_disabled" | "email_missing" | "email_unverified" | "email_taken"
  | "email_mismatch" | "invalid_setup_token" | "invalid_invite" | "invite_expired"
  /** The address changes under full-Unicode lower-casing beyond A-Z (for example U+212A KELVIN SIGN
   *  → "k"), so it could fold onto a different member's or invite's address. */
  | "email_unsupported"
  /** auth.allowRegistration: a request to join is waiting for an owner / too many are waiting. */
  | "registration_pending" | "registration_full";

export type ExternalSignInPath = "subject" | "email_link" | "setup_claimed" | "invite_accepted" | "invite_matched";

export type ExternalSignInResult =
  | { ok: true; issued: IssuedSession; path: ExternalSignInPath }
  | { ok: false; error: ExternalSignInError; /** normalised email when known, for the page copy */ email: string | null; /** registration_pending: the request's code */ code?: string };

export interface SignInExternalInput {
  meta: MetaStore;
  cookies: CookiePolicy;
  providerKind: ExternalProviderKind;
  subjectNamespace: string;
  identity: ExternalIdentity;
  intent: ExternalSignInIntent;
  requireVerifiedEmail: boolean;
  /** auth.allowRegistration. Default false. */
  allowRegistration?: boolean;
  userAgent: string | null;
  now: number;
  log(line: string): void;
}

const SESSION_TTL_SECONDS = Math.floor(DEFAULT_SESSION_TTL_MS / 1000);
const MAX_USER_AGENT_LENGTH = 512;
const MAX_SUBJECT_LENGTH = 255;
const MAX_DISPLAY_NAME_CHARS = 120;
const MAX_SETUP_TOKEN_LENGTH = 128;
const MAX_INVITE_TOKEN_LENGTH = 512;
const CONTROL_CHARS = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL = /\p{Cc}/gu;

function capUserAgent(userAgent: string | null): string | null {
  if (typeof userAgent !== "string" || userAgent === "") return null;
  return userAgent.length > MAX_USER_AGENT_LENGTH ? userAgent.slice(0, MAX_USER_AGENT_LENGTH) : userAgent;
}

/** A fresh session (the raw token is kept for the cookie only); mirrors builtin-core's mintSession. */
function mintSession(userAgent: string | null, at: number): { raw: string; session: Omit<NewSession, "memberId"> } {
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
}

function issued(cookies: CookiePolicy, member: MemberRecord, session: IssuedSession["session"], raw: string): IssuedSession {
  return {
    member,
    session,
    setCookie: [cookies.serializeSession(raw, SESSION_TTL_SECONDS), cookies.serializeCsrf(session.csrf, SESSION_TTL_SECONDS)],
  };
}

function isSubjectConflict(err: unknown): boolean {
  return err instanceof MetaConflictError && err.reason === "external_subject_taken";
}
function isEmailConflict(err: unknown): boolean {
  return err instanceof MetaConflictError && err.reason === "email_taken";
}

/** A session (MetaStore.sessions.create) + Set-Cookie for an existing ACTIVE member. */
export async function issueMemberSession(
  meta: MetaStore, cookies: CookiePolicy, member: MemberRecord, userAgent: string | null, now: number,
): Promise<IssuedSession> {
  if (member.disabledAt !== null) throw new TypeError("cannot issue a session for a disabled member");
  const { raw, session } = mintSession(userAgent, now);
  const created = await meta.sessions.create({ ...session, memberId: member.id });
  return issued(cookies, member, created, raw);
}

/** Non-consuming check of the printed setup token (kv(install,"setup") JSON {hash, expiresAt}). */
export async function checkSetupToken(meta: MetaStore, rawToken: string, now: number):
  Promise<{ ok: true; tokenHash: string } | { ok: false }> {
  if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > MAX_SETUP_TOKEN_LENGTH) return { ok: false };
  const entry = await meta.kv.get(KV_INSTALL, "setup");
  if (entry === null) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry.value);
  } catch {
    return { ok: false };
  }
  if (parsed === null || typeof parsed !== "object") return { ok: false };
  const value = parsed as { hash?: unknown; expiresAt?: unknown };
  if (typeof value.hash !== "string" || typeof value.expiresAt !== "number") return { ok: false };
  const tokenHash = hashSessionToken(rawToken);
  if (!constantTimeEqual(tokenHash, value.hash)) return { ok: false };
  if (!(value.expiresAt > now)) return { ok: false };
  return { ok: true, tokenHash };
}

/** Non-consuming check of an invite token: exists, not revoked, not accepted, not expired. */
export async function checkInviteToken(meta: MetaStore, rawToken: string, now: number):
  Promise<{ ok: true; tokenHash: string; invite: InviteRecord } | { ok: false; error: "invalid_invite" | "invite_expired" }> {
  if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > MAX_INVITE_TOKEN_LENGTH) {
    return { ok: false, error: "invalid_invite" };
  }
  const tokenHash = hashSessionToken(rawToken);
  const invite = await meta.invites.getByTokenHash(tokenHash);
  if (invite === null || invite.revokedAt !== null || invite.acceptedAt !== null) return { ok: false, error: "invalid_invite" };
  if (invite.expiresAt <= now) return { ok: false, error: "invite_expired" };
  return { ok: true, tokenHash, invite };
}

/** identity.displayName via validateDisplayName; else the email's local part (control chars stripped,
 *  trimmed, <= 120 code points); else "Member". */
export function displayNameFor(identity: ExternalIdentity, email: string): string {
  const fromIdp = validateDisplayName(identity.displayName);
  if (fromIdp !== null) return fromIdp;
  const at = typeof email === "string" ? email.indexOf("@") : -1;
  const local = at > 0 ? email.slice(0, at) : "";
  const stripped = local.replace(CONTROL_CHARS_GLOBAL, "").trim();
  const capped = [...stripped].slice(0, MAX_DISPLAY_NAME_CHARS).join("").trim();
  return capped.length > 0 ? capped : "Member";
}

/**
 * True when `validateEmail`'s full-Unicode lower-casing of the IdP's raw address is the same as
 * lower-casing A-Z alone. The MetaStore folds emails with `toLowerCase()`, which maps some non-ASCII
 * characters (U+212A KELVIN SIGN, U+0130, non-ASCII capitals) onto other strings; the IdP verified one
 * exact string, so a distinct address must never be matched to a member or invite by folding.
 */
export function foldsOnlyAscii(raw: unknown, normalised: string): boolean {
  if (typeof raw !== "string") return false;
  return raw.trim().replace(/[A-Z]/g, (c) => c.toLowerCase()) === normalised;
}

function assertSubject(subject: unknown): asserts subject is string {
  if (
    typeof subject !== "string" ||
    subject.length < 1 ||
    subject.length > MAX_SUBJECT_LENGTH ||
    CONTROL_CHARS.test(subject)
  ) {
    throw new UpstreamAuthError("id_token_invalid", "identity subject malformed");
  }
}

export async function signInExternal(input: SignInExternalInput): Promise<ExternalSignInResult> {
  assertSubject(input.identity?.subject);
  for (let attempt = 0; ; attempt++) {
    try {
      return await attemptSignIn(input);
    } catch (err) {
      // Two concurrent first sign-ins by the same person: the loser restarts at step 1 and finds
      // the subject the winner wrote. Two subjects racing to link one member by email: the loser's
      // compare-and-set misses, and the restart refuses it email_taken at step 4. A second clash is
      // not a race we understand, so rethrow.
      if (attempt === 0 && isSubjectConflict(err)) continue;
      throw err;
    }
  }
}

async function attemptSignIn(input: SignInExternalInput): Promise<ExternalSignInResult> {
  const { meta, cookies, providerKind, subjectNamespace, identity, intent, now } = input;
  const key = externalSubjectKey(subjectNamespace, identity.subject);
  const verified = identity.emailVerified === true;

  const audit = async (entry: ActivityInput): Promise<void> => {
    try {
      await meta.activity.append(entry);
    } catch {
      // The sign-in already committed; an audit write failure must not undo it. No secrets here.
      input.log(`auth: could not record activity ${entry.action}`);
    }
  };
  const refuse = (error: ExternalSignInError, email: string | null): ExternalSignInResult => ({ ok: false, error, email });

  // 1. Known subject. Never overwrite the member's email or display name from the IdP.
  const bySubject = await meta.members.getByExternalSubject(key);
  if (bySubject !== null) {
    if (bySubject.disabledAt !== null) return refuse("member_disabled", bySubject.email);
    const session = await issueMemberSession(meta, cookies, bySubject, input.userAgent, now);
    await audit({ actorId: bySubject.id, actorKind: "member", action: "auth.login", at: now });
    return { ok: true, issued: session, path: "subject" };
  }

  // 2. Email present.
  const email = validateEmail(identity.email);
  if (email === null) return refuse("email_missing", null);
  // Every later step matches by email (steps 4, 6 and 7, and the store's own comparisons), so an
  // address that only matches through non-ASCII folding is refused here, before any of them.
  if (!foldsOnlyAscii(identity.email, email)) return refuse("email_unsupported", null);

  // 3. Verified email, when required.
  if (input.requireVerifiedEmail && !verified) return refuse("email_unverified", email);

  // 4. Existing member by email.
  const byEmail = await meta.members.getByEmail(email);
  if (byEmail !== null) {
    if (byEmail.disabledAt !== null) return refuse("member_disabled", email);
    // A different account at the SAME IdP already holds this member: never relink in one namespace.
    if (byEmail.externalSubject !== null && subjectInNamespace(byEmail.externalSubject, subjectNamespace)) {
      return refuse("email_taken", email);
    }
    // Linking always needs a verified email, whatever requireVerifiedEmail says.
    if (!verified) return refuse("email_unverified", email);
    // Compare-and-set against the subject read above, so a concurrent link by another subject in
    // this namespace cannot be overwritten: on a miss, restart at step 1 (signInExternal's retry).
    const linked = await meta.members.linkExternalSubject(byEmail.id, byEmail.externalSubject, key);
    if (linked === null) throw new MetaConflictError("external_subject_taken");
    if (linked.disabledAt !== null) return refuse("member_disabled", email);
    const session = await issueMemberSession(meta, cookies, linked, input.userAgent, now);
    await audit({ actorId: linked.id, actorKind: "member", action: "auth.linked", detail: { provider: providerKind }, at: now });
    return { ok: true, issued: session, path: "email_link" };
  }

  const displayName = displayNameFor(identity, email);
  const newMember = { email, displayName, externalSubject: key };

  // 5. Setup intent.
  if (intent.kind === "setup") {
    const { raw, session } = mintSession(input.userAgent, now);
    let result: ClaimOwnerResult;
    try {
      result = await meta.claimOwner({ setupTokenHash: intent.setupTokenHash, now, member: newMember, session });
    } catch (err) {
      if (isEmailConflict(err)) return refuse("email_taken", email);
      throw err;
    }
    if (result.ok) {
      await audit({ actorId: result.member.id, actorKind: "member", action: "auth.setup_claimed", at: now });
      return { ok: true, issued: issued(cookies, result.member, result.session, raw), path: "setup_claimed" };
    }
    if (result.error === "invalid_setup_token") return refuse("invalid_setup_token", email);
    if (result.error === "email_taken") return refuse("email_taken", email);
    // already_claimed: someone claimed first; this person may still be invited (step 7).
  }

  // 6. Invite intent.
  if (intent.kind === "invite") {
    const invite = await meta.invites.getByTokenHash(intent.inviteTokenHash);
    // A bound invite requires a verified email whatever the config says.
    if (invite !== null && invite.email !== null && !verified) return refuse("email_unverified", email);
    const { raw, session } = mintSession(input.userAgent, now);
    let result: AcceptInviteResult;
    try {
      result = await meta.acceptInvite({ inviteTokenHash: intent.inviteTokenHash, now, member: newMember, session });
    } catch (err) {
      if (isEmailConflict(err)) return refuse("email_taken", email);
      throw err;
    }
    if (!result.ok) return refuse(result.error, email);
    await audit({
      actorId: result.member.id,
      actorKind: "member",
      action: "invite.accepted",
      detail: { inviteId: result.invite.id, provider: providerKind },
      at: now,
    });
    return { ok: true, issued: issued(cookies, result.member, result.session, raw), path: "invite_accepted" };
  }

  // 7. Login (or setup fall-through): accept the NEWEST open bound invite for a VERIFIED email.
  //    Unbound (email-null) invites are never matched here; they need the link.
  if (verified) {
    let newest: InviteRecord | null = null;
    for (const inv of await meta.invites.list()) {
      if (inv.revokedAt !== null || inv.acceptedAt !== null || !(inv.expiresAt > now)) continue;
      if (inv.email === null || validateEmail(inv.email) !== email) continue;
      // list() is (createdAt, rowid) ascending, so `>=` lets the later-created invite win a tie.
      if (newest === null || inv.createdAt >= newest.createdAt) newest = inv;
    }
    if (newest !== null) {
      const { raw, session } = mintSession(input.userAgent, now);
      let result: AcceptInviteResult | null;
      try {
        result = await meta.acceptInvite({ inviteTokenHash: newest.tokenHash, now, member: newMember, session });
      } catch (err) {
        if (!isEmailConflict(err)) throw err;
        result = null;
      }
      if (result !== null && result.ok) {
        await audit({
          actorId: result.member.id,
          actorKind: "member",
          action: "invite.accepted",
          detail: { inviteId: result.invite.id, provider: providerKind, matched: "email" },
          at: now,
        });
        return { ok: true, issued: issued(cookies, result.member, result.session, raw), path: "invite_matched" };
      }
      // A failure (for example the invite was revoked in a race) falls through to step 8.
    }
  }

  // 8. Registration on: an uninvited person becomes a request for an owner to decide.
  if (input.allowRegistration === true) {
    const requested = await meta.requestRegistration({
      now,
      code: mintRegistrationCode(),
      member: newMember,
      emailVerified: verified,
      maxPending: REGISTRATION_MAX_PENDING,
      expireBefore: now - REGISTRATION_TTL_MS,
    });
    if (requested.ok) {
      if (requested.created) {
        await audit({
          actorId: null,
          actorKind: "system",
          action: "registration.requested",
          detail: { registrationId: requested.registration.id, email, provider: providerKind },
          at: now,
        });
      }
      return { ok: false, error: "registration_pending", email, code: requested.registration.code };
    }
    if (requested.error === "full") return refuse("registration_full", email);
    // already_member: someone took this email or subject between step 4 and here.
    return refuse("email_taken", email);
  }

  // 9. Refuse. No row of any kind; no activity.
  return refuse("not_invited", email);
}
