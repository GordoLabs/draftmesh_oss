// Phase 4 (p4-interfaces §4.1–4.2): a marker's `requires` gates answer / approve. Agents get
// human_required (source "marker"), beating any rule allow and role override; members get a marker
// deny only for an `addressee` requirement they are not a party to, after their role default.

import { describe, expect, it } from "vitest";
import { createPolicyEvaluator, explainPolicy } from "../../src/policy/evaluate.js";
import { parsePolicyDocument } from "../../src/policy/rules.js";
import {
  AGENT_ROLES,
  FLOOR_ACTIONS,
  REQUIREMENT_GATED_ACTIONS,
  ROLE_DEFAULTS,
  normalizeMarkerRequirement,
} from "../../src/policy/types.js";
import type {
  Action,
  AgentRole,
  HumanRole,
  PolicyDocument,
  PolicyMarkerFacts,
  PolicyPrincipal,
} from "../../src/policy/types.js";

const member = (role: HumanRole): PolicyPrincipal => ({ kind: "member", id: `m-${role}`, role });
const agent = (role: AgentRole, name = "bot", id = "a-01"): PolicyPrincipal => ({ kind: "agent", id, name, role });
const doc = (...rules: unknown[]): PolicyDocument => parsePolicyDocument({ version: 1, rules });

const GATED: readonly Action[] = ["answer", "approve"];
const REQUIREMENTS = ["human", "addressee", "bogus"] as const;
const markerFor = (requires: string, extra: Partial<PolicyMarkerFacts> = {}): PolicyMarkerFacts => ({
  type: "approval_request",
  requires,
  ...extra,
});

describe("normalizeMarkerRequirement", () => {
  it("fails closed: any present value that is not a known requirement is human", () => {
    const table: [unknown, "human" | "addressee" | undefined][] = [
      [undefined, undefined],
      [null, undefined],
      ["human", "human"],
      ["addressee", "addressee"],
      ["Human", "human"],
      ["", "human"],
      [0, "human"],
      [{}, "human"],
    ];
    for (const [input, expected] of table) {
      expect(normalizeMarkerRequirement(input), JSON.stringify(input)).toBe(expected);
    }
  });

  it("the gated actions are exactly answer and approve", () => {
    expect([...REQUIREMENT_GATED_ACTIONS]).toEqual(["answer", "approve"]);
  });
});

describe("agents", () => {
  it("every agent role on answer/approve with any requirement → human_required from the marker", () => {
    const evaluator = createPolicyEvaluator();
    for (const role of AGENT_ROLES) {
      for (const action of GATED) {
        for (const requires of REQUIREMENTS) {
          for (const path of [null, "a.md"]) {
            const verdict = evaluator.explain(agent(role), action, path, markerFor(requires));
            expect(verdict, `${role} ${action} ${requires}`).toEqual({
              decision: "human_required",
              source: "marker",
              role,
            });
            expect(evaluator.evaluate(agent(role), action, path, markerFor(requires))).toBe("human_required");
          }
        }
      }
    }
  });

  it("a callerIsParty fact never lifts an agent's requirement", () => {
    const evaluator = createPolicyEvaluator();
    for (const requires of REQUIREMENTS) {
      const verdict = evaluator.explain(agent("collaborator"), "approve", "a.md", markerFor(requires, { callerIsParty: true }));
      expect(verdict.decision).toBe("human_required");
    }
  });

  it("a rule allow never beats a marker requirement", () => {
    const evaluator = createPolicyEvaluator(doc({ agents: ["bot"], actions: { approve: "allow", answer: "allow" } }));
    for (const action of GATED) {
      // Without a requirement the rule decides.
      expect(evaluator.explain(agent("reader"), action, "a.md")).toEqual({
        decision: "allow",
        source: "rule",
        ruleIndex: 0,
        role: "reader",
      });
      for (const requires of REQUIREMENTS) {
        expect(evaluator.explain(agent("reader"), action, "a.md", markerFor(requires))).toEqual({
          decision: "human_required",
          source: "marker",
          role: "reader",
        });
      }
    }
  });

  it("reports the role after a matching rule's role override, with that rule's index", () => {
    const evaluator = createPolicyEvaluator(
      doc(
        { agents: ["other"], role: "reader" },
        { agents: ["bot"], paths: ["docs/**"], role: "collaborator", actions: { approve: "allow" } },
      ),
    );
    expect(evaluator.explain(agent("reviewer"), "approve", "docs/a.md", markerFor("human"))).toEqual({
      decision: "human_required",
      source: "marker",
      ruleIndex: 1,
      role: "collaborator",
    });
    // No matching rule: the agent's own role, no index.
    expect(evaluator.explain(agent("reviewer"), "approve", "other/a.md", markerFor("human"))).toEqual({
      decision: "human_required",
      source: "marker",
      role: "reviewer",
    });
    // A matching rule without a role override records no index.
    const plainRule = createPolicyEvaluator(doc({ agents: ["bot"], actions: { approve: "allow" } }));
    expect(plainRule.explain(agent("reviewer"), "approve", "a.md", markerFor("addressee"))).toEqual({
      decision: "human_required",
      source: "marker",
      role: "reviewer",
    });
  });

  it("edit, comment and decide with a requirement are unchanged", () => {
    const evaluator = createPolicyEvaluator(doc({ agents: ["bot"], paths: ["r/**"], actions: { decide: "human" } }));
    for (const role of AGENT_ROLES) {
      for (const action of ["edit", "comment", "decide"] as const) {
        for (const path of [null, "r/a.md", "a.md"]) {
          const plain = evaluator.explain(agent(role), action, path);
          for (const requires of REQUIREMENTS) {
            expect(evaluator.explain(agent(role), action, path, markerFor(requires))).toEqual(plain);
          }
        }
      }
    }
  });

  it("floor actions stay a floor deny", () => {
    const evaluator = createPolicyEvaluator();
    for (const action of FLOOR_ACTIONS) {
      for (const requires of REQUIREMENTS) {
        expect(evaluator.explain(agent("collaborator"), action, null, markerFor(requires))).toEqual({
          decision: "deny",
          source: "floor",
          role: "collaborator",
        });
      }
    }
  });

  it("garbage still denies before the marker step", () => {
    const evaluator = createPolicyEvaluator();
    const bad = { kind: "agent", id: "a", role: "collaborator" } as unknown as PolicyPrincipal; // no name
    expect(evaluator.explain(bad, "approve", null, markerFor("human")).decision).toBe("deny");
    expect(
      evaluator.explain(agent("collaborator"), "approve", 7 as unknown as string, markerFor("human")).decision,
    ).toBe("deny");
    expect(explainPolicy(null, agent("collaborator"), "approve", null, markerFor("human")).decision).toBe(
      "human_required",
    );
  });
});

describe("members", () => {
  const evaluator = createPolicyEvaluator(doc({ actions: { approve: "allow", answer: "allow" } }));

  it("human → role default", () => {
    for (const role of ["owner", "editor", "commenter"] as const) {
      for (const action of GATED) {
        expect(evaluator.explain(member(role), action, "a.md", markerFor("human"))).toEqual({
          decision: ROLE_DEFAULTS[role][action],
          source: "role",
          role,
        });
      }
    }
  });

  it("an unknown requirement is human for members too (role default)", () => {
    expect(evaluator.explain(member("editor"), "approve", "a.md", markerFor("bogus")).decision).toBe("allow");
  });

  it("addressee with callerIsParty: true → role default", () => {
    for (const role of ["owner", "editor", "commenter"] as const) {
      for (const action of GATED) {
        expect(
          evaluator.explain(member(role), action, "a.md", markerFor("addressee", { callerIsParty: true })),
        ).toEqual({ decision: ROLE_DEFAULTS[role][action], source: "role", role });
      }
    }
  });

  it("addressee without party → marker deny for owner and editor; role deny for commenter", () => {
    for (const party of [undefined, false, "true" as unknown as boolean, 1 as unknown as boolean]) {
      const extra = party === undefined ? {} : { callerIsParty: party };
      for (const action of GATED) {
        for (const role of ["owner", "editor"] as const) {
          expect(evaluator.explain(member(role), action, "a.md", markerFor("addressee", extra))).toEqual({
            decision: "deny",
            source: "marker",
            role,
          });
        }
        expect(evaluator.explain(member("commenter"), action, "a.md", markerFor("addressee", extra))).toEqual({
          decision: "deny",
          source: "role",
          role: "commenter",
        });
      }
    }
  });

  it("floor actions follow the role default", () => {
    for (const action of FLOOR_ACTIONS) {
      for (const role of ["owner", "editor", "commenter"] as const) {
        expect(evaluator.explain(member(role), action, null, markerFor("addressee"))).toEqual({
          decision: ROLE_DEFAULTS[role][action],
          source: "role",
          role,
        });
      }
    }
  });
});
