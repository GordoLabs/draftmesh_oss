// ---------------------------------------------------------------------------
// Naming the act a marker-only version records (issue #432).
//
// Every marker operation — a comment, a question, an answer, a sign-off
// request, a decision, a suggestion accept/reject — is one ordinary document
// write, and its tree diff says only "Edited <path>". History and MCP
// `read_history` therefore logged each one as a prose edit, indistinguishable
// from a real content change.
//
// Version CAPTURE is deliberately unchanged (the merge and version paths are
// high-risk, and the issue's "at minimum" remedy is the label). What changes
// is the LABEL, derived at read time from what the version already records:
//
//   1. the daemon-stamped commit message, where the write path stamps one
//      (sign-off decisions, suggestion accept/reject, restores) — an
//      authoritative round-trip, never a heuristic over user text;
//   2. otherwise, the document's bytes on either side of the version: when the
//      markers-stripped prose is identical (the SAME strip rule the sign-off
//      `contentHash` uses — `stripMarkers`), the version changed only markers,
//      and the marker delta says which act it was.
//
// Pure and synchronous: the caller reads the two blobs. A version this cannot
// name returns null and keeps its diff-derived label, so nothing here can make
// a label worse than it was.
// ---------------------------------------------------------------------------

import { parseMarkers } from "@draftmesh/contracts";
import type {
  Annotation,
  ApprovalPayload,
  MarkerReply,
  MarkerType,
  PrincipalKind,
  SuggestionOp,
  SuggestionPayload,
} from "@draftmesh/contracts";
import { stripMarkers } from "../docs/strip-markers.js";
import { addedReplyIndexes } from "../docs/reply-diff.js";
import { parseApprovalCommitMessage } from "../docs/approval-commit-message.js";
import { parseSuggestionDecisionCommitMessage } from "../docs/decision-commit-messages.js";
import type { SuggestionDecisionAction } from "../docs/decision-commit-messages.js";

/** What a marker of each type is called in a history sentence. */
const NOUN: Record<MarkerType, string> = {
  comment: "comment",
  question: "question",
  answer: "answer",
  suggestion: "suggestion",
  approval: "sign-off",
  approval_request: "sign-off request",
};

/**
 * The label an approval write's commit message names, or null. Needs no
 * content — the decision is in the message itself.
 */
export function approvalLabel(path: string, message: string | null): string | null {
  const approval = parseApprovalCommitMessage(message);
  if (approval === null) return null;
  return approval.decision === "approved" ? `Signed off on ${path}` : `Requested changes on ${path}`;
}

/** "from Maya" / "from research-agent (agent)" / "" when the author is unknown. */
function fromWhom(marker: Annotation | undefined): string {
  const name = marker?.author;
  if (name === undefined || name === null || name.trim() === "") return "";
  return ` from ${name}${marker?.principalKind === "agent" ? " (agent)" : ""}`;
}

/**
 * Label a device-reported decision after History has corroborated it against
 * the document bytes. The structured decision came from a validated ingest
 * claim, never from the client-controlled commit-message line.
 */
export function corroboratedSuggestionDecisionLabel(
  path: string,
  decision: { action: SuggestionDecisionAction; markerId: string },
  before: string
): string {
  const marker = parseMarkers(before).annotations.find((a) => a.id === decision.markerId);
  const verb = decision.action === "accept" ? "Accepted" : "Rejected";
  return `${verb} a suggestion${fromWhom(marker)} on ${path}`;
}

/**
 * The label a suggestion accept/reject's commit message names, or null.
 * `before` (the document at the version's parent) supplies the suggestion's
 * AUTHOR, so an accepted agent suggestion reads as one rather than as the
 * decider's own edit. Absent `before`, the act is still named, without whom.
 */
export function suggestionDecisionLabel(
  path: string,
  message: string | null,
  before: string | null
): string | null {
  const decided = parseSuggestionDecisionCommitMessage(message);
  if (decided === null) return null;
  const marker =
    before === null ? undefined : parseMarkers(before).annotations.find((a) => a.id === decided.markerId);
  const verb = decided.action === "accept" ? "Accepted" : "Rejected";
  return `${verb} a suggestion${fromWhom(marker)} on ${path}`;
}

/** Each wording field a decided suggestion reports is capped at this many characters. */
export const SUGGESTION_DECISION_WORDING_MAX = 1_000;

/**
 * The structured record of a suggestion accept/reject (#1171), carried on a
 * history item beside its sentence label. `reason` is the decider's reject
 * reason, read from the daemon-stamped commit message. `suggestion` is the
 * decided marker as the PARENT version held it — the wording a reject removes
 * from the file — and is absent when that parent, or a well-formed suggestion
 * marker in it, is not available.
 */
export interface VersionHistorySuggestionDecision {
  action: SuggestionDecisionAction;
  markerId: string;
  reason?: string;
  suggestion?: {
    op: SuggestionOp;
    /** The quoted prose the suggestion targets; ≤ 1000 characters. */
    quote: string;
    /** The proposed text (replace/insert only); ≤ 1000 characters. */
    replacement?: string;
    /** The suggester's own note (`payload.text`); ≤ 1000 characters. */
    note?: string;
    author?: string;
    principalId?: string;
    principalKind?: PrincipalKind;
    /** Present (true) when any of quote/replacement/note was shortened. */
    truncated?: true;
  };
}

const SUGGESTION_OPS: ReadonlySet<string> = new Set<SuggestionOp>(["replace", "insert", "delete"]);

/** Cap `text`, never splitting a surrogate pair at the cut. */
function capWording(text: string): { text: string; cut: boolean } {
  if (text.length <= SUGGESTION_DECISION_WORDING_MAX) return { text, cut: false };
  let end = SUGGESTION_DECISION_WORDING_MAX;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), cut: true };
}

function decidedSuggestionWording(
  markerId: string,
  before: string | null
): VersionHistorySuggestionDecision["suggestion"] | undefined {
  if (before === null) return undefined;
  const marker = parseMarkers(before).annotations.find((a) => a.id === markerId);
  if (marker === undefined || marker.type !== "suggestion") return undefined;
  const rawPayload: unknown = marker.payload;
  if (rawPayload === null || typeof rawPayload !== "object") return undefined;
  const payload = rawPayload as Partial<SuggestionPayload>;
  const op = payload.op;
  if (typeof op !== "string" || !SUGGESTION_OPS.has(op)) return undefined;
  let truncated = false;
  const quote = capWording(typeof marker.anchor === "string" ? marker.anchor : "");
  truncated ||= quote.cut;
  const out: NonNullable<VersionHistorySuggestionDecision["suggestion"]> = { op: op as SuggestionOp, quote: quote.text };
  if (op !== "delete" && typeof payload.replacement === "string") {
    const replacement = capWording(payload.replacement);
    truncated ||= replacement.cut;
    out.replacement = replacement.text;
  }
  if (typeof payload.text === "string" && payload.text.trim() !== "") {
    const note = capWording(payload.text);
    truncated ||= note.cut;
    out.note = note.text;
  }
  if (typeof marker.author === "string" && marker.author.trim() !== "") out.author = marker.author;
  if (typeof marker.principalId === "string" && marker.principalId !== "") out.principalId = marker.principalId;
  if (marker.principalKind !== undefined) out.principalKind = marker.principalKind;
  if (truncated) out.truncated = true;
  return out;
}

/**
 * The structured decision a suggestion accept/reject's commit message names,
 * or null when the message is not one. `before` (the parent version) supplies
 * the decided suggestion's wording and author, exactly as for the label.
 */
export function describeSuggestionDecision(
  message: string | null,
  before: string | null
): VersionHistorySuggestionDecision | null {
  const decided = parseSuggestionDecisionCommitMessage(message);
  if (decided === null) return null;
  const suggestion = decidedSuggestionWording(decided.markerId, before);
  return {
    action: decided.action,
    markerId: decided.markerId,
    ...(decided.reason !== undefined ? { reason: decided.reason } : {}),
    ...(suggestion !== undefined ? { suggestion } : {}),
  };
}

/**
 * The structured decision for a device-reported decision History has
 * corroborated against the bytes. It carries the wording, never a reason: a
 * push claim records the act, not the decider's free text (plan §3 D7).
 */
export function corroboratedSuggestionDecision(
  decision: { action: SuggestionDecisionAction; markerId: string },
  before: string | null
): VersionHistorySuggestionDecision {
  const suggestion = decidedSuggestionWording(decision.markerId, before);
  return {
    action: decision.action,
    markerId: decision.markerId,
    ...(suggestion !== undefined ? { suggestion } : {}),
  };
}

/**
 * The stamp of the object a marker-only act ADDED (issue #765, spec §4.2): an
 * added marker's own envelope stamp, or — for a reply-shaped act — the stamp
 * of the newest added reply. Never the parent's stamp on a reply: the parent
 * belongs to whoever opened the thread, not to whoever just answered it.
 *
 * A claim read from the file, not a server receipt. `author` is null when the
 * stamp names no one (null or whitespace-only in the file).
 */
export interface MarkerActStamp {
  author: string | null;
  principalId?: string;
  principalKind?: PrincipalKind;
}

/** A named marker act — `describeMarkerAct`'s answer. */
export interface MarkerAct {
  label: string;
  /**
   * Present only for an act that ADDED a marker or a reply: an added comment,
   * suggestion, question, answer or sign-off request; a reply; an answer; a
   * reply-plus-resolve; and an edited reply (#1188), which carries that
   * reply's own stamp. Absent for every other act — a decision, a sign-off,
   * a resolve without a reply, a reopen, a withdrawn reply, an update, a
   * removal, a restore.
   */
  stamp?: MarkerActStamp;
}

interface Act {
  /** Lower wins when one version records several acts. */
  rank: number;
  label: string;
  /** Rides WITH the act so the winner's stamp is the one reported — see MarkerAct. */
  stamp?: MarkerActStamp;
}

function stampOf(source: Annotation | MarkerReply): MarkerActStamp {
  const author = typeof source.author === "string" && source.author.trim() !== "" ? source.author : null;
  return {
    author,
    ...(source.principalId !== undefined && source.principalId !== "" ? { principalId: source.principalId } : {}),
    ...(source.principalKind !== undefined ? { principalKind: source.principalKind } : {}),
  };
}

function firstById(annotations: readonly Annotation[]): Map<string, Annotation> {
  const byId = new Map<string, Annotation>();
  for (const a of annotations) if (!byId.has(a.id)) byId.set(a.id, a);
  return byId;
}

/** The marker's persisted substance — everything but its position. */
function substance(a: Annotation): string {
  return JSON.stringify({
    type: a.type,
    author: a.author,
    principalId: a.principalId,
    status: a.status,
    replies: a.replies,
    mentions: a.mentions,
    assignedTo: a.assignedTo,
    anchor: a.anchor,
    payload: a.payload,
  });
}

function addedAct(a: Annotation, path: string): Act {
  // A sign-off is a decision, not an added contribution: it carries no stamp.
  // Every other added marker's stamp is its own envelope's.
  const stamp = stampOf(a);
  switch (a.type) {
    case "approval":
      return (a.payload as ApprovalPayload).decision === "changes_requested"
        ? { rank: 0, label: `Requested changes on ${path}` }
        : { rank: 0, label: `Signed off on ${path}` };
    case "answer":
      return { rank: 1, label: `Answered a question on ${path}`, stamp };
    case "approval_request":
      return { rank: 2, label: `Requested sign-off on ${path}`, stamp };
    case "question":
      return { rank: 3, label: `Asked a question on ${path}`, stamp };
    case "suggestion":
      return { rank: 4, label: `Suggested an edit to ${path}`, stamp };
    case "comment":
      return { rank: 5, label: `Commented on ${path}`, stamp };
  }
}

function changedAct(prev: Annotation, next: Annotation, path: string): Act | null {
  if (substance(prev) === substance(next)) return null;
  const noun = NOUN[next.type];
  // Which replies this version ADDED (#1188). Not a length comparison: a
  // plain reply on a resolved question is inserted BEFORE the answer, and a
  // withdraw shrinks the array, so neither the count nor the last element
  // says what is new. A reply-shaped act's added object is the newest ADDED
  // reply — never `next`, which is the thread's parent and carries the
  // original poster's stamp (spec §4.2, fixtures P1/P2), and never the
  // answer an insertion moved past.
  const added = addedReplyIndexes(prev.replies, next.replies);
  const replied = added.length > 0;
  const newestIdx = added[added.length - 1];
  const newest = newestIdx !== undefined ? next.replies[newestIdx] : undefined;
  const replyStamp = newest !== undefined ? { stamp: stampOf(newest) } : {};
  if (prev.status === "open" && next.status === "resolved") {
    // answer_question (MCP, web and phone alike) is a reply AND a resolve on a
    // question in one write.
    if (next.type === "question" && replied) {
      return { rank: 1, label: `Answered a question on ${path}`, ...replyStamp };
    }
    // A resolve WITH a reply (reply-plus-resolve) carries the reply's stamp; a
    // bare resolve carries none.
    return { rank: 6, label: `Resolved a ${noun} on ${path}`, ...replyStamp };
  }
  if (replied) return { rank: 7, label: `Replied to a ${noun} on ${path}`, ...replyStamp };
  // An author withdrew one of their replies (#1188). Ranked above a reopen:
  // withdrawing a resolved question's answer reopens it in the same write,
  // and the withdraw is the act. It removed an object, so it carries no stamp.
  if (next.replies.length < prev.replies.length) {
    return { rank: 7.5, label: `Withdrew a reply on a ${noun} on ${path}` };
  }
  if (prev.status === "resolved" && next.status === "open") return { rank: 8, label: `Reopened a ${noun} on ${path}` };
  // An author edited one of their replies (#1188): the same replies, by id, in
  // the same order, one of them with new words or mentions. Only an id-bearing
  // reply counts — a legacy reply reworded by a whole save keeps the label it
  // always had ("Updated"). It carries the edited reply's own stamp.
  const edited = editedReply(prev, next);
  if (edited !== undefined) {
    return { rank: 8.5, label: `Edited a reply on a ${noun} on ${path}`, stamp: stampOf(edited) };
  }
  return { rank: 10, label: `Updated a ${noun} on ${path}` };
}

/** The reply an in-place edit changed, when that is the whole reply delta. */
function editedReply(prev: Annotation, next: Annotation): MarkerReply | undefined {
  if (prev.replies.length !== next.replies.length) return undefined;
  let edited: MarkerReply | undefined;
  for (let i = 0; i < next.replies.length; i += 1) {
    const before = prev.replies[i];
    const after = next.replies[i];
    if (before === undefined || after === undefined) return undefined;
    if (before.id !== after.id) return undefined;
    if (before.text === after.text && JSON.stringify(before.mentions ?? []) === JSON.stringify(after.mentions ?? [])) {
      continue;
    }
    if (after.id === undefined || after.id === "" || edited !== undefined) return undefined;
    edited = after;
  }
  return edited;
}

/**
 * Name a version that changed ONLY markers, or null when it changed prose (or
 * nothing this can see). `before` / `after` are the document's full bytes at
 * the version's parent and at the version.
 */
export function markerOnlyChangeLabel(path: string, before: string, after: string): string | null {
  return markerOnlyAct(path, before, after)?.label ?? null;
}

/**
 * `markerOnlyChangeLabel`'s whole answer: the winning act's label AND the
 * stamp of the object it added, from the SAME winner (issue #765).
 */
function markerOnlyAct(path: string, before: string, after: string): MarkerAct | null {
  if (before === after) return null;
  // The one strip rule — the same one `contentHash` (the sign-off pin) hashes.
  // A version whose stripped prose moved is a prose edit, whatever else it did.
  if (stripMarkers(before) !== stripMarkers(after)) return null;

  const prev = firstById(parseMarkers(before).annotations);
  const next = firstById(parseMarkers(after).annotations);

  let best: Act | null = null;
  const consider = (act: Act | null): void => {
    if (act !== null && (best === null || act.rank < best.rank)) best = act;
  };
  for (const [id, a] of next) {
    const was = prev.get(id);
    consider(was === undefined ? addedAct(a, path) : changedAct(was, a, path));
  }
  for (const [id, a] of prev) {
    if (!next.has(id)) consider({ rank: 9, label: `Removed a ${NOUN[a.type]} from ${path}` });
  }
  const winner = best as Act | null;
  if (winner === null) return null;
  return { label: winner.label, ...(winner.stamp !== undefined ? { stamp: winner.stamp } : {}) };
}

/**
 * The whole rule, message first: a daemon-stamped decision message names the
 * act outright; otherwise the content delta does. Null keeps the diff label.
 */
export function describeMarkerChange(input: {
  path: string;
  message: string | null;
  before: string | null;
  after: string | null;
}): string | null {
  return describeMarkerAct(input)?.label ?? null;
}

/**
 * `describeMarkerChange` with the act's stamp (issue #765, spec §4.2/§4.3):
 * the same rule and the same winning act, plus — only for an act that added a
 * marker or reply — the stamp of that added object. A decision or sign-off
 * named by its commit message never carries a stamp.
 */
export function describeMarkerAct(input: {
  path: string;
  message: string | null;
  before: string | null;
  after: string | null;
}): MarkerAct | null {
  const approval = approvalLabel(input.path, input.message);
  if (approval !== null) return { label: approval };
  const decided = suggestionDecisionLabel(input.path, input.message, input.before);
  if (decided !== null) return { label: decided };
  if (input.before === null || input.after === null) return null;
  return markerOnlyAct(input.path, input.before, input.after);
}
