// ---------------------------------------------------------------------------
// DocStore seam (CWEB-001, ADR-014 decision 2).
//
// The `/v1` doc routes depend on this interface instead of a registered
// workspace + fs directly, so a backend-based implementation can slot in for
// the cloud host without touching the route layer or the wire shapes.
//
// Placement: packages/engine — the one package BOTH implementers already
// depend on (apps/daemon's fs implementation and apps/server's future
// VersionBackend implementation, CWEB-002/004). contracts was rejected
// because the interface references engine types (VersionHistoryPage,
// RestoreOutcome); a new package was rejected as needless ceremony for one
// module.
//
// Contract rules:
//   - Inputs/outputs are implementation-neutral: no rootDir, no repoPaths,
//     no fs paths. Document paths are workspace-relative POSIX paths.
//   - Identity is passed per-call (`DocPrincipal`), never read from a manager
//     inside the store — the local daemon resolves it from its
//     IdentityManager, the cloud host from the verified session headers
//     (CWEB-003).
//   - Errors use the shared DocError envelope (SyncErrorCode vocabulary), so
//     every implementation produces byte-identical wire error shapes.
//   - No git vocabulary in any shape: versions are opaque `versionId`s
//     (sync-protocol.md §5 binding rule).
// ---------------------------------------------------------------------------

import type {
  Annotation,
  Capability,
  DocListItem,
  DocListPage,
  ForbiddenReason,
  ErrorLimit,
  MarkerPayload,
  MarkerStatus,
  MarkerType,
  PrincipalKind,
  PrincipalRef,
  PartialWriteDetail,
  SyncErrorCode,
  BillingRefusalDetail,
  DeletionBlockedDetail,
  MovedBy,
  StaleReason,
  HumanRequiredFacts,
  MarkerRequirement,
} from "@draftmesh/contracts";
import type { DocVersionIds, VersionHistoryPage } from "../history/version-history.js";
import type { RestoreOutcome, WorkspaceExportAuditInput } from "../version/commit-audit.js";
import type { SweepReadSeam } from "./sweep-reads.js";
import type { ReanchoredMarker } from "./table-row-reanchor.js";
import type { OutdatedSignoff } from "./outdated-by-save.js";

// ---------------------------------------------------------------------------
// Result envelope
// ---------------------------------------------------------------------------

export interface DocError {
  code: SyncErrorCode;
  limitMb?: number;
  /** The envelope's `detail`, arm for arm (`DeletionBlockedDetail`: issue #1709, only ever with `deletion_blocked`). */
  detail?: string | BillingRefusalDetail | PartialWriteDetail | DeletionBlockedDetail;
  limit?: ErrorLimit;
  /**
   * The structured half of a `forbidden` (issue #280) — the same three
   * optional fields `ErrorEnvelope` carries, set by the authorization gate
   * that refused and passed through to the wire untouched. Only a gate that
   * has already decided the caller may be TOLD (a revealing denial) sets
   * them; every `not_found` leaves them absent.
   */
  capability?: Capability;
  required?: Capability;
  reason?: ForbiddenReason;
  /**
   * Which internal check failed, on a `server_error` only (#1490): a short
   * fixed token such as `docs.markers.add_reparse_miss`, never document
   * content. The door that answers the 500 writes it to the host log and the
   * diagnostics record; no door serializes it to a caller.
   */
  cause?: string;
  /**
   * Issue #1582: on a `precondition_failed` only — why the write was stale
   * (`ErrorEnvelope.staleReason`), set by the store that refused it.
   */
  staleReason?: StaleReason;
  /** Issue #1582: the workspace head when the refusal was answered. */
  currentVersionId?: string;
  /**
   * Issue #1582: who last changed the refused document. Never set by a store:
   * only the hosted resolver's outermost wrapper (`withStaleMover`) sets it,
   * from the caller's own History, so it discloses nothing History would not.
   */
  movedBy?: MovedBy;
  /**
   * Issue #1582: the document a `document_moved` refusal is about, for the
   * mover lookup. Internal, like `cause`: no door serializes it (and the
   * store sets it non-enumerable, so a spread or `JSON.stringify` drops it).
   */
  stalePath?: string;
  /**
   * Issue #1582: on a `document_moved`, whether a version is strictly NEWER
   * than the caller's base, in the store's own commit order. Internal and
   * non-enumerable, like `stalePath`. The mover wrapper names a History row
   * only when this answers true for it; absent (a base the store could not
   * place), no mover is ever named.
   */
  isNewerThanBase?: (versionId: string) => Promise<boolean>;
  /**
   * Phase 4: on a `human_required` only — who may make the decision, set by
   * the policy gate that refused and passed through to the wire
   * (`ErrorEnvelope.humanRequired`). Doors rebuild it with
   * `humanRequiredFactsOf` before serializing.
   */
  humanRequired?: HumanRequiredFacts;
}

export type DocResult<T> = { ok: true; value: T } | { ok: false; error: DocError };

// ---------------------------------------------------------------------------
// Per-call identity
// ---------------------------------------------------------------------------

/**
 * The calling human principal for a doc operation. Structurally identical to
 * the daemon's LocalPrincipal; the cloud host derives it per-request from the
 * verified session (`x-dm-principal-*`, CWEB-003). Never fabricated —
 * `email` is null when unknown, and the kind is always the honest "user"
 * (agent attribution rides the per-op author fields, not this).
 */
/** Phase 4: what acted, when it was not the principal itself. */
export interface DocActor {
  kind: "agent";
  /** The member this agent works for (AgentRecord.worksFor ?? createdBy), when known. */
  onBehalfOf?: { principalId: string; displayName: string };
}

export interface DocPrincipal {
  principalId: string;
  displayName: string;
  email: string | null;
  principalKind: "user";
  /** Phase 4: set by the OSS host on an agent's write principal. */
  actor?: DocActor;
  /**
   * Set by the host's policy for callers that are not a person. A store that writes whole contents
   * (save, rollback, import) asks it under the write lock, with the markers the document holds and
   * the ones the write would leave, and returns the error instead of committing.
   */
  writeGuard?: (path: string, before: readonly Annotation[], after: readonly Annotation[]) => DocError | null;
}

// ---------------------------------------------------------------------------
// Operation inputs (wire-body shapes, moved here from the daemon's parse.ts
// so all implementations share one vocabulary; parse.ts re-exports them)
// ---------------------------------------------------------------------------

/** Options for `DocStore.versionIds` (issue #1186). */
export interface DocVersionIdsQuery {
  /** Also classify each version as a text change or not (`DocVersionIds.text`). */
  classifyText?: boolean;
  /** Number the document as read at this tip (a commit id a read returned). */
  ref?: string;
}

/** Shared paging query for list and history. */
export interface DocPageQuery {
  pageSize: number;
  cursor: string | null;
}

/**
 * PUT …/docs/{path} body. Author fields are the optional agent path (IDENT-005).
 *
 * Content discipline (issue #139): EXACTLY ONE of `content` / `contentBase64`
 * must be present, and which one is legal is determined by the path's
 * descriptor `encoding` — `content` for text formats, `contentBase64` for
 * binary formats; any mismatch (or invalid base64) is `bad_request`. The
 * shared rule lives in `resolveSaveContent` (save-content.ts) and every
 * implementation decodes base64 exactly once at that seam, handing
 * `Uint8Array` to the version layer.
 */
export interface SaveDocBody {
  content?: string;
  contentBase64?: string;
  baseVersionId: string;
  /** Whole-text save opt-in: refuse if an existing marker envelope is omitted or changed. */
  preserveMarkers?: boolean;
  author?: string | null;
  principalKind?: PrincipalKind;
  principalId?: string;
}

export interface AddMarkerBody {
  baseVersionId: string;
  type: MarkerType;
  /**
   * Where the marker attaches — and IGNORED ENTIRELY for
   * `type: "approval_request"`. That marker is an obligation over the whole
   * document, appended at EOF: `computeAddMarker` neither re-anchors the quote
   * nor persists it, so a caller that sends one gets a request about the
   * document, never about the passage it quoted. The field stays required
   * because every other type needs it and one wire shape is worth more than a
   * per-type union here — but do not read a placement into it for a request.
   */
  anchor: { quote: string; spliceByteOffset: number };
  payload: MarkerPayload;
  author?: string | null;
  principalKind?: PrincipalKind;
  principalId?: string;
  mentions?: PrincipalRef[];
  assignedTo?: PrincipalRef;
  /**
   * Issue #1245: refuse (`anchor_not_found`) instead of placing the marker at
   * `spliceByteOffset` flagged `orphaned` when a non-empty quote does not
   * occur in the document. Set by the MCP door when the agent gave no offset
   * of its own (it would otherwise land at 0, above the title). In-process
   * only: the `/v1` parser does not accept it, so the wire shape is unchanged.
   */
  requireAnchor?: boolean;
  /**
   * Phase 4: who must decide this `question` or `approval_request`. Ignored on
   * every other type (the serializer never writes it there).
   */
  requires?: MarkerRequirement;
}

/**
 * A marker add/patch result. `unresolvedMentions` (issue #944 D2) is set only
 * by a local store that stored an addressee naming the device's own identity
 * name-only, because the workspace is cloud-bound with no credential to say
 * who that person is on the cloud. Absent on every other write and host.
 */
export interface MarkerWriteResult {
  marker: Annotation;
  versionId: string;
  unresolvedMentions?: { name: string }[];
}

export interface PatchMarkerBody {
  baseVersionId: string;
  addReply?: {
    text: string;
    author?: string | null;
    principalKind?: PrincipalKind;
    principalId?: string;
    mentions?: PrincipalRef[];
  };
  status?: MarkerStatus;
  payload?: MarkerPayload;
  /** Set to a ref to assign; explicit null clears the assignee; absent = untouched. */
  assignedTo?: PrincipalRef | null;
  /** Accept/reject a suggestion marker. Mutually exclusive with the other mutation fields. */
  action?: "accept" | "reject";
  /**
   * Reject only (#1171): the decider's optional reason, at most
   * `SUGGESTION_REJECT_REASON_MAX` characters. Recorded in the decision's
   * commit message (never the marker), and read back by History.
   */
  reason?: string;
  /**
   * Reword one of the caller's OWN replies (#1188), found by its `id`. Keeps
   * the reply's id, timestamp and author stamp; replaces `text`, and replaces
   * `mentions` (absent or empty removes them). Mutually exclusive with every
   * other mutation field. Only the reply's author may use it — the engine
   * checks the reply's stored `principalId` against the host-vouched caller
   * ids, never a wire field — and never on a sign-off marker.
   */
  editReply?: { replyId: string; text: string; mentions?: PrincipalRef[] };
  /**
   * Remove one of the caller's OWN replies (#1188), found by its `id`. Same
   * exclusivity and author rule as `editReply`. Withdrawing the answer (the
   * last reply) of a resolved question reopens it in the same write.
   */
  withdrawReply?: { replyId: string };
  /**
   * Phase 4: set (raise or lower) the marker's `requires`; explicit null lifts
   * it; absent = untouched. Only on a `question` or `approval_request`.
   */
  requires?: MarkerRequirement | null;
}

export interface DecideSuggestionInput {
  baseVersionId: string;
  action: "accept" | "reject";
  /**
   * Reject only (#1171): the decider's optional reason. Blank means absent; a
   * non-blank reason on an accept, or one over `SUGGESTION_REJECT_REASON_MAX`,
   * is refused `bad_request`.
   */
  reason?: string;
  /** Optional author stamp, supplied by the host for scoped assistant callers. */
  author?: string | null;
  principalKind?: PrincipalKind;
  principalId?: string;
}

export interface ApprovalBody {
  decision: "approved" | "changes_requested";
  note?: string;
  baseVersionId: string;
}

export interface MarkersQueryParams {
  /** A principalId, or the literal "me" (resolved to the calling principal). */
  assignedTo?: string;
  mentions?: string;
  status?: MarkerStatus;
  type?: MarkerType;
}

export interface RenameBody {
  from: string;
  to: string;
  baseVersionId: string;
}

// ---------------------------------------------------------------------------
// Operation outputs (moved here from the daemon's docs/* modules, which
// re-export them so existing imports stay valid)
// ---------------------------------------------------------------------------

export interface TextReadResult {
  encoding: "text";
  path: string;
  content: string;
  markers: Annotation[];
  degradedCount: number;
  duplicateIdCount: number;
  versionId: string;
  /**
   * `sha256:` over the document's logical text bytes: marker envelopes are
   * stripped for marker-capable prose, while markerless formats such as
   * Python and shell source hash every literal UTF-8 byte.
   */
  contentHash: string;
}

/**
 * The read of a binary-format document (issue #139): the exact stored bytes,
 * never decoded, and NO marker fields at all — binary formats are
 * `supportsMarkers: false` by construction, so an absent field is honest
 * where an empty array would invite parsing. The HTTP/MCP JSON reads serve
 * this envelope MINUS `bytes` (bounded metadata); bytes leave the daemon only
 * through the `?raw=1` door.
 */
export interface BinaryReadResult {
  encoding: "binary";
  path: string;
  bytes: Uint8Array;
  byteSize: number;
  versionId: string;
  /** `sha256:` over exactly the stored bytes — no marker strip (binaryContentHash). */
  contentHash: string;
}

/**
 * Discriminated on `encoding` so `tsc` enumerates every consumer that would
 * otherwise have coerced binary bytes through UTF-8 — the same reason the
 * version layer's FileContent (#41) is a union. Which arm a path yields is
 * fixed by its descriptor row, never by the stored value's shape.
 */
export type ReadResult = TextReadResult | BinaryReadResult;

export type VersionContentResult =
  | { encoding: "text"; content: string }
  | { encoding: "binary"; bytes: Uint8Array };

/** Raw bytes of one image asset — never decoded, never marker-parsed (issue #73). */
export interface AssetBytesResult {
  bytes: Uint8Array;
  /**
   * The workspace version the bytes were read at (issue #473, spec D2) — the
   * base an overwrite through the save door sends. Optional: a store that
   * cannot name one omits it, and the caller falls back to any versionId it
   * holds (the per-path base rule accepts it while this image is unchanged).
   */
  versionId?: string;
}

export interface RenameResult {
  versionId: string;
  updated: string[];
  skipped: { path: string; reason: string }[];
}

export interface MarkersQueryItem {
  docPath: string;
  marker: Annotation;
  /** Approval freshness against this document's server-computed prose hash. */
  stale?: boolean;
  /**
   * #1166: the guest links on this marker's guest stamps that the CALLER
   * made. Set by the cloud host's route, never by a store; absent when none.
   */
  madeGuestLinkIds?: string[];
  /**
   * #1166: this question was asked by an agent acting FOR the caller — their
   * personal API token, an agent they registered, a connector they connected
   * — so its answer is the caller's news. Set by the cloud host's route,
   * never by a store; absent otherwise. Presentation only.
   */
  askedForCaller?: true;
}

export interface MarkersQueryPage {
  items: MarkersQueryItem[];
  /**
   * A workspace version no newer than anything the sweep enumerated or read
   * (the pinned HEAD, or a HEAD read before enumerating), usable as a
   * `baseVersionId`. Set only when the caller
   * asked for it (`queryMarkers`' `withVersionId`, the MCP `read_inbox`
   * tool), and absent when no document was read; the `/v1` route never asks,
   * so its body is unchanged.
   */
  versionId?: string;
  /**
   * With `withVersionId`: how many documents the sweep could not read and
   * skipped. A page that skipped any is not a complete picture of the
   * workspace at `versionId`, so a watermark must not advance on it.
   */
  skippedDocs?: number;
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

/**
 * How a workspace-wide sweep enumerates documents.
 *
 * `list` is the paged route-facing shape. `listAll` is the optional whole-workspace
 * shortcut, and exists because a sweep's access pattern is the opposite of a doc
 * browser's: it pages to exhaustion. The fs implementation answers each page with a
 * fresh recursive walk of the working tree, so paging a sweep costs one full walk
 * per page — quadratic in the size of the tree. A store whose paging is genuinely
 * cheap can leave it undefined, and `enumerateAllDocs` falls back to paging.
 * BackendDocStore defines it anyway (issue #513): its rows carry each
 * document's `blobOid`, the workspace map's reuse key on the cloud host.
 */
export interface DocSweepEnumeration {
  list(query: DocPageQuery): Promise<DocResult<DocListPage>>;
  listAll?(): Promise<DocResult<SweepListItem[]>>;
}

/**
 * One row of a SWEEP's enumeration: the wire row plus, where the store has
 * one, a content change token (issue #513). Internal — `listAll` feeds the
 * sweeps and never reaches a response, so nothing here widens the public
 * `DocListItem` the `/v1` routes and `list_docs` serialize.
 */
export interface SweepListItem extends DocListItem {
  /**
   * The git BLOB oid of the document's stored bytes at the listed tip — the
   * cloud store's (BackendDocStore) answer to "did this document change",
   * which its tree walk has for free where it has no `modifiedAt`. It moves
   * whenever the stored bytes do (on the cloud host those are the sealed
   * envelope, so a re-save of identical text may move it too — a spare
   * re-read, never a missed change). Absent on a store with no such token
   * (the local host keys on `byteSize` + `modifiedAt`).
   */
  blobOid?: string;
}

/**
 * Every document in the workspace, path-sorted — via `listAll` when the store
 * offers it, otherwise by paging `list` to exhaustion.
 */
export async function enumerateAllDocs(
  source: DocSweepEnumeration,
  pageSize: number
): Promise<DocResult<SweepListItem[]>> {
  if (source.listAll !== undefined) {
    return source.listAll();
  }
  const docs: SweepListItem[] = [];
  let cursor: string | null = null;
  do {
    const page = await source.list({ pageSize, cursor });
    if (!page.ok) return page;
    docs.push(...page.value.docs);
    cursor = page.value.nextCursor;
  } while (cursor !== null);
  return { ok: true, value: docs };
}

/**
 * Issue #1185: where a capped caller's access to one document comes from.
 *   - `document` / `workspace`: a share_grant row on this document or a
 *     workspace-wide `'*'` row; `group` is non-null when that row is a group
 *     grant (`name` null when the group's name could not be read).
 *   - `member`: no grant on this document, but a grant elsewhere in the
 *     workspace makes the caller a shared-workspace member (view only).
 *   - `auditor`: the tenant's auditor role.
 * Advisory and echoed only — see `DocStore.accessSource`.
 */
export type DocAccessSource =
  | { kind: "document" | "workspace"; group: { name: string | null } | null }
  | { kind: "member" }
  | { kind: "auditor" };

/**
 * Every doc operation the `/v1` routes need, over one already-resolved
 * workspace. Implementations:
 *   - FsDocStore (apps/daemon/src/docs/fs-doc-store.ts) — the local working
 *     tree, mechanically wrapping the pre-existing doc-service functions.
 *   - BackendDocStore (apps/server, CWEB-002/004) — over VersionBackend
 *     against the sync store's encrypted bare repos.
 *
 * Wire discipline: all shapes here reach the client verbatim (plus the save
 * route's contentHash augmentation), so they must stay byte-compatible across
 * implementations — the contract cases in ./doc-store-contract.ts pin the
 * cross-implementation behavior.
 */
/** What an internal reader needs from `DocStore.read` (#1642). */
export interface DocReadOptions {
  /**
   * `false`: the result may omit the #741 D13 `contextChanged` stamp, and so
   * skip the whole-document block parse it can cost. For internal readers
   * that use only the text, its hash or the markers' identities (the map and
   * semantic sweeps); never for a result that reaches a client. A store or
   * decorator may ignore it and answer the full read.
   */
  threadContext?: boolean;
}

export interface DocStore extends DocSweepEnumeration {
  list(query: DocPageQuery): Promise<DocResult<DocListPage>>;
  read(path: string, opts?: DocReadOptions): Promise<DocResult<ReadResult>>;
  /**
   * Optional host observer for a successful DIRECT read response. Stores and
   * internal readers never invoke it: the MCP/HTTP handlers call it only after
   * their paging, section, extraction or conversion step has succeeded.
   *
   * The observer is bound to the authorization context that produced this
   * store, must accept only that context's path, receives no content, and must
   * never reject. `versionId` names the exact bytes returned to the caller.
   */
  recordRead?(path: string, versionId: string): Promise<void>;
  /**
   * The pinned-read seam the content sweeps use (issues #514/#506): HEAD
   * resolved once per sweep, raw text plus a content address per document.
   * Optional and honored ONLY while its `readsAs` is this store's own `read`
   * (see ./sweep-reads.ts), so a decorator that replaces `read` can never
   * be bypassed through it.
   */
  sweepReads?: SweepReadSeam;
  /** Read a prior version's content (`?versionId=` route). */
  readVersion(path: string, versionId: string): Promise<DocResult<VersionContentResult>>;
  /**
   * Raw bytes of an IMAGE ASSET at the workspace tip (issue #73), for the
   * hosts' `GET …/assets/{path}` routes. Optional: a store that serves only
   * documents may omit it, and the route answers `not_found` — which is also
   * the answer for any path outside `isSyncableAssetPath`, so this method
   * never serves document text and never coerces bytes through UTF-8 (the
   * `read()` path's mangling of binaries is exactly what this exists to
   * avoid). Errors are the usual envelope: `not_found` for an absent or
   * non-asset path, `payload_too_large` past the per-file cap.
   *
   * Assets are workspace files, not documents: they are never listed, shared,
   * granted or read as docs, and no marker/version bookkeeping rides along.
   *
   * WRITES go through `save()` (issue #473, spec D1): a `.png/.jpg/.jpeg/.gif/
   * .webp` path (`isWritableAssetPath`) is saved with `contentBase64` under the
   * same create/base/412 contract as a document, so every decorator's existing
   * `save` gate governs image writes too. `read()` still answers not_found for
   * an image; this method is its read door.
   */
  readAssetBytes?(path: string): Promise<DocResult<AssetBytesResult>>;
  /** Save with optimistic concurrency (412 precondition_failed on stale base). */
  /**
   * `restamped` (issue #1102, cloud only): the store re-stamped markers that
   * arrived as bytes, so the stored content differs from what was sent and
   * the caller should re-read it. Absent otherwise.
   *
   * `reanchoredMarkers` (issue #1295, spec table-editing-and-row-anchors D14,
   * both hosts): the save rewrote a table row that open comments or questions
   * were anchored on as a whole row line, and the store moved each one's
   * anchor to the new line (`reanchorTableRowMarkers`). The stored content
   * then differs from what was sent, exactly as for `restamped`, and those
   * markers are not orphaned. Absent when nothing moved.
   *
   * `outdated` (issue #741, stale-signoff spec D12, both hosts): the standing
   * sign-offs this save took from current to out of date (`outdatedBySave`),
   * so an agent learns whose decision it moved. Never a gate. Absent when none.
   */
  save(
    path: string,
    body: SaveDocBody,
    principal: DocPrincipal
  ): Promise<
    DocResult<{
      versionId: string;
      restamped?: true;
      reanchoredMarkers?: ReanchoredMarker[];
      outdated?: OutdatedSignoff[];
    }>
  >;
  history(path: string, query: DocPageQuery): Promise<DocResult<VersionHistoryPage>>;
  /**
   * The document's OWN version list, newest first, from the served tip
   * (issue #1186, spec D11) — `docVersionIds` behind a store door, so a route
   * that holds a store and not a backend can number a decision. Optional:
   * a store that omits it leaves the export record without an ordinal, and
   * a decorator that builds a fresh object literal must forward it on
   * purpose (a document-scoped store for its one path only) or refuse
   * it, never drop it silently. `classifyText` asks for the per-version text
   * flags (#740 D2) at one blob read per version; `ref` numbers the document
   * as read at that tip. Errors are the `history()` envelope: `not_found`
   * for a path the store never held.
   */
  versionIds?(path: string, opts?: DocVersionIdsQuery): Promise<DocResult<DocVersionIds>>;
  /** Rollback-as-new-version; never rewrites history. */
  rollback(path: string, versionId: string, principal?: DocPrincipal): Promise<DocResult<RestoreOutcome>>;
  addMarker(
    path: string,
    input: AddMarkerBody,
    principal: DocPrincipal,
    /**
     * SCOPE BOUNDARY for a section-scoped caller (AGENT-007, ADR-016 §5).
     * Absent for every ordinary caller, which is byte-identical to before.
     *
     * It has to reach the store rather than being pre-checked outside it,
     * because placement is decided by `computeAddMarker` from the QUOTE — an
     * offset the caller pre-validated can still re-anchor onto an out-of-scope
     * occurrence of the same text. Passing the window makes the search itself
     * window-bounded, INSIDE the store's per-workspace critical section, so
     * the check and the commit see the same bytes.
     */
    scope?: DocWriteScope
  ): Promise<DocResult<MarkerWriteResult>>;
  patchMarker(
    path: string,
    markerId: string,
    input: PatchMarkerBody,
    principal: DocPrincipal
  ): Promise<DocResult<MarkerWriteResult>>;
  /** `outdated` (issue #741 D12): as for `save`, on an Accept that moved the
   *  prose under a standing sign-off. Absent when none, and on Reject. */
  decideSuggestion(
    path: string,
    markerId: string,
    input: DecideSuggestionInput,
    principal: DocPrincipal
  ): Promise<DocResult<{ versionId: string; content: string; outdated?: OutdatedSignoff[] }>>;
  /**
   * `opts.signal` (issue #506): the caller's request closed — the sweep stops
   * at the next document. Optional, so a decorator that forwards only the
   * first two arguments merely loses early cancellation.
   */
  queryMarkers(
    query: MarkersQueryParams,
    principal: DocPrincipal,
    opts?: { signal?: AbortSignal; withVersionId?: true }
  ): Promise<DocResult<MarkersQueryPage>>;
  /**
   * Record a decision. `markerId` identifies the decision marker written by
   * this call, including a reused id when replacing the caller's decision.
   * `markerPrincipalId` disambiguates IDs duplicated by foreign file edits.
   * `resolvedRequestIds` names the open approval_request
   * markers the decision closed — required, not optional, so an implementation
   * that resolves nothing has to say so explicitly rather than fail open by
   * omission.
   */
  recordApproval(
    path: string,
    input: ApprovalBody,
    principal: DocPrincipal
  ): Promise<
    DocResult<{
      versionId: string;
      approvals: Annotation[];
      markerId: string;
      markerPrincipalId: string;
      contentHash: string;
      resolvedRequestIds: string[];
    }>
  >;
  rename(input: RenameBody, principal?: DocPrincipal): Promise<DocResult<RenameResult>>;
  /**
   * Delete ONE document as a new version (issue #707, spec agent-memory D3:
   * a person REJECTING a proposed memory entry, and retracting one). Like
   * `rename`, it never rewrites history: the removal is a commit of its own,
   * and `history(path)` still lists every version the document had.
   *
   * Base rules are exactly `save`'s: an empty `baseVersionId` is
   * `base_required`; a stale base answers the store's staleness code
   * (`precondition_failed`, per-document gate); an absent document is
   * `not_found`; an unsafe path is `not_found` and an unlistable one
   * `bad_request`, as for a write.
   *
   * OPTIONAL, and that is a hazard every decorator must answer: the store
   * decorators build their stores by spreading `...store`
   * (`scopeStoreToAgent` and its `meterStore`, `scopeStoreToSection`,
   * `withDocOriginRecording`, the cloud-doc-access wrappers,
   * `credentialScanDecorator`), so a `remove` an implementation adds rides
   * every one of them UNGATED — unmetered, past the human-only overlay, past
   * a section scope. Before any store implements this, each spreading
   * decorator must override it (gate, meter, record) or strip it.
   *
   * Issue #1648 (specs/document-delete-design.md D1, D14): an IMAGE asset
   * (`isSyncableAssetPath`, `.svg` included so a file stored before the rule
   * can still be removed) is removed the same way, under the same base rules;
   * its base is the `versionId` its asset read returned. Documents that embed
   * it are never rewritten. A remove is a tombstone: it writes no bytes, and
   * every version the file had stays readable by `readVersion`.
   */
  remove?(path: string, baseVersionId: string, principal?: DocPrincipal): Promise<DocResult<RemoveResult>>;
  /**
   * Issue #1648 (specs/document-delete-design.md D13, §4.2): bring back a
   * file a `remove` took out — the newest delete of `path` — with the exact
   * bytes it held when deleted (markers included, never re-stamped), as ONE
   * new version of kind `rollback`. A create in every other respect: it
   * passes the create checks (`path_refused` for a case or accent twin or a
   * file/folder collision), and is
   * refused `already_exists` while the path is live. `not_found` when the
   * path never had a delete to undo (never existed, or left by rename).
   * Earlier versions come back afterwards with the ordinary `rollback`.
   *
   * OPTIONAL, with `remove`'s hazard in full: every spreading decorator must
   * gate it (it creates a path, so it is an edit-rung, workspace-grained act)
   * or strip it, and the path-pinned and section-scoped stores forward it for
   * their pinned path only.
   */
  restoreDeleted?(path: string, principal?: DocPrincipal): Promise<DocResult<RestoreDeletedResult>>;
  /**
   * Issue #1648 (specs/document-delete-design.md §4.3): the files a `remove`
   * took out and nothing brought back, one per path, newest delete first,
   * paged by an opaque cursor (`bad_request` for one that does not resolve).
   * A file re-created at the path, or one that left by rename, is not listed.
   *
   * OPTIONAL and workspace-grained, like `exportSnapshot`: the path-pinned
   * and section-scoped stores must never carry it, and a spreading decorator
   * forwards it only where the caller may read deleted files.
   */
  listDeleted?(query: DocPageQuery): Promise<DocResult<DeletedFilesPage>>;
  /**
   * Phase 2 wave A (specs/workspace-export-import-design.md D3/D4): the whole
   * tree the workspace export carries — every registered document and image
   * asset — at `versionId`, or at the current head for `null`. An empty
   * workspace answers `{ versionId: "", files: [] }`; an unknown
   * version is `not_found`, exactly as `readVersion` answers.
   *
   * OPTIONAL, with `remove`'s hazard in full: the hosted `BackendDocStore` is
   * the one implementation, the path-pinned and section-scoped stores must
   * NOT carry it (a document-scoped grantee would otherwise receive the other
   * hundred documents), and a spreading decorator forwards it only where the
   * caller's authority is workspace-grained. A route finding it absent
   * answers `exportRefusal` when the store carries one, else `not_found`.
   */
  exportSnapshot?(versionId: string | null): Promise<DocResult<WorkspaceSnapshot>>;
  /**
   * Issue #1580: set ONLY on a store WITHOUT `exportSnapshot`, by the resolver
   * of a resolve that asked (`DocAccessContext.workspaceExport`), when the
   * caller demonstrably reaches the whole workspace but may not export it — a
   * grant on all of it ('*', directly or through a group, a person or an
   * agent), or the auditor role. The error the export route answers in place
   * of `not_found`: `export_owner_only`. A caller who holds only document
   * grants never gets it, so their answer stays the byte-identical 404. It
   * names a refusal and opens nothing.
   */
  exportRefusal?: DocError;
  /**
   * Issue #1579: write the `workspace.exported` audit row for a workspace zip
   * export this store is about to stream — the version, the files included
   * and the files left out. Bound to the authorization context that produced
   * this store (who, on whose behalf, with which credential), like
   * `recordRead`. The route calls it once, after the export is admitted and
   * before the first byte; it THROWS when the row cannot be written, and the
   * export is then refused (the `audit.exported` rule, #1081). Optional: a
   * composition with no audit ledger omits it.
   */
  recordWorkspaceExport?(input: WorkspaceExportAuditInput): Promise<void>;
  /**
   * Phase 2 wave A (D5/D6): write every file of an import as ONE new version.
   * Additive: a document in the workspace but absent from `files` is left
   * alone; a path present is created or replaced. Bytes are committed
   * verbatim (an exported marker is not re-stamped; attribution inside the
   * file is data, never authority — ADR-032). The version is attributed to
   * `principal`. Every file the store cannot hold is skipped and reported,
   * never repaired; a batch with nothing admissible is `bad_request`.
   *
   * OPTIONAL, same hazard as `exportSnapshot`: refused on every agent and
   * section store, entitlement-checked where a write is.
   */
  importFiles?(input: ImportFilesInput, principal: DocPrincipal): Promise<DocResult<ImportFilesResult>>;
  /**
   * Set by a store whose `importFiles` refuses EVERY call (an agent, a
   * section, a memory topic): the error it would answer. The import route
   * reads it before it takes the import slot or reads a byte of the body, so
   * a caller who may never import cannot hold the slot or fill the spool
   * (#1506). A store that sets it must still refuse in `importFiles` itself;
   * this is the early answer, never the boundary.
   */
  importRefusal?: DocError;
  /**
   * Issue #1648 (spec §4.3): why THIS caller is told the deleted list is
   * refused, when the store carries no `listDeleted` — set (`forbidden`,
   * `capability_too_low`, `required: "edit"`) only for a caller who reaches
   * the whole workspace below Edit; absent, the route answers `not_found`.
   * Never the boundary: a store without `listDeleted` lists nothing.
   */
  deletedListRefusal?: DocError;
  /**
   * Issue #1648 (spec §4.4): ADVISORY — the caller may delete this document
   * (the read route's `x-dm-delete-allowed` hint for showing the control).
   * The delete route authorizes on its own.
   */
  readonly deleteAllowed?: true;
  /**
   * Issue #1648 (spec §5, D10): ADVISORY — what THIS caller may do with the
   * workspace's deleted files, set only on the workspace-grained resolve the
   * deleted list opts into (`DocAccessContext.deletedList`) and only beside
   * `listDeleted`: `"restore"` for a caller who may delete and restore here,
   * `"view"` for one who may only read them (the organization's auditors).
   * Absent for everyone else. The workspace listing echoes it so a client
   * knows whether to offer Deleted files; every route authorizes on its own.
   */
  readonly deletedFiles?: "restore" | "view";
  /**
   * The capability a SHARE GRANT authorized this store with, when the caller
   * reached it as a grantee rather than as the owner (ADR-008 §3). Absent for
   * every owner store and for the whole local daemon.
   *
   * Purely descriptive: the route layer echoes it as `x-dm-capability` so a
   * grantee's client can cap its mode UI honestly instead of offering an
   * action the server will refuse. The SERVER remains the enforcer — every
   * operation still goes through requirePermission and the path pin, so a
   * client that ignores or forges this header gains nothing.
   */
  readonly grantCapability?: Capability;

  /**
   * Issue #428 (specs/reviewer-seat-design.md D3/D4): the rung the approval
   * ops run at, when it differs from `grantCapability` — today only for a
   * Reviewer seat, whose grant is capped to `suggest` for everything except
   * approving and answering a sign-off request. Echoed as
   * `x-dm-approval-capability` so the client offers the decision controls
   * the server will honour; advisory exactly as `grantCapability` is. Absent
   * means "the same as `grantCapability`".
   */
  readonly approvalCapability?: Capability;

  /**
   * Issue #1185: WHERE a capped caller's access to this document comes from —
   * the winning share_grant row's scope and group, or the membership/auditor
   * role that admitted the read. Set only by the cloud host on a grantee,
   * member or auditor store; absent for owners, tasks and the whole local
   * daemon. Advisory and echoed only (`x-dm-access-source` /
   * `x-dm-access-group` on the doc GET), exactly as `grantCapability` is: no
   * gate reads it, and a client that forges it gains nothing.
   */
  readonly accessSource?: DocAccessSource;

  /**
   * The successful document read was authorized at edit after all ceilings,
   * and the same grant resolution found workspace-wide edit for sibling image
   * writes (#496). Advisory only: every later save is authorized again.
   */
  readonly imageUploadAllowed?: true;

  /**
   * True when this store was authorized by the caller's ROLE rather than by a
   * grant — today exactly the `auditor` role (issue #285).
   *
   * `grantCapability` alone cannot answer the question a client has to ask
   * before drawing a decision control, because ONE right is not capped by
   * capability: ADR-008 Amendment §A.2 lets the addressee of an open sign-off
   * request answer it whatever they hold. A `view` grantee named on a request
   * may therefore press Approve and have it land; an auditor named on the
   * same request may not, and the phone's queue would otherwise hand her a
   * receipt for a decision that can never land (issue #285 review, AUD-3).
   *
   * A per-REQUEST fact, deliberately, not a tenant-level one: an auditor of
   * org A holding a real `edit` grant in org B is an ordinary grantee there
   * (spec D2), and her org-B reads carry nothing here. Echoed as
   * `x-dm-role-admitted: 1`; advisory exactly as `grantCapability` is — the
   * server refuses the write either way.
   */
  readonly roleAdmitted?: true;

  /**
   * True when this store HONORS `addMarker`'s `scope` argument (AGENT-007).
   *
   * TypeScript makes an optional trailing parameter silently satisfiable: an
   * implementation written with three parameters still type-checks against the
   * four-parameter signature and would ignore the window without a single
   * error — which for a security boundary is fail-OPEN. So a section-scoped
   * caller must refuse to write through any store that does not assert this,
   * and the flag has to be propagated by every decorator in the chain
   * (`pinStoreToPath` builds a fresh object literal, so it does not ride along
   * for free).
   */
  readonly supportsScopedWrites?: boolean;
}

/**
 * What `DocStore.remove` landed: the delete's own version, and (issue #1648
 * §4.1, the hosted store with the switch on) the version that wrote the
 * file's final bytes — what a restore brings back.
 */
export interface RemoveResult {
  versionId: string;
  lastVersionId?: string;
}

/** Issue #1648: what `DocStore.restoreDeleted` brought back. */
export interface RestoreDeletedResult {
  /** The restore's own (new) version. */
  versionId: string;
  path: string;
  /** The version whose bytes were restored: the file's last before the delete. */
  restoredFrom: string;
}

/** Issue #1648 (spec §4.3): one deleted file. */
export interface DeletedFileItem {
  path: string;
  kind: "document" | "image";
  /** When it was deleted, ISO-8601 UTC. */
  deletedAt: string;
  /** Who deleted it, as History names a version's author. */
  deletedBy: { name: string; principalKind?: PrincipalKind };
  /** The delete's version. */
  deleteVersionId: string;
  /** The version that wrote the bytes a restore brings back. */
  lastVersionId: string;
  /** Those bytes' length. */
  bytes: number;
  /**
   * Issue #1708 (specs/self-serve-purge-design.md D20): this file was deleted
   * before the owner's history window (Free: 90 days). It cannot be restored
   * or read, and it is listed at all only for a caller who may purge it
   * (`DeletedFilesPage.canPurge`): erasure does not depend on the plan.
   */
  outsideHistoryWindow?: true;
}

/** Issue #1708 (spec §4.6, D13): one purge, as Deleted files names it. Content-free. */
export interface PurgedFileItem {
  /** The name the purged document had when it was deleted (D12). */
  path: string;
  /** When it was purged, ISO-8601 UTC. */
  purgedAt: string;
  /** Who purged it, by the name they had then. */
  purgedBy: { name: string };
  /** How many versions were erased, under every name the document had. */
  versions: number;
  /** `pending` while stored bytes are still being removed; `complete` once none is left. */
  state: "complete" | "pending";
}

/** Issue #1708: the workspace's purges, newest first. */
export interface PurgedFilesBlock {
  /** Every purge of a document in this workspace, not just the ones listed. */
  count: number;
  /** The newest of them (at most 50). */
  items: PurgedFileItem[];
}

/** Issue #1648 (spec §4.3): a page of `DocStore.listDeleted`. */
export interface DeletedFilesPage {
  items: DeletedFileItem[];
  nextCursor: string | null;
  /**
   * Issue #1648 (spec §4.3, D15): set only when the owner's history window
   * (Free: 90 days) cut the list — files deleted before this instant are not
   * listed (and not restorable), though their bytes are kept.
   */
  historyWindowStart?: string;
  /**
   * Issue #1708 (spec §4.6, D2, D4): ADVISORY — this caller may purge a file
   * of this list (the account's owner or an organization's admin, in a
   * browser session). Absent for everyone else and on a host without purge.
   * The purge route authorizes on its own.
   */
  canPurge?: true;
  /**
   * Issue #1708 (spec §4.6, D13): the documents purged from this workspace,
   * on the FIRST page only, for every caller who gets the list. Absent when
   * nothing was purged and on a host without purge.
   */
  purged?: PurgedFilesBlock;
}

/** One file of a workspace snapshot: where it is and, when the store records it, how big. */
export interface WorkspaceSnapshotFile {
  path: string;
  /** The stored byte length; null when the store cannot say without reading the file. */
  bytes: number | null;
}

/**
 * `DocStore.exportSnapshot`'s answer: the tree at one version as a LISTING,
 * sorted by path, plus a reader for one file of it (issue #1501). Listing
 * reads no content, so a caller can count and bound an export before it costs
 * anything, then read a file at a time and never hold the tree.
 */
export interface WorkspaceSnapshot {
  /** The version the tree was read at; "" for a workspace with no version yet. */
  versionId: string;
  /**
   * Issue #1708 (specs/self-serve-purge-design.md D15): at a PAST version,
   * how many documents that were in this tree have since been purged and are
   * therefore not in `files`. Set only when it is above zero, only for a
   * caller who reads deleted files, and only on a host with purge.
   */
  purged?: number;
  files: WorkspaceSnapshotFile[];
  /**
   * ONE listed file's content at `versionId`: text as the store holds it,
   * else bytes. Throws when the read fails or the path is not in `files`.
   */
  read(path: string): Promise<string | Uint8Array>;
}

export interface ImportFilesInput {
  /**
   * Workspace-relative paths, each with its listed size and a way to read the
   * exact bytes to store there (issue #1506, D14): the store reads ONE file
   * at a time, so an import never holds the batch. `bytes` is what the
   * source declared — a file listed over its class's cap is refused without
   * being read, and one whose real bytes exceed the cap is refused too.
   * `read()` must be repeatable: it is called once per file in the common
   * case, and a second time for a file that lands when the document ceiling
   * had to be re-judged on validated content; `null` means the source could
   * not produce the file and reports why itself, and the store omits it
   * without a word.
   */
  files: readonly { path: string; bytes: number; read(): Promise<Uint8Array | null> }[];
  /** The version's commit message, e.g. what was imported from where. */
  message: string;
}

export type ImportFileSkipReason =
  | "unsafe_path"
  | "out_of_scope"
  | "too_large"
  | "invalid_content"
  | "path_refused";

export interface ImportFilesResult {
  versionId: string;
  /** Every path this version wrote, sorted. */
  imported: string[];
  /** Every path left out and why, sorted by path. */
  skipped: { path: string; reason: ImportFileSkipReason; detail?: string }[];
}

/**
 * The byte range a section-scoped write may land in (AGENT-007). Produced only
 * by the projection tier, from the CURRENT document — never from anything a
 * caller sent.
 */
export interface DocWriteScope {
  searchWindow: { start: number; end: number };
}

/**
 * Per-request caller context handed to workspace resolution (CWEB-002).
 *
 * On the cloud host these are the VERIFIED session's external identity
 * provider ids, forwarded by the front listener as the trusted
 * `x-dm-principal-id` / `x-dm-principal-org` headers (client-sent copies are
 * stripped before a verified session re-populates them). On the local daemon
 * both are null — the loopback host token already scopes the caller and the
 * registry needs no per-caller filter.
 *
 * These are IdP identifiers (e.g. WorkOS user/org ids), NOT principal-table
 * row ids; the cloud resolver maps them to tenant/principal rows itself.
 */
/**
 * Which document operation a resolve is for. Purely descriptive — it names
 * what the route is about to do, and the authorizing implementation decides
 * what capability that demands (apps/server's requiredCapabilityFor). Absent
 * on workspace-grained routes (list, markers query, rename), which is what
 * keeps a doc-scoped share grant from reaching them.
 */
export type DocOp =
  | "read"
  | "read_version"
  | "history"
  /** A read of mentionable principals on one document, requiring comment access. */
  | "mentionables"
  | "save"
  | "rollback"
  | "approval"
  /**
   * ADR-008 Amendment (2026-09-06) §A.2: an `approval` written by the
   * ADDRESSEE of an open sign-off request, whatever capability they hold.
   * The route tries it FIRST: a caller at `edit` or above passes through it
   * unwrapped, a caller below gets a store that records a decision only when
   * the document carries such a request for them, and the `edit`-rated
   * `approval` op — whose refusal is the audited one — is consulted only
   * when that store refuses. The op is the choke-point's name for "may reach
   * the document at all"; the request check is the store's.
   */
  | "approval_answer"
  | "marker_comment"
  | "marker_suggest"
  | "marker_decide"
  /**
   * Issue #707 (spec agent-memory D3): a `remember` — the CREATE of one entry
   * file under `memory/<topic>/` (or `memory/<topic>/proposed/`) in a
   * workspace of kind `memory`. Governed by the workspace's effective memory
   * policy (`min(workspace, org ceiling)`) rather than by the `save`
   * capability: under `direct` it admits a caller who could otherwise only
   * `suggest`, for entry files ONLY — never a README, `MEMORY.md` or any
   * other path, which still resolve as `save`.
   */
  | "memory_entry"
  /**
   * Issue #707 (spec agent-memory D3): Accept (rename `proposed/<entry>` up
   * one level) or Reject (remove it) of a proposed memory entry. Human-only:
   * every agent session is refused, whatever it holds.
   */
  | "memory_decide"
  /**
   * Issue #1648 (specs/document-delete-design.md D2, D13): DELETE the named
   * document or image (`DocStore.remove`) / RESTORE it (`restoreDeleted`).
   * Rated `edit`, and on the grant branch the caller must ALSO hold `edit` on
   * the whole workspace (`workspace_edit_required` otherwise): deleting is the
   * inverse of creating, so it takes what creating takes. Never an agent's
   * act (D3): every agent-shaped store refuses both.
   */
  | "delete"
  | "restore";

export interface DocAccessContext {
  principalId: string | null;
  organizationId: string | null;
  /**
   * The caller's VERIFIED session email (cloud host: `x-dm-principal-email`,
   * spoof-stripped at the front listener). Null on the local daemon and
   * whenever the session carries none. Grant matching addresses a grantee by
   * email until the grant is bound to a principal id, so this is the only way
   * a first-access grantee can be recognized.
   */
  callerEmail?: string | null;
  /**
   * The caller's VERIFIED session display name (cloud host:
   * `x-dm-principal-display`). Used ONLY to seed a principal row the first
   * time an identity reaches this surface without ever having synced — it is
   * a label, never an authorization input.
   */
  callerDisplay?: string | null;
  /**
   * Authenticated LOCAL assistant identity, attached by the loopback host.
   * It is absent for the device owner and every cloud request. The local
   * resolver uses it to enforce the agent-session document policy at the one
   * seam shared by raw HTTP and MCP; client headers never populate it.
   */
  localAgent?: {
    sessionId: string;
    agentId: string;
    principalId: string;
    name: string;
  };
  /** Verified personal API-token posture, injected only by the cloud host. */
  apiToken?: {
    id: string;
    name: string;
    workspaceId: string | null;
    capability: Capability;
    /** ISO time the token stops working (#1001: `whoami` in hosted mode). */
    expiresAt?: string;
    /**
     * Issue #1169 D2: the personal agent this token is bound to. A bound token
     * always writes as the agent and reaches only the agent's reach; absent
     * on an unbound token, which stamps `<name> (API token)`.
     */
    agent?: { id: string; principalId: string; name: string };
  };
  /** Verified registered-agent REST posture, injected only by the cloud host. */
  apiAgent?: {
    token: string;
    principalId: string;
    name: string;
    /**
     * The agent credential's session row id (issue #1609), for the security
     * capture's egress count only; never an authorization input. Absent when
     * the front did not send it.
     */
    sessionId?: string;
  };
  /**
   * The workspace-relative document this request targets, when it targets
   * exactly one. Only a resolve carrying BOTH docPath and docOp can be
   * authorized by a document-scoped share grant; everything else stays
   * owner-only.
   */
  docPath?: string;
  docOp?: DocOp;
  /**
   * Issue #1073 D5: SERVER-SET by the memory decide route for `reject` and
   * `retract` (the only hosted `DocStore.remove` caller), after parsing the
   * request. The write only removes, so a tenant's storage ceiling does not
   * refuse it. Never read from a request.
   */
  nonGrowing?: true;
  /**
   * Issue #1185: set ONLY by the doc GET route, which echoes the store's
   * `accessSource` as `x-dm-access-source` / `x-dm-access-group`. It opts the
   * resolve into the one extra query that names a winning group (D4); every
   * other resolve — event authorization, MCP and
   * agent reads, the other doc-scoped routes — leaves it unset and pays
   * nothing. Never an authorization input.
   */
  reportAccessSource?: true;
  /**
   * Issue #1529: SERVER-SET by the routes that read only a version a person
   * approved or signed — the skill package export and the map's skill-install
   * facts (both reach the approved `SKILL.md` pin through the strict
   * approval-write walk), and a Sign-off record export (which numbers the
   * approvals' pins). Their store is exempt from the owner's history READ
   * window (the Free tier's 90 days): an approved or signed version stays
   * addressable whatever its age. Never read from a request, and never set
   * on a resolve that serves a caller-chosen past version.
   */
  approvedVersionsRead?: true;
  /**
   * Issue #1580: SERVER-SET by the workspace zip export route only. It opts
   * the resolve into the one extra check that names an export refusal
   * (`DocStore.exportRefusal`): whether a caller served the workspace at view
   * holds a grant on the whole of it. Every other workspace-grained resolve
   * (the listing, the map, search) leaves it unset and pays nothing. Never
   * read from a request, and never an authorization input: it widens nothing.
   */
  workspaceExport?: true;
  /**
   * Issue #1648 (specs/document-delete-design.md §4.3, §5 item 4): SERVER-SET
   * by the deleted-files route only, on a WORKSPACE-grained resolve. It opts
   * the resolve into the one extra check for a whole-workspace grant, so the
   * store carries `listDeleted` only for a caller allowed to read deleted
   * files, and names `deletedListRefusal` for one who reaches the whole
   * workspace below Edit. Never read from a request, never an authorization
   * input: it widens nothing.
   */
  deletedList?: true;
  /**
   * Issue #1648: SERVER-SET by the workspace listing only, beside
   * `deletedList`. The listing asks the deleted-list route's question of
   * every row on the hottest route, so this makes it a PURE question: a
   * denial writes no audit row (the existing unaudited-denial probe posture)
   * and no `deletedListRefusal` is worked out or counted. The decision
   * itself is the same one. Never read from a request; widens nothing.
   */
  deletedFilesQuestion?: true;
}

/**
 * The single per-workspace resolution seam the route dispatch goes through
 * (CWEB-001 AC3). The local daemon composition wires an FsDocStore resolver
 * over the workspace registry; the cloud composition (CWEB-002) plugs in
 * Postgres owner-scoped resolution + BackendDocStore here.
 *
 * A failed resolution is a DocError so authz outcomes reach the wire with
 * the same envelope as every other doc failure:
 *   - `not_found` — unknown workspace, or one outside the caller's tenant
 *     (the tenant filter MUST run before existence so unknown and
 *     cross-tenant workspaces are byte-indistinguishable — no oracle);
 *   - `forbidden` — the workspace exists in the caller's tenant but the
 *     caller fails the permission gate (mirrors the /sync surface's P1
 *     tenant-owner policy);
 *   - `unauthorized` — the resolver requires a caller context and none was
 *     forwarded (cloud fail-closed; unreachable behind the front listener).
 * The local resolver only ever produces `not_found` (unregistered id).
 */
export interface DocStoreResolver {
  resolve(workspaceId: string, ctx: DocAccessContext): Promise<DocResult<DocStore>>;
}
