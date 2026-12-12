import { dirname } from "node:path";
import { MANAGED_BLOCK_END, MANAGED_BLOCK_START, MANAGED_ENTRY_NAME } from "./harnesses.js";
import type { HarnessDescriptor, HarnessEnv } from "./harnesses.js";

// ---------------------------------------------------------------------------
// AGENT-010 harness detection.
//
// Every filesystem and process probe is injected. Detection runs over the
// user's real home directory in production, so a unit test that reached the
// real fs would report whatever the developer happens to have installed —
// and `commandExists` would exec. Neither is acceptable in a unit test.
//
// `connected` is a best-effort READ, never an assertion: "unknown" is a first-
// class answer (unreadable file, CLI-managed harness, entry we did not write).
// The story warns explicitly against misreading an ambiguous state as
// "connected", so every uncertain branch lands on "unknown", not "none".
// ---------------------------------------------------------------------------

export type ConnectedState = "none" | "local" | "remote" | "unknown";
export type ConnectedUnknownReason =
  | "cli-managed"
  | "config-parse-failed"
  | "entry-not-managed"
  | "entry-shape-unrecognized";

export interface DetectResult {
  installed: boolean;
  configPath: string | null;
  connected: ConnectedState;
  /** Present only when `connected` is unknown, so diagnostics can explain why. */
  connectedReason?: ConnectedUnknownReason;
}

interface ConnectedResult {
  connected: ConnectedState;
  connectedReason?: ConnectedUnknownReason;
}

export interface DetectDeps {
  /** File contents, or null when the file is absent or unreadable. */
  readFile(path: string): Promise<string | null>;
  /** True when the path exists (file or directory). */
  pathExists(path: string): Promise<boolean>;
  /** True when the named binary resolves on PATH. Never exec'd in tests. */
  commandExists(name: string): Promise<boolean>;
}

export async function detectHarness(
  descriptor: HarnessDescriptor,
  env: HarnessEnv,
  deps: DetectDeps
): Promise<DetectResult> {
  const configPath = descriptor.configPath(env);

  let installed = false;
  if (configPath !== null) {
    // The config dir alone counts: a harness installed but never launched has
    // the directory and no file, and the story wants create-with-entry there.
    installed =
      (await deps.pathExists(configPath)) || (await deps.pathExists(dirname(configPath)));
  }
  if (!installed && descriptor.cliCommand !== undefined) {
    installed = await deps.commandExists(descriptor.cliCommand);
  }

  return { installed, configPath, ...await readConnected(descriptor, configPath, deps) };
}

async function readConnected(
  descriptor: HarnessDescriptor,
  configPath: string | null,
  deps: DetectDeps
): Promise<ConnectedResult> {
  // CLI-only harnesses keep their server list in private state we refuse to
  // read; `claude mcp list` would answer, but that means exec'ing.
  if (configPath === null || descriptor.configFormat === "none") {
    return { connected: "unknown", connectedReason: "cli-managed" };
  }

  const raw = await deps.readFile(configPath);
  if (raw === null) return { connected: "none" };

  if (descriptor.configFormat === "toml") return connectedFromToml(raw);

  if (descriptor.configKey === null) {
    return { connected: "unknown", connectedReason: "entry-shape-unrecognized" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Unparsable: the entry may well be in there — claiming "none" would
    // invite the UI to offer a Connect that is guaranteed to refuse.
    return { connected: "unknown", connectedReason: "config-parse-failed" };
  }
  const container = plainObject(plainObject(parsed)?.[descriptor.configKey]);
  const entry = plainObject(container?.[MANAGED_ENTRY_NAME]);
  if (container === null || container[MANAGED_ENTRY_NAME] === undefined) {
    return { connected: "none" };
  }
  return classifyEntry(entry);
}

/** Remote entries carry a URL; local entries spawn a command. */
function classifyEntry(entry: Record<string, unknown> | null): ConnectedResult {
  if (entry === null) {
    return { connected: "unknown", connectedReason: "entry-shape-unrecognized" };
  }
  if (typeof entry["url"] === "string") return { connected: "remote" };
  if (typeof entry["command"] === "string") return { connected: "local" };
  return { connected: "unknown", connectedReason: "entry-shape-unrecognized" };
}

function connectedFromToml(raw: string): ConnectedResult {
  const start = raw.indexOf(MANAGED_BLOCK_START);
  const end = raw.indexOf(MANAGED_BLOCK_END);
  if (start === -1 || end === -1 || end < start) {
    // No managed block. A hand-written table may still connect the harness,
    // so this is "unknown" rather than "none" whenever one is present.
    return /^[ \t]*\[mcp_servers\.(?:draftmesh|"draftmesh")\][ \t]*$/m.test(raw)
      ? { connected: "unknown", connectedReason: "entry-not-managed" }
      : { connected: "none" };
  }
  const block = raw.slice(start, end);
  if (/^[ \t]*url[ \t]*=/m.test(block)) return { connected: "remote" };
  if (/^[ \t]*command[ \t]*=/m.test(block)) return { connected: "local" };
  return { connected: "unknown", connectedReason: "entry-shape-unrecognized" };
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
