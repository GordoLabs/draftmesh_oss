// ---------------------------------------------------------------------------
// Which MCP call a request carried (issue #1003).
//
// `http.server.duration` and the `/mcp` span name a route and a status and
// nothing else, so a two-second tail on the hosted door could not be pinned on
// a tool, and a 202 could not be told from a `tools/call`. The transport sees
// every JSON-RPC message as it dispatches it; `serveMcpOverHttp` reports each
// one here, keyed by the request object, and whoever records the request's
// span reads the result back once the response has ended.
//
// Bounded by construction, because these become metric labels: a method
// outside the MCP spec's own set reads `other`, a tool outside the registry's
// closed list reads `unknown`. Never an argument, a workspace or a principal.
// ---------------------------------------------------------------------------

import type * as http from "node:http";
import { TOOL_DESCRIPTORS } from "@draftmesh/mcp/registry";

/** What one HTTP request asked of the MCP server. */
export interface McpCallAttribution {
  /** A JSON-RPC method from `MCP_METHODS`, `other`, or `batch` for more than one message. */
  method: string;
  /** Present only for a single `tools/call`: a registered tool name, or `unknown`. */
  tool?: string;
}

/** The MCP spec's methods (2025-06-18), client → server and notifications. */
const MCP_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "resources/subscribe",
  "resources/unsubscribe",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setLevel",
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/progress",
  "notifications/roots/list_changed",
]);

const TOOL_NAMES: ReadonlySet<string> = new Set(TOOL_DESCRIPTORS.map((d) => d.name));

const byRequest = new WeakMap<http.IncomingMessage, McpCallAttribution>();

function attributionOf(message: unknown): McpCallAttribution | null {
  if (typeof message !== "object" || message === null) return null;
  const m = message as { method?: unknown; params?: unknown };
  // A response (a client answering a server request) carries no method.
  if (typeof m.method !== "string") return null;
  const method = MCP_METHODS.has(m.method) ? m.method : "other";
  if (method !== "tools/call") return { method };
  const name =
    typeof m.params === "object" && m.params !== null
      ? (m.params as { name?: unknown }).name
      : undefined;
  return { method, tool: typeof name === "string" && TOOL_NAMES.has(name) ? name : "unknown" };
}

/**
 * Record one JSON-RPC message the transport dispatched for `req`. Any second
 * message turns the request into `batch`: its duration then belongs to no
 * single call, and N copies of one call must not stretch that call's tail.
 * Never throws.
 */
export function noteMcpMessage(req: http.IncomingMessage, message: unknown): void {
  const next = attributionOf(message);
  if (next === null) return;
  byRequest.set(req, byRequest.has(req) ? { method: "batch" } : next);
}

/**
 * `{ mcp }` for a request record (`RequestEndRecord`) — spread it in — or
 * nothing when no JSON-RPC request reached the server (a GET stream, a refusal).
 */
export function mcpAttribution(req: http.IncomingMessage): { mcp?: McpCallAttribution } {
  const mcp = byRequest.get(req);
  return mcp === undefined ? {} : { mcp };
}
