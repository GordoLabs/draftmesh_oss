import type { FileContent } from "./file-content.js";
import type { PathWall } from "./life-readability.js";

export type { FileContent } from "./file-content.js";

export interface VersionEntry {
  id: string;
  message: string | null;
  createdAt: string;
  authorName: string;
  /** Committing author email — optional/additive. Used to derive human-vs-agent kind at read time; never persisted anew. */
  authorEmail?: string;
  /**
   * COMMITTER name and email — optional/additive (issue #765). The
   * committer is whoever's credential applied the version (AGENT-002.1 /
   * AGENT-004): equal to the author on most writes, the acting person on a hosted connector or API-token write, and the
   * machine operator on a local capture. Read only by history's delegation
   * rule, which trusts it solely when the host vouches for it
   * (`LoadHistoryOptions.delegationEvidence`); never used as the author.
   */
  committerName?: string;
  committerEmail?: string;
  /**
   * Opaque identity of the file content this version records — optional and
   * additive, and free to report since reading the version already yields it.
   * Two versions sharing a contentId hold byte-identical content, which lets a
   * history walk dismiss a version without reading anything further.
   */
  contentId?: string;
  /**
   * What the commit IS (`CommitInput.kind`, migration 0095's
   * `workspace_commit.kind`) — optional and additive: the version store
   * reports it, a backend that records no kind omits it. Read by history to
   * tell a delete (#1648) from a rename that also removed the path.
   */
  kind?: WorkspaceCommitKind;
}

/**
 * Thrown by `log` when a non-null caller-supplied cursor does not resolve to a
 * known version — by every backend, so a caller checks one class.
 */
export class InvalidCursorError extends Error {
  constructor(readonly cursor: string, cause?: unknown) {
    super(`history cursor does not resolve to a known version: ${cursor}`, { cause });
    this.name = "InvalidCursorError";
  }
}

export interface LogPage {
  entries: VersionEntry[];
  nextCursor: string | null;
}

export interface CommitInput {
  /** path -> content. Strings are written as UTF-8 text; byte values are written verbatim (issue #41: binary files must round-trip byte-identically). */
  files: Record<string, FileContent>;
  message: string;
  author: { name: string; email: string; timestampMs?: number }; // epoch milliseconds
  /**
   * Commit COMMITTER, when it differs from the author (AGENT-002.1's
   * operator-attribution rule, extended to the cloud store by AGENT-004): the
   * author is the acting identity ("wrote it"), the committer is the operator
   * whose credential the write landed through ("applied it"). Omitted →
   * committer = author.
   */
  committer?: { name: string; email: string; timestampMs?: number };
  ref?: string;
  /** Paths to remove from the prior tree in this commit (snapshot-replace semantics). Absent = pure add/update. */
  deletePaths?: string[];
  /**
   * Hosted-only Phase 2 wave C (specs/version-store-design.md D2): what this
   * write IS, recorded on the `workspace_commit` row for the history's
   * labels. Optional: the version store defaults to `save`.
   */
  kind?: WorkspaceCommitKind;
  /**
   * Wave C / D: an optional WHOLE-WORKSPACE compare-and-set — the tip the
   * caller read before deciding to write. Under its workspace lock a backend
   * refuses the commit when the tip has moved (`HeadMovedError`, code
   * `head_moved`). `null` means "I expect no commit
   * yet". Only a caller whose decision read the WHOLE tree wants this
   * (rename: `base === tip`; a create and an import, whose case/accent-fold
   * and file/folder checks scan every name);
   * a per-document edit passes `expectedDocuments` alone, since any unrelated
   * commit would refuse it. Independent of `expectedDocuments`: both may be given.
   * Omitted, the tip is not checked.
   */
  expectedHead?: string | null;
  /**
   * Wave D (specs/version-store-design.md D4): the PER-DOCUMENT
   * compare-and-set. For each path the writer touches — every key of `files`
   * and every `deletePaths` entry, plus any other path whose state its
   * decision depended on — the lower-case hex sha256 of the bytes the writer
   * SAW at that path when it read the tip (`blobSha256(contentBytes(…))`), or
   * `null` when the path was absent. Under its workspace lock a backend that
   * honours it refuses the commit with `DocumentMovedError` (code
   * `document_moved`, `paths` = every mismatch) when any listed path's live
   * content differs from the expectation — absent ≠ present either way. This
   * is the doc store's gate ("a stale base passes iff the document's bytes at
   * the base equal its bytes at the tip") enforced atomically with the
   * commit, so a commit to ANOTHER document between the writer's read and its
   * commit never refuses it, and one to THIS document always does. A path not
   * listed is not checked. Omitted, nothing is checked.
   */
  expectedDocuments?: Record<string, string | null>;
  /**
   * Issue #1506 (specs/workspace-export-import-design.md D14): path -> a blob
   * this backend's `stageBlob` already stored, committed BY ADDRESS — the
   * commit writes no bytes for it and holds none. Disjoint from `files`: a
   * path in both is a programming error and the backend throws. A staged path
   * is otherwise exactly a `files` path (an add or an overwrite, the same
   * `expectedDocuments` rules, the same unchanged-bytes no-op; a staged path
   * also listed in `deletePaths` is an overwrite, as for `files`). Only a
   * backend that implements `stageBlob` accepts it; any other backend throws
   * on a non-empty map rather than commit without the files. Absent or empty,
   * the commit is today's byte for byte.
   */
  staged?: Record<string, StagedBlob>;
  /**
   * Issue #1708 (specs/self-serve-purge-design.md D16, P1): the SOURCE
   * compare-and-set, for a commit that lands bytes COPIED out of stored
   * history rather than supplied by the caller — a restore of a deleted file,
   * a rollback to an older version. Written path (a key of `files`) -> the
   * version the writer read those bytes at.
   *
   * A purge erases version rows under the workspace lock and writes no
   * commit, so neither `expectedHead` nor `expectedDocuments` can see it: a
   * restore that read its bytes before the purge would otherwise commit them
   * after it, and the purged content would be live again. Under its workspace
   * lock a backend that honours this reads each listed path as of its version
   * AGAIN and refuses the commit with `SourceErasedError` (code
   * `source_erased`, `paths` = every miss) unless a version row still answers
   * there with the address of the bytes being written. Such a path's bytes
   * are also never PUT: the object is the source's own, so it is there or the
   * source was erased, and a commit must not bring erased bytes back into the
   * store even as an unreferenced object.
   *
   * A path listed here that is not a key of `files` is a programming error.
   * Omitted, nothing is checked and every written blob is stored as before.
   */
  expectedSources?: Record<string, string>;
}

/** How the version store records a version's bytes: valid UTF-8 text, or anything else. */
export type StoredEncoding = "text" | "binary";

/**
 * Issue #1506 (D14): a blob `VersionBackend.stageBlob` stored ahead of a
 * commit — its content address, its byte length and the encoding a commit of
 * the same content through `files` would record. Opaque to callers: a caller
 * passes it back in `CommitInput.staged` unchanged.
 */
export interface StagedBlob {
  oid: string;
  bytes: number;
  encoding: StoredEncoding;
}

/**
 * `CommitInput.expectedDocuments` disagreed with the live content of at least
 * one path under the backend's workspace lock: another write changed (or
 * created, or deleted) a document this writer decided against. Checked by
 * `code`, so a caller needs no import of the backend that threw it.
 */
export class DocumentMovedError extends Error {
  readonly code = "document_moved";
  constructor(readonly paths: string[]) {
    super(`version backend: ${paths.length === 1 ? "a document" : "documents"} moved under the write`);
    this.name = "DocumentMovedError";
  }
}

/** True for a `DocumentMovedError` from any backend (checked by `code`). */
export function isDocumentMoved(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "document_moved";
}

/** True for a `head_moved` refusal (an `expectedHead` mismatch) from any backend. */
export function isHeadMoved(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "head_moved";
}

/**
 * Issue #1713 (specs/copyright-takedown-disable-design.md D5, D19): the commit
 * would CREATE a path whose name a standing copyright takedown holds. Thrown
 * by the version store's `commit` under its workspace lock, with nothing
 * written. An internal code: the doc store maps it to the wire's existing
 * `path_refused`. Checked by `code`, like the two above.
 */
export function isPathDisabled(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "path_disabled";
}

/**
 * Issue #1708 (specs/self-serve-purge-design.md §4.3): the commit named a
 * STAGED blob (`CommitInput.staged`) that an erasure deleted before the
 * commit could name it. Thrown by the version store's `commit` with nothing
 * committed; the commit holds no bytes to put back, so the caller's remedy
 * is to run the import again. An internal code: the doc store maps it to the
 * wire's `precondition_failed`. Checked by `code`, like the three above.
 */
export function isStagedBlobErased(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "staged_blob_erased";
}

/**
 * Issue #1708: `CommitInput.expectedSources` named a version whose row for
 * the path is gone (or no longer holds the bytes being written): the document
 * the commit copies from was erased between the writer's read and its commit.
 * Thrown with nothing committed and nothing stored. An internal code: the doc
 * store maps it to the wire's `not_found`, which is what a restore of a purged
 * file answers when the purge came first.
 */
export class SourceErasedError extends Error {
  readonly code = "source_erased";
  constructor(readonly paths: string[]) {
    super(`version backend: ${paths.length === 1 ? "the version" : "versions"} a write copies from no longer exist`);
    this.name = "SourceErasedError";
  }
}

/** True for a `SourceErasedError` from any backend (checked by `code`). */
export function isSourceErased(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "source_erased";
}

/**
 * Issue #1708 (§4.3): the commit waited its bound for the tenant blob lock
 * while an erasure's batch of object deletes held it (a slow or hung object
 * store), and was refused with nothing committed. Nothing is wrong with the
 * write and it can be retried as it is. An internal code: every door answers
 * the wire's retryable `rate_limited`, never a 500.
 */
export function isBlobLockBusy(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "blob_lock_busy";
}

/**
 * Issue #1708 (§4.3): the commit waited its bound for its workspace's write
 * lock, behind writes that were themselves held up (waiting out an erasure's
 * hold on the tenant blob lock, or one very long write), and was refused with
 * nothing committed. Like `isBlobLockBusy`: nothing is wrong with the write,
 * and every door answers the wire's retryable `rate_limited`, never a 500.
 */
export function isWorkspaceLockBusy(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "workspace_lock_busy";
}

/**
 * The version store refused a commit for a standing condition of one of its
 * paths in the store's own location — the local folder store will not
 * overwrite a folder file it could not check for outside edits (too large to
 * read, a symbolic link, unreadable). Nothing was committed and a retry fails
 * the same way until that file is fixed. The doc store maps it to the wire's
 * `path_refused`, with the error's own message (which names the path) as the
 * detail. Not retryable.
 */
export function isStorePathRefused(err: unknown): err is { code: "store_path_refused"; message: string } {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "store_path_refused";
}

/**
 * Issue #1709 (specs/account-deletion-design.md 5.3 R7): the workspace the
 * commit writes to was deleted before the commit could land. Thrown by the
 * version store's `commit` with nothing committed. An internal code: the doc
 * store maps it to the wire's `not_found`, the answer every door gives for
 * the workspace from then on. Not retryable.
 */
export function isWorkspaceGone(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "workspace_gone";
}

/** Either lock refusal: the write was not made and can be retried as it is. */
export function isWriteLockBusy(err: unknown): boolean {
  return isBlobLockBusy(err) || isWorkspaceLockBusy(err);
}

/**
 * The kinds a version-store commit records (migration 0095's CHECK, redefined
 * by 0112). `takedown` (#1713) is the commit that tombstones a document an
 * operator disabled after a copyright complaint; only
 * `PostgresVersionBackend.disableDocument` writes it.
 */
export type WorkspaceCommitKind =
  | "save"
  | "marker"
  | "decision"
  | "approval"
  | "rollback"
  | "rename"
  | "import"
  | "delete"
  | "takedown";

/**
 * Issue #1648 (specs/document-delete-design.md D1, D13, §4.2, §4.3): one path
 * that a `delete`-kind commit removed and that nothing has brought back — no
 * file lives there now, and this is the path's NEWEST `delete`-kind
 * tombstone, not already undone by a restore (any later row of the path
 * created by a `rollback`-kind commit with the deleted bytes). A later non-delete
 * tombstone — a rename away of a later life — does not hide it. A path that
 * only ever left by rename (its bytes live on at the new name), or that lives
 * now, is not one.
 */
export interface Tombstone {
  path: string;
  /** The `delete` commit that removed the path. */
  deleteVersionId: string;
  /** That commit's time, ISO-8601 UTC. */
  deletedAt: string;
  /** That commit's author (the acting identity), as `VersionEntry` names it. */
  deletedBy: { name: string; email: string };
  /** The commit that wrote the file's final bytes: what a restore brings back. */
  lastVersionId: string;
  /** The final bytes' content address (lower-case hex sha256) — `readBlob`'s oid. */
  contentId: string;
  /** The final bytes' length. */
  bytes: number;
  /** How the final bytes were recorded. */
  encoding: StoredEncoding;
  /**
   * True when no row of the path was created after this delete: the path's
   * most recent life ended by THIS delete. False when a later life was
   * created and has since left another way (renamed away) — the delete is
   * still restorable, but the path's current absence is not its doing.
   */
  endsLatestLife: boolean;
}

/** A page of `VersionBackend.tombstones`, newest delete first. */
export interface TombstonePage {
  tombstones: Tombstone[];
  /** Opaque; pass back as `cursor` for the next page. Null when none remain. */
  nextCursor: string | null;
}

/** See `VersionBackend.tombstones`. */
export interface TombstoneQuery {
  /** Only this path's tombstone (a page of at most one). */
  path?: string;
  /** At most this many (clamped to at least 1). */
  limit: number;
  /** A previous page's `nextCursor`; absent or null starts at the newest. */
  cursor?: string | null;
}

/**
 * The version store's `tombstones` cursor: the last row's delete `seq` and its
 * document row id (a ULID). Shared so the in-memory test backend pages exactly
 * as the Postgres one does. Opaque to callers.
 */
export function encodeTombstoneCursor(seq: number, documentId: string): string {
  return `${seq}.${documentId}`;
}

/** `encodeTombstoneCursor`'s inverse; null for anything it never produced. */
export function decodeTombstoneCursor(cursor: string): { seq: number; documentId: string } | null {
  const m = /^([1-9][0-9]{0,15})\.([0-9A-Za-z]{26})$/.exec(cursor);
  if (m === null) return null;
  const seq = Number(m[1]);
  return Number.isSafeInteger(seq) ? { seq, documentId: m[2]! } : null;
}

/**
 * Issue #1708 (specs/self-serve-purge-design.md D5, D6, §4.4): what a purge
 * of one deleted file would erase — the PURGE SET — as rows only. Nothing is
 * read from the blob store and nothing is changed.
 */
export interface PurgeCandidate {
  /** The deleted file's path, as asked. */
  path: string;
  /** The `delete` commit that removed it: the path's listed tombstone. */
  deleteVersionId: string;
  /**
   * One per LIFE of the document, the target (the life that delete ended)
   * first, then nearest first (by the commit that began each, newest first;
   * two begun by one commit by path, in code-unit order). Every one has
   * ended and leads to no live document. `bytes` is the sum of the stored
   * sizes of the life's versions; the two times are those of its first and
   * final version (ISO-8601 UTC).
   */
  documents: Array<{
    id: string;
    path: string;
    createdSeq: number;
    deletedSeq: number;
    versions: number;
    bytes: number;
    firstVersionAt: string;
    lastVersionAt: string;
  }>;
  /** The target's final bytes' address (`readBlob`'s oid), for a preview's marker count. */
  finalContentId: string;
  /**
   * True when, once the set is gone, an older deleted file of the same name
   * will still be listed by `tombstones({ path })`: an earlier, unrelated
   * file that had the name.
   */
  earlierDeletedAtPath: boolean;
}

/**
 * `VersionBackend.purgeCandidate`'s answer. A refusal means NOTHING may be
 * erased:
 *
 *   - `live`: a file lives at the path;
 *   - `no_tombstone`: `tombstones({ path })` lists nothing there — the path
 *     never existed, was never deleted, was restored, or was already purged;
 *   - `stale_tombstone`: the path's listed tombstone is not `deleteVersionId`
 *     (someone restored and deleted again since the list was read);
 *   - `leads_to_live`: a life of the set is live or leads to a live document
 *     (`lifeFate`), so erasing it would take history an ordinary reader can
 *     still read (D6);
 *   - `too_long`: the set would hold more than 64 lives, or a life's way
 *     forward is longer than 64 hops, so it cannot be shown to be walled;
 *   - `ambiguous`: a rename in the document's past cannot be resolved to one
 *     source (`documentLineage`), so the set cannot be known. Not in the
 *     spec's list: only history replayed from the retired git store holds
 *     such a commit, and a purge refuses rather than guess either way.
 */
export type PurgeCandidateResult =
  | { ok: true; candidate: PurgeCandidate }
  | {
      ok: false;
      reason: "no_tombstone" | "live" | "stale_tombstone" | "leads_to_live" | "too_long" | "ambiguous";
    };

/**
 * Options for `snapshot` (issue #235).
 *
 * `include` is a PATH predicate: the tree walk (tree objects only — cheap)
 * enumerates every path, and a blob whose path fails the predicate is never
 * read, inflated or decrypted. Paths are never encrypted, so a decorator
 * passes the predicate straight through. Absent ⇒ every file, today's
 * behaviour byte-for-byte. A backend that ignores the option returns a
 * SUPERSET, which every caller must tolerate (the filter is a cost bound,
 * never a correctness boundary).
 */
export interface SnapshotOptions {
  include?: (path: string) => boolean;
  /**
   * Opt in to a process-wide decrypted-blob cache (issue #497) on a backend
   * that has one (no backend in this repo does since the git-era encrypting
   * decorator was deleted). A HINT: a backend without one ignores it, and the
   * answer is byte-identical either way. Opt-in rather than always-on
   * so a full wire pull of large image assets cannot flush the document blobs
   * the doc surface rebuilds from.
   */
  plaintextCache?: boolean;
}

export interface VersionBackend {
  commit(input: CommitInput): Promise<string>;
  /**
   * Issue #1506 (D14): store `content`'s bytes NOW, outside any commit, and
   * return what a later `commit({ staged })` names them by. The bytes and the
   * encoding are exactly what `commit({ files: { [path]: content } })` would
   * store and record, so a staged file reads back byte-identical to one
   * committed in place. Nothing is referenced until a commit names it; a blob
   * staged by a write that never commits is unreferenced, like a crash's.
   * Lets a large import hold one file at a time instead of the whole batch.
   *
   * OPTIONAL: only the version store has it. A caller without it commits
   * content through `files`, as before.
   */
  stageBlob?(content: FileContent): Promise<StagedBlob>;
  /**
   * A page of history, newest first.
   *
   * `ref` (issue #233) names the commit or ref the walk STARTS from — a bare
   * oid is as valid as a branch name. Omitted, it is the default branch, which
   * is the pre-#233 behavior byte for byte. It is ignored when `cursor` is
   * supplied: a cursor already pins the walk (it resumes from that commit's
   * parent), so the two can never disagree. A `ref` that does not resolve
   * yields an empty page, exactly as an empty repository does.
   *
   * Callers that pass `ref` to date one side of a conflict MUST NOT assume a
   * backend honored it: a backend that dropped it would answer with the
   * default branch's tip, which is a plausible but WRONG time. Every
   * implementation in this repo threads it; a foreign one is the caller's risk.
   */
  log(opts?: { limit?: number; cursor?: string | null; ref?: string }): Promise<LogPage>;
  /**
   * Issue #504: true iff `candidate` appears in
   * `log({ ref: tip, limit }).entries` — the identical answer, walked with an
   * early exit so a near-tip candidate costs O(distance) commit reads rather
   * than `limit`.
   *
   * OPTIONAL: a backend that omits it still works; callers fall back to the
   * full `log` page, which is correct but always reads `limit` commits.
   */
  ancestorWithin?(tip: string, candidate: string, limit: number): Promise<boolean>;
  /**
   * Wave C D11: the CANONICAL version id a persisted token names in this
   * workspace — the token itself when it is already one of the backend's own
   * version ids, the commit it was replayed as when it is a legacy git oid
   * the version store aliases (`version_alias`), null when it names nothing
   * here (including "main"/"HEAD").
   *
   * For the sites that look a STORED version id — a restore commit message,
   * an approval / approval_request marker's `versionId` — up in a list of
   * version ids (the ordinals): after the git → rows replay those bytes still
   * hold git oids, while every list is commit ids. Never a resolver for refs
   * a read is served at (every read method already accepts the alias).
   *
   * OPTIONAL: a backend without it (a test double) has only canonical ids,
   * and callers treat its absence as the identity.
   */
  resolveVersionToken?(token: string): Promise<string | null>;
  diff(
    refA: string,
    refB: string
  ): Promise<{ path: string; status: "added" | "modified" | "deleted" }[]>;
  /**
   * Object id of the file at `path` in `ref`, or null when `path` does not
   * exist there. Two refs agree on a path iff this returns the same value for
   * both — which makes it the cheap way to ask "did this commit touch this one
   * file?" without diffing whole trees.
   *
   * OPTIONAL: backends that omit it still work; callers fall back to `diff`,
   * which is correct but costs O(tree size) per commit pair.
   */
  pathOidAt?(ref: string, path: string): Promise<string | null>;
  /** Resolve the current tip object id of `ref` (default "main"). Returns null when the ref has no commits yet. */
  head(ref?: string): Promise<string | null>;
  /**
   * Read every file path -> content at the given version/ref. Losslessly
   * UTF-8-decodable content is returned as a string; anything else as raw
   * bytes (the canonical `toFileContent` rule — deterministic on the bytes,
   * so equal content always gets equal representation). Returns an empty
   * object when the ref resolves to no files.
   */
  snapshot(ref: string, opts?: SnapshotOptions): Promise<Record<string, FileContent>>;
  /**
   * ONE file's content at `ref` (issue #235), under the same canonical
   * `toFileContent` rule as `snapshot`; `null` when `path` is absent there (or
   * names a directory). An unknown `ref` throws the backend's not-found error,
   * exactly as `snapshot` does — absence of the FILE is an answer, absence of
   * the VERSION is not.
   *
   * OPTIONAL, like `pathOidAt`: backends that omit it still work — consumers
   * go through `readFileAt` (read-file.ts), which falls back to a single-path
   * filtered `snapshot`. The version store installs it; the fallback exists
   * for test doubles, not for production.
   */
  readFile?(ref: string, path: string): Promise<FileContent | null>;
  /**
   * path -> BLOB OID for every file at `ref` that passes `opts.include` (issue
   * #497): the tree walk `snapshot` does, minus every blob read. An unknown
   * `ref` throws exactly as `snapshot` does. OPTIONAL and paired with
   * `readBlob`: together they let a caller key a cache by content address, so a
   * rebuild reads only the blobs that changed.
   */
  blobOids?(ref: string, opts?: SnapshotOptions): Promise<Map<string, string>>;
  /**
   * ONE blob by oid, under the canonical `toFileContent` rule — see `blobOids`.
   * `cache: false` (issue #1501) asks a backend with a plaintext cache to
   * serve the blob without RETAINING it: a workspace export walks every
   * image once and must not flush the documents the doc surface reads. A
   * hint, like `SnapshotOptions.plaintextCache`; the answer is the same.
   */
  readBlob?(oid: string, opts?: { cache?: boolean }): Promise<FileContent>;
  /**
   * Issue #1501: `blobOids` plus each file's STORED SIZE — path -> the oid
   * `readBlob` takes and the byte length of the content `readBlob(oid)`
   * returns — for every file at `ref` that passes `opts.include`, without
   * reading, inflating or decrypting a single blob. It is what lets a
   * workspace export be refused for size before it has cost anything. An
   * unknown `ref` throws exactly as `snapshot` does.
   *
   * OPTIONAL, and installed only where the size is a recorded fact (the
   * version store's `document_version.byte_size`). A caller without it knows
   * the paths (`blobOids`) and learns sizes only as it reads.
   */
  blobEntries?(ref: string, opts?: SnapshotOptions): Promise<Map<string, { oid: string; bytes: number }>>;
  /**
   * Resolve the first-parent commit oid of `ref`'s tip (default "main").
   * Accepts a bare commit oid as well as a ref name — callers that captured a
   * tip and must not let it move under them (mergeLatest's remote-side reads,
   * the subscription commit tap) pass the oid. Returns null when the tip is a
   * root commit (no parent) or the ref does not exist.
   */
  parentOf(ref?: string): Promise<string | null>;
  /**
   * Issue #1648 (specs/document-delete-design.md §4.3): the paths a `delete`
   * commit removed and nothing brought back (`Tombstone`, which states the
   * rule), one per path — its newest delete —
   * newest delete first (ties in one commit by an internal row id, never by
   * path), each with the delete's commit, time and author and the commit,
   * address, size and encoding of the file's final bytes. Reads rows only —
   * no blob. A cursor that does not resolve throws `InvalidCursorError`.
   *
   * OPTIONAL: only the version store has it. A doc store over a backend
   * without it offers no restore and no deleted list.
   */
  tombstones?(query: TombstoneQuery): Promise<TombstonePage>;
  /**
   * Issue #1648 (specs/document-delete-design.md D10, D11): of `versionIds`
   * (version tokens, legacy aliases included), the ones a reader OUTSIDE the
   * deleted-file set may not read as versions of `path` — each falls in a
   * life of the path whose document has since been deleted, followed through
   * every rename and restore (`life-readability.ts`). A plain rename of a live
   * document walls nothing. A token that names no commit here, or a commit at
   * which the path held no file, is not in the set (the read misses on its
   * own). Rows only, no blob.
   *
   * OPTIONAL: only the version store has it. Without it nothing is walled
   * (such a backend records no lives).
   */
  unreadableVersions?(path: string, versionIds: readonly string[]): Promise<Set<string>>;
  /**
   * Issue #1648 (spec D10, D16): the paths whose file at `versionId` belongs
   * to a life a reader outside the deleted-file set may not read — what a
   * workspace export at that past version leaves out for such a reader. An
   * unknown version throws the backend's typed miss, as `snapshot` does.
   */
  unreadablePathsAt?(versionId: string): Promise<Set<string>>;
  /**
   * Issue #1648 (boundary B-1): everything a reader OUTSIDE the deleted-file
   * set may read of `path`, decided ONCE — every commit that changed it with
   * its readability, and each of `tokens` classified (`PathWall`). Rows only,
   * no blob, and a CONSTANT number of statements whatever the path holds (one
   * on Postgres): a deleted path, a renamed-then-deleted path and a path that
   * never existed cost the same, so the time of a refusal says nothing the
   * refusal does not.
   *
   * OPTIONAL: only the version store has it. Without it nothing is walled.
   */
  pathWall?(path: string, tokens: readonly string[]): Promise<PathWall>;
  /**
   * Issue #1648 (boundary B-5): the paths the document live at `path` was
   * RENAMED out of (`renameAncestry`), nearest first, each with when it left.
   * Empty when nothing lives at `path` or it was created there. Rows only.
   */
  renamedFrom?(path: string): Promise<Array<{ path: string; endedAt: string }>>;
  /**
   * Issue #1713 (specs/copyright-takedown-disable-design.md D5): the subset of
   * `paths` whose NAME a standing copyright takedown holds, so nothing may be
   * created there until the document is restored. Rows only. For a caller
   * that wants to skip and report such a path ahead of its commit (an import,
   * so one held name does not refuse the whole batch); the check inside
   * `commit` — which refuses with a `path_disabled` error (`isPathDisabled`)
   * — remains the authority.
   *
   * OPTIONAL: only the version store has it. Without it no name is held
   * (such a backend has no takedowns).
   */
  disabledPaths?(paths: readonly string[]): Promise<Set<string>>;
  /**
   * Issue #1708 (specs/self-serve-purge-design.md D5, D6, §4.4): the purge
   * set of the deleted file at `path` — the life its listed tombstone
   * (`tombstones({ path })`, which must be `deleteVersionId`) ended, plus
   * every earlier life that is the same document, followed back through
   * renames and restores (`documentLineage`) — or why nothing may be erased
   * (`PurgeCandidateResult`). An earlier, unrelated file that once had the
   * name is not in the set. Refused unless every life in the set has ended
   * and leads to no live document, so a purge can never take history an
   * ordinary reader can still read. Rows only, and it changes nothing: the
   * erasure engine calls it under the workspace's write lock, where its
   * answer is final, and a preview calls it without.
   *
   * A life a copyright takedown seals (#1713 D5) is never in the set, never
   * the target and never counted: the answer is the one a store without that
   * life gives, so it does not say that one exists.
   *
   * On the seam, NOT on `DocStore`, on purpose: no document store gains a
   * purge member, so no store decorator, pinned store or agent-shaped store
   * can carry one (invariant P6).
   *
   * OPTIONAL: only the version store has it. Without it nothing can be
   * purged.
   */
  purgeCandidate?(path: string, deleteVersionId: string): Promise<PurgeCandidateResult>;
}

/** The typed miss (`code: "NotFoundError"`) every caller checks by `code`. */
export class VersionNotFoundError extends Error {
  readonly code = "NotFoundError";
  constructor(ref: string) {
    super(`version store: unknown ref "${ref}"`);
    this.name = "VersionNotFoundError";
  }
}

/** `CommitInput.expectedHead` disagreed with the tip under the lock (wave D's compare-and-set). */
export class HeadMovedError extends Error {
  readonly code = "head_moved";
  constructor(readonly expected: string | null, readonly actual: string | null) {
    super("version store: the workspace head moved under the write");
    this.name = "HeadMovedError";
  }
}
