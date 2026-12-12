// The sign-off step, as a popover anchored under the document header (epic
// #406, Phase 0+1 — the desktop board's `reviewPop`).
//
// WHAT REPLACED WHAT. The old toolbar drew **Approve** on every visit for
// anyone whose grant reached it, and pressing it grew a confirming panel
// INLINE (`DecisionConfirmPanel`, #274) that pushed the rest of the header
// down. Both halves are gone. The button is now drawn only when a decision is
// actually owed (`headerSignoffState`'s `reviewOwed`), and the step it opens
// is absolutely positioned: a decision is a considered act that deserves its
// own surface, and a header that changes height when you look at it is the
// jitter this phase exists to remove. `position: absolute` is therefore a
// CONTRACT, not a styling choice — the class is asserted.
//
// The confirming step's job did not change, so neither did its invariants:
//   - The reviewer is told WHICH version they are signing, by the same ordinal
//     rule the record's chips use — the headline and the button both carry it,
//     and neither ever guesses a number the loaded history cannot supply.
//   - The composed note is never discarded by a failed write. It lives in the
//     PARENT (`DocSignoffControls`), which reopens this popover with it after a
//     refusal; this component holds no text state of its own.
//   - A refusal is decision-weight news: `role="alert"`, and the wording comes
//     from `approvalFailureMessage`, which is the piece that stops promising
//     "Try again" on a 403 (#205).
//   - `content-changed` keeps its own line (AC9). It is the arm that exists so
//     nobody approves bytes they never read; dropping it to save a branch
//     would be a regression in the one place this feature earns its keep.
//
// Escape is handled HERE with `stopPropagation`, because the document view
// binds Escape for its own dismissals and a decision panel must not close two
// things at once. Outside-click and `dismissKey` dismissal live in the parent,
// which owns the anchor and therefore knows what "outside" means.

import { useEffect, useId, useRef, type JSX, type KeyboardEvent } from "react";
import type { Annotation, ApprovalPayload } from "@draftmesh/contracts";
import type { ApprovalDecision, ApprovalOpState } from "../workspaces/approval-op-store";
import {
  approvalAddresseeSentence,
  approvalFailureMessage,
} from "../workspaces/approval-failure-message";
import type { ReviewOwed } from "./header-signoff-state";

/**
 * "v41" when the history can number the version, "this version" when it
 * cannot. Never a guessed number: the ordinal is an honest position in THIS
 * document's history or it is absent (see `approvalVersionOrdinal`).
 */
export function versionWord(ordinal: number | null): string {
  return ordinal === null ? "this version" : `v${ordinal}`;
}

/** The dialog's accessible name — "Sign off on v41", as the board labels it. */
export function reviewDialogLabel(currentOrdinal: number | null): string {
  return `Sign off on ${versionWord(currentOrdinal)}`;
}

/**
 * The headline: the one sentence saying why this popover is open.
 *
 * ASKED names the person who asked — "Someone" when the request carries no
 * author, which is `authorLabel`'s "Unattributed" problem in a sentence rather
 * than a chip: "Unattributed asked you to sign off" is not English, and the
 * fact being reported is that *somebody* did.
 *
 * STALE names both versions when both can be numbered, and neither when either
 * cannot — "Your approval of v37 no longer covers this version" would be a
 * half-fact dressed as a whole one.
 */
export function reviewHeadline(input: {
  owed: ReviewOwed;
  currentOrdinal: number | null;
  approvedOrdinal: number | null;
  requester: string | null;
}): string {
  if (input.owed.kind === "asked") {
    // #1484: an ask the viewer addressed to herself.
    if (input.owed.selfAsked === true) {
      return `You asked for your own sign-off on ${versionWord(input.currentOrdinal)}`;
    }
    const who =
      input.requester !== null && input.requester !== "" ? input.requester : "Someone";
    return `${who} asked you to sign off on ${versionWord(input.currentOrdinal)}`;
  }
  if (input.owed.decision === "changes_requested") {
    // Never "approval" about a request for changes (#741 §7). The ordinal is
    // the version the request was made on; without it the clause drops.
    return input.approvedOrdinal === null
      ? "The document was edited after you requested changes"
      : `The document was edited after you requested changes on v${input.approvedOrdinal}`;
  }
  if (input.approvedOrdinal === null || input.currentOrdinal === null) {
    return "Your approval no longer covers this version";
  }
  return `Your approval of v${input.approvedOrdinal} no longer covers v${input.currentOrdinal}`;
}

/**
 * The sub-line under the headline, or "" when there is nothing to add.
 *
 * ASKED prints the requester's own note when they wrote one — the message
 * attached to the `approval_request` marker, which is the thing they actually
 * want read. With no note there is no sub-line: the board's "Since your
 * approval of v37: 2 sections edited" is a change SUMMARY the daemon does not
 * compute, and inventing one here would be a fabricated fact.
 *
 * STALE always has something to say, because "why am I being asked again?" is
 * the question the state itself raises.
 */
export function reviewSubline(owed: ReviewOwed, currentOrdinal: number | null = null): string {
  if (owed.kind === "stale") {
    if (owed.decision === "changes_requested") {
      return currentOrdinal === null
        ? "Check whether your request was addressed, then decide."
        : `Check whether your request was addressed, then decide on v${currentOrdinal}.`;
    }
    return "The document changed after you approved it.";
  }
  const note = (owed.request.payload as { note?: unknown }).note;
  return typeof note === "string" && note.trim() !== "" ? note : "";
}

/**
 * The compare entry's words (#741 D3): "See changes since v10", or "See what
 * changed" when the base cannot be numbered. The base is exact either way —
 * only the number is dropped, never guessed.
 */
export function seeChangesLabel(sinceOrdinal: number | null): string {
  return sinceOrdinal === null ? "See what changed" : `See changes since v${sinceOrdinal}`;
}

/** The compare's fetch-failure line, by the decision being compared from. */
export function seeChangesFailure(decision: "approved" | "changes_requested"): string {
  return decision === "changes_requested"
    ? "Could not load the version you requested changes on."
    : "Could not load the version you approved.";
}

/**
 * #740 D13, told to the decider before they decide. Never "author": the #887
 * author seat is a different idea, and this is only a fact about who typed.
 */
export function selfEditedLine(ordinal: number): string {
  return `You edited this text (v${ordinal}).`;
}

/** "Approve v41" — the primary arm, naming what it signs. */
export function approveButtonLabel(currentOrdinal: number | null): string {
  return currentOrdinal === null ? "Approve" : `Approve v${currentOrdinal}`;
}

/** The pinned version of an approval marker, or null. */
export function approvalVersionIdOf(marker: Annotation | null): string | undefined {
  if (marker === null) return undefined;
  const id = (marker.payload as ApprovalPayload).versionId;
  return typeof id === "string" && id !== "" ? id : undefined;
}

const BTN =
  "inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 text-[13px] font-medium text-zinc-700 transition-colors hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50";
const BTN_PRIMARY =
  "inline-flex h-8 items-center gap-1.5 rounded-lg border border-accent bg-accent px-3.5 text-[13px] font-semibold text-white transition-colors hover:bg-accent-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-400 disabled:cursor-not-allowed disabled:opacity-50";

export interface ReviewPopoverProps {
  /** Why a decision is owed — decides the headline and the sub-line. */
  owed: ReviewOwed;
  /** The ordinal of the version on screen, or null when unnumberable. */
  currentOrdinal: number | null;
  /** The ordinal of the viewer's own last approval (the stale arm's "v37"). */
  approvedOrdinal: number | null;
  /**
   * #740 D13: the newest version whose text the viewer changed themselves,
   * told before they decide — "You edited this text (v3)." Null or absent
   * when they did not, or when the history cannot say. Display only: nothing
   * about the decision changes.
   */
  selfEditedOrdinal?: number | null | undefined;
  /** The composed note. Owned by the parent so a failed write cannot lose it. */
  note: string;
  onNoteChange: (next: string) => void;
  /** Record the decision. `note` is present only when the reviewer typed one. */
  onDecide: (decision: ApprovalDecision, note?: string) => void;
  onClose: () => void;
  opState: ApprovalOpState;
  /**
   * The viewer may decide ONLY because an open request admits them (ADR-008
   * §A.2 as narrowed by #274). Says so in the same words as the phone's review
   * screen — a viewer refused on one surface and admitted on the other must be
   * told which fact changed.
   */
  admittedAsAddressee?: boolean;
  /**
   * "See changes since vN" (#741 D3). Present only when the viewer's own
   * newest decision is stale AND pins a version — absent, never disabled
   * (ADR-021 §1). Rendered first, before the note.
   */
  seeChanges?: { label: string; onOpen: () => void } | undefined;
  /** The compare's fetch failure, shown inline instead of a half-built dialog. */
  seeChangesFailure?: string | null | undefined;
  /**
   * How the popover sizes against its anchor. `"header"` (the default) is the
   * board's fixed 360px, right-aligned under the document header's row.
   * `"anchor"` spans the anchor's own width instead: the inspector's sign-off
   * card is narrower than 360px, and a right-aligned 360px popover hung off its
   * left edge, where the panel's scroll container clipped it.
   */
  fit?: "header" | "anchor";
}

export function ReviewPopover(props: ReviewPopoverProps): JSX.Element {
  const noteId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const posting = props.opState.status === "posting";

  const requester = props.owed.kind === "asked" ? props.owed.requester : null;
  const headline = reviewHeadline({
    owed: props.owed,
    currentOrdinal: props.currentOrdinal,
    approvedOrdinal: props.approvedOrdinal,
    requester,
  });
  const sub = reviewSubline(props.owed, props.currentOrdinal);

  // Focus lands in the note field, which is where the reviewer's next act is.
  // Direct focus(), not rAF: nothing here loads asynchronously, and rAF only
  // adds jsdom flake (comment-popout's rule, verbatim).
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    noteRef.current?.focus();
  }, []);

  function decide(decision: ApprovalDecision): void {
    const trimmed = props.note.trim();
    if (trimmed === "") props.onDecide(decision);
    else props.onDecide(decision, trimmed);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (e.key !== "Escape") return;
    // stopPropagation so Escape closes THIS surface only — the document view
    // binds Escape for its own dismissals.
    e.stopPropagation();
    props.onClose();
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-label={reviewDialogLabel(props.currentOrdinal)}
      data-dm-review-popover={props.owed.kind}
      onKeyDown={onKeyDown}
      // `absolute` is the contract: the popover hangs off the header's row and
      // must never add to its height. `top-full` + `mt-2` reproduces the
      // board's `top:44px` under a 48px row; `w-[360px]` is its 360px. In a
      // narrow anchor (`fit="anchor"`) it spans the anchor instead, so it can
      // never overflow the panel it sits in.
      data-dm-review-popover-fit={props.fit ?? "header"}
      className={
        "absolute top-full z-40 mt-2 rounded-2xl border border-zinc-200 bg-white p-4 text-left shadow-[0_12px_32px_rgba(23,38,50,.2)] " +
        (props.fit === "anchor" ? "inset-x-0" : "right-0 w-[360px]")
      }
    >
      <h4 className="m-0 text-sm font-semibold leading-snug text-zinc-900">{headline}</h4>
      {sub !== "" ? (
        <p data-dm-review-sub className="m-0 mt-1 text-xs leading-relaxed text-zinc-600">
          {sub}
        </p>
      ) : null}
      {props.selfEditedOrdinal !== null && props.selfEditedOrdinal !== undefined ? (
        <p data-dm-review-self-edited className="m-0 mt-1 text-xs leading-relaxed text-zinc-600">
          {selfEditedLine(props.selfEditedOrdinal)}
        </p>
      ) : null}
      {props.admittedAsAddressee === true ? (
        // `role="status"`: nothing failed — this states WHY the viewer may
        // decide at all. Same sentence as the phone's review screen.
        <span
          role="status"
          data-dm-approval-addressee
          className="mt-1 block text-xs font-medium text-sky-800"
        >
          {approvalAddresseeSentence()}
        </span>
      ) : null}
      {props.seeChanges !== undefined ? (
        <button
          type="button"
          data-dm-review-see-changes
          onClick={props.seeChanges.onOpen}
          className="mt-2 block text-[13px] font-medium text-accent underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-400"
        >
          {props.seeChanges.label}
        </button>
      ) : null}
      {props.seeChangesFailure !== undefined && props.seeChangesFailure !== null ? (
        <span
          role="status"
          data-dm-review-see-changes-failed
          className="mt-1 block text-xs text-red-700"
        >
          {props.seeChangesFailure}
        </span>
      ) : null}

      <label
        htmlFor={noteId}
        className="mt-3 block text-[11px] font-semibold uppercase tracking-[.06em] text-zinc-500"
      >
        Note (optional)
      </label>
      <textarea
        id={noteId}
        ref={noteRef}
        data-dm-approval-note-input
        placeholder="Anything the next reader should know"
        maxLength={1000}
        value={props.note}
        disabled={posting}
        onChange={(e) => props.onNoteChange(e.target.value)}
        className="mt-1 h-14 w-full resize-none rounded-lg border border-zinc-300 px-2 py-1.5 text-[13px] text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-400 disabled:opacity-60"
      />

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-dm-approval-confirm-button
          disabled={posting}
          onClick={() => decide("approved")}
          className={BTN_PRIMARY}
        >
          {approveButtonLabel(props.currentOrdinal)}
        </button>
        {/* No note gate on this arm. `DecisionConfirmPanel` required one for
            `changes_requested` ("the note is the point"); the board draws a
            bare button, and the board is the reference for interaction. The
            deviation is recorded rather than smuggled. */}
        <button
          type="button"
          data-dm-review-request-changes
          disabled={posting}
          onClick={() => decide("changes_requested")}
          className={BTN}
        >
          Request changes
        </button>
      </div>

      {props.opState.status === "content-changed" ? (
        <span role="status" aria-live="polite" className="mt-2 block text-[13px] text-amber-700">
          This document changed since you started — re-review before deciding.
        </span>
      ) : null}
      {/* A decision that did not land is decision-weight news, not a status
          tick: `role="alert"` (assertive by definition — no aria-live beside
          it, which would contradict it) and font-medium. */}
      {props.opState.status === "failed" ? (
        <span
          role="alert"
          data-dm-approval-failed
          className="mt-2 block text-[13px] font-medium text-red-700"
        >
          {approvalFailureMessage(props.opState.failure, "decision")}
        </span>
      ) : null}
    </div>
  );
}
