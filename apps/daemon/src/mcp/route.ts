// ---------------------------------------------------------------------------
// The MCP transport half shared by the daemon's agent doors (AGENT-001/004).
//
// The hosted door (`/mcp`, cloud/agent-mcp.ts) serves its surface through
// `serveMcpOverHttp` below. The local daemon's own `/v1/mcp` door that this
// file once mounted was deleted with the stdio shim (#1407, hosted-only);
// http.ts now answers that path with 501 `feature_unavailable`.
//
// WHY STATELESS: `sessionIdGenerator: undefined` plus a fresh transport +
// server per request means the daemon holds NO per-session MCP state. Two
// concurrent agents are independent by construction, and a restart cannot
// strand a session id. The SDK's StreamableHTTPClientTransport interoperates
// with this mode unchanged.
//
// ERROR SHAPES: once the request is delegated, failures ride MCP's own
// JSON-RPC wire format — that is what the client SDK parses, and rewrapping it
// in the daemon's {code, action, message, retryable} envelope would make the
// endpoint unusable by a standard MCP client. The shared envelope still covers
// every rejection the DAEMON makes before delegating and every tool-level
// failure (@draftmesh/mcp's toErrorEnvelope).
// ---------------------------------------------------------------------------

import type * as http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createDraftmeshMcpServer } from "@draftmesh/mcp";
import type { McpServerOptions, McpSurface } from "@draftmesh/mcp";
import { DEFAULT_MAX_OPAQUE_DOC_BYTES } from "@draftmesh/contracts";
import { increment } from "@draftmesh/platform/obs/metrics";
import {
  currentPhaseCollector,
  phaseClock,
  timePhase,
  type PhaseCollector,
} from "@draftmesh/platform/obs/request-phases";
import { DAEMON_VERSION } from "../host/version.js";
import { noteMcpMessage } from "./call-attribution.js";

/**
 * The local daemon's former agent door. Kept as a constant only so http.ts can
 * answer it with an honest 501 `feature_unavailable` (#1407).
 */
export const MCP_PATH = "/v1/mcp";

/**
 * Server identity reported at `initialize`. The version IS the daemon's
 * `info.version` (host.ts derives it from the package), so an agent's
 * `serverInfo.version`, `GET /v1/info` and `get_health` all name the same
 * install — the `0.0.0` this once carried is what issue #286 quoted.
 */
export const MCP_SERVER_INFO = { name: "draftmesh", version: DAEMON_VERSION } as const;

/**
 * Serve one streamable-HTTP MCP request over an arbitrary `McpSurface`.
 *
 * The TRANSPORT half of the door, shared by every mount (AGENT-004): the cloud
 * host's `/mcp` and the device reach's `/sync/mcp`. Everything that differs
 * between them — which surface, which identity, which auth ran first — is a
 * parameter; the statelessness, the per-request teardown, and the session
 * counter are not, because a second copy of them is how the doors would
 * quietly stop behaving identically.
 *
 * `sessionMetric` tags the session-opened counter with the door (and, on the
 * hosted door, the auth posture) — the story's `mcp.cloud.session.opened`
 * observability NFR. No token material, no content, no paths.
 */
export async function serveMcpOverHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  surface: McpSurface,
  opts: McpServerOptions,
  sessionMetric: { name: string; tags?: Record<string, string> } = { name: "mcp.session.opened" },
  /**
   * Issue #707 D6: a body the caller already READ (and parsed, when it was
   * JSON — else the raw text, which the transport rejects as a JSON-RPC
   * parse error exactly as it would have). `undefined` means the transport
   * reads `req` itself, as before; a caller that drained `req` MUST pass it.
   */
  parsedBody?: unknown,
  /**
   * Issue #1609: called once per tools/call this request carried whose
   * response is a result that is not `isError` (the hosted door's egress
   * count), and once per successful `resources/read` of a workspace map, as
   * `read_workspace_map` with that `workspaceId`. Absent, nothing below observes a message (capture off). A throw
   * from it is swallowed and counted; it never changes what is sent.
   * `bytes` is the UTF-8 size of the result's payload strings (see
   * `resultPayloadBytes`), measured without serializing anything again.
   */
  onToolSuccess?: (tool: string, args: unknown, bytes: number) => void
): Promise<void> {
  // Issue #1213: the request's phase collector, captured here so the phases
  // below land on the request that started them. Undefined while tracing is
  // off (no collector is open), and then nothing below times anything.
  const phases = currentPhaseCollector();
  const buildStart = phases !== undefined ? phaseClock() : 0;
  const server = createDraftmeshMcpServer(surface, MCP_SERVER_INFO, opts);

  // Observability NFR. The tool-level counters (mcp.tool.called /
  // mcp.tool.denied) are emitted inside @draftmesh/mcp, at the tool seam;
  // session lifecycle is a TRANSPORT concern and therefore lives here. No
  // paths, no content, no token — a bare counter.
  server.server.oninitialized = () => {
    increment(sessionMetric.name, sessionMetric.tags);
  };

  const transport = new StreamableHTTPServerTransport({
    // Stateless: no session id is minted, none is validated. DNS-rebinding
    // options are deliberately left off — host.ts owns the Host/Origin gate
    // and a second, weaker copy here would only drift.
    sessionIdGenerator: undefined,
  });

  // Nothing outlives the response: without this every request would leak a
  // server + transport pair, since stateless mode creates a new one each time.
  res.on("close", () => {
    void server.close().catch(() => {});
  });

  await server.connect(transport);
  // Issue #1213: the per-request server (its tool registry) and transport.
  if (phases !== undefined) phases.add({ name: "mcp.server_build", startTimeMs: buildStart, durationMs: phaseClock() - buildStart });
  // Issue #1003: name the call this request carried for its span and the
  // per-call histogram. Wrapped after `connect`, the same way the SDK's own
  // Protocol wraps the handler, so every message still reaches the server.
  const dispatch = transport.onmessage;
  // Issue #1609: the tools/call requests awaiting their response, by JSON-RPC
  // id. Per HTTP request (the transport is stateless), so a batch at most.
  const pendingCalls = onToolSuccess !== undefined ? new Map<unknown, { tool: string; args: unknown }>() : null;
  // Issue #1213: when each JSON-RPC request with an id was dispatched, so its
  // response can close an `mcp.dispatch` phase (the handler's whole run).
  const dispatchedAt = phases !== undefined ? new Map<unknown, number>() : null;
  transport.onmessage = (message, extra) => {
    noteMcpMessage(req, message);
    if (pendingCalls !== null) notePendingToolCall(pendingCalls, message);
    if (dispatchedAt !== null) noteDispatch(dispatchedAt, message);
    dispatch?.(message, extra);
  };
  const observeSuccess = pendingCalls !== null && onToolSuccess !== undefined;
  if (observeSuccess || phases !== undefined) {
    // Wrapped after `connect`: the Protocol looks `send` up on the transport
    // at every call, so every response passes here, unchanged.
    const send = transport.send.bind(transport);
    transport.send = (message, options) => {
      if (pendingCalls !== null && onToolSuccess !== undefined) observeToolResponse(pendingCalls, message, onToolSuccess);
      if (phases === undefined || dispatchedAt === null) return send(message, options);
      noteResponded(phases, dispatchedAt, message);
      // `mcp.respond`: the synchronous part of the send, which is where the
      // (web-standard) transport serialises the message and enqueues it on the
      // response stream. The socket write drains that stream afterwards, and
      // is inside `mcp.transport`.
      const start = phaseClock();
      try {
        return send(message, options);
      } finally {
        phases.add({ name: "mcp.respond", startTimeMs: start, durationMs: phaseClock() - start });
      }
    };
  }
  // Body is read by the transport unless the caller already read it (D6) —
  // a caller that drained `req` passes what it read. `mcp.transport` is the
  // whole exchange: body read and parse, the dispatch, and streaming the
  // response out, so transport − dispatch is the transport's own cost.
  if (phases === undefined) await transport.handleRequest(req, res, parsedBody);
  else await timePhase("mcp.transport", () => transport.handleRequest(req, res, parsedBody));
}

/** Issue #1213: start an `mcp.dispatch` clock for a JSON-RPC request. Never throws. */
function noteDispatch(dispatchedAt: Map<unknown, number>, message: unknown): void {
  if (typeof message !== "object" || message === null) return;
  const m = message as { method?: unknown; id?: unknown };
  if (typeof m.method !== "string" || (typeof m.id !== "string" && typeof m.id !== "number")) return;
  dispatchedAt.set(m.id, phaseClock());
}

/** Issue #1213: a response closes its request's `mcp.dispatch` phase. Never throws. */
function noteResponded(phases: PhaseCollector, dispatchedAt: Map<unknown, number>, message: unknown): void {
  if (dispatchedAt.size === 0 || typeof message !== "object" || message === null) return;
  const m = message as { method?: unknown; id?: unknown };
  if (m.method !== undefined) return;
  const start = dispatchedAt.get(m.id);
  if (start === undefined) return;
  dispatchedAt.delete(m.id);
  phases.add({ name: "mcp.dispatch", startTimeMs: start, durationMs: phaseClock() - start });
}

function toolHookFailed(): void {
  try {
    increment("security.capture_failed", { op: "egress" });
  } catch {
    // increment is total.
  }
}

const MAP_RESOURCE_PREFIX = "draftmesh://workspaces/";

/**
 * The workspace a `resources/read` URI names, when it is one of the two map
 * resources @draftmesh/mcp registers (`draftmesh://workspaces/{workspaceId}/map`
 * and `…/map/{+path}`), decoded as the server decodes the variable; else null.
 * A URI neither template matches is refused by the server, and a refusal is
 * never counted, so this need not be stricter than the shape.
 */
function mapResourceWorkspace(rawUri: unknown): string | null {
  if (typeof rawUri !== "string") return null;
  // The MCP SDK serves the read from `new URL(uri).toString()`: the scheme is
  // lower-cased, dot segments (and %2e) are resolved and leading whitespace is
  // trimmed. Classify that SAME string, or `…/X/map/../../Y/map` is served as
  // Y's map and counted under X.
  let uri: string;
  try {
    uri = new URL(rawUri).toString();
  } catch {
    return null;
  }
  if (!uri.startsWith(MAP_RESOURCE_PREFIX)) return null;
  const rest = uri.slice(MAP_RESOURCE_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const after = rest.slice(slash);
  if (after !== "/map" && !after.startsWith("/map/")) return null;
  try {
    const workspaceId = decodeURIComponent(rest.slice(0, slash));
    return workspaceId === "" ? null : workspaceId;
  } catch {
    return null;
  }
}

/**
 * Remember a tools/call request until its response. Never throws. A
 * `resources/read` of a workspace map is remembered as the tool it mirrors,
 * `read_workspace_map` on that workspace: the same bytes, the same kind.
 */
function notePendingToolCall(pending: Map<unknown, { tool: string; args: unknown }>, message: unknown): void {
  try {
    if (typeof message !== "object" || message === null) return;
    const m = message as { method?: unknown; id?: unknown; params?: unknown };
    if (typeof m.id !== "string" && typeof m.id !== "number") return;
    if (m.method === "resources/read") {
      const uri = typeof m.params === "object" && m.params !== null ? (m.params as { uri?: unknown }).uri : undefined;
      const workspaceId = mapResourceWorkspace(uri);
      if (workspaceId !== null) pending.set(m.id, { tool: "read_workspace_map", args: { workspaceId } });
      return;
    }
    if (m.method !== "tools/call") return;
    const params = typeof m.params === "object" && m.params !== null ? (m.params as { name?: unknown; arguments?: unknown }) : {};
    if (typeof params.name !== "string") return;
    pending.set(m.id, { tool: params.name, args: params.arguments });
  } catch {
    toolHookFailed();
  }
}

/**
 * A response to a remembered tools/call: a `result` that is not `isError` is
 * a success and reaches the hook once. A JSON-RPC error or an `isError` result
 * counts nothing. Never throws.
 */
function observeToolResponse(
  pending: Map<unknown, { tool: string; args: unknown }>,
  message: unknown,
  onToolSuccess: (tool: string, args: unknown, bytes: number) => void
): void {
  try {
    if (pending.size === 0 || typeof message !== "object" || message === null) return;
    const m = message as { id?: unknown; result?: unknown; method?: unknown };
    if (m.method !== undefined || (typeof m.id !== "string" && typeof m.id !== "number")) return;
    const call = pending.get(m.id);
    if (call === undefined) return;
    pending.delete(m.id);
    const result = m.result;
    if (typeof result !== "object" || result === null) return;
    if ((result as { isError?: unknown }).isError === true) return;
    onToolSuccess(call.tool, call.args, resultPayloadBytes(result));
  } catch {
    toolHookFailed();
  }
}

/** UTF-8 size of a string, or 0 for anything else. */
function stringBytes(value: unknown): number {
  return typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0;
}

/**
 * Issue #1609: the bytes a successful result carries out, for the egress
 * counter's bytes_out. The transport serializes the response itself and keeps
 * no length, so this measures what is already a string rather than calling
 * JSON.stringify a second time: every tool result's `content[].text` (each
 * tool's own JSON.stringify output, or a document's markdown), a `blob` or
 * image `data` (base64) and, for a `resources/read`, `contents[].text` /
 * `.blob`. Buffer.byteLength is a scan over the string, with no allocation.
 * The JSON-RPC envelope and the escaping the transport adds are not counted,
 * so this is the payload, a little under the bytes on the wire. 0 for a
 * result with no such strings.
 */
function resultPayloadBytes(result: object): number {
  let total = 0;
  const r = result as { content?: unknown; contents?: unknown };
  for (const list of [r.content, r.contents]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const part = item as { text?: unknown; blob?: unknown; data?: unknown };
      total += stringBytes(part.text) + stringBytes(part.blob) + stringBytes(part.data);
    }
  }
  return total;
}

/**
 * The LARGEST MCP request body any tool accepts, plus headroom: whichever is
 * bigger of a text document JSON-escaped (up to 2× — every byte a `\n` or
 * `"`) and a binary document base64-encoded (4/3× of the opaque cap, which is
 * larger than the text cap by default). test/deploy/caddyfile.test.ts pins the
 * edge's request-body cap above it for the hosted door.
 */
export function mcpBodyLimit(maxDocumentBytes: number): number {
  const text = maxDocumentBytes * 2;
  const binary = Math.ceil((Math.max(maxDocumentBytes, DEFAULT_MAX_OPAQUE_DOC_BYTES) * 4) / 3);
  return Math.max(text, binary) + 64 * 1024;
}
