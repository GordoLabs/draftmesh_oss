// Phase 4 (p4-interfaces §4.3): parsing draftmesh.policy.yml, the policy path test, and the
// per-path human-requirement hint list.

import { describe, expect, it } from "vitest";
import {
  POLICY_FILE_MAX_BYTES,
  POLICY_FILE_PATH,
  humanRequirementsForPath,
  isPolicyFilePath,
  parsePolicyYaml,
} from "../../src/policy/policy-file.js";
import { PolicyParseError, parsePolicyDocument } from "../../src/policy/rules.js";

function parseError(text: string): PolicyParseError {
  try {
    parsePolicyYaml(text);
  } catch (err) {
    expect(err).toBeInstanceOf(PolicyParseError);
    const e = err as PolicyParseError;
    expect(e.code).toBe("policy_invalid");
    expect(e.message.length).toBeLessThanOrEqual(300);
    return e;
  }
  throw new Error(`expected a PolicyParseError for ${JSON.stringify(text)}`);
}

const VALID = `# draftmesh.policy.yml
version: 1
rules:
  - paths: ["contracts/**"]
    actions: { approve: human, decide: human }
  - agents: ["release-bot"]
    role: collaborator
  - actions: { approve: human }
`;

describe("parsePolicyYaml", () => {
  it("parses a file with a folder rule, an agent rule and a workspace rule", () => {
    expect(POLICY_FILE_PATH).toBe("draftmesh.policy.yml");
    expect(parsePolicyYaml(VALID)).toEqual({
      version: 1,
      rules: [
        { paths: ["contracts/**"], actions: { approve: "human", decide: "human" } },
        { agents: ["release-bot"], role: "collaborator" },
        { actions: { approve: "human" } },
      ],
    });
    expect(Object.isFrozen(parsePolicyYaml(VALID))).toBe(true);
  });

  it("blank and comment-only text is the empty document", () => {
    for (const text of ["", "   \n\t\n", "# nothing here\n# at all\n", "\n  # indented\n"]) {
      expect(parsePolicyYaml(text)).toEqual({ version: 1, rules: [] });
    }
  });

  it("a YAML syntax error names the problem and position without echoing the source", () => {
    const secret = "zz-SECRET-zz";
    const e = parseError(`version: 1\nrules: [ { a: ${secret} ]]\n`);
    expect(e.message.startsWith("yaml: ")).toBe(true);
    expect(e.message).toMatch(/line \d+, column \d+/);
    expect(e.message).not.toContain(secret);
    expect(e.message).not.toContain("\n");
  });

  it("refuses aliases and anchors", () => {
    expect(parseError("version: 1\nx: &a [1]\nrules: *a\n").message).toMatch(/aliases/);
    expect(parseError("version: &v 1\nrules: []\n").message).toMatch(/aliases/);
    // The classic expansion bomb never expands.
    const bomb = ["a: &a [x, x]", "b: &b [*a, *a]", "c: &c [*b, *b]", "d: &d [*c, *c]", "version: 1", "rules: []"];
    expect(parseError(bomb.join("\n")).message).toMatch(/aliases/);
  });

  it("refuses merge keys", () => {
    expect(parseError("version: 1\nrules: []\n<<: { x: 1 }\n").message).toMatch(/merge keys/);
    expect(parseError("version: 1\nrules:\n  - <<: { role: reader }\n").message).toMatch(/merge keys/);
    // Under a YAML 1.1 directive too, where merge keys were part of the language.
    const yaml11 = "%YAML 1.1\n---\nversion: 1\nrules:\n  - <<: { role: reader }\n    agents: [x]\n";
    expect(parseError(yaml11).message).toMatch(/merge keys/);
  });

  it("refuses duplicate keys", () => {
    expect(parseError("version: 1\nversion: 1\nrules: []\n").message).toMatch(/^yaml: .*unique/);
    expect(parseError("version: 1\nrules:\n  - role: reader\n    role: reviewer\n").message).toMatch(/unique/);
  });

  it("refuses tags beyond the core schema, so a tag never constructs an object", () => {
    expect(parseError("version: 1\nrules: [{ actions: { approve: !!binary aGVsbG8= } }]\n").message).toMatch(
      /^yaml: /,
    );
    expect(parseError("version: 1\nrules: !!set { a }\n").message).toMatch(/^yaml: /);
    expect(parseError("version: 1\nrules: [{ role: !custom reader }]\n").message).toMatch(/^yaml: /);
    expect(parseError("version: 1\nrules: !!js/function 'x'\n").message).toMatch(/^yaml: /);
    expect(
      parseError("%YAML 1.1\n---\nversion: 1\nrules: [{ actions: { approve: !!binary aGVsbG8= } }]\n").message,
    ).toMatch(/^yaml: /);
    // Core tags stay usable.
    expect(parsePolicyYaml("version: !!int 1\nrules: !!seq []\n")).toEqual({ version: 1, rules: [] });
  });

  it("refuses a file over 64 KiB, measured in UTF-8 bytes", () => {
    expect(POLICY_FILE_MAX_BYTES).toBe(65_536);
    const filler = `# ${"x".repeat(65 * 1024)}\nversion: 1\nrules: []\n`;
    expect(parseError(filler).message).toBe("policy file is larger than 64 KiB");
    // 30k three-byte characters: 30k UTF-16 units, 90k bytes.
    expect(parseError(`# ${"€".repeat(30_000)}\nversion: 1\nrules: []\n`).message).toBe(
      "policy file is larger than 64 KiB",
    );
    // Just under the cap parses.
    const under = `version: 1\nrules: []\n# ${"x".repeat(POLICY_FILE_MAX_BYTES - 40)}\n`;
    expect(new TextEncoder().encode(under).byteLength).toBeLessThanOrEqual(POLICY_FILE_MAX_BYTES);
    expect(parsePolicyYaml(under)).toEqual({ version: 1, rules: [] });
  });

  it("rethrows the rule model's errors unchanged", () => {
    const floor = "version: 1\nrules:\n  - actions: { manage_policy: allow }\n";
    let expected: unknown;
    try {
      parsePolicyDocument({ version: 1, rules: [{ actions: { manage_policy: "allow" } }] });
    } catch (err) {
      expected = (err as Error).message;
    }
    expect(parseError(floor).message).toBe(expected);
    expect(parseError(floor).message).toMatch(/floor action/);
    expect(parseError("version: 2\nrules: []\n").message).toBe("version: must be 1");
    expect(parseError("rules: []\n").message).toBe("version: must be 1");
    expect(parseError("version: 1\nrules: []\nextra: 1\n").message).toMatch(/unknown key/);
    expect(parseError("version: 1\nrules: []\n__proto__: { version: 1 }\n").message).toMatch(/unknown key/);
  });

  it("refuses a top level that is not a mapping", () => {
    expect(parseError("- version: 1\n").message).toBe("policy file must be a YAML mapping");
    expect(parseError("just a string\n").message).toBe("policy file must be a YAML mapping");
    expect(parseError("42\n").message).toBe("policy file must be a YAML mapping");
  });

  it("refuses multiple documents", () => {
    expect(parseError("version: 1\nrules: []\n---\nversion: 1\nrules: []\n").message).toMatch(/^yaml: /);
  });

  it("truncates a long yaml message to 300 characters", () => {
    const e = parseError(`version: 1\nrules: [{ role: !${"t".repeat(400)} reader }]\n`);
    expect(e.message.length).toBe(300);
  });
});

describe("isPolicyFilePath", () => {
  it("matches the root file case- and NFC-insensitively", () => {
    for (const p of [
      "draftmesh.policy.yml",
      "DraftMesh.Policy.YML",
      "DRAFTMESH.POLICY.YML",
      "/draftmesh.policy.yml",
      "/DRAFTMESH.policy.yml",
    ]) {
      expect(isPolicyFilePath(p), p).toBe(true);
    }
  });

  it("normalizes NFC before comparing", () => {
    // A decomposed form that NFC-composes to the canonical name is the same file; a lookalike is not.
    expect("draftmesh.policy.yml".normalize("NFD")).toBe("draftmesh.policy.yml");
    expect(isPolicyFilePath("draftmesh.policy.yml".normalize("NFD"))).toBe(true);
    expect(isPolicyFilePath("draftmésh.policy.yml".normalize("NFD"))).toBe(false);
    expect(isPolicyFilePath("draftmésh.policy.yml")).toBe(false);
  });

  it("is false for anything not at the root", () => {
    for (const p of [
      "sub/draftmesh.policy.yml",
      "a/b/draftmesh.policy.yml",
      "//draftmesh.policy.yml",
      "draftmesh.policy.yaml",
      "draftmesh.policy.yml ",
      "",
      "./draftmesh.policy.yml",
    ]) {
      expect(isPolicyFilePath(p), p).toBe(false);
    }
    expect(isPolicyFilePath(42 as unknown as string)).toBe(false);
  });
});

describe("humanRequirementsForPath", () => {
  const policy = parsePolicyYaml(`version: 1
rules:
  - paths: ["contracts/**"]
    actions: { decide: human, approve: human, edit: allow }
  - agents: ["release-bot", "ci-*"]
    paths: ["contracts/nda/**"]
    actions: { edit: human }
  - agents: ["release-bot"]
    role: collaborator
  - actions: { approve: human, read: allow }
  - paths: ["notes/**"]
    actions: { delete: human }
`);

  it("lists every rule that makes an action human at the path, in rule order", () => {
    expect(humanRequirementsForPath(policy, "contracts/nda/acme.md")).toEqual([
      { ruleIndex: 0, actions: ["decide", "approve"] },
      { ruleIndex: 1, actions: ["edit"], agents: ["release-bot", "ci-*"] },
      { ruleIndex: 3, actions: ["approve"] },
    ]);
  });

  it("skips rules whose paths miss and rules with no human action", () => {
    expect(humanRequirementsForPath(policy, "notes/a.md")).toEqual([
      { ruleIndex: 3, actions: ["approve"] },
      { ruleIndex: 4, actions: ["delete"] },
    ]);
    expect(humanRequirementsForPath(policy, "readme.md")).toEqual([{ ruleIndex: 3, actions: ["approve"] }]);
    expect(humanRequirementsForPath(parsePolicyYaml(""), "a.md")).toEqual([]);
  });
});
