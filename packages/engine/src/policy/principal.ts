// Internal: the one structural check of a (possibly cast) policy principal, shared by the
// evaluator and the invalid-policy evaluator. Not re-exported from the policy index.

import { AGENT_ROLES, HUMAN_ROLES } from "./types.js";
import type { AgentRole, HumanRole, Role } from "./types.js";

const HUMAN_ROLE_SET: ReadonlySet<string> = new Set<string>(HUMAN_ROLES);
const AGENT_ROLE_SET: ReadonlySet<string> = new Set<string>(AGENT_ROLES);

/** The role reported in a verdict when the principal itself is unusable. Authority never reads it. */
export const FALLBACK_ROLE: Role = "reader";

export type CheckedPrincipal =
  | { kind: "member"; id: string; role: HumanRole; viaToken: boolean }
  | { kind: "agent"; id: string; name: string; role: AgentRole };

/** Read a (possibly cast) principal once into a checked copy, or null when it is malformed. */
export function checkPrincipal(principal: unknown): CheckedPrincipal | null {
  if (typeof principal !== "object" || principal === null) return null;
  const raw = principal as Record<string, unknown>;
  const kind = raw.kind;
  const id = raw.id;
  const role = raw.role;
  if (typeof id !== "string" || typeof role !== "string") return null;
  if (kind === "member") {
    if (!HUMAN_ROLE_SET.has(role)) return null;
    // Fail closed: anything present but `false` marks a token call.
    const viaToken = raw.viaToken !== undefined && raw.viaToken !== false;
    return { kind: "member", id, role: role as HumanRole, viaToken };
  }
  if (kind === "agent") {
    const name = raw.name;
    if (typeof name !== "string" || !AGENT_ROLE_SET.has(role)) return null;
    return { kind: "agent", id, name, role: role as AgentRole };
  }
  return null;
}
