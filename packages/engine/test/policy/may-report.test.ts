// Phase 4 (p4-interfaces §4.5): what a caller may do at a path.

import { describe, expect, it } from "vitest";
import { createPolicyEvaluator } from "../../src/policy/evaluate.js";
import { buildMayReport } from "../../src/policy/may-report.js";
import { createInvalidPolicyEvaluator } from "../../src/policy/policy-cache.js";
import { parsePolicyYaml } from "../../src/policy/policy-file.js";
import { DOC_ACTIONS } from "../../src/policy/types.js";
import type { PolicyEvaluator, PolicyPrincipal } from "../../src/policy/types.js";

const owner: PolicyPrincipal = { kind: "member", id: "m-1", role: "owner" };
const reviewerBot: PolicyPrincipal = { kind: "agent", id: "a-1", name: "review-bot", role: "reviewer" };

describe("buildMayReport", () => {
  it("an owner may do every doc action", () => {
    const report = buildMayReport(createPolicyEvaluator(), owner, "a.md", { state: "none" });
    expect(report.path).toBe("a.md");
    expect(report.role).toBe("owner");
    expect(report.policy).toBe("none");
    expect(Object.keys(report.actions)).toEqual([...DOC_ACTIONS]);
    for (const action of DOC_ACTIONS) expect(report.actions[action]).toBe("allow");
    expect(report.rules).toBeUndefined();
    expect(report.policyError).toBeUndefined();
  });

  it("a reviewer agent: approve denied by a rule, whose index is recorded; role is the caller's own", () => {
    const doc = parsePolicyYaml(`version: 1
rules:
  - agents: ["someone-else"]
    actions: { read: deny }
  - agents: ["review-bot"]
    paths: ["contracts/**"]
    role: collaborator
    actions: { approve: deny, decide: human }
`);
    const report = buildMayReport(createPolicyEvaluator(doc), reviewerBot, "contracts/a.md", { state: "file" });
    expect(report.role).toBe("reviewer");
    expect(report.policy).toBe("file");
    expect(report.actions.approve).toBe("deny");
    expect(report.actions.decide).toBe("human_required");
    // Not listed by the rule: the override role's default.
    expect(report.actions.edit).toBe("allow");
    expect(report.rules).toEqual({ approve: 1, decide: 1 });

    // Outside the rule's paths: the reviewer role's own defaults, no rules.
    const elsewhere = buildMayReport(createPolicyEvaluator(doc), reviewerBot, "notes/a.md", { state: "file" });
    expect(elsewhere.actions.approve).toBe("deny");
    expect(elsewhere.actions.edit).toBe("deny");
    expect(elsewhere.actions.comment).toBe("allow");
    expect(elsewhere.rules).toBeUndefined();
  });

  it("the invalid-policy agent report: read only, the rest human_required, with the error", () => {
    const report = buildMayReport(createInvalidPolicyEvaluator("version: must be 1"), reviewerBot, null, {
      state: "invalid",
      error: "version: must be 1",
    });
    expect(report.path).toBeNull();
    expect(report.policy).toBe("invalid");
    expect(report.policyError).toBe("version: must be 1");
    for (const action of DOC_ACTIONS) {
      expect(report.actions[action]).toBe(action === "read" ? "allow" : "human_required");
    }
    expect(report.rules).toBeUndefined();
  });

  it("a malformed principal gets all deny", () => {
    for (const bad of [null, {}, { kind: "agent", id: "x", role: "reviewer" }, { kind: "member", id: "x", role: "god" }]) {
      const report = buildMayReport(createPolicyEvaluator(), bad as unknown as PolicyPrincipal, "a.md", {
        state: "none",
      });
      for (const action of DOC_ACTIONS) expect(report.actions[action]).toBe("deny");
      expect(report.role).toBe("reader");
    }
  });

  it("never throws, even when the evaluator does", () => {
    const throwing: PolicyEvaluator = {
      evaluate: () => {
        throw new Error("x");
      },
      explain: () => {
        throw new Error("x");
      },
      pathScoped: () => true,
    };
    const report = buildMayReport(throwing, owner, "a.md", { state: "file" });
    for (const action of DOC_ACTIONS) expect(report.actions[action]).toBe("deny");
  });
});
