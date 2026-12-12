// Connect catalog: every assistant uses the hosted MCP connector (ADR-040,
// #1407: the local CLI-and-skill mode went with the local daemon). Only cloud
// config entries may be written here.
// Detection and snippets come from the host; off-device hosts never inspect
// the user's filesystem or claim a local installation state.

import type {
  AssistantConnectInfo,
  AssistantConnectMode,
  AssistantHarness,
  AssistantHarnessMode,
} from "@draftmesh/contracts";
import { HARNESSES, MANAGED_ENTRY_NAME } from "./harnesses.js";
import type { HarnessDescriptor, HarnessEnv } from "./harnesses.js";
import { detectHarness } from "./detect.js";
import type { DetectDeps } from "./detect.js";

export interface ConnectServiceDeps {
  env: HarnessEnv;
  detect: DetectDeps;
  /** Origin of the configured cloud, absent when there is none. */
  cloudOrigin?: string;
  /** Whether a cloud session exists right now — cloud mode needs one. */
  signedIn: () => Promise<boolean>;
  /**
   * Whether this service runs ON the user's machine. One flag, because the
   * two things it gates are the same fact asked two ways:
   *
   *   * `config_write` needs the user's config file, so off-device rows are
   *     copy-only — `method` is never `config_write` and no `configPath` is
   *     quoted;
   *   * detection reads that same filesystem, so an off-device host reports
   *     nothing about what is installed rather than guessing "not detected".
   *
   * The local daemon leaves this alone (defaults true). The CLOUD HOST sets it
   * false: it can still hand out real, per-harness instructions for the hosted
   * MCP door — which is the whole point of offering the panel there — while
   * claiming nothing about a machine it cannot see.
   */
  onDevice?: boolean;
}

/** The hosted MCP door lives at `/mcp` on the cloud origin (ADR-016 §3). */
export function cloudMcpUrl(cloudOrigin: string): string {
  return `${cloudOrigin.replace(/\/+$/, "")}/mcp`;
}

/**
 * The remote entry a harness expects. VS Code names the transport explicitly
 * and keys its servers differently; Cursor takes a bare url. Getting this
 * wrong produces a config that looks right and never connects, which is why
 * the shape is a registry field rather than a guess.
 */
function remoteEntry(descriptor: HarnessDescriptor, url: string): Record<string, unknown> | null {
  switch (descriptor.remoteEntryShape) {
    case "mcpServers-url":
      return { url };
    case "vscode-servers-http":
      return { type: "http", url };
    default:
      return null;
  }
}

function jsonSnippet(key: string, entry: Record<string, unknown>): string {
  return JSON.stringify({ [key]: { [MANAGED_ENTRY_NAME]: entry } }, null, 2);
}

function remoteCliSnippet(descriptor: HarnessDescriptor, url: string): string | null {
  if (descriptor.cliCommand === undefined) return null;
  if (descriptor.id === "codex") {
    return `${descriptor.cliCommand} mcp add ${MANAGED_ENTRY_NAME} --url ${url}`;
  }
  return `${descriptor.cliCommand} mcp add --transport http ${MANAGED_ENTRY_NAME} ${url}`;
}

/** The TOML body for Codex's managed block (never a whole-file rewrite). */
export function codexBlockBody(entry: Record<string, unknown>): string {
  const lines = [`[mcp_servers.${MANAGED_ENTRY_NAME}]`];
  if (typeof entry["url"] === "string") {
    lines.push(`url = ${JSON.stringify(entry["url"])}`);
  } else {
    lines.push(`command = ${JSON.stringify(entry["command"])}`);
    lines.push(`args = ${JSON.stringify(entry["args"])}`);
    const env = entry["env"];
    if (env !== undefined && typeof env === "object" && env !== null) {
      const pairs = Object.entries(env as Record<string, string>)
        .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
        .join(", ");
      lines.push(`env = { ${pairs} }`);
    }
  }
  return lines.join("\n");
}

/**
 * Stands in for the real URL when no cloud is configured. Cloud mode still
 * RENDERS in that state (with its `unavailable` reason), so the row needs
 * something to show — and a visibly-a-placeholder string is the honest
 * choice: it teaches the shape without looking like a working config, and
 * `applyConnect` refuses outright rather than ever writing it.
 */
const PLACEHOLDER_MCP_URL = "<your-draftmesh-url>/mcp";

function buildMode(
  descriptor: HarnessDescriptor,
  mode: AssistantConnectMode,
  ctx: { url: string | null; signedIn: boolean; configPath: string | null; onDevice: boolean }
): AssistantHarnessMode | null {
  if (!descriptor.supportsRemote) return null;

  // Cloud mode is gated by facts about the device, not by the harness: no
  // cloud configured, or configured but signed out. Both still RENDER (with a
  // reason) — hiding cloud from a signed-out user is how you get someone who
  // never learns the connection exists.
  let unavailable: AssistantHarnessMode["unavailable"] | undefined;
  if (ctx.url === null) unavailable = "no_cloud";
  else if (!ctx.signedIn) unavailable = "not_signed_in";

  const entry = remoteEntry(descriptor, ctx.url ?? PLACEHOLDER_MCP_URL);
  const cliSnippet = remoteCliSnippet(descriptor, ctx.url ?? PLACEHOLDER_MCP_URL);
  const configSnippet =
    entry === null
      ? null
      : descriptor.configFormat === "toml"
        ? codexBlockBody(entry)
        : descriptor.configFormat === "json" && descriptor.configKey !== null
          ? jsonSnippet(descriptor.configKey, entry)
          : null;

  // Branch ORDER is load-bearing: a harness we can write for must advertise
  // the snippet we would actually write. Codex, for instance, has both a CLI
  // and a config file — showing `codex mcp add …` while the Connect button
  // appends TOML would be exactly the drift this service exists to prevent.
  // So: connector-UI first (the harness owns that flow), then anything we can
  // write, then CLI-only, then paste-it-yourself.
  let method: AssistantHarnessMode["method"];
  let snippet: string;
  if (descriptor.remoteEntryShape === "connector-ui") {
    // The harness owns this flow (add-a-connector by URL); writing its config
    // file for a connector it manages itself would be fighting the product.
    method = "connector_ui";
    snippet = ctx.url ?? PLACEHOLDER_MCP_URL;
  } else if (ctx.onDevice && configSnippet !== null) {
    method = "config_write";
    snippet = configSnippet;
  } else if (cliSnippet !== null) {
    // Off device the drift argument INVERTS: there is no writer to disagree
    // with, so the harness's own one-liner is the better instruction whenever
    // it has one, and pasting a config file by hand is the fallback.
    method = "cli";
    snippet = cliSnippet;
  } else if (configSnippet !== null) {
    method = "manual";
    snippet = configSnippet;
  } else {
    method = "manual";
    snippet = entry === null ? "" : JSON.stringify(entry, null, 2);
  }

  // A mode with nothing to show would render a copy button that yields
  // nothing; the store drops such rows, so never emit one.
  if (snippet === "") return null;

  const built: AssistantHarnessMode = { mode, method, snippet };
  // "Writes <path>" is a promise about a click. A blocked row has no Connect
  // button — and under `no_cloud` its snippet is the placeholder URL — so
  // quoting a path there promises a write that cannot happen, of content we
  // already refuse to let the user copy.
  if (method === "config_write" && ctx.configPath !== null && unavailable === undefined) {
    built.configPath = ctx.configPath;
  }
  if (unavailable !== undefined) built.unavailable = unavailable;
  return built;
}

export async function buildConnectInfo(deps: ConnectServiceDeps): Promise<AssistantConnectInfo> {
  const url = deps.cloudOrigin !== undefined ? cloudMcpUrl(deps.cloudOrigin) : null;
  const signedIn = url === null ? false : await deps.signedIn().catch(() => false);
  const onDevice = deps.onDevice ?? true;
  // Off device there is nothing of the user's to probe. Skipping detection
  // entirely (rather than running it against an empty environment) is what
  // keeps the answer honest: a fabricated miss would render as "Not detected"
  // next to a harness the user has had installed for a year.
  const undetected = { installed: false, configPath: null, connected: "none" as const };

  const harnesses: AssistantHarness[] = [];
  for (const descriptor of HARNESSES) {
    const detected = onDevice ? await detectHarness(descriptor, deps.env, deps.detect) : undetected;
    // Cloud only (#1407): there is no local mode to offer any more.
    const modes = (["cloud"] as const)
      .map((mode) =>
        buildMode(descriptor, mode, {
          url,
          signedIn,
          configPath: detected.configPath,
          onDevice,
        })
      )
      .filter((m): m is AssistantHarnessMode => m !== null);
    if (modes.length === 0) continue;

    harnesses.push({
      id: descriptor.id,
      label: descriptor.label,
      installed: detected.installed,
      connected:
        detected.connected === "none"
          ? null
          : detected.connected === "remote"
            ? "cloud"
            : detected.connected,
      restartHint: descriptor.restartHint,
      modes,
    });
  }

  const info: AssistantConnectInfo = { signedIn, harnesses, onDevice };
  if (url !== null) info.cloudMcpUrl = url;
  return info;
}
