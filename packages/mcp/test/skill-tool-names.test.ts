// #127 honesty rail: the draftmesh skill (skills/draftmesh/SKILL.md) teaches
// an agent to call specific CLI verbs before it has ever connected, so
// nothing here can be verified against a live server the way every other test
// in this package can. This is the one guard against the skill drifting from
// the real tool surface — a renamed or removed tool would otherwise ship
// silently broken instructions to every harness that installs it. Docker-free
// by design: it reads one file and imports server.ts, nothing else.

import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  MCP_DECIDE_TOOL_NAMES,
  MCP_DIAGNOSTIC_TOOL_NAMES,
  MCP_IDENTITY_TOOL_NAMES,
  MCP_TOOL_NAMES,
  MCP_WORKSPACE_TOOL_NAMES,
} from "../src/server.js";
import { HOSTED_CLI_TOOLS } from "../src/cli/hosted-tools.js";
import { renderToolReference, toolDescriptorsForDoor } from "../src/reference.js";
import { toolForCliCommand } from "../src/cli/verbs.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const skillPath = join(packageRoot, "..", "..", "skills", "draftmesh", "SKILL.md");

// A Set: Phase 4's approve_doc is in both MCP_TOOL_NAMES and the decide group.
const ALL_TOOL_NAMES: readonly string[] = [...new Set<string>([
  ...MCP_TOOL_NAMES,
  ...MCP_DECIDE_TOOL_NAMES,
  ...MCP_DIAGNOSTIC_TOOL_NAMES,
  ...MCP_IDENTITY_TOOL_NAMES,
  ...MCP_WORKSPACE_TOOL_NAMES,
])];

function generatedToolsBlock(content: string): string {
  const startMarker = "<!-- generated:tools:start -->";
  const endMarker = "<!-- generated:tools:end -->";
  const start = content.indexOf(startMarker);
  const end = content.indexOf(endMarker, start + startMarker.length);
  if (start === -1 || end === -1) throw new Error("SKILL.md has no generated tools block");
  if (content.indexOf(startMarker, start + startMarker.length) !== -1) {
    throw new Error("SKILL.md has more than one generated tools block");
  }
  return content.slice(start, end + endMarker.length);
}

function mentionedToolNames(block: string): string[] {
  return [...block.matchAll(/^- `([a-z][a-z_]*)` — /gm)].map((match) => match[1]!);
}

describe("skills/draftmesh/SKILL.md", () => {
  it("has an Agent Skills frontmatter with only name and description", async () => {
    const content = await fs.readFile(skillPath, "utf8");
    const match = content.match(/^---\n([\s\S]*?)\n---\n/);
    expect(match).not.toBeNull();
    const frontmatter = match![1]!;
    const keys = frontmatter
      .split("\n")
      .filter((line) => /^"?[\w-]+"?\s*:/.test(line))
      .map((line) => line.match(/^"?([\w-]+)"?\s*:/)![1]);
    // Open format only (#127 decision): no Claude-specific or other
    // harness-specific frontmatter extensions, so one artifact serves every
    // harness the Agent Skills standard supports.
    expect(keys.sort()).toEqual(["description", "name"]);
    expect(frontmatter).toMatch(/^name: draftmesh$/m);
    expect(frontmatter).toMatch(/^description: .+/m);
  });

  it("commits the byte-exact generated local CLI reference", async () => {
    const content = await fs.readFile(skillPath, "utf8");
    expect(generatedToolsBlock(content)).toBe(renderToolReference("local", "cli"));
  });

  it("names a CLI invocation for every tool the hosted CLI runs, and no other (#1407)", async () => {
    const content = await fs.readFile(skillPath, "utf8");
    const expected = toolDescriptorsForDoor("local")
      .map((descriptor) => descriptor.name)
      .filter((name) => HOSTED_CLI_TOOLS.has(name));
    const actual = [...generatedToolsBlock(content).matchAll(/^- `draftmesh ([^`]+)` — /gm)]
      .map((match) => toolForCliCommand(match[1]!.split(" ")));
    expect(actual).toEqual(expected);
    expect(new Set(actual).size).toBe(expected.length);
  });

  it("mentions no tool name anywhere that isn't a real MCP tool name", async () => {
    // Broader than the section check above, but not exhaustive: catches a
    // stray tool-shaped name in backtick-wrapped inline code anywhere in the
    // file (e.g. a wrong name introduced in prose outside the canonical
    // list). It does not scan fenced code blocks, unbackticked prose, or
    // hyphenated/camelCase names — those aren't how this file has ever
    // referred to a tool, but a rewrite that starts doing so would need this
    // check extended, not just trusted.
    const content = await fs.readFile(skillPath, "utf8");
    const codeSpans = [...content.matchAll(/`([a-z][a-z_]*)`/g)].map((m) => m[1]!);
    const toolShaped = codeSpans.filter((name) => name.includes("_") || ALL_TOOL_NAMES.includes(name));
    for (const name of toolShaped) {
      expect(ALL_TOOL_NAMES, `${name} looks like a tool name but isn't one`).toContain(name);
    }
  });

  it("embeds no package version, so it can never drift from what's actually published", async () => {
    const content = await fs.readFile(skillPath, "utf8");
    expect(content).not.toMatch(/draftmesh(-mcp)?@\d+\.\d+\.\d+/);
    expect(content).not.toMatch(/\b\d+\.\d+\.\d+\b/);
  });

  it("teaches no npx fallback: npm serves the retired local build until the hosted CLI ships (#1407)", async () => {
    // `npx -y draftmesh` (or any 0.3 line) runs the local-only build, which
    // cannot reach a hosted DraftMesh; the skill sends the agent to the
    // hosted connector instead.
    const content = await fs.readFile(skillPath, "utf8");
    expect(content).not.toMatch(/npx -y draftmesh/);
    expect(content).toContain("/mcp");
  });

  it("teaches no local-era command, variable or folder (#1407, #672)", async () => {
    // Each of these is refused or gone in the hosted CLI; a skill that still
    // teaches one sends an agent into a usage error or a 0.3-only habit.
    const content = await fs.readFile(skillPath, "utf8");
    for (const gone of [
      "draftmesh status",
      "draftmesh stop",
      "draftmesh restart",
      "draftmesh sync",
      "draftmesh setup",
      "draftmesh doctor",
      "ws fresh",
      "ws create",
      "memory add",
      "DRAFTMESH_LOCAL_ONLY",
      "DRAFTMESH_STATE_DIR",
      "filesystem watcher",
      "registered folder",
    ]) {
      expect(content, gone).not.toContain(gone);
    }
  });
});
