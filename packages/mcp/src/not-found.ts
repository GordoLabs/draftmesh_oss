import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/**
 * #1181 D4: a bare "Not found" names nothing. Append what the caller asked for
 * — its OWN arguments, so this reveals nothing it did not send, and an unknown
 * workspace still reads exactly like a hidden one. `{code, action, retryable}`
 * are untouched.
 *
 * Its own module so the hosted CLI (apps/daemon/src/cli/hosted-client.ts,
 * #1248) applies the same naming without importing the whole MCP server.
 */
export function nameWhatWasNotFound(result: CallToolResult, args: unknown): CallToolResult {
  if (result.isError !== true || typeof args !== "object" || args === null) return result;
  const first = result.content[0];
  if (first?.type !== "text") return result;
  let envelope: Record<string, unknown>;
  try {
    envelope = JSON.parse(first.text) as Record<string, unknown>;
  } catch {
    return result;
  }
  if (envelope["code"] !== "not_found" || typeof envelope["message"] !== "string") return result;
  const a = args as Record<string, unknown>;
  const str = (key: string): string | undefined =>
    typeof a[key] === "string" && a[key] !== "" ? (a[key] as string) : undefined;
  const parts = [
    str("markerId") !== undefined ? `marker ${str("markerId")}` : undefined,
    str("versionId") !== undefined ? `version ${str("versionId")}` : undefined,
    str("path") !== undefined ? `path ${str("path")}` : undefined,
    str("workspaceId") !== undefined ? `workspace ${str("workspaceId")}` : undefined,
  ].filter((p): p is string => p !== undefined);
  if (parts.length === 0) return result;
  const message = `${envelope["message"]}: ${parts.join(", ")}.`;
  return { ...result, content: [{ type: "text", text: JSON.stringify({ ...envelope, message }) }, ...result.content.slice(1)] };
}
