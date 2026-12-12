// Session-scoped memory of an unsent sign-off composition, keyed (ws, path).
//
// WHY THIS EXISTS AT ALL (issue #333 verify round 1). The ask composer used to
// live in the document toolbar, which is mounted for as long as the document
// is — so a half-composed ask survived anything short of leaving the document.
// Moving it into the Comments panel put it behind `commentsExpanded`, and the
// panel is collapsed by more than a deliberate click: opening History or the
// Agents panel arbitrates Comments closed. Without this module, opening History
// mid-ask silently destroys the list of people and the message, which is
// exactly the loss marker-op-store's binding invariant forbids ("composed text
// is NEVER discarded", spec signoff-via-comment-design invariant 6).
//
// Same shape and same reasoning as mobile/thread-draft-memory.ts and
// ui/doc-mode-memory.ts: a plain module-level Map, deliberately NOT
// sessionStorage. In-memory state resets predictably on a full reload, and a
// draft resurrected from storage would outlive the document version — and the
// participant roster — it was composed against.
//
// Keyed (ws, path) and NOT per marker: there is one ask composer per document.
// The decision note rides along in the same entry because it is composed text
// under the same invariant, and it is scoped to the card it was typed on, so a
// note composed on one ask never reappears on another.
//
// Cleared by `forgetSignoffDraft` on a clean send only — a `partial` or
// `failed` outcome deliberately KEEPS the entry, because those are precisely
// the cases the composer re-seeds itself from.

export interface SignoffDraft {
  /** Candidate keys ticked in the picker (the composer's own key shape). */
  picked: readonly string[];
  /** The free-text "someone else's name" row. */
  otherName: string;
  /** The ask's message, which becomes the request note. */
  requestNote: string;
  /**
   * Issue #469: the picked due day (`YYYY-MM-DD`), or "" / absent for none.
   * Optional so a draft written before the field existed still reads.
   */
  dueDate?: string;
  /** An in-progress decision note, with the card and arm it was typed on. */
  decision: { markerId: string; decision: string; note: string } | null;
}

const EMPTY: SignoffDraft = { picked: [], otherName: "", requestNote: "", decision: null };

const drafts = new Map<string, SignoffDraft>();

/** NUL separator (not ":" or a space) so a workspace id or path containing ":"
 *  can never collide with a different pair. */
export function signoffDraftKey(ws: string, path: string): string {
  return `${ws}\u0000${path}`;
}

/** The remembered composition, or an all-empty one when there is none. The
 *  caller cannot tell "never composed" from "composed and emptied", and does
 *  not need to: both seed an empty composer. */
export function readSignoffDraft(key: string): SignoffDraft {
  return drafts.get(key) ?? EMPTY;
}

/** Store the composition as it now stands. Writing an all-empty draft STORES
 *  it rather than removing the entry — only `forgetSignoffDraft` removes one,
 *  so a composer the author deliberately cleared stays cleared. */
export function rememberSignoffDraft(key: string, draft: SignoffDraft): void {
  drafts.set(key, draft);
}

/** Drop the entry entirely — the send landed and the document now holds it. */
export function forgetSignoffDraft(key: string): void {
  drafts.delete(key);
}

/** Test seam: drop every entry. Module state outlives a React unmount by
 *  design, which would otherwise leak one test's draft into the next. */
export function resetSignoffDrafts(): void {
  drafts.clear();
}
