// RejectReasonForm — the inline step every desktop Reject arms (#1171).
//
// Reject used to fire on one click with no way to say why. Every desktop entry
// point (the chip card's primary and secondary Reject, the chip "⋯" row, the
// pop-out's decide footer and the in-prose SuggestionActionMenu) now ARMS this
// small form instead, mirroring Accept's existing arm→confirm:
//
//   Reason (optional)   ← textarea, capped at SUGGESTION_REJECT_REASON_MAX
//   Saved in this document's History.
//   [Cancel] [Reject suggestion]
//
// The reason is optional: a blank box confirms a reject with NO reason (the
// PATCH then carries no `reason` key at all). Escape cancels, and is stopped
// here so it never also closes the surface around the form (the pop-out binds
// Esc to close, the document view to its own dismissals).
//
// INLINE, never a modal: the pop-out's hard rule (comment-popout.tsx) forbids
// a second aria-modal, and the chip/toolbar have no room for one either.
//
// `compact` is the in-prose toolbar's variant: a one-line input and small
// buttons, so the floating toolbar does not grow into a panel.

import type { JSX, KeyboardEvent } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { SUGGESTION_REJECT_REASON_MAX } from "@draftmesh/contracts";
import { CANCEL_BUTTON_SM_CLASSES } from "./workspace-screens";

/** The red outline the existing Reject buttons use, at form size. */
const REJECT_CONFIRM_CLASSES =
  "rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 hover:text-red-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2";

const REJECT_CONFIRM_COMPACT_CLASSES =
  "rounded border border-red-200 bg-white px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 hover:text-red-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500";

const CANCEL_COMPACT_CLASSES =
  "rounded border border-zinc-300 bg-white px-2 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500";

export const REJECT_REASON_HELPER = "Saved in this document's History.";

export function RejectReasonForm(props: {
  /** The trimmed reason, or `undefined` when the box was left blank. */
  onConfirm: (reason?: string) => void;
  onCancel: () => void;
  /** The in-prose toolbar's one-line variant. */
  compact?: boolean;
}): JSX.Element {
  const { onConfirm, onCancel, compact = false } = props;
  const [reason, setReason] = useState("");
  const fieldRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
  const helperId = `${useId()}-reject-reason-helper`;

  useEffect(() => {
    fieldRef.current?.focus();
  }, []);

  function confirm(): void {
    const trimmed = reason.trim();
    onConfirm(trimmed === "" ? undefined : trimmed);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLElement>): void {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  }

  const fieldCommon = {
    "aria-label": "Reason for rejecting (optional)",
    "aria-describedby": helperId,
    placeholder: "Reason (optional)",
    maxLength: SUGGESTION_REJECT_REASON_MAX,
    "data-dm-reject-reason": "",
    value: reason,
  } as const;

  if (compact) {
    return (
      <div
        className="flex min-w-0 flex-wrap items-center gap-1"
        data-dm-reject-reason-form="compact"
        onKeyDown={handleKeyDown}
      >
        <input
          {...fieldCommon}
          ref={(el) => {
            fieldRef.current = el;
          }}
          type="text"
          onChange={(e) => setReason(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              confirm();
            }
          }}
          className="w-48 min-w-0 rounded border border-zinc-200 bg-zinc-50 px-1.5 py-1 text-xs text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
        />
        <span id={helperId} className="sr-only">
          {REJECT_REASON_HELPER}
        </span>
        <button type="button" onClick={onCancel} className={CANCEL_COMPACT_CLASSES}>
          Cancel
        </button>
        {/* Its own accessible name: the side panel's card can be on screen at
            the same time, and its arming button is already "Reject
            suggestion" (the same convention as "Confirm accept suggestion"
            in SuggestionActionMenu). */}
        <button
          type="button"
          aria-label="Confirm reject suggestion"
          data-dm-reject-confirm
          onClick={confirm}
          className={REJECT_CONFIRM_COMPACT_CLASSES}
        >
          Reject suggestion
        </button>
      </div>
    );
  }

  return (
    <div data-dm-reject-reason-form="" onKeyDown={handleKeyDown} className="min-w-0">
      <textarea
        {...fieldCommon}
        ref={(el) => {
          fieldRef.current = el;
        }}
        rows={2}
        onChange={(e) => setReason(e.target.value)}
        className="w-full resize-y rounded border border-zinc-200 bg-zinc-50 p-2 text-xs text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      />
      <p id={helperId} className="mt-1 text-xs text-zinc-500">
        {REJECT_REASON_HELPER}
      </p>
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={onCancel} className={CANCEL_BUTTON_SM_CLASSES}>
          Cancel
        </button>
        <button
          type="button"
          data-dm-reject-confirm
          onClick={confirm}
          className={REJECT_CONFIRM_CLASSES}
        >
          Reject suggestion
        </button>
      </div>
    </div>
  );
}
