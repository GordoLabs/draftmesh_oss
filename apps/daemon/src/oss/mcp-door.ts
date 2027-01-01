// ---------------------------------------------------------------------------
// The OSS host's `/mcp` door (Phase 2, p2-interfaces §8 `OssMcpHandler`).
//
// A thin surface over `OssDocAccess`: the front has already verified a
// `dm_agt_` / `dm_pat_` bearer and hands us the resolved `OssCaller`. Every
// document call resolves through `access.resolver` in-process with the SAME
// `DocAccessContext` the front would have stamped as headers on `/v1`
// (`docAccessContextFor`), so one policy decides MCP and `/v1`. No Postgres,
// no per-session state: `serveMcpOverHttp` builds a fresh server + transport
// per request, and this module builds a fresh surface per request, so two
// concurrent agents share nothing.
//
// Registration hints (`reachesDocOp`, `supportsDecideSuggestion`,
// `allowedTools`) are ADVISORY: they keep a tool a caller can never use out of
// `tools/list`. Authority is `OssDocAccess`, plus the `/v1` marker-route
// refusals re-applied at the store below so the door never reaches more than
// `/v1` does.
//
// Deliberately absent (their tools stay unregistered): semantic, diagnostics
// and workspaceMap. `createWorkspace` is offered to a connected app (OAuth)
// alone, and only when the person it acts for may create a workspace. `inboxScopes` is served: one
// workspace sweep per row the caller's own listing carries, each resolved
// through doc-access like query_markers, so read_inbox adds no reach.
// Phase 4: `listPeople`, `mentionables` and whoami's `may` come from
// doc-access (`people`, `mayReport`, `worksFor`) — reports, never authority.
//
// Must not import apps/daemon/src/cloud/** (Postgres-bound).
// ---------------------------------------------------------------------------

import type * as http from "node:http";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type {
  McpInboxScopes,
  McpMentionableRoster,
  McpPeople,
  McpServerOptions,
  McpSurface,
  McpWhoami,
} from "@draftmesh/mcp";
import type { ToolName } from "@draftmesh/mcp/registry";
import type { AgentIdentity } from "@draftmesh/mcp/identity";
import type { DocAccessContext, DocError, DocOp, DocPrincipal, DocResult, DocStore } from "@draftmesh/engine/docs/doc-store";
import { apiTokenStampId } from "@draftmesh/engine/docs/author-stamp";
import type { PolicyEvaluator, PolicyPrincipal } from "@draftmesh/engine/policy/types";
import { DOC_OP_ACTION, type OssDocAccess, type OssPerson } from "@draftmesh/server/docs/doc-access-types";
import {
  agentWritePrincipal,
  docAccessContextFor,
  memberPrincipal,
  oauthGrantId,
  oauthGrantLabel,
  policyPrincipalFor,
  type OssCaller,
} from "@draftmesh/server/oss/identity";
import { serveMcpOverHttp } from "../mcp/route.js";
import type { CreateWorkspaceInput } from "../types.js";
import type { OssMcpHandler } from "./types.js";

export interface OssMcpDoorOptions {
  access: OssDocAccess;
  installId: string;
  /** The public origin ("http://127.0.0.1:4400", no trailing slash). A getter because port 0 resolves after listen. */
  publicOrigin: string | (() => string);
  policy: PolicyEvaluator;
  /** What POST /v1/workspaces runs. doc-access decides the call. Absent = no app can create a workspace. */
  createWorkspace?(ctx: DocAccessContext, input: CreateWorkspaceInput): Promise<DocResult<WorkspaceSummary>>;
}

/**
 * Which tools this door may EVER register: a closed record over every
 * registry tool, so a new tool fails to compile here until its OSS posture is
 * chosen. It mirrors what a token caller reaches on `/v1` (every OSS MCP
 * caller is a token caller: `dm_agt_` or `dm_pat_`). A registration filter
 * only, and only ever narrowing: an allowed tool still needs its surface seam
 * (most denied ones have none here anyway) and doc-access decides every call.
 */
export const OSS_MCP_TOOL_POLICY = {
  whoami: "allow",
  // Phase 4: the roster comes from doc-access `people`.
  list_people: "allow",

  list_workspaces: "allow",
  list_docs: "allow",
  read_doc: "allow",
  read_workspace_map: "allow",
  read_doc_version: "allow",
  read_asset: "allow",
  read_history: "allow",
  query_markers: "allow",
  find_questions: "allow",
  read_inbox: "allow",
  search_docs: "allow",
  describe_doc: "allow",

  add_comment: "allow",
  ask_question: "allow",
  reply_to_marker: "allow",
  answer_question: "allow",
  set_marker_status: "allow",
  suggest_edit: "allow",
  save_doc: "allow",
  decide_suggestion: "allow",
  // Phase 4: token callers may assign, as on `/v1`; the policy decorator decides.
  request_sign_off: "allow",
  approve_doc: "allow",
  rename_doc: "allow",
  delete_doc: "allow",
  rollback_doc: "allow",

  // The surface offers it to connected apps only: see `createWorkspace` below.
  create_workspace: "allow",
  get_health: "deny",
} as const satisfies Record<ToolName, "allow" | "deny">;

export const OSS_MCP_ALLOWED_TOOLS: ReadonlySet<string> = new Set(
  (Object.keys(OSS_MCP_TOOL_POLICY) as ToolName[]).filter((name) => OSS_MCP_TOOL_POLICY[name] === "allow")
);

const TOKEN_NOT_PERMITTED: DocError = { code: "forbidden", reason: "api_token_not_permitted" };

/**
 * The one `/v1` marker-route refusal a token caller meets BEFORE the store
 * (apps/daemon/src/routes/doc-sub.ts, PATCH `…/markers`), re-applied here
 * because MCP tools call the store directly: a PAT may not edit or withdraw a
 * reply (#1188). Phase 4: assignments are no longer refused here (nor on
 * `/v1`); the policy decorator decides them. Built over the already
 * policy-decorated store; spreading it keeps every gated member (and
 * `read`'s identity, which `sweepReads.readsAs` vouches).
 */
function gateTokenReplyEdits(store: DocStore, caller: OssCaller): DocStore {
  if (caller.kind !== "member") return store;
  return {
    ...store,
    patchMarker: async (path, markerId, input, principal) => {
      if (input.editReply !== undefined || input.withdrawReply !== undefined) {
        return { ok: false, error: TOKEN_NOT_PERMITTED };
      }
      return store.patchMarker(path, markerId, input, principal);
    },
  };
}

/**
 * The identity every write through this session is stamped with. ALWAYS
 * supplied (`McpServerOptions.agentIdentity` wins over any declaration), so a
 * client-declared name or its `initialize` client info never picks the stamp:
 *   - agent: its MetaStore row (`agent-<ulid>`), badged AI by the prefix;
 *   - PAT: the hosted door's personal-token stamp (agent-mcp.ts
 *     `apiTokenAgentIdentity`): `apitoken-<token id>`, "<token name> (API token)".
 *     Left to the SDK, the stamp would be `agent-<slug of client info>`, and a
 *     client named after an agent's lower-cased ULID would stamp writes as
 *     that agent's row.
 */
export function writeIdentityFor(caller: OssCaller): AgentIdentity {
  if (caller.kind === "agent") return { name: caller.agent.name, principalId: caller.agent.id };
  if (caller.via === "pat") {
    return { name: `${caller.token.name} (API token)`, principalId: apiTokenStampId(caller.token.id) };
  }
  if (caller.via === "oauth") {
    // Phase 6: an OAuth client on /mcp is an assistant acting for the member, stamped like a PAT
    // (apitoken-oauth_…, so isNonHumanStampId holds). The client id is display only.
    const { grant } = caller;
    return {
      name: oauthGrantLabel(grant),
      principalId: apiTokenStampId(oauthGrantId(grant)),
    };
  }
  // The front only hands this door token callers; any other member still gets
  // its own row as the stamp, never a declared one.
  return { name: caller.member.displayName, principalId: caller.member.id };
}

function roleNote(principal: PolicyPrincipal, caller: OssCaller): string {
  if (caller.kind === "member" && caller.via === "oauth") {
    return `OAuth client acting for ${caller.member.displayName}, role ${principal.role} on this DraftMesh server. Writes are stamped with the client; a refused call means the role or this server's policy does not allow it, and human_required means the person must do it themselves, signed in to DraftMesh.`;
  }
  return `Role ${principal.role} on this DraftMesh server. You may act when your role allows; a refusal with human_required means a person must make that decision.`;
}

/**
 * p4-interfaces §7.4: `signOff` from a person's decisions at the path. A
 * commenter member or a reviewer agent may sign off only when asked.
 */
function signOffFor(person: OssPerson): McpPeople["people"][number]["signOff"] {
  if (person.may.approve === "allow") return "allowed";
  if ((person.kind === "user" && person.role === "commenter") || (person.kind === "agent" && person.role === "reviewer")) {
    return "when_asked";
  }
  return "denied";
}

/** One request's surface. Exported for tests; it holds nothing beyond this caller. */
export function createOssMcpSurface(opts: OssMcpDoorOptions, caller: OssCaller): McpSurface {
  const { access, policy } = opts;
  const ctx = docAccessContextFor(caller, opts.installId);
  const principal = policyPrincipalFor(caller);
  const docPrincipal: DocPrincipal =
    caller.kind === "agent" ? agentWritePrincipal(caller.agent) : memberPrincipal(caller.member);
  const identity = writeIdentityFor(caller);
  const { createWorkspace } = opts;
  const mayCreateWorkspace =
    caller.kind === "member" && caller.via === "oauth" && policy.evaluate(principal, "create_workspace", null) !== "deny";

  const reachesDocOp = (op: DocOp): boolean => {
    const action = DOC_OP_ACTION[op] as (typeof DOC_OP_ACTION)[DocOp] | undefined;
    // An op this table does not know (added later) is not advertised: fail closed.
    if (action === undefined || action === "refuse") return false;
    return policy.evaluate(principal, action, null) !== "deny";
  };

  return {
    listWorkspaces: () => access.directory(ctx),

    resolveDocStore: async (workspaceId, req): Promise<DocResult<DocStore>> => {
      const resolved = await access.resolver.resolve(workspaceId, {
        ...ctx,
        ...(req.docPath !== undefined ? { docPath: req.docPath } : {}),
        ...(req.docOp !== undefined ? { docOp: req.docOp } : {}),
        ...(req.approvedVersionsRead === true ? { approvedVersionsRead: true as const } : {}),
      });
      if (!resolved.ok) return resolved;
      return { ok: true, value: gateTokenReplyEdits(resolved.value, caller) };
    },

    principal: () => docPrincipal,

    ...(createWorkspace !== undefined && mayCreateWorkspace
      ? { createWorkspace: (input: CreateWorkspaceInput) => createWorkspace(ctx, input) }
      : {}),

    // read_inbox: what is waiting on THIS caller across every workspace its
    // own listing carries (the same rows list_workspaces answers). Each scope
    // is a workspace sweep the server resolves through `resolveDocStore`, so
    // doc-access decides it. No aliases: an agent's principal is its row id,
    // and a PAT's token stamp reaches the tool as its write identity.
    inboxScopes: async (): Promise<DocResult<McpInboxScopes>> => {
      const listed = await access.directory(ctx);
      if (!listed.ok) return listed;
      return { ok: true, value: { scopes: listed.value.map((row) => ({ workspaceId: row.ws })) } };
    },

    // Registration and wording only; doc-access decides each decide call.
    // The install-level role default, never a workspace file: a workspace
    // rule `decide: human` must not hide the tool — the call answers
    // human_required, which tells the agent to hand it off.
    supportsDecideSuggestion: policy.evaluate(principal, "decide", null) !== "deny",
    decideSuggestionGrantedBy: "role-policy",
    reachesDocOp,
    allowedTools: OSS_MCP_ALLOWED_TOOLS,

    listPeople: async ({ workspaceId, path }): Promise<DocResult<McpPeople>> => {
      const listed = await access.people(ctx, workspaceId, path ?? null);
      if (!listed.ok) return listed;
      const caller_ = await access.mayReport(ctx, workspaceId, path ?? null);
      if (!caller_.ok) return caller_;
      return {
        ok: true,
        value: {
          // Names are untrusted data: returned as fields, never interpolated.
          people: listed.value.map((p) => ({
            name: p.name,
            kind: p.kind,
            principalId: p.principalId,
            role: p.role,
            may: p.may,
            canDecide: p.may.decide === "allow",
            signOff: signOffFor(p),
          })),
          caller: { ...caller_.value, workspaceId },
        },
      };
    },

    mentionables: async (workspaceId, path): Promise<DocResult<McpMentionableRoster>> => {
      const listed = await access.people(ctx, workspaceId, path ?? null);
      if (!listed.ok) return listed;
      return {
        ok: true,
        value: {
          people: listed.value.filter((p) => p.kind === "user").map((p) => ({ name: p.name, principalId: p.principalId })),
          agents: listed.value.filter((p) => p.kind === "agent").map((p) => ({ name: p.name, principalId: p.principalId })),
        },
      };
    },

    whoami: async (input): Promise<DocResult<McpWhoami>> => {
      // Re-read the caller: a row disabled since the front's check answers
      // unauthorized here, as doc-access does on every other call.
      const resolved = await access.resolveCaller(ctx);
      if (resolved === null) return { ok: false, error: { code: "unauthorized" } };
      const worksFor = caller.kind === "agent" ? await access.worksFor(ctx) : null;
      let may: McpWhoami["may"];
      if (input?.workspaceId !== undefined) {
        const report = await access.mayReport(ctx, input.workspaceId, input.path ?? null);
        if (!report.ok) return report;
        may = { ...report.value, workspaceId: input.workspaceId };
      }
      // `principal` is "the identity stamped on this session's writes"
      // (McpWhoami): the agent row for an agent; for a PAT the token's own
      // stamp (an assistant acting through the person's token), with the
      // person in `onBehalfOf`. The server rewrites `principal` only for
      // oauth/local credentials, so this is exactly what the writes carry.
      return {
        ok: true,
        value: {
          principal: { principalId: identity.principalId, displayName: identity.name, kind: "agent" },
          credential: caller.kind === "member" && caller.via === "oauth" ? "oauth" : "api_token",
          ...(caller.kind === "member"
            ? {
                onBehalfOf: {
                  principalId: caller.member.id,
                  displayName: caller.member.displayName,
                  kind: "user" as const,
                },
              }
            : {}),
          grants: [],
          ...(worksFor !== null ? { worksFor: { principalId: worksFor.principalId, displayName: worksFor.displayName } } : {}),
          ...(may !== undefined ? { may } : {}),
          note: roleNote(principal, caller),
        },
      };
    },
  };
}

function originOf(publicOrigin: OssMcpDoorOptions["publicOrigin"]): string {
  return typeof publicOrigin === "function" ? publicOrigin() : publicOrigin;
}

export function createOssMcpDoor(opts: OssMcpDoorOptions): OssMcpHandler {
  return async (req: http.IncomingMessage, res: http.ServerResponse, caller: OssCaller): Promise<void> => {
    const posture = caller.kind === "agent" ? "agent" : caller.via === "oauth" ? "oauth" : "pat";
    const serverOpts: McpServerOptions = {
      agentIdentity: writeIdentityFor(caller),
      metricTags: { door: "oss", posture },
      uiBaseUrl: () => {
        const origin = originOf(opts.publicOrigin);
        return origin === "" ? undefined : `${origin.replace(/\/+$/, "")}/`;
      },
    };
    await serveMcpOverHttp(req, res, createOssMcpSurface(opts, caller), serverOpts, {
      name: "mcp.oss.session.opened",
      tags: { posture },
    });
  };
}
