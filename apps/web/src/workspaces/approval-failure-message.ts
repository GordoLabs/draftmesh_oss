// Copy for a sign-off write that did not land (issue #205).
//
// A decision is not a list fetch. The generic "Couldn't record your decision.
// Try again." that used to render here was wrong in two ways at once on the
// reported path: a reviewer holding a `suggest` grant is refused with a 403
// FOREVER, so "Try again" sent them back to press a button that could never
// work, and nothing in the line said the refusal was about permission rather
// than the network. The two permanent, actionable codes therefore get their
// own sentences, naming the recovery that actually exists (ask for access; the
// document is gone), and "Try again." is appended ONLY when the shared error
// policy says the code class is retryable.
//
// The retry question is answered by `humanCanRetry` below, off the shared
// policy table — never off the envelope's own `retryable` field. A server that
// mis-stamps that flag must not be able to talk this surface into promising a
// retry the code class cannot support.
//
// TWO CONTEXTS, because the two writes on this toolbar are rated differently
// and fail differently. A DECISION (POST …/approvals) is `edit`-rated; a
// SIGN-OFF REQUEST (an approval_request marker) is `comment`-rated. Telling
// someone whose ask was refused to "ask for edit access" would send them to
// negotiate for a grant they do not need, so the permission sentence names the
// rung the refused write actually wanted. Every arm also says WHICH thing did
// not happen — "your decision wasn't recorded" vs "the sign-off request wasn't
// sent" — since these two lines can render side by side.
//
// Pure and exported so the wording is assertable without a DOM, the same way
// mobile's failureBannerCopy is. It lives under `workspaces/` rather than in
// approval-controls.tsx so the mobile chunk could reach it without importing
// `ui/*` (root.tsx's chunk-boundary rule sanctions exactly one such import,
// and it is not this one).

import { classifyError, type SyncErrorCode } from "@draftmesh/contracts";
import { humanRequiredText, type ListFailure } from "./list-failure";

/**
 * Could a HUMAN pressing this control again succeed?
 *
 * NOT `classifyError(code).retryable` on its own. That flag answers a
 * different question — should the sync RUNNER re-issue this request on its own
 * with backoff — and it is true for exactly `backoff_retry` and
 * `retry_transient`. Two codes fall in the gap between the two questions, and
 * both matter here:
 *
 *   precondition_failed (412) — `repull_reapply`. The runner must not blindly
 *     resend, but this surface's retry RE-READS a fresh base first. That is
 *     load-bearing: approval-op-store's second-stale arm deliberately reports
 *     a repeat 412 on `changes_requested` as a retryable failure precisely so
 *     the user's typed note keeps a send path, and telling them not to bother
 *     would strand the note.
 *
 *   unauthorized (401) — `reauth`. There IS a move, and once the user has made
 *     it the same request succeeds. Calling this permanent would take the
 *     control away from someone who has just signed back in.
 *
 * Everything else stays permanent: forbidden, not_found, gone, unprocessable,
 * the fix_request family, contact_admin, and the rest.
 */
export function humanCanRetry(code: SyncErrorCode): boolean {
  const { action, retryable } = classifyError(code);
  return retryable || action === "repull_reapply" || action === "reauth";
}

/** Which sign-off write failed: a decision, an ask, or a card's Cancel
 *  request (issue #944 D4). */
export type ApprovalWriteKind = "decision" | "request" | "cancel";

interface Wording {
  /** The surface's framing of WHAT did not happen, used on the arms whose
   *  cause does not already imply it. */
  lead: string;
  /** Permanent, and the user has a move: name the rung the write wanted. */
  forbidden: string;
  /**
   * Permanent, and NOTHING the reader can ask for lifts it — the account holds
   * the `auditor` role (issue #285). Split out of `forbidden` because that
   * sentence sends the reader to negotiate for edit access, and an auditor's
   * ceiling is by design unobtainable that way: a grant naming a homed auditor
   * is refused, and the choke point would not read it if it existed. The MCP
   * surface already says this correctly (`packages/mcp/src/errors.ts`); this
   * is the web saying the same thing.
   */
  auditor: string;
  /**
   * Permanent, and the move is NOT more access (issue #445): the door refused
   * because the ask is not addressed to this account — typed as a bare name,
   * say. The remedy is a re-send picked from the list, which admits the
   * person at whatever level they hold; "ask for edit access" would send them
   * to negotiate for a grant they do not need.
   */
  notAddressee: string;
  /** Permanent, and the user has no move on this document. */
  notFound: string;
  unreachable: string;
  malformed: string;
}

const WORDING: Record<ApprovalWriteKind, Wording> = {
  decision: {
    lead: "Couldn't record your decision.",
    forbidden:
      "You don't have permission to sign off on this document. " +
      "Ask the person who shared it with you for edit access.",
    auditor:
      "Your account holds the auditor role, which reads this organization without " +
      "changing it, so your decision wasn't recorded. Only an organization admin " +
      "changing your role lifts this — no grant will.",
    notAddressee:
      "This sign-off request isn't addressed to your account, so your decision wasn't recorded. " +
      "Ask the person who asked to send it again, picking you from the list so it reaches your account.",
    notFound: "This document is no longer available to you, so your decision wasn't recorded.",
    unreachable: "Couldn't reach the server, so your decision wasn't recorded. Try again.",
    malformed:
      "The server sent a response DraftMesh couldn't read, so your decision wasn't recorded.",
  },
  request: {
    lead: "Couldn't send the sign-off request.",
    forbidden:
      "You don't have permission to ask for sign-off on this document. " +
      "Ask the person who shared it with you for comment access.",
    auditor:
      "Your account holds the auditor role, which reads this organization without " +
      "changing it, so the sign-off request wasn't sent. Only an organization admin " +
      "changing your role lifts this — no grant will.",
    notAddressee:
      "You can't change a sign-off request addressed to someone else, so the sign-off request wasn't sent.",
    notFound: "This document is no longer available to you, so the sign-off request wasn't sent.",
    unreachable: "Couldn't reach the server, so the sign-off request wasn't sent. Try again.",
    malformed:
      "The server sent a response DraftMesh couldn't read, so the sign-off request wasn't sent.",
  },
  // Issue #944 D4: a card's Cancel request. The close right is the asker's,
  // an editor's or the owner's — never "more comment access" — and every
  // sentence says the request is still open, because the card stays.
  cancel: {
    lead: "Couldn't cancel the sign-off request.",
    forbidden:
      "You can't cancel this sign-off request — only the person who asked, or someone with " +
      "edit access, can. It is still open.",
    auditor:
      "Your account holds the auditor role, which reads this organization without " +
      "changing it, so the sign-off request wasn't cancelled. Only an organization admin " +
      "changing your role lifts this — no grant will.",
    notAddressee:
      "Only the person who asked, or someone with edit access, can cancel this sign-off " +
      "request, so it is still open.",
    notFound: "This document is no longer available to you, so the sign-off request wasn't cancelled.",
    unreachable: "Couldn't reach the server, so the sign-off request wasn't cancelled. Try again.",
    malformed:
      "The server sent a response DraftMesh couldn't read, so the sign-off request wasn't cancelled.",
  },
};

/**
 * The permission sentence on its own, with no failure behind it.
 *
 * A surface that HIDES a control because the viewer's capability cannot reach
 * it (the phone's decision bar) still owes them the same explanation a refused
 * write would have given — and it must be the SAME sentence, or the two paths
 * to that one fact would drift into naming different rungs.
 */
export function approvalPermissionSentence(kind: ApprovalWriteKind): string {
  return WORDING[kind].forbidden;
}

/**
 * Why the decision controls are offered to someone whose capability alone
 * would not reach them (issue #274): an open sign-off request, addressed to
 * them by someone else, is the permission (ADR-008 Amendment §A.2, as narrowed
 * in @draftmesh/engine/docs/addressee-decide-right). Said in the same words
 * on the desktop toolbar and the phone's review screen, next to the buttons
 * it explains — a viewer who was refused on one surface and admitted on the
 * other must at least be told which fact changed.
 */
export function approvalAddresseeSentence(): string {
  return "You were asked to sign off on this document.";
}

/**
 * The daemon's own words, joined onto this surface's lead as SENTENCES.
 *
 * Neither half can be pasted in raw, because what arrives here is
 * `syncMessage(action)` from the shared table (apps/daemon/src/http.ts's
 * `errorEnvelope` builds every envelope's `message` that way, and nothing
 * else), and that table is written for a hundred call sites rather than for
 * this one:
 *
 *   MOST ENTRIES CARRY NO TERMINAL STOP. "This document changed since you
 *     loaded it" + " Try again." ran the two clauses together as
 *     "…since you loaded it Try again." — and 412 is exactly the code
 *     approval-op-store's second-stale arm routes here ON PURPOSE, so it was
 *     one of the two likeliest lines on this control.
 *
 *   SOME ENTRIES ALREADY END IN A RETRY INSTRUCTION. `retry_transient` — the
 *     answer to EVERY 5xx — closes with "Try again in a moment.", so appending
 *     our own produced "…Try again in a moment. Try again." Saying it twice
 *     reads as a bug in the same breath as reporting one.
 *
 * So: punctuate what the daemon said if it did not punctuate itself, and offer
 * the retry only when the sentence does not already carry one. An empty message
 * is dropped entirely rather than left as a double space — nothing was said, so
 * nothing is quoted.
 */
function clause(said: string, retry: boolean): string {
  const trimmed = said.trim();
  const sentence = trimmed === "" || /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
  const again = retry && !/try again/i.test(sentence) ? " Try again." : "";
  return `${sentence === "" ? "" : ` ${sentence}`}${again}`;
}

/**
 * Issue #428 (reviewer-seat spec D7): the one sentence for a write refused
 * because the caller holds a REVIEWER seat. Nothing the reader can ask a
 * document's owner for lifts it — only an admin upgrading the seat does — so
 * it names what the seat CAN do rather than sending them to ask for access.
 */
export const REVIEWER_SEAT_REFUSAL =
  "Your seat is a Reviewer seat: you can comment, suggest, approve and sign off, but not edit. Editing needs an Author seat — ask an admin to upgrade you.";

/**
 * True when a failure is the choke point's `reviewer_seat_ceiling` refusal.
 * Read through a widened `string` so this compiles against a contracts build
 * whichever order the `ForbiddenReason` addition lands in.
 */
export function isReviewerSeatRefusal(failure: ListFailure): boolean {
  if (failure.kind !== "envelope" || failure.envelope.code !== "forbidden") return false;
  const reason: string | undefined = failure.envelope.reason;
  return reason === "reviewer_seat_ceiling";
}

/** The sentence(s) explaining a failed approval / sign-off-request write. */
export function approvalFailureMessage(failure: ListFailure, kind: ApprovalWriteKind): string {
  const words = WORDING[kind];
  switch (failure.kind) {
    case "envelope": {
      const { code } = failure.envelope;
      // Phase 4: a person must make this decision. The server's sentence names
      // who can act; it is shown as said, with no retry (nothing re-pressed
      // here can satisfy it).
      const humanRequired = humanRequiredText(failure.envelope);
      if (humanRequired !== null) return humanRequired;
      if (code === "forbidden") {
        // The REASON, when the door named one (#280's envelope). Two change
        // the sentence: `auditor_read_only` (nothing lifts it) and
        // `not_addressee` (a re-send lifts it, not a grant — issue #445).
        // Every other forbidden reason really is "ask for more access".
        const reason = failure.envelope.reason;
        if (reason === "auditor_read_only") return words.auditor;
        if (reason === "not_addressee") return words.notAddressee;
        // Issue #428: a reviewer MAY approve, so this should not arise for an
        // approval — but if the door ever says it, "ask for more access" would
        // be the wrong remedy.
        if (isReviewerSeatRefusal(failure)) return `${words.lead} ${REVIEWER_SEAT_REFUSAL}`;
        return words.forbidden;
      }
      if (code === "not_found") return words.notFound;
      // The daemon described this condition — render its words rather than
      // inventing worse ones. `detail` is the per-resource wording when the
      // door supplied one; "" counts as absent, as it does everywhere else.
      const detail = failure.envelope.detail;
      const said = typeof detail === "string" && detail !== "" ? detail : failure.envelope.message;
      return `${words.lead}${clause(said, humanCanRetry(code))}`;
    }
    case "unreachable":
      return words.unreachable;
    case "malformed-response":
      return words.malformed;
    case "truncated":
      // Not reachable from either approval store (no store emits it
      // today). Spelled out rather than folded into a
      // `default` so a fifth ListFailure kind is a compile error here.
      return `${words.lead} Try again.`;
  }
}

// ---------------------------------------------------------------------------
// Why a viewer who was ASKED cannot decide (issue #445).
//
// A sign-off card, the phone's review bar and the Inbox's quick Approve all
// reach the same dead end for the same few reasons, and each used to meet it
// differently: the desktop card rendered no control and no sentence, and the
// phone told everyone to "ask for edit access" — which is the wrong remedy for
// the commonest case, a request typed as a bare name. The decide rule
// (@draftmesh/engine/docs/addressee-decide-right) admits an addressee picked
// BY IDENTITY at any capability, so for that case the move is a re-send, not
// a grant. `decideBlockFor` (signoff-identity.ts) classifies; this names it.
// ---------------------------------------------------------------------------

/** Why the decide controls are withheld from this viewer. */
export type DecideBlock =
  /** Below `edit`, and no open request admits them. */
  | { kind: "capability" }
  /** The organization's auditor role: nothing the viewer can ask for lifts it. */
  | { kind: "auditor" }
  /** The only request naming them is one they sent themselves (#269). */
  | { kind: "own_ask" }
  /**
   * A request names them by a typed NAME, not their account (#433). `asker` is
   * the requester's display name when the marker carries one.
   */
  | { kind: "name_only"; asker: string | null };

/**
 * The reason and the next step, for a viewer the decide controls are withheld
 * from. `capability` is exactly `approvalPermissionSentence("decision")`, so a
 * hidden control and a refused write still say the same thing.
 */
export function decideBlockSentence(block: DecideBlock): string {
  switch (block.kind) {
    case "capability":
      return WORDING.decision.forbidden;
    case "auditor":
      return (
        "Your account holds the auditor role, which reads this organization without " +
        "changing it, so you can't sign off here. Only an organization admin changing " +
        "your role lifts this — no grant will."
      );
    case "own_ask":
      return (
        "You sent this sign-off request yourself, and asking yourself doesn't let you " +
        "decide. Signing off needs edit access — ask the person who shared the document with you."
      );
    case "name_only": {
      const asker =
        block.asker !== null && block.asker.trim() !== "" ? block.asker.trim() : "the person who asked";
      return (
        "This request is addressed to a typed name, not to your account, so you can't " +
        `sign off with your current access. If it's meant for you, ask ${asker} to send ` +
        "it again and pick you from the list."
      );
    }
  }
}

/**
 * The sentence for a REFUSED marker write — answering, resolving, assigning —
 * when the door said `forbidden` (issue #445). Null for anything else, which
 * keeps its existing rendering.
 *
 * The daemon's `message` for every forbidden is the shared table's "You don't
 * have access to do that", which drops the one fact the reader needs: WHY.
 * `not_addressee` in particular is not an access problem at all — the thread
 * is addressed to someone else (or to a name not linked to any account), and
 * a reply is still open to the reader. The sentence says what did not happen
 * and names the move that exists.
 */
export function markerRefusalMessage(failure: ListFailure, opKind: string): string | null {
  if (failure.kind !== "envelope") return null;
  const lead = MARKER_LEADS[opKind] ?? "That change wasn't saved.";
  // #1188: the reply an Edit or Withdraw named is no longer in the document.
  if (isReplyGoneFailure(failure)) {
    return `${lead} That reply was already removed — reload to see the latest.`;
  }
  // Phase 4: an answer a person must give — the server's own sentence.
  const humanRequired = humanRequiredText(failure.envelope);
  if (humanRequired !== null) return humanRequired;
  if (failure.envelope.code !== "forbidden") return null;
  const { reason, required } = failure.envelope;
  if (reason === "not_addressee") {
    return (
      `${lead} It's addressed to someone else — or to a name that isn't linked to your ` +
      "account — so only that person, whoever asked, or someone with edit access can close it. " +
      "You can still reply, or ask whoever asked to assign it to your account."
    );
  }
  if (reason === "not_author") {
    return (
      `${lead} Someone else wrote this, so only they or someone with edit access can change ` +
      "what it says. You can still reply."
    );
  }
  if (reason === "auditor_read_only") {
    return (
      `${lead} Your account holds the auditor role, which reads this organization without ` +
      "changing it. Only an organization admin changing your role lifts this — no grant will."
    );
  }
  // Issue #428: before `capability_too_low` — a reviewer is not missing a
  // grant, and "ask the person who shared it with you" would send them to
  // someone who cannot lift it.
  if (isReviewerSeatRefusal(failure)) {
    return `${lead} ${REVIEWER_SEAT_REFUSAL}`;
  }
  if (reason === "capability_too_low" && typeof required === "string") {
    return `${lead} That needs ${required} access — ask the person who shared it with you.`;
  }
  const detail = failure.envelope.detail;
  const said = typeof detail === "string" && detail !== "" ? detail : failure.envelope.message;
  return `${lead}${clause(said, false)}`;
}

/** #1188: an editReply / withdrawReply naming a reply the document no
 *  longer holds — 412 `precondition_failed`, detail `reply_not_found`. */
export function isReplyGoneFailure(failure: ListFailure): boolean {
  return (
    failure.kind === "envelope" &&
    failure.envelope.code === "precondition_failed" &&
    failure.envelope.detail === "reply_not_found"
  );
}

const MARKER_LEADS: Record<string, string> = {
  editReply: "Your reply wasn't changed.",
  withdrawReply: "Your reply wasn't removed.",
  answer: "Your answer wasn't recorded.",
  resolve: "This wasn't resolved.",
  reopen: "This wasn't reopened.",
  assign: "The assignee wasn't changed.",
  reply: "Your reply wasn't posted.",
  accept: "The suggestion wasn't accepted.",
  reject: "The suggestion wasn't rejected.",
};
