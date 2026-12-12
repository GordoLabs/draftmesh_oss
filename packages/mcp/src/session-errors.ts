import type { Request } from "@modelcontextprotocol/sdk/types.js";
import { MCP_DIAGNOSTIC_TOOL_NAMES, MCP_READ_TOOL_NAMES } from "./registry.js";

/** The connection died after a mutation was sent, so replay could duplicate it. */
export class UncertainToolCallError extends Error {
  constructor(readonly toolName: string) {
    super(
      `The connection was lost while ${toolName} was in flight. It may already have ` +
        "completed, so DraftMesh did not replay it. Check the current state before deciding " +
        "whether to try again."
    );
    this.name = "UncertainToolCallError";
  }
}

const REPLAY_SAFE_TOOL_NAMES = new Set<string>([
  ...MCP_READ_TOOL_NAMES,
  ...MCP_DIAGNOSTIC_TOOL_NAMES,
]);

/** Reads may be retried after reconnect; mutations with unknown outcomes never are. */
export function replaySafeAgentRequest(request: Request): boolean {
  if (request.method !== "tools/call") return true;
  const params = request.params;
  if (params === undefined || typeof params !== "object" || params === null) return false;
  const name = (params as Record<string, unknown>)["name"];
  return typeof name === "string" && REPLAY_SAFE_TOOL_NAMES.has(name);
}
