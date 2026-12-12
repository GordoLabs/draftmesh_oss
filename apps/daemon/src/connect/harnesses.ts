import { win32, posix } from "node:path";

// ---------------------------------------------------------------------------
// AGENT-010 harness registry.
//
// !! ECOSYSTEM-VOLATILE !!  Every config path, top-level key and remote-entry
// shape below was verified against the harnesses' documented behaviour as of
// late 2025 (see AGENT-010's "Harness mechanism matrix — re-verify each at
// build"). These vendors move faster than our release cadence: a stale path
// silently writes a config nobody reads, which is worse than refusing, because
// the UI reports success. RE-VERIFY THE WHOLE TABLE at build time before
// shipping this surface, and prefer the harness's own CLI/deep-link when it
// has one (`claude mcp add`, `codex mcp add`) over writing the file ourselves.
//
// This module is pure data + path arithmetic: no fs, no os. The environment is
// injected so the per-OS branches are testable on any host.
// ---------------------------------------------------------------------------

/** The single entry/table name this feature manages. The one writer, everywhere. */
export const MANAGED_ENTRY_NAME = "draftmesh";

/** The fences a managed Codex TOML block sits between (read by `detect.ts`). */
export const MANAGED_BLOCK_START = "# >>> draftmesh (managed) >>>";
export const MANAGED_BLOCK_END = "# <<< draftmesh (managed) <<<";

/**
 * The pieces of the host environment path resolution depends on. Injected
 * rather than read from `node:os` so tests can drive all three platforms
 * without mocking modules or touching the real home directory.
 */
export interface HarnessEnv {
  /** Absolute home directory (`os.homedir()` in production). */
  home: string;
  /** `process.platform`. */
  platform: NodeJS.Platform;
  /** `%APPDATA%` (`process.env.APPDATA`). Only consulted on win32. */
  appData?: string;
  /** Claude Code's documented config-root override. */
  claudeConfigDir?: string;
  /** Codex's documented home override. */
  codexHome?: string;
}

export interface HarnessDescriptor {
  id: string;
  label: string;
  /**
   * How the harness stores MCP servers. `"none"` means it has no file we
   * write — the caller shells out to the harness's own CLI instead.
   */
  configFormat: "json" | "toml" | "none";
  supportsRemote: boolean;
  supportsLocal: boolean;
  /** One line of UI copy: what the user must do for the write to take effect. */
  restartHint: string;
  /** Absolute config path for this environment, or null when there is no file. */
  configPath(env: HarnessEnv): string | null;
  remoteEntryShape: "mcpServers-url" | "vscode-servers-http" | "connector-ui" | "none";
  /**
   * Top-level object key holding the server map in the harness's JSON config.
   * Passed straight to `connectJson`/`disconnectJson`.
   *
   * NOT derivable from `remoteEntryShape`: claude-desktop's remote door is the
   * Settings → Connectors UI (`connector-ui`) while its LOCAL entries still
   * live under `mcpServers`. VS Code is the odd one out — `servers`, not
   * `mcpServers`. Null for non-JSON harnesses.
   */
  configKey: "mcpServers" | "servers" | null;
  /**
   * Name of the harness's CLI binary, when it has one worth probing for
   * "installed" detection (`claude`, `codex`). Absent for GUI-only harnesses.
   */
  cliCommand?: string;
  /** Personal Agent Skills directory; null for clients without a local shell. */
  skillsDir(env: HarnessEnv): string | null;
}

/**
 * `%APPDATA%` is normally set on Windows, but a service/daemon context can be
 * missing it. Falling back to the conventional Roaming path beats returning
 * null: a wrong-but-conventional path fails loudly at write time, whereas null
 * makes the harness look unsupported.
 */
function appDataDir(env: HarnessEnv): string {
  return env.appData ?? win32.join(env.home, "AppData", "Roaming");
}

/**
 * The macOS / Windows / Linux triple most GUI harnesses follow:
 * `~/Library/Application Support/<app>`, `%APPDATA%/<app>`, `~/.config/<app>`.
 *
 * `win32.join` / `posix.join` rather than the platform-agnostic `join` — the
 * latter uses the SEPARATOR OF THE HOST, so resolving a win32 path on a Mac
 * (which the daemon never does, but the tests always do) would emit `/`.
 */
function appSupportPath(env: HarnessEnv, appDir: string, ...rest: string[]): string {
  if (env.platform === "darwin") {
    return posix.join(env.home, "Library", "Application Support", appDir, ...rest);
  }
  if (env.platform === "win32") {
    return win32.join(appDataDir(env), appDir, ...rest);
  }
  return posix.join(env.home, ".config", appDir, ...rest);
}

// Personal skill locations verified 2026-09-19 against each vendor's skills docs:
// code.claude.com/docs/en/skills; cursor.com/docs/skills;
// code.visualstudio.com/docs/agent-customization/agent-skills;
// developers.openai.com/codex/skills; docs.windsurf.com/windsurf/cascade/skills.
// Explicit CODEX_HOME retains the installation path used by Codex's bundled skill-installer.
export const HARNESSES: HarnessDescriptor[] = [
  {
    id: "claude-desktop",
    skillsDir: () => null,
    label: "Claude Desktop",
    configFormat: "json",
    supportsRemote: true,
    supportsLocal: true,
    restartHint: "Quit and reopen Claude Desktop.",
    configPath: (env) => appSupportPath(env, "Claude", "claude_desktop_config.json"),
    // Remote is the Settings → Connectors flow (a URL the user pastes), not a
    // file we can write — hence `connector-ui` even though `configKey` is set.
    remoteEntryShape: "connector-ui",
    configKey: "mcpServers",
  },
  {
    id: "claude-code",
    skillsDir: (env) => envPath(env, env.claudeConfigDir ?? joinHome(env, ".claude"), "skills"),
    label: "Claude Code",
    // No file: the supported path is `claude mcp add [--transport http]`.
    // Writing ~/.claude.json behind the CLI's back is explicitly rejected —
    // it is the CLI's private state, not a documented config surface.
    configFormat: "none",
    supportsRemote: true,
    supportsLocal: true,
    restartHint: "Takes effect in your next Claude Code session.",
    configPath: () => null,
    remoteEntryShape: "none",
    configKey: null,
    cliCommand: "claude",
  },
  {
    id: "cursor",
    skillsDir: (env) => joinHome(env, ".cursor", "skills"),
    label: "Cursor",
    configFormat: "json",
    supportsRemote: true,
    supportsLocal: true,
    restartHint: "Reload the Cursor window.",
    configPath: (env) => joinHome(env, ".cursor", "mcp.json"),
    remoteEntryShape: "mcpServers-url",
    configKey: "mcpServers",
  },
  {
    id: "vscode",
    skillsDir: (env) => joinHome(env, ".copilot", "skills"),
    label: "VS Code",
    configFormat: "json",
    supportsRemote: true,
    supportsLocal: true,
    restartHint: "Reload the VS Code window.",
    configPath: (env) => appSupportPath(env, "Code", "User", "mcp.json"),
    // VS Code diverges twice from the de-facto standard: the top-level key is
    // `servers`, and remote entries are `{"type":"http","url":…}`.
    remoteEntryShape: "vscode-servers-http",
    configKey: "servers",
  },
  {
    id: "codex",
    skillsDir: (env) => env.codexHome === undefined
      ? joinHome(env, ".agents", "skills") : envPath(env, env.codexHome, "skills"),
    label: "Codex CLI",
    configFormat: "toml",
    supportsRemote: true,
    supportsLocal: true,
    restartHint: "Takes effect on your next codex run.",
    configPath: (env) => joinHome(env, ".codex", "config.toml"),
    remoteEntryShape: "mcpServers-url",
    configKey: null,
    cliCommand: "codex",
  },
  {
    id: "windsurf",
    skillsDir: (env) => joinHome(env, ".codeium", "windsurf", "skills"),
    label: "Windsurf",
    configFormat: "json",
    supportsRemote: true,
    supportsLocal: true,
    restartHint: "Reload the Windsurf window.",
    configPath: (env) => joinHome(env, ".codeium", "windsurf", "mcp_config.json"),
    remoteEntryShape: "mcpServers-url",
    configKey: "mcpServers",
  },
];

/** Dotfile-under-home harnesses use the same layout on every platform. */
function joinHome(env: HarnessEnv, ...rest: string[]): string {
  return env.platform === "win32"
    ? win32.join(env.home, ...rest)
    : posix.join(env.home, ...rest);
}

function envPath(env: HarnessEnv, ...parts: string[]): string {
  return env.platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

export function claudeSettingsPath(env: HarnessEnv): string {
  return envPath(env, env.claudeConfigDir ?? joinHome(env, ".claude"), "settings.json");
}

export interface SkillHarness {
  id: string;
  label: string;
  installed: boolean;
  skillsDir: string | null;
}

/** Installation probes only. This deliberately never reads an MCP configuration. */
export async function detectSkillHarnesses(env: HarnessEnv, deps: {
  pathExists(path: string): Promise<boolean>;
  commandExists(command: string): Promise<boolean>;
}): Promise<SkillHarness[]> {
  return Promise.all(HARNESSES.map(async (descriptor) => {
    const skillsDir = descriptor.skillsDir(env);
    const config = descriptor.configPath(env);
    const paths = env.platform === "win32" ? win32 : posix;
    const directory = descriptor.id === "codex" && env.codexHome !== undefined
      ? env.codexHome
      : descriptor.id === "claude-code" ? env.claudeConfigDir ?? joinHome(env, ".claude")
        : config === null ? null : paths.dirname(config);
    const installed = (directory !== null && await deps.pathExists(directory)) ||
      (descriptor.cliCommand !== undefined && await deps.commandExists(descriptor.cliCommand));
    return { id: descriptor.id, label: descriptor.label, installed, skillsDir };
  }));
}

export function harnessById(id: string): HarnessDescriptor | undefined {
  return HARNESSES.find((h) => h.id === id);
}
