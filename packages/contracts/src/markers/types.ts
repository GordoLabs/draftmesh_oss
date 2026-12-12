import type { MarkerRequirement } from "./requirement.js";

export type MarkerType = "comment" | "question" | "answer" | "suggestion" | "approval" | "approval_request";
export type PrincipalKind = "user" | "service_account" | "agent";
export type MarkerStatus = "open" | "resolved";
export type SuggestionOp = "replace" | "insert" | "delete";

/** Structured reference to a principal for mentions/assignedTo.
 *  A display/routing hint — never a security boundary (same posture as
 *  Annotation.principalId). `name` is required; `principalId` when known.
 *
 *  A ref may instead point at a GROUP via `groupId` — a group is not a
 *  principal, so a group ref must carry NEITHER `principalId` NOR
 *  `principalKind` (XOR, enforced at both trust boundaries), and group refs
 *  are valid ONLY inside `mentions[]`, never as `assignedTo`. */
export interface PrincipalRef {
  name: string;
  principalId?: string;
  principalKind?: PrincipalKind;
  groupId?: string;
}

export interface MarkerReply {
  id?: string;
  author: string | null;
  principalId?: string;
  principalKind?: PrincipalKind;
  timestamp?: string;
  text: string;
  mentions?: PrincipalRef[];
  /** Phase 4: the person an agent author works for. Absent on human and legacy replies. */
  onBehalfOf?: PrincipalRef;
}

/**
 * #741 D13 (the comment analogue of a stale sign-off): two HOST-OWNED fields a
 * Markdown comment or question carries from the write that created it,
 * re-stamped by every reply. `versionId` is the version that write was based
 * on (the document's own, where the host resolved one; otherwise the
 * workspace version the writer read) — navigation only, and host-local: a
 * synced-in comment may name a version this host cannot read. `blockHash` is
 * `anchoredBlockHash` of the block the anchor sat in, which the read path
 * compares with the current block to set `contextChanged`. The marker-write
 * doors (add, PATCH) discard client-sent values; a whole-document save can
 * still write any bytes, these included, as it can any marker byte. A
 * malformed stored value is dropped by the parser, never a parse failure.
 * Absent on every comment written before the feature, and those show no state.
 */
export interface ThreadContextStamp {
  versionId?: string;
  blockHash?: string;
}
export interface CommentPayload extends ThreadContextStamp { text: string; }
export interface QuestionPayload extends ThreadContextStamp { prompt: string; options?: string[]; kind?: string; }
export interface AnswerPayload { questionId: string; selected?: string[]; free?: string; kind?: string; }
export interface SuggestionPayload {
  op: SuggestionOp;
  /** Unused by the rendered-suggest design; retained only for parse leniency. */
  anchorByteOffset?: number;
  replacement?: string;
  /** Optional human note shown on the suggestion card. */
  text?: string;
}
export type ApprovalDecision = "approved" | "changes_requested";
export interface ApprovalPayload {
  decision: ApprovalDecision;
  /** sha256 of the document with markers stripped — the exact prose the reviewer saw. Staleness authority. */
  contentHash: string;
  /** The commit the reviewer was looking at. Audit only — NEVER used for staleness (spec D2). */
  versionId?: string;
  note?: string;
  /**
   * Issue #887 spec D10.2: stamped `"reviewer"` by the cloud host, at approval
   * time, exactly when the acting principal holds a Reviewer seat in the
   * document's owning tenant. A reviewer-stamped `approved` is recorded and
   * shown ("reviewed, awaiting an author") but never makes the document
   * APPROVED on its own — `signoffStanding` needs a standing approval from a
   * non-reviewer. D10.3, point in time: the stamp records the seat at the
   * moment of approval (a later upgrade does not promote it, a later downgrade
   * does not demote an earlier unstamped approval), and an approval without
   * the field — every marker written before this change included — counts as
   * an author's. The local daemon and the guest service never stamp. The
   * parser accepts only the literal `"reviewer"`; any other present value is a
   * payload error.
   */
  seat?: "reviewer";
}
/** A request that a named principal sign off on the document; `assignedTo` on the
 *  envelope names them. The server always stamps `contentHash` (the doc as it stood
 *  when the request was made) and `versionId` (audit only — NEVER staleness, same
 *  rule as ApprovalPayload); client-sent values for both are ignored. They are
 *  optional only so a foreign or hand-authored marker degrades gracefully rather
 *  than being dropped. */
export interface ApprovalRequestPayload {
  contentHash?: string;
  versionId?: string;
  note?: string;
  /**
   * Issue #469 (spec owner-review-loop-design §2): the day the requester wants
   * the sign-off by, as a CALENDAR DATE `YYYY-MM-DD` — no time, no zone. "By
   * Thursday" is a day, not an instant; a date keeps a reviewer in another
   * zone from seeing the ask flip to overdue mid-afternoon. Display only:
   * nothing reminds, emails or escalates on it. Absent = no due date. It rides
   * inside the same `<!-- @draftmesh{…} -->` envelope, so another editor sees
   * an HTML comment and an older client simply ignores the field.
   */
  dueDate?: string;
}
export type MarkerPayload = CommentPayload | QuestionPayload | AnswerPayload | SuggestionPayload | ApprovalPayload | ApprovalRequestPayload;

/** A structured annotation parsed out of a document. */
export interface Annotation {
  type: MarkerType;
  id: string;
  author: string | null;            // null when no author hint (plain comment / md-redline absent)
  principalId?: string;
  principalKind?: PrincipalKind;
  timestamp?: string;
  anchor?: string;                  // quoted referenced passage (advisory)
  status: MarkerStatus;             // default "open"
  replies: MarkerReply[];           // [] when none
  /** Structured mentions on the marker body. Display/routing hints only. */
  mentions?: PrincipalRef[];
  /** Single assignee; absent = unassigned. Display/routing hint only. */
  assignedTo?: PrincipalRef;
  /** Phase 4: present only on `question` and `approval_request`. */
  requires?: MarkerRequirement;
  /** Phase 4: the person an agent author works for. Absent on human and legacy markers. */
  onBehalfOf?: PrincipalRef;
  payload: MarkerPayload;
  /** Byte offset of the marker's start (`<`) in the source document. Authoritative position. */
  spliceByteOffset: number;
  /** Set by the daemon when a marker's anchored prose is gone (re-anchoring could not bind it). Response-only; never serialized. */
  orphaned?: boolean;
  /**
   * #741 D13: set by the daemon on read on an OPEN comment or question whose
   * stamped `blockHash` differs from the hash of the block its anchor sits in
   * now — the paragraph changed after this comment. `orphaned` wins: an
   * orphaned marker never carries it. Response-only; never serialized.
   */
  contextChanged?: boolean;
  /** Set by the daemon on read when a suggestion's payload fails suggestionReplacementIsValid (its stored change is malformed and can never be accepted). Response-only; never serialized. */
  payloadInvalid?: boolean;
}

/** Result of parsing a whole document's bytes. Never throws. */
export interface ParsedDocument {
  annotations: Annotation[];
  /** Count of marker-shaped spans that failed to parse (left verbatim in prose). */
  degradedCount: number;
  /** Count of annotations sharing an id with an earlier one (both still returned). */
  duplicateIdCount: number;
}

export type SerializeResult = { ok: true; marker: string } | { ok: false; error: string };
