// ---------------------------------------------------------------------------
// Per-request caller context for the DocStore resolution seam (CWEB-002).
//
// Extracted from http.ts so the /v1/mcp mount can build the SAME context the
// /v1 routes do instead of reimplementing it — a second copy would be the one
// place a header rename or a docScoped-omission rule could silently diverge.
// ---------------------------------------------------------------------------

import type { IncomingHttpHeaders } from "node:http";
import type { DocAccessContext, DocOp } from "@draftmesh/engine/docs/doc-store";
import type { Capability } from "@draftmesh/contracts";

function trustedJson(value: string | string[] | undefined): unknown {
  if (typeof value !== "string" || value === "") return null;
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function apiTokenContext(value: string | string[] | undefined): DocAccessContext["apiToken"] {
  const parsed = trustedJson(value);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const row = parsed as Record<string, unknown>;
  const capability = row.capability;
  if (
    typeof row.id !== "string" || row.id === "" ||
    typeof row.name !== "string" || row.name === "" ||
    !(row.workspaceId === null || typeof row.workspaceId === "string") ||
    !(["view", "comment", "suggest", "edit"] satisfies Capability[]).includes(capability as Capability)
  ) return undefined;
  // Issue #1169: the binding is checked like every other field. A malformed
  // binding drops the whole context, and `docAccessContext` then refuses the
  // request rather than serving it unbound.
  let agent: { id: string; principalId: string; name: string } | undefined;
  if (row.agent !== undefined) {
    const bound = row.agent as Record<string, unknown> | null;
    if (
      typeof bound !== "object" || bound === null ||
      typeof bound.id !== "string" || bound.id === "" ||
      typeof bound.principalId !== "string" || bound.principalId === "" ||
      typeof bound.name !== "string" || bound.name === ""
    ) return undefined;
    agent = { id: bound.id, principalId: bound.principalId, name: bound.name };
  }
  return {
    id: row.id,
    name: row.name,
    workspaceId: row.workspaceId as string | null,
    capability: capability as Capability,
    ...(typeof row.expiresAt === "string" && row.expiresAt !== "" ? { expiresAt: row.expiresAt } : {}),
    ...(agent !== undefined ? { agent } : {}),
  };
}

function apiAgentContext(value: string | string[] | undefined): DocAccessContext["apiAgent"] {
  const parsed = trustedJson(value);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const row = parsed as Record<string, unknown>;
  if (
    typeof row.token !== "string" || !row.token.startsWith("dm_agt_") ||
    typeof row.principalId !== "string" || row.principalId === "" ||
    typeof row.name !== "string" || row.name === ""
  ) return undefined;
  // Issue #1609: the session row id is capture-only (the egress count's
  // credential id), so it fails OPEN: a missing or malformed one drops just
  // this field and the request is served exactly as before.
  const sessionId =
    typeof row.sessionId === "string" && row.sessionId !== "" && row.sessionId.length <= 128 ? row.sessionId : undefined;
  return { token: row.token, principalId: row.principalId, name: row.name, ...(sessionId !== undefined ? { sessionId } : {}) };
}

/**
 * On the cloud host the front listener strips any client-sent copies of the
 * `x-dm-principal-*` headers and re-populates them ONLY from a verified
 * WorkOS session, so a present value here is trusted. On the local daemon
 * the headers are never set and both fields are null (the loopback host
 * token already scopes the caller). Empty strings collapse to null so a
 * consumer can never observe a present-but-empty identity.
 */
export function docAccessContext(headers: IncomingHttpHeaders): DocAccessContext {
  const principal = headers["x-dm-principal-id"];
  const org = headers["x-dm-principal-org"];
  // The verified session email (front-listener injected, client copies
  // stripped). Grant matching addresses an unbound grantee by email, so this
  // must ride along with the id/org pair.
  const email = headers["x-dm-principal-email"];
  // The verified display name. Only ever used to LABEL a principal row the
  // resolver provisions on first contact (ADR-008 Phase D); never an authz
  // input, so an absent one degrades to the email/id, not to a denial.
  const display = headers["x-dm-principal-display"];
  const apiToken = apiTokenContext(headers["x-dm-api-token"]);
  const apiAgent = apiAgentContext(headers["x-dm-api-agent"]);
  // Fail CLOSED on a trusted credential header that is present but does not
  // decode (issue #1169 review): dropping it alone would serve the request as
  // the verified human behind it — no token ceiling, no personal-agent reach,
  // the person's own stamp. Without a principal every resolver refuses.
  const malformed =
    (headers["x-dm-api-token"] !== undefined && headers["x-dm-api-token"] !== "" && apiToken === undefined) ||
    (headers["x-dm-api-agent"] !== undefined && headers["x-dm-api-agent"] !== "" && apiAgent === undefined);
  return {
    principalId: !malformed && typeof principal === "string" && principal !== "" ? principal : null,
    organizationId: typeof org === "string" && org !== "" ? org : null,
    callerEmail: typeof email === "string" && email !== "" ? email : null,
    callerDisplay: typeof display === "string" && display !== "" ? display : null,
    ...(apiToken !== undefined ? { apiToken } : {}),
    ...(apiAgent !== undefined ? { apiAgent } : {}),
  };
}

/**
 * Narrow the per-request caller context to ONE document + operation
 * (ADR-008 §3). Only a resolve carrying both can be authorized by a
 * document-scoped share grant; workspace-grained routes (doc list, the
 * cross-doc marker query, rename) deliberately pass the bare context, which
 * keeps them owner-only.
 */
export function docScoped(
  ctx: DocAccessContext,
  docPath: string,
  docOp: DocOp
): DocAccessContext {
  return { ...ctx, docPath, docOp };
}
