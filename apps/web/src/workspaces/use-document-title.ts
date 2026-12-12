import { useEffect } from "react";

import { DEFAULT_TITLE } from "./document-title";

/**
 * Keep `document.title` equal to `title` for as long as the caller is
 * mounted, and put the bare product name back when it unmounts (#313).
 *
 * On unmount it restores the CONSTANT, never "whatever the title was at
 * mount". Capturing the previous value looks more polite but is wrong the
 * moment two callers are mounted at once — each would restore the other's
 * string and the tab would end up named after a document that is no longer
 * open. Restoring `DEFAULT_TITLE` is the honest rule: the shell sets the
 * document name again on its next render if a document is still open.
 */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    // Server-render / non-DOM test paths have no document; nothing to do,
    // and no reason to make every caller guard.
    if (typeof document === "undefined") return;
    document.title = title;
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [title]);
}
