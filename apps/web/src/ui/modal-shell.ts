// Shared focus trap + Esc handling for DraftMesh modals. Moved verbatim out of
// `admin-agent-register-dialog.tsx` so the kept dialogs do not depend on a cut
// admin module.

import { useCallback, useRef, type KeyboardEvent } from "react";

const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS));
}

/**
 * Shared focus trap + Esc handling for the modals of the Agents console.
 *
 * Exported so a sibling modal (the org-wide agent-access confirm, issue #50)
 * gets the same trap rather than a second, subtly different copy of it.
 */
export function useModalShell(onEscape: () => void): {
  dialogRef: React.RefObject<HTMLDivElement | null>;
  handleKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
} {
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        // Stopped so the settings menu / admin panel underneath does not ALSO
        // handle it and unmount this modal mid-interaction.
        e.stopPropagation();
        onEscape();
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
    [onEscape]
  );

  return { dialogRef, handleKeyDown };
}
