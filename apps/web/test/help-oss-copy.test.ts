// Phase 5 (help-rewrite): the in-app guide describes the self-hosted server as
// it is. Every topic is loaded through HELP_TOPICS, the same loader the Help
// panel renders from, and checked for content, for hosted-product copy that no
// longer applies, and for the facts the rewritten topics must carry.

import { describe, expect, it } from "vitest";
import { createPolicyEvaluator } from "@draftmesh/engine/policy/evaluate";
import { parsePolicyYaml } from "@draftmesh/engine/policy/policy-file";
import type { PolicyPrincipal } from "@draftmesh/engine/policy/types";
import { HELP_TOPICS } from "../src/help";
import { HELP_TOPIC_METADATA } from "../src/help/topics";

function topic(id: string): string {
  const found = HELP_TOPICS.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`no help topic ${id}`);
  return found.content;
}

const EXPECTED_IDS = [
  "getting-started",
  "workspaces-and-sync",
  "reading-editing-suggesting",
  "comments-and-review",
  "supported-files",
  "data-driven-pages",
  "ai-assistants",
  "history-and-search",
  "roles-and-policy",
];

const DELETED_IDS = [
  "administration",
  "admin-access-sharing",
  "admin-agents",
  "admin-audit",
  "admin-security-faq",
  "on-your-phone",
];

/** Case-insensitive; `\b` where a bare substring would hit ordinary words. */
const FORBIDDEN: readonly RegExp[] = [
  /billing/i,
  /stripe/i,
  /invoice/i,
  /\bseats?\b/i,
  /subscription/i,
  /\bplan\b/i,
  /free plan/i,
  /team plan/i,
  /enterprise/i,
  /guest link/i,
  /share with/i,
  /shared with me/i,
  /sharing/i,
  /admin console/i,
  /administration console/i,
  /\borganization\b/i,
  /\bsso\b/i,
  /workos/i,
  /waitlist/i,
  /phone layout/i,
  /walkthrough/i,
  /tutorial/i,
  /app\.draftmesh\.com/i,
];

describe("Help topic set", () => {
  it("has exactly the nine topics, getting-started first", () => {
    expect(HELP_TOPICS.map((t) => t.id)).toEqual(EXPECTED_IDS);
    expect(HELP_TOPIC_METADATA.map((t) => t.id)).toEqual(EXPECTED_IDS);
  });

  it("gives every metadata id non-empty content, under an H1 that starts with its title", () => {
    for (const meta of HELP_TOPIC_METADATA) {
      const content = topic(meta.id);
      expect(content.trim().length, meta.id).toBeGreaterThan(200);
      expect(content.split("\n")[0]!.startsWith(`# ${meta.title}`), meta.id).toBe(true);
    }
  });

  it("keeps no deleted topic", () => {
    const ids = new Set<string>(HELP_TOPICS.map((t) => t.id));
    for (const id of DELETED_IDS) expect(ids.has(id), id).toBe(false);
  });

  it("titles the renamed and new topics", () => {
    const title = (id: string): string | undefined => HELP_TOPIC_METADATA.find((t) => t.id === id)?.title;
    expect(title("workspaces-and-sync")).toBe("Workspaces, storage and export");
    expect(title("ai-assistants")).toBe("Agents");
    expect(title("roles-and-policy")).toBe("People, roles and policy");
  });
});

describe("Help copy describes the self-hosted server", () => {
  it.each(EXPECTED_IDS)("%s carries no hosted, billing, sharing or phone copy", (id) => {
    const content = topic(id);
    for (const pattern of FORBIDDEN) {
      expect(content.match(pattern)?.[0], `${id} matches ${pattern}`).toBeUndefined();
    }
    // The product domain appears only in the support address.
    expect(content.replaceAll("support@draftmesh.com", "")).not.toMatch(/draftmesh\.com/i);
  });

  it.each(EXPECTED_IDS)("%s is text only: no /help/ image reference", (id) => {
    expect(topic(id)).not.toContain("](/help/");
  });
});

describe("Help facts", () => {
  it("roles-and-policy names every role and the policy file", () => {
    const content = topic("roles-and-policy");
    for (const word of ["owner", "editor", "commenter", "reader", "reviewer", "collaborator"]) {
      expect(content.toLowerCase(), word).toContain(word);
    }
    expect(content).toContain("draftmesh.policy.yml");
    expect(content).toContain("**Settings** → **Policy**");
    expect(content).toContain("**Settings** → **Members**");
  });

  it("roles-and-policy's example policy is a valid policy file", () => {
    const yaml = /```yaml\n([\s\S]*?)```/.exec(topic("roles-and-policy"))?.[1];
    expect(yaml).toBeDefined();
    const doc = parsePolicyYaml(yaml!);
    expect(doc.rules.length).toBeGreaterThan(0);

    // The prose under the example says what it does; hold it to the evaluator.
    const content = topic("roles-and-policy");
    expect(content).toContain("under `contracts/`, agents whose names start with `release-` can't edit, and a person must approve");
    expect(content).toContain("Everywhere else, and for every other agent, agents work as reviewers");
    const evaluator = createPolicyEvaluator(doc);
    const release: PolicyPrincipal = { kind: "agent", id: "a1", name: "release-bot", role: "collaborator" };
    const other: PolicyPrincipal = { kind: "agent", id: "a2", name: "helper", role: "collaborator" };
    expect(evaluator.evaluate(release, "edit", "contracts/msa.md")).toBe("deny");
    expect(evaluator.evaluate(release, "approve", "contracts/msa.md")).toBe("human_required");
    // Outside contracts/ the release agent falls through to rule 2: a reviewer.
    expect(evaluator.evaluate(release, "edit", "notes/a.md")).toBe("deny");
    expect(evaluator.evaluate(release, "suggest", "notes/a.md")).toBe("allow");
    expect(evaluator.evaluate(other, "edit", "contracts/msa.md")).toBe("deny");
    expect(evaluator.evaluate(other, "comment", "contracts/msa.md")).toBe("allow");
  });

  it("ai-assistants carries the claude mcp add command", () => {
    expect(topic("ai-assistants")).toContain("claude mcp add --transport http draftmesh");
  });

  it("workspaces-and-sync covers the zip export and temporary workspaces", () => {
    const content = topic("workspaces-and-sync");
    expect(content).toContain(".zip");
    expect(content).toMatch(/temporary workspace/i);
    expect(content).toContain("`temp:`");
    expect(content).toContain("lost on restart");
    // The policy file is not in the zip (p5-interfaces §2.6).
    expect(content).toMatch(/draftmesh\.policy\.yml`, is \*\*not\*\* included/);
  });
});
