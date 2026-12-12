// ---------------------------------------------------------------------------
// `signoffStanding` — the aggregate rule DraftMesh applies to the standing
// sign-off decisions on a document. Every surface that summarises them (the
// toolbar, the reviewer strip, the landing page) derives the word from here.
// ---------------------------------------------------------------------------

/**
 * The one aggregate rule the product has (ADR-008 Amendment 2026-09-06 §B,
 * amended by issue #887 spec D10.1): a document is APPROVED only when at least
 * one standing approval is internal AND not reviewer-stamped. Two exclusions:
 * an external approval (guest, or a principal homed in another tenant) never
 * approves on its own, and neither does an approval from a Reviewer seat
 * ("an author must approve"). Pure, so the header, the strip and the guest
 * banner cannot disagree. Over the non-stale `approved` decisions:
 *   - "approved": an internal, non-reviewer approval exists.
 *   - "awaiting_author": otherwise, a reviewer-stamped approval exists
 *     (internal or external — this also covers "guest + reviewer").
 *   - "awaiting_internal": otherwise, only external approval(s) exist.
 *   - "none": no approval at all (changes-requested records do not count).
 * It says who is ENOUGH, never who is right: a changes-requested — a
 * reviewer's included — is still rendered beside whatever else is there.
 */
export function signoffStanding(
  approvals: readonly {
    decision: "approved" | "changes_requested";
    external: boolean;
    stale?: boolean;
    reviewer?: boolean;
  }[]
): "approved" | "awaiting_author" | "awaiting_internal" | "none" {
  let reviewerSeen = false;
  let externalSeen = false;
  for (const a of approvals) {
    if (a.decision !== "approved") continue;
    if (a.stale === true) continue;
    if (a.reviewer === true) {
      reviewerSeen = true;
      continue;
    }
    if (!a.external) return "approved";
    externalSeen = true;
  }
  if (reviewerSeen) return "awaiting_author";
  return externalSeen ? "awaiting_internal" : "none";
}
