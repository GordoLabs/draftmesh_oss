// ---------------------------------------------------------------------------
// Reviewer status — "who has actually looked at this?" (issue #209,
// specs/reviewer-status-design.md D2). The wire shape of ONE row on the
// document's reviewer strip, served by
// GET /v1/workspaces/{ws}/docs/{path}/reviewers (cloud host, owner-gated).
// ---------------------------------------------------------------------------

import type { Capability } from "./capability.js";
import type { ApprovalDecision } from "./markers/types.js";

/**
 * The highest rung a reviewer has reached. Rungs are INDEPENDENT facts — a
 * reviewer may have decided without a recorded open (approved by API, or from
 * before opens were recorded) — and the row carries every fact it has; this is
 * only the summary word the strip leads with.
 */
export type ReviewerStatus = "invited" | "opened" | "commented" | "decided";

/**
 * How a reviewer reaches the document. One row may reach it several ways (a
 * direct grant AND a group grant AND a sign-off request); every way is kept
 * so the strip can say "via Legal" when that is the only one.
 */
export type ReviewerReach =
  | "direct"
  | "workspace"
  | "request"
  | { group: string };

export interface ReviewerStatusRow {
  /** Stable row key: `p:<principalId>` · `e:<email>` · `n:<name>`. */
  key: string;
  kind: "person";
  /** Display name → email. Never empty. */
  name: string;
  principalId: string | null;
  /**
   * Present on an owner-gated surface only — the same exposure as the Share
   * panel roster this row is derived from. Null on request-only rows.
   */
  email: string | null;
  reach: ReviewerReach[];
  /** The best capability any grant confers; null for request-only rows. */
  capability: Capability | null;
  /** Earliest of grant created-at / request timestamp; ISO. */
  invitedAt: string | null;
  /**
   * The most recent sign-off request addressed to this reviewer, open or
   * resolved. `requestedBy` is the request's author stamp ("Someone" when
   * unstamped).
   */
  request: {
    markerId: string;
    requestedAt: string | null;
    requestedBy: string;
    open: boolean;
  } | null;
  opened: { firstAt: string; lastAt: string; count: number } | null;
  commented: { count: number; lastAt: string | null } | null;
  /** `stale` is the same contentHash comparison the approval badge makes. */
  decided: {
    decision: ApprovalDecision;
    at: string | null;
    versionId: string | null;
    stale: boolean;
    /** ADR-008 Amendment (2026-09-06) §B: a guest or foreign-tenant decider. */
    external: boolean;
    /**
     * Issue #887 D10.2: the decision's approval marker carries the
     * reviewer-seat stamp. Optional on the wire; absent means an author's.
     */
    reviewer?: boolean;
  } | null;
  status: ReviewerStatus;
  /**
   * False ONLY for a name-only sign-off addressee — "a sticky note that says
   * Raj" — which matches nobody with access and can never be opened,
   * commented or decided by anyone the server can identify.
   */
  resolvable: boolean;
  /**
   * Issue #944 D5: `false` ONLY when the row's principal id was looked up
   * against this host's principal registry (by row id and WorkOS id) and
   * matched no account — e.g. a device-local id a local door wrote into a
   * sign-off request. Additive and optional on the wire: absent means "known,
   * or not looked up" (an id beyond the lookup slice is never claimed
   * unknown), so a reader treats only an explicit `false` as evidence.
   */
  accountKnown?: false;
}

export interface ReviewerStatusPage {
  reviewers: ReviewerStatusRow[];
  /** The document's current prose hash, so a client can re-check staleness. */
  contentHash: string;
  /** The workspace tip the rows were read at; null for an empty workspace. */
  versionId: string | null;
}
