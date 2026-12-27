// Phase 2 policy evaluator (p2-interfaces §1.1): role defaults, the agent floor,
// first-match-wins rules with per-action effects and role override, pathScoped,
// and fail-closed handling of cast garbage.

import { describe, expect, it } from "vitest";
import type { MarkerType } from "@draftmesh/contracts";
import {
  createPolicyEvaluator,
  evaluatePolicy,
  explainPolicy,
} from "../../src/policy/evaluate.js";
import { PolicyParseError, parsePolicyDocument } from "../../src/policy/rules.js";
import {
  AGENT_ROLES,
  DOC_ACTIONS,
  FLOOR_ACTIONS,
  HUMAN_ROLES,
  ROLE_DEFAULTS,
} from "../../src/policy/types.js";
import type {
  Action,
  AgentRole,
  HumanRole,
  PolicyDocument,
  PolicyMarkerFacts,
  PolicyPrincipal,
  Role,
} from "../../src/policy/types.js";

const ALL_ACTIONS: readonly Action[] = [...DOC_ACTIONS, ...FLOOR_ACTIONS];
const ALL_ROLES: readonly Role[] = [...HUMAN_ROLES, ...AGENT_ROLES];
const MARKER_TYPES: readonly MarkerType[] = [
  "comment",
  "question",
  "answer",
  "suggestion",
  "approval",
  "approval_request",
];

const member = (role: HumanRole, id = `m-${role}`): PolicyPrincipal => ({ kind: "member", id, role });
const agent = (role: AgentRole, name = "bot", id = "a-01"): PolicyPrincipal => ({
  kind: "agent",
  id,
  name,
  role,
});
const principalFor = (role: Role): PolicyPrincipal =>
  (HUMAN_ROLES as readonly Role[]).includes(role) ? member(role as HumanRole) : agent(role as AgentRole);

/** Rules go through the real parser, so every fixture is a document a rule file could hold. */
const doc = (...rules: unknown[]): PolicyDocument => parsePolicyDocument({ version: 1, rules });

describe("no document: role defaults", () => {
  it("every role x action equals ROLE_DEFAULTS, for a null path and a doc path", () => {
    expect(ALL_ROLES).toHaveLength(6);
    expect(ALL_ACTIONS).toHaveLength(20);
    const evaluators = [createPolicyEvaluator(), createPolicyEvaluator(null)];
    for (const evaluator of evaluators) {
      for (const role of ALL_ROLES) {
        const principal = principalFor(role);
        for (const action of ALL_ACTIONS) {
          for (const path of [null, "a.md"]) {
            const expected = ROLE_DEFAULTS[role][action];
            expect(evaluator.evaluate(principal, action, path), `${role} ${action} ${path}`).toBe(expected);
            expect(evaluatePolicy(null, principal, action, path)).toBe(expected);
            const verdict = evaluator.explain(principal, action, path);
            expect(verdict.decision).toBe(expected);
            expect(verdict.role).toBe(role);
            expect(verdict.ruleIndex).toBeUndefined();
            const agentFloor = principal.kind === "agent" && (FLOOR_ACTIONS as readonly string[]).includes(action);
            expect(verdict.source).toBe(agentFloor ? "floor" : "role");
          }
        }
      }
    }
  });

  it("owner alone holds the floor among members", () => {
    const evaluator = createPolicyEvaluator();
    for (const action of FLOOR_ACTIONS) {
      expect(evaluator.explain(member("owner"), action, null)).toEqual({
        decision: "allow",
        source: "role",
        role: "owner",
      });
      expect(evaluator.evaluate(member("editor"), action, null)).toBe("deny");
      expect(evaluator.evaluate(member("commenter"), action, null)).toBe("deny");
    }
  });
});

describe("the agent floor", () => {
  it("a document granting a floor action cannot be built", () => {
    expect(() =>
      parsePolicyDocument({ version: 1, rules: [{ actions: { manage_members: "allow" } }] }),
    ).toThrow(PolicyParseError);
  });

  it("a hand-built document naming floor actions still denies every agent role, source floor", () => {
    const allFloor = Object.fromEntries(FLOOR_ACTIONS.map((a) => [a, "allow"]));
    const handBuilt = {
      version: 1,
      rules: [{ actions: allFloor }, { agents: ["bot"], role: "collaborator", actions: allFloor }],
    } as unknown as PolicyDocument;
    const evaluator = createPolicyEvaluator(handBuilt);
    for (const role of AGENT_ROLES) {
      for (const action of FLOOR_ACTIONS) {
        for (const path of [null, "a.md"]) {
          expect(evaluator.explain(agent(role), action, path)).toEqual({ decision: "deny", source: "floor", role });
          expect(evaluatePolicy(handBuilt, agent(role), action, path)).toBe("deny");
        }
      }
    }
  });

  it("a role override does not unlock the floor", () => {
    const evaluator = createPolicyEvaluator(doc({ agents: ["bot"], role: "collaborator" }));
    for (const action of FLOOR_ACTIONS) {
      expect(evaluator.explain(agent("reader"), action, "a.md")).toEqual({
        decision: "deny",
        source: "floor",
        role: "reader",
      });
    }
  });
});

describe("rule matching", () => {
  it("first match wins", () => {
    const evaluator = createPolicyEvaluator(
      doc({ agents: ["bot"], actions: { edit: "deny" } }, { agents: ["bot"], actions: { edit: "allow" } }),
    );
    expect(evaluator.explain(agent("collaborator"), "edit", "a.md")).toEqual({
      decision: "deny",
      source: "rule",
      ruleIndex: 0,
      role: "collaborator",
    });
  });

  it("a first rule that does not match is skipped", () => {
    const evaluator = createPolicyEvaluator(
      doc({ agents: ["other"], actions: { edit: "deny" } }, { agents: ["bot"], actions: { edit: "human" } }),
    );
    expect(evaluator.explain(agent("collaborator"), "edit", "a.md")).toEqual({
      decision: "human_required",
      source: "rule",
      ruleIndex: 1,
      role: "collaborator",
    });
  });

  it("a matching rule without an entry for the action still stops the scan (role default, ruleIndex set)", () => {
    const evaluator = createPolicyEvaluator(
      doc({ agents: ["bot"], actions: { comment: "deny" } }, { agents: ["bot"], actions: { edit: "deny" } }),
    );
    expect(evaluator.explain(agent("collaborator"), "edit", "a.md")).toEqual({
      decision: "allow",
      source: "role",
      ruleIndex: 0,
      role: "collaborator",
    });
  });

  it("agents globs match by id and by name", () => {
    const evaluator = createPolicyEvaluator(doc({ agents: ["a-7*", "Jig"], actions: { read: "deny" } }));
    expect(evaluator.evaluate(agent("reader", "someone", "a-77"), "read", "x.md")).toBe("deny");
    expect(evaluator.evaluate(agent("reader", "Jig", "a-01"), "read", "x.md")).toBe("deny");
    expect(evaluator.evaluate(agent("reader", "jig", "a-01"), "read", "x.md")).toBe("allow");
    expect(evaluator.evaluate(agent("reader", "other", "b-77"), "read", "x.md")).toBe("allow");
  });

  it("absent agents matches every agent", () => {
    const evaluator = createPolicyEvaluator(doc({ actions: { read: "deny" } }));
    for (const role of AGENT_ROLES) {
      expect(evaluator.evaluate(agent(role, `n-${role}`, `id-${role}`), "read", null)).toBe("deny");
    }
  });

  it("members are never affected by any rule", () => {
    const denyAll = Object.fromEntries(DOC_ACTIONS.map((a) => [a, "deny"]));
    const evaluator = createPolicyEvaluator(
      doc({ actions: denyAll }, { agents: ["**"], paths: ["**"], actions: denyAll, role: "reader" }),
    );
    for (const role of HUMAN_ROLES) {
      for (const action of ALL_ACTIONS) {
        for (const path of [null, "a.md", "secret/x.md"]) {
          expect(evaluator.explain(member(role), action, path)).toEqual({
            decision: ROLE_DEFAULTS[role][action],
            source: "role",
            role,
          });
        }
      }
    }
    // Same names as the member ids don't help an agent-only rule reach members either.
    const byId = createPolicyEvaluator(doc({ agents: ["m-*"], actions: { read: "deny" } }));
    expect(byId.evaluate(member("commenter"), "read", "a.md")).toBe("allow");
  });

  it("paths: a secret/** rule denies inside, not outside, and never matches a null path", () => {
    const evaluator = createPolicyEvaluator(doc({ paths: ["secret/**"], actions: { read: "deny" } }));
    const bot = agent("reader");
    expect(evaluator.explain(bot, "read", "secret/a.md")).toEqual({
      decision: "deny",
      source: "rule",
      ruleIndex: 0,
      role: "reader",
    });
    expect(evaluator.evaluate(bot, "read", "secret/x/y.md")).toBe("deny");
    expect(evaluator.evaluate(bot, "read", "public/a.md")).toBe("allow");
    expect(evaluator.explain(bot, "read", null)).toEqual({ decision: "allow", source: "role", role: "reader" });
  });

  it("a rule without paths applies to workspace-grained (null path) calls", () => {
    const evaluator = createPolicyEvaluator(doc({ agents: ["bot"], actions: { export: "deny" } }));
    expect(evaluator.evaluate(agent("collaborator"), "export", null)).toBe("deny");
  });

  it("effect human -> human_required, source rule", () => {
    const evaluator = createPolicyEvaluator(doc({ paths: ["contracts/*.md"], actions: { approve: "human" } }));
    expect(evaluator.explain(agent("collaborator"), "approve", "contracts/nda.md")).toEqual({
      decision: "human_required",
      source: "rule",
      ruleIndex: 0,
      role: "collaborator",
    });
    expect(evaluator.evaluate(agent("collaborator"), "approve", "other/nda.md")).toBe("allow");
  });

  it("role override: reader + {agents:[bot], role:collaborator} -> edit allowed via role", () => {
    const evaluator = createPolicyEvaluator(doc({ agents: ["bot"], role: "collaborator" }));
    expect(evaluator.explain(agent("reader"), "edit", "a.md")).toEqual({
      decision: "allow",
      source: "role",
      ruleIndex: 0,
      role: "collaborator",
    });
    // An agent the rule does not match keeps its own role.
    expect(evaluator.explain(agent("reader", "other", "a-99"), "edit", "a.md")).toEqual({
      decision: "deny",
      source: "role",
      role: "reader",
    });
  });

  it("role override can also lower a role", () => {
    const evaluator = createPolicyEvaluator(doc({ paths: ["frozen/**"], role: "reader" }));
    expect(evaluator.explain(agent("collaborator"), "edit", "frozen/a.md")).toEqual({
      decision: "deny",
      source: "role",
      ruleIndex: 0,
      role: "reader",
    });
    expect(evaluator.evaluate(agent("collaborator"), "edit", "live/a.md")).toBe("allow");
  });

  it("a rule may grant beyond the agent's role", () => {
    const evaluator = createPolicyEvaluator(doc({ actions: { comment: "allow" } }));
    expect(evaluator.explain(agent("reader"), "comment", "a.md")).toEqual({
      decision: "allow",
      source: "rule",
      ruleIndex: 0,
      role: "reader",
    });
  });

  it("an explicit effect wins over a role override on the same rule", () => {
    const evaluator = createPolicyEvaluator(doc({ role: "collaborator", actions: { delete: "deny" } }));
    expect(evaluator.explain(agent("reader"), "delete", "a.md")).toEqual({
      decision: "deny",
      source: "rule",
      ruleIndex: 0,
      role: "collaborator",
    });
    expect(evaluator.evaluate(agent("reader"), "rename", "a.md")).toBe("allow");
  });
});

describe("pathScoped", () => {
  it("is false without a document", () => {
    const evaluator = createPolicyEvaluator();
    for (const role of ALL_ROLES) expect(evaluator.pathScoped(principalFor(role))).toBe(false);
  });

  it("is false for members, even with a catch-all path rule", () => {
    const evaluator = createPolicyEvaluator(doc({ paths: ["secret/**"], actions: { read: "deny" } }));
    for (const role of HUMAN_ROLES) expect(evaluator.pathScoped(member(role))).toBe(false);
  });

  it("is true only for agents a path rule's agents matches", () => {
    const evaluator = createPolicyEvaluator(
      doc(
        { agents: ["bot"], actions: { edit: "deny" } }, // no paths: never scopes
        { agents: ["scoped-*"], paths: ["secret/**"], actions: { read: "deny" } },
      ),
    );
    expect(evaluator.pathScoped(agent("reader", "bot", "a-01"))).toBe(false);
    expect(evaluator.pathScoped(agent("reader", "scoped-1", "a-02"))).toBe(true);
    expect(evaluator.pathScoped(agent("reader", "x", "scoped-id"))).toBe(true);
    expect(evaluator.pathScoped(agent("reader", "x", "y"))).toBe(false);

    const everyone = createPolicyEvaluator(doc({ paths: ["**"], role: "reader" }));
    expect(everyone.pathScoped(agent("collaborator"))).toBe(true);
  });
});

describe("marker facts without a requirement, or on an ungated action, never change a decision", () => {
  it("over every role x action x marker type", () => {
    const evaluator = createPolicyEvaluator(
      doc(
        { agents: ["bot"], paths: ["secret/**"], actions: { read: "deny", approve: "human" } },
        { agents: ["bot"], role: "reviewer", actions: { comment: "human" } },
        { paths: ["open/**"], actions: { edit: "allow", decide: "human" } },
      ),
    );
    const gated: readonly Action[] = ["answer", "approve"];
    const ungated = ALL_ACTIONS.filter((action) => !gated.includes(action));
    expect(ungated).toHaveLength(18);
    expect(ungated.filter((action) => (DOC_ACTIONS as readonly string[]).includes(action))).toHaveLength(13);
    for (const role of ALL_ROLES) {
      const principal = principalFor(role);
      for (const action of ALL_ACTIONS) {
        for (const path of [null, "secret/a.md", "open/b.md", "c.md"]) {
          const plain = evaluator.explain(principal, action, path);
          for (const type of MARKER_TYPES) {
            const markers: PolicyMarkerFacts[] = [
              { type },
              { type, requires: undefined },
              { type, callerIsParty: false },
              { type, requires: undefined, callerIsParty: true },
            ];
            if (ungated.includes(action)) {
              markers.push(
                { type, requires: "human" },
                { type, requires: "addressee" },
                { type, requires: "anything" },
                { type, requires: "addressee", callerIsParty: false },
              );
            }
            for (const marker of markers) {
              expect(evaluator.explain(principal, action, path, marker)).toEqual(plain);
              expect(evaluator.evaluate(principal, action, path, marker)).toBe(plain.decision);
            }
          }
        }
      }
    }
  });
});

describe("fail closed", () => {
  it("evaluate === explain().decision, and the one-shot forms agree with the evaluator", () => {
    const d = doc({ agents: ["bot"], paths: ["s/**"], actions: { read: "deny" } }, { role: "reviewer" });
    const evaluator = createPolicyEvaluator(d);
    for (const role of ALL_ROLES) {
      for (const action of ALL_ACTIONS) {
        for (const path of [null, "s/a.md", "a.md"]) {
          const verdict = evaluator.explain(principalFor(role), action, path);
          expect(evaluator.evaluate(principalFor(role), action, path)).toBe(verdict.decision);
          expect(explainPolicy(d, principalFor(role), action, path)).toEqual(verdict);
          expect(evaluatePolicy(d, principalFor(role), action, path)).toBe(verdict.decision);
        }
      }
    }
  });

  it("an unknown action string (cast) denies, for owners too", () => {
    const evaluator = createPolicyEvaluator(doc({ actions: { read: "allow" } }));
    for (const bogus of ["publish", "toString", "__proto__", "constructor", "", "READ"]) {
      const action = bogus as unknown as Action;
      expect(evaluator.evaluate(member("owner"), action, null)).toBe("deny");
      expect(evaluator.evaluate(agent("collaborator"), action, "a.md")).toBe("deny");
      expect(evaluatePolicy(null, member("owner"), action, null)).toBe("deny");
    }
    expect(evaluator.evaluate(member("owner"), undefined as unknown as Action, null)).toBe("deny");
  });

  it("a malformed principal (cast) denies and never throws", () => {
    const evaluator = createPolicyEvaluator(doc({ actions: { read: "allow" } }));
    const bad: unknown[] = [
      null,
      undefined,
      "owner",
      {},
      { kind: "member", id: "m", role: "collaborator" }, // agent role on a member
      { kind: "member", id: "m", role: "admin" },
      { kind: "member", role: "owner" }, // no id
      { kind: "agent", id: "a", name: "bot", role: "owner" }, // human role on an agent
      { kind: "agent", id: "a", role: "collaborator" }, // no name
      { kind: "agent", id: 7, name: "bot", role: "reader" },
      { kind: "robot", id: "a", name: "bot", role: "reader" },
      {
        kind: "member",
        id: "m",
        get role(): string {
          throw new Error("boom");
        },
      },
    ];
    for (const principal of bad) {
      const p = principal as PolicyPrincipal;
      for (const action of ALL_ACTIONS) {
        expect(evaluator.evaluate(p, action, "a.md")).toBe("deny");
        expect(evaluator.explain(p, action, null).decision).toBe("deny");
        expect(evaluatePolicy(null, p, action, null)).toBe("deny");
      }
      expect(evaluator.pathScoped(p)).toBe(true);
    }
  });

  it("a non-string, non-null path (cast) denies agents rather than skipping path rules", () => {
    const evaluator = createPolicyEvaluator(doc({ paths: ["secret/**"], actions: { read: "deny" } }));
    for (const path of [undefined, 3, {}, ["secret/a.md"]]) {
      expect(evaluator.evaluate(agent("reader"), "read", path as unknown as string)).toBe("deny");
    }
  });

  it("an unrecognised effect in a hand-built document denies", () => {
    const handBuilt = {
      version: 1,
      rules: [{ actions: { read: "grant", edit: "ALLOW", comment: true } }],
    } as unknown as PolicyDocument;
    const evaluator = createPolicyEvaluator(handBuilt);
    for (const action of ["read", "edit", "comment"] as const) {
      expect(evaluator.explain(agent("collaborator"), action, "a.md")).toEqual({
        decision: "deny",
        source: "rule",
        ruleIndex: 0,
        role: "collaborator",
      });
    }
  });

  it("a structurally malformed hand-built document cannot build an evaluator; the one-shot forms deny", () => {
    const garbage: unknown[] = [
      "rules",
      { version: 1 },
      { version: 1, rules: [null] },
      { version: 1, rules: [{ agents: "bot" }] },
      { version: 1, rules: [{ paths: [1] }] },
      { version: 1, rules: [{ actions: ["read"] }] },
      { version: 1, rules: [{ role: "owner" }] },
    ];
    for (const g of garbage) {
      const d = g as PolicyDocument;
      expect(() => createPolicyEvaluator(d)).toThrow(PolicyParseError);
      expect(evaluatePolicy(d, member("owner"), "read", "a.md")).toBe("deny");
      expect(evaluatePolicy(d, agent("collaborator"), "read", "a.md")).toBe("deny");
      expect(explainPolicy(d, agent("collaborator"), "read", "a.md")).toEqual({
        decision: "deny",
        source: "role",
        role: "collaborator",
      });
    }
  });

  it("is immutable once built: mutating a hand-built document afterwards changes nothing", () => {
    const rule = { agents: ["bot"], paths: ["secret/**"], actions: { read: "deny" } as Record<string, string> };
    const handBuilt = { version: 1, rules: [rule] } as unknown as PolicyDocument;
    const evaluator = createPolicyEvaluator(handBuilt);
    const bot = agent("reader");
    expect(evaluator.evaluate(bot, "read", "secret/a.md")).toBe("deny");
    expect(evaluator.pathScoped(bot)).toBe(true);

    rule.actions.read = "allow";
    rule.agents.push("**");
    rule.paths[0] = "public/**";
    (handBuilt.rules as unknown as unknown[]).unshift({ actions: { read: "allow" } });

    expect(evaluator.evaluate(bot, "read", "secret/a.md")).toBe("deny");
    expect(evaluator.evaluate(bot, "read", "public/a.md")).toBe("allow");
    expect(evaluator.pathScoped(bot)).toBe(true);
    expect(Object.isFrozen(evaluator)).toBe(true);
  });
});

describe("a member's token (viaToken)", () => {
  const token = (role: HumanRole = "owner"): PolicyPrincipal => ({ kind: "member", id: `m-${role}`, role, viaToken: true });

  it("with no document or requirement it has exactly the member's role", () => {
    const evaluator = createPolicyEvaluator();
    for (const role of HUMAN_ROLES) {
      for (const action of ALL_ACTIONS) {
        for (const path of [null, "a.md"]) {
          expect(evaluator.explain(token(role), action, path)).toEqual(evaluator.explain(member(role), action, path));
        }
      }
    }
  });

  it("a human rule holds it, while the member signed in passes; elsewhere it keeps the role", () => {
    const evaluator = createPolicyEvaluator(doc({ paths: ["contracts/**"], actions: { approve: "human" } }));
    expect(evaluator.explain(token(), "approve", "contracts/msa.md")).toEqual({
      decision: "human_required", source: "rule", ruleIndex: 0, role: "owner",
    });
    expect(evaluator.evaluate(member("owner"), "approve", "contracts/msa.md")).toBe("allow");
    expect(evaluator.evaluate(token(), "approve", "notes.md")).toBe("allow");
    expect(evaluator.evaluate(token(), "read", "contracts/msa.md")).toBe("allow");
  });

  it("a human rule for a named agent holds it too: the token's holder is unknown", () => {
    const evaluator = createPolicyEvaluator(doc({ agents: ["release-*"], actions: { approve: "human" } }));
    expect(evaluator.evaluate(token(), "approve", "a.md")).toBe("human_required");
  });

  it("an allow for a named agent is never the token's, so the human rule behind it holds", () => {
    const evaluator = createPolicyEvaluator(
      doc({ agents: ["release-bot"], actions: { approve: "allow" } }, { actions: { approve: "human" } }),
    );
    expect(evaluator.evaluate(agent("collaborator", "release-bot"), "approve", "a.md")).toBe("allow");
    expect(evaluator.explain(token(), "approve", "a.md")).toMatchObject({ decision: "human_required", ruleIndex: 1 });
  });

  it("rules for every agent narrow it and never widen it; a role deny stands", () => {
    const evaluator = createPolicyEvaluator(doc({ agents: ["*"], actions: { delete: "deny", approve: "allow" } }));
    expect(evaluator.explain(token(), "delete", "a.md")).toMatchObject({ decision: "deny", source: "rule", ruleIndex: 0 });
    expect(evaluator.evaluate(token("commenter"), "approve", "a.md")).toBe("deny");
    expect(createPolicyEvaluator(doc({ role: "reader" })).evaluate(token(), "edit", "a.md")).toBe("deny");
    expect(createPolicyEvaluator(doc({ agents: ["bot"], actions: { edit: "deny" } })).evaluate(token(), "edit", "a.md")).toBe("allow");
  });

  it("a human rule answers even where the role denies, so being asked cannot lift it", () => {
    const evaluator = createPolicyEvaluator(doc({ actions: { approve: "human", edit: "deny" } }));
    expect(evaluator.evaluate(token("commenter"), "approve", "a.md")).toBe("human_required");
    expect(evaluator.explain(token("commenter"), "edit", "a.md")).toMatchObject({ decision: "deny", source: "role" });
    expect(evaluator.evaluate(member("commenter"), "approve", "a.md")).toBe("deny");
  });

  it("pathScoped names the actions a path rule can hold back, never reading", () => {
    const evaluator = createPolicyEvaluator(doc({ paths: ["contracts/**"], actions: { approve: "human", read: "deny" } }));
    expect(evaluator.pathScoped(token())).toBe(true);
    expect(evaluator.pathScoped(token(), "approve")).toBe(true);
    for (const action of ["read", "edit", "export", "rename"] as const) expect(evaluator.pathScoped(token(), action)).toBe(false);
    expect(createPolicyEvaluator(doc({ agents: ["bot"], paths: ["x/**"], actions: { edit: "deny" } })).pathScoped(token())).toBe(false);
  });

  it("a marker requirement holds it even when its member is the addressee", () => {
    for (const requires of ["human", "addressee"] as const) {
      const facts: PolicyMarkerFacts = { type: "approval_request", requires, callerIsParty: true };
      expect(createPolicyEvaluator().explain(token(), "approve", "a.md", facts)).toEqual({
        decision: "human_required", source: "marker", role: "owner",
      });
    }
  });

  it("a malformed flag counts as a token, never as a person", () => {
    const odd = { kind: "member", id: "m", role: "owner", viaToken: "no" } as unknown as PolicyPrincipal;
    expect(createPolicyEvaluator(doc({ actions: { approve: "human" } })).evaluate(odd, "approve", "a.md")).toBe("human_required");
  });
});
