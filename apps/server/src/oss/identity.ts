// Phase 2 shared contract: OSS caller identity, principals and the trusted headers the
// OSS front stamps (p2-interfaces §2). `principalHeadersFor` is the ONLY producer of
// trusted identity headers on the OSS host: a wrong field here is an impersonation bug.
// A raw credential never goes into a header.

import { createHash } from "node:crypto";
import { ulid } from "ulid";
import type { DocAccessContext, DocPrincipal } from "@draftmesh/engine/docs/doc-store";
import type { AgentRecord, MemberRecord, TokenRecord } from "@draftmesh/platform/meta/meta-store";
import { ROLE_CAPABILITY, type PolicyPrincipal } from "@draftmesh/engine/policy/types";

/** Agent principal ids are "agent-" + a lower-cased ULID. isNonHumanStampId (author-stamp.ts)
 *  recognises the prefix, so agent writes badge as AI; OSS doors always pass the row id explicitly. */
export const OSS_AGENT_ID_PREFIX = "agent-";

const OSS_AGENT_ID_RE = /^agent-[0-9a-hjkmnp-tv-z]{26}$/;

export function newMemberId(): string {
  return ulid();
}

export function newAgentId(): string {
  return OSS_AGENT_ID_PREFIX + ulid().toLowerCase();
}

export function isOssAgentId(id: string): boolean {
  return OSS_AGENT_ID_RE.test(id);
}

/** A verified /mcp OAuth access token's grant (Phase 6, p6-interfaces §6). */
export interface OAuthGrant {
  /** The verified access token's `iss`. */
  issuer: string;
  /** `azp`, else `client_id` claim, else null. Attribution/display only — never an authority input. */
  clientId: string | null;
  /** The app's registered name, when clientId is not one to show (this server's own OAuth). Display only. */
  clientName?: string;
  /** Set when many people share one clientId (this server's own OAuth), so each gets their own stamp. */
  memberId?: string;
  /** exp * 1000. */
  expiresAt: number;
}

/** The caller the OSS front (or the MCP door) authenticated. */
export type OssCaller =
  | { kind: "member"; via: "local"; member: MemberRecord }                       // provider none, internal bearer
  | { kind: "member"; via: "session"; member: MemberRecord; sessionId: string }   // builtin cookie
  | { kind: "member"; via: "pat"; member: MemberRecord; token: TokenRecord }      // dm_pat_
  | { kind: "member"; via: "oauth"; member: MemberRecord; grant: OAuthGrant }     // /mcp OAuth access token
  | { kind: "agent"; agent: AgentRecord; token: TokenRecord };                    // dm_agt_

/** Stable id of an OAuth grant's posture and write stamp: "oauth_" + first 24 hex of sha256(issuer + "\n" + (clientId ?? "")),
 *  with "\n" + memberId appended when the grant has one. */
export function oauthGrantId(grant: OAuthGrant): string {
  return "oauth_" + createHash("sha256").update(grant.issuer + "\n" + (grant.clientId ?? "") + (grant.memberId !== undefined ? "\n" + grant.memberId : "")).digest("hex").slice(0, 24);
}

/** What an OAuth app's posture and writes are called. */
export function oauthGrantLabel(grant: OAuthGrant): string {
  return `${grant.clientName ?? grant.clientId ?? "MCP client"} (OAuth)`;
}

/** Every inbound header the front deletes before anything else (cloud parity:
 *  front-listener.ts stripUntrustedIdentityHeaders, plus CLIENT_NET_HEADER). */
export const TRUSTED_IDENTITY_HEADERS: readonly string[] = [
  "x-dm-principal-id", "x-dm-principal-email", "x-dm-principal-org", "x-dm-principal-display",
  "x-dm-api-token", "x-dm-api-agent", "x-dm-invite-only", "x-dm-client-net",
];

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** The reference an agent header carries in place of its secret: the token row id. */
function agentTokenRef(token: TokenRecord): string {
  return "dm_agt_ref_" + token.id;
}

type ApiTokenPosture = NonNullable<DocAccessContext["apiToken"]>;

/** The token posture every non-session member credential carries: the member's role capability,
 *  never wider. PATs and /mcp OAuth grants share it so inner applies the same token restrictions. */
function memberTokenPosture(member: MemberRecord, id: string, name: string, expiresAt: number | null): ApiTokenPosture {
  return {
    id,
    name,
    workspaceId: null,
    capability: ROLE_CAPABILITY[member.role],
    ...(expiresAt !== null ? { expiresAt: new Date(expiresAt).toISOString() } : {}),
  };
}

function apiTokenPosture(member: MemberRecord, token: TokenRecord): ApiTokenPosture {
  return memberTokenPosture(member, token.id, token.name, token.expiresAt);
}

function oauthPosture(member: MemberRecord, grant: OAuthGrant): ApiTokenPosture {
  return memberTokenPosture(member, oauthGrantId(grant), oauthGrantLabel(grant), grant.expiresAt);
}

/** The token posture of a member caller, or null for local/session callers. */
function memberCallerPosture(caller: Extract<OssCaller, { kind: "member" }>): ApiTokenPosture | null {
  if (caller.via === "pat") return apiTokenPosture(caller.member, caller.token);
  if (caller.via === "oauth") return oauthPosture(caller.member, caller.grant);
  return null;
}

function apiAgentPosture(agent: AgentRecord, token: TokenRecord): NonNullable<DocAccessContext["apiAgent"]> {
  return { token: agentTokenRef(token), principalId: agent.id, name: agent.name };
}

/**
 * The trusted headers the front stamps for `caller` (it ALSO sets
 * `authorization: Bearer <internalToken>` itself). See p2-interfaces §2 for the shape.
 */
export function principalHeadersFor(caller: OssCaller, installId: string): Record<string, string> {
  if (caller.kind === "agent") {
    return {
      "x-dm-principal-id": caller.agent.id,
      "x-dm-principal-email": "",
      "x-dm-principal-org": installId,
      "x-dm-principal-display": caller.agent.name,
      "x-dm-api-agent": base64urlJson(apiAgentPosture(caller.agent, caller.token)),
    };
  }
  const headers: Record<string, string> = {
    "x-dm-principal-id": caller.member.id,
    "x-dm-principal-email": caller.member.email ?? "",
    "x-dm-principal-org": installId,
    "x-dm-principal-display": caller.member.displayName,
  };
  const posture = memberCallerPosture(caller);
  if (posture !== null) headers["x-dm-api-token"] = base64urlJson(posture);
  return headers;
}

/** The DocAccessContext docAccessContext(principalHeadersFor(caller, installId)) would produce. */
export function docAccessContextFor(caller: OssCaller, installId: string): DocAccessContext {
  const nonEmpty = (v: string | null): string | null => (v !== null && v !== "" ? v : null);
  if (caller.kind === "agent") {
    return {
      principalId: caller.agent.id,
      organizationId: nonEmpty(installId),
      callerEmail: null,
      callerDisplay: nonEmpty(caller.agent.name),
      apiAgent: apiAgentPosture(caller.agent, caller.token),
    };
  }
  const posture = memberCallerPosture(caller);
  return {
    principalId: caller.member.id,
    organizationId: nonEmpty(installId),
    callerEmail: nonEmpty(caller.member.email),
    callerDisplay: nonEmpty(caller.member.displayName),
    ...(posture !== null ? { apiToken: posture } : {}),
  };
}

export function callerId(caller: OssCaller): string {
  return caller.kind === "agent" ? caller.agent.id : caller.member.id;
}

export function policyPrincipalFor(caller: OssCaller): PolicyPrincipal {
  return caller.kind === "agent"
    ? { kind: "agent", id: caller.agent.id, name: caller.agent.name, role: caller.agent.role }
    : {
        kind: "member",
        id: caller.member.id,
        role: caller.member.role,
        ...(caller.via === "pat" || caller.via === "oauth" ? { viaToken: true as const } : {}),
      };
}

/** What an agent's writes are stamped with (same shape as packages/mcp/src/server.ts agentWritePrincipal). */
export function agentWritePrincipal(agent: Pick<AgentRecord, "id" | "name">): DocPrincipal {
  return { principalId: agent.id, displayName: agent.name, email: `${agent.id}@draftmesh.agent`, principalKind: "user" };
}

export function memberPrincipal(member: MemberRecord): DocPrincipal {
  return { principalId: member.id, displayName: member.displayName, email: member.email, principalKind: "user" };
}
