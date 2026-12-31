// Phase 2 shared contract: the MetaStore (instance metadata) interface. Verbatim from
// p2-interfaces §3. Must NOT import from @draftmesh/engine (engine depends on platform).

/** Kept identical to @draftmesh/engine/policy/types (a contracts-unit test asserts equality). */
export type MetaHumanRole = "owner" | "editor" | "commenter";
export type MetaAgentRole = "reader" | "reviewer" | "collaborator";
export type InviteRole = Exclude<MetaHumanRole, "owner">;

export interface MemberRecord {
  id: string;                    // ULID (newMemberId)
  email: string | null;          // lower-cased, trimmed; unique when not null. null only for the provider-none local owner
  displayName: string;           // non-empty, trimmed, <= 120 chars
  role: MetaHumanRole;
  passwordHash: string | null;   // builtin only; never leaves the server
  externalSubject: string | null;// oidc/workos subject (later phases); unique when not null
  createdAt: number;
  disabledAt: number | null;
}
export interface NewMember {
  email: string | null; displayName: string; role: MetaHumanRole;
  passwordHash?: string | null; externalSubject?: string | null;
}

/** A member with exactly one credential (claimOwner / acceptInvite input). */
export type NewCredentialedMember =
  | { email: string; displayName: string; passwordHash: string; externalSubject?: undefined }
  | { email: string; displayName: string; externalSubject: string; passwordHash?: undefined };

export interface InviteRecord {
  id: string; tokenHash: string; email: string | null; role: InviteRole;
  createdBy: string; createdAt: number; expiresAt: number;
  acceptedAt: number | null; acceptedBy: string | null; revokedAt: number | null;
}
export interface NewInvite {
  tokenHash: string; email: string | null; role: InviteRole; createdBy: string; expiresAt: number;
}

/** A request to join (auth.allowRegistration), waiting for an owner. Not a member: it signs nobody in. */
export interface RegistrationRecord {
  id: string; displayName: string;
  /** Not unique: anyone can ask in anyone's name. */
  email: string;
  /** Shown to the requester and the owner, so the owner can tell whose request this is. Not a secret credential. */
  code: string;
  /** Exactly one of the two is set. Neither ever leaves the server. */
  passwordHash: string | null; externalSubject: string | null;
  /** True only when an identity provider vouched for the address. */
  emailVerified: boolean;
  createdAt: number;
}
export type RegistrationRequestResult =
  | { ok: true; registration: RegistrationRecord; /** false: this external subject was already waiting (left as it was) */ created: boolean }
  | { ok: false; error: "full" | "already_member" };
export type ApproveRegistrationResult =
  | { ok: true; member: MemberRecord }
  | { ok: false; error: "not_found" | "already_member" };

export interface SessionRecord {
  id: string; tokenHash: string; memberId: string; csrf: string;
  createdAt: number; expiresAt: number; lastSeenAt: number; revokedAt: number | null;
  userAgent: string | null;
}
export interface NewSession {
  tokenHash: string; memberId: string; csrf: string; expiresAt: number; userAgent: string | null;
}

export interface AgentRecord {
  id: string;                    // "agent-" + lower-cased ULID (newAgentId)
  name: string;                  // non-empty, <= 80 chars, unique among non-disabled agents
  role: MetaAgentRole;
  worksFor: string | null;       // member id the agent acts for (display only in Phase 2)
  createdBy: string; createdAt: number; disabledAt: number | null;
}
export interface NewAgent { name: string; role: MetaAgentRole; worksFor: string | null; createdBy: string }

export type TokenKind = "pat" | "agent";
export interface TokenRecord {
  id: string; kind: TokenKind; tokenHash: string;
  /** First 12 chars of the raw token ("dm_agt_xxxxx"), for display. */
  prefix: string;
  name: string;
  memberId: string | null;       // set iff kind === "pat"
  agentId: string | null;        // set iff kind === "agent"
  createdBy: string; createdAt: number; expiresAt: number | null;
  lastUsedAt: number | null; revokedAt: number | null;
}
export interface NewToken {
  kind: TokenKind; tokenHash: string; prefix: string; name: string;
  memberId: string | null; agentId: string | null; createdBy: string; expiresAt: number | null;
}

/** One person's approval of one app on /mcp (this server's own OAuth). */
export interface OAuthGrantRecord {
  id: string; memberId: string;
  /** What the app registered as; long (it carries the registration), so show `clientName`. */
  clientId: string;
  /** The app's own claim about its name: display only. */
  clientName: string;
  /** Where the approval was sent, e.g. "claude.ai" or "localhost". */
  redirectHost: string;
  createdAt: number; lastUsedAt: number | null; revokedAt: number | null;
  /** When its newest refresh token lapses; each refresh moves it. */
  expiresAt: number;
}
/** A fresh access + refresh pair, as sha256 hashes. */
export interface NewOAuthTokens {
  accessHash: string; accessExpiresAt: number; refreshHash: string; refreshExpiresAt: number;
}
export type RefreshOAuthResult =
  | { ok: true; grant: OAuthGrantRecord }
  /** reused: a spent refresh token came back after the grace period, so the grant is now revoked. */
  | { ok: false; error: "invalid" } | { ok: false; error: "reused"; grant: OAuthGrantRecord };

export interface WorkspaceRecord {
  id: string;                    // ULID (uppercase; passes isValidWorkspaceId)
  name: string;                  // unique, trimmed, 1..120 chars
  store: string;                 // store URL (temp:, file:, s3://, github:, postgres://)
  source: "config" | "created";
  createdBy: string | null; createdAt: number;
}
export interface NewWorkspace { name: string; store: string; source: "config" | "created"; createdBy: string | null }

export type ActorKind = "member" | "agent" | "system";
export interface ActivityInput {
  actorId: string | null; actorKind: ActorKind;
  action: string;                // dotted, e.g. "auth.setup_claimed", "agent.created", "token.revoked"
  workspaceId?: string | null; path?: string | null;
  detail?: Record<string, unknown> | null;   // JSON; never a secret, never document content
  at?: number;
}
export interface ActivityRecord {
  seq: number; at: number; actorId: string | null; actorKind: ActorKind; action: string;
  workspaceId: string | null; path: string | null; detail: Record<string, unknown> | null;
}

/** What a directory says about a person, beyond the columns DraftMesh looks people up by. */
export interface DirectoryProfile {
  displayName?: string;
  name?: { formatted?: string; givenName?: string; familyName?: string };
  emails?: { value: string; type?: string; primary?: boolean }[];
}
export interface DirectoryUserRecord {
  id: string;
  userName: string; externalId: string | null;
  /** The address this person's membership goes by; normalised. */
  email: string;
  profile: DirectoryProfile;
  active: boolean;
  memberId: string | null;
  /** The member's disabledAt when it was the directory that disabled them; else null. */
  disabledAt: number | null;
  createdAt: number; updatedAt: number;
  /** Set once the directory deleted the person. */
  deletedAt: number | null;
}
export type NewDirectoryUser = Omit<DirectoryUserRecord, "id" | "createdAt" | "updatedAt" | "deletedAt">;

export interface KvEntry { namespace: string; key: string; value: string; version: number; updatedAt: number }
/** Reserved kv namespaces. */
export const KV_INSTALL = "install";   // keys: "id" (install id), "setup" (JSON {hash, expiresAt})

export type MetaConflictReason =
  | "email_taken" | "agent_name_taken" | "workspace_name_taken" | "last_owner" | "kv_version"
  | "external_subject_taken" | "directory_user_name_taken";
export class MetaConflictError extends Error {
  readonly code = "meta_conflict";
  constructor(readonly reason: MetaConflictReason, message?: string) {
    super(message ?? `meta store conflict: ${reason}`);
    this.name = "MetaConflictError";
  }
}

export type ClaimOwnerResult =
  | { ok: true; member: MemberRecord; session: SessionRecord }
  | { ok: false; error: "invalid_setup_token" | "already_claimed" | "email_taken" };
export type AcceptInviteResult =
  | { ok: true; member: MemberRecord; session: SessionRecord; invite: InviteRecord }
  | { ok: false; error: "invalid_invite" | "invite_expired" | "email_taken" | "email_mismatch" };

export interface MetaStore {
  readonly kind: "sqlite";
  /** False for ":memory:". */
  readonly durable: boolean;

  install: {
    /** The install id (ULID), created on first call and stable forever. Used as the org id. */
    id(): Promise<string>;
  };
  members: {
    get(id: string): Promise<MemberRecord | null>;
    getByEmail(email: string): Promise<MemberRecord | null>;          // case-insensitive
    /** Exact match on MemberRecord.externalSubject (any disabled state). */
    getByExternalSubject(externalSubject: string): Promise<MemberRecord | null>;
    list(): Promise<MemberRecord[]>;                                     // createdAt ascending
    create(input: NewMember): Promise<MemberRecord>;                     // MetaConflictError email_taken
    /** Demoting or disabling the last active owner throws MetaConflictError("last_owner").
     *  patch may also set externalSubject (string | null). A unique clash → MetaConflictError("external_subject_taken"). */
    update(id: string, patch: Partial<Pick<MemberRecord,
      "displayName" | "role" | "passwordHash" | "disabledAt" | "email" | "externalSubject">>): Promise<MemberRecord | null>;
    /** Compare-and-set link: sets externalSubject to `next` only while the row still holds `expected`
     *  (null = none), in one statement. null when the id is unknown or the subject changed since it was
     *  read. A unique clash → MetaConflictError("external_subject_taken"). */
    linkExternalSubject(id: string, expected: string | null, next: string): Promise<MemberRecord | null>;
    /** Active owners that can sign in (passwordHash or externalSubject not null). */
    countCredentialedOwners(): Promise<number>;
  };
  invites: {
    create(input: NewInvite): Promise<InviteRecord>;
    getByTokenHash(tokenHash: string): Promise<InviteRecord | null>;
    list(): Promise<InviteRecord[]>;
    revoke(id: string, at: number): Promise<boolean>;                   // false if unknown/already used/revoked
  };
  registrations: {
    list(): Promise<RegistrationRecord[]>;                               // createdAt ascending
    /** Deletes requests made before `before`; how many. */
    deleteExpired(before: number): Promise<number>;
    /** Deletes the request. The deleted row, or null when unknown (already decided). */
    remove(id: string): Promise<RegistrationRecord | null>;
  };
  passwordResets: {
    /** false, storing nothing, when the member already holds `maxLive` unexpired ones. */
    create(input: { tokenHash: string; memberId: string; now: number; expiresAt: number; maxLive: number }): Promise<boolean>;
    /** Whose password an unexpired token can change; null when unknown, expired, or its member can't sign in with a password. */
    find(tokenHash: string, now: number): Promise<MemberRecord | null>;
    remove(tokenHash: string): Promise<boolean>;
    deleteExpired(now: number): Promise<number>;
  };
  sessions: {
    create(input: NewSession): Promise<SessionRecord>;
    getByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
    touch(id: string, at: number): Promise<void>;
    revoke(id: string, at: number): Promise<boolean>;
    revokeAllForMember(memberId: string, at: number): Promise<number>;
    deleteExpired(now: number): Promise<number>;
  };
  agents: {
    get(id: string): Promise<AgentRecord | null>;
    list(): Promise<AgentRecord[]>;
    create(input: NewAgent): Promise<AgentRecord>;                       // id = newAgentId-format; agent_name_taken
    update(id: string, patch: Partial<Pick<AgentRecord, "name" | "role" | "worksFor" | "disabledAt">>): Promise<AgentRecord | null>;
  };
  tokens: {
    create(input: NewToken): Promise<TokenRecord>;
    getByHash(tokenHash: string): Promise<TokenRecord | null>;
    list(filter?: { memberId?: string; agentId?: string }): Promise<TokenRecord[]>;
    revoke(id: string, at: number): Promise<boolean>;
    /** Best-effort lastUsedAt bump; callers throttle (at most once per minute per token). */
    touch(id: string, at: number): Promise<void>;
  };
  oauthGrants: {
    /** Creates the grant and its first token pair together. */
    create(input: Pick<OAuthGrantRecord, "memberId" | "clientId" | "clientName" | "redirectHost"> & { now: number; tokens: NewOAuthTokens }):
      Promise<OAuthGrantRecord>;
    /** The unrevoked grant behind an unexpired access token, with that token's expiry. */
    getByAccessHash(accessHash: string, now: number): Promise<{ grant: OAuthGrantRecord; accessExpiresAt: number } | null>;
    /**
     * Spends a refresh token and stores the next pair, in one transaction. The token must be a live
     * one of `clientId`'s whose member is active. A token already spent is honoured again for `graceMs`
     * (a client whose answer was lost, or two of its requests at once); after that it revokes the grant.
     */
    refresh(input: { refreshHash: string; clientId: string; now: number; graceMs: number; tokens: NewOAuthTokens }): Promise<RefreshOAuthResult>;
    /** Usable grants (unrevoked, unexpired at `now`), createdAt ascending. */
    list(filter: { now: number; memberId?: string }): Promise<OAuthGrantRecord[]>;
    revoke(id: string, at: number): Promise<boolean>;
    revokeAllForMember(memberId: string, at: number): Promise<number>;
    touch(id: string, at: number): Promise<void>;
    /** Deletes expired tokens, then every grant left without one; how many grants. */
    deleteExpired(now: number): Promise<number>;
  };
  directoryUsers: {
    /** Deleted ones too: check `deletedAt`. */
    get(id: string): Promise<DirectoryUserRecord | null>;
    /** The row standing for a member, deleted or not. */
    getByMember(memberId: string): Promise<DirectoryUserRecord | null>;
    /** Undeleted rows matching every given field, oldest first, and how many there are in all.
     *  `userName` and `email` ignore the case of A-Z. */
    list(query: { id?: string; userName?: string; externalId?: string; email?: string; offset: number; limit: number }):
      Promise<{ total: number; users: DirectoryUserRecord[] }>;
    create(input: NewDirectoryUser): Promise<DirectoryUserRecord>;       // directory_user_name_taken
    update(id: string, patch: Partial<NewDirectoryUser & { deletedAt: number | null }>): Promise<DirectoryUserRecord | null>;
    /** Forgets the row for good. */
    remove(id: string): Promise<boolean>;
  };
  workspaces: {
    get(id: string): Promise<WorkspaceRecord | null>;
    getByName(name: string): Promise<WorkspaceRecord | null>;
    list(): Promise<WorkspaceRecord[]>;                                  // createdAt ascending
    create(input: NewWorkspace): Promise<WorkspaceRecord>;               // workspace_name_taken
    /** Config upsert by name: existing row returned (its `store` updated to input.store if different,
     *  source set to "config"); otherwise created. Atomic. */
    ensureByName(input: NewWorkspace): Promise<WorkspaceRecord>;
  };
  activity: {
    append(input: ActivityInput): Promise<ActivityRecord>;
    list(query: { afterSeq?: number; limit: number; workspaceId?: string }): Promise<ActivityRecord[]>;
  };
  kv: {
    get(namespace: string, key: string): Promise<KvEntry | null>;
    /** expectedVersion null = must not exist; a number = must match. MetaConflictError("kv_version") otherwise. */
    put(namespace: string, key: string, value: string, expectedVersion: number | null): Promise<KvEntry>;
    delete(namespace: string, key: string): Promise<boolean>;
  };

  // ---- compound atomic operations (each one BEGIN IMMEDIATE … COMMIT, no await inside) ----

  /** Provider none: the earliest-created active owner, or a new one {email: null, displayName, passwordHash: null}. Idempotent. */
  ensureLocalOwner(displayName: string): Promise<MemberRecord>;
  /**
   * Builtin first-run claim. Checks kv(install, "setup").hash === setupTokenHash and expiresAt > now;
   * fails already_claimed if countCredentialedOwners() > 0. If a credential-less owner exists (left by
   * provider none) it is UPGRADED in place (email, displayName, passwordHash, externalSubject set);
   * otherwise a new owner is created. Deletes the setup kv row and creates the session. All in one
   * transaction. Throws TypeError before the transaction unless `member` carries exactly one
   * non-empty credential; a subject clash rolls back and throws MetaConflictError("external_subject_taken").
   */
  claimOwner(input: {
    setupTokenHash: string; now: number;
    member: NewCredentialedMember;
    session: Omit<NewSession, "memberId">;
  }): Promise<ClaimOwnerResult>;
  /**
   * Invite acceptance: invite by hash must exist, be unrevoked, unaccepted, unexpired; if
   * invite.email is set it must equal member.email (email_mismatch). Creates the member with
   * invite.role, marks the invite accepted, creates the session. One transaction. Same credential
   * rule and subject-clash rollback as claimOwner (the invite is not consumed on a clash).
   */
  acceptInvite(input: {
    inviteTokenHash: string; now: number;
    member: NewCredentialedMember;
    session: Omit<NewSession, "memberId">;
  }): Promise<AcceptInviteResult>;
  /**
   * Record a request to join. In order: requests older than `expireBefore` are dropped; an external
   * subject already waiting gets its own request back; `full` when `maxPending` are waiting (before
   * any look at the email). A member's email takes no slot, so a caller must not show `full` to someone
   * who has not proved the email is theirs; `already_member` when a member holds
   * the email or subject. Another request for the same email is recorded beside it, never merged or
   * dropped. One transaction.
   */
  requestRegistration(input: {
    now: number; code: string; member: NewCredentialedMember; emailVerified: boolean; maxPending: number; expireBefore: number;
  }): Promise<RegistrationRequestResult>;
  /** Creates the member with `role` from the request and deletes every request for that email. No session. One transaction. */
  approveRegistration(input: { id: string; role: InviteRole; now: number }): Promise<ApproveRegistrationResult>;
  /**
   * Uses a password reset token (one `passwordResets.find` would accept, else null): sets the password,
   * deletes every reset the member holds and revokes their sessions. One transaction.
   */
  resetPassword(input: { tokenHash: string; passwordHash: string; now: number }):
    Promise<{ member: MemberRecord; revokedSessionIds: string[] } | null>;
  /** Creates the agent and its first token together. */
  createAgentWithToken(input: { agent: NewAgent; token: Omit<NewToken, "agentId" | "memberId" | "kind"> }):
    Promise<{ agent: AgentRecord; token: TokenRecord }>;

  close(): Promise<void>;
}
