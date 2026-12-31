// SQLite MetaStore on node:sqlite (Phase 2). The one persistence layer for OSS instance
// metadata. The "memory MetaStore" is this same implementation opened on ":memory:".
//
// Every method is async at the interface and synchronous inside. Compound operations run
// BEGIN IMMEDIATE … COMMIT in one synchronous block (no await in between) and ROLLBACK on
// any failure, so a half-applied owner claim or invite acceptance can never be observed.
// Row contents are never logged.

import { timingSafeEqual } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { ulid } from "ulid";

import {
  KV_INSTALL,
  MetaConflictError,
  type AcceptInviteResult,
  type ActivityInput,
  type ActivityRecord,
  type ActorKind,
  type AgentRecord,
  type ApproveRegistrationResult,
  type ClaimOwnerResult,
  type DirectoryProfile,
  type DirectoryUserRecord,
  type InviteRecord,
  type InviteRole,
  type KvEntry,
  type MemberRecord,
  type MetaAgentRole,
  type MetaHumanRole,
  type MetaStore,
  type NewAgent,
  type NewCredentialedMember,
  type NewInvite,
  type NewMember,
  type NewOAuthTokens,
  type NewSession,
  type NewToken,
  type NewWorkspace,
  type OAuthGrantRecord,
  type RefreshOAuthResult,
  type RegistrationRecord,
  type RegistrationRequestResult,
  type SessionRecord,
  type TokenKind,
  type TokenRecord,
  type WorkspaceRecord,
} from "./meta-store.js";
import { BASELINE_DDL, CONNECTION_PRAGMAS, FILE_PRAGMAS, MIGRATIONS, SCHEMA_VERSION } from "./schema.js";

const MEMORY = ":memory:";
const SETUP_KEY = "setup";
const INSTALL_ID_KEY = "id";
/** Revoked sessions are kept this long (for "signed out elsewhere" UX), then swept. */
const REVOKED_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ACTIVITY_LIMIT_MAX = 1000;

type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Row mappers
// ---------------------------------------------------------------------------

function str(v: unknown): string {
  return v as string;
}
function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : (v as string);
}
function num(v: unknown): number {
  return Number(v);
}
function numOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function toMember(r: Row): MemberRecord {
  return {
    id: str(r.id),
    email: strOrNull(r.email),
    displayName: str(r.display_name),
    role: r.role as MetaHumanRole,
    passwordHash: strOrNull(r.password_hash),
    externalSubject: strOrNull(r.external_subject),
    createdAt: num(r.created_at),
    disabledAt: numOrNull(r.disabled_at),
  };
}

function toInvite(r: Row): InviteRecord {
  return {
    id: str(r.id),
    tokenHash: str(r.token_hash),
    email: strOrNull(r.email),
    role: r.role as InviteRole,
    createdBy: str(r.created_by),
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
    acceptedAt: numOrNull(r.accepted_at),
    acceptedBy: strOrNull(r.accepted_by),
    revokedAt: numOrNull(r.revoked_at),
  };
}

function toDirectoryUser(r: Row): DirectoryUserRecord {
  return {
    id: str(r.id),
    userName: str(r.user_name),
    externalId: strOrNull(r.external_id),
    email: str(r.email),
    profile: JSON.parse(str(r.profile)) as DirectoryProfile,
    active: num(r.active) === 1,
    memberId: strOrNull(r.member_id),
    disabledAt: numOrNull(r.disabled_at),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    deletedAt: numOrNull(r.deleted_at),
  };
}

function toRegistration(r: Row): RegistrationRecord {
  return {
    id: str(r.id),
    code: str(r.code),
    email: str(r.email),
    displayName: str(r.display_name),
    passwordHash: strOrNull(r.password_hash),
    externalSubject: strOrNull(r.external_subject),
    emailVerified: num(r.email_verified) === 1,
    createdAt: num(r.created_at),
  };
}

function toSession(r: Row): SessionRecord {
  return {
    id: str(r.id),
    tokenHash: str(r.token_hash),
    memberId: str(r.member_id),
    csrf: str(r.csrf),
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
    lastSeenAt: num(r.last_seen_at),
    revokedAt: numOrNull(r.revoked_at),
    userAgent: strOrNull(r.user_agent),
  };
}

function toAgent(r: Row): AgentRecord {
  return {
    id: str(r.id),
    name: str(r.name),
    role: r.role as MetaAgentRole,
    worksFor: strOrNull(r.works_for),
    createdBy: str(r.created_by),
    createdAt: num(r.created_at),
    disabledAt: numOrNull(r.disabled_at),
  };
}

function toToken(r: Row): TokenRecord {
  return {
    id: str(r.id),
    kind: r.kind as TokenKind,
    tokenHash: str(r.token_hash),
    prefix: str(r.prefix),
    name: str(r.name),
    memberId: strOrNull(r.member_id),
    agentId: strOrNull(r.agent_id),
    createdBy: str(r.created_by),
    createdAt: num(r.created_at),
    expiresAt: numOrNull(r.expires_at),
    lastUsedAt: numOrNull(r.last_used_at),
    revokedAt: numOrNull(r.revoked_at),
  };
}

function toOAuthGrant(r: Row): OAuthGrantRecord {
  return {
    id: str(r.id),
    memberId: str(r.member_id),
    clientId: str(r.client_id),
    clientName: str(r.client_name),
    redirectHost: str(r.redirect_host),
    createdAt: num(r.created_at),
    lastUsedAt: numOrNull(r.last_used_at),
    revokedAt: numOrNull(r.revoked_at),
    expiresAt: num(r.expires_at),
  };
}

function toWorkspace(r: Row): WorkspaceRecord {
  return {
    id: str(r.id),
    name: str(r.name),
    store: str(r.store),
    source: r.source as WorkspaceRecord["source"],
    createdBy: strOrNull(r.created_by),
    createdAt: num(r.created_at),
  };
}

function toActivity(r: Row): ActivityRecord {
  const raw = strOrNull(r.detail);
  return {
    seq: num(r.seq),
    at: num(r.at),
    actorId: strOrNull(r.actor_id),
    actorKind: r.actor_kind as ActorKind,
    action: str(r.action),
    workspaceId: strOrNull(r.workspace_id),
    path: strOrNull(r.path),
    detail: raw === null ? null : (JSON.parse(raw) as Record<string, unknown>),
  };
}

function toKv(r: Row): KvEntry {
  return {
    namespace: str(r.namespace),
    key: str(r.key),
    value: str(r.value),
    version: num(r.version),
    updatedAt: num(r.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function newAgentId(): string {
  // Same format as the server's newAgentId (platform cannot import apps/server).
  return `agent-${ulid().toLowerCase()}`;
}

/** SQLITE_CONSTRAINT_UNIQUE / SQLITE_CONSTRAINT_PRIMARYKEY extended result codes. */
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;

/** "table.column" names a UNIQUE violation reported, or null if `err` is not one. */
function uniqueViolation(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const code = (err as { errcode?: unknown }).errcode;
  const m = /UNIQUE constraint failed: (.+)$/.exec(err.message);
  if (code !== SQLITE_CONSTRAINT_UNIQUE && code !== SQLITE_CONSTRAINT_PRIMARYKEY && !m) return null;
  return m?.[1]?.trim() ?? "";
}

/** Map a UNIQUE violation to its MetaConflictError; anything else is rethrown untouched. */
function mapConflict(err: unknown): never {
  const cols = uniqueViolation(err);
  if (cols !== null) {
    if (cols === "member.email") throw new MetaConflictError("email_taken");
    if (cols === "member.external_subject") throw new MetaConflictError("external_subject_taken");
    if (cols === "agent.name") throw new MetaConflictError("agent_name_taken");
    if (cols === "directory_user.user_name") throw new MetaConflictError("directory_user_name_taken");
    if (cols === "workspace.name") throw new MetaConflictError("workspace_name_taken");
  }
  throw err;
}

function hashesEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** claimOwner / acceptInvite input check: exactly one non-empty credential. Returns the pair to write. */
function credentialColumns(member: NewCredentialedMember): { passwordHash: string | null; externalSubject: string | null } {
  const m = member as { passwordHash?: unknown; externalSubject?: unknown } | null | undefined;
  const hasPassword = typeof m?.passwordHash === "string" && m.passwordHash !== "";
  const hasSubject = typeof m?.externalSubject === "string" && m.externalSubject !== "";
  if (hasPassword === hasSubject) throw new TypeError("member needs exactly one credential");
  return hasPassword
    ? { passwordHash: m!.passwordHash as string, externalSubject: null }
    : { passwordHash: null, externalSubject: m!.externalSubject as string };
}

/** oauth_grant plus the expiry of its newest refresh token. */
const OAUTH_GRANT_SELECT = `SELECT g.*, (
  SELECT COALESCE(MAX(t.expires_at), 0) FROM oauth_token t WHERE t.grant_id = g.id AND t.kind = 'refresh'
) AS expires_at FROM oauth_grant g`;

/** Thrown inside a transaction body to roll back and return a refusal result. */
class Refusal<T> {
  constructor(readonly result: T) {}
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

class SqliteMetaStore implements MetaStore {
  readonly kind = "sqlite" as const;
  readonly durable: boolean;
  private readonly db: DatabaseSync;
  private readonly stmts = new Map<string, StatementSync>();
  private closed = false;

  constructor(db: DatabaseSync, durable: boolean) {
    this.db = db;
    this.durable = durable;
  }

  // ---- plumbing ----

  private stmt(sql: string): StatementSync {
    if (this.closed) throw new Error("meta store is closed");
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  private one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.stmt(sql).get(...params) as Row | undefined;
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.stmt(sql).all(...params) as Row[];
  }

  private run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.stmt(sql).run(...params).changes);
  }

  /** BEGIN IMMEDIATE … COMMIT, synchronously; ROLLBACK and rethrow on failure. */
  private tx<T>(fn: () => T): T {
    if (this.closed) throw new Error("meta store is closed");
    this.db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = fn();
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite already rolled the transaction back (e.g. SQLITE_FULL); nothing to undo.
      }
      if (err instanceof Refusal) return err.result as T;
      throw err;
    }
    this.db.exec("COMMIT");
    return result;
  }

  // ---- sync internals shared by simple and compound methods ----

  private getMember(id: string): MemberRecord | null {
    const r = this.one("SELECT * FROM member WHERE id = ?", id);
    return r ? toMember(r) : null;
  }

  private getMemberByEmail(email: string): MemberRecord | null {
    const r = this.one("SELECT * FROM member WHERE email = ?", normalizeEmail(email));
    return r ? toMember(r) : null;
  }

  private insertMember(input: NewMember, createdAt: number): MemberRecord {
    const id = ulid();
    try {
      this.run(
        `INSERT INTO member (id, email, display_name, role, password_hash, external_subject, created_at, disabled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        id,
        input.email === null ? null : normalizeEmail(input.email),
        input.displayName.trim(),
        input.role,
        input.passwordHash ?? null,
        input.externalSubject ?? null,
        createdAt,
      );
    } catch (err) {
      mapConflict(err);
    }
    // Whoever just became a member (by invite, say) is no longer waiting to be one.
    this.run(
      "DELETE FROM registration WHERE email = ? OR external_subject = ?",
      input.email === null ? null : normalizeEmail(input.email),
      input.externalSubject ?? null,
    );
    return this.getMember(id)!;
  }

  private findPasswordReset(tokenHash: string, now: number): MemberRecord | null {
    const r = this.one(
      `SELECT m.* FROM password_reset p JOIN member m ON m.id = p.member_id
       WHERE p.token_hash = ? AND p.expires_at > ? AND m.disabled_at IS NULL AND m.password_hash IS NOT NULL`,
      tokenHash,
      now,
    );
    return r ? toMember(r) : null;
  }

  private countCredentialedOwnersSync(): number {
    const r = this.one(
      `SELECT COUNT(*) AS n FROM member
       WHERE role = 'owner' AND disabled_at IS NULL
         AND (password_hash IS NOT NULL OR external_subject IS NOT NULL)`,
    );
    return num(r?.n ?? 0);
  }

  private insertSession(input: NewSession, now: number): SessionRecord {
    const id = ulid();
    this.run(
      `INSERT INTO session (id, token_hash, member_id, csrf, created_at, expires_at, last_seen_at, revoked_at, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      id,
      input.tokenHash,
      input.memberId,
      input.csrf,
      now,
      input.expiresAt,
      now,
      input.userAgent,
    );
    return toSession(this.one("SELECT * FROM session WHERE id = ?", id)!);
  }

  private getAgent(id: string): AgentRecord | null {
    const r = this.one("SELECT * FROM agent WHERE id = ?", id);
    return r ? toAgent(r) : null;
  }

  private insertAgent(input: NewAgent, now: number): AgentRecord {
    const id = newAgentId();
    try {
      this.run(
        `INSERT INTO agent (id, name, role, works_for, created_by, created_at, disabled_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
        id,
        input.name.trim(),
        input.role,
        input.worksFor,
        input.createdBy,
        now,
      );
    } catch (err) {
      mapConflict(err);
    }
    return this.getAgent(id)!;
  }

  private insertToken(input: NewToken, now: number): TokenRecord {
    const id = ulid();
    this.run(
      `INSERT INTO token (id, kind, token_hash, prefix, name, member_id, agent_id, created_by, created_at, expires_at, last_used_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      id,
      input.kind,
      input.tokenHash,
      input.prefix,
      input.name,
      input.memberId,
      input.agentId,
      input.createdBy,
      now,
      input.expiresAt,
    );
    return toToken(this.one("SELECT * FROM token WHERE id = ?", id)!);
  }

  private getOAuthGrant(id: string): OAuthGrantRecord {
    return toOAuthGrant(this.one(`${OAUTH_GRANT_SELECT} WHERE g.id = ?`, id)!);
  }

  private insertOAuthTokens(grantId: string, tokens: NewOAuthTokens): void {
    const sql = "INSERT INTO oauth_token (token_hash, grant_id, kind, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)";
    this.run(sql, tokens.accessHash, grantId, "access", tokens.accessExpiresAt);
    this.run(sql, tokens.refreshHash, grantId, "refresh", tokens.refreshExpiresAt);
  }

  private getWorkspaceByName(name: string): WorkspaceRecord | null {
    const r = this.one("SELECT * FROM workspace WHERE name = ?", name.trim());
    return r ? toWorkspace(r) : null;
  }

  private insertWorkspace(input: NewWorkspace, now: number): WorkspaceRecord {
    const id = ulid();
    try {
      this.run(
        `INSERT INTO workspace (id, name, store, source, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        input.name.trim(),
        input.store,
        input.source,
        input.createdBy,
        now,
      );
    } catch (err) {
      mapConflict(err);
    }
    return toWorkspace(this.one("SELECT * FROM workspace WHERE id = ?", id)!);
  }

  private getKv(namespace: string, key: string): KvEntry | null {
    const r = this.one("SELECT * FROM kv WHERE namespace = ? AND key = ?", namespace, key);
    return r ? toKv(r) : null;
  }

  // ---- install ----

  readonly install: MetaStore["install"] = {
    id: async () => {
      this.run(
        `INSERT OR IGNORE INTO kv (namespace, key, value, version, updated_at) VALUES (?, ?, ?, 1, ?)`,
        KV_INSTALL,
        INSTALL_ID_KEY,
        ulid(),
        Date.now(),
      );
      return this.getKv(KV_INSTALL, INSTALL_ID_KEY)!.value;
    },
  };

  // ---- members ----

  readonly members: MetaStore["members"] = {
    get: async (id) => this.getMember(id),
    getByEmail: async (email) => this.getMemberByEmail(email),
    getByExternalSubject: async (externalSubject) => {
      const r = this.one("SELECT * FROM member WHERE external_subject = ?", externalSubject);
      return r ? toMember(r) : null;
    },
    list: async () => this.all("SELECT * FROM member ORDER BY created_at, rowid").map(toMember),
    create: async (input) => this.tx(() => this.insertMember(input, Date.now())),
    update: async (id, patch) =>
      this.tx(() => {
        const cur = this.getMember(id);
        if (!cur) return null;
        const demotes = patch.role !== undefined && patch.role !== "owner";
        const disables = patch.disabledAt !== undefined && patch.disabledAt !== null;
        if (cur.role === "owner" && cur.disabledAt === null && (demotes || disables)) {
          const others = this.one(
            `SELECT COUNT(*) AS n FROM member WHERE role = 'owner' AND disabled_at IS NULL AND id <> ?`,
            id,
          );
          if (num(others?.n ?? 0) === 0) throw new MetaConflictError("last_owner");
        }
        const sets: string[] = [];
        const params: SQLInputValue[] = [];
        if (patch.displayName !== undefined) {
          sets.push("display_name = ?");
          params.push(patch.displayName.trim());
        }
        if (patch.role !== undefined) {
          sets.push("role = ?");
          params.push(patch.role);
        }
        if (patch.passwordHash !== undefined) {
          sets.push("password_hash = ?");
          params.push(patch.passwordHash);
        }
        if (patch.disabledAt !== undefined) {
          sets.push("disabled_at = ?");
          params.push(patch.disabledAt);
        }
        if (patch.email !== undefined) {
          sets.push("email = ?");
          params.push(patch.email === null ? null : normalizeEmail(patch.email));
        }
        if (patch.externalSubject !== undefined) {
          sets.push("external_subject = ?");
          params.push(patch.externalSubject);
        }
        if (sets.length > 0) {
          try {
            this.run(`UPDATE member SET ${sets.join(", ")} WHERE id = ?`, ...params, id);
          } catch (err) {
            mapConflict(err);
          }
        }
        return this.getMember(id);
      }),
    linkExternalSubject: async (id, expected, next) =>
      this.tx(() => {
        let changed: number;
        try {
          // `IS ?` (not `= ?`) so an expected null matches a NULL column.
          changed = this.run("UPDATE member SET external_subject = ? WHERE id = ? AND external_subject IS ?", next, id, expected);
        } catch (err) {
          mapConflict(err);
        }
        return changed === 1 ? this.getMember(id) : null;
      }),
    countCredentialedOwners: async () => this.countCredentialedOwnersSync(),
  };

  // ---- invites ----

  readonly invites: MetaStore["invites"] = {
    create: async (input) => {
      const id = ulid();
      this.run(
        `INSERT INTO invite (id, token_hash, email, role, created_by, created_at, expires_at, accepted_at, accepted_by, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
        id,
        input.tokenHash,
        input.email === null ? null : normalizeEmail(input.email),
        input.role,
        input.createdBy,
        Date.now(),
        input.expiresAt,
      );
      return toInvite(this.one("SELECT * FROM invite WHERE id = ?", id)!);
    },
    getByTokenHash: async (tokenHash) => {
      const r = this.one("SELECT * FROM invite WHERE token_hash = ?", tokenHash);
      return r ? toInvite(r) : null;
    },
    list: async () => this.all("SELECT * FROM invite ORDER BY created_at, rowid").map(toInvite),
    revoke: async (id, at) =>
      this.run(
        "UPDATE invite SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND accepted_at IS NULL",
        at,
        id,
      ) > 0,
  };

  // ---- registrations ----

  readonly registrations: MetaStore["registrations"] = {
    list: async () => this.all("SELECT * FROM registration ORDER BY created_at, rowid").map(toRegistration),
    deleteExpired: async (before) => this.run("DELETE FROM registration WHERE created_at < ?", before),
    remove: async (id) => {
      const r = this.one("DELETE FROM registration WHERE id = ? RETURNING *", id);
      return r ? toRegistration(r) : null;
    },
  };

  // ---- password resets ----

  readonly passwordResets: MetaStore["passwordResets"] = {
    create: async (input) =>
      this.run(
        `INSERT INTO password_reset (token_hash, member_id, expires_at)
         SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM password_reset WHERE member_id = ? AND expires_at > ?) < ?`,
        input.tokenHash,
        input.memberId,
        input.expiresAt,
        input.memberId,
        input.now,
        input.maxLive,
      ) > 0,
    find: async (tokenHash, now) => this.findPasswordReset(tokenHash, now),
    remove: async (tokenHash) => this.run("DELETE FROM password_reset WHERE token_hash = ?", tokenHash) > 0,
    deleteExpired: async (now) => this.run("DELETE FROM password_reset WHERE expires_at <= ?", now),
  };

  // ---- sessions ----

  readonly sessions: MetaStore["sessions"] = {
    create: async (input) => this.insertSession(input, Date.now()),
    getByTokenHash: async (tokenHash) => {
      const r = this.one("SELECT * FROM session WHERE token_hash = ?", tokenHash);
      return r ? toSession(r) : null;
    },
    touch: async (id, at) => {
      this.run("UPDATE session SET last_seen_at = ? WHERE id = ?", at, id);
    },
    revoke: async (id, at) =>
      this.run("UPDATE session SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", at, id) > 0,
    revokeAllForMember: async (memberId, at) =>
      this.run("UPDATE session SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL", at, memberId),
    deleteExpired: async (now) =>
      this.run(
        "DELETE FROM session WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)",
        now,
        now - REVOKED_SESSION_RETENTION_MS,
      ),
  };

  // ---- agents ----

  readonly agents: MetaStore["agents"] = {
    get: async (id) => this.getAgent(id),
    list: async () => this.all("SELECT * FROM agent ORDER BY created_at, rowid").map(toAgent),
    create: async (input) => this.insertAgent(input, Date.now()),
    update: async (id, patch) => {
      const sets: string[] = [];
      const params: SQLInputValue[] = [];
      if (patch.name !== undefined) {
        sets.push("name = ?");
        params.push(patch.name.trim());
      }
      if (patch.role !== undefined) {
        sets.push("role = ?");
        params.push(patch.role);
      }
      if (patch.worksFor !== undefined) {
        sets.push("works_for = ?");
        params.push(patch.worksFor);
      }
      if (patch.disabledAt !== undefined) {
        sets.push("disabled_at = ?");
        params.push(patch.disabledAt);
      }
      if (sets.length > 0) {
        try {
          this.run(`UPDATE agent SET ${sets.join(", ")} WHERE id = ?`, ...params, id);
        } catch (err) {
          mapConflict(err);
        }
      }
      return this.getAgent(id);
    },
  };

  // ---- tokens ----

  readonly tokens: MetaStore["tokens"] = {
    create: async (input) => this.insertToken(input, Date.now()),
    getByHash: async (tokenHash) => {
      const r = this.one("SELECT * FROM token WHERE token_hash = ?", tokenHash);
      return r ? toToken(r) : null;
    },
    list: async (filter) => {
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter?.memberId !== undefined) {
        where.push("member_id = ?");
        params.push(filter.memberId);
      }
      if (filter?.agentId !== undefined) {
        where.push("agent_id = ?");
        params.push(filter.agentId);
      }
      const clause = where.length > 0 ? `WHERE ${where.join(" AND ")} ` : "";
      return this.all(`SELECT * FROM token ${clause}ORDER BY created_at, rowid`, ...params).map(toToken);
    },
    revoke: async (id, at) =>
      this.run("UPDATE token SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", at, id) > 0,
    touch: async (id, at) => {
      this.run("UPDATE token SET last_used_at = ? WHERE id = ?", at, id);
    },
  };

  // ---- connected apps ----

  readonly oauthGrants: MetaStore["oauthGrants"] = {
    create: async (input) =>
      this.tx(() => {
        const id = ulid();
        this.run(
          `INSERT INTO oauth_grant (id, member_id, client_id, client_name, redirect_host, created_at, last_used_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
          id,
          input.memberId,
          input.clientId,
          input.clientName,
          input.redirectHost,
          input.now,
        );
        this.insertOAuthTokens(id, input.tokens);
        return this.getOAuthGrant(id);
      }),
    getByAccessHash: async (accessHash, now) => {
      const token = this.one("SELECT * FROM oauth_token WHERE token_hash = ? AND kind = 'access'", accessHash);
      if (token === undefined || num(token.expires_at) <= now) return null;
      const grant = this.getOAuthGrant(str(token.grant_id));
      return grant.revokedAt === null ? { grant, accessExpiresAt: num(token.expires_at) } : null;
    },
    refresh: async (input) =>
      this.tx<RefreshOAuthResult>(() => {
        const token = this.one("SELECT * FROM oauth_token WHERE token_hash = ? AND kind = 'refresh'", input.refreshHash);
        if (token === undefined || num(token.expires_at) <= input.now) return { ok: false, error: "invalid" };
        const grant = this.getOAuthGrant(str(token.grant_id));
        const member = this.getMember(grant.memberId);
        if (grant.revokedAt !== null || grant.clientId !== input.clientId || member === null || member.disabledAt !== null) {
          return { ok: false, error: "invalid" };
        }
        const usedAt = numOrNull(token.used_at);
        if (usedAt !== null && input.now - usedAt > input.graceMs) {
          this.run("UPDATE oauth_grant SET revoked_at = ? WHERE id = ?", input.now, grant.id);
          return { ok: false, error: "reused", grant };
        }
        if (usedAt === null) this.run("UPDATE oauth_token SET used_at = ? WHERE token_hash = ?", input.now, input.refreshHash);
        this.insertOAuthTokens(grant.id, input.tokens);
        return { ok: true, grant: this.getOAuthGrant(grant.id) };
      }),
    list: async ({ now, memberId }) =>
      (memberId === undefined
        ? this.all(`${OAUTH_GRANT_SELECT} WHERE g.revoked_at IS NULL ORDER BY g.created_at, g.rowid`)
        : this.all(`${OAUTH_GRANT_SELECT} WHERE g.revoked_at IS NULL AND g.member_id = ? ORDER BY g.created_at, g.rowid`, memberId)
      )
        .map(toOAuthGrant)
        .filter((g) => g.expiresAt > now),
    revoke: async (id, at) =>
      this.run("UPDATE oauth_grant SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", at, id) > 0,
    revokeAllForMember: async (memberId, at) =>
      this.run("UPDATE oauth_grant SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL", at, memberId),
    touch: async (id, at) => {
      this.run("UPDATE oauth_grant SET last_used_at = ? WHERE id = ?", at, id);
    },
    deleteExpired: async (now) =>
      this.tx(() => {
        this.run("DELETE FROM oauth_token WHERE expires_at <= ?", now);
        return this.run("DELETE FROM oauth_grant WHERE id NOT IN (SELECT grant_id FROM oauth_token)");
      }),
  };

  // ---- directory users ----

  private getDirectoryUser(id: string): DirectoryUserRecord | null {
    const r = this.one("SELECT * FROM directory_user WHERE id = ?", id);
    return r ? toDirectoryUser(r) : null;
  }

  readonly directoryUsers: MetaStore["directoryUsers"] = {
    get: async (id) => this.getDirectoryUser(id),
    getByMember: async (memberId) => {
      const r = this.one("SELECT * FROM directory_user WHERE member_id = ?", memberId);
      return r ? toDirectoryUser(r) : null;
    },
    list: async ({ offset, limit, ...match }) => {
      const where = ["deleted_at IS NULL"];
      const params: SQLInputValue[] = [];
      const equals = (column: string, value: string | undefined): void => {
        if (value === undefined) return;
        where.push(`${column} = ?`);
        params.push(value);
      };
      equals("id", match.id);
      equals("user_name", match.userName);
      equals("external_id", match.externalId);
      equals("email", match.email === undefined ? undefined : normalizeEmail(match.email));
      const from = `FROM directory_user WHERE ${where.join(" AND ")}`;
      return {
        total: num(this.one(`SELECT COUNT(*) AS n ${from}`, ...params)?.n ?? 0),
        users: this.all(`SELECT * ${from} ORDER BY created_at, rowid LIMIT ? OFFSET ?`, ...params, limit, offset).map(toDirectoryUser),
      };
    },
    create: async (input) => {
      const id = ulid();
      const at = Date.now();
      try {
        this.run(
          `INSERT INTO directory_user
             (id, user_name, external_id, email, profile, active, member_id, disabled_at, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          id,
          input.userName,
          input.externalId,
          normalizeEmail(input.email),
          JSON.stringify(input.profile),
          input.active ? 1 : 0,
          input.memberId,
          input.disabledAt,
          at,
          at,
        );
      } catch (err) {
        mapConflict(err);
      }
      return this.getDirectoryUser(id)!;
    },
    update: async (id, patch) => {
      const sets = ["updated_at = ?"];
      const params: SQLInputValue[] = [Date.now()];
      const set = (column: string, value: SQLInputValue | undefined): void => {
        if (value === undefined) return;
        sets.push(`${column} = ?`);
        params.push(value);
      };
      set("user_name", patch.userName);
      set("external_id", patch.externalId);
      set("email", patch.email === undefined ? undefined : normalizeEmail(patch.email));
      set("profile", patch.profile === undefined ? undefined : JSON.stringify(patch.profile));
      set("active", patch.active === undefined ? undefined : patch.active ? 1 : 0);
      set("member_id", patch.memberId);
      set("disabled_at", patch.disabledAt);
      set("deleted_at", patch.deletedAt);
      try {
        this.run(`UPDATE directory_user SET ${sets.join(", ")} WHERE id = ?`, ...params, id);
      } catch (err) {
        mapConflict(err);
      }
      return this.getDirectoryUser(id);
    },
    remove: async (id) => this.run("DELETE FROM directory_user WHERE id = ?", id) > 0,
  };

  // ---- workspaces ----

  readonly workspaces: MetaStore["workspaces"] = {
    get: async (id) => {
      const r = this.one("SELECT * FROM workspace WHERE id = ?", id);
      return r ? toWorkspace(r) : null;
    },
    getByName: async (name) => this.getWorkspaceByName(name),
    list: async () => this.all("SELECT * FROM workspace ORDER BY created_at, rowid").map(toWorkspace),
    create: async (input) => this.insertWorkspace(input, Date.now()),
    ensureByName: async (input) =>
      this.tx(() => {
        const cur = this.getWorkspaceByName(input.name);
        if (!cur) return this.insertWorkspace(input, Date.now());
        if (cur.store !== input.store || cur.source !== "config") {
          this.run("UPDATE workspace SET store = ?, source = 'config' WHERE id = ?", input.store, cur.id);
          return { ...cur, store: input.store, source: "config" as const };
        }
        return cur;
      }),
  };

  // ---- activity ----

  readonly activity: MetaStore["activity"] = {
    append: async (input: ActivityInput) => {
      const at = input.at ?? Date.now();
      const detail = input.detail === undefined || input.detail === null ? null : JSON.stringify(input.detail);
      const res = this.stmt(
        `INSERT INTO activity (at, actor_id, actor_kind, action, workspace_id, path, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(at, input.actorId, input.actorKind, input.action, input.workspaceId ?? null, input.path ?? null, detail);
      return toActivity(this.one("SELECT * FROM activity WHERE seq = ?", res.lastInsertRowid)!);
    },
    list: async (query) => {
      const limit = Math.min(ACTIVITY_LIMIT_MAX, Math.max(1, Math.floor(query.limit)));
      const after = query.afterSeq ?? 0;
      if (query.workspaceId !== undefined) {
        return this.all(
          "SELECT * FROM activity WHERE seq > ? AND workspace_id = ? ORDER BY seq LIMIT ?",
          after,
          query.workspaceId,
          limit,
        ).map(toActivity);
      }
      return this.all("SELECT * FROM activity WHERE seq > ? ORDER BY seq LIMIT ?", after, limit).map(toActivity);
    },
  };

  // ---- kv ----

  readonly kv: MetaStore["kv"] = {
    get: async (namespace, key) => this.getKv(namespace, key),
    put: async (namespace, key, value, expectedVersion) => {
      const now = Date.now();
      if (expectedVersion === null) {
        try {
          this.run(
            "INSERT INTO kv (namespace, key, value, version, updated_at) VALUES (?, ?, ?, 1, ?)",
            namespace,
            key,
            value,
            now,
          );
        } catch (err) {
          if (uniqueViolation(err) !== null) throw new MetaConflictError("kv_version");
          throw err;
        }
      } else {
        const changed = this.run(
          `UPDATE kv SET value = ?, version = version + 1, updated_at = ?
           WHERE namespace = ? AND key = ? AND version = ?`,
          value,
          now,
          namespace,
          key,
          expectedVersion,
        );
        if (changed === 0) throw new MetaConflictError("kv_version");
      }
      return this.getKv(namespace, key)!;
    },
    delete: async (namespace, key) => this.run("DELETE FROM kv WHERE namespace = ? AND key = ?", namespace, key) > 0,
  };

  // ---- compound atomic operations ----

  async ensureLocalOwner(displayName: string): Promise<MemberRecord> {
    return this.tx(() => {
      const r = this.one(
        "SELECT * FROM member WHERE role = 'owner' AND disabled_at IS NULL ORDER BY created_at, rowid LIMIT 1",
      );
      if (r) return toMember(r);
      return this.insertMember({ email: null, displayName, role: "owner", passwordHash: null }, Date.now());
    });
  }

  async claimOwner(input: Parameters<MetaStore["claimOwner"]>[0]): Promise<ClaimOwnerResult> {
    const credential = credentialColumns(input.member);
    return this.tx<ClaimOwnerResult>(() => {
      const refuse = (error: "invalid_setup_token" | "already_claimed" | "email_taken") =>
        new Refusal<ClaimOwnerResult>({ ok: false, error });

      const setup = this.getKv(KV_INSTALL, SETUP_KEY);
      if (!setup) throw refuse("invalid_setup_token");
      let parsed: { hash?: unknown; expiresAt?: unknown };
      try {
        parsed = JSON.parse(setup.value) as { hash?: unknown; expiresAt?: unknown };
      } catch {
        throw refuse("invalid_setup_token");
      }
      if (
        typeof parsed?.hash !== "string" ||
        typeof parsed.expiresAt !== "number" ||
        !hashesEqual(parsed.hash, input.setupTokenHash) ||
        parsed.expiresAt <= input.now
      ) {
        throw refuse("invalid_setup_token");
      }
      if (this.countCredentialedOwnersSync() > 0) throw refuse("already_claimed");

      const email = normalizeEmail(input.member.email);
      const credentialless = this.one(
        `SELECT * FROM member
         WHERE role = 'owner' AND disabled_at IS NULL AND password_hash IS NULL AND external_subject IS NULL
         ORDER BY created_at, rowid LIMIT 1`,
      );
      const upgradeId = credentialless ? str(credentialless.id) : null;
      const holder = this.getMemberByEmail(email);
      if (holder && holder.id !== upgradeId) throw refuse("email_taken");

      let member: MemberRecord;
      if (upgradeId !== null) {
        try {
          this.run(
            "UPDATE member SET email = ?, display_name = ?, password_hash = ?, external_subject = ? WHERE id = ?",
            email,
            input.member.displayName.trim(),
            credential.passwordHash,
            credential.externalSubject,
            upgradeId,
          );
        } catch (err) {
          mapConflict(err);
        }
        member = this.getMember(upgradeId)!;
      } else {
        member = this.insertMember(
          {
            email,
            displayName: input.member.displayName,
            role: "owner",
            passwordHash: credential.passwordHash,
            externalSubject: credential.externalSubject,
          },
          input.now,
        );
      }
      this.run("DELETE FROM kv WHERE namespace = ? AND key = ?", KV_INSTALL, SETUP_KEY);
      const session = this.insertSession({ ...input.session, memberId: member.id }, input.now);
      return { ok: true, member, session };
    });
  }

  async acceptInvite(input: Parameters<MetaStore["acceptInvite"]>[0]): Promise<AcceptInviteResult> {
    const credential = credentialColumns(input.member);
    return this.tx<AcceptInviteResult>(() => {
      const refuse = (error: "invalid_invite" | "invite_expired" | "email_taken" | "email_mismatch") =>
        new Refusal<AcceptInviteResult>({ ok: false, error });

      const r = this.one("SELECT * FROM invite WHERE token_hash = ?", input.inviteTokenHash);
      if (!r) throw refuse("invalid_invite");
      const invite = toInvite(r);
      if (invite.revokedAt !== null || invite.acceptedAt !== null) throw refuse("invalid_invite");
      if (invite.expiresAt <= input.now) throw refuse("invite_expired");
      const email = normalizeEmail(input.member.email);
      if (invite.email !== null && normalizeEmail(invite.email) !== email) throw refuse("email_mismatch");
      if (this.getMemberByEmail(email)) throw refuse("email_taken");

      const member = this.insertMember(
        {
          email,
          displayName: input.member.displayName,
          role: invite.role,
          passwordHash: credential.passwordHash,
          externalSubject: credential.externalSubject,
        },
        input.now,
      );
      this.run("UPDATE invite SET accepted_at = ?, accepted_by = ? WHERE id = ?", input.now, member.id, invite.id);
      const session = this.insertSession({ ...input.session, memberId: member.id }, input.now);
      const accepted = toInvite(this.one("SELECT * FROM invite WHERE id = ?", invite.id)!);
      return { ok: true, member, session, invite: accepted };
    });
  }

  async requestRegistration(input: Parameters<MetaStore["requestRegistration"]>[0]): Promise<RegistrationRequestResult> {
    const credential = credentialColumns(input.member);
    return this.tx<RegistrationRequestResult>(() => {
      this.run("DELETE FROM registration WHERE created_at < ?", input.expireBefore);
      const held = this.one("SELECT * FROM registration WHERE external_subject = ?", credential.externalSubject);
      if (held) return { ok: true, registration: toRegistration(held), created: false };
      const waiting = num(this.one("SELECT COUNT(*) AS n FROM registration")?.n ?? 0);
      if (waiting >= input.maxPending) return { ok: false, error: "full" };

      const email = normalizeEmail(input.member.email);
      const member = this.one(
        "SELECT id FROM member WHERE email = ? OR external_subject = ?",
        email,
        credential.externalSubject,
      );
      if (member) return { ok: false, error: "already_member" };

      const id = ulid();
      this.run(
        `INSERT INTO registration (id, code, email, display_name, password_hash, external_subject, email_verified, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.code,
        email,
        input.member.displayName.trim(),
        credential.passwordHash,
        credential.externalSubject,
        input.emailVerified ? 1 : 0,
        input.now,
      );
      return { ok: true, registration: toRegistration(this.one("SELECT * FROM registration WHERE id = ?", id)!), created: true };
    });
  }

  async approveRegistration(input: Parameters<MetaStore["approveRegistration"]>[0]): Promise<ApproveRegistrationResult> {
    return this.tx<ApproveRegistrationResult>(() => {
      const r = this.one("SELECT * FROM registration WHERE id = ?", input.id);
      if (!r) return { ok: false, error: "not_found" };
      const request = toRegistration(r);
      // An existing member can take the address after the request was made (members.update).
      const holder = this.one(
        "SELECT id FROM member WHERE email = ? OR external_subject = ?",
        request.email,
        request.externalSubject,
      );
      if (holder) return { ok: false, error: "already_member" };
      // insertMember also deletes the request (same email).
      const member = this.insertMember(
        {
          email: request.email,
          displayName: request.displayName,
          role: input.role,
          passwordHash: request.passwordHash,
          externalSubject: request.externalSubject,
        },
        input.now,
      );
      return { ok: true, member };
    });
  }

  async resetPassword(input: Parameters<MetaStore["resetPassword"]>[0]): ReturnType<MetaStore["resetPassword"]> {
    return this.tx(() => {
      const member = this.findPasswordReset(input.tokenHash, input.now);
      if (member === null) return null;
      this.run("UPDATE member SET password_hash = ? WHERE id = ?", input.passwordHash, member.id);
      this.run("DELETE FROM password_reset WHERE member_id = ?", member.id);
      const revoked = this.all(
        "UPDATE session SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL RETURNING id",
        input.now,
        member.id,
      );
      return { member: this.getMember(member.id)!, revokedSessionIds: revoked.map((r) => str(r.id)) };
    });
  }

  async createAgentWithToken(
    input: Parameters<MetaStore["createAgentWithToken"]>[0],
  ): Promise<{ agent: AgentRecord; token: TokenRecord }> {
    return this.tx(() => {
      const now = Date.now();
      const agent = this.insertAgent(input.agent, now);
      const token = this.insertToken({ ...input.token, kind: "agent", agentId: agent.id, memberId: null }, now);
      return { agent, token };
    });
  }

  async close(): Promise<void> {
    if (this.closed) throw new Error("meta store is closed");
    this.closed = true;
    this.stmts.clear();
    this.db.close();
  }
}

// ---------------------------------------------------------------------------
// Open + schema bootstrap
// ---------------------------------------------------------------------------

function userTableCount(db: DatabaseSync): number {
  const r = db
    .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .get() as Row | undefined;
  return num(r?.n ?? 0);
}

function userVersion(db: DatabaseSync): number {
  const r = db.prepare("PRAGMA user_version").get() as Row | undefined;
  return num(r?.user_version ?? 0);
}

function bootstrap(db: DatabaseSync, durable: boolean): void {
  for (const p of CONNECTION_PRAGMAS) db.exec(p);

  // Check the version BEFORE any write (WAL switch included) so a foreign or newer file
  // is left untouched.
  const version = userVersion(db);
  if (version > SCHEMA_VERSION) {
    throw new Error(`meta store was created by a newer DraftMesh (schema ${version})`);
  }
  if (version === 0 && userTableCount(db) > 0) {
    throw new Error("meta store file is not a DraftMesh meta store (unversioned file with existing tables)");
  }

  if (version > 0 && version < SCHEMA_VERSION) {
    // Another application's file can carry any user_version: never migrate one that is not ours.
    const ours = db
      .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('member', 'invite', 'session', 'activity', 'kv')")
      .get() as Row | undefined;
    if (num(ours?.n ?? 0) !== 5) throw new Error("meta store file is not a DraftMesh meta store (its tables are missing)");
  }

  // journal_mode cannot change inside a transaction: set it before the baseline BEGIN.
  if (durable) for (const p of FILE_PRAGMAS) db.exec(p);

  if (version === 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-check under the write lock: another handle may have created the baseline first.
      if (userVersion(db) === 0 && userTableCount(db) === 0) {
        db.exec(BASELINE_DDL);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    const after = userVersion(db);
    if (after !== SCHEMA_VERSION) {
      throw new Error(`meta store schema version ${after} is not supported (expected ${SCHEMA_VERSION})`);
    }
  } else if (version < SCHEMA_VERSION) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-read under the write lock: another handle may have migrated the file first.
      for (let v = userVersion(db); v < SCHEMA_VERSION; v++) {
        const ddl = MIGRATIONS[v];
        if (ddl === undefined) throw new Error(`meta store schema version ${v} cannot be upgraded`);
        db.exec(ddl);
        db.exec(`PRAGMA user_version = ${v + 1}`);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

/** Open (creating if needed) a SQLite MetaStore. `file` is an absolute path or ":memory:". */
export async function openSqliteMetaStore(file: string): Promise<MetaStore> {
  const durable = file !== MEMORY;
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: 5000 });
  try {
    bootstrap(db, durable);
  } catch (err) {
    db.close();
    throw err;
  }
  return new SqliteMetaStore(db, durable);
}
