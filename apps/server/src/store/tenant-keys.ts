// ---------------------------------------------------------------------------
// A tenant's data-encryption keys: the `tenant_key` rows (migration 0095) and
// the in-process plaintext cache (hosted-only Phase 2 wave C unit 2;
// specs/version-store-design.md D3, D13).
//
// The row holds only the WRAPPED DEK and the wrapping key's ARN. Plaintext
// exists in exactly one place: the Map below, keyed by (tenant, dek id), each
// entry expiring `cacheTtlMs` after it was unwrapped. An expired entry is
// dropped on the read that finds it and the row is unwrapped again, so a KMS
// key disable or a revoked IAM grant takes effect within one TTL.
//
// What is NOT cached is which DEK is active: `activeKey` reads the active row
// (a lookup on the partial unique index `tenant_key_active_idx`) on every
// call, so a rotation on another instance is honoured by the next seal here,
// never up to a TTL later. Only the unwrap is saved.
//
// First use of a tenant mints a DEK and INSERTs it as a bare statement. Two
// instances racing that first use both mint; the loser's INSERT fails 23505
// on `tenant_key_active_idx`, and it re-reads the winner's row and uses that
// (its own freshly minted DEK is discarded, never stored). A retired key still
// opens the blobs it sealed — `keyById` reads any row of the tenant.
//
// Issue #1709 (specs/account-deletion-design.md 5.4): CRYPTO-ERASURE. An
// account deletion destroys every `tenant_key` row of the account (the
// erasure engine's tenant scope, `./erasure-engine.ts`); from that commit no
// sealed object of the account can be opened by the live service, whether or
// not its object has been deleted yet. Two things here keep that true:
//
//   - `forget(tenantId)` zeroes and drops this process's cached plaintext
//     keys of the tenant, and stops an unwrap that is in flight from caching
//     what it unwrapped before the call. The engine calls it on the instance
//     that destroyed the rows; every other instance is told over the event
//     bus, and a cached key that nobody was told about still expires with
//     its TTL.
//   - NO KEY IS MINTED FOR A TENANT THAT IS BEING DELETED OR IS DELETED
//     (`tenant.status` 'deleting' / 'deleted', both one-way: migration 0114).
//     Without that, a write that was already in flight when the keys were
//     destroyed would find no active key, mint one, and leave a key row and a
//     readable object behind for an account whose deletion was recorded as
//     complete. The mint is refused inside its own INSERT (`tenant_deleted`),
//     so there is no read-then-write window. A key the tenant already has is
//     still served: only the mint is refused.
//   - NOR WHILE AN ACCOUNT ERASURE OF THE TENANT IS OPEN (phase 3). A lapsed
//     organization's content deletion destroys the keys of an account that
//     LIVES ON. Until that erasure is complete (the account's prefix listed
//     empty), a new key would seal new objects beside old ones nobody can
//     open, and the sweep of the prefix refuses to run while the account
//     holds a key. So the mint waits for the sweep, in the same statement,
//     and answers the retryable "busy" refusal every door already maps
//     (`./blob-erasure.ts`, `AccountErasureOpenError`, which says why in
//     full). The first write after the erasure completes mints as usual.
// ---------------------------------------------------------------------------

import { and, eq, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { ulid } from "ulid";
import { tenantKey } from "@draftmesh/platform/db/schema";
import { BLOB_DEK_BYTES } from "@draftmesh/engine/store/envelope";
import type { BlobKey } from "@draftmesh/engine/store/envelope";
import type { KeyWrapper } from "@draftmesh/engine/store/key-wrapper";
import { AccountErasureOpenError, accountErasureOpen } from "./blob-erasure.js";

export interface TenantKeys {
  /** The tenant's active DEK; mints and INSERTs one on first use. */
  activeKey(tenantId: string): Promise<BlobKey>;
  /** Any DEK of the tenant, retired ones included. Unknown → `TenantKeyError('unknown_dek')`. */
  keyById(tenantId: string, dekId: string): Promise<BlobKey>;
  /** Retire the active row and insert a new active one, in one transaction; returns the new key. */
  rotate(tenantId: string): Promise<BlobKey>;
  /**
   * Issue #1558: unwrap every DEK of the tenant not already cached — one
   * select, plus one unwrap per uncached key. Called before a transaction
   * that will open blobs while it holds a lock, so `keyById` inside it is a
   * cache hit and never takes a second pool connection.
   */
  warm(tenantId: string): Promise<void>;
  /**
   * Issue #1709: zero and drop every cached plaintext key of the tenant, and
   * keep an unwrap in flight from caching its result. Touches no row. Called
   * once the tenant's `tenant_key` rows are destroyed (or when another
   * instance says they were); idempotent, and harmless for a tenant that
   * still has its keys (the next read unwraps again).
   */
  forget(tenantId: string): void;
  /**
   * Issue #1709: `forget` for every tenant at once. The event bus's LISTEN
   * session came back and this instance cannot know whose keys were destroyed
   * while it was not listening. Costs each tenant one unwrap on its next read.
   */
  forgetAll(): void;
  /**
   * Issue #1709: true while this process holds an unwrapped key of the tenant
   * that has not expired. Reads the cache only: no row, no unwrap, and it
   * never mints a key (which `activeKey` would). The recorded check of an
   * account deletion asks it (specs/account-deletion-design.md 5.8).
   */
  holds(tenantId: string): boolean;
}

export interface TenantKeysOptions {
  db: NodePgDatabase;
  wrapper: KeyWrapper;
  /** How long an unwrapped DEK stays in process. Default 15 minutes. */
  cacheTtlMs?: number;
  /** Clock seam for the TTL. Default `Date.now`. */
  now?: () => number;
}

/**
 * `tenant_deleted` (issue #1709): the tenant is being deleted, or is deleted,
 * and has no active key: none is minted for it (see the header).
 */
export type TenantKeyErrorCode = "unknown_dek" | "tenant_missing" | "tenant_deleted";

/** True for the `tenant_deleted` refusal, by `code` (so a caller needs no import of the class). */
export function isTenantDeletedKeyError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "TenantKeyError" &&
    (err as { code?: unknown }).code === "tenant_deleted"
  );
}

export class TenantKeyError extends Error {
  readonly code: TenantKeyErrorCode;
  constructor(code: TenantKeyErrorCode, detail: string) {
    super(`tenant key: ${detail}`);
    this.name = "TenantKeyError";
    this.code = code;
  }
}

export const DEFAULT_TENANT_KEY_CACHE_TTL_MS = 15 * 60 * 1000;
/** Issue #1558: `warm` re-unwraps a cached key with less than this left (or half the TTL, if shorter). */
const WARM_TTL_MARGIN_MS = 5 * 60 * 1000;
/** Above this many cached tenants, a write sweeps expired entries first. */
const CACHE_SWEEP_THRESHOLD = 1024;
/** Rotation's insert can lose to a concurrent first-use mint; retry the transaction this many times. */
const ROTATE_ATTEMPTS = 3;

const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";
const ACTIVE_INDEX = "tenant_key_active_idx";

/** The driver error under drizzle's `DrizzleQueryError` wrapper (it wraps in >= 0.44; walk `cause`). */
function pgError(err: unknown): { code?: unknown; constraint?: unknown } | undefined {
  let cursor: unknown = err;
  for (let depth = 0; depth < 4 && typeof cursor === "object" && cursor !== null; depth += 1) {
    const code = (cursor as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code)) {
      return cursor as { code?: unknown; constraint?: unknown };
    }
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return undefined;
}

function isActiveIndexViolation(err: unknown): boolean {
  const e = pgError(err);
  return e !== undefined && e.code === UNIQUE_VIOLATION && (e.constraint === undefined || e.constraint === ACTIVE_INDEX);
}

function isForeignKeyViolation(err: unknown): boolean {
  return pgError(err)?.code === FOREIGN_KEY_VIOLATION;
}

interface CacheEntry {
  dek: Buffer;
  expiresAt: number;
}

interface KeyRow {
  dek_id: string;
  wrapped_dek: Buffer;
  kms_key_arn: string;
}

export function createTenantKeys(opts: TenantKeysOptions): TenantKeys {
  const { db, wrapper } = opts;
  const ttlMs = opts.cacheTtlMs ?? DEFAULT_TENANT_KEY_CACHE_TTL_MS;
  const now = opts.now ?? Date.now;
  /** tenant id → dek id → unwrapped DEK. Plaintext lives nowhere else. */
  const cache = new Map<string, Map<string, CacheEntry>>();
  /**
   * Issue #1709: bumped by every `forget`. An unwrap that started before one
   * must not cache its key after it, or a destroyed key would come back into
   * the cache the call just emptied. Coarse on purpose (any `forget` stops
   * every unwrap in flight from caching): it is rare, and a skipped cache
   * fill costs one more unwrap.
   */
  let forgets = 0;

  function cached(tenantId: string, dekId: string): Buffer | undefined {
    const byDek = cache.get(tenantId);
    const entry = byDek?.get(dekId);
    if (byDek === undefined || entry === undefined) return undefined;
    if (now() >= entry.expiresAt) {
      entry.dek.fill(0);
      byDek.delete(dekId);
      if (byDek.size === 0) cache.delete(tenantId);
      return undefined;
    }
    return entry.dek;
  }

  function sweep(): void {
    const t = now();
    for (const [tenantId, byDek] of cache) {
      for (const [dekId, entry] of byDek) {
        if (t >= entry.expiresAt) {
          entry.dek.fill(0);
          byDek.delete(dekId);
        }
      }
      if (byDek.size === 0) cache.delete(tenantId);
    }
  }

  function remember(tenantId: string, dekId: string, dek: Uint8Array): void {
    if (dek.byteLength !== BLOB_DEK_BYTES) {
      throw new Error(`tenant key: unwrapped key is ${dek.byteLength} bytes, expected ${BLOB_DEK_BYTES}`);
    }
    if (cache.size >= CACHE_SWEEP_THRESHOLD) sweep();
    let byDek = cache.get(tenantId);
    if (byDek === undefined) {
      byDek = new Map();
      cache.set(tenantId, byDek);
    }
    // A re-unwrap (`warm` refreshing a key near its TTL) replaces the entry:
    // zero the plaintext it replaces.
    byDek.get(dekId)?.dek.fill(0);
    byDek.set(dekId, { dek: Buffer.from(dek), expiresAt: now() + ttlMs });
  }

  /** A copy, so no caller can scribble on (or zero) the cached bytes. */
  function blobKey(dekId: string, dek: Uint8Array): BlobKey {
    return { dekId, dek: Buffer.from(dek) };
  }

  async function open(tenantId: string, row: KeyRow): Promise<BlobKey> {
    const hit = cached(tenantId, row.dek_id);
    if (hit !== undefined) return blobKey(row.dek_id, hit);
    const forgetsAtStart = forgets;
    const dek = await wrapper.unwrap(tenantId, row.wrapped_dek, row.kms_key_arn);
    try {
      if (forgets === forgetsAtStart) remember(tenantId, row.dek_id, dek);
      return blobKey(row.dek_id, dek);
    } finally {
      dek.fill(0);
    }
  }

  async function readActive(tenantId: string): Promise<KeyRow | undefined> {
    const rows = await db
      .select({ dek_id: tenantKey.dek_id, wrapped_dek: tenantKey.wrapped_dek, kms_key_arn: tenantKey.kms_key_arn })
      .from(tenantKey)
      .where(and(eq(tenantKey.tenant_id, tenantId), isNull(tenantKey.retired_at)))
      .limit(1);
    return rows[0];
  }

  /** Mint a DEK, cache it under its new id, and return the row to insert. */
  async function mint(tenantId: string): Promise<{ row: KeyRow; key: BlobKey }> {
    const generated = await wrapper.generateDek(tenantId);
    try {
      const dekId = ulid();
      const row: KeyRow = { dek_id: dekId, wrapped_dek: generated.wrapped, kms_key_arn: generated.keyArn };
      return { row, key: blobKey(dekId, generated.plaintext) };
    } finally {
      // The caller caches only after the row commits; the minted plaintext is
      // carried in `key` (a copy) until then.
      generated.plaintext.fill(0);
    }
  }

  /**
   * INSERT a minted key row on `exec`, unless the tenant is being deleted or
   * is deleted (issue #1709, the header): one statement, so the refusal and
   * the insert cannot be separated. A tenant with no row at all is still the
   * foreign key's refusal (`tenant_missing`), as before.
   */
  async function insertMinted(exec: Pick<NodePgDatabase, "execute">, tenantId: string, row: KeyRow): Promise<void> {
    const inserted = await exec.execute<{ dek_id: string }>(sql`
      INSERT INTO tenant_key (tenant_id, dek_id, wrapped_dek, kms_key_arn)
      SELECT ${tenantId}::text, ${row.dek_id}::text, ${row.wrapped_dek}::bytea, ${row.kms_key_arn}::text
       WHERE NOT EXISTS (SELECT 1 FROM tenant t WHERE t.id = ${tenantId} AND t.status IN ('deleting', 'deleted'))
         AND NOT ${accountErasureOpen(tenantId)}
      RETURNING dek_id`);
    if (inserted.rows.length !== 1) {
      // Which of the two refused, for the caller's answer only: nothing was written either way.
      const closed = await exec.execute<{ closed: boolean }>(sql`
        SELECT EXISTS (SELECT 1 FROM tenant t WHERE t.id = ${tenantId} AND t.status IN ('deleting', 'deleted')) AS closed`);
      if (closed.rows[0]?.closed !== true) throw new AccountErasureOpenError();
      throw new TenantKeyError("tenant_deleted", "the tenant is being deleted or is deleted; no key is minted for it");
    }
  }

  return {
    async activeKey(tenantId) {
      const existing = await readActive(tenantId);
      if (existing !== undefined) return open(tenantId, existing);

      const forgetsAtStart = forgets;
      const minted = await mint(tenantId);
      try {
        await insertMinted(db, tenantId, minted.row);
      } catch (err) {
        if (isForeignKeyViolation(err)) {
          throw new TenantKeyError("tenant_missing", "no tenant row for this tenant id");
        }
        if (!isActiveIndexViolation(err)) throw err;
        // Another instance minted first: its row is the active one.
        const winner = await readActive(tenantId);
        if (winner === undefined) throw err;
        return open(tenantId, winner);
      }
      if (forgets === forgetsAtStart) remember(tenantId, minted.key.dekId, minted.key.dek);
      return minted.key;
    },

    async keyById(tenantId, dekId) {
      const hit = cached(tenantId, dekId);
      if (hit !== undefined) return blobKey(dekId, hit);
      const rows = await db
        .select({ dek_id: tenantKey.dek_id, wrapped_dek: tenantKey.wrapped_dek, kms_key_arn: tenantKey.kms_key_arn })
        .from(tenantKey)
        .where(and(eq(tenantKey.tenant_id, tenantId), eq(tenantKey.dek_id, dekId)))
        .limit(1);
      const row = rows[0];
      if (row === undefined) throw new TenantKeyError("unknown_dek", "no such key for this tenant");
      return open(tenantId, row);
    },

    async warm(tenantId) {
      const rows = await db
        .select({
          dek_id: tenantKey.dek_id,
          wrapped_dek: tenantKey.wrapped_dek,
          kms_key_arn: tenantKey.kms_key_arn,
          retired_at: tenantKey.retired_at,
        })
        .from(tenantKey)
        .where(eq(tenantKey.tenant_id, tenantId));
      // A key cached with less than this left is unwrapped again, so it
      // cannot expire in the middle of the locked transaction that follows.
      const margin = Math.min(WARM_TTL_MARGIN_MS, ttlMs / 2);
      const forgetsAtStart = forgets;
      for (const row of rows) {
        const entry = cache.get(tenantId)?.get(row.dek_id);
        if (entry !== undefined && entry.expiresAt - now() > margin) continue;
        // Best effort for a RETIRED key, which this caller may never open (its
        // CMK disabled, a throttled unwrap): that must not fail it. The ACTIVE
        // key is the one new blobs are sealed under, so its failure is thrown
        // here, before any lock, rather than retried inside one.
        try {
          const dek = await wrapper.unwrap(tenantId, row.wrapped_dek, row.kms_key_arn);
          try {
            if (forgets === forgetsAtStart) remember(tenantId, row.dek_id, dek);
          } finally {
            dek.fill(0);
          }
        } catch (err) {
          if (row.retired_at === null) throw err;
        }
      }
    },

    forget(tenantId) {
      forgets += 1;
      const byDek = cache.get(tenantId);
      if (byDek === undefined) return;
      for (const entry of byDek.values()) entry.dek.fill(0);
      cache.delete(tenantId);
    },

    forgetAll() {
      forgets += 1;
      for (const byDek of cache.values()) {
        for (const entry of byDek.values()) entry.dek.fill(0);
      }
      cache.clear();
    },

    holds(tenantId) {
      const byDek = cache.get(tenantId);
      if (byDek === undefined) return false;
      const t = now();
      for (const entry of byDek.values()) {
        if (t < entry.expiresAt) return true;
      }
      return false;
    },

    async rotate(tenantId) {
      // The KMS call happens before the transaction: never hold one open across it.
      const forgetsAtStart = forgets;
      const minted = await mint(tenantId);
      for (let attempt = 1; ; attempt += 1) {
        try {
          await db.transaction(async (tx) => {
            // Serialize rotations of one tenant across instances, so two
            // concurrent rotates run one after the other instead of the second
            // failing on the active index.
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`tenant_key:${tenantId}`}))`);
            await tx
              .update(tenantKey)
              .set({ retired_at: sql`now()` })
              .where(and(eq(tenantKey.tenant_id, tenantId), isNull(tenantKey.retired_at)));
            // Refused for a tenant being deleted (#1709); the throw rolls the
            // retirement above back with it.
            await insertMinted(tx, tenantId, minted.row);
          });
          break;
        } catch (err) {
          if (isForeignKeyViolation(err)) {
            throw new TenantKeyError("tenant_missing", "no tenant row for this tenant id");
          }
          // A first-use mint (which takes no lock) committed between our UPDATE
          // and INSERT; a fresh transaction retires it.
          if (isActiveIndexViolation(err) && attempt < ROTATE_ATTEMPTS) continue;
          throw err;
        }
      }
      if (forgets === forgetsAtStart) remember(tenantId, minted.key.dekId, minted.key.dek);
      return minted.key;
    },
  };
}
