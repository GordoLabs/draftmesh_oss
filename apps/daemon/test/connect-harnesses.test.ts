import { describe, it, expect } from "vitest";
import { HARNESSES, harnessById, claudeSettingsPath, detectSkillHarnesses } from "../src/connect/harnesses.js";
import type { HarnessEnv } from "../src/connect/harnesses.js";
import { detectHarness } from "../src/connect/detect.js";
import type { DetectDeps } from "../src/connect/detect.js";

const MAC: HarnessEnv = { home: "/Users/dana", platform: "darwin" };
const WIN: HarnessEnv = {
  home: "C:\\Users\\dana",
  platform: "win32",
  appData: "C:\\Users\\dana\\AppData\\Roaming",
};
const LINUX: HarnessEnv = { home: "/home/dana", platform: "linux" };

function pathFor(id: string, env: HarnessEnv): string | null {
  const descriptor = harnessById(id);
  if (descriptor === undefined) throw new Error(`no harness ${id}`);
  return descriptor.configPath(env);
}

describe("harness registry", () => {
  it("resolves verified personal skill paths and explicit harness home overrides", () => {
    expect(Object.fromEntries(HARNESSES.map((entry) => [entry.id, entry.skillsDir(MAC)]))).toEqual({
      "claude-desktop": null, "claude-code": "/Users/dana/.claude/skills",
      cursor: "/Users/dana/.cursor/skills", vscode: "/Users/dana/.copilot/skills",
      codex: "/Users/dana/.agents/skills", windsurf: "/Users/dana/.codeium/windsurf/skills",
    });
    expect(harnessById("claude-code")!.skillsDir({ ...MAC, claudeConfigDir: "/custom/claude" })).toBe("/custom/claude/skills");
    expect(harnessById("codex")!.skillsDir({ ...MAC, codexHome: "/custom/codex" })).toBe("/custom/codex/skills");
    expect(claudeSettingsPath({ ...WIN, claudeConfigDir: "D:\\Claude" })).toBe("D:\\Claude\\settings.json");
  });

  it("detects skill harnesses using installation probes without reading MCP config", async () => {
    const probed: string[] = [];
    const rows = await detectSkillHarnesses({ ...MAC, codexHome: "/custom/codex" }, {
      pathExists: async (path) => { probed.push(path); return path === "/custom/codex"; },
      commandExists: async (command) => command === "claude",
    });
    expect(rows.filter((row) => row.installed).map((row) => row.id)).toEqual(["claude-code", "codex"]);
    expect(probed.some((path) => /mcp\.json|config\.toml/.test(path))).toBe(false);
  });
  it("resolves claude-desktop's config path per OS", () => {
    expect(pathFor("claude-desktop", MAC)).toBe(
      "/Users/dana/Library/Application Support/Claude/claude_desktop_config.json"
    );
    expect(pathFor("claude-desktop", WIN)).toBe(
      "C:\\Users\\dana\\AppData\\Roaming\\Claude\\claude_desktop_config.json"
    );
    expect(pathFor("claude-desktop", LINUX)).toBe(
      "/home/dana/.config/Claude/claude_desktop_config.json"
    );
  });

  it("resolves vscode's config path per OS", () => {
    expect(pathFor("vscode", MAC)).toBe(
      "/Users/dana/Library/Application Support/Code/User/mcp.json"
    );
    expect(pathFor("vscode", WIN)).toBe("C:\\Users\\dana\\AppData\\Roaming\\Code\\User\\mcp.json");
    expect(pathFor("vscode", LINUX)).toBe("/home/dana/.config/Code/User/mcp.json");
  });

  it("uses `servers` for vscode and `mcpServers` for everyone else with a JSON config", () => {
    expect(harnessById("vscode")?.configKey).toBe("servers");
    expect(harnessById("vscode")?.remoteEntryShape).toBe("vscode-servers-http");

    for (const id of ["claude-desktop", "cursor", "windsurf"]) {
      expect(harnessById(id)?.configKey).toBe("mcpServers");
    }
  });

  it("falls back to the conventional Roaming dir when %APPDATA% is unset", () => {
    const noAppData: HarnessEnv = { home: "C:\\Users\\dana", platform: "win32" };
    expect(pathFor("claude-desktop", noAppData)).toBe(
      "C:\\Users\\dana\\AppData\\Roaming\\Claude\\claude_desktop_config.json"
    );
  });

  it("resolves the dotfile-under-home harnesses identically on every platform", () => {
    expect(pathFor("cursor", MAC)).toBe("/Users/dana/.cursor/mcp.json");
    expect(pathFor("cursor", WIN)).toBe("C:\\Users\\dana\\.cursor\\mcp.json");
    expect(pathFor("codex", LINUX)).toBe("/home/dana/.codex/config.toml");
    expect(pathFor("windsurf", MAC)).toBe("/Users/dana/.codeium/windsurf/mcp_config.json");
  });

  it("claude-code is CLI-managed: no config file, no config key", () => {
    const claudeCode = harnessById("claude-code");
    expect(claudeCode?.configFormat).toBe("none");
    expect(claudeCode?.configPath(MAC)).toBeNull();
    expect(claudeCode?.configKey).toBeNull();
    expect(claudeCode?.cliCommand).toBe("claude");
    expect(claudeCode?.supportsLocal).toBe(true);
    expect(claudeCode?.supportsRemote).toBe(true);
  });

  it("every harness has a unique id, a restart hint, and at least one supported mode", () => {
    expect(new Set(HARNESSES.map((h) => h.id)).size).toBe(HARNESSES.length);
    for (const h of HARNESSES) {
      expect(h.restartHint.length).toBeGreaterThan(0);
      expect(h.supportsLocal || h.supportsRemote).toBe(true);
      // JSON harnesses must carry the key the writer needs.
      expect(h.configFormat === "json" ? h.configKey !== null : true).toBe(true);
    }
  });
});

function deps(files: Record<string, string>, commands: string[] = []): DetectDeps {
  return {
    readFile: async (p) => files[p] ?? null,
    pathExists: async (p) =>
      Object.keys(files).some((f) => f === p || f.startsWith(p.endsWith("/") ? p : p + "/")),
    commandExists: async (name) => commands.includes(name),
  };
}

describe("detectHarness", () => {
  const cursor = harnessById("cursor")!;
  const cursorPath = "/Users/dana/.cursor/mcp.json";
  const codex = harnessById("codex")!;
  const codexPath = "/Users/dana/.codex/config.toml";

  it("reports not-installed when neither the config file nor its directory exists", async () => {
    expect(await detectHarness(cursor, MAC, deps({}))).toEqual({
      installed: false,
      configPath: cursorPath,
      connected: "none",
    });
  });

  it("counts a config directory with no file as installed (harness never launched)", async () => {
    const result = await detectHarness(cursor, MAC, deps({ "/Users/dana/.cursor/other.json": "{}" }));
    expect(result.installed).toBe(true);
    expect(result.connected).toBe("none");
  });

  it("derives local vs remote from the managed JSON entry", async () => {
    const local = await detectHarness(
      cursor,
      MAC,
      deps({ [cursorPath]: JSON.stringify({ mcpServers: { draftmesh: { command: "npx" } } }) })
    );
    expect(local).toEqual({ installed: true, configPath: cursorPath, connected: "local" });

    const remote = await detectHarness(
      cursor,
      MAC,
      deps({ [cursorPath]: JSON.stringify({ mcpServers: { draftmesh: { url: "https://x/mcp" } } }) })
    );
    expect(remote.connected).toBe("remote");

    const other = await detectHarness(
      cursor,
      MAC,
      deps({ [cursorPath]: JSON.stringify({ mcpServers: { somethingElse: { command: "x" } } }) })
    );
    expect(other.connected).toBe("none");
  });

  it("reports unknown rather than none when the config cannot be parsed", async () => {
    const result = await detectHarness(cursor, MAC, deps({ [cursorPath]: "{oops" }));
    expect(result).toEqual({
      installed: true,
      configPath: cursorPath,
      connected: "unknown",
      connectedReason: "config-parse-failed",
    });
  });

  it("reads the managed TOML block for codex and ignores a hand-written table", async () => {
    const managed = await detectHarness(
      codex,
      MAC,
      deps({
        [codexPath]:
          '# >>> draftmesh (managed) >>>\n[mcp_servers.draftmesh]\nurl = "https://x/mcp"\n# <<< draftmesh (managed) <<<\n',
      })
    );
    expect(managed.connected).toBe("remote");

    const handWritten = await detectHarness(
      codex,
      MAC,
      deps({ [codexPath]: '[mcp_servers.draftmesh]\ncommand = "mine"\n' })
    );
    expect(handWritten.connected).toBe("unknown");
    expect(handWritten.connectedReason).toBe("entry-not-managed");
  });

  it("uses the injected commandExists probe for CLI-managed harnesses", async () => {
    const claudeCode = harnessById("claude-code")!;

    expect(await detectHarness(claudeCode, MAC, deps({}, []))).toEqual({
      installed: false,
      configPath: null,
      connected: "unknown",
      connectedReason: "cli-managed",
    });
    expect(await detectHarness(claudeCode, MAC, deps({}, ["claude"]))).toEqual({
      installed: true,
      configPath: null,
      connected: "unknown",
      connectedReason: "cli-managed",
    });
  });

  it("explains an installed entry whose shape has neither a URL nor command", async () => {
    const result = await detectHarness(
      cursor,
      MAC,
      deps({ [cursorPath]: JSON.stringify({ mcpServers: { draftmesh: { transport: "mystery" } } }) })
    );
    expect(result.connected).toBe("unknown");
    expect(result.connectedReason).toBe("entry-shape-unrecognized");
  });
});
