// In-place Accept/Reject popover for an adopted suggestion (2026-07-07):
// clicking a suggestion's rendered del/ins (either surface — CM6 rendered
// widgets or the PM Editing/Suggesting projection) or its inline chip summons
// this floating menu right where the suggestion sits, so deciding it never
// requires a trip to the comments panel. Mirrors ReadSelectionMenu's
// presentational contract: the parent (document-view.tsx) owns visibility and
// hands in a position relative to the prose container; and mirrors
// AnnotationChip's decision semantics exactly — Accept is a two-step confirm
// (it rewrites prose); Reject (#1171) arms a compact inline reason step
// (`RejectReasonForm`) whose optional reason the suggester reads in History,
// and fires only from its confirm; the two armed states are mutually
// exclusive. An orphaned/payload-invalid suggestion disables Accept with a
// visible reason but leaves Reject available.

import { useState } from "react";
import type { JSX } from "react";
import { CANCEL_BUTTON_SM_CLASSES, CONFIRM_BUTTON_SM_CLASSES } from "./workspace-screens";
import { RejectReasonForm } from "./reject-reason-form";

export interface SuggestionActionTarget {
  markerId: string;
  orphaned: boolean;
  payloadInvalid: boolean;
}

export function SuggestionActionMenu(props: {
  /** Popup position relative to the prose container, or null to hide. */
  position: { top: number; left: number } | null;
  /** The suggestion under decision, or null to hide. */
  target: SuggestionActionTarget | null;
  onAccept: (markerId: string) => void;
  /** #741 D12: on a signed document, the line Accept's confirm carries. */
  acceptStalesLine?: string | null;
  onReject: (markerId: string, reason?: string) => void;
  onDismiss: () => void;
}): JSX.Element | null {
  const { position, target, onAccept, onReject, onDismiss } = props;
  // Safe unconditionally-before-early-return: remounted per target via the
  // parent's `key={markerId}`, so armed state never leaks across suggestions.
  const [acceptArmed, setAcceptArmed] = useState(false);
  const [rejectArmed, setRejectArmed] = useState(false);
  if (position === null || target === null) return null;

  const acceptDisabled = target.orphaned || target.payloadInvalid;
  const disabledReason = target.orphaned
    ? "The original text has changed"
    : target.payloadInvalid
      ? "This suggestion's stored change is malformed — it can only be rejected."
      : undefined;

  return (
    <div
      role="toolbar"
      aria-label="Suggestion actions"
      data-dm-suggestion-action-menu
      className="absolute z-40 flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-1.5 py-1 shadow-md"
      style={{ top: position.top, left: position.left }}
    >
      {rejectArmed ? (
        <RejectReasonForm
          compact
          onCancel={() => setRejectArmed(false)}
          onConfirm={(reason) => {
            setRejectArmed(false);
            if (reason !== undefined) onReject(target.markerId, reason);
            else onReject(target.markerId);
          }}
        />
      ) : acceptArmed ? (
        <>
          <span className="px-1 text-xs text-zinc-600">Accept and apply?</span>
          {props.acceptStalesLine !== undefined && props.acceptStalesLine !== null ? (
            <span data-dm-accept-stales className="px-1 text-xs text-amber-700">
              {props.acceptStalesLine}
            </span>
          ) : null}
          <button
            type="button"
            aria-label="Confirm accept suggestion"
            onClick={() => onAccept(target.markerId)}
            className={CONFIRM_BUTTON_SM_CLASSES}
          >
            Confirm accept
          </button>
          <button
            type="button"
            onClick={() => setAcceptArmed(false)}
            className={CANCEL_BUTTON_SM_CLASSES}
          >
            Cancel
          </button>
        </>
      ) : (
        <>
          {disabledReason !== undefined ? (
            <span className="px-1 text-xs text-zinc-500" data-dm-suggestion-menu-reason>
              {disabledReason}
            </span>
          ) : null}
          {/* aria-labels deliberately differ from the comments-panel card's
              "Accept suggestion"/"Reject suggestion": both affordances can be
              on screen at once, and duplicate role+name pairs are ambiguous
              for AT and for exact-name test queries (same convention as
              ReadSelectionMenu vs the toolbar's Comment button). */}
          <button
            type="button"
            aria-label="Accept this suggestion"
            disabled={acceptDisabled}
            aria-disabled={acceptDisabled}
            title={disabledReason}
            onClick={() => {
              if (acceptDisabled) return;
              setRejectArmed(false);
              setAcceptArmed(true);
            }}
            className={
              "rounded px-2 py-1 text-sm font-medium text-emerald-700 hover:bg-emerald-50" +
              (acceptDisabled ? " cursor-not-allowed opacity-50" : "")
            }
          >
            ✓ Accept
          </button>
          <button
            type="button"
            aria-label="Reject this suggestion"
            onClick={() => {
              setAcceptArmed(false);
              setRejectArmed(true);
            }}
            className="rounded px-2 py-1 text-sm font-medium text-red-700 hover:bg-red-50"
          >
            ✕ Reject
          </button>
          <button
            type="button"
            aria-label="Dismiss suggestion actions"
            onClick={onDismiss}
            className="rounded px-1.5 py-1 text-sm text-zinc-400 hover:bg-zinc-50 hover:text-zinc-600"
          >
            ×
          </button>
        </>
      )}
    </div>
  );
}
