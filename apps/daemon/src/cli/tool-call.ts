// ---------------------------------------------------------------------------
// One MCP `tools/call` as one HTTP request (#1011).
//
// The daemon's `/v1/mcp` is stateless (apps/daemon/src/mcp/route.ts): every
// POST gets a fresh server and transport, so nothing an `initialize` sets up
// survives to the `tools/call` that follows it. The SDK client spent three
// requests per verb on that ceremony (initialize, notifications/initialized,
// and the standalone GET stream the second one opens) and ~50 ms evaluating
// its runtime (the client, ajv and the protocol schemas) before the CLI could
// send the one request that does the work. Identity never rode `initialize`
// anyway: it is the scoped session bearer plus the agent header.
//
// So the CLI sends the call alone. The wire is the Streamable HTTP transport's
// own: a JSON-RPC request, `Accept` naming both answers the server may choose,
// and a reply that is either `application/json` or an SSE stream carrying the
// response. No `mcp-protocol-version` header: there was no negotiation, and
// the transport assumes its default when the header is absent rather than
// refusing a version this build would otherwise have to hard-code.
//
// Answers read as the SDK's did, so a failing verb prints what it printed
// before: an HTTP refusal as `Streamable HTTP error: Error POSTing to
// endpoint: <body>`, a JSON-RPC error as `MCP error <code>: <message>`, and
// the SDK's 60-second request timeout as `MCP error -32001: Request timed out`.
// A connection that fails is said plainly instead (the SDK printed `fetch
// failed`, or hung until its timeout on a stream that dropped): a refused
// connect sent nothing, and a mutation lost in flight gets the shim's
// UncertainToolCallError wording, because it may already have landed.
// ---------------------------------------------------------------------------

import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { replaySafeAgentRequest, UncertainToolCallError } from "@draftmesh/mcp/session-errors";
import { cliUserAgentHeader } from "./user-agent.js";

/**
 * What a CLI verb needs from its door: one tool call at a time, and a close.
 * The hosted tool client (hosted-client.ts) is the one implementation; tests
 * pass fakes.
 */
export interface CliToolClient {
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

/** The SDK's DEFAULT_REQUEST_TIMEOUT_MSEC, which every CLI verb ran under. */
export const TOOL_CALL_TIMEOUT_MS = 60_000;

/** JSON-RPC's RequestTimeout code, as the SDK reported a timed-out call. */
const REQUEST_TIMEOUT_CODE = -32001;

const REQUEST_ID = 1;

export interface ToolCallRequest {
  fetch: FetchLike;
  url: URL;
  headers: Record<string, string>;
  name: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
}

/** A JSON-RPC error answer, worded as the SDK's McpError. */
export class ToolCallRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(`MCP error ${code}: ${message}`);
    this.name = "ToolCallRpcError";
  }
}

/** A transport-level failure, worded as the SDK's StreamableHTTPError. */
export class ToolCallHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(`Streamable HTTP error: ${message}`);
    this.name = "ToolCallHttpError";
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The response to our request among the messages a reply carried, or null.
 * Notifications (progress, logging) and anything with another id are skipped.
 */
function pickResponse(messages: unknown): CallToolResult | null {
  for (const message of Array.isArray(messages) ? messages : [messages]) {
    const record = asRecord(message);
    if (record === null || record["id"] !== REQUEST_ID) continue;
    const error = asRecord(record["error"]);
    if (error !== null) {
      const code = typeof error["code"] === "number" ? error["code"] : -32603;
      const text = typeof error["message"] === "string" ? error["message"] : "Unknown error";
      throw new ToolCallRpcError(code, text, error["data"]);
    }
    const result = asRecord(record["result"]);
    if (result === null) continue;
    // CallToolResultSchema defaults `content` to []; keep that one default.
    return { ...result, content: Array.isArray(result["content"]) ? result["content"] : [] } as CallToolResult;
  }
  return null;
}

/**
 * Read SSE events until one carries our response. The server ends the stream
 * once it has answered, so a stream that ends first is a failure, not a wait.
 * The body is read as an async iterable: a fetch Response's web stream is
 * one, and leaving the loop early releases it.
 */
async function readSseResponse(body: AsyncIterable<Uint8Array>): Promise<CallToolResult> {
  const decoder = new TextDecoder();
  let data: string[] = [];
  const dispatch = (): CallToolResult | null => {
    if (data.length === 0) return null;
    const payload = data.join("\n");
    data = [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return null;
    }
    return pickResponse(parsed);
  };
  // One line of the stream; a blank line ends an event. event:, id:, retry:
  // and comments carry nothing this call needs.
  const takeLine = (line: string): CallToolResult | null => {
    if (line === "") return dispatch();
    if (line.startsWith("data:")) data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
    return null;
  };
  // Only newly decoded text is scanned: a response is one long data line, so
  // re-splitting everything received on each chunk is quadratic in its size.
  // The current line's pieces wait in `pending` until a terminator arrives.
  const pending: string[] = [];
  let afterCarriageReturn = false;
  const feed = (text: string): CallToolResult | null => {
    const terminator = /\r|\n/g;
    let start = 0;
    let found: RegExpExecArray | null;
    while ((found = terminator.exec(text)) !== null) {
      const at = found.index;
      // The \n of a \r\n, possibly split across chunks, ends no second line.
      if (found[0] === "\n" && afterCarriageReturn && at === start) {
        afterCarriageReturn = false;
        start = at + 1;
        continue;
      }
      pending.push(text.slice(start, at));
      const line = pending.join("");
      pending.length = 0;
      afterCarriageReturn = found[0] === "\r";
      start = at + 1;
      const result = takeLine(line);
      if (result !== null) return result;
    }
    if (start < text.length) {
      pending.push(text.slice(start));
      afterCarriageReturn = false;
    }
    return null;
  };
  for await (const chunk of body) {
    const result = feed(decoder.decode(chunk, { stream: true }));
    if (result !== null) return result;
  }
  const result = feed(decoder.decode()) ?? (pending.length > 0 ? takeLine(pending.join("")) : null) ?? takeLine("");
  if (result !== null) return result;
  throw new ToolCallHttpError(-1, "The MCP response stream ended without an answer.");
}

/** True when the connect itself was refused, so the request never left. */
function connectRefused(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    if ((current as { code?: unknown }).code === "ECONNREFUSED") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Send one `tools/call` and return its result, or throw as the SDK client would have. */
export async function callToolOverHttp(request: ToolCallRequest): Promise<CallToolResult> {
  const timeoutMs = request.timeoutMs ?? TOOL_CALL_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await request.fetch(request.url, {
      method: "POST",
      headers: {
        ...cliUserAgentHeader(),
        ...request.headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: REQUEST_ID,
        method: "tools/call",
        params: { name: request.name, arguments: request.args },
      }),
      signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => null);
      throw new ToolCallHttpError(response.status, `Error POSTing to endpoint: ${text}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream") && response.body !== null) {
      // Node's web ReadableStream is async-iterable; the DOM lib's type omits it.
      return await readSseResponse(response.body as unknown as AsyncIterable<Uint8Array>);
    }
    if (contentType.includes("application/json")) {
      const result = pickResponse(await response.json());
      if (result !== null) return result;
      throw new ToolCallHttpError(-1, "The MCP response carried no answer.");
    }
    await response.text().catch(() => null);
    throw new ToolCallHttpError(-1, `Unexpected content type: ${contentType}`);
  } catch (error: unknown) {
    if (error instanceof ToolCallRpcError || error instanceof ToolCallHttpError) throw error;
    if (signal.aborted) {
      throw new ToolCallRpcError(REQUEST_TIMEOUT_CODE, "Request timed out", { timeout: timeoutMs });
    }
    const replaySafe = replaySafeAgentRequest({
      method: "tools/call",
      params: { name: request.name, arguments: request.args },
    });
    if (!replaySafe && !connectRefused(error)) throw new UncertainToolCallError(request.name);
    const detail = error instanceof Error ? error.message : String(error);
    throw new ToolCallHttpError(-1, `The request to DraftMesh failed: ${detail}`);
  }
}
