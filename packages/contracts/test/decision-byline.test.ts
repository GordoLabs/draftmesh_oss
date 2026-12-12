import { describe, expect, it } from "vitest";
import { decisionByline, type DecisionVerb } from "../src/markers/index.js";
import { decisionByline as fromRoot } from "../src/index.js";

describe("decisionByline", () => {
  it.each([
    ["approved", "Approved by Dana"],
    ["changes_requested", "Changes requested by Dana"],
    ["accepted", "Accepted by Dana"],
    ["rejected", "Rejected by Dana"],
    ["answered", "Answered by Dana"],
  ] as [DecisionVerb, string][])("%s by a user reads %j", (verb, expected) => {
    expect(decisionByline(verb, { name: "Dana", principalKind: "user" })).toBe(expected);
  });

  it("an agent working for someone names both", () => {
    expect(
      decisionByline("approved", { name: "release-bot", principalKind: "agent", onBehalfOf: { name: "Dana" } }),
    ).toBe("Approved by release-bot (agent, for Dana)");
  });

  it("an agent without onBehalfOf (absent, null or blank) reads (agent)", () => {
    expect(decisionByline("changes_requested", { name: "release-bot", principalKind: "agent" })).toBe(
      "Changes requested by release-bot (agent)",
    );
    expect(decisionByline("accepted", { name: "release-bot", principalKind: "agent", onBehalfOf: null })).toBe(
      "Accepted by release-bot (agent)",
    );
    expect(decisionByline("rejected", { name: "release-bot", principalKind: "agent", onBehalfOf: { name: "  \n " } })).toBe(
      "Rejected by release-bot (agent)",
    );
  });

  it("a service account reads like an agent", () => {
    expect(decisionByline("answered", { name: "ci", principalKind: "service_account", onBehalfOf: { name: "Ops" } })).toBe(
      "Answered by ci (agent, for Ops)",
    );
    expect(decisionByline("answered", { name: "ci", principalKind: "service_account" })).toBe("Answered by ci (agent)");
  });

  it("a user (or no kind) never shows the agent part, even with onBehalfOf", () => {
    expect(decisionByline("approved", { name: "Dana", principalKind: "user", onBehalfOf: { name: "Ann" } })).toBe("Approved by Dana");
    expect(decisionByline("approved", { name: "Dana" })).toBe("Approved by Dana");
  });

  it("a blank name becomes someone", () => {
    expect(decisionByline("approved", { name: "" })).toBe("Approved by someone");
    expect(decisionByline("approved", { name: "  \t\n " })).toBe("Approved by someone");
    expect(decisionByline("approved", { name: "", principalKind: "agent", onBehalfOf: { name: "Dana" } })).toBe(
      "Approved by someone (agent, for Dana)",
    );
  });

  it("collapses whitespace runs, newlines included, and does not quote", () => {
    expect(
      decisionByline("approved", { name: "  release\n\nbot\t2 ", principalKind: "agent", onBehalfOf: { name: "Dana\nLee" } }),
    ).toBe("Approved by release bot 2 (agent, for Dana Lee)");
  });

  it("is re-exported from the package root", () => {
    expect(fromRoot).toBe(decisionByline);
  });
});
