// SQLite MetaStore schema (Phase 2), versioned by `PRAGMA user_version`: 0 + no tables → create the
// baseline; older → run MIGRATIONS in order; SCHEMA_VERSION → open; newer → refuse.
//
// Conventions: snake_case columns, INTEGER epoch-ms times, TEXT ids. Rows are never
// hard-deleted except sessions and connected apps (deleteExpired), kv entries, password resets (deleted once used or
// expired) and registration requests (deleted once decided, so a declined person's password hash does not linger).

/** The schema version this build creates and opens. */
export const SCHEMA_VERSION = 5;

/** Pragmas applied to every connection (busy timeout is set via the constructor option). */
export const CONNECTION_PRAGMAS = ["PRAGMA foreign_keys = ON"] as const;

/** Extra pragmas for an on-disk database (not `:memory:`). Must run outside a transaction. */
export const FILE_PRAGMAS = ["PRAGMA journal_mode = WAL", "PRAGMA synchronous = NORMAL"] as const;

/**
 * Requests to join (auth.allowRegistration), waiting for an owner. Deliberately NOT member rows: a
 * request can authenticate nothing until an owner approves it and a member is created from it.
 * Emails are NOT unique: anyone can ask in anyone's name, so a second request for an address is kept
 * beside the first, and `code` (shown to the requester) tells the owner which one a person sent.
 */
const REGISTRATION_DDL = `
CREATE TABLE registration (
  id               TEXT PRIMARY KEY,
  code             TEXT NOT NULL,
  email            TEXT NOT NULL,
  display_name     TEXT NOT NULL,
  password_hash    TEXT,
  external_subject TEXT UNIQUE,
  email_verified   INTEGER NOT NULL CHECK (email_verified IN (0, 1)),
  created_at       INTEGER NOT NULL,
  CHECK ((password_hash IS NULL) <> (external_subject IS NULL))
);
CREATE INDEX registration_email ON registration(email);
`;

/**
 * Apps connected to /mcp through this server's own OAuth (apps/daemon/src/oss/mcp-authorize.ts). A
 * grant is one person's approval of one app; its tokens are stored only as sha256 hashes. A refresh
 * token is single use: `used_at` keeps the spent ones, so a replayed one is recognised.
 */
const OAUTH_DDL = `
CREATE TABLE oauth_grant (
  id            TEXT PRIMARY KEY,
  member_id     TEXT NOT NULL REFERENCES member(id) ON DELETE CASCADE,
  client_id     TEXT NOT NULL,
  client_name   TEXT NOT NULL,
  redirect_host TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked_at    INTEGER
);
CREATE INDEX oauth_grant_member_id ON oauth_grant(member_id);

CREATE TABLE oauth_token (
  token_hash TEXT PRIMARY KEY,
  grant_id   TEXT NOT NULL REFERENCES oauth_grant(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);
CREATE INDEX oauth_token_grant_id ON oauth_token(grant_id);
`;

/**
 * People a company's directory sent over SCIM (apps/daemon/src/oss/scim/). A row is the directory's
 * view of a person and points at the member it stands for, if there is one yet. `deleted_at` keeps a
 * row the directory deleted, so the person can get their access back if it adds them again.
 */
const DIRECTORY_DDL = `
CREATE TABLE directory_user (
  id          TEXT PRIMARY KEY,
  user_name   TEXT NOT NULL COLLATE NOCASE,
  external_id TEXT,
  email       TEXT NOT NULL,
  profile     TEXT NOT NULL,
  active      INTEGER NOT NULL CHECK (active IN (0, 1)),
  member_id   TEXT UNIQUE REFERENCES member(id) ON DELETE CASCADE,
  disabled_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE UNIQUE INDEX directory_user_name ON directory_user(user_name) WHERE deleted_at IS NULL;
CREATE INDEX directory_user_external_id ON directory_user(external_id);
CREATE INDEX directory_user_email ON directory_user(email);
`;

/**
 * Password reset links sent by email (builtin). Stored only as sha256 hashes. A member can hold a few
 * at once, so asking again never breaks a link already in their inbox; using one deletes them all.
 */
const PASSWORD_RESET_DDL = `
CREATE TABLE password_reset (
  token_hash TEXT PRIMARY KEY,
  member_id  TEXT NOT NULL REFERENCES member(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX password_reset_member_id ON password_reset(member_id);
`;

/** MIGRATIONS[v] takes a version v database to v + 1. Each runs inside one transaction. */
export const MIGRATIONS: Readonly<Record<number, string>> = { 1: REGISTRATION_DDL, 2: OAUTH_DDL, 3: DIRECTORY_DDL, 4: PASSWORD_RESET_DDL };

/** Baseline DDL, executed inside one transaction on a fresh database. */
export const BASELINE_DDL = `
CREATE TABLE member (
  id               TEXT PRIMARY KEY,
  email            TEXT UNIQUE,
  display_name     TEXT NOT NULL,
  role             TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'commenter')),
  password_hash    TEXT,
  external_subject TEXT UNIQUE,
  created_at       INTEGER NOT NULL,
  disabled_at      INTEGER
);

CREATE TABLE invite (
  id          TEXT PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  email       TEXT,
  role        TEXT NOT NULL CHECK (role IN ('editor', 'commenter')),
  created_by  TEXT NOT NULL REFERENCES member(id),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  accepted_at INTEGER,
  accepted_by TEXT REFERENCES member(id),
  revoked_at  INTEGER
);

CREATE TABLE session (
  id           TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  member_id    TEXT NOT NULL REFERENCES member(id) ON DELETE CASCADE,
  csrf         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at   INTEGER,
  user_agent   TEXT
);
CREATE INDEX session_member_id ON session(member_id);

CREATE TABLE agent (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('reader', 'reviewer', 'collaborator')),
  works_for   TEXT,
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  disabled_at INTEGER
);
CREATE UNIQUE INDEX agent_active_name ON agent(name) WHERE disabled_at IS NULL;

CREATE TABLE token (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('pat', 'agent')),
  token_hash   TEXT NOT NULL UNIQUE,
  prefix       TEXT NOT NULL,
  name         TEXT NOT NULL,
  member_id    TEXT REFERENCES member(id),
  agent_id     TEXT REFERENCES agent(id),
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER,
  last_used_at INTEGER,
  revoked_at   INTEGER,
  CHECK (
    (kind = 'pat'   AND member_id IS NOT NULL AND agent_id IS NULL) OR
    (kind = 'agent' AND agent_id  IS NOT NULL AND member_id IS NULL)
  )
);
CREATE INDEX token_member_id ON token(member_id);
CREATE INDEX token_agent_id ON token(agent_id);

CREATE TABLE workspace (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  store      TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('config', 'created')),
  created_by TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE activity (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  at           INTEGER NOT NULL,
  actor_id     TEXT,
  actor_kind   TEXT NOT NULL CHECK (actor_kind IN ('member', 'agent', 'system')),
  action       TEXT NOT NULL,
  workspace_id TEXT,
  path         TEXT,
  detail       TEXT
);
CREATE INDEX activity_workspace_seq ON activity(workspace_id, seq);
CREATE TRIGGER activity_no_update BEFORE UPDATE ON activity
BEGIN
  SELECT RAISE(ABORT, 'activity is append-only');
END;
CREATE TRIGGER activity_no_delete BEFORE DELETE ON activity
BEGIN
  SELECT RAISE(ABORT, 'activity is append-only');
END;

CREATE TABLE kv (
  namespace  TEXT NOT NULL,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  version    INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (namespace, key)
);
${REGISTRATION_DDL}${OAUTH_DDL}${DIRECTORY_DDL}${PASSWORD_RESET_DDL}`;
