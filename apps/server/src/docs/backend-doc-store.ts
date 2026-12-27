// ---------------------------------------------------------------------------
// BackendDocStore (CWEB-002/004, ADR-014 decision 2): the DocStore
// implementation over a VersionBackend — the cloud host serves documents
// straight from the sync store's encrypted bare repos, no disk
// materialization.
//
// Read slice (CWEB-002): list / read / readVersion / history serve from
// backend.snapshot / readFile / head / log against the sync ref ("main", the
// same ref send-delta advances).
//
// Cost discipline (issue #235): a request touches only the blobs it needs.
// Every tree read here — the cached read slice and rename's in-section read —
// is the DOC-SURFACE tree (`isDocSurfacePath`: registered document formats,
// so never an image asset), and every single-document read (an asset, a
// historical version, the write CAS's base) is ONE blob through
// `readFileAt`. Materializing a whole tree to read one file is the bug this
// file no longer has; do not reintroduce it on a new path.
//
// Write slice (CWEB-004): save / markers / approvals / rollback / rename are
// one story — read the target at the tip (one blob, issue #497), run the
// SHARED content transform (@draftmesh/engine/docs/marker-ops, rename-ops —
// the same code the fs implementation runs, not a fork), CAS-check the
// caller's base against the tip with the fs write path's per-document
// leniency, then `backend.commit` on "main". There is NO capture pipeline here: commit IS the whole
// persistence story (nothing from the fs impl's disk↔git bridging leaks in).
//
// Concurrency (ADR-014 decision 5; wave D, specs/version-store-design.md
// D4): there is no in-process lock. Every write's critical
// section reads the tip and the documents it touches, decides, and commits
// with `expectedDocuments` = the content hash of each touched path as it read
// it (null for absent). The backend serialises the commit itself (the version
// store under its per-workspace Postgres advisory lock, the git adapter under
// a per-repository commit chain) and, under that lock, refuses one whose
// documents moved (`document_moved`). So the per-document gate is a
// compare-and-set across instances: a write that raced a commit to ANOTHER
// document lands untouched (on top of it), and one that raced a commit to
// THIS document gets the ordinary per-document 412 — the moved document IS
// the staleness the gate reports. A write judged against the WHOLE tree also
// passes `expectedHead` (any commit since its read refuses it, `head_moved`):
// rename (`base === tip`), a save that CREATES its path and an import (the
// create-time case/accent fold and file/folder checks scan every name).
// An edit that creates no path keeps the per-document gate alone, and is
// never re-run: its refusal is the 412. A create or an import refused
// `head_moved` IS re-run (head-moved-retry.ts) — the whole section, against
// the new tip, under a wall-time budget — because a commit to an unrelated
// document must not refuse it; rename is not (its `base === tip` gate would
// refuse every re-run).
//
// Wire discipline: all success/error shapes must stay byte-compatible with
// FsDocStore's (the same web stores render both hosts).
//
// Multi-server constraint (ADR-014 decision 6): the store object itself holds
// no state that outlives ONE REQUEST, so nothing on this object is shared
// across callers or servers.
//
// The one piece of shared state the read surface uses is the process-scope tip
// snapshot cache (tip-snapshot-cache.ts), and it is multi-server safe by
// construction: HEAD IS ALWAYS RESOLVED LIVE, and only the snapshot BODY is
// cached, keyed by (workspaceId, that resolved oid). A peer instance's write
// moves the ref, so the next resolve returns a new oid and the old entry is
// unreachable — a stale entry can waste memory, never be served. It serves
// the WORKSPACE-wide readers (list, the pinned sweeps behind searchDocs and
// sweepMarkers, and the web client's page drain), which uncached were O(N)
// full-tree decrypts. See `readTipSnapshot`. A single-document `read` does
// not touch it (issue #1039): every commit keys a new tip, so the first
// document read after one paid the whole tree to answer for one blob.
//
// Write cost (issue #497): a locked mutation reads ONE blob — the target, at
// the head resolved inside the critical section — never the workspace tree;
// only rename (which must scan referrers) reads a tree, through the same
// cache under that section's oid. `commitVersion` then WRITES THROUGH to the
// cache instead of evicting, and the audit insert runs after the critical
// section. Before, every write paid two full-tree decrypts (one in the
// section, one on the next read).
// ---------------------------------------------------------------------------

import { textContentHash } from "@draftmesh/engine/docs/content-hash";
import { createHash } from "node:crypto";
import * as posixPath from "node:path/posix";
import {
  docFormatForPath,
  formatDescriptorForPath,
  isKnownDocPath,
  isRefusedSyncLocation,
  isSafeRelativePath,
  isSafeStoredPath,
  REFUSED_LOCATION_REASON,
  refusedNewPaths,
  backslashPathReason,
  fileFolderCollisionReason,
  pathKindsIn,
  isSyncableAssetPath,
  isWritableAssetPath,
  maxDocBytesForPath,
  validateDocContentForSave,
  assetContentTypeForPath,
  sniffImageContentType,
} from "@draftmesh/contracts";
import { isWorkspaceExportPath } from "@draftmesh/engine/export/workspace-archive";
import { importTooLargeDetail, isImportablePath, judgeImportContent } from "@draftmesh/engine/export/import-content";
import type { ApprovalPayload, DocListItem, DocListPage, StaleReason } from "@draftmesh/contracts";
import { parseMarkers, type Annotation } from "@draftmesh/contracts";
import {
  isBlobLockBusy,
  isWorkspaceLockBusy,
  isDocumentMoved,
  isHeadMoved,
  isPathDisabled,
  isSourceErased,
  isStagedBlobErased,
  isStorePathRefused,
  isWorkspaceGone,
} from "@draftmesh/engine/version/backend";
import type {
  CommitInput,
  FileContent,
  StagedBlob,
  Tombstone,
  TombstonePage,
  VersionBackend,
  WorkspaceCommitKind,
} from "@draftmesh/engine/version/backend";
import { contentByteLength, contentBytes, contentEquals } from "@draftmesh/engine/version/file-content";
import type { CommitAuditOptions, CommitAuditSink, RestoreOutcome } from "@draftmesh/engine/version/commit-audit";
import type { DecidedSuggestion, MintedMarker } from "./commit-receipts.js";
import { InvalidCursorError } from "@draftmesh/engine/version/backend";
import type { PathWall } from "@draftmesh/engine/version/life-readability";
import {
  derivePrincipalKind,
  docVersionIds,
  latestVersionOf,
  loadVersionHistory,
  VERSION_NUMBERING_BUDGET,
} from "@draftmesh/engine/history/version-history";
import type {
  VersionHistoryDeleted,
  VersionHistoryItem,
  VersionHistoryPage,
} from "@draftmesh/engine/history/version-history";
import { restoreCommitMessage } from "@draftmesh/engine/docs/decision-commit-messages";
import { buildBinaryReadResult, buildReadResult } from "@draftmesh/engine/docs/read-result";
import { warmAnchoredBlocks } from "@draftmesh/engine/docs/anchored-block";
import { warmPlacementOutline } from "@draftmesh/engine/docs/placement-outline";
import { blockTableWorkerEnabled } from "@draftmesh/engine/docs/block-table-pool";
import { resolveSaveContent, unsavableDocPathDetail } from "@draftmesh/engine/docs/save-content";
import { resolveAuthorStamp, markerAuthorInput } from "@draftmesh/engine/docs/author-stamp";
import { introducedApprovals, restampIntroducedMarkers } from "@draftmesh/engine/docs/restamp-markers";
import { reanchorTableRowMarkers, type ReanchoredMarker } from "@draftmesh/engine/docs/table-row-reanchor";
import { outdatedBySave } from "@draftmesh/engine/docs/outdated-by-save";
import type { AuthorInput, AuthorStamp } from "@draftmesh/engine/docs/author-stamp";
import {
  computeAddMarker,
  listPlacementQuery,
  computeApproval,
  computeDecideSuggestion,
  computePatchMarker,
} from "@draftmesh/engine/docs/marker-ops";
import { hasMarkdownExt, processReferrerContent } from "@draftmesh/engine/docs/rename-ops";
import { resolveFilterPeers, sweepMarkers } from "@draftmesh/engine/docs/marker-query";
import type { FilterPeerResolver } from "@draftmesh/engine/docs/marker-query";
import { textContentKey } from "@draftmesh/engine/docs/sweep-reads";
import type {
  DeletedFileItem,
  DocPageQuery,
  RemoveResult,
  DocPrincipal,
  DocError,
  DocReadOptions,
  DocResult,
  DocStore,
  ImportFileSkipReason,
  ImportFilesInput,
  ImportFilesResult,
  ReadResult,
  RenameResult,
  SweepListItem,
  WorkspaceSnapshot,
} from "@draftmesh/engine/docs/doc-store";
import { increment, record } from "@draftmesh/platform/obs/metrics";
import { phaseClock, recordPhase, timePhase, timePhaseSync } from "@draftmesh/platform/obs/request-phases";
import { readFileAt } from "@draftmesh/engine/version/read-file";
import { evictTipSnapshots, isDocSurfacePath, readDocTipSnapshot, writeThroughTipSnapshots } from "./tip-snapshot-cache.js";
import { readDocTipOids } from "./tip-oid-cache.js";
import { DEFAULT_HEAD_MOVED_RETRY_BUDGET_MS, retryOnHeadMoved } from "./head-moved-retry.js";
import type { HeadMovedRetryStats } from "./head-moved-retry.js";

/** The sync store's tracking ref — the same ref /sync/send-delta advances. */
const SYNC_REF = "main";
/** A legacy git oid's shape: the only version token `version_alias` maps (wave C D11). */
const LEGACY_VERSION_TOKEN = /^[0-9a-f]{40}$/;

/** The fs capture pipeline's default commit message — kept for history parity. */
const DEFAULT_COMMIT_MESSAGE = "auto: save";

/**
 * Issue #887 spec D10.2: what the cloud host knows about the approver that the
 * engine's `DocPrincipal` does not carry — the seat they hold AT APPROVAL TIME.
 * Resolved by the hosted resolver alone (a `user` on a Reviewer seat, homed
 * in the document's owning tenant) and handed to `computeApproval`, which
 * writes `seat: "reviewer"` into the approval payload. Absent for everyone
 * else: an unstamped approval is an author's (D10.3).
 */
export interface BackendApprovalOptions {
  seat?: "reviewer";
}

/**
 * The backend store's own shape: a `DocStore` whose `recordApproval` takes the
 * optional per-call `BackendApprovalOptions` above. Still assignable to
 * `DocStore` — the extra parameter is optional — so every other consumer is
 * unchanged; only the cloud composition's innermost wrapper passes it.
 */
export interface BackendDocStore extends DocStore {
  recordApproval(
    path: Parameters<DocStore["recordApproval"]>[0],
    input: Parameters<DocStore["recordApproval"]>[1],
    principal: Parameters<DocStore["recordApproval"]>[2],
    approval?: BackendApprovalOptions
  ): ReturnType<DocStore["recordApproval"]>;
}

export interface BackendDocStoreOptions {
  backend: VersionBackend;
  maxDocumentBytes: number;
  /**
   * Wave D (D4): the wall time a create or an import may spend re-running its
   * critical section after a `head_moved` refusal (head-moved-retry.ts)
   * before it answers 412. Default 15 s. Edits never re-run.
   */
  createRetryBudgetMs?: number;
  /** The workspace row id (`ws.id`). */
  workspaceId: string;
  /**
   * PER-REQUEST audit sink (CWEB-003): built by the cloud resolver with the
   * verified session's principal row id + tenant id, so every audited doc
   * mutation lands with real per-user attribution (never a per-process
   * device identity or null tenant). Consumed by the write slice's
   * doc.commit / doc.rollback records. Best-effort, mirroring the fs
   * capture pipeline: an audit failure never fails the write.
   */
  audit: CommitAuditSink;
  /**
   * Commit author for write ops that carry no per-call principal on the
   * DocStore seam (rollback, rename). The cloud resolver passes the session
   * principal in the sync push path's author shape
   * (`{ name: display, email: `${principalRowId}@draftmesh.internal` }`) so
   * those versions are attributed like a push from the same user. Its EMAIL
   * is also what the session principal's own per-call writes stamp — see
   * `sessionPrincipalId`.
   */
  fallbackCommitAuthor: { name: string; email: string };
  /**
   * The seam principalId (`x-dm-principal-id`, the WorkOS user id) of the
   * verified session this store was resolved for (issue #273). A write whose
   * author resolves to THIS per-call principal on the principal-fallback path
   * — an ordinary save, a marker, an approval — is committed under
   * `fallbackCommitAuthor`'s `<principalRowId>@draftmesh.internal` address
   * instead of the principal's real email, so it classifies as a verified
   * `account` exactly like a sync push or a rollback from the same person.
   * The real email must not land in the author line: `deriveAttribution`
   * refuses, correctly, to manufacture an account badge from one, which is
   * how every signed-in member's own approval read `self-asserted` under a
   * footer promising the opposite.
   *
   * Gated on the per-call id rather than applied to every fallback so a
   * guest (`gl_…`, minted by the guest service over the owner's store) keeps
   * its own `@draftmesh.local` stamp, and a supplied author (the agent path)
   * is never touched. Omitted → the pre-#273 shape, which is what the
   * contract suite and every non-session caller still see.
   */
  sessionPrincipalId?: string;
  /**
   * Every OTHER id the session principal is known by on this host (issue
   * #274): the principal ROW id, which the picker's roster (`/mentionables`)
   * addresses a sign-off request by, beside the WorkOS user id the session
   * stamps with. Read by the two places that ask "is this addressed to me?"
   * — the markers query's "me" filter and `computeApproval`'s request
   * auto-close — for the caller whose id is `sessionPrincipalId`, so a
   * request the inbox shows as "asked you" is one a decision closes, and
   * both agree with the addressee door (the hosted resolver hands the same set
   * to `addresseeApprovalStore`). Never stamped: a decision record carries
   * the session id alone. Omitted → the stamp id is the only id, as on the
   * local daemon.
   */
  sessionPrincipalAliases?: readonly string[];
  /**
   * Issue #1176: every OTHER id the host knows the principal or agent an
   * EXPLICIT markers-query filter (`assignedTo` / `mentions`, never "me")
   * names by — a person's WorkOS id and principal ROW id, an agent's registry
   * id and principal id. Keyed on the filter's NAMED id, never the caller: an
   * agent asking about a person expands the same way the person would.
   * Filtering only — it narrows markers the caller can already read and grants
   * no access; nothing else reads it. Omitted for non-request stores (and then
   * an explicit filter matches exactly, as before).
   */
  filterIdPeers?: FilterPeerResolver;
  /**
   * Commit COMMITTER for every version this store writes (AGENT-004, the cloud
   * half of AGENT-002.1's operator-attribution rule): the author stays the
   * ACTING identity — an agent connector, a supplied human author, or the
   * session principal — while the committer is the OPERATOR whose credential
   * the write landed through.
   *
   * Set only by the OAuth-on-behalf posture, where the two genuinely differ (a
   * connector authors, a human operates). Omitted everywhere else — including a
   * registered-agent session, which has no human operator at all (ADR-016 §3b:
   * committer == author, accountability rides the registry) and every ordinary
   * cookie session, where author and committer are the same person anyway. When
   * omitted the commit shape is byte-for-byte what it was before this field
   * existed.
   */
  commitCommitter?: { name: string; email: string };
  /**
   * CWEB-005: commit-triggered event hook (ADR-014 decision 7) — called
   * synchronously after each accepted backend.commit (save, marker family,
   * approvals, rollback, rename), still inside the write's critical section,
   * with the new versionId and every touched path. Never called for no-ops
   * or rejected writes. Fire-and-forget — a hook failure never fails the
   * write.
   *
   * `createdPaths` / `deletedPaths` are SUBSETS of `paths`, added for
   * doc-connected agents (2026-08-09): a subscription's `doc.created` vs
   * `doc.updated` is decided by whether the path existed BEFORE the commit,
   * and this is the only layer that still knows. Both are always supplied
   * (empty, not absent, when the write created and deleted nothing) so a new
   * write path cannot omit the distinction by accident.
   */
  onCommit?: (commit: {
    versionId: string;
    paths: string[];
    createdPaths: string[];
    deletedPaths: string[];
    /**
     * Issue #226: the markers THIS commit's own transform minted — the
     * receipt the decision audit tap classifies "verified" on. Always
     * supplied (empty, not absent, on every non-mint write), the same
     * discipline as `createdPaths`: a new write path cannot omit the
     * distinction by accident, and a plain `save` provably carries none.
     */
    mintedMarkers: MintedMarker[];
    /**
     * Issue #275: the suggestions THIS commit's own transform decided — the
     * receipt the decision audit tap writes `suggestion.accepted` /
     * `suggestion.rejected` from. Same discipline as `mintedMarkers`: always
     * supplied, empty on every write that is not a decide.
     */
    decidedSuggestions: DecidedSuggestion[];
    /**
     * Issue #1073 D2: the content bytes this commit wrote (0 for a delete),
     * for the storage meter's write-through estimate.
     */
    writtenBytes?: number;
  }) => void;
  /**
   * Issue #1648 (specs/document-delete-design.md D6, D22): answer a write
   * against a DELETED file with `staleReason: "document_deleted"` instead of
   * `document_moved`. DEFAULT OFF, and off it changes nothing: every refusal
   * is today's `document_moved` (which the doors, the copy and the stale-mover
   * wrapper all know). U4 turns it on with `DRAFTMESH_DOCUMENT_DELETE`, once
   * the doors carry the new reason's copy and mover. Which callers may tell a
   * deleted path from a moved one is U2/U3's decision: the two answers differ,
   * so the reason is an existence oracle for a deleted path.
   *
   * U3: a function is the hosted resolver's per-caller decision (only callers
   * allowed to read deleted files, and only with the deployment switch on),
   * asked at most once per store and only on a refusal that could carry the
   * new reason. A throw reads as off.
   */
  documentDeletedReason?: boolean | (() => Promise<boolean>);
  /**
   * Issue #1648 (spec D18): the audit action `remove` records. Absent →
   * `doc.commit` (a memory Reject or Retract, unchanged); the hosted resolver
   * sets `doc.deleted` on a store resolved for a person's `delete`.
   */
  removeAuditAction?: "doc.deleted";
  /**
   * Issue #1648: the commit author of a delete (`remove`) and a restore
   * (`restoreDeleted`), which carry no per-call principal on the seam. The
   * hosted resolver sets it for a person's API token to the token's own stamp
   * (`<name> (API token)` at `apitoken-<id>@draftmesh.agent`), so a token's
   * delete and restore read in History and the deleted list as its saves do:
   * the token authors, the person commits (`commitCommitter`). Absent →
   * `fallbackCommitAuthor`, as before.
   */
  deleteRestoreCommitAuthor?: { name: string; email: string };
  /**
   * Issue #1648 (spec D22): the store half of the deployment switch. On, the
   * Free history window counts from a DELETE (D15: a deleted file's final
   * version stays readable while its delete is inside the window, and History's
   * `deleted` block is withheld once the delete is outside it). Absent (every
   * store until the switch is on, and every internal store), the window
   * behaves exactly as before #1648.
   */
  documentDelete?: true;
  /**
   * Issue #1648 (spec D21, switch on): told, after an import commits, the
   * paths it CREATED — the composition drops any ownership row a deleted file
   * left there. Best-effort, after the lock.
   */
  onImportCreated?: (paths: readonly string[]) => Promise<void>;
  /**
   * Issue #1648 (specs/document-delete-design.md D10, D11, §5 item 3): may
   * THIS store's caller read across a delete? DEFAULT ON (absent or `true`),
   * so every internal reader is unchanged. The hosted resolver turns it off
   * for every caller outside the set allowed to read deleted files (people
   * who could restore them, and auditors).
   *
   * Off, a version whose DOCUMENT has since been deleted — followed through
   * every rename and restore, not by path name (`VersionBackend.
   * pathWall`, `life-readability.ts`) — is withheld from `history`,
   * `versionIds`, `readVersion` and `rollback` (`not_found`, exactly as a
   * version that never existed), and from a past-version `exportSnapshot`; so
   * a deleted document reads as never existing under every name it had, and a
   * re-created path shows only its current life. History's `deleted` block is
   * never set. A plain rename of a live document, or a restored one, walls
   * nothing.
   *
   * A function is asked at most once per store, FIRST on every walled read
   * (#1648 B-1): a caller it admits pays nothing more, and for anyone else
   * the cost of a read cannot depend on whether the path has a delete in
   * its past. A throw reads as `false` (fail closed).
   */
  tombstoneReads?: boolean | (() => Promise<boolean>);
}

/** Issue #1648: nothing walled. */
const EMPTY_SET: ReadonlySet<string> = new Set<string>();

/** The version store's typed miss (an unknown ref or version id). */
function isGitNotFound(err: unknown): boolean {
  return (err as { code?: string })?.code === "NotFoundError";
}

/**
 * Wave D (D4): the backend refused the commit's compare-and-set — a document
 * the section decided against moved (`document_moved`), or, for a write
 * judged against the whole tree (rename, a create, an import), the tip did
 * (`head_moved`). Every write site
 * rethrows it so `lockedWrite` alone maps it to the 412.
 *
 * Issue #1713: also the backend's refusal to CREATE a name a copyright
 * takedown holds (`path_disabled`), which `lockedWrite` alone maps to
 * `path_refused`.
 *
 * Issue #1708: and its refusal to name a staged blob an erasure deleted
 * under an import (`staged_blob_erased`), which `lockedWrite` alone maps to
 * the 412 with `STAGED_BLOB_ERASED_DETAIL`; its refusal of a restore or a
 * rollback whose source version a purge erased under it (`source_erased`),
 * which `lockedWrite` alone maps to `not_found`; and its refusal of a commit
 * that waited out an erasure's hold on the account's blob lock
 * (`blob_lock_busy`), which `lockedWrite` alone maps to the retryable
 * `rate_limited` with `ERASURE_BUSY_DETAIL`; and of one that waited its bound
 * for the workspace's write lock behind such commits (`workspace_lock_busy`),
 * which `lockedWrite` alone maps to `rate_limited` with
 * `WORKSPACE_BUSY_DETAIL`.
 *
 * Issue #1709: and its refusal of a commit to a workspace that was deleted
 * under the write (`workspace_gone`), which `lockedWrite` alone maps to
 * `not_found`.
 */
function isWriteRefused(err: unknown): boolean {
  return (
    isDocumentMoved(err) ||
    isHeadMoved(err) ||
    isPathDisabled(err) ||
    isStorePathRefused(err) ||
    isStagedBlobErased(err) ||
    isSourceErased(err) ||
    isBlobLockBusy(err) ||
    isWorkspaceLockBusy(err) ||
    isWorkspaceGone(err)
  );
}

/**
 * Issue #1708 (specs/self-serve-purge-design.md §4.3): the detail a write
 * carries when it could not get the account's blob lock in time because an
 * erasure was removing stored bytes and the object store was slow. Nothing
 * was written and nothing is wrong with the request: the wire's retryable
 * `rate_limited` (429), never a 500. It says nothing of what is being erased.
 */
export const ERASURE_BUSY_DETAIL =
  "DraftMesh is busy removing erased files from this account. Nothing was saved; try again in a moment.";

/**
 * Issue #1708 (§4.3): the detail a write carries when it could not get its
 * workspace's write lock in time: the writes ahead of it were themselves held
 * up (waiting out an erasure on a slow object store, or one very long write).
 * It cannot know which, so it names neither. Nothing was written and nothing
 * is wrong with the request: the wire's retryable `rate_limited` (429), where
 * this wait used to end in the pool's statement timeout (a 500).
 */
export const WORKSPACE_BUSY_DETAIL =
  "This workspace is busy with other changes. Nothing was saved; try again in a moment.";

/**
 * Issue #1708 (specs/self-serve-purge-design.md §4.3): the detail an import
 * carries when a file it had stored was erased before its commit — bytes
 * identical to a version being purged in the same account in the same
 * seconds. Nothing landed; the import no longer holds the bytes, so it is
 * run again. It says nothing of what was erased or where.
 */
export const STAGED_BLOB_ERASED_DETAIL =
  "A file in this import was being erased at the same moment. Run the import again.";

/**
 * Issue #1713 (specs/copyright-takedown-disable-design.md D5, D19): the detail
 * a create refused by a copyright takedown's hold carries — a save with no
 * base, a rename onto the name, an import, a restore of an older deleted file
 * there. One sentence for every caller, on the wire's existing `path_refused`.
 */
export const PATH_UNAVAILABLE_DETAIL = "A document that is unavailable holds this name. Choose another name.";

/**
 * One file an import admitted before its section (#1506, D14): the address of
 * the blob the backend already stored and its byte length, or — on a backend
 * without `stageBlob` — the content itself, as before.
 */
type AdmittedImport = ({ staged: StagedBlob; byteLength: number } | { content: FileContent }) & {
  /** The file's markers, kept only for a caller whose writes are guarded (`DocPrincipal.writeGuard`). */
  markers?: readonly Annotation[];
};

/** The markers a document's content holds; none for bytes, a missing file or a format without markers. */
function markersIn(path: string, content: FileContent | undefined): readonly Annotation[] {
  return typeof content === "string" && formatDescriptorForPath(path)?.supportsMarkers === true
    ? parseMarkers(content).annotations
    : [];
}

/** The host's refusal of a whole-content write (`DocPrincipal.writeGuard`), or null. Call it under the lock. */
function guardedWrite(
  principal: DocPrincipal,
  path: string,
  before: FileContent | undefined,
  after: FileContent
): DocError | null {
  return principal.writeGuard?.(path, markersIn(path, before), markersIn(path, after)) ?? null;
}

/**
 * Files an import reads and stages at once (#1506). Small on purpose: each
 * one in flight holds up to its class's byte cap, and a staging write is an
 * object-store round trip worth overlapping, not a batch worth holding.
 */
const IMPORT_FILES_IN_FLIGHT = 4;

/**
 * Rounds an import spends re-judging paths its pre-check refused only because
 * of another file that its content then kept out (#1506). One frees the
 * ordinary case; a chain longer than this is a crafted archive, and the
 * pre-check's refusal stands for the rest.
 */
const IMPORT_RESCUE_ROUNDS = 4;

/**
 * `fn` over `items` with at most `limit` in flight; results in input order.
 * The first rejection rejects the whole — but only once EVERY worker has
 * settled (#1506): nothing `fn` started may still be running when this
 * returns or throws. After a failure no new item starts, and `fn` is handed
 * `stopped` so an item already in flight can skip its remaining steps.
 */
async function mapInOrder<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, stopped: () => boolean) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  // A holder, not a `let`: the workers assign it from closures.
  const state: { failure: { err: unknown } | null } = { failure: null };
  const stopped = (): boolean => state.failure !== null;
  const worker = async (): Promise<void> => {
    while (state.failure === null && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!, stopped);
      } catch (err) {
        state.failure ??= { err };
      }
    }
  };
  // Workers never reject, so this waits for every one of them.
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (state.failure !== null) throw state.failure.err;
  return out;
}

/**
 * A throw from an import source's own `read()` (#1506): the caller's failure
 * — the route throws one when its client hangs up — carried out of the pass
 * so `importFiles` rethrows `cause` as it was, never as the store's 500.
 */
class CallerReadFailed {
  constructor(readonly cause: unknown) {}
}

/** Thrown by an import item that saw the pass already failed; never surfaces. */
const IMPORT_PASS_STOPPED = Symbol("import pass stopped");

/**
 * Which of `candidates` an import may write against a tree holding `names`
 * (#1506): the create-time checks `save` runs per path — a file/folder
 * collision, a refused new path (case/accent fold, a refused name) — over the
 * whole batch at once. `candidates` are unique, in batch order; one that
 * `names` already holds is an overwrite and is never refused. The collision
 * check runs against the tree PLUS every candidate admitted before it:
 * "notes.md" and "notes.md/a.md" in one archive collide with each other.
 *
 * ONE decision for both callers: the pre-check over the listing (before
 * anything is read, so a refusal known from the names costs no read and no
 * staged blob) and the section over what it is about to commit (which
 * decides races). `created` is what the batch would create, after refusals.
 */
function decideImportCreates(
  candidates: readonly string[],
  names: readonly string[]
): { created: string[]; refused: Map<string, string> } {
  const existing = new Set(names);
  const refused = new Map<string, string>();
  const created: string[] = [];
  // The file and folder sets grow incrementally — rebuilding them per path
  // made a 20k-file import a minute of blocked event loop.
  const fileNames = new Set<string>(names);
  const folderNames = new Set<string>();
  const ancestorsOf = (p: string): string[] => {
    const out: string[] = [];
    let idx = p.indexOf("/");
    while (idx !== -1) {
      out.push(p.slice(0, idx));
      idx = p.indexOf("/", idx + 1);
    }
    return out;
  };
  for (const name of names) for (const folder of ancestorsOf(name)) folderNames.add(folder);
  const kindOf = (prefix: string): "file" | "folder" | "absent" =>
    fileNames.has(prefix) ? "file" : folderNames.has(prefix) ? "folder" : "absent";
  for (const path of candidates) {
    if (existing.has(path)) continue;
    const collision = fileFolderCollisionReason(path, kindOf);
    if (collision !== null) {
      refused.set(path, collision);
      continue;
    }
    fileNames.add(path);
    for (const folder of ancestorsOf(path)) folderNames.add(folder);
    created.push(path);
  }
  for (const [path, reason] of refusedNewPaths(created, names)) refused.set(path, reason);
  return { created: created.filter((p) => !refused.has(p)), refused };
}

/**
 * What a stale write answers (D4; issue #1582): `precondition_failed`, plus
 * why (`staleReason`), the workspace head it was judged against
 * (`currentVersionId`, omitted when unknown) and, on `document_moved`, the
 * document it is about (`stalePath`). `stalePath` is internal, like `cause`,
 * and is set NON-ENUMERABLE so no spread, `toEqual` or `JSON.stringify` of
 * the error can carry it anywhere; the hosted resolver's `withStaleMover`
 * reads it to look the mover up in the caller's own History. This store
 * never sets `movedBy`.
 */
function staleRefusal(
  staleReason: StaleReason | undefined,
  currentVersionId: string | null | undefined,
  stalePath?: string,
  isNewerThanBase?: (versionId: string) => Promise<boolean>
): { ok: false; error: DocError } {
  const error: DocError = { code: "precondition_failed" };
  if (staleReason !== undefined) error.staleReason = staleReason;
  if (typeof currentVersionId === "string" && currentVersionId !== "") error.currentVersionId = currentVersionId;
  // #1648: a `document_deleted` names its path the same way, so the hosted
  // resolver can name who deleted it to a caller allowed to know.
  if ((staleReason === "document_moved" || staleReason === "document_deleted") && stalePath !== undefined) {
    Object.defineProperty(error, "stalePath", { value: stalePath, enumerable: false, writable: false, configurable: true });
    // Issue #1582: how the mover wrapper places a History row against the
    // caller's base. Internal and non-enumerable, like `stalePath`.
    if (isNewerThanBase !== undefined) {
      Object.defineProperty(error, "isNewerThanBase", {
        value: isNewerThanBase,
        enumerable: false,
        writable: false,
        configurable: true,
      });
    }
  }
  return { ok: false, error };
}

/**
 * Issue #1582: how far back a mover is placed against the caller's base, in
 * commits. On the version store the check is one seq comparison whatever the
 * distance; on git it is a bounded walk. A base further back than this is not
 * placed, so no mover is named (fail closed).
 */
const MOVER_PLACEMENT_LIMIT = 10_000;

/**
 * Issue #1582: one file at a caller's base version, telling an UNKNOWN base
 * (the ref names nothing in this workspace — a made-up, malformed or another
 * workspace's id: the backend's typed `NotFoundError`) apart from a real base
 * at which the path is absent (null). Any other failure reading the base is
 * `unreadable`: still a 412 (never a 500, as before), but with no reason
 * claimed for it.
 */
type BaseRead = { kind: "read"; content: FileContent | null } | { kind: "unknown" } | { kind: "unreadable" };

/** The lower-case hex sha256 of a document's bytes — `CommitInput.expectedDocuments`' unit. */
function contentSha256(content: FileContent): string {
  return createHash("sha256").update(contentBytes(content)).digest("hex");
}

/**
 * `CommitInput.expectedDocuments` for `paths` from what the critical section
 * read (`files`): each path's content hash, or null where it was absent.
 * `files` must hold every listed path that EXISTED at the tip — a path read
 * with a narrower slice would read as absent and refuse the commit.
 */
function expectFrom(files: Record<string, FileContent>, paths: Iterable<string>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const path of paths) out[path] = hasPath(files, path) ? contentSha256(files[path]!) : null;
  return out;
}

/**
 * The proper ancestor folders of `path` ("a/b/c.md" → "a", "a/b"). A create
 * expects each to be absent too, so a concurrent create of a FILE named like
 * one of this path's folders refuses it rather than committing a file/folder
 * collision both writers' own checks passed.
 */
function ancestorFolders(path: string): string[] {
  const out: string[] = [];
  for (let idx = path.indexOf("/"); idx !== -1; idx = path.indexOf("/", idx + 1)) out.push(path.slice(0, idx));
  return out;
}

/** The commit guard every `commitVersion` call names — required, so no site can drop the CAS. */
interface CommitGuard {
  /** See `CommitInput.expectedDocuments`. */
  expectedDocuments: Record<string, string | null>;
  /**
   * The whole-workspace compare-and-set, for a write judged against the whole
   * tree: rename (`base === tip`), a create (`refusedCreateDetail`) and an
   * import. An edit that creates no path omits it.
   */
  expectedHead?: string | null;
  /**
   * Issue #1708: see `CommitInput.expectedSources`. Named by the two writes
   * that land bytes copied out of stored history (`rollback`,
   * `restoreDeleted`), so a purge of their source under them refuses the
   * commit instead of bringing the purged bytes back.
   */
  expectedSources?: Record<string, string>;
}

/**
 * A marker transform's refusal as a `DocError`. `detail` rides along (a
 * request refused for its agent addressee, #1170, shares `bad_request` with
 * others), and so does a `server_error`'s `cause` (#1490), which the door
 * logs and never sends.
 */
function markerOpFailure(computed: { code: DocError["code"]; detail?: string; cause?: string }): {
  ok: false;
  error: DocError;
} {
  return {
    ok: false,
    error: {
      code: computed.code,
      ...(computed.detail !== undefined ? { detail: computed.detail } : {}),
      ...(computed.cause !== undefined ? { cause: computed.cause } : {}),
    },
  };
}

function serverError<T>(): DocResult<T> {
  increment("daemon.server_error");
  return { ok: false, error: { code: "server_error" } };
}

const NOT_FOUND = { ok: false as const, error: { code: "not_found" as const } };
const BAD_REQUEST = { ok: false as const, error: { code: "bad_request" as const } };
/**
 * Issue #1074: every write door refuses a dot-prefixed location. A row stored
 * before the rule is still served, frozen, so no door may change one — only
 * delete it.
 */
const DOT_LOCATION_REFUSED = {
  ok: false as const,
  error: {
    code: "path_refused" as const,
    detail: REFUSED_LOCATION_REASON,
  },
};

// Cursor helpers — byte-identical semantics to the fs list implementation
// (apps/daemon/src/docs/list.ts): the cursor is the base64url of the last
// returned path; a cursor that does not round-trip is bad_request.
function toBase64Url(s: string): string {
  return Buffer.from(s, "utf8").toString("base64url");
}

function fromBase64Url(s: string): string | null {
  try {
    const decoded = Buffer.from(s, "base64url").toString("utf8");
    if (toBase64Url(decoded) !== s) return null;
    return decoded;
  } catch {
    return null;
  }
}

function hasPath(files: Record<string, FileContent>, path: string): boolean {
  return Object.prototype.hasOwnProperty.call(files, path);
}

/**
 * A TEXT-format document's content, or null. A byte value in a snapshot under
 * a text extension — a binary blob the extension mislabels — is "not a
 * document" here: reads answer not_found rather than coercing bytes through
 * UTF-8 (issue #41's corruption). Registered BINARY formats never come
 * through this function (issue #139): their reads branch to `contentBytes`,
 * which serves the exact stored bytes regardless of the canonical FileContent
 * representation. Rollback and rename pass content through as FileContent, so
 * nothing on a write path re-encodes bytes.
 */
function asDocText(value: FileContent | undefined): string | null {
  return typeof value === "string" ? value : null;
}

/** Descriptor-driven encoding branch (issue #139): binary row ⇒ serve bytes. */
function isBinaryFormatPath(path: string): boolean {
  return formatDescriptorForPath(path)?.encoding === "binary";
}

interface TipState {
  tip: string | null;
  files: Record<string, FileContent>;
}

/**
 * Queue work to run once the critical section has COMMITTED (issue #497) — the
 * audit insert, a Postgres round trip no commit should wait behind, and one a
 * refused commit must never make. See `lockedWrite`.
 */
type AfterRelease = (task: () => Promise<void>) => void;

/**
 * Phase 4: who a commit names — the author, and the per-write committer when
 * an agent acts for a member (`<member> <memberId@draftmesh.internal>`, which
 * version history reads back as `onBehalfOf`).
 */
interface CommitSignature {
  author: { name: string; email: string };
  committer?: { name: string; email: string };
}

/** The commit signature a resolved author stamp calls for. */
function signatureOf(stamp: AuthorStamp): CommitSignature {
  return {
    author: stamp.commitAuthor,
    ...(stamp.commitCommitter !== undefined ? { committer: stamp.commitCommitter } : {}),
  };
}

export function createBackendDocStore(opts: BackendDocStoreOptions): BackendDocStore {
  const { backend, maxDocumentBytes, workspaceId, audit, fallbackCommitAuthor, onCommit } = opts;

  /**
   * This document's OWN latest version — the newest commit that changed THIS
   * path, as opposed to the global tip a doc read reports (issue #206).
   * Sign-off records pin it so a client can number them against per-document
   * history; the base version is the fallback, and it frequently names a
   * commit that touched some other document.
   *
   * NEVER THROWS and never blocks a write: null means "no answer" (empty log,
   * budget-exhausted walk, backend fault), which the callers turn into the
   * pre-#206 base pin. Runs against the same `backend` and the same wire path
   * `history()` filters on.
   *
   * MUST BE CALLED OUTSIDE the critical section (`lockedWrite`; both callers
   * do). The walk examines up to DEFAULT_SCAN_BUDGET commits, one tree read
   * each, and runs the FULL budget precisely in the common case of a document
   * nobody has edited lately — inside the section it would widen the window
   * between the document read and the CAS commit, in which a concurrent edit
   * of this document refuses the write. Running it there is also unnecessary:
   * the write gate is per-document
   * and byte-based (`saveLocked`), so a commit landing between this lookup and
   * the write either did not touch this document — leaving the answer correct
   * — or did, and then the write is rejected as stale and this pin never
   * reaches the tree.
   *
   * The EXISTENCE GATE runs first for the same reason: hoisted above the
   * critical section, this now executes before `readForWrite` has confirmed the
   * document is there, and a well-formed path for a document that does not
   * exist must not buy a budget-length walk (the FULL DEFAULT_SCAN_BUDGET, one
   * decrypted tree read each — the worst case, since no commit can ever match)
   * on its way to the caller's `not_found`. The syntax predicates alone cannot
   * close that; only the tip can. Same cached reader and same `hasPath` shape
   * `history()` uses for its own existence gate, so the two cannot disagree,
   * and the happy path pays a cache hit. Nothing is lost by short-circuiting:
   * `readForWrite` NOT_FOUNDs a path missing from the tip snapshot, so every
   * call this returns early on was going to be refused anyway.
   *
   * Neither early null is metered — they are not lookup failures.
   */
  async function ownLatestVersionId(path: string): Promise<string | null> {
    if (!isSafeStoredPath(path) || !isKnownDocPath(path)) return null;
    try {
      const tip = await readTipSnapshot();
      if (tip.tip === null || !hasPath(tip.files, path)) return null;
      const versionId = await timePhase("docs.own_latest_version", () =>
        latestVersionOf(backend, { path })
      );
      if (versionId === null) increment("docs.approvals.doc_version_unresolved");
      return versionId;
    } catch {
      increment("docs.approvals.doc_version_unresolved");
      return null;
    }
  }

  /**
   * The ONE place this store writes a version.
   *
   * Every `backend.commit` goes through here so the operator committer
   * (AGENT-004) cannot be silently missing from one write path — a per-call-site
   * spread is exactly how `save_doc` would carry it and `add_comment` would not.
   */
  async function commitVersion(
    /**
     * Phase 4: `committer` is the PER-WRITE committer (an agent acting for a
     * member, `AuthorStamp.commitCommitter`); it wins over the store-level
     * `opts.commitCommitter`.
     */
    input: Omit<CommitInput, "kind">,
    /** The tip read inside this critical section — the commit's parent. */
    fromTip: string | null,
    /**
     * Wave C (specs/version-store-design.md D2): what this write IS, recorded
     * on the version store's `workspace_commit` row. Required, so no write
     * path can land without naming its act.
     */
    kind: WorkspaceCommitKind,
    /**
     * Wave D (D4): the compare-and-set the backend makes under its workspace
     * lock — every path this commit writes or deletes, with the content hash
     * the section read there (null: absent). Required: a commit with no
     * expectation would land a lost update on a concurrent write.
     */
    guard: CommitGuard
  ): Promise<string> {
    const versionId = await timePhase("docs.commit", () =>
      backend.commit({
        ...input,
        kind,
        // A document that moved since the section read it refuses the commit
        // (`document_moved`) and `lockedWrite` answers 412; a commit to any
        // other document in between does not. Lands on the LIVE tip, which may
        // be newer than `fromTip` (the write-through below checks parentage).
        expectedDocuments: guard.expectedDocuments,
        ...(guard.expectedHead !== undefined ? { expectedHead: guard.expectedHead } : {}),
        ...(guard.expectedSources !== undefined ? { expectedSources: guard.expectedSources } : {}),
        ...((input.committer ?? opts.commitCommitter) !== undefined
          ? { committer: input.committer ?? opts.commitCommitter }
          : {}),
      })
    );
    // The tip just moved. Rather than evicting (which made the next read pay
    // a full-tree decrypt), seed the new oid's cache entry from the old one
    // plus exactly what this commit wrote (issue #497). This is the ONE place
    // this store writes a version, which is what makes doing it here
    // sufficient for its own writes; the /sync send-delta accept does the same
    // on its own path. Never throws — the commit has landed.
    if (input.staged !== undefined && Object.keys(input.staged).length > 0) {
      // A staged commit (#1506, an import) holds no content to seed from:
      // a seed of `files` alone would be a tree missing every staged path.
      // Drop the workspace's entries; the next read loads the real tree.
      evictTipSnapshots(workspaceId);
    } else {
      await timePhase("docs.tip_write_through", () =>
        writeThroughTipSnapshots(backend, workspaceId, {
          fromTip,
          toTip: versionId,
          written: input.files,
          ...(input.deletePaths !== undefined ? { deletePaths: input.deletePaths } : {}),
        })
      );
    }
    return versionId;
  }

  /**
   * Issue #1582: the caller's base read for the per-document check, telling
   * an unknown base apart from a path absent at a real one (see `BaseRead`).
   * ONE blob at the base version (issue #235) — never the base's whole tree.
   */
  async function readBase(baseVersionId: string, path: string): Promise<BaseRead> {
    try {
      return { kind: "read", content: await readFileAt(backend, baseVersionId, path) };
    } catch (err) {
      // A malformed/unknown version token must read as a stale base (412),
      // never escape as server_error.
      return isGitNotFound(err) ? { kind: "unknown" } : { kind: "unreadable" };
    }
  }

  /**
   * Issue #1582: the 412 for a per-document base check that failed against
   * `tip`. An unknown base is `base_unknown`; a base the document moved past
   * (or a path absent at a real base) is `document_moved`, about `path`.
   */
  function staleBase(
    base: BaseRead,
    tip: string | null,
    path: string,
    baseVersionId: string
  ): { ok: false; error: DocError } {
    if (base.kind === "unknown") return staleRefusal("base_unknown", tip);
    if (base.kind === "unreadable") return staleRefusal(undefined, tip);
    return staleRefusal("document_moved", tip, path, newerThanBase(baseVersionId));
  }

  /**
   * Issue #1582: is a version STRICTLY newer than the caller's base, in this
   * backend's commit order (never by wall-clock time: two replicas' clocks
   * disagree)? A path absent at both a real base and the tip still refuses
   * `document_moved`, and its newest History row (whoever deleted it, long
   * before the base) must not be named as having changed it since. Undefined
   * — no mover may be named — when there is no base or the backend cannot
   * order commits; any id the backend cannot resolve answers false.
   */
  function newerThanBase(baseVersionId: string | undefined): ((versionId: string) => Promise<boolean>) | undefined {
    if (baseVersionId === undefined || baseVersionId === "") return undefined;
    const ancestorWithin = backend.ancestorWithin?.bind(backend);
    if (ancestorWithin === undefined) return undefined;
    const resolveToken = backend.resolveVersionToken?.bind(backend);
    return async (versionId) => {
      if (versionId === "" || versionId === baseVersionId) return false;
      // The base may be a legacy alias of the row's own canonical id.
      const canonicalBase = resolveToken === undefined ? baseVersionId : await resolveToken(baseVersionId);
      if (canonicalBase === null || canonicalBase === versionId) return false;
      // The base is at or behind the row: with the two ids distinct, the row
      // is strictly newer.
      return ancestorWithin(versionId, baseVersionId, MOVER_PLACEMENT_LIMIT);
    };
  }

  /**
   * Issue #1648 (specs/document-delete-design.md D6, §4.3): `path`'s
   * tombstone when no file lives there now and its most recent life ended
   * by a delete (`Tombstone.endsLatestLife`), else null — a rename away, a
   * re-create, a path that never existed, or a backend without
   * `tombstones`. For the refusal reason and History's `deleted` block;
   * restore and the deleted list use the wider rule (`deletedTombstoneStrict`). Rows only, no blob. Read on refusal
   * paths and by the delete surfaces; a failed read is null (the refusal
   * then keeps its pre-#1648 reason).
   */
  async function deletedTombstone(path: string): Promise<Tombstone | null> {
    if (backend.tombstones === undefined) return null;
    try {
      const page = await backend.tombstones({ path, limit: 1 });
      const found = page.tombstones[0];
      // Only a delete that ENDED the path's most recent life: after a later
      // life was renamed away, the path is absent by the rename, not by this
      // delete (which `restoreDeleted` and `listDeleted` still offer).
      return found !== undefined && found.path === path && found.endsLatestLife ? found : null;
    } catch {
      increment("docs.tombstone_read.error");
      return null;
    }
  }

  /**
   * The path's restorable delete under the WIDE rule (also after a later life
   * was renamed away), for `restoreDeleted`; a failed read throws (restore
   * answers it as a 500, never as not_found).
   */
  async function deletedTombstoneStrict(path: string): Promise<Tombstone | null> {
    if (backend.tombstones === undefined) return null;
    const found = (await backend.tombstones({ path, limit: 1 })).tombstones[0];
    return found !== undefined && found.path === path ? found : null;
  }

  /** The final version a delete at `deleteVersionId` removed (its tombstone's), or undefined (no tombstones, a failed read, or a race). */
  async function lastVersionOfDelete(path: string, deleteVersionId: string): Promise<string | undefined> {
    if (backend.tombstones === undefined) return undefined;
    try {
      const found = (await backend.tombstones({ path, limit: 1 })).tombstones[0];
      return found !== undefined && found.path === path && found.deleteVersionId === deleteVersionId ? found.lastVersionId : undefined;
    } catch {
      increment("docs.tombstone_read.error");
      return undefined;
    }
  }

  /** A tombstone's author as History names one (`VersionHistoryItem.principal` / `principalKind`). */
  function deletedByOf(tombstone: Tombstone): { name: string; principalKind?: DeletedFileItem["deletedBy"]["principalKind"] } {
    const principalKind = derivePrincipalKind(tombstone.deletedBy.email);
    return { name: tombstone.deletedBy.name, ...(principalKind !== undefined ? { principalKind } : {}) };
  }

  // -------------------------------------------------------------------------
  // Issue #1648 (specs/document-delete-design.md D10, D11): who reads across
  // a delete (`opts.tombstoneReads`).
  // -------------------------------------------------------------------------

  /**
   * Issue #1713 (spec D5): the subset of `paths` a standing copyright
   * takedown holds (`VersionBackend.disabledPaths`; rows only). Empty on a
   * backend without takedowns. For reporting a refusal ahead of the commit;
   * the backend's own check under its lock is the authority.
   */
  async function namesHeldByTakedown(paths: readonly string[]): Promise<Set<string>> {
    if (paths.length === 0 || backend.disabledPaths === undefined) return new Set();
    return backend.disabledPaths(paths);
  }

  let deletedReasonMemo: Promise<boolean> | undefined;

  /** `opts.documentDeletedReason`, asked once; a throw is off. */
  function deletedReasonOn(): Promise<boolean> {
    const option = opts.documentDeletedReason;
    if (option === undefined || option === false) return Promise.resolve(false);
    if (option === true) return Promise.resolve(true);
    deletedReasonMemo ??= (async () => {
      try {
        return (await option()) === true;
      } catch {
        return false;
      }
    })();
    return deletedReasonMemo;
  }

  let tombstoneReadsMemo: Promise<boolean> | undefined;

  /** May this store's caller read across a delete? Asked once; a throw is no (fail closed). */
  function readsAcrossDeletes(): Promise<boolean> {
    const option = opts.tombstoneReads;
    if (option === undefined || option === true) return Promise.resolve(true);
    if (option === false) return Promise.resolve(false);
    tombstoneReadsMemo ??= (async () => {
      try {
        return (await option()) === true;
      } catch {
        increment("docs.tombstone_reads.check_failed");
        return false;
      }
    })();
    return tombstoneReadsMemo;
  }

  /** Is this store's caller ever walled (`tombstoneReads` set to anything but on)? */
  function mayWall(): boolean {
    return opts.tombstoneReads !== undefined && opts.tombstoneReads !== true;
  }

  /**
   * Issue #1648 (spec D10, D11; boundary B-1): what THIS caller may read of
   * `path`, decided ONCE, before any page, blob or walk. Null when nothing is
   * withheld from this caller: a store that never walls, a backend with no
   * lives, or a caller allowed to read deleted files — asked FIRST, so such a
   * caller pays nothing more for a read than before #1648. Otherwise ONE
   * backend statement, whatever the path holds: a deleted path, a renamed-
   * then-deleted path and a path that never existed cost the same, so the
   * time of a `not_found` says nothing its body does not. A failed read
   * throws (the read answers a 500, never bytes it could not vouch for).
   */
  async function pathWallFor(path: string, tokens: readonly string[]): Promise<PathWall | null> {
    if (!mayWall() || backend.pathWall === undefined) return null;
    if (await readsAcrossDeletes()) return null;
    return backend.pathWall(path, tokens);
  }

  /** The versions a wall withholds from this caller (counted toward `docs.tombstone_reads.walled` when any). */
  function withheldBy(wall: PathWall): ReadonlySet<string> {
    const out = new Set(wall.versions.filter((v) => !v.readable).map((v) => v.id));
    if (out.size > 0) increment("docs.tombstone_reads.walled");
    return out;
  }

  /** Does a wall leave this caller anything of the path at all? */
  function wallShowsAny(wall: PathWall): boolean {
    return wall.versions.some((v) => v.readable);
  }

  /** Is `versionId` behind this caller's wall, or a commit at which the path held no file (both `not_found`)? */
  async function versionWalled(path: string, versionId: string): Promise<boolean> {
    const wall = await pathWallFor(path, [versionId]);
    if (wall === null) return false;
    const status = wall.tokens.get(versionId);
    if (status === "walled") increment("docs.tombstone_reads.walled");
    return status === "walled" || status === "gap";
  }

  /** `loadVersionHistory` for this store, with `withhold` left out before paging and numbering (B-2). */
  function loadHistoryPage(
    query: { pageSize: number; cursor: string | null },
    path: string,
    withhold: ReadonlySet<string>
  ): Promise<VersionHistoryPage> {
    return loadVersionHistory(backend, {
      pageSize: query.pageSize,
      cursor: query.cursor,
      path,
      // Issue #765 (spec §4.1): on this host the committer is delegation
      // evidence — the connector / API-token overlay is its one writer
      // distinct from the author (`commitCommitter` above).
      delegationEvidence: "hosted-committer",
      ...(withhold.size > 0 ? { withhold } : {}),
    });
  }

  /**
   * Every write's critical section (issue #497; wave D, D4). `fn` reads the
   * tip and the documents it touches, decides, and commits through
   * `commitVersion` with `expectedDocuments`; the backend refuses, under its
   * workspace lock, a commit whose documents moved since `fn` read them
   * (`document_moved`) — or, for a whole-tree write (rename, a create, an
   * import), whose tip moved (`head_moved`).
   * A `document_moved` answers `precondition_failed`
   * (`docs.write.document_moved`) with no re-run: a moved document IS the
   * staleness the per-document gate reports, and a commit that touched only
   * other documents never refuses this one.
   *
   * `head_moved` is re-run only where the site asks (`retryHeadMoved`: a
   * save — which can create — and an import): `fn` runs again from the top,
   * re-reading the tip and re-deciding every whole-tree check, with jittered
   * backoff, until it lands or its own checks refuse it, or
   * `createRetryBudgetMs` runs out (`docs.write.head_moved_retry` per re-run;
   * on exhaustion `docs.write.head_moved_conflict` and the 412). The loop
   * re-runs ONLY on an error whose code is `head_moved`, and only a write
   * that passed `expectedHead` can draw one — so an edit is never re-run,
   * whatever site it goes through. Rename does not ask (its `base === tip`
   * gate refuses every re-run), so its head_moved is the 412 at once. The
   * time slept is one request phase, `docs.write.retry_wait`.
   *
   * Whatever `fn` queues through `after` — the audit record — runs once the
   * section has committed but before this resolves, so a caller still observes
   * the audit written when the write returns. A refused attempt queued nothing
   * that may run: its commit never landed, so its list is dropped (per
   * attempt, before a re-run starts). The commit
   * event (`emitCommit`) is NOT deferred: event order must match ref-advance
   * order (CWEB-005). Each queued task swallows its own failure (audit is
   * best-effort), so a deferred task can never fail the write.
   *
   * There is no in-process lock to wait on, so there is no `docs.lock_wait`
   * phase. `docs.locked` keeps its name (dashboards read it) and times the
   * section.
   */
  async function lockedWrite<T>(
    fn: (after: AfterRelease) => Promise<T>,
    mode: {
      retryHeadMoved?: boolean;
      /**
       * Issue #1582: the refusal's `staleReason` whatever the backend threw.
       * Rename is judged against the whole tree, so even a
       * `DocumentMovedError` naming one of its referrers is the workspace
       * moving under it — never a single document a mover can be named for.
       */
      staleReason?: StaleReason;
      /**
       * Issue #1582: the caller's base, so a commit-time `document_moved` can
       * place its mover after it (see `newerThanBase`). Absent (a restore,
       * which sends none), no mover is named on that refusal.
       */
      staleBase?: string;
    } = {}
  ): Promise<T> {
    let deferred: Array<() => Promise<void>> = [];
    const stats: HeadMovedRetryStats = { retries: 0, sleptMs: 0 };
    try {
      return await timePhase("docs.locked", async () => {
        // One attempt is the WHOLE section; a refused one's queue is dropped
        // before the next starts.
        const attempt = (): Promise<T> => {
          deferred = [];
          return fn((task) => deferred.push(task));
        };
        try {
          return mode.retryHeadMoved === true
            ? await retryOnHeadMoved(
                attempt,
                {
                  budgetMs: opts.createRetryBudgetMs ?? DEFAULT_HEAD_MOVED_RETRY_BUDGET_MS,
                  onRetry: () => increment("docs.write.head_moved_retry"),
                },
                stats
              )
            : await attempt();
        } catch (err) {
          if (!isWriteRefused(err)) throw err;
          deferred = [];
          // Issue #1713 (spec D5): the commit would have created a name a
          // copyright takedown holds. Not a stale write: the same answer on
          // every create door, with nothing landed.
          if (isPathDisabled(err)) {
            increment("docs.write.path_refused");
            return { ok: false, error: { code: "path_refused", detail: PATH_UNAVAILABLE_DETAIL } } as unknown as T;
          }
          // The store will not overwrite a file in its own location that it could not check (the local
          // folder store: too large, a symbolic link, unreadable). Not stale and not busy: the same save
          // fails the same way until that file is fixed, so never the retryable answer.
          if (isStorePathRefused(err)) {
            increment("docs.write.path_refused");
            return { ok: false, error: { code: "path_refused", detail: err.message } } as unknown as T;
          }
          // Issue #1708 (§4.3): a staged file of this import was erased
          // before the commit could name it. Nothing landed and nothing is
          // stale: no head, no reason, no mover — only "run it again".
          if (isStagedBlobErased(err)) {
            increment("docs.write.staged_blob_erased");
            return {
              ok: false,
              error: { code: "precondition_failed", detail: STAGED_BLOB_ERASED_DETAIL },
            } as unknown as T;
          }
          // Issue #1708 (D16, P1): the version this restore or rollback read
          // its bytes from was purged before its commit. Nothing landed, and
          // the answer is the one a restore after the purge gets.
          if (isSourceErased(err)) {
            increment("docs.write.source_erased");
            return NOT_FOUND as unknown as T;
          }
          // Issue #1709 (R7): the workspace was deleted while this write was
          // on its way. Nothing landed; the answer is the one every door
          // gives for the workspace from now on, never a 500.
          if (isWorkspaceGone(err)) {
            increment("docs.write.workspace_gone");
            return NOT_FOUND as unknown as T;
          }
          // Issue #1708 (§4.3): the commit waited its bound for the account's
          // blob lock under an erasure's batch of deletes. Nothing landed and
          // nothing is stale: busy, try again (429), never a 500.
          if (isBlobLockBusy(err)) {
            increment("docs.write.erasure_busy");
            return { ok: false, error: { code: "rate_limited", detail: ERASURE_BUSY_DETAIL } } as unknown as T;
          }
          // And the writers queued behind such a commit on the workspace
          // lock: their own wait is bounded under the statement timeout, and
          // ends in the same retryable answer.
          if (isWorkspaceLockBusy(err)) {
            increment("docs.write.workspace_busy");
            return { ok: false, error: { code: "rate_limited", detail: WORKSPACE_BUSY_DETAIL } } as unknown as T;
          }
          const documentMoved = isDocumentMoved(err);
          if (documentMoved) {
            increment("docs.write.document_moved");
          } else {
            increment("docs.write.head_moved");
            // A re-runnable write that still lost the head when the budget ran out.
            if (mode.retryHeadMoved === true) increment("docs.write.head_moved_conflict");
          }
          // Issue #1582: the facts of the refusal, read after the commit was
          // refused — no lock is held here (it lives inside `backend.commit`).
          // Best-effort: a failed head read leaves the plain 412.
          let head: string | null = null;
          try {
            head = await backend.head(SYNC_REF);
          } catch {
            head = null;
          }
          // A create or an import that lost the head past its re-run budget
          // names no reason: `workspace_moved`'s sentence is the rename's, so
          // only rename (`mode.staleReason`) claims it. It still gets the head.
          let reason: StaleReason | undefined = mode.staleReason ?? (documentMoved ? "document_moved" : undefined);
          const movedPaths = documentMoved ? (err as { paths?: unknown }).paths : undefined;
          const stalePath =
            Array.isArray(movedPaths) && typeof movedPaths[0] === "string" ? movedPaths[0] : undefined;
          // Issue #1648 (spec D6, I3 b): the document this write decided
          // against was DELETED under it — a delete committed between the
          // section's read and its commit. Said so, as when the delete landed
          // before the read (`saveLocked`) — only with `documentDeletedReason`.
          if (
            reason === "document_moved" &&
            stalePath !== undefined &&
            (await deletedReasonOn()) &&
            (await deletedTombstone(stalePath)) !== null
          ) {
            reason = "document_deleted";
          }
          return staleRefusal(reason, head, stalePath, newerThanBase(mode.staleBase)) as unknown as T;
        }
      });
    } finally {
      // The total time slept between attempts, as one phase ending now.
      if (stats.sleptMs > 0) recordPhase("docs.write.retry_wait", phaseClock() - stats.sleptMs);
      for (const task of deferred) {
        try {
          await timePhase("docs.after_release", task);
        } catch {
          increment("replica.audit.error");
        }
      }
    }
  }

  /** Fire the commit hook without ever letting it fail the write. */
  function emitCommit(
    versionId: string,
    paths: string[],
    createdPaths: string[] = [],
    deletedPaths: string[] = [],
    mintedMarkers: MintedMarker[] = [],
    decidedSuggestions: DecidedSuggestion[] = [],
    writtenBytes?: number
  ): void {
    try {
      // Issue #956: only the listeners' SYNCHRONOUS portion — the work they
      // start and do not await is timed by the listeners themselves.
      timePhaseSync("docs.commit_listeners", () =>
        onCommit?.({
          versionId,
          paths,
          createdPaths,
          deletedPaths,
          mintedMarkers,
          decidedSuggestions,
          ...(writtenBytes === undefined ? {} : { writtenBytes }),
        })
      );
    } catch {
      increment("events.emit_error");
    }
  }

  /**
   * The write slice's view of ONE path: the live tip and that single blob,
   * read inside the caller's critical section (issue #497; first built for
   * image assets by #473, spec D4).
   *
   * `saveLocked`, `readForWrite` and the rollback check only ever consult
   * `state.files[path]` — the target — so decrypting the rest of the tree
   * inside the critical section (what the old uncached tip-tree read did at
   * every write site) bought nothing and cost a full-tree decrypt per write.
   * Resolving head FIRST and reading the blob at that oid keeps (versionId,
   * content) consistent by construction — the torn-read guard — and the
   * commit's `expectedDocuments` hash is of that same blob, so a document
   * that moves underneath the write refuses the commit (`document_moved`,
   * 412): the gate never decides against bytes the commit does not land on.
   * Works for an image too: the doc-surface tree never held one, which is why
   * #473 needed this first.
   *
   * An unsafe spelling is "absent" without a read: every caller refuses it
   * before or instead of looking (save's gate, `readForWrite`, rollback's).
   *
   * `read` uses it too (issue #1039), outside any lock: there the head is the
   * live one at the call, and resolving it first still pins (versionId,
   * content) to one commit — a concurrent push moves the ref, never the oid
   * this read already holds.
   */
  /**
   * Why the store refuses to CREATE `path` at `tip` (issue #1074 D5), or null
   * — a "\" in the path (#1243), a file/folder collision (#1152), then
   * `refusedNewPaths`, against every stored name. `existingExcept` drops the
   * source of a rename, so a case-only rename of a file onto itself passes.
   * The walk reads names only, no blob (#235).
   */
  async function refusedCreateDetail(
    tip: string | null,
    path: string,
    existingExcept?: string
  ): Promise<string | null> {
    // A device's capture reads "\" as a separator, so a cloud file named
    // with one never lands on a member's computer as written. A name stored
    // before the rule stays editable: only a new one is refused.
    const backslash = backslashPathReason(path);
    if (backslash !== null) return backslash;
    const names: string[] = [];
    if (tip !== null) {
      await backend.snapshot(tip, {
        include: (p) => {
          if (p !== existingExcept) names.push(p);
          return false;
        },
      });
    }
    const collision = fileFolderCollisionReason(path, pathKindsIn(names));
    if (collision !== null) return collision;
    const [first] = refusedNewPaths([path], names);
    return first === undefined ? null : first[1];
  }

  async function targetTipState(path: string): Promise<TipState> {
    return timePhase("docs.read_target", () => targetTipStateUntimed(path));
  }

  async function targetTipStateUntimed(path: string): Promise<TipState> {
    const tip = await backend.head(SYNC_REF);
    if (tip === null) return { tip: null, files: {} };
    // The lookup predicate (#1494): a name only git's alias rule refuses was
    // storable before it, so it reads as itself. Every write op gates its own
    // path strictly before it gets here.
    if (!isSafeStoredPath(path)) return { tip, files: {} };
    const current = await readFileAt(backend, tip, path);
    return { tip, files: current === null ? {} : { [path]: current } };
  }

  /**
   * The READ path's tip snapshot, served from the PROCESS-SCOPE cache keyed by
   * (workspaceId, resolved head oid) — see tip-snapshot-cache.ts.
   *
   * `backend.snapshot` decrypts and materializes the whole document tree, and
   * the workspace-wide readers need all of it — `list`, and the pinned sweep
   * reader `searchDocs` (mode:"text") and `sweepMarkers` open below, which
   * serves every document of the sweep from this one tree. Uncached, a search
   * or marker sweep was slow enough on a real workspace to blow the web
   * client's 10s text-search budget, which surfaces as the "Can't reach
   * DraftMesh right now." toast. Because the store is built PER REQUEST, a
   * store-scoped memo left the same full-tree decrypt on every request — and
   * the web client drains one page per ~100 documents, so opening a workspace
   * cost ~N/100 of them.
   *
   * A SINGLE-document `read` never comes here (issue #1039): it reads its one
   * blob through `targetTipState`. The key is the tip oid, so after any commit
   * this is a miss, and a miss costs the whole tree.
   *
   * Multi-server safe (this is the whole argument): the HEAD IS ALWAYS RESOLVED
   * LIVE here, and only the snapshot BODY is cached, under the oid that resolve
   * returned. A peer instance's write moves the ref, the next resolve sees the
   * new oid, and the previous entry is unreachable by construction — never
   * served stale. Cache eviction on the commit paths is a memory concern only.
   *
   * It also makes a sweep read a CONSISTENT tree rather than re-resolving the
   * tip between documents — the torn-read guard held across the whole sweep
   * instead of only within one call.
   *
   * WRITES DO NOT USE THIS. Every single-path mutation reads its target blob
   * at a head resolved inside `lockedWrite` (`targetTipState`), because
   * its CAS check must see the tip as of the critical section. Rename, the
   * one write that needs a tree, calls `readDocTipSnapshot` directly under
   * that in-section oid — the key is the resolved oid, so the entry IS the tree
   * of the tip the CAS checks (issue #497).
   */
  async function readTipSnapshot(): Promise<TipState> {
    // Issue #956: a cache hit is a head read; a miss decrypts the whole doc
    // tree — the phase that tells the two apart in a trace.
    return timePhase("docs.read_tip_snapshot", async () => {
      const tip = await backend.head(SYNC_REF);
      if (tip === null) return { tip: null, files: {} };
      return readDocTipSnapshot(backend, workspaceId, tip);
    });
  }

  function payloadTooLarge<T>(limitBytes: number): DocResult<T> {
    return {
      ok: false,
      error: {
        code: "payload_too_large",
        limitMb: Math.round(limitBytes / (1024 * 1024)),
      },
    };
  }

  /**
   * Per-class per-document ceiling (issue #140): binary-encoding paths and
   * image assets take the opaque cap, text keeps `maxDocumentBytes` — the
   * same split the sync wire enforces, so doc-door and wire agree per class.
   */
  function docByteLimit(path: string): number {
    return maxDocBytesForPath(path, maxDocumentBytes);
  }

  /**
   * The write path's CAS + commit core, run inside `lockedWrite` with the tip
   * state read inside the critical section (the commit's `expectedDocuments`). Mirrors the fs
   * writeDocument semantics exactly (per-document leniency and all), minus
   * the disk-vs-HEAD comparison — the tip snapshot IS the truth here, there
   * is no second medium to drift:
   *   - create (absent + empty base) commits;
   *   - overwrite with empty base is base_required;
   *   - a base that isn't the tip is still acceptable exactly when THIS
   *     document's bytes at the base equal its bytes at the tip (a busy
   *     workspace must not 412 every open doc on every unrelated commit);
   *   - identical bytes are an idempotent no-op (no new version).
   */
  async function saveLocked(
    /** Issue #497: where the audit record is queued — see `lockedWrite`. */
    after: AfterRelease,
    state: TipState,
    path: string,
    content: FileContent,
    baseVersionId: string,
    /** Who the commit names: its author and, for an agent acting for a member, the committer. */
    signature: CommitSignature,
    commitMessage: string,
    /** Wave C: the act this write records — passed through to `commitVersion`. */
    kind: WorkspaceCommitKind,
    /**
     * Issue #226 (spec invariant 13): the mint receipt, and the ONLY way one
     * reaches the commit event. An explicit argument defaulting to none —
     * passed by exactly two callers, `addMarker` and `recordApproval`, each
     * from the id its own transform returned plus this call's `path`. It is
     * deliberately NOT a variable in the store closure that a mint sets before
     * calling in: this function is also the write path for `save` (and so
     * `PUT /v1/docs/<path>` and MCP `save_doc`), `patchMarker` and
     * `decideSuggestion`, and a closure-plumbed receipt is one early return or
     * one concurrent path away from stamping a plain save as a verified
     * decision — the single false positive the ledger must never produce, and
     * the one that cannot be detected after the fact.
     */
    mintedMarkers: MintedMarker[] = [],
    /**
     * Issue #275: the decide receipt, on exactly the same terms — passed by
     * `decideSuggestion` alone, from the transform's own answer, and never
     * from a closure a concurrent path could leave set.
     */
    decidedSuggestions: DecidedSuggestion[] = [],
    /**
     * Issue #473 (spec D9): `asset.write` for an image written through the
     * save door — passed by `save` alone, for a writable image path.
     */
    auditOpts?: CommitAuditOptions,
    /** The host's `writeGuard` answer for these bytes. After the base check: a stale writer re-reads first. */
    refusal: DocError | null = null
  ): Promise<DocResult<{ versionId: string }>> {
    // Size cap — checked before any further work, like the fs path. Always on
    // DECODED bytes (issue #139 D5): binary content arrives here already
    // base64-decoded, so the one `maxDocumentBytes` number means the same
    // thing for text and binary alike.
    const size = typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength;
    const saveLimit = docByteLimit(path);
    if (size > saveLimit) {
      return payloadTooLarge(saveLimit);
    }

    const exists = hasPath(state.files, path);
    const current = exists ? state.files[path]! : null;
    // Both `current` and the incoming `content` are FileContent: every
    // comparison below goes through contentEquals, which is byte-based, so
    // the representation (string vs bytes) can never decide an outcome.

    if (!exists && baseVersionId === "") {
      // Create path: new document, no base required — proceed to commit.
    } else if (exists && baseVersionId === "") {
      // Base is required when writing over an existing document (FG-002:
      // permanent contract violation, non-retryable, re-pull action).
      return { ok: false, error: { code: "base_required" } };
    } else {
      // Update path: per-DOCUMENT precondition (see the long rationale in
      // apps/daemon/src/docs/write.ts — the tip is workspace-global, so a
      // stale base is acceptable exactly when this doc's bytes at the base
      // equal its bytes at the tip).
      if (state.tip === null) {
        // An empty workspace: no base can name a version of it (#1582).
        return staleRefusal("base_unknown", null);
      }
      if (current === null) {
        // A base sent for a path the tip does not hold (deleted since, or
        // never there). Classified only on this refusal path (#1582): an
        // unknown base is `base_unknown`, a real one `document_moved` —
        // or, when the path is a deleted file (#1648 D6) and the store was
        // built with `documentDeletedReason`, `document_deleted`. Either way a
        // write against a deleted file is refused, never a silent re-create.
        // Off (the default), exactly today's answer.
        const base = await readBase(baseVersionId, path);
        if (base.kind !== "unknown" && (await deletedReasonOn()) && (await deletedTombstone(path)) !== null) {
          return staleRefusal("document_deleted", state.tip, path, newerThanBase(baseVersionId));
        }
        return staleBase(base, state.tip, path, baseVersionId);
      }
      if (baseVersionId !== state.tip) {
        // Compared as FileContent (issue #139): contentEquals is the one rule
        // for "same bytes" whatever representation the snapshots hold, so the
        // per-document leniency works identically for text and binary docs.
        // Issue #1582: told apart by the read's ERROR, not its null — a null
        // is the path absent at a real base, which is genuine staleness.
        const base = await readBase(baseVersionId, path);
        if (base.kind !== "read" || base.content === null || !contentEquals(base.content, current)) {
          return staleBase(base, state.tip, path, baseVersionId);
        }
      }
    }

    if (refusal !== null) return { ok: false, error: refusal };

    // Idempotent no-op: identical bytes → no commit, no new version.
    if (current !== null && contentEquals(current, content)) {
      return { ok: true, value: { versionId: state.tip ?? "" } };
    }

    const versionId = await commitVersion(
      {
        files: { [path]: content },
        message: commitMessage,
        author: signature.author,
        ...(signature.committer !== undefined ? { committer: signature.committer } : {}),
        ref: SYNC_REF,
      },
      state.tip,
      kind,
      // An edit expects only its target as this section read it — a commit
      // to any other document in between never refuses it. A CREATE is
      // judged against the whole tree (`save`'s `refusedCreateDetail`: the
      // case/accent fold, the file/folder collision, at `state.tip`), so it
      // is also the whole-workspace compare-and-set: any commit since that
      // read refuses it (`head_moved`) rather than landing a "Readme.md"
      // beside a concurrent "README.md", or a file where a concurrent create
      // made a folder. `save` re-runs a head_moved section (`lockedWrite`'s
      // `retryHeadMoved`): the re-run sees the sibling and answers
      // path_refused, or lands on top of an unrelated commit.
      exists
        ? { expectedDocuments: expectFrom(state.files, [path]) }
        : {
            expectedHead: state.tip,
            expectedDocuments: expectFrom(state.files, [path, ...ancestorFolders(path)]),
          }
    );
    // `exists` was read from the tip snapshot INSIDE the critical section, so
    // "did this write create the document" is decided against the same state
    // the commit was made on — not re-derived afterwards, when a concurrent
    // write could have moved the tip.
    emitCommit(versionId, [path], exists ? [] : [path], [], mintedMarkers, decidedSuggestions, size);

    // Best-effort audit, mirroring the fs capture pipeline's bound-sink rule
    // (an audit failure never fails the write). Queued to run once the
    // critical section has committed (issue #497) — still before the write
    // returns to its caller.
    after(async () => {
      try {
        // The refinement rides only when there is one: a document save's call
        // shape — and every sink or spy keyed on it — stays exactly as it was.
        const result = { versionId, changedPaths: [path] };
        await (auditOpts === undefined ? audit.record(result) : audit.record(result, auditOpts));
      } catch {
        increment("replica.audit.error");
      }
    });

    return { ok: true, value: { versionId } };
  }

  /**
   * Shared prologue for the marker-family write ops: gate the path with the
   * read slice's predicate (a non-md or unsafe path is invisible on this
   * surface → not_found), then read the tip content. MUST run inside the
   * critical section (`lockedWrite`), whose commit CAS-checks that tip.
   */
  async function readForWrite(
    path: string,
    state: TipState
  ): Promise<DocResult<string>> {
    if (!isSafeRelativePath(path) || !isKnownDocPath(path)) return NOT_FOUND;
    // Binary formats never carry markers (issue #139): the honest refusal is
    // unsupported_format — the same code the engine transforms answer for a
    // marker op on a text format without markers — never a lossy decode.
    if (isBinaryFormatPath(path)) {
      return { ok: false, error: { code: "unsupported_format" } };
    }
    const text = asDocText(state.files[path]);
    if (text === null) return NOT_FOUND;
    return { ok: true, value: text };
  }

  /**
   * Phase 4: who a commit for `principal` names, for the four acts the seam
   * passes an optional principal to (rollback, rename, remove, restoreDeleted).
   * Absent → `fallback`, exactly as before; present → the principal's stamp.
   */
  function signatureFor(
    principal: DocPrincipal | undefined,
    fallback: { name: string; email: string }
  ): CommitSignature {
    return principal === undefined ? { author: fallback } : signatureOf(stampFor(principal));
  }

  function stampFor(principal: DocPrincipal, input?: AuthorInput): AuthorStamp {
    const stamp = resolveAuthorStamp(input ?? {}, principal);
    if (!stamp.usedFallback) return stamp;
    increment("identity.stamp.fallback");
    // Issue #273: the session principal's own write carries the account
    // address, not its real email (see `sessionPrincipalId`). Only the email
    // changes — the author NAME stays the per-call display name the marker
    // byline already carries, so the row and the commit name one person.
    if (opts.sessionPrincipalId !== undefined && principal.principalId === opts.sessionPrincipalId) {
      return {
        ...stamp,
        commitAuthor: { name: stamp.commitAuthor.name, email: fallbackCommitAuthor.email },
      };
    }
    return stamp;
  }

  /**
   * The ids "addressed to me" reads for `principal` beside its own (issue
   * #274): `sessionPrincipalAliases` for the session principal this store was
   * resolved for, nothing for anyone else (a guest, a supplied agent author)
   * — the aliases describe one person, and must not widen a stranger.
   */
  function aliasesFor(principal: DocPrincipal): readonly string[] | undefined {
    if (opts.sessionPrincipalAliases === undefined || opts.sessionPrincipalAliases.length === 0) {
      return undefined;
    }
    return principal.principalId === opts.sessionPrincipalId ? opts.sessionPrincipalAliases : undefined;
  }

  /**
   * Every document at the tip, path-sorted — the ONE row builder `list` and
   * `listAll` share, so a page and a sweep can never disagree about a row.
   * `withOids` (the sweep's `listAll` only, issue #513) adds each document's
   * blob oid from the SAME tip's tree walk; the paged wire listing never
   * carries it. `pinned` (issue #514) is a sweep's already-resolved tip, so
   * its listing and its reads come from one HEAD resolve.
   */
  async function listTipDocs(withOids: boolean, pinned?: TipState): Promise<DocResult<SweepListItem[]>> {
    try {
      const tip = pinned ?? (await readTipSnapshot());
      if (tip.tip === null) {
        // No synced content yet — an empty workspace lists as an empty
        // page, exactly like a registered-but-empty local folder.
        return { ok: true, value: [] };
      }
      const oids = withOids ? await readDocTipOids(backend, workspaceId, tip.tip) : null;
      // Document-surface scope (issue #139): every REGISTERED format lists —
      // including binary rows that are deliberately not syncable — while
      // legacy out-of-scope content in old rows stays excluded. The sync
      // wire keeps its own, narrower predicates untouched.
      const allDocs: SweepListItem[] = Object.entries(tip.files)
        .filter(([path]) => isKnownDocPath(path))
        .map(([path, content]) => {
          const blobOid = oids?.get(path);
          return {
            path,
            byteSize: Buffer.byteLength(content, "utf8"),
            // modifiedAt deliberately omitted (it is optional on the wire):
            // the bare tree has no per-file mtime, and inventing one from
            // commit metadata would need a per-file log walk. Clients already
            // handle its absence. The sweep keys on `blobOid` instead (#513).
            ...(blobOid !== undefined ? { blobOid } : {}),
          };
        });
      allDocs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return { ok: true, value: allDocs };
    } catch {
      return serverError();
    }
  }

  /**
   * One document at an already-resolved tip — the body `read` and the sweep
   * reader (issue #514) share, so the two cannot disagree about what is
   * readable. `text` is the document text for a text read, null for binary;
   * `read()` builds the ReadResult (the marker parse) only when asked.
   */
  function readAtTip(
    tip: TipState,
    path: string,
    opts?: DocReadOptions
  ): DocResult<{ text: string | null; read: () => ReadResult }> {
    if (!isKnownDocPath(path)) return NOT_FOUND;
    const tipOid = tip.tip;
    if (tipOid === null) return NOT_FOUND;
    // Binary formats (issue #139): serve the exact stored bytes via
    // `contentBytes` — the descriptor row decides, never `typeof`, because
    // toFileContent canonicalizes losslessly-UTF-8 bytes to a string and
    // a small ZIP can be valid UTF-8.
    if (isBinaryFormatPath(path)) {
      if (!hasPath(tip.files, path)) return NOT_FOUND;
      const bytes = contentBytes(tip.files[path]!);
      const binaryLimit = docByteLimit(path);
      if (bytes.length > binaryLimit) {
        return payloadTooLarge(binaryLimit);
      }
      return { ok: true, value: { text: null, read: () => buildBinaryReadResult(path, bytes, tipOid) } };
    }
    const content = asDocText(tip.files[path]);
    if (content === null) return NOT_FOUND;
    if (Buffer.byteLength(content, "utf8") > maxDocumentBytes) {
      return payloadTooLarge(maxDocumentBytes);
    }
    return { ok: true, value: { text: content, read: () => buildReadResult(path, content, tipOid, opts) } };
  }

  /**
   * Wave C D11, the READ response only (the bytes never change): an
   * approval / approval_request marker written before the git → rows replay
   * pins a legacy git oid in its payload `versionId`, while every version list
   * the client numbers against holds commit ids. When the backend resolves
   * such a token to a DIFFERENT id, the returned marker carries that id — the
   * same response-only posture as `orphaned` — so the web's
   * `approvalVersionOrdinal` compares commit ids. Only 40-hex tokens can be
   * aliases (a commit id is a ULID), so a document with none costs no query;
   * each token is looked up once; a failed lookup keeps the token as stored.
   * A backend without `resolveVersionToken` (git) returns the read unchanged.
   */
  async function canonicalApprovalVersionIds(result: ReadResult): Promise<ReadResult> {
    if (result.encoding !== "text" || backend.resolveVersionToken === undefined) return result;
    const tokens = new Set<string>();
    for (const m of result.markers) {
      if (m.type !== "approval" && m.type !== "approval_request") continue;
      const v = (m.payload as { versionId?: unknown }).versionId;
      if (typeof v === "string" && LEGACY_VERSION_TOKEN.test(v)) tokens.add(v);
    }
    if (tokens.size === 0) return result;
    const canonical = new Map<string, string>();
    for (const token of tokens) {
      let id: string | null = null;
      try {
        id = await backend.resolveVersionToken(token);
      } catch {
        id = null;
      }
      if (id !== null && id !== token) canonical.set(token, id);
    }
    if (canonical.size === 0) return result;
    return {
      ...result,
      markers: result.markers.map((m) => {
        if (m.type !== "approval" && m.type !== "approval_request") return m;
        const v = (m.payload as { versionId?: unknown }).versionId;
        const id = typeof v === "string" ? canonical.get(v) : undefined;
        return id === undefined ? m : { ...m, payload: { ...m.payload, versionId: id } as typeof m.payload };
      }),
    };
  }

  /** The sweep (index-narrowed when the backend's index is wired) before D11 canonicalisation. */
  async function queryMarkersUncanonical(
    query: Parameters<DocStore["queryMarkers"]>[0],
    principal: Parameters<DocStore["queryMarkers"]>[1],
    queryOpts: Parameters<DocStore["queryMarkers"]>[2]
  ): ReturnType<DocStore["queryMarkers"]> {
      // Full-workspace sweep over this store's own list/read (shared matcher
      // + skip rules) — reads only, no critical section needed. "me" is the session
      // principal under every id this host knows them by (#274). Issue #506:
      // the pinned seam rides along, so the sweep resolves HEAD once and
      // reuses parsed markers for unchanged blobs.
      // Issue #1176: an explicit filter also matches the other ids of the
      // principal it names, resolved per query (a failure degrades to exact).
      const aliases = aliasesFor(principal);
      const filterPeers = await resolveFilterPeers(query, opts.filterIdPeers);
      // `withVersionId` (read_inbox's watermark): the HEAD is read BEFORE the
      // candidate query, so the version a page names is never newer than the
      // candidate set it describes. A commit that lands between the two is
      // after the watermark, and the next read delivers it.
      let seedVersionId: string | undefined;
      if (queryOpts?.withVersionId === true) {
        try {
          seedVersionId = (await backend.head(SYNC_REF)) ?? undefined;
        } catch {
          seedVersionId = undefined;
        }
      }
      const sweepOpts = {
        ...queryOpts,
        ...(filterPeers !== undefined ? { filterPeers } : {}),
        ...(seedVersionId !== undefined ? { seedVersionId } : {}),
      };
      return sweepMarkers(
        {
          list: store.list,
          ...(store.listAll !== undefined ? { listAll: store.listAll } : {}),
          read: store.read,
          ...(store.sweepReads !== undefined ? { sweepReads: store.sweepReads } : {}),
        },
        query,
        aliases !== undefined ? { ...principal, aliases } : principal,
        sweepOpts
      );
  }

  /** `history` before the purge records (#1708): the versions this caller may read of `path`. */
  async function historyOfVersions(path: string, query: DocPageQuery): Promise<DocResult<VersionHistoryPage>> {
      if (!isKnownDocPath(path)) return NOT_FOUND;
      let atTip: boolean;
      try {
        // Existence gate mirrors the fs implementation (`documentHistory`,
        // #641): an empty workspace has no history of anything; a document
        // present at the tip is served as always; and one ABSENT from the tip
        // may be a document that was deleted (issue #707: a rejected memory
        // proposal is a `remove`, and its history must still list the create)
        // — so the version walk itself is the existence check, and a path
        // that never existed still answers not_found.
        const tip = await readTipSnapshot();
        if (tip.tip === null) return NOT_FOUND;
        atTip = hasPath(tip.files, path);
      } catch {
        return serverError();
      }

      // Issue #1648 (spec D10, D11): a caller outside the deleted-file set
      // never sees a version whose document has since been deleted. Decided
      // once, before any page (B-1), and left out before paging and
      // numbering (B-2).
      try {
        const wall = await pathWallFor(path, []);
        const withhold = wall === null ? EMPTY_SET : withheldBy(wall);
        if (wall !== null && !atTip && !wallShowsAny(wall)) return NOT_FOUND;
        if (!atTip) {
          // Historical existence is established from the tip BEFORE a cursor
          // is honoured, so a never-existing path is a 404 even with one.
          const firstPage = await loadHistoryPage(
            { pageSize: query.cursor === null ? query.pageSize : 1, cursor: null },
            path,
            withhold
          );
          if (firstPage.items.length === 0 && firstPage.searchTruncated !== true) return NOT_FOUND;
          if (query.cursor === null) {
            increment("history.page");
            const page = firstPage;
            // #1648 (spec §4.4): a path with no live file whose newest
            // tombstone is a delete names that delete on its first page —
            // only to a caller who reads across deletes.
            const tombstone = await deletedTombstone(path);
            if (
              tombstone === null ||
              (mayWall() && !(await readsAcrossDeletes()))
            ) {
              return { ok: true, value: page };
            }
            const deleted: VersionHistoryDeleted = {
              versionId: tombstone.deleteVersionId,
              at: tombstone.deletedAt,
              by: deletedByOf(tombstone),
              lastVersionId: tombstone.lastVersionId,
            };
            return { ok: true, value: { ...page, deleted } };
          }
        }
        const page = await loadHistoryPage({ pageSize: query.pageSize, cursor: query.cursor }, path, withhold);
        increment("history.page");
        return { ok: true, value: page };
      } catch (err) {
        if (err instanceof InvalidCursorError) {
          return { ok: false, error: { code: "bad_request" } };
        }
        return serverError();
      }
  }

  const store: BackendDocStore = {
    // AGENT-007: this store HONORS addMarker's `scope` window (see below). A
    // section-scoped caller refuses to write through any store that does not
    // assert this, because an optional trailing parameter is silently
    // ignorable and a silently ignored scope boundary is fail-open.
    supportsScopedWrites: true,

    async list(query): Promise<DocResult<DocListPage>> {
      let afterPath: string | null = null;
      if (query.cursor !== null) {
        afterPath = fromBase64Url(query.cursor);
        if (afterPath === null) {
          return { ok: false, error: { code: "bad_request" } };
        }
      }

      const listed = await listTipDocs(false);
      if (!listed.ok) return listed;
      const allDocs: DocListItem[] = listed.value;

      const filtered =
        afterPath !== null ? allDocs.filter((doc) => doc.path > afterPath!) : allDocs;

      const page = filtered.slice(0, query.pageSize);
      const hasMore = filtered.length > query.pageSize;
      const lastItem = page.length > 0 ? page[page.length - 1] : undefined;
      const nextCursor = hasMore && lastItem !== undefined ? toBase64Url(lastItem.path) : null;

      return { ok: true, value: { docs: page, nextCursor } };
    },

    // Issue #513: the sweeps' whole-workspace enumeration, with each row's
    // blob oid — the workspace map's reuse key on this host, where the
    // listing has no `modifiedAt`. Internal (`SweepListItem`): no route or
    // tool serializes it. Same rows, same order as paging `list`.
    listAll: () => listTipDocs(true),

    // Issue #1039: ONE document is one blob at the live head — the same
    // `targetTipState` the write slice reads its target through — never the
    // tip tree. On a cache miss the tree cost a whole-workspace decrypt
    // (2.4–8.9 s in dev), and every commit made the next read a miss. An
    // unsafe spelling reads as absent without a read (`targetTipState`), so
    // it is the same not_found the exact-key tree lookup gave it. The sweeps
    // keep the cached tree through their pinned reader (`sweepReads` below).
    async read(path, opts) {
      if (!isKnownDocPath(path)) return NOT_FOUND;
      try {
        const at = readAtTip(await targetTipState(path), path, opts);
        if (!at.ok) return at;
        // #1642: a stamped thread's block parse runs on the worker thread, so
        // the synchronous `read()` below finds its table cached.
        if (opts?.threadContext !== false && at.value.text !== null) await warmAnchoredBlocks(path, at.value.text);
        return { ok: true, value: await canonicalApprovalVersionIds(at.value.read()) };
      } catch {
        return serverError();
      }
    },

    // Image assets (issue #73): the tip's bytes for ONE path, never decoded.
    // Gated on the asset extension (so this seam can never answer with a
    // document's text) and on path safety, and capped on the RAW bytes —
    // `contentBytes` is the one rule for what a stored FileContent stands for,
    // so a UTF-8-valid asset stored as a string still serves its exact bytes.
    async readAssetBytes(path) {
      // A lookup, so the lookup predicate `read` applies (#1494): an image
      // stored under a name only git's alias rule later refused still shows.
      if (!isSafeStoredPath(path) || !isSyncableAssetPath(path)) return NOT_FOUND;
      try {
        // Assets are NOT in the doc-surface tree (issue #235): one blob,
        // decrypted on its own, at the live tip. Same torn-read guard as the
        // tree readers — head is resolved first and the read pins that oid.
        const tip = await backend.head(SYNC_REF);
        if (tip === null) return NOT_FOUND;
        const stored = await readFileAt(backend, tip, path);
        if (stored === null) return NOT_FOUND;
        const bytes = contentBytes(stored);
        const assetLimit = docByteLimit(path);
        if (bytes.length > assetLimit) {
          return payloadTooLarge(assetLimit);
        }
        increment("docs.read_asset");
        // The tip the bytes were read at — an overwrite's base (issue #473).
        return { ok: true, value: { bytes, versionId: tip } };
      } catch {
        return serverError();
      }
    },

    async readVersion(path, versionId) {
      // Both gates, like rollback: the single-blob seam (issue #235) resolves
      // a path by tree descent, which tolerates shapes the old exact map
      // lookup refused ("docs//a.md", "/docs/a.md"). Refusing them here keeps
      // every read op agreeing on what a path is; without this gate
      // readVersion would answer for spellings `read`/`history` 404. The
      // lookup predicate, as `read` applies it (#1494).
      if (!isSafeStoredPath(path) || !isKnownDocPath(path)) return NOT_FOUND;
      // Issue #1648 (spec D10, D11): a caller outside the deleted-file set
      // reads nothing at or before the path's newest delete — the same
      // not_found as a version that does not exist. Decided before any blob.
      try {
        if (await versionWalled(path, versionId)) return NOT_FOUND;
      } catch {
        return serverError();
      }
      let stored: FileContent | null;
      try {
        // versionId is an opaque token passed straight to the backend; an
        // unknown/invalid one is the same not_found the fs path returns. ONE
        // blob (issue #235): a historical version's whole tree is never
        // materialized to read one document out of it.
        stored = await readFileAt(backend, versionId, path);
      } catch (err) {
        if (isGitNotFound(err)) return NOT_FOUND;
        return serverError();
      }
      if (stored === null) return NOT_FOUND;
      if (isBinaryFormatPath(path)) {
        return { ok: true, value: { encoding: "binary", bytes: contentBytes(stored) } };
      }
      const content = asDocText(stored);
      if (content === null) {
        // Bytes under a text extension: not a text document.
        return NOT_FOUND;
      }
      return { ok: true, value: { encoding: "text", content } };
    },

    async history(path, query) {
      return historyOfVersions(path, query);
    },

    async versionIds(path, opts) {
      // Issue #1186 (spec D11): the same existence gate as `history` above —
      // an empty workspace has no versions of anything; a path absent from
      // the tip exists only if the walk finds a version of it (an empty walk
      // that ran out of budget is `complete: false`, never a 404).
      if (!isKnownDocPath(path)) return NOT_FOUND;
      let atTip: boolean;
      try {
        const tip = await readTipSnapshot();
        if (tip.tip === null) return NOT_FOUND;
        atTip = hasPath(tip.files, path);
      } catch {
        return serverError();
      }
      try {
        // Issue #1648 (spec D10, D11; B-1, B-2): no version whose document
        // was deleted — decided once, before the walk, and left out of it.
        const wall = await pathWallFor(path, []);
        if (wall !== null && !atTip && !wallShowsAny(wall)) return NOT_FOUND;
        const withhold = wall === null ? EMPTY_SET : withheldBy(wall);
        const seen = await docVersionIds(backend, {
          path,
          ...(opts?.ref !== undefined ? { ref: opts.ref } : {}),
          ...(opts?.classifyText === true ? { classifyText: true } : {}),
              ...(withhold.size > 0 ? { withhold } : {}),
        });
        if (!atTip && seen.ids.length === 0 && seen.complete) return NOT_FOUND;
        return { ok: true, value: seen };
      } catch (err) {
        // An unknown `ref` is the backend's typed miss, like readVersion's.
        if (isGitNotFound(err)) return NOT_FOUND;
        return serverError();
      }
    },

    // -----------------------------------------------------------------------
    // Write slice (CWEB-004)
    // -----------------------------------------------------------------------

    async save(path, body, principal) {
      if (!isSafeRelativePath(path)) return NOT_FOUND;
      // Issue #473 (spec D1): a raster image asset is saved through this same
      // door — same create/base/412 contract, same commit funnel, same sync
      // ref a device push of the file lands on. `.svg` stays refused below.
      // Issue #1074: a dot-prefixed location never syncs, so a cloud write
      // there could only ever plant agent/editor config for a device that
      // pulled it from an older server. Refused before any I/O; reads and
      // delete stay open so a file stored before the rule can be removed.
      if (isRefusedSyncLocation(path)) {
        increment("docs.write.path_refused");
        return DOT_LOCATION_REFUSED;
      }
      const isImage = isWritableAssetPath(path);
      if (!isKnownDocPath(path) && !isImage) {
        // A save outside every registered format is rejected exactly like an
        // out-of-scope send-delta path on the sync wire.
        increment("sync.push.out_of_scope_path_rejected");
        // Issue #454: never bare — an agent's PNG save through MCP save_doc
        // otherwise reads as "binary writes are broken" with no rule named.
        return { ok: false, error: { code: "bad_request", detail: unsavableDocPathDetail(path) } };
      }
      // Content discipline (issue #139): exactly one of content /
      // contentBase64, chosen by the path's descriptor encoding; base64 is
      // decoded ONCE here and committed as bytes.
      const resolvedContent = resolveSaveContent(path, body);
      if (!resolvedContent.ok) {
        return { ok: false, error: { code: "bad_request", detail: resolvedContent.detail } };
      }
      // JSON docs must parse (spec: block invalid saves, tolerate on read) —
      // checked before any backend I/O so a broken payload costs nothing.
      // Text formats only: binary rows carry no saveValidation.
      if (resolvedContent.kind === "text") {
        const contentValid = validateDocContentForSave(path, resolvedContent.content);
        if (!contentValid.ok) {
          return { ok: false, error: { code: contentValid.code, detail: contentValid.detail } };
        }
      }
      const newContent: FileContent =
        resolvedContent.kind === "text" ? resolvedContent.content : resolvedContent.bytes;
      const stamp = stampFor(principal, {
        author: body.author,
        principalKind: body.principalKind,
        principalId: body.principalId,
      });
      // A save that CREATES its path is judged against the whole tree
      // (`expectedHead`), so a head_moved re-runs the section against the new
      // tip (D4); an edit never draws head_moved, so it is never re-run.
      return lockedWrite(async (after) => {
        try {
          const state = await targetTipState(path);
          if (!hasPath(state.files, path)) {
            const refused = await refusedCreateDetail(state.tip, path);
            if (refused !== null) {
              increment("docs.write.path_refused");
              return { ok: false, error: { code: "path_refused", detail: refused } };
            }
          }
          // Issue #1102: a marker that arrives as bytes takes the writer's
          // stamp; one the document already holds keeps its own. Decided
          // against the stored copy read under this same lock.
          let toCommit = newContent;
          let restamped = false;
          let reanchoredMarkers: ReanchoredMarker[] = [];
          if (typeof newContent === "string" && formatDescriptorForPath(path)?.supportsMarkers === true) {
            const storedContent = state.files[path];
            const result = restampIntroducedMarkers(
              { [path]: newContent },
              typeof storedContent === "string" ? [storedContent] : [],
              stamp.marker
            );
            if (result.restamped > 0) {
              toCommit = result.files[path]!;
              restamped = true;
              increment("docs.save.restamped");
            }
            // Issue #1295 (spec table-editing-and-row-anchors D14): a comment
            // or question anchored on a table row line follows that row when
            // this save rewrote exactly that row of its table. After the
            // restamp, so a moved envelope is re-serialized with the stamp the
            // document already held for it. A stale base still 412s inside
            // saveLocked; the bytes moved here are then never committed.
            if (typeof storedContent === "string" && typeof toCommit === "string") {
              const reanchor = reanchorTableRowMarkers(storedContent, toCommit);
              if (reanchor.reanchored.length > 0) {
                toCommit = reanchor.content;
                reanchoredMarkers = reanchor.reanchored;
                increment("docs.save.reanchored");
              }
            }
          }
          const saved = await saveLocked(
            after,
            state,
            path,
            toCommit,
            body.baseVersionId,
            signatureOf(stamp),
            DEFAULT_COMMIT_MESSAGE,
            "save",
            [],
            [],
            isImage ? { action: "asset.write" } : undefined,
            guardedWrite(principal, path, state.files[path], toCommit)
          );
          if (!saved.ok) return saved;
          // Issue #741 (stale-signoff spec D12): whose sign-off the committed
          // bytes put out of date, against the stored copy read under this
          // lock. Read-only, after the commit; it never refuses a save.
          const storedBefore = state.files[path];
          const outdated =
            typeof storedBefore === "string" && typeof toCommit === "string"
              ? outdatedBySave(path, storedBefore, toCommit)
              : [];
          return {
            ok: true,
            value: {
              ...saved.value,
              ...(restamped ? { restamped: true as const } : {}),
              ...(reanchoredMarkers.length > 0 ? { reanchoredMarkers } : {}),
              ...(outdated.length > 0 ? { outdated } : {}),
            },
          };
        } catch (err) {
          // Wave D (D4): a refused compare-and-set is lockedWrite's 412, never a 500.
          if (isWriteRefused(err)) throw err;
          increment("docs.write.error");
          return { ok: false, error: { code: "server_error" } };
        }
      }, { retryHeadMoved: true, staleBase: body.baseVersionId });
    },

    async rollback(path, versionId, principal?): Promise<DocResult<RestoreOutcome>> {
      const signature = signatureFor(principal, fallbackCommitAuthor);
      if (isRefusedSyncLocation(path)) return DOT_LOCATION_REFUSED;
      if (!isSafeRelativePath(path) || !isKnownDocPath(path)) return NOT_FOUND;
      // Issue #1648 (spec D11): a version `readVersion` withholds behind the
      // caller's wall cannot be restored either — the same not_found.
      try {
        if (await versionWalled(path, versionId)) return NOT_FOUND;
      } catch {
        return serverError();
      }
      return lockedWrite(async (after) => {
        // The bytes this rollback decided to land, kept for the
        // document_moved re-check in the catch below.
        let target: FileContent | null = null;
        try {
          const state = await targetTipState(path);
          if (state.tip === null || !hasPath(state.files, path)) return NOT_FOUND;

          let restored: FileContent | null;
          try {
            // ONE blob at the chosen version (issue #235).
            restored = await readFileAt(backend, versionId, path);
          } catch (err) {
            // Unknown/foreign versionId maps to not_found with no state
            // change — same as the fs route's `unavailable` outcome.
            if (isGitNotFound(err)) return NOT_FOUND;
            return serverError();
          }
          if (restored === null) return NOT_FOUND;
          // Carried as FileContent end to end: restore must reproduce the
          // version's exact bytes, never a UTF-8 re-encode (issue #41).
          const restoredContent = restored;

          if (contentEquals(restoredContent, state.files[path])) {
            // Chosen version already equals current content; nothing captured.
            return { ok: true, value: { kind: "noop" } };
          }

          const refused =
            principal === undefined ? null : guardedWrite(principal, path, state.files[path], restoredContent);
          if (refused !== null) return { ok: false, error: refused };

          target = restoredContent;
          const newVersionId = await commitVersion(
            {
              files: { [path]: restoredContent },
              // Names the act and its source version (issue #432), so History
              // reads "restored from vN" rather than a plain edit.
              message: restoreCommitMessage(path, versionId),
              author: signature.author,
              ...(signature.committer !== undefined ? { committer: signature.committer } : {}),
              ref: SYNC_REF,
            },
            state.tip,
            "rollback",
            {
              expectedDocuments: expectFrom(state.files, [path]),
              // Issue #1708: the bytes are a copy of `versionId`'s. A purge
              // of the life that version belongs to refuses this commit.
              expectedSources: { [path]: versionId },
            }
          );
          emitCommit(newVersionId, [path], [], [], [], [], contentByteLength(restoredContent));
          const version = { versionId: newVersionId, changedPaths: [path] };
          // After the lock is released (issue #497), before this returns.
          after(async () => {
            try {
              await audit.recordRollback(version);
            } catch {
              increment("replica.audit.error");
            }
          });
          increment("doc.rollback");
          return { ok: true, value: { kind: "restored", version } };
        } catch (err) {
          // A concurrent rollback to the same version converges (the promise
          // the ref-lock kept before #1440): when the document moved under
          // this commit TO the very bytes it would land, the request is the
          // noop it would have been had it read a moment later. A re-check,
          // not a re-run — it lands nothing, so a document that moved to any
          // other bytes is still the 412 below (`head-moved-retry.ts`).
          if (isDocumentMoved(err) && target !== null) {
            const restoredTarget = target;
            const now = await targetTipState(path).catch(() => null);
            if (now !== null && hasPath(now.files, path) && contentEquals(restoredTarget, now.files[path])) {
              return { ok: true, value: { kind: "noop" } };
            }
          }
          // Wave D (D4): a refused compare-and-set is lockedWrite's 412, never a 500.
          if (isWriteRefused(err)) throw err;
          return serverError();
        }
      });
    },

    async addMarker(path, input, principal, scope) {
      if (isRefusedSyncLocation(path)) return DOT_LOCATION_REFUSED;
      // Issue #226 §4: a sign-off REQUEST forwards a wire stamp only when it
      // names the calling principal itself (`markerAuthorInput`) — the same
      // rule the fs store applies, asserted by the shared DocStore contract.
      const stamp = stampFor(
        principal,
        markerAuthorInput(
          input.type,
          { author: input.author, principalKind: input.principalKind, principalId: input.principalId },
          principal
        )
      );
      // Issue #206: only an approval_request records a versionId, so the
      // per-document lookup is skipped for every other marker type rather than
      // costing a log walk per comment. Resolved BEFORE the critical section —
      // see `ownLatestVersionId` for why a budget-length walk must never run
      // inside the critical section, and why doing it outside is safe.
      const docVersionId =
        input.type === "approval_request" ? await ownLatestVersionId(path) : null;
      return lockedWrite(async (after) => {
        try {
          const state = await targetTipState(path);
          const content = await readForWrite(path, state);
          if (!content.ok) return content;
          // #1642: the placement parse (every marker) and a new comment's
          // context stamp run on the worker thread, not in the transform below.
          // Off (DRAFTMESH_BLOCK_TABLE_WORKER unset), nothing runs here at all.
          if (blockTableWorkerEnabled()) {
            await Promise.all([
              warmPlacementOutline(
                path,
                content.value,
                listPlacementQuery(content.value, input, path, scope?.searchWindow)
              ),
              input.type === "comment" || input.type === "question"
                ? warmAnchoredBlocks(path, content.value, { forWrite: true })
                : undefined,
            ]);
          }

          // The window (when a section-scoped caller supplied one) is applied
          // HERE, inside the critical section, so the bytes the quote is
          // searched in are the bytes the commit lands on — and so a quote
          // that resolves only OUTSIDE the granted slice is a rejection rather
          // than a silent re-anchor. `resolution_invalid` is the transform's
          // own scope refusal; the caller maps it to its no-leak 404.
          const computed = timePhaseSync("docs.transform", () =>
            computeAddMarker(content.value, input, stamp, path, {
              ...(scope === undefined ? {} : { searchWindow: scope.searchWindow }),
              ...(docVersionId !== null ? { docVersionId } : {}),
            })
          );
          if (!computed.ok) {
            return markerOpFailure(computed);
          }

          const wr = await saveLocked(
            after,
            state,
            path,
            computed.newContent,
            input.baseVersionId,
            signatureOf(stamp),
            DEFAULT_COMMIT_MESSAGE,
            "marker",
            // Issue #226: the mint receipt, built HERE from the id the
            // transform returned and this call's path — never from `input`.
            [{ path, markerId: computed.marker.id, type: computed.marker.type }]
          );
          if (!wr.ok) return wr;

          if (computed.orphaned) {
            increment("marker.add.orphaned");
          }
          increment("marker.add");
          return { ok: true, value: { marker: computed.marker, versionId: wr.value.versionId } };
        } catch (err) {
          // Wave D (D4): a refused compare-and-set is lockedWrite's 412, never a 500.
          if (isWriteRefused(err)) throw err;
          return serverError();
        }
      }, { staleBase: input.baseVersionId });
    },

    async patchMarker(path, markerId, input, principal) {
      if (isRefusedSyncLocation(path)) return DOT_LOCATION_REFUSED;
      if (input.action !== undefined) {
        // Decide actions go through decideSuggestion (route already branches;
        // shared defensive guard).
        return BAD_REQUEST;
      }
      const stamp = stampFor(
        principal,
        input.addReply !== undefined
          ? {
              author: input.addReply.author,
              principalKind: input.addReply.principalKind,
              principalId: input.addReply.principalId,
            }
          : {}
      );
      return lockedWrite(async (after) => {
        try {
          const state = await targetTipState(path);
          const content = await readForWrite(path, state);
          if (!content.ok) return content;
          // #1642: a reply re-stamps its thread's context; parse on the worker.
          if (input.addReply !== undefined) await warmAnchoredBlocks(path, content.value, { forWrite: true });

          // #1188: the reply-author gate of editReply / withdrawReply admits
          // either id this host knows the session person by — the WorkOS user
          // id the stamp carries, or the principal row id beside it.
          const aliases = aliasesFor(principal);
          const computed = timePhaseSync("docs.transform", () =>
            computePatchMarker(
              content.value,
              markerId,
              input,
              stamp,
              path,
              aliases !== undefined ? { aliases } : undefined
            )
          );
          // `detail` rides along, exactly as on the local daemon path: several
          // distinct sign-off refusals share `bad_request`, so a bare code
          // would tell the caller nothing about which rule they hit.
          if (!computed.ok) {
            return markerOpFailure(computed);
          }

          if (computed.kind === "noop") {
            return { ok: true, value: { marker: computed.marker, versionId: state.tip ?? "" } };
          }

          const wr = await saveLocked(
            after,
            state,
            path,
            computed.newContent,
            input.baseVersionId,
            signatureOf(stamp),
            DEFAULT_COMMIT_MESSAGE,
            "marker"
          );
          if (!wr.ok) return wr;

          if (input.addReply !== undefined) increment("marker.reply");
          if (input.status === "resolved") increment("marker.resolve");
          if (input.assignedTo !== undefined) increment("marker.assign");
          if (input.editReply !== undefined) increment("marker.reply_edit");
          if (input.withdrawReply !== undefined) increment("marker.reply_withdraw");
          if (
            input.addReply === undefined &&
            input.status === undefined &&
            input.assignedTo === undefined &&
            input.editReply === undefined &&
            input.withdrawReply === undefined
          ) {
            increment("marker.patch");
          }
          return { ok: true, value: { marker: computed.marker, versionId: wr.value.versionId } };
        } catch (err) {
          // Wave D (D4): a refused compare-and-set is lockedWrite's 412, never a 500.
          if (isWriteRefused(err)) throw err;
          return serverError();
        }
      }, { staleBase: input.baseVersionId });
    },

    async decideSuggestion(path, markerId, input, principal) {
      if (isRefusedSyncLocation(path)) return DOT_LOCATION_REFUSED;
      const stamp = stampFor(principal, input);
      return lockedWrite(async (after) => {
        try {
          const state = await targetTipState(path);
          const content = await readForWrite(path, state);
          if (!content.ok) return content;

          const computed = computeDecideSuggestion(content.value, markerId, input.action, stamp, input.reason);
          if (!computed.ok) return markerOpFailure({ code: computed.code, ...(computed.cause !== undefined ? { cause: computed.cause } : {}) });
          // Issue #1102: an accepted replacement is bytes too. A marker it
          // carries is introduced by whoever accepts it, never by the name
          // written into the suggestion's text.
          const newContent = restampIntroducedMarkers(
            { [path]: computed.newContent },
            [content.value],
            stamp.marker
          ).files[path]!;
          // A sign-off hidden in a replacement would now stand in the name of
          // whoever decided the edit. A decision comes only from recordApproval.
          const markersBefore = parseMarkers(content.value).annotations;
          const markersAfter = parseMarkers(newContent).annotations;
          if (introducedApprovals(markersBefore, markersAfter).length > 0) {
            return {
              ok: false,
              error: {
                code: "bad_request",
                detail: "Deciding this suggestion would add a sign-off to the document. Remove the suggestion by editing the document instead.",
              },
            };
          }
          // Nor may the replacement swallow or settle any OTHER marker.
          const others = markersBefore.filter((m) => m.id !== markerId || m.type !== "suggestion");
          const refused = principal.writeGuard?.(path, others, markersAfter) ?? null;

          const wr = await saveLocked(
            after,
            state,
            path,
            newContent,
            input.baseVersionId,
            signatureOf(stamp),
            computed.commitMessage,
            "decision",
            [],
            // Issue #275: the decide receipt — the marker's own author stamp,
            // read by the transform that removed it, plus this call's path.
            // Reaches the commit event only through `saveLocked`, so a row
            // can never be written for a decision that did not commit.
            [
              {
                path,
                markerId,
                decision: computed.action === "accept" ? "accepted" : "rejected",
                authorPrincipalId: computed.author.principalId,
                authorPrincipalKind: computed.author.principalKind,
              },
            ],
            undefined,
            refused
          );
          if (!wr.ok) return wr;

          increment(computed.action === "accept" ? "marker.suggestion.accept" : "marker.suggestion.reject");
          // #741 D12: an Accept that moved the prose under a standing
          // sign-off says whose. Reject removes only a marker, so lists none.
          const outdated = outdatedBySave(path, content.value, newContent);
          return {
            ok: true,
            value: {
              versionId: wr.value.versionId,
              content: newContent,
              ...(outdated.length > 0 ? { outdated } : {}),
            },
          };
        } catch (err) {
          // Wave D (D4): a refused compare-and-set is lockedWrite's 412, never a 500.
          if (isWriteRefused(err)) throw err;
          return serverError();
        }
      }, { staleBase: input.baseVersionId });
    },

    async queryMarkers(query, principal, queryOpts) {
      const page = await queryMarkersUncanonical(query, principal, queryOpts);
      if (!page.ok || backend.resolveVersionToken === undefined) return page;
      // D11: the inbox numbers an approval from its payload versionId; a
      // pre-cutover approval carries a legacy oid, canonicalised here exactly
      // as `read` canonicalises it (response only, never the bytes).
      const markers = page.value.items.map((item) => item.marker);
      const canon = await canonicalApprovalVersionIds({ encoding: "text", content: "", markers, contentHash: "" } as ReadResult);
      if (canon.encoding !== "text") return page;
      return { ok: true, value: { ...page.value, items: page.value.items.map((item, i) => ({ ...item, marker: canon.markers[i]! })) } };
    },


    async recordApproval(path, input, principal, approval) {
      if (isRefusedSyncLocation(path)) return DOT_LOCATION_REFUSED;
      // Approvals never accept a wire author (D5/AC7): empty input forces the
      // session-principal stamp.
      const stamp = stampFor(principal);
      // Issue #206: pin the document's OWN latest version, not the
      // workspace-global base, so the badge can number the record against
      // per-document history. Null falls back to the base. Resolved BEFORE the
      // critical section — see `ownLatestVersionId` for why a budget-length
      // walk must never run inside the critical section, and why
      // resolving it outside is safe (the write gate is per-document).
      const docVersionId = await ownLatestVersionId(path);
      return lockedWrite(async (after) => {
        try {
          const state = await targetTipState(path);
          const content = await readForWrite(path, state);
          if (!content.ok) return content;

          // The auto-close reads the approver under every id this host knows
          // them by (#274): a request the roster addressed by row id closes
          // when the WorkOS-stamped session answers it.
          const aliases = aliasesFor(principal);
          const computed = timePhaseSync("docs.transform", () =>
            computeApproval(content.value, path, input, stamp, {
              ...(docVersionId !== null ? { docVersionId } : {}),
              ...(aliases !== undefined ? { aliases } : {}),
              // Issue #887 D10.2: the host-resolved seat, written into the
              // payload so the standing counts it as "reviewed", not approved.
              ...(principal.principalId.startsWith("apitoken-") ? { keepRequests: true } : {}),
              ...(approval?.seat === "reviewer" ? { seat: "reviewer" as const } : {}),
            })
          );
          if (!computed.ok) return markerOpFailure({ code: computed.code, ...(computed.cause !== undefined ? { cause: computed.cause } : {}) });

          const wr = await saveLocked(
            after,
            state,
            path,
            computed.newContent,
            input.baseVersionId,
            signatureOf(stamp),
            computed.commitMessage,
            "approval",
            // Issue #226: the mint receipt for the decision record this
            // transform wrote (latest-wins may have REUSED the principal's
            // prior marker id — the receipt is what tells the tap this is a
            // fresh mint and not a rewrite). Built from the transform's own
            // answer and this call's path, never from `input`.
            [{ path, markerId: computed.markerId, type: "approval" }]
          );
          if (!wr.ok) return wr;

          increment(input.decision === "approved" ? "marker.approval.approve" : "marker.approval.request_changes");
          return {
            ok: true,
            value: {
              versionId: wr.value.versionId,
              approvals: computed.approvals,
              markerId: computed.markerId,
              markerPrincipalId: principal.principalId,
              contentHash: computed.contentHash,
              resolvedRequestIds: computed.resolvedRequestIds,
            },
          };
        } catch (err) {
          // Wave D (D4): a refused compare-and-set is lockedWrite's 412, never a 500.
          if (isWriteRefused(err)) throw err;
          return serverError();
        }
      }, { staleBase: input.baseVersionId });
    },

    // -----------------------------------------------------------------------
    // Workspace export / import (Phase 2 wave A, #1407;
    // specs/workspace-export-import-design.md)
    // -----------------------------------------------------------------------

    /**
     * The whole tree at one version (spec D3/D4), as a listing and a reader
     * for one file of it. An export IS the whole workspace, but it is never
     * the whole workspace in memory (issue #1501: a 526-document workspace
     * read as one snapshot took the dev host down): the route sums the
     * listing, refuses what cannot fit, then reads a file at a time. Reached
     * only through the bounded export route (#1064's limiter), never from a
     * hot read path (#235). Images ride along: the doc-surface cache shape
     * excludes them by design, so this reads the backend directly with the
     * export predicate.
     */
    async exportSnapshot(versionId): Promise<DocResult<WorkspaceSnapshot>> {
      try {
        let at: string;
        if (versionId === null) {
          const tip = await backend.head(SYNC_REF);
          if (tip === null) {
            return {
              ok: true,
              value: {
                versionId: "",
                files: [],
                read: async () => {
                  throw new Error("exportSnapshot: an empty workspace has no file to read");
                },
              },
            };
          }
          at = tip;
        } else {
          // Resolve the token to the commit it names: a ref spelling ("main",
          // "HEAD") would otherwise export at a moving name and record THAT
          // as the manifest's (and X-DM-Export-Version's) version.
          let resolved: string | null;
          try {
            resolved = await backend.head(versionId);
          } catch (err) {
            if (isGitNotFound(err)) return NOT_FOUND;
            throw err;
          }
          if (resolved === null) return NOT_FOUND;
          at = resolved;
        }
        // Issue #1501: a LISTING, never the tree. The version store answers
        // with each document's recorded size and its blob address in one
        // query (`blobEntries`); a backend without it gives the paths alone
        // (`blobOids`, or a snapshot whose filter records every path and
        // admits none), and a size is then learned only as a file is read.
        // No content is read, inflated or decrypted here.
        const oids = new Map<string, string>();
        let files: { path: string; bytes: number | null }[];
        try {
          files = await timePhase("docs.export_snapshot", async () => {
            if (backend.blobEntries !== undefined && backend.readBlob !== undefined) {
              const entries = await backend.blobEntries(at, { include: isWorkspaceExportPath });
              return [...entries].map(([path, entry]) => {
                oids.set(path, entry.oid);
                return { path, bytes: entry.bytes };
              });
            }
            if (backend.blobOids !== undefined) {
              const paths = await backend.blobOids(at, { include: isWorkspaceExportPath });
              return [...paths.keys()].map((path) => ({ path, bytes: null }));
            }
            const paths: string[] = [];
            await backend.snapshot(at, {
              include: (path) => {
                if (isWorkspaceExportPath(path)) paths.push(path);
                return false;
              },
            });
            return paths.map((path) => ({ path, bytes: null }));
          });
        } catch (err) {
          if (isGitNotFound(err)) return NOT_FOUND;
          throw err;
        }
        files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        // Issue #1648 (spec D10, D16): at a PAST version, a caller outside the
        // deleted-file set gets no file whose document has since been deleted
        // (followed through renames and restores), and is told nothing of
        // it. The tip holds no deleted file, so a current export is untouched.
        let withheld: ReadonlySet<string> = EMPTY_SET;
        // The caller's standing is asked first: a reader of deleted files
        // pays no query for it (B-1 review), and anyone else ONE statement.
        if (versionId !== null && mayWall() && backend.unreadablePathsAt !== undefined && !(await readsAcrossDeletes())) {
          const unreadable = await backend.unreadablePathsAt(at);
          if (unreadable.size > 0) {
            increment("docs.tombstone_reads.walled");
            withheld = unreadable;
            files = files.filter((f) => !unreadable.has(f.path));
          }
        }
        // One file per call, and never through a plaintext cache that would
        // keep it: an export reads every image once, and a cache that held
        // them would evict the documents the doc surface is serving.
        const read = async (path: string): Promise<FileContent> => {
          if (withheld.has(path)) throw new Error("exportSnapshot: a listed file is absent at its own version");
          const oid = oids.get(path);
          const content =
            oid !== undefined ? await backend.readBlob!(oid, { cache: false }) : await readFileAt(backend, at, path);
          if (content === null) throw new Error("exportSnapshot: a listed file is absent at its own version");
          return content;
        };
        return { ok: true, value: { versionId: at, files, read } };
      } catch {
        increment("docs.export_snapshot.error");
        return serverError();
      }
    },

    /**
     * Every admissible file as ONE new version (spec D5/D6). Per-file rules
     * are `save`'s — safe path, no refused (dot-prefixed) location, a
     * registered format or a writable image, the per-class byte cap, image
     * bytes that match their extension, text that is valid UTF-8 and passes
     * the format's save validation — applied BEFORE the lock, so a batch with
     * a bad file costs no critical-section time. Bytes are committed verbatim:
     * no restamp, no reanchor (D6 — an exported marker keeps its author; what
     * a file says about who wrote it is data, never authority, ADR-032).
     * Additive: nothing is deleted.
     */
    async importFiles(input: ImportFilesInput, principal: DocPrincipal): Promise<DocResult<ImportFilesResult>> {
      // #1506 (D14): the listing is judged in three steps, cheapest first,
      // and only what can still land is ever read or staged.
      //  1. Path-only verdicts, per entry: an unsafe or out-of-scope path, a
      //     size declared over its cap. No read.
      //  2. Before anything is read, the section's own deterministic
      //     refusals, decided once outside the lock against the names at the
      //     current tip: the file/folder collisions and refused new paths
      //     (`decideImportCreates`, the SAME decision the section runs) and
      //     "nothing can be imported". Either answers here with nothing read
      //     and no blob staged — a refusal must not leave the store holding
      //     bytes no version references. A path refused by the names is never
      //     read. The section still runs every check itself: they decide
      //     races with other writers.
      //  3. ONE pass over what remains, a file at a time (a few in flight):
      //     read it, judge it by `save`'s rules, and — on a backend that can
      //     — store its blob now and keep only the address, so nothing here
      //     holds more than the files in flight and the section commits by
      //     address. A backend without `stageBlob` keeps the admitted content
      //     in memory, as before.
      type Outcome =
        | { kind: "refused"; path: string; reason: ImportFileSkipReason; detail?: string }
        | { kind: "omitted" }
        | { kind: "admitted"; path: string; entry: AdmittedImport }
        // A validate-only pass's admission: judged, nothing kept or staged.
        | { kind: "valid"; path: string };
      type ImportEntry = ImportFilesInput["files"][number];
      const nothingToImport = (): DocResult<ImportFilesResult> => ({
        ok: false,
        error: { code: "bad_request", detail: "nothing in the archive can be imported" },
      });
      /** Every name in the tree at `tip` — names only, no blob is read. */
      const namesAtTip = async (tip: string | null): Promise<string[]> => {
        const names: string[] = [];
        if (tip !== null) {
          await backend.snapshot(tip, {
            include: (p) => {
              names.push(p);
              return false;
            },
          });
        }
        return names;
      };
      const stage = backend.stageBlob?.bind(backend);
      const tooLarge = (path: string, limit: number): Outcome => ({
        kind: "refused",
        path,
        reason: "too_large",
        detail: importTooLargeDetail(limit),
      });
      const pathVerdict = (file: ImportEntry): Outcome | null => {
        const path = file.path;
        if (!isSafeRelativePath(path) || path.includes("\\") || isRefusedSyncLocation(path)) {
          return { kind: "refused", path, reason: "unsafe_path" };
        }
        if (!isImportablePath(path)) {
          return { kind: "refused", path, reason: "out_of_scope", detail: unsavableDocPathDetail(path) };
        }
        // The listed size, so a file declared over its cap costs no read.
        const limit = docByteLimit(path);
        return file.bytes > limit ? tooLarge(path, limit) : null;
      };
      const admit = async (path: string, content: FileContent, stopped: () => boolean, keep: boolean): Promise<Outcome> => {
        if (!keep) return { kind: "valid", path };
        const markers =
          principal.writeGuard !== undefined ? { markers: markersIn(path, content) } : {};
        if (stage === undefined) return { kind: "admitted", path, entry: { content, ...markers } };
        // The pass already failed: store nothing more.
        if (stopped()) throw IMPORT_PASS_STOPPED;
        // The SAME value the in-memory path commits (the decoded text, BOM
        // and all, or the bytes): what is stored, and recorded, is identical.
        const staged = await stage(content);
        return { kind: "admitted", path, entry: { staged, byteLength: staged.bytes, ...markers } };
      };
      /**
       * Step 3 for one entry that passed `pathVerdict`. `keep` false is the
       * validate-only pass: the same judgment, nothing kept or staged.
       */
      const judgeContent = async (file: ImportEntry, stopped: () => boolean, keep: boolean): Promise<Outcome> => {
        const path = file.path;
        const limit = docByteLimit(path);
        if (stopped()) throw IMPORT_PASS_STOPPED;
        let data: Uint8Array | null;
        try {
          data = await file.read();
        } catch (err) {
          throw new CallerReadFailed(err);
        }
        if (data === null) return { kind: "omitted" };
        // The content rules live in ONE place the export reads too (#1517).
        const verdict = judgeImportContent(path, data, limit);
        if (!verdict.ok) {
          return { kind: "refused", path, reason: verdict.reason, ...(verdict.detail === undefined ? {} : { detail: verdict.detail }) };
        }
        return admit(path, verdict.content, stopped, keep);
      };

      // Step 1.
      const listing = input.files;
      const pathOutcomes = new Array<Outcome | undefined>(listing.length);
      const pending: number[] = [];
      for (let i = 0; i < listing.length; i++) {
        const verdict = pathVerdict(listing[i]!);
        if (verdict === null) pending.push(i);
        else pathOutcomes[i] = verdict;
      }
      // Unique, in listing order: the order the section's map would hold them.
      const candidates = [...new Set(pending.map((i) => listing[i]!.path))];
      if (candidates.length === 0) return nothingToImport();

      // Step 2.
      let names: string[];
      let refusedByNames: Map<string, string>;
      try {
        names = await namesAtTip(await backend.head(SYNC_REF));
        const decided = decideImportCreates(candidates, names);
        refusedByNames = decided.refused;
        if (candidates.every((p) => refusedByNames.has(p))) return nothingToImport();
      } catch {
        increment("docs.import.error");
        return serverError();
      }

      // Step 3. A throw from the source's own read() leaves as it came (the
      // route's hang-up is not a server error); a failure of the store's own
      // work — a blob that failed to store — is. Either way every file in
      // flight has settled before this returns: no read or staging write
      // outlives the call. No version was written (a staged blob is
      // unreferenced, like a crash's). `keep` false is the validate-only
      // pass: every outcome it reaches is step 3's, and nothing is staged.
      // `prior` is that pass's outcomes: the staging pass after it re-reads
      // only what it found valid, and keeps every other verdict (a refusal,
      // an omitted read) — a file that will not land is read once.
      type Pass =
        | { ok: true; outcomes: Array<Outcome | undefined>; preRefused: Map<string, string> }
        | { ok: false; result: DocResult<ImportFilesResult> };
      const runPass = async (keep: boolean, prior?: ReadonlyArray<Outcome | undefined>): Promise<Pass> => {
        const outcomes = [...pathOutcomes];
        const preRefused = new Map(refusedByNames);
        const judgeAll = async (indices: readonly number[]): Promise<DocResult<ImportFilesResult> | null> => {
          try {
            const judged = await mapInOrder(indices, IMPORT_FILES_IN_FLIGHT, (i, stopped) => {
              const known = prior?.[i];
              return known !== undefined && known.kind !== "valid"
                ? Promise.resolve(known)
                : judgeContent(listing[i]!, stopped, keep);
            });
            indices.forEach((i, k) => {
              outcomes[i] = judged[k];
            });
            return null;
          } catch (err) {
            if (err instanceof CallerReadFailed) throw err.cause;
            increment("docs.import.error");
            return serverError();
          }
        };
        const failed = await judgeAll(pending.filter((i) => !preRefused.has(listing[i]!.path)));
        if (failed !== null) return { ok: false, result: failed };
        // A path refused in step 2 only because of ANOTHER candidate that its
        // content then kept out ("notes.md" invalid, "notes.md/a.md" fine; a
        // case twin listed after an invalid spelling) would land in the
        // section: re-decide over what was admitted plus the refused, and judge
        // what that frees. A few rounds; past them a refusal stands.
        for (let round = 0; round < IMPORT_RESCUE_ROUNDS && preRefused.size > 0; round++) {
          const admittedPaths = new Set<string>();
          for (const outcome of outcomes) {
            if (outcome?.kind === "admitted" || outcome?.kind === "valid") admittedPaths.add(outcome.path);
          }
          const again = decideImportCreates(
            candidates.filter((p) => admittedPaths.has(p) || preRefused.has(p)),
            names
          ).refused;
          const freed = new Set([...preRefused.keys()].filter((p) => !again.has(p)));
          if (freed.size === 0) break;
          for (const p of freed) preRefused.delete(p);
          const retry = await judgeAll(pending.filter((i) => freed.has(listing[i]!.path)));
          if (retry !== null) return { ok: false, result: retry };
        }
        return { ok: true, outcomes, preRefused };
      };

      const pass = await runPass(true);
      if (!pass.ok) return pass.result;
      const { outcomes, preRefused } = pass;

      // Applied in listing order, so a repeated path keeps its LAST admitted
      // entry (at its first position) and every refusal is reported — the
      // old loop's answer.
      const refusedBeforeLock: ImportFilesResult["skipped"] = [];
      const admittedBeforeLock = new Map<string, AdmittedImport>();
      for (const outcome of outcomes) {
        if (outcome === undefined || outcome.kind === "omitted" || outcome.kind === "valid") continue;
        if (outcome.kind === "refused") {
          const { path, reason, detail } = outcome;
          refusedBeforeLock.push({ path, reason, ...(detail === undefined ? {} : { detail }) });
          continue;
        }
        admittedBeforeLock.set(outcome.path, outcome.entry);
      }
      for (const [path, detail] of preRefused) refusedBeforeLock.push({ path, reason: "path_refused", detail });
      if (admittedBeforeLock.size === 0) return nothingToImport();
      const stamp = stampFor(principal);
      // Re-run on head_moved (D4): every attempt re-walks the names at its
      // own tip, re-decides create-or-overwrite, the collisions and the
      // admission, and re-commits. Nothing is read or staged again: the
      // admitted map above is the re-run's input too (#1506). On a backend
      // without `stageBlob` the commit re-uploads, which the sealed store
      // dedups by sha256 within the tenant.
      return lockedWrite(async (after) => {
        // The section prunes and reports against its OWN copies of the
        // pre-section maps, so nothing outside it is mutated — which is also
        // what makes it safe to re-run.
        const skipped: ImportFilesResult["skipped"] = [...refusedBeforeLock];
        const toWrite = new Map(admittedBeforeLock);
        try {
          const tip = await backend.head(SYNC_REF);
          // The existing tree's NAMES only (no blob is read), for the same
          // create-time checks `save` runs per path: a file/folder collision,
          // a refused new path — the step-2 decision, now against this
          // attempt's tip and only what was admitted. Committing a colliding
          // pair would throw inside the backend.
          const names = await namesAtTip(tip);
          const decided = decideImportCreates([...toWrite.keys()], names);
          for (const [path, detail] of decided.refused) {
            skipped.push({ path, reason: "path_refused", detail });
            toWrite.delete(path);
          }
          // Issue #1713 (spec 5.2): an imported file never takes the name of a
          // document a copyright takedown made unavailable — skipped and
          // reported, so one held name does not refuse the whole import. The
          // backend's check in `commit` remains the authority for a takedown
          // that lands between this read and the commit.
          const held = new Map<string, string>();
          for (const path of await namesHeldByTakedown(decided.created)) {
            held.set(path, PATH_UNAVAILABLE_DETAIL);
          }
          for (const [path, detail] of held) {
            skipped.push({ path, reason: "path_refused", detail });
            toWrite.delete(path);
          }
          const created = decided.created.filter((path) => !held.has(path));
          if (toWrite.size === 0) return nothingToImport();
          if (principal.writeGuard !== undefined) {
            const stored = tip === null ? {} : (await readDocTipSnapshot(backend, workspaceId, tip)).files;
            for (const [path, entry] of toWrite) {
              const refused = principal.writeGuard(path, markersIn(path, stored[path]), entry.markers ?? []);
              if (refused !== null) return { ok: false, error: refused };
            }
          }
          const files: Record<string, FileContent> = {};
          const staged: Record<string, StagedBlob> = {};
          let writtenBytes = 0;
          for (const [path, entry] of toWrite) {
            // Counted from what is COMMITTED, after the in-lock refusals: a
            // refused file's bytes must not reach the storage meter.
            if ("staged" in entry) {
              staged[path] = entry.staged;
              writtenBytes += entry.byteLength;
            } else {
              files[path] = entry.content;
              writtenBytes += contentByteLength(entry.content);
            }
          }
          const paths = [...toWrite.keys()].sort();
          const createdPaths = created.filter((p) => toWrite.has(p));
          // Wave D (D4): an import decides, path by path, against the WHOLE
          // tree's names at `tip` — create or overwrite, the file/folder
          // collision, the case/accent fold — so its commit is the
          // whole-workspace compare-and-set: any commit since that read
          // refuses it (`head_moved`, then a re-run against the new tip)
          // rather than reviving a path a concurrent delete removed (and
          // counting it modified), or landing a create beside a concurrent
          // case-fold twin or across a concurrent folder. Each created path (and its ancestor folders)
          // is also expected absent, the per-document half of the same gate.
          const expectedAbsent = new Set<string>();
          for (const p of createdPaths) for (const q of [p, ...ancestorFolders(p)]) expectedAbsent.add(q);
          const versionId = await commitVersion(
            {
              files,
              ...(Object.keys(staged).length > 0 ? { staged } : {}),
              message: input.message,
              author: stamp.commitAuthor,
              ...(stamp.commitCommitter !== undefined ? { committer: stamp.commitCommitter } : {}),
              ref: SYNC_REF,
            },
            tip,
            "import",
            { expectedHead: tip, expectedDocuments: expectFrom({}, expectedAbsent) }
          );
          emitCommit(versionId, paths, createdPaths, [], [], [], writtenBytes);
          after(async () => {
            try {
              await audit.record({ versionId, changedPaths: paths, addedPaths: createdPaths });
            } catch {
              increment("replica.audit.error");
            }
            if (opts.onImportCreated !== undefined && createdPaths.length > 0) {
              try {
                await opts.onImportCreated(createdPaths);
              } catch {
                increment("docs.origin.record_failed", { op: "import" });
              }
            }
          });
          increment("docs.import");
          record("docs.import.files", paths.length);
          skipped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
          return { ok: true, value: { versionId, imported: paths, skipped } };
        } catch (err) {
          // Wave D (D4): a refused compare-and-set is lockedWrite's 412, never a 500.
          if (isWriteRefused(err)) throw err;
          increment("docs.import.error");
          return serverError();
        }
      }, { retryHeadMoved: true });
    },

    async rename(input, principal?): Promise<DocResult<RenameResult>> {
      const signature = signatureFor(principal, fallbackCommitAuthor);
      // Unsafe paths are not_found, same as save's gate above (line ~540) —
      // an escape attempt learns nothing about what the store holds. Out-of-
      // scope extensions are bad_request: the cloud store's ADR-013 scope
      // (same rejection as the sync wire).
      // The source is looked up, the destination created (#1494): a name
      // only git's alias rule refuses can be moved OUT of, never into.
      if (!isSafeStoredPath(input.from) || !isSafeRelativePath(input.to)) return NOT_FOUND;
      if (!isKnownDocPath(input.from) || !isKnownDocPath(input.to)) {
        increment("sync.push.out_of_scope_path_rejected");
        return BAD_REQUEST;
      }
      // A rename may not change the document's FORMAT. Since the syncable set
      // widened to include `.html`, `foo.md` → `foo.html` would otherwise be
      // admitted: the bytes stay Markdown while every surface (renderer,
      // editor, marker splice-offset safety) flips to the HTML branch on the
      // strength of the extension alone. Converting a document is a real
      // operation with real work behind it, not a rename.
      if (docFormatForPath(input.from) !== docFormatForPath(input.to)) return BAD_REQUEST;
      // Issue #1074: never INTO a dot-prefixed location (moving a file out of
      // one is fine — that only makes it ordinary, syncable content).
      if (isRefusedSyncLocation(input.to)) {
        increment("docs.write.path_refused");
        return DOT_LOCATION_REFUSED;
      }

      const fromRel = posixPath.normalize(input.from);
      const toRel = posixPath.normalize(input.to);

      return lockedWrite(async (after) => {
        try {
          // The one write that needs a TREE (the referrer scan). Head is
          // resolved inside the critical section and the tree read through
          // the cache UNDER THAT OID (issue #497): the entry for an oid is that
          // commit's immutable tree, so the existence checks and the base
          // check below see exactly the tip this rename commits on — and a
          // warm workspace pays nothing to rename. The shared map is only
          // read, never mutated.
          const tip = await backend.head(SYNC_REF);
          const state: TipState =
            tip === null ? { tip: null, files: {} } : await readDocTipSnapshot(backend, workspaceId, tip);

          // No-op: same normalized path.
          if (fromRel === toRel) {
            return {
              ok: true,
              value: { versionId: state.tip ?? "", updated: [], skipped: [] },
            };
          }

          // Existence checks: source must exist, destination must not.
          if (!hasPath(state.files, fromRel)) return NOT_FOUND;
          if (hasPath(state.files, toRel)) return BAD_REQUEST;
          {
            const refused = await refusedCreateDetail(state.tip, toRel, fromRel);
            if (refused !== null) {
              increment("docs.write.path_refused");
              return { ok: false, error: { code: "path_refused", detail: refused } };
            }
          }

          // Optimistic base check — workspace-grained, like the fs rename.
          if (state.tip === null || input.baseVersionId !== state.tip) {
            // Issue #1582: workspace-grained, so `workspace_moved` — unless
            // the base names no version here at all (read only on this
            // refusal path). Never a mover: no single document moved.
            const base = state.tip === null ? ({ kind: "unknown" } as const) : await readBase(input.baseVersionId, fromRel);
            return staleRefusal(base.kind === "unknown" ? "base_unknown" : "workspace_moved", state.tip);
          }

          // Plan reference updates (best-effort, confidence-gated) across
          // every other markdown document in the snapshot — the same shared
          // rewrite rule the fs implementation applies to its walk.
          const referrers = Object.keys(state.files).filter(
            (f) => f !== fromRel && hasMarkdownExt(f)
          );

          const updatedFiles: string[] = [];
          const skippedItems: { path: string; reason: string }[] = [];
          const filesToWrite: Record<string, string> = {};

          for (const refRel of referrers) {
            const refText = asDocText(state.files[refRel]);
            if (refText === null) continue; // bytes under .md: not a document
            const { newContent, updated, skippedReasons } = processReferrerContent(
              refText,
              refRel,
              fromRel,
              toRel
            );
            if (updated) {
              filesToWrite[refRel] = newContent;
              updatedFiles.push(refRel);
            }
            for (const reason of skippedReasons) {
              skippedItems.push({ path: refRel, reason });
            }
          }

          // Apply the whole rename as ONE new version: moved file + rewritten
          // referrers, source removed (overlay semantics carry every other
          // file forward untouched).
          const versionId = await commitVersion(
            {
              files: { [toRel]: state.files[fromRel]!, ...filesToWrite },
              message: DEFAULT_COMMIT_MESSAGE,
              author: signature.author,
              ...(signature.committer !== undefined ? { committer: signature.committer } : {}),
              ref: SYNC_REF,
              deletePaths: [fromRel],
            },
            state.tip,
            "rename",
            // Rename's gate is workspace-grained (`base === tip` above, and
            // the referrer scan read every document at this tip), so its
            // commit is the whole-workspace compare-and-set too; the
            // per-document expectations name what it writes and deletes. It
            // is NOT re-run on head_moved: the caller's base would no longer
            // be the tip, so every re-run would answer the same 412.
            {
              expectedHead: state.tip,
              expectedDocuments: expectFrom(state.files, [
                toRel,
                ...ancestorFolders(toRel),
                ...Object.keys(filesToWrite),
                fromRel,
              ]),
            }
          );
          // The renamed-away source counts as touched too: a client showing
          // fromRel needs the change signal as much as one showing toRel.
          // Semantically the destination is CREATED and the source DELETED —
          // a subscription on the destination sees `doc.created`, and one on
          // the source sees nothing (Phase A has no deletion trigger).
          emitCommit(
            versionId,
            [toRel, fromRel, ...updatedFiles],
            [toRel],
            [fromRel],
            [],
            [],
            contentByteLength(state.files[fromRel]!) +
              Object.values(filesToWrite).reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0)
          );
          // After the lock is released (issue #497), before this returns.
          after(async () => {
            try {
              await audit.record({ versionId, changedPaths: [toRel, ...updatedFiles] });
            } catch {
              increment("replica.audit.error");
            }
          });

          record("rename.refs_updated", updatedFiles.length);
          record("rename.refs_skipped", skippedItems.length);

          return { ok: true, value: { versionId, updated: updatedFiles, skipped: skippedItems } };
        } catch (err) {
          // Wave D (D4): a refused compare-and-set is lockedWrite's 412, never a 500.
          if (isWriteRefused(err)) throw err;
          increment("docs.rename.error");
          return { ok: false, error: { code: "server_error" } };
        }
        // Issue #1582: whole-tree, so its commit-time refusal is the workspace
        // moving, whichever compare-and-set the backend tripped first.
      }, { staleReason: "workspace_moved" });
    },

    /**
     * Issue #707 (spec agent-memory D3): delete ONE document as a new version
     * — what a person's Reject of a proposed memory entry runs on this host.
     * The cloud half of the optional seam; `FsDocStore.remove` is the local
     * one, and the shared contract's write slice runs both.
     *
     * Rename's write shape (one `commitVersion` carrying `deletePaths`, the
     * tip-snapshot write-through, the commit event, the `doc.commit` audit row
     * queued past the lock) under SAVE's base rules, as the seam requires: an
     * absent document is not_found before any base check, an empty base is
     * base_required, and a stale base passes exactly when this document's
     * bytes at the base equal its bytes at the tip — never rename's
     * workspace-wide `base === tip`.
     *
     * History is never rewritten: `history(path)` still lists the create
     * (its existence gate walks for a path absent at the tip) and
     * `readVersion` still serves the bytes the document held.
     *
     * Issue #1648 (spec D1, D14): an image asset is removed the same way
     * (its base is the version its asset read returned), and the commit is a
     * tombstone — kind `delete`, no blob, no version row — that
     * `restoreDeleted` undoes.
     */
    async remove(path, baseVersionId, principal?): Promise<DocResult<RemoveResult>> {
      const signature = signatureFor(principal, opts.deleteRestoreCommitAuthor ?? fallbackCommitAuthor);
      // A document stored under a name #1494 later refused stays deletable.
      if (!isSafeStoredPath(path)) return NOT_FOUND;
      // Issue #1648 (spec D1, D14): an image asset is removed the same way —
      // `.svg` included, so one stored before the write rule can still go.
      // One blob at the tip (`targetTipState`), like any write here; no
      // document that embeds it is touched.
      if (!isKnownDocPath(path) && !isSyncableAssetPath(path)) {
        increment("sync.push.out_of_scope_path_rejected");
        return BAD_REQUEST;
      }
      return lockedWrite(async (after) => {
        try {
          const state = await targetTipState(path);
          if (state.tip === null || !hasPath(state.files, path)) return NOT_FOUND;
          if (baseVersionId === "") return { ok: false, error: { code: "base_required" } };
          const current = state.files[path]!;
          if (baseVersionId !== state.tip) {
            // An unknown version token is a stale base (412), never a 500 —
            // and, since #1582, says so (`base_unknown`).
            const base = await readBase(baseVersionId, path);
            if (base.kind !== "read" || base.content === null || !contentEquals(base.content, current)) {
              return staleBase(base, state.tip, path, baseVersionId);
            }
          }
          const versionId = await commitVersion(
            {
              files: {},
              message: DEFAULT_COMMIT_MESSAGE,
              author: signature.author,
              ...(signature.committer !== undefined ? { committer: signature.committer } : {}),
              ref: SYNC_REF,
              deletePaths: [path],
            },
            state.tip,
            "delete",
            { expectedDocuments: expectFrom(state.files, [path]) }
          );
          emitCommit(versionId, [path], [], [path], [], [], 0);
          // After the lock is released (issue #497), before this returns.
          after(async () => {
            try {
              const removed = { versionId, changedPaths: [path], removedPaths: [path] };
              // Issue #1648 (spec D18): `doc.deleted` when the resolver asked
              // for it (a person's delete); otherwise `doc.commit`, the row a
              // memory Reject or Retract has always written.
              await (opts.removeAuditAction === undefined
                ? audit.record(removed)
                : audit.record(removed, { action: opts.removeAuditAction }));
            } catch {
              increment("replica.audit.error");
            }
          });
          increment("docs.remove");
          // Issue #1648 (§4.1): the version whose bytes a restore brings
          // back, from the tombstone this commit wrote (rows only). Behind the
          // switch, so a memory Reject or Retract pays nothing more without it.
          const lastVersionId = opts.documentDelete === true ? await lastVersionOfDelete(path, versionId) : undefined;
          return { ok: true, value: { versionId, ...(lastVersionId !== undefined ? { lastVersionId } : {}) } };
        } catch (err) {
          // Wave D (D4): a refused compare-and-set is lockedWrite's 412, never a 500.
          if (isWriteRefused(err)) throw err;
          increment("docs.remove.error");
          return { ok: false, error: { code: "server_error" } };
        }
      }, { staleBase: baseVersionId });
    },
  };

  // -------------------------------------------------------------------------
  // Issue #1648 (specs/document-delete-design.md D13, §4.2, §4.3): restore a
  // deleted file, and list what was deleted. Installed only over a backend
  // that reports tombstones (the version store); over any other the seam's
  // methods stay absent and the doors answer as for a store without them.
  // -------------------------------------------------------------------------
  const tombstonesOf = backend.tombstones?.bind(backend);
  if (tombstonesOf !== undefined) {
    /**
     * Restore is a CREATE of the path with the exact bytes its newest delete
     * removed: save's create section (the whole-tree checks, the document
     * ceiling, `expectedHead` plus the path and its folders expected absent,
     * re-run on `head_moved`), committed as kind `rollback` under the restore
     * message that names the version it brought back. The bytes are the
     * stored blob of the file's final version, checked against its recorded
     * address before they land, and never re-stamped (the host stamped them).
     * Nothing is ever deleted or rewritten: a refused restore writes nothing.
     */
    store.restoreDeleted = async (path, principal?) => {
      const signature = signatureFor(principal, opts.deleteRestoreCommitAuthor ?? fallbackCommitAuthor);
      if (!isSafeStoredPath(path) || (!isKnownDocPath(path) && !isSyncableAssetPath(path))) return NOT_FOUND;
      // Issue #1074: no door writes into a dot-prefixed location, a restore
      // included. The bytes stay in history either way.
      if (isRefusedSyncLocation(path)) {
        increment("docs.write.path_refused");
        return DOT_LOCATION_REFUSED;
      }
      return lockedWrite(async (after) => {
        try {
          const state = await targetTipState(path);
          if (hasPath(state.files, path)) return { ok: false, error: { code: "already_exists" } };
          const tombstone = await deletedTombstoneStrict(path);
          if (tombstone === null) {
            // A racing restore may have landed between the tip read and the
            // tombstone read: the path is live now, which is already_exists
            // (I3 d), not a file that never had a delete.
            const now = await targetTipState(path);
            return hasPath(now.files, path) ? { ok: false, error: { code: "already_exists" } } : NOT_FOUND;
          }
          const refused = await refusedCreateDetail(state.tip, path);
          if (refused !== null) {
            increment("docs.write.path_refused");
            return { ok: false, error: { code: "path_refused", detail: refused } };
          }
          // ONE blob, at the version that wrote the final bytes (#235).
          const restored = await readFileAt(backend, tombstone.lastVersionId, path);
          if (restored === null || contentSha256(restored) !== tombstone.contentId) {
            // The rows name bytes the store cannot give back verbatim: refuse
            // rather than land anything else under the path.
            increment("docs.restore_deleted.bytes_mismatch");
            return serverError();
          }
          const versionId = await commitVersion(
            {
              files: { [path]: restored },
              // "Restored <path> from vN" in History (issue #432).
              message: restoreCommitMessage(path, tombstone.lastVersionId),
              author: signature.author,
              ...(signature.committer !== undefined ? { committer: signature.committer } : {}),
              ref: SYNC_REF,
            },
            state.tip,
            "rollback",
            {
              expectedHead: state.tip,
              expectedDocuments: expectFrom(state.files, [path, ...ancestorFolders(path)]),
              // Issue #1708: a purge of this deleted file erases its rows
              // under the workspace lock and moves no head, so the two gates
              // above pass over it. The commit proves, under that lock, that
              // the version these bytes were read from is still there.
              expectedSources: { [path]: tombstone.lastVersionId },
            }
          );
          // A restore CREATES the path: the ordinary created-path event.
          emitCommit(versionId, [path], [path], [], [], [], contentByteLength(restored));
          const version = { versionId, changedPaths: [path] };
          after(async () => {
            try {
              // Issue #1648 (spec D18): its own action — "who restored this".
              await audit.record(version, { action: "doc.restored" });
            } catch {
              increment("replica.audit.error");
            }
          });
          increment("docs.restore_deleted");
          return { ok: true, value: { versionId, path, restoredFrom: tombstone.lastVersionId } };
        } catch (err) {
          // Wave D (D4): a refused compare-and-set is lockedWrite's 412 (a
          // head_moved is re-run first), never a 500.
          if (isWriteRefused(err)) throw err;
          increment("docs.restore_deleted.error");
          return serverError();
        }
      }, { retryHeadMoved: true });
    };

    /**
     * The deleted list (§4.3): the backend's tombstones, newest delete first,
     * one per path. A row this surface could never restore (a path outside
     * every document format and image, or an unsafe spelling) is left out, so
     * a page may hold fewer than asked while `nextCursor` says more remain.
     */
    store.listDeleted = async (query) => {
      let page: TombstonePage;
      try {
        page = await tombstonesOf({ limit: query.pageSize, cursor: query.cursor });
      } catch (err) {
        if (err instanceof InvalidCursorError) return BAD_REQUEST;
        return serverError();
      }
      const items: DeletedFileItem[] = [];
      for (const tombstone of page.tombstones) {
        const path = tombstone.path;
        if (!isSafeStoredPath(path)) continue;
        const isDoc = isKnownDocPath(path);
        if (!isDoc && !isSyncableAssetPath(path)) continue;
        items.push({
          path,
          kind: isDoc ? "document" : "image",
          deletedAt: tombstone.deletedAt,
          deletedBy: deletedByOf(tombstone),
          deleteVersionId: tombstone.deleteVersionId,
          lastVersionId: tombstone.lastVersionId,
          bytes: tombstone.bytes,
        });
      }
      return { ok: true, value: { items, nextCursor: page.nextCursor } };
    };
  }

  // Issues #514/#506: the content sweeps' pinned reader. HEAD is resolved ONCE
  // (one `readTipSnapshot`, the same process-scope tree `list` uses), and
  // both the listing and every document come from that one tip. `read` itself
  // answers one blob at the live head instead (issue #1039); `readAtTip` is
  // the body both share, so the two answer identically for the same bytes. The
  // content address is the tree walk's blob oid — free, cached per tip
  // (tip-oid-cache.ts) — falling back to a hash of the text where the backend
  // has no walk. Vouches for `store.read` / `store.listAll` by identity, so a
  // decorator that replaces either one falls back to the per-document path.
  store.sweepReads = {
    readsAs: store.read,
    ...(store.listAll !== undefined ? { listsAs: store.listAll } : {}),
    open: async () => {
      let tip: TipState;
      try {
        tip = await readTipSnapshot();
      } catch {
        // No pinned state — the sweep reads per document, and each read
        // fails (and is skipped) exactly as it did before.
        return null;
      }
      const oids = tip.tip !== null ? await readDocTipOids(backend, workspaceId, tip.tip) : null;
      return {
        scope: `backend:${workspaceId}`,
        // The tip every `read()` below is built at (`readAtTip`'s versionId).
        ...(tip.tip !== null ? { versionId: tip.tip } : {}),
        listAll: () => listTipDocs(true, tip),
        async load(path) {
          try {
            const at = readAtTip(tip, path);
            if (!at.ok) return at;
            const { text, read } = at.value;
            if (text === null) return { ok: true, value: { text, read } };
            const oid = oids?.get(path);
            return {
              ok: true,
              value: {
                key: oid !== undefined ? `o:${oid}` : textContentKey(text),
                text,
                read,
                // #1642: `read()` is `buildReadResult(path, text, …)`, whose
                // contentHash is exactly this — without its marker stamping.
                contentHash: () => textContentHash(path, text),
              },
            };
          } catch {
            return serverError();
          }
        },
      };
    },
  };

  return store;
}
