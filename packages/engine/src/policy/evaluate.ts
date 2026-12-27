// Phase 2 policy evaluator (p2-interfaces §1.1): pure
// (principal, action, path, marker?) -> allow | deny | human_required.
//
// This is the authority every doc decision goes through, so it fails closed:
// an unknown action (cast), a malformed principal (cast), a non-string non-null
// path, or an unrecognised rule effect all yield `deny`, and `evaluate` /
// `explain` never throw. No I/O and no `node:` imports — it must run in the
// browser bundle later.
//
// Phase 4 (p4-interfaces §4.2): a `marker` whose `requires` is set gates
// `answer` / `approve` (REQUIREMENT_GATED_ACTIONS). An agent gets
// `human_required` (source "marker"), which beats any rule `allow` and any role
// default; a member gets `deny` (source "marker") only for an `addressee`
// requirement it is not a party to, and only after its own role default allowed
// the action. A marker with no requirement, or an ungated action, gives exactly
// the Phase 2 answer.
//
// A member's call made with a token (`viaToken`) keeps the member's role as its ceiling, but it cannot
// prove a person acted. So a marker requirement answers `human_required`, and the rules narrow it (see
// `tokenRuleVerdict`). Reading is never narrowed: a token reads what its member reads.

import {
  AGENT_ROLES,
  DOC_ACTIONS,
  FLOOR_ACTIONS,
  REQUIREMENT_GATED_ACTIONS,
  ROLE_DEFAULTS,
  isFloorAction,
  normalizeMarkerRequirement,
} from "./types.js";
import type {
  Action,
  AgentRole,
  Decision,
  PolicyDocument,
  PolicyEvaluator,
  PolicyMarkerFacts,
  PolicyPrincipal,
  PolicyVerdict,
  Role,
} from "./types.js";
import { globMatch } from "./glob.js";
import { PolicyParseError } from "./rules.js";
import { FALLBACK_ROLE, checkPrincipal } from "./principal.js";

const KNOWN_ACTIONS: ReadonlySet<string> = new Set<string>([...DOC_ACTIONS, ...FLOOR_ACTIONS]);
const AGENT_ROLE_SET: ReadonlySet<string> = new Set<string>(AGENT_ROLES);
const GATED_ACTION_SET: ReadonlySet<string> = new Set<string>(REQUIREMENT_GATED_ACTIONS);

/** An immutable, structurally checked snapshot of one rule. */
interface CompiledRule {
  readonly agents: readonly string[] | null;
  readonly paths: readonly string[] | null;
  /** Own entries of `rule.actions`, copied; values are checked at evaluation time. */
  readonly actions: ReadonlyMap<string, unknown>;
  readonly role: AgentRole | null;
}

/**
 * Build an evaluator over `doc` (absent / null = role defaults only). The document is copied at
 * build time, so mutating it afterwards changes nothing. The copy checks STRUCTURE only (arrays of
 * strings, an actions object, a valid `role`) and throws `PolicyParseError` on structural garbage;
 * semantic validation (glob syntax, floor/unknown action keys, effect values) is
 * `parsePolicyDocument`'s job. A floor key smuggled into a hand-built document is inert: floor
 * actions are decided before any rule is consulted.
 */
export function createPolicyEvaluator(doc?: PolicyDocument | null): PolicyEvaluator {
  const rules = compileDocument(doc);

  const explain = (
    principal: PolicyPrincipal,
    action: Action,
    path: string | null,
    marker?: PolicyMarkerFacts,
  ): PolicyVerdict => {
    try {
      return explainChecked(rules, principal, action, path, marker);
    } catch {
      return { decision: "deny", source: "role", role: FALLBACK_ROLE };
    }
  };

  const evaluator: PolicyEvaluator = {
    evaluate: (principal, action, path, marker) => explain(principal, action, path, marker).decision,
    explain,
    pathScoped: (principal, action) => {
      try {
        const checked = checkPrincipal(principal);
        // A malformed principal is answered conservatively: its callers must filter.
        if (checked === null) return true;
        if (checked.kind === "member") {
          // With an action, a rule for the whole workspace counts too: an earlier path rule can allow
          // what it holds back everywhere else.
          return (
            checked.viaToken &&
            rules.some((rule) => (action !== undefined || (rule.paths?.length ?? 0) > 0) && narrowsTokens(rule, action))
          );
        }
        return rules.some(
          (rule) => rule.paths !== null && rule.paths.length > 0 && agentsMatch(rule, checked),
        );
      } catch {
        return true;
      }
    },
  };
  return Object.freeze(evaluator);
}

/** Pure one-shot form of `createPolicyEvaluator(doc).evaluate(...)`. Never throws; a malformed doc denies. */
export function evaluatePolicy(
  doc: PolicyDocument | null | undefined,
  principal: PolicyPrincipal,
  action: Action,
  path: string | null,
  marker?: PolicyMarkerFacts,
): Decision {
  return explainPolicy(doc, principal, action, path, marker).decision;
}

/** Pure one-shot form of `createPolicyEvaluator(doc).explain(...)`. Never throws; a malformed doc denies. */
export function explainPolicy(
  doc: PolicyDocument | null | undefined,
  principal: PolicyPrincipal,
  action: Action,
  path: string | null,
  marker?: PolicyMarkerFacts,
): PolicyVerdict {
  let evaluator: PolicyEvaluator;
  try {
    evaluator = createPolicyEvaluator(doc);
  } catch {
    return { decision: "deny", source: "role", role: safeRole(principal) };
  }
  return evaluator.explain(principal, action, path, marker);
}

function explainChecked(
  rules: readonly CompiledRule[],
  principal: PolicyPrincipal,
  action: Action,
  path: string | null,
  marker: PolicyMarkerFacts | undefined,
): PolicyVerdict {
  const checked = checkPrincipal(principal);
  if (checked === null) return { decision: "deny", source: "role", role: FALLBACK_ROLE };
  if (typeof action !== "string" || !KNOWN_ACTIONS.has(action)) {
    return { decision: "deny", source: "role", role: checked.role };
  }
  const requirement = gatingRequirement(action, marker);

  // Rule 2: members always get their role defaults (floor actions included: owner only). A role
  // deny stands first; an `addressee` requirement the member is not a party to then denies.
  if (checked.kind === "member") {
    const decision = ROLE_DEFAULTS[checked.role][action];
    if (checked.viaToken && !isFloorAction(action) && action !== "read") {
      if (path !== null && typeof path !== "string") {
        return { decision: "deny", source: "role", role: checked.role };
      }
      if (decision === "allow" && requirement !== undefined) {
        return { decision: "human_required", source: "marker", role: checked.role };
      }
      // A `human` rule answers even where the role denies: being asked by name can lift the role's
      // deny (the addressee door), and must not lift the rule.
      const ruled = tokenRuleVerdict(rules, action, path, checked.role);
      if (ruled !== null && (decision === "allow" || ruled.decision === "human_required")) return ruled;
      return { decision, source: "role", role: checked.role };
    }
    if (
      decision === "allow" &&
      requirement === "addressee" &&
      (marker as { callerIsParty?: unknown }).callerIsParty !== true
    ) {
      return { decision: "deny", source: "marker", role: checked.role };
    }
    return { decision, source: "role", role: checked.role };
  }

  // Rule 1: the floor is never reachable by an agent, whatever any rule or role says.
  if (isFloorAction(action)) return { decision: "deny", source: "floor", role: checked.role };

  if (path !== null && typeof path !== "string") {
    return { decision: "deny", source: "role", role: checked.role };
  }

  const match = firstMatchingRule(rules, checked, path);

  // Phase 4 §4.2 step 2: a marker requirement makes answer / approve a human's act for every
  // agent. It beats any rule `allow` and any role default. The verdict's role is the role the
  // agent would have held (after a matching rule's `role` override), as for every other verdict.
  if (requirement !== undefined) {
    if (match !== null && match.rule.role !== null) {
      return { decision: "human_required", source: "marker", ruleIndex: match.ruleIndex, role: match.rule.role };
    }
    return { decision: "human_required", source: "marker", role: checked.role };
  }

  // Rule 3: first matching rule, in document order.
  if (match !== null) {
    const { rule, ruleIndex } = match;
    const role: AgentRole = rule.role ?? checked.role;
    if (!rule.actions.has(action)) {
      return { decision: ROLE_DEFAULTS[role][action], source: "role", ruleIndex, role };
    }
    const effect = rule.actions.get(action);
    const decision: Decision =
      effect === "allow" ? "allow" : effect === "human" ? "human_required" : "deny";
    return { decision, source: "rule", ruleIndex, role };
  }

  return { decision: ROLE_DEFAULTS[checked.role][action], source: "role", role: checked.role };
}

/** The requirement that gates `action` on `marker`, or undefined when none does. Fail closed. */
function gatingRequirement(
  action: Action,
  marker: PolicyMarkerFacts | undefined,
): "human" | "addressee" | undefined {
  if (marker === undefined || marker === null || !GATED_ACTION_SET.has(action)) return undefined;
  return normalizeMarkerRequirement((marker as { requires?: unknown }).requires);
}

function pathMatches(rule: CompiledRule, path: string | null): boolean {
  if (rule.paths === null) return true;
  return path !== null && rule.paths.some((glob) => globMatch(glob, path));
}

/** A rule for every agent: no `agents` filter, or one holding a glob that matches any name. */
function namesEveryAgent(rule: CompiledRule): boolean {
  return rule.agents === null || rule.agents.some((glob) => glob === "*" || glob === "**");
}

/** What a rule says about a token's `action`: null when the rule isn't about tokens. */
function tokenEffect(rule: CompiledRule, action: Action): "allow" | "deny" | "human" | null {
  const effect = rule.actions.get(action);
  if (effect === "human") return "human";
  if (!namesEveryAgent(rule)) return null;
  if (effect !== undefined) return effect === "allow" ? "allow" : "deny";
  return rule.role === null || ROLE_DEFAULTS[rule.role][action] === "allow" ? "allow" : "deny";
}

/** Whether a rule can hold back a token's `action`, or any action but reading when none is given. */
function narrowsTokens(rule: CompiledRule, action?: Action): boolean {
  const actions = (action === undefined ? DOC_ACTIONS : [action]).filter((a) => a !== "read");
  return actions.some((a) => ["deny", "human"].includes(tokenEffect(rule, a) ?? "allow"));
}

/**
 * What the rules say about a call made with a member's token, or null when they leave the member's
 * role alone. The holder is unknown, so in document order: a `human` effect applies whichever agents
 * the rule names, and otherwise the first rule for every agent decides. Any other rule for named
 * agents is skipped, so an `allow` meant for one agent never admits a token. Rules only narrow.
 */
function tokenRuleVerdict(
  rules: readonly CompiledRule[],
  action: Action,
  path: string | null,
  memberRole: Role,
): PolicyVerdict | null {
  for (const [ruleIndex, rule] of rules.entries()) {
    if (!pathMatches(rule, path)) continue;
    const effect = tokenEffect(rule, action);
    if (effect === null) continue;
    if (effect === "allow") return null;
    return { decision: effect === "human" ? "human_required" : "deny", source: "rule", ruleIndex, role: memberRole };
  }
  return null;
}

function firstMatchingRule(
  rules: readonly CompiledRule[],
  agent: { id: string; name: string },
  path: string | null,
): { rule: CompiledRule; ruleIndex: number } | null {
  for (const [ruleIndex, rule] of rules.entries()) {
    if (!agentsMatch(rule, agent)) continue;
    if (rule.paths !== null) {
      if (path === null) continue;
      const p = path;
      if (!rule.paths.some((glob) => globMatch(glob, p))) continue;
    }
    return { rule, ruleIndex };
  }
  return null;
}

function agentsMatch(rule: CompiledRule, agent: { id: string; name: string }): boolean {
  if (rule.agents === null) return true;
  return rule.agents.some((glob) => globMatch(glob, agent.id) || globMatch(glob, agent.name));
}

function safeRole(principal: unknown): Role {
  try {
    return checkPrincipal(principal)?.role ?? FALLBACK_ROLE;
  } catch {
    return FALLBACK_ROLE;
  }
}

function compileDocument(doc: PolicyDocument | null | undefined): readonly CompiledRule[] {
  if (doc === undefined || doc === null) return Object.freeze([]);
  if (typeof doc !== "object") throw new PolicyParseError("policy document must be an object");
  const rawRules: unknown = (doc as { rules?: unknown }).rules;
  if (!Array.isArray(rawRules)) throw new PolicyParseError("rules: must be an array");
  const compiled = rawRules.map((rule: unknown, index: number) => compileRule(rule, `rules[${index}]`));
  return Object.freeze(compiled);
}

function compileRule(raw: unknown, at: string): CompiledRule {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PolicyParseError(`${at}: must be an object`);
  }
  const rule = raw as Record<string, unknown>;
  const agents = compileStrings(rule.agents, `${at}.agents`);
  const paths = compileStrings(rule.paths, `${at}.paths`);

  const actions = new Map<string, unknown>();
  const rawActions = rule.actions;
  if (rawActions !== undefined) {
    if (typeof rawActions !== "object" || rawActions === null || Array.isArray(rawActions)) {
      throw new PolicyParseError(`${at}.actions: must be an object`);
    }
    for (const [key, value] of Object.entries(rawActions as Record<string, unknown>)) {
      actions.set(key, value);
    }
  }

  const rawRole = rule.role;
  let role: AgentRole | null = null;
  if (rawRole !== undefined) {
    if (typeof rawRole !== "string" || !AGENT_ROLE_SET.has(rawRole)) {
      throw new PolicyParseError(`${at}.role: must be one of ${AGENT_ROLES.join(", ")}`);
    }
    role = rawRole as AgentRole;
  }

  return Object.freeze({ agents, paths, actions, role });
}

function compileStrings(raw: unknown, at: string): readonly string[] | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || !raw.every((item: unknown) => typeof item === "string")) {
    throw new PolicyParseError(`${at}: must be an array of strings`);
  }
  return Object.freeze([...(raw as string[])]);
}
