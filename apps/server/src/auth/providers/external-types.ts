// Phase 6 shared contract: the upstream identity-provider seam under the oidc / workos AuthProviders.
import type { AuthProvider, AuthProviderKind } from "../provider.js";

export type ExternalProviderKind = Extract<AuthProviderKind, "oidc" | "workos">;

/** What an upstream IdP vouched for after a completed, verified code exchange. */
export interface ExternalIdentity {
  /** The IdP's stable subject (oidc `sub`, WorkOS user id). Non-empty, <= 255 chars, no control chars. */
  subject: string;
  /** As the IdP reported it (NOT normalised; external-membership runs validateEmail). null = none shared. */
  email: string | null;
  /** True only when the IdP explicitly says so (oidc email_verified === true or "true", or Entra's xms_edov; WorkOS user.emailVerified). */
  emailVerified: boolean;
  displayName: string | null;
  /** Opaque value the upstream needs for RP-initiated sign-out (WorkOS session id `sid`). Reaches the browser only inside signOutUrl's answer. */
  sessionRef?: string;
}

/** The roles someone can get by joining through the upstream's directory. Owners are made in DraftMesh. */
export type DirectoryJoinRole = "editor" | "commenter";

/** Someone's standing in the directory. `active: false` means an administrator turned them off there. */
export interface DirectoryStanding {
  /** Same value as ExternalIdentity.subject. */
  subject: string;
  active: boolean;
}

/**
 * The one organization at the IdP whose people belong on this server (SAML and SCIM reach DraftMesh
 * through it). Every method throws UpstreamAuthError when the answer is not certain: a partial list
 * or a failed call must never read as "gone".
 */
export interface UpstreamDirectory {
  readonly organizationId: string;
  readonly joinRole: DirectoryJoinRole;
  isActive(subject: string): Promise<boolean>;
  /** Everyone in the organization, invitations not accepted yet left out. */
  list(): Promise<DirectoryStanding[]>;
  /** The names and addresses of the organization's people. */
  people(): Promise<ExternalIdentity[]>;
}

export type UpstreamAuthFailure =
  | "unreachable" | "discovery_invalid" | "config_invalid"
  | "token_exchange_failed" | "id_token_invalid" | "userinfo_failed";

/** Thrown by upstream methods. `message` is operator-facing (logged), never rendered to a browser,
 *  and never contains a secret, code, state, nonce or token. */
export class UpstreamAuthError extends Error {
  readonly code = "upstream_auth_failed";
  constructor(readonly reason: UpstreamAuthFailure, message: string) {
    super(message);
    this.name = "UpstreamAuthError";
  }
}

export interface UpstreamAuthorizationRequest {
  redirectUri: string;       // `${publicOrigin()}/auth/callback`
  state: string;             // 43-char base64url
  nonce: string;             // 43-char base64url (oidc sends it; workos ignores it)
  codeChallenge: string;     // base64url(sha256(verifier)), method S256
  loginHint?: string;        // a bound invite's email
  /** Ask who is signing in, even when the IdP still has a session (someone who signed out or was refused). */
  switchAccount?: boolean;
}

export interface UpstreamCompleteRequest {
  code: string;
  codeVerifier: string;
  nonce: string;
  redirectUri: string;
}

/** The OAuth authorization server /mcp advertises (RFC 9728), when /mcp OAuth is on. */
export interface McpAuthorizationServer {
  /** Exact `iss` of the access tokens; the PRM's `authorization_servers[0]`. */
  issuer: string;
  jwksUri: string;
  /** Required `aud` of access tokens (config override, else the resource URI). */
  audience: string;
  /** Same namespace sign-in uses, so a token's `sub` finds the member the browser sign-in linked. */
  subjectNamespace: string;
  /** The AS metadata JSON (RFC 8414 / OIDC discovery), served verbatim at /.well-known/oauth-authorization-server. */
  metadata(): Promise<Record<string, unknown>>;
}

export interface UpstreamIdentityProvider {
  readonly kind: ExternalProviderKind;
  /** Operator-chosen label ("Continue with <label>"). Plain text; pages escape it. */
  readonly label: string;
  /** Prefix of every externalSubject this upstream writes: `oidc:<issuer>` | `workos:<clientId>`. Never contains "#". */
  readonly subjectNamespace: string;
  /** Boot hook: discovery / SDK load. NEVER throws: logs through `log`; later calls retry lazily. */
  start(log: (line: string) => void): Promise<void>;
  /** Throws UpstreamAuthError("unreachable" | "discovery_invalid" | "config_invalid"). */
  authorizationUrl(input: UpstreamAuthorizationRequest): Promise<string>;
  /** Code exchange + every verification. Throws UpstreamAuthError on any failure. */
  completeSignIn(input: UpstreamCompleteRequest): Promise<ExternalIdentity>;
  /**
   * RP-initiated sign-out URL, or null (not configured / unsupported / no sessionRef needed but absent). Never throws.
   * `switchAccount`: for someone refused who wants another account. An upstream whose authorizationUrl can't
   * ask for one answers even when signing out of DraftMesh is configured to leave its session alone.
   */
  signOutUrl(input: { sessionRef: string | null; postLogoutRedirectUri: string; switchAccount?: boolean }): Promise<string | null>;
  /** null → /mcp is bearer-only. May turn non-null after a late discovery success. Never throws. */
  mcpAuthorizationServer(input: { resourceUri: string }): Promise<McpAuthorizationServer | null>;
  /** Absent: people join by invite (or by asking) only, and nobody is removed from here. */
  readonly directory?: UpstreamDirectory;
  close(): Promise<void>;
}

export interface ExternalAuthProvider extends AuthProvider {
  readonly kind: ExternalProviderKind;
  readonly browserSessions: true;
  readonly upstream: UpstreamIdentityProvider;
}

export interface ExternalProviderOptions {
  /** oidc: auth.oidc.requireVerifiedEmail (default true). workos: always true. */
  requireVerifiedEmail: boolean;
}

/** MemberRecord.externalSubject for (namespace, IdP subject). */
export function externalSubjectKey(namespace: string, subject: string): string {
  return `${namespace}#${subject}`;
}
/** True when a stored externalSubject was written under `namespace`. */
export function subjectInNamespace(stored: string, namespace: string): boolean {
  return stored.startsWith(`${namespace}#`);
}

/** The only JWS algorithms any Phase 6 verifier accepts (no "none", no HS*). */
export const ASYMMETRIC_JWS_ALGORITHMS: readonly string[] = Object.freeze([
  "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA",
]);
export const JWT_CLOCK_TOLERANCE_SECONDS = 60;

// ---- provider config (parsed by apps/daemon/src/oss/auth-config.ts; consumed by the upstreams) ----

export interface OidcProviderConfig {
  /** Exactly as configured (trimmed). https, or http with a loopback host. Must equal discovery `issuer`. */
  issuer: string;
  clientId: string;
  /** null → public client (PKCE only, client_id in the token request body). */
  clientSecret: string | null;
  /** Default ["openid", "email", "profile"]; always contains "openid". */
  scopes: string[];
  /** Page label. Default "single sign-on". 1..60 chars. */
  name: string;
  /** Default true. */
  requireVerifiedEmail: boolean;
  /** Default false: send the browser to end_session_endpoint after DraftMesh sign-out. */
  endSessionOnLogout: boolean;
  /** Default true: advertise /mcp OAuth when discovery has registration_endpoint. */
  mcpOAuth: boolean;
  /** Default null → `${publicOrigin}/mcp`. Never equal to clientId (config refuses it). */
  mcpAudience: string | null;
}

export interface WorkosProviderConfig {
  clientId: string;
  apiKey: string;
  /** Host only ("example.authkit.app"). Set → /mcp OAuth via AuthKit; null → bearer-only /mcp. */
  authkitDomain: string | null;
  /** Default true. */
  endSessionOnLogout: boolean;
  /** Page label. Default "WorkOS". */
  name: string;
  /** Active members of this WorkOS organization join without an invite, and lose access with it. null → off. */
  organizationId: string | null;
  /** The role they join with. Default "commenter". */
  joinRole: DirectoryJoinRole;
}

export interface WorkosUser {
  id: string; email: string; emailVerified: boolean; firstName: string | null; lastName: string | null;
}

/** Minimal WorkOS SDK surface providers/workos.ts uses (structural; the real SDK satisfies it). */
export interface WorkosSdkLike {
  userManagement: {
    getAuthorizationUrl(opts: {
      provider: "authkit"; clientId: string; redirectUri: string; state: string;
      codeChallenge: string; codeChallengeMethod: "S256"; loginHint?: string;
    }): string;
    authenticateWithCode(opts: { clientId: string; code: string; codeVerifier: string }): Promise<{
      user: WorkosUser;
      accessToken: string;
    }>;
    getLogoutUrl(opts: { sessionId: string; returnTo?: string }): string;
    /** Never pass `limit`: with it the SDK's autoPagination() stops at the first page. */
    listOrganizationMemberships(opts: {
      organizationId: string; userId?: string; statuses: ("active" | "inactive")[];
    }): Promise<{ autoPagination(): Promise<{ userId: string; status: string }[]> }>;
    listUsers(opts: { organizationId: string }): Promise<{ autoPagination(): Promise<WorkosUser[]> }>;
  };
}
