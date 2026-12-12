// Pure op-inference helper for P1-2 (Suggest composer): turns the composer's
// original (pre-filled quote) and edited text into the SuggestionPayload
// shape the daemon's POST /markers endpoint accepts for `type: "suggestion"`.
//
// Only "replace" and "delete" are produced here — "insert" exists in the data
// model (@draftmesh/contracts SuggestionOp) for agents/daemon use but has no
// P1 composer gesture, so this helper never returns it.

/**
 * Infer the suggestion op from the composer's original quote and the user's
 * edited text.
 *
 * - `edited === original` (byte-for-byte, no trimming) → `null` (no-op; the
 *   composer disables submit in this case).
 * - `edited` empty or whitespace-only → `{ op: "delete" }`.
 * - otherwise → `{ op: "replace", replacement: edited }` — `edited` is used
 *   verbatim, preserving the user's exact bytes (including internal
 *   whitespace) rather than trimming it.
 */
export function inferSuggestionOp(
  original: string,
  edited: string
): { op: "replace"; replacement: string } | { op: "delete" } | null {
  if (edited === original) return null;
  if (edited.trim() === "") return { op: "delete" };
  return { op: "replace", replacement: edited };
}

/**
 * #1458: the same inference for a suggestion in code, where whitespace is
 * content: only an empty `edited` is a delete. Replacing a tab indent with
 * spaces, or a space with a line break, is a replace.
 */
export function inferCodeSuggestionOp(
  original: string,
  edited: string
): { op: "replace"; replacement: string } | { op: "delete" } | null {
  if (edited === original) return null;
  if (edited === "") return { op: "delete" };
  return { op: "replace", replacement: edited };
}
