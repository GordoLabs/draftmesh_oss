// Phase 2 policy rule model: validate a `PolicyDocument` from a plain object
// (p2-interfaces §1, brief p2-policy). Loading `draftmesh.policy.yml` is Phase 4;
// this module only checks the shape a loader will hand it. Pure, no I/O.

import { AGENT_ROLES, DOC_ACTIONS, FLOOR_ACTIONS } from "./types.js";
import type { AgentRole, DocAction, PolicyDocument, PolicyRule, RuleEffect } from "./types.js";
import { validateGlob } from "./glob.js";

/** A rule document that is not a valid Phase 2 `PolicyDocument`. */
export class PolicyParseError extends Error {
  readonly code = "policy_invalid";
  constructor(message: string) {
    super(message);
    this.name = "PolicyParseError";
  }
}

const DOC_ACTION_SET: ReadonlySet<string> = new Set<string>(DOC_ACTIONS);
const FLOOR_ACTION_SET: ReadonlySet<string> = new Set<string>(FLOOR_ACTIONS);
const AGENT_ROLE_SET: ReadonlySet<string> = new Set<string>(AGENT_ROLES);
const RULE_EFFECTS: ReadonlySet<string> = new Set<string>(["allow", "deny", "human"]);
const DOCUMENT_KEYS: ReadonlySet<string> = new Set<string>(["version", "rules"]);
const RULE_KEYS: ReadonlySet<string> = new Set<string>(["agents", "paths", "actions", "role"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate `raw` and return a frozen deep copy. Throws `PolicyParseError` whose message names the
 * offending location (`rules[2].actions.approve: …`). Unknown top-level and rule keys are errors.
 */
export function parsePolicyDocument(raw: unknown): PolicyDocument {
  if (!isPlainObject(raw)) throw new PolicyParseError("policy document must be an object");
  for (const key of Object.keys(raw)) {
    if (!DOCUMENT_KEYS.has(key)) throw new PolicyParseError(`${key}: unknown key (allowed: version, rules)`);
  }
  if (raw.version !== 1) throw new PolicyParseError("version: must be 1");
  const rawRules = raw.rules;
  if (!Array.isArray(rawRules)) throw new PolicyParseError("rules: must be an array");
  const rules: PolicyRule[] = [];
  rawRules.forEach((rawRule: unknown, index: number) => {
    rules.push(parseRule(rawRule, `rules[${index}]`));
  });
  const doc: PolicyDocument = { version: 1, rules: Object.freeze(rules) };
  return Object.freeze(doc);
}

function parseRule(raw: unknown, at: string): PolicyRule {
  if (!isPlainObject(raw)) throw new PolicyParseError(`${at}: must be an object`);
  for (const key of Object.keys(raw)) {
    if (!RULE_KEYS.has(key)) {
      throw new PolicyParseError(`${at}.${key}: unknown key (allowed: agents, paths, actions, role)`);
    }
  }
  const rule: {
    agents?: readonly string[];
    paths?: readonly string[];
    actions?: Readonly<Partial<Record<DocAction, RuleEffect>>>;
    role?: AgentRole;
  } = {};
  if (Object.hasOwn(raw, "agents")) rule.agents = parseGlobList(raw.agents, `${at}.agents`);
  if (Object.hasOwn(raw, "paths")) rule.paths = parseGlobList(raw.paths, `${at}.paths`);
  if (Object.hasOwn(raw, "actions")) rule.actions = parseActions(raw.actions, `${at}.actions`);
  if (Object.hasOwn(raw, "role")) {
    const role = raw.role;
    if (typeof role !== "string" || !AGENT_ROLE_SET.has(role)) {
      throw new PolicyParseError(`${at}.role: must be one of ${AGENT_ROLES.join(", ")}`);
    }
    rule.role = role as AgentRole;
  }
  return Object.freeze(rule);
}

function parseGlobList(raw: unknown, at: string): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new PolicyParseError(`${at}: must be a non-empty array of globs`);
  }
  const out: string[] = [];
  raw.forEach((item: unknown, index: number) => {
    if (typeof item !== "string") throw new PolicyParseError(`${at}[${index}]: must be a string`);
    const problem = validateGlob(item);
    if (problem !== null) throw new PolicyParseError(`${at}[${index}]: ${problem}`);
    out.push(item);
  });
  return Object.freeze(out);
}

function parseActions(raw: unknown, at: string): Readonly<Partial<Record<DocAction, RuleEffect>>> {
  if (!isPlainObject(raw)) throw new PolicyParseError(`${at}: must be an object of action: effect`);
  const out: Partial<Record<DocAction, RuleEffect>> = {};
  for (const key of Object.keys(raw)) {
    if (FLOOR_ACTION_SET.has(key)) {
      throw new PolicyParseError(
        `${at}.${key}: "${key}" is a floor action and can never be granted to an agent`,
      );
    }
    if (!DOC_ACTION_SET.has(key)) throw new PolicyParseError(`${at}.${key}: unknown action`);
    const effect = raw[key];
    if (typeof effect !== "string" || !RULE_EFFECTS.has(effect)) {
      throw new PolicyParseError(`${at}.${key}: effect must be one of allow, deny, human`);
    }
    out[key as DocAction] = effect as RuleEffect;
  }
  return Object.freeze(out);
}
