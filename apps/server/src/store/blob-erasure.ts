// ---------------------------------------------------------------------------
// The blob interlock (issue #1708; specs/self-serve-purge-design.md D17, §4.3).
//
// THE HAZARD. A commit writes its blobs BEFORE its transaction, and the
// sealed store skips the put when the object already exists (content
// addressing: one object per tenant per sha256). So a commit can decide "this
// blob exists" (T1), an erasure can delete the object, and the commit can then
// insert a version row that names bytes that are gone. An import is worse: it
// stages a blob long before the commit that names it.
//
// THREE PIECES CLOSE IT, and all three live here or are driven from here:
//
//   1. A per-tenant BLOB LOCK (`BLOB_ERASURE_LOCK_SEED`). Every commit that
//      writes a version row takes it SHARED inside its transaction, after the
//      workspace lock (`blobErasureLockShared`, called by
//      `PostgresVersionBackend.commit`). The eraser takes it EXCLUSIVE and
//      only ever TRIES for it: it never waits in the lock queue, because a
//      queued exclusive request would stall every commit of the tenant behind
//      one long import. Lock order: workspace then tenant for a commit, tenant
//      alone for the eraser, workspace alone for the erasure's row step. No
//      cycle exists. (Since #1709 the eraser first takes the account's open
//      deletion request rows FOR SHARE, NOWAIT, before it tries for the blob
//      lock: it waits for neither, so it adds no edge to that order.)
//
//      BOTH WAITS ARE BOUNDED (see "How long a commit can wait" below): the
//      eraser's hold by a small batch and a time budget, the commit's wait by
//      its own `lock_timeout`, well under the pool's statement timeout, so a
//      slow object store costs a save a retry and never a 500.
//
//   2. THE ERASER (`drainBlobErasures`). Under the exclusive lock it asks, for
//      each queued address, whether ANY version row of the tenant still names
//      it. Named: kept. Not named: the object is deleted and checked gone.
//      Because the check runs under the exclusive lock, every commit that
//      could name the address has either committed its row (and is seen) or
//      has not yet passed piece 3.
//
//      It deletes on behalf of an erasure only while that erasure MAY ADVANCE
//      (issue #1709, `./erasure-request-gate.ts`): the object at an address
//      queued by a workspace or account erasure whose deletion request is on
//      hold, cancelled, or not running is never deleted, and that erasure's
//      own queue row is never touched, by any drain, on any instance, whoever
//      else queued the address. It does not make the OTHERS wait: an erasure
//      that may advance (a document purge always may) has its own row for
//      such an address settled as KEPT, exactly as for an address a version
//      row still names. The stopped erasure's row stays queued, so the object
//      stands, the commit guard still sees the address queued, and the
//      stopped erasure deletes it itself if it is ever let go on.
//
//   3. THE COMMIT GUARD (`BlobErasureGuard` + the two statements in
//      `commit`). The commit takes the tenant's erasure epoch BEFORE it
//      touches a blob: the value this process last saw under the lock, or,
//      when it remembers none, one unlocked read. Under the shared lock it
//      reads the epoch again and asks whether any address it is about to name
//      is queued. If the epoch moved, or an address is queued, it re-checks
//      every address with `has` and PUTS BACK the bytes it holds. A staged
//      blob it holds no bytes for cannot be put back: `StagedBlobErasedError`,
//      and nothing is committed.
//
// WHY IT IS SOUND. Let T1 be when the commit decided its blob existed and T3
// when it reads the epoch under the shared lock.
//   - An eraser deleted the object in (T1, T3) and COMMITTED: the epoch moved,
//     so the commit re-checks and puts the bytes back.
//   - An eraser deleted the object in (T1, T3) and its transaction FAILED: the
//     epoch did not move, but its `erasure_blob` row is still there, so
//     `queued` is true and the commit re-checks. (And when a later drain
//     settles that row, it bumps the epoch although the object was already
//     gone: the bump is for every delete ISSUED, not for every object found.)
//   - From T3 until the commit's transaction ends the shared lock keeps every
//     eraser out; after it ends the eraser's reference check sees the new row
//     and keeps the blob.
// The epoch a process remembers was read by it under the shared lock, so
// every delete that epoch accounts for had already been issued: a commit that
// starts with that value and decides "exists" afterwards decided so AFTER
// those deletes. A remembered value can only be older than the truth, which
// only costs a re-check.
//
// A PROCESS THAT REMEMBERS NOTHING for the tenant (its first commit after a
// restart, or a forgotten tenant) reads the epoch with one UNLOCKED statement
// before it touches a blob (`readBlobErasureEpoch`) and starts from that. The
// same argument holds for it: the value is committed data, and an eraser
// commits its bump only after every delete of its batch has settled
// (`settleLimit`, inside its transaction), so every delete that value counts
// was issued and finished before the read, and the commit decides "exists"
// after the read. An eraser still in flight at the read is one of the two
// cases above: it commits and the epoch the commit reads under the lock is
// higher, or it fails and its queue row is still there. So a tenant no
// erasure has ever touched pays no object-store call under the lock, on a
// cold process too. The unlocked value is never REMEMBERED (`note` takes
// only what was read under the shared lock).
//
// HOW LONG A COMMIT CAN WAIT. The eraser holds the lock exclusive across
// object-store calls, and a commit waits for it on the interactive pool,
// whose statements are cut off at 5 s. Three bounds keep that wait short:
//   - A batch is small (`DEFAULT_BATCH`, one wave of deletes at the default
//     concurrency), and each batch is its own transaction: the lock is
//     released between batches and waiting commits go first.
//   - A batch has a time budget (`holdBudgetMs`). Past it the batch starts no
//     further delete, stops waiting for a delete's confirmation (the address
//     then stays queued, exactly like an object that still answers), and the
//     drain ends: what is left is still queued, for the sweeper. The next
//     call ASKS for each queued address before it deletes it, so a delete
//     that landed unconfirmed is settled by one read and the queue behind it
//     is reached: a store whose DELETE plus confirmation outlast the budget
//     still drains, one batch a call.
//   - What the budget may NOT do is abandon a delete that was issued. A
//     delete that lands after the lock is released could remove an object a
//     commit re-checked in between (below), so every issued delete is waited
//     for, however long it takes. An object store that hangs on a DELETE
//     therefore still holds the lock — and for that the commit has its own
//     bound: it waits `DEFAULT_BLOB_LOCK_WAIT_MS` for the shared lock and is
//     then refused `BlobLockBusyError`, which every member door answers as
//     "busy, try again" (`rate_limited`) and the guest doors as the transient
//     `server_error` their page keeps in place, with nothing written.
//   - That commit waits while it HOLDS its workspace's write lock, so the
//     writers of the same workspace queue behind it, and the ones behind
//     them. The whole queue is bounded too: a commit spends at most
//     `DEFAULT_COMMIT_LOCK_WAIT_MS` waiting for locks altogether. Its wait
//     for the workspace lock is cut off there (`workspaceLockWithin`,
//     `WorkspaceLockBusyError`: the same retryable answer), and what that
//     wait used is taken off its wait for the blob lock. So the first writer
//     is refused after the blob lock's wait, the second after what is left
//     of the total, and every later one at the total: none reaches the
//     pool's statement timeout. An uncontended commit sends the statements
//     it always sent (each lock is a TRY first).
//
// Two things the guard depends on and this file cannot enforce by a type:
//   - READ COMMITTED. The lock statement and the read after it must be two
//     statements, each with its own snapshot (a statement's snapshot is taken
//     before it waits for the lock). The drain says so in its BEGIN; the
//     commit's transaction is the pool default, which is READ COMMITTED.
//   - The eraser must not let a delete outlive its transaction. A delete that
//     lands after the exclusive lock is released could remove an object a
//     commit re-checked and named in between. `settleLimit` waits for every
//     call it started before the drain's transaction can end, even when one
//     of them threw.
//
// Nothing here is behind the purge switch (D19): the interlock is storage
// correctness, and one code path is safer than two.
// ---------------------------------------------------------------------------

import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { lockOpenRequests, stoppedErasures } from "./erasure-request-gate.js";
import type { SealedBlobStore } from "./sealed-blob-store.js";

/**
 * `pg_advisory_xact_lock` namespace of the per-tenant blob lock: key
 * `hashtextextended(<tenantId>, 1708)`. Distinct from the workspace write
 * lock's seed (`WORKSPACE_LOCK_SEED`, 1407), so a tenant id and a workspace
 * id never contend by accident.
 */
export const BLOB_ERASURE_LOCK_SEED = 1708;

/** Anything one statement can run on. */
type Exec = Pick<NodePgDatabase, "execute">;

/**
 * The advisory key of a tenant's blob lock, as SQL. Exported for the one
 * other taker of the lock EXCLUSIVE: the erasure engine's tenant scope
 * (issue #1709), which destroys an account's keys under it. Like the eraser
 * below, it only ever TRIES for the lock.
 */
export const blobLockKey = (tenantId: string): SQL => sql`hashtextextended(${tenantId}, ${BLOB_ERASURE_LOCK_SEED})`;

/** The pause between two tries for the tenant blob lock, exclusive: jittered, so two triers do not march in step. */
export const BLOB_LOCK_RETRY_MIN_MS = 50;
export const BLOB_LOCK_RETRY_MAX_MS = 500;

/**
 * How long a commit waits for the tenant blob lock before it is refused
 * `BlobLockBusyError`. Well under the interactive pool's 5 s statement
 * timeout, so the wait can never surface as a cancelled statement (57014,
 * a 500); well over an eraser's ordinary hold (`DEFAULT_HOLD_BUDGET_MS`).
 */
export const DEFAULT_BLOB_LOCK_WAIT_MS = 3_000;

/**
 * An eraser held the tenant blob lock for longer than the commit may wait
 * (the object store is slow or hung under a batch of deletes). Thrown inside
 * the commit's transaction with nothing committed; checked by `code`
 * (`isBlobLockBusy` in `@draftmesh/engine/version/backend`). Nothing is wrong
 * with the write: every door answers the retryable "busy" refusal.
 */
export class BlobLockBusyError extends Error {
  readonly code = "blob_lock_busy";
  constructor() {
    super("version store: the account's stored files are being erased; the write was not made and can be retried");
    this.name = "BlobLockBusyError";
  }
}

/**
 * Issue #1709 phase 3: THE ACCOUNT'S KEYS WERE DESTROYED AND ITS OLD OBJECTS
 * ARE NOT ALL GONE YET (an account erasure, `erasure.scope = 'tenant'`, that
 * is not `complete`). Until it is, the account writes nothing: no data key
 * is minted for it (`./tenant-keys.ts`) and no commit that names a stored
 * file lands (the commit guard, `./postgres-version-backend.ts`).
 *
 * Why. An account whose CONTENT was deleted after a lapse lives on, and its
 * admins can resubscribe and write the same bytes again (an import of their
 * own export does exactly that). The sealed store skips a put when an object
 * already exists at the content's address. An old object, sealed under a key
 * that no longer exists and not yet deleted, would be taken for the new
 * bytes, and the save would name something nobody can ever open. So the old
 * objects go first: the erasure is `complete` only once the account's prefix
 * was listed empty, and from then on every object is sealed under a new key.
 *
 * The same retryable "busy" refusal as a held blob lock (`code`), so every
 * door already answers it: nothing is wrong with the write, and it succeeds
 * once the erasure has finished. For an account that is being DELETED the
 * refusal changes nothing (it can no longer commit at all).
 */
export class AccountErasureOpenError extends BlobLockBusyError {
  constructor() {
    super();
    this.name = "AccountErasureOpenError";
  }
}

/** True while an account erasure of the tenant is open (see `AccountErasureOpenError`). The alias is a constant of the calling code. */
export const accountErasureOpen = (tenantId: SQL | string): SQL =>
  sql`EXISTS (SELECT 1 FROM erasure account_e WHERE account_e.tenant_id = ${tenantId} AND account_e.scope = 'tenant' AND account_e.state <> 'complete')`;

/** Postgres `lock_not_available`: a lock wait ran out its `lock_timeout`. */
const LOCK_NOT_AVAILABLE = "55P03";

function pgCodeOf(err: unknown): string | undefined {
  let cursor: unknown = err;
  for (let depth = 0; depth < 5 && typeof cursor === "object" && cursor !== null; depth++) {
    const code = (cursor as { code?: unknown }).code;
    if (typeof code === "string") return code;
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * The commit's half of piece 1: take the tenant blob lock SHARED for the rest
 * of the open transaction `tx`. Never waits for another commit.
 *
 * One statement when no eraser holds the lock, which is nearly always: a TRY,
 * so the common path adds no setting and no queueing. When an eraser does
 * hold it, the commit waits for it with its OWN `lock_timeout` (`waitMs`,
 * set for this one statement and put back), and is refused
 * `BlobLockBusyError` when the eraser has not let go by then. The failed
 * statement aborts `tx`; the caller's transaction rolls back as the error
 * propagates, so a refused commit has written nothing.
 */
export async function blobErasureLockShared(
  tx: Exec,
  tenantId: string,
  waitMs: number = DEFAULT_BLOB_LOCK_WAIT_MS
): Promise<void> {
  const tried = await tx.execute<{ ok: boolean }>(sql`
    SELECT pg_try_advisory_xact_lock_shared(${blobLockKey(tenantId)}) AS ok`);
  if (tried.rows[0]?.ok === true) return;
  await waitForLockWithin(tx, sql`SELECT pg_advisory_xact_lock_shared(${blobLockKey(tenantId)})`, waitMs, () => new BlobLockBusyError());
}

/**
 * Wait for a lock a TRY just failed to get, for at most `waitMs`: `lockSql`
 * runs with its own `lock_timeout`, set for that one statement and put back.
 * When the wait runs out the statement fails (which aborts `tx`) and `busy()`
 * is thrown; the caller's transaction rolls back as it propagates.
 */
async function waitForLockWithin(tx: Exec, lockSql: SQL, waitMs: number, busy: () => Error): Promise<void> {
  // `lock_timeout = 0` means "wait for ever": a wait of nothing is a refusal.
  const wait = Math.floor(waitMs);
  if (!(wait >= 1)) throw busy();
  const before = await tx.execute<{ value: string }>(sql`SELECT current_setting('lock_timeout') AS value`);
  await tx.execute(sql`SELECT set_config('lock_timeout', ${`${wait}ms`}, true)`);
  try {
    await tx.execute(lockSql);
  } catch (err) {
    if (pgCodeOf(err) === LOCK_NOT_AVAILABLE) throw busy();
    throw err;
  }
  await tx.execute(sql`SELECT set_config('lock_timeout', ${before.rows[0]?.value ?? "0"}, true)`);
}

/**
 * How long a commit may spend waiting for locks ALTOGETHER: for its
 * workspace's write lock and then for the tenant blob lock. Under the
 * interactive pool's 5 s statement timeout, so no writer queued behind a
 * commit that is itself waiting out an eraser can reach it (57014, a 500):
 * the wait for the workspace lock is cut off here with
 * `WorkspaceLockBusyError`, and what it used is taken off the blob lock's
 * wait (`DEFAULT_BLOB_LOCK_WAIT_MS` at most).
 *
 * 4.7 s, not lower: before this bound a write queued up to the 5 s statement
 * timeout behind another commit landed, so every millisecond under 5 s is a
 * write refused that used to land. The 300 ms left is the margin: the wait is
 * one statement cut off by `lock_timeout`, and it must end before the
 * statement timeout does. The blob lock's wait is a separate statement, capped
 * at `DEFAULT_BLOB_LOCK_WAIT_MS` and at what is left of this total.
 */
export const DEFAULT_COMMIT_LOCK_WAIT_MS = 4_700;

/**
 * A commit waited its bound for its workspace's write lock: the commits ahead
 * of it are themselves held up (waiting out an eraser on a slow or hung
 * object store, or one very long write). Thrown inside the commit's
 * transaction with nothing committed; checked by `code`
 * (`isWorkspaceLockBusy` in `@draftmesh/engine/version/backend`). Nothing is
 * wrong with the write: every door answers the retryable "busy" refusal.
 */
export class WorkspaceLockBusyError extends Error {
  readonly code = "workspace_lock_busy";
  constructor() {
    super("version store: the workspace is busy with other writes; the write was not made and can be retried");
    this.name = "WorkspaceLockBusyError";
  }
}

/**
 * A commit's workspace write lock (`lockKey`: the workspace's advisory key),
 * for the rest of the open transaction `tx`, waited for at most `waitMs`.
 *
 * One statement when nobody holds it or waits for it, which is nearly always:
 * a TRY, in place of the plain blocking statement, so the uncontended commit
 * sends exactly as many statements as before. (A try does not jump the
 * queue: Postgres refuses it while an earlier request is waiting.) Otherwise
 * the commit waits in line with its own `lock_timeout` and is refused
 * `WorkspaceLockBusyError` when that runs out. Answers how long it waited, in
 * milliseconds (0 when the try got it), for the caller to take off the wait
 * it then allows the tenant blob lock.
 */
export async function workspaceLockWithin(tx: Exec, lockKey: SQL, waitMs: number): Promise<number> {
  const tried = await tx.execute<{ ok: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${lockKey}) AS ok`);
  if (tried.rows[0]?.ok === true) return 0;
  const started = Date.now();
  await waitForLockWithin(tx, sql`SELECT pg_advisory_xact_lock(${lockKey})`, waitMs, () => new WorkspaceLockBusyError());
  return Date.now() - started;
}

/**
 * What the commit reads under the shared lock, in its OWN statement (see the
 * READ COMMITTED note in the header): the tenant's erasure epoch (0 when the
 * tenant never had an object deleted) and whether any of `shas` is queued for
 * erasure. Also what a commit reads, with no lock, to tell a staged blob that
 * was erased from one that was never held. `accountErasureOpen` (issue #1709
 * phase 3): the account's keys were destroyed and its old objects are not all
 * gone; read in the same statement, so under the same lock.
 */
export async function readBlobErasureState(
  exec: Exec,
  tenantId: string,
  shas: readonly string[]
): Promise<{ epoch: number; queued: boolean; accountErasureOpen: boolean }> {
  const res = await exec.execute<{ epoch: string | number; queued: boolean; account_open: boolean }>(sql`
    SELECT COALESCE((SELECT epoch FROM blob_erasure_epoch WHERE tenant_id = ${tenantId}), 0) AS epoch,
           EXISTS (SELECT 1 FROM erasure_blob
                    WHERE tenant_id = ${tenantId} AND sha256 = ANY(${sql.param([...shas])}::text[])) AS queued,
           ${accountErasureOpen(tenantId)} AS account_open`);
  const row = res.rows[0];
  if (row === undefined) throw new Error("blob erasure: the epoch read returned no row");
  const epoch = Number(row.epoch);
  if (!Number.isSafeInteger(epoch)) throw new Error("blob erasure: the epoch is not a safe integer");
  // Anything but a plain false is "open": a commit is never let through on a value nobody can vouch for.
  return { epoch, queued: row.queued === true, accountErasureOpen: row.account_open !== false };
}

/**
 * The tenant's erasure epoch, read with NO lock: where a commit starts when
 * this process remembers no epoch for the tenant (see "A PROCESS THAT
 * REMEMBERS NOTHING" in the header for why that is as sound as a remembered
 * one). Call it BEFORE the commit decides that any blob exists.
 */
export async function readBlobErasureEpoch(exec: Exec, tenantId: string): Promise<number> {
  return (await readBlobErasureState(exec, tenantId, [])).epoch;
}

// ---------------------------------------------------------------------------
// Piece 3: the per-process memory of each tenant's epoch.
// ---------------------------------------------------------------------------

/**
 * The epoch of each tenant as THIS PROCESS last read it under the shared blob
 * lock. Built once in the composition and handed to every backend, so only
 * the first commit after an erasure in the tenant pays the `has` re-check.
 *
 * `seen` answers `undefined` for a tenant this process has not committed for
 * (or has forgotten): the commit then reads the epoch itself, unlocked,
 * before it touches a blob (`readBlobErasureEpoch`).
 * `note` may only be given a value a commit READ under the shared lock.
 */
export interface BlobErasureGuard {
  seen(tenantId: string): number | undefined;
  note(tenantId: string, epoch: number): void;
}

/** Tenants remembered before the oldest is forgotten (forgetting costs one unlocked epoch read). */
const DEFAULT_GUARD_TENANTS = 10_000;

export function createBlobErasureGuard(opts: { maxTenants?: number } = {}): BlobErasureGuard {
  const max = Math.max(1, Math.floor(opts.maxTenants ?? DEFAULT_GUARD_TENANTS));
  const epochs = new Map<string, number>();
  return {
    seen(tenantId) {
      return epochs.get(tenantId);
    },
    note(tenantId, epoch) {
      // Unconditional, not a maximum: every noted value was really read, so
      // an older one is only a weaker claim (it costs a re-check), and a
      // maximum would re-check forever if a tenant's row were ever dropped
      // and its count began again.
      epochs.delete(tenantId);
      epochs.set(tenantId, epoch);
      while (epochs.size > max) {
        const oldest = epochs.keys().next().value;
        if (oldest === undefined) break;
        epochs.delete(oldest);
      }
    },
  };
}

/**
 * A commit named a STAGED blob (`CommitInput.staged`: an address, no bytes)
 * that the store no longer holds because an erasure deleted it. The one case
 * the guard cannot repair. Thrown with nothing committed; checked by `code`
 * (`isStagedBlobErased` in `@draftmesh/engine/version/backend`), and the doc
 * store answers the import's 412. It needs an import of bytes identical to a
 * version being purged in the same tenant in the same seconds, so running the
 * import again is the remedy.
 */
export class StagedBlobErasedError extends Error {
  readonly code = "staged_blob_erased";
  constructor(readonly paths: string[]) {
    super(
      `version store: ${paths.length === 1 ? "a staged blob was" : `${paths.length} staged blobs were`} erased before the commit that names ${paths.length === 1 ? "it" : "them"}`
    );
    this.name = "StagedBlobErasedError";
  }
}

// ---------------------------------------------------------------------------
// Piece 2: the eraser.
// ---------------------------------------------------------------------------

export interface DrainBlobErasuresOptions {
  /** The interactive pool handle, never an open transaction. */
  db: NodePgDatabase;
  /** The sealed store whose objects are erased (`erase` asks, deletes and confirms). */
  blobs: Pick<SealedBlobStore, "erase">;
  tenantId: string;
  /**
   * Addresses settled per transaction. Default 8 (one wave of deletes at the
   * default concurrency, so a batch's hold is one delete and one confirmation
   * deep), never more than 50.
   */
  batchSize?: number;
  /** Object deletes in flight at once. Default 8. */
  concurrency?: number;
  /**
   * How long one batch may hold the tenant blob lock before it stops
   * starting deletes and stops waiting for confirmations (see "How long a
   * commit can wait" in the header). A delete already issued is still waited
   * for. A batch that runs past it ends the drain; what it left is still
   * queued. Default 1.5 s.
   */
  holdBudgetMs?: number;
  /** How long to keep trying for the tenant blob lock before leaving the queue. Default 10 s. */
  lockWaitMs?: number;
  /**
   * Settle only addresses queued by THESE erasures: an address is touched
   * only when at least one of them queued it AND no erasure outside the list
   * did. The erasure engine passes the erasures whose journal entry is
   * written (`./erasure-journal.ts`), so no object is ever deleted on behalf
   * of an erasure a restore could not replay; an address another, not yet
   * journaled erasure also queued waits for a later drain. Omitted: every
   * queued address of the tenant (every erasure). Empty: nothing.
   * (#1709: a STOPPED erasure's row is not such a row "outside the list".
   * Nothing is deleted at an address it queued, so its journal is not needed;
   * the listed erasures' rows for that address are settled as kept.)
   */
  erasureIds?: readonly string[];
  /**
   * Issue #1709: asked before every batch but the first; true ends the drain
   * there, with the rest still queued (`remaining`), exactly as a batch past
   * its budget does. A deletion job passes its lease's clock, so it can
   * return, renew the lease and call again (an account's queue can be hours
   * of small batches). Never asked inside a batch: a batch that began is
   * finished.
   */
  stopAt?: () => boolean;
  /**
   * Issue #1709: the sources of deletion request this host runs
   * (`../deletion/policy.ts`, `runnableDeletionSources`), for the gate that
   * says which erasures are stopped (`./erasure-request-gate.ts`). Absent: an
   * operator's requests alone.
   */
  runnableDeletionSources?: readonly string[];
  /** Test seams. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface DrainBlobErasuresResult {
  /** Addresses whose object was deleted and confirmed gone. */
  erased: number;
  /**
   * Addresses left standing and settled as kept for the erasures this call
   * drained: a version row of the tenant still names them, or (#1709) an
   * erasure that may not advance now has them queued too.
   */
  kept: number;
  /**
   * Addresses whose delete was issued but whose object still answered, or
   * whose confirmation did not come within the batch's budget: left queued.
   * A later call asks for each of them first and settles the ones whose
   * delete has landed.
   */
  stuck: number;
  /** Distinct addresses still queued for the tenant when the drain returned. */
  remaining: number;
  /**
   * True when the drain gave up trying for the tenant blob lock (a commit held
   * it throughout), or for the account's deletion request rows (#1709: a job
   * step or an operator's act held one throughout).
   */
  lockBusy: boolean;
}

const MAX_BATCH = 50;
const DEFAULT_BATCH = 8;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_LOCK_WAIT_MS = 10_000;
/** Well under `DEFAULT_BLOB_LOCK_WAIT_MS`, which is well under the pool's 5 s statement timeout. */
export const DEFAULT_HOLD_BUDGET_MS = 1_500;
/** A delete that used the whole budget still gets this long to be confirmed, or no slow store ever drains. */
const MIN_CONFIRM_MS = 250;
const RETRY_MIN_MS = BLOB_LOCK_RETRY_MIN_MS;
const RETRY_MAX_MS = BLOB_LOCK_RETRY_MAX_MS;

/**
 * Run `fn` over `items`, `limit` at a time, and resolve only when EVERY call
 * that was started has settled — also when one threw. The first error is
 * rethrown after that; once one call has failed no further call is started.
 * No call is started once `mayStart` answers false either: the items are
 * taken in order, so the ones never started are a suffix, and their slot in
 * the answer is `undefined`.
 */
async function settleLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
  mayStart: () => boolean = () => true
): Promise<Array<R | undefined>> {
  const out: Array<R | undefined> = new Array<R | undefined>(items.length).fill(undefined);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      if (failed || !mayStart()) return;
      const i = next++;
      if (i >= items.length) return;
      try {
        out[i] = await fn(items[i]!);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        return;
      }
    }
  });
  await Promise.all(workers); // no worker rejects: each one catches its own call
  if (failed) throw firstError;
  return out;
}

type BatchOutcome =
  | { kind: "busy" }
  | { kind: "empty" }
  | { kind: "done"; erased: number; kept: number; stuck: number; last: string; full: boolean; spent: boolean };

/**
 * Settle the tenant's blob-erasure queue (`erasure_blob`): for every queued
 * address, keep the object when a version row of the tenant still names it,
 * otherwise delete it and confirm it is gone. Each batch is one transaction
 * under the tenant blob lock, taken exclusive with a TRY (see the header);
 * when the lock stays busy for `lockWaitMs` the drain stops and leaves the
 * queue for the next caller (the erasure sweeper).
 *
 * A settled address loses, in the same transaction, the row of every erasure
 * that had queued it when the batch read the queue (but a stopped erasure's:
 * see below), and is counted on each of those erasures (`blobs_erased` /
 * `blobs_kept`), so no content hash outlives the erasure it belonged to. One
 * pass over the queue: an address queued while the drain ran is left for the
 * next call, and shows in `remaining`. An address whose
 * object still answers after the delete stays queued (`stuck`), and with it
 * the commit guard's `queued` signal.
 *
 * A batch holds the lock for at most `holdBudgetMs` plus the deletes it had
 * already issued (the header's "How long a commit can wait"). A batch that
 * runs past the budget ends the drain early: the object store is slow, the
 * addresses it did not settle are still queued (`remaining`), and the next
 * caller (the sweeper) carries on.
 *
 * A HOLD OR A CANCEL STOPS IT (issue #1709, `./erasure-request-gate.ts`).
 * Every batch begins by taking the account's open deletion requests FOR
 * SHARE, without waiting, and then reads which workspace or account erasures
 * may not advance (their request is on hold, cancelled, or not running): the
 * STOPPED erasures. An address any of those queued is NEVER DELETED by this
 * batch, whichever erasure the caller is draining for, and the stopped
 * erasure's own queue row is never dequeued or counted: the address stays
 * queued under it and shows in `remaining`. Because the request rows are held
 * to the end of the batch, a hold that has been answered is never followed by
 * another delete for that request. When one of those rows is busy (a job step
 * or an operator's act holds it) the batch gives up the try like a busy blob
 * lock. No caller can switch this off: there is no option for it.
 *
 * A STOPPED ERASURE HOLDS UP NOBODY ELSE. An erasure that may advance and
 * shares such an address (a customer's document purge of the same bytes,
 * another workspace's deletion) has ITS row for it dequeued and counted as
 * kept, like an address a version row still names: the bytes are standing for
 * a reason that is not that erasure's to end, so it has nothing left to do
 * about them and can complete. The stopped erasure still has the address
 * queued and deletes it itself when it goes on (unless a version row names it
 * by then). Before this, the other erasure waited for as long as the stop
 * lasted, which for a cancelled request was for ever. A stopped erasure's row
 * does not count as "an erasure outside the list" for `erasureIds` either: it
 * is not waited for, because nothing is deleted on its behalf.
 *
 * Idempotent, and safe to run from any number of instances at once: the lock
 * admits one eraser per tenant at a time, and the others find the lock busy.
 * A failure (the object store, the database) rejects after every delete this
 * call issued has settled; the rows it did not settle are still queued.
 *
 * Never call this while holding a workspace's advisory lock or the tenant
 * blob lock on another connection: it would wait on itself.
 */
export async function drainBlobErasures(opts: DrainBlobErasuresOptions): Promise<DrainBlobErasuresResult> {
  const { db, blobs, tenantId } = opts;
  const batchSize = Math.max(1, Math.min(MAX_BATCH, Math.floor(opts.batchSize ?? DEFAULT_BATCH) || 1));
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY) || 1);
  const lockWaitMs = Math.max(0, opts.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS);
  const holdBudgetMs = Math.max(0, opts.holdBudgetMs ?? DEFAULT_HOLD_BUDGET_MS);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = opts.random ?? Math.random;
  const now = opts.now ?? (() => Date.now());

  const queuedCount = async (): Promise<number> => {
    const res = await db.execute<{ n: string | number }>(sql`
      SELECT count(DISTINCT sha256) AS n FROM erasure_blob WHERE tenant_id = ${tenantId}`);
    return Number(res.rows[0]?.n ?? 0);
  };

  const result: DrainBlobErasuresResult = { erased: 0, kept: 0, stuck: 0, remaining: 0, lockBusy: false };
  // Nothing queued: take no lock at all (the sweeper asks often).
  const queuedAtStart = await queuedCount();
  if (queuedAtStart === 0) return result;
  const only = opts.erasureIds === undefined ? null : [...new Set(opts.erasureIds)];
  if (only !== null && only.length === 0) {
    result.remaining = queuedAtStart;
    return result;
  }
  // Which addresses this call may settle (`erasureIds`, above), given the
  // erasures the batch found stopped. A stopped erasure's row is never one
  // this call settles, and never one it waits for.
  const eligible = (stopped: readonly string[]): SQL =>
    only === null
      ? sql``
      : sql`
                                 AND q.erasure_id = ANY(${sql.param(only)}::text[])
                                 AND NOT EXISTS (SELECT 1 FROM erasure_blob o
                                                  WHERE o.tenant_id = ${tenantId} AND o.sha256 = q.sha256
                                                    AND o.erasure_id <> ALL(${sql.param(only)}::text[])
                                                    AND o.erasure_id <> ALL(${sql.param([...stopped])}::text[]))`;

  // Addresses are walked in order and never revisited in one call, so an
  // address that is stuck cannot spin the loop.
  let after = "";
  let busySince: number | null = null;
  let batches = 0;
  for (;;) {
    if (batches > 0 && opts.stopAt?.() === true) break;
    let requestsLocked = false;
    let outcome: BatchOutcome;
    try {
      outcome = await db.transaction(
        async (tx): Promise<BatchOutcome> => {
          // #1709, before anything else and before the blob lock (so a busy
          // request row never costs a commit of the account a wait): the
          // account's open deletion requests, held to the end of this batch,
          // and then the erasures a hold or a cancel has stopped.
          await lockOpenRequests(tx, tenantId);
          requestsLocked = true;
          const stopped = await stoppedErasures(tx, tenantId, opts.runnableDeletionSources);
          const stoppedIds = sql.param(stopped);

          const lock = await tx.execute<{ ok: boolean }>(sql`
            SELECT pg_try_advisory_xact_lock(${blobLockKey(tenantId)}) AS ok`);
          if (lock.rows[0]?.ok !== true) return { kind: "busy" };
          // The lock is held from here to the end of this transaction: the
          // budget every commit of the tenant is waiting out.
          const holdUntil = now() + holdBudgetMs;

          // Its own statement, AFTER the lock: every version row a commit that
          // held the shared lock inserted is committed and visible here. One row
          // per (address, erasure): the decision below is about exactly these
          // queue rows, and only these are dequeued (see the DELETE).
          //
          // "Named" means ANY `document_version` row of the tenant, in any
          // workspace, whatever became of its document: live, deleted, or
          // sealed by a copyright takedown (`document.takedown_id`, #1713 D5).
          // The check must never join `document` or filter on its state: a
          // sealed or deleted life still owns its bytes, and this is the only
          // thing standing between them and the delete below.
          //
          // The batch's addresses are the ones with at least one row this call
          // may settle: a row of an erasure that is NOT stopped (and, with
          // `erasureIds`, is listed). Every row of those addresses is read,
          // the stopped erasures' too (`withheld`): an address with one is
          // never deleted, and that row is never dequeued.
          const queue = await tx.execute<{ sha256: string; erasure_id: string; referenced: boolean; withheld: boolean }>(sql`
            SELECT b.sha256, b.erasure_id,
                   EXISTS (SELECT 1 FROM document_version v
                            WHERE v.tenant_id = ${tenantId} AND v.blob_sha256 = b.sha256) AS referenced,
                   b.erasure_id = ANY(${stoppedIds}::text[]) AS withheld
              FROM erasure_blob b
             WHERE b.tenant_id = ${tenantId}
               AND b.sha256 IN (SELECT DISTINCT q.sha256 FROM erasure_blob q
                                 WHERE q.tenant_id = ${tenantId} AND q.sha256 > ${after}
                                   AND q.erasure_id <> ALL(${stoppedIds}::text[])${eligible(stopped)}
                                 ORDER BY q.sha256 LIMIT ${batchSize})
             ORDER BY b.sha256, b.erasure_id`);
          if (queue.rows.length === 0) return { kind: "empty" };

          const addresses = [...new Set(queue.rows.map((r) => r.sha256))];
          const referenced = new Set(queue.rows.filter((r) => r.referenced === true).map((r) => r.sha256));
          // #1709: an address a stopped erasure has queued. Its object is not
          // this batch's to delete, whether or not a version row names it.
          const withheld = new Set(queue.rows.filter((r) => r.withheld === true).map((r) => r.sha256));
          const kept = addresses.filter((a) => referenced.has(a) || withheld.has(a));
          const unreferenced = addresses.filter((a) => !referenced.has(a) && !withheld.has(a));
          // Every delete issued here has settled before this transaction ends
          // and the lock is released (`settleLimit`), whatever one of them did.
          // Past the budget no further delete is ISSUED, and a confirmation is
          // waited for no longer than what is left of it (at least
          // `MIN_CONFIRM_MS`): an unconfirmed address is `stuck`, still queued.
          // (The first delete of a batch is always issued, so a batch that got
          // the lock late still makes progress.)
          //
          // Each address is first ASKED FOR (`probeWithinMs`): an object that
          // is already gone — the delete an earlier, unconfirmed or failed
          // attempt issued — is settled by that one read, with no delete. That
          // is what lets a store whose DELETE plus confirmation outlast the
          // budget drain at all: one call issues the deletes and cannot confirm
          // them, the next finds them landed, dequeues them and moves on to the
          // addresses behind them. The read is bounded by what is left of the
          // budget and may be given up on (it is a read); unanswered, the
          // address goes on to its delete like one that is there.
          let started = 0;
          let deletes = 0;
          const outcomes = await settleLimit(
            unreferenced,
            concurrency,
            (sha) => {
              started += 1;
              return blobs.erase(tenantId, sha, {
                probeWithinMs: () => Math.max(0, holdUntil - now()),
                mayDelete: () => {
                  if (deletes > 0 && now() >= holdUntil) return false;
                  deletes += 1;
                  return true;
                },
                confirmWithinMs: () => Math.max(MIN_CONFIRM_MS, holdUntil - now()),
              });
            },
            () => started === 0 || now() < holdUntil
          );
          // `issued`: found gone, or sent a delete. Not an address that was
          // never started, nor one found there with the budget spent (`skipped`).
          const issued = unreferenced.filter((_, i) => outcomes[i] !== undefined && outcomes[i]!.skipped !== true);
          const erased = unreferenced.filter((_, i) => outcomes[i]?.gone === true);
          const stuck = issued.length - erased.length;

          // Dequeue EXACTLY the rows this batch read, never "every row of the
          // address": an erasure that queued a kept address while this batch
          // ran (it has just deleted the last row that named it) committed
          // after the reference check above, and its row must stay for the
          // next drain to erase the object. Dequeuing it here would leave the
          // object standing with nothing queued.
          //
          // And never a stopped erasure's row (#1709): it is that erasure's
          // claim on the bytes, and what keeps the address queued for it.
          const settled = new Set([...kept, ...erased]);
          const dequeue = queue.rows.filter((r) => settled.has(r.sha256) && r.withheld !== true);
          if (dequeue.length > 0) {
            await tx.execute(sql`
              WITH gone AS (
                DELETE FROM erasure_blob b
                 USING unnest(${sql.param(dequeue.map((r) => r.sha256))}::text[],
                              ${sql.param(dequeue.map((r) => r.erasure_id))}::text[]) AS d(sha256, erasure_id)
                 WHERE b.tenant_id = ${tenantId} AND b.sha256 = d.sha256 AND b.erasure_id = d.erasure_id
                RETURNING b.erasure_id, b.sha256
              ),
              tally AS (
                SELECT erasure_id,
                       (count(*) FILTER (WHERE sha256 = ANY(${sql.param(erased)}::text[])))::int AS erased,
                       (count(*) FILTER (WHERE sha256 = ANY(${sql.param(kept)}::text[])))::int AS kept
                  FROM gone GROUP BY erasure_id
              )
              UPDATE erasure e
                 SET blobs_erased = e.blobs_erased + t.erased, blobs_kept = e.blobs_kept + t.kept
                FROM tally t
               WHERE e.id = t.erasure_id AND e.tenant_id = ${tenantId}`);
          }
          // For every delete ISSUED, also one that found no object or left the
          // object standing, and for every address found already gone: a commit
          // that decided "exists" before an earlier, failed or unconfirmed
          // attempt deleted it must still see the epoch move once that
          // address's row is gone.
          if (issued.length > 0) {
            await tx.execute(sql`
              INSERT INTO blob_erasure_epoch (tenant_id, epoch) VALUES (${tenantId}, 1)
              ON CONFLICT (tenant_id) DO UPDATE SET epoch = blob_erasure_epoch.epoch + 1`);
          }
          return {
            kind: "done",
            erased: erased.length,
            kept: kept.length,
            stuck,
            last: addresses[addresses.length - 1]!,
            full: addresses.length === batchSize,
            spent: now() >= holdUntil,
          };
        },
        { isolationLevel: "read committed" }
      );
    } catch (err) {
      // A deletion request row of the account was held by someone else
      // (`lockOpenRequests` asks NOWAIT): nothing was read or deleted. Any
      // other failure, and this one from any later statement, is the drain's.
      if (requestsLocked || pgCodeOf(err) !== LOCK_NOT_AVAILABLE) throw err;
      outcome = { kind: "busy" };
    }

    if (outcome.kind === "empty") break;
    if (outcome.kind === "busy") {
      busySince ??= now();
      if (now() - busySince >= lockWaitMs) {
        result.lockBusy = true;
        break;
      }
      await sleep(RETRY_MIN_MS + Math.floor(random() * (RETRY_MAX_MS - RETRY_MIN_MS)));
      continue;
    }
    busySince = null;
    batches += 1;
    result.erased += outcome.erased;
    result.kept += outcome.kept;
    result.stuck += outcome.stuck;
    after = outcome.last;
    // A batch that ran past its budget: the store is slow. Hand the lock
    // back and leave the rest queued rather than take it again at once.
    if (!outcome.full || outcome.spent) break;
  }
  result.remaining = await queuedCount();
  return result;
}
