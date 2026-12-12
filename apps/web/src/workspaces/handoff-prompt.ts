// handoff-prompt.ts — WEB-012 Form reply prompt builder.
//
// Pure functions: no DOM, no side effects, no network. All inputs are the
// document's already-loaded annotation state (WEB-006/WEB-011 markers).
//
// Scope semantics:
//   "mine"     — annotations authored by the current principal OR assigned/mentioned
//                to them (IDENT-004, threaded-replies spec): principalId-first match;
//                author-string only as a legacy fallback for markers that predate the
//                principalId field. Includes assignedTo and mention refs.
//                When principal is null the set is empty (no identity).
//   "all_open" — all annotations with status "open" (resolved excluded).
//
// Prompt format is a stable, labelled template — one comment per block,
// labelled and numbered. Comment text/markdown/special chars are included
// VERBATIM as plain text; there is NO escaping or interpretation. The prompt
// is destined for an AI agent, which benefits from seeing the raw text.
//
// Edge cases handled here (never throws):
//   - Missing optional fields (author, anchor) render without them.
//   - Orphaned-anchor comments are included with their quote.
//   - Duplicate comments on the same passage are listed distinctly.
//   - No silent truncation: all in-scope comments are always included.
//   - Empty scope → build() returns null (caller renders empty state).

import type { Annotation, MarkerReply, PrincipalRef } from "@draftmesh/contracts";
import { refMatchesStamp } from "@draftmesh/engine/docs/principal-match";
import { refNamesCaller } from "@draftmesh/engine/docs/addressee-decide-right";
import { principalIds, type CurrentPrincipal } from "./identity-store";

// ---------------------------------------------------------------------------
// Scope types
// ---------------------------------------------------------------------------

export type HandoffScope = "mine" | "all_open";

// ---------------------------------------------------------------------------
// Filter: which annotations are in scope for the chosen filter?
// ---------------------------------------------------------------------------

/**
 * True when a marker belongs to the current principal.
 *
 * Matching strategy (IDENT-004 — principalId-first):
 *   1. If the marker has a non-empty principalId → compare with
 *      principal.principalId or one of its aliases (#944 D3; issue #1104 P9:
 *      a comment synced from this device carries the account's cloud id).
 *      This is the accurate, collision-free path.
 *   2. Otherwise (legacy marker with no principalId) → best-effort
 *      author-string comparison with principal.displayName. This is a
 *      fallback only; it is not authoritative.
 *
 * Never throws. Always returns a boolean.
 */
export function isOwnMarker(m: Annotation, principal: CurrentPrincipal): boolean {
  if (m.principalId != null && m.principalId !== "") {
    const ids = principalIds(principal);
    return m.principalId === ids.principalId || (ids.aliases?.includes(m.principalId) ?? false);
  }
  // Legacy marker with no principalId — best-effort author-string match.
  return m.author != null && m.author === principal.displayName;
}

/**
 * True when a PrincipalRef points at the current principal — the engine's
 * own "addressed to me" rule (principal-match.ts), not a local restatement:
 * principalId-first (collision-free); the name fallback applies only when the
 * ref carries no principalId, and it is the same whole-label-or-one-word rule
 * the inbox and `computeApproval` use, so what this prompt calls "addressed
 * to me" is what the queue shows.
 */
function refMatchesPrincipal(ref: PrincipalRef, principal: CurrentPrincipal): boolean {
  return refMatchesStamp(ref, { ...principalIds(principal), displayName: principal.displayName });
}

/**
 * True when a marker is addressed to the current principal via assignedTo or
 * any mention (envelope or reply). Display/routing hints only — same trust
 * posture as isOwnMarker.
 */
export function isAddressedToMe(m: Annotation, principal: CurrentPrincipal): boolean {
  // The ASSIGNMENT arm is by id only — the addressee rights' own predicate
  // (issue #433): a name-only assignee is an ask nobody can answer, so it is
  // not "addressed to me". Mentions keep the display rule; they claim no right.
  if (m.assignedTo !== undefined && refNamesCaller(m.assignedTo, principalIds(principal))) {
    return true;
  }
  const refs = [...(m.mentions ?? []), ...m.replies.flatMap((r) => r.mentions ?? [])];
  return refs.some((ref) => refMatchesPrincipal(ref, principal));
}

/**
 * Returns the subset of `markers` that are in scope for the given filter.
 *
 * "mine":     status open AND (isOwnMarker(m, principal) OR isAddressedToMe(m, principal)).
 *             Includes markers authored by the principal or assigned/mentioned to them.
 *             When principal is null → empty (no identity; caller shows the
 *             degraded "identity needed" state).
 * "all_open": status open, any author (resolved excluded).
 *
 * The input `markers` may include orphaned annotations; they are included
 * in scope if they otherwise qualify — the caller still has their quote.
 */
export function filterInScope(
  markers: Annotation[],
  scope: HandoffScope,
  principal: CurrentPrincipal | null
): Annotation[] {
  if (scope === "mine") {
    if (principal == null) return [];
    return markers.filter(
      (m) => m.status === "open" && (isOwnMarker(m, principal) || isAddressedToMe(m, principal))
    );
  }
  // "all_open"
  return markers.filter((m) => m.status === "open");
}

// ---------------------------------------------------------------------------
// Prompt builder: structured plain-text block per comment
// ---------------------------------------------------------------------------

/**
 * Extract the human-readable comment text from an annotation's payload.
 * CommentPayload has `text`; QuestionPayload has `prompt`; SuggestionPayload
 * has `replacement`; AnswerPayload has `free`. Falls back to an empty string
 * when the payload shape is unrecognised — never "undefined" in the output.
 */
function payloadText(payload: Annotation["payload"]): string {
  const p = payload as unknown as Record<string, unknown>;
  if (typeof p["text"] === "string") return p["text"];
  if (typeof p["prompt"] === "string") return p["prompt"];
  if (typeof p["free"] === "string") return p["free"];
  if (typeof p["replacement"] === "string") return p["replacement"];
  return "";
}

/**
 * Format a single reply into one line: "  — {author}: {text}".
 * Author is omitted (and the dash stays) when the reply has no author.
 */
function formatReply(reply: MarkerReply): string {
  const who = reply.author ?? "";
  const prefix = who ? `  — ${who}: ` : "  — ";
  return prefix + reply.text;
}

/**
 * Build the structured handoff prompt for the given in-scope annotations.
 *
 * Returns null when `inScope` is empty (caller renders empty state, not an
 * empty/garbage prompt).
 *
 * `docPath` is the document's file path (display only — for the heading).
 * `scope`   is "mine" or "all_open" — drives the framing section.
 *
 * Format (verbatim, stable):
 *
 *   # DraftMesh Comment Handoff
 *   Document: {docPath}
 *   Scope: My comments  [or "All open comments"]
 *   Comments: {N}
 *
 *   ---
 *
 *   ## Comment {i}: [{quote}]
 *   Note: {text}
 *   Author: {author}      ← included in "all_open" when present
 *   Replies:              ← included when there are replies
 *     — {reply.author}: {reply.text}
 *
 *   ---
 *
 *   Please review each comment above and take the appropriate action.
 *
 * Special chars in quote/note/replies are included verbatim — the agent
 * reads them as-is; they are NEVER escaped, HTML-encoded, or trimmed.
 */
export function buildHandoffPrompt(
  inScope: Annotation[],
  docPath: string,
  scope: HandoffScope
): string | null {
  if (inScope.length === 0) return null;

  const scopeLabel = scope === "mine" ? "My comments" : "All open comments";
  const includeAuthor = scope === "all_open";

  const lines: string[] = [
    "# DraftMesh Comment Handoff",
    `Document: ${docPath}`,
    `Scope: ${scopeLabel}`,
    `Comments: ${inScope.length}`,
    "",
    "---",
  ];

  for (let i = 0; i < inScope.length; i++) {
    const m = inScope[i]!;
    const note = payloadText(m.payload);
    // The `anchor` field carries the quoted passage (advisory); fall back to
    // an empty string rather than "undefined". Orphaned markers still have
    // their anchor, so they are not special-cased.
    const quote = m.anchor ?? "";

    lines.push("");
    const quoteSection = quote ? `[${quote}]` : "[no quoted passage]";
    lines.push(`## Comment ${i + 1}: ${quoteSection}`);
    lines.push(`Note: ${note}`);

    if (includeAuthor && m.author) {
      lines.push(`Author: ${m.author}`);
    }

    if (m.replies && m.replies.length > 0) {
      lines.push("Replies:");
      for (const reply of m.replies) {
        lines.push(formatReply(reply));
      }
    }

    lines.push("");
    lines.push("---");
  }

  lines.push("");
  lines.push("Please review each comment above and take the appropriate action.");

  return lines.join("\n");
}
