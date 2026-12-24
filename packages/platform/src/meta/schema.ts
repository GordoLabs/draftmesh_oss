// SQLite MetaStore schema (Phase 2), versioned by `PRAGMA user_version`: 0 + no tables → create the
// baseline; older → run MIGRATIONS in order; SCHEMA_VERSION → open; newer → refuse.
//
// Conventions: snake_case columns, INTEGER epoch-ms times, TEXT ids. Rows are never
// hard-deleted except sessions (deleteExpired), kv entries and registration requests (deleted once
// decided, so a declined person's password hash does not linger).

/** The schema version this build creates and opens. */
export const SCHEMA_VERSION = 2;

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

/** MIGRATIONS[v] takes a version v database to v + 1. Each runs inside one transaction. */
export const MIGRATIONS: Readonly<Record<number, string>> = { 1: REGISTRATION_DDL };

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
${REGISTRATION_DDL}`;
