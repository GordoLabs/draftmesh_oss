// Small PolicyEvaluators for the policy-store tests. The real evaluator lives
// in packages/engine/src/policy/evaluate.ts (the `policy` unit); these code
// against the same interface from ROLE_DEFAULTS alone so the decorator's
// tests do not depend on it.

import {
  ROLE_DEFAULTS,
  isFloorAction,
  type Action,
  type Decision,
  type PolicyEvaluator,
  type PolicyMarkerFacts,
  type PolicyPrincipal,
  type PolicyVerdict,
} from "@draftmesh/engine/policy/types";

/** Pure ROLE_DEFAULTS lookup; never path-scoped. */
export function roleDefaultEvaluator(): PolicyEvaluator {
  const explain = (principal: PolicyPrincipal, action: Action): PolicyVerdict => {
    if (principal.kind === "agent" && isFloorAction(action)) {
      return { decision: "deny", source: "floor", role: principal.role };
    }
    return { decision: ROLE_DEFAULTS[principal.role][action], source: "role", role: principal.role };
  };
  return {
    evaluate: (principal, action) => explain(principal, action).decision,
    explain: (principal, action) => explain(principal, action),
    pathScoped: () => false,
  };
}

export interface ScriptedEvaluatorOptions {
  /** Path PREFIXES an agent may not `read` (a rule with `paths`, `read: deny`). */
  denyReadAgentPaths?: string[];
  /** Actions that answer `human_required` for everyone (a rule with `human`). */
  human?: Action[];
}

/**
 * ROLE_DEFAULTS plus two scripted rules: `human` actions answer
 * `human_required` (rule 0), and an agent's `read` under a denied prefix is
 * denied (rule 1). `pathScoped` is true for agents iff prefixes were given.
 */
export function scriptedEvaluator(opts: ScriptedEvaluatorOptions = {}): PolicyEvaluator {
  const prefixes = opts.denyReadAgentPaths ?? [];
  const human = new Set<Action>(opts.human ?? []);
  const explain = (
    principal: PolicyPrincipal,
    action: Action,
    path: string | null,
    _marker?: PolicyMarkerFacts
  ): PolicyVerdict => {
    if (principal.kind === "agent" && isFloorAction(action)) {
      return { decision: "deny", source: "floor", role: principal.role };
    }
    if (human.has(action)) {
      return { decision: "human_required", source: "rule", ruleIndex: 0, role: principal.role };
    }
    if (
      principal.kind === "agent" &&
      action === "read" &&
      path !== null &&
      prefixes.some((p) => path.startsWith(p))
    ) {
      return { decision: "deny", source: "rule", ruleIndex: 1, role: principal.role };
    }
    const decision: Decision = ROLE_DEFAULTS[principal.role][action];
    return { decision, source: "role", role: principal.role };
  };
  return {
    evaluate: (principal, action, path, marker) => explain(principal, action, path, marker).decision,
    explain,
    pathScoped: (principal) => principal.kind === "agent" && prefixes.length > 0,
  };
}
