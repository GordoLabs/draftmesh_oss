// The shared doc-claims helpers (test/helpers/doc-claims.ts), Docker-free, over
// in-memory markdown fixtures.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../apps/daemon/src/oss/types.js";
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
  loadConfigYaml,
  mcpToolNames,
  readRepoFile,
  relativeLinks,
} from "../helpers/doc-claims.js";

const FENCE = "`".repeat(3);

describe("REPO_ROOT / readRepoFile", () => {
  it("roots at the repository, not vitest's cwd", () => {
    expect(existsSync(join(REPO_ROOT, "pnpm-workspace.yaml"))).toBe(true);
    expect(JSON.parse(readRepoFile("package.json")).name).toBe("draftmesh-oss");
  });
});

describe("fencedBlocks", () => {
  const md = [
    "# Title", // 1
    "", // 2
    `${FENCE}sh title=x`, // 3
    "draftmesh start", // 4
    FENCE, // 5
    "", // 6
    "~~~yaml", // 7
    "server:", // 8
    "  port: 4400", // 9
    "~~~", // 10
    "", // 11
    `${FENCE}sh`, // 12
    "unterminated", // 13
    "still in", // 14
  ].join("\n");

  it("finds sh and yaml blocks with their opening line numbers, tilde fences and attributes included", () => {
    expect(fencedBlocks(md)).toEqual([
      { lang: "sh", body: "draftmesh start", line: 3 },
      { lang: "yaml", body: "server:\n  port: 4400", line: 7 },
      { lang: "sh", body: "unterminated\nstill in", line: 12 },
    ]);
  });

  it("filters by language", () => {
    expect(fencedBlocks(md, "yaml").map((b) => b.line)).toEqual([7]);
    expect(fencedBlocks(md, "sh")).toHaveLength(2);
  });

  it("does not close a tilde fence on backticks (or a long fence on a shorter one)", () => {
    const nested = ["~~~md", FENCE, "inner", FENCE, "~~~", "````", FENCE, "x", "````"].join("\n");
    expect(fencedBlocks(nested)).toEqual([
      { lang: "md", body: `${FENCE}\ninner\n${FENCE}`, line: 1 },
      { lang: "", body: `${FENCE}\nx`, line: 6 },
    ]);
  });
});

describe("envVarsInDoc", () => {
  it("finds plain and template tokens and ignores a bare DRAFTMESH", () => {
    const md = "Set DRAFTMESH_PORT, or DRAFTMESH_WORKSPACE_<NAME>_STORE. DRAFTMESH alone, DRAFTMESH_PORT again.";
    expect(envVarsInDoc(md)).toEqual(["DRAFTMESH_PORT", "DRAFTMESH_WORKSPACE_<NAME>_STORE"]);
  });
});

describe("envVarBacked", () => {
  const source = envVarsInSource();

  it("reads source literals (and not test files)", () => {
    expect(source.has("DRAFTMESH_PORT")).toBe(true);
    expect(source.has("DRAFTMESH_BIND")).toBe(true);
  });

  it("matches a plain token exactly", () => {
    expect(envVarBacked("DRAFTMESH_PORT", source)).toBe(true);
    expect(envVarBacked("DRAFTMESH_PO", source)).toBe(false);
  });

  it("matches a <NAME> template by its fixed prefix", () => {
    expect(envVarBacked("DRAFTMESH_WORKSPACE_<NAME>_STORE", source)).toBe(true);
    expect(envVarBacked("DRAFTMESH_<NAME>", source)).toBe(false);
    expect(envVarBacked("DRAFTMESH_NOPE_<NAME>_STORE", new Set(["DRAFTMESH_WORKSPACE_"]))).toBe(false);
  });

  it("rejects a token no source defines", () => {
    expect(envVarBacked("DRAFTMESH_NOPE_" + "XYZ", source)).toBe(false);
  });
});

describe("cliInvocationsInDoc", () => {
  it("handles prompts, env prefixes, npx, inline code, and skips non-commands", () => {
    const md = [
      `${FENCE}console`,
      "$ draftmesh login --origin https://docs.example.com",
      "DRAFTMESH_STORE=temp: draftmesh start",
      "npx -y draftmesh start --port 4400  # comment",
      "cat draftmesh.config.yml | grep port",
      FENCE,
      `${FENCE}yaml`,
      "draftmesh start-not-a-shell-block",
      FENCE,
      "Run `draftmesh agent add bot` or `npx draftmesh@1.0.0 help`; edit `draftmesh.config.yml`.",
    ].join("\n");
    expect(cliInvocationsInDoc(md)).toEqual([
      ["login", "--origin", "https://docs.example.com"],
      ["start"],
      ["start", "--port", "4400"],
      ["agent", "add", "bot"],
      ["help"],
    ]);
  });

  it("does not count a fenced command twice as inline code", () => {
    expect(cliInvocationsInDoc(`${FENCE}sh\ndraftmesh start\n${FENCE}\n`)).toEqual([["start"]]);
  });
});

describe("source-backed name sets", () => {
  it("cliCommandNames includes start, agent and login", async () => {
    expect(await cliCommandNames()).toEqual(expect.arrayContaining(["start", "agent", "login"]));
  });

  it("mcpToolNames covers every registry group, not just the default set", async () => {
    const names = await mcpToolNames();
    expect(names.has("read_doc")).toBe(true);
    expect(names.has("get_health")).toBe(true);
    expect(names.size).toBeGreaterThan(5);
  });

  it("errorCodes includes feature_unavailable", async () => {
    expect((await errorCodes()).has("feature_unavailable")).toBe(true);
  });
});

describe("loadConfigYaml", () => {
  it("resolves a valid config", async () => {
    const cfg = await loadConfigYaml("server:\n  port: 4400\n");
    expect(cfg.server.port).toBe(4400);
  });

  it("rejects an unknown key with ConfigError", async () => {
    await expect(loadConfigYaml("bogus: 1\n")).rejects.toBeInstanceOf(ConfigError);
  });
});

describe("relativeLinks", () => {
  it("keeps relative paths without anchors and drops schemes and bare anchors", () => {
    const md = "[a](docs/agents.md#roles) [b](https://docs.example.com/x) [c](#anchor) [d](./CONTRIBUTING.md \"t\") [e](mailto:x@example.com)";
    expect(relativeLinks(md)).toEqual(["docs/agents.md", "./CONTRIBUTING.md"]);
  });
});

describe("hostedIdentifierFindings", () => {
  const scanner = join(REPO_ROOT, "scripts", "secret-scan.mjs");

  it.skipIf(!existsSync(scanner))("reports a hosted address as <file>:<line> <rule>", () => {
    const text = "line one\nwrite to " + "hello" + "@draftmesh" + ".com\n";
    const findings = hostedIdentifierFindings("docs/x.md", text);
    expect(findings.length).toBeGreaterThan(0);
    for (const f of findings) expect(f).toMatch(/^docs\/x\.md:2 [a-z-]+$/);
    expect(hostedIdentifierFindings("docs/x.md", "nothing hosted here\n")).toEqual([]);
  });
});
