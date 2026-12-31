// Phase 2 shared contract: the OSS auth provider interfaces. Verbatim from p2-interfaces §4.

import type * as http from "node:http";
import type {
  InviteRole, MemberRecord, MetaStore, SessionRecord,
} from "@draftmesh/platform/meta/meta-store";

export type AuthProviderKind = "none" | "builtin" | "oidc" | "workos";

/** What the sign-in pages are for, when that is not DraftMesh itself. */
export interface AuthProduct {
  /** Said wherever a page would say "DraftMesh". */
  name: string;
  /** What an invitation makes someone, such as "an administrator". */
  roles: Record<InviteRole, string>;
  /** Trusted markup and CSS of its own: `logo` goes above the heading of each page, `style` after the usual rules. */
  look?: { logo: string; style: string };
}

export interface OutgoingEmail { to: string; subject: string; text: string }

export interface AuthProviderContext {
  meta: MetaStore;
  /** Default: DraftMesh and its document roles. */
  product?: AuthProduct;
  /** The public origin, e.g. "http://127.0.0.1:4400" (no trailing slash). A getter because port 0 is resolved after listen. */
  publicOrigin(): string;
  installId: string;
  /** Operator-facing terminal output (the setup link is printed through this). */
  log(line: string): void;
  now?(): number;
  /** Present when the server has email set up. Rejects when the message was not handed over. */
  sendEmail?(email: OutgoingEmail): Promise<void>;
  /**
   * Called after a browser session is revoked (sign-out), so the host can close the live
   * connections it opened (the /v1/events sockets). Optional; a throwing hook never fails the revoke.
   */
  onSessionRevoked?(sessionId: string): void;
}

export interface AuthenticatedMember {
  member: MemberRecord;          // active (disabledAt === null)
  session: SessionRecord;        // the session the cookie named
}

export interface AuthMeSignedIn {
  signedIn: true;
  user: { id: string; email: string; name: string | null };
  /** The install id. NEVER null: null lights the hosted billing/first-run flows in the web. */
  organizationId: string;
  organizationName: string | null;
}
export type AuthMeBody = AuthMeSignedIn | { signedIn: false };

/** Generic over providers, so oidc/workos (later) fit: they own redirect routes and a cookie. */
export interface AuthProvider {
  readonly kind: AuthProviderKind;
  /** True when browsers authenticate with a cookie session (builtin/oidc/workos). none → false. */
  readonly browserSessions: boolean;
  /** Boot hook (none: ensure the local owner; builtin: print the setup link when no credentialed owner). */
  start(): Promise<void>;
  /** Cookie authentication; null for no/invalid/expired/revoked session or disabled member. Never throws on bad input. */
  authenticate(req: http.IncomingMessage): Promise<AuthenticatedMember | null>;
  /** True for the provider's own routes (builtin: /auth/setup, /auth/login, /auth/logout, /auth/invite, /auth/register when enabled, and /auth/forgot and /auth/reset when the server can send email). */
  ownsRoute(method: string, pathname: string): boolean;
  /** Serve an owned route. The front has already applied the Host allowlist and, for POST, the Origin rule. */
  handleRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
  /** Where to send an unauthenticated top-level HTML navigation (null: no sign-in, e.g. none). */
  signInRedirect(req: http.IncomingMessage): Promise<string | null>;
  /** GET /v1/auth/me. null → the front answers 404 (the web then shows its "local" surface). */
  me(req: http.IncomingMessage): Promise<AuthMeBody | null>;
  close(): Promise<void>;
}

export interface NoneAuthProvider extends AuthProvider {
  readonly kind: "none";
  /** The local owner member (ensured at start()). */
  owner(): Promise<MemberRecord>;
}

// ---------- builtin core (auth-core implements; auth-pages consumes) ----------

export interface CookiePolicy {
  sessionName: string;           // "__Host-dm_session" (https) | "dm_session" (http)
  csrfName: string;              // "__Host-dm_csrf"    (https) | "dm_csrf"    (http)
  secure: boolean;               // true iff publicOrigin is https
  serializeSession(token: string, maxAgeSeconds: number): string;   // HttpOnly; SameSite=Lax; Path=/
  serializeCsrf(value: string, maxAgeSeconds: number): string;      // NOT HttpOnly (web reads it); SameSite=Strict; Path=/
  clear(): string[];                                                 // Max-Age=0 for both
  /** Reads ONLY this policy's names; a name present twice → that cookie is null (cloud parity, authkit-session.ts:87). */
  read(cookieHeader: string | string[] | undefined): { session: string | null; csrf: string | null };
}

export interface IssuedSession {
  member: MemberRecord;
  session: SessionRecord;
  /** Set-Cookie header values (session + csrf). The raw session token appears only here. */
  setCookie: string[];
}

export type BuiltinAuthError =
  | "invalid_setup_token" | "already_claimed" | "invalid_credentials" | "rate_limited"
  | "invalid_invite" | "invite_expired" | "email_taken" | "email_mismatch"
  | "weak_password" | "invalid_email" | "invalid_name"
  | "registration_full" | "invalid_reset";
export type BuiltinResult<T> = { ok: true; value: T } | { ok: false; error: BuiltinAuthError };

export interface BuiltinAuthCore {
  cookies(): CookiePolicy;                                  // from ctx.publicOrigin() at call time
  setupRequired(): Promise<boolean>;                        // countCredentialedOwners() === 0
  /** Mint (replacing any previous) the one-time setup token; 24h expiry; url = `${origin}/auth/setup?token=<raw>`. */
  issueSetupToken(): Promise<{ token: string; url: string; expiresAt: number }>;
  claimOwner(input: { setupToken: string; email: string; displayName: string; password: string; userAgent: string | null }): Promise<BuiltinResult<IssuedSession>>;
  login(input: { email: string; password: string; remoteKey: string; userAgent: string | null }): Promise<BuiltinResult<IssuedSession>>;
  /**
   * Record a request to join (auth.allowRegistration; the caller gates on it). Signs nobody in. The
   * answer has the same shape for a new, an already waiting and an already registered email: a code
   * for this request, which the requester passes to the owner so the owner knows whose it is.
   */
  register(input: { email: string; displayName: string; password: string }): Promise<BuiltinResult<{ code: string }>>;
  /**
   * Email a one-time link for choosing a new password (needs ctx.sendEmail; the caller gates on it).
   * Resolves before looking anyone up, so neither the answer nor its timing tells whether the email is
   * known. The lookup and the send go on after it, and a failure there is only logged.
   */
  requestPasswordReset(email: string): Promise<BuiltinResult<null>>;
  /** Whether a reset link still works. Does not use it up. */
  passwordResetUsable(resetToken: string): Promise<boolean>;
  /** Use a reset link: sets the password and signs the person out everywhere. Signs nobody in. */
  resetPassword(input: { resetToken: string; password: string }): Promise<BuiltinResult<null>>;
  logout(sessionId: string): Promise<void>;
  /** Cookie header → active member + live session (touches lastSeenAt at most once per minute). */
  authenticateCookie(cookieHeader: string | string[] | undefined): Promise<AuthenticatedMember | null>;
  inviteInfo(inviteToken: string): Promise<BuiltinResult<{ email: string | null; role: InviteRole; expiresAt: number }>>;
  acceptInvite(input: { inviteToken: string; email: string; displayName: string; password: string; userAgent: string | null }): Promise<BuiltinResult<IssuedSession>>;
}
