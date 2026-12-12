import { createHash } from "node:crypto";
import type { VersionEntry } from "../version/backend.js";
import type { VersionBackend } from "../version/backend.js";
import { InvalidCursorError } from "../version/backend.js";
import { parseApprovalCommitMessage } from "../docs/approval-commit-message.js";
import { describeChange, formatWhen, type ChangeStatus } from "./labels.js";
import { DISK_CAPTURE_EMAIL_DOMAIN } from "../version/commit-audit.js";
import {
  commentEndAt,
  DRAFTMESH_MARKER_TOKEN,
  isGuestPrincipalId,
  isMarkerCapableDocPath,
  parseMarkers,
  pushClaimsFromMessage,
} from "@draftmesh/contracts";
import type { ApprovalDecision, PrincipalKind, SyncClaims, SyncPathClaim } from "@draftmesh/contracts";
import {
  parseRestoreCommitMessage,
  parseSuggestionDecisionCommitMessage,
} from "../docs/decision-commit-messages.js";
import { readFileAt } from "../version/read-file.js";
import { stripMarkers } from "../docs/strip-markers.js";
import { textContentHash } from "../docs/content-hash.js";
import {
  approvalLabel,
  corroboratedSuggestionDecision,
  corroboratedSuggestionDecisionLabel,
  describeMarkerAct,
  describeSuggestionDecision,
  type MarkerActStamp,
  type VersionHistorySuggestionDecision,
} from "./marker-change-label.js";

export type { VersionHistorySuggestionDecision } from "./marker-change-label.js";
import { askIndex, type DocVersionIndex, type DocVersionIndexHit } from "./version-index.js";
import { textVersionOrdinal } from "./text-ordinal.js";
import { timePhase } from "@draftmesh/platform/obs/request-phases";

/**
 * Issue #1713 (specs/copyright-takedown-disable-design.md 5.2 "History
 * labels"): `whatChanged` of the version that made a document unavailable
 * after a copyright complaint, on that document's own History.
 */
export const TAKEDOWN_HISTORY_LABEL = "Made this document unavailable";

export interface VersionHistoryItem {
  versionId: string;
  /**
   * Machine-readable version time. Current hosts always emit ISO-8601 UTC;
   * optional so clients can still consume history from older hosts.
   */
  createdAt?: string;
  when: string;
  whatChanged: string;
  /** Committing principal — the git author name recorded at capture time. */
  principal: string;
  /**
   * Human-vs-agent kind DERIVED at read time from the commit author email
   * domain (@draftmesh.agent => "agent", @draftmesh.local => "user"). Undefined
   * when not derivable (legacy commits, real-email humans, or older backends
   * that omit authorEmail). Additive/optional; nothing new is persisted.
   */
  principalKind?: PrincipalKind;
  /**
   * The acting principal's id, recovered from the commit author email for the
   * DraftMesh-minted domains only (issue #207 B). Its one consumer is the
   * renderer's guest test (`gl_` prefix, ADR-008 §7) — a guest write is
   * `principalKind:"user"` with a self-asserted name, and the id is the ONLY
   * offline signal that it is unverified.
   *
   * Absent for a real git email, for the disk-capture sentinel, and on older
   * daemons. A DISPLAY HINT, never a lookup key and never a trust signal: on
   * the supplied-author path with no principalId the email carries a
   * name-derived slug, so a present value is not proof a principal exists.
   */
  principalId?: string;
  /**
   * What kind of assurance this version's attribution actually carries
   * (issue #207 C) — per ROW, because one document's history mixes them:
   *   "account"       verified-account write (cloud host session principal)
   *   "self-asserted" a local principal, or any real-email/legacy commit
   *   "guest"         a guest-link write (`gl_` principal, unverified)
   *   "agent"         an AI agent write
   *   "disk"          a bare change on disk that no identity claimed
   *   "system"        DraftMesh itself (sync applies, internal repairs)
   * Derived at read time from the commit author email — nothing new is
   * persisted. Absent on older daemons; consumers MUST degrade to name-only.
   */
  attribution?: VersionAttribution;
  /**
   * Structured classification of what this version records (issue #45, T2).
   * "approval" marks a sign-off decision write, recognized from the
   * daemon-stamped commit message — so decisions stop reading as ordinary
   * edits. Absent on ordinary versions and on older daemons; consumers MUST
   * degrade to `whatChanged`, which since issue #432 also names the act
   * ("Signed off on <path>", "Commented on <path>", "Restored <path> from
   * v3") for decisions, marker-only writes and restores — see
   * `createLabeller` below.
   *
   * "deleted" (issue #1648, specs/document-delete-design.md §4.4) marks, on a
   * path-filtered page, the version that DELETED the requested path — a
   * commit of kind `delete` (never a rename, which also removes its source)
   * after which the path is absent. `whatChanged` reads "Deleted <path>".
   */
  kind?: "approval" | "deleted";
  /** The recorded decision. Present iff `kind` is "approval". */
  decision?: ApprovalDecision;
  /**
   * Conservative machine-readable eligibility for presentation grouping.
   * True only for a human-authored, single-document prose edit whose marker
   * envelopes are byte-identical on both sides. Optional so older hosts and
   * any uncertain classification keep the version as an ordinary row.
   */
  plainEdit?: true;
  /** True when a host-corroborated suggestion decision was recorded on a device. */
  deviceRecorded?: true;
  /**
   * The actor the version's own marker stamp records, when it differs in kind
   * from the commit author (issue #765, spec §4.2). Present only when ALL hold:
   *   - `whatChanged` names a marker-only act that ADDED a marker or a reply
   *     (comment, suggestion, question, answer, sign-off request, reply,
   *     answer, reply-plus-resolve) — never a decision, sign-off, bare
   *     resolve, reopen, update, removal or restore;
   *   - the ADDED object's stamp (the added marker's own, or the newest added
   *     reply's — never a reply's parent) is `principalKind: "agent"` or names
   *     no author;
   *   - the commit author derives to a human (`attribution` "account" or
   *     "self-asserted").
   * The canonical case is a local agent's comment pushed by a person: the
   * hosted commit author is the pusher, but the act is the agent's. Kinds are
   * compared, never ids, and credit never moves TOWARD a human. A claim in the
   * file, so consumers render it self-asserted with the commit author as
   * "via". `principal` and the other fields above keep their meanings.
   * Mutually exclusive with `onBehalfOf` by construction.
   */
  actor?: VersionHistoryActor;
  /**
   * The person a delegated agent acted for (issue #765, spec §4.1). Present
   * only when the host vouches for the committer
   * (`LoadHistoryOptions.delegationEvidence === "hosted-committer"`) AND the
   * commit is an agent-authored (`@draftmesh.agent`) version committed by a
   * DIFFERENT, non-system `<rowId>@draftmesh.internal` account with a
   * non-empty name — the shape only the hosted connector / API-token overlay
   * writes. `name` is the committer name as recorded; `principalId` is the
   * committer's row id (display only, never a lookup key). A committer is
   * never treated as the author: `principal` stays the agent.
   */
  onBehalfOf?: VersionHistoryOnBehalfOf;
  /**
   * The suggestion accept/reject this version records (#1171), beside the
   * `whatChanged` sentence that names it. Present on every row whose label
   * comes from a suggestion decision: the daemon-stamped decision commit
   * message, or a device decision History corroborated against the bytes.
   * `reason` is the decider's reject reason from the commit message (never on
   * an accept, never on a device-corroborated row). `suggestion` is the
   * decided marker's wording and author as the parent version held it —
   * a reject removes that wording from the file, so this is where it is kept —
   * each wording field capped at 1000 characters (`truncated` when cut);
   * absent when the parent or the marker cannot be read. Derived at read time;
   * nothing new is persisted.
   */
  suggestionDecision?: VersionHistorySuggestionDecision;
  /**
   * Did this version change the requested document's TEXT (#740 D2)? False
   * only when its marker-stripped text (`textContentHash`, the approval pin's
   * one strip rule) is identical on both sides — a comment, reply, sign-off
   * or other marker-only write. A root, a create, a delete, a non-UTF-8 or
   * oversized blob and every change to a markerless format count as text
   * changes (D3): two texts sharing a number is the dangerous error.
   *
   * Judged on the requested path only, never the whole commit, so it is
   * emitted on path-filtered pages only; unfiltered pages omit it. Absent on
   * older hosts, and when the version's bytes could not be read — a consumer
   * that finds any item without it must not count text versions from that
   * list (I4).
   */
  textChange?: boolean;
  /**
   * This version's number in the document's own history (#740 D1/D10),
   * counted by `docVersionOrdinal`: a TEXT-VERSION ordinal, the number of
   * text changes at or before it (`textVersionOrdinal`). A version with
   * `textChange: false` therefore carries the number of the text it annotates
   * and reads "on vN"; consecutive items may share a number.
   * Path-filtered pages only, and only when the document's whole version list
   * is known and classified: the page itself reached the root, a walk from
   * the head did within `VERSION_NUMBERING_BUDGET`, or a host index answered
   * it. Absent otherwise, never guessed.
   */
  versionOrdinal?: number;
}

/** See `VersionHistoryItem.actor`. */
export interface VersionHistoryActor {
  /** The stamp's author, or null when the stamp names no one. */
  name: string | null;
  principalId?: string;
  principalKind?: PrincipalKind;
  source: "marker-stamp" | "device-claim";
  /** Present only for a device claim; marker stamps never carry it. */
  claim?: "agent" | "disk";
}

/** See `VersionHistoryItem.onBehalfOf`. */
export interface VersionHistoryOnBehalfOf {
  name: string;
  principalId: string;
}

export interface VersionHistoryPage {
  items: VersionHistoryItem[];
  hasMore: boolean;
  nextCursor: string | null;
  /**
   * The filtered walk hit its scan budget before filling the page, so OLDER
   * VERSIONS MAY OR MAY NOT EXIST — the search simply stopped looking. Absent
   * (or false) means the page is a complete answer: `hasMore` then carries its
   * usual meaning, that more versions of this document definitely remain.
   *
   * `nextCursor` resumes from exactly where the search stopped, so a caller can
   * continue; it just cannot promise the continuation will find anything.
   * Additive and optional — older clients that ignore it see the previous shape.
   */
  searchTruncated?: boolean;
  /**
   * Issue #596: the start (ISO-8601 UTC) of the account's history READ
   * window, present only when this page WITHHELD versions older than it (the
   * hosted Free tier's 90 days). The list then ends here: `hasMore` is false
   * and `nextCursor` null. Nothing is purged; the versions reappear when the
   * window lifts. The document's newest version is always listed. Additive
   * and optional, like `searchTruncated`.
   */
  historyWindowStart?: string;
  /**
   * Issue #1563: on a page that set `historyWindowStart`, the versions an
   * approval on the document's current text pinned that the window withheld,
   * each with its number over the WHOLE history (`docVersionOrdinal`). Only a
   * pin the host verified (its next version of this document is the
   * host-stamped approval write of these very bytes) is listed, and only
   * when it can be numbered. They are not history rows: a client uses them to
   * number an approval's "· vN", and `readVersion` serves their bytes
   * whatever their age. Additive and optional, like `historyWindowStart`.
   */
  approvedPins?: ApprovedPin[];
  /**
   * Issue #1648 (specs/document-delete-design.md §4.4): on the FIRST page of
   * a path with no live file whose newest tombstone is a delete, that delete
   * — its version, time and author — and the version that wrote the bytes a
   * restore brings back. Set by the hosted store, not by the walk. Additive
   * and optional: absent for a live path, a path that left by rename, and on
   * older hosts.
   */
  deleted?: VersionHistoryDeleted;
  /**
   * Issue #1708 (specs/self-serve-purge-design.md §4.6, D13): on the FIRST
   * page, the purges that erased a document at this path, newest first — who,
   * when and how many versions, never content. Set by the hosted store, only
   * for a caller who reads deleted files. A path with nothing left but purge
   * records answers an empty `items` and this block. Additive and optional.
   */
  purged?: VersionHistoryPurged[];
}

/** See `VersionHistoryPage.purged`. */
export interface VersionHistoryPurged {
  /** When the document was purged, ISO-8601 UTC. */
  at: string;
  /** Who purged it, by the name they had then. */
  by: { name: string };
  /** How many versions the purge erased, under every name the document had. */
  versions: number;
  /** The purge's record (the erasure ledger row). */
  erasureId: string;
}

/** See `VersionHistoryPage.deleted`. */
export interface VersionHistoryDeleted {
  /** The delete's version. */
  versionId: string;
  /** When it was deleted, ISO-8601 UTC. */
  at: string;
  /** Who deleted it, as History names a version's author. */
  by: { name: string; principalKind?: PrincipalKind };
  /** The version that wrote the file's final bytes. */
  lastVersionId: string;
}

/** See `VersionHistoryPage.approvedPins`. */
export interface ApprovedPin {
  versionId: string;
  versionOrdinal: number;
}

export interface LoadHistoryOptions {
  pageSize: number;
  cursor?: string | null;
  now?: number;
  /**
   * Workspace-relative document path. When supplied, only versions that touched this path are returned.
   * The value must byte-equal the backend-recorded tree path (canonical POSIX-separated
   * workspace-relative path, on-disk casing). Callers canonicalize before passing.
   */
  path?: string | null;
  /**
   * Internal: chunk size used when walking the log for path-filtered reads.
   * Defaults to max(pageSize + 1, 50); clamped to a minimum of 1 so a test
   * hook of 0 or negative cannot cause infinite looping.
   * Exposed for testing chunk-boundary handling.
   */
  _filterChunkSize?: number;
  /**
   * Most commits in a capture repo touch other files, so filling a page for a
   * rarely-edited document means walking the log toward the root — and these
   * repos get very long (a real workspace here holds 334k auto-save commits for
   * 409 files). Reading all of them takes minutes, far past any client's
   * patience, so the walk examines at most this many commits per request and
   * reports `searchTruncated` when it stops early. Defaults to
   * DEFAULT_SCAN_BUDGET; clamped to a minimum of 1.
   */
  scanBudget?: number;
  /**
   * A host's per-document version index (issue #503). When it answers, the
   * filtered page is served from it — the same entries, labels, order and
   * cursors the scan would produce, never budget-truncated — and when it
   * cannot (`null`, or a throw), the walk below runs exactly as before.
   * Unfiltered reads ignore it.
   */
  index?: DocVersionIndex;
  /**
   * Issue #765 (spec §4.1): the host vouches that a version's git COMMITTER is
   * delegation evidence — set by the hosted `BackendDocStore` only, where the
   * connector / API-token overlay is the one writer of an agent-author +
   * person-committer pair. Absent (the engine default, and every local host),
   * the committer is ignored: a local committer is the machine operator on
   * every capture and is never evidence of anything.
   */
  delegationEvidence?: "hosted-committer";
  /**
   * Issue #1648 (boundary B-2): versions a filtered read treats as if they
   * never touched `path` — the walled lives of a re-created path, for a
   * caller outside the deleted-file set. Skipped BEFORE paging, counting and
   * numbering, so the page, its `hasMore`, its cursor and every
   * `versionOrdinal` are exactly what a path created once with the readable
   * versions would answer. Absent or empty: unchanged.
   */
  withhold?: ReadonlySet<string>;
}

/**
 * Commits a single filtered request may examine.
 *
 * Sized from measured cost against real capture repos: ~0.11ms per commit where
 * the tree short-circuit applies, and ~0.46ms where every commit genuinely
 * changes something. 3000 holds even that worst case near two seconds — half
 * the client's request timeout, leaving room for the page's label diffs — while
 * covering enough history that an actively-edited document's page fills on the
 * first request.
 */
export const DEFAULT_SCAN_BUDGET = 3000;

/**
 * The bound on numbering a document (#740 D3/D10), per request: the commits a
 * walk that gathers a document's whole version list may examine, and the
 * versions one call may classify AFRESH (a blob read and a strip-and-hash
 * each). Flags already in the shared text-flag cache cost nothing and do not
 * count, so a longer document numbers once its flags are cached: a call that
 * runs out answers no number and leaves what it classified behind for the
 * next. The guest page numbers within it too (`GUEST_VERSION_SCAN_BUDGET`).
 * Past it the number is omitted, never guessed.
 */
export const VERSION_NUMBERING_BUDGET = 400;

/**
 * The shared text-flag cache (#740): "did version V change path P's text,
 * against parent Q?" for one backend. A (commit, parent, path) triple is
 * immutable, so its flag never changes and one classified walk serves every
 * later page, restore label, guest read and email of the same document; a
 * new save costs two reads. Module-level because every caller's surface is
 * rebuilt per request. Only certain answers are stored (never a failed read),
 * only booleans (no document text or hash), and the key leads with a number
 * minted per backend OBJECT, so one workspace's flags cannot answer for
 * another's. Least-recently-used entries are dropped past the cap.
 */
export const TEXT_FLAG_CACHE_MAX = 50_000;
let textFlagCacheMax = TEXT_FLAG_CACHE_MAX;
const textFlagCache = new Map<string, boolean>();
const backendCacheIds = new WeakMap<object, number>();
let nextBackendCacheId = 1;

function textFlagKey(backend: VersionBackend, path: string, versionId: string, parentId: string): string {
  let id = backendCacheIds.get(backend);
  if (id === undefined) {
    id = nextBackendCacheId++;
    backendCacheIds.set(backend, id);
  }
  return `${id}\u0000${path}\u0000${versionId}\u0000${parentId}`;
}

function cachedTextFlag(key: string): boolean | undefined {
  const flag = textFlagCache.get(key);
  if (flag === undefined) return undefined;
  // Re-insert: Map iteration order is the recency order.
  textFlagCache.delete(key);
  textFlagCache.set(key, flag);
  return flag;
}

function storeTextFlag(key: string, flag: boolean): void {
  textFlagCache.delete(key);
  textFlagCache.set(key, flag);
  while (textFlagCache.size > textFlagCacheMax) {
    const oldest = textFlagCache.keys().next();
    if (oldest.done === true) break;
    textFlagCache.delete(oldest.value);
  }
}

/** Test hook: the shared text-flag cache's size, a reset, and its cap (absent = the default). */
export const _textFlagCache = {
  size: (): number => textFlagCache.size,
  clear: (): void => textFlagCache.clear(),
  setMax: (max?: number): void => {
    textFlagCacheMax = max ?? TEXT_FLAG_CACHE_MAX;
  },
};

type DiffRow = { path: string; status: ChangeStatus };

/** See `VersionHistoryItem.attribution`. */
export type VersionAttribution =
  | "account"
  | "self-asserted"
  | "guest"
  | "agent"
  | "disk"
  | "system";

export interface DerivedAttribution {
  attribution: VersionAttribution;
  /** Display-only human-vs-agent hint; undefined means "render no badge". */
  principalKind?: PrincipalKind;
  /** Recovered principal id for the DraftMesh-minted domains; see the field doc. */
  principalId?: string;
}

/**
 * DraftMesh-minted commit-author local parts that are the SYSTEM, not a
 * principal: `sync@draftmesh.internal` (merge applies by the device sync
 * engine, deleted in #1407; older history still carries them) and
 * `system@draftmesh.internal` (version/git-ops.ts internal commits). They MUST be pulled out before the
 * `@draftmesh.internal` rule below, or every merge apply would claim a
 * verified account.
 */
const SYSTEM_INTERNAL_LOCAL_PARTS = new Set(["system", "sync"]);

/**
 * Classify a version by its git commit author email — the ONE rule the history
 * wire uses (issue #207 B/C). Display-only: a hint for copy and badges, never
 * a trust decision. Enforcement is always server-side.
 *
 * Ordering is load-bearing; see the comments inline.
 *
 *   capture@draftmesh.device        -> disk           (no kind, no id)
 *   system|sync@draftmesh.internal  -> system         (no kind, no id)
 *   <id>@draftmesh.internal         -> account        (kind user, id)
 *   gl_…@draftmesh.local            -> guest          (kind user, id)
 *   <id>@draftmesh.local            -> self-asserted  (kind user, id)
 *   <id>@draftmesh.agent            -> agent          (kind agent, id)
 *   anything else / absent          -> self-asserted  (no kind, no id)
 *
 * The `@draftmesh.local` local part comes in TWO minted shapes (author-stamp.ts):
 * `local-<principalId>` on the principal-fallback path and a bare
 * `<principalId>` on the supplied-author path a guest write takes. Both must
 * yield the same id or the guest treatment silently disappears for one of them,
 * so an optional leading `local-` is stripped.
 */
export function deriveAttribution(email: string | undefined): DerivedAttribution {
  if (email === undefined || email === "") return { attribution: "self-asserted" };

  const at = email.lastIndexOf("@");
  if (at <= 0) return { attribution: "self-asserted" };
  const localPart = email.slice(0, at);
  const domain = email.slice(at); // includes the "@"

  // The disk sentinel is not an identity at all — no id, no kind, no badge.
  if (domain === DISK_CAPTURE_EMAIL_DOMAIN) return { attribution: "disk" };

  if (domain === "@draftmesh.internal") {
    // System first: `sync@` and `system@` are DraftMesh itself, and reading
    // them as principals would credit a merge apply to a verified account.
    if (SYSTEM_INTERNAL_LOCAL_PARTS.has(localPart)) return { attribution: "system" };
    // Minted from the verified session principal (backend-doc-store.ts).
    return { attribution: "account", principalKind: "user", principalId: localPart };
  }

  if (domain === "@draftmesh.local") {
    const principalId = localPart.startsWith("local-") ? localPart.slice("local-".length) : localPart;
    if (isGuestPrincipalId(principalId)) {
      return { attribution: "guest", principalKind: "user", principalId };
    }
    return { attribution: "self-asserted", principalKind: "user", principalId };
  }

  if (domain === "@draftmesh.agent") {
    return { attribution: "agent", principalKind: "agent", principalId: localPart };
  }

  // A real git email, or a commit from before any of this existed. Honest
  // default: unverified, and no badge — a real-email human must never
  // manufacture one (that was bug 869f172a012f in the other direction).
  return { attribution: "self-asserted" };
}

/**
 * Derive a display-only kind from a git commit author email.
 * Hint only — never used for logic or trust. One rule, shared with
 * `deriveAttribution` above, which documents the full mapping.
 */
export function derivePrincipalKind(email: string | undefined): PrincipalKind | undefined {
  return deriveAttribution(email).principalKind;
}

/** A version's computed label, and the stamp of the object its act added (if any). */
interface VersionLabel {
  whatChanged: string;
  stamp?: MarkerActStamp;
  actor?: VersionHistoryActor;
  deviceRecorded?: true;
  suggestionDecision?: VersionHistorySuggestionDecision;
}

const INTERNAL_COMMITTER_RE = /^([^@]+)@draftmesh\.internal$/;
const INGEST_COMMITTER_RE = /^([^@]+)@draftmesh\.ingest$/;

/** Claims are trusted only on the exact host-minted ingest commit shape. */
export function pushClaimsOf(
  entry: VersionEntry,
  evidence: LoadHistoryOptions["delegationEvidence"]
): SyncClaims | null {
  if (evidence !== "hosted-committer") return null;
  const authorMatch = INTERNAL_COMMITTER_RE.exec(entry.authorEmail ?? "");
  const committerMatch = INGEST_COMMITTER_RE.exec(entry.committerEmail ?? "");
  if (authorMatch === null || committerMatch === null || authorMatch[1] !== committerMatch[1]) return null;
  if (SYSTEM_INTERNAL_LOCAL_PARTS.has(authorMatch[1]!)) return null;
  if ((entry.message ?? "").split(/\r?\n/, 1)[0] !== "sync from device") return null;
  return pushClaimsFromMessage(entry.message);
}

function deviceClaimActor(claims: SyncClaims | null, paths: readonly string[]): VersionHistoryActor | undefined {
  if (claims === null || paths.length === 0) return undefined;
  const pathClaims: SyncPathClaim[] = [];
  for (const path of paths) {
    const claim = claims.paths[path];
    if (claim === undefined) return undefined;
    pathClaims.push(claim);
  }
  if (pathClaims.every((claim) => claim.k === "disk")) {
    return { name: null, source: "device-claim", claim: "disk" };
  }
  const first = pathClaims[0];
  if (
    first?.k !== "agent" ||
    !pathClaims.every((claim) => claim.k === "agent" && claim.n === first.n && claim.id === first.id)
  ) return undefined;
  return {
    name: first.n ?? null,
    ...(first.id !== undefined ? { principalId: first.id } : {}),
    principalKind: "agent",
    source: "device-claim",
    claim: "agent",
  };
}

/**
 * Spec §4.1, exactly: the person an agent version was committed on behalf of,
 * or undefined. Only the hosted connector / API-token overlay writes an
 * agent author with a distinct, non-system `<rowId>@draftmesh.internal`
 * committer, and only a host that says so (`delegationEvidence`) is trusted.
 */
function delegationOf(
  entry: VersionEntry,
  attribution: VersionAttribution,
  evidence: LoadHistoryOptions["delegationEvidence"]
): VersionHistoryOnBehalfOf | undefined {
  if (evidence !== "hosted-committer") return undefined;
  const authorEmail = entry.authorEmail;
  const committerEmail = entry.committerEmail;
  const committerName = entry.committerName;
  // The author must be an `@draftmesh.agent` address AND classify as one (a
  // bare "@draftmesh.agent" has no local part and derives self-asserted).
  // Requiring both keeps §4.1 and §4.2 mutually exclusive by construction:
  // §4.2 needs a human attribution, §4.1 needs "agent".
  if (attribution !== "agent") return undefined;
  if (authorEmail === undefined || !authorEmail.endsWith("@draftmesh.agent")) return undefined;
  if (committerEmail === undefined || committerEmail === authorEmail) return undefined;
  const match = INTERNAL_COMMITTER_RE.exec(committerEmail);
  if (match === null) return undefined;
  const principalId = match[1]!;
  // `sync@` / `system@` are DraftMesh itself, never a person (the same set
  // `deriveAttribution` pulls out before its account rule).
  if (SYSTEM_INTERNAL_LOCAL_PARTS.has(principalId)) return undefined;
  if (committerName === undefined || committerName.trim() === "") return undefined;
  return { name: committerName, principalId };
}

/**
 * Spec §4.2, exactly: the actor a marker-only act's ADDED object records, when
 * it is an agent (or no one) and the commit author is a human. Compares kinds,
 * never ids; never promotes a human stamp over an agent author.
 */
function recordedActor(
  stamp: MarkerActStamp | undefined,
  attribution: VersionAttribution
): VersionHistoryActor | undefined {
  if (stamp === undefined) return undefined;
  if (attribution !== "account" && attribution !== "self-asserted") return undefined;
  if (stamp.principalKind !== "agent" && stamp.author !== null) return undefined;
  return {
    name: stamp.author,
    ...(stamp.principalId !== undefined && stamp.principalId !== "" ? { principalId: stamp.principalId } : {}),
    ...(stamp.principalKind !== undefined ? { principalKind: stamp.principalKind } : {}),
    source: "marker-stamp",
  };
}

/**
 * Issue #1713: `whatChanged` for the version that made a document unavailable
 * after a copyright complaint — a takedown-kind commit that removed it — or
 * null for any other version. It shows only once a restore has cleared the
 * seal (until then the store reports no removal for the commit), and it is
 * not a customer delete: never "Deleted <path>", and no "deleted" kind. On a
 * path's own History (`onPath`) it reads `TAKEDOWN_HISTORY_LABEL`; the
 * workspace-wide list names the document, as its other rows do.
 */
function takedownLabel(entry: VersionEntry, diff: DiffRow[], onPath: string | null): string | null {
  if (entry.kind !== "takedown") return null;
  const removed = diff.filter((row) => row.status === "deleted");
  if (onPath !== null) return removed.some((row) => row.path === onPath) ? TAKEDOWN_HISTORY_LABEL : null;
  return removed.length === 1 && diff.length === 1 ? `Made ${removed[0]!.path} unavailable` : null;
}

/** Build one history item from a version entry and its computed change label. */
function toHistoryItem(
  entry: VersionEntry,
  labelled: VersionLabel,
  now: number,
  delegationEvidence: LoadHistoryOptions["delegationEvidence"],
  plainEdit = false,
  numbered: { textChange?: boolean; versionOrdinal?: number } = {}
): VersionHistoryItem {
  const derived = deriveAttribution(entry.authorEmail);
  const approval = parseApprovalCommitMessage(entry.message);
  const actor = recordedActor(labelled.stamp, derived.attribution) ?? labelled.actor;
  const onBehalfOf = delegationOf(entry, derived.attribution, delegationEvidence);
  const whatChanged = labelled.whatChanged;
  return {
    versionId: entry.id,
    createdAt: new Date(entry.createdAt).toISOString(),
    // This display string is server-local. Name that zone so older clients do
    // not silently present it as the reader's time; newer clients use createdAt.
    when: formatWhen(Date.parse(entry.createdAt), now, { includeTimeZone: true }),
    whatChanged,
    principal: entry.authorName,
    ...(derived.principalKind !== undefined ? { principalKind: derived.principalKind } : {}),
    ...(derived.principalId !== undefined ? { principalId: derived.principalId } : {}),
    attribution: derived.attribution,
    ...(approval !== null ? { kind: "approval" as const, decision: approval.decision } : {}),
    ...(plainEdit ? { plainEdit: true as const } : {}),
    ...(labelled.deviceRecorded ? { deviceRecorded: true as const } : {}),
    ...(actor !== undefined ? { actor } : {}),
    ...(onBehalfOf !== undefined ? { onBehalfOf } : {}),
    ...(labelled.suggestionDecision !== undefined ? { suggestionDecision: labelled.suggestionDecision } : {}),
    ...(numbered.textChange !== undefined ? { textChange: numbered.textChange } : {}),
    ...(numbered.versionOrdinal !== undefined ? { versionOrdinal: numbered.versionOrdinal } : {}),
  };
}

/**
 * One walk's or page's text classifier. Called, it answers "did this version
 * change the path's text?": true, false, or null when it could not tell (a
 * failed read). `known` answers without reading anything, or undefined when a
 * read is needed.
 */
interface TextClassifier {
  (versionId: string, parentId: string | null): Promise<boolean | null>;
  known(versionId: string, parentId: string | null): boolean | undefined;
}

/**
 * "Did this version change `path`'s TEXT?" (#740 D2/D3) for one walk or page
 * — every caller hands it a version already known to have changed the path's
 * bytes, with the parent commit it was compared against (null for a root).
 *
 * One strip rule: the marker-stripped `textContentHash` the approval pin uses
 * (I2). A markerless format has no annotations, so every byte change is a
 * text change and nothing is read. Otherwise both sides are read and hashed.
 * Hashes are memoized per commit and per raw digest, since a version's
 * parent holds the next-older version's bytes; it never asks the backend for
 * path oids, so an index-served page stays free of the scan's primitive.
 * Answers are shared across calls and requests through the text-flag cache.
 *
 * A root, a create or delete, and a non-UTF-8 or oversized blob (past
 * `MARKER_LABEL_MAX_CHARS`, which bounds the parse a strip-and-hash costs)
 * answer true: deterministic, so every surface agrees. A FAILED read answers
 * null and is never cached: a number is omitted rather than guessed from it.
 */
function createTextClassifier(backend: VersionBackend, path: string): TextClassifier {
  const markerCapable = isMarkerCapableDocPath(path);
  // The path's text hash at a commit; null when absent there; "opaque" when
  // its bytes are not text this rule can strip (always a change); undefined
  // when the read failed. The strip-and-hash is memoized by the raw bytes'
  // digest, so only digests (never document text) outlive a read.
  const hashes = new Map<string, Promise<string | null | undefined>>();
  const textHashes = new Map<string, string>();
  const OPAQUE = "opaque";
  const hashAt = (ref: string): Promise<string | null | undefined> => {
    let hash = hashes.get(ref);
    if (hash === undefined) {
      hash = readFileAt(backend, ref, path).then(
        (content) => {
          if (content === null) return null;
          if (typeof content !== "string" || content.length > MARKER_LABEL_MAX_CHARS) return OPAQUE;
          const raw = createHash("sha256").update(content, "utf8").digest("hex");
          let text = textHashes.get(raw);
          if (text === undefined) {
            text = textContentHash(path, content);
            textHashes.set(raw, text);
          }
          return text;
        },
        () => undefined
      );
      hashes.set(ref, hash);
    }
    return hash;
  };
  const known = (versionId: string, parentId: string | null): boolean | undefined => {
    if (parentId === null || !markerCapable) return true;
    return cachedTextFlag(textFlagKey(backend, path, versionId, parentId));
  };
  const classify = async (versionId: string, parentId: string | null): Promise<boolean | null> => {
    const cached = known(versionId, parentId);
    if (cached !== undefined) return cached;
    let flag: boolean;
    try {
      const [before, after] = await Promise.all([hashAt(parentId!), hashAt(versionId)]);
      if (before === undefined || after === undefined) return null;
      flag = before === null || after === null || before === OPAQUE || after === OPAQUE || before !== after;
    } catch {
      return null;
    }
    storeTextFlag(textFlagKey(backend, path, versionId, parentId!), flag);
    return flag;
  };
  return Object.assign(classify, { known });
}

/**
 * A whole version list's text flags, newest first, or null when they cannot
 * all be had: a read failed, or more than `VERSION_NUMBERING_BUDGET` of them
 * needed classifying afresh in this call (what was classified stays cached,
 * so a later call gets further).
 */
async function classifyVersions(
  classify: TextClassifier,
  found: ReadonlyArray<{ id: string; parentId: string | null }>
): Promise<boolean[] | null> {
  const text: boolean[] = [];
  let fresh = 0;
  let certain = true;
  for (const { id, parentId } of found) {
    let flag: boolean | null | undefined = classify.known(id, parentId);
    if (flag === undefined) {
      if (fresh >= VERSION_NUMBERING_BUDGET) return null;
      fresh += 1;
      flag = await classify(id, parentId);
    }
    if (flag === null) certain = false;
    else text.push(flag);
  }
  return certain ? text : null;
}

/**
 * "Did this commit touch THIS path?", shared by every path-filtered walk here.
 *
 * Deciding it used to mean diffing two full trees — O(tree size) per commit
 * walked, repeated all the way back to the root whenever the document is
 * edited rarely. On a real workspace (2k commits, 1.7k files) one page took
 * minutes and blew the client's request timeout. The path's object id answers
 * the same question by reading only the trees along that path; the expensive
 * full diff is then computed just for the entries actually returned, so the
 * display labels are unchanged.
 *
 * ONE MATCHER PER WALK: the oid memo below is keyed by commit id alone, so it
 * is only valid for a single `filterPath` and must not outlive the walk that
 * created it.
 */
function createPathMatcher(
  backend: VersionBackend,
  filterPath: string
): {
  /**
   * Did `entry` change `filterPath` relative to its parent? `diff` is present
   * only on the fallback route, which had to compute it anyway — the fast
   * route leaves it to the caller's labelling pass.
   */
  changedPath(parent: VersionEntry, entry: VersionEntry): Promise<{ matched: boolean; diff?: DiffRow[] }>;
  /** Does `filterPath` exist at all in `id`? Used to match a root commit. */
  existsAt(id: string): Promise<boolean>;
} {
  const touchesPath = (diff: DiffRow[]): boolean => diff.some((row) => row.path === filterPath);

  const pathOidAt = backend.pathOidAt?.bind(backend);
  // Consecutive walk steps share a commit (entry i's parent is entry i+1), so
  // memoizing halves the lookups.
  const oidCache = new Map<string, string | null>();
  const oidAt = async (id: string): Promise<string | null> => {
    if (oidCache.has(id)) return oidCache.get(id)!;
    const oid = await pathOidAt!(id, filterPath);
    oidCache.set(id, oid);
    return oid;
  };

  return {
    async changedPath(parent, entry) {
      // Identical content means the version changed nothing at all, so it
      // cannot have touched this path — dismissable without reading a single
      // object. Worth the check because capture repos are full of such
      // versions: 2998 of 3000 consecutive commits in a real workspace here
      // match their parent.
      if (
        entry.contentId !== undefined &&
        parent.contentId !== undefined &&
        entry.contentId === parent.contentId
      ) {
        return { matched: false };
      }
      const parentId = parent.id;
      const entryId = entry.id;
      if (pathOidAt === undefined) {
        // Backend without the fast path (test doubles): fall back to full diffs.
        const diff = await backend.diff(parentId, entryId);
        return { matched: touchesPath(diff), diff };
      }
      return { matched: (await oidAt(parentId)) !== (await oidAt(entryId)) };
    },
    async existsAt(id) {
      if (pathOidAt === undefined) {
        const snapshot = await backend.snapshot(id);
        return Object.prototype.hasOwnProperty.call(snapshot, filterPath);
      }
      return (await oidAt(id)) !== null;
    },
  };
}

export interface LatestVersionOfOptions {
  /**
   * Workspace-relative document path. Same contract as
   * `LoadHistoryOptions.path`: it must byte-equal the backend-recorded tree
   * path (canonical POSIX-separated, on-disk casing). Callers canonicalize.
   */
  path: string;
  /**
   * Commits this lookup may examine before giving up. Same budget, and the
   * same reason, as the filtered history walk — see DEFAULT_SCAN_BUDGET.
   * Exhaustion returns null (an honest "not found within the budget"), never
   * a guess. Clamped to a minimum of 1.
   */
  scanBudget?: number;
  /**
   * Commit or ref the walk starts from (issue #233) — a bare oid is as good
   * as a branch name. Omitted, it is the backend's default branch, which is
   * the pre-#233 behavior. Passing one is how the conflict store dates each
   * SIDE of a conflict: ours from the merge's `main` head, theirs from the
   * `remote` tip it merged against.
   */
  ref?: string;
  /** Issue #503: served from this index when it can answer — see `LoadHistoryOptions.index`. */
  index?: DocVersionIndex;
  /** Internal: log chunk size. Exposed for chunk-boundary tests. */
  _chunkSize?: number;
}

/**
 * The commit a walk from `ref` (or the default branch) starts at — the first
 * entry of the very log page the scan would fetch, so an index anchored on it
 * answers for the same chain. Undefined for an empty log or an unresolvable
 * ref, where the scan's own answer is immediate anyway.
 */
async function resolveWalkStart(backend: VersionBackend, ref: string | undefined): Promise<string | undefined> {
  return timePhase(
    "history.walk_start",
    async () => (await backend.log({ limit: 1, ...(ref !== undefined ? { ref } : {}) })).entries[0]?.id
  );
}

/**
 * The `VersionEntry` of each index hit, read from the commit itself — so
 * author, date, message and attribution come from the same object the scan
 * reads, and the index never stores a second copy that could disagree. Null
 * when any hit fails to resolve, which sends the caller back to the scan.
 */
async function hitEntries(
  backend: VersionBackend,
  hits: DocVersionIndexHit[]
): Promise<Array<{ entry: VersionEntry; parentId: string | null }> | null> {
  // Issue #956: one commit read per hit — the step whose cost scales with the
  // repo volume's per-object latency.
  return timePhase("history.hit_entries", () => hitEntriesUntimed(backend, hits));
}

async function hitEntriesUntimed(
  backend: VersionBackend,
  hits: DocVersionIndexHit[]
): Promise<Array<{ entry: VersionEntry; parentId: string | null }> | null> {
  const out: Array<{ entry: VersionEntry; parentId: string | null }> = [];
  for (const hit of hits) {
    let entry: VersionEntry | undefined;
    try {
      entry = (await backend.log({ limit: 1, ref: hit.id })).entries[0];
    } catch {
      return null;
    }
    if (entry === undefined || entry.id !== hit.id) return null;
    out.push({ entry, parentId: hit.parentId });
  }
  return out;
}

/**
 * The newest version that changed `path` — THE DOCUMENT'S OWN LATEST VERSION,
 * as opposed to the workspace-global HEAD a doc read reports.
 *
 * Why sign-off records need it (issue #206): a read's `versionId` is the
 * workspace HEAD at read time, which is frequently a commit that touched some
 * OTHER document. Per-document history lists only commits that changed this
 * path, so pinning a decision to that HEAD produces a pin absent from the very
 * list the badge numbers against — and the ordinal is silently dropped.
 *
 * Why the tip is the right answer at write time: the per-document write gate
 * 412s any write whose base predates this document's latest own version, so a
 * write that is about to be accepted has base >= that version. "This
 * document's version as of the base" and "this document's newest version at
 * the tip" are therefore the same commit, and the file's bytes are identical
 * at both.
 *
 * Stops at the FIRST match — it never looks for a second — and walks the log
 * in chunks exactly the way the filtered history walk does. A root commit that
 * contains the path counts (it has no parent to be compared against). Returns
 * null when the log is empty, the path is not found, or the scan budget runs
 * out; every caller must treat null as "no answer" and fall back, never fail.
 */
export async function latestVersionOf(
  backend: VersionBackend,
  opts: LatestVersionOfOptions
): Promise<string | null> {
  return (await latestVersionEntryOf(backend, opts))?.id ?? null;
}

/**
 * `latestVersionOf`'s whole answer, not just its id — the same walk, returning
 * the matching `VersionEntry` so a caller can read the commit's `createdAt`
 * (issue #233: when each side of a conflict was last changed). Everything the
 * doc-comment above says about budgets, roots and null still holds verbatim;
 * `latestVersionOf` is now a wrapper over this.
 */
export async function latestVersionEntryOf(
  backend: VersionBackend,
  opts: LatestVersionOfOptions
): Promise<VersionEntry | null> {
  if (opts.index !== undefined) {
    // Issue #503: one indexed row instead of a walk. The index answers for
    // the chain from the same start the walk below would take.
    const start = await resolveWalkStart(backend, opts.ref);
    if (start !== undefined) {
      const page = await askIndex(opts.index, { path: opts.path, from: start, inclusive: true, limit: 1 });
      if (page !== null) {
        const first = page.versions[0];
        if (first === undefined) return null;
        const resolved = await hitEntries(backend, [first]);
        if (resolved !== null) return resolved[0]!.entry;
      }
    }
  }

  const chunkSize = Math.max(1, opts._chunkSize ?? 50);
  const scanBudget = Math.max(1, opts.scanBudget ?? DEFAULT_SCAN_BUDGET);
  const { changedPath, existsAt } = createPathMatcher(backend, opts.path);
  // The starting point rides on the FIRST fetch only; every later chunk is
  // pinned by `cursor`, which resumes from a specific commit's parent (and
  // which `gitLog` gives precedence over `ref` anyway). Passing it along
  // regardless would be harmless but says something untrue about the walk.
  const refField = opts.ref !== undefined ? { ref: opts.ref } : {};

  let cursor: string | null = null;
  // The last entry of a chunk cannot be judged until the next chunk supplies
  // its parent, so it is held here across the fetch — same handoff as the
  // filtered walk in loadVersionHistory.
  let pending: VersionEntry | undefined = undefined;
  let examined = 0;

  for (;;) {
    const chunk: VersionEntry[] = (
      await backend.log({ limit: chunkSize, cursor, ...(cursor === null ? refField : {}) })
    ).entries;
    const logExhausted = chunk.length < chunkSize;

    if (chunk.length === 0) {
      // Nothing left: a pending entry is the root, matching iff it holds the path.
      if (pending !== undefined && (await existsAt(pending.id))) return pending;
      return null;
    }

    if (pending !== undefined) {
      if (examined >= scanBudget) return null;
      examined += 1;
      if ((await changedPath(chunk[0]!, pending)).matched) return pending;
      pending = undefined;
    }

    for (let i = 0; i < chunk.length - 1; i++) {
      if (examined >= scanBudget) return null;
      examined += 1;
      if ((await changedPath(chunk[i + 1]!, chunk[i]!)).matched) return chunk[i]!;
    }

    const lastEntry = chunk[chunk.length - 1]!;
    if (logExhausted) {
      // The root commit — no parent exists, so containing the path is the match.
      return (await existsAt(lastEntry.id)) ? lastEntry : null;
    }
    pending = lastEntry;
    cursor = lastEntry.id;
  }
}

export interface DocVersionIdsOptions {
  /** Workspace-relative document path — same contract as `LatestVersionOfOptions.path`. */
  path: string;
  /**
   * Commits this walk may examine before stopping. Exhaustion is reported as
   * `complete: false`, never as a guess. Clamped to a minimum of 1.
   */
  scanBudget?: number;
  /**
   * The commit to walk back from (a ref name or a bare oid, as
   * `LatestVersionOfOptions.ref`). Absent = the backend's default head. A
   * caller numbering the document AS READ AT a resolved tip passes that tip,
   * so a commit that lands between resolving it and walking cannot enter the
   * list (issue #443 item 4: `docCurrentVersionOrdinal` answers `ids[0]`'s
   * ordinal, which is only the served bytes' number if the walk began there).
   */
  ref?: string;
  /**
   * Issue #503: served from this index when it can answer the WHOLE list —
   * then `complete` is true whatever `scanBudget` says. See
   * `LoadHistoryOptions.index`.
   */
  index?: DocVersionIndex;
  /**
   * #740 D2/D3: also classify every id as a text change or not (`text`). One
   * blob read and strip-and-hash per version. Every caller that NUMBERS from
   * the answer must ask for it: a version number counts text versions
   * (`docVersionOrdinal`), so an unclassified list numbers nothing. A list
   * needing more than `VERSION_NUMBERING_BUDGET` fresh classifications in one
   * call, or holding a version whose read failed, is not classified
   * (`text: null`), whichever branch answered it.
   */
  classifyText?: boolean;
  /** Internal: log chunk size. Exposed for chunk-boundary tests. */
  _chunkSize?: number;
  /** Issue #1648 (B-2): as `LoadHistoryOptions.withhold` — left out before anything is counted. */
  withhold?: ReadonlySet<string>;
}

export interface DocVersionIds {
  /** Newest first: every commit that changed `path`, as far as the walk got. */
  ids: string[];
  /** True only when the walk reached the root — then `ids` IS the document's whole history. */
  complete: boolean;
  /**
   * Present only when `classifyText` was asked (#740 D2): parallel to `ids`,
   * whether each version changed the document's text (see
   * `VersionHistoryItem.textChange`), or null when the list could not be
   * classified within `VERSION_NUMBERING_BUDGET` or a read failed. Null means unclassified, and
   * anything counting text versions must then omit its number (I4).
   */
  text?: boolean[] | null;
}

/**
 * The ids of every version that changed `path`, newest first — the list the
 * approval badge numbers against (`approvalVersionOrdinal`: text versions
 * counted from the oldest), gathered server-side (issue #212 D2) with the
 * same chunked, path-filtered walk `latestVersionOf` uses.
 *
 * ONE walk serves every ordinal a caller needs (the tip's and each pinned
 * decision's), which is why it returns the list rather than a single number.
 * A caller may number from the oldest ONLY when `complete` is true; otherwise
 * the honest answer is no number at all — exactly the web's posture with a
 * budget-truncated history.
 */
export async function docVersionIds(
  backend: VersionBackend,
  opts: DocVersionIdsOptions
): Promise<DocVersionIds> {
  if (opts.index !== undefined) {
    // Issue #503: the whole list or nothing — an index that has not reached
    // the root answers null and the budgeted walk below decides.
    const start = await resolveWalkStart(backend, opts.ref);
    if (start !== undefined) {
      const page = await askIndex(opts.index, {
        path: opts.path,
        from: start,
        inclusive: true,
        limit: Number.POSITIVE_INFINITY,
      });
      if (page !== null) {
        // The index serves the whole history at once, so its classification
        // is capped here rather than by `scanBudget` (D3); each hit names the
        // parent it was compared against.
        return withText(
          backend,
          opts,
          page.versions.filter((v) => !withheld(opts.withhold, v.id)).map((v) => ({ id: v.id, parentId: v.parentId })),
          true
        );
      }
    }
  }

  const chunkSize = Math.max(1, opts._chunkSize ?? 50);
  const scanBudget = Math.max(1, opts.scanBudget ?? DEFAULT_SCAN_BUDGET);
  const { changedPath, existsAt } = createPathMatcher(backend, opts.path);
  const refField = opts.ref !== undefined ? { ref: opts.ref } : {};

  // Each match keeps the parent it was compared against (null for a root), so
  // its text flag reads exactly the bytes the match was judged on.
  const found: Array<{ id: string; parentId: string | null }> = [];
  const done = (complete: boolean) => withText(backend, opts, found, complete);
  let cursor: string | null = null;
  let pending: VersionEntry | undefined = undefined;
  let examined = 0;

  for (;;) {
    const chunk: VersionEntry[] = (
      await backend.log({ limit: chunkSize, cursor, ...(cursor === null ? refField : {}) })
    ).entries;
    const logExhausted = chunk.length < chunkSize;

    if (chunk.length === 0) {
      if (pending !== undefined && !withheld(opts.withhold, pending.id) && (await existsAt(pending.id))) {
        found.push({ id: pending.id, parentId: null });
      }
      return done(true);
    }

    if (pending !== undefined) {
      if (examined >= scanBudget) return done(false);
      examined += 1;
      if (!withheld(opts.withhold, pending.id) && (await changedPath(chunk[0]!, pending)).matched) {
        found.push({ id: pending.id, parentId: chunk[0]!.id });
      }
      pending = undefined;
    }

    for (let i = 0; i < chunk.length - 1; i++) {
      if (examined >= scanBudget) return done(false);
      examined += 1;
      if (!withheld(opts.withhold, chunk[i]!.id) && (await changedPath(chunk[i + 1]!, chunk[i]!)).matched) {
        found.push({ id: chunk[i]!.id, parentId: chunk[i + 1]!.id });
      }
    }

    const lastEntry = chunk[chunk.length - 1]!;
    if (logExhausted) {
      if (examined >= scanBudget) return done(false);
      examined += 1;
      if (!withheld(opts.withhold, lastEntry.id) && (await existsAt(lastEntry.id))) {
        found.push({ id: lastEntry.id, parentId: null });
      }
      return done(true);
    }
    pending = lastEntry;
    cursor = lastEntry.id;
  }
}

/** `docVersionIds`' answer, with `text` when the caller asked for it (#740 D2/D3). */
async function withText(
  backend: VersionBackend,
  opts: DocVersionIdsOptions,
  found: Array<{ id: string; parentId: string | null }>,
  complete: boolean
): Promise<DocVersionIds> {
  const ids = found.map((f) => f.id);
  if (opts.classifyText !== true) return { ids, complete };
  return { ids, complete, text: await classifyVersions(createTextClassifier(backend, opts.path), found) };
}

/**
 * The number of `versionId` in `history` (#740 D1): the count of text
 * changes at or before it, from the oldest version. Null when it cannot be
 * honestly computed: an incomplete walk, an unknown id, or a list without
 * text flags (`classifyText` not asked, or past the budget).
 *
 * The web's `approvalVersionOrdinal` calls the same `textVersionOrdinal`, so
 * the host and the browser cannot count by two rules.
 */
export function docVersionOrdinal(history: DocVersionIds, versionId: string | undefined | null): number | null {
  if (versionId === undefined || versionId === null || versionId === "") return null;
  return textVersionOrdinal(history.text, history.complete, history.ids.indexOf(versionId));
}

/**
 * The canonical form of a PERSISTED version token (wave C D11): `versionId`
 * itself when `history` already holds it — no lookup — else what the
 * backend's optional `resolveVersionToken` names (a legacy git oid → the
 * commit it was replayed as). Falls back to the token unchanged when the
 * backend has no resolver, names nothing, or the lookup fails: a numbering
 * aid must never fail the read it decorates.
 *
 * Only for tokens read out of stored bytes (a restore message, an approval's
 * pinned `versionId`) — never for ids a list or log just produced, which are
 * canonical already and would cost a lookup per row.
 */
export async function canonicalVersionToken(
  backend: VersionBackend,
  history: DocVersionIds,
  versionId: string
): Promise<string> {
  if (history.ids.includes(versionId) || backend.resolveVersionToken === undefined) return versionId;
  try {
    return (await backend.resolveVersionToken(versionId)) ?? versionId;
  } catch {
    return versionId;
  }
}

/**
 * `docVersionOrdinal` for a PERSISTED token: canonicalised first through
 * `canonicalVersionToken`, so a legacy git oid a replayed document still
 * carries numbers the commit it became. The labeller's restore ordinal and
 * the email tap's sign-off ordinal both come through here.
 */
export async function persistedDocVersionOrdinal(
  backend: VersionBackend,
  history: DocVersionIds,
  versionId: string | undefined | null
): Promise<number | null> {
  if (!history.complete || versionId === undefined || versionId === null || versionId === "") return null;
  return docVersionOrdinal(history, await canonicalVersionToken(backend, history, versionId));
}

/**
 * The ordinal of the document AS READ AT `tip` — the server-side twin of the
 * web's `currentVersionOrdinal` (issue #443 item 4).
 *
 * `tip` is the workspace-global head a read resolved, and `history` is this
 * document's own walk from that head. The head is in the list only while this
 * document was the last thing committed in the workspace; the moment a
 * sibling document changes, the head is a commit that never touched this
 * path, yet the bytes served are still this document's newest capture,
 * `history.ids[0]`. So a miss on a complete, non-empty history answers the
 * newest entry's number. A direct hit wins, and an incomplete or unclassified
 * walk still answers null rather than guess.
 *
 * Approval PINS never come through here: they are per-document already
 * (#206), so `docVersionOrdinal` is exact for those.
 */
export function docCurrentVersionOrdinal(history: DocVersionIds, tip: string | undefined | null): number | null {
  const direct = docVersionOrdinal(history, tip);
  if (direct !== null) return direct;
  return textVersionOrdinal(history.text, history.complete, 0);
}

/**
 * Largest document (in JS-string units) whose two sides the labeller will read
 * and parse to name a marker-only act. Past it the row keeps its diff label —
 * a history page must never cost a multi-megabyte parse per row.
 */
const MARKER_LABEL_MAX_CHARS = 1_000_000;

/**
 * One page's labeller (issue #432): the diff-derived label, refined to NAME the
 * act when the version is a restore or changed only markers.
 *
 * Version capture is untouched — this reads what each version already records
 * (its daemon-stamped commit message, else its bytes either side) and never
 * persists anything. Every refinement is best-effort: a failed read, a binary
 * or oversized document, or an act it cannot name keeps `describeChange`'s
 * label, so the label can only get more specific, never wrong or absent.
 *
 * Scoped to ONE page: the blob memo (consecutive rows share a commit) and the
 * per-path ordinal walk (restores only) are dropped with it. The page's
 * version index, when the host has one, serves that ordinal walk too (#503).
 */
function createLabeller(
  backend: VersionBackend,
  index?: DocVersionIndex,
  delegationEvidence?: LoadHistoryOptions["delegationEvidence"],
  /** A path's whole version list the page already gathered, so a restore row walks nothing twice. */
  seed?: { path: string; history: DocVersionIds }
): {
  /** The row's label, plus the stamp of the object its marker act added (issue #765). */
  label(entry: VersionEntry, parentId: string, diff: DiffRow[]): Promise<VersionLabel>;
  plainEdit(entry: VersionEntry, parentId: string, diff: DiffRow[]): Promise<boolean>;
  root(entry: VersionEntry): Promise<VersionLabel>;
} {
  const blobs = new Map<string, Promise<string | null>>();
  const readText = (ref: string, path: string): Promise<string | null> => {
    const key = `${ref}\u0000${path}`;
    let hit = blobs.get(key);
    if (hit === undefined) {
      hit = readFileAt(backend, ref, path).then(
        (c) => (typeof c === "string" && c.length <= MARKER_LABEL_MAX_CHARS ? c : null),
        () => null
      );
      blobs.set(key, hit);
    }
    return hit;
  };

  const histories = new Map<string, Promise<DocVersionIds | null>>();
  if (seed !== undefined && seed.history.complete) histories.set(seed.path, Promise.resolve(seed.history));
  const ordinalOf = async (path: string, versionId: string): Promise<number | null> => {
    let walk = histories.get(path);
    if (walk === undefined) {
      walk = docVersionIds(backend, {
        path,
        classifyText: true,
        ...(index !== undefined ? { index } : {}),
      }).catch(() => null);
      histories.set(path, walk);
    }
    const ids = await walk;
    // The restore message is stored bytes: on a replayed workspace it names a
    // legacy git oid, which the backend resolves to its commit (D11).
    return ids === null ? null : persistedDocVersionOrdinal(backend, ids, versionId);
  };

  const markerEnvelopes = (content: string): string[] | null => {
    // parseMarkers deliberately stops at an unclosed HTML comment without
    // counting it as degraded. That is correct for document reads, but history
    // eligibility must treat an unclosed canonical envelope as uncertainty.
    let position = 0;
    while (position < content.length) {
      const open = content.indexOf("<!--", position);
      if (open < 0) break;
      const close = content.indexOf("-->", open + 4);
      if (close < 0) {
        if (content.slice(open + 4).trimStart().startsWith(DRAFTMESH_MARKER_TOKEN)) return null;
        break;
      }
      position = close + 3;
    }

    const parsed = parseMarkers(content);
    // Ambiguous marker bytes are an uncertainty boundary, never eligibility.
    if (parsed.degradedCount > 0 || parsed.duplicateIdCount > 0) return null;
    const envelopes: string[] = [];
    for (const annotation of parsed.annotations) {
      const end = commentEndAt(content, annotation.spliceByteOffset);
      if (end < 0) return null;
      envelopes.push(content.slice(annotation.spliceByteOffset, end));
    }
    return envelopes;
  };

  const claimsFor = (entry: VersionEntry): SyncClaims | null => pushClaimsOf(entry, delegationEvidence);
  const actorFor = (entry: VersionEntry, paths: readonly string[]): VersionHistoryActor | undefined =>
    deviceClaimActor(claimsFor(entry), paths);

  const deviceDecision = async (
    entry: VersionEntry,
    parentId: string,
    diff: DiffRow[],
    before?: string | null,
    after?: string | null
  ): Promise<VersionLabel | null> => {
    const only = diff.length === 1 ? diff[0] : undefined;
    if (only === undefined || only.status !== "modified" || !isMarkerCapableDocPath(only.path)) return null;
    const claim = claimsFor(entry)?.paths[only.path];
    if (claim?.act === undefined) return null;
    const prior = before ?? await readText(parentId, only.path);
    const current = after ?? await readText(entry.id, only.path);
    if (prior === null || current === null) return null;
    const beforeParsed = parseMarkers(prior);
    const afterParsed = parseMarkers(current);
    if (
      beforeParsed.degradedCount > 0 || beforeParsed.duplicateIdCount > 0 ||
      afterParsed.degradedCount > 0 || afterParsed.duplicateIdCount > 0
    ) return null;
    const marker = beforeParsed.annotations.find((a) => a.id === claim.act!.m && a.type === "suggestion");
    if (marker === undefined || afterParsed.annotations.some((a) => a.id === claim.act!.m)) return null;
    const proseChanged = stripMarkers(prior) !== stripMarkers(current);
    if ((claim.act.t === "accept") !== proseChanged) return null;
    const actor = actorFor(entry, [only.path]);
    const decided = { action: claim.act.t, markerId: claim.act.m };
    return {
      whatChanged: corroboratedSuggestionDecisionLabel(only.path, decided, prior),
      deviceRecorded: true,
      ...(actor !== undefined ? { actor } : {}),
      // The wording, never a reason: a push claim carries the act only.
      suggestionDecision: corroboratedSuggestionDecision(decided, prior),
    };
  };

  return {
    async root(entry) {
      const claims = claimsFor(entry);
      if (claims === null || backend.blobOids === undefined) return { whatChanged: "Saved version" };
      let paths: string[];
      try {
        paths = [...(await backend.blobOids(entry.id)).keys()];
      } catch {
        paths = [];
      }
      const actor = deviceClaimActor(claims, paths);
      return { whatChanged: "Saved version", ...(actor !== undefined ? { actor } : {}) };
    },
    async label(entry, parentId, diff) {
      const actor = actorFor(entry, diff.map((row) => row.path));
      const base: VersionLabel = {
        whatChanged: describeChange(diff),
        ...(actor !== undefined ? { actor } : {}),
      };

      // A restore names the version it brought back. The ordinal is looked up
      // in the document's own history (text versions from the oldest, exactly
      // the number History shows); when that cannot be honest — a truncated walk,
      // an id no longer on this branch — the sentence omits it rather than
      // printing an opaque id.
      //
      // Only when the restored document is the version's ONLY change: a local
      // restore captures the whole working tree, so a disk edit to another
      // file still inside the debounce window lands in the same commit, and
      // that file's own History row must not read as a restore of this one.
      // A multi-file restore keeps the diff label ("Updated 2 files").
      const restore = parseRestoreCommitMessage(entry.message);
      const restored = diff.length === 1 ? diff[0]! : undefined;
      if (
        restore !== null &&
        restored !== undefined &&
        restored.path === restore.path &&
        restored.status !== "deleted"
      ) {
        const ordinal = await ordinalOf(restore.path, restore.versionId);
        return {
          whatChanged:
            ordinal === null
              ? `Restored ${restore.path} from an earlier version`
              : `Restored ${restore.path} from v${ordinal}`,
        };
      }

      // Every marker act is a single-document modification.
      const only = diff.length === 1 ? diff[0]! : undefined;
      if (only === undefined || only.status !== "modified" || !isMarkerCapableDocPath(only.path)) return base;

      // A sign-off decision is named by its message alone — no blob reads.
      const approval = approvalLabel(only.path, entry.message);
      if (approval !== null) return { whatChanged: approval };

      const [before, after] = await Promise.all([
        readText(parentId, only.path),
        readText(entry.id, only.path),
      ]);
      try {
        // The label and the stamp come from ONE winning act, so a row can
        // never name one act and credit another's author.
        const act = describeMarkerAct({ path: only.path, message: entry.message, before, after });
        // A daemon-stamped suggestion decision also carries its structured
        // record (#1171): the reject reason and the decided wording. It rides
        // with the act label in every arm that names the act.
        const suggestionDecision = describeSuggestionDecision(entry.message, before);
        const decided = suggestionDecision !== null ? { suggestionDecision } : {};
        if (act?.stamp !== undefined) {
          return { whatChanged: act.label, stamp: act.stamp, ...(actor !== undefined ? { actor } : {}), ...decided };
        }
        const decision = await deviceDecision(entry, parentId, diff, before, after);
        if (decision !== null) return decision;
        if (act === null) return base;
        return { whatChanged: act.label, ...(actor !== undefined ? { actor } : {}), ...decided };
      } catch {
        return base;
      }
    },
    async plainEdit(entry, parentId, diff) {
      const derived = deriveAttribution(entry.authorEmail);
      // Only a minted local/cloud/guest human carries positive machine-readable
      // evidence here. Legacy or real-email rows have no derived kind, so their
      // eligibility is unavailable and must remain omitted.
      if (derived.principalKind !== "user") return false;
      if (
        parseApprovalCommitMessage(entry.message) !== null ||
        parseRestoreCommitMessage(entry.message) !== null ||
        parseSuggestionDecisionCommitMessage(entry.message) !== null
      ) return false;

      if (await deviceDecision(entry, parentId, diff) !== null) return false;

      const only = diff.length === 1 ? diff[0] : undefined;
      if (only === undefined || only.status !== "modified" || !isMarkerCapableDocPath(only.path)) {
        return false;
      }

      const [before, after] = await Promise.all([
        readText(parentId, only.path),
        readText(entry.id, only.path),
      ]);
      if (before === null || after === null || before === after) return false;

      const beforeMarkers = markerEnvelopes(before);
      const afterMarkers = markerEnvelopes(after);
      if (beforeMarkers === null || afterMarkers === null) return false;
      if (
        beforeMarkers.length !== afterMarkers.length ||
        beforeMarkers.some((marker, i) => marker !== afterMarkers[i])
      ) return false;

      return stripMarkers(before) !== stripMarkers(after);
    },
  };
}

export async function loadVersionHistory(
  backend: VersionBackend,
  opts: LoadHistoryOptions
): Promise<VersionHistoryPage> {
  const now = opts.now ?? Date.now();
  const cursor = opts.cursor ?? null;
  const filterPath = opts.path ?? null;

  if (filterPath === null) {
    // Unfiltered read: one log fetch of pageSize+1 entries, no chunked walk.
    const fetched = (await backend.log({ limit: opts.pageSize + 1, cursor })).entries;

    const hasMore = fetched.length > opts.pageSize;
    const shown = hasMore ? fetched.slice(0, opts.pageSize) : fetched;

    const items: VersionHistoryItem[] = [];
    const labeller = createLabeller(backend, opts.index, opts.delegationEvidence);

    for (let i = 0; i < shown.length; i++) {
      const entry = shown[i]!;
      const parent = fetched[i + 1];

      if (!parent) {
        items.push(toHistoryItem(entry, await labeller.root(entry), now, opts.delegationEvidence));
        continue;
      }
      const diff = await backend.diff(parent.id, entry.id);
      const labelled = await labeller.label(entry, parent.id, diff);
      const plainEdit = await labeller.plainEdit(entry, parent.id, diff);
      const item = toHistoryItem(entry, labelled, now, opts.delegationEvidence, plainEdit);
      const unavailable = takedownLabel(entry, diff, null);
      if (unavailable !== null) item.whatChanged = unavailable;
      items.push(item);
    }

    const nextCursor = hasMore ? shown[shown.length - 1]!.id : null;
    return { items, hasMore, nextCursor };
  }

  const filtered = { ...opts, path: filterPath };

  // Issue #503: a host index answers the filtered page without a walk. The
  // page is assembled from its hits by the SAME tail as the walk's matches
  // below (same pageSize + 1 rule, same labeller, same cursor), so the two
  // paths cannot drift; only `searchTruncated` never arises, because the
  // index's answer is complete. A null answer falls through to the walk.
  if (opts.index !== undefined) {
    const from = cursor ?? (await resolveWalkStart(backend, undefined));
    if (from !== undefined) {
      // #1648 (B-2): ask past the withheld versions, so the page still holds
      // `pageSize + 1` readable ones when they exist (the probe for `hasMore`).
      const withholdCount = opts.withhold?.size ?? 0;
      const page = await askIndex(opts.index, {
        path: filterPath,
        from,
        inclusive: cursor === null,
        limit: opts.pageSize + 1 + withholdCount,
      });
      const kept = page === null ? null : page.versions.filter((v) => !withheld(opts.withhold, v.id)).slice(0, opts.pageSize + 1);
      const indexed = kept === null ? null : await hitEntries(backend, kept);
      if (indexed !== null) {
        // From the tip with nothing older, the hits ARE the whole history.
        const numbering = cursor === null && indexed.length <= opts.pageSize ? "whole" : "walk";
        return assembleFilteredPage(backend, indexed, filtered, now, numbering);
      }
    }
  }

  // Filtered path: walk the log in chunks, collecting matching entries.
  const chunkSize = Math.max(1, opts._filterChunkSize ?? Math.max(opts.pageSize + 1, 50));
  const want = opts.pageSize + 1; // collect one extra to determine hasMore

  // A match carries the parent it was compared against so the display label can
  // be computed later, from the FULL commit diff, for only the entries actually
  // returned. `parentId === null` marks a root commit (no parent to diff).
  const matches: Array<{ entry: VersionEntry; parentId: string | null; diff?: DiffRow[] }> = [];
  let walkCursor: string | null = cursor;
  let logExhausted = false;

  // We keep a pending entry from the previous chunk: the first entry of the next
  // chunk is its parent. We cannot determine its match status until that parent
  // is fetched.
  let pending: VersionEntry | undefined = undefined;

  // Track whether the next fetch uses the caller-supplied cursor vs. an
  // engine-generated continuation cursor so we can surface the right error:
  //   - caller-supplied cursor unresolvable → rethrow InvalidCursorError as-is
  //     (caller error, typed, rethrown; daemon may map to a 4xx response)
  //   - engine-generated continuation cursor unresolvable → wrap as plain Error
  //     (internal corruption; daemon may map to a 5xx response)
  let firstFetch = true;

  // Commits examined so far, and the last one examined. When the budget runs
  // out before the page fills, `truncated` marks the answer as incomplete and
  // `lastExamined` becomes the cursor so a continuation resumes exactly here.
  const scanBudget = Math.max(1, opts.scanBudget ?? DEFAULT_SCAN_BUDGET);
  let examined = 0;
  let lastExamined: string | null = null;
  let truncated = false;

  const { changedPath, existsAt } = createPathMatcher(backend, filterPath);

  outer: while (matches.length < want && !logExhausted) {
    let chunk: VersionEntry[];
    try {
      chunk = (await backend.log({ limit: chunkSize, cursor: walkCursor })).entries;
    } catch (err) {
      if (err instanceof InvalidCursorError) {
        if (firstFetch && cursor !== null) {
          // The caller supplied this cursor and the engine cannot resolve it.
          throw err;
        }
        // Engine-generated continuation cursor is unresolvable: repo corruption.
        throw new Error(
          `filtered history walk encountered an unresolvable version: ${String(err)}`,
          { cause: err }
        );
      }
      throw err;
    }
    firstFetch = false;

    if (chunk.length < chunkSize) {
      logExhausted = true;
    }

    if (chunk.length === 0) {
      // No entries at all — resolve any pending entry as root.
      if (pending !== undefined && !withheld(opts.withhold, pending.id) && (await existsAt(pending.id))) {
        matches.push({ entry: pending, parentId: null });
      }
      break;
    }

    // Determine the parent for the pending entry (it's chunk[0]).
    if (pending !== undefined) {
      const parentEntry = chunk[0]!;
      const { matched, diff } = await changedPath(parentEntry, pending);
      examined += 1;
      lastExamined = pending.id;
      if (matched && !withheld(opts.withhold, pending.id)) {
        matches.push({ entry: pending, parentId: parentEntry.id, ...(diff ? { diff } : {}) });
      }
      pending = undefined;
      if (matches.length >= want) break outer;
      if (examined >= scanBudget) {
        truncated = true;
        break outer;
      }
    }

    // Process entries [0 .. chunk.length - 2] where each has chunk[i+1] as parent.
    for (let i = 0; i < chunk.length - 1; i++) {
      const entry = chunk[i]!;
      const parentEntry = chunk[i + 1]!;
      const { matched, diff } = await changedPath(parentEntry, entry);
      examined += 1;
      lastExamined = entry.id;
      if (matched && !withheld(opts.withhold, entry.id)) {
        matches.push({ entry, parentId: parentEntry.id, ...(diff ? { diff } : {}) });
        if (matches.length >= want) break outer;
      }
      if (examined >= scanBudget) {
        truncated = true;
        break outer;
      }
    }

    // The last entry in the chunk: its parent is the first entry of the NEXT
    // chunk (or it's the root if the log is exhausted). Hold it as pending.
    const lastEntry = chunk[chunk.length - 1]!;

    if (logExhausted) {
      // This is the root commit — no parent exists.
      if (!withheld(opts.withhold, lastEntry.id) && (await existsAt(lastEntry.id))) {
        matches.push({ entry: lastEntry, parentId: null });
      }
    } else {
      pending = lastEntry;
      // Advance the walk cursor: resume from the last entry (exclusive).
      walkCursor = lastEntry.id;
    }
  }

  // A budget-truncated walk cannot claim the history is complete, so it reports
  // more-to-fetch and hands back the commit it stopped at. `searchTruncated`
  // keeps that honest: the continuation resumes the SEARCH, but — unlike an
  // ordinary `hasMore` — it is not a promise that older versions exist.
  if (truncated && matches.length <= opts.pageSize) {
    // Past this walk's budget, a numbering walk's smaller one cannot reach the root either.
    const { items } = await assembleFilteredPage(backend, matches, filtered, now, "none");
    return { items, hasMore: true, nextCursor: lastExamined, searchTruncated: true };
  }

  // A walk from the tip ends short of `want` only by reaching the root, so
  // its matches are then the document's whole history. One from the tip that
  // already examined more than the numbering budget proves a numbering walk
  // would stop short of the root.
  const numbering: PageNumbering =
    cursor !== null ? "walk"
      : !truncated && matches.length <= opts.pageSize ? "whole"
        : examined > VERSION_NUMBERING_BUDGET ? "none"
          : "walk";
  return assembleFilteredPage(backend, matches, filtered, now, numbering);
}

/**
 * Where a filtered page's version numbers come from (#740 D10): its own
 * matches ("whole": they are the document's whole history), a numbering walk
 * ("walk"), or nowhere ("none": a walk is known to stop short of the root).
 */
type PageNumbering = "whole" | "walk" | "none";

/**
 * The document's whole, classified version list, to number a filtered page
 * by (#740 D1/D10): the page's own matches when they already are the whole history, else one
 * walk from the head bounded by `VERSION_NUMBERING_BUDGET` (or the host
 * index). The walk's flags come from the shared text-flag cache, so paging
 * through a document classifies each version once, not once per page. A version landing after the page was read only adds a newer entry,
 * which leaves every older ordinal unchanged. Null when there is none, or on
 * any failure — a numbering failure is never a history failure.
 */
async function pageNumbering(
  backend: VersionBackend,
  matches: Array<{ entry: VersionEntry; parentId: string | null }>,
  opts: LoadHistoryOptions & { path: string },
  source: PageNumbering,
  textChangeOf: TextClassifier
): Promise<DocVersionIds | null> {
  if (source === "none") return null;
  if (source === "whole") {
    // The page's own classifier, so a row's flag and its number are judged on
    // the same read. No budget: every one of these is a row of this page,
    // which is classified for its own flag anyway.
    const text: boolean[] = [];
    let certain = true;
    for (const m of matches) {
      const flag = await textChangeOf(m.entry.id, m.parentId);
      if (flag === null) certain = false;
      else text.push(flag);
    }
    return { ids: matches.map((m) => m.entry.id), complete: true, text: certain ? text : null };
  }
  try {
    return await docVersionIds(backend, {
      path: opts.path,
      classifyText: true,
      scanBudget: VERSION_NUMBERING_BUDGET,
      ...(opts.index !== undefined ? { index: opts.index } : {}),
      ...(opts.withhold !== undefined ? { withhold: opts.withhold } : {}),
    });
  } catch {
    return null;
  }
}

/** Is `id` one of the versions a read treats as not touching its path (#1648 B-2)? */
function withheld(set: ReadonlySet<string> | undefined, id: string): boolean {
  return set !== undefined && set.has(id);
}

/**
 * The filtered page from its matches, newest first, holding up to
 * `pageSize + 1` (one extra decides `hasMore`) — shared by the walk and the
 * index (issue #503) so both assemble pages by one rule.
 */
async function assembleFilteredPage(
  backend: VersionBackend,
  matches: Array<{ entry: VersionEntry; parentId: string | null; diff?: DiffRow[] }>,
  opts: LoadHistoryOptions & { path: string },
  now: number,
  numberingSource: PageNumbering
): Promise<VersionHistoryPage> {
  const hasMore = matches.length > opts.pageSize;
  const shown = hasMore ? matches.slice(0, opts.pageSize) : matches;

  // #740 D2/D10: text flags judged on the requested path alone (never the
  // commit's whole diff), and the document's own version numbers.
  const textChangeOf = createTextClassifier(backend, opts.path);
  const numbering = await pageNumbering(backend, matches, opts, numberingSource, textChangeOf);
  const numbered = async (entry: VersionEntry, parentId: string | null) => {
    const versionOrdinal = numbering === null ? null : docVersionOrdinal(numbering, entry.id);
    // A failed read leaves the flag off the row (as an older host would), so
    // no consumer counts text versions from a guess (I4).
    const textChange = await textChangeOf(entry.id, parentId);
    return {
      ...(textChange !== null ? { textChange } : {}),
      ...(versionOrdinal !== null ? { versionOrdinal } : {}),
    };
  };

  // Labels describe the WHOLE commit ("Updated 12 files"), not just the filtered
  // path, so they need the full diff — but only for the entries being returned.
  const items: VersionHistoryItem[] = [];
  const labeller = createLabeller(
    backend,
    opts.index,
    opts.delegationEvidence,
    numbering !== null ? { path: opts.path, history: numbering } : undefined
  );
  for (const { entry, parentId, diff } of shown) {
    if (parentId === null) {
      items.push(
        toHistoryItem(entry, await labeller.root(entry), now, opts.delegationEvidence, false, await numbered(entry, null))
      );
      continue;
    }
    const resolvedDiff = diff ?? (await backend.diff(parentId, entry.id));
    const labelled = await labeller.label(entry, parentId, resolvedDiff);
    const plainEdit = await labeller.plainEdit(entry, parentId, resolvedDiff);
    const item = toHistoryItem(entry, labelled, now, opts.delegationEvidence, plainEdit, await numbered(entry, parentId));
    // #1648: the version that DELETED this path — a delete-kind commit (never
    // a rename's removal of its source) that left the path absent.
    if (
      entry.kind === "delete" &&
      item.kind === undefined &&
      resolvedDiff.some((row) => row.path === opts.path && row.status === "deleted")
    ) {
      item.kind = "deleted";
    }
    const unavailable = takedownLabel(entry, resolvedDiff, opts.path ?? null);
    if (unavailable !== null) item.whatChanged = unavailable;
    items.push(item);
  }

  const nextCursor = hasMore ? shown[shown.length - 1]!.entry.id : null;
  return { items, hasMore, nextCursor };
}
