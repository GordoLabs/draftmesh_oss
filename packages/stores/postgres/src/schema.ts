// ---------------------------------------------------------------------------
// The self-hosted Postgres version store's own schema.
//
// Everything lives in the Postgres schema `draftmesh_store`, so the store can
// share a database with anything else (the meta store, another app) and never
// touches `public`. Pools opened by this package start every connection with
// `search_path=draftmesh_store` (a startup option), which is how the wrapped
// backend's unqualified SQL (`FROM document`, drizzle's `"tenant_key"`) lands
// here.
//
// The tables are the ones `createPostgresVersionBackend` and the helpers it
// calls on its read and commit paths (`blob-erasure.ts`, `tenant-keys.ts`)
// name, with the hosted migrations' column names, types, primary keys, unique
// and lookup indexes — and NO foreign keys (there is no hosted `tenant`,
// `workspace` or `principal` table here). The erasure tables exist because the
// commit path reads them (the blob interlock's epoch and queue, and "is an
// account erasure open"); nothing in a self-hosted install writes them.
// `tenant` is reduced to the columns read (`id`, `status`).
//
// Every statement is idempotent (`IF NOT EXISTS`) and schema-qualified, and
// every constraint is inline in its CREATE TABLE (ALTER ... ADD CONSTRAINT has
// no IF NOT EXISTS).
// ---------------------------------------------------------------------------

import type { Pool } from "pg";

export const STORE_SCHEMA = "draftmesh_store";

const S = STORE_SCHEMA;

export const VERSION_STORE_DDL: readonly string[] = Object.freeze([
  `CREATE SCHEMA IF NOT EXISTS ${S}`,

  `CREATE TABLE IF NOT EXISTS ${S}.tenant (
    id text PRIMARY KEY NOT NULL,
    status text NOT NULL DEFAULT 'provisioned'
  )`,

  `CREATE TABLE IF NOT EXISTS ${S}.workspace_commit (
    id text PRIMARY KEY NOT NULL,
    tenant_id text NOT NULL,
    workspace_id text NOT NULL,
    seq bigint NOT NULL,
    parent_id text,
    actor_principal_id text,
    actor_display text NOT NULL,
    actor_email text NOT NULL,
    committer_display text,
    committer_email text,
    on_behalf_of_principal_id text,
    credential_id text,
    kind text NOT NULL,
    message text,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT workspace_commit_seq_check CHECK (seq >= 1),
    CONSTRAINT workspace_commit_root_check CHECK ((parent_id IS NULL) = (seq = 1)),
    CONSTRAINT workspace_commit_parent_not_self_check CHECK (parent_id IS DISTINCT FROM id),
    CONSTRAINT workspace_commit_committer_check CHECK ((committer_display IS NULL) = (committer_email IS NULL))
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS workspace_commit_tenant_workspace_seq_idx
    ON ${S}.workspace_commit (tenant_id, workspace_id, seq)`,
  `CREATE INDEX IF NOT EXISTS workspace_commit_parent_idx
    ON ${S}.workspace_commit (parent_id) WHERE parent_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS ${S}.document (
    id text PRIMARY KEY NOT NULL,
    tenant_id text NOT NULL,
    workspace_id text NOT NULL,
    path text NOT NULL,
    head_version_id text,
    created_commit_id text NOT NULL,
    created_seq bigint NOT NULL,
    deleted_at timestamp with time zone,
    deleted_commit_id text,
    deleted_seq bigint,
    takedown_id text,
    CONSTRAINT document_path_check CHECK (path <> ''),
    CONSTRAINT document_created_seq_check CHECK (created_seq >= 1),
    CONSTRAINT document_tombstone_check CHECK (
      (deleted_at IS NULL) = (deleted_commit_id IS NULL)
      AND (deleted_at IS NULL) = (deleted_seq IS NULL)
    ),
    CONSTRAINT document_deleted_after_created_check CHECK (deleted_seq IS NULL OR deleted_seq >= created_seq)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS document_live_path_idx
    ON ${S}.document (tenant_id, workspace_id, path) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS document_tenant_workspace_path_idx
    ON ${S}.document (tenant_id, workspace_id, path)`,
  `CREATE INDEX IF NOT EXISTS document_tenant_workspace_deleted_seq_idx
    ON ${S}.document (tenant_id, workspace_id, deleted_seq) WHERE deleted_seq IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS document_takedown_id_idx
    ON ${S}.document (takedown_id) WHERE takedown_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS ${S}.document_version (
    id text PRIMARY KEY NOT NULL,
    tenant_id text NOT NULL,
    workspace_id text NOT NULL,
    document_id text NOT NULL,
    commit_id text NOT NULL,
    commit_seq bigint NOT NULL,
    parent_version_id text,
    blob_sha256 text NOT NULL,
    byte_size bigint NOT NULL,
    encoding text NOT NULL,
    path_at_version text NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT document_version_document_commit_key UNIQUE (document_id, commit_id),
    CONSTRAINT document_version_commit_seq_check CHECK (commit_seq >= 1),
    CONSTRAINT document_version_blob_sha256_check CHECK (blob_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT document_version_byte_size_check CHECK (byte_size >= 0),
    CONSTRAINT document_version_encoding_check CHECK (encoding IN ('text', 'binary')),
    CONSTRAINT document_version_path_check CHECK (path_at_version <> ''),
    CONSTRAINT document_version_parent_not_self_check CHECK (parent_version_id IS DISTINCT FROM id)
  )`,
  `CREATE INDEX IF NOT EXISTS document_version_document_seq_idx
    ON ${S}.document_version (document_id, commit_seq DESC)`,
  `CREATE INDEX IF NOT EXISTS document_version_tenant_workspace_seq_idx
    ON ${S}.document_version (tenant_id, workspace_id, commit_seq)`,
  `CREATE INDEX IF NOT EXISTS document_version_tenant_blob_idx
    ON ${S}.document_version (tenant_id, blob_sha256)`,

  `CREATE TABLE IF NOT EXISTS ${S}.version_alias (
    tenant_id text NOT NULL,
    workspace_id text NOT NULL,
    legacy_oid text NOT NULL,
    commit_id text NOT NULL,
    CONSTRAINT version_alias_pkey PRIMARY KEY (workspace_id, legacy_oid),
    CONSTRAINT version_alias_commit_key UNIQUE (workspace_id, commit_id),
    CONSTRAINT version_alias_legacy_oid_check CHECK (legacy_oid ~ '^[0-9a-f]{40}$')
  )`,
  `CREATE INDEX IF NOT EXISTS version_alias_tenant_workspace_idx
    ON ${S}.version_alias (tenant_id, workspace_id)`,

  `CREATE TABLE IF NOT EXISTS ${S}.document_takedown (
    id text PRIMARY KEY NOT NULL,
    notice_id text NOT NULL,
    tenant_id text NOT NULL,
    workspace_id text NOT NULL,
    path text NOT NULL,
    status text NOT NULL,
    document_id text NOT NULL,
    disabled_commit_id text NOT NULL,
    disabled_at timestamp with time zone NOT NULL,
    disabled_by text NOT NULL,
    ancestry_truncated boolean NOT NULL DEFAULT false,
    lifted_commit_id text,
    lifted_at timestamp with time zone,
    lifted_by text,
    lift_reason text,
    CONSTRAINT document_takedown_path_check CHECK (path <> ''),
    CONSTRAINT document_takedown_status_check CHECK (status IN ('active', 'lifted'))
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS document_takedown_active_path_idx
    ON ${S}.document_takedown (tenant_id, workspace_id, path) WHERE status = 'active'`,
  `CREATE INDEX IF NOT EXISTS document_takedown_tenant_workspace_idx
    ON ${S}.document_takedown (tenant_id, workspace_id)`,

  `CREATE TABLE IF NOT EXISTS ${S}.tenant_key (
    tenant_id text NOT NULL,
    dek_id text NOT NULL,
    wrapped_dek bytea NOT NULL,
    kms_key_arn text NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    retired_at timestamp with time zone,
    CONSTRAINT tenant_key_pkey PRIMARY KEY (tenant_id, dek_id),
    CONSTRAINT tenant_key_kms_key_arn_check CHECK (kms_key_arn <> '')
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tenant_key_active_idx
    ON ${S}.tenant_key (tenant_id) WHERE retired_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS ${S}.erasure (
    id text PRIMARY KEY NOT NULL,
    tenant_id text NOT NULL,
    workspace_id text,
    scope text NOT NULL,
    state text NOT NULL DEFAULT 'rows_erased',
    target_path text,
    requested_by_principal_id text,
    requested_by_display text NOT NULL,
    request_id text,
    document_count integer NOT NULL DEFAULT 0,
    version_count integer NOT NULL DEFAULT 0,
    byte_count bigint NOT NULL DEFAULT 0,
    blobs_erased integer NOT NULL DEFAULT 0,
    blobs_kept integer NOT NULL DEFAULT 0,
    head_seq bigint,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    completed_at timestamp with time zone,
    CONSTRAINT erasure_scope_check CHECK (scope IN ('document', 'workspace', 'tenant')),
    CONSTRAINT erasure_state_check CHECK (state IN ('rows_erased', 'complete'))
  )`,
  `CREATE INDEX IF NOT EXISTS erasure_tenant_workspace_idx
    ON ${S}.erasure (tenant_id, workspace_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS ${S}.erasure_blob (
    tenant_id text NOT NULL,
    sha256 text NOT NULL,
    erasure_id text NOT NULL,
    queued_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT erasure_blob_pkey PRIMARY KEY (tenant_id, sha256, erasure_id),
    CONSTRAINT erasure_blob_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$')
  )`,

  `CREATE TABLE IF NOT EXISTS ${S}.blob_erasure_epoch (
    tenant_id text PRIMARY KEY NOT NULL,
    epoch bigint NOT NULL DEFAULT 0,
    CONSTRAINT blob_erasure_epoch_epoch_check CHECK (epoch >= 0)
  )`,

  `CREATE TABLE IF NOT EXISTS ${S}.dm_store_blob (
    tenant_id text NOT NULL,
    sha256 text NOT NULL,
    bytes bytea NOT NULL,
    CONSTRAINT dm_store_blob_pkey PRIMARY KEY (tenant_id, sha256)
  )`,
]);

/** Runs VERSION_STORE_DDL in one transaction under pg_advisory_xact_lock(hashtext('draftmesh.store.schema')). */
export async function ensureVersionStoreSchema(pool: Pool): Promise<void> {
  const client = await pool.connect();
  let failed = false;
  try {
    await client.query("BEGIN");
    // The lock comes first: two concurrent CREATE ... IF NOT EXISTS of the
    // same object can still collide on the catalog's unique index.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('draftmesh.store.schema'))");
    for (const statement of VERSION_STORE_DDL) await client.query(statement);
    await client.query("COMMIT");
  } catch (err) {
    failed = true;
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release(failed ? true : undefined);
  }
}

/** The install's `tenant` row, which the key mint checks (`status`). Idempotent. */
export async function ensureInstallTenant(pool: Pick<Pool, "query">, installId: string): Promise<void> {
  await pool.query(`INSERT INTO ${S}.tenant (id) VALUES ($1) ON CONFLICT DO NOTHING`, [installId]);
}
