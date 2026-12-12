// Inbox partition — pure derivation of "things waiting on me" from one
// unfiltered marker sweep.
//
// The sweep is deliberately unfiltered (status=open only): the server's
// assignedTo/mentions filters cannot express "someone replied to my marker",
// and the lanes below need EVERY type in one pass (a `type=` filter is
// supported — it just cannot return four disjoint sets at once). So every rule
// below runs client-side over the whole workspace's open markers.
//
// Principal matching IS engine/src/docs/principal-match.ts's rule, imported, not
// mirrored: principalId wins outright when present and non-empty; the name
// fallback (`nameAddressesDisplayName` — whole label, or a single word of it)
// applies ONLY when the stored ref carries no principalId. It used to be
// restated here as exact display-name equality, and the two drifted in the
// one way that shows: a request typed as `{name:"Raj"}` reached nobody whose
// label was "Raj Mehta" (issue #210). One rule now, so a request this
// partition shows is one `computeApproval` will close when it is answered.
// Two thin helpers remain because a PrincipalRef ({name, principalId?}) and
// an authorship record ({author, principalId?}) spell the same question with
// different field names.

import {
  type Annotation,
  type MarkerReply,
  type PrincipalRef,
} from "@draftmesh/contracts";
import { refMatchesStamp } from "@draftmesh/engine/docs/principal-match";
import {
  closeRightAdmitsCaller,
  refNamesCaller,
  type DecideRightMarker,
} from "@draftmesh/engine/docs/addressee-decide-right";
import { principalIds, type CurrentPrincipal } from "../workspaces/identity-store";
import { requestDueDate, sortByDueDate } from "../workspaces/signoff-due-date";

export type InboxLane = "approval" | "question" | "comment" | "suggestion";

export type InboxReason =
  | "signoff-requested"
  | "assigned"
  | "mentioned"
  | "replied"
  | "asked"
  /**
   * #250 D6. An OPEN QUESTION ADDRESSED TO NOBODY: unassigned, not asked by me,
   * and not last touched by me. An unassigned question is addressed to whoever
   * reads the document, and on a phone that is the job — so it earns a row
   * without anyone having typed my name.
   *
   * It is the ONE reason here that is not a direct address, which is why it
   * sits LAST in the question arm: every specific reason (`asked`, `mentioned`,
   * `replied`) still wins, and the generic one only picks up what they left.
   */
  | "unanswered"
  /**
   * #1167 D6. SOLO-ONLY: an open question or suggestion by someone else (an
   * agent, typically) that addresses nobody, on a workspace only the viewer
   * can reach. There nobody else exists to pick it up, so it is waiting on the
   * viewer and counts as "Needs you" — unlike `unanswered`, which on a shared
   * workspace is open to the whole room. Produced only when `partitionInbox`
   * is called with `{ solo: true }`.
   */
  | "for-you";

export interface InboxItem {
  id: string;
  lane: InboxLane;
  docPath: string;
  marker: Annotation;
  reason: InboxReason;
  at: number;
  request?: { contentHash: string; versionId?: string; note?: string };
  /**
   * Issue #469: a sign-off ask's due day (`YYYY-MM-DD`), when it carries a
   * real one. Read on its own rather than inside `request`, which exists only
   * when the payload carries a contentHash — a due date is worth showing on a
   * hand-authored ask that has none.
   */
  dueDate?: string;
  /**
   * #741 D9 (adopting the parent spec's D9): on a `signoff-requested`
   * suggestion, WHOSE sign-off is at risk — my own decision on the document,
   * the `approver` record that chose the reason. The card names its decision
   * ("You approved this on Sep 28" / "You requested changes on Sep 28"),
   * never calling a request for changes an approval. `stale` is absent on an
   * older host that does not report decision freshness. `versionId` is the
   * version that decision pinned, absent on a record that carries none; the
   * phone numbers it (#1320) where the document's history is complete.
   */
  atRisk?: {
    decision: "approved" | "changes_requested";
    decidedAt: string;
    stale?: boolean;
    versionId?: string;
  };
  /**
   * #1167 D1: the index into `marker.replies` of the record this row is ABOUT
   * — the raw array index, non-object entries counted. `replied`: the last
   * well-formed reply. `mentioned`: the newest well-formed reply that mentions
   * me. Absent when the row is about the marker itself (every other reason,
   * and a `mentioned` row whose only mention is in the envelope).
   */
  subjectReplyIndex?: number;
  /**
   * #1168: QUESTION LANE ONLY. Would the answer door admit me —
   * `closeRightAdmitsCaller`, the door's own rule? False on a question
   * addressed to somebody else that reached me by a name-only mention: I can
   * reply, not answer. Absent means unknown and is treated as answerable —
   * and it is always absent when the partition was told `canEdit`: the door
   * admits an editor to answer any question, whoever it is addressed to.
   */
  answerable?: boolean;
}

/** One `{ docPath, marker }` row of the sweep. */
export interface InboxSource {
  docPath: string;
  marker: Annotation;
  stale?: boolean;
  /**
   * #1166: this question was asked by an agent acting for this person — their
   * personal API token, an agent they registered, a connector they connected
   * (cloud host only). Rule (b) then treats it as a question they asked.
   */
  askedForCaller?: boolean;
}

/**
 * The marker type that carries an explicit request for sign-off.
 *
 * It IS in the MarkerType union and the backend DOES emit it (see the long
 * comment on partitionInbox). The comparison still goes through `string`
 * because `type` reaches this module through a pass-through parse that never
 * checked it against the union — not because the literal is foreign to it. The
 * literal appears in this file only; the store detects support through this
 * predicate.
 */
const APPROVAL_REQUEST_TYPE = "approval_request";

export function isApprovalRequest(marker: Annotation): boolean {
  return (marker.type as string) === APPROVAL_REQUEST_TYPE;
}

/**
 * Marker types that feed the comment lane.
 *
 * `question` left in #250 D6 — it has its own lane now. The legacy `answer`
 * type stays here: nothing writes it any more (spec D2), but a file that
 * carries one is a thread someone can still be addressed in, and it is not a
 * question to answer.
 */
const COMMENT_LANE_TYPES = new Set<string>(["comment", "answer"]);

/**
 * Is this marker addressed to a particular principal at all?
 *
 * `assignedTo` arrives through a pass-through parse, so "assigned" is a
 * question about SHAPE before it is a question about identity: a non-object is
 * not an assignment. Used by the `unanswered` rule, which must not claim a
 * question assigned to SOMEONE ELSE is addressed to the whole room.
 */
function hasAssignee(marker: Annotation): boolean {
  const assignee = marker.assignedTo as unknown;
  return assignee !== null && assignee !== undefined && typeof assignee === "object";
}

function refIsSelf(ref: PrincipalRef | undefined, self: CurrentPrincipal): boolean {
  // Refs arrive through a pass-through parse — reject non-objects before the
  // shared rule reads fields off them.
  if (ref === null || ref === undefined || typeof ref !== "object") return false;
  // Under every id the host knows me by (#274): the roster addresses by the
  // row id, and a request it shows as "asked you" must be one I can answer.
  return refMatchesStamp(ref, { ...principalIds(self), displayName: self.displayName });
}

/**
 * Is `ref` an ASSIGNMENT to me that I could act on — the addressee
 * decide/close rights' own predicate (issue #433), not the looser display
 * rule above: the ref must name me by id. A name-only assignee ("Raj Mehta",
 * typed, with no account behind it) is refused by the door with
 * `not_addressee`, so no lane may tell me it is mine to answer. Mentions keep
 * `refIsSelf`: a mention claims no right, only that my name came up.
 */
function refAssignsSelf(ref: PrincipalRef | undefined, self: CurrentPrincipal): boolean {
  if (ref === null || ref === undefined || typeof ref !== "object") return false;
  return refNamesCaller(ref, principalIds(self));
}

/** The same rule, over an authorship record's field names. */
function authorIsSelf(
  record: { principalId?: string; author: string | null },
  self: CurrentPrincipal
): boolean {
  const author = record.author;
  return refMatchesStamp(
    {
      name: typeof author === "string" ? author : "",
      ...(typeof record.principalId === "string" && record.principalId !== ""
        ? { principalId: record.principalId }
        : {}),
    },
    { principalId: self.principalId, displayName: self.displayName }
  );
}

/**
 * Does `record` carry the same stamp as `stamp`? The same principal id when
 * the record has one; id-less, the same whole author label. The email tap's
 * own rule for "the token answering its own question" (`replyIsAsker`,
 * signoff-notification-tap.ts), kept strict on purpose: the loose
 * single-word name match `authorIsSelf` uses is for addressing a person,
 * and here a looser match would only hide an answer.
 */
function recordIsStamp(
  record: { principalId?: string; author: string | null },
  stamp: { principalId?: string; author: string | null }
): boolean {
  if (typeof record.principalId === "string" && record.principalId !== "") {
    return record.principalId === stamp.principalId;
  }
  return typeof record.author === "string" && record.author !== "" && record.author === stamp.author;
}

/**
 * Raw index of the positionally last well-formed reply, or -1. Replies arrive
 * through a pass-through parse — non-objects are skipped, never renumbered.
 */
function lastReplyIndexOf(marker: Annotation): number {
  const replies = marker.replies as unknown;
  if (!Array.isArray(replies)) return -1;
  for (let i = replies.length - 1; i >= 0; i -= 1) {
    const reply: unknown = replies[i];
    if (reply !== null && typeof reply === "object") return i;
  }
  return -1;
}

function lastReplyOf(marker: Annotation): MarkerReply | null {
  const index = lastReplyIndexOf(marker);
  return index < 0 ? null : ((marker.replies as MarkerReply[])[index] ?? null);
}

function parseAt(timestamp: string | undefined): number {
  if (typeof timestamp !== "string") return 0;
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Does the envelope or any reply mention me? `replyIndex` is the raw index of
 * the NEWEST well-formed reply whose mentions name me (#1167 D1) — absent
 * when only the envelope does. The hit rule is unchanged: either counts.
 */
function mentionsSelf(
  marker: Annotation,
  self: CurrentPrincipal
): { hit: boolean; replyIndex?: number } {
  const replies = marker.replies as unknown;
  if (Array.isArray(replies)) {
    for (let i = replies.length - 1; i >= 0; i -= 1) {
      const reply: unknown = replies[i];
      if (reply === null || typeof reply !== "object") continue;
      const mentions = (reply as MarkerReply).mentions as unknown;
      if (!Array.isArray(mentions)) continue;
      if ((mentions as PrincipalRef[]).some((ref) => refIsSelf(ref, self))) {
        return { hit: true, replyIndex: i };
      }
    }
  }
  const envelope = marker.mentions as unknown;
  if (Array.isArray(envelope) && (envelope as PrincipalRef[]).some((ref) => refIsSelf(ref, self))) {
    return { hit: true };
  }
  return { hit: false };
}

/**
 * #1168: would the answer door admit me? The engine's `closeRightAdmitsCaller`
 * — the door's own rule — over a copy narrowed field by field, because the
 * marker arrived through a pass-through parse and the predicate iterates
 * `mentions` and reads fields off each ref.
 */
function answerableBy(marker: Annotation, self: CurrentPrincipal): boolean {
  const narrowed: DecideRightMarker = {
    type: typeof marker.type === "string" ? marker.type : "",
    id: typeof marker.id === "string" ? marker.id : "",
    status: typeof marker.status === "string" ? marker.status : "",
  };
  if (typeof marker.principalId === "string") narrowed.principalId = marker.principalId;
  if (hasAssignee(marker)) narrowed.assignedTo = marker.assignedTo as NonNullable<DecideRightMarker["assignedTo"]>;
  const mentions = marker.mentions as unknown;
  if (Array.isArray(mentions)) {
    narrowed.mentions = (mentions as unknown[]).filter(
      (ref): ref is PrincipalRef => ref !== null && typeof ref === "object"
    );
  }
  return closeRightAdmitsCaller(narrowed, principalIds(self));
}

/**
 * Defensive read of an approval-request payload. parseAnnotation blind-casts
 * `payload`, so nothing inside it has been validated. A garbage payload does
 * NOT disqualify the item — the lane rule is type + assignee — it only leaves
 * `request` absent.
 */
function parseRequestPayload(payload: unknown): InboxItem["request"] {
  if (payload === null || typeof payload !== "object") return undefined;
  const rec = payload as Record<string, unknown>;
  const contentHash = rec["contentHash"];
  if (typeof contentHash !== "string" || contentHash === "") return undefined;
  const request: { contentHash: string; versionId?: string; note?: string } = { contentHash };
  const versionId = rec["versionId"];
  const note = rec["note"];
  if (typeof versionId === "string") request.versionId = versionId;
  if (typeof note === "string") request.note = note;
  return request;
}

/** The at-risk decision an approval record states, read defensively. */
function atRiskOf(source: InboxSource): InboxItem["atRisk"] | null {
  const approver = source.marker;
  const payload = approver.payload as unknown;
  if (payload === null || typeof payload !== "object") return null;
  const raw = (payload as Record<string, unknown>)["decision"];
  if (raw !== "approved" && raw !== "changes_requested") return null;
  const decision: "approved" | "changes_requested" = raw;
  const decidedAt = approver.timestamp;
  if (typeof decidedAt !== "string" || decidedAt === "") return null;
  const versionId = (payload as Record<string, unknown>)["versionId"];
  return {
    decision,
    decidedAt,
    ...(typeof source.stale === "boolean" ? { stale: source.stale } : {}),
    ...(typeof versionId === "string" && versionId !== "" ? { versionId } : {}),
  };
}

/**
 * Newest approval decision record per document. Approval markers are
 * one-per-principal, so "the doc's latest approval" is simply the newest
 * timestamp among them — the author of that one is the person whose sign-off a
 * new suggestion puts at risk.
 */
function latestApprovalByDoc(items: readonly InboxSource[]): Map<string, InboxSource> {
  const latest = new Map<string, { source: InboxSource; at: number }>();
  for (const source of items) {
    const { docPath, marker } = source;
    if (marker.type !== "approval") continue;
    const at = parseAt(marker.timestamp);
    const current = latest.get(docPath);
    if (current === undefined || at > current.at) latest.set(docPath, { source, at });
  }
  const out = new Map<string, InboxSource>();
  for (const [docPath, entry] of latest) out.set(docPath, entry.source);
  return out;
}

/**
 * Does a plain REPLY (not an answer, not a resolve) by me take this item out of
 * my queue? Issue #448.
 *
 * It is the partition below, asked about the state my reply creates: after it
 * lands the newest activity on the marker is mine, which drops every reason
 * gated on last activity — `mentioned`, `replied`, `unanswered`, and the
 * suggestion lane's latest-approval `signoff-requested`. It does NOT drop an
 * ASSIGNMENT: an assigned question/comment/suggestion and an approval-lane
 * sign-off request survive every reply, because ASSIGNMENT WINS.
 *
 * The phone used to clear every row it replied from, so an assigned question
 * read "Done today · Replied" there while the desktop — reading the same
 * sweep through this same partition — still listed it as waiting, and the two
 * disagreed about the count. Asking the partition's own rule keeps the
 * optimistic clear and the next sweep in agreement.
 */
export function replyDischarges(item: InboxItem): boolean {
  if (item.lane === "approval") return false;
  return item.reason !== "asked" && item.reason !== "assigned";
}

/**
 * Derive the inbox from a full sweep. Approval decision records ("approval")
 * are never items, but they ARE input — the suggestion lane reads them — so
 * they must not be filtered out before this call.
 *
 * ASSIGNMENT WINS. Anything addressed to me by name stays in my queue no
 * matter who spoke last: an approval_request assigned to me is "signoff-
 * requested" until a decision is RECORDED (replying to it, however often, does
 * not discharge it), and an assigned comment/question is "assigned"/"asked"
 * even when my own reply is the newest activity on it. Saying something is not
 * the same as doing the thing that was asked of me, and a queue that empties
 * because I typed is a queue that loses work.
 *
 * The "last activity is mine" exclusion — most recent of the last reply, or
 * the marker itself when there are no replies — therefore applies ONLY to the
 * reasons that are not an assignment: `mentioned` and `replied` in the comment
 * lane, and `mentioned` / the latest-approval rule in the suggestion lane.
 * There the ball genuinely is not in my court.
 *
 * "Only a recorded decision clears it" is expressed by ABSENCE, not by a rule:
 * nothing here suppresses an assigned approval_request, so the item survives
 * every reply and leaves the queue only when the marker stops arriving in the
 * `status=open` sweep — and that is now a real, closed loop, not an
 * unspecified one. The backend DOES emit approval_request, and recording a
 * decision closes the requests addressed to that principal server-side
 * (`computeApproval` re-serializes each one `status:"resolved"` in place), so
 * a discharged request simply stops appearing in the `?status=open` sweep and
 * this partition never sees it again. That is the whole mechanism: keep NOT
 * inventing a client-side "this request has been answered" heuristic — the
 * server's status is the only signal, and a second opinion here could only
 * disagree with it.
 *
 * `self === null` yields an empty inbox rather than a guess.
 */
/** #1167 D6: options every needs-you site passes the same way. */
export interface PartitionOptions {
  /**
   * The workspace is one only the viewer can reach (`isSoloWorkspace`): an
   * unaddressed question or suggestion by someone else becomes `for-you`.
   */
  solo?: boolean;
  /**
   * #1168: the viewer's standing admits answering ANY question — edit or
   * above (`callerCanEdit`). The answer door refuses only a sub-edit caller
   * the addressee rule does not name, so with this set no row says "Reply"
   * where the door would take an answer. Unknown standing: leave it unset,
   * and the party rule alone decides (Reply is always safe).
   */
  canEdit?: boolean;
}

export function partitionInbox(
  items: readonly InboxSource[],
  self: CurrentPrincipal | null,
  opts: PartitionOptions = {}
): InboxItem[] {
  if (self === null) return [];

  const latestApproval = latestApprovalByDoc(items);
  const out: InboxItem[] = [];

  for (const { docPath, marker } of items) {
    if (marker === null || typeof marker !== "object") continue;
    // Decision records are the audit trail, never a task.
    if (marker.type === "approval") continue;

    const lastReply = lastReplyOf(marker);
    // The most recent activity: the last reply, or the marker itself when
    // there are none. Checked per-branch, never globally — see the header.
    const lastActivityIsMine = authorIsSelf(lastReply ?? marker, self);

    const assignedToMe = refAssignsSelf(marker.assignedTo, self);
    let lane: InboxLane;
    let reason: InboxReason;
    let request: InboxItem["request"];
    let dueDate: string | null = null;
    let atRisk: InboxItem["atRisk"] | null = null;
    let subjectReplyIndex: number | undefined;
    let answerable: boolean | undefined;

    if (isApprovalRequest(marker)) {
      // No last-activity gate at all: my sign-off was asked for, and talking
      // about it is not giving it.
      if (!assignedToMe) continue;
      lane = "approval";
      reason = "signoff-requested";
      request = parseRequestPayload(marker.payload);
      dueDate = requestDueDate(marker);
    } else if (marker.type === "question") {
      // #250 D6: questions get their own lane, so they can be filtered to on a
      // phone. The reason chain is the comment lane's, unchanged, plus one
      // extra arm at the end — see `unanswered`.
      lane = "question";
      const mention = assignedToMe || lastActivityIsMine ? null : mentionsSelf(marker, self);
      // "asked" is the more specific instruction for an assigned question and
      // overrides the generic reason order. It runs BEFORE the last-activity
      // gate — assignment wins.
      if (assignedToMe) reason = "asked";
      else if (lastActivityIsMine) continue;
      else if (mention?.hit === true) {
        reason = "mentioned";
        subjectReplyIndex = mention.replyIndex;
      } else if (authorIsSelf(marker, self) && lastReply !== null) {
        reason = "replied";
        subjectReplyIndex = lastReplyIndexOf(marker);
      }
      // Addressed to nobody in particular, which on this surface means me. The
      // `!authorIsSelf` term is implied by the last-activity gate above for a
      // reply-less marker, and restated anyway so the rule reads whole: a
      // question I asked is never a question I owe an answer to. `status` is
      // belt-and-braces — the sweep is `?status=open` — but an explicitly
      // resolved question must never be dressed up as unanswered.
      else if (
        !hasAssignee(marker) &&
        !authorIsSelf(marker, self) &&
        marker.status !== "resolved"
      )
        reason = opts.solo === true ? "for-you" : "unanswered";
      else continue;
      if (opts.canEdit !== true) answerable = answerableBy(marker, self);
    } else if (COMMENT_LANE_TYPES.has(marker.type)) {
      lane = "comment";
      // Assigned runs BEFORE the last-activity gate — assignment wins.
      if (assignedToMe) reason = "assigned";
      else if (lastActivityIsMine) continue;
      else {
        const mention = mentionsSelf(marker, self);
        if (mention.hit) {
          reason = "mentioned";
          subjectReplyIndex = mention.replyIndex;
        }
        // My marker, and the newest word on it is someone else's. The gate
        // above implies `lastReply !== null` here (my own reply-less marker is
        // `lastActivityIsMine`), but it is restated so the reason reads whole
        // rather than depending on an inference two branches up.
        else if (authorIsSelf(marker, self) && lastReply !== null) {
          reason = "replied";
          subjectReplyIndex = lastReplyIndexOf(marker);
        } else continue;
      }
    } else if (marker.type === "suggestion") {
      lane = "suggestion";
      const approver = latestApproval.get(docPath);
      const mention = assignedToMe || lastActivityIsMine ? null : mentionsSelf(marker, self);
      if (assignedToMe) reason = "assigned";
      else if (lastActivityIsMine) continue;
      else if (mention?.hit === true) {
        reason = "mentioned";
        subjectReplyIndex = mention.replyIndex;
      }
      // My sign-off is on this document and someone wants to change it.
      else if (approver !== undefined && authorIsSelf(approver.marker, self)) {
        reason = "signoff-requested";
        atRisk = atRiskOf(approver);
      }
      // #1167 D6: on a solo workspace an unaddressed suggestion by someone
      // else (an agent's, typically) is waiting on the only person there.
      else if (opts.solo === true && !hasAssignee(marker) && !authorIsSelf(marker, self)) {
        reason = "for-you";
      } else continue;
    } else {
      continue;
    }

    const item: InboxItem = {
      id: `${docPath}::${marker.id}`,
      lane,
      docPath,
      marker,
      reason,
      at: Math.max(parseAt(marker.timestamp), parseAt(lastReply?.timestamp)),
    };
    if (request !== undefined) item.request = request;
    if (dueDate !== null) item.dueDate = dueDate;
    if (atRisk !== null) item.atRisk = atRisk;
    if (subjectReplyIndex !== undefined) item.subjectReplyIndex = subjectReplyIndex;
    if (lane === "question" && answerable !== undefined) item.answerable = answerable;
    out.push(item);
  }

  // Newest first; id breaks ties so the order is deterministic across sweeps.
  out.sort((a, b) => (b.at - a.at !== 0 ? b.at - a.at : a.id.localeCompare(b.id)));
  return out;
}

// ---------------------------------------------------------------------------
// "Waiting on others" (issue #469, spec owner-review-loop-design §4)
// ---------------------------------------------------------------------------

/**
 * One row of the owner's "Waiting on others" list: something THIS PERSON
 * started that is still open and waiting on somebody else.
 *
 * Its own type rather than a new `InboxReason`: every reason in that union is
 * "addressed to me", and `waitingItems`, the badge, `itemAct` and the phone's
 * queue all switch over it on that promise. A row that is the opposite
 * question must not be able to leak into any of them.
 */
export interface WaitingOnOthersItem {
  id: string;
  lane: Exclude<InboxLane, "comment">;
  docPath: string;
  marker: Annotation;
  /** Who it is waiting on — the addressee's name, or null for "anyone". */
  waitingOn: string | null;
  /** Newest activity, as in `InboxItem.at`. */
  at: number;
  /** A sign-off ask's due day, when it carries a real one. */
  dueDate?: string;
}

/**
 * Derive "Waiting on others" from the SAME sweep `partitionInbox` reads — so
 * the two Home sections can never disagree about a marker's state:
 *
 *   - an open `approval_request` I created (lane: approval), with its due day;
 *   - an open question I asked — open IS unanswered: `answer_question` closes
 *     it, and a plain reply leaves it open (lane: question);
 *   - an open suggestion I authored — accepting or rejecting closes it, so
 *     open IS undecided (lane: suggestion).
 *
 * Authorship is `authorIsSelf`, the partition's own rule. An item assigned to
 * ME is left out: that one is waiting on me, and "Waiting on you" has it.
 *
 * Ordered like every other list here (newest activity first, id tiebreak),
 * then dated rows first by due day (spec §3). `self === null` → empty.
 */
export function partitionWaitingOnOthers(
  items: readonly InboxSource[],
  self: CurrentPrincipal | null
): WaitingOnOthersItem[] {
  if (self === null) return [];
  const out: WaitingOnOthersItem[] = [];
  for (const { docPath, marker } of items) {
    if (marker === null || typeof marker !== "object") continue;
    // Belt-and-braces: the sweep is `?status=open`, but a closed marker is
    // never waiting on anyone.
    if (marker.status !== "open") continue;
    if (!authorIsSelf(marker, self)) continue;
    if (refAssignsSelf(marker.assignedTo, self)) continue;
    let lane: WaitingOnOthersItem["lane"];
    if (isApprovalRequest(marker)) lane = "approval";
    else if (marker.type === "question") lane = "question";
    else if (marker.type === "suggestion") lane = "suggestion";
    else continue;
    const assignee = marker.assignedTo as unknown;
    const assigneeName =
      assignee !== null && typeof assignee === "object"
        ? (assignee as Record<string, unknown>)["name"]
        : undefined;
    const lastReply = lastReplyOf(marker);
    const row: WaitingOnOthersItem = {
      id: `${docPath}::${marker.id}`,
      lane,
      docPath,
      marker,
      waitingOn:
        typeof assigneeName === "string" && assigneeName.trim() !== "" ? assigneeName.trim() : null,
      at: Math.max(parseAt(marker.timestamp), parseAt(lastReply?.timestamp)),
    };
    const dueDate = lane === "approval" ? requestDueDate(marker) : null;
    if (dueDate !== null) row.dueDate = dueDate;
    out.push(row);
  }
  out.sort((a, b) => (b.at - a.at !== 0 ? b.at - a.at : a.id.localeCompare(b.id)));
  return sortByDueDate(out, (row) => row.dueDate ?? null);
}

// ---------------------------------------------------------------------------
// Updates (issue #1167 D2–D5)
//
// News addressed to nobody in particular that still concerns this person: an
// answer to my question, my approval gone out of date, a comment whose
// paragraph changed, and (on the surfaces that list it) a reply to me. Its own
// type rather than more `InboxReason`s, on the `WaitingOnOthersItem`
// precedent: every count switches over the reason, and an update must not be
// able to leak into the "Waiting on you" badge.
// ---------------------------------------------------------------------------

/** D3: how long an answer to my question stays an update. */
export const ANSWERED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type UpdateKind = "replied" | "answered" | "approval-outdated" | "comment-context-changed";

/** A row about one marker — every Updates row is one. */
export interface MarkerUpdateItem {
  /** `${docPath}::${marker.id}::${kind}`. */
  id: string;
  kind: UpdateKind;
  docPath: string;
  marker: Annotation;
  at: number;
  /** The reply this row is about, as `InboxItem.subjectReplyIndex`. */
  subjectReplyIndex?: number;
  /** approval-outdated only: the decision that went out of date. */
  decision?: "approved" | "changes_requested";
  /**
   * answered only (#1166): the agent that asked this question for me, when
   * the question's own stamp is not mine — the host said `askedForCaller`.
   * The row then reads "answered the question <askedBy> asked for you".
   */
  askedBy?: string;
}

export type UpdateItem = MarkerUpdateItem;

function updateRow(
  kind: MarkerUpdateItem["kind"],
  docPath: string,
  marker: Annotation,
  at: number,
  subjectReplyIndex?: number
): MarkerUpdateItem {
  const row: MarkerUpdateItem = { id: `${docPath}::${marker.id}::${kind}`, kind, docPath, marker, at };
  if (subjectReplyIndex !== undefined && subjectReplyIndex >= 0) row.subjectReplyIndex = subjectReplyIndex;
  return row;
}

/**
 * Derive the Updates list.
 *
 *   (a) replied — only with `includeReplied`: each `replied` inbox item.
 *   (b) answered — a resolved question I asked whose last reply is someone
 *       else's and lies inside the window (default `ANSWERED_WINDOW_MS`). A
 *       question the host tags `askedForCaller` — my own token, agent or
 *       connector asked it for me (#1166) — counts as mine, and the agent
 *       answering its own question is no answer.
 *   (d) approval-outdated — my approval record the host reports `stale`, with
 *       a real decision; the newest per document.
 *   (f) comment-context-changed (#741 D13) — an open comment or question I
 *       wrote whose paragraph the host reports `contextChanged`. The marker
 *       records no edit time, so the row sorts at the thread's newest activity.
 *
 * `input.inbox` is the FULL partition (the store's `items`), not
 * `waitingItems`: (a) reads its `replied` items. Newest first, id tiebreak.
 * `self === null` → empty.
 *
 * `opts.ws`, `opts.ownsWorkspace` and `opts.listedReasons` are read by no rule
 * any more (they fed the cut guest, share and access-request rows); they stay
 * optional until the shell stops passing them.
 */
export function partitionUpdates(
  input: {
    inbox: readonly InboxItem[];
    open: readonly InboxSource[];
    answered: readonly InboxSource[];
  },
  self: CurrentPrincipal | null,
  opts: {
    now: number;
    /** Unused (see above). */
    ws?: string;
    /** Unused (see above). */
    ownsWorkspace?: boolean;
    includeReplied: boolean;
    /** Unused (see above). */
    listedReasons?: ReadonlySet<InboxReason> | "all";
    answeredWindowMs?: number;
  }
): UpdateItem[] {
  if (self === null) return [];
  const out: UpdateItem[] = [];

  // (a)
  if (opts.includeReplied) {
    for (const item of input.inbox) {
      if (item.reason !== "replied") continue;
      out.push(updateRow("replied", item.docPath, item.marker, item.at, item.subjectReplyIndex));
    }
  }

  // (b)
  const windowMs = opts.answeredWindowMs ?? ANSWERED_WINDOW_MS;
  for (const { docPath, marker, askedForCaller } of input.answered) {
    if (marker === null || typeof marker !== "object") continue;
    if (marker.type !== "question" || marker.status !== "resolved") continue;
    // #1166: a question my own token, agent or connector asked is mine too —
    // the cloud host says so (`askedForCaller`), because the client cannot
    // tell which stamps are its agents' without widening `aliases`.
    const mine = authorIsSelf(marker, self);
    if (!mine && askedForCaller !== true) continue;
    const index = lastReplyIndexOf(marker);
    if (index < 0) continue;
    const reply = (marker.replies as MarkerReply[])[index];
    if (reply === undefined || authorIsSelf(reply, self)) continue;
    // The stamp that asked is the asker too: the agent answering its own
    // question is no answer to the person behind it (the email tap's rule).
    if (!mine && recordIsStamp(reply, marker)) continue;
    // Hosts write replies without a timestamp today (local and cloud
    // `answer_question` alike), and a marker records no resolve time. The
    // question's own time is then the honest lower bound for the answer.
    const at = parseAt(reply.timestamp) || parseAt(marker.timestamp);
    if (at === 0 || at < opts.now - windowMs) continue;
    const row = updateRow("answered", docPath, marker, at, index);
    if (!mine) row.askedBy = typeof marker.author === "string" && marker.author !== "" ? marker.author : "an agent";
    out.push(row);
  }

  // (d)
  const newest = new Map<string, MarkerUpdateItem>();
  for (const { docPath, marker, stale } of input.open) {
    if (marker === null || typeof marker !== "object") continue;
    if (marker.type !== "approval" || stale !== true) continue;
    if (!authorIsSelf(marker, self)) continue;
    const payload = marker.payload as unknown;
    if (payload === null || typeof payload !== "object") continue;
    const decision = (payload as Record<string, unknown>)["decision"];
    if (decision !== "approved" && decision !== "changes_requested") continue;
    const row = updateRow("approval-outdated", docPath, marker, parseAt(marker.timestamp));
    row.decision = decision;
    const current = newest.get(docPath);
    if (current === undefined || row.at > current.at) newest.set(docPath, row);
  }
  out.push(...newest.values());

  // (f)
  for (const { docPath, marker } of input.open) {
    if (marker === null || typeof marker !== "object") continue;
    if (marker.type !== "comment" && marker.type !== "question") continue;
    if (marker.status !== "open" || marker.contextChanged !== true || marker.orphaned === true) continue;
    if (!authorIsSelf(marker, self)) continue;
    const at = Math.max(parseAt(marker.timestamp), parseAt(lastReplyOf(marker)?.timestamp));
    out.push(updateRow("comment-context-changed", docPath, marker, at));
  }

  out.sort((a, b) => (b.at - a.at !== 0 ? b.at - a.at : a.id.localeCompare(b.id)));
  return out;
}
