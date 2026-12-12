import { CONTEXT_CHANGED_LINE } from "./context-changed-copy";
import { CommentContextCompare, type LoadContextCompare } from "./comment-context-compare";
import { mentionableAvailability } from "../workspaces/mentionables";
// Annotation chip component for WEB-003 + WEB-006 + WEB-011.
//
// Each chip is a listitem inside a role="list" panel (never injected inline
// into prose). Chips are sorted by spliceByteOffset ascending so reading order
// mirrors document order.
//
// ---------------------------------------------------------------------------
// Epic #406 Phase 0+1 — CHIP ANATOMY (the board's `threadCard`)
// ---------------------------------------------------------------------------
// A chip is a SUMMARY, not a control panel. It carries, in this order:
//
//   HEADLINE  two rows (#651). Row one: avatar · bold display name ·
//             "AI"/guest badge · a "⋯" menu. Row two, under the name: verb
//             phrase ("commented", "asked a question", "suggested deleting")
//             · relative time, right-aligned. Only the name may truncate;
//             the verb phrase wraps instead.
//   QUOTE     up to two clamped lines behind a left rule, cut with the
//             composer's 160-char rule. No "On:" prefix — the rule says it.
//             A SUGGESTION draws no quote (#762): its anchor appears inside
//             the change, as the insert's context row or as the − lane.
//   BODY      the comment/question/answer as markdown. For a suggestion
//             (#762, suggestion-card-anatomy-design §4.1) the body is two
//             slots: the REASON (`SuggestionReason`, payload.text as markdown,
//             clamped at 3 lines with More/Less) and then the CHANGE
//             (`SuggestionChange` at the card budget: whole −/+ lanes, at
//             most 6 lines, 3 per lane for a replace) with "Show full change"
//             at its foot — offered on every suggestion, drawn once.
//   ACTIONS   exactly ONE primary button, chosen by type × handlers. A
//             suggestion's decider also gets Reject as a SECONDARY button
//             beside Accept (#762: both decide verbs directly discoverable).
//   THREAD    for a suggestion only, mentions and replies come AFTER the
//             actions and any refusal, so a long thread never pushes the
//             decision down. Every other type keeps them under its body.
//
// Everything else — Resolve, Reopen, Assign, Copy link, Expand — is a
// menuitem in the "⋯". That is the point: the old card drew every verb anyone
// could ever want on every chip, so the one verb that mattered had no weight.
// Reject left the "⋯" in #762: wherever the card draws it (secondary beside
// Accept, or — #447 — the primary of a suggestion that can no longer be
// accepted because it is orphaned or payload-invalid) the menu does not
// repeat it. Its gate (`canReject`) is unchanged, so the card's Reject reaches
// exactly the callers the menu row reached.
//
// Resolve is ONE CLICK plus a 5-second "Resolved · Undo" strip. The two-step
// arm→confirm it used to carry is reserved for the decide verbs: Accept,
// which rewrites prose, and (#1171) Reject, whose step takes an optional
// reason the suggester reads in History. Resolving writes no prose and Undo is
// a better answer than a confirm dialog.
//
// A question's choices stay ONE click (#1173); an optional "Because…" line
// typed above them rides along as the answer's second paragraph.
//
// A RESOLVED marker rendered through this component (an orphaned list, a
// deep-linked thread) shows a small resolved mark and NO primary. Panels that
// list resolved threads should prefer `ResolvedThreadRow` (exported below).
//
// Earlier history kept for context:
//   WEB-006: onReply/onResolve, busy, inline reply textarea.
//   WEB-011: chipNumber (the body marker's number — `marker-body-layer`
//            numbering depends on `data-dm-chip-number`), onChipActivate,
//            flashed.
//   #250 D2/D5: questions answer with their own choices; onAnswer resolves in
//            one op; a resolved question reads "Answered by <name>" or
//            "Dismissed" — both derived from bytes already in the marker.
//
// a11y: role="listitem", aria-label carries type/status/reply-count (UNCHANGED
// — several suites address chips by it). Author and principalId are display
// hints only — never used for logic, never trusted. Comment and reply bodies
// are rendered as MARKDOWN via <CommentMarkdown>: a sanitized hast tree to
// React elements, never dangerouslySetInnerHTML. A suggestion's reason and
// change render through `./suggestion-change` (the reason via CommentMarkdown
// with inert images; the lanes via FragmentMarkdown, skipHtml). Everything
// else in this file (author, anchor quote, mention names) stays a plain React
// text node.

import type { JSX, ReactNode } from "react";
import { memo, useEffect, useId, useRef, useState } from "react";
import type { Annotation, MarkerReply, MarkerRequirement, PrincipalRef } from "@draftmesh/contracts";
import {
  composeChoiceAnswer,
  decisionByline,
  isGuestPrincipalId,
  markerTypeTakesRequirement,
  normalizeRequirement,
} from "@draftmesh/contracts";
import { HumanDecisionBadge, requiresChoicesFor } from "./human-decision-badge";
import type { PrincipalKind } from "@draftmesh/contracts";
import { CommentMarkdown, UNROUTED_MENTION_TITLE } from "./comment-markdown";
import { CommentPopout } from "./comment-popout";
import { RejectReasonForm } from "./reject-reason-form";
import { CANCEL_BUTTON_SM_CLASSES, CONFIRM_BUTTON_SM_CLASSES } from "./workspace-screens";
import { AuthorKindBadge } from "./author-label";
import { copyIdToClipboard } from "./copy-id-button";
import { markerProvenance } from "./provenance";
import { MentionTextarea } from "./mention-textarea";
import { AssigneePicker } from "./assignee-picker";
import { extractMentionRefs } from "../workspaces/mentions";
import { anchorDisplayText } from "../workspaces/anchor-display";
import { truncateQuoteForDisplay } from "./comment-composer";
import { formatRelativeTime, relativeTimeTitle } from "./relative-time";
import {
  UNLINKED_ADDRESSEE_HINT,
  UNLINKED_ADDRESSEE_RESEND_HINT,
  addresseeLabel,
  makeIsAddressee,
  resendLabel,
  resendTarget,
  resendTitle,
} from "../workspaces/signoff-identity";
import {
  closeRightAdmitsCaller,
  isUnlinkedAddressee,
  refNamesCaller,
} from "@draftmesh/engine/docs/addressee-decide-right";
import { principalIds, type CurrentPrincipal } from "../workspaces/identity-store";
import { reasonText } from "./suggestion-diff";
import { SuggestionChange, SuggestionReason } from "./suggestion-change";
import type { TableSuggestionView } from "./suggestion-table";

/** How long the one-click-resolve Undo strip stays offered, in ms. */
export const RESOLVE_UNDO_MS = 5000;

/**
 * question-markers D2: a resolved QUESTION is either **answered** (it carries
 * at least one reply — the last one IS the answer) or **dismissed** (resolved
 * with nothing said). No new status and no new field: `MarkerStatus` stays
 * `open | resolved` and both words are derived from bytes already in the
 * marker. Returns undefined for every other type/status, where the raw status
 * word is the honest one.
 *
 * #1188: the server now keeps the answer LAST by construction — a reply on a
 * resolved question that does not change its status is inserted before the
 * answer, never after it — so "the last reply is the answer" stays true.
 */
export function questionResolutionWord(m: Annotation): "answered" | "dismissed" | undefined {
  if (m.type !== "question" || m.status !== "resolved") return undefined;
  return m.replies.length > 0 ? "answered" : "dismissed";
}

/**
 * #1188: the answer of a resolved question — its LAST reply, with that reply's
 * index in `m.replies` — or null for every other type/status, and for a
 * dismissed question (resolved with nothing said). The same rule as
 * `questionResolutionWord`'s "answered".
 */
export function questionAnswer(m: Annotation): { reply: MarkerReply; index: number } | null {
  if (m.type !== "question" || m.status !== "resolved") return null;
  const index = m.replies.length - 1;
  const reply = m.replies[index];
  if (reply === undefined) return null;
  return { reply, index };
}

/** The version a comment or question was stamped with (#741 D13), or null. */
export function contextVersionId(m: Annotation): string | null {
  if (m.type !== "comment" && m.type !== "question") return null;
  const id = (m.payload as { versionId?: unknown }).versionId;
  return typeof id === "string" && id !== "" ? id : null;
}

/**
 * Build the accessible label for an annotation chip.
 * Format: "comment, resolved, 2 replies" / "comment, open" / "question, open, 1 reply"
 * A resolved question says "answered"/"dismissed" rather than "resolved"
 * (questionResolutionWord).
 */
export function annotationChipLabel(m: Annotation): string {
  const replyCount = m.replies.length;
  const replySuffix =
    replyCount > 0
      ? `, ${replyCount} repl${replyCount === 1 ? "y" : "ies"}`
      : "";
  return `${m.type}, ${questionResolutionWord(m) ?? m.status}${replySuffix}`;
}

/**
 * Derive a short display text from the marker payload by type.
 * This is a display hint only — never re-parsed, never used for logic.
 */
export function chipBodyText(m: Annotation): string {
  switch (m.type) {
    case "comment": {
      const p = m.payload as { text?: string };
      return p.text ?? "";
    }
    case "question": {
      const p = m.payload as { prompt?: string };
      return p.prompt ?? "";
    }
    case "answer": {
      const p = m.payload as { free?: string; selected?: string[] };
      return p.free ?? (p.selected?.join(", ")) ?? "";
    }
    case "suggestion": {
      // #762: the REASON first — it is what the suggester said, and it is what
      // a one-line summary (ResolvedThreadRow, the pop-out's body) should
      // read. Only a suggestion with no (or a blank) reason falls back to
      // the replacement bytes, and then to the op word.
      const reason = reasonText(m);
      if (reason !== null) return reason;
      const p = m.payload as { replacement?: unknown; op?: unknown };
      if (typeof p.replacement === "string") return p.replacement;
      return typeof p.op === "string" ? p.op : "";
    }
    default:
      return "";
  }
}

/**
 * The headline's verb phrase — what this person DID, in the third person.
 *
 * It replaces the old type pills (a "Question" badge beside a prompt said the
 * same thing twice). A suggestion's verb reads its `op` so "suggested
 * deleting" needs no red/green box to be understood at a glance. An unknown
 * type says nothing rather than inventing a verb.
 */
export function chipVerbPhrase(m: Annotation): string {
  switch (m.type) {
    case "comment":
      return "commented";
    case "question":
      return "asked a question";
    case "answer":
      return "answered";
    case "suggestion": {
      const op = (m.payload as { op?: unknown }).op;
      if (op === "delete") return "suggested deleting";
      if (op === "insert") return "suggested inserting";
      return "suggested an edit";
    }
    case "approval_request":
      return "asked for sign-off";
    default:
      return "";
  }
}

/**
 * Up to two initials for the avatar. An absent/blank name yields "" and the
 * caller renders no avatar — the chip never invents a face for an author it
 * does not have (the name slot then reads a muted "Unattributed", #765).
 */
/**
 * Phase 4: the requirement the engine checks an `assignedTo` / `requires`
 * PATCH against — the STORED one (normalized, fail-closed), whatever the
 * marker's status: a resolved question keeps it for the day it is reopened.
 * `undefined` for a type that takes no requirement.
 */
export function storedChipRequirement(m: Pick<Annotation, "type" | "requires">): MarkerRequirement | undefined {
  return markerTypeTakesRequirement(m.type) ? normalizeRequirement(m.requires) : undefined;
}

/**
 * Phase 4: would the engine's shape check (`checkRequirementShape`, run on a
 * patch that names `assignedTo`) accept `candidate` as this marker's new
 * addressee? `null` is Unassign.
 *
 *   - no requirement → anyone;
 *   - `human` → a person, or nobody (Unassign); never an agent;
 *   - `addressee` → exactly one person with a principal id; never an agent,
 *     a name-only ref, or nobody.
 *
 * A 400 otherwise, so the chip does not offer it.
 */
export function assigneeAllowedByRequirement(
  requires: MarkerRequirement | undefined,
  candidate: PrincipalRef | null
): boolean {
  if (requires === undefined) return true;
  if (candidate === null) return requires !== "addressee";
  const ok = requiresChoicesFor([candidate]);
  return requires === "addressee" ? ok.addressee : ok.human;
}

export function chipInitials(name: string | null | undefined): string {
  if (name === null || name === undefined) return "";
  const parts = name.trim().split(/\s+/).filter((p) => p !== "");
  const first = parts[0];
  if (first === undefined) return "";
  const last = parts.length > 1 ? parts[parts.length - 1] : undefined;
  const letters = (first[0] ?? "") + (last !== undefined ? (last[0] ?? "") : "");
  return letters.toUpperCase();
}

/**
 * 24px (or 20px, for replies and resolved rows) initials disc.
 *
 * `aria-hidden`: the display name sits beside it, so announcing the initials
 * would read the same person twice. Agents get the Mesh-blue ramp — the same
 * accent the "AI" badge carries — so a machine-authored thread is legible
 * before any text is read; everyone else is zinc.
 */
function ChipAvatar(props: {
  author: string | null | undefined;
  principalKind?: PrincipalKind | null;
  principalId?: string | null;
  size?: 20 | 24;
}): JSX.Element | null {
  const initials = chipInitials(props.author);
  if (initials === "") return null;
  // #1191 D10: a guest link's agent (`gl_` + "agent") takes the agent ramp too.
  const isAgent = props.principalKind === "agent";
  const size = props.size ?? 24;
  return (
    <span
      aria-hidden="true"
      data-dm-chip-avatar
      className={[
        "inline-flex shrink-0 items-center justify-center rounded-full font-bold select-none",
        size === 24 ? "h-6 w-6 text-[10px]" : "h-5 w-5 text-[9px]",
        isAgent ? "bg-blue-100 text-blue-700" : "bg-zinc-100 text-zinc-600",
      ].join(" ")}
    >
      {initials}
    </span>
  );
}

/**
 * The kind badge a CHIP shows: "AI" for agents and the guest badge for guest
 * principals, nothing at all for an ordinary human. The "Human" badge was
 * noise on a surface where being a person is the default (#406).
 */
function ChipKindBadge(props: {
  principalId?: string | null;
  principalKind?: PrincipalKind | null;
}): JSX.Element | null {
  const isGuest = isGuestPrincipalId(props.principalId);
  const isAgent = !isGuest && props.principalKind === "agent";
  if (!isGuest && !isAgent) return null;
  return <AuthorKindBadge principalId={props.principalId} principalKind={props.principalKind} />;
}

/** Relative time, right-aligned. Renders nothing at all without a timestamp. */
function ChipTime(props: { at: string | undefined; now: number; className?: string }): JSX.Element | null {
  const short = formatRelativeTime(props.at, props.now);
  if (short === "") return null;
  const long = relativeTimeTitle(props.at, props.now);
  return (
    <span
      data-dm-chip-time
      title={long === "" ? undefined : long}
      className={props.className ?? "ml-auto shrink-0 text-[11.5px] text-zinc-500"}
    >
      {short}
    </span>
  );
}

/**
 * One chip in a marker's or reply's "Mentions" row. A mention is always a
 * principal. A ref with no principal id (a typed name that matched nobody, or
 * a group ref an older host stored) is recorded but linked to
 * no account, so no email rail can route it — it must not look like a
 * delivered mention (issue #438): dashed and muted, with a visible "not
 * linked" note (a title alone never shows on a phone) and the same
 * title/description as the inline pill.
 */
function MentionChip(props: { mention: PrincipalRef; size: "reply" | "marker" }): JSX.Element {
  const { mention: ref, size } = props;
  const routed = ref.principalId !== undefined && ref.principalId !== "";
  const sizing = size === "reply" ? "px-1 py-0.5 text-[10px]" : "px-1.5 py-0.5 text-xs";
  const look = routed
    ? "bg-zinc-100 text-zinc-600"
    : "border border-dashed border-zinc-300 text-zinc-500";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded ${look} ${sizing}`}
      {...(routed
        ? {}
        : {
            "data-dm-mention-unrouted": "",
            title: UNROUTED_MENTION_TITLE,
            "aria-description": UNROUTED_MENTION_TITLE,
          })}
    >
      @{ref.name}
      {/* Agent kind treatment consistent with the headline. */}
      {ref.principalKind === "agent" ? (
        <AuthorKindBadge principalKind={ref.principalKind} />
      ) : null}
      {routed ? null : <span className="text-zinc-400">· not linked</span>}
    </span>
  );
}

/**
 * #1188: the chip-level state of an own-reply Edit or Withdraw. Held by the
 * chip (not the reply row) so only one reply is ever being edited or asked
 * about at a time, and so an open edit counts as an open overlay (#1168).
 */
interface OwnReplyState {
  /** The reply being edited and its working text, or null. */
  edit: { replyId: string; text: string } | null;
  /** The reply whose "Withdraw your reply?" step is showing, or null. */
  withdrawArmed: string | null;
  setEdit: (edit: { replyId: string; text: string } | null) => void;
  setWithdrawArmed: (replyId: string | null) => void;
}

/** Everything a reply body needs to offer its author Edit and Withdraw. */
interface OwnReplyProps {
  markerId: string;
  self: CurrentPrincipal | null;
  busy: boolean;
  participants: PrincipalRef[];
  onEdit?: (markerId: string, replyId: string, text: string, mentions: PrincipalRef[]) => Promise<void>;
  onWithdraw?: (markerId: string, replyId: string) => Promise<void>;
  state: OwnReplyState;
}

function isLinkedRef(r: PrincipalRef): boolean {
  return r.principalId !== undefined && r.principalId !== "";
}

/**
 * #1290: the people an edit links that the reply did not name
 * before — whom the server will email on Save. Agents are left out (an edit
 * is not a new ask of one), and so is the editor, whom the server never
 * emails about their own mention.
 */
export function newlyLinkedPeople(
  before: readonly PrincipalRef[],
  after: readonly PrincipalRef[],
  self: CurrentPrincipal | null
): PrincipalRef[] {
  const key = (r: PrincipalRef): string | null =>
    r.principalId !== undefined && r.principalId !== "" ? `p:${r.principalId}` : null;
  const had = new Set(before.map(key).filter((k): k is string => k !== null));
  const out: PrincipalRef[] = [];
  for (const ref of after) {
    const k = key(ref);
    if (k === null || had.has(k) || ref.principalKind === "agent") continue;
    if (self !== null && ref.principalId !== undefined && refNamesCaller(ref, principalIds(self))) continue;
    had.add(k);
    out.push(ref);
  }
  return out;
}

/**
 * #1188: a reply's body, plus — on the viewer's OWN reply — Edit and
 * Withdraw. "Own" is the door's predicate (`refNamesCaller` over the viewer's
 * ids, aliases included), and a reply with no `id` (written before replies
 * carried one) cannot be addressed, so it gets neither. Never drawn disabled
 * (ADR-007); hidden while an op is in flight.
 *
 * Edit opens an inline composer prefilled with the reply; Save clears only
 * once the op resolves (a refusal keeps the text — the composer's rule).
 * Withdraw asks once, inline, like the guest's "Remove / Keep"; withdrawing
 * the answer of a resolved question reopens it, and the step says so.
 */
function ReplyBody(
  props: OwnReplyProps & {
    reply: MarkerReply;
    isAnswer: boolean;
    bodyClassName: string;
  }
): JSX.Element {
  const { reply, markerId, self, busy, state, onEdit, onWithdraw, participants } = props;
  const replyId = reply.id;
  const own =
    replyId !== undefined &&
    replyId !== "" &&
    self !== null &&
    refNamesCaller(reply, principalIds(self));
  const mayEdit = own && onEdit !== undefined;
  const mayWithdraw = own && onWithdraw !== undefined;
  const editing = mayEdit && state.edit !== null && state.edit.replyId === replyId;
  const confirming = mayWithdraw && state.withdrawArmed === replyId;

  // #1247: the edit box takes focus when Edit OPENS it — keyed on the edit
  // being opened for this reply, not on the textarea mounting, so a remount
  // after a panel-wide `busy` spell never pulls the caret back from wherever
  // the reader went.
  const editInputRef = useRef<HTMLTextAreaElement | null>(null);
  const editOpen = state.edit !== null && state.edit.replyId === replyId;
  useEffect(() => {
    if (editOpen) editInputRef.current?.focus();
  }, [editOpen]);

  if (editing && !busy && state.edit !== null && replyId !== undefined) {
    const text = state.edit.text;
    const unusable = text.trim() === "" || text === reply.text;
    // The reply's stored, linked mentions are candidates too, ahead of the
    // roster: a renamed person the mentionables fetch has not (yet)
    // returned must keep its id on an edit.
    const stored = (reply.mentions ?? []).filter(isLinkedRef);
    // Issue #1289: the picker no longer lists name-only refs, so the reply's
    // own stored ones are fallbacks: an untouched "@Dana Whitfield" keeps its
    // whole name on an edit instead of shrinking to "@Dana" (which would
    // address every Dana), while a listed person of that name still wins.
    const storedNameOnly = (reply.mentions ?? []).filter((r) => !isLinkedRef(r));
    const mentions = extractMentionRefs(text, [...stored, ...participants], [], storedNameOnly);
    // #1290: the server emails a person this edit newly links, once — say so
    // before Save, so fixing an unlinked @name is not a silent act.
    const notify = newlyLinkedPeople(reply.mentions ?? [], mentions, self);
    return (
      <div className="mt-1" data-dm-reply-editing={replyId}>
        <MentionTextarea
          ariaLabel="Edit your reply"
          inputRef={editInputRef}
          value={text}
          onChange={(next) => state.setEdit({ replyId, text: next })}
          participants={participants}
          rows={2}
          className="w-full resize-y rounded border border-zinc-200 bg-zinc-50 p-2 text-xs text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
        />
        {notify.length > 0 ? (
          <p role="status" data-dm-reply-edit-notify="" className="mt-1 text-xs text-zinc-600">
            {`Saving will email ${notify.map((r) => `@${r.name}`).join(", ")} if they can open this document.`}
          </p>
        ) : null}
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            data-dm-reply-edit-save={replyId}
            disabled={unusable}
            aria-disabled={unusable}
            onClick={() => {
              if (unusable) return;
              void Promise.resolve(onEdit?.(markerId, replyId, text, mentions))
                .then(() => state.setEdit(null))
                .catch(() => {
                  // Refused — keep the text for correction.
                });
            }}
            className={CONFIRM_BUTTON_SM_CLASSES + (unusable ? " disabled:opacity-50 cursor-not-allowed" : "")}
          >
            Save
          </button>
          <button
            type="button"
            onClick={() => state.setEdit(null)}
            className={CANCEL_BUTTON_SM_CLASSES}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  const linkClasses =
    "rounded text-[11px] font-medium text-zinc-500 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

  return (
    <>
      {/* Reply body is markdown → sanitized AST → React elements.
          Never dangerouslySetInnerHTML. A <div>, not a <p>: CommentMarkdown
          emits block elements (p/ul/pre) which cannot legally nest in <p>. */}
      <div className={props.bodyClassName}>
        <CommentMarkdown content={reply.text} mentions={reply.mentions} />
      </div>
      {busy || replyId === undefined || (!mayEdit && !mayWithdraw) ? null : confirming ? (
        <div
          data-dm-reply-withdraw-confirm={replyId}
          className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] text-zinc-600"
        >
          <span>
            {/* #1249: one verb across the control, this confirm, its button
                and History's "Withdrew a reply" row. */}
            {props.isAnswer ? "Withdraw your answer? The question reopens." : "Withdraw your reply?"}
          </span>
          <button
            type="button"
            onClick={() => {
              state.setWithdrawArmed(null);
              void Promise.resolve(onWithdraw?.(markerId, replyId)).catch(() => {});
            }}
            className={CONFIRM_BUTTON_SM_CLASSES}
          >
            Withdraw
          </button>
          <button
            type="button"
            onClick={() => state.setWithdrawArmed(null)}
            className={CANCEL_BUTTON_SM_CLASSES}
          >
            Keep
          </button>
        </div>
      ) : (
        <div className="mt-1 flex items-center gap-3">
          {mayEdit ? (
            <button
              type="button"
              data-dm-reply-edit={replyId}
              aria-label="Edit your reply"
              onClick={() => {
                state.setWithdrawArmed(null);
                state.setEdit({ replyId, text: reply.text });
              }}
              className={linkClasses}
            >
              Edit
            </button>
          ) : null}
          {mayWithdraw ? (
            <button
              type="button"
              data-dm-reply-withdraw={replyId}
              aria-label="Withdraw your reply"
              onClick={() => {
                state.setEdit(null);
                state.setWithdrawArmed(replyId);
              }}
              className={linkClasses}
            >
              Withdraw
            </button>
          ) : null}
        </div>
      )}
    </>
  );
}

function ReplyItem(props: OwnReplyProps & { reply: MarkerReply; now: number }): JSX.Element {
  const { reply, now } = props;
  // #765: the reply's OWN stamp, through the shared formatter.
  const who = markerProvenance(reply);
  return (
    <li className="mt-2 border-l-2 border-zinc-100 pl-3">
      {/* Reply headline: the same treatment as the chip's, one size down. */}
      <div className="flex items-center gap-1.5">
        <ChipAvatar
          author={reply.author}
          principalId={reply.principalId}
          principalKind={reply.principalKind}
          size={20}
        />
        {who.subjectKind === "none" ? (
          <span data-dm-unattributed="" className="truncate text-xs text-zinc-500">
            {who.subject}
          </span>
        ) : (
          <span className="truncate text-xs font-semibold text-zinc-800" title={who.subject}>
            {who.subject}
          </span>
        )}
        {who.subjectKind === "none" ? null : (
          <ChipKindBadge principalId={reply.principalId} principalKind={reply.principalKind} />
        )}
        <ChipTime at={reply.timestamp} now={now} />
      </div>
      {/* #1188: the body, with Edit / Withdraw on the viewer's own reply. A
          reply in the thread is never the answer — the chip draws that in
          its own block. */}
      <ReplyBody {...props} isAnswer={false} bodyClassName="mt-1 text-xs text-zinc-600" />
      {/* Mention chips: display/routing hints only — never a security boundary */}
      {reply.mentions !== undefined && reply.mentions.length > 0 ? (
        <p className="mt-1 flex flex-wrap gap-1" aria-label="Mentions">
          {reply.mentions.map((ref) => (
            <MentionChip
              key={ref.principalId ?? ref.name}
              mention={ref}
              size="reply"
            />
          ))}
        </p>
      ) : null}
    </li>
  );
}

/**
 * A resolved thread, collapsed to one dimmed action-free line for the panel's
 * "Resolved (N)" disclosure (the board's `.rres` row).
 *
 * Exported from THIS module rather than the panel's because the avatar, the
 * name rule (no author hint reads a muted "Unattributed", #765) and the relative
 * clock are the chip's own vocabulary — a second implementation would drift
 * the moment one of them changed.
 *
 * #406 P1: ONE action, and only when the host hands over `onReopen` — the row
 * stays action-free everywhere else (ADR-007: never a disabled control). The
 * row was the only place a desktop reader could SEE a resolved thread and the
 * only place they could not act on one, so "resolve cannot be undone" outlived
 * the chip's own 5-second Undo strip. Reopen is that second door.
 */
export function ResolvedThreadRow(props: {
  marker: Annotation;
  now?: number;
  onReopen?: (markerId: string) => void;
  /**
   * #1188: expand this resolved, ANSWERED question into a full chip in place
   * so the reader can reply on it. Absent → no Reply button (ADR-007).
   */
  onExpandReply?: (markerId: string) => void;
}): JSX.Element {
  const { marker, onReopen, onExpandReply } = props;
  const now = props.now ?? Date.now();
  // #765: "Unattributed", muted, when the stamp has no name — never blank.
  const who = markerProvenance(marker);
  const firstLine = firstNonEmptyLine(chipBodyText(marker));
  const answer = questionAnswer(marker);
  const line = (
    <>
      <ChipAvatar
        author={marker.author}
        principalId={marker.principalId}
        principalKind={marker.principalKind}
        size={20}
      />
      {who.subjectKind === "none" ? (
        <span data-dm-unattributed="" className="shrink-0">
          {who.subject}
        </span>
      ) : (
        <span className="shrink-0 font-semibold">{who.subject}</span>
      )}
      {/* `min-w-0` so `truncate` actually ellipses: a flex item's default
          min-width is its content, which would push the time and the Reopen
          button out of a w-80 panel instead of shortening this line. */}
      <span className="min-w-0 truncate">{firstLine}</span>
      <ChipTime at={marker.timestamp} now={now} />
      {onReopen !== undefined ? (
        <button
          type="button"
          data-dm-resolved-reopen={marker.id}
          /* The visible word is "Reopen" for every row, so the accessible name
             has to say WHICH thread — a screen reader hearing eight identical
             "Reopen" buttons in one disclosure cannot choose between them.
             An image-only body yields an empty first line; "thread" is the
             honest fallback rather than a name ending in nothing. */
          aria-label={`Reopen ${reopenLabelHint(firstLine)}`}
          onClick={() => onReopen(marker.id)}
          className="ml-auto shrink-0 rounded text-[12px] font-medium text-zinc-500 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
        >
          Reopen
        </button>
      ) : null}
    </>
  );
  if (answer === null) {
    return (
      <div
        data-dm-resolved-row={marker.id}
        className="flex items-center gap-[7px] px-0.5 py-1.5 text-xs text-zinc-500"
      >
        {line}
      </div>
    );
  }
  // #1188: an answered question's row carries a second line — the answer's
  // first line, who gave it and when — and, where the host can expand the
  // thread, a Reply that does so.
  const answerFirstLine = firstNonEmptyLine(answer.reply.text);
  const answerer = markerProvenance(answer.reply).subject;
  // #1286: and a third — the answer's "because…" line (everything after the
  // choice, `composeChoiceAnswer`'s `label + "\n\n" + line`, joined to one
  // line), plus a count of the thread's other replies. The server keeps the
  // answer LAST, so a follow-up reply on the resolved question sits before it
  // and the row was the one place it never showed.
  const because = answerRest(answer.reply.text);
  const others = marker.replies.length - 1;
  return (
    <div data-dm-resolved-row={marker.id} className="px-0.5 py-1.5 text-xs text-zinc-500">
      <div className="flex items-center gap-[7px]">{line}</div>
      <div
        data-dm-resolved-answer={marker.id}
        className="mt-1 flex items-center gap-[7px] pl-[27px]"
      >
        <span className="min-w-0 truncate">{`${answerFirstLine} — ${answerer}`}</span>
        <ChipTime at={answer.reply.timestamp} now={now} />
        {onExpandReply !== undefined ? (
          <button
            type="button"
            data-dm-resolved-reply={marker.id}
            aria-label={`Reply to ${reopenLabelHint(firstLine)}`}
            onClick={() => onExpandReply(marker.id)}
            className="ml-auto shrink-0 rounded text-[12px] font-medium text-zinc-500 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            Reply
          </button>
        ) : null}
      </div>
      {because === "" && others === 0 ? null : (
        <div className="mt-0.5 flex items-center gap-[7px] pl-[27px]">
          {because === "" ? null : (
            <span data-dm-resolved-because={marker.id} className="min-w-0 truncate">
              {because}
            </span>
          )}
          {others === 0 ? null : (
            <span data-dm-resolved-more={marker.id} className="ml-auto shrink-0">
              {`${others} more repl${others === 1 ? "y" : "ies"}`}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * #1286: a body's text after its first non-blank line, joined to one line
 * with single spaces; "" when there is nothing after it.
 */
function answerRest(text: string): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return lines.slice(1).join(" ");
}

/** The first non-blank line of a body, trimmed; "" when there is none. */
function firstNonEmptyLine(text: string): string {
  return (
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ?? ""
  );
}

/** The first few words of a resolved thread, for the Reopen button's name. */
function reopenLabelHint(firstLine: string): string {
  const words = firstLine.split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return "thread";
  return words.slice(0, 5).join(" ");
}

/**
 * Issue #501: memoized. DocumentView re-renders on every keystroke, and with
 * the comments panel open that re-rendered every chip — and, through it, every
 * body and reply's markdown pipeline. Default SHALLOW compare, deliberately no
 * custom comparator: every prop that changes the output (marker, selected,
 * flashed, busy, refusal, the handlers' presence, participants, self, now…)
 * is a prop, so a real change still re-renders. The host's half of the bargain
 * is passing stable identities — DocumentView's `chipStableHandlers`.
 */
export const AnnotationChip = memo(AnnotationChipImpl);

function AnnotationChipImpl(props: {
  marker: Annotation;
  /**
   * Submit a reply. Returns a Promise so the chip can clear its compose
   * surface only after the op resolves successfully (never on failure).
   * Text is preserved for correction on any non-200 outcome.
   */
  onReply?: (markerId: string, text: string, mentions: PrincipalRef[]) => Promise<void>;
  /**
   * #1188: mount with the Reply composer already open. The Resolved
   * disclosure's Reply expands an answered question into this chip; the
   * reader asked to reply, so the composer is what they land on — not a
   * second Reply button. Ignored when there is no `onReply`.
   */
  openReplyOnMount?: boolean;
  /**
   * #1188: edit the viewer's OWN reply (by its `id`). Offered only on a reply
   * that carries an id and names the viewer (`self`). Resolves on success; a
   * rejection keeps the edited text for correction. Absent → no Edit.
   */
  onEditReply?: (markerId: string, replyId: string, text: string, mentions: PrincipalRef[]) => Promise<void>;
  /**
   * #1188: withdraw the viewer's OWN reply, after one inline "Remove / Keep"
   * step. Withdrawing a resolved question's answer reopens it (server side).
   * Absent → no Withdraw.
   */
  onWithdrawReply?: (markerId: string, replyId: string) => Promise<void>;
  onResolve?: (markerId: string) => void;
  /**
   * question-markers D2: **answer** a question — one op that appends the reply
   * AND sets `status:"resolved"`. The reply text IS the answer; choosing one of
   * `payload.options` answers with that label (plain reply text, no new key).
   * `mentions` is omitted on the option-button path (a label carries none) and
   * carries the composer's extracted refs on the typed path.
   *
   * Absent → no Answer control and no option buttons are rendered (never a
   * disabled one: "this surface doesn't offer it" ≠ "temporarily unavailable").
   */
  onAnswer?: (markerId: string, text: string, mentions?: PrincipalRef[]) => void | Promise<void>;
  /**
   * question-markers D2: reopen a resolved question ("that answer didn't settle
   * it"). Also the UNDO arm of one-click resolve (#406): the "Resolved · Undo"
   * strip calls it. Absent → neither is offered.
   */
  onReopen?: (markerId: string) => void;
  /**
   * P1-4/P1-5: accept/reject a suggestion marker. Accept is the chip's PRIMARY
   * for a suggestion; Reject (#762) is a SECONDARY button beside it on the
   * card — never a "⋯" row. When `marker.orphaned === true` or
   * `marker.payloadInvalid === true` Accept can never succeed, so (#447)
   * Accept is not drawn and Reject becomes the card's primary button instead.
   * Without `onReject` a stale suggestion keeps the disabled Accept and its
   * visible reason.
   *
   * #1171: every Reject control ARMS an inline reason step
   * (`RejectReasonForm`); `onReject` fires only from its confirm, with the
   * trimmed optional reason (absent when the box was left blank).
   */
  onAccept?: (markerId: string) => void | Promise<void>;
  /** #741 D12: on a signed document, the one line Accept's confirm carries —
   *  "Accepting will put 2 approvals out of date." No extra click. */
  acceptStalesLine?: string | null;
  onReject?: (markerId: string, reason?: string) => void | Promise<void>;
  /**
   * Participants for @-mention typeahead in the reply composer and for the
   * Assign popover's candidate list. Display/routing hints only.
   */
  participants?: PrincipalRef[];
  /**
   * Assign/unassign the marker. `null` clears the assignee. When absent the
   * Assign affordance is not rendered.
   */
  onAssign?: (markerId: string, assignee: PrincipalRef | null) => void;
  /**
   * Phase 4: remove this question's human requirement (`requires: null`).
   * Offered only on a marker that carries one, and only to a viewer the
   * server lets lower it — an editor (`canEdit === true`) or the marker's
   * creator. Absent → no "Remove requirement" row.
   */
  onRemoveRequirement?: (markerId: string) => void;
  /**
   * Issue #471 D5: the viewer holds `edit` — the editor half of the right to
   * re-address this marker. The one-click re-send of a name-only assignee is
   * offered to the marker's author or an editor, NOT to everyone holding
   * `onAssign`: a plain commenter's re-address is refused `not_addressee`.
   */
  canEdit?: boolean;
  /**
   * Issue #471 D3: the mentionables roster reported itself incomplete — the
   * re-send then demands an exact full-name match.
   */
  rosterPartial?: boolean;
  /** True when a marker op targeting this chip is currently in flight. */
  busy?: boolean;
  /**
   * WEB-011: 1-based display number matching the body marker. When provided,
   * renders a small number badge in the chip header.
   */
  chipNumber?: number;
  /**
   * WEB-011: called when the user activates the chip header (click or Enter)
   * to navigate to the body marker (chip→marker direction).
   */
  onChipActivate?: (markerId: string) => void;
  /**
   * WEB-011: true for one render cycle to flash the chip when a body marker
   * button was clicked (marker→chip direction). Parent manages the lifecycle.
   */
  flashed?: boolean;
  /**
   * Comment deep-link (produce side): copy a shareable
   * `?openWs=&doc=&marker=<id>` URL addressing this annotation.
   *
   * A CALLBACK, not a `ws`/`docPath` pair, on purpose: the chip has no
   * business knowing the URL shape. OPTIONAL so the many suites that render
   * AnnotationChip directly keep passing — where it is absent the affordance
   * is simply NOT RENDERED, never rendered disabled (ADR-007).
   */
  onCopyLink?: (markerId: string) => void;
  /**
   * #406: the clock this chip renders its relative times from. Defaults to
   * `Date.now()` at render; a caller that renders a LIST should pass one
   * shared value so every row agrees, and a test should pass a fixed one.
   */
  now?: number;
  /**
   * #406: the signed-in principal, used ONLY to say "assigned to you" on the
   * assignee line. Never a permission input — every gate on this card is the
   * presence or absence of a handler the host chose to pass.
   */
  self?: CurrentPrincipal | null;
  /** #406: reserved for the panel's denser layout. Currently advisory. */
  compact?: boolean;
  /**
   * #406 Phase 2: this chip is the FOCUSED thread — the one whose anchor the
   * document is painting. A pure presentation flag: it changes the card's
   * surface and nothing else, and it is never a permission or an ordering
   * input.
   *
   * The selected surface REPLACES the default one rather than layering over
   * it. `bg-blue-50 border-blue-200` appended after `bg-white
   * border-zinc-200` would be two utilities of the same property in the same
   * Tailwind layer, which is a coin flip on emitted order — the same trap
   * AGENTS.md documents for `hidden` beside `flex`.
   */
  selected?: boolean;
  /**
   * Issue #445: why the last write made from THIS card was refused, in the
   * shared failure helper's words (`markerRefusalMessage`) — rendered under
   * the card, next to the control that was clicked, rather than as a generic
   * banner at the top of the document with the server's reason dropped.
   */
  refusal?: string | null;
  /**
   * #762: the host document is in `code` mode, so the suggestion's "Show full
   * change" dialog opens on its Source view (the exact bytes) rather than
   * Rendered. A presentation default only — the card itself is always
   * Rendered, and nothing here writes.
   */
  preferSource?: boolean;
  /**
   * #1172 Unit 3: this suggestion's table view (header, − row, + row), from
   * `tableSuggestionViews` over the read its offsets index. Absent or null
   * draws the ordinary lanes. A memoized chip re-renders only when it changes.
   */
  suggestionTable?: TableSuggestionView | null;
  /**
   * #741 D14: loads the comment's stamped version and the document now, for
   * **See what changed** on a comment whose paragraph moved. Absent (a host
   * with no version reads, the guest page) ⇒ the line shows without the link.
   * Must be identity-stable, like every handler here (the chip is memoized).
   */
  onLoadContextCompare?: LoadContextCompare;
}): JSX.Element {
  const {
    marker,
    onReply,
    onEditReply,
    onWithdrawReply,
    onResolve,
    onAnswer,
    onReopen,
    onAccept,
    acceptStalesLine = null,
    onReject,
    participants = [],
    onAssign,
    busy = false,
    chipNumber,
    onChipActivate,
    flashed = false,
    onCopyLink,
    self = null,
  } = props;
  const label = annotationChipLabel(marker);
  const bodyText = chipBodyText(marker);
  const nowFallbackRef = useRef<number | null>(null);
  if (nowFallbackRef.current === null) nowFallbackRef.current = Date.now();
  const now = props.now ?? nowFallbackRef.current;

  // Inline compose state. ONE textarea, two modes: which trigger armed it
  // decides which callback Send calls ("reply" appends and leaves the marker
  // open; "answer" appends AND resolves — question-markers D2). null = closed.
  const [composeMode, setComposeMode] = useState<"reply" | "answer" | null>(
    props.openReplyOnMount === true && onReply !== undefined ? "reply" : null
  );
  const [replyText, setReplyText] = useState("");
  // #1247: the Reply / Answer box takes focus when it OPENS (a click, or
  // `openReplyOnMount`), as the top-level Comment composer does. Keyed on the
  // opening, never on every textarea mount: `busy` is panel-wide, so another
  // thread's op unmounts and remounts an open composer, and a mount focus
  // would pull the caret out of the editor or the other thread. An opening
  // while `busy` hides the box (the Resolved row's Reply is not gated on it)
  // stays owed until the box first draws, then is spent.
  const composeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const composeFocusOwedRef = useRef(false);
  useEffect(() => {
    composeFocusOwedRef.current = composeMode !== null;
  }, [composeMode]);
  useEffect(() => {
    if (!composeFocusOwedRef.current || busy) return;
    const input = composeInputRef.current;
    if (input === null) return;
    composeFocusOwedRef.current = false;
    input.focus();
  }, [composeMode, busy]);

  // #1188: own-reply Edit / Withdraw — one reply at a time, chip-wide.
  const [replyEdit, setReplyEdit] = useState<{ replyId: string; text: string } | null>(null);
  const [withdrawArmed, setWithdrawArmed] = useState<string | null>(null);
  // A reply that is gone (withdrawn elsewhere, then refreshed in) takes its
  // open edit or Remove step with it — neither could ever succeed.
  const replyIdsKey = marker.replies.map((r) => r.id ?? "").join("\u0000");
  useEffect(() => {
    const live = new Set(marker.replies.map((r) => r.id));
    setReplyEdit((cur) => (cur !== null && !live.has(cur.replyId) ? null : cur));
    setWithdrawArmed((cur) => (cur !== null && !live.has(cur) ? null : cur));
  }, [replyIdsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const ownReply: OwnReplyProps = {
    markerId: marker.id,
    self,
    busy,
    participants,
    onEdit: onEditReply,
    onWithdraw: onWithdrawReply,
    state: {
      edit: replyEdit,
      withdrawArmed,
      setEdit: setReplyEdit,
      setWithdrawArmed,
    },
  };

  // Accept two-step confirm state (P1-4/P1-5): accepting rewrites prose.
  // Resolve lost its confirm to an Undo.
  const [acceptArmed, setAcceptArmed] = useState(false);
  // #1171: Reject arms an inline step with an optional reason the suggester
  // reads (and History keeps). Mutually exclusive with `acceptArmed`.
  const [rejectArmed, setRejectArmed] = useState(false);

  // #1173: the optional "Because…" line typed BEFORE a choice click. The
  // click stays ONE click; the line rides on it as `label\n\nline`.
  const [because, setBecause] = useState("");
  const becauseRef = useRef<HTMLDivElement | null>(null);
  // MentionTextarea takes no placeholder prop; stamp it on the one textarea
  // inside the wrapper. React never manages this attribute, so it sticks.
  useEffect(() => {
    becauseRef.current
      ?.querySelector("textarea")
      ?.setAttribute("placeholder", "Because… (optional)");
  });

  // "⋯" menu and the Assign popover it opens.
  const [menuOpen, setMenuOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);

  // One-click resolve: the op fires immediately and this strip offers Undo for
  // RESOLVE_UNDO_MS. Local state — the host re-renders (or drops) the chip on
  // its own schedule and the strip must not depend on that having happened.
  const [undoOffered, setUndoOffered] = useState(false);
  useEffect(() => {
    if (!undoOffered) return;
    const t = setTimeout(() => setUndoOffered(false), RESOLVE_UNDO_MS);
    return () => clearTimeout(t);
  }, [undoOffered]);

  // Pop-out (read-at-reading-width) open state. Local to the chip: the pop-out
  // is a presentation of THIS chip's thread and owns no data of its own.
  const [popoutOpen, setPopoutOpen] = useState(false);

  // question-markers D2: a resolved question says what actually happened.
  // The "by" name is the LAST reply's author — a display hint only.
  const resolution = questionResolutionWord(marker);
  const lastReply = marker.replies.at(-1);
  const statusMarkText =
    resolution === "answered"
      ? lastReply !== undefined && lastReply.author !== null && lastReply.author !== ""
        ? // Phase 4: the shared byline — an agent's answer says so, and whom
          // it answered for. A blank author keeps the bare "Answered".
          decisionByline("answered", {
            name: lastReply.author,
            ...(lastReply.principalKind !== undefined ? { principalKind: lastReply.principalKind } : {}),
            onBehalfOf: lastReply.onBehalfOf ?? null,
          })
        : "Answered"
      : resolution === "dismissed"
        ? "Dismissed"
        : marker.status;

  // #1188: a resolved question's answer (its last reply), or null.
  const answer = questionAnswer(marker);
  // The answer as its own block — not while the Resolve Undo strip shows,
  // when the reply stays in the thread instead (never drawn nowhere).
  const answerBlock = undoOffered ? null : answer;

  // Reply affordance: open comments/questions/suggestions with an onReply
  // handler. Replies work server-side for any marker type (P1-4).
  // #1188: an ANSWERED question keeps Reply (the server inserts the reply
  // before the answer, so it stays answered — a dismissed question does
  // not), and an orphaned comment or question keeps Reply too: the
  // discussion outlives its anchor. An orphaned suggestion is unchanged.
  const canReply =
    (marker.type === "comment" || marker.type === "question" || marker.type === "suggestion") &&
    (marker.status === "open" || answer !== null) &&
    (marker.orphaned !== true || marker.type === "comment" || marker.type === "question") &&
    onReply !== undefined;

  // Issue #1168: closing an ADDRESSED thread (an assignee, or an envelope
  // mention of another human) is its parties' right or an editor's — the
  // door's `closeRightAdmitsCaller` ORed with `edit`. A card that offered
  // Answer/Resolve outside that rule handed the viewer a `not_addressee`
  // refusal. With no known viewer (`self` unset — older hosts, tests) the
  // card cannot judge, so nothing is gated; an unaddressed thread keeps the
  // plain comment rule (the predicate admits everyone there).
  const mayClose =
    self === undefined ||
    self === null ||
    props.canEdit !== false ||
    closeRightAdmitsCaller(marker, principalIds(self));

  // Answer affordance (question-markers D2/D5): open, non-orphaned questions
  // with an onAnswer handler. Same orphaned gate as Reply — an answer IS a
  // reply (plus a resolve), so it cannot be written against a lost anchor.
  // Answer closes the question, so it follows the door's close-right
  // (`mayClose`, #1168); the choice buttons key on this same gate.
  const canAnswer =
    marker.type === "question" &&
    marker.status === "open" &&
    marker.orphaned !== true &&
    onAnswer !== undefined &&
    mayClose;

  // The question's own choices (payload.options). Defensive: the payload is
  // parsed bytes, so anything non-string or blank is dropped rather than
  // rendered as an empty button. Rendered only where they can be ACTED on.
  const rawOptions =
    marker.type === "question" ? (marker.payload as { options?: unknown }).options : undefined;
  const questionOptions = Array.isArray(rawOptions)
    ? rawOptions.filter((o): o is string => typeof o === "string" && o.trim() !== "")
    : [];

  // "⋯" menu gating. Each row is present exactly when the host handed us the
  // handler that makes it real — never rendered disabled (ADR-007).
  const canResolve =
    (marker.type === "comment" || marker.type === "question") &&
    marker.status === "open" &&
    onResolve !== undefined &&
    mayClose;
  const canReopen = marker.status === "resolved" && onReopen !== undefined;
  // Issue #652: accept and reject are `edit`-rated writes (`marker_decide`
  // on the server). A host that knows the viewer holds LESS than edit says so
  // through `canEdit: false`, and neither verb is drawn — not disabled, absent
  // — so a Suggest grantee or a Reviewer seat is never handed a primary button
  // whose only outcome is a 403 and a `share.grant_denied` audit row. Absent
  // `canEdit` (the phone, older hosts, tests) keeps the handlers as they came.
  const belowEdit = props.canEdit === false;
  const canReject = marker.type === "suggestion" && onReject !== undefined && !belowEdit;
  // An approval_request's addressee cannot be patched at all (the engine
  // answers 400 — cancel and re-ask instead), so no Assign there.
  const canAssign = onAssign !== undefined && marker.type !== "approval_request";
  // Phase 4: the stored requirement narrows who Assign may offer — the
  // engine 400s an agent (or, under `addressee`, nobody / a name-only ref).
  const storedRequirement = storedChipRequirement(marker);
  const assignCandidates =
    storedRequirement === undefined
      ? participants
      : participants.filter((person) => assigneeAllowedByRequirement(storedRequirement, person));
  const allowUnassign = assigneeAllowedByRequirement(storedRequirement, null);

  // Accept: the suggestion's PRIMARY. Blocked when the anchor is gone
  // (orphaned) OR the stored payload can never be applied (payloadInvalid) —
  // either would fail on the server. Reject is unaffected by both.
  const canAccept = marker.type === "suggestion" && onAccept !== undefined && !belowEdit;
  const acceptDisabled = marker.orphaned === true || marker.payloadInvalid === true;

  // #447: a stale suggestion's staleness notice says it "can only be
  // rejected" — so the primary slot holds Reject there, not a dead Accept.
  // Only the STALENESS flags promote it; transient disablement (dirty buffer,
  // editing locked, posting) reaches the chip as an absent `onReject`
  // (`canReject` false) and `busy` hides the action row, so neither can.
  const rejectIsPrimary = acceptDisabled && canReject;

  // #762: Reject is ON THE CARD for every caller the "⋯" row used to reach
  // (`canReject` is the same gate), as the primary (#447) or as the
  // secondary beside Accept. The menu repeats it only where the card cannot
  // draw it — a non-open suggestion, which has no action row.
  const rejectOnCard = canReject && marker.status === "open";

  // The armed reason step DISARMS when its gate drops. Edit mode withdraws
  // `onReject` while the buffer is dirty (and `busy` hides the step); keeping
  // `rejectArmed` true across that gap would remount a fresh form when the
  // gate returns (autosave lands), and its mount focus would pull the caret
  // out of the editor mid-typing. Disarmed, the step only ever mounts from
  // the user's own arming click.
  useEffect(() => {
    if (!canReject || busy) setRejectArmed(false);
  }, [canReject, busy]);

  // The ONE primary verb, by type × handlers (the board's `primaryFor`).
  type Primary = "Accept" | "Reject" | "Answer" | "Reply" | null;
  const primary: Primary =
    marker.status !== "open"
      ? null
      : marker.type === "suggestion"
        ? rejectIsPrimary
          ? "Reject"
          : canAccept
          ? "Accept"
          : canReply
            ? "Reply"
            : null
        : canAnswer
          ? "Answer"
          : canReply
            ? "Reply"
            : null;

  const assignedTo = marker.assignedTo;
  // Issue #433: "assigned to you" is the DOOR's claim — the ref names this
  // person by id — never a display-name match. A name-only addressee can
  // answer nothing (the close/decide rights refuse it), so it is shown as
  // not linked, and the people who can fix it (the asker, or whoever may
  // re-assign it) are told how.
  const assignedToSelf = assignedTo !== undefined && makeIsAddressee(self ?? null)(assignedTo);
  const assigneeUnlinked = assignedTo !== undefined && isUnlinkedAddressee(assignedTo);
  const askedByViewer =
    self !== undefined &&
    self !== null &&
    typeof marker.principalId === "string" &&
    marker.principalId !== "" &&
    refNamesCaller({ principalId: marker.principalId }, principalIds(self));
  const showUnlinkedHint =
    assigneeUnlinked && marker.status === "open" && (askedByViewer || canAssign);
  // Issue #471 D5: when the name now resolves to exactly one listed person
  // with an account, the fix is one click — an ordinary, attributed assign
  // PATCH through the same `onAssign` the Assign picker uses. Offered only
  // where that picker is (`canAssign`); nothing re-addresses on its own.
  //
  // Who: the marker's author or an editor — the door's re-address right.
  // `onAssign` alone is not it (any commenter holds that control). To whom:
  // never the viewer themself.
  const selfIds = self !== null ? principalIds(self) : null;
  const resendTo =
    showUnlinkedHint && canAssign && (askedByViewer || props.canEdit === true)
      ? resendTarget(assignedTo, assignCandidates.filter((person) => mentionableAvailability(person).assignable), {
          exclude: (ref) => selfIds !== null && refNamesCaller(ref, selfIds),
          exactOnly: props.rosterPartial === true,
        })
      : null;
  // Phase 4: lowering a requirement is an editor's or the creator's act (the
  // server's marker gate answers anyone else `capability_too_low`).
  const canRemoveRequirement =
    props.onRemoveRequirement !== undefined &&
    storedRequirement !== undefined &&
    (props.canEdit === true || askedByViewer);

  // Held from the click until the refreshed marker arrives (its assignee then
  // names the account and the button is gone), so a second click cannot race
  // the first. A refused write releases it.
  const [resendSent, setResendSent] = useState(false);
  useEffect(() => {
    if (props.refusal !== undefined && props.refusal !== null && props.refusal !== "") {
      setResendSent(false);
    }
  }, [props.refusal]);
  const resendHintId = `${useId()}-resend-hint`;

  // #765: the marker's recorded actor and kind, from the one formatter the
  // phone and list surfaces share. Never "on behalf of" (a marker holds no
  // delegation evidence) and never a human for an agent stamp.
  const who = markerProvenance(marker);
  const verb = chipVerbPhrase(marker);
  // "Copy author ID" fallback (#765): only when the name is missing and an id
  // was recorded. A denied clipboard shows the id, selected, beside the name.
  const [authorIdShown, setAuthorIdShown] = useState(false);
  const authorIdRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!authorIdShown || authorIdRef.current === null) return;
    try {
      window.getSelection()?.selectAllChildren(authorIdRef.current);
    } catch {
      /* selection is best-effort */
    }
  }, [authorIdShown]);

  // WEB-011: flash ring class applied for one render cycle when a body marker
  // was clicked (marker→chip navigation).
  const flashClasses = flashed ? " ring-2 ring-blue-400 ring-offset-1" : "";

  // #406: the board's `.tc.sel`. Built as ONE pair so the default and the
  // selected surface can never both be emitted — see the prop's doc comment.
  // The attribute is ABSENT when unselected, never "false": a hook that is
  // present-and-false is one every selector has to spell out, and one a test
  // can pass by accident.
  const selected = props.selected === true;
  const surfaceClasses = selected ? "border-blue-200 bg-blue-50" : "border-zinc-200 bg-white";

  // #1168: an overlay drawn from this card is open (see the <li> below).
  // #1188: an own-reply edit carries a mention list too.
  const overlayOpen = composeMode !== null || menuOpen || assignOpen || replyEdit !== null;

  function closeMenu(): void {
    setMenuOpen(false);
    menuButtonRef.current?.focus();
  }

  // #762: a suggestion's reason, or null when there is none to show. Only
  // used to decide whether the reason slot exists at all (a slot with
  // nothing to show is omitted, never left empty).
  const suggestionReason = marker.type === "suggestion" ? reasonText(marker) : null;

  // "Show full change" — the card's change is a summary by design. Offered on
  // EVERY suggestion (clipped or not) and drawn once, at the change's foot.
  // Opening it is view state only: no request, no buffer dispatch.
  const showFullChange: ReactNode =
    marker.type === "suggestion" ? (
      <button
        type="button"
        data-dm-show-full-change={marker.id}
        onClick={() => setPopoutOpen(true)}
        className="dm-hit-target rounded text-xs font-semibold text-blue-700 hover:text-blue-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
      >
        Show full change
      </button>
    ) : null;

  // Mentions + replies. Where they go depends on the type (THREAD in the
  // header comment), so they are built once here.
  const thread: ReactNode = (
    <>
      {/* Mention chips: display/routing hints only — never a security boundary */}
      {marker.mentions !== undefined && marker.mentions.length > 0 ? (
        <p className="mt-1 flex flex-wrap gap-1" aria-label="Mentions">
          {marker.mentions.map((ref) => (
            <MentionChip
              key={ref.principalId ?? ref.name}
              mention={ref}
              size="marker"
            />
          ))}
        </p>
      ) : null}

      {/* Replies */}
      {/* #1188: a resolved question's answer is drawn in its own block
          beside the resolved mark, so the thread skips it (never twice).
          Each reply keeps its ORIGINAL index for its key. */}
      {marker.replies.length > (answerBlock !== null ? 1 : 0) ? (
        <ul role="list" aria-label="Replies" className="mt-3">
          {marker.replies.map((reply, index) =>
            answerBlock !== null && index === answerBlock.index ? null : (
              /* Use index for key to handle duplicate reply ids gracefully */
              <ReplyItem key={reply.id ?? index} reply={reply} now={now} {...ownReply} />
            )
          )}
        </ul>
      ) : null}
    </>
  );

  const menuItemClasses =
    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

  return (
    <li
      role="listitem"
      aria-label={label}
      data-dm-marker-id={marker.id}
      data-dm-chip-number={chipNumber}
      data-dm-splice-offset={marker.spliceByteOffset}
      data-dm-chip-selected={selected ? "true" : undefined}
      data-dm-chip-overlay-open={overlayOpen ? "true" : undefined}
      /* #1168: `content-visibility:auto` implies paint containment, which
         clips anything drawn past the card's box — the "⋯" and Assign
         popovers and the composer's mention list. It is dropped while any of
         the three is open and restored at rest. */
      className={`rounded-xl border ${surfaceClasses} p-3${overlayOpen ? "" : " [content-visibility:auto]"}${flashClasses}`}
    >
      {/* ---------------------------------------------------------------- */}
      {/* HEADLINE — two rows (#651)                                        */}
      {/* ---------------------------------------------------------------- */}
      {/* Row one is WHO (name, AI/guest badge, "⋯"); row two is WHAT and
          WHEN (verb phrase, relative time). One row used to hold all six, and
          in a rail whose width does not grow with the window the two
          `truncate`s split what was left: "sasha.h.harper+dr… sugge…" at
          1920px. The rail's width is shared by every tab and every breakpoint,
          so the header makes room by wrapping, not by widening the rail.
          The number badge and the avatar sit at the top of the left column so
          row two lines up under the name. */}
      <div data-dm-chip-headline className="flex items-start gap-1.5">
        {/* WEB-011: number badge — matches the body marker number. Kept (and
            shrunk to 18px): `marker-body-layer`'s numbering reads
            `data-dm-chip-number` off this chip and its nav button. `mt-[3px]`
            centres it on the 24px avatar and name row beside it. */}
        {chipNumber !== undefined ? (
          <button
            type="button"
            aria-label={`Navigate to comment ${chipNumber} in document`}
            data-dm-chip-nav-btn={chipNumber}
            onClick={() => onChipActivate?.(marker.id)}
            className={[
              "mt-[3px] inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full",
              "text-[10px] font-bold border cursor-pointer",
              "focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1",
              marker.status === "resolved"
                ? "border-emerald-400 bg-emerald-50 text-emerald-700 focus-visible:ring-emerald-500"
                : "border-amber-400 bg-amber-50 text-amber-700 focus-visible:ring-amber-500",
            ].join(" ")}
          >
            {chipNumber}
          </button>
        ) : null}

        {/* Avatar: absent when the marker carries no author — a missing
            attribution is a fact about the record, not a person to draw. The
            name slot then reads a muted "Unattributed" (#765, fixture U). */}
        <ChipAvatar
          author={marker.author}
          principalId={marker.principalId}
          principalKind={marker.principalKind}
        />

        <div className="min-w-0 flex-1">
          {/* Row one — WHO. The name keeps its `truncate` for the one case
              where it cannot fit even on a row of its own (a long email
              address), and keeps its title so the full value is a hover
              away. It is the only thing on this row that gives way. */}
          <div data-dm-chip-headline-who className="flex min-h-6 items-center gap-1.5">
            {who.subjectKind === "none" ? (
              <span
                data-dm-chip-author
                data-dm-unattributed=""
                className="min-w-0 truncate text-[13px] text-zinc-500"
              >
                {who.subject}
              </span>
            ) : (
              <span
                data-dm-chip-author
                className="min-w-0 truncate text-[13px] font-semibold text-zinc-900"
                title={who.subject}
              >
                {who.subject}
              </span>
            )}
            {who.subjectKind === "none" ? null : (
              <ChipKindBadge principalId={marker.principalId} principalKind={marker.principalKind} />
            )}
            {authorIdShown && who.copyId !== undefined ? (
              <span
                ref={authorIdRef}
                data-dm-chip-author-id={marker.id}
                className="min-w-0 break-all font-mono text-[11px] text-zinc-500"
              >
                {who.copyId}
              </span>
            ) : null}

            {/* "⋯": everything that is not the one primary verb. */}
            <span className="relative ml-auto inline-flex shrink-0">
              <button
                ref={menuButtonRef}
                type="button"
                title="Thread actions"
                aria-label="Thread actions"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                data-dm-chip-menu-btn={marker.id}
                onClick={() => {
                  setMenuOpen((v) => !v);
                  setAssignOpen(false);
                }}
                className="inline-flex h-[22px] w-[22px] items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
              >
                {/* Horizontal ellipsis glyph, decorative — the name is on the button. */}
                <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" focusable="false">
                  <circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" />
                  <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
                  <circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" />
                </svg>
              </button>
              {menuOpen ? (
                <div
                  role="menu"
                  aria-label="Thread actions"
                  data-dm-chip-menu={marker.id}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      closeMenu();
                    }
                  }}
                  className="absolute right-0 top-[26px] z-30 min-w-[190px] rounded-xl border border-zinc-200 bg-white p-1.5 shadow-lg"
                >
                  {canResolve ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-dm-chip-resolve={marker.id}
                      onClick={() => {
                        // ONE click. The op fires now; Undo is the safety net.
                        onResolve(marker.id);
                        setUndoOffered(true);
                        closeMenu();
                      }}
                      className={menuItemClasses}
                    >
                      Resolve
                    </button>
                  ) : null}
                  {canReopen ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-dm-chip-reopen={marker.id}
                      onClick={() => {
                        onReopen(marker.id);
                        closeMenu();
                      }}
                      className={menuItemClasses}
                    >
                      Reopen
                    </button>
                  ) : null}
                  {/* #762: not in the menu wherever the card draws it — one
                      Reject control, never two. */}
                  {canReject && !rejectOnCard ? (
                    <button
                      type="button"
                      role="menuitem"
                      aria-label="Reject suggestion"
                      data-dm-chip-reject={marker.id}
                      onClick={() => {
                        // #1171: arms the card's reason step; never fires.
                        closeMenu();
                        setAcceptArmed(false);
                        setRejectArmed(true);
                      }}
                      className={menuItemClasses + " text-red-700 hover:text-red-800"}
                    >
                      Reject
                    </button>
                  ) : null}
                  {canAssign ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-dm-chip-assign={marker.id}
                      onClick={() => {
                        setMenuOpen(false);
                        setAssignOpen(true);
                      }}
                      className={menuItemClasses}
                    >
                      Assign…
                    </button>
                  ) : null}
                  {canRemoveRequirement ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-dm-chip-remove-requirement={marker.id}
                      onClick={() => {
                        props.onRemoveRequirement?.(marker.id);
                        closeMenu();
                      }}
                      className={menuItemClasses}
                    >
                      Remove requirement
                    </button>
                  ) : null}
                  {who.copyId !== undefined ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-dm-chip-copy-author-id={marker.id}
                      onClick={() => {
                        const id = who.copyId;
                        closeMenu();
                        if (id === undefined) return;
                        void copyIdToClipboard(id).then((ok) => {
                          if (!ok) setAuthorIdShown(true);
                        });
                      }}
                      className={menuItemClasses}
                    >
                      Copy author ID
                    </button>
                  ) : null}
                  {onCopyLink !== undefined ? (
                    <button
                      type="button"
                      role="menuitem"
                      // The old header button's accessible name and data hook are
                      // preserved verbatim — the affordance moved, it did not
                      // change identity.
                      aria-label="Copy link to comment"
                      title="Copy link to comment"
                      data-dm-copy-comment-link={marker.id}
                      onClick={() => {
                        onCopyLink(marker.id);
                        closeMenu();
                      }}
                      className={menuItemClasses}
                    >
                      Copy link
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="Expand comment"
                    title="Expand comment"
                    data-dm-expand-comment={marker.id}
                    onClick={() => {
                      setMenuOpen(false);
                      setPopoutOpen(true);
                    }}
                    className={menuItemClasses}
                  >
                    Expand
                  </button>
                </div>
              ) : null}
              {/* Assign popover: the shared AssigneePicker, ANCHORED rather than
                  inline — the chip is a summary and a roster of names is not a
                  summary. Same component the Ask composer uses, so an agent reads
                  as an agent in both places. */}
              {assignOpen && onAssign !== undefined ? (
                <div
                  data-dm-chip-assign-popover={marker.id}
                  className="absolute right-0 top-[26px] z-30 min-w-[210px] rounded-xl border border-zinc-200 bg-white p-2 shadow-lg"
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      setAssignOpen(false);
                    }
                  }}
                >
                  <AssigneePicker
                    participants={assignCandidates}
                    value={assignedTo ?? null}
                    disabled={busy}
                    allowClear={allowUnassign}
                    onChange={(next) => {
                      onAssign(marker.id, next);
                      setAssignOpen(false);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setAssignOpen(false)}
                    className="mt-2 rounded text-xs font-medium text-zinc-500 hover:text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                  >
                    Close
                  </button>
                </div>
              ) : null}
            </span>
          </div>

          {/* Row two — WHAT and WHEN. Never truncated: the verb phrase is at
              most a few words, and if a narrow card cannot hold it beside the
              time the row wraps rather than cutting the words off. The title
              is for the reader who hovers anyway, same as the name's. */}
          {verb !== "" || formatRelativeTime(marker.timestamp, now) !== "" ? (
            <div
              data-dm-chip-headline-what
              className="flex flex-wrap items-baseline gap-x-1.5 leading-4"
            >
              {verb !== "" ? (
                <span data-dm-chip-verb className="text-[11.5px] text-zinc-500" title={verb}>
                  {verb}
                </span>
              ) : null}
              {/* Phase 4: an open question that a person must answer. */}
              <HumanDecisionBadge marker={marker} />
              <ChipTime at={marker.timestamp} now={now} />
            </div>
          ) : null}
        </div>
      </div>

      {/* Assignee: a second quiet line, not a pill in the headline. */}
      {assignedTo !== undefined ? (
        <p
          data-dm-chip-assignee
          className="mt-0.5 flex items-center gap-1 text-[11.5px] text-zinc-500"
          aria-label={`Assigned to ${addresseeLabel(assignedTo)}`}
          {...(assigneeUnlinked ? { "data-dm-chip-assignee-unlinked": "true" } : {})}
        >
          {/* Assignee is a display/routing hint only — never used for logic. */}
          <span aria-hidden="true">→</span> {addresseeLabel(assignedTo)}
          {assignedToSelf ? <span> · assigned to you</span> : null}
          <AuthorKindBadge principalKind={assignedTo.principalKind} />
        </p>
      ) : null}
      {showUnlinkedHint ? (
        <p
          id={resendHintId}
          data-dm-chip-assignee-unlinked-hint
          className="mt-0.5 text-[11.5px] text-amber-700"
        >
          {resendTo !== null ? UNLINKED_ADDRESSEE_RESEND_HINT : UNLINKED_ADDRESSEE_HINT}
        </p>
      ) : null}
      {resendTo !== null && onAssign !== undefined ? (
        <button
          type="button"
          data-dm-chip-resend={marker.id}
          disabled={busy || resendSent}
          title={resendTitle(resendTo, "assignment")}
          aria-describedby={resendHintId}
          onClick={(e) => {
            // The chip header navigates on click; this is not that.
            e.stopPropagation();
            if (resendSent) return;
            setResendSent(true);
            onAssign(marker.id, resendTo);
          }}
          className="mt-1 rounded border border-zinc-300 bg-white px-2 py-0.5 text-[11.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {resendLabel(resendTo)}
        </button>
      ) : null}

      {/* ---------------------------------------------------------------- */}
      {/* QUOTE — two clamped lines behind a rule, no "On:" prefix          */}
      {/* ---------------------------------------------------------------- */}
      {/* #762: a suggestion draws NO quote — its anchor is inside the change
          (the insert's context row, or the − lane). */}
      {marker.anchor !== undefined && marker.type !== "suggestion" ? (
        <p
          data-dm-chip-quote
          className="mt-[7px] border-l-2 border-zinc-200 pl-[9px] text-xs leading-[1.45] text-zinc-500 line-clamp-2"
        >
          {/* Display-only projection (issue #208 part C) cut with the
              composer's 160-char word-boundary rule — the stored anchor stays
              the raw source slice re-anchoring searches for. */}
          {truncateQuoteForDisplay(anchorDisplayText(marker.anchor))}
          {marker.orphaned === true ? (
            <span data-dm-chip-orphaned-note className="ml-1 italic text-zinc-400">
              {/* #1188: a comment or question keeps its thread (and Reply)
                  when its anchor is gone, so the note says what happened
                  rather than implying the thread is lost. */}
              {marker.type === "comment" || marker.type === "question"
                ? "The quoted text has changed"
                : "(text no longer found)"}
            </span>
          ) : null}
        </p>
      ) : null}
      {/* #741 D13: the quote survived, but the paragraph it sits in was edited
          after this comment (or its last reply). The daemon measures it; a
          reply re-measures, which clears the line. */}
      {marker.contextChanged === true && marker.orphaned !== true ? (
        <p data-dm-chip-context-changed className="mt-1 text-xs italic text-amber-700">
          {CONTEXT_CHANGED_LINE}
          {props.onLoadContextCompare !== undefined && contextVersionId(marker) !== null ? (
            <CommentContextCompare
              versionId={contextVersionId(marker)!}
              quote={marker.anchor ?? ""}
              load={props.onLoadContextCompare}
            />
          ) : null}
        </p>
      ) : null}

      {/* ---------------------------------------------------------------- */}
      {/* BODY                                                              */}
      {/* ---------------------------------------------------------------- */}
      {marker.type === "suggestion" ? (
        <>
          {/* REASON (#762 §4.1 slot 2): omitted — never an empty slot — when
              payload.text is absent, not a string, or blank. */}
          {suggestionReason !== null ? (
            <div className="mt-2">
              <SuggestionReason
                marker={marker}
                budget="card"
                surface="desktop"
                mentions={marker.mentions}
              />
            </div>
          ) : null}
          {/* CHANGE (slot 3): whole −/+ lanes at the card budget, with
              "Show full change" at its foot — the one place it is drawn. */}
          <div className="mt-2">
            <SuggestionChange
              marker={marker}
              budget="card"
              surface="desktop"
              footer={showFullChange}
              table={props.suggestionTable ?? null}
            />
          </div>
        </>
      ) : bodyText.length > 0 ? (
        /* Markdown body — a <div>, not a <p>: CommentMarkdown emits block
           elements (p/ul/pre/table) which cannot legally nest inside <p>. */
        <div className="mt-2 text-sm text-zinc-900">
          <CommentMarkdown content={bodyText} mentions={marker.mentions} />
        </div>
      ) : null}

      {/* Mentions and replies sit under the body for every type but a
          suggestion, whose thread follows its actions (#762). */}
      {marker.type !== "suggestion" ? thread : null}

      {/* Busy overlay: announced via aria-live, buttons disabled */}
      {busy ? (
        <p
          role="status"
          aria-live="polite"
          className="mt-2 text-xs text-zinc-500 italic"
        >
          Saving…
        </p>
      ) : null}

      {/* One-click resolve's safety net. */}
      {undoOffered ? (
        <div
          data-dm-resolve-undo={marker.id}
          className="mt-2 flex items-center gap-2 rounded-lg bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-600"
        >
          <span role="status" aria-live="polite">
            Resolved
          </span>
          {onReopen !== undefined ? (
            <>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => {
                  onReopen(marker.id);
                  setUndoOffered(false);
                }}
                className="rounded font-semibold text-blue-700 hover:text-blue-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
              >
                Undo
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {/* A resolved thread rendered through the full chip: a small mark where
          the primary would be, and no primary. */}
      {marker.status === "resolved" && !undoOffered ? (
        <p className="mt-2">
          <span
            data-dm-status-pill={resolution ?? marker.status}
            className="inline-flex items-center rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700"
          >
            {statusMarkText}
          </span>
        </p>
      ) : null}

      {/* #1188: a resolved, answered question shows its ANSWER — the last
          reply's text and when it was given (the pill above says who) — and
          keeps Reply. The thread above skips this reply. */}
      {answerBlock !== null ? (
        <div
          data-dm-question-answer={marker.id}
          className="mt-2 rounded-lg border border-emerald-100 bg-emerald-50/40 px-2.5 py-2"
        >
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-semibold text-emerald-800">Answer</span>
            <ChipTime at={answerBlock.reply.timestamp} now={now} />
          </div>
          <ReplyBody
            {...ownReply}
            reply={answerBlock.reply}
            isAnswer={true}
            bodyClassName="mt-1 text-sm text-zinc-900"
          />
        </div>
      ) : null}
      {answer !== null && canReply && composeMode === null && !busy && !undoOffered ? (
        <div className="mt-2">
          <button
            type="button"
            data-dm-chip-reply={marker.id}
            onClick={() => setComposeMode("reply")}
            className={CANCEL_BUTTON_SM_CLASSES + " h-7"}
          >
            Reply
          </button>
        </div>
      ) : null}

      {/* Choices (question-markers D5): one click = Answer with that label.
          #1173: an optional one-line "Because…" sits above them; a click
          sends `label\n\nline` (composeChoiceAnswer) — still ONE click. */}
      {canAnswer && !busy && questionOptions.length > 0 ? (
        <div className="mt-3">
          <div ref={becauseRef} data-dm-question-because className="mb-2">
            <MentionTextarea
              ariaLabel="Because (optional)"
              value={because}
              onChange={setBecause}
              participants={participants}
              rows={1}
              className="w-full resize-none rounded border border-zinc-200 bg-zinc-50 px-2 py-1 text-xs text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            />
          </div>
          <div className="flex flex-wrap gap-2" aria-label="Answer choices" data-dm-question-options>
            {questionOptions.map((option) => (
              <button
                key={option}
                type="button"
                data-dm-question-option={option}
                aria-label={because.trim() !== "" ? `${option}, with your note` : undefined}
                onClick={() => {
                  const line = because;
                  const mentions =
                    line.trim() !== ""
                      ? extractMentionRefs(line, participants)
                      : undefined;
                  const text = composeChoiceAnswer(option, line);
                  // The line is cleared only once the op resolves: a failure
                  // keeps the typed text (the composer's rule). The host
                  // surfaces the op's error the same way it does for resolve.
                  void Promise.resolve(
                    mentions !== undefined
                      ? onAnswer?.(marker.id, text, mentions)
                      : onAnswer?.(marker.id, text)
                  )
                    .then(() => setBecause(""))
                    .catch(() => {});
                }}
                className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
              >
                {option}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {/* Suggestion staleness notices: kept verbatim — they are the visible
          reason Accept is unavailable (a disabled Accept, or — #447 — the
          Reject that replaced it as the primary). */}
      {marker.type === "suggestion" && !busy ? (
        marker.orphaned === true ? (
          <p className="mt-2 text-xs text-zinc-500" data-dm-suggestion-orphaned-reason>
            The original text has changed
          </p>
        ) : marker.payloadInvalid === true ? (
          <p className="mt-2 text-xs text-zinc-500" data-dm-suggestion-payload-invalid-reason>
            This suggestion&apos;s stored change is malformed — it can only be rejected.
          </p>
        ) : marker.status === "open" && belowEdit ? (
          // Issue #652: the same sentence the pop-out's decide footer prints
          // when it has no handlers — the card says in words why there is no
          // Accept, rather than showing one that cannot succeed.
          <p className="mt-2 text-xs text-zinc-500" data-dm-suggestion-awaiting-editor>
            Only an editor can accept or reject this suggestion.
          </p>
        ) : null
      ) : null}

      {/* ---------------------------------------------------------------- */}
      {/* ACTIONS — exactly one primary, plus the compose surface it opens   */}
      {/* ---------------------------------------------------------------- */}
      {composeMode !== null && !busy ? (
        <div className="mt-3 border-t border-zinc-100 pt-3">
          <MentionTextarea
            ariaLabel={composeMode === "answer" ? "Answer text" : "Reply text"}
            inputRef={composeInputRef}
            value={replyText}
            onChange={setReplyText}
            participants={participants}
            rows={2}
            className="w-full resize-y rounded border border-zinc-200 bg-zinc-50 p-2 text-xs text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          />
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              disabled={replyText.trim() === ""}
              aria-disabled={replyText.trim() === ""}
              onClick={() => {
                if (replyText.trim() === "") return;
                // Only clear the compose form after the op resolves successfully.
                // On any failure (400, 413, 412, transport) replyText stays
                // populated and the surface stays armed so the user can correct
                // and resubmit. Text is NEVER discarded on any non-200 outcome.
                const mentions = extractMentionRefs(replyText, participants);
                const op =
                  composeMode === "answer"
                    ? Promise.resolve(onAnswer?.(marker.id, replyText, mentions))
                    : Promise.resolve(onReply?.(marker.id, replyText, mentions));
                void op
                  .then(() => {
                    setReplyText("");
                    setComposeMode(null);
                  })
                  .catch(() => {
                    // Op failed — keep replyText and composeMode for correction.
                  });
              }}
              className={
                CONFIRM_BUTTON_SM_CLASSES +
                (replyText.trim() === "" ? " disabled:opacity-50 cursor-not-allowed" : "")
              }
            >
              {composeMode === "answer" ? "Send answer" : "Send"}
            </button>
            <button
              type="button"
              onClick={() => {
                setComposeMode(null);
                setReplyText("");
              }}
              className={CANCEL_BUTTON_SM_CLASSES}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : rejectArmed && canReject && !busy ? (
        <div className="mt-3 border-t border-zinc-100 pt-3" data-dm-chip-reject-armed={marker.id}>
          <RejectReasonForm
            onCancel={() => setRejectArmed(false)}
            onConfirm={(reason) => {
              setRejectArmed(false);
              void (reason !== undefined
                ? onReject?.(marker.id, reason)
                : onReject?.(marker.id));
            }}
          />
        </div>
      ) : acceptArmed && !busy ? (
        <div className="mt-3 border-t border-zinc-100 pt-3">
          <p className="mb-2 text-xs text-zinc-600">Accept and apply?</p>
          {acceptStalesLine !== null ? (
            <p data-dm-accept-stales className="-mt-1 mb-2 text-xs text-amber-700">
              {acceptStalesLine}
            </p>
          ) : null}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setAcceptArmed(false)}
              className={CANCEL_BUTTON_SM_CLASSES}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                void onAccept?.(marker.id);
                setAcceptArmed(false);
              }}
              className={CONFIRM_BUTTON_SM_CLASSES}
            >
              Confirm accept
            </button>
          </div>
        </div>
      ) : (primary !== null || rejectOnCard) && !busy ? (
        <div data-dm-chip-actions className="mt-2 flex items-center gap-2">
          {primary === "Accept" ? (
            <button
              type="button"
              aria-label="Accept suggestion"
              disabled={acceptDisabled}
              aria-disabled={acceptDisabled}
              title={
                marker.orphaned === true
                  ? "The original text has changed"
                  : marker.payloadInvalid === true
                    ? "This suggestion's stored change is malformed — it can only be rejected."
                    : undefined
              }
              onClick={() => {
                if (acceptDisabled) return;
                setRejectArmed(false);
                setAcceptArmed(true);
              }}
              className={
                CONFIRM_BUTTON_SM_CLASSES +
                " h-7" +
                (acceptDisabled ? " disabled:opacity-50 cursor-not-allowed" : "")
              }
            >
              Accept
            </button>
          ) : primary === "Reject" ? (
            // #447: the same handler as the secondary below. #1171: it arms
            // the reason step rather than firing. The staleness reason stays
            // on it as a tooltip.
            <button
              type="button"
              aria-label="Reject suggestion"
              data-dm-chip-reject={marker.id}
              title={
                marker.orphaned === true
                  ? "The original text has changed"
                  : "This suggestion's stored change is malformed — it can only be rejected."
              }
              onClick={() => {
                setAcceptArmed(false);
                setRejectArmed(true);
              }}
              className="h-7 rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 hover:text-red-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2"
            >
              Reject
            </button>
          ) : primary !== null ? (
            <button
              type="button"
              onClick={() => setComposeMode(primary === "Answer" ? "answer" : "reply")}
              className={CONFIRM_BUTTON_SM_CLASSES + " h-7"}
            >
              {primary}
            </button>
          ) : null}
          {/* #1168: a question card offers Reply beside Answer — outlined, the
              secondary — so a reply that leaves the question open is always
              one click away. Where Answer is not allowed, Reply is already
              the primary above. */}
          {primary === "Answer" && canReply ? (
            <button
              type="button"
              data-dm-chip-reply={marker.id}
              onClick={() => setComposeMode("reply")}
              className={CANCEL_BUTTON_SM_CLASSES + " h-7"}
            >
              Reply
            </button>
          ) : null}
          {/* #762: Reject as the SECONDARY — outlined, red text — wherever
              the card shows Reject but it is not the primary. Same gate
              (`canReject`) the "⋯" row had. #1171: it arms the reason step. */}
          {rejectOnCard && primary !== "Reject" ? (
            <button
              type="button"
              aria-label="Reject suggestion"
              data-dm-chip-reject={marker.id}
              onClick={() => {
                setAcceptArmed(false);
                setRejectArmed(true);
              }}
              className="h-7 rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 hover:text-red-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2"
            >
              Reject
            </button>
          ) : null}
        </div>
      ) : null}

      {props.refusal !== undefined && props.refusal !== null && props.refusal !== "" ? (
        <p
          role="alert"
          data-dm-chip-refusal={marker.id}
          className="mt-2 text-xs font-medium leading-snug text-red-700"
        >
          {props.refusal}
        </p>
      ) : null}

      {/* #762: a suggestion's mentions and replies come after its decision,
          so a long thread never pushes Accept / Reject down. */}
      {marker.type === "suggestion" ? thread : null}

      {/* Pop-out: the same thread, unabridged, portalled to document.body.
          EVERY type has one now, including suggestions (the full change + the
          decide footer). The chip stays mounted underneath, so any selector
          that must address the CHIP's controls while this is open needs to be
          scoped — which is why the pop-out's copy button carries a distinct
          data hook. */}
      {popoutOpen ? (
        <CommentPopout
          marker={marker}
          bodyText={bodyText}
          now={now}
          onClose={() => setPopoutOpen(false)}
          onCopyLink={onCopyLink}
          /* Issue #652: the pop-out's decide footer follows the card's own
             gate, so a viewer below `edit` reads why there are no buttons
             there too. */
          onAccept={canAccept ? onAccept : undefined}
          acceptStalesLine={acceptStalesLine}
          onReject={canReject ? onReject : undefined}
          /* #762: a document in code mode opens the full change on Source. */
          preferSource={props.preferSource === true}
          suggestionTable={props.suggestionTable ?? null}
          returnFocusRef={menuButtonRef}
        />
      ) : null}
    </li>
  );
}
