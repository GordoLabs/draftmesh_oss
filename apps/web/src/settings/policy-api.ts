// The workspace policy file, `draftmesh.policy.yml` (Phase 4). The wire types
// are web-local on purpose: the route may be absent from the server (an unknown
// route answers 404), and the web never interprets the parsed policy.

import type { DaemonRequest } from "../connection/connection-store";
import { instanceCall, type InstanceResult } from "./instance-errors";

export type PolicyFileView = {
  path: string;
  state: "none" | "file" | "invalid";
  content: string | null;
  contentHash: string | null;
  versionId: string | null;
  error?: string;
  policy?: unknown;
  forPath?: { path: string; requirements: Array<{ ruleIndex: number; actions: string[]; agents?: string[] }> };
};

export type PolicyUnavailable = { ok: false; status: 404; code: "not_found"; text: string; unavailable: true };

export const POLICY_UNAVAILABLE_TEXT = "Policy files are not available on this server.";

const STATES: readonly string[] = ["none", "file", "invalid"];

function stringOrNull(v: unknown): v is string | null {
  return v === null || typeof v === "string";
}

function parseRequirement(raw: unknown): { ruleIndex: number; actions: string[]; agents?: string[] } | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r["ruleIndex"] !== "number" || !Array.isArray(r["actions"])) return null;
  const actions = r["actions"].filter((a): a is string => typeof a === "string");
  const out: { ruleIndex: number; actions: string[]; agents?: string[] } = { ruleIndex: r["ruleIndex"], actions };
  if (Array.isArray(r["agents"])) out.agents = r["agents"].filter((a): a is string => typeof a === "string");
  return out;
}

/** Strict on `state` and the required fields; a malformed optional field is dropped, never fatal. */
export function parsePolicyFileView(body: unknown): PolicyFileView | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const state = b["state"];
  if (typeof state !== "string" || !STATES.includes(state)) return null;
  if (typeof b["path"] !== "string") return null;
  const content = b["content"] === undefined ? null : b["content"];
  const contentHash = b["contentHash"] === undefined ? null : b["contentHash"];
  const versionId = b["versionId"] === undefined ? null : b["versionId"];
  if (!stringOrNull(content) || !stringOrNull(contentHash) || !stringOrNull(versionId)) return null;
  const view: PolicyFileView = { path: b["path"], state: state as PolicyFileView["state"], content, contentHash, versionId };
  if (typeof b["error"] === "string") view.error = b["error"];
  if (b["policy"] !== undefined) view.policy = b["policy"];
  const fp = b["forPath"];
  if (fp !== null && typeof fp === "object" && !Array.isArray(fp)) {
    const f = fp as Record<string, unknown>;
    if (typeof f["path"] === "string" && Array.isArray(f["requirements"])) {
      const requirements = f["requirements"].map(parseRequirement).filter((r): r is NonNullable<typeof r> => r !== null);
      view.forPath = { path: f["path"], requirements };
    }
  }
  return view;
}

function policyPath(ws: string): string {
  return `/v1/workspaces/${encodeURIComponent(ws)}/policy`;
}

export async function readPolicy(
  request: DaemonRequest,
  ws: string,
  path?: string,
): Promise<InstanceResult<PolicyFileView> | PolicyUnavailable> {
  const query = path === undefined ? "" : `?path=${encodeURIComponent(path)}`;
  const result = await instanceCall(request, `${policyPath(ws)}${query}`, { cache: "no-store" }, "Load policy", parsePolicyFileView);
  if (!result.ok && result.status === 404) {
    // A bare 404 (no envelope) is a server without the route. A `not_found`
    // envelope is ambiguous on the wire — the daemon answers an unknown
    // workspace and an unregistered route with the same body — so ask the
    // workspace list: only a workspace this caller can see means the route
    // is what is missing.
    if (result.code === null || (await workspaceListed(request, ws)) === true) {
      return { ok: false, status: 404, code: "not_found", text: POLICY_UNAVAILABLE_TEXT, unavailable: true };
    }
    return { ok: false, status: 404, code: "not_found", text: POLICY_WORKSPACE_NOT_FOUND_TEXT };
  }
  return result;
}

export const POLICY_WORKSPACE_NOT_FOUND_TEXT =
  "This workspace wasn't found. It may have been removed, or you may no longer have access to it.";

/** True/false when GET /v1/workspaces answers a list; null when it can't tell. Never throws. */
async function workspaceListed(request: DaemonRequest, ws: string): Promise<boolean | null> {
  try {
    const res = await request("/v1/workspaces", { cache: "no-store" });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    if (!Array.isArray(body)) return null;
    return body.some((row) => row !== null && typeof row === "object" && (row as Record<string, unknown>)["ws"] === ws);
  } catch {
    return null;
  }
}

export async function writePolicy(
  request: DaemonRequest,
  ws: string,
  body: { content: string; baseContentHash: string | null },
): Promise<InstanceResult<PolicyFileView>> {
  // Exactly these two keys: the server answers 400 to any other.
  const payload = { content: body.content, baseContentHash: body.baseContentHash };
  return instanceCall(
    request,
    policyPath(ws),
    { method: "PUT", body: JSON.stringify(payload), headers: { "Content-Type": "application/json" } },
    "Save policy",
    parsePolicyFileView,
  );
}
