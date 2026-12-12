// ---------------------------------------------------------------------------
// Commit-message vocabulary for the marker DECISIONS and the restore
// (issue #432) — the siblings of `approval-commit-message.ts`.
//
// A suggestion accept/reject and a version restore are each one ordinary
// version whose diff says only "Edited <path>", so History used to log them
// as prose edits. The daemon stamps these messages itself at write time (no
// user ever writes a commit message), which makes a round-trip match here
// authoritative rather than a heuristic over user text. Version history parses
// them back out to name the act.
//
// Builder and parser live together so the two directions can never drift.
// ---------------------------------------------------------------------------

import { SUGGESTION_REJECT_REASON_MAX } from "@draftmesh/contracts";

export type SuggestionDecisionAction = "accept" | "reject";

// A reject may carry the decider's reason (#1171) as ONE trailing line. The
// reason is JSON-encoded, so it can never span lines, and the parser reads it
// only when that line ENDS the message — a decider name that embeds a fake
// trailer is not the end of the message once the real one follows it, and
// newlines in the name are collapsed so it cannot start a line at all.
const REJECT_REASON_TRAILER = "\n\nDraftMesh-Reject-Reason: ";

/**
 * The commit message a suggestion accept/reject records. Without a reason (and
 * always for an accept) the message is byte-identical to the pre-#1171 form.
 */
export function suggestionDecisionCommitMessage(
  action: SuggestionDecisionAction,
  markerId: string,
  authorName: string,
  reason?: string
): string {
  const name = authorName.replace(/[\r\n]+/g, " ");
  const head = `${action} suggestion ${markerId} by ${name}`;
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  if (action !== "reject" || trimmed.length === 0) return head;
  return `${head}${REJECT_REASON_TRAILER}${JSON.stringify(trimmed)}`;
}

// The decider's name is free text; the marker id never contains whitespace
// (every minting path produces a ULID-shaped or `x-123` token), so it is the
// anchor between the fixed prefix and the ` by ` separator.
const SUGGESTION_DECISION_RE = /^(accept|reject) suggestion (\S+) by .+$/s;

// The trailer as the LAST line of the message: a JSON string literal with no
// raw newline inside it (JSON.stringify escapes every one).
const REJECT_REASON_TRAILER_RE = /\n\nDraftMesh-Reject-Reason: ("[^\n]*")$/;

/**
 * Recognize a version's commit message as a suggestion decision. `reason` is
 * present only for a reject whose message ends with a well-formed trailer
 * holding a non-blank string within `SUGGESTION_REJECT_REASON_MAX`; anything
 * else still recognizes the decision, with no reason.
 */
export function parseSuggestionDecisionCommitMessage(
  message: string | null
): { action: SuggestionDecisionAction; markerId: string; reason?: string } | null {
  if (message === null) return null;
  const m = SUGGESTION_DECISION_RE.exec(message);
  if (m === null) return null;
  const action = m[1] as SuggestionDecisionAction;
  const markerId = m[2]!;
  if (action !== "reject") return { action, markerId };
  const reason = readRejectReasonTrailer(message);
  return reason === undefined ? { action, markerId } : { action, markerId, reason };
}

function readRejectReasonTrailer(message: string): string | undefined {
  const t = REJECT_REASON_TRAILER_RE.exec(message);
  if (t === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(t[1]!);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "string") return undefined;
  if (parsed.trim().length === 0) return undefined;
  if (parsed.length > SUGGESTION_REJECT_REASON_MAX) return undefined;
  return parsed;
}

/**
 * The commit message a restore records: which document, restored from which
 * version. `versionId` is the per-document history id the caller restored —
 * the same id History lists — so a reader can number it ("restored from v3")
 * without any new persisted state.
 */
export function restoreCommitMessage(relPath: string, versionId: string): string {
  return `restore ${relPath} from ${versionId}`;
}

// The path is free text (it may even contain " from "); a version id never
// contains whitespace, so the LAST " from " is the separator.
const RESTORE_RE = /^restore (.+) from (\S+)$/s;

/** Recognize a version's commit message as a restore. */
export function parseRestoreCommitMessage(
  message: string | null
): { path: string; versionId: string } | null {
  if (message === null) return null;
  const m = RESTORE_RE.exec(message);
  if (m === null) return null;
  return { path: m[1]!, versionId: m[2]! };
}
