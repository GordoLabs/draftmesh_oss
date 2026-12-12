// CommentPopout — read the whole of one annotation thread at reading width.
//
// An annotation chip is a 320px-wide card in a side panel: fine for "Maya asks
// about the region", useless for an agent-authored review that arrives as three
// paragraphs, a table, and a fenced diff. This modal is the escape hatch: the
// SAME thread, unabridged, at ~max-w-2xl with larger type.
//
// EVERY marker type has one (epic #406). A suggestion used to be the exception
// — the argument was that its structured del/ins card was already the honest
// rendering — but the chip's card is now a THREE-LINE summary of the changed
// span, so "Show full change" has to lead somewhere. For a suggestion this
// dialog is the board's `fullChangeModal` (#762): the suggester's reason in
// full, then the change at the FULL budget (`SuggestionChange`, the same
// component the card clamps), with a Rendered | Source toggle in the header,
// over a footer that decides. Toggling is view state only — it writes nothing.
//
// MUTATION IS LIMITED TO THAT FOOTER, and it stays INLINE:
//
//   HARD RULE — NOTHING INSIDE THIS DIALOG MAY OPEN A SECOND `aria-modal`.
//   A nested modal breaks the focus contract (two traps, one Esc key) and
//   silently changes global behaviour: connection-screens.tsx:1665 disables
//   every global shortcut while ANY `[role="dialog"][aria-modal="true"]` is in
//   the document, and a nested pair makes "is a modal open" ambiguous to close.
//   Accept's arm→confirm is therefore rendered in the footer itself, exactly
//   as the chip renders its own — and so is Reject's reason step (#1171,
//   `RejectReasonForm`), whose Escape cancels the step without closing here.
//
// "Copy link to comment" still CLOSES the dialog, because the host renders that
// action's confirmation (and its clipboard-unavailable fallback field) OUTSIDE
// this portal, underneath the backdrop.
//
// Modal conventions follow connect-agent-dialog.tsx (portal + focus trap +
// previous-focus restore) rather than help-panel.tsx (no trap). PORTALLED TO
// `document.body` for the same load-bearing reason connect-agent-dialog is: the
// annotations panel's `<aside>` is `position: sticky`, which creates a stacking
// context, so a `z-50` rendered in place loses to the document's own sticky
// toolbar. Leaving the subtree is the fix.

import type { JSX, KeyboardEvent, MouseEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Annotation } from "@draftmesh/contracts";
import { CommentMarkdown } from "./comment-markdown";
import { AuthorAttribution, AuthorKindBadge } from "./author-label";
import { markerProvenance } from "./provenance";
import { anchorDisplayText } from "../workspaces/anchor-display";
import { formatRelativeTime, relativeTimeTitle } from "./relative-time";
import { CANCEL_BUTTON_SM_CLASSES, CONFIRM_BUTTON_SM_CLASSES } from "./workspace-screens";
import { RejectReasonForm } from "./reject-reason-form";
import { PresentationToggle, SuggestionChange, SuggestionReason } from "./suggestion-change";
import type { ChangePresentation } from "./suggestion-change";
import type { TableSuggestionView } from "./suggestion-table";

const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])';

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS));
}

/** Dialog title per marker type. Every type has one now (#406) — a suggestion
 *  reads "Suggestion in full", which is what its "Show full change" promises.
 *  An unknown/foreign type still gets a title rather than an empty heading. */
const POPOUT_TITLES: Partial<Record<Annotation["type"], string>> = {
  comment: "Comment",
  question: "Question",
  answer: "Answer",
  suggestion: "Suggestion in full",
  approval: "Approval",
  approval_request: "Sign-off request",
};

/** The verb phrase mirrors the chip's headline; duplicated deliberately as a
 *  tiny local table rather than imported, because annotation-chip.tsx imports
 *  THIS module (the other direction would be a cycle). */
function popoutVerb(m: Annotation): string {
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

export function CommentPopout(props: {
  marker: Annotation;
  /**
   * The chip's already-derived body text (`chipBodyText`). Passed in rather
   * than re-derived here on purpose: importing it from annotation-chip.tsx
   * would close an import cycle (the chip renders this component), and the
   * chip is the one that decides what the body of a card IS.
   */
  bodyText: string;
  onClose: () => void;
  /** Same callback shape the chip takes; absent → the action is not rendered. */
  onCopyLink?: (markerId: string) => void;
  /**
   * #406: the suggestion footer's decide arms. Absent BOTH → the footer says
   * so in words ("Only an editor can accept or reject this suggestion")
   * rather than showing two dead buttons. #1171: Reject arms an inline
   * reason step; `onReject` fires from its confirm with the optional reason.
   */
  onAccept?: (markerId: string) => void | Promise<void>;
  /** #741 D12: the card's out-of-date line, carried by this Accept too. */
  acceptStalesLine?: string | null;
  onReject?: (markerId: string, reason?: string) => void | Promise<void>;
  /** Shared render clock for relative times; defaults to now. */
  now?: number;
  /**
   * Where focus goes when this dialog unmounts. The chip passes its "⋯"
   * button. EXPLICIT rather than "whatever was `document.activeElement` at
   * mount" because that is only true when the opener was actually focused —
   * a `fireEvent.click` (and some real pointer paths) leaves focus on `body`,
   * which would silently drop the reader back to the top of the page. Falls
   * back to the element focused at mount when the prop is absent.
   */
  returnFocusRef?: { current: HTMLElement | null };
  /**
   * #762: open a suggestion's full change in Source rather than Rendered —
   * true when the desktop document is in Code mode, where the reader is
   * already looking at the bytes. Only the INITIAL value; the header toggle
   * owns it from then on.
   */
  preferSource?: boolean;
  /** #1172 Unit 3: the suggestion's table view, as the chip that opened this has it. */
  suggestionTable?: TableSuggestionView | null;
}): JSX.Element {
  const { marker, bodyText, onClose, onCopyLink, onAccept, onReject, returnFocusRef } = props;
  const [presentation, setPresentation] = useState<ChangePresentation>(
    props.preferSource === true ? "source" : "rendered"
  );
  const titleId = `dm-comment-popout-title-${marker.id}`;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const nowRef = useRef<number | null>(null);
  if (nowRef.current === null) nowRef.current = Date.now();
  const now = props.now ?? nowRef.current;

  // Accept's arm→confirm, INLINE (see the hard rule at the top of the file).
  const [acceptArmed, setAcceptArmed] = useState(false);
  // #1171: Reject's reason step, also inline. Mutually exclusive with Accept's.
  const [rejectArmed, setRejectArmed] = useState(false);

  // Initial focus on Close, and focus returns to whatever opened us (the
  // chip's "⋯" button) on unmount. Direct focus(), not rAF: this dialog has
  // no async content to wait for, and rAF only adds jsdom flake.
  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => {
      (returnFocusRef?.current ?? previousFocusRef.current)?.focus();
    };
    // Mount/unmount only: `returnFocusRef` is a ref object, read at cleanup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        // stopPropagation so Esc closes THIS surface only — the document view
        // binds Esc for its own dismissals.
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = getFocusable(dialog);
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    },
    [onClose]
  );

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) onClose();
  }

  const isSuggestion = marker.type === "suggestion";
  const canDecide = onAccept !== undefined || onReject !== undefined;
  // Disarm when the host withdraws `onReject` (a dirty Edit buffer), so its
  // return never remounts the step and steals focus (see annotation-chip).
  const rejectAvailable = onReject !== undefined;
  useEffect(() => {
    if (!rejectAvailable) setRejectArmed(false);
  }, [rejectAvailable]);
  const shortTime = formatRelativeTime(marker.timestamp, now);
  const longTime = relativeTimeTitle(marker.timestamp, now);
  // #765: never badge a stamp with no name ("Unattributed" carries no badge),
  // and, like the chip, badge only agents and guests — never "Human".
  const who = markerProvenance(marker);
  const showKindBadge = who.subjectKind === "agent" || who.subjectKind === "guest";

  return createPortal(
    <div
      role="presentation"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      data-dm-comment-popout-backdrop="true"
      onClick={handleBackdropClick}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-dm-comment-popout={marker.id}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl border border-zinc-200 bg-white shadow-xl"
        // React portal events bubble through the REACT tree, not the DOM tree:
        // without this, a click in here reaches whatever ancestor handlers the
        // chip sits under (panel-level click surfaces, guest link suppression).
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-zinc-200 px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold text-zinc-900">
              {POPOUT_TITLES[marker.type] ?? "Annotation"}
            </h2>
            {/* Headline treatment, matching the chip: who · what they did · when. */}
            <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
              <span aria-label="Author (display hint only)">
                {/* Author/principalId are display hints only — never logic.
                    The name alone: the one kind badge follows, never a second. */}
                <span className="truncate" title={who.subjectKind === "none" ? undefined : who.subject}>
                  {who.subject}
                </span>
              </span>
              {showKindBadge ? (
                <AuthorKindBadge
                  principalId={marker.principalId}
                  principalKind={marker.principalKind}
                />
              ) : null}
              {popoutVerb(marker) !== "" ? <span>{popoutVerb(marker)}</span> : null}
              {shortTime !== "" ? (
                <span data-dm-popout-timestamp title={longTime === "" ? undefined : longTime}>
                  {shortTime}
                </span>
              ) : null}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {/* #762: Rendered | Source for the full change, in the header so
                it stays put while the body scrolls. */}
            {isSuggestion ? (
              <PresentationToggle value={presentation} onChange={setPresentation} surface="desktop" />
            ) : null}
            {/* Distinct data hook from the chip's copy action: while this
                dialog is open BOTH can be in the document. */}
            {onCopyLink !== undefined ? (
              <button
                type="button"
                title="Copy link to comment"
                aria-label="Copy link to comment"
                data-dm-popout-copy-comment-link={marker.id}
                // Copy CLOSES the dialog: the copy handler's feedback — both
                // the "Comment link copied" status and the
                // clipboard-unavailable fallback field — renders in
                // document-view's own (non-portalled) document column, which
                // sits UNDER this dialog's backdrop.
                onClick={() => {
                  onCopyLink(marker.id);
                  onClose();
                }}
                className="rounded px-2 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
              >
                Copy link
              </button>
            ) : null}
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="rounded p-1 text-zinc-500 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Reading surface. `.prose-comment` sets `font-size: inherit`, so the
            larger type is just this wrapper's size — no new CSS scope needed. */}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 text-[15px] leading-relaxed text-zinc-900">
          {isSuggestion ? (
            /* #762: the reason, unclamped, then the WHOLE change. A desktop
               replace in Source draws Before/After columns itself. */
            <div className="flex flex-col gap-4" data-dm-popout-diff>
              <SuggestionReason marker={marker} budget="full" surface="desktop" mentions={marker.mentions} />
              <SuggestionChange
                marker={marker}
                budget="full"
                surface="desktop"
                presentation={presentation}
                table={props.suggestionTable ?? null}
              />
            </div>
          ) : (
            <>
              {marker.anchor !== undefined ? (
                <p className="mb-4 border-l-2 border-zinc-200 pl-3 text-sm text-zinc-500" data-dm-popout-anchor>
                  {/* Display-only projection (issue #208 part C). */}
                  {anchorDisplayText(marker.anchor)}
                </p>
              ) : null}

              {bodyText.length > 0 ? (
                <div data-dm-popout-body>
                  <CommentMarkdown content={bodyText} mentions={marker.mentions} />
                </div>
              ) : null}
            </>
          )}

          {marker.replies.length > 0 ? (
            <ul role="list" aria-label="Replies" className="mt-6 flex flex-col gap-4 border-t border-zinc-100 pt-4">
              {marker.replies.map((reply, index) => (
                <li key={reply.id ?? index} className="border-l-2 border-zinc-100 pl-4">
                  <p className="text-xs font-medium text-zinc-700">
                    <AuthorAttribution
                      author={reply.author}
                      principalId={reply.principalId}
                      principalKind={reply.principalKind}
                    />
                    {formatRelativeTime(reply.timestamp, now) !== "" ? (
                      <span
                        className="ml-2 font-normal text-zinc-400"
                        title={relativeTimeTitle(reply.timestamp, now) || undefined}
                      >
                        {formatRelativeTime(reply.timestamp, now)}
                      </span>
                    ) : null}
                  </p>
                  {/* A <div>, not a <p>: CommentMarkdown emits block elements. */}
                  <div className="mt-1" data-dm-popout-reply-body>
                    <CommentMarkdown content={reply.text} mentions={reply.mentions} />
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        {/* Decide footer — suggestions only. Inline confirm, never a second
            aria-modal. When the host gave us no decide handlers the footer
            says WHY there are no buttons rather than showing dead ones. */}
        {isSuggestion ? (
          <div
            className="flex flex-wrap items-center gap-2 border-t border-zinc-200 px-5 py-3"
            data-dm-popout-decide-footer
          >
            {canDecide ? (
              rejectArmed && onReject !== undefined ? (
                <div className="w-full" data-dm-popout-reject-armed>
                  <RejectReasonForm
                    onCancel={() => setRejectArmed(false)}
                    onConfirm={(reason) => {
                      void (reason !== undefined
                        ? onReject(marker.id, reason)
                        : onReject(marker.id));
                      setRejectArmed(false);
                      onClose();
                    }}
                  />
                </div>
              ) : acceptArmed ? (
                <>
                  <span className="text-xs text-zinc-600">Accept and apply?</span>
                  {props.acceptStalesLine !== undefined && props.acceptStalesLine !== null ? (
                    <span data-dm-accept-stales className="text-xs text-amber-700">
                      {props.acceptStalesLine}
                    </span>
                  ) : null}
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
                      onClose();
                    }}
                    className={CONFIRM_BUTTON_SM_CLASSES}
                  >
                    Confirm accept
                  </button>
                </>
              ) : (
                <>
                  {onAccept !== undefined ? (
                    <button
                      type="button"
                      aria-label="Accept suggestion"
                      disabled={marker.orphaned === true || marker.payloadInvalid === true}
                      aria-disabled={marker.orphaned === true || marker.payloadInvalid === true}
                      onClick={() => {
                        setRejectArmed(false);
                        setAcceptArmed(true);
                      }}
                      className={
                        CONFIRM_BUTTON_SM_CLASSES +
                        (marker.orphaned === true || marker.payloadInvalid === true
                          ? " disabled:opacity-50 cursor-not-allowed"
                          : "")
                      }
                    >
                      Accept
                    </button>
                  ) : null}
                  {onReject !== undefined ? (
                    <button
                      type="button"
                      aria-label="Reject suggestion"
                      onClick={() => {
                        setAcceptArmed(false);
                        setRejectArmed(true);
                      }}
                      className="rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400 focus-visible:ring-offset-2"
                    >
                      Reject
                    </button>
                  ) : null}
                </>
              )
            ) : (
              <span className="text-xs text-zinc-500" data-dm-popout-decide-denied>
                Only an editor can accept or reject this suggestion.
              </span>
            )}
          </div>
        ) : null}
      </div>
    </div>,
    document.body
  );
}
