// Issue #440: the Help pages about agents, checked against the UI that exists.
//
//  1. The Agents page quotes the `claude mcp add` command in the shape the
//     server builds it (apps/daemon/src/oss/types.ts mcpAddCommand), with
//     placeholders, never a real host.
//  2. The handoff surface had four names. The controls now say "agent", and a
//     Help page that still quotes a retired label sends the reader looking for
//     a control that is not there.
//  3. Agents and tokens live in Settings → Agents; the hosted account menu's
//     "Agents & tokens" panel is gone.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HELP_TOPICS } from "../src/help";

function topic(id: string): string {
  const found = HELP_TOPICS.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`no help topic ${id}`);
  return found.content;
}

function source(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
}

describe("the Agents page shows the connect command the server builds", () => {
  it("quotes the mcpAddCommand shape with <server> and <token> placeholders, in a code block", () => {
    const fenced = /```\n([\s\S]*?)```/.exec(topic("ai-assistants"))?.[1]?.trim();
    expect(fenced).toBe(
      "claude mcp add --transport http draftmesh <server>/mcp --header 'Authorization: Bearer <token>'"
    );
  });

  it("says the token is shown once and where an owner adds an agent", () => {
    const content = topic("ai-assistants");
    expect(content).toContain("**Settings** → **Agents**");
    expect(content).toMatch(/token \*\*once\*\*/);
  });
});

describe("one name for the agent surfaces (#440)", () => {
  const RETIRED = [
    "Workspace assistants",
    "Assistants may accept and reject suggestions",
    "Assistants may save directly",
    "Assistants connected to my account",
    "Assistants connected to your account",
    "Watching assistants",
    "Ask an assistant to review",
    "No assistant is connected to this document",
    "Assistants here may",
  ];

  it("no Help page quotes a retired label", () => {
    for (const t of HELP_TOPICS) {
      for (const label of RETIRED) expect(`${t.id}: ${t.content}`).not.toContain(label);
    }
  });

  it("the settings menu renders no retired label", () => {
    // The Agents tab, the account decide switch and its copy module were cut
    // with the hosted A2A surface; the settings menu is what remains.
    const settings = source("../src/ui/settings-menu.tsx");
    for (const label of RETIRED) {
      const hits = settings.split("\n").filter((line) => line.includes(label) && !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(line));
      expect(hits).toEqual([]);
    }
  });

  it("Help points at Settings → Agents, not the retired account-menu panel", () => {
    for (const t of HELP_TOPICS) {
      expect(`${t.id}: ${t.content}`).not.toContain("Agents & tokens");
      expect(`${t.id}: ${t.content}`).not.toContain("Agents connected to my account may accept and reject suggestions as me");
    }
    expect(topic("getting-started")).toContain("**Settings** → **Agents**");
    expect(topic("ai-assistants")).toContain("**Your personal tokens**");
  });
});
