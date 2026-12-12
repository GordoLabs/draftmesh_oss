// Phase 2 policy rule model: parsePolicyDocument validates a plain object into a
// frozen PolicyDocument, naming the offending location on every rejection.

import { describe, expect, it } from "vitest";
import { PolicyParseError, parsePolicyDocument } from "../../src/policy/rules.js";
import { FLOOR_ACTIONS } from "../../src/policy/types.js";

function parseError(raw: unknown): PolicyParseError {
  try {
    parsePolicyDocument(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(PolicyParseError);
    return error as PolicyParseError;
  }
  throw new Error("expected parsePolicyDocument to throw");
}

describe("parsePolicyDocument: valid documents", () => {
  it("round-trips a full document as a frozen deep copy", () => {
    interface RawRule {
      agents?: string[];
      paths?: string[];
      actions?: Record<string, string>;
      role?: string;
    }
    const raw: { version: number; rules: RawRule[] } = {
      version: 1,
      rules: [
        { agents: ["bot-*", "Jig"], paths: ["secret/**"], actions: { read: "deny", edit: "human" } },
        { agents: ["bot"], role: "collaborator" },
        { paths: ["drafts/*.md"], actions: { comment: "allow", approve: "human", suggest: "deny" } },
        {},
      ],
    };
    const doc = parsePolicyDocument(raw);
    expect(doc).toEqual(raw);
    expect(doc).not.toBe(raw);

    expect(Object.isFrozen(doc)).toBe(true);
    expect(Object.isFrozen(doc.rules)).toBe(true);
    for (const rule of doc.rules) {
      expect(Object.isFrozen(rule)).toBe(true);
      if (rule.agents) expect(Object.isFrozen(rule.agents)).toBe(true);
      if (rule.paths) expect(Object.isFrozen(rule.paths)).toBe(true);
      if (rule.actions) expect(Object.isFrozen(rule.actions)).toBe(true);
    }

    // Mutating the input afterwards does not reach the parsed copy.
    raw.rules[0]!.agents!.push("evil");
    raw.rules[0]!.actions!.read = "allow";
    raw.rules.push({ agents: ["late"] });
    expect(doc.rules).toHaveLength(4);
    expect(doc.rules[0]!.agents).toEqual(["bot-*", "Jig"]);
    expect(doc.rules[0]!.actions!.read).toBe("deny");
  });

  it("accepts an empty rules array and an empty actions object", () => {
    expect(parsePolicyDocument({ version: 1, rules: [] })).toEqual({ version: 1, rules: [] });
    expect(parsePolicyDocument({ version: 1, rules: [{ actions: {} }] }).rules[0]).toEqual({ actions: {} });
  });

  it("omits keys the input did not set", () => {
    const doc = parsePolicyDocument({ version: 1, rules: [{ role: "reader" }] });
    expect(Object.keys(doc.rules[0]!)).toEqual(["role"]);
  });
});

describe("parsePolicyDocument: rejections", () => {
  it.each([
    [null, "must be an object"],
    [undefined, "must be an object"],
    ["version: 1", "must be an object"],
    [42, "must be an object"],
    [[], "must be an object"],
  ])("non-object input %j", (raw, fragment) => {
    expect(parseError(raw).message).toContain(fragment);
  });

  it("version must be the number 1", () => {
    expect(parseError({ version: 2, rules: [] }).message).toContain("version: must be 1");
    expect(parseError({ version: "1", rules: [] }).message).toContain("version: must be 1");
    expect(parseError({ rules: [] }).message).toContain("version: must be 1");
  });

  it("rules must be an array", () => {
    expect(parseError({ version: 1 }).message).toContain("rules: must be an array");
    expect(parseError({ version: 1, rules: {} }).message).toContain("rules: must be an array");
    expect(parseError({ version: 1, rules: "x" }).message).toContain("rules: must be an array");
  });

  it("rejects an unknown top-level key", () => {
    expect(parseError({ version: 1, rules: [], defaults: {} }).message).toContain("defaults: unknown key");
  });

  it("each rule must be an object", () => {
    expect(parseError({ version: 1, rules: [{}, null] }).message).toContain("rules[1]: must be an object");
    expect(parseError({ version: 1, rules: [[]] }).message).toContain("rules[0]: must be an object");
  });

  it("rejects an unknown rule key", () => {
    const error = parseError({ version: 1, rules: [{}, {}, { agent: ["bot"] }] });
    expect(error.message).toContain("rules[2].agent: unknown key");
  });

  it.each(["agents", "paths"])("%s must be a non-empty array of valid globs", (key) => {
    expect(parseError({ version: 1, rules: [{ [key]: [] }] }).message).toContain(
      `rules[0].${key}: must be a non-empty array`,
    );
    expect(parseError({ version: 1, rules: [{ [key]: "bot" }] }).message).toContain(
      `rules[0].${key}: must be a non-empty array`,
    );
    expect(parseError({ version: 1, rules: [{ [key]: ["ok", 3] }] }).message).toContain(
      `rules[0].${key}[1]: must be a string`,
    );
    for (const [glob, fragment] of [
      ["", "empty"],
      ["{a,b}", "braces"],
      ["[ab]", "character class"],
      ["a\\b", "backslash"],
      ["/abs", "leading"],
      ["../x", ".."],
      ["***", "***"],
    ] as const) {
      const message = parseError({ version: 1, rules: [{ [key]: ["ok", glob] }] }).message;
      expect(message).toContain(`rules[0].${key}[1]:`);
      expect(message).toContain(fragment);
    }
  });

  it("actions must be an object", () => {
    expect(parseError({ version: 1, rules: [{ actions: ["read"] }] }).message).toContain(
      "rules[0].actions: must be an object",
    );
    expect(parseError({ version: 1, rules: [{ actions: null }] }).message).toContain(
      "rules[0].actions: must be an object",
    );
  });

  it.each(FLOOR_ACTIONS)("a floor action key (%s) can never be granted to an agent", (floor) => {
    for (const effect of ["allow", "deny", "human"]) {
      const error = parseError({ version: 1, rules: [{}, {}, { actions: { [floor]: effect } }] });
      expect(error.message).toContain(`rules[2].actions.${floor}:`);
      expect(error.message).toContain("can never be granted to an agent");
    }
  });

  it("rejects an unknown action key, including prototype names", () => {
    expect(parseError({ version: 1, rules: [{ actions: { publish: "allow" } }] }).message).toContain(
      "rules[0].actions.publish: unknown action",
    );
    expect(parseError({ version: 1, rules: [{ actions: { toString: "allow" } }] }).message).toContain(
      "rules[0].actions.toString: unknown action",
    );
    const proto = JSON.parse('{"version":1,"rules":[{"actions":{"__proto__":"allow"}}]}');
    expect(parseError(proto).message).toContain("rules[0].actions.__proto__: unknown action");
  });

  it("rejects an effect outside allow|deny|human", () => {
    for (const effect of ["grant", "ALLOW", "", true, 1, null]) {
      expect(
        parseError({ version: 1, rules: [{}, {}, { actions: { approve: effect } }] }).message,
      ).toContain("rules[2].actions.approve: effect must be one of allow, deny, human");
    }
  });

  it("role must be an agent role", () => {
    for (const role of ["owner", "editor", "commenter", "admin", "", 1, null]) {
      expect(parseError({ version: 1, rules: [{ role }] }).message).toContain(
        "rules[0].role: must be one of reader, reviewer, collaborator",
      );
    }
  });

  it("every error carries code policy_invalid", () => {
    const error = parseError({ version: 2, rules: [] });
    expect(error.code).toBe("policy_invalid");
    expect(error.name).toBe("PolicyParseError");
    expect(error).toBeInstanceOf(Error);
  });
});
