import { quoteUntrustedName } from "./messages.js";
import { isMarkerRequirement, type MarkerRequirement } from "./markers/requirement.js";
import type { MarkerType } from "./markers/types.js";

// ---------------------------------------------------------------------------
// Phase 4: the `human_required` refusal (403, action `ask_human`).
//
// An agent asked to make a decision a person must make. The facts below say
// WHO can act, so the agent can hand the decision over instead of retrying.
//
// The policy file name lives in the ENGINE (policy/policy-file.ts,
// POLICY_FILE_PATH), not here: contracts may not import it. The detail reads
// the name from `facts.policyPath`, falling back to the literal
// "draftmesh.policy.yml" in prose.
// ---------------------------------------------------------------------------

export type HumanMemberRole = "owner" | "editor" | "commenter";
export type HumanRequirementSource = "request" | "rule" | "policy_invalid";

export interface HumanRequiredFacts {
  source: HumanRequirementSource;
  /** The act that needs a person: a DocAction name ("approve", "answer", "decide", "edit", "rollback",
   *  "delete", "import", …) or "lift_requirement". */
  action: string;
  /** Member roles whose defaults allow the act, owner first. "lift_requirement" uses the "edit" roles. */
  roles: HumanMemberRole[];
  /** source "request": the marker carrying `requires`. */
  markerId?: string;
  requires?: MarkerRequirement;
  /** requires "addressee": the one person who may act. */
  addressee?: { name: string; principalId: string };
  /** source "rule": 0-based index into the policy file's `rules`. */
  ruleIndex?: number;
  /** source "rule" | "policy_invalid": always the engine's POLICY_FILE_PATH ("draftmesh.policy.yml"). */
  policyPath?: string;
  /** source "policy_invalid": the parse error, truncated to 300 chars. */
  policyError?: string;
  /** The refused call used a person's token or a connected app's grant, not their own sign-in. */
  viaToken?: true;
}

const ROLE_ORDER: readonly HumanMemberRole[] = ["owner", "editor", "commenter"];
const SOURCES: ReadonlySet<string> = new Set<HumanRequirementSource>(["request", "rule", "policy_invalid"]);
const MAX_ACTION_CHARS = 64;
const MAX_NAME_CHARS = 200;
const MAX_POLICY_ERROR_CHARS = 300;
const DEFAULT_POLICY_PATH = "draftmesh.policy.yml";

function cap(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * Field-by-field validate-and-rebuild of an untrusted value: a REST body, or a DocError a decorator
 * handed down. Returns undefined unless `source`, `action` and `roles` are valid. Unknown roles, wrong
 * types and extra keys are dropped. Names are capped at 200 chars and `policyError` at 300. Used by
 * respond.ts, the MCP envelope and the CLI rebuild.
 */
export function humanRequiredFactsOf(value: unknown): HumanRequiredFacts | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;

  const source = rec["source"];
  if (typeof source !== "string" || !SOURCES.has(source)) return undefined;
  const action = rec["action"];
  if (typeof action !== "string" || action === "" || action.length > MAX_ACTION_CHARS) return undefined;
  const rawRoles = rec["roles"];
  if (!Array.isArray(rawRoles)) return undefined;
  const present = new Set<unknown>(rawRoles);
  const roles = ROLE_ORDER.filter((role) => present.has(role));

  const facts: HumanRequiredFacts = { source: source as HumanRequirementSource, action, roles };

  const markerId = rec["markerId"];
  if (typeof markerId === "string" && markerId !== "") facts.markerId = cap(markerId, MAX_NAME_CHARS);
  const requires = rec["requires"];
  if (isMarkerRequirement(requires)) facts.requires = requires;
  const addressee = rec["addressee"];
  if (addressee !== null && typeof addressee === "object" && !Array.isArray(addressee)) {
    const a = addressee as Record<string, unknown>;
    const name = a["name"];
    const principalId = a["principalId"];
    if (typeof name === "string" && typeof principalId === "string") {
      facts.addressee = { name: cap(name, MAX_NAME_CHARS), principalId: cap(principalId, MAX_NAME_CHARS) };
    }
  }
  const ruleIndex = rec["ruleIndex"];
  if (typeof ruleIndex === "number" && Number.isInteger(ruleIndex) && ruleIndex >= 0) facts.ruleIndex = ruleIndex;
  const policyPath = rec["policyPath"];
  if (typeof policyPath === "string" && policyPath !== "") facts.policyPath = cap(policyPath, MAX_NAME_CHARS);
  const policyError = rec["policyError"];
  if (typeof policyError === "string") facts.policyError = cap(policyError, MAX_POLICY_ERROR_CHARS);
  if (rec["viaToken"] === true) facts.viaToken = true;

  return facts;
}

const ROLE_PLURALS: Record<HumanMemberRole, string> = {
  owner: "owners",
  editor: "editors",
  commenter: "commenters",
};

/** "Owners or editors can do it." · "Owners can do it." · "No one on this server can do it." */
function whoCanSentence(roles: readonly HumanMemberRole[]): string {
  const words = ROLE_ORDER.filter((r) => roles.includes(r)).map((r) => ROLE_PLURALS[r]);
  if (words.length === 0) return "No one on this server can do it.";
  const last = words.pop() as string;
  const list = words.length === 0 ? last : `${words.join(", ")} or ${last}`;
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} can do it.`;
}

/** Host- or document-supplied text that is safe to print bare (an id, a file path); anything else is quoted. */
function bareOrQuoted(value: string): string {
  return /^[A-Za-z0-9._/-]+$/.test(value) ? value : quoteUntrustedName(value);
}

/** The act as a verb phrase over "this": "approve this", "lift this requirement". */
function actPhrase(action: string): string {
  if (action === "lift_requirement") return "lift this requirement";
  return `${actionWord(action)} this`;
}

/** An action name as prose: a plain identifier reads bare, anything else is quoted as untrusted text. */
function actionWord(action: string): string {
  return /^[a-z][a-z_]*$/.test(action) ? action.replace(/_/g, " ") : quoteUntrustedName(action);
}

/** The context the detail is written in that the wire facts do not carry. */
export interface HumanRequiredDetailContext {
  /** The type of the marker `facts.markerId` names: it picks "question" or "sign-off request". */
  markerType?: MarkerType;
}

/** The thing a `request` names: "sign-off request <id>" or "question <id>". */
function requestLabel(facts: HumanRequiredFacts, context?: HumanRequiredDetailContext): string {
  const id = facts.markerId === undefined ? "" : ` ${bareOrQuoted(facts.markerId)}`;
  // The noun is what the marker IS. Only when the caller does not know its
  // type does the act stand in: a question is answered, the rest is signed off.
  const noun =
    context?.markerType === "question"
      ? "question"
      : context?.markerType === "approval_request"
        ? "sign-off request"
        : facts.action === "answer"
          ? "question"
          : "sign-off request";
  return `${noun}${id}`;
}

const HAND_OFF = "Reply in the thread with your reasoning and hand it to them.";
const TOKEN_NOTE =
  "A personal token or connected app doesn't count as a person, even its owner's: they do this signed in to DraftMesh in a browser.";

/**
 * The `detail` sentence. It names who can act and ends with the hand-off advice. Untrusted names go
 * through `quoteUntrustedName`. Examples:
 *  - request:  A person must approve this: sign-off request <markerId> requires a human. Owners or editors can do it. Reply in the thread with your reasoning and hand it to them.
 *  - addressee: Only "Dana" can approve this: sign-off request <markerId> requires its addressee. …
 *  - rule:     A person must approve this: rule 1 of draftmesh.policy.yml requires a human for approve here. …   (1-based in prose)
 *  - policy_invalid: This workspace's draftmesh.policy.yml is invalid, so agents may only read here until an owner fixes it: <error>.
 *
 * Claims nothing about what survived (the honesty invariant in error-policy.ts): it says only who
 * may act and how to hand the decision over.
 * A call made with a person's token (`viaToken`) also learns why their role was not enough.
 */
export function humanRequiredDetail(facts: HumanRequiredFacts, context?: HumanRequiredDetailContext): string {
  const detail = refusalDetail(facts, context);
  return facts.viaToken === true ? `${detail} ${TOKEN_NOTE}` : detail;
}

function refusalDetail(facts: HumanRequiredFacts, context?: HumanRequiredDetailContext): string {
  const policyPath = bareOrQuoted(facts.policyPath ?? DEFAULT_POLICY_PATH);
  switch (facts.source) {
    case "policy_invalid": {
      const error =
        facts.policyError === undefined || facts.policyError === "" ? "" : `: ${quoteUntrustedName(facts.policyError)}`;
      return `This workspace's ${policyPath} is invalid, so agents may only read here until an owner fixes it${error}.`;
    }
    case "rule": {
      const rule = facts.ruleIndex === undefined ? "a rule" : `rule ${facts.ruleIndex + 1}`;
      return (
        `A person must ${actPhrase(facts.action)}: ${rule} of ${policyPath} requires a human for ` +
        `${actionWord(facts.action)} here. ${whoCanSentence(facts.roles)} ${HAND_OFF}`
      );
    }
    case "request": {
      if (facts.requires === "addressee") {
        const who = facts.addressee === undefined ? "its addressee" : quoteUntrustedName(facts.addressee.name);
        return `Only ${who} can ${actPhrase(facts.action)}: ${requestLabel(facts, context)} requires its addressee. ${HAND_OFF}`;
      }
      return (
        `A person must ${actPhrase(facts.action)}: ${requestLabel(facts, context)} requires a human. ` +
        `${whoCanSentence(facts.roles)} ${HAND_OFF}`
      );
    }
  }
}
