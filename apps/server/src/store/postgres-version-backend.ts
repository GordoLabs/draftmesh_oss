// ---------------------------------------------------------------------------
// PostgresVersionBackend (hosted-only Phase 2 wave C, unit 3;
// specs/version-store-design.md D0–D4, D8, D9, §3.2, §3.4).
//
// The second `VersionBackend`: a workspace's commits, documents and versions
// are the rows migration 0095 added, and every document's bytes are a sealed,
// content-addressed blob behind `SealedBlobStore`. `BackendDocStore` and the
// twenty backend readers call the same methods they called on the git
// adapter and get row answers:
//
//   head          the newest `workspace_commit` of the workspace
//   log           a `seq`-ordered page, newest first; a cursor resumes STRICTLY
//                 older than the cursor commit (git's rule); an unknown cursor
//                 is `InvalidCursorError`, an unknown `ref` an empty page
//   readFile      one as-of row + one blob (D9)
//   snapshot      the as-of query for every live document + N blobs (D9; the
//                 export, map and background-index path, never a hot one)
//   pathOidAt     the document's blob sha as of a commit — the "oid" of the
//                 version store IS the content address, so two refs agree on a
//                 path iff the sha agrees, exactly the contract git gave
//   blobOids / readBlob    the same sha per path, and one blob by sha
//   diff          rows of two as-of trees compared by path (parent/child commits
//                 take the indexed fast path)
//   parentOf, ancestorWithin    `parent_id` and a seq comparison
//   commit        D4: blobs first, then ONE transaction under the workspace's
//                 advisory lock — commit row, new document rows, version rows,
//                 head moves. Issue #1708: a commit that writes a version row
//                 also takes the tenant's blob lock shared and re-checks its
//                 blobs when an erasure may have deleted one (THE BLOB
//                 INTERLOCK, below)
//   stageBlob     #1506 D14: one blob stored ahead of a commit, which then
//                 names it by address (`CommitInput.staged`) — what lets an
//                 import hold one file at a time instead of the whole batch
//   versionsOf    the engine's `DocVersionIndex` seam (D8), answered from rows
//                 for the whole history — the `doc_version_*` tables lose
//                 their last reader when the composition switches
//
// "AS OF" (§3.2, as 0095's header fixes it): every commit carries a gapless
// per-workspace `seq` assigned under the lock, so the tree as of commit C is
//   every `document` with created_seq <= C.seq and (deleted_seq is null or
//   deleted_seq > C.seq), each at its newest `document_version` with
//   commit_seq <= C.seq.
// A `ref` is "main" (the head), a commit id, or a legacy git oid in
// `version_alias` (D11; old oids live on in emailed links and markers).
// Anything else is the typed miss `code: "NotFoundError"`, which is what
// every caller checks for.
//
// THE SEAL (issue #1713, specs/copyright-takedown-disable-design.md D2, D3):
// a document an operator disabled after a copyright complaint has
// `document.takedown_id` set on EVERY life it has had — and on every ENDED
// life that could be its earlier self at one of its names: one that had ended
// there by the time the document first took the name and leads to no live
// document, under every name THAT one had (`sealSet`: a file removed and
// created again at the same name is two documents, and neither may be served
// under any name it had) — and nobody may read
// it. EVERY QUERY IN THIS FILE THAT SELECTS `document` ROWS FOR CONTENT OR
// HISTORY MUST TEST `takedown_id IS NULL` — the as-of queries, the touched
// set, `versionsOf`, the tombstone list and the wall. This file is the only
// layer under every reader, so a query added here without the test is a
// hole at every door (test/server/postgres-version-backend-takedown
// .integration.test.ts sweeps every read method). The exceptions read rows
// to DECIDE, never to serve: `lifeRowsWhere` (the ancestry walk must see
// sealed lives) and the write's own lookups under the workspace lock.
//
// THE PURGE SET (issue #1708, specs/self-serve-purge-design.md D5, D6, §4.4):
// `purgeCandidate` names the lives a customer purge of a deleted file would
// erase. It DOES serve what it reads (ids, names, counts, an address), so it
// obeys the rule above in the one way open to it: the set is walked over the
// unsealed lives alone (`unsealedLives`), a sealed life is never the target
// (`tombstones` never offers one), never a member and never walked through,
// and its version rows are counted nowhere. Its answer is therefore the one
// a workspace without that life gives. Only the question "is this life
// walled?" reads every row, sealed or not, because that is how the wall
// itself (`pathWall`) decides what a reader may still read.
//
// THE BLOB INTERLOCK (issue #1708, specs/self-serve-purge-design.md D17,
// §4.3; the protocol and its proof are `./blob-erasure.ts`'s header). An
// erasure deletes objects, so "blobs first, then rows" is no longer enough on
// its own: EVERY WRITE IN THIS FILE THAT INSERTS A `document_version` ROW
// NAMING A BLOB NO COMMITTED ROW OF THE TENANT IS KNOWN TO NAME must go
// through `guardBlobs` inside its transaction, before the insert. `commit` is
// that write. `reinstateDocument` is the one exception, and only because the
// address it names is the head of a life that is sealed (`takedown_id`) and
// still stored when it runs: a sealed life is never purged, so the eraser's
// reference check always finds that row and keeps the object.
//
// A READ may now find its object gone (a reader that resolved an address
// just before a purge erased it). `SealedBlobError("missing")` for an address
// no row names any more is an erased blob, not corruption, and answers as an
// absent file (`readFile`: null; `snapshot`: the path is omitted; `readBlob`:
// the typed miss). A missing object a row STILL names stays the loud error.
// ---------------------------------------------------------------------------

import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { ulid } from "ulid";
import { fileFolderCollisionReason, pathFoldKey, pathKindsIn } from "@draftmesh/contracts";
import { restoreCommitMessage } from "@draftmesh/engine/docs/decision-commit-messages";
import {
  DocumentMovedError,
  SourceErasedError,
  decodeTombstoneCursor,
  encodeTombstoneCursor,
} from "@draftmesh/engine/version/backend";
import type {
  CommitInput,
  FileContent,
  LogPage,
  PurgeCandidateResult,
  SnapshotOptions,
  StagedBlob,
  StoredEncoding,
  Tombstone,
  TombstonePage,
  TombstoneQuery,
  VersionBackend,
  VersionEntry,
  WorkspaceCommitKind,
} from "@draftmesh/engine/version/backend";
import { blobSha256 } from "@draftmesh/engine/store/envelope";
import { contentBytes, toFileContent } from "@draftmesh/engine/version/file-content";
import { InvalidCursorError } from "@draftmesh/engine/version/backend";
import {
  documentAncestry,
  lifeReadable,
  MAX_HOPS,
  pathWallFrom,
  renameAncestry,
} from "@draftmesh/engine/version/life-readability";
import type { LifeRow, LifeRowSource, PathWall } from "@draftmesh/engine/version/life-readability";
import { purgeCandidateFrom } from "@draftmesh/engine/version/purge-candidate";
import type { LifeVersionStats } from "@draftmesh/engine/version/purge-candidate";
import type {
  DocVersionIndex,
  DocVersionIndexPage,
  DocVersionIndexQuery,
} from "@draftmesh/engine/history/version-index";
import { increment } from "@draftmesh/platform/obs/metrics";
import {
  blobErasureLockShared,
  createBlobErasureGuard,
  DEFAULT_BLOB_LOCK_WAIT_MS,
  DEFAULT_COMMIT_LOCK_WAIT_MS,
  readBlobErasureEpoch,
  readBlobErasureState,
  StagedBlobErasedError,
  AccountErasureOpenError,
  workspaceLockWithin,
} from "./blob-erasure.js";
import type { BlobErasureGuard } from "./blob-erasure.js";
import { SealedBlobError } from "./sealed-blob-store.js";
import type { SealedBlobStore } from "./sealed-blob-store.js";
import { isTenantDeletedKeyError } from "./tenant-keys.js";

/**
 * `VersionNotFoundError` — the typed miss (`code: "NotFoundError"`) every caller checks by `code`.
 * `HeadMovedError` — `CommitInput.expectedHead` disagreed with the tip under the lock (wave D's
 * compare-and-set). Both are defined in `@draftmesh/engine/version/backend` (so the memory store
 * needs no server import) and re-exported here, so class identity holds for every importer.
 */
import { HeadMovedError, VersionNotFoundError } from "@draftmesh/engine/version/backend";
export { HeadMovedError, VersionNotFoundError };

/**
 * Issue #1713 (specs/copyright-takedown-disable-design.md D5): the commit
 * would CREATE a path whose name a standing copyright takedown holds. Thrown
 * under the workspace lock with nothing written but the commit's blobs
 * (unreferenced, like any refusal's). Checked by `code` (`isPathDisabled`);
 * the doc store maps it to the wire's `path_refused`.
 */
export class PathDisabledError extends Error {
  readonly code = "path_disabled";
  constructor(readonly paths: string[]) {
    super(`version store: ${paths.length === 1 ? "a name" : "names"} held by a takedown cannot be created`);
    this.name = "PathDisabledError";
  }
}

/**
 * Issue #1709 (specs/account-deletion-design.md 5.3 R7): the workspace this
 * commit writes to has been deleted. A workspace deletion removes the
 * `workspace` row in the transaction that erases its history, under the lock
 * every commit takes; a commit that was already on its way then finds no row
 * for its first insert to reference. Thrown with nothing committed (the
 * commit's blobs, if it wrote any, are unreferenced, like any refusal's).
 * Checked by `code` (`isWorkspaceGone` in `@draftmesh/engine/version/backend`);
 * the doc store answers `not_found`, which is what the same write gets a
 * moment later from every door.
 *
 * No statement was added to find this out: `commit`'s statement count is
 * pinned (test/server/document-delete-darkness.integration.test.ts), so the
 * refusal is read off the foreign key the insert already checks.
 */
export class WorkspaceGoneError extends Error {
  readonly code = "workspace_gone";
  constructor() {
    super("version store: the workspace no longer exists; nothing was written");
    this.name = "WorkspaceGoneError";
  }
}

/** `workspace_commit.workspace_id` → `workspace.id` (migration 0095): the key a commit to a deleted workspace fails. */
const WORKSPACE_COMMIT_WORKSPACE_FK = "workspace_commit_workspace_id_fkey";
const FOREIGN_KEY_VIOLATION = "23503";

/**
 * `err` as a `WorkspaceGoneError` when it is what a commit to a deleted
 * workspace meets, else `err` itself:
 *   - the foreign key above, refusing the commit row (the driver's error,
 *     under drizzle's wrapper when there is one);
 *   - the key source refusing to mint a key for an account that is being
 *     deleted and has none left (`tenant_deleted`, `./tenant-keys.ts`): such
 *     an account has no workspace at all.
 * Any other foreign-key failure is a fault and stays one.
 */
function asWorkspaceGone(err: unknown): unknown {
  if (isTenantDeletedKeyError(err)) return new WorkspaceGoneError();
  let cursor: unknown = err;
  for (let depth = 0; depth < 5 && typeof cursor === "object" && cursor !== null; depth++) {
    const e = cursor as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (e.code === FOREIGN_KEY_VIOLATION) {
      return e.constraint === WORKSPACE_COMMIT_WORKSPACE_FK ? new WorkspaceGoneError() : err;
    }
    cursor = e.cause;
  }
  return err;
}

/** Anything a statement can run on inside the commit transaction. */
export type VersionStoreTx = Pick<NodePgDatabase, "execute">;

/**
 * Derived indexes ride INSIDE the commit transaction (spec D5's
 * `marker_index` is the one today): every writer that reaches this backend —
 * the doc store, the guest service, the import door — indexes through the
 * same hook, and a row the hook writes is exactly as durable as the commit
 * it describes. The hook sees bytes and ids, decides what to index, and
 * throws to refuse the commit; the backend knows nothing about what it keeps.
 */
export interface VersionStoreCommitHook {
  /**
   * Issue #1506: does `documentWritten` use `content`/`bytes` for a document
   * at `path`? A STAGED write (`CommitInput.staged`) holds no bytes, so the
   * backend reads the blob back — inside the transaction, a small window at
   * a time — only when this answers true; when it answers false the hook is handed an
   * empty `content` and `bytes` for that path and must not read them.
   * Omitted: every path wants them (always read back). A write through
   * `files` always passes the real bytes, whatever this answers.
   */
  wantsContent?(path: string): boolean;
  /** One per document whose bytes this commit wrote (unchanged bytes are not "written"). */
  documentWritten(
    tx: VersionStoreTx,
    input: {
      documentId: string;
      path: string;
      content: FileContent;
      bytes: Buffer;
      encoding: StoredEncoding;
      commitId: string;
    }
  ): Promise<void>;
  /** One per document this commit tombstoned. */
  documentDeleted(tx: VersionStoreTx, input: { documentId: string; path: string; commitId: string }): Promise<void>;
}

export interface PostgresVersionBackendOptions {
  /** The interactive pool handle (`DbClient.db`), never an open transaction. */
  db: NodePgDatabase;
  tenantId: string;
  workspaceId: string;
  blobs: SealedBlobStore;
  /**
   * Issue #1708: this process's memory of each tenant's blob-erasure epoch
   * (`./blob-erasure.ts`). The composition builds ONE and hands it to every
   * backend. Omitted, the backend keeps its own: still sound, it only makes
   * this backend's first commit read the tenant's epoch itself (one unlocked
   * statement) where a shared guard would already know it. The guard is
   * never optional in effect: there is no commit path without one.
   */
  blobErasureGuard?: BlobErasureGuard;
  /**
   * Issue #1708: how long a commit waits for the tenant blob lock while an
   * eraser holds it, before it is refused `BlobLockBusyError`. Default
   * `DEFAULT_BLOB_LOCK_WAIT_MS` (`./blob-erasure.ts`); a test shortens it.
   */
  blobLockWaitMs?: number;
  /**
   * Issue #1708: how long a commit may wait for locks altogether (its
   * workspace's write lock, then the tenant blob lock) before it is refused
   * `WorkspaceLockBusyError` or `BlobLockBusyError`. Default
   * `DEFAULT_COMMIT_LOCK_WAIT_MS` (`./blob-erasure.ts`), under the pool's
   * statement timeout; a test shortens it.
   */
  commitLockWaitMs?: number;
  /** Derived-index maintenance inside every commit's transaction. */
  commitHook?: VersionStoreCommitHook;
  /** Test seam for `created_at` when a commit carries no `timestampMs`. */
  now?: () => number;
  /** Blobs read concurrently by `snapshot`. Default 8. */
  readConcurrency?: number;
}

export interface PostgresVersionBackend extends VersionBackend, DocVersionIndex {
  readonly tenantId: string;
  readonly workspaceId: string;
  /**
   * The derived-index hook this backend was built with (null: none). Exposed
   * so a reader of that index (the doc store's `markerIndex`) can refuse to be
   * wired over a backend that does not maintain it.
   */
  readonly commitHook: VersionStoreCommitHook | null;
  /**
   * The commit id a version token names in THIS workspace: the token itself
   * when it is one of the workspace's commit ids, the aliased commit when it
   * is a legacy git oid in `version_alias` (D11), null otherwise — including
   * "main"/"HEAD" and another workspace's commit id. For the sites that look
   * a client-held version id up in a list of commit ids (the ordinals), so a
   * legacy oid finds the commit it was replayed as.
   */
  resolveVersionToken(token: string): Promise<string | null>;
  /** Issue #1648: always installed here (see `VersionBackend.tombstones`). */
  tombstones(query: TombstoneQuery): Promise<TombstonePage>;
  /** Issue #1648: always installed here (see `VersionBackend.unreadableVersions`). */
  unreadableVersions(path: string, versionIds: readonly string[]): Promise<Set<string>>;
  /** Issue #1648: always installed here (see `VersionBackend.unreadablePathsAt`). */
  unreadablePathsAt(versionId: string): Promise<Set<string>>;
  /** Issue #1648: always installed here (see `VersionBackend.pathWall`). */
  pathWall(path: string, tokens: readonly string[]): Promise<PathWall>;
  /** Issue #1648: always installed here (see `VersionBackend.renamedFrom`). */
  renamedFrom(path: string): Promise<Array<{ path: string; endedAt: string }>>;
  /** Issue #1713: always installed here (see `VersionBackend.disabledPaths`). */
  disabledPaths(paths: readonly string[]): Promise<Set<string>>;
  /**
   * Issue #1708: always installed here (see `VersionBackend.purgeCandidate`).
   * Rows only; changes nothing; a sealed life (#1713) is never in the answer.
   *
   * `tx`: read on the caller's open transaction instead — the erasure
   * engine's, which holds the workspace's advisory lock, so the set it reads
   * is the set it erases and no second pool connection is taken under the
   * lock. Without it the reads run in one read-only snapshot of their own
   * (REPEATABLE READ), so a preview racing a commit still answers from one
   * moment of the workspace.
   */
  purgeCandidate(path: string, deleteVersionId: string, tx?: VersionStoreTx): Promise<PurgeCandidateResult>;
  /**
   * Issue #1713 (specs/copyright-takedown-disable-design.md D2, D4, 5.2):
   * disable the document that lives at `path`, for everyone, at every version
   * and under every name it has had. ONLY the takedown service calls this.
   *
   * Runs entirely on the CALLER'S open transaction `tx` — so the notice row,
   * the audit row and the purge of derived state land or roll back with it —
   * and takes the workspace's advisory lock first, as `commit` does. In order:
   * one commit of kind `takedown` tombstones the live row (the tip moves, so
   * every head-keyed cache misses); the marker index drops its rows
   * (`commitHook.documentDeleted`); the document's ancestry is walked
   * (`documentAncestry`) and the `document_takedown` row is written; then the
   * row, every ancestor, and every ended life that could be the document's
   * earlier self at one of those names (it had ended there by the time the
   * document first took the name, and leads to no live document: a file
   * removed and created again), with ITS ancestry, is stamped `takedown_id`,
   * which every as-of query of this file tests. No blob is read or written.
   *
   * `takedownId` is the new `document_takedown` row's id; `noticeId` must
   * already exist (in `tx` or committed) and `disabledBy` is a principal row.
   * Null when no file lives at `path` — including a path already disabled.
   * `sealedPaths` is the distinct paths of the stamped rows, `path` first;
   * `ancestryTruncated` says a walk stopped early — the document's own or
   * that of a life sealed by name — or ended at a row that looks moved from
   * another name without a rename, and an earlier name may not be sealed (the
   * operator is told). The backend's own-commit memo is
   * not touched: `tx` has not committed when this returns.
   */
  disableDocument(
    tx: VersionStoreTx,
    input: {
      takedownId: string;
      noticeId: string;
      path: string;
      disabledBy: string;
      at: Date;
      author: { name: string; email: string };
      message: string;
    }
  ): Promise<{
    versionId: string;
    documentId: string;
    lastVersionId: string;
    contentId: string;
    bytes: number;
    encoding: StoredEncoding;
    sealedPaths: string[];
    ancestryTruncated: boolean;
  } | null>;
  /**
   * Issue #1713 (spec D11, 5.2): lift the standing takedown `takedownId` —
   * one commit of kind `rollback` re-creates the path over the SAME blob, by
   * address (nothing is written to the blob store), the stamps are cleared,
   * and the takedown row is marked `lifted`, which releases the hold. On the
   * caller's transaction and under the workspace lock, like `disableDocument`.
   *
   * Refused, with nothing changed, only when the takedown is not standing in
   * this workspace (`not_active`) or the name cannot be taken back
   * (`name_conflict`, with the sentence a create there would get): a case or
   * accent twin, or a file/folder collision, holds its place now. It is not
   * subject to any ceiling or entitlement: it does not go through `commit`.
   */
  reinstateDocument(
    tx: VersionStoreTx,
    input: {
      takedownId: string;
      liftedBy: string;
      liftReason: "counter_notice" | "withdrawn" | "operator_error";
      at: Date;
      author: { name: string; email: string };
    }
  ): Promise<
    | { ok: true; versionId: string; path: string }
    | { ok: false; reason: "not_active" | "name_conflict"; detail?: string }
  >;
}

const MAIN = "main";
/** git's spelling of the tip; a few comments name it, no caller passes it, and it costs nothing to honour. */
const HEAD_ALIAS = "HEAD";
/** The only two shapes a version token can take: a commit ULID, or a legacy git oid (D11). */
const COMMIT_TOKEN = /^(?:[0-9A-Za-z]{26}|[0-9a-f]{40})$/;
/**
 * `pg_advisory_xact_lock` namespace for workspace writes (any constant; a
 * collision only serialises two workspaces). Exported for the one other
 * taker of the same lock: the marker index's `rebuildWorkspace`, which must
 * hold off this workspace's commits while it rewrites the rows.
 */
export const WORKSPACE_LOCK_SEED = 1407;
const DEFAULT_READ_CONCURRENCY = 8;

type CommitRow = {
  id: string;
  seq: number;
  parent_id: string | null;
  actor_display: string;
  actor_email: string;
  committer_display: string | null;
  committer_email: string | null;
  kind: WorkspaceCommitKind;
  message: string | null;
  created_at: Date | string;
};

type AsOfRow = {
  path: string;
  blob_sha256: string;
  encoding: StoredEncoding;
};

interface ResolvedRef {
  id: string;
  seq: number;
}

/**
 * A minimal path check: the doc store validates paths before they reach the
 * backend, and rows need no tree, so the backend refuses only what no path
 * may ever be — empty, absolute, or escaping.
 */
function requirePath(path: string): void {
  if (path === "" || path.startsWith("/") || path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`version store: invalid path "${path}"`);
  }
}

function encodingOf(content: FileContent, bytes: Buffer): StoredEncoding {
  if (typeof content === "string") return "text";
  return typeof toFileContent(bytes) === "string" ? "text" : "binary";
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toEntry(row: CommitRow): VersionEntry {
  return {
    id: row.id,
    message: row.message,
    createdAt: toIso(row.created_at),
    authorName: row.actor_display,
    authorEmail: row.actor_email,
    // git's default: committer = author unless the write said otherwise.
    committerName: row.committer_display ?? row.actor_display,
    committerEmail: row.committer_email ?? row.actor_email,
    kind: row.kind,
  };
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Issue #1558: how many of a backend's own commits it remembers (id → seq, parent). */
const OWN_COMMIT_MEMO_LIMIT = 64;

export function createPostgresVersionBackend(opts: PostgresVersionBackendOptions): PostgresVersionBackend {
  const { db, tenantId, workspaceId, blobs } = opts;
  const blobErasureGuard = opts.blobErasureGuard ?? createBlobErasureGuard();
  const now = opts.now ?? (() => Date.now());
  // At least one: a window of 0 would make the commit's read-back prefetch
  // empty and leave every staged document without its content.
  const readConcurrency = Math.max(1, Math.floor(opts.readConcurrency ?? DEFAULT_READ_CONCURRENCY) || 1);

  type Exec = Pick<NodePgDatabase, "execute">;

  // -------------------------------------------------------------------------
  // Issue #1558: the commits THIS backend just wrote, by exact id.
  //
  // A save's own follow-ups — the tip write-through (`parentOf`, `diff`) and
  // the decision-audit tap (`parentOf`, two `readFile`s) — re-resolve the
  // commit id the save already holds, and its parent's: one pool checkout
  // each. A commit row never changes once written (append-only: id, seq and
  // parent are fixed), so the resolution is remembered — seeded only after
  // the commit transaction has COMMITTED (a refused or rolled-back commit is
  // never remembered), by exact id only (never the head, `main`/`HEAD` or a
  // legacy `version_alias` token, which move or are not this backend's own),
  // and bounded, because the backend lives as long as the process.
  //
  // Operator note: deleting a workspace's version-store rows by hand must be
  // followed by a host restart, or a remembered id could answer a stale seq.
  // -------------------------------------------------------------------------
  type OwnCommit = { seq: number; parentId: string | null | undefined };
  const ownCommits = new Map<string, OwnCommit>();

  function rememberCommit(id: string, seq: number, parentId: string | null | undefined): void {
    const known = ownCommits.get(id);
    ownCommits.delete(id);
    // A parent learned earlier is kept when a later sighting does not know it.
    ownCommits.set(id, { seq, parentId: parentId !== undefined ? parentId : known?.parentId });
    while (ownCommits.size > OWN_COMMIT_MEMO_LIMIT) {
      const oldest = ownCommits.keys().next().value;
      if (oldest === undefined) break;
      ownCommits.delete(oldest);
    }
  }

  function ownCommit(id: string): OwnCommit | undefined {
    const hit = ownCommits.get(id);
    if (hit !== undefined) {
      ownCommits.delete(id);
      ownCommits.set(id, hit);
    }
    return hit;
  }

  // -------------------------------------------------------------------------
  // Ref resolution
  // -------------------------------------------------------------------------

  async function headRow(exec: Exec): Promise<ResolvedRef | null> {
    const res = await exec.execute<{ id: string; seq: string | number }>(sql`
      SELECT id, seq FROM workspace_commit
       WHERE tenant_id = ${tenantId} AND workspace_id = ${workspaceId}
       ORDER BY seq DESC LIMIT 1`);
    const row = res.rows[0];
    return row === undefined ? null : { id: row.id, seq: Number(row.seq) };
  }

  /** A commit of THIS workspace by id, or by a legacy git oid through `version_alias` (D11). */
  async function commitByToken(exec: Exec, token: string): Promise<ResolvedRef | null> {
    // A token that cannot name a commit never reaches Postgres: a NUL byte
    // would be a 22021 (a 500 to the caller) where git answers not_found.
    if (!COMMIT_TOKEN.test(token)) return null;
    const own = ownCommit(token);
    if (own !== undefined) return { id: token, seq: own.seq };
    const res = await exec.execute<{ id: string; seq: string | number }>(sql`
      SELECT c.id, c.seq FROM workspace_commit c
       WHERE c.tenant_id = ${tenantId} AND c.workspace_id = ${workspaceId} AND c.id = ${token}
      UNION ALL
      SELECT c.id, c.seq FROM version_alias a
        JOIN workspace_commit c ON c.id = a.commit_id
       WHERE a.tenant_id = ${tenantId} AND a.workspace_id = ${workspaceId} AND a.legacy_oid = ${token}
      LIMIT 1`);
    const row = res.rows[0];
    return row === undefined ? null : { id: row.id, seq: Number(row.seq) };
  }

  /** `undefined`/"main" → the head (null when empty); anything else → that commit or null. */
  async function resolveOrNull(exec: Exec, ref: string | undefined): Promise<ResolvedRef | null> {
    if (ref === undefined || ref === MAIN || ref === HEAD_ALIAS) return headRow(exec);
    return commitByToken(exec, ref);
  }

  /** `resolveOrNull`, throwing the typed miss when the ref names nothing. */
  async function resolve(exec: Exec, ref: string): Promise<ResolvedRef> {
    const found = await resolveOrNull(exec, ref);
    if (found === null) throw new VersionNotFoundError(ref);
    return found;
  }

  // -------------------------------------------------------------------------
  // The as-of query (§3.2)
  // -------------------------------------------------------------------------

  async function asOfTree(exec: Exec, seq: number): Promise<AsOfRow[]> {
    const res = await exec.execute<AsOfRow>(sql`
      SELECT d.path, v.blob_sha256, v.encoding
        FROM document d
        JOIN LATERAL (
          SELECT blob_sha256, encoding FROM document_version
           WHERE document_id = d.id AND commit_seq <= ${seq}
           ORDER BY commit_seq DESC LIMIT 1
        ) v ON true
       WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId}
         AND d.created_seq <= ${seq}
         AND (d.deleted_seq IS NULL OR d.deleted_seq > ${seq})
         AND d.takedown_id IS NULL
       ORDER BY d.path`);
    return res.rows;
  }

  async function asOfPath(exec: Exec, seq: number, path: string): Promise<AsOfRow | null> {
    const res = await exec.execute<AsOfRow>(sql`
      SELECT d.path, v.blob_sha256, v.encoding
        FROM document d
        JOIN LATERAL (
          SELECT blob_sha256, encoding FROM document_version
           WHERE document_id = d.id AND commit_seq <= ${seq}
           ORDER BY commit_seq DESC LIMIT 1
        ) v ON true
       WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId} AND d.path = ${path}
         AND d.created_seq <= ${seq}
         AND (d.deleted_seq IS NULL OR d.deleted_seq > ${seq})
         AND d.takedown_id IS NULL
       LIMIT 1`);
    return res.rows[0] ?? null;
  }

  async function readSealed(sha256: string, readOpts?: { cache?: boolean }): Promise<FileContent> {
    return toFileContent(await blobs.read(tenantId, sha256, readOpts));
  }

  /**
   * The object is gone (`missing`), as opposed to damaged or a key failure.
   * By name and code as well as by class, so a sealed store loaded through
   * another module path is recognised too (a miss read as a fault is a 500).
   */
  const isMissingBlob = (err: unknown): boolean =>
    (err instanceof SealedBlobError || (err as { name?: unknown } | null)?.name === "SealedBlobError") &&
    (err as { code?: unknown }).code === "missing";

  /**
   * Issue #1708 (§4.3, "readers caught mid-read"): the document at `path` as
   * of `seq`, whose row a moment ago was `row` — read again when its object
   * turned out to be missing. No row now: the document was erased between
   * the two reads, and the answer is `null` (absent). A row that still names
   * the missing address rethrows `err`: a row without bytes is corruption
   * and must stay loud. (A row naming another address cannot happen — an
   * as-of answer only ever changes by losing its row — but it is read, once,
   * rather than guessed at.)
   */
  async function readAsOfAfterMiss(seq: number, path: string, row: AsOfRow, err: unknown): Promise<FileContent | null> {
    const again = await asOfPath(db, seq, path);
    if (again === null) return null;
    if (again.blob_sha256 === row.blob_sha256) throw err;
    return readSealed(again.blob_sha256);
  }

  /**
   * Does any version row of the TENANT name `sha256`? Any workspace (blobs
   * are shared within a tenant) and any life, sealed ones included: this
   * DECIDES whether a missing object is corruption, it serves nothing, so it
   * is one of the header's exceptions to the `takedown_id` rule.
   */
  async function addressNamed(sha256: string): Promise<boolean> {
    const res = await db.execute<{ named: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM document_version
                      WHERE tenant_id = ${tenantId} AND blob_sha256 = ${sha256}) AS named`);
    return res.rows[0]?.named === true;
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async function head(ref?: string): Promise<string | null> {
    return (await resolveOrNull(db, ref))?.id ?? null;
  }

  async function log(logOpts?: { limit?: number; cursor?: string | null; ref?: string }): Promise<LogPage> {
    const limit = logOpts?.limit;
    const cursor = logOpts?.cursor ?? null;
    let fromSeq: number;
    if (cursor !== null) {
      const at = await commitByToken(db, cursor);
      if (at === null) throw new InvalidCursorError(cursor);
      fromSeq = at.seq - 1;
      if (fromSeq < 1) return { entries: [], nextCursor: null };
    } else {
      const start = await resolveOrNull(db, logOpts?.ref);
      if (start === null) return { entries: [], nextCursor: null };
      fromSeq = start.seq;
    }
    const fetch = limit === undefined ? null : limit + 1;
    const res = await db.execute<CommitRow>(sql`
      SELECT id, seq, parent_id, actor_display, actor_email, committer_display, committer_email, kind, message, created_at
        FROM workspace_commit
       WHERE tenant_id = ${tenantId} AND workspace_id = ${workspaceId} AND seq <= ${fromSeq}
       ORDER BY seq DESC
       ${fetch === null ? sql`` : sql`LIMIT ${fetch}`}`);
    let rows = res.rows;
    let nextCursor: string | null = null;
    if (limit !== undefined && rows.length > limit) {
      rows = rows.slice(0, limit);
      nextCursor = rows[rows.length - 1]?.id ?? null; // limit 0: an empty page, no cursor (git's answer)
    }
    return { entries: rows.map(toEntry), nextCursor };
  }

  async function resolveVersionToken(token: string): Promise<string | null> {
    return (await commitByToken(db, token))?.id ?? null;
  }

  async function ancestorWithin(tip: string, candidate: string, limit: number): Promise<boolean> {
    const [t, c] = await Promise.all([resolveOrNull(db, tip), resolveOrNull(db, candidate)]);
    if (t === null || c === null) return false;
    return c.seq <= t.seq && t.seq - c.seq < limit;
  }

  /** The paths commit `seq` touched: a version row, or a tombstone, at that seq. */
  async function touchedAt(exec: Exec, seq: number): Promise<string[]> {
    const res = await exec.execute<{ path: string }>(sql`
      SELECT d.path FROM document_version v JOIN document d ON d.id = v.document_id
       WHERE v.tenant_id = ${tenantId} AND v.workspace_id = ${workspaceId} AND v.commit_seq = ${seq}
         AND d.takedown_id IS NULL
      UNION
      SELECT d.path FROM document d
       WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId} AND d.deleted_seq = ${seq}
         AND d.takedown_id IS NULL`);
    return res.rows.map((r) => r.path);
  }

  /** `asOfTree` restricted to `paths` (the parent/child fast path of `diff`). */
  async function asOfPaths(exec: Exec, seq: number, paths: readonly string[]): Promise<AsOfRow[]> {
    if (paths.length === 0) return [];
    const res = await exec.execute<AsOfRow>(sql`
      SELECT d.path, v.blob_sha256, v.encoding
        FROM document d
        JOIN LATERAL (
          SELECT blob_sha256, encoding FROM document_version
           WHERE document_id = d.id AND commit_seq <= ${seq}
           ORDER BY commit_seq DESC LIMIT 1
        ) v ON true
       WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId}
         AND d.path = ANY(${sql.param(paths)}::text[])
         AND d.created_seq <= ${seq}
         AND (d.deleted_seq IS NULL OR d.deleted_seq > ${seq})
         AND d.takedown_id IS NULL`);
    return res.rows;
  }

  async function diff(
    refA: string,
    refB: string
  ): Promise<{ path: string; status: "added" | "modified" | "deleted" }[]> {
    const [a, b] = await Promise.all([resolve(db, refA), resolve(db, refB)]);
    if (a.id === b.id) return [];
    // Parent/child (the write-through and every history label): only the
    // paths the child touched can differ, so compare those alone — two small
    // indexed reads instead of two whole trees.
    const adjacent = Math.abs(a.seq - b.seq) === 1;
    const [treeA, treeB] = adjacent
      ? await (async () => {
          const paths = await touchedAt(db, Math.max(a.seq, b.seq));
          return Promise.all([asOfPaths(db, a.seq, paths), asOfPaths(db, b.seq, paths)]);
        })()
      : await Promise.all([asOfTree(db, a.seq), asOfTree(db, b.seq)]);
    const byPathA = new Map(treeA.map((r) => [r.path, r.blob_sha256]));
    const byPathB = new Map(treeB.map((r) => [r.path, r.blob_sha256]));
    const out: { path: string; status: "added" | "modified" | "deleted" }[] = [];
    for (const [path, sha] of byPathB) {
      const before = byPathA.get(path);
      if (before === undefined) out.push({ path, status: "added" });
      else if (before !== sha) out.push({ path, status: "modified" });
    }
    for (const path of byPathA.keys()) {
      if (!byPathB.has(path)) out.push({ path, status: "deleted" });
    }
    out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
    return out;
  }

  async function pathOidAt(ref: string, path: string): Promise<string | null> {
    const at = await resolve(db, ref);
    return (await asOfPath(db, at.seq, path))?.blob_sha256 ?? null;
  }

  async function readFile(ref: string, path: string): Promise<FileContent | null> {
    const at = await resolve(db, ref);
    const row = await asOfPath(db, at.seq, path);
    if (row === null) return null;
    try {
      return await readSealed(row.blob_sha256);
    } catch (err) {
      if (!isMissingBlob(err)) throw err;
      return readAsOfAfterMiss(at.seq, path, row, err);
    }
  }

  async function blobOids(ref: string, snapOpts?: SnapshotOptions): Promise<Map<string, string>> {
    const at = await resolve(db, ref);
    const rows = await asOfTree(db, at.seq);
    const include = snapOpts?.include;
    const out = new Map<string, string>();
    for (const row of rows) {
      if (include !== undefined && !include(row.path)) continue;
      out.set(row.path, row.blob_sha256);
    }
    return out;
  }

  async function readBlob(oid: string, readOpts?: { cache?: boolean }): Promise<FileContent> {
    try {
      return await readSealed(oid, readOpts);
    } catch (err) {
      // Issue #1708: an address nothing names any more was erased (or never
      // existed): the typed miss, which every caller already checks. One a
      // row still names is a row without bytes, and stays the loud error.
      if (!isMissingBlob(err) || (await addressNamed(oid))) throw err;
      throw new VersionNotFoundError(oid);
    }
  }

  /**
   * Issue #1501: the as-of tree with each document's recorded `byte_size`
   * (the PLAINTEXT length, written with the version row) — one query, no
   * blob. What a workspace export sums before it reads anything.
   */
  async function blobEntries(
    ref: string,
    snapOpts?: SnapshotOptions
  ): Promise<Map<string, { oid: string; bytes: number }>> {
    const at = await resolve(db, ref);
    const res = await db.execute<{ path: string; blob_sha256: string; byte_size: string | number }>(sql`
      SELECT d.path, v.blob_sha256, v.byte_size
        FROM document d
        JOIN LATERAL (
          SELECT blob_sha256, byte_size FROM document_version
           WHERE document_id = d.id AND commit_seq <= ${at.seq}
           ORDER BY commit_seq DESC LIMIT 1
        ) v ON true
       WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId}
         AND d.created_seq <= ${at.seq}
         AND (d.deleted_seq IS NULL OR d.deleted_seq > ${at.seq})
         AND d.takedown_id IS NULL
       ORDER BY d.path`);
    const include = snapOpts?.include;
    const out = new Map<string, { oid: string; bytes: number }>();
    for (const row of res.rows) {
      if (include !== undefined && !include(row.path)) continue;
      out.set(row.path, { oid: row.blob_sha256, bytes: Number(row.byte_size) });
    }
    return out;
  }

  async function snapshot(ref: string, snapOpts?: SnapshotOptions): Promise<Record<string, FileContent>> {
    const at = await resolve(db, ref);
    const rows = await asOfTree(db, at.seq);
    const include = snapOpts?.include;
    const entries = include === undefined ? rows : rows.filter((row) => include(row.path));
    // Issue #1708: a document erased between the tree read and its blob read
    // is omitted (`null` here), exactly as if the tree had been read after
    // the purge. A missing object whose row remains still throws.
    const contents = await mapLimit(entries, readConcurrency, async (row) => {
      try {
        return await readSealed(row.blob_sha256);
      } catch (err) {
        if (!isMissingBlob(err)) throw err;
        return readAsOfAfterMiss(at.seq, row.path, row, err);
      }
    });
    const out: Record<string, FileContent> = {};
    entries.forEach((row, i) => {
      const content = contents[i];
      if (content !== null && content !== undefined) out[row.path] = content;
    });
    return out;
  }

  async function parentOf(ref?: string): Promise<string | null> {
    if (ref !== undefined && ref !== MAIN && ref !== HEAD_ALIAS) {
      const parentId = ownCommit(ref)?.parentId;
      if (parentId !== undefined) return parentId;
    }
    const at = await resolveOrNull(db, ref);
    if (at === null) return null;
    const res = await db.execute<{ parent_id: string | null }>(sql`
      SELECT parent_id FROM workspace_commit WHERE id = ${at.id} AND workspace_id = ${workspaceId}`);
    return res.rows[0]?.parent_id ?? null;
  }

  // -------------------------------------------------------------------------
  // The DocVersionIndex seam (D8): the commits that changed `path`, newest
  // first — a version row of a document at that path, or the commit that
  // tombstoned one (the scan counts a delete as touching the path).
  // -------------------------------------------------------------------------

  async function versionsOf(query: DocVersionIndexQuery): Promise<DocVersionIndexPage | null> {
    const from = await resolveOrNull(db, query.from);
    if (from === null) return null;
    const bound = query.inclusive ? from.seq : from.seq - 1;
    const want = Number.isFinite(query.limit) ? Math.max(0, Math.trunc(query.limit)) : null;

    const fetchRows = async (fetch: number | null) =>
      (
        await db.execute<{ commit_id: string; parent_id: string | null }>(sql`
          SELECT x.commit_id, c.parent_id FROM (
            SELECT v.commit_id, v.commit_seq AS seq
              FROM document_version v
              JOIN document d ON d.id = v.document_id
             WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId} AND d.path = ${query.path}
               AND v.commit_seq <= ${bound}
               AND d.takedown_id IS NULL
            UNION ALL
            SELECT d.deleted_commit_id AS commit_id, d.deleted_seq AS seq
              FROM document d
             WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId} AND d.path = ${query.path}
               AND d.deleted_seq IS NOT NULL AND d.deleted_seq <= ${bound}
               AND d.takedown_id IS NULL
          ) x
          JOIN workspace_commit c ON c.id = x.commit_id
          ORDER BY x.seq DESC
          ${fetch === null ? sql`` : sql`LIMIT ${fetch}`}`)
      ).rows;

    // A rename onto the path in the commit that tombstoned the previous row
    // yields the same commit twice (one delete, one version): one hit. Dedup
    // can shorten a page below what was asked, so widen the fetch until the
    // page is full or the rows run out — a short page MUST be exhausted.
    let fetch = want === null ? null : want + 1;
    for (;;) {
      const rows = await fetchRows(fetch);
      const seen = new Set<string>();
      const hits: { id: string; parentId: string | null }[] = [];
      for (const row of rows) {
        if (seen.has(row.commit_id)) continue;
        seen.add(row.commit_id);
        hits.push({ id: row.commit_id, parentId: row.parent_id });
      }
      // More distinct hits than asked is a full page even when the rows ran
      // out (a deduped pair can push the last real hit past `want`).
      if (want !== null && hits.length > want) return { versions: hits.slice(0, want), exhausted: false };
      if (fetch === null || rows.length < fetch) return { versions: hits, exhausted: true };
      fetch *= 2;
    }
  }

  // -------------------------------------------------------------------------
  // Issue #1648 (specs/document-delete-design.md §4.2, §4.3): what a
  // `delete` removed and nothing brought back. Per path, the candidate is
  // its NEWEST `delete`-kind tombstone (a later non-delete tombstone — a
  // rename away of a later life — does not hide it). It is listed when no
  // row of the path is live and that delete was not already RESTORED: no
  // row of the path created after the delete was made by a `rollback`-kind
  // commit whose first bytes are the deleted bytes (which only a restore
  // writes) — EVERY later row, so a restored life renamed away after an
  // unrelated re-create does not re-offer the delete.
  // `ends_latest_life` says no row of the path was created after the delete.
  // Issue #1713: a SEALED life (`takedown_id` set: a disabled document, or
  // an older dead life at one of its names) is never a candidate and never
  // counts as a later life, so the list offers nothing at a disabled name.
  // Every subquery is tenant- and workspace-scoped and keyed by path
  // (`document_tenant_workspace_path_idx`); a row's first version comes off
  // `document_version_document_seq_idx`. Rows only: the final version is the row's
  // head, and no blob is read. Ties in one commit are ordered by row id
  // under "C" so the in-memory backend's code-unit order agrees.
  // -------------------------------------------------------------------------

  const tombstones = (query: TombstoneQuery): Promise<TombstonePage> => tombstonesOn(db, query);

  /** `tombstones`, read on `exec` (the pool, or the transaction `purgeCandidate` reads in). */
  async function tombstonesOn(exec: Exec, query: TombstoneQuery): Promise<TombstonePage> {
    const limit = Math.max(1, Math.trunc(Number.isFinite(query.limit) ? query.limit : 1));
    const cursor = query.cursor ?? null;
    const after = cursor === null ? null : decodeTombstoneCursor(cursor);
    if (cursor !== null && after === null) throw new InvalidCursorError(cursor);
    const res = await exec.execute<{
      id: string;
      path: string;
      deleted_seq: string | number;
      deleted_commit_id: string;
      created_at: Date | string;
      actor_display: string;
      actor_email: string;
      last_commit_id: string;
      blob_sha256: string;
      byte_size: string | number;
      encoding: StoredEncoding;
      ends_latest_life: boolean;
    }>(sql`
      WITH newest AS (
        SELECT DISTINCT ON (d.path) d.id, d.path, d.deleted_seq, d.deleted_commit_id, d.head_version_id
          FROM document d
          JOIN workspace_commit dc ON dc.id = d.deleted_commit_id
         WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId}
           AND d.deleted_seq IS NOT NULL
           AND dc.kind = 'delete'
           AND d.takedown_id IS NULL
           ${query.path === undefined ? sql`` : sql`AND d.path = ${query.path}`}
         ORDER BY d.path, d.deleted_seq DESC
      )
      SELECT d.id, d.path, d.deleted_seq, d.deleted_commit_id, c.created_at, c.actor_display, c.actor_email,
             v.commit_id AS last_commit_id, v.blob_sha256, v.byte_size, v.encoding,
             NOT EXISTS (
               SELECT 1 FROM document a
                WHERE a.tenant_id = ${tenantId} AND a.workspace_id = ${workspaceId} AND a.path = d.path
                  AND a.created_seq > d.deleted_seq
                  AND a.takedown_id IS NULL
             ) AS ends_latest_life
        FROM newest d
        JOIN workspace_commit c ON c.id = d.deleted_commit_id
        JOIN document_version v ON v.id = d.head_version_id
       WHERE NOT EXISTS (
               SELECT 1 FROM document l
                WHERE l.tenant_id = ${tenantId} AND l.workspace_id = ${workspaceId} AND l.path = d.path
                  AND l.deleted_seq IS NULL
             )
         AND NOT EXISTS (
               SELECT 1 FROM document n
                 JOIN workspace_commit nc ON nc.id = n.created_commit_id
                 JOIN LATERAL (
                   SELECT blob_sha256 FROM document_version WHERE document_id = n.id ORDER BY commit_seq ASC LIMIT 1
                 ) nv ON true
                WHERE n.tenant_id = ${tenantId} AND n.workspace_id = ${workspaceId} AND n.path = d.path
                  AND n.created_seq > d.deleted_seq
                  AND nc.kind = 'rollback' AND nv.blob_sha256 = v.blob_sha256
             )
         ${after === null ? sql`` : sql`AND (d.deleted_seq < ${after.seq} OR (d.deleted_seq = ${after.seq} AND d.id COLLATE "C" < ${after.documentId}))`}
       ORDER BY d.deleted_seq DESC, d.id COLLATE "C" DESC
       LIMIT ${limit + 1}`);
    const rows = res.rows.slice(0, limit);
    const out: Tombstone[] = rows.map((row) => ({
      path: row.path,
      deleteVersionId: row.deleted_commit_id,
      deletedAt: toIso(row.created_at),
      deletedBy: { name: row.actor_display, email: row.actor_email },
      lastVersionId: row.last_commit_id,
      contentId: row.blob_sha256,
      bytes: Number(row.byte_size),
      encoding: row.encoding,
      endsLatestLife: row.ends_latest_life === true,
    }));
    const last = rows[rows.length - 1];
    return {
      tombstones: out,
      nextCursor: res.rows.length > limit && last !== undefined ? encodeTombstoneCursor(Number(last.deleted_seq), last.id) : null,
    };
  }

  // -------------------------------------------------------------------------
  // Issue #1648 (specs/document-delete-design.md D10, D11): which lives a
  // reader outside the deleted-file set may read (`life-readability.ts`).
  // Rows only; every query tenant- and workspace-scoped and keyed by path
  // (`document_tenant_workspace_path_idx`) or by creating commit.
  // -------------------------------------------------------------------------

  /** A `document` row as a life, with whether a takedown seals it (`takedown_id` set). */
  type StoredLifeRow = LifeRow & { readonly sealed: boolean };
  /** A `LifeRowSource` whose rows say whether they are sealed. */
  type StoredLifeSource = { [K in keyof LifeRowSource]: (key: string) => Promise<StoredLifeRow[]> };

  // NOT filtered by `takedown_id` (#1713): the ancestry walk that seals a
  // document, and `renamedFrom`, must see sealed lives. Rows only — nothing
  // here is ever served as content or history. Each row says whether it is
  // `sealed`, for the one reader that does serve what it finds
  // (`purgeCandidate`, through `unsealedLives`).
  function lifeRowsWhere(where: ReturnType<typeof sql>, exec: Exec = db): Promise<StoredLifeRow[]> {
    return exec
      .execute<{
        id: string;
        path: string;
        created_seq: string | number;
        deleted_seq: string | number | null;
        deleted_commit_id: string | null;
        created_commit_id: string;
        created_kind: string;
        end_kind: string | null;
        ended_at: Date | string | null;
        first_sha: string | null;
        last_sha: string | null;
        sealed: boolean;
      }>(sql`
        SELECT d.id, d.path, d.created_seq, d.deleted_seq, d.deleted_commit_id, d.created_commit_id,
               (d.takedown_id IS NOT NULL) AS sealed,
               cc.kind AS created_kind, dc.kind AS end_kind, dc.created_at AS ended_at,
               (SELECT v1.blob_sha256 FROM document_version v1 WHERE v1.document_id = d.id ORDER BY v1.commit_seq ASC LIMIT 1) AS first_sha,
               hv.blob_sha256 AS last_sha
          FROM document d
          JOIN workspace_commit cc ON cc.id = d.created_commit_id
          LEFT JOIN workspace_commit dc ON dc.id = d.deleted_commit_id
          LEFT JOIN document_version hv ON hv.id = d.head_version_id
         WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId} AND ${where}`)
      .then((res) =>
        res.rows.map((row) => ({
          id: row.id,
          path: row.path,
          createdSeq: Number(row.created_seq),
          deletedSeq: row.deleted_seq === null ? null : Number(row.deleted_seq),
          createdKind: row.created_kind,
          createdCommitId: row.created_commit_id,
          endKind: row.end_kind,
          deletedCommitId: row.deleted_commit_id,
          firstSha: row.first_sha ?? "",
          lastSha: row.last_sha ?? "",
          endedAt: row.ended_at === null ? null : new Date(row.ended_at).toISOString(),
          // Anything but a plain `false` is sealed: a purge must never take a
          // life because a driver handed the flag back in another shape.
          sealed: row.sealed !== false,
        }))
      );
  }

  /** `exec`: the pool, or an open transaction whose uncommitted rows the walk must see (#1713). */
  function lifeSource(exec: Exec = db): StoredLifeSource {
    const byPath = new Map<string, Promise<StoredLifeRow[]>>();
    return {
      rowsOfPath: (path) => {
        let rows = byPath.get(path);
        if (rows === undefined) {
          rows = lifeRowsWhere(sql`d.path = ${path}`, exec);
          byPath.set(path, rows);
        }
        return rows;
      },
      rowsCreatedBy: (commitId) => lifeRowsWhere(sql`d.created_commit_id = ${commitId}`, exec),
      rowsEndedBy: (commitId) => lifeRowsWhere(sql`d.deleted_commit_id = ${commitId}`, exec),
    };
  }

  /** A row's first bytes' address (`document_version_document_seq_idx`). */
  const firstShaOf = (alias: string) =>
    sql.raw(
      `(SELECT v1.blob_sha256 FROM document_version v1 WHERE v1.document_id = ${alias}.id ORDER BY v1.commit_seq ASC LIMIT 1)`
    );

  /**
   * Boundary B-1: `life-readability.ts`'s rule as ONE recursive statement's
   * CTEs, so deciding a path's wall costs the same however long its chain of
   * renames and restores is. `walk` starts at every row `seed` selects (a
   * SELECT of document ids) and follows each ended row to the rows that
   * continue its document: for a rename, the ONE row the ending commit
   * created at another path whose first bytes are this row's final bytes (none
   * or several: nothing — B-3); for any other ending, every later row of the
   * same path created by a `rollback`-kind commit with those first bytes
   * (B-4). At most 64 hops, as `MAX_HOPS`. `readable` holds each seed id that
   * reaches a live row. Every subquery is tenant- and workspace-scoped.
   */
  function readableLivesCte(seed: ReturnType<typeof sql>): ReturnType<typeof sql> {
    return sql`
      walk(origin, id, hops) AS (
        SELECT s.id, s.id, 0 FROM (${seed}) s
        UNION
        SELECT w.origin, nx.id, w.hops + 1
          FROM walk w
          JOIN document cur ON cur.id = w.id
          JOIN workspace_commit dc ON dc.id = cur.deleted_commit_id
          JOIN document_version hv ON hv.id = cur.head_version_id
          CROSS JOIN LATERAL (
            SELECT d2.id FROM document d2
             WHERE dc.kind = 'rename'
               AND d2.tenant_id = ${tenantId} AND d2.workspace_id = ${workspaceId}
               AND d2.created_commit_id = cur.deleted_commit_id AND d2.path <> cur.path
               AND ${firstShaOf("d2")} = hv.blob_sha256
               AND NOT EXISTS (
                 SELECT 1 FROM document d4
                  WHERE d4.tenant_id = ${tenantId} AND d4.workspace_id = ${workspaceId}
                    AND d4.created_commit_id = cur.deleted_commit_id AND d4.path <> cur.path AND d4.id <> d2.id
                    AND ${firstShaOf("d4")} = hv.blob_sha256)
            UNION ALL
            SELECT d3.id FROM document d3
              JOIN workspace_commit c3 ON c3.id = d3.created_commit_id
             WHERE dc.kind <> 'rename'
               AND d3.tenant_id = ${tenantId} AND d3.workspace_id = ${workspaceId}
               AND d3.path = cur.path AND d3.created_seq > cur.deleted_seq AND c3.kind = 'rollback'
               AND ${firstShaOf("d3")} = hv.blob_sha256
          ) nx
         WHERE cur.deleted_seq IS NOT NULL AND w.hops < 64
      ),
      readable AS (
        SELECT DISTINCT w.origin FROM walk w JOIN document d ON d.id = w.id WHERE d.deleted_seq IS NULL
      )`;
  }

  async function pathWall(path: string, tokens: readonly string[]): Promise<PathWall> {
    const asked = [...new Set(tokens)];
    // ONE statement, whatever the path holds (B-1): its lives with their
    // readability, every version commit of each, and each token's commit seq.
    const res = await db.execute<{
      kind: "life" | "ver" | "tok";
      id: string;
      ref: string | null;
      a: string | number | null;
      b: string | number | null;
      ok: boolean | null;
    }>(sql`
      WITH RECURSIVE
      lives AS (
        SELECT d.id, d.created_seq, d.deleted_seq, d.deleted_commit_id FROM document d
         WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId} AND d.path = ${path}
           AND d.takedown_id IS NULL
      ),
      ${readableLivesCte(sql`SELECT id FROM lives`)},
      toks AS (
        SELECT t.token, (
          SELECT u.seq FROM (
            SELECT c.seq FROM workspace_commit c
             WHERE c.tenant_id = ${tenantId} AND c.workspace_id = ${workspaceId} AND c.id = t.token
            UNION ALL
            SELECT c.seq FROM version_alias a JOIN workspace_commit c ON c.id = a.commit_id
             WHERE a.tenant_id = ${tenantId} AND a.workspace_id = ${workspaceId} AND a.legacy_oid = t.token
          ) u LIMIT 1) AS seq
          FROM jsonb_array_elements_text(${JSON.stringify(asked)}::jsonb) AS t(token)
      )
      SELECT 'life' AS kind, l.id, l.deleted_commit_id AS ref, l.created_seq AS a, l.deleted_seq AS b,
             (l.id IN (SELECT origin FROM readable)) AS ok
        FROM lives l
      UNION ALL
      SELECT 'ver', v.commit_id, v.document_id, NULL, NULL, NULL
        FROM document_version v JOIN lives l ON l.id = v.document_id
      UNION ALL
      SELECT 'tok', t.token, NULL, t.seq, NULL, NULL FROM toks t`);
    const lives: Array<{ row: Pick<LifeRow, "id" | "createdSeq" | "deletedSeq" | "deletedCommitId">; readable: boolean }> = [];
    const versions: Array<{ documentId: string; commitId: string }> = [];
    const tokenSeqs = new Map<string, number | null>();
    for (const row of res.rows) {
      if (row.kind === "life") {
        lives.push({
          row: {
            id: row.id,
            createdSeq: Number(row.a),
            deletedSeq: row.b === null ? null : Number(row.b),
            deletedCommitId: row.ref,
          },
          readable: row.ok === true,
        });
      } else if (row.kind === "ver") {
        versions.push({ documentId: row.ref!, commitId: row.id });
      } else {
        tokenSeqs.set(row.id, row.a === null ? null : Number(row.a));
      }
    }
    return pathWallFrom(lives, versions, tokenSeqs);
  }

  async function unreadableVersions(path: string, versionIds: readonly string[]): Promise<Set<string>> {
    const wall = await pathWall(path, versionIds);
    return new Set([...wall.tokens].filter(([, status]) => status === "walled").map(([token]) => token));
  }

  async function unreadablePathsAt(versionId: string): Promise<Set<string>> {
    const at = await resolve(db, versionId);
    // One statement (B-1 review): every file live at `at` that has since
    // ended, and whether its document still leads to something live.
    const res = await db.execute<{ path: string }>(sql`
      WITH RECURSIVE
      ended AS (
        SELECT d.id, d.path FROM document d
         WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId}
           AND d.created_seq <= ${at.seq} AND d.deleted_seq > ${at.seq}
           AND d.takedown_id IS NULL
      ),
      ${readableLivesCte(sql`SELECT id FROM ended`)}
      SELECT DISTINCT e.path FROM ended e WHERE e.id NOT IN (SELECT origin FROM readable)`);
    return new Set(res.rows.map((r) => r.path));
  }

  async function renamedFrom(path: string): Promise<Array<{ path: string; endedAt: string }>> {
    const source = lifeSource();
    const live = (await source.rowsOfPath(path)).find((r) => r.deletedSeq === null);
    if (live === undefined) return [];
    return (await renameAncestry(live, source)).map((r) => ({ path: r.path, endedAt: r.endedAt ?? "" }));
  }

  // -------------------------------------------------------------------------
  // Issue #1708 (specs/self-serve-purge-design.md D5, D6, §4.4): the purge
  // set. The decision is `purgeCandidateFrom` (the engine's, shared with the
  // in-memory test backend); this only says how the rows are read.
  // -------------------------------------------------------------------------

  /**
   * `source` without the lives a copyright takedown seals (#1713 D5): what a
   * purge may see. A sealed life is not offered as a rename source, a restore
   * source or a destination, so the walk neither takes it nor passes it.
   */
  function unsealedLives(source: StoredLifeSource): LifeRowSource {
    const open = (rows: Promise<StoredLifeRow[]>): Promise<LifeRow[]> => rows.then((all) => all.filter((r) => !r.sealed));
    return {
      rowsOfPath: (path) => open(source.rowsOfPath(path)),
      rowsCreatedBy: (commitId) => open(source.rowsCreatedBy(commitId)),
      rowsEndedBy: (commitId) => open(source.rowsEndedBy(commitId)),
    };
  }

  /**
   * Per life of `ids`: how many versions it holds, their stored sizes summed,
   * and when its first and final version were written (by `commit_seq`, the
   * order they were written in). A sealed life answers nothing (the header's
   * rule: its rows are counted nowhere), which `purgeCandidateFrom` refuses
   * loudly rather than report a life with no versions.
   */
  async function lifeVersionStats(exec: Exec, ids: readonly string[]): Promise<Map<string, LifeVersionStats>> {
    const out = new Map<string, LifeVersionStats>();
    if (ids.length === 0) return out;
    const res = await exec.execute<{
      document_id: string;
      versions: string | number;
      bytes: string | number;
      first_at: Date | string;
      last_at: Date | string;
    }>(sql`
      SELECT v.document_id, count(*) AS versions, sum(v.byte_size) AS bytes,
             (array_agg(v.created_at ORDER BY v.commit_seq ASC))[1] AS first_at,
             (array_agg(v.created_at ORDER BY v.commit_seq DESC))[1] AS last_at
        FROM document_version v
        JOIN document d ON d.id = v.document_id
       WHERE v.tenant_id = ${tenantId} AND v.workspace_id = ${workspaceId}
         AND d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId}
         AND d.takedown_id IS NULL
         AND v.document_id = ANY(${sql.param([...new Set(ids)])}::text[])
       GROUP BY v.document_id`);
    for (const row of res.rows) {
      out.set(row.document_id, {
        versions: Number(row.versions),
        bytes: Number(row.bytes),
        firstVersionAt: toIso(row.first_at),
        lastVersionAt: toIso(row.last_at),
      });
    }
    return out;
  }

  async function purgeCandidate(path: string, deleteVersionId: string, tx?: VersionStoreTx): Promise<PurgeCandidateResult> {
    const decide = (exec: Exec): Promise<PurgeCandidateResult> => {
      const all = lifeSource(exec);
      return purgeCandidateFrom(path, deleteVersionId, {
        tombstone: async (p) => (await tombstonesOn(exec, { path: p, limit: 1 })).tombstones[0],
        all,
        purgeable: unsealedLives(all),
        stats: (ids) => lifeVersionStats(exec, ids),
      });
    };
    if (tx !== undefined) return decide(tx);
    // One snapshot for every statement of the decision: without the
    // workspace lock a commit may land between two of them.
    return db.transaction((snapshot) => decide(snapshot), { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  // -------------------------------------------------------------------------
  // The write (D4)
  // -------------------------------------------------------------------------

  /**
   * #1506 D14: the blob a commit of `content` through `files` would write,
   * written now — the same bytes (`contentBytes`), the same content address
   * and the same recorded encoding — so a staged file and one committed in
   * place are indistinguishable once committed. Nothing references it until
   * a commit names it in `staged`.
   */
  async function stageBlob(content: FileContent): Promise<StagedBlob> {
    const bytes = contentBytes(content);
    const stored = await blobs.write(tenantId, bytes);
    return { oid: stored.sha256, bytes: stored.byteSize, encoding: encodingOf(content, bytes) };
  }

  async function commit(input: CommitInput): Promise<string> {
    if (input.ref !== undefined && input.ref !== MAIN) {
      throw new Error(`version store: only "${MAIN}" exists; cannot commit to ref "${input.ref}"`);
    }
    const paths = Object.keys(input.files);
    for (const path of paths) requirePath(path);
    const staged = input.staged ?? {};
    const stagedPaths = Object.keys(staged);
    for (const path of stagedPaths) {
      requirePath(path);
      // Object.hasOwn, not `in` (see below): a staged "constructor" is no clash.
      if (Object.hasOwn(input.files, path)) {
        throw new Error(`version store: "${path}" is both written and staged in one commit`);
      }
      const blob = staged[path]!;
      if (
        typeof blob.oid !== "string" ||
        !Number.isSafeInteger(blob.bytes) ||
        blob.bytes < 0 ||
        (blob.encoding !== "text" && blob.encoding !== "binary")
      ) {
        throw new Error(`version store: the staged blob for "${path}" is malformed`);
      }
    }
    // A path both deleted and written is a plain overwrite of the live row —
    // git's RESULTING tree holds the new bytes at that path and nothing else
    // records the overlap, so the history scan sees "modified" (or nothing,
    // for equal bytes), never a delete plus a create. Tombstoning here would
    // make `versionsOf` list a version the scan does not. A staged path is a
    // written path.
    // Object.hasOwn, not `in`: `files` is a plain object, and a document named
    // "constructor" or "toString" must still be deletable.
    const deletePaths = [...new Set(input.deletePaths ?? [])].filter(
      (p) => !Object.hasOwn(input.files, p) && !Object.hasOwn(staged, p)
    );
    for (const path of deletePaths) requirePath(path);

    // Issue #1708 (the SOURCE compare-and-set): paths whose bytes are a copy
    // of stored history. Checked under the workspace lock below; their bytes
    // are never put (see `CommitInput.expectedSources`).
    const sources = input.expectedSources ?? {};
    for (const path of Object.keys(sources)) {
      if (!Object.hasOwn(input.files, path)) {
        throw new Error(`version store: "${path}" has an expected source but is not written by this commit`);
      }
    }

    // Issue #1708 (THE BLOB INTERLOCK): the tenant's erasure epoch, read
    // BEFORE this commit decides that any blob exists (the staged check and
    // the writes below). `guardBlobs` compares it with the epoch it reads
    // under the tenant blob lock.
    //
    // It is the value this process last read under that lock, when it has
    // one. When it has none (its first commit for the tenant: a restart, the
    // other replica, a forgotten tenant) it is read HERE, with one unlocked
    // statement, rather than left unknown — unknown would make `guardBlobs`
    // re-check every blob with an object-store call inside the
    // workspace-locked transaction, for a tenant no erasure ever touched.
    // The unlocked value is as safe a start as a remembered one: it is
    // committed data, and an eraser commits its bump only after every delete
    // of its batch has settled, so every delete this value counts finished
    // before this read, and every "exists" below is decided after it. A
    // delete still in flight now either commits (the epoch read under the
    // lock is then higher) or fails and leaves its queue row (`queued`).
    // Both are re-checked. (`./blob-erasure.ts`, "A PROCESS THAT REMEMBERS
    // NOTHING".) A commit that writes nothing reads nothing.
    const epochAtStart =
      blobErasureGuard.seen(tenantId) ??
      (paths.length + stagedPaths.length > 0 ? await readBlobErasureEpoch(db, tenantId) : undefined);

    // A staged blob must be one THIS tenant holds (#1506): a commit may never
    // reference bytes the tenant cannot read back — another tenant's address
    // is a different object key, so it is a miss here too. Checked before the
    // transaction, like the blob writes below, so a refusal writes nothing.
    const held = await mapLimit(stagedPaths, readConcurrency, (path) => blobs.has(tenantId, staged[path]!.oid));
    const missing = stagedPaths.filter((_, i) => !held[i]);
    if (missing.length > 0) {
      // Issue #1708: a blob staged and then ERASED before this commit is the
      // typed refusal the import answers with "run it again", not a fault.
      // The two are told apart by whether an erasure can explain the miss at
      // all: the tenant has had an object deleted (its epoch is past 0), or
      // one of these addresses is queued. In a tenant no erasure has touched,
      // a staged address that is not held is still the caller's bug below.
      const erasure = await readBlobErasureState(db, tenantId, missing.map((path) => staged[path]!.oid));
      if (erasure.epoch > 0 || erasure.queued) throw new StagedBlobErasedError(missing);
      throw new Error(
        `version store: ${missing.length === 1 ? "a staged blob is" : `${missing.length} staged blobs are`} not held for this tenant`
      );
    }

    // Blobs first (D4): a crash after this leaves an unreferenced object, never
    // a row without bytes. Dedup within the tenant is the sealed store's.
    // A staged path's blob is already stored: it carries its address and no
    // bytes (`bytes: null`), so nothing here holds a staged file's content.
    //
    // Issue #1708: a path with an expected SOURCE is not written either. Its
    // bytes are a copy of a stored version, so the object is already there —
    // or the source was erased, and putting the bytes back would undo the
    // erasure in the bucket even though the commit is refused below. It is
    // asked for, never put (`copied`); a miss is the source's erasure.
    type Written = {
      path: string;
      bytes: Buffer | null;
      sha256: string;
      byteSize: number;
      encoding: StoredEncoding;
      /** True when the bytes are a copy of stored history: never put, here or by `guardBlobs`. */
      copied: boolean;
    };
    const erasedSources: string[] = [];
    const inPlace: Written[] = await mapLimit(paths, readConcurrency, async (path) => {
      const content = input.files[path]!;
      const bytes = contentBytes(content);
      const encoding = encodingOf(content, bytes);
      if (Object.hasOwn(sources, path)) {
        const sha256 = blobSha256(bytes);
        if (!(await blobs.has(tenantId, sha256))) erasedSources.push(path);
        return { path, bytes, sha256, byteSize: bytes.byteLength, encoding, copied: true };
      }
      // Issue #1709: an account whose keys were destroyed mints none; the
      // write is to a workspace that no longer exists.
      const stored = await blobs.write(tenantId, bytes).catch((err: unknown) => {
        throw asWorkspaceGone(err);
      });
      return { path, bytes, sha256: stored.sha256, byteSize: stored.byteSize, encoding, copied: false };
    });
    if (erasedSources.length > 0) throw new SourceErasedError(erasedSources.sort());
    const written: Written[] = [
      ...inPlace,
      ...stagedPaths.map((path) => {
        const blob = staged[path]!;
        return { path, bytes: null, sha256: blob.oid, byteSize: blob.bytes, encoding: blob.encoding, copied: false };
      }),
    ];
    const hook = opts.commitHook;
    /** What the hook is handed for a written document: the real bytes, read back for a staged one only when wanted. */
    const hookContent = async (w: Written): Promise<{ content: FileContent; bytes: Buffer }> => {
      if (w.bytes !== null) return { content: input.files[w.path]!, bytes: w.bytes };
      if (hook?.wantsContent !== undefined && !hook.wantsContent(w.path)) {
        return { content: new Uint8Array(0), bytes: Buffer.alloc(0) };
      }
      // A bounded window at a time (the loop below), never retained by the
      // plaintext cache: an import's documents are read back once, here, and
      // must not evict what the doc surface is serving.
      const bytes = await blobs.read(tenantId, w.sha256, { cache: false });
      return { content: toFileContent(bytes), bytes };
    };

    const kind: WorkspaceCommitKind = input.kind ?? "save";
    const createdAt = new Date(input.author.timestampMs ?? now());
    const commitId = ulid();

    // Issue #1558: a staged document's read-back (`hookContent`) opens its
    // blob INSIDE the transaction below, which holds a pool connection and the
    // workspace lock. A cold key cache (another replica, a restart, the TTL)
    // would make that open's key lookup a second pool checkout under the lock;
    // enough concurrent imports could then exhaust the pool. Warm the
    // tenant's keys first, outside the lock.
    if (
      hook !== undefined &&
      stagedPaths.some((path) => hook.wantsContent === undefined || hook.wantsContent(path))
    ) {
      await blobs.warmKeys(tenantId);
    }

    // Issue #1709 (R7): a commit to a workspace that was deleted under it
    // fails the commit row's foreign key; that is `WorkspaceGoneError`
    // (`asWorkspaceGone`), with the transaction rolled back.
    const landed = await db.transaction(async (tx) => {
      // Issue #1708: the workspace lock, waited for no longer than the
      // commit's whole lock budget (one statement when uncontended, as
      // before), and what the wait used is taken off the blob lock's below:
      // a writer queued behind commits that are waiting out an eraser is
      // refused "busy", never cut off by the statement timeout.
      const lockWaitMs = opts.commitLockWaitMs ?? DEFAULT_COMMIT_LOCK_WAIT_MS;
      const waitedMs = await workspaceLockWithin(
        tx,
        sql`hashtextextended(${workspaceId}, ${WORKSPACE_LOCK_SEED})`,
        lockWaitMs
      );
      const blobLockWaitMs = Math.min(opts.blobLockWaitMs ?? DEFAULT_BLOB_LOCK_WAIT_MS, lockWaitMs - waitedMs);
      const tip = await headRow(tx);
      if (input.expectedHead !== undefined && (tip?.id ?? null) !== input.expectedHead) {
        throw new HeadMovedError(input.expectedHead, tip?.id ?? null);
      }

      // The live rows this commit touches or expects, with each one's head
      // sha — read under the lock, BEFORE anything is written.
      //
      // Issue #1708: a commit that copies bytes out of stored history
      // (`expectedSources`: a restore, a rollback) reads its SOURCES in this
      // same statement, as a second arm, so the source compare-and-set below
      // costs the commit no statement of its own (the document-delete
      // darkness recording pins a rollback's count to origin/main's). The arm
      // is the as-of read (`asOfPath`) of each copied path at the version the
      // writer read it at, resolved like `commitByToken` (the commit's own
      // id, or a legacy oid through `version_alias`): one row per source that
      // still answers, carrying its address. Every other commit sends the
      // statement it always sent.
      const expected = input.expectedDocuments ?? {};
      const touched = [...new Set([...paths, ...stagedPaths, ...deletePaths, ...Object.keys(expected)])];
      const copiedPaths = written.filter((w) => w.copied).map((w) => w.path);
      // "main"/"HEAD" is the tip just read under the lock; a token that
      // cannot name a commit names none (and never reaches Postgres as one).
      const sourceTokens = copiedPaths.map((path) => {
        const ref = sources[path]!;
        if (ref === MAIN || ref === HEAD_ALIAS) return tip?.id ?? null;
        return COMMIT_TOKEN.test(ref) ? ref : null;
      });
      type LiveRow = { kind: "live" | "source"; id: string; path: string; head_version_id: string | null; head_sha: string | null };
      const liveArm = sql`
        SELECT 'live'::text AS kind, d.id, d.path, d.head_version_id, v.blob_sha256 AS head_sha
          FROM document d
          LEFT JOIN document_version v ON v.id = d.head_version_id
         WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId}
           AND d.deleted_at IS NULL AND d.path = ANY(${sql.param(touched)}::text[])`;
      const read = await tx.execute<LiveRow>(
        copiedPaths.length === 0
          ? liveArm
          : sql`${liveArm}
        UNION ALL
        SELECT 'source'::text AS kind, NULL::text AS id, s.path, NULL::text AS head_version_id, src.blob_sha256 AS head_sha
          FROM unnest(${sql.param(copiedPaths)}::text[], ${sql.param(sourceTokens)}::text[]) AS s(path, token)
          JOIN LATERAL (
            SELECT c.seq FROM workspace_commit c
             WHERE c.tenant_id = ${tenantId} AND c.workspace_id = ${workspaceId} AND c.id = s.token
            UNION ALL
            SELECT c.seq FROM version_alias a
              JOIN workspace_commit c ON c.id = a.commit_id
             WHERE a.tenant_id = ${tenantId} AND a.workspace_id = ${workspaceId} AND a.legacy_oid = s.token
            LIMIT 1
          ) at_version ON true
          JOIN LATERAL (
            SELECT sv.blob_sha256
              FROM document sd
              JOIN LATERAL (
                SELECT blob_sha256 FROM document_version
                 WHERE document_id = sd.id AND commit_seq <= at_version.seq
                 ORDER BY commit_seq DESC LIMIT 1
              ) sv ON true
             WHERE sd.tenant_id = ${tenantId} AND sd.workspace_id = ${workspaceId} AND sd.path = s.path
               AND sd.created_seq <= at_version.seq
               AND (sd.deleted_seq IS NULL OR sd.deleted_seq > at_version.seq)
               AND sd.takedown_id IS NULL
             LIMIT 1
          ) src ON true`
      );
      const liveByPath = new Map(read.rows.filter((r) => r.kind === "live").map((r) => [r.path, r]));
      const sourceShaByPath = new Map(read.rows.filter((r) => r.kind === "source").map((r) => [r.path, r.head_sha]));

      // D4's per-document compare-and-set: every expected path's live head
      // content (null ⇔ no live row) must be what the writer saw. A mismatch
      // refuses the whole commit with nothing written but the blobs above
      // (unreferenced, like a crash's).
      const moved = Object.entries(expected)
        .filter(([path, want]) => (liveByPath.get(path)?.head_sha ?? null) !== want)
        .map(([path]) => path);
      if (moved.length > 0) throw new DocumentMovedError(moved);

      // Issue #1708: the SOURCE compare-and-set. A purge deletes version
      // rows under this same lock and writes no commit, so the two gates
      // above cannot see it. Each copied path was read again above, under
      // the lock, as of the version the writer read it at: a row must still
      // answer, with the address of the bytes this commit is about to name.
      // From here to the end of this transaction no purge of the workspace
      // can run; one that runs afterwards finds the path live (or the bytes
      // named by a live document) and decides on that. A sealed life answers
      // nothing there (the as-of read's rule), so a takedown that raced the
      // read refuses it too.
      const gone = written
        .filter((w) => w.copied && sourceShaByPath.get(w.path) !== w.sha256)
        .map((w) => w.path);
      if (gone.length > 0) throw new SourceErasedError(gone.sort());

      // Issue #1713 (spec D5): THE HOLD. A disabled document's name cannot be
      // taken while its takedown stands — a new file there would inherit the
      // old audience (shares and guest links are kept) and block the restore.
      // Asked only when the commit CREATES a path, so an edit pays nothing;
      // under the lock, so it is atomic with the takedown's own transaction.
      const creating = written.map((w) => w.path).filter((p) => !liveByPath.has(p));
      if (creating.length > 0) {
        const held = await heldByTakedown(tx, creating);
        if (held.length > 0) throw new PathDisabledError(held);
      }

      const seq = (tip?.seq ?? 0) + 1;

      await tx.execute(sql`
        INSERT INTO workspace_commit
          (id, tenant_id, workspace_id, seq, parent_id, actor_display, actor_email,
           committer_display, committer_email, kind, message, created_at)
        VALUES (${commitId}, ${tenantId}, ${workspaceId}, ${seq}, ${tip?.id ?? null},
                ${input.author.name}, ${input.author.email},
                ${input.committer?.name ?? null}, ${input.committer?.email ?? null},
                ${kind}, ${input.message}, ${createdAt})`);

      // Deletes first (git's rule, issue #79); the written set is disjoint
      // from `deletePaths` by the filter above.
      for (const path of deletePaths) {
        const row = liveByPath.get(path);
        if (row === undefined) continue;
        await tx.execute(sql`
          UPDATE document SET deleted_at = ${createdAt}, deleted_commit_id = ${commitId}, deleted_seq = ${seq}
           WHERE id = ${row.id}`);
        liveByPath.delete(path);
        await opts.commitHook?.documentDeleted(tx, { documentId: row.id, path, commitId });
      }

      // Unchanged bytes write no version row (and wake no hook). Decided
      // before the loop so a staged document's read-back can run a few ahead
      // of the statements: a window of `readConcurrency` blobs, never the
      // batch — an import's hundreds of documents would otherwise be as many
      // serial object-store round trips with the workspace lock held.
      const changed = written.filter((w) => {
        const row = liveByPath.get(w.path);
        return !(row !== undefined && row.head_sha === w.sha256);
      });
      // Issue #1708: before any version row is written, and before a staged
      // document is read back (a blob erased under the commit must be the
      // typed refusal, not a failed read).
      const epoch = changed.length > 0 ? await guardBlobs(tx, changed, epochAtStart, blobLockWaitMs) : null;
      const ahead = new Map<number, Promise<{ content: FileContent; bytes: Buffer }>>();
      const prefetch = (i: number): void => {
        if (hook === undefined || i >= changed.length || ahead.has(i)) return;
        const p = hookContent(changed[i]!);
        // Awaited below in order; a rejection that lands while an earlier
        // document is in flight must not surface as unhandled.
        p.catch(() => {});
        ahead.set(i, p);
      };
      for (let i = 0; i < changed.length; i++) {
        const w = changed[i]!;
        for (let j = i; j < i + readConcurrency; j++) prefetch(j);
        const row = liveByPath.get(w.path);
        let documentId: string;
        let parentVersionId: string | null;
        if (row === undefined) {
          documentId = ulid();
          parentVersionId = null;
          await tx.execute(sql`
            INSERT INTO document (id, tenant_id, workspace_id, path, head_version_id, created_commit_id, created_seq)
            VALUES (${documentId}, ${tenantId}, ${workspaceId}, ${w.path}, NULL, ${commitId}, ${seq})`);
        } else {
          documentId = row.id;
          parentVersionId = row.head_version_id;
        }
        const versionId = ulid();
        await tx.execute(sql`
          INSERT INTO document_version
            (id, tenant_id, workspace_id, document_id, commit_id, commit_seq, parent_version_id,
             blob_sha256, byte_size, encoding, path_at_version, created_at)
          VALUES (${versionId}, ${tenantId}, ${workspaceId}, ${documentId}, ${commitId}, ${seq}, ${parentVersionId},
                  ${w.sha256}, ${w.byteSize}, ${w.encoding}, ${w.path}, ${createdAt})`);
        await tx.execute(sql`UPDATE document SET head_version_id = ${versionId} WHERE id = ${documentId}`);
        if (hook !== undefined) {
          const { content, bytes } = await ahead.get(i)!;
          ahead.delete(i);
          await hook.documentWritten(tx, { documentId, path: w.path, content, bytes, encoding: w.encoding, commitId });
        }
      }
      return { seq, parent: tip, epoch };
    }).catch((err: unknown) => {
      throw asWorkspaceGone(err);
    });
    // Committed: remember this commit, and the parent it read under the lock.
    if (landed.parent !== null) rememberCommit(landed.parent.id, landed.parent.seq, undefined);
    rememberCommit(commitId, landed.seq, landed.parent?.id ?? null);
    // And the epoch it read under the tenant blob lock (only once committed:
    // a rolled-back commit proved nothing worth remembering).
    if (landed.epoch !== null) blobErasureGuard.note(tenantId, landed.epoch);
    return commitId;
  }

  /**
   * Issue #1708, the commit guard (`./blob-erasure.ts`, piece 3). Called
   * inside the commit's transaction, under the workspace lock, with the
   * documents whose version rows are about to be written. Two statements,
   * always: the tenant blob lock, shared, and then — in its OWN statement, so
   * its snapshot is taken after the lock was granted — the tenant's erasure
   * epoch and whether any address this commit names is queued for erasure.
   *
   * When the epoch is not the one the commit started from, read before it
   * touched a blob (`epochAtStart`: this process's remembered value, or the
   * unlocked read a process that remembers none makes; `undefined` only for
   * a commit that wrote nothing), or an address is queued, an erasure may have deleted an
   * object this commit decided it could skip writing. Every address is then
   * checked again, here, where no eraser can run until this transaction
   * ends: bytes the commit holds are written back (the sealed store puts
   * only what is missing); a staged address it holds no bytes for and the
   * store no longer holds is `StagedBlobErasedError`, and the transaction
   * rolls back with nothing committed.
   *
   * Returns the epoch read, for the guard to remember once the commit lands.
   */
  async function guardBlobs(
    tx: VersionStoreTx,
    changed: ReadonlyArray<{ path: string; bytes: Buffer | null; sha256: string; copied: boolean }>,
    epochAtStart: number | undefined,
    blobLockWaitMs: number
  ): Promise<number> {
    await blobErasureLockShared(tx, tenantId, blobLockWaitMs);
    // One entry per address; the bytes, when any path of the commit holds
    // them AND may put them. A copied path's bytes (`expectedSources`) are
    // never put back: its source row was just read under the workspace lock
    // and names this address, so the eraser keeps the object, and a miss
    // here is a row without bytes, which must stay loud.
    const byAddress = new Map<string, { bytes: Buffer | null; paths: string[]; copied: boolean }>();
    for (const w of changed) {
      const bytes = w.copied ? null : w.bytes;
      const entry = byAddress.get(w.sha256);
      if (entry === undefined) byAddress.set(w.sha256, { bytes, paths: [w.path], copied: w.copied });
      else {
        entry.bytes ??= bytes;
        entry.copied &&= w.copied;
        entry.paths.push(w.path);
      }
    }
    const state = await readBlobErasureState(tx, tenantId, [...byAddress.keys()]);
    // Issue #1709 phase 3: while the account's keys are destroyed and its old
    // objects are not all gone, an object that "exists" at one of these
    // addresses may be one of them, sealed under a key nobody holds, and no
    // re-check below could tell. Refused, retryably, with nothing committed
    // (`./blob-erasure.ts`, `AccountErasureOpenError`). Read under the shared
    // lock: the erasure's key delete holds it exclusive, so it either
    // committed before this read or cannot run until this commit ends (and
    // then finds this commit's rows and refuses to destroy the keys).
    if (state.accountErasureOpen) {
      increment("erasure.commit_refused_account_erasure_open");
      throw new AccountErasureOpenError();
    }
    if (state.epoch === epochAtStart && !state.queued) return state.epoch;

    const erasedStaged: string[] = [];
    await mapLimit([...byAddress.entries()], readConcurrency, async ([sha256, entry]) => {
      if (entry.bytes !== null) {
        const stored = await blobs.write(tenantId, entry.bytes);
        // The address IS the hash of these bytes; anything else is a bug in
        // this file, and a row must never name bytes the store does not hold.
        if (stored.sha256 !== sha256) throw new Error("version store: a blob's bytes do not match its address");
      } else if (!(await blobs.has(tenantId, sha256))) {
        if (entry.copied) {
          throw new Error("version store: a stored version names a blob the store does not hold");
        }
        erasedStaged.push(...entry.paths);
      }
    });
    if (erasedStaged.length > 0) throw new StagedBlobErasedError(erasedStaged.sort());
    return state.epoch;
  }

  // -------------------------------------------------------------------------
  // Issue #1713 (specs/copyright-takedown-disable-design.md 5.2): the
  // copyright takedown. `disableDocument` and `reinstateDocument` are the two
  // writes that do not go through `commit`: each runs on the caller's open
  // transaction, under the same workspace lock, and neither reads the memo
  // of own commits nor adds to it (the caller's transaction has not
  // committed when they return).
  // -------------------------------------------------------------------------

  /** The subset of `paths` a standing takedown holds (`document_takedown_active_path_idx`). */
  async function heldByTakedown(exec: Exec, paths: readonly string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    const res = await exec.execute<{ path: string }>(sql`
      SELECT path FROM document_takedown
       WHERE tenant_id = ${tenantId} AND workspace_id = ${workspaceId}
         AND status = 'active' AND path = ANY(${sql.param([...new Set(paths)])}::text[])
       ORDER BY path`);
    return res.rows.map((r) => r.path);
  }

  async function disabledPaths(paths: readonly string[]): Promise<Set<string>> {
    return new Set(await heldByTakedown(db, paths));
  }

  /**
   * Why `path` cannot come back beside `liveNames`, or null: it, or a folder
   * it would create, differs only in case or accents from a name stored now
   * (`refusedNewPaths`'s fold rule and sentence). ONLY that rule: the naming
   * rules a new file must pass do not apply to a document that already had
   * its name — a restore under a legal duty is never refused for a name the
   * store accepted when the document was written (spec D11).
   */
  function foldTwinReason(path: string, liveNames: readonly string[]): string | null {
    const prefixesOf = (p: string): string[] => {
      const segments = p.split("/");
      return segments.map((_, i) => segments.slice(0, i + 1).join("/"));
    };
    const spellings = new Map<string, Set<string>>();
    for (const name of liveNames) {
      for (const prefix of prefixesOf(name)) {
        const key = pathFoldKey(prefix);
        const set = spellings.get(key);
        if (set === undefined) spellings.set(key, new Set([prefix]));
        else set.add(prefix);
      }
    }
    for (const prefix of prefixesOf(path)) {
      const known = spellings.get(pathFoldKey(prefix));
      if (known === undefined || known.has(prefix)) continue; // free, or already stored as written
      const [other] = known;
      return `"${prefix}" differs only in case or accents from "${other}"`;
    }
    return null;
  }

  const lockWorkspace = (tx: VersionStoreTx): Promise<unknown> =>
    tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId}, ${WORKSPACE_LOCK_SEED}))`);

  /** `sealSet`'s answer: `lives` are the rows to stamp, the document's own row first. */
  interface SealSet {
    lives: LifeRow[];
    /** The ids sealed BY ANCESTRY of the disabled document itself. */
    own: ReadonlySet<string>;
    /** The distinct names of `lives`, the document's own name first. */
    paths: string[];
    truncated: boolean;
  }

  /**
   * What a takedown of the document `documentId` seals, read on `tx` (call it
   * AFTER the row is ended, so the walk sees the document as disabled). One
   * rule, applied until it adds nothing:
   *
   *   - BY ANCESTRY (D4): the row and every life its document has been,
   *     through renames and restores (`documentAncestry`), whatever became of
   *     them. These are `own`.
   *   - BY NAME, at each name a sealed document has had: every other ENDED
   *     life there that (a) had ended by the time that document's EARLIEST
   *     life at the name began, and (b) leads to no live document
   *     (`lifeReadable` false). That is what could be the document's earlier
   *     self: a file removed and created again at a name is a new document
   *     whose walk stops where it began, so without this the earlier one
   *     would still answer History, a version read, Deleted files and a
   *     past-version export at the disabled name. (a) leaves alone a file
   *     that began at the name after the document left it — somebody's
   *     unrelated later file, deleted or not, stays theirs and restorable.
   *     (b) leaves alone a life that was renamed away and lives on elsewhere;
   *     and nothing live is ever taken.
   *   - A life sealed by name is a document too, and is sealed UNDER EVERY
   *     NAME IT HAD: its own ancestry, less any life that still leads to a
   *     live document (a deleted file restored twice is two documents, and
   *     the live one keeps its history). The by-name rule then applies at
   *     those names, against that document's own earliest life there.
   *
   * Every step only goes back in time, so this ends; it is cut at `MAX_HOPS`
   * generations of by-name documents all the same, and a life found past the
   * cut is sealed without its ancestry being followed.
   *
   * `truncated`: a walk stopped early (`documentAncestry`, of the document or
   * of a life sealed by name), or the cut above was reached.
   */
  async function sealSet(tx: VersionStoreTx, documentId: string): Promise<SealSet | null> {
    const [life] = await lifeRowsWhere(sql`d.id = ${documentId}`, tx);
    if (life === undefined) return null;
    const source: LifeRowSource = lifeSource(tx);
    const readable = new Map<string, Promise<boolean>>();
    const sealed = new Map<string, LifeRow>();
    const seal = (row: LifeRow): void => {
      if (!sealed.has(row.id)) sealed.set(row.id, row);
    };

    const ancestry = await documentAncestry(life, source);
    let truncated = ancestry.truncated;
    const own = [life, ...ancestry.lives];
    for (const row of own) seal(row);

    // One entry per document: the lives of it this takedown seals.
    let documents: LifeRow[][] = [own];
    for (let generation = 0; documents.length > 0; generation++) {
      const earlier: LifeRow[][] = [];
      for (const document of documents) {
        const began = new Map<string, number>();
        for (const row of document) began.set(row.path, Math.min(began.get(row.path) ?? row.createdSeq, row.createdSeq));
        for (const [path, beganSeq] of began) {
          for (const row of await source.rowsOfPath(path)) {
            if (sealed.has(row.id) || row.deletedSeq === null || row.deletedSeq > beganSeq) continue;
            if (await lifeReadable(row, source, readable)) continue;
            seal(row);
            if (generation >= MAX_HOPS) {
              truncated = true;
              continue;
            }
            const before = await documentAncestry(row, source);
            if (before.truncated) truncated = true;
            const lives = [row];
            for (const ancestor of before.lives) {
              if (await lifeReadable(ancestor, source, readable)) continue;
              seal(ancestor);
              lives.push(ancestor);
            }
            earlier.push(lives);
          }
        }
      }
      documents = earlier;
    }

    const lives = [...sealed.values()];
    return {
      lives,
      own: new Set(own.map((row) => row.id)),
      paths: [...new Set(lives.map((row) => row.path))],
      truncated,
    };
  }

  async function disableDocument(
    tx: VersionStoreTx,
    input: Parameters<PostgresVersionBackend["disableDocument"]>[1]
  ): ReturnType<PostgresVersionBackend["disableDocument"]> {
    requirePath(input.path);
    await lockWorkspace(tx);
    const tip = await headRow(tx);
    if (tip === null) return null;
    const live = await tx.execute<{
      id: string;
      last_commit_id: string;
      blob_sha256: string;
      byte_size: string | number;
      encoding: StoredEncoding;
    }>(sql`
      SELECT d.id, v.commit_id AS last_commit_id, v.blob_sha256, v.byte_size, v.encoding
        FROM document d
        JOIN document_version v ON v.id = d.head_version_id
       WHERE d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId}
         AND d.deleted_at IS NULL AND d.path = ${input.path}`);
    const row = live.rows[0];
    if (row === undefined) return null;

    // The tip moves by one real commit: the event every derived store and
    // every head-keyed cache, on every replica, already handles (D2).
    const commitId = ulid();
    const seq = tip.seq + 1;
    await tx.execute(sql`
      INSERT INTO workspace_commit
        (id, tenant_id, workspace_id, seq, parent_id, actor_display, actor_email, kind, message, created_at)
      VALUES (${commitId}, ${tenantId}, ${workspaceId}, ${seq}, ${tip.id},
              ${input.author.name}, ${input.author.email}, 'takedown', ${input.message}, ${input.at})`);
    await tx.execute(sql`
      UPDATE document SET deleted_at = ${input.at}, deleted_commit_id = ${commitId}, deleted_seq = ${seq}
       WHERE id = ${row.id}`);
    await opts.commitHook?.documentDeleted(tx, { documentId: row.id, path: input.path, commitId });

    // Every name the document has had (D4), every dead life that could be
    // its earlier self at one of them and every name THAT had (`sealSet`),
    // walked once, here, so every read stays a plain column test.
    const lives = await sealSet(tx, row.id);
    const ids = lives?.lives.map((l) => l.id) ?? [row.id];
    const ancestryTruncated = lives === null ? true : lives.truncated;

    // Immediate foreign keys both ways: the takedown row first, then the stamps.
    await tx.execute(sql`
      INSERT INTO document_takedown
        (id, notice_id, tenant_id, workspace_id, path, status, document_id,
         disabled_commit_id, disabled_at, disabled_by, ancestry_truncated)
      VALUES (${input.takedownId}, ${input.noticeId}, ${tenantId}, ${workspaceId}, ${input.path}, 'active', ${row.id},
              ${commitId}, ${input.at}, ${input.disabledBy}, ${ancestryTruncated})`);
    // A life already sealed by ANOTHER standing takedown (a deleted file
    // restored twice is an ancestor of two documents; a dead life that could
    // be the earlier self of two disabled documents) keeps that stamp: it is
    // sealed either way, and `reinstateDocument` re-stamps what it shares.
    await tx.execute(sql`
      UPDATE document SET takedown_id = ${input.takedownId}
       WHERE tenant_id = ${tenantId} AND workspace_id = ${workspaceId}
         AND id = ANY(${sql.param(ids)}::text[]) AND takedown_id IS NULL`);

    return {
      versionId: commitId,
      documentId: row.id,
      lastVersionId: row.last_commit_id,
      contentId: row.blob_sha256,
      bytes: Number(row.byte_size),
      encoding: row.encoding,
      sealedPaths: lives?.paths ?? [input.path],
      ancestryTruncated,
    };
  }

  async function reinstateDocument(
    tx: VersionStoreTx,
    input: Parameters<PostgresVersionBackend["reinstateDocument"]>[1]
  ): ReturnType<PostgresVersionBackend["reinstateDocument"]> {
    const hook = opts.commitHook;
    // As `commit` does for a staged file (#1558): the read-back below opens a
    // blob with the workspace lock held, and a cold key cache would make that
    // a second pool checkout under the lock. Warm the tenant's keys first.
    if (hook !== undefined) await blobs.warmKeys(tenantId);
    await lockWorkspace(tx);
    const tip = await headRow(tx);
    const standing = await tx.execute<{ path: string; document_id: string }>(sql`
      SELECT path, document_id FROM document_takedown
       WHERE id = ${input.takedownId} AND tenant_id = ${tenantId} AND workspace_id = ${workspaceId}
         AND status = 'active'
       FOR UPDATE`);
    const takedown = standing.rows[0];
    if (takedown === undefined || tip === null) return { ok: false, reason: "not_active" };
    const { path } = takedown;

    // The document's final version: what comes back, by address.
    const final = await tx.execute<{
      last_commit_id: string;
      blob_sha256: string;
      byte_size: string | number;
      encoding: StoredEncoding;
    }>(sql`
      SELECT v.commit_id AS last_commit_id, v.blob_sha256, v.byte_size, v.encoding
        FROM document d
        JOIN document_version v ON v.id = d.head_version_id
       WHERE d.id = ${takedown.document_id} AND d.tenant_id = ${tenantId} AND d.workspace_id = ${workspaceId}`);
    const last = final.rows[0];
    if (last === undefined) return { ok: false, reason: "not_active" };

    // The only refusal (D11): the name cannot be taken back. The pure checks
    // a create at the path runs (`BackendDocStore.refusedCreateDetail`),
    // against the names live now; the hold kept the exact name free.
    const liveNames = (
      await tx.execute<{ path: string }>(sql`
        SELECT path FROM document
         WHERE tenant_id = ${tenantId} AND workspace_id = ${workspaceId} AND deleted_at IS NULL`)
    ).rows.map((r) => r.path);
    const conflict = liveNames.includes(path)
      ? `"${path}" already exists`
      : (fileFolderCollisionReason(path, pathKindsIn(liveNames)) ?? foldTwinReason(path, liveNames));
    if (conflict !== null) return { ok: false, reason: "name_conflict", detail: conflict };

    const cleared = await tx.execute<{ id: string }>(sql`
      UPDATE document SET takedown_id = NULL
       WHERE tenant_id = ${tenantId} AND workspace_id = ${workspaceId} AND takedown_id = ${input.takedownId}
      RETURNING id`);

    const commitId = ulid();
    const seq = tip.seq + 1;
    await tx.execute(sql`
      INSERT INTO workspace_commit
        (id, tenant_id, workspace_id, seq, parent_id, actor_display, actor_email, kind, message, created_at)
      VALUES (${commitId}, ${tenantId}, ${workspaceId}, ${seq}, ${tip.id},
              ${input.author.name}, ${input.author.email}, 'rollback',
              ${restoreCommitMessage(path, last.last_commit_id)}, ${input.at})`);
    // A new life over the same blob, as a restore of a deleted file writes
    // (`life-readability.ts` reads it as the restore of the life the takedown
    // ended: a `rollback`-kind row whose first bytes are that life's final ones).
    const documentId = ulid();
    const versionId = ulid();
    await tx.execute(sql`
      INSERT INTO document (id, tenant_id, workspace_id, path, head_version_id, created_commit_id, created_seq)
      VALUES (${documentId}, ${tenantId}, ${workspaceId}, ${path}, NULL, ${commitId}, ${seq})`);
    await tx.execute(sql`
      INSERT INTO document_version
        (id, tenant_id, workspace_id, document_id, commit_id, commit_seq, parent_version_id,
         blob_sha256, byte_size, encoding, path_at_version, created_at)
      VALUES (${versionId}, ${tenantId}, ${workspaceId}, ${documentId}, ${commitId}, ${seq}, NULL,
              ${last.blob_sha256}, ${Number(last.byte_size)}, ${last.encoding}, ${path}, ${input.at})`);
    await tx.execute(sql`UPDATE document SET head_version_id = ${versionId} WHERE id = ${documentId}`);
    if (hook !== undefined) {
      // The derived index gets the document back exactly as `commit` hands it
      // a staged one: its bytes when the hook reads them, empty otherwise.
      const wanted = hook.wantsContent === undefined || hook.wantsContent(path);
      const bytes = wanted ? await blobs.read(tenantId, last.blob_sha256, { cache: false }) : Buffer.alloc(0);
      await hook.documentWritten(tx, {
        documentId,
        path,
        content: wanted ? toFileContent(bytes) : new Uint8Array(0),
        bytes,
        encoding: last.encoding,
        commitId,
      });
    }

    // Lifted: the status change releases the hold in this same transaction.
    await tx.execute(sql`
      UPDATE document_takedown
         SET status = 'lifted', lifted_commit_id = ${commitId}, lifted_at = ${input.at},
             lifted_by = ${input.liftedBy}, lift_reason = ${input.liftReason}
       WHERE id = ${input.takedownId}`);

    // A life this takedown had stamped may also be in the seal set of a
    // document ANOTHER standing takedown disabled (see `disableDocument`): it
    // must stay sealed until that one is lifted too. Only an EARLIER life can
    // be shared (the row a takedown ended is its own), so a takedown that
    // stamped one row asks nothing here. The other's set is read now, with
    // this restore's new row in place, so a life that again leads to the
    // restored document is not sealed by name. And a restore leaves no stamp
    // that was not there before it: ONLY a row this restore just cleared is
    // stamped again, and only one the other takedown could have stamped at
    // its own disable — a row of its document's ancestry, or one that had
    // already ENDED before its disabled commit. (`sealSet`'s by-name rule
    // takes nothing that ended later; the test is repeated here because this
    // is the one place a stamp is written long after the act it belongs to.)
    const clearedIds = new Set(cleared.rows.map((r) => r.id));
    const others =
      cleared.rows.length <= 1
        ? []
        : (
            await tx.execute<{ id: string; document_id: string; disabled_seq: string | number }>(sql`
              SELECT t.id, t.document_id, c.seq AS disabled_seq
                FROM document_takedown t
                JOIN workspace_commit c ON c.id = t.disabled_commit_id
               WHERE t.tenant_id = ${tenantId} AND t.workspace_id = ${workspaceId} AND t.status = 'active'
               ORDER BY t.disabled_at, t.id`)
          ).rows;
    for (const other of others) {
      if (clearedIds.size === 0) break;
      const set = await sealSet(tx, other.document_id);
      if (set === null) continue;
      const disabledSeq = Number(other.disabled_seq);
      const shared = set.lives
        .filter(
          (l) =>
            clearedIds.has(l.id) && (set.own.has(l.id) || (l.deletedSeq !== null && l.deletedSeq < disabledSeq))
        )
        .map((l) => l.id);
      if (shared.length === 0) continue;
      await tx.execute(sql`
        UPDATE document SET takedown_id = ${other.id}
         WHERE tenant_id = ${tenantId} AND workspace_id = ${workspaceId}
           AND id = ANY(${sql.param(shared)}::text[]) AND takedown_id IS NULL`);
      for (const id of shared) clearedIds.delete(id);
    }

    return { ok: true, versionId: commitId, path };
  }

  return {
    tenantId,
    workspaceId,
    commitHook: opts.commitHook ?? null,
    resolveVersionToken,
    commit,
    stageBlob,
    head,
    log,
    ancestorWithin,
    diff,
    pathOidAt,
    readFile,
    blobOids,
    blobEntries,
    readBlob,
    snapshot,
    parentOf,
    versionsOf,
    tombstones,
    unreadableVersions,
    unreadablePathsAt,
    pathWall,
    renamedFrom,
    disabledPaths,
    purgeCandidate,
    disableDocument,
    reinstateDocument,
  };
}
