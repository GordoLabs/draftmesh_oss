// Presentation derivations for one inbox card. Pure, so the card component
// stays props-in/JSX-out and every fallback is testable without a DOM.
//
// Everything here reads Annotation fields that arrived through
// parseAnnotation, which blind-casts `payload` and passes `replies` through —
// so nothing inside either has been validated. Each read narrows field by
// field, exactly as inbox-partition's parseRequestPayload does, and a value
// that fails to narrow yields null rather than a placeholder string.

import type { Annotation, MarkerReply } from "@draftmesh/contracts";
import { markerProvenance, type ProvenanceSubjectKind } from "../ui/provenance";
import type { InboxItem, InboxLane, InboxReason, UpdateItem } from "./inbox-partition";
import { formatShortDate } from "../ui/relative-time";
import { clampSnippet, snippetPlainText } from "./snippet-text";

/** Who the card is about — never necessarily the marker's own author. */
export interface InboxActor {
  /** #1191 D10: a guest link's agent; the guest badge reads "AI · Guest · unverified". */
  guestAgent?: true;
  /**
   * Null when the record carries no author hint. Kept null (never a
   * placeholder) because approval-review-screen.tsx branches on it (#763).
   */
  name: string | null;
  /**
   * What a list row prints for the actor: the name, or "Unattributed" when the
   * name is missing (#765, fixture U) — never "Someone". From markerProvenance,
   * so it cannot drift from the cards and sheets.
   */
  label: string;
  /** markerProvenance's kind. "none" renders muted, with no avatar and no badge. */
  subjectKind: ProvenanceSubjectKind;
  initials: string;
  /** True only for a named agent stamp — an unattributed or guest stamp is never "AI". */
  isAgent: boolean;
}

/** Positionally last well-formed reply, mirroring inbox-partition's rule. */
function lastReplyOf(marker: Annotation): MarkerReply | null {
  const replies = marker.replies;
  if (!Array.isArray(replies)) return null;
  for (let i = replies.length - 1; i >= 0; i -= 1) {
    const reply = replies[i];
    if (reply !== null && typeof reply === "object") return reply;
  }
  return null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Up to two leading letters, from the first and last word of the name.
 *
 * Exported for the thread sheet's message avatars: cards and messages must
 * abbreviate the same person identically, and two copies of this rule would
 * drift the first time a name has a middle word.
 */
export function initialsOf(name: string): string {
  const words = name.split(/\s+/).filter((w) => w !== "");
  const first = words[0]?.[0] ?? "";
  const last = words.length > 1 ? (words[words.length - 1]?.[0] ?? "") : "";
  const initials = `${first}${last}`.toUpperCase();
  // A name of pure punctuation or emoji leaves nothing to abbreviate.
  return initials === "" ? "?" : initials;
}

/** The authorship fields of whichever record a row is about. */
export interface SubjectRecord {
  author: string | null;
  principalId?: string;
  principalKind?: string;
  text?: string;
}

/**
 * The record a row is ABOUT (#1167 D1) — the ONE place `itemActor`,
 * `itemSnippet`, `isGuestItem` and the Updates rows decide it, so a name, its
 * guest flag and its text can never come from different records.
 *
 * The reply at `subjectReplyIndex` when that is a well-formed object. With no
 * index, a `replied` item (a legacy one, built before the partition recorded
 * the index) falls back to the last reply. Otherwise the marker itself.
 */
export function subjectRecord(item: {
  marker: Annotation;
  subjectReplyIndex?: number;
  reason?: InboxReason;
}): SubjectRecord {
  const replies = item.marker.replies as unknown;
  if (typeof item.subjectReplyIndex === "number" && Array.isArray(replies)) {
    const reply: unknown = replies[item.subjectReplyIndex];
    if (reply !== null && typeof reply === "object") return reply as MarkerReply;
  }
  if (item.subjectReplyIndex === undefined && item.reason === "replied") {
    const last = lastReplyOf(item.marker);
    if (last !== null) return last;
  }
  return item.marker;
}

function actorOf(source: SubjectRecord): InboxActor {
  const name = nonEmptyString(source.author);
  const provenance = markerProvenance({
    author: name,
    principalId: typeof source.principalId === "string" ? source.principalId : null,
    principalKind: typeof source.principalKind === "string" ? source.principalKind : null,
  });
  return {
    name,
    label: provenance.subject,
    subjectKind: provenance.subjectKind,
    initials: name === null ? "?" : initialsOf(name),
    isAgent: provenance.subjectKind === "agent",
    ...(provenance.guestAgent === true ? { guestAgent: true as const } : {}),
  };
}

/**
 * The person or agent the card names: the author of `subjectRecord` (#1167
 * D1). For `replied` that is the REPLY's author, not the marker's — the
 * marker is mine in that case. For `mentioned` it is whoever wrote the newest
 * mention of me: a reply's author, not the thread's root author.
 */
export function itemActor(item: InboxItem): InboxActor {
  return actorOf(subjectRecord(item));
}

/**
 * The actor an Updates row names; null for approval-outdated and
 * comment-context-changed, which have none (#741 D13: the marker cannot say
 * who edited the paragraph).
 */
export function updateActor(u: UpdateItem): InboxActor | null {
  if (u.kind === "approval-outdated" || u.kind === "comment-context-changed") return null;
  return actorOf(
    subjectRecord({
      marker: u.marker,
      ...(u.subjectReplyIndex === undefined ? {} : { subjectReplyIndex: u.subjectReplyIndex }),
    })
  );
}

/** #741 D13: the Updates row for my comment whose paragraph was edited after it. */
export const COMMENT_CONTEXT_CHANGED_UPDATE = "The paragraph you commented on was edited";

/** The verb phrase after an Updates row's name. */
export function updateAct(u: UpdateItem): string {
  switch (u.kind) {
    case "replied":
      return "replied to you";
    case "answered":
      // #1166: a question my token, agent or connector asked for me names the agent.
      return u.askedBy === undefined ? "answered your question" : `answered the question ${u.askedBy} asked for you`;
    case "approval-outdated":
    case "comment-context-changed":
      return "";
  }
}

/** The words around the row's title: "<actor> answered your question ON <title>". */
export function updateTitleFrame(u: UpdateItem): { before: string; after: string } {
  return { before: `${updateAct(u)} on`, after: "" };
}

/** The row's title: the document's. */
export function updateTitle(u: UpdateItem, titleFor: (docPath: string) => string): string {
  return titleFor(u.docPath);
}

/** A question row's first line; null for every row that is not about a question. */
export function updateQuestionLine(u: UpdateItem): string | null {
  return questionFirstLine(u.marker);
}

/**
 * The sentence of a row that names nobody: an approval-outdated row or a
 * comment-context-changed row. Null for every other row.
 */
export function updateLine(u: UpdateItem, now: number): string | null {
  if (u.kind === "comment-context-changed") return COMMENT_CONTEXT_CHANGED_UPDATE;
  if (u.kind !== "approval-outdated") return null;
  const day = formatShortDate(typeof u.marker.timestamp === "string" ? u.marker.timestamp : "", now);
  if (day === "") return null;
  return u.decision === "changes_requested"
    ? `The version you requested changes on (${day}) has been edited`
    : `Your approval from ${day} is out of date`;
}

/** The verb phrase after the name. Reads as one sentence with it. */
export function itemAct(item: InboxItem): string {
  if (item.lane === "suggestion" && item.reason === "signoff-requested") {
    if (item.atRisk?.stale === false) {
      return item.atRisk.decision === "changes_requested"
        ? "suggested an edit to what you asked to change"
        : "suggested an edit to what you approved";
    }
    return "suggested an edit";
  }
  switch (item.reason) {
    case "signoff-requested":
      return "requested your sign-off";
    case "assigned":
      return item.lane === "suggestion" ? "assigned you a suggestion" : "assigned this to you";
    case "mentioned":
      return "mentioned you";
    case "replied":
      return "replied to you";
    case "asked":
      return "asked you a question";
    // #250 D6. Not "asked you" — nobody addressed this to me; it is open to
    // whoever picks it up, and the card must not imply otherwise.
    case "unanswered":
      return "left a question nobody has answered";
    // #1167 D6: solo only — nobody addressed it, and nobody else is here.
    case "for-you":
      return item.lane === "suggestion" ? "suggested an edit" : "asked a question";
  }
}

/**
 * #741 D9: relate a suggestion to the viewer's recorded decision and its
 * server-reported freshness. Older hosts keep the neutral dated record.
 *
 * `ordinal` is the number of the version that decision pinned (#1320, the
 * signer-version-vocabulary D4 addition). Only the phone inbox passes one,
 * and only where the document's history is complete (`inbox-ordinals`); the
 * line then names the version instead of the day. Home and the desktop menu
 * fetch no history per row and keep the date.
 */
export function itemAtRiskLine(item: InboxItem, now: number, ordinal: number | null = null): string | null {
  if (item.atRisk === undefined) return null;
  // #1167 D5: an out-of-date decision is its own Updates row
  // (approval-outdated); it no longer hangs off whichever suggestion is here.
  if (item.atRisk.stale === true) return null;
  if (item.atRisk.stale === false && ordinal !== null) {
    return item.atRisk.decision === "changes_requested"
      ? `Would change the version you requested changes on, v${ordinal}`
      : `Would change what you approved on v${ordinal}`;
  }
  const day = formatShortDate(item.atRisk.decidedAt, now);
  if (day === "") return null;
  if (item.atRisk.stale === false) {
    return item.atRisk.decision === "changes_requested"
      ? `Would change the version you requested changes on, ${day}`
      : `Would change what you approved on ${day}`;
  }
  return item.atRisk.decision === "changes_requested"
    ? `You requested changes on ${day}`
    : `You approved this on ${day}`;
}

const LANE_LABELS: Record<InboxLane, string> = {
  approval: "Sign-off",
  question: "Question",
  comment: "Comment",
  suggestion: "Suggestion",
};

export function laneLabel(lane: InboxLane): string {
  return LANE_LABELS[lane];
}

/**
 * The RAW text behind the card's snippet, or null when the marker carries
 * nothing renderable. Null means the card omits the paragraph entirely —
 * inventing "No preview available" would be filler, not information.
 *
 * RAW, and normalized by the caller (epic #406): `inbox/snippet-text.ts`
 * strips fenced code as BLOCKS before any inline rule runs, and clamps AFTER
 * that. This function used to clamp to its own 180 characters first, which is
 * exactly the order `snippet-text.ts`'s header forbids — a pre-cut string
 * normalizes to an inconsistent length and can be left ending on a dangling
 * `*`. The anchor fallback is no longer projected here either, for the same
 * reason: one projection, run once, by the surface that shows it.
 */
export function itemSnippet(item: InboxItem): string | null {
  const payload = item.marker.payload as unknown;
  const record: Record<string, unknown> =
    payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>) : {};

  // The subject reply's own words (#1167 D1): a `replied` row, or any row the
  // partition pinned to a reply (a mention in a reply).
  if (item.subjectReplyIndex !== undefined || item.reason === "replied") {
    const subject = subjectRecord(item);
    if (subject !== item.marker) {
      const replyText = nonEmptyString(subject.text);
      if (replyText !== null) return replyText;
    }
  }

  // The suggestion's own replacement is the thing being proposed; its `text` is
  // only an optional note about it.
  const ordered =
    item.lane === "suggestion"
      ? [record["replacement"], record["text"]]
      : [record["text"], record["prompt"], record["free"], record["replacement"]];
  for (const candidate of ordered) {
    const value = nonEmptyString(candidate);
    if (value !== null) return value;
  }

  // Last resort: the quoted passage the marker hangs off. Advisory, but it is
  // real text from the document rather than a guess. Returned RAW — the caller
  // projects it to display text (issue #208 part C: the stored quote is a raw
  // source slice and a card is a human surface) through the same
  // `snippetPlainText` every other candidate above goes through.
  return nonEmptyString(item.marker.anchor ?? "");
}

/** How much of a question's first line a Home or bell row shows. */
const QUESTION_LINE_MAX = 120;

/**
 * The first line of a question marker's prompt, as display text, or null
 * (#1188 decision 7). Null for any non-question marker, a non-string prompt,
 * or a prompt with no prose (fenced code only, marker bytes only).
 *
 * Order matters (snippet-text.ts's header): project, then pick the line, then
 * clamp. `snippetPlainText` collapses newlines, so the line is found by
 * projecting growing prefixes of the raw prompt: the first prefix that
 * projects to non-empty text ends at the first line with prose, and every
 * line before it projected to nothing. Projecting the prefix rather than the
 * lone line keeps fence state, so a line inside a fence never counts.
 */
export function questionFirstLine(marker: Annotation): string | null {
  if (marker.type !== "question") return null;
  const payload = marker.payload as unknown;
  if (payload === null || typeof payload !== "object") return null;
  const prompt = (payload as Record<string, unknown>)["prompt"];
  if (typeof prompt !== "string" || prompt === "") return null;
  const lines = prompt.split(/\r?\n/);
  for (let i = 1; i <= lines.length; i += 1) {
    const projected = snippetPlainText(lines.slice(0, i).join("\n"));
    if (projected !== "") {
      const line = clampSnippet(projected, QUESTION_LINE_MAX);
      return line === "" ? null : line;
    }
  }
  return null;
}
