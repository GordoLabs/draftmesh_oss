// Shared failure classification for the workspaces/docs list stores.
//
// Three ways a list fetch fails:
//   - envelope          (the daemon answered with the shared error envelope —
//                        rendered verbatim, retry keyed off envelope.retryable)
//   - unreachable       (transport throw/timeout — the daemon was not reached at
//                        all; retry/connectivity advice applies)
//   - malformed-response (the daemon WAS reached and responded, but the body is
//                        not a valid response shape — a non-OK response with no
//                        error envelope, a JSON parse failure on a 2xx body, or a
//                        200 body that fails contract validation; retry won't help
//                        without a server-side fix)
//   - truncated         (every page parsed fine, but a loop-to-end walk hit its
//                        page cap before the cursor ran out — the list is
//                        INCOMPLETE, not unreadable. Distinct because the honest
//                        message is "there's more we didn't fetch", and retry is
//                        worth offering; calling this malformed-response told the
//                        user their server was broken when it wasn't. No store
//                        emits it today; its switch arms stay exhaustive.)

import { humanRequiredDetail, humanRequiredFactsOf, type ErrorEnvelope } from "@draftmesh/contracts";

export type ListFailure =
  | { kind: "envelope"; envelope: ErrorEnvelope }
  | { kind: "unreachable" }
  | { kind: "malformed-response" }
  | { kind: "truncated" };

/** Phase 4: the last-resort sentence for a `human_required` with no words. */
export const HUMAN_REQUIRED_FALLBACK = "A person needs to make this decision.";

/**
 * Phase 4: the `human_required` refusal in the server's words — its `detail`
 * (the server's `humanRequiredDetail` sentence) verbatim; else that sentence
 * rebuilt from the validated `humanRequired` facts; else a plain fallback.
 * Null for any other envelope.
 */
export function humanRequiredText(envelope: ErrorEnvelope): string | null {
  if (envelope.code !== "human_required") return null;
  const detail = envelope.detail;
  if (typeof detail === "string" && detail.trim() !== "") return detail;
  const facts = humanRequiredFactsOf(envelope.humanRequired);
  if (facts !== undefined) return humanRequiredDetail(facts);
  return HUMAN_REQUIRED_FALLBACK;
}
