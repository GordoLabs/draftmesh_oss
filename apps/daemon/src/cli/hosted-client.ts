// ---------------------------------------------------------------------------
// #1001: the hosted CLI transport — CLI verbs over the hosted `/v1` routes.
//
// `runCliVerb` drives a client with one method that matters, `callTool(name,
// args) → CallToolResult`, and formats whatever comes back. A personal API
// token may not use MCP at all (`API_TOKEN_ROUTE_POLICY.mcp` is deny), so here each tool
// is rebuilt from the REST route(s) the token may reach, and the answer is
// reshaped into the JSON the MCP tool would have returned: the same
// projections (read-projection.ts), the same error envelopes (errors.ts), the
// same `uiUrl` minter. Verbs, flags and printed output therefore do not change
// with the door. Design and the per-tool table:
// specs/hosted-cli-mode-design.md.
//
// What the REST door cannot do, this file does not pretend to:
//   - a tool with no token-reachable route answers the same 403
//     `api_token_not_permitted` the hosted gate would, before any request;
//   - nothing else is refused here (Phase 4): a token may assign a question,
//     request a sign-off, approve, rename and roll back. The server's policy
//     decides, and its `human_required` refusal is reported as the server
//     gave it, the facts rebuilt field by field (`humanRequiredFactsOf`);
//   - mention names are not resolved against the roster (`/mentionables` is
//     not token-reachable); a mention with a principalId still lands, and
//     every name-only ref comes back under `unresolvedMentions` with a note,
//     as the MCP door reports when it has no roster;
//   - binary and pointer documents come back without extracted text.
//
// This is the CLI's only door: the CLI always talks to a server over `/v1`.
// ---------------------------------------------------------------------------

import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Agent as UndiciAgent, ProxyAgent, fetch as UndiciFetch } from "undici";
import { buildDeepLinkHref, composeChoiceAnswer, decisionByline, docFormatForPath, formatDescriptorForPath, humanRequiredFactsOf, isErrorEnvelope, isWritableAssetPath, normalizeRejectReason, STATIC_MESSAGES, supportsMarkers } from "@draftmesh/contracts";
import type { Annotation, PrincipalRef, SyncErrorCode } from "@draftmesh/contracts";
import type { DocError, PatchMarkerBody } from "@draftmesh/engine/docs/doc-store";
import { planAddMarkerRebase, planPatchMarkerRebase, rebasedPatchIsEnvelopeOnly } from "@draftmesh/engine/docs/stale-rebase";
import { binaryContentHash, textContentHash } from "@draftmesh/engine/docs/content-hash";
import { isPointerFormat } from "@draftmesh/engine/docs/extract";
import { detectEmbeddedQuestions } from "@draftmesh/engine/docs/question-detect";
import { AGENT_IDENTITY_HEADER, encodeAgentHeaderValue } from "@draftmesh/mcp/identity";
import { UncertainToolCallError } from "@draftmesh/mcp/session-errors";
import {
  AGENT_SEARCH_DEFAULT_LIMIT,
  compactDocListPage,
  compactSearchPage,
  compactWorkspaceRow,
  projectDocPage,
} from "@draftmesh/mcp/read-projection";
import { decideRequirementsHint, staleFactsOf, toErrorEnvelope, toWriteErrorEnvelope, withDecideRequirements } from "@draftmesh/mcp/errors";
import type { StaleFacts } from "@draftmesh/mcp/errors";
import type { McpErrorEnvelope } from "@draftmesh/mcp/errors";
import { resolveRefs, storeUnresolved, withUnresolvedMentions } from "@draftmesh/mcp/mentions";
import { nameWhatWasNotFound } from "@draftmesh/mcp/not-found";
import { connectRefused } from "./connect-refused.js";
import { RequestPathRefusedError, requestUrl } from "./doc-path.js";
import { API_ORIGIN_ENV, API_TOKEN_ENV, type HostedTarget } from "./hosted-mode.js";
import { TOOL_CALL_TIMEOUT_MS } from "./tool-call.js";
import { loadUndici } from "./undici.js";
import { cliUserAgentHeader } from "./user-agent.js";

export interface HostedToolClient {
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

export interface HostedClientOptions {
  target: HostedTarget;
  agentName: string;
  env?: NodeJS.ProcessEnv;
  /** Injected in tests; otherwise Node's fetch, or the configured proxy (see hostedFetch). */
  fetch?: FetchLike;
  timeoutMs?: number;
}

type Args = Record<string, unknown>;

export { HOSTED_TOOLS } from "./hosted-tools.js";

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

function configuredProxy(env: NodeJS.ProcessEnv): string | undefined {
  const value = env["HTTPS_PROXY"] ?? env["https_proxy"] ?? env["HTTP_PROXY"] ?? env["http_proxy"];
  return value === undefined || value === "" ? undefined : value;
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);

/** A NO_PROXY entry's host: `[::1]:80` → `::1`, `a.com:80` → `a.com`, bare IPv6 kept whole. */
function noProxyHost(entry: string): string {
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(entry);
  if (bracketed !== null) return bracketed[1]!;
  // More than one colon is a bare IPv6 address, whose last group is not a port.
  if ((entry.match(/:/g) ?? []).length > 1) return entry;
  return entry.replace(/:\d+$/, "");
}

/**
 * Whether a request to `hostname` skips the proxy: always for loopback (a
 * proxy's CONNECT to 127.0.0.1 reaches the proxy's own machine, and would
 * carry the bearer there), else NO_PROXY as curl reads it — `*`, or
 * comma-separated hosts matched by suffix.
 */
export function bypassesProxy(hostname: string, env: NodeJS.ProcessEnv): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(host)) return true;
  const raw = env["NO_PROXY"] ?? env["no_proxy"] ?? "";
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "")
    .some((entry) => {
      if (entry === "*") return true;
      const bare = noProxyHost(entry).replace(/^\*?\./, "");
      return host === bare || host.endsWith(`.${bare}`);
    });
}

/**
 * The route to the hosted origin. Node's fetch ignores HTTPS_PROXY, and a
 * sandbox's egress is usually only through it (Claude Code on the web, where
 * the proxy is also what attaches a network secret), so the proxy is used
 * whenever one is configured and NO_PROXY does not exempt the host. undici is
 * loaded only then, so a direct call never evaluates it (#998), and through
 * undici.ts, which reads the bundle's `default`-only chunk correctly (#1030).
 */
export function hostedFetch(origin: string, env: NodeJS.ProcessEnv): { fetch: FetchLike; close(): Promise<void> } {
  const proxyUrl = configuredProxy(env);
  if (proxyUrl === undefined || bypassesProxy(new URL(origin).hostname, env)) {
    return { fetch: (url, init) => fetch(url, init), async close() {} };
  }
  type UndiciInput = Parameters<typeof UndiciFetch>[0];
  type UndiciInit = NonNullable<Parameters<typeof UndiciFetch>[1]>;
  let dispatcher: ProxyAgent | UndiciAgent | null = null;
  return {
    async fetch(url, init) {
      const { ProxyAgent: ProxyAgentImpl, fetch: undiciFetch } = await loadUndici();
      // Tunnel an http origin too, as undici 7 did by default (#1136).
      dispatcher ??= new ProxyAgentImpl({ uri: proxyUrl, proxyTunnel: true });
      return (await undiciFetch(url as UndiciInput, { ...(init as UndiciInit), dispatcher })) as unknown as Response;
    },
    async close() {
      await dispatcher?.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export const HOSTED_UNRESOLVED_MENTIONS_NOTE =
  "This door could not resolve these names to a principal, so nothing was notified for them; " +
  "they are still recorded on the marker. A personal API token cannot list people: pass a " +
  "principalId from read_doc or query_markers context (a marker's principalId or mentions) to be sure of reaching them.";

/** The tool's mention refs, read defensively: only objects with a string name. */
function mentionRefs(args: Record<string, unknown>): PrincipalRef[] {
  const raw = args["mentions"];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((ref: unknown) => {
    if (typeof ref !== "object" || ref === null) return [];
    const r = ref as Record<string, unknown>;
    if (typeof r["name"] !== "string") return [];
    return [r as unknown as PrincipalRef];
  });
}

/**
 * #1168: with no roster, every name-only mention is unresolved on this door.
 * Merge that with whatever the store itself reported, once per name
 * (case-insensitive, first-seen order), and say what the token can do.
 */
function withHostedUnresolved(value: Record<string, unknown>, args: Record<string, unknown>): Record<string, unknown> {
  const merged: { name: string }[] = [];
  for (const u of [...resolveRefs(mentionRefs(args), null).unresolved, ...storeUnresolved(value)]) {
    if (!merged.some((m) => m.name.toLowerCase() === u.name.toLowerCase())) merged.push({ name: u.name });
  }
  const out: Record<string, unknown> = withUnresolvedMentions(value, merged);
  if (merged.length > 0) out["unresolvedMentionsNote"] = HOSTED_UNRESOLVED_MENTIONS_NOTE;
  return out;
}

function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function errorResult(envelope: McpErrorEnvelope | Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(envelope) }] };
}

/** The refusal the hosted gate gives a token for a route it may not use, decided here without a request. */
function notPermitted(detail: string): CallToolResult {
  return errorResult({
    ...toErrorEnvelope({ code: "forbidden", reason: "api_token_not_permitted", detail }),
  });
}

const TOKEN_UNREACHABLE =
  "It needs the person themselves, in the DraftMesh web app; a personal API token cannot reach it.";

/** #1582: the base a write sent, for the unknown-base copy (absent when it sent none). */
function sentBase(body: unknown): { baseVersionId?: string } {
  return isRecord(body) && typeof body["baseVersionId"] === "string" && body["baseVersionId"] !== ""
    ? { baseVersionId: body["baseVersionId"] }
    : {};
}

/** A failed HTTP answer, as the MCP door would have reported the same failure. */
function hostedError(
  status: number,
  body: unknown,
  target: HostedTarget,
  shape: (error: DocError) => McpErrorEnvelope
): CallToolResult {
  if (isRecord(body) && typeof body["code"] === "string" && typeof body["message"] === "string") {
    const reason = body["reason"];
    // The token gate's own refusals (front-listener.ts, api-token-auth.ts)
    // carry credential wording the store's envelope does not; keep it and
    // say what to check in hosted mode.
    if (status === 401 || reason === "api_token_not_permitted" || body["code"] === "rate_limited" || body["code"] === "insecure_transport") {
      const hint =
        status === 401
          ? ` ${unauthorizedHint(target)}`
          : reason === "api_token_not_permitted"
            ? ` ${TOKEN_UNREACHABLE}`
            : "";
      // #1182: the cookie gate's "sign in again to sync" is written for a
      // person's sync client; a token-only CLI has nothing to sign in to.
      const lead = status === 401 && body["message"] === STATIC_MESSAGES.reauth
        ? HOSTED_UNAUTHORIZED
        : body["message"];
      return errorResult({ ...body, message: `${lead}${hint}` });
    }
    if (isErrorEnvelope(body)) {
      const error: DocError = { code: body.code };
      if (body.detail !== undefined) error.detail = body.detail;
      if (body.capability !== undefined) error.capability = body.capability;
      if (body.required !== undefined) error.required = body.required;
      if (body.reason !== undefined) error.reason = body.reason;
      if (body.limit !== undefined) error.limit = body.limit;
      // #1582: a stale write's facts, validated as they cross the network —
      // dropping them here left the CLI's refusal unable to say who moved
      // the document or which version it is on now.
      Object.assign(error, staleFactsOf(body));
      // Phase 4: who can make the decision a person must make, rebuilt
      // field by field, never copied: a malformed value is dropped.
      const facts = humanRequiredFactsOf(body.humanRequired);
      if (facts !== undefined) error.humanRequired = facts;
      return errorResult(shape(error));
    }
    // Not an envelope this CLI knows: pass it on, but never an unvalidated
    // `humanRequired` (it would reach --json output as the server sent it).
    const { humanRequired, ...rest } = body;
    const facts = humanRequiredFactsOf(humanRequired);
    return errorResult(facts === undefined ? rest : { ...rest, humanRequired: facts });
  }
  // Not a DraftMesh answer at all: a proxy's refusal page, a 405, a gateway.
  const code: SyncErrorCode =
    status === 401 ? "unauthorized"
      : status === 403 ? "forbidden"
        : status === 404 ? "not_found"
          : status === 413 ? "payload_too_large"
            : status === 429 ? "rate_limited"
              : status >= 500 ? "server_error"
                : "bad_request";
  const envelope = toErrorEnvelope({
    code,
    detail: `${target.origin} answered HTTP ${status} without a DraftMesh error body; a proxy or gateway in between may have refused the request.`,
  });
  return errorResult(
    status === 401 ? { ...envelope, message: `${HOSTED_UNAUTHORIZED} ${unauthorizedHint(target)}` } : envelope
  );
}

const HOSTED_UNAUTHORIZED = "DraftMesh did not accept this request's credential.";

/** What a hosted 401 should make the caller check (#1182): the two variables, never a sign-in. */
export function unauthorizedHint(target: HostedTarget): string {
  return target.token === null
    ? `Hosted mode sent no token: set ${API_TOKEN_ENV} to a personal API token for ${target.origin} ` +
        `(${API_ORIGIN_ENV} names the host), or give the harness a network secret for ${new URL(target.origin).host}.`
    : target.tokenSource === "credentials"
      ? `The token \`draftmesh login\` stored may be expired or revoked; sign in again, or set ${API_TOKEN_ENV}.`
      : `Check ${API_TOKEN_ENV}: the token may be mistyped, expired or revoked, or issued for a host other than ${target.origin}.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Phase 4: "Approved by release-bot (agent, for Dana)", from the approval
 * marker the `/v1` answer itself carries (found by `markerId`, and by
 * `markerPrincipalId` when given). Without that marker's author and kind the
 * byline is omitted: the CLI never invents who decided.
 */
export function approvalByline(value: Record<string, unknown>, decision: "approved" | "changes_requested"): string | undefined {
  const markerId = value["markerId"];
  if (typeof markerId !== "string" || !Array.isArray(value["approvals"])) return undefined;
  const principalId = typeof value["markerPrincipalId"] === "string" && value["markerPrincipalId"] !== "" ? value["markerPrincipalId"] : undefined;
  const marker = (value["approvals"] as unknown[]).find(
    (m): m is Record<string, unknown> =>
      isRecord(m) && m["id"] === markerId && (principalId === undefined || m["principalId"] === principalId)
  );
  if (marker === undefined) return undefined;
  const author = marker["author"];
  const kind = marker["principalKind"];
  if (typeof author !== "string" || author.trim() === "" || typeof kind !== "string") return undefined;
  const onBehalfOf = marker["onBehalfOf"];
  return decisionByline(decision, {
    name: author,
    principalKind: kind as Parameters<typeof decisionByline>[1]["principalKind"],
    ...(isRecord(onBehalfOf) && typeof onBehalfOf["name"] === "string" ? { onBehalfOf: { name: onBehalfOf["name"] } } : {}),
  });
}

function causeText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    const message = current instanceof Error ? current.message : "";
    if (message !== "" && !parts.includes(message)) parts.push(message);
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return parts.join(": ");
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/** One path segment per `/`, each encoded: `a b/c.md` → `a%20b/c.md`. */
export function encodeDocPath(docPath: string): string {
  return docPath.split("/").map(encodeURIComponent).join("/");
}

type Answer =
  | { ok: true; status: number; body: unknown; bytes?: Uint8Array; contentType?: string }
  | { ok: false; result: CallToolResult; status?: number; code?: string; facts?: StaleFacts };

export function createHostedToolClient(opts: HostedClientOptions): HostedToolClient {
  const { target } = opts;
  const route = opts.fetch === undefined ? hostedFetch(target.origin, opts.env ?? process.env) : null;
  const fetchImpl: FetchLike = opts.fetch ?? route!.fetch;
  const timeoutMs = opts.timeoutMs ?? TOOL_CALL_TIMEOUT_MS;
  const uiBase = `${target.origin}/`;
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...cliUserAgentHeader(),
    // A harness label only: the hosted token door attributes writes from the
    // credential (`<name> (API token)`), never from this header.
    [AGENT_IDENTITY_HEADER]: encodeAgentHeaderValue(opts.agentName),
    ...(target.token === null ? {} : { Authorization: `Bearer ${target.token}` }),
  };

  const ws = (args: Args): string => `/v1/workspaces/${encodeURIComponent(String(args["workspaceId"]))}`;
  const doc = (args: Args, docPath = String(args["path"])): string => `${ws(args)}/docs/${encodeDocPath(docPath)}`;
  const docLink = (args: Args, marker?: string): { uiUrl: string } => ({
    uiUrl: buildDeepLinkHref(uiBase, {
      ws: String(args["workspaceId"]),
      docPath: String(args["path"]),
      section: null,
      ...(marker !== undefined ? { marker } : {}),
    }),
  });

  /** One request. A failure is already the tool result to return. */
  async function send(
    tool: string,
    method: "GET" | "POST" | "PUT" | "PATCH",
    pathname: string,
    init: {
      query?: Record<string, unknown>;
      body?: unknown;
      raw?: boolean;
      /** A POST that only reads (search): a lost answer is a failed read, not an uncertain write. */
      idempotent?: boolean;
      /** How a store refusal is worded: the write tools' envelope adds the stale-base recovery. */
      shape?: (error: DocError) => McpErrorEnvelope;
    } = {}
  ): Promise<Answer> {
    // #1648 review: the request goes to the path that was written, or
    // nowhere. A `.` / `..` in a workspace, a path or a marker id would
    // otherwise be resolved here into another document or workspace.
    let url: URL;
    try {
      url = requestUrl(pathname, target.origin);
    } catch (error: unknown) {
      if (!(error instanceof RequestPathRefusedError)) throw error;
      return { ok: false, result: errorResult(toErrorEnvelope({ code: "bad_request", detail: error.message })) };
    }
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    const signal = AbortSignal.timeout(timeoutMs);
    const mutates = method !== "GET" && init.idempotent !== true;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          ...headers,
          ...(init.raw === true ? { Accept: "*/*" } : {}),
          ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        // The API never redirects. Following one would replay a write's body
        // (a whole document, on a save) to another host or to plain http.
        redirect: "error",
        signal,
      });
    } catch (error: unknown) {
      if (signal.aborted) {
        if (mutates) throw new UncertainToolCallError(tool);
        return { ok: false, result: errorResult(toErrorEnvelope({ code: "server_error", detail: `No answer from ${target.origin} within ${Math.round(timeoutMs / 1000)} s.` })) };
      }
      // A GET, or a connect that never happened, is safe to report plainly; a
      // write lost after it left may already have landed.
      if (mutates && !connectRefused(error)) throw new UncertainToolCallError(tool);
      throw new Error(`Could not reach DraftMesh at ${target.origin}: ${causeText(error)}`, { cause: error });
    }
    const contentType = response.headers.get("content-type") ?? "";
    // A write the server accepted but whose answer was lost (a body that
    // failed or timed out mid-read) has landed: never invite a retry.
    const unreadable = (): Answer => {
      if (response.ok && mutates) throw new UncertainToolCallError(tool);
      return { ok: false, result: hostedError(502, null, target, toErrorEnvelope) };
    };
    if (response.ok && init.raw === true) {
      return { ok: true, status: response.status, body: null, bytes: new Uint8Array(await response.arrayBuffer()), contentType };
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      return unreadable();
    }
    let body: unknown = null;
    if (contentType.includes("json") && text !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (!response.ok) {
      return {
        ok: false,
        result: hostedError(response.status, body, target, init.shape ?? toErrorEnvelope),
        status: response.status,
        ...(isRecord(body) && typeof body["code"] === "string" ? { code: body["code"] } : {}),
        // #1582: kept for a door-level refusal that replaces this one.
        ...(isRecord(body) && body["code"] === "precondition_failed" ? { facts: staleFactsOf(body) } : {}),
      };
    }
    if (body === null) return unreadable();
    return { ok: true, status: response.status, body };
  }

  const get = (tool: string, pathname: string, query?: Record<string, unknown>) => send(tool, "GET", pathname, query === undefined ? {} : { query });
  const write = (tool: string, method: "POST" | "PUT" | "PATCH", pathname: string, body: unknown) =>
    send(tool, method, pathname, { body, shape: (error) => toWriteErrorEnvelope(error, sentBase(body)) });

  const markerFormatRefusal = (args: Args): CallToolResult | null => {
    const format = docFormatForPath(String(args["path"]));
    if (supportsMarkers(format)) return null;
    return errorResult(
      toWriteErrorEnvelope({
        code: "unsupported_format",
        detail: "This document type doesn't carry comments, suggestions, or approvals — change its content with save_doc instead.",
      })
    );
  };

  const mentionsBody = (args: Args): Record<string, unknown> =>
    Array.isArray(args["mentions"]) ? { mentions: args["mentions"] } : {};

  /** An addressee as the MCP door sends it: the name, and the principalId when given. */
  const assignedToBody = (assignee: unknown): Record<string, unknown> => {
    const named = isRecord(assignee) ? assignee : {};
    return {
      name: named["name"],
      ...(named["principalId"] !== undefined ? { principalId: named["principalId"] } : {}),
    };
  };

  /**
   * The MCP door's one-shot stale-base repair (#587 D2/D3, stale-rebase.ts),
   * over the two token-reachable reads it needs: the document now, and the
   * agent's base version. Retried once, only where the plan proves the
   * write means the same thing on the current version; anything else
   * answers the original stale-base refusal.
   */
  const readBaseAndNow = async (
    tool: string,
    args: Args,
    baseVersionId: string
  ): Promise<{ base: string; now: string; versionId: string } | null> => {
    const now = await get(tool, doc(args));
    if (!now.ok || !isRecord(now.body) || now.body["encoding"] !== "text") return null;
    if (now.body["versionId"] === baseVersionId) return null;
    const prior = await get(tool, doc(args), { versionId: baseVersionId });
    if (!prior.ok || !isRecord(prior.body) || prior.body["encoding"] !== "text") return null;
    return { base: String(prior.body["content"]), now: String(now.body["content"]), versionId: String(now.body["versionId"]) };
  };

  const isStale = (answer: Answer): boolean => !answer.ok && answer.code === "precondition_failed";

  const rebased = (answer: Answer, baseVersionId: string): Answer =>
    answer.ok && isRecord(answer.body) ? { ...answer, body: { ...answer.body, rebasedFrom: baseVersionId } } : answer;

  /**
   * `opts.rebase: false` — a sign-off request pins the whole document as the
   * caller read it; moving it onto a version the caller never read would ask
   * someone to approve text nobody checked, so a stale base is reported as is
   * (the MCP door does not rebase it either).
   */
  const addMarker = async (
    tool: string,
    args: Args,
    body: Record<string, unknown>,
    opts: { rebase?: boolean } = {}
  ): Promise<CallToolResult> => {
    const refused = markerFormatRefusal(args);
    if (refused !== null) return refused;
    const anchor = isRecord(args["anchor"]) ? args["anchor"] : {};
    const quote = String(anchor["quote"] ?? "");
    const baseVersionId = String(args["baseVersionId"]);
    const post = (base: string, spliceByteOffset: number) =>
      write(tool, "POST", `${doc(args)}/markers`, {
        baseVersionId: base,
        anchor: { quote, spliceByteOffset },
        ...body,
        ...mentionsBody(args),
        // Phase 4: who must decide, sent as given; the server checks it.
        ...(args["requires"] !== undefined ? { requires: args["requires"] } : {}),
      });
    let answer = await post(baseVersionId, typeof anchor["spliceByteOffset"] === "number" ? anchor["spliceByteOffset"] : 0);
    if (opts.rebase !== false && isStale(answer)) {
      const versions = await readBaseAndNow(tool, args, baseVersionId);
      if (versions !== null) {
        const plan = planAddMarkerRebase(versions.base, versions.now, quote);
        if (plan.ok) {
          answer = rebased(await post(versions.versionId, plan.spliceByteOffset), baseVersionId);
        } else if (plan.occurrences > 1) {
          return errorResult(
            toWriteErrorEnvelope({
              code: "precondition_failed",
              detail: `anchor_not_unique: the quote occurs ${plan.occurrences} times at your base or now`,
              // #1582: as the MCP door does, keep what the host's refusal knew.
              ...(answer.ok ? {} : answer.facts),
            })
          );
        }
      }
    }
    if (!answer.ok) return answer.result;
    const value = isRecord(answer.body) ? answer.body : {};
    const marker = isRecord(value["marker"]) ? value["marker"] : null;
    return jsonResult(
      withHostedUnresolved({ ...value, ...(marker !== null && typeof marker["id"] === "string" ? docLink(args, marker["id"]) : {}) }, args)
    );
  };

  const patchMarker = async (tool: string, args: Args, body: Omit<PatchMarkerBody, "baseVersionId">): Promise<CallToolResult> => {
    const refused = markerFormatRefusal(args);
    if (refused !== null) return refused;
    const markerId = String(args["markerId"]);
    const docPath = String(args["path"]);
    const baseVersionId = String(args["baseVersionId"]);
    const patch = (base: string) =>
      write(tool, "PATCH", `${doc(args)}/markers/${encodeURIComponent(markerId)}`, { baseVersionId: base, ...body });
    let answer = await patch(baseVersionId);
    if (isStale(answer)) {
      const versions = await readBaseAndNow(tool, args, baseVersionId);
      if (
        versions !== null &&
        planPatchMarkerRebase(versions.base, versions.now, markerId, docPath).ok &&
        // The patch, computed over exactly the bytes the retry's base admits,
        // must change nothing but the target marker's own envelope.
        rebasedPatchIsEnvelopeOnly(versions.now, markerId, { ...body, baseVersionId: versions.versionId }, docPath)
      ) {
        answer = rebased(await patch(versions.versionId), baseVersionId);
      }
    }
    if (!answer.ok) return answer.result;
    if (!isRecord(answer.body)) return jsonResult(answer.body);
    // #1181: the MCP door links the patched marker; the hosted CLI prints the same.
    const marker = isRecord(answer.body["marker"]) ? answer.body["marker"] : null;
    return jsonResult(
      withHostedUnresolved(
        { ...answer.body, ...(marker !== null && typeof marker["id"] === "string" ? docLink(args, marker["id"]) : {}) },
        args
      )
    );
  };

  const tools: Record<string, (args: Args) => Promise<CallToolResult>> = {
    async list_workspaces(args) {
      const answer = await get("list_workspaces", "/v1/workspaces");
      if (!answer.ok) return answer.result;
      // Every hosted row is a cloud reach: its `path` is a display name, never
      // a folder on this machine. Saying so keeps the CLI's folder logic
      // (cwd resolution, `--out` overwrite guard, `--ws <name>`) off it.
      const rows = (Array.isArray(answer.body) ? (answer.body as Record<string, unknown>[]) : []).map((row) => ({
        ...row,
        reach: "cloud" as const,
        ...(typeof row["name"] === "string" ? {} : typeof row["path"] === "string" ? { name: row["path"] } : {}),
      }));
      return jsonResult(args["verbose"] === true ? rows : rows.map((row) => compactWorkspaceRow(row)));
    },

    async list_docs(args) {
      const answer = await get("list_docs", `${ws(args)}/docs`, { pageSize: args["pageSize"], cursor: args["cursor"] });
      if (!answer.ok) return answer.result;
      const page = answer.body as { docs: object[]; nextCursor: string | null };
      return jsonResult(args["verbose"] === true ? page : compactDocListPage(page));
    },

    async read_doc(args) {
      const paging = args["offset"] !== undefined || args["limit"] !== undefined;
      if (paging && args["section"] !== undefined) {
        return errorResult(toErrorEnvelope({ code: "bad_request", detail: "Choose offset/limit paging or section, not both." }));
      }
      const answer = await get("read_doc", doc(args), paging ? undefined : { section: args["section"] });
      if (!answer.ok) return answer.result;
      const { externalDeciders: _deciders, ...read } = answer.body as Record<string, unknown>;
      if (paging) {
        if (read["encoding"] === "binary" || isPointerFormat(formatDescriptorForPath(String(args["path"]))?.format)) {
          return errorResult(toErrorEnvelope({ code: "bad_request", detail: "Paging applies to text documents, not binary documents or extracted pointer snapshots." }));
        }
        const projected = projectDocPage(
          read as unknown as Parameters<typeof projectDocPage>[0],
          args["offset"] as number | undefined,
          args["limit"] as number | undefined
        );
        if (!projected.ok) return errorResult(toErrorEnvelope(projected.error));
        return jsonResult({ ...projected.value, ...docLink(args) });
      }
      return jsonResult({ ...read, ...docLink(args) });
    },

    async search_docs(args) {
      const answer = await send("search_docs", "POST", `${ws(args)}/search`, {
        body: { query: args["query"], mode: args["mode"], limit: args["limit"] ?? AGENT_SEARCH_DEFAULT_LIMIT },
        idempotent: true,
      });
      if (!answer.ok) return answer.result;
      const page = answer.body as { hits: object[]; truncated?: boolean };
      return jsonResult(args["verbose"] === true ? page : compactSearchPage(page));
    },

    async read_workspace_map(args) {
      const answer = await get("read_workspace_map", `${ws(args)}/map`, {
        path: args["path"],
        depth: args["depth"],
        format: args["format"],
        changedSince: args["changedSince"],
      });
      if (!answer.ok) return answer.result;
      // The MCP door hands the markdown rendering over as plain text.
      const value = answer.body as Record<string, unknown>;
      return typeof value["markdown"] === "string"
        ? { content: [{ type: "text", text: value["markdown"] }] }
        : jsonResult(value);
    },

    async read_history(args) {
      const answer = await get("read_history", `${doc(args)}/history`, { pageSize: args["pageSize"], cursor: args["cursor"] });
      return answer.ok ? jsonResult(answer.body) : answer.result;
    },

    async read_doc_version(args) {
      const answer = await get("read_doc_version", doc(args), { versionId: args["versionId"] });
      if (!answer.ok) return answer.result;
      const value = answer.body as Record<string, unknown>;
      return jsonResult(
        value["encoding"] === "binary"
          ? { path: args["path"], versionId: args["versionId"], encoding: "binary", byteSize: value["byteSize"], contentHash: value["contentHash"] }
          : value
      );
    },

    async read_asset(args) {
      // Workspace-level only: REST has no document-scoped arm, so `docPath`
      // can only narrow nothing here and is not sent.
      const answer = await send("read_asset", "GET", `${ws(args)}/assets/${encodeDocPath(String(args["path"]))}`, { raw: true });
      if (!answer.ok) return answer.result;
      const bytes = answer.bytes ?? new Uint8Array();
      const contentType = (answer.contentType ?? "application/octet-stream").split(";")[0]!.trim();
      return {
        content: [
          { type: "text", text: JSON.stringify({ path: args["path"], contentType, byteSize: bytes.byteLength, contentHash: binaryContentHash(bytes) }) },
          { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: contentType },
        ],
      };
    },

    async query_markers(args) {
      const answer = await get("query_markers", `${ws(args)}/markers`, {
        assignedTo: args["assignedTo"],
        mentions: args["mentions"],
        status: args["status"],
        type: args["type"],
      });
      return answer.ok ? jsonResult(answer.body) : answer.result;
    },

    async find_questions(args) {
      const answer = await get("find_questions", doc(args));
      if (!answer.ok) return answer.result;
      const read = answer.body as { encoding: string; versionId: string; contentHash: string; content?: string; markers?: Annotation[] };
      const empty = { versionId: read.versionId, contentHash: read.contentHash, open: 0, resolved: 0, candidates: [], truncated: false, openQuestions: [], ...docLink(args) };
      if (read.encoding === "binary" || !supportsMarkers(docFormatForPath(String(args["path"])))) return jsonResult(empty);
      const questions = (read.markers ?? []).filter((marker) => marker.type === "question");
      const openQuestions = questions.filter((marker) => marker.status === "open");
      const existingAnchors = questions.map((marker) => marker.anchor).filter((quote): quote is string => quote !== undefined);
      const detected = detectEmbeddedQuestions(read.content ?? "", { existingAnchors });
      return jsonResult({
        versionId: read.versionId,
        contentHash: read.contentHash,
        open: openQuestions.length,
        resolved: questions.length - openQuestions.length,
        candidates: detected.candidates,
        truncated: detected.truncated,
        openQuestions,
        ...docLink(args),
      });
    },

    add_comment: (args) => addMarker("add_comment", args, { type: "comment", payload: { text: args["text"] } }),

    async ask_question(args) {
      const options = Array.isArray(args["options"]) ? { options: args["options"] } : {};
      const payload = { prompt: args["prompt"], ...options };
      const assignee = args["assignedTo"];
      if (assignee === undefined) return addMarker("ask_question", args, { type: "question", payload });
      // Phase 4: any credential may assign; the server's policy decides whom.
      // Sent as the MCP door sends it: a name, and the principalId when known.
      return addMarker("ask_question", args, { type: "question", payload, assignedTo: assignedToBody(assignee) });
    },

    suggest_edit: (args) =>
      addMarker("suggest_edit", args, {
        type: "suggestion",
        payload: {
          op: args["op"],
          ...(args["replacement"] !== undefined ? { replacement: args["replacement"] } : {}),
          ...(args["note"] !== undefined ? { text: args["note"] } : {}),
        },
      }),

    reply_to_marker: (args) =>
      patchMarker("reply_to_marker", args, { addReply: { text: String(args["text"]), ...(mentionsBody(args) as { mentions?: PrincipalRef[] }) } }),

    async answer_question(args) {
      const refused = markerFormatRefusal(args);
      if (refused !== null) return refused;
      // The MCP door's type gate: answering resolves, so only a question.
      const seen = await get("answer_question", doc(args));
      if (seen.ok && isRecord(seen.body) && Array.isArray(seen.body["markers"])) {
        const target = (seen.body["markers"] as Annotation[]).find((marker) => marker.id === args["markerId"]);
        if (target !== undefined && target.type !== "question") {
          return errorResult(
            toWriteErrorEnvelope({
              code: "bad_request",
              detail:
                `Marker ${String(args["markerId"])} is a ${target.type}, not a question. ` +
                "answer_question answers AND resolves, so it only accepts question markers — use reply_to_marker to respond on this one, and set_marker_status if it genuinely needs closing.",
            })
          );
        }
      }
      // `because` (#1173): an optional line after a choice label, as plain reply text.
      const because = typeof args["because"] === "string" ? args["because"] : undefined;
      return patchMarker("answer_question", args, {
        addReply: { text: composeChoiceAnswer(String(args["text"]), because) },
        status: "resolved",
      });
    },

    set_marker_status: (args) => patchMarker("set_marker_status", args, { status: args["status"] as PatchMarkerBody["status"] }),

    async decide_suggestion(args) {
      const refused = markerFormatRefusal(args);
      if (refused !== null) return refused;
      // Issue #1171: a reject may say why; a reason on an accept is refused,
      // as on the MCP door, rather than silently dropped.
      const reason = normalizeRejectReason(args["reason"]);
      if (!reason.ok) return errorResult(toWriteErrorEnvelope({ code: "bad_request", detail: reason.error }));
      if (args["action"] === "accept" && reason.value !== undefined) {
        return errorResult(toWriteErrorEnvelope({ code: "bad_request", detail: "reason applies only to reject" }));
      }
      const answer = await send("decide_suggestion", "PATCH", `${doc(args)}/markers/${encodeURIComponent(String(args["markerId"]))}`, {
        body: {
          baseVersionId: args["baseVersionId"],
          action: args["action"],
          ...(reason.value !== undefined ? { reason: reason.value } : {}),
        },
        // A token decides as far as the person's own connector setting
        // allows, so a refusal names that setting, as the connector door does.
        shape: (error) => {
          const named = withDecideRequirements(error, "user-opt-in");
          const envelope = toWriteErrorEnvelope(named);
          const hint = decideRequirementsHint(named);
          return hint === "" ? envelope : { ...envelope, message: `${envelope.message}${hint}` };
        },
      });
      if (!answer.ok) return answer.result;
      const decided = answer.body as { versionId: string; content: string; outdated?: unknown };
      const metadata = {
        versionId: decided.versionId,
        contentHash: textContentHash(String(args["path"]), decided.content),
        decision: args["action"] === "accept" ? "accepted" : "rejected",
        markerId: args["markerId"],
        ...(reason.value !== undefined ? { reason: reason.value } : {}),
        // #741 D12, as the MCP door answers: the sign-offs this Accept staled.
        ...(Array.isArray(decided.outdated) ? { outdated: decided.outdated } : {}),
        ...docLink(args),
      };
      return jsonResult(args["includeContent"] === false ? metadata : { ...metadata, content: decided.content });
    },

    async save_doc(args) {
      if (args["section"] !== undefined || args["append"] !== undefined || args["edits"] !== undefined || args["chunk"] !== undefined) {
        return errorResult(
          toWriteErrorEnvelope({
            code: "bad_request",
            detail: "Hosted mode saves whole documents only: send the complete content (doc save --from <file>), not --section, --append, --edits or chunks.",
          })
        );
      }
      const answer = await send("save_doc", "PUT", doc(args), {
        body: {
          baseVersionId: args["baseVersionId"] ?? "",
          ...(args["contentBase64"] !== undefined ? { contentBase64: args["contentBase64"] } : { content: args["content"] }),
          ...(args["preserveMarkers"] !== undefined ? { preserveMarkers: args["preserveMarkers"] } : {}),
        },
        shape: (error) => toWriteErrorEnvelope(error, sentBase(args)),
      });
      if (!answer.ok) return answer.result;
      // As the MCP door answers: an image (no page in the app) with its
      // content hash; anything else with its link and without the hash.
      const { contentHash, ...rest } = answer.body as Record<string, unknown>;
      return jsonResult(isWritableAssetPath(String(args["path"])) ? { ...rest, contentHash } : { ...rest, ...docLink(args) });
    },

    async describe_doc(args) {
      const answer = await send("describe_doc", "PUT", `${doc(args)}/summary`, {
        body: { contentHash: args["contentHash"], summary: args["summary"] },
        shape: toWriteErrorEnvelope,
      });
      return answer.ok ? jsonResult(answer.body) : answer.result;
    },

    // #1586: not offered in `ws --help` (HOSTED_TOOLS), but an old habit still
    // gets the way through rather than the generic sentence.
    async create_workspace() {
      return notPermitted(
        "`draftmesh ws create` is not available to the DraftMesh CLI: create the workspace in the DraftMesh web app, " +
          "then find it with `draftmesh ws list`."
      );
    },

    // Phase 4: a person or an agent may be asked; `requires` insists on a
    // person (addMarker forwards it). Doc-level: the anchor is ignored.
    request_sign_off: (args) =>
      addMarker(
        "request_sign_off",
        args,
        {
          type: "approval_request",
          payload: {
            ...(args["note"] !== undefined ? { note: args["note"] } : {}),
            ...(args["dueDate"] !== undefined ? { dueDate: args["dueDate"] } : {}),
          },
          assignedTo: assignedToBody(args["assignedTo"]),
        },
        { rebase: false }
      ),

    async approve_doc(args) {
      const decision = args["decision"] === "changes_requested" ? "changes_requested" : "approved";
      const answer = await write("approve_doc", "POST", `${doc(args)}/approvals`, {
        decision: args["decision"] ?? "approved",
        baseVersionId: args["baseVersionId"],
        ...(args["note"] !== undefined ? { note: args["note"] } : {}),
      });
      if (!answer.ok) return answer.result;
      const value = isRecord(answer.body) ? answer.body : {};
      const byline = approvalByline(value, decision);
      return jsonResult({ ...value, ...(byline !== undefined ? { byline } : {}), ...docLink(args) });
    },

    async rename_doc(args) {
      const answer = await write("rename_doc", "POST", `${ws(args)}/rename`, {
        from: args["from"],
        to: args["to"],
        baseVersionId: args["baseVersionId"],
      });
      return answer.ok ? jsonResult(answer.body) : answer.result;
    },

    async rollback_doc(args) {
      const answer = await write("rollback_doc", "POST", `${doc(args)}/rollback`, { versionId: args["versionId"] });
      return answer.ok ? jsonResult(answer.body) : answer.result;
    },
  };

  return {
    async callTool(name, args) {
      const tool = tools[name];
      if (tool === undefined) {
        return notPermitted(`\`${name}\` is not available to the DraftMesh CLI. ${TOKEN_UNREACHABLE}`);
      }
      // #1248: name what was not found from the caller's own arguments, as
      // the MCP door does for every handler (packages/mcp/src/server.ts).
      return nameWhatWasNotFound(await tool(args), args);
    },
    async close() {
      await route?.close();
    },
  };
}
