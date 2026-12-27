import type { DaemonRequest } from "../connection/connection-store";
import type { InstanceRole } from "./instance-caller";
import { instanceCall, type InstanceResult } from "./instance-errors";

/**
 * Typed calls over `/v1/instance/members`, `/v1/instance/invites`, `/v1/instance/registrations`
 * and `/v1/instance/directory`
 * (`apps/daemon/src/oss/instance-routes.ts`). Rows are parsed defensively: a
 * list skips a malformed row rather than failing, and a role this build does
 * not know is kept as a display string.
 */

/** A role from the wire. One of {@link InstanceRole}, or an unknown value kept for display. */
export type WireRole = InstanceRole | (string & {});

export type MemberJson = {
  id: string;
  email: string | null;
  displayName: string;
  role: WireRole;
  disabled: boolean;
  createdAt: number;
};

export type InviteJson = {
  id: string;
  email: string | null;
  role: WireRole;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  acceptedAt: number | null;
  acceptedBy: string | null;
  revokedAt: number | null;
};

/** Someone asking to join (auth.allowRegistration). Not a member until an owner approves. */
export type RegistrationJson = {
  id: string;
  /** What the requester was shown, for the owner to compare. */
  code: string;
  email: string;
  /** True only when an identity provider vouched for the address. */
  emailVerified: boolean;
  displayName: string;
  createdAt: number;
};

export type Registrations = {
  /** Whether the server takes new requests. */
  enabled: boolean;
  registrations: RegistrationJson[];
};

/** Directory sync over SCIM. */
export type DirectoryJson = {
  enabled: boolean;
  /** What to paste into the directory, beside the token. */
  url: string;
  /** The role of people the directory adds. */
  joinRole: InviteRole;
  lastUsedAt: number | null;
  people: number;
};

export type InviteRole = "editor" | "commenter";

const JSON_HEADERS = { "Content-Type": "application/json" };

function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function nullableStr(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function nullableNum(v: unknown): number | null {
  return num(v);
}

/** One member row, or null when the id or role is missing. */
export function parseMember(raw: unknown): MemberJson | null {
  const r = record(raw);
  if (r === null) return null;
  const id = str(r["id"]);
  const role = str(r["role"]);
  if (id === null || id === "" || role === null || role === "") return null;
  return {
    id,
    email: nullableStr(r["email"]),
    displayName: str(r["displayName"]) ?? "",
    role,
    // Anything but an explicit `false` counts as disabled: fail closed.
    disabled: r["disabled"] !== false,
    createdAt: num(r["createdAt"]) ?? 0,
  };
}

/** One invite row, or null when the id, role or expiry is missing. */
export function parseInvite(raw: unknown): InviteJson | null {
  const r = record(raw);
  if (r === null) return null;
  const id = str(r["id"]);
  const role = str(r["role"]);
  const expiresAt = num(r["expiresAt"]);
  if (id === null || id === "" || role === null || role === "" || expiresAt === null) return null;
  return {
    id,
    email: nullableStr(r["email"]),
    role,
    createdBy: str(r["createdBy"]) ?? "",
    createdAt: num(r["createdAt"]) ?? 0,
    expiresAt,
    acceptedAt: nullableNum(r["acceptedAt"]),
    acceptedBy: nullableStr(r["acceptedBy"]),
    revokedAt: nullableNum(r["revokedAt"]),
  };
}

/** One request row, or null when the id, code or email is missing. */
export function parseRegistration(raw: unknown): RegistrationJson | null {
  const r = record(raw);
  if (r === null) return null;
  const id = str(r["id"]);
  const email = nullableStr(r["email"]);
  const code = nullableStr(r["code"]);
  if (id === null || id === "" || email === null || code === null) return null;
  return {
    id,
    code,
    email,
    // Anything but an explicit `true` counts as unverified, so the warning shows.
    emailVerified: r["emailVerified"] === true,
    displayName: str(r["displayName"]) ?? "",
    createdAt: num(r["createdAt"]) ?? 0,
  };
}

function parseList<T>(key: string, parseRow: (raw: unknown) => T | null): (body: unknown) => T[] | null {
  return (body) => {
    const items = record(body)?.[key];
    if (!Array.isArray(items)) return null;
    const rows: T[] = [];
    for (const item of items) {
      const row = parseRow(item);
      if (row !== null) rows.push(row);
    }
    return rows;
  };
}

function parseOne<T>(key: string, parseRow: (raw: unknown) => T | null): (body: unknown) => T | null {
  return (body) => parseRow(record(body)?.[key]);
}

function parseOk(body: unknown): true | null {
  return record(body)?.["ok"] === true ? true : null;
}

function parseCreatedInvite(body: unknown): { invite: InviteJson; url: string } | null {
  const r = record(body);
  if (r === null) return null;
  const invite = parseInvite(r["invite"]);
  const url = str(r["url"]);
  if (invite === null || url === null || url === "") return null;
  return { invite, url };
}

export function listMembers(request: DaemonRequest): Promise<InstanceResult<MemberJson[]>> {
  return instanceCall(request, "/v1/instance/members", undefined, "Load members", parseList("members", parseMember));
}

export function updateMember(
  request: DaemonRequest,
  id: string,
  patch: { role?: InstanceRole; disabled?: boolean },
): Promise<InstanceResult<MemberJson>> {
  const body: { role?: InstanceRole; disabled?: boolean } = {};
  if (patch.role !== undefined) body.role = patch.role;
  if (patch.disabled !== undefined) body.disabled = patch.disabled;
  return instanceCall(
    request,
    `/v1/instance/members/${encodeURIComponent(id)}`,
    { method: "PATCH", body: JSON.stringify(body), headers: JSON_HEADERS },
    "Change member",
    parseOne("member", parseMember),
  );
}

export function createInvite(
  request: DaemonRequest,
  body: { email?: string; role: InviteRole },
): Promise<InstanceResult<{ invite: InviteJson; url: string }>> {
  const email = body.email?.trim() ?? "";
  const sent: { email?: string; role: InviteRole } = email === "" ? { role: body.role } : { email, role: body.role };
  return instanceCall(
    request,
    "/v1/instance/invites",
    { method: "POST", body: JSON.stringify(sent), headers: JSON_HEADERS },
    "Create invite link",
    parseCreatedInvite,
  );
}

export function listInvites(request: DaemonRequest): Promise<InstanceResult<InviteJson[]>> {
  return instanceCall(request, "/v1/instance/invites", undefined, "Load invites", parseList("invites", parseInvite));
}

export function revokeInvite(request: DaemonRequest, id: string): Promise<InstanceResult<true>> {
  return instanceCall(
    request,
    `/v1/instance/invites/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    "Revoke invite",
    parseOk,
  );
}

function parseRegistrations(body: unknown): Registrations | null {
  const registrations = parseList("registrations", parseRegistration)(body);
  if (registrations === null) return null;
  return { enabled: record(body)?.["enabled"] === true, registrations };
}

export function listRegistrations(request: DaemonRequest): Promise<InstanceResult<Registrations>> {
  return instanceCall(request, "/v1/instance/registrations", undefined, "Load requests to join", parseRegistrations);
}

export function approveRegistration(
  request: DaemonRequest,
  id: string,
  role: InviteRole,
): Promise<InstanceResult<MemberJson>> {
  return instanceCall(
    request,
    `/v1/instance/registrations/${encodeURIComponent(id)}`,
    { method: "POST", body: JSON.stringify({ role }), headers: JSON_HEADERS },
    "Approve request",
    parseOne("member", parseMember),
  );
}

export function declineRegistration(request: DaemonRequest, id: string): Promise<InstanceResult<true>> {
  return instanceCall(
    request,
    `/v1/instance/registrations/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    "Decline request",
    parseOk,
  );
}

const DIRECTORY_PATH = "/v1/instance/directory";

function parseDirectory(raw: unknown): DirectoryJson | null {
  const r = record(raw);
  const url = str(r?.["url"]);
  if (r === null || url === null) return null;
  return {
    enabled: r["enabled"] === true,
    url,
    joinRole: r["joinRole"] === "editor" ? "editor" : "commenter",
    lastUsedAt: nullableNum(r["lastUsedAt"]),
    people: num(r["people"]) ?? 0,
  };
}

/** A null value: this server's sign-in has no use for directory sync. */
export async function loadDirectory(request: DaemonRequest): Promise<InstanceResult<DirectoryJson | null>> {
  const r = await instanceCall(request, DIRECTORY_PATH, undefined, "Load directory sync", (body) => {
    const raw = record(record(body)?.["directory"]);
    if (raw?.["available"] === false) return { directory: null };
    const directory = parseDirectory(raw);
    return directory === null ? null : { directory };
  });
  return r.ok ? { ok: true, value: r.value.directory } : r;
}

/** Turns directory sync on, or replaces its token. The token is only ever in this answer. */
export function startDirectory(request: DaemonRequest): Promise<InstanceResult<{ directory: DirectoryJson; token: string }>> {
  return instanceCall(
    request,
    DIRECTORY_PATH,
    { method: "POST", body: "{}", headers: JSON_HEADERS },
    "Turn on directory sync",
    (body) => {
      const directory = parseDirectory(record(body)?.["directory"]);
      const token = nullableStr(record(body)?.["token"]);
      return directory === null || token === null ? null : { directory, token };
    },
  );
}

export function setDirectoryRole(request: DaemonRequest, role: InviteRole): Promise<InstanceResult<DirectoryJson>> {
  return instanceCall(
    request,
    DIRECTORY_PATH,
    { method: "PATCH", body: JSON.stringify({ role }), headers: JSON_HEADERS },
    "Change directory sync",
    parseOne("directory", parseDirectory),
  );
}

export function stopDirectory(request: DaemonRequest): Promise<InstanceResult<DirectoryJson>> {
  return instanceCall(request, DIRECTORY_PATH, { method: "DELETE" }, "Turn off directory sync", parseOne("directory", parseDirectory));
}

/** Not accepted, not revoked and not yet expired. */
export function isPendingInvite(invite: InviteJson, now: number): boolean {
  return invite.acceptedAt === null && invite.revokedAt === null && invite.expiresAt > now;
}
