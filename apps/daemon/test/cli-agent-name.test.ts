import { describe, expect, it } from "vitest";
import { resolveCliAgentName, sniffHarnessAgentName } from "../src/cli/agent-name.js";

describe("CLI agent identity", () => {
  it("uses the explicit flag before the environment", () => {
    expect(
      resolveCliAgentName(["doc", "read", "--agent", "Aria"], {
        DRAFTMESH_AGENT_NAME: "Environment agent",
        CODEX_HOME: "/tmp/codex",
      })
    ).toBe("Aria");
  });

  it("uses DRAFTMESH_AGENT_NAME before harness sniffing", () => {
    expect(resolveCliAgentName([], { DRAFTMESH_AGENT_NAME: "Review bot", CLAUDECODE: "1" })).toBe(
      "Review bot"
    );
  });

  it.each([
    [{ CLAUDECODE: "1" }, "Claude Code"],
    [{ CODEX_HOME: "/tmp/codex" }, "Codex CLI"],
    [{ CURSOR_SESSION: "1" }, "Cursor"],
    [{ GEMINI_CLI: "1" }, "Gemini CLI"],
  ] as const)("sniffs a supported harness", (env, expected) => {
    expect(sniffHarnessAgentName(env)).toBe(expected);
  });

  it("falls back to an honest generic label", () => {
    expect(resolveCliAgentName([], {})).toBe("CLI agent");
  });
});
