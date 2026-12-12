// The one line under an empty Comments list (epic #406, Phase 0+1).
//
// Its own module because the sentence has to be checkable without standing up
// the whole document view: with the head's chips gated on `count > 0` and the
// clamp falling a zeroed filter back to "open", most of these arms are
// UNREACHABLE through the UI by construction. That is the point — they are the
// answer to "what if a count and its list ever disagreed", and the honest way
// to prove them is directly.

import type { ThreadFilter } from "./comments-filters";

/** `threadFilterEmptyCopy`'s how-to when Comment works but the chord does not. */
export const COMMENT_HOW_TO_BUTTON_ONLY = "button";

/**
 * Epic #406: the one line under an empty filtered list.
 *
 * Each filter answers its OWN question, because "No comments yet" under a
 * "Mine" chip is a false statement about the document — the reader is looking
 * through a filter and the sentence has to describe what they asked for.
 *
 * `documentIsEmpty` (no open threads AND no resolved ones) is the one case
 * that keeps the original sentence and its "here is how you make one" half:
 * there really is nothing here, so the next act is to write one.
 */
export function threadFilterEmptyCopy(
  filter: ThreadFilter,
  documentIsEmpty: boolean,
  /** #605: how THIS viewer can start a comment here. A string is the
   *  Comment chord (`commentShortcutLabel`) — the button and the chord both
   *  work. `"button"`: the button works but the chord doesn't (an HTML doc,
   *  whose selection lives in a frame the chord can't read). Null/omitted: a
   *  viewer who cannot comment, who gets no instructions that won't work. */
  commentHowTo?: string | null
): string {
  switch (filter) {
    case "needs":
      return "Everything addressed to you is answered.";
    case "mine":
      return "Nothing you started is still open.";
    case "questions":
      return "No open questions.";
    case "open":
    case "all":
      if (!documentIsEmpty) return "Nothing open on this document.";
      if (commentHowTo === undefined || commentHowTo === null || commentHowTo === "") return "No comments yet.";
      if (commentHowTo === COMMENT_HOW_TO_BUTTON_ONLY) return "No comments yet. Select text and choose Comment.";
      return `No comments yet. Select text and choose Comment, or press ${commentHowTo}.`;
  }
}
