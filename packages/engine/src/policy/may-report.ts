// Phase 4 (p4-interfaces §4.5): what a caller may do at a path, for `whoami` and `list_people`.
// A report, never authority: every write still goes through the evaluator. Never throws; a
// malformed principal (or an evaluator that throws) reports every action as `deny`.

import { FALLBACK_ROLE, checkPrincipal } from "./principal.js";
import type { PolicyFileState } from "./policy-file.js";
import { DOC_ACTIONS } from "./types.js";
import type { Decision, DocAction, PolicyEvaluator, PolicyPrincipal, PolicyVerdict, Role } from "./types.js";

export interface MayReport {
  path: string | null;
  /** The caller's own role (before any rule override). */
  role: Role;
  actions: Readonly<Record<DocAction, Decision>>;
  /** For each action a rule decided, that rule's 0-based index. */
  rules?: Readonly<Partial<Record<DocAction, number>>>;
  policy: PolicyFileState;
  policyError?: string;
}

const POLICY_STATES: ReadonlySet<string> = new Set<string>(["none", "file", "invalid"]);

export function buildMayReport(
  evaluator: PolicyEvaluator,
  principal: PolicyPrincipal,
  path: string | null,
  policy: { state: PolicyFileState; error?: string },
): MayReport {
  const checked = safeCheck(principal);
  const actions = {} as Record<DocAction, Decision>;
  const rules: Partial<Record<DocAction, number>> = {};
  let ruleCount = 0;
  for (const action of DOC_ACTIONS) {
    if (checked === null) {
      actions[action] = "deny";
      continue;
    }
    let verdict: PolicyVerdict | null;
    try {
      verdict = evaluator.explain(principal, action, path);
    } catch {
      verdict = null;
    }
    const decision = verdict?.decision;
    actions[action] =
      decision === "allow" || decision === "deny" || decision === "human_required" ? decision : "deny";
    if (verdict?.source === "rule" && typeof verdict.ruleIndex === "number") {
      rules[action] = verdict.ruleIndex;
      ruleCount += 1;
    }
  }

  const state: PolicyFileState = POLICY_STATES.has(policy?.state) ? policy.state : "invalid";
  const report: MayReport = {
    path: typeof path === "string" ? path : null,
    role: checked?.role ?? FALLBACK_ROLE,
    actions: Object.freeze(actions),
    policy: state,
  };
  if (ruleCount > 0) report.rules = Object.freeze(rules);
  if (state === "invalid" && typeof policy?.error === "string") report.policyError = policy.error;
  return report;
}

function safeCheck(principal: unknown): ReturnType<typeof checkPrincipal> {
  try {
    return checkPrincipal(principal);
  } catch {
    return null;
  }
}
