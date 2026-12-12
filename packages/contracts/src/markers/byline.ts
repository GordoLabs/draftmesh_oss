import type { PrincipalKind } from "./types.js";

// ---------------------------------------------------------------------------
// Phase 4: the one sentence every surface prints under a decision, so an
// agent's approval always says it was an agent and whom it worked for.
// ---------------------------------------------------------------------------

export type DecisionVerb = "approved" | "changes_requested" | "accepted" | "rejected" | "answered";

export interface DecisionActor {
  name: string;
  principalKind?: PrincipalKind;
  onBehalfOf?: { name: string } | null;
}

const VERB_PHRASES: Record<DecisionVerb, string> = {
  approved: "Approved by",
  changes_requested: "Changes requested by",
  accepted: "Accepted by",
  rejected: "Rejected by",
  answered: "Answered by",
};

/** Whitespace runs (newlines included) collapsed to one space, then trimmed. */
function cleanName(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
}

/**
 * "Approved by release-bot (agent, for Dana)" · "Approved by Dana" ·
 * "Changes requested by release-bot (agent)" · "Accepted by …" · "Rejected by …" · "Answered by …".
 * The "(agent…)" part appears iff principalKind is "agent" or "service_account". The ", for X" part
 * appears iff that holds AND onBehalfOf.name is non-blank.
 * Names: whitespace runs collapsed to one space, trimmed. A blank name becomes "someone". No quoting.
 */
export function decisionByline(verb: DecisionVerb, actor: DecisionActor): string {
  const name = cleanName(actor.name) || "someone";
  let byline = `${VERB_PHRASES[verb]} ${name}`;
  if (actor.principalKind === "agent" || actor.principalKind === "service_account") {
    const forName = cleanName(actor.onBehalfOf?.name);
    byline += forName === "" ? " (agent)" : ` (agent, for ${forName})`;
  }
  return byline;
}
