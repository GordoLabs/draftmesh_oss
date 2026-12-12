import { sanitizeAgentName } from "@draftmesh/mcp/identity";

export const CLI_AGENT_FLAG = "--agent";
export const CLI_AGENT_ENV = "DRAFTMESH_AGENT_NAME";

function flagValue(argv: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === flag) return argv[index + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

/** Stable fallback labels for harnesses that do not pass an explicit identity. */
export function sniffHarnessAgentName(env: NodeJS.ProcessEnv): string | undefined {
  if (env["CLAUDECODE"] !== undefined || env["CLAUDE_CODE"] !== undefined) return "Claude Code";
  if (Object.keys(env).some((key) => key.startsWith("CODEX_"))) return "Codex CLI";
  if (Object.keys(env).some((key) => key.startsWith("CURSOR_"))) return "Cursor";
  if (env["GEMINI_CLI"] !== undefined || env["GEMINI_CLI_HOME"] !== undefined) {
    return "Gemini CLI";
  }
  return undefined;
}

/** `--agent` > DRAFTMESH_AGENT_NAME > harness environment > an honest generic label. */
export function resolveCliAgentName(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): string {
  return (
    sanitizeAgentName(flagValue(argv, CLI_AGENT_FLAG)) ??
    sanitizeAgentName(env[CLI_AGENT_ENV]) ??
    sniffHarnessAgentName(env) ??
    "CLI agent"
  );
}
