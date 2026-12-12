// ---------------------------------------------------------------------------
// Free-text companions to a review act (issues #1173, #1171).
//
// - A choice answer may carry an optional "because…" line. It is plain reply
//   text, `label + "\n\n" + line`, so the label stays the exact first line and
//   no reply key changes (question-markers D2: reply and envelope key sets are
//   closed).
// - A suggestion reject may carry an optional reason. It never enters the
//   marker or an audit row; the daemon records it in the decision commit
//   message, and History reads it back.
//
// Both doors (the /v1 PATCH body and the MCP tools) validate through the one
// normalizer here, so the cap and the blank-means-absent rule cannot drift.
// ---------------------------------------------------------------------------

/** The longest reject reason a door accepts, in JS-string units. */
export const SUGGESTION_REJECT_REASON_MAX = 1_000;

export type NormalizeRejectReasonResult =
  | { ok: true; value?: string }
  | { ok: false; error: string };

/**
 * Validate a caller-supplied reject reason. `undefined` and a blank string
 * both mean "no reason"; a non-string or an over-cap reason is refused.
 */
export function normalizeRejectReason(raw: unknown): NormalizeRejectReasonResult {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "string") return { ok: false, error: "reason must be a string" };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true };
  if (trimmed.length > SUGGESTION_REJECT_REASON_MAX) {
    return {
      ok: false,
      error: `reason must be at most ${SUGGESTION_REJECT_REASON_MAX} characters`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * The reply text for a choice answer with an optional "because…" line: the
 * label alone when `because` is blank, else the label, a blank line, and the
 * trimmed line.
 */
export function composeChoiceAnswer(label: string, because?: string): string {
  const line = typeof because === "string" ? because.trim() : "";
  if (line.length === 0) return label;
  return `${label}\n\n${line}`;
}
