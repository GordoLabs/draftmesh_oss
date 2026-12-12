import { useEffect, useState, useSyncExternalStore } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import type { CloudAuthState, CloudAuthStore } from "../workspaces/cloud-auth-store";
import { useCloudAuth } from "../workspaces/use-cloud-auth";
import { instanceCall } from "./instance-errors";

/**
 * Who the caller is on this server, for Settings. There is no
 * `/v1/instance/me`: the caller's member id comes from `GET /v1/identity`, and
 * its role from the matching row of `GET /v1/instance/members`. Anything short
 * of a live, enabled row is "unknown", and every owner-only control is then
 * absent (fail closed).
 */
export type AuthMode = "none" | "session";
export type InstanceRole = "owner" | "editor" | "commenter";
export type InstanceCaller =
  | { status: "loading" }
  | { status: "ready"; memberId: string; role: InstanceRole; displayName: string; authMode: AuthMode }
  | { status: "unknown"; authMode: AuthMode | null };

/** local → "none"; signed_in|signed_out → "session"; loading|error → null. */
export function authModeOf(state: CloudAuthState): AuthMode | null {
  switch (state.status) {
    case "local":
      return "none";
    case "signed_in":
    case "signed_out":
      return "session";
    default:
      return null;
  }
}

const ROLES: readonly string[] = ["owner", "editor", "commenter"];

type MemberRow = { id: string; displayName: string; role: InstanceRole; disabled: boolean };

function parseIdentity(body: unknown): string | null {
  if (body === null || typeof body !== "object") return null;
  const id = (body as Record<string, unknown>)["principalId"];
  return typeof id === "string" && id !== "" ? id : null;
}

function parseMembers(body: unknown): MemberRow[] | null {
  if (body === null || typeof body !== "object") return null;
  const raw = (body as Record<string, unknown>)["members"];
  if (!Array.isArray(raw)) return null;
  const rows: MemberRow[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r["id"] !== "string" || typeof r["role"] !== "string" || !ROLES.includes(r["role"])) continue;
    rows.push({
      id: r["id"],
      displayName: typeof r["displayName"] === "string" ? r["displayName"] : "",
      role: r["role"] as InstanceRole,
      // Anything but an explicit `false` counts as disabled: fail closed.
      disabled: r["disabled"] !== false,
    });
  }
  return rows;
}

/** Never rejects. */
export async function loadInstanceCaller(request: DaemonRequest, authMode: AuthMode | null): Promise<InstanceCaller> {
  const unknown: InstanceCaller = { status: "unknown", authMode };
  try {
    const [identity, members] = await Promise.all([
      instanceCall(request, "/v1/identity", undefined, "Identity", parseIdentity),
      instanceCall(request, "/v1/instance/members", undefined, "Members", parseMembers),
    ]);
    if (!identity.ok || !members.ok) return unknown;
    const row = members.value.find((m) => m.id === identity.value);
    if (row === undefined || row.disabled) return unknown;
    return { status: "ready", memberId: row.id, role: row.role, displayName: row.displayName, authMode: authMode ?? "session" };
  } catch {
    return unknown;
  }
}

export function isOwner(c: InstanceCaller): boolean {
  return c.status === "ready" && c.role === "owner";
}

// Module-level reload counter: bumping it re-runs every mounted hook's load.
let reloadVersion = 0;
const reloadListeners = new Set<() => void>();

function subscribeReload(fn: () => void): () => void {
  reloadListeners.add(fn);
  return () => {
    reloadListeners.delete(fn);
  };
}
const getReloadVersion = (): number => reloadVersion;

/** Makes every mounted useInstanceCaller re-run loadInstanceCaller (after a member PATCH). */
export function reloadInstanceCaller(): void {
  reloadVersion += 1;
  for (const fn of [...reloadListeners]) fn();
}

export function useInstanceCaller(request: DaemonRequest, cloudAuthStore: CloudAuthStore): InstanceCaller {
  const authState = useCloudAuth(cloudAuthStore);
  const authMode = authModeOf(authState);
  const version = useSyncExternalStore(subscribeReload, getReloadVersion, getReloadVersion);
  const [caller, setCaller] = useState<InstanceCaller>({ status: "loading" });

  useEffect(() => {
    let live = true;
    void loadInstanceCaller(request, authMode).then((next) => {
      if (live) setCaller(next);
    });
    return () => {
      live = false;
    };
  }, [request, authMode, version]);

  return caller;
}
