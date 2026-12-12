// ---------------------------------------------------------------------------
// Declared agent identity for the MCP door (AGENT-002).
//
// ADR-007 free-tier posture: identity is DECLARED, not authenticated — the
// door stamps `principalKind:"agent"` structurally (a write arriving through
// MCP is an agent write by construction), while the NAME is whatever the
// session honestly declares. The chain, most- to least-explicit:
//
//   1. an explicit declaration (`--agent-name` / DRAFTMESH_AGENT_NAME on the
//      shim, or the x-draftmesh-agent header on a direct HTTP client),
//   2. the MCP client info (name + version) — the harness identifying itself,
//   3. the honest generic "MCP agent".
//
// The human's LocalPrincipal is NEVER a fallback here: every write tool
// supplies a non-empty author, so `resolveAuthorStamp` can never take its
// principal-fallback path on an MCP-door write (the story's "identity is
// declared, not defaulted silently" scenario).
//
// WHY A HEADER: the daemon's /v1/mcp mount is stateless — a fresh server per
// request — so clientInfo from `initialize` is gone by the first tools/call.
// The identity must ride every request, and an HTTP header is the only slot
// the MCP streamable-HTTP transport lets a client attach per-request. Values
// are percent-encoded because header values cannot carry non-Latin-1 text
// (agent names legitimately can: "Aria — research agent").
// ---------------------------------------------------------------------------

import type { Implementation } from "@modelcontextprotocol/sdk/types.js";
import { AGENT_STAMP_ID_PREFIX, authorSlug } from "@draftmesh/engine/docs/author-stamp";

/** The per-request declared-identity header the /v1/mcp mount reads. */
export const AGENT_IDENTITY_HEADER = "x-draftmesh-agent";

/** The honest generic identity when nothing was declared and no client info exists. */
export const GENERIC_AGENT_NAME = "MCP agent";

/**
 * Bounds mirror the daemon's `isValidPrincipalField` (≤512 chars, no control
 * characters) with headroom kept well under it: the name lands in the portable
 * file as an author string (trust-boundary NFR).
 */
export const MAX_AGENT_NAME_LENGTH = 256;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;

/**
 * Control-strip, collapse whitespace runs, trim, and length-cap a declared
 * name. Returns undefined when nothing usable remains — callers fall through
 * to the next identity source rather than ever stamping an empty author.
 */
export function sanitizeAgentName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.length > MAX_AGENT_NAME_LENGTH ? cleaned.slice(0, MAX_AGENT_NAME_LENGTH).trim() : cleaned;
}

/** "name version" — the honest client-info-derived identity, e.g. "claude-code 2.1.0". */
export function clientInfoAgentName(info: Implementation | undefined): string | undefined {
  if (info === undefined) return undefined;
  return sanitizeAgentName(`${info.name} ${info.version}`.trim());
}

export interface AgentIdentity {
  /** Display author stamped on markers/saves. Never empty. */
  name: string;
  /**
   * Stable per-name id (epic OQ#2 default: stable per declared name,
   * daemon-local, no persistence needed because it is derived): the engine's
   * author slug under an `agent-` prefix, so it can never collide with the
   * ULID namespace human principals use.
   */
  principalId: string;
}

export function agentIdentityFrom(name: string): AgentIdentity {
  return { name, principalId: `${AGENT_STAMP_ID_PREFIX}${authorSlug(name)}` };
}

/**
 * Resolve the write-stamp identity for a session: declared name, else client
 * info, else the generic constant. Total — every path yields a usable identity.
 */
export function resolveAgentIdentity(
  declaredName: string | undefined,
  clientInfo: Implementation | undefined
): AgentIdentity {
  const name =
    sanitizeAgentName(declaredName) ?? clientInfoAgentName(clientInfo) ?? GENERIC_AGENT_NAME;
  return agentIdentityFrom(name);
}

/** Percent-encode a declared name for the header slot (Latin-1-safe, reversible). */
export function encodeAgentHeaderValue(name: string): string {
  return encodeURIComponent(name);
}

/**
 * Decode + sanitize an incoming header value. A value that is not valid
 * percent-encoding is taken literally (an unencoded ASCII name must still
 * work — the encoding exists for non-Latin-1 names, not as a handshake).
 */
export function decodeAgentHeaderValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Literal value wins over a hard failure; sanitization still applies.
  }
  return sanitizeAgentName(decoded);
}
