// Phase 2 shared contract: roles, actions and the policy evaluator interface.
// Written verbatim from p2-interfaces §1; later units import, never redefine.

import type { Capability, MarkerType } from "@draftmesh/contracts";

/** Human member roles. Exactly one owner is created at setup; more may be promoted. */
export type HumanRole = "owner" | "editor" | "commenter";
/** Agent roles. `collaborator` is the default for a new agent. */
export type AgentRole = "reader" | "reviewer" | "collaborator";
export type Role = HumanRole | AgentRole;
export const HUMAN_ROLES: readonly HumanRole[] = ["owner", "editor", "commenter"];
export const AGENT_ROLES: readonly AgentRole[] = ["reader", "reviewer", "collaborator"];
export const DEFAULT_AGENT_ROLE: AgentRole = "collaborator";

/** Document-plane actions. A rule file (Phase 4) may name only these. */
export const DOC_ACTIONS = [
  "read",              // list, read, read a version, history, marker query, assets, search
  "comment",           // add a comment / question / answer / approval_request; reply; comment-rated patches
  "suggest",           // add a suggestion; patch a suggestion's payload
  "edit",              // save; rewrite another author's marker payload; patch an approval marker
  "decide",            // accept or reject a suggestion
  "answer",            // resolve or (re)assign an ADDRESSED thread the caller is not a party to
  "approve",           // record a sign-off without being the addressee of an open request
  "rename",
  "delete",
  "restore",           // restore a deleted file; read the deleted list
  "rollback",
  "export",            // workspace zip export
  "import",            // workspace zip import
  "create_workspace",
  "organize_workspace" // workspace kind, part-of links, related links
] as const;
export type DocAction = (typeof DOC_ACTIONS)[number];

/** The fixed floor. Owner-only for people; NEVER grantable to an agent by any rule or role. */
export const FLOOR_ACTIONS = [
  "manage_members",      // list/promote/disable members, invites
  "manage_credentials",  // create/disable agents, mint/revoke other people's tokens
  "manage_policy",       // the rule file (Phase 4)
  "manage_storage",      // workspace store URLs, store settings
  "manage_auth"          // auth provider settings
] as const;
export type FloorAction = (typeof FLOOR_ACTIONS)[number];

export type Action = DocAction | FloorAction;

export type Decision = "allow" | "deny" | "human_required";

/** Who is asking. Built from MetaStore rows (see apps/server/src/oss/identity.ts policyPrincipalFor). */
export type PolicyPrincipal =
  /** `viaToken`: the call carries a member's personal token or a connected app's grant, not their own
   *  sign-in. A program may hold it, so it keeps the member's role but never counts as a person. */
  | { kind: "member"; id: string; role: HumanRole; viaToken?: true }
  | { kind: "agent"; id: string; name: string; role: AgentRole };

/** Facts about the marker an action targets, when it targets one. */
export interface PolicyMarkerFacts {
  type: MarkerType;
  /** The marker's stored `requires` (any value; the evaluator normalizes: unknown → "human"). */
  requires?: string;
  /** Phase 4, members only: the caller is the marker's addressee or its creator (host-computed). */
  callerIsParty?: boolean;
}

export type RuleEffect = "allow" | "deny" | "human";

/** One rule. Rules apply to agents, and to calls made with a member's token (see evaluate.ts); a
 *  signed-in member always gets role defaults. */
export interface PolicyRule {
  /** Globs over the agent's id OR name; absent = every agent. */
  agents?: readonly string[];
  /** Globs over workspace-relative doc paths; absent = every path, including workspace-grained (null path) calls. */
  paths?: readonly string[];
  /** Per-action effect. Keys are DocAction only; a floor action here is a parse error. */
  actions?: Readonly<Partial<Record<DocAction, RuleEffect>>>;
  /** Replaces the agent's role for evaluations this rule matches. */
  role?: AgentRole;
}

export interface PolicyDocument {
  version: 1;
  rules: readonly PolicyRule[];
}

/** Why a decision came out the way it did — for error shaping, never for authority. */
export interface PolicyVerdict {
  decision: Decision;
  source: "role" | "rule" | "floor" | "marker" | "invalid_policy";
  /** Index into PolicyDocument.rules when source === "rule" (or when a rule's `role` override applied). */
  ruleIndex?: number;
  /** The role the decision was taken under (after any rule `role` override). */
  role: Role;
  /** source "invalid_policy" (and every agent verdict of the invalid-policy evaluator): the parse error (≤300 chars). */
  policyError?: string;
}

/** Actions a marker requirement can gate. */
export const REQUIREMENT_GATED_ACTIONS: readonly DocAction[] = ["answer", "approve"];

/**
 * The engine's own copy of contracts' normalizeRequirement, with the same fail-closed semantics:
 * undefined/null → undefined; "human" | "addressee" → itself; any other present value → "human".
 * It is duplicated deliberately, because contracts lands in parallel in wave 0. p4-decorator's tests
 * pin the two as equal over a table of inputs.
 */
export function normalizeMarkerRequirement(raw: unknown): "human" | "addressee" | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw === "human" || raw === "addressee") return raw;
  return "human";
}

export interface PolicyEvaluator {
  /** Pure: (principal, action, path, marker?) -> decision. `path` null = workspace-grained call. */
  evaluate(principal: PolicyPrincipal, action: Action, path: string | null, marker?: PolicyMarkerFacts): Decision;
  explain(principal: PolicyPrincipal, action: Action, path: string | null, marker?: PolicyMarkerFacts): PolicyVerdict;
  /**
   * True when any rule with a `paths` filter can match this principal. A caller that cannot filter
   * per path (sweep search, zip export) must then refuse or filter conservatively. For a member's
   * token, `action` asks instead whether any rule can hold back that action somewhere.
   */
  pathScoped(principal: PolicyPrincipal, action?: Action): boolean;
}

/** Phase 4 hook: where `draftmesh.policy.yml` will be loaded from. Phase 2 never constructs one. */
export interface PolicySource {
  load(): Promise<PolicyDocument | null>;
}

/** Role defaults. "A" allow, "D" deny. Floor actions: owner only. VERBATIM table. */
export const ROLE_DEFAULTS: Readonly<Record<Role, Readonly<Record<Action, "allow" | "deny">>>> = {
  owner: {
    read: "allow", comment: "allow", suggest: "allow", edit: "allow", decide: "allow", answer: "allow",
    approve: "allow", rename: "allow", delete: "allow", restore: "allow", rollback: "allow",
    export: "allow", import: "allow", create_workspace: "allow", organize_workspace: "allow",
    manage_members: "allow", manage_credentials: "allow", manage_policy: "allow",
    manage_storage: "allow", manage_auth: "allow",
  },
  editor: {
    read: "allow", comment: "allow", suggest: "allow", edit: "allow", decide: "allow", answer: "allow",
    approve: "allow", rename: "allow", delete: "allow", restore: "allow", rollback: "allow",
    export: "allow", import: "allow", create_workspace: "allow", organize_workspace: "allow",
    manage_members: "deny", manage_credentials: "deny", manage_policy: "deny",
    manage_storage: "deny", manage_auth: "deny",
  },
  commenter: {
    read: "allow", comment: "allow", suggest: "deny", edit: "deny", decide: "deny", answer: "deny",
    approve: "deny", rename: "deny", delete: "deny", restore: "deny", rollback: "deny",
    export: "deny", import: "deny", create_workspace: "deny", organize_workspace: "deny",
    manage_members: "deny", manage_credentials: "deny", manage_policy: "deny",
    manage_storage: "deny", manage_auth: "deny",
  },
  reader: {
    read: "allow", comment: "deny", suggest: "deny", edit: "deny", decide: "deny", answer: "deny",
    approve: "deny", rename: "deny", delete: "deny", restore: "deny", rollback: "deny",
    export: "deny", import: "deny", create_workspace: "deny", organize_workspace: "deny",
    manage_members: "deny", manage_credentials: "deny", manage_policy: "deny",
    manage_storage: "deny", manage_auth: "deny",
  },
  reviewer: {
    read: "allow", comment: "allow", suggest: "allow", edit: "deny", decide: "deny", answer: "deny",
    approve: "deny", rename: "deny", delete: "deny", restore: "deny", rollback: "deny",
    export: "deny", import: "deny", create_workspace: "deny", organize_workspace: "deny",
    manage_members: "deny", manage_credentials: "deny", manage_policy: "deny",
    manage_storage: "deny", manage_auth: "deny",
  },
  collaborator: {
    read: "allow", comment: "allow", suggest: "allow", edit: "allow", decide: "allow", answer: "allow",
    approve: "allow", rename: "allow", delete: "allow", restore: "allow", rollback: "allow",
    export: "allow", import: "allow", create_workspace: "allow", organize_workspace: "allow",
    manage_members: "deny", manage_credentials: "deny", manage_policy: "deny",
    manage_storage: "deny", manage_auth: "deny",
  },
};

/** The capability a role is served at (UI capping via x-dm-capability, x-dm-api-token ceiling). */
export const ROLE_CAPABILITY: Readonly<Record<Role, Capability>> = {
  owner: "edit", editor: "edit", collaborator: "edit",
  reviewer: "suggest", commenter: "comment", reader: "view",
};

/** The capability named as `required` in a capability_too_low refusal for an action. */
export const ACTION_REQUIRED_CAPABILITY: Readonly<Record<Action, Capability>> = {
  read: "view", comment: "comment", suggest: "suggest", edit: "edit", decide: "edit",
  answer: "edit", approve: "edit", rename: "edit", delete: "edit", restore: "edit",
  rollback: "edit", export: "edit", import: "edit", create_workspace: "edit",
  organize_workspace: "edit", manage_members: "edit", manage_credentials: "edit",
  manage_policy: "edit", manage_storage: "edit", manage_auth: "edit",
};

export function isFloorAction(action: Action): action is FloorAction {
  return (FLOOR_ACTIONS as readonly string[]).includes(action);
}
