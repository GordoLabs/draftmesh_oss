// ---------------------------------------------------------------------------
// Approval commit-message vocabulary (issue #45, T2).
//
// An approval write is an ordinary version whose diff says only "Edited
// <path>" — indistinguishable from a typo fix. The commit message is the one
// piece of provenance the daemon itself stamps at decision time, so it is the
// classification channel: version history parses it back out to mark the
// entry as a decision rather than an edit.
//
// Builder and parser live together so the two directions can never drift.
// The message is daemon-authored (no user ever writes a commit message), so a
// round-trip match here is authoritative, not a heuristic over user text.
// ---------------------------------------------------------------------------

import type { ApprovalDecision } from "@draftmesh/contracts";

/**
 * The commit message recorded by an approval write.
 * `hash8` is the first 8 hex chars of the pinned prose hash (sans "sha256:").
 */
export function approvalCommitMessage(
  decision: ApprovalDecision,
  relPath: string,
  hash8: string,
  authorName: string
): string {
  return decision === "approved"
    ? `approve ${relPath} @ ${hash8} by ${authorName}`
    : `request changes on ${relPath} @ ${hash8} by ${authorName}`;
}

// The path and author name are free text, so the anchors are the fixed prefix
// and the ` @ <8 hex> by ` separator. Only the decision is extracted — the
// path and name are NOT recovered from the message (the history entry already
// carries the committing principal, and the diff already names the file).
const APPROVED_RE = /^approve .+ @ [0-9a-f]{8} by .+$/;
const CHANGES_RE = /^request changes on .+ @ [0-9a-f]{8} by .+$/;

/**
 * Recognize a version's commit message as an approval write.
 * Returns the recorded decision, or null for any other message (including
 * null messages from backends that don't surface one).
 */
export function parseApprovalCommitMessage(
  message: string | null
): { decision: ApprovalDecision } | null {
  if (message === null) return null;
  if (APPROVED_RE.test(message)) return { decision: "approved" };
  if (CHANGES_RE.test(message)) return { decision: "changes_requested" };
  return null;
}
