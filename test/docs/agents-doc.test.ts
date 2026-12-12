// docs/agents.md checked against the source at HEAD: the role table is ROLE_DEFAULTS, the floor list
// is FLOOR_ACTIONS, every policy example parses (or is refused) as the doc says, the human_required
// sentences and envelope are what the code produces, and every tool, CLI role, env var and link the
// doc names exists. Docker-free.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MARKER_REQUIREMENTS,
  REQUIREMENT_MARKER_TYPES,
  decisionByline,
  SYNC_ERRORS,
  humanRequiredDetail,
  humanRequiredFactsOf,
  type HumanRequiredFacts,
} from "@draftmesh/contracts";
import {
  POLICY_FILE_MAX_BYTES,
  POLICY_FILE_PATH,
  humanRequirementsForPath,
  parsePolicyYaml,
} from "@draftmesh/engine/policy/policy-file";
import { PolicyParseError } from "@draftmesh/engine/policy/rules";
import {
  AGENT_ROLES,
  DEFAULT_AGENT_ROLE,
  DOC_ACTIONS,
  FLOOR_ACTIONS,
  HUMAN_ROLES,
  ROLE_DEFAULTS,
} from "@draftmesh/engine/policy/types";
import { toErrorEnvelope } from "../../packages/mcp/src/errors.js";
import { AGENT_USAGE, runAgentCli } from "../../apps/daemon/src/oss/agent-cli.js";
import { mcpAddCommand } from "../../apps/daemon/src/oss/types.js";
import { POLICY_FILE_OWNER_ONLY } from "../../apps/server/src/docs/doc-access-types.js";
import {
  REPO_ROOT,
  cliCommandNames,
  cliInvocationsInDoc,
  envVarBacked,
  envVarsInDoc,
  envVarsInSource,
  errorCodes,
  fencedBlocks,
  hostedIdentifierFindings,
  mcpToolNames,
  readRepoFile,
  relativeLinks,
} from "../helpers/doc-claims.js";

const DOC = "docs/agents.md";
const md = readRepoFile(DOC);

/** The doc's text from heading `title` (any level) up to the next heading of the same or higher level. */
function section(title: string): string {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => /^#{1,6} /.test(l) && l.replace(/^#+ /, "") === title);
  if (start === -1) throw new Error(`no heading "${title}" in ${DOC}`);
  const level = /^#+/.exec(lines[start]!)![0].length;
  let end = lines.length;
  let inFence = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {0,3}```/.test(lines[i]!)) inFence = !inFence;
    if (inFence) continue;
    const m = /^(#{1,6}) /.exec(lines[i]!);
    if (m !== null && m[1]!.length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

/** Inline code spans outside fenced blocks. */
function inlineCode(text: string): string[] {
  const fenced = new Set<number>();
  const lines = text.split("\n");
  let inFence = false;
  lines.forEach((l, i) => {
    if (/^ {0,3}```/.test(l)) {
      inFence = !inFence;
      fenced.add(i);
    } else if (inFence) fenced.add(i);
  });
  const prose = lines.filter((_, i) => !fenced.has(i)).join("\n");
  return [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);
}

// ---------------------------------------------------------------------------
// The explicit claims table: each claim in the doc and the source symbol behind it.

const CLAIMS: ReadonlyArray<{ claim: string; source: string }> = [
  { claim: "role table", source: "packages/engine/src/policy/types.ts ROLE_DEFAULTS × DOC_ACTIONS × AGENT_ROLES" },
  { claim: "default agent role is collaborator", source: "packages/engine/src/policy/types.ts DEFAULT_AGENT_ROLE" },
  { claim: "human roles owner/editor/commenter", source: "packages/engine/src/policy/types.ts HUMAN_ROLES" },
  { claim: "never-allowed list", source: "packages/engine/src/policy/types.ts FLOOR_ACTIONS" },
  { claim: "policy file name", source: "packages/engine/src/policy/policy-file.ts POLICY_FILE_PATH" },
  { claim: "64 KiB cap", source: "packages/engine/src/policy/policy-file.ts POLICY_FILE_MAX_BYTES" },
  { claim: "yaml examples parse / # invalid refused", source: "parsePolicyYaml, PolicyParseError" },
  { claim: "contracts/** approve human", source: "humanRequirementsForPath" },
  { claim: "human_required code", source: "packages/contracts/src/errors.ts SYNC_ERRORS" },
  { claim: "human_required sentences", source: "packages/contracts/src/human-required.ts humanRequiredDetail" },
  { claim: "MCP refusal envelope", source: "packages/mcp/src/errors.ts toErrorEnvelope" },
  { claim: "requires values", source: "packages/contracts/src/markers/requirement.ts MARKER_REQUIREMENTS" },
  { claim: "MCP tool names", source: "packages/mcp/src/registry.ts TOOL_DESCRIPTORS" },
  { claim: "agent add --role values", source: "apps/daemon/src/oss/agent-cli.ts AGENT_USAGE / AGENT_ROLES" },
  { claim: "claude mcp add line", source: "apps/daemon/src/oss/types.ts mcpAddCommand" },
  { claim: "Approved by … (agent, for Dana)", source: "packages/contracts/src/markers/byline.ts decisionByline" },
  { claim: "Settings → Agents / Policy", source: "apps/web/src/settings/settings-mount.tsx sections" },
];

describe(`${DOC}: claims table`, () => {
  it("names a source for every claim", () => {
    expect(CLAIMS.length).toBeGreaterThan(0);
    for (const c of CLAIMS) expect(c.source).not.toBe("");
  });
});

// ---------------------------------------------------------------------------
// Roles

describe(`${DOC}: roles`, () => {
  it("the role table under Roles is exactly ROLE_DEFAULTS for every agent role and DOC_ACTION", () => {
    const rows = section("Roles")
      .split("\n")
      .filter((l) => l.startsWith("|"))
      .map((l) =>
        l
          .replace(/^\|/, "")
          .replace(/\|\s*$/, "")
          .split("|")
          .map((c) => c.trim()),
      );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const [header, separator, ...body] = rows;
    expect(separator!.every((c) => /^:?-{3,}:?$/.test(c))).toBe(true);
    expect(header![0]).toBe("Role");
    expect(header!.slice(1)).toEqual([...DOC_ACTIONS]);
    expect(body.map((r) => r[0])).toEqual([...AGENT_ROLES]);
    for (const row of body) {
      const role = row[0] as (typeof AGENT_ROLES)[number];
      expect(row.length).toBe(DOC_ACTIONS.length + 1);
      DOC_ACTIONS.forEach((action, i) => {
        const cell = row[i + 1];
        expect(cell === "✓" || cell === "—", `${role}/${action}: ${cell}`).toBe(true);
        expect(cell === "✓" ? "allow" : "deny", `${role}/${action}`).toBe(ROLE_DEFAULTS[role][action]);
      });
    }
  });

  it("names the default agent role and the human roles", () => {
    expect(section("Roles")).toContain(`\`${DEFAULT_AGENT_ROLE}\` (the default)`);
    for (const role of HUMAN_ROLES) expect(section("Roles")).toContain(`\`${role}\``);
  });

  it("the never-allowed list is exactly FLOOR_ACTIONS", () => {
    const listed = section("Never allowed to an agent")
      .split("\n")
      .map((l) => /^- `([a-z_]+)`/.exec(l)?.[1])
      .filter((x): x is string => x !== undefined);
    expect([...listed].sort()).toEqual([...FLOOR_ACTIONS].sort());
  });
});

// ---------------------------------------------------------------------------
// The policy file

describe(`${DOC}: the policy file`, () => {
  const blocks = fencedBlocks(section("The policy file"), "yaml");

  it("names the policy file and its size cap", () => {
    expect(POLICY_FILE_PATH).toBe("draftmesh.policy.yml");
    expect(md).toContain(`\`${POLICY_FILE_PATH}\``);
    expect(POLICY_FILE_MAX_BYTES).toBe(64 * 1024);
    expect(section("The policy file")).toContain("64 KiB");
  });

  it("every yaml example parses, and each `# invalid` one is refused with PolicyParseError", () => {
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    const invalid = blocks.filter((b) => b.body.startsWith("# invalid"));
    expect(invalid.length).toBeGreaterThanOrEqual(1);
    for (const b of blocks) {
      if (b.body.startsWith("# invalid")) {
        expect(() => parsePolicyYaml(b.body), `block at line ${b.line}`).toThrow(PolicyParseError);
      } else {
        expect(() => parsePolicyYaml(b.body), `block at line ${b.line}`).not.toThrow();
      }
    }
  });

  it("the contracts example requires a human to approve under contracts/ and nowhere else", () => {
    const contracts = blocks.filter((b) => b.body.includes('"contracts/**"'));
    expect(contracts).toHaveLength(1);
    const doc = parsePolicyYaml(contracts[0]!.body);
    const inContracts = humanRequirementsForPath(doc, "contracts/a.md").flatMap((r) => r.actions);
    const inNotes = humanRequirementsForPath(doc, "notes/a.md").flatMap((r) => r.actions);
    expect(inContracts).toContain("approve");
    expect(inNotes).not.toContain("approve");
  });

  it("the rule keys and effects the doc lists are the ones the parser accepts", () => {
    const keys = ["agents", "paths", "actions", "role"];
    for (const key of keys) expect(section("The policy file")).toContain(`- \`${key}\`:`);
    // An unlisted key is refused; each listed effect parses.
    expect(() => parsePolicyYaml("version: 1\nrules:\n  - when: always\n")).toThrow(PolicyParseError);
    for (const effect of ["allow", "deny", "human"]) {
      expect(section("The policy file")).toContain(`\`${effect}\``);
      expect(() => parsePolicyYaml(`version: 1\nrules:\n  - actions: { edit: ${effect} }\n`)).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// Requiring a human

const RULE_FACTS: HumanRequiredFacts = {
  source: "rule",
  action: "approve",
  roles: HUMAN_ROLES.filter((r) => ROLE_DEFAULTS[r].approve === "allow"),
  ruleIndex: 0,
  policyPath: POLICY_FILE_PATH,
};

function textBlocks(): string[] {
  return fencedBlocks(md, "text").map((b) => b.body);
}

describe(`${DOC}: requiring a human`, () => {
  it("human_required is a contracts error code, served as HTTP 403", async () => {
    expect((await errorCodes()).has("human_required")).toBe(true);
    expect(md).toContain("`human_required`");
    expect(SYNC_ERRORS.human_required.status).toBe(403);
    expect(section("Requiring a human")).toContain("`human_required` (HTTP 403)");
  });

  it("quotes the owner-only refusal for the policy file verbatim", () => {
    expect(md.replace(/\s+/g, " ")).toContain(`"${POLICY_FILE_OWNER_ONLY}"`);
  });

  it("the rule, request, addressee and policy_invalid sentences are humanRequiredDetail's own", () => {
    let versionError = "";
    try {
      parsePolicyYaml("version: 2\nrules: []\n");
    } catch (err) {
      expect(err).toBeInstanceOf(PolicyParseError);
      versionError = (err as Error).message;
    }
    expect(versionError).not.toBe("");
    const approveRoles = HUMAN_ROLES.filter((r) => ROLE_DEFAULTS[r].approve === "allow");
    const cases: HumanRequiredFacts[] = [
      RULE_FACTS,
      { source: "request", action: "approve", roles: approveRoles, markerId: "a1b2c3", requires: "human" },
      {
        source: "request",
        action: "approve",
        roles: approveRoles,
        markerId: "a1b2c3",
        requires: "addressee",
        addressee: { name: "Dana", principalId: "mem_dana" },
      },
      { source: "policy_invalid", action: "edit", roles: ["owner", "editor"], policyPath: POLICY_FILE_PATH, policyError: versionError },
    ];
    const blocks = textBlocks();
    for (const facts of cases) {
      expect(blocks, facts.source).toContain(humanRequiredDetail(facts, { markerType: "approval_request" }));
    }
  });

  it("the three sources the doc walks through are exactly HumanRequiredFacts.source", () => {
    const sources = ["request", "rule", "policy_invalid"];
    // The list is the source's: each is accepted by humanRequiredFactsOf, and nothing else is.
    for (const s of sources) expect(humanRequiredFactsOf({ source: s, action: "x", roles: [] }), s).toBeDefined();
    for (const s of ["marker", "role", "invalid_policy", "floor"]) {
      expect(humanRequiredFactsOf({ source: s, action: "x", roles: [] }), s).toBeUndefined();
    }
    for (const s of sources) expect(section("Requiring a human")).toContain(`\`${s}\``);
  });

  it("the MCP refusal example is toErrorEnvelope's output for the rule case", () => {
    const json = fencedBlocks(section("Requiring a human"), "json");
    expect(json).toHaveLength(1);
    const shown = JSON.parse(json[0]!.body) as unknown;
    const envelope = toErrorEnvelope({
      code: "human_required",
      detail: humanRequiredDetail(RULE_FACTS),
      humanRequired: RULE_FACTS,
    } as Parameters<typeof toErrorEnvelope>[0]);
    expect(shown).toEqual(JSON.parse(JSON.stringify(envelope)));
  });

  it("every `requires:` value shown is a MarkerRequirement, and both are shown", () => {
    const shown = [...md.matchAll(/requires: ([a-z_]+)/g)].map((m) => m[1]!);
    expect(shown.length).toBeGreaterThan(0);
    for (const v of shown) expect(MARKER_REQUIREMENTS as readonly string[]).toContain(v);
    expect(new Set(shown)).toEqual(new Set(MARKER_REQUIREMENTS));
    // Only questions and sign-off requests carry it.
    expect([...REQUIREMENT_MARKER_TYPES].sort()).toEqual(["approval_request", "question"]);
  });
});

// ---------------------------------------------------------------------------
// Tools, CLI and the agent line

/** The MCP tools the doc names, in inline code. */
const TOOL_CLAIMS = [
  "whoami",
  "list_people",
  "ask_question",
  "request_sign_off",
  "answer_question",
  "set_marker_status",
  "approve_doc",
  "reply_to_marker",
];

describe(`${DOC}: tools and CLI`, () => {
  it("every claimed MCP tool appears in the doc and is registered at HEAD", async () => {
    const tools = await mcpToolNames();
    const code = new Set(inlineCode(md));
    for (const name of TOOL_CLAIMS) {
      expect(code.has(name), `${name} in ${DOC}`).toBe(true);
      expect(tools.has(name), `${name} registered`).toBe(true);
    }
  });

  it("no inline-code word in the doc names a removed MCP tool", () => {
    const removed = ["remember", "complete_task", "read_diagnostics", "connect_receiver", "receive_review", "link_workspace"];
    const code = new Set(inlineCode(md));
    for (const name of removed) expect(code.has(name), name).toBe(false);
  });

  it("the agent add roles equal the --role values agent-cli.ts accepts", async () => {
    const docRoles = [...md.matchAll(/draftmesh agent add <name> \[--role ([a-z|]+)\]/g)].map((m) => m[1]!);
    expect(docRoles).toHaveLength(1);
    const usageRoles = /--role ([a-z|]+)\]/.exec(AGENT_USAGE)![1]!;
    expect(docRoles[0]).toBe(usageRoles);
    expect(docRoles[0]!.split("|")).toEqual([...AGENT_ROLES]);
    // A role outside the list is refused before anything is opened.
    const errors: string[] = [];
    const code = await runAgentCli(["add", "x", "--role", "owner"], {
      log: () => {},
      error: (l) => errors.push(l),
      cwd: REPO_ROOT,
      env: {},
    });
    expect(code).toBe(2);
    expect(errors.join("\n")).toContain("Unknown role 'owner'");
  });

  it("every draftmesh invocation is a real CLI command", async () => {
    const names = new Set(await cliCommandNames());
    const invocations = cliInvocationsInDoc(md);
    expect(invocations.length).toBeGreaterThan(0);
    for (const argv of invocations) expect(names.has(argv[0]!), argv.join(" ")).toBe(true);
    expect(invocations.some((a) => a[0] === "agent" && a[1] === "add")).toBe(true);
  });

  it("the agent line is mcpAddCommand's output for the placeholder token", () => {
    const lines = md.split("\n").filter((l) => l.startsWith("claude mcp add"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(mcpAddCommand("http://127.0.0.1:4400", "<token>"));
  });
});

// ---------------------------------------------------------------------------
// Attribution, web screens and the generic checks

describe(`${DOC}: attribution and screens`, () => {
  it("the byline example is decisionByline's", () => {
    const byline = decisionByline("approved", { name: "release-bot", principalKind: "agent", onBehalfOf: { name: "Dana" } });
    expect(textBlocks()).toContain(byline);
  });

  it("the Settings screens it names exist in the web app", () => {
    const mount = readRepoFile("apps/web/src/settings/settings-mount.tsx");
    for (const label of ["Agents", "Policy"]) {
      expect(md).toContain(`**Settings** → **${label}**`);
      expect(mount).toContain(`label: "${label}"`);
    }
    expect(readRepoFile("apps/web/src/ui/annotation-chip.tsx")).toContain("Remove requirement");
  });
});

describe(`${DOC}: generic`, () => {
  it("every DRAFTMESH_* variable is backed by source", () => {
    const source = envVarsInSource();
    for (const token of envVarsInDoc(md)) expect(envVarBacked(token, source), token).toBe(true);
  });

  it("every relative link exists", () => {
    for (const target of relativeLinks(md)) {
      expect(existsSync(join(REPO_ROOT, dirname(DOC), target)), target).toBe(true);
    }
  });

  it("carries no hosted identifier and no founder name", () => {
    expect(hostedIdentifierFindings(DOC, md)).toEqual([]);
    expect(md).not.toMatch(/\bScott\b/);
  });
});
