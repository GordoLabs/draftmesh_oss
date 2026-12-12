// DuplicateWorkspaceDialog — ACCT-005: warning shown when enabling sync on a
// local workspace whose folder name matches an owned cloud workspace (a
// likely accidental fork, e.g. registering "meeting-notes" manually on a
// second device). Surfaced BEFORE the first push mints a new cloud
// workspace; proceeding to create requires the explicit "separate copy"
// choice.
//
// Modeled directly on workspace-unregister-dialog.tsx's established modal
// pattern:
// - Focus-trapped: Tab cycles only this dialog's own focusable elements.
// - Esc and click-outside both close the dialog — treated identically to
//   Cancel (sync stays off, no request is sent).
// - First focus lands on Cancel, so a stray immediate Enter/Space never
//   creates the duplicate.
// - role="dialog" with an accessible name via aria-labelledby.
//
// Two views:
// - "choice": the warning + three ways out — link the existing workspace
//   instead (routes to the ACCT-003/ACCT-004 guidance view), create a
//   separate copy (the ONLY path that proceeds with the toggle), or Cancel.
// - "guidance": how to use the existing account workspace on this device —
//   the ACCT-004 "In your account" download flow into an empty folder
//   (auto-merging the current folder's content is explicitly out of scope).
//   Sync stays off; "Got it" closes.
//
// Create-copy request lifecycle mirrors the unregister dialog: the button
// disables in flight, an aria-live status announces progress, failures render
// the daemon envelope verbatim (never masked) and keep the dialog open for
// retry, and success closes — the row's toggle flips via the caller's store
// update on its own.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import type { SetSyncEnabledResult } from "../workspaces/workspaces-store";

const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS));
}

export interface DuplicateWorkspaceDialogProps {
  /** Display name of the matching owned cloud workspace (id fallback upstream). */
  name: string;
  /**
   * The explicit "create a separate copy" choice — proceeds with the sync
   * toggle the guard intercepted. Never rejects (workspaces-store contract).
   */
  onCreateCopy: () => Promise<SetSyncEnabledResult>;
  /** Called whenever the dialog should close, for any reason. */
  onClose: () => void;
}

export function DuplicateWorkspaceDialog(props: DuplicateWorkspaceDialogProps): JSX.Element {
  const { name, onCreateCopy, onClose } = props;

  const [view, setView] = useState<"choice" | "guidance">("choice");
  const [pending, setPending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const gotItRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  // Focus management: trap focus inside the dialog; first focus on Cancel;
  // restore whatever was focused before the dialog opened when it closes.
  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    requestAnimationFrame(() => {
      cancelRef.current?.focus();
    });
    return () => {
      previousFocusRef.current?.focus();
    };
  }, []);

  // Switching to the guidance view removes the choice buttons (including the
  // one just clicked) — move focus onto "Got it" so it isn't dropped to body.
  useEffect(() => {
    if (view === "guidance") {
      requestAnimationFrame(() => {
        gotItRef.current?.focus();
      });
    }
  }, [view]);

  /**
   * Every dismissal that is NOT the explicit create-copy choice — Cancel,
   * Escape, outside click, "Got it" — funnels through here. Sync stays off.
   * Guarded by `pending` so an in-flight create-copy can't be raced past.
   */
  const closeCancelled = useCallback((): void => {
    if (pending) return;
    onClose();
  }, [pending, onClose]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        closeCancelled();
        return;
      }
      if (e.key === "Tab") {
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
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    },
    [closeCancelled]
  );

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) {
      closeCancelled();
    }
  }

  async function handleCreateCopyClick(): Promise<void> {
    // Disable-on-click guard — a rapid double-click never issues two toggles.
    if (pending) return;
    setPending(true);
    setErrorMessage(null);

    const result = await onCreateCopy();

    if (result.ok) {
      // The caller's store update flips the row's toggle on its own.
      onClose();
      return;
    }

    // Never silently close on failure — surface inline, re-enable for retry.
    setPending(false);
    setErrorMessage(
      result.failure.kind === "envelope"
        ? result.failure.envelope.message
        : "Couldn't reach the daemon. Try again."
    );
  }

  return (
    /* Backdrop */
    <div
      role="presentation"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
      onClick={handleBackdropClick}
    >
      {/* Dialog */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="duplicate-workspace-title"
        className="relative flex w-full max-w-md flex-col rounded-xl border border-zinc-200 bg-white shadow-xl"
        onKeyDown={handleKeyDown}
        // Prevent backdrop click from firing when clicking inside the dialog.
        onClick={(e) => e.stopPropagation()}
      >
        {view === "choice" ? (
          <>
            <div className="px-5 py-4">
              <h2 id="duplicate-workspace-title" className="text-base font-semibold text-zinc-900">
                Already in your account?
              </h2>
              <p className="mt-3 text-sm text-zinc-600">
                This looks like <span className="font-medium text-zinc-800">{name}</span>,
                which is already in your account. You can download and link that
                workspace instead, or create a separate copy.
              </p>
              {errorMessage !== null ? (
                <p role="alert" className="mt-3 text-sm text-red-600">
                  {errorMessage}
                </p>
              ) : null}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-zinc-200 px-5 py-4">
              {/* aria-live pending status for the create-copy request. */}
              <span role="status" aria-live="polite" aria-atomic="true" className="text-xs text-zinc-500">
                {pending ? "Turning on sync…" : ""}
              </span>

              <div className="flex flex-wrap items-center justify-end gap-3">
                <button
                  type="button"
                  ref={cancelRef}
                  onClick={closeCancelled}
                  disabled={pending}
                  className="rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => setView("guidance")}
                  disabled={pending}
                  className="rounded-md dm-btn-primary px-3 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2 disabled:opacity-50"
                >
                  Link the existing one instead
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreateCopyClick()}
                  disabled={pending}
                  aria-disabled={pending}
                  className="rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2 disabled:opacity-60"
                >
                  {pending ? "Turning on sync…" : "Create a separate copy"}
                </button>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="px-5 py-4">
              <h2 id="duplicate-workspace-title" className="text-base font-semibold text-zinc-900">
                Use {name} from your account
              </h2>
              {/* ACCT-003/ACCT-004 routing guidance. Auto-merging this
                  folder's content into the account workspace is explicitly
                  out of scope — the user moves files themselves. */}
              <p className="mt-3 text-sm text-zinc-600">
                Sync stays off for this folder. To use{" "}
                <span className="font-medium text-zinc-800">{name}</span> on this device,
                download it from the <span className="font-medium text-zinc-800">In your account</span>{" "}
                section of the Workspaces sidebar into an empty folder, then move any
                files you need from this folder into it.
              </p>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-zinc-200 px-5 py-4">
              <button
                type="button"
                ref={gotItRef}
                onClick={closeCancelled}
                className="rounded-md dm-btn-primary px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
              >
                Got it
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
