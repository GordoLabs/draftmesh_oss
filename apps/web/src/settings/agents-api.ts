import type { DaemonRequest } from "../connection/connection-store";
import { instanceCall, type InstanceResult, type RequestInitOf } from "./instance-errors";

/**
 * The agents and personal-token calls of `/v1/instance/*`. Raw token values
 * (`token` on agent create, `rawToken` on token create) are handed back to the
 * caller only: never logged, stored, or put in a URL.
 */
export type AgentRole = "reader" | "reviewer" | "collaborator";

export type AgentJson = {
  id: string;
  name: string;
  /** One of AgentRole on this server; an unknown value is kept as a display string. */
  role: string;
  worksFor: string | null;
  createdBy: string;
  createdAt: number;
  disabled: boolean;
  disabledAt: number | null;
};

export type TokenJson = {
  id: string;
  /** "pat" | "agent"; an unknown value is kept as a display string. */
  kind: string;
  prefix: string;
  name: string;
  memberId: string | null;
  agentId: string | null;
  createdBy: string;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
};

export type ConnectionJson = {
  id: string;
  /** The app's own claim about its name. */
  name: string;
  /** Where the approval was sent. */
  redirectHost: string;
  memberId: string;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number;
};

export type ConnectionsJson = {
  mcpUrl: string;
  /** Whether an app can connect with the address alone, by asking the person to approve. */
  oauth: boolean;
  /** Who approves apps: this server, or the sign-in provider, whose apps `connections` does not hold. */
  approvedBy: "draftmesh" | "provider";
  connections: ConnectionJson[];
};

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function parseAgent(v: unknown): AgentJson | null {
  const r = record(v);
  if (r === null || typeof r["id"] !== "string" || r["id"] === "") return null;
  return {
    id: r["id"],
    name: str(r["name"]),
    role: str(r["role"]),
    worksFor: strOrNull(r["worksFor"]),
    createdBy: str(r["createdBy"]),
    createdAt: num(r["createdAt"]),
    // Anything but an explicit `false` reads as disabled: fail closed.
    disabled: r["disabled"] !== false,
    disabledAt: numOrNull(r["disabledAt"]),
  };
}

export function parseToken(v: unknown): TokenJson | null {
  const r = record(v);
  if (r === null || typeof r["id"] !== "string" || r["id"] === "") return null;
  return {
    id: r["id"],
    kind: str(r["kind"]),
    prefix: str(r["prefix"]),
    name: str(r["name"]),
    memberId: strOrNull(r["memberId"]),
    agentId: strOrNull(r["agentId"]),
    createdBy: str(r["createdBy"]),
    createdAt: num(r["createdAt"]),
    expiresAt: numOrNull(r["expiresAt"]),
    lastUsedAt: numOrNull(r["lastUsedAt"]),
    revokedAt: numOrNull(r["revokedAt"]),
  };
}

function parseConnection(v: unknown): ConnectionJson | null {
  const r = record(v);
  if (r === null || typeof r["id"] !== "string" || r["id"] === "") return null;
  return {
    id: r["id"],
    name: str(r["name"]),
    redirectHost: str(r["redirectHost"]),
    memberId: str(r["memberId"]),
    createdAt: num(r["createdAt"]),
    lastUsedAt: numOrNull(r["lastUsedAt"]),
    expiresAt: num(r["expiresAt"]),
  };
}

function list<T>(key: string, item: (v: unknown) => T | null) {
  return (body: unknown): T[] | null => {
    const raw = record(body)?.[key];
    if (!Array.isArray(raw)) return null;
    const out: T[] = [];
    for (const v of raw) {
      const parsed = item(v);
      if (parsed !== null) out.push(parsed);
    }
    return out;
  };
}

function jsonInit(method: string, body: unknown): RequestInitOf {
  return { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } };
}

const AGENTS = "/v1/instance/agents";
const TOKENS = "/v1/instance/tokens";
const CONNECTIONS = "/v1/instance/connections";

export function listAgents(request: DaemonRequest): Promise<InstanceResult<AgentJson[]>> {
  return instanceCall(request, AGENTS, undefined, "Loading agents", list("agents", parseAgent));
}

export function createAgent(
  request: DaemonRequest,
  body: { name: string; role?: AgentRole },
): Promise<InstanceResult<{ agent: AgentJson; token: string; mcpCommand: string }>> {
  const payload: { name: string; role?: AgentRole } = { name: body.name };
  if (body.role !== undefined) payload.role = body.role;
  return instanceCall(request, AGENTS, jsonInit("POST", payload), "Adding the agent", (b) => {
    const r = record(b);
    const agent = parseAgent(r?.["agent"]);
    const token = r?.["token"];
    const mcpCommand = r?.["mcpCommand"];
    if (agent === null || typeof token !== "string" || token === "" || typeof mcpCommand !== "string" || mcpCommand === "") return null;
    return { agent, token, mcpCommand };
  });
}

export function updateAgent(
  request: DaemonRequest,
  id: string,
  patch: { role?: AgentRole; disabled?: boolean; name?: string },
): Promise<InstanceResult<AgentJson>> {
  const payload: { role?: AgentRole; disabled?: boolean; name?: string } = {};
  if (patch.role !== undefined) payload.role = patch.role;
  if (patch.disabled !== undefined) payload.disabled = patch.disabled;
  if (patch.name !== undefined) payload.name = patch.name;
  return instanceCall(request, `${AGENTS}/${encodeURIComponent(id)}`, jsonInit("PATCH", payload), "Updating the agent", (b) =>
    parseAgent(record(b)?.["agent"]),
  );
}

export function listTokens(request: DaemonRequest, all?: boolean): Promise<InstanceResult<TokenJson[]>> {
  return instanceCall(request, all === true ? `${TOKENS}?all=1` : TOKENS, undefined, "Loading tokens", list("tokens", parseToken));
}

export function createToken(
  request: DaemonRequest,
  body: { name: string; ttlDays?: number },
): Promise<InstanceResult<{ token: TokenJson; rawToken: string }>> {
  const payload: { name: string; ttlDays?: number } = { name: body.name };
  if (body.ttlDays !== undefined) payload.ttlDays = body.ttlDays;
  return instanceCall(request, TOKENS, jsonInit("POST", payload), "Creating the token", (b) => {
    const r = record(b);
    const token = parseToken(r?.["token"]);
    const rawToken = r?.["rawToken"];
    if (token === null || typeof rawToken !== "string" || rawToken === "") return null;
    return { token, rawToken };
  });
}

export function revokeToken(request: DaemonRequest, id: string): Promise<InstanceResult<true>> {
  return instanceCall(request, `${TOKENS}/${encodeURIComponent(id)}`, { method: "DELETE" }, "Revoking the token", () => true);
}

export function listConnections(request: DaemonRequest, all: boolean): Promise<InstanceResult<ConnectionsJson>> {
  const connections = list("connections", parseConnection);
  return instanceCall(request, all ? `${CONNECTIONS}?all=1` : CONNECTIONS, undefined, "Loading connected apps", (b) => {
    const mcpUrl = record(b)?.["mcpUrl"];
    const rows = connections(b);
    if (rows === null || typeof mcpUrl !== "string" || mcpUrl === "") return null;
    return {
      mcpUrl,
      oauth: record(b)?.["oauth"] === true,
      approvedBy: record(b)?.["approvedBy"] === "provider" ? "provider" : "draftmesh",
      connections: rows,
    };
  });
}

export function disconnectApp(request: DaemonRequest, id: string): Promise<InstanceResult<true>> {
  return instanceCall(request, `${CONNECTIONS}/${encodeURIComponent(id)}`, { method: "DELETE" }, "Disconnecting the app", () => true);
}
