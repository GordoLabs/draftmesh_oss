// The warning before editing a signed document (issue #741, stale-signoff
// spec D12): an INLINE confirm hung under the mode control — not a modal —
// when Edit or Source is chosen on a document with a current approval or open
// guest-link comments. The facts and the words are `workspaces/signed-edit.ts`;
// this is only the surface.
//
// Never a gate: it holds no save and refuses nothing. It sits at mode entry,
// before any keystroke, because Edit saves as you type and a held autosave
// would be unsaved work.

import { useEffect, useId, useRef, type JSX } from "react";
import { signedEditCopy, type SignedEditWarning } from "../workspaces/signed-edit";
import { CANCEL_BUTTON_SM_CLASSES, CONFIRM_BUTTON_SM_CLASSES } from "./workspace-screens";

export interface SignedEditConfirmProps {
  warning: SignedEditWarning;
  /** Absent where the document has no Suggest mode (HTML, JSON). */
  onSuggestInstead?: (() => void) | undefined;
  onEditAnyway: () => void;
  onCancel: () => void;
}

export function SignedEditConfirm(props: SignedEditConfirmProps): JSX.Element {
  const copy = signedEditCopy(props.warning);
  const firstRef = useRef<HTMLButtonElement | null>(null);
  const headlineId = useId();
  const bodyId = useId();
  // Focus moves to the confirm so a keyboard user meets it, and goes back
  // where it came from when the confirm closes, whichever way. Escape cancels.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    firstRef.current?.focus();
    return () => {
      if (opener !== null && opener.isConnected && document.activeElement === document.body) opener.focus();
    };
  }, []);
  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-labelledby={headlineId}
      aria-describedby={bodyId}
      data-dm-signed-edit-confirm
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        props.onCancel();
      }}
      // Right-anchored like the record popover: the mode control sits against
      // the header's right cluster, so a centred box would run off the pane.
      className="absolute right-0 top-full z-40 mt-2 w-[360px] max-w-[calc(100vw-32px)] rounded-2xl border border-amber-200 bg-white p-4 text-left shadow-[0_12px_32px_rgba(23,38,50,.2)]"
    >
      <p id={headlineId} className="m-0 text-sm font-semibold text-zinc-800">
        {copy.headline}
      </p>
      <div id={bodyId}>
        {copy.body.map((line) => (
          <p key={line} className="mt-1 mb-0 text-xs text-zinc-600">
            {line}
          </p>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          ref={firstRef}
          type="button"
          data-dm-signed-edit-anyway
          onClick={props.onEditAnyway}
          className={CONFIRM_BUTTON_SM_CLASSES}
        >
          Edit anyway
        </button>
        {props.onSuggestInstead !== undefined ? (
          <button
            type="button"
            data-dm-signed-edit-suggest
            onClick={props.onSuggestInstead}
            className={CANCEL_BUTTON_SM_CLASSES}
          >
            Suggest instead
          </button>
        ) : null}
        <button type="button" data-dm-signed-edit-cancel onClick={props.onCancel} className={CANCEL_BUTTON_SM_CLASSES}>
          Cancel
        </button>
      </div>
    </div>
  );
}
