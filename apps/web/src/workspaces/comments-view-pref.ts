// Persistent preference for the comments view mode ("list" vs "inplace").
//
// NFR: Failure-classification & Trust-boundary
//   - The value read from localStorage is UNTRUSTED: it may have been written
//     by a different version of the app, corrupted, or injected externally.
//   - Parse defensively: any unrecognised value (including null, empty string,
//     or a future variant we don't know yet) falls back to "list".
//   - Write failures (quota exceeded, storage blocked by the browser) are
//     swallowed silently; a write failure must NEVER throw or block rendering.
//
// This is the ONLY place localStorage is touched for this feature.

export type CommentsViewMode = "list" | "inplace";

export const COMMENTS_VIEW_STORAGE_KEY = "draftmesh.commentsView";

/**
 * Read the persisted comments view-mode preference from localStorage.
 *
 * Returns "list" when:
 *   - localStorage access throws (storage blocked, private-browsing policy, etc.)
 *   - the stored value is absent (null)
 *   - the stored value is anything other than the exact string "inplace"
 *
 * Never throws.
 */
export function readCommentsViewPref(): CommentsViewMode {
  try {
    const raw = localStorage.getItem(COMMENTS_VIEW_STORAGE_KEY);
    return raw === "inplace" ? "inplace" : "list";
  } catch {
    return "list";
  }
}

/**
 * Persist the comments view-mode preference to localStorage.
 *
 * Any error (quota exceeded, storage blocked, etc.) is silently swallowed.
 * A write failure never throws or blocks rendering.
 */
export function writeCommentsViewPref(mode: CommentsViewMode): void {
  try {
    localStorage.setItem(COMMENTS_VIEW_STORAGE_KEY, mode);
  } catch {
    // Intentionally swallowed — storage failures must not disrupt rendering.
  }
}
