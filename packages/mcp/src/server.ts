// ---------------------------------------------------------------------------
// The DraftMesh MCP tool surface (AGENT-001 reads, AGENT-002 writes).
//
// Phase 4 (peer agents): agents decide when they have what they need.
// approve_doc, rename_doc, delete_doc and rollback_doc (decision-tools.ts) are
// ordinary tools; the host's store decides each call and answers a
// person-only act with `human_required`, which reaches the client intact.
// Share management and sync ops still appear in no tool list. `decide_suggestion`
// is registered ONLY on a door that asserts
// `McpSurface.supportsDecideSuggestion` — the hosted standing-agent surface,
// where the store seam still refuses it unless the document's owner granted
// this agent `allow_decide`, (issue #309) the LOCAL daemon door, where the
// seam refuses it unless the person switched it on for that workspace, and
// (issue #310) the hosted OAuth-on-behalf CONNECTOR, where the seam refuses it
// unless the acting person switched on their own account opt-in.
// (Phase 4) the OSS server door, whose authority is the caller's role and the
// workspace's policy. `McpSurface.decideSuggestionGrantedBy` picks which
// authority the instructions and the description name; it gates nothing.
//
// `request_sign_off` writes an `approval_request` marker naming a person or an
// agent; `approve_doc` records the sign-off itself.
//
// Binding rules enforced here (and pinned by test/server.test.ts):
//   - No git vocabulary anywhere a model can see it — versions are opaque
//     `versionId`s (sync-protocol.md §5).
//   - Tool outputs are the `/v1` wire shapes VERBATIM. Nothing is re-projected,
//     because an agent comparing its view against the web app's must see the
//     same bytes. ONE additive exception: `uiUrl`, the web-UI deep link the
//     agent hands the human (spec: mcp-auto-daemon-design §4). It is added
//     only when the HOST configured a UI base — the local daemon does, the
//     cloud door does not — and is omitted entirely otherwise, so the parity
//     bar still holds field-for-field on everything the routes answer.
//   - The adapter reaches documents only through `McpSurface` + `DocStore`.
//
// Write attribution (AGENT-002, ADR-007 free tier): every write is stamped
// `principalKind:"agent"` + the session's declared agent name through
// `resolveAuthorStamp`'s supplied-author path — existing wire fields, no new
// stamping code. Marker writes never hand the human's session principal to
// the store: even the one patch shape with no author fields (a status-only
// patch, whose commit attribution falls back to the per-call principal) falls
// back to the AGENT session principal built below. Phase 4's approve_doc is
// the exception, by contract (p4-interfaces §7.2): it records the approval as
// `surface.principal()`, exactly as `/v1` records it as the caller.
// ---------------------------------------------------------------------------

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { advertisedTool } from "./advertised-schema.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, ReadResourceResult } from "@modelcontextprotocol/sdk/types.js";
import { increment, record } from "@draftmesh/platform/obs/metrics";
import { z } from "zod";
import type { DocError, DocResult, DocStore } from "@draftmesh/engine/docs/doc-store";
import type { MatchPrincipal } from "@draftmesh/engine/docs/marker-query";
import type {
  AddMarkerBody,
  DocPrincipal,
  MarkersQueryParams,
  PatchMarkerBody,
} from "@draftmesh/engine/docs/doc-store";
import { searchDocs } from "@draftmesh/engine/docs/search";
import {
  decorateDocListPage,
  describeDoc,
  parseDescribeDocRequest,
  parseWorkspaceMapRequest,
  projectDocSection,
  readWorkspaceMap,
} from "@draftmesh/engine/docs/workspace-map";
import type { StoredWorkspaceRoot } from "@draftmesh/engine/docs/workspace-map";
import {
  binaryContentHash,
  saveBodyHash,
  textContentHash,
} from "@draftmesh/engine/docs/content-hash";
import { saveOrphanedMarkersField } from "@draftmesh/engine/docs/read-result";
import type { ReanchoredMarker } from "@draftmesh/engine/docs/table-row-reanchor";
import { planSectionWrite } from "@draftmesh/engine/docs/section-write";
import { checkWholeSaveMarkerPreservation } from "@draftmesh/engine/docs/marker-preservation";
import { planTextEdits } from "@draftmesh/engine/docs/text-edits";
import type { ChunkUploadStore } from "./chunk-upload.js";
import { maxDocBytesForPath } from "@draftmesh/contracts";
import {
  planAddMarkerRebase,
  planPatchMarkerRebase,
  rebasedPatchIsEnvelopeOnly,
} from "@draftmesh/engine/docs/stale-rebase";
import { warmAnchoredBlocks } from "@draftmesh/engine/docs/anchored-block";
import {
  AGENT_SEARCH_DEFAULT_LIMIT,
  compactDocListPage,
  compactSearchPage,
  compactWorkspaceRow,
  presentWorkspaceList,
  projectDocPage,
} from "./read-projection.js";
import { detectEmbeddedQuestions } from "@draftmesh/engine/docs/question-detect";
import { QUESTION_OPTIONS_MAX, QUESTION_OPTION_MAX_CHARS } from "@draftmesh/engine/docs/marker-ops";
import { hasExtractor, isPointerFormat, runExtraction } from "@draftmesh/engine/docs/extract";
import { referencedAssetPaths } from "@draftmesh/engine/docs/referenced-assets";
import type {
  Annotation,
  PrincipalRef,
  SearchRequestBody,
  WorkspaceMapFacts,
  WorkspaceMapResponse,
  WorkspaceSummary,
} from "@draftmesh/contracts";
import {
  assetContentTypeForPath,
  buildDeepLinkHref,
  buildWorkspaceDeepLinkHref,
  composeChoiceAnswer,
  docFormatForPath,
  errorSpec,
  formatDescriptorForPath,
  isSafeStoredPath,
  isSyncableAssetPath,
  isWritableAssetPath,
  normalizeRejectReason,
  supportsMarkers,
} from "@draftmesh/contracts";
import {
  decideRequirementsHint,
  toErrorEnvelope,
  staleFactsOf,
  toWriteErrorEnvelope,
  withDecideRequirements,
} from "./errors.js";
import type { WriteErrorContext } from "./errors.js";
import { resolveAgentIdentity } from "./identity.js";
import type { AgentIdentity } from "./identity.js";
import type { DecideSuggestionAuthority, McpMentionableRoster, McpSurface } from "./surface.js";
import { createDecisionToolHandlers } from "./decision-tools.js";
import { needsResolution, resolveRefs, storeUnresolved, withUnresolvedMentions } from "./mentions.js";
import { notifiedCandidates, notifiedFor, withNotified } from "./notified.js";
import type { UnresolvedMention } from "./mentions.js";

import { createToolDefinitions, INBOX_DEFAULT_LIMIT, isToolAvailable } from "./registry.js";
import { readInboxPage } from "./inbox.js";
import { createServerInstructions } from "./instructions.js";
import { nameWhatWasNotFound } from "./not-found.js";
import type { MentionRefArg, ToolDescriptor, ToolName } from "./registry.js";

// #1248: moved to not-found.ts so the hosted CLI shares it; kept exported here.
export { nameWhatWasNotFound };

/** Ids of the markers a save re-anchored (issue #1295), never also reported orphaned. */
function reanchoredIds(value: { reanchoredMarkers?: ReanchoredMarker[] }): string[] {
  return (value.reanchoredMarkers ?? []).map((m) => m.markerId);
}

async function successfulDirectRead<T>(
  store: DocStore,
  path: string,
  versionId: string,
  value: T
): Promise<{ ok: true; value: T }> {
  try {
    await store.recordRead?.(path, versionId);
  } catch {
    // The hosted observer already catches its sink, but keep a malformed
    // optional implementation from turning a successful read into an error.
    increment("audit.write_failed", { action: "doc.read" });
  }
  return { ok: true, value };
}

export {
  MCP_READ_TOOL_NAMES,
  MCP_WRITE_TOOL_NAMES,
  MCP_DECIDE_TOOL_NAMES,
  MCP_DIAGNOSTIC_TOOL_NAMES,
  MCP_WORKSPACE_TOOL_NAMES,
  MCP_IDENTITY_TOOL_NAMES,
  MCP_TOOL_NAMES,
} from "./registry.js";

/** SDK validates before dispatch; preserve each handler's inferred schema type. */
export type ToolHandler = (args: unknown) => Promise<CallToolResult>;
function defineToolHandler<Schema extends z.ZodType>(
  _schema: Schema,
  handler: (args: z.output<Schema>) => Promise<CallToolResult>
): ToolHandler {
  return (args) => handler(args as z.output<Schema>);
}

/** The MCP protocol revision this package is written against (wire-contract NFR). */
export const MCP_PROTOCOL_VERSION = "2025-11-25";

/** Mirrors the daemon's parseListQuery bounds so paging behaves identically. */
const DEFAULT_PAGE_SIZE = 100;

/**
 * The workspace map as an MCP RESOURCE (issue #246, slice 7a) — the same
 * markdown `read_workspace_map` serves with its defaults, addressable by URI
 * so a harness that offers resources as attachable context can offer "the
 * map of workspace X" without a tool call. Registered on EVERY door: it needs
 * only the surface, exactly as the tool does, and resolves the store
 * workspace-grained through the same `resolveDocStore`, so authorization is
 * the store's own and a document-scoped grant fails closed here too.
 *
 * Two templates, one per scope shape. The scoped form takes a folder (its
 * listing) or a document path (its heading outline), as the tool's `path`
 * does; no other tool option is expressible as a URI — depth, json and
 * changedSince stay on the tool. `resources/list` enumerates the caller's
 * workspaces under the ROOT template only (scopes are unbounded), one entry
 * per workspace named by its path — and only the workspaces whose map this
 * caller can actually read (issue #280): a listed URI must read. No prompts
 * are registered.
 */
export const MCP_WORKSPACE_MAP_RESOURCE_TEMPLATE = "draftmesh://workspaces/{workspaceId}/map";
export const MCP_WORKSPACE_MAP_SCOPE_RESOURCE_TEMPLATE =
  "draftmesh://workspaces/{workspaceId}/map/{+path}";
export const MCP_RESOURCE_NAMES = ["workspace_map", "workspace_map_scope"] as const;

/** The `resources/list` entry URI of a workspace's map; `path` scopes it. */
export function workspaceMapResourceUri(workspaceId: string, path?: string): string {
  const root = `draftmesh://workspaces/${encodeURIComponent(workspaceId)}/map`;
  if (path === undefined || path === "") return root;
  // Reserved expansion (`{+path}`): '/' stays a separator, everything else
  // that cannot ride in a URI path is percent-encoded — the inverse of the
  // decode the read side applies.
  return `${root}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** Rebuilds each ref key-by-key so an explicitly-undefined optional never reaches the wire. */
function toMentionRefs(refs: MentionRefArg[]): PrincipalRef[] {
  return refs.map((ref) => ({
    name: ref.name,
    ...("groupId" in ref
      ? { groupId: ref.groupId }
      : {
          ...(ref.principalId !== undefined ? { principalId: ref.principalId } : {}),
          ...(ref.principalKind !== undefined ? { principalKind: ref.principalKind } : {}),
        }),
  }));
}

const QUESTION_MAX_OPTIONS = QUESTION_OPTIONS_MAX;
const QUESTION_MAX_OPTION_CHARS = QUESTION_OPTION_MAX_CHARS;

/**
 * The question payload the engine will accept, or the `bad_request` the engine
 * would answer. De-duplicates choices and drops blanks (D1), so an agent that
 * repeats a label gets the list it meant rather than a refusal.
 *
 * The order of operations is `computeAddMarker`'s, deliberately: trim, drop
 * blanks, per-choice length, collapse duplicates, THEN count. Reordering it
 * here would make the door and the engine disagree about which asks are valid
 * — e.g. nine choices of which two are the same would pass one and not the
 * other. The prompt is passed through UNTRIMMED for the same reason: the
 * engine treats the trim as the emptiness test, not a rewrite of what somebody
 * wrote, so `ask_question` must not silently store different bytes than a raw
 * POST of the same ask.
 */
function validateQuestionAsk(
  prompt: string,
  options: readonly string[] | undefined
): { ok: true; value: { prompt: string; options?: string[] } } | { ok: false; error: DocError } {
  if (prompt.trim() === "") {
    return {
      ok: false,
      error: {
        code: "bad_request",
        detail: "A question needs a prompt — `prompt` was empty after trimming.",
      },
    };
  }
  if (options === undefined) return { ok: true, value: { prompt } };
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of options) {
    const choice = raw.trim();
    if (choice === "") continue;
    if (choice.length > QUESTION_MAX_OPTION_CHARS) {
      return {
        ok: false,
        error: {
          code: "bad_request",
          detail: `Each choice must be at most ${QUESTION_MAX_OPTION_CHARS} characters.`,
        },
      };
    }
    if (seen.has(choice)) continue;
    seen.add(choice);
    kept.push(choice);
  }
  if (kept.length > QUESTION_MAX_OPTIONS) {
    return {
      ok: false,
      error: {
        code: "bad_request",
        detail: `A question may offer at most ${QUESTION_MAX_OPTIONS} choices; ${kept.length} were given.`,
      },
    };
  }
  return {
    ok: true,
    value: { prompt, ...(kept.length > 0 ? { options: kept } : {}) },
  };
}

function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

/**
 * #1181 D4: the SDK answers an unregistered name with "Tool X not found",
 * which cannot tell an agent whether the tool exists elsewhere. Say which.
 */
export function describeUnknownTool(message: string, known: ReadonlySet<string>): string {
  // McpError prefixes its text: "MCP error -32602: Tool X not found".
  const match = /^(?:MCP error -?\d+: )?Tool (\S+) not found$/.exec(message);
  if (match === null) return message;
  const name = match[1]!;
  return known.has(name)
    ? `\`${name}\` is a DraftMesh tool this door does not offer to this connection. tools/list names the tools it offers.`
    : `\`${name}\` is not a DraftMesh tool. tools/list names the tools this door offers.`;
}

/**
 * Issue #449: a capability refusal on decide_suggestion names this door's
 * second requirement. Phase 4: on a role-policy door there is no second
 * authority to name — the role and the policy decide, and a person-only
 * decision is `human_required` — so the refusal passes through as the store
 * said it. Exhaustive over the authority union.
 */
function decideRefusal(error: DocError, authority: DecideSuggestionAuthority): DocError {
  switch (authority) {
    case "role-policy":
      return error;
    case "document-owner":
    case "workspace-switch":
    case "user-opt-in":
      return withDecideRequirements(error, authority);
  }
}

function errorResult(error: DocError): CallToolResult {
  const envelope = toErrorEnvelope(error);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(envelope) }],
  };
}

/**
 * The JSON-RPC code for a refused `resources/read` (issue #440). Only a 5xx is
 * `InternalError`: a refusal — `forbidden` with its reason, `unauthorized`,
 * `gone`, `rate_limited` — is the server working as designed, and reporting it
 * as -32603 told a hosted agent the host had crashed when its grant simply
 * does not reach a workspace map. What the caller can fix in the URI
 * (`bad_request`, `not_found`) stays InvalidParams, as the SDK's own
 * "resource not found" is; every other 4xx is InvalidRequest. The envelope in
 * `data` is what carries the reason either way.
 */
function resourceErrorCode(error: DocError): number {
  if (error.code === "bad_request" || error.code === "not_found") return ErrorCode.InvalidParams;
  return errorSpec(error.code).status < 500 ? ErrorCode.InvalidRequest : ErrorCode.InternalError;
}

/**
 * The resource-side failure: a `resources/read` has no `isError` result shape,
 * so a refusal travels as the JSON-RPC error the SDK forwards — with the SAME
 * `{code, action, message, retryable}` envelope every tool answers, carried
 * verbatim in `data`, and the envelope's own sentence as the message. The
 * JSON-RPC code is the coarse layer only — see `resourceErrorCode`.
 */
function resourceError(error: DocError): McpError {
  const envelope = toErrorEnvelope(error);
  return new McpError(resourceErrorCode(error), envelope.message, envelope);
}

/**
 * The resource counterpart of `runTool`: same throw guard (an unexpected throw
 * still reaches the caller as the shared envelope, never a raw message), same
 * outcome bucketing, its own counter (`mcp.resource.read`) so a dashboard can
 * tell a resource read from the tool call it mirrors.
 */
async function runResource<T>(
  name: string,
  ctx: ToolContext,
  fn: () => Promise<DocResult<T>>,
  render: (value: T) => ReadResourceResult
): Promise<ReadResourceResult> {
  const { tags } = ctx;
  const startedAt = Date.now();
  let outcome = "ok";
  try {
    let result: DocResult<T>;
    try {
      result = await fn();
    } catch {
      result = { ok: false, error: { code: "server_error" } };
    }
    if (result.ok) return render(result.value);
    outcome = outcomeBucket(result.error);
    if (outcome === "denied") increment("mcp.resource.denied", { ...tags, resource: name });
    throw resourceError(result.error);
  } finally {
    increment("mcp.resource.read", { ...tags, resource: name, outcome });
    record("mcp.resource.duration_ms", Date.now() - startedAt, { ...tags, resource: name });
  }
}

function writeErrorResult(
  error: DocError,
  errorHint?: (error: DocError) => string,
  context?: WriteErrorContext
): CallToolResult {
  // #1582: the base the caller sent, for the unknown-base copy.
  const envelope = toWriteErrorEnvelope(error, context);
  // A tool-specific move, in tool vocabulary, appended the way the staleness
  // protocol is: the gate that refused says what happened, the door that
  // knows the tool names says what to do next (issue #283).
  if (errorHint !== undefined) envelope.message += errorHint(error);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(envelope) }],
  };
}

/**
 * Observability NFR: tool name + outcome bucket + duration. Never a document
 * path, never content, never the daemon token.
 */
function outcomeBucket(error: DocError): string {
  return error.code === "forbidden" || error.code === "unauthorized" ? "denied" : "error";
}

/**
 * Constant per-session tags merged into every tool counter — the door the call
 * came through, and (hosted) the auth posture. Bounded, low-cardinality values
 * supplied by the HOST, never by anything a client sends: the agent NAME is
 * deliberately never a tag (unbounded user-shaped text).
 */
type MetricTags = Record<string, string>;

/**
 * `render` maps a SUCCESSFUL value to the wire result; the default is the
 * one-JSON-text-block shape every tool answers with. Only a tool whose answer
 * is not JSON-shaped (`read_asset`, which carries an MCP image block) supplies
 * one — the failure branches, the throw guard and the metrics below are the
 * same for every tool by construction, which is why this is a parameter and
 * not a second runner.
 *
 * Two overloads rather than one generic signature: the JSON tools return
 * heterogeneous `DocResult` shapes from one body (a pass-through failure, a
 * projected envelope, the store's own value), which only unify under
 * `DocResult<unknown>`; a rendering tool needs `T` inferred so `render` is
 * typed against exactly what `fn` produced.
 */
/**
 * Per-session constants every runner needs: the metric tags.
 */
interface ToolContext {
  tags: MetricTags;
}

function runTool(
  name: string,
  ctx: ToolContext,
  fn: () => Promise<DocResult<unknown>>
): Promise<CallToolResult>;
function runTool<T>(
  name: string,
  ctx: ToolContext,
  fn: () => Promise<DocResult<T>>,
  render: (value: T) => CallToolResult
): Promise<CallToolResult>;
async function runTool<T>(
  name: string,
  ctx: ToolContext,
  fn: () => Promise<DocResult<T>>,
  render: (value: T) => CallToolResult = jsonResult
): Promise<CallToolResult> {
  const { tags } = ctx;
  const startedAt = Date.now();
  let outcome = "ok";
  try {
    const result = await fn();
    if (result.ok) return render(result.value);
    outcome = outcomeBucket(result.error);
    if (outcome === "denied") increment("mcp.tool.denied", { ...tags, tool: name });
    return errorResult(result.error);
  } catch {
    // An unexpected throw must still reach the agent as the shared envelope —
    // letting it propagate would produce a tool error carrying a raw internal
    // message (potentially a filesystem path) and no {code, action, retryable}.
    // Mirrors the /v1 routes' server_error catch paths.
    outcome = "error";
    return errorResult({ code: "server_error" });
  } finally {
    increment("mcp.tool.called", { ...tags, tool: name, outcome });
    record("mcp.tool.duration_ms", Date.now() - startedAt, { ...tags, tool: name });
  }
}

/**
 * The write counterpart: same envelope discipline plus the story's
 * observability NFR (`mcp.write.attempt` / `mcp.write.result` — tool + outcome
 * bucket only; never content, and never the agent NAME, which is unbounded
 * user-shaped text and would blow telemetry cardinality). Staleness failures
 * get the mechanical re-read guidance via toWriteErrorEnvelope.
 */
async function runWriteTool(
  name: string,
  ctx: ToolContext,
  fn: () => Promise<DocResult<unknown>>,
  errorHint?: (error: DocError) => string,
  context?: WriteErrorContext
): Promise<CallToolResult> {
  const { tags } = ctx;
  const startedAt = Date.now();
  increment("mcp.write.attempt", { ...tags, tool: name });
  let outcome = "ok";
  try {
    const result = await fn();
    if (result.ok) return jsonResult(result.value);
    outcome = outcomeBucket(result.error);
    if (outcome === "denied") increment("mcp.tool.denied", { ...tags, tool: name });
    return writeErrorResult(result.error, errorHint, context);
  } catch {
    outcome = "error";
    return writeErrorResult({ code: "server_error" });
  } finally {
    increment("mcp.write.result", { ...tags, tool: name, outcome });
    increment("mcp.tool.called", { ...tags, tool: name, outcome });
    record("mcp.tool.duration_ms", Date.now() - startedAt, { ...tags, tool: name });
  }
}

export interface McpServerInfo {
  name: string;
  version: string;
}

export interface McpServerOptions {
  /** Process-owned staging, bound by the host to authenticated authority. */
  chunkUploads?: {
    store: ChunkUploadStore;
    principalKey: string;
    authorityKey: string;
    maxDocumentBytes: number;
  };
  /**
   * The session's explicitly declared agent name (already decoded/sanitized by
   * the host — the daemon reads it off the x-draftmesh-agent header, the shim
   * off --agent-name / DRAFTMESH_AGENT_NAME). Absent → the identity falls back
   * to the MCP client info from `initialize`, then to the generic "MCP agent".
   */
  declaredAgentName?: string;
  /**
   * The session's AUTHENTICATED agent identity (AGENT-004 hosted door).
   *
   * On the local door identity is DECLARED (ADR-007 free tier) and derived
   * here from a header/client info, with a `agent-<slug>` principal id that
   * exists nowhere but in the stamp. On the hosted door the credential IS the
   * identity: the registry minted a real `principal` row, and its ULID is what
   * audit rows, access review, and AGENT-005's governance views key on. So a
   * host that has authenticated the agent supplies the identity outright, and
   * it WINS over both fallbacks — a request that authenticated as agent X can
   * never stamp itself as anything else, whatever header it also sent.
   *
   * Kind-by-credential (ADR-016 §3b) is exactly this field: the door does not
   * ask who the caller is, it already knows.
   */
  agentIdentity?: AgentIdentity;
  /**
   * Constant tags merged into every tool counter, so one series answers "which
   * door / which auth posture" (the hosted door passes
   * `{ door: "cloud", posture: "agent_credential" }`).
   *
   * A TAG rather than a parallel `mcp.cloud.tool.*` metric name: the tool +
   * outcome buckets are identical on both doors, and splitting the series would
   * make every existing dashboard silently door-blind. Host-supplied and
   * low-cardinality by construction — no client input reaches this.
   */
  metricTags?: Record<string, string>;
  /**
   * Base URL of the web UI this door's documents can be opened in, e.g.
   * `http://127.0.0.1:<port>/` — the source of every `uiUrl` field below.
   *
   * A GETTER, because the local daemon composes its MCP mount before it
   * listens: the port only exists after `startDaemonHost`, so a resolved
   * string here would always be the pre-listen value. Returning `undefined`
   * (not yet listening, or a host with no UI to point at) omits `uiUrl`
   * entirely rather than emitting a broken link.
   *
   * The hosted door supplies a CONSTANT closure over its configured public
   * origin (epic #383 T3.1, which closed the spec Decisions #3 deferral that
   * once left it with no base at all); a host with no origin configured still
   * supplies no getter, and its results carry no `uiUrl`.
   */
  uiBaseUrl?: () => string | undefined;
}

/** Reads the door's mentionable roster for one document, or null (issue #1167). */
type RosterReader = (ws: string, path: string) => Promise<McpMentionableRoster | null>;

/**
 * The write-path session principal: the AGENT, never the human. DocPrincipal's
 * kind is hard-typed "user" (the seam's rule is that agent-ness rides the
 * per-op author fields, which every tool below supplies), so this principal
 * only ever surfaces through the one shape with no author fields — a
 * status-only patch, where it becomes the COMMIT author. The email domain is
 * the established agent hint (`@draftmesh.agent`, IDENT-005), so history
 * attribution stays honest there too.
 */
function agentWritePrincipal(identity: AgentIdentity): DocPrincipal {
  return {
    principalId: identity.principalId,
    displayName: identity.name,
    email: `${identity.principalId}@draftmesh.agent`,
    principalKind: "user",
  };
}

export function createDraftmeshMcpServer(
  surface: McpSurface,
  info: McpServerInfo,
  opts: McpServerOptions = {}
): McpServer {
  const server = new McpServer(
    { name: info.name, version: info.version },
    {
      instructions: createServerInstructions(surface, opts.uiBaseUrl !== undefined),
    }
  );

  /**
   * Resolved PER CALL, not at construction: over stdio (and in-memory tests)
   * the client info only exists after `initialize`, which is later than
   * construction. Total — always yields a usable identity.
   */
  const metricTags: MetricTags = opts.metricTags ?? {};
  const toolCtx: ToolContext = { tags: metricTags };

  /**
   * The `uiUrl` fragment merged into a tool result — `{}` when this door has
   * no UI base, which is what makes the field ABSENT rather than `undefined`
   * (an omitted key is what keeps the /v1 parity assertions honest).
   *
   * Resolved per call, like `writeIdentity`: the base is only knowable once
   * the host is listening. Both minters live in @draftmesh/contracts, so no
   * link is ever assembled here by hand.
   */
  const uiLink = (
    link: { ws: string; docPath: string; marker?: string } | { ws: string }
  ): { uiUrl: string } | Record<string, never> => {
    const base = opts.uiBaseUrl?.();
    if (base === undefined || base === "") return {};
    if (!("docPath" in link)) return { uiUrl: buildWorkspaceDeepLinkHref(base, link.ws) };
    return {
      uiUrl: buildDeepLinkHref(base, {
        ws: link.ws,
        docPath: link.docPath,
        section: null,
        ...(link.marker !== undefined ? { marker: link.marker } : {}),
      }),
    };
  };

  const writeIdentity = (): AgentIdentity =>
    // An authenticated identity short-circuits the declaration chain entirely
    // (see McpServerOptions.agentIdentity): on the hosted door the credential
    // already answered "who is this", and a declared name must not be able to
    // override it.
    opts.agentIdentity ??
    resolveAgentIdentity(opts.declaredAgentName, server.server.getClientVersion());

  /** The supplied-author wire fields every marker/save write carries. */
  const authorFields = (
    identity: AgentIdentity
  ): { author: string; principalKind: "agent"; principalId: string } => ({
    author: identity.name,
    principalKind: "agent",
    principalId: identity.principalId,
  });

  /**
   * The marker-writing tools' shared tail: the deep link points at the
   * marker the STORE just created or patched (`marker.id`), never at anything
   * the caller sent (#1181 brought reply, answer and status into line). A failed write passes through untouched.
   */
  const withMarkerUiLink = (
    ws: string,
    docPath: string,
    written: DocResult<{ marker: { id: string }; versionId: string }>
  ): DocResult<unknown> =>
    written.ok
      ? {
          ok: true,
          value: {
            ...written.value,
            ...uiLink({ ws, docPath, marker: written.value.marker.id }),
          },
        }
      : written;

  /**
   * #587 D2/D3 (specs/mcp-long-doc-editing-design.md): a marker write whose
   * base went stale is retried ONCE against the version the door has just
   * read — but only when the write's meaning provably does not depend on which
   * of the two versions it lands in (engine/docs/stale-rebase.ts decides). The
   * retry is an ordinary write through the same per-document gate with a base
   * the door just read, so nothing is relaxed: a second 412 is returned
   * untouched (no loop), and anything the plan refuses answers the original
   * 412. A success says so with `rebasedFrom: <the agent's base>`.
   *
   * The two internal reads are NOT direct reads: `recordRead` is never called
   * for them (they return nothing to the caller).
   */
  const readBaseAndNow = async (
    store: DocStore,
    path: string,
    baseVersionId: string
  ): Promise<{ base: string; now: string; versionId: string } | null> => {
    const now = await store.read(path);
    if (!now.ok || now.value.encoding !== "text") return null;
    // The 412 was not staleness this door can repair (the base IS current).
    if (now.value.versionId === baseVersionId) return null;
    const prior = await store.readVersion(path, baseVersionId);
    if (!prior.ok || prior.value.encoding !== "text") return null;
    return { base: prior.value.content, now: now.value.content, versionId: now.value.versionId };
  };

  type MarkerWrite = DocResult<{ marker: Annotation; versionId: string; rebasedFrom?: string }>;

  const isStale = (result: MarkerWrite): boolean =>
    !result.ok && result.error.code === "precondition_failed";

  /** D2: add_comment / ask_question / suggest_edit. */
  const rebaseAddMarker = async (
    tool: ToolName,
    store: DocStore,
    path: string,
    body: AddMarkerBody,
    principal: DocPrincipal
  ): Promise<MarkerWrite> => {
    const first = await store.addMarker(path, body, principal);
    if (!isStale(first)) return first;
    const versions = await readBaseAndNow(store, path, body.baseVersionId);
    if (versions === null) return first;
    const plan = planAddMarkerRebase(versions.base, versions.now, body.anchor.quote);
    if (!plan.ok) {
      // A quote that is merely GONE in one version (count 0 there) is not a
      // uniqueness problem: the ordinary re-read recipe is the honest answer.
      const unique = plan.occurrences <= 1;
      increment("mcp.write.rebase_refused", {
        ...metricTags,
        tool,
        reason: unique ? "anchor_missing" : "anchor_not_unique",
      });
      if (unique) return first;
      return {
        ok: false,
        error: {
          code: "precondition_failed",
          detail: `anchor_not_unique: the quote occurs ${plan.occurrences} times at your base or now`,
          // #1582: the store's refusal this replaces knew why, where the
          // workspace is now and who moved the document; keep that.
          ...(first.ok ? {} : staleFactsOf(first.error)),
        },
      };
    }
    const retry = await store.addMarker(
      path,
      {
        ...body,
        baseVersionId: versions.versionId,
        anchor: { quote: body.anchor.quote, spliceByteOffset: plan.spliceByteOffset },
      },
      principal
    );
    if (!retry.ok) return retry;
    increment("mcp.write.rebased", { ...metricTags, tool });
    return { ok: true, value: { ...retry.value, rebasedFrom: body.baseVersionId } };
  };

  /**
   * D3: reply_to_marker / answer_question / set_marker_status.
   */
  const rebasePatchMarker = async (
    tool: ToolName,
    store: DocStore,
    path: string,
    markerId: string,
    body: PatchMarkerBody,
    principal: DocPrincipal
  ): Promise<MarkerWrite> => {
    const first = await store.patchMarker(path, markerId, body, principal);
    if (!isStale(first)) return first;
    const versions = await readBaseAndNow(store, path, body.baseVersionId);
    if (versions === null) return first;
    // #1642: the probe below re-stamps a reply over `now`; parse it off the loop.
    await warmAnchoredBlocks(path, versions.now, { forWrite: true });
    const plan = planPatchMarkerRebase(versions.base, versions.now, markerId, path);
    if (!plan.ok) {
      increment("mcp.write.rebase_refused", { ...metricTags, tool, reason: plan.reason });
      return first;
    }
    const rebasedBody: PatchMarkerBody = { ...body, baseVersionId: versions.versionId };
    // Belt and braces: the patch the agent actually asked for, computed over
    // exactly the bytes the retry's CAS will admit, must change nothing but
    // the target's own envelope. Refused before any write otherwise.
    if (!rebasedPatchIsEnvelopeOnly(versions.now, markerId, rebasedBody, path)) {
      increment("mcp.write.rebase_refused", { ...metricTags, tool, reason: "occurrence_moved" });
      return first;
    }
    const retry = await store.patchMarker(path, markerId, rebasedBody, principal);
    if (!retry.ok) return retry;
    increment("mcp.write.rebased", { ...metricTags, tool });
    return { ok: true, value: { ...retry.value, rebasedFrom: body.baseVersionId } };
  };

  /**
   * Read the workspace's mentionable roster, or null when this door has none
   * scoped to the write document. A FAILING roster
   * is null too — resolution is a courtesy on top of the write, and must never
   * turn a successful write into an error.
   */
  const roster = async (ws: string, path: string): Promise<McpMentionableRoster | null> => {
    if (surface.mentionables === undefined) return null;
    try {
      const result = await surface.mentionables(ws, path);
      return result.ok ? result.value : null;
    } catch {
      return null;
    }
  };

  /**
   * Stamp name-only refs from the roster where one answers, and report the
   * rest (issue #106). Group refs are resolved by construction and are never
   * reported.
   */
  const resolveRefsForWrite = async (
    ws: string,
    path: string,
    refs: readonly PrincipalRef[],
    readRoster: RosterReader = roster
  ): Promise<{ refs: PrincipalRef[]; unresolved: UnresolvedMention[] }> =>
    // No lookup when nothing here could use one: every ordinary write carries
    // no mentions at all, and a roster read is a real query on a host that
    // wires one. `resolveRefs(refs, null)` is the identity on such a list.
    resolveRefs(refs, needsResolution(refs) ? await readRoster(ws, path) : null);

  /**
   * Issue #1167: a roster reader memoized for ONE tool call, keyed `ws\0path`,
   * so a handler that resolves refs and then reports `notified` (or, like
   * request_sign_off, reads the roster for its own reasons) pays one read.
   * Created per handler invocation — never shared across calls, since the
   * roster is per-request authority on the hosted door.
   */
  const rosterReader = (): RosterReader => {
    const cache = new Map<string, Promise<McpMentionableRoster | null>>();
    return (ws, path) => {
      const key = `${ws}\0${path}`;
      let hit = cache.get(key);
      if (hit === undefined) {
        hit = roster(ws, path);
        cache.set(key, hit);
      }
      return hit;
    };
  };

  /**
   * Issue #1167 (plan D8): add `notified` + `notifiedNote` to a successful
   * marker write — the roster people who will see it in DraftMesh. Absent on a
   * door with no roster seam and when the roster read fails; `[]` when the
   * write named no one it could reach. Never touches an error result, and
   * never turns a successful write into one.
   *
   * hosted-client.ts (the CLI's hosted mode) does not emit this field: a
   * personal API token cannot reach `/mentionables`, so it has no roster.
   */
  const withNotifiedResult = async (
    written: DocResult<unknown>,
    tool: "add" | "reply" | "answer",
    ws: string,
    path: string,
    identity: AgentIdentity,
    readRoster: RosterReader
  ): Promise<DocResult<unknown>> => {
    if (!written.ok || surface.mentionables === undefined) return written;
    const candidates = notifiedCandidates({ written: written.value, tool });
    if (candidates.length === 0) return { ok: true, value: withNotified(written.value, []) };
    const people = await readRoster(ws, path);
    if (people === null) return written;
    return {
      ok: true,
      value: withNotified(
        written.value,
        notifiedFor(candidates, {
          actorPrincipalId: agentWritePrincipal(identity).principalId,
          roster: people,
        })
      ),
    };
  };

  /**
   * Merge `unresolvedMentions` + its note into a successful write's value.
   * The store may report names of its own (issue #944 D2: a local write that
   * stored the device's own identity name-only, because its cloud-bound
   * workspace holds no credential); those join this door's list, once each.
   */
  const withUnresolved = (
    written: DocResult<unknown>,
    unresolved: readonly UnresolvedMention[]
  ): DocResult<unknown> => {
    if (!written.ok) return written;
    const fromStore = storeUnresolved(written.value);
    const merged = [...unresolved];
    for (const u of fromStore) {
      if (!merged.some((m) => m.name.toLowerCase() === u.name.toLowerCase())) merged.push(u);
    }
    return { ok: true, value: withUnresolvedMentions(written.value, merged) };
  };

  const definitions = createToolDefinitions(surface);

  const handle_list_people = defineToolHandler(
    definitions.list_people.inputSchema,
    async (args) => runTool("list_people", toolCtx, () => surface.listPeople!(args))
  );

  // The host map cache the LISTING tools may read (issue #246, slice 4). A
  // grant-only door opts out (`decorateListings: false`): its stores refuse
  // enumeration, and the cache — keyed by workspace id, filled by the owner's
  // reads — would otherwise hand a doc-scoped grantee workspace-wide facts.
  // read_workspace_map and describe_doc keep `surface.workspaceMap`: they go
  // through the resolved (pinned) store, which fails closed on its own.
  const listingMap = surface.decorateListings === false ? undefined : surface.workspaceMap;

  const handle_list_workspaces = defineToolHandler(
    definitions.list_workspaces.inputSchema,
    async (args) =>
      runTool("list_workspaces", toolCtx, async () => {
        const listed = await surface.listWorkspaces();
        if (!listed.ok) return listed;
        // Issue #246: the SAME decoration GET /v1/workspaces applies, from
        // the SAME cache — rows gain docCount/entryDoc only where a map is
        // already held. No sweep: listing workspaces reads no document.
        const rows = await presentWorkspaceList(listed.value, listingMap);
        // Issue #999: compact rows unless asked (writesNotice is render-only).
        return { ok: true, value: args.verbose === true ? rows : rows.map(compactWorkspaceRow) };
      })
  );

  // Issue #707 F15: a door that serves the workspace-grained reads on SOME
  // workspaces only (the standing agent door with a '*' grant in one
  // workspace and document grants in another) states it per workspace, and
  // a workspace it does not serve is refused HERE, with the not_found the
  // resolver would answer, without running the audited resolve at all — a
  // resolve on that door writes an authz.denied row for a call that opens
  // nothing.
  // The all-or-nothing `servesWorkspaceMaps: false` keeps its own paths (the
  // tools are unlisted, the listing is skipped, a direct read still reaches
  // the resolver's typed refusal); this is only the per-workspace form.
  const servesMapOn = (workspaceId: string): boolean => surface.servesWorkspaceMap?.(workspaceId) ?? true;
  const resolveWorkspaceGrained = async (
    workspaceId: string,
    scope: { approvedVersionsRead?: true } = {}
  ): Promise<DocResult<DocStore>> =>
    servesMapOn(workspaceId)
      ? surface.resolveDocStore(workspaceId, scope)
      : { ok: false, error: { code: "not_found" } };

  const handle_list_docs = defineToolHandler(
    definitions.list_docs.inputSchema,
    async (args) =>
      runTool("list_docs", toolCtx, async () => {
        // Workspace-grained: no docPath/docOp, which is what keeps a
        // document-scoped share grant from reaching a whole-workspace listing.
        const resolved = await resolveWorkspaceGrained(args.workspaceId);
        if (!resolved.ok) return resolved;
        const page = await resolved.value.list({
          pageSize: args.pageSize ?? DEFAULT_PAGE_SIZE,
          cursor: args.cursor ?? null,
        });
        if (!page.ok) return page;
        // Issue #246: the SAME decoration GET …/docs applies, from the SAME
        // cache — the held map entry's (last known, #448) title. No sweep: a
        // listing reads no document.
        const decorated = await decorateDocListPage(args.workspaceId, page.value, listingMap);
        // Issue #999: path + title by default; sizes and times behind verbose.
        return { ok: true, value: args.verbose === true ? decorated : compactDocListPage(decorated) };
      })
  );

  const handle_read_doc = defineToolHandler(
    definitions.read_doc.inputSchema,
    async (args) =>
      runTool("read_doc", toolCtx, async () => {
        const paging = args.offset !== undefined || args.limit !== undefined;
        if (paging && args.section !== undefined) {
          return { ok: false, error: { code: "bad_request", detail: "Choose offset/limit paging or section, not both." } };
        }
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: "read",
        });
        if (!resolved.ok) return resolved;
        const read = await resolved.value.read(args.path);
        if (!read.ok) return read;
        const success = <T>(value: T) =>
          successfulDirectRead(resolved.value, args.path, read.value.versionId, value);
        if (paging) {
          if (read.value.encoding === "binary" || isPointerFormat(formatDescriptorForPath(args.path)?.format)) {
            return { ok: false, error: { code: "bad_request", detail: "Paging applies to text documents, not binary documents or extracted pointer snapshots." } };
          }
          const projected = projectDocPage(read.value, args.offset, args.limit);
          if (!projected.ok) return projected;
          return success({ ...projected.value, ...uiLink({ ws: args.workspaceId, docPath: args.path }) });
        }
        if (read.value.encoding === "binary") {
          // Bounded metadata, never bytes or base64 (issue #139 D6): tool
          // results are JSON.stringify'd straight into an agent's context
          // window, and a megabyte of base64 there is a denial of usefulness.
          // An agent that genuinely needs the bytes uses the HTTP raw door
          // (`GET …/docs/{path}?raw=1`) with its daemon credentials.
          const envelope = {
            path: read.value.path,
            encoding: "binary" as const,
            byteSize: read.value.byteSize,
            versionId: read.value.versionId,
            contentHash: read.value.contentHash,
            ...uiLink({ ws: args.workspaceId, docPath: args.path }),
          };
          // Issue #142 D5: a host that wired the extraction seam serves
          // extracted text ON the envelope, or says why it cannot
          // (`extractionUnavailable`) — the envelope alone stays a correct,
          // useful answer, so extraction failure never turns a readable doc
          // into a tool error. A host with no seam serves the bare envelope.
          const extraction = surface.extraction;
          if (extraction === undefined) return success(envelope);
          const descriptor = formatDescriptorForPath(args.path);
          const extracted =
            descriptor === undefined
              ? ({ ok: false, reason: "no_extractor" } as const)
              : await runExtraction(
                  extraction,
                  descriptor.format,
                  read.value.bytes,
                  read.value.contentHash,
                  { workspaceId: args.workspaceId, path: args.path }
                );
          if (!extracted.ok) {
            return success({ ...envelope, extractionUnavailable: extracted.reason });
          }
          return success({
            ...envelope,
            extractedText: extracted.value.text,
            ...(extracted.value.title !== undefined
              ? { extractedTitle: extracted.value.title }
              : {}),
            ...(extracted.value.truncated === true
              ? { extractionTruncated: true as const }
              : {}),
          });
        }
        // Issue #147: a TEXT doc whose format has a registered extractor is a
        // POINTER, not prose — a `.gdoc` naming a Google Doc. Its `content`
        // (the pointer JSON) is still returned verbatim, because that is what
        // is on disk and the agent may want the deep link; the referenced
        // document's markdown SNAPSHOT rides alongside it as `extractedText`,
        // the same field name the binary arm uses. Extraction failure is
        // never a tool error here either — `extractionUnavailable` says why,
        // and the pointer stays a correct answer.
        const textExtraction = surface.extraction;
        const textDescriptor = formatDescriptorForPath(args.path);
        if (
          isPointerFormat(textDescriptor?.format) &&
          hasExtractor(textExtraction, textDescriptor?.format)
        ) {
          const envelope = { ...read.value, ...uiLink({ ws: args.workspaceId, docPath: args.path }) };
          if (textExtraction === undefined || textDescriptor === undefined) {
            return success(envelope); // unreachable: hasExtractor gated both
          }
          const extracted = await runExtraction(
            textExtraction,
            textDescriptor.format,
            new TextEncoder().encode(read.value.content),
            read.value.contentHash,
            { workspaceId: args.workspaceId, path: args.path }
          );
          // Issue #232: an agent's read is the agent's "open". Whether the
          // snapshot hit or missed, let the host refresh and warm it in the
          // background — AFTER extraction, so the answer below is decided
          // from what was on disk and never waits on the network. A miss
          // still returns the pointer this time; the next read gets the
          // prose. See McpSurface.warmExtraction.
          try {
            surface.warmExtraction?.({
              workspaceId: args.workspaceId,
              path: args.path,
              content: read.value.content,
            });
          } catch {
            // The seam contract says it must not throw; a tool answer that is
            // already decided must never be lost to background enrichment.
          }
          if (!extracted.ok) {
            return success({ ...envelope, extractionUnavailable: extracted.reason });
          }
          return success({
            ...envelope,
            extractedText: extracted.value.text,
            ...(extracted.value.title !== undefined
              ? { extractedTitle: extracted.value.title }
              : {}),
            ...(extracted.value.truncated === true
              ? { extractionTruncated: true as const }
              : {}),
          });
        }
        if (args.section !== undefined) {
          // Issue #246: one section, resolved on the store's own bytes AFTER
          // the whole-document read and its authorization — a convenience
          // projection, never a scope boundary. Mirrors GET …?section=.
          const projected = projectDocSection(read.value, args.section);
          if (!projected.ok) return projected;
          return success({ ...projected.value, ...uiLink({ ws: args.workspaceId, docPath: args.path }) });
        }
        return success({ ...read.value, ...uiLink({ ws: args.workspaceId, docPath: args.path }) });
      })
  );

  // Issue #246: the progressive-disclosure table of contents. Registered on
  // EVERY door: the map is computed from the caller's own resolved store
  // (list + read, driven from outside the DocStore interface like search),
  // so a doc-scoped grant fails closed inside the store, and the host cache
  // (`surface.workspaceMap`) is an optimization the tool never depends on.
  //
  // Slice 6b: `changedSince` is described per DOOR, the way search_docs
  // describes mode "semantic" — the parameter is in the schema everywhere
  // (one wire shape), but only a host with a change source can serve it, and
  // the description must say which this is rather than teach an agent to
  // read the refusal as a bug.
  const mapFacts = surface.mapFacts?.bind(surface);

  /**
   * The ONE map read both the tool and the resources below make: the shared
   * parser, then the store resolved workspace-grained (no docPath/docOp, like
   * list_docs and search_docs), then the engine with this door's seams. A
   * resource URI can only express `path`; the tool passes everything.
   */
  const readMap = async (
    workspaceId: string,
    raw: { path?: string; depth?: number; format?: "markdown" | "json"; changedSince?: string }
  ): Promise<DocResult<WorkspaceMapResponse>> => {
    const parsed = parseWorkspaceMapRequest({
      ...(raw.path !== undefined ? { path: raw.path } : {}),
      ...(raw.depth !== undefined ? { depth: raw.depth } : {}),
      ...(raw.format !== undefined ? { format: raw.format } : {}),
      ...(raw.changedSince !== undefined ? { changedSince: raw.changedSince } : {}),
    });
    if (!parsed.ok) {
      return { ok: false, error: { code: "bad_request", detail: parsed.detail } };
    }
    // Issue #1529: the map's facts read the approved skill pin through the
    // strict approval walk, so the map's store is exempt from the history
    // read window; the sweep itself reads only the tip.
    const resolved = await resolveWorkspaceGrained(workspaceId, { approvedVersionsRead: true });
    if (!resolved.ok) return resolved;
    return readWorkspaceMap(resolved.value, parsed.value, {
      workspaceId,
      ...(surface.workspaceMap !== undefined ? { store: surface.workspaceMap } : {}),
      // Slice 3: the host's semantic index, read for a passage where the
      // lead is weak; the /v1 route reads the same one.
      ...(surface.embeddingIndex !== undefined ? { passages: surface.embeddingIndex } : {}),
      // Slice 6b: the host's change source, the /v1 route's own; absent,
      // the engine refuses `changedSince` with the same bad_request.
      ...(surface.workspaceChanges !== undefined ? { changes: surface.workspaceChanges } : {}),
      // #257 D5: the workspace-facts block. The engine calls this back AFTER
      // the sweep — a skill's catalog is derived by that sweep — and renders
      // it at the ROOT scope only; below it, only the owner provenance
      // (issue #1086). Wired here, so the tool and the two map RESOURCES below
      // (which read through this same function) all carry it; absent on a
      // door that supplied no builder, exactly as before #257.
      ...(mapFacts !== undefined
        ? {
            facts: (root: StoredWorkspaceRoot, scope: string): Promise<WorkspaceMapFacts> =>
              mapFacts({ workspaceId, root, store: resolved.value, scope }),
          }
        : {}),
    });
  };

  const handle_read_workspace_map = defineToolHandler(
    definitions.read_workspace_map.inputSchema,
    async (args) =>
      runTool(
        "read_workspace_map",
        toolCtx,
        async () =>
          readMap(args.workspaceId, {
            ...(args.path !== undefined ? { path: args.path } : {}),
            ...(args.depth !== undefined ? { depth: args.depth } : {}),
            ...(args.format !== undefined ? { format: args.format } : {}),
            ...(args.changedSince !== undefined ? { changedSince: args.changedSince } : {}),
          }),
        // The markdown rendering IS the payload an agent wants in its context;
        // wrapping it in JSON would escape every newline and double the tokens.
        // The /v1 route serves the same object with `markdown` as a field —
        // the parity that matters is the VALUE, as read_asset's image block
        // established.
        (value) =>
          value.markdown !== undefined
            ? { content: [{ type: "text", text: value.markdown }] }
            : jsonResult(value)
      )
  );

  // Slice 7a: the same map as a RESOURCE (see MCP_WORKSPACE_MAP_RESOURCE_TEMPLATE).
  // `resources/read` goes through `readMap` above with the tool's defaults —
  // depth 1, markdown — so the bytes are exactly what the tool's text block
  // carries; only `path` is expressible in the URI.
  const mapResourceDescription =
    "The workspace's map (table of contents): every document's title and one-line " +
    "summary, grouped by folder, derived automatically from the documents. The same " +
    "markdown read_workspace_map returns with its defaults.";
  const mapResourceText = (uri: URL, value: WorkspaceMapResponse): ReadResourceResult => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: value.markdown ?? "" }],
  });
  /** A template variable as one string, or null for the shapes a URI cannot mean here. */
  const oneVariable = (value: string | string[] | undefined): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  /** The inverse of `workspaceMapResourceUri`'s encoding; null for bytes no path can hold. */
  const decodeVariable = (value: string): string | null => {
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  };
  const badUri: DocError = { code: "bad_request", detail: "not a workspace map resource URI" };

  server.registerResource(
    MCP_RESOURCE_NAMES[0],
    new ResourceTemplate(MCP_WORKSPACE_MAP_RESOURCE_TEMPLATE, {
      // The caller's own workspaces, one map each, named by the folder the
      // person knows the workspace as. The listing is the surface's — the
      // same list_workspaces answers — so a door that lists fewer offers fewer.
      list: async () => {
        const listedTags = { ...toolCtx.tags, resource: MCP_RESOURCE_NAMES[0] };
        let listed: DocResult<WorkspaceSummary[]>;
        try {
          listed = await surface.listWorkspaces();
        } catch {
          // `runResource`'s throw guard: a listing that THROWS (a cloud host's
          // database refusing a connection) answers the shared server_error
          // envelope, never the SDK's InternalError carrying the raw message.
          // Not an empty list — "you have no workspaces" would be a false
          // answer where the true one is "retry".
          listed = { ok: false, error: { code: "server_error" } };
        }
        if (!listed.ok) {
          const outcome = outcomeBucket(listed.error);
          if (outcome === "denied") increment("mcp.resource.denied", listedTags);
          increment("mcp.resource.listed", { ...listedTags, outcome });
          throw resourceError(listed.error);
        }
        // Issue #280: a listed URI must read. The hosted agent door lists a
        // workspace because the agent holds a grant IN it, while the map is a
        // workspace-grained read that the same door refuses — so the listing
        // used to hand out URIs the very next call denied. Rather than a
        // second statement of who can read a map (which would drift from the
        // first), each candidate is put through the EXACT resolve the read
        // below applies and advertised only when it admits. The store is
        // resolved and discarded, never read: listing still opens no
        // document. One resolve per workspace is accepted for a rare
        // orientation call; a door that refuses them all by construction
        // says so ONCE, up front (`servesWorkspaceMaps: false`) — its resolve
        // is the audited gate, and probing it would write a denial row per
        // workspace for a call that opens nothing — and lists nothing here
        // without a round trip. A probe that THROWS counts as not readable:
        // a workspace whose readability cannot be established is not
        // advertised (fail closed, like the read), and one bad probe neither
        // aborts the listing nor reaches the caller as a raw message.
        const readable =
          surface.servesWorkspaceMaps === false
            ? []
            : await Promise.all(
                listed.value.map(async (workspace) => {
                  // Issue #707 F15: a workspace the door does not serve maps
                  // on is not probed — no audited resolve, no denial row.
                  if (!servesMapOn(workspace.ws)) return null;
                  try {
                    return (await surface.resolveDocStore(workspace.ws, {})).ok ? workspace : null;
                  } catch {
                    increment("mcp.resource.list_probe_threw", toolCtx.tags);
                    return null;
                  }
                })
              );
        increment("mcp.resource.listed", { ...listedTags, outcome: "ok" });
        return {
          resources: readable
            .filter((workspace): workspace is WorkspaceSummary => workspace !== null)
            .map((workspace) => ({
              uri: workspaceMapResourceUri(workspace.ws),
              name: workspace.path,
              description: mapResourceDescription,
              mimeType: "text/markdown",
            })),
        };
      },
    }),
    { title: "Workspace map", description: mapResourceDescription, mimeType: "text/markdown" },
    async (uri, variables) =>
      runResource(
        MCP_RESOURCE_NAMES[0],
        toolCtx,
        async () => {
          const ws = oneVariable(variables["workspaceId"]);
          const workspaceId = ws === null ? null : decodeVariable(ws);
          if (workspaceId === null) return { ok: false, error: badUri };
          return readMap(workspaceId, {});
        },
        (value) => mapResourceText(uri, value)
      )
  );

  server.registerResource(
    MCP_RESOURCE_NAMES[1],
    // No `list`: a folder or document scope is any path in any workspace, and
    // enumerating those would be the map itself. The root entries above are
    // the door in; a harness composes a scope from the template.
    new ResourceTemplate(MCP_WORKSPACE_MAP_SCOPE_RESOURCE_TEMPLATE, { list: undefined }),
    {
      title: "Workspace map, one folder or document",
      description:
        "One folder of the workspace map (its documents, and each subfolder as one line), " +
        "or — for a document path — that document's heading outline with a slug per " +
        "heading, as read_workspace_map's `path` returns.",
      mimeType: "text/markdown",
    },
    async (uri, variables) =>
      runResource(
        MCP_RESOURCE_NAMES[1],
        toolCtx,
        async () => {
          const ws = oneVariable(variables["workspaceId"]);
          const rawPath = oneVariable(variables["path"]);
          const workspaceId = ws === null ? null : decodeVariable(ws);
          const path = rawPath === null ? null : decodeVariable(rawPath);
          if (workspaceId === null || path === null) return { ok: false, error: badUri };
          // The shared parser owns path safety (`../`, absolute) from here.
          return readMap(workspaceId, { path });
        },
        (value) => mapResourceText(uri, value)
      )
  );

  const handle_read_doc_version = defineToolHandler(
    definitions.read_doc_version.inputSchema,
    async (args) =>
      runTool("read_doc_version", toolCtx, async () => {
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: "read_version",
        });
        if (!resolved.ok) return resolved;
        const prior = await resolved.value.readVersion(args.path, args.versionId);
        if (!prior.ok) return prior;
        if (prior.value.encoding === "binary") {
          // Same bounded-metadata rule as read_doc (issue #139 D6).
          return successfulDirectRead(resolved.value, args.path, args.versionId, {
            path: args.path,
            versionId: args.versionId,
            encoding: "binary" as const,
            byteSize: prior.value.bytes.byteLength,
            contentHash: binaryContentHash(prior.value.bytes),
          });
        }
        return successfulDirectRead(resolved.value, args.path, args.versionId, prior.value);
      })
  );

  // -------------------------------------------------------------------------
  // Image assets (issue #167). The agent-door counterpart of the hosts'
  // `GET …/assets/{path}` route (apps/daemon/src/http.ts): same pre-gate, same
  // store seam, same envelope on failure. Always registered — the asset door
  // is a per-WORKSPACE `DocStore` fact (`readAssetBytes` is optional on the
  // seam), resolved per call, and a store without it answers `not_found`
  // exactly as the route does. No `tools/list` boolean could state that
  // truthfully for a session, so none tries (spec D1).
  //
  // Two resolution arms, chosen by the caller's `docPath`:
  //   - none  → WORKSPACE-grained resolve, the route's own rule: whoever the
  //             resolver admits to the workspace reads any image in it.
  //   - given → DOCUMENT-grained resolve on that path, then the asset is
  //             admitted only if the document's owner-authored prose cites it
  //             (`referencedAssetPaths`, the guest surface's allow-list). This
  //             is what makes the tool usable on a per-document grant without
  //             widening it to "every image in the workspace". The list is
  //             only as narrow as the grant's WRITE capability: it is derived
  //             from the document's current content, so an `edit` grantee can
  //             cite — and then read — any workspace image, via an audited,
  //             attributed save (spec §5). A view/comment/suggest grant cannot.
  // -------------------------------------------------------------------------

  const handle_read_asset = defineToolHandler(
    definitions.read_asset.inputSchema,
    async (args) =>
      runTool(
        "read_asset",
        toolCtx,
        async () => {
          // Pre-gate BEFORE any resolve, mirroring the route: a non-image or
          // unsafe path is `not_found` with no store round trip at all, so
          // this door can never be used to probe whether a document exists.
          // The lookup predicate, as the store's `readAssetBytes` (#1494).
          if (!isSafeStoredPath(args.path) || !isSyncableAssetPath(args.path)) {
            return { ok: false, error: { code: "not_found" } };
          }
          const contentType = assetContentTypeForPath(args.path);
          if (contentType === null) {
            // Unreachable behind the predicate above; keeps the predicate/MIME
            // pair honest rather than serving bytes under a guessed type.
            return { ok: false, error: { code: "not_found" } };
          }

          const resolved = await surface.resolveDocStore(
            args.workspaceId,
            args.docPath === undefined || surface.assetReadsAtWorkspaceGrain === true
              ? {}
              : { docPath: args.docPath, docOp: "read" }
          );
          if (!resolved.ok) return resolved;
          const store = resolved.value;

          if (args.docPath !== undefined) {
            const read = await store.read(args.docPath);
            if (!read.ok) return read;
            // A binary-format document cites nothing this scanner understands.
            // The allow-list is derived from the RAW content: the scanner
            // strips markers itself, so comment text (which a grantee may
            // write) can never widen it — only owner-authored prose cites.
            if (read.value.encoding !== "text") {
              return { ok: false, error: { code: "not_found" } };
            }
            if (!referencedAssetPaths(read.value.content, args.docPath).has(args.path)) {
              // not_found, never forbidden: an uncited path is indistinguishable
              // from one that does not exist (the guest surface's rule).
              return { ok: false, error: { code: "not_found" } };
            }
          }

          // Optional seam method: a store that serves only documents has no
          // asset door, and the honest answer is that the asset is not here.
          if (store.readAssetBytes === undefined) {
            return { ok: false, error: { code: "not_found" } };
          }
          const asset = await store.readAssetBytes(args.path);
          if (!asset.ok) return asset;
          return {
            ok: true,
            value: { bytes: asset.value.bytes, contentType, versionId: asset.value.versionId },
          };
        },
        ({ bytes, contentType, versionId }) => ({
          content: [
            // Text block FIRST so `content[0]`-is-text consumers and
            // non-multimodal clients still get a well-formed answer; the image
            // block is the protocol's own base64-plus-type shape, carried once.
            {
              type: "text",
              text: JSON.stringify({
                path: args.path,
                contentType,
                byteSize: bytes.byteLength,
                contentHash: binaryContentHash(bytes),
                // Issue #473 (spec D2): the base an overwrite through save_doc
                // sends. Absent when the store cannot name one.
                ...(versionId !== undefined ? { versionId } : {}),
              }),
            },
            {
              type: "image",
              // byteOffset-aware: a store may hand back a view into a larger
              // buffer, and `Buffer.from(bytes.buffer)` alone would encode it.
              data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
                "base64"
              ),
              mimeType: contentType,
            },
          ],
        })
      )
  );

  const handle_read_history = defineToolHandler(
    definitions.read_history.inputSchema,
    async (args) =>
      runTool("read_history", toolCtx, async () => {
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: "history",
        });
        if (!resolved.ok) return resolved;
        return resolved.value.history(args.path, {
          pageSize: args.pageSize ?? DEFAULT_PAGE_SIZE,
          cursor: args.cursor ?? null,
        });
      })
  );

  const handle_query_markers = defineToolHandler(
    definitions.query_markers.inputSchema,
    async (args) =>
      runTool("query_markers", toolCtx, async () => {
        // Workspace-grained, like list_docs: no docPath/docOp.
        const resolved = await resolveWorkspaceGrained(args.workspaceId);
        if (!resolved.ok) return resolved;
        const query: MarkersQueryParams = {};
        if (args.assignedTo !== undefined) query.assignedTo = args.assignedTo;
        if (args.mentions !== undefined) query.mentions = args.mentions;
        if (args.status !== undefined) query.status = args.status;
        if (args.type !== undefined) query.type = args.type;
        const caller = surface.principal();
        // Issue #449: on the local door "me" is the route caller AND the id
        // this door stamps on the agent's own writes (see the surface flag).
        // `aliases` is the MatchPrincipal widening the engine matcher reads.
        const stamp = surface.meIncludesAgentWriteStamp === true ? writeIdentity().principalId : "";
        const principal: MatchPrincipal =
          stamp !== "" && stamp !== caller.principalId ? { ...caller, aliases: [stamp] } : caller;
        return resolved.value.queryMarkers(query, principal);
      })
  );

  // read_inbox (specs/agent-inbox-on-mcp-design.md): registered only where
  // the surface states its inbox scopes. Each scope resolves exactly as the
  // tool that reads it alone would: a workspace like query_markers (the
  // per-workspace map gate included, so the standing door never runs the
  // audited resolve where it holds only document grants), a document like
  // read_doc. "Me" is query_markers' "me", widened by the host's aliases and
  // by the stamp this door puts on the caller's own writes — but only an
  // AUTHENTICATED stamp: a declared `agent-<slug>` names nobody in particular.
  const inboxScopes = surface.inboxScopes?.bind(surface)!;
  const handle_read_inbox = defineToolHandler(
    definitions.read_inbox.inputSchema,
    async (args) =>
      runTool("read_inbox", toolCtx, () =>
        readInboxPage(args, {
          scopes: inboxScopes,
          // A door that states it serves no workspace-grained read is never
          // asked for one, whatever scope it stated.
          resolveWorkspace: async (workspaceId) =>
            surface.servesWorkspaceMaps === false
              ? { ok: false, error: { code: "not_found" } }
              : resolveWorkspaceGrained(workspaceId),
          resolveDocument: (workspaceId, docPath) =>
            surface.resolveDocStore(workspaceId, { docPath, docOp: "read" }),
          principal: surface.principal(),
          writeStampIds: opts.agentIdentity !== undefined ? [opts.agentIdentity.principalId] : [],
          uiUrl: (ws, docPath, marker) => uiLink({ ws, docPath, marker }).uiUrl,
          defaultLimit: INBOX_DEFAULT_LIMIT,
        })
      )
  );

  // -------------------------------------------------------------------------
  // find_questions (question-markers-design D4) — "what does this document
  // still need decided?" in one call. Two halves, one read:
  //
  //   - the TRACKED questions: `type:"question"` markers already in the file,
  //     counted by status and returned open-first as `openQuestions`;
  //   - the UNTRACKED ones: questions sitting in the PROSE that nobody has
  //     turned into a marker yet, found by the engine's read-only detector.
  //
  // Composed over the DocStore `read`, exactly as the `/v1` route is (D4: "one
  // function over the bytes the read already returned"), so this tool and
  // `GET …/docs/{path}/questions` answer the same fields on both hosts without
  // the adapter reaching past `McpSurface` + `DocStore`. Detection NEVER
  // writes: a candidate becomes a question only when a principal asks it.
  // -------------------------------------------------------------------------
  const handle_find_questions = defineToolHandler(
    definitions.find_questions.inputSchema,
    async (args) =>
      runTool("find_questions", toolCtx, async () => {
        // Read tier — the same gate as reading the document, because that is
        // all this does (D4).
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: "read",
        });
        if (!resolved.ok) return resolved;
        const read = await resolved.value.read(args.path);
        if (!read.ok) return read;
        const link = uiLink({ ws: args.workspaceId, docPath: args.path });
        const empty = {
          versionId: read.value.versionId,
          contentHash: read.value.contentHash,
          open: 0,
          resolved: 0,
          candidates: [],
          truncated: false,
          openQuestions: [],
          ...link,
        };
        // A binary document has no text to scan and no markers to count; a
        // data/pointer format has no markers by contract. Both answer the
        // zero shape, never a refusal (D4) — "this document has no open
        // questions" is a true and useful answer.
        if (read.value.encoding === "binary") return { ok: true, value: empty };
        if (!supportsMarkers(docFormatForPath(args.path))) return { ok: true, value: empty };
        // Counts and `openQuestions` come from ONE array, so they cannot
        // disagree with each other.
        const questions = read.value.markers.filter((marker) => marker.type === "question");
        const openQuestions = questions.filter((marker) => marker.status === "open");
        // Every question marker's anchor — resolved ones included: "tracked
        // once is tracked" (D3), so an answered question does not resurface
        // as an untracked candidate.
        const existingAnchors = questions
          .map((marker) => marker.anchor)
          .filter((quote): quote is string => quote !== undefined);
        const detected = detectEmbeddedQuestions(read.value.content, { existingAnchors });
        return {
          ok: true,
          value: {
            versionId: read.value.versionId,
            contentHash: read.value.contentHash,
            open: openQuestions.length,
            resolved: questions.length - openQuestions.length,
            candidates: detected.candidates,
            truncated: detected.truncated,
            openQuestions,
            ...link,
          },
        };
      })
  );

  // The semantic sentences are conditional on the SURFACE, not hardcoded: a
  // server is built per request over one surface, so the description can — and
  // must — tell the truth about THIS door. Advertising an unavailable mode
  // teaches an agent to read the refusal as a bug; hiding an available one
  // teaches it never to use the mode at all.
  const handle_search_docs = defineToolHandler(
    definitions.search_docs.inputSchema,
    async (args) =>
      runTool("search_docs", toolCtx, async () => {
        // Workspace-grained, like list_docs and query_markers: no docPath/docOp,
        // so a document-scoped grant (and a task-scoped session) gets the same
        // fail-closed not_found it gets from list_docs rather than a search that
        // silently spans the workspace.
        const resolved = await resolveWorkspaceGrained(args.workspaceId);
        if (!resolved.ok) return resolved;
        // Issue #999: this door's default is 10 hits; /v1 keeps the engine's 50.
        const req: SearchRequestBody = {
          query: args.query,
          mode: args.mode,
          limit: args.limit ?? AGENT_SEARCH_DEFAULT_LIMIT,
        };
        // A DocStore is structurally a SearchSweepSource — the sweep drives its
        // own list()/read(), so every scoping decorator still applies. The
        // SearchDeps mirror the /v1 route exactly: the surface's searcher plus
        // the CALL's workspace id (the embedding index is per-workspace).
        const found = await searchDocs(
          resolved.value,
          req,
          surface.semantic !== undefined || surface.extraction !== undefined
            ? {
                workspaceId: args.workspaceId,
                ...(surface.semantic !== undefined ? { semantic: surface.semantic } : {}),
                ...(surface.extraction !== undefined
                  ? { extraction: surface.extraction }
                  : {}),
              }
            : undefined
        );
        if (!found.ok || args.verbose === true) return found;
        return { ok: true, value: compactSearchPage(found.value) };
      })
  );

  // -------------------------------------------------------------------------
  // Write tools (AGENT-002). Each resolves its store DOCUMENT-grained with the
  // same DocOp the corresponding /v1 route uses, stamps the session's agent
  // identity through the existing supplied-author wire fields, and passes the
  // agent write principal — never surface.principal().
  // -------------------------------------------------------------------------

  // JSON docs are data stores: no comments, suggestions, or marker status.
  // Refused here — before any store round trip — with a message that names
  // the alternative, because an agent that only sees "400" will retry.
  // `supportsMarkers` is the single source of truth for this gate; the engine
  // enforces it again at the store layer for every other door.
  const markerFormatGate = (path: string) => {
    const format = docFormatForPath(path);
    if (supportsMarkers(format)) return null;
    // The refusal names the right alternative per format: data and binary
    // documents are edited via save_doc, but a Drive reference points at a
    // document whose discussion lives in Google — steering an agent to
    // rewrite the pointer would be the wrong mental model.
    const detail =
      format === "gref"
        ? "Google Drive reference files don't carry comments, suggestions, or approvals — " +
          "open the referenced document in Google to discuss it, or use a companion .md file."
        : "This document format (data files like .json, binary documents like " +
          ".docx/.xlsx/.pptx) doesn't carry comments, suggestions, or approvals — " +
          "change its content with save_doc instead.";
    return {
      ok: false as const,
      error: { code: "unsupported_format" as const, detail },
    };
  };

  const handle_add_comment = defineToolHandler(
    definitions.add_comment.inputSchema,
    async (args) =>
      runWriteTool("add_comment", toolCtx, async () => {
        const gated = markerFormatGate(args.path);
        if (gated !== null) return gated;
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: definitions.add_comment.docOp,
        });
        if (!resolved.ok) return resolved;
        const identity = writeIdentity();
        const readRoster = rosterReader();
        const mentions = await resolveRefsForWrite(
          args.workspaceId,
          args.path,
          args.mentions === undefined ? [] : toMentionRefs(args.mentions),
          readRoster
        );
        const body: AddMarkerBody = {
          baseVersionId: args.baseVersionId,
          type: "comment",
          anchor: { quote: args.anchor.quote, spliceByteOffset: args.anchor.spliceByteOffset ?? 0 },
          // #1245: with no offset of the agent's own, a quote that is not in
          // the document is refused rather than written above the title.
          ...(args.anchor.spliceByteOffset === undefined ? { requireAnchor: true } : {}),
          payload: { text: args.text },
          ...(args.mentions !== undefined ? { mentions: mentions.refs } : {}),
          ...authorFields(identity),
        };
        return withNotifiedResult(
          withUnresolved(
            withMarkerUiLink(
              args.workspaceId,
              args.path,
              await rebaseAddMarker(
                "add_comment",
                resolved.value,
                args.path,
                body,
                agentWritePrincipal(identity)
              )
            ),
            mentions.unresolved
          ),
          "add",
          args.workspaceId,
          args.path,
          identity,
          readRoster
        );
      }, undefined, { baseVersionId: args.baseVersionId })
  );

  // -------------------------------------------------------------------------
  // ask_question (question-markers-design D1). Modelled on request_sign_off —
  // the other tool that addresses a named human — and deliberately SEPARATE
  // from add_comment: `add_comment` stays comment-only, so an agent that wants
  // an answer has to say so with the verb. That is what makes the ask findable
  // as a question, assignable, and closable, instead of one more comment in a
  // thread nobody counts.
  // -------------------------------------------------------------------------
  const handle_ask_question = defineToolHandler(
    definitions.ask_question.inputSchema,
    async (args) =>
      runWriteTool("ask_question", toolCtx, async () => {
        const gated = markerFormatGate(args.path);
        if (gated !== null) return gated;
        // Validated BEFORE the store round trip, with the engine's own rules
        // and the engine's own error code — an agent that sees `bad_request`
        // with this detail knows to fix the ask, not to retry it.
        const payload = validateQuestionAsk(args.prompt, args.options);
        if (!payload.ok) return payload;
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          // MARKER_POST_SCOPE.question === "marker_comment" (apps/daemon/src/http.ts):
          // asking is the same privilege as saying something about the document.
          docOp: definitions.ask_question.docOp,
        });
        if (!resolved.ok) return resolved;
        const identity = writeIdentity();
        // Assignee and mentions go through ONE resolution pass, so a name that
        // appears in both is looked up once and reported once. The assignee is
        // resolved exactly as request_sign_off resolves its addressee: an
        // unresolved name is still a valid question, it is simply
        // undeliverable, and says so rather than being refused (D1).
        const assigneeRefs: PrincipalRef[] =
          args.assignedTo === undefined
            ? []
            : [
                {
                  name: args.assignedTo.name,
                  ...(args.assignedTo.principalId !== undefined
                    ? { principalId: args.assignedTo.principalId }
                    : {}),
                },
              ];
        const mentionRefs = args.mentions === undefined ? [] : toMentionRefs(args.mentions);
        const readRoster = rosterReader();
        const resolvedRefs = await resolveRefsForWrite(
          args.workspaceId,
          args.path,
          [...assigneeRefs, ...mentionRefs],
          readRoster
        );
        const assignedTo: PrincipalRef | undefined =
          assigneeRefs.length === 0
            ? undefined
            : (resolvedRefs.refs[0] ?? assigneeRefs[0]);
        const mentions = resolvedRefs.refs.slice(assigneeRefs.length);
        const body: AddMarkerBody = {
          baseVersionId: args.baseVersionId,
          type: "question",
          anchor: { quote: args.anchor.quote, spliceByteOffset: args.anchor.spliceByteOffset ?? 0 },
          ...(args.anchor.spliceByteOffset === undefined ? { requireAnchor: true } : {}),
          payload: payload.value,
          ...(assignedTo !== undefined
            ? {
                assignedTo: {
                  name: assignedTo.name,
                  ...(assignedTo.principalId !== undefined
                    ? { principalId: assignedTo.principalId }
                    : {}),
                },
              }
            : {}),
          ...(args.mentions !== undefined ? { mentions } : {}),
          // Phase 4: who must close it; the engine refuses a bad shape.
          ...(args.requires !== undefined ? { requires: args.requires } : {}),
          ...authorFields(identity),
        };
        return withNotifiedResult(
          withUnresolved(
            withMarkerUiLink(
              args.workspaceId,
              args.path,
              await rebaseAddMarker(
                "ask_question",
                resolved.value,
                args.path,
                body,
                agentWritePrincipal(identity)
              )
            ),
            resolvedRefs.unresolved
          ),
          "add",
          args.workspaceId,
          args.path,
          identity,
          readRoster
        );
      }, undefined, { baseVersionId: args.baseVersionId })
  );

  const handle_reply_to_marker = defineToolHandler(
    definitions.reply_to_marker.inputSchema,
    async (args) =>
      runWriteTool("reply_to_marker", toolCtx, async () => {
        const gated = markerFormatGate(args.path);
        if (gated !== null) return gated;
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: definitions.reply_to_marker.docOp,
        });
        if (!resolved.ok) return resolved;
        const identity = writeIdentity();
        const readRoster = rosterReader();
        const mentions = await resolveRefsForWrite(
          args.workspaceId,
          args.path,
          args.mentions === undefined ? [] : toMentionRefs(args.mentions),
          readRoster
        );
        const body: PatchMarkerBody = {
          baseVersionId: args.baseVersionId,
          addReply: {
            text: args.text,
            ...(args.mentions !== undefined ? { mentions: mentions.refs } : {}),
            ...authorFields(identity),
          },
        };
        return withNotifiedResult(
          withUnresolved(
            withMarkerUiLink(
              args.workspaceId,
              args.path,
              await rebasePatchMarker(
                "reply_to_marker",
                resolved.value,
                args.path,
                args.markerId,
                body,
                agentWritePrincipal(identity)
              )
            ),
            mentions.unresolved
          ),
          "reply",
          args.workspaceId,
          args.path,
          identity,
          readRoster
        );
      }, undefined, { baseVersionId: args.baseVersionId })
  );

  const handle_answer_question = defineToolHandler(
    definitions.answer_question.inputSchema,
    async (args) =>
      runWriteTool("answer_question", toolCtx, async () => {
        const gated = markerFormatGate(args.path);
        if (gated !== null) return gated;
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: definitions.answer_question.docOp,
        });
        if (!resolved.ok) return resolved;

        // TYPE GATE — this door resolves, and only a QUESTION may be resolved
        // through it (spec D2 scopes "answering resolves" to questions).
        // `markerId` is a free-form string and nothing else narrows it, so
        // without this an agent pointed at a comment closes somebody's thread
        // and, far worse, an agent pointed at an open `approval_request`
        // CANCELS a sign-off obligation with no approval record: the request
        // simply vanishes from the sign-off surface, which filters on
        // `type === "approval_request" && status === "open"`. That is not a
        // rare mis-click — `preflightMarkerAssignment` mints an
        // `answer_question` task for a marker of ANY type assigned to an
        // agent. (That task's INSTRUCTIONS are type-neutral since the review of
        // this change — "answer_question if it is a question, reply_to_marker
        // otherwise", `agent-trigger-service.ts` — but its `kind` is still the
        // one enum value this path has, so an agent that reads the kind rather
        // than the instructions still arrives here holding a comment.)
        //
        // Enforced HERE rather than in `computePatchMarker`: that engine path
        // also serves the web and mobile answer ops and the approval_request
        // arm's own deliberate answer/cancel status flip, so a blanket engine
        // rule would break the very sign-off flow this protects.
        //
        // A marker we cannot FIND falls through to `patchMarker` on purpose —
        // it owns the not-found error for this route, and duplicating that
        // here would make a missing marker report `bad_request` instead. Do
        // not "fix" this into a 404.
        const seen = await resolved.value.read(args.path);
        if (seen.ok && seen.value.encoding === "text") {
          const target = seen.value.markers.find((marker) => marker.id === args.markerId);
          if (target !== undefined && target.type !== "question") {
            return {
              ok: false as const,
              error: {
                code: "bad_request" as const,
                detail:
                  `Marker ${args.markerId} is a ${target.type}, not a question. ` +
                  "answer_question answers AND resolves, so it only accepts question " +
                  "markers — use reply_to_marker to respond on this one, and " +
                  "set_marker_status if it genuinely needs closing.",
              },
            };
          }
        }

        const identity = writeIdentity();
        // Same wire mechanism the web app's answer flow uses: a reply on the
        // question marker. A distinct tool (not an alias note on
        // reply_to_marker) because "what's asked of me → answer it" is the
        // core agent loop and deserves a first-class verb (ADR-016 §1).
        //
        // ONE patch carries both halves (question-markers-design D2):
        // `PatchMarkerBody` accepts `addReply` and `status` together, so the
        // answer and the close are a single version — never a reply that
        // lands while the close fails, leaving an answered question open.
        // Reopening stays available to anyone, through set_marker_status.
        //
        // `because` (#1173) is an optional line after a chosen option's
        // label: plain reply text, the label first, so no reply key changes.
        const body: PatchMarkerBody = {
          baseVersionId: args.baseVersionId,
          addReply: { text: composeChoiceAnswer(args.text, args.because), ...authorFields(identity) },
          status: "resolved",
        };
        return withNotifiedResult(
          withMarkerUiLink(
            args.workspaceId,
            args.path,
            await rebasePatchMarker(
              "answer_question",
              resolved.value,
              args.path,
              args.markerId,
              body,
              agentWritePrincipal(identity)
            )
          ),
          "answer",
          args.workspaceId,
          args.path,
          identity,
          rosterReader()
        );
      }, undefined, { baseVersionId: args.baseVersionId })
  );

  const handle_set_marker_status = defineToolHandler(
    definitions.set_marker_status.inputSchema,
    async (args) =>
      runWriteTool("set_marker_status", toolCtx, async () => {
        const gated = markerFormatGate(args.path);
        if (gated !== null) return gated;
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: definitions.set_marker_status.docOp,
        });
        if (!resolved.ok) return resolved;
        const identity = writeIdentity();
        const body: PatchMarkerBody = { baseVersionId: args.baseVersionId, status: args.status };
        // #1181: a resolved marker is still in the document, so the link to
        // it holds after the status change as well as before it.
        return withMarkerUiLink(
          args.workspaceId,
          args.path,
          await rebasePatchMarker(
            "set_marker_status",
            resolved.value,
            args.path,
            args.markerId,
            body,
            agentWritePrincipal(identity)
          )
        );
      }, undefined, { baseVersionId: args.baseVersionId })
  );

  const handle_suggest_edit = defineToolHandler(
    definitions.suggest_edit.inputSchema,
    async (args) =>
      runWriteTool("suggest_edit", toolCtx, async () => {
        const gated = markerFormatGate(args.path);
        if (gated !== null) return gated;
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: definitions.suggest_edit.docOp,
        });
        if (!resolved.ok) return resolved;
        const identity = writeIdentity();
        const readRoster = rosterReader();
        const mentions = await resolveRefsForWrite(
          args.workspaceId,
          args.path,
          args.mentions === undefined ? [] : toMentionRefs(args.mentions),
          readRoster
        );
        const body: AddMarkerBody = {
          baseVersionId: args.baseVersionId,
          type: "suggestion",
          anchor: { quote: args.anchor.quote, spliceByteOffset: args.anchor.spliceByteOffset ?? 0 },
          payload: {
            op: args.op,
            ...(args.replacement !== undefined ? { replacement: args.replacement } : {}),
            ...(args.note !== undefined ? { text: args.note } : {}),
          },
          ...(args.mentions !== undefined ? { mentions: mentions.refs } : {}),
          ...authorFields(identity),
        };
        return withNotifiedResult(
          withUnresolved(
            withMarkerUiLink(
              args.workspaceId,
              args.path,
              await rebaseAddMarker(
                "suggest_edit",
                resolved.value,
                args.path,
                body,
                agentWritePrincipal(identity)
              )
            ),
            mentions.unresolved
          ),
          "add",
          args.workspaceId,
          args.path,
          identity,
          readRoster
        );
      }, undefined, { baseVersionId: args.baseVersionId })
  );

  const handle_decide_suggestion = defineToolHandler(
    definitions.decide_suggestion.inputSchema,
    async (args) =>
      runWriteTool(
        "decide_suggestion",
        toolCtx,
        async () => {
          const gated = markerFormatGate(args.path);
          if (gated !== null) return gated;
          // Issue #1171: a reject may say why. Blank means absent; a reason on
          // an accept is refused rather than silently dropped, so the agent
          // learns. (The schema already caps its length.)
          const reason = normalizeRejectReason(args.reason);
          if (!reason.ok) {
            return { ok: false as const, error: { code: "bad_request" as const, detail: reason.error } };
          }
          if (args.action === "accept" && reason.value !== undefined) {
            return {
              ok: false as const,
              error: { code: "bad_request" as const, detail: "reason applies only to reject" },
            };
          }
          // Issue #449: a capability refusal names BOTH requirements (the rung
          // and this door's decide authority), not just `required: "edit"`.
          const authority = surface.decideSuggestionGrantedBy ?? "document-owner";
          const withRequirements = (error: DocError): DocError => decideRefusal(error, authority);
          const resolved = await surface.resolveDocStore(args.workspaceId, {
            docPath: args.path,
            docOp: definitions.decide_suggestion.docOp,
          });
          if (!resolved.ok) return { ok: false, error: withRequirements(resolved.error) };
          const identity = writeIdentity();
          const decided = await resolved.value.decideSuggestion(
            args.path,
            args.markerId,
            {
              baseVersionId: args.baseVersionId,
              action: args.action,
              ...(reason.value !== undefined ? { reason: reason.value } : {}),
            },
            agentWritePrincipal(identity)
          );
          if (!decided.ok) {
            return { ok: false, error: withRequirements(decided.error) };
          }
          const metadata = {
            versionId: decided.value.versionId,
            contentHash: textContentHash(args.path, decided.value.content),
            decision: args.action === "accept" ? "accepted" as const : "rejected" as const,
            markerId: args.markerId,
            // The reason as recorded in the decision's version (History reads it back).
            ...(reason.value !== undefined ? { reason: reason.value } : {}),
            // #741 D12: the sign-offs this Accept put out of date. Additive.
            ...(decided.value.outdated !== undefined ? { outdated: decided.value.outdated } : {}),
            ...uiLink({ ws: args.workspaceId, docPath: args.path }),
          };
          return {
            ok: true,
            value: args.includeContent === false
              ? metadata
              : { ...metadata, content: decided.value.content },
          };
        },
        decideRequirementsHint,
        { baseVersionId: args.baseVersionId }
      )
  );

  const handle_request_sign_off = defineToolHandler(
    definitions.request_sign_off.inputSchema,
    async (args) =>
      runWriteTool("request_sign_off", toolCtx, async () => {
        const gated = markerFormatGate(args.path);
        if (gated !== null) return gated;
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          // Mirrors MARKER_POST_SCOPE (apps/daemon/src/http.ts): a request is
          // scoped as a comment write, not as an approval — recording an ask
          // is the same privilege as saying something about the document.
          docOp: definitions.request_sign_off.docOp,
        });
        if (!resolved.ok) return resolved;
        const identity = writeIdentity();
        // The addressee is resolved exactly like a mention (and reported under
        // the same field): a request addressed to a bare name is the sticky
        // note issue #106 is about. D2 stands — an unresolved name is still a
        // valid request, it is simply undeliverable, and now says so.
        //
        // Phase 4: a person OR an agent may be asked (the #1170 agent refusal
        // is gone); `requires` insists on a person. The engine's own shape
        // refusals (bad_request with a detail) flow through unchanged.
        const readRoster = rosterReader();
        const people = await readRoster(args.workspaceId, args.path);
        const addressee = resolveRefs(
          [
            {
              name: args.assignedTo.name,
              ...(args.assignedTo.principalId !== undefined
                ? { principalId: args.assignedTo.principalId }
                : {}),
            },
          ],
          people
        );
        const assignedTo: PrincipalRef = addressee.refs[0] ?? { name: args.assignedTo.name };
        const body: AddMarkerBody = {
          baseVersionId: args.baseVersionId,
          type: "approval_request",
          // Doc-level by construction: `computeAddMarker` ignores the anchor
          // for a request, so the schema never asks an agent for one.
          anchor: { quote: "", spliceByteOffset: 0 },
          // contentHash/versionId are stamped by the engine; a client-sent
          // value would be discarded, so none is sent.
          payload: {
            ...(args.note !== undefined ? { note: args.note } : {}),
            // Issue #469: the requester's due day, already validated by the
            // schema; the engine carries it through untouched.
            ...(args.dueDate !== undefined ? { dueDate: args.dueDate } : {}),
          },
          assignedTo: {
            name: assignedTo.name,
            ...(assignedTo.principalId !== undefined ? { principalId: assignedTo.principalId } : {}),
          },
          ...(args.requires !== undefined ? { requires: args.requires } : {}),
          ...authorFields(identity),
        };
        return withNotifiedResult(
          withUnresolved(
            withMarkerUiLink(
              args.workspaceId,
              args.path,
              await resolved.value.addMarker(args.path, body, agentWritePrincipal(identity))
            ),
            addressee.unresolved
          ),
          "add",
          args.workspaceId,
          args.path,
          identity,
          readRoster
        );
      }, undefined, { baseVersionId: args.baseVersionId })
  );

  const handle_save_doc = defineToolHandler(
    definitions.save_doc.inputSchema,
    async (args) =>
      runWriteTool("save_doc", toolCtx, async () => {
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: definitions.save_doc.docOp,
        });
        if (!resolved.ok) return resolved;
        const identity = writeIdentity();
        const partial = args.section !== undefined || args.append === true || args.edits !== undefined;
        if (args.preserveMarkers === true &&
            (partial || args.chunk !== undefined || args.contentBase64 !== undefined)) {
          return { ok: false, error: { code: "bad_request", detail: "preserveMarkers applies only to whole text saves." } };
        }
        if (args.chunk !== undefined) {
          if (args.section !== undefined || args.append !== undefined || args.edits !== undefined ||
              (args.content === undefined) === (args.contentBase64 === undefined)) {
            return { ok: false, error: { code: "bad_request", detail: "chunk requires exactly one content encoding and cannot combine with partial text arms." } };
          }
          const binding = opts.chunkUploads;
          if (binding === undefined) return { ok: false, error: { code: "feature_unavailable", detail: "This host has no chunk staging." } };
          return binding.store.receive({
            principalKey: binding.principalKey,
            authorityKey: binding.authorityKey,
            workspaceId: args.workspaceId,
            path: args.path,
            encoding: args.content !== undefined ? "text" : "base64",
            baseVersionId: args.baseVersionId ?? "",
            maxBytes: maxDocBytesForPath(args.path, binding.maxDocumentBytes),
          }, { ...args.chunk, content: args.content ?? args.contentBase64! }, async (joined) => {
            const saved = await resolved.value.save(args.path, { ...joined, ...authorFields(identity) }, agentWritePrincipal(identity));
            if (!saved.ok) return saved;
            return { ok: true, value: {
              ...saved.value,
              ...(isWritableAssetPath(args.path)
                ? { contentHash: saveBodyHash(args.path, joined) }
                : {
                    // #1295: a row-line marker the store moved is not orphaned.
                    ...saveOrphanedMarkersField(args.path, joined, reanchoredIds(saved.value)),
                    ...uiLink({ ws: args.workspaceId, docPath: args.path }),
                  }),
            } };
          });
        }
        if (args.edits !== undefined &&
            (args.content !== undefined || args.contentBase64 !== undefined || args.section !== undefined || args.append !== undefined)) {
          return { ok: false, error: { code: "bad_request", detail: "edits is exclusive with content, contentBase64, section and append." } };
        }
        if ((args.section !== undefined || args.append !== undefined) &&
            (args.content === undefined || args.contentBase64 !== undefined)) {
          return { ok: false, error: { code: "bad_request", detail: "section and append require text content, without contentBase64." } };
        }
        let content = args.content;
        let base = args.baseVersionId ?? "";
        let carriedMarkers: number | undefined;
        let rebasedFrom: string | undefined;
        if (partial) {
          if (base.length === 0) return { ok: false, error: { code: "base_required" } };
          // Resolve with save authority before these reads. Unlike the marker
          // retry loader, a missing or inaccessible base must remain an error.
          const current = await resolved.value.read(args.path);
          if (!current.ok) return current;
          if (current.value.encoding !== "text") {
            return { ok: false, error: { code: "bad_request", detail: "Partial writes require a marker-capable text document." } };
          }
          let baseContent = current.value.content;
          if (base !== current.value.versionId) {
            const prior = await resolved.value.readVersion(args.path, base);
            if (!prior.ok) return prior;
            if (prior.value.encoding !== "text") {
              return { ok: false, error: { code: "bad_request", detail: "Partial writes require a text base version." } };
            }
            baseContent = prior.value.content;
            rebasedFrom = base;
          }
          const plan = args.edits !== undefined
            ? planTextEdits({ path: args.path, currentContent: current.value.content, baseContent, edits: args.edits })
            : planSectionWrite({ path: args.path, currentContent: current.value.content, baseContent,
                section: args.section, content: args.content!, append: args.append === true });
          if (!plan.ok) {
            return { ok: false, error: {
              code: plan.code,
              ...(plan.detail !== undefined ? { detail: plan.detail } : {}),
              // #1582: a door-level 412 knows no mover, but it does know the
              // version the document is on now — the base for the retry. Only
              // when the document really moved since the base: a heading that
              // is ambiguous at the version the caller sent is the document's
              // own shape, and nothing changed.
              ...(plan.code === "precondition_failed" && (plan.moved === true || base !== current.value.versionId)
                ? { currentVersionId: current.value.versionId }
                : {}),
            } };
          }
          content = plan.content;
          carriedMarkers = plan.carriedMarkers;
          base = current.value.versionId;
        }
        const saveBody = {
            // Which of the two content shapes this path accepts — and base64
            // validity — is the store's resolveSaveContent rule (issue #139);
            // its bad_request detail names the rule for the agent, as does the
            // store's path gate's (#454; since #473 only an .svg is refused as
            // an image — .png/.jpg/.gif/.webp save here, checked on bytes).
            ...(content !== undefined ? { content } : {}),
            ...(args.contentBase64 !== undefined ? { contentBase64: args.contentBase64 } : {}),
            // "" is the wire's create form (see saveBaseVersionId).
            baseVersionId: base,
            ...(args.preserveMarkers !== undefined ? { preserveMarkers: args.preserveMarkers } : {}),
            ...authorFields(identity),
          };
        const preservation = await checkWholeSaveMarkerPreservation(resolved.value, args.path, saveBody);
        if (!preservation.ok) return preservation;
        const saved = await resolved.value.save(args.path, saveBody, agentWritePrincipal(identity));
        if (!saved.ok) return saved;
        if (isWritableAssetPath(args.path)) {
          // Issue #473 (spec D2): an image has no page in the app (no uiUrl)
          // and no markers; its contentHash — the raw-bytes rule, the same
          // value read_asset reports — lets the agent confirm what landed.
          return {
            ok: true,
            value: { ...saved.value, contentHash: saveBodyHash(args.path, args) },
          };
        }
        // Issue #453: name the open markers this save left pointing at text
        // that no longer exists, rather than returning a clean-looking
        // {versionId} over an orphaned question. Additive; absent when none.
        return {
          ok: true,
          value: {
            ...saved.value,
            // #1295: the verdict reads the body as sent, so a row-line
            // comment or question the store moved to its rewritten row
            // (`reanchoredMarkers`, spread above) is excluded from it.
            ...saveOrphanedMarkersField(args.path, partial ? { content } : args, reanchoredIds(saved.value)),
            ...(carriedMarkers !== undefined ? { carriedMarkers } : {}),
            ...(rebasedFrom !== undefined ? { rebasedFrom } : {}),
            ...uiLink({ ws: args.workspaceId, docPath: args.path }),
          },
        };
      }, undefined, { baseVersionId: args.baseVersionId })
  );

  // Issue #246, slice 5: a contributed one-line summary for the workspace
  // map. A WRITE tool (attributed, rate-limited, optimistic on contentHash)
  // that never touches the document: it lands on the map entry in the host
  // cache. Document-grained with the comment op — the capability that lets
  // an agent leave a comment is the one that lets it describe. Deliberately
  // absent from the server instructions: nothing asks an agent to do this.
  //
  // Described per DOOR like changedSince: the summary lives in the host's map
  // cache, and only a `durable` one keeps it past a restart. Both composed
  // hosts are durable now (a file per workspace locally, a sealed Postgres
  // row on the cloud host — slice 6a), so both promise the plain lifetime;
  // the qualifier survives for a surface composed over the memory store,
  // which is then told the truth about it rather than a lifetime it lacks.
  const handle_describe_doc = defineToolHandler(
    definitions.describe_doc.inputSchema,
    async (args) =>
      runWriteTool("describe_doc", toolCtx, async () => {
        const parsed = parseDescribeDocRequest({
          path: args.path,
          contentHash: args.contentHash,
          summary: args.summary,
        });
        if (!parsed.ok) {
          return { ok: false, error: { code: "bad_request", detail: parsed.detail } };
        }
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: parsed.value.path,
          docOp: definitions.describe_doc.docOp,
        });
        if (!resolved.ok) return resolved;
        const identity = writeIdentity();
        return describeDoc(resolved.value, parsed.value, {
          workspaceId: args.workspaceId,
          // The SAME cache read_workspace_map serves from; a door with none
          // answers feature_unavailable rather than pretending to store.
          ...(surface.workspaceMap !== undefined ? { store: surface.workspaceMap } : {}),
          author: authorFields(identity),
        });
      })
  );

  // -------------------------------------------------------------------------
  // Workspace creation. Conditionally registered, like the diagnostics tool:
  // a door that cannot create workspaces (no creator, no workspaces directory
  // to create into) never advertises the tool. Name
  // validation beyond non-empty lives in the surface implementation — the same
  // authority the POST /v1/workspaces parser is — so the two doors cannot
  // disagree about which names are valid.
  // -------------------------------------------------------------------------

  // Optional capability closures are only invoked after isToolAvailable admits
  // their descriptor. The total handler table exists even on narrower doors.
  const createWorkspace = surface.createWorkspace?.bind(surface)!;

  const handle_create_workspace = defineToolHandler(
    definitions.create_workspace.inputSchema,
    async (args) =>
      runWriteTool(
        "create_workspace",
        toolCtx,
        async () => {
          const created = await createWorkspace({
            name: args.name,
            ...(args.kind !== undefined ? { kind: args.kind } : {}),
            ...(args.partOf !== undefined ? { partOf: args.partOf } : {}),
          });
          if (!created.ok) return created;
          // The id comes from the CREATED row, never from the requested name.
          return { ok: true, value: { ...created.value, ...uiLink({ ws: created.value.ws }) } };
        }
      )
  );


  // -------------------------------------------------------------------------
  // Diagnostics (OBS-003). Read-only by design: there is no tool to clear the
  // log, silence a check, or change a threshold, so the worst an agent can do
  // with this door is look.
  //
  // Conditionally registered, like create_workspace above — a door with no
  // diagnostics binding never lists it.
  // -------------------------------------------------------------------------

  const diagnostics = surface.diagnostics!;

  const handle_get_health = defineToolHandler(
    definitions.get_health.inputSchema,
    async () => runTool("get_health", toolCtx, () => diagnostics.health())
  );

  // Issue #440: registered only where the surface supplies `whoami`, so the
  // non-null bind is never reached on another door.
  const whoami = surface.whoami?.bind(surface)!;
  const handle_whoami = defineToolHandler(definitions.whoami.inputSchema, async (args) =>
    runTool("whoami", toolCtx, async () => {
      // Phase 4: `may` is reported for a workspace, optionally narrowed to a path.
      if (args.path !== undefined && args.workspaceId === undefined) {
        return { ok: false, error: { code: "bad_request", detail: "path needs workspaceId" } };
      }
      const input = {
        ...(args.workspaceId !== undefined ? { workspaceId: args.workspaceId } : {}),
        ...(args.path !== undefined ? { path: args.path } : {}),
      };
      const result = await whoami(Object.keys(input).length > 0 ? input : undefined);
      // OAuth and the local door (#1181) both report the identity THIS session
      // stamps on writes, which only the server can resolve (declaration,
      // then client info).
      if (!result.ok || (result.value.credential !== "oauth" && result.value.credential !== "local")) {
        return result;
      }
      const identity = writeIdentity();
      return { ok: true, value: { ...result.value, principal: {
        principalId: identity.principalId, displayName: identity.name, kind: "agent" as const,
      } } };
    })
  );

  // Phase 4: approve_doc, rename_doc, delete_doc and rollback_doc.
  const decisionTools = createDecisionToolHandlers({
    surface,
    definitions,
    runWriteTool: (name, fn, context) => runWriteTool(name, toolCtx, fn, undefined, context),
  });

  // A missing descriptor or handler is a compile error at this single dispatch table.
  const handlers = {
    whoami: handle_whoami,
    list_people: handle_list_people,
    list_workspaces: handle_list_workspaces,
    list_docs: handle_list_docs,
    read_doc: handle_read_doc,
    read_workspace_map: handle_read_workspace_map,
    read_doc_version: handle_read_doc_version,
    read_asset: handle_read_asset,
    read_history: handle_read_history,
    query_markers: handle_query_markers,
    read_inbox: handle_read_inbox,
    find_questions: handle_find_questions,
    search_docs: handle_search_docs,
    add_comment: handle_add_comment,
    ask_question: handle_ask_question,
    reply_to_marker: handle_reply_to_marker,
    answer_question: handle_answer_question,
    set_marker_status: handle_set_marker_status,
    suggest_edit: handle_suggest_edit,
    decide_suggestion: handle_decide_suggestion,
    request_sign_off: handle_request_sign_off,
    save_doc: handle_save_doc,
    describe_doc: handle_describe_doc,
    approve_doc: decisionTools.approve_doc,
    rename_doc: decisionTools.rename_doc,
    delete_doc: decisionTools.delete_doc,
    rollback_doc: decisionTools.rollback_doc,
    create_workspace: handle_create_workspace,
    get_health: handle_get_health,
  } satisfies Record<ToolName, ToolHandler>;
  for (const descriptor of Object.values(definitions)) {
    if (!isToolAvailable(descriptor, surface)) continue;
    const { name, title, description, inputSchema } = descriptor;
    const handler = handlers[name];
    // Zod 4 keeps a `.refine` on the object itself (no `ZodEffects` wrapper),
    // so the registered schema both advertises its fields in tools/list and
    // runs the refinement in the SDK's own pre-dispatch validation.
    server.registerTool(
      name,
      { title, description, inputSchema },
      async (args: Record<string, unknown>) => nameWhatWasNotFound(await handler(args), args)
    );
  }

  // #1407 Phase 3 (plan §3.2, the tools/list byte budget): advertise each
  // schema without its validation-only keywords, each tool without the
  // arguments its descriptor does not advertise here and without the default
  // `execution` (advertised-schema.ts; #943). The
  // SDK's own list handler is wrapped, not replaced, so enablement, titles and
  // annotations stay the SDK's. Its handler map is private in the typings, so
  // the wrap is guarded; tools-list-budget.test.ts pins the compacted size,
  // so an SDK that moves the map fails that test rather than going quiet.
  const handlers_ = (server.server as unknown as {
    _requestHandlers?: Map<string, (request: unknown, extra: unknown) => Promise<unknown>>;
  })._requestHandlers;
  const listTools = handlers_?.get("tools/list");
  if (handlers_ !== undefined && listTools !== undefined) {
    handlers_.set("tools/list", async (request, extra) => {
      const listed = (await listTools(request, extra)) as { tools?: Array<Record<string, unknown>> };
      if (!Array.isArray(listed.tools)) return listed;
      return {
        ...listed,
        tools: listed.tools.map((tool) =>
          advertisedTool(tool, (definitions as Record<string, ToolDescriptor>)[tool.name as string]?.unadvertised)
        ),
      };
    });
  }

  // #1181 D4: the SDK's one seam for a tool-call failure it raises itself
  // (an unregistered name among them). Private in the SDK's typings, so the
  // override is guarded; server-door-parity.test.ts pins the rewritten sentence,
  // so an SDK that moves the seam fails a test rather than going quiet.
  const sdk = server as unknown as { createToolError?: (message: string) => CallToolResult };
  const createToolError = sdk.createToolError?.bind(server);
  if (createToolError !== undefined) {
    const known = new Set(Object.keys(definitions));
    sdk.createToolError = (message: string) => createToolError(describeUnknownTool(message, known));
  }

  return server;
}
