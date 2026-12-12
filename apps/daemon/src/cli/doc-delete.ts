// ---------------------------------------------------------------------------
// `draftmesh doc delete`, `draftmesh doc restore`, `draftmesh ws deleted`
// (issue #1648, specs/document-delete-design.md §4.6, D4, D17).
//
// Deleting is a tombstone: one new version that removes the path and no
// bytes, and restore brings the last bytes back as another version. No MCP
// tool exists for either act (agents cannot delete, D3), so the registry has
// nothing to project: like `ws export|import` (workspace-archive.ts) these
// are hand-written plain HTTP verbs over the hosted `/v1` routes, sending the
// same bearer credential and agent label the hosted tool client sends.
//
//   DELETE /v1/workspaces/{ws}/docs/{path}?baseVersionId=   → { versionId, path, lastVersionId?, referencedBy? }
//   POST   /v1/workspaces/{ws}/docs/{path}/restore          → { versionId, path, restoredFrom }
//   GET    /v1/workspaces/{ws}/deleted?pageSize=&cursor=    → { items, nextCursor, historyWindowStart? }
//
// One path per call: no glob and no recursion. A bulk removal is a loop the
// caller writes, one audited version per file.
// ---------------------------------------------------------------------------

import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AGENT_IDENTITY_HEADER, encodeAgentHeaderValue } from "@draftmesh/mcp/identity";
import { ASSET_VERSION_HEADER, isKnownDocPath, isSyncableAssetPath } from "@draftmesh/contracts";
import { positionals } from "./command.js";
import { connectRefused } from "./connect-refused.js";
import { docPathProblem, requestUrl, workspaceProblem } from "./doc-path.js";
import type { HostedTarget } from "./hosted-mode.js";
import { cliUserAgentHeader } from "./user-agent.js";
import { HOSTED_NO_WORKSPACE_MESSAGE } from "./workspace.js";

export type DocDeleteVerb = "delete" | "restore" | "deleted";

/** The `doc` group's rows for these verbs, beside the registry-derived ones. */
export const DOC_DELETE_HELP_ROWS: ReadonlyArray<{ command: string; summary: string }> = [
  { command: "delete", summary: "Delete a document or image. It can be restored." },
  { command: "restore", summary: "Restore a deleted document or image as a new version." },
];

/** The `ws` group's row. */
export const WS_DELETED_HELP_ROWS: ReadonlyArray<{ command: string; summary: string }> = [
  { command: "deleted", summary: "List a workspace's deleted files that can be restored." },
];

const BASE_FLAG = "--base-version-id";

export const DOC_DELETE_HELP = [
  `Usage: draftmesh doc delete <path> --ws <workspaceId> [${BASE_FLAG} <versionId>] [--json]`,
  "",
  "Delete one document or image from a workspace (DELETE /v1/workspaces/{ws}/docs/{path}).",
  "The delete is one new version that removes the file from the workspace, search and exports.",
  "Every earlier version is kept, and `draftmesh doc restore` brings the file back as it was,",
  "comments and suggestions included. Shares and guest links on the file are not revoked.",
  "",
  "The file is read first and deleted against the version that read returned: if it changed in",
  "between, the delete is refused and nothing is removed. One path per call, with no pattern and",
  "no folder: to remove several files, run the command once for each.",
  "",
  "Needs a personal API token of your own at edit capability, and Edit on the whole workspace.",
  "Agents, and tokens bound to a personal agent, cannot delete.",
  "",
  "Options:",
  "  --ws <workspaceId>             The workspace (or set DRAFTMESH_WS).",
  `  ${BASE_FLAG} <versionId>  Delete against this version instead of reading the file first.`,
  "  --json                         Print machine-readable output.",
  "  -h, --help                     Print this help and exit without contacting DraftMesh.",
].join("\n");

export const DOC_RESTORE_HELP = [
  "Usage: draftmesh doc restore <path> --ws <workspaceId> [--json]",
  "",
  "Restore a deleted document or image (POST /v1/workspaces/{ws}/docs/{path}/restore). The",
  "file's last bytes come back at the same path as one new version, comments and suggestions",
  "included. `draftmesh ws deleted` lists what can be restored. A path that is in use again, or",
  "that has no deleted file, is refused and nothing is written.",
  "",
  "Needs a personal API token of your own at edit capability, and Edit on the whole workspace.",
  "Agents, and tokens bound to a personal agent, cannot restore.",
  "",
  "Options:",
  "  --ws <workspaceId>   The workspace (or set DRAFTMESH_WS).",
  "  --json               Print machine-readable output.",
  "  -h, --help           Print this help and exit without contacting DraftMesh.",
].join("\n");

export const WS_DELETED_HELP = [
  "Usage: draftmesh ws deleted <workspaceId> [--json]",
  "",
  "List the deleted documents and images of a workspace that can be restored, newest first",
  "(GET /v1/workspaces/{ws}/deleted): the path, when it was deleted and by whom. Restore one",
  "with `draftmesh doc restore <path> --ws <workspaceId>`. Open to people with Edit on the whole",
  "workspace and to the organization's auditors (who can list, but not restore).",
  "",
  "Options:",
  "  --ws <workspaceId>   Name the workspace by flag instead of positionally (or set DRAFTMESH_WS).",
  "  --json               Print machine-readable output.",
  "  -h, --help           Print this help and exit without contacting DraftMesh.",
].join("\n");

/** How long one request waits for its answer. */
export const DOC_DELETE_TIMEOUT_MS = 60_000;

/** The deleted list is read this many rows at a time, to the end. */
const DELETED_PAGE_SIZE = 200;
/** A host that never ends its cursor chain is not followed forever. */
const DELETED_MAX_PAGES = 500;

/** The verb `argv` names (`doc delete|restore …`, `ws deleted …`), else null. */
export function docDeleteVerb(argv: readonly string[]): DocDeleteVerb | null {
  const words = positionals(argv);
  if (words[0] === "doc") return words[1] === "delete" || words[1] === "restore" ? words[1] : null;
  if (words[0] === "ws") return words[1] === "deleted" ? "deleted" : null;
  return null;
}

export function docDeleteHelp(verb: DocDeleteVerb): string {
  return verb === "delete" ? DOC_DELETE_HELP : verb === "restore" ? DOC_RESTORE_HELP : WS_DELETED_HELP;
}

const commandOf = (verb: DocDeleteVerb): string => (verb === "deleted" ? "ws deleted" : `doc ${verb}`);

export interface DocDeleteInvocation {
  verb: DocDeleteVerb;
  workspaceId: string;
  /** The document or image path; "" for `ws deleted`. */
  path: string;
  /** `--base-version-id`, `doc delete` only. */
  baseVersionId: string | null;
  json: boolean;
}

export type ParseDocDeleteResult = { ok: true; value: DocDeleteInvocation } | { ok: false; message: string };

/**
 * Parse one of the three verbs. Every refusal is a usage error (exit 2) that
 * names the verb's usage line; nothing here touches the network.
 */
export function parseDocDeleteArgs(argv: readonly string[], env: NodeJS.ProcessEnv = {}): ParseDocDeleteResult {
  const verb = docDeleteVerb(argv);
  if (verb === null) return { ok: false, message: "draftmesh: expected `doc delete`, `doc restore` or `ws deleted`." };
  const usage = docDeleteHelp(verb).split("\n")[0]!;
  const refuse = (why: string): ParseDocDeleteResult => ({ ok: false, message: `draftmesh ${commandOf(verb)}: ${why}\n${usage}` });
  // `--agent` is read by resolveCliAgentName.
  const valueFlags = new Set(verb === "delete" ? ["--ws", "--agent", BASE_FLAG] : ["--ws", "--agent"]);
  const [group, word] = verb === "deleted" ? ["ws", "deleted"] : ["doc", verb];
  const values = new Map<string, string>();
  const rest: string[] = [];
  let json = false;
  let skippedGroup = false;
  let skippedVerb = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg.startsWith("-") && arg !== "-") {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      if (flag === "--json" && eq === -1) {
        json = true;
        continue;
      }
      if (!valueFlags.has(flag)) return refuse(`unknown option '${flag}'.`);
      const value = eq === -1 ? argv[index + 1] : arg.slice(eq + 1);
      if (eq === -1) index += 1;
      if (value === undefined || value === "" || (eq === -1 && value.startsWith("-"))) return refuse(`${flag} needs a value.`);
      if (values.has(flag)) return refuse(`${flag} was given twice.`);
      values.set(flag, value);
      continue;
    }
    if (!skippedGroup && arg === group) {
      skippedGroup = true;
      continue;
    }
    if (skippedGroup && !skippedVerb && arg === word) {
      skippedVerb = true;
      continue;
    }
    rest.push(arg);
  }
  const flagged = values.get("--ws");
  const fromEnv = env["DRAFTMESH_WS"] !== undefined && env["DRAFTMESH_WS"].trim() !== "" ? env["DRAFTMESH_WS"] : undefined;

  if (verb === "deleted") {
    if (rest.length > 1) return refuse(`unexpected argument '${rest[1]}'.`);
    const positional = rest[0];
    if (positional !== undefined && flagged !== undefined && positional !== flagged) {
      return refuse("name the workspace once, positionally or with --ws.");
    }
    const workspaceId = positional ?? flagged ?? fromEnv;
    if (workspaceId === undefined || workspaceId.trim() === "") return refuse("name the workspace to list.");
    const wsProblem = workspaceProblem(workspaceId);
    if (wsProblem !== null) return refuse(wsProblem);
    return { ok: true, value: { verb, workspaceId, path: "", baseVersionId: null, json } };
  }

  if (rest.length === 0) return refuse(`name the document or image to ${verb}.`);
  if (rest.length > 1) {
    return refuse(`unexpected argument '${rest[1]}'. One path per call: run the command once for each file.`);
  }
  const path = rest[0]!;
  // The shared check (doc-path.ts): a `.`, `..` or empty segment would send
  // the act to another file, or out of the workspace named.
  const pathProblem = path.trim() === "" ? "the path is empty." : docPathProblem(path);
  if (pathProblem !== null) return refuse(pathProblem);
  const workspaceId = flagged ?? fromEnv;
  if (workspaceId === undefined || workspaceId.trim() === "") return refuse(HOSTED_NO_WORKSPACE_MESSAGE);
  const wsProblem = workspaceProblem(workspaceId);
  if (wsProblem !== null) return refuse(wsProblem);
  return { ok: true, value: { verb, workspaceId, path, baseVersionId: values.get(BASE_FLAG) ?? null, json } };
}

export interface DocDeleteSeams {
  target: HostedTarget;
  fetch: FetchLike;
  agentName: string;
  env?: NodeJS.ProcessEnv;
  log(message: string): void;
  warn(message: string): void;
  /** For a 401: what to check (hosted-client's unauthorizedHint). */
  unauthorizedHint?(target: HostedTarget): string;
  /** Test seam: DOC_DELETE_TIMEOUT_MS. */
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function causeText(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : null;
  const own = error instanceof Error ? error.message : String(error);
  return cause !== null && cause !== own ? `${own} (${cause})` : own;
}

/** One path segment per `/`, each encoded: `a b/c.md` → `a%20b/c.md` (as hosted-client's encodeDocPath). */
function encodePath(docPath: string): string {
  return docPath.split("/").map(encodeURIComponent).join("/");
}

/** A value shown on a terminal line: control characters never reach it. */
function shown(value: string): string {
  let out = "";
  for (const unit of value) {
    const code = unit.charCodeAt(0);
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 ? "?" : unit;
  }
  return out;
}

/** A path as one shell word, for the command the success line prints. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_./@%+=:,-]+$/.test(value) ? value : `'${shown(value).replace(/'/g, `'\\''`)}'`;
}

type Reply =
  | { kind: "answer"; status: number; ok: boolean; body: unknown; assetVersion?: string }
  | { kind: "failed"; error: unknown; timedOut: boolean };

/**
 * What the host said, in its own words: the envelope's message, its detail,
 * and the machine-readable reason with the capability facts, else the status.
 */
function hostWords(reply: { status: number; body: unknown }): string {
  const { body } = reply;
  if (isRecord(body) && typeof body["message"] === "string" && body["message"] !== "") {
    const detail = typeof body["detail"] === "string" && body["detail"] !== "" ? ` (${shown(body["detail"])})` : "";
    const facts = (["reason", "required", "capability"] as const)
      .filter((key) => typeof body[key] === "string" && body[key] !== "")
      .map((key) => `${key}: ${shown(String(body[key]))}`);
    return `${shown(body["message"])}${detail}${facts.length === 0 ? "" : ` [${facts.join(", ")}]`}`;
  }
  if (isRecord(body) && typeof body["error"] === "string") return `HTTP ${reply.status} ${shown(body["error"])}`;
  return `HTTP ${reply.status}`;
}

/** A last segment the document routes read as a route of the document before it, for any method. */
const SUFFIX_ROUTES: ReadonlySet<string> = new Set([
  "agent-tasks", "agents", "approvals", "markers", "summary", "history", "questions", "rollback",
]);

/**
 * The route the host would read `path` as instead of a file, else null. The
 * document routes dispatch on a path's last segments before they look at the
 * method (routes/docs.ts `documentsRoute`; the token gate's
 * `classifyAgentRoute` mirrors it), so a file at `x/history` or
 * `a/markers/b.md` is not addressable there by anyone, with the delete switch
 * on or off: a request for it is a request to the other route. For a restore
 * the request path is `{path}/restore`, which only a path ending in
 * `markers` turns into another route (the marker one).
 */
export function shadowingRoute(verb: "delete" | "restore", path: string): string | null {
  const segments = path.split("/");
  const last = segments.at(-1) ?? "";
  if (verb === "restore") return segments.length >= 2 && last === "markers" ? "markers" : null;
  if (segments.length >= 4 && last === "cancel" && segments.at(-3) === "agent-tasks") return "agent-tasks";
  if (segments.length >= 2 && SUFFIX_ROUTES.has(last)) return last;
  if (segments.length >= 3 && segments.at(-2) === "markers") return "markers";
  return null;
}

/**
 * The host's answer says these routes are not there (D22: the switch is off,
 * or the host predates the build): the document core's 405 for a DELETE or a
 * POST …/restore, and the token gate's `api_token_not_permitted`, which it
 * gives a token for a route it does not know. With the routes on, neither is
 * an answer for a path the delete routes can address: the gate admits every
 * token to them and the refusals come from the resolver under other reasons.
 * A path those routes cannot address (`shadowingRoute`) gets the same two
 * answers with the routes on, so it is refused before any request and never
 * reaches this test. The deleted list's 404 for a signed-in session is NOT
 * one of these answers: it is also the answer for a workspace the caller
 * cannot reach.
 */
function routeAbsent(reply: { status: number; body: unknown }): boolean {
  if (reply.status === 405) return true;
  return reply.status === 403 && isRecord(reply.body) && reply.body["reason"] === "api_token_not_permitted";
}

/**
 * Run a parsed `doc delete` / `doc restore` / `ws deleted`. Exit 0 on
 * success, 1 on a refused or failed request, 2 on a usage error.
 */
export async function runDocDelete(argv: readonly string[], seams: DocDeleteSeams): Promise<{ exitCode: 0 | 1 | 2 }> {
  const helpVerb = docDeleteVerb(argv);
  if (helpVerb !== null && argv.some((arg) => arg === "--help" || arg === "-h")) {
    seams.log(docDeleteHelp(helpVerb));
    return { exitCode: 0 };
  }
  const parsed = parseDocDeleteArgs(argv, seams.env ?? {});
  if (!parsed.ok) {
    seams.warn(parsed.message);
    return { exitCode: 2 };
  }
  const { verb, workspaceId, path, json } = parsed.value;
  const { target } = seams;
  const command = `draftmesh ${commandOf(verb)}`;
  const timeoutMs = seams.timeoutMs ?? DOC_DELETE_TIMEOUT_MS;
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...cliUserAgentHeader(),
    [AGENT_IDENTITY_HEADER]: encodeAgentHeaderValue(seams.agentName),
    ...(target.token === null ? {} : { Authorization: `Bearer ${target.token}` }),
  };
  const wsBase = `/v1/workspaces/${encodeURIComponent(workspaceId)}`;
  const docUrl = `${wsBase}/docs/${encodePath(path)}`;

  async function request(method: "GET" | "POST" | "DELETE", pathname: string, query: Record<string, string> = {}, raw = false): Promise<Reply> {
    // Throws rather than send a request that would not arrive at this path.
    const url = requestUrl(pathname, target.origin);
    if (!url.pathname.startsWith(`${wsBase}/`) && pathname !== "/v1/identity") throw new Error(`draftmesh: refused to send a request outside workspace ${workspaceId}.`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await seams.fetch(url, {
        method,
        headers: raw ? { ...headers, Accept: "*/*" } : headers,
        // The API never redirects; a followed one would replay the act elsewhere.
        redirect: "error",
        signal,
      });
      if (raw && response.ok) {
        // Only that the bytes are there matters: they are not kept.
        await response.body?.cancel().catch(() => {});
        const assetVersion = response.headers.get(ASSET_VERSION_HEADER);
        return {
          kind: "answer",
          status: response.status,
          ok: true,
          body: null,
          ...(assetVersion !== null && assetVersion !== "" ? { assetVersion } : {}),
        };
      }
      const text = await response.text();
      let body: unknown = null;
      try {
        body = text === "" ? null : (JSON.parse(text) as unknown);
      } catch {
        body = null;
      }
      return { kind: "answer", status: response.status, ok: response.ok, body };
    } catch (error: unknown) {
      return { kind: "failed", error, timedOut: signal.aborted };
    }
  }

  /** A failed read, or an act that never left: safe to report plainly. */
  const unreachable = (reply: Extract<Reply, { kind: "failed" }>): string =>
    reply.timedOut
      ? `Could not reach DraftMesh at ${target.origin}: no answer within ${Math.round(timeoutMs / 1000)} s.`
      : `Could not reach DraftMesh at ${target.origin}: ${causeText(reply.error)}`;

  /** A refused request in the host's words, with what to check for a 401. */
  const refusedText = (reply: Extract<Reply, { kind: "answer" }>): string => {
    const hint = reply.status === 401 && seams.unauthorizedHint !== undefined ? ` ${seams.unauthorizedHint(target)}` : "";
    return `${hostWords(reply)}${hint}`;
  };

  const notSupported = (reply: Extract<Reply, { kind: "answer" }>): string =>
    `${command}: the DraftMesh site at ${target.origin} does not support deleting and restoring documents yet. ` +
    `Nothing was changed. (It answered: ${hostWords(reply)})`;

  /**
   * What the CLI knows about a refused act beyond the host's words. A bare
   * `forbidden` is what an agent and a token bound to a personal agent get,
   * but so do people who lack the reach, so the agent sentence is said only
   * when the credential is known to be one: a `dm_agt_` credential by its
   * prefix, or a token `GET /v1/identity` (what `whoami` reads) says is bound.
   */
  const actHint = async (reply: Extract<Reply, { kind: "answer" }>): Promise<string> => {
    const body = isRecord(reply.body) ? reply.body : {};
    if (body["code"] !== "forbidden") return "";
    if (body["reason"] === "api_token_ceiling") {
      return " This token's capability is below edit: sign in with `draftmesh login --capability edit`, or use a token minted at edit.";
    }
    if (body["reason"] !== undefined) return "";
    if (target.token?.startsWith("dm_agt_") === true) {
      return " This credential is a registered agent's, and agents cannot delete or restore documents.";
    }
    const identity = await request("GET", "/v1/identity");
    if (identity.kind !== "answer" || !identity.ok || !isRecord(identity.body)) return "";
    const token = identity.body["apiToken"];
    if (isRecord(token) && isRecord(token["agent"])) {
      const name = typeof token["agent"]["name"] === "string" ? ` (${shown(token["agent"]["name"])})` : "";
      return ` This token is bound to a personal agent${name}, and agents cannot delete or restore documents: use a token of your own that is bound to no agent.`;
    }
    if (identity.body["principalKind"] === "agent") return " This credential is an agent's, and agents cannot delete or restore documents.";
    return "";
  };

  // -------------------------------------------------------------------------
  // ws deleted
  // -------------------------------------------------------------------------
  if (verb === "deleted") {
    const items: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    let historyWindowStart: string | null = null;
    for (let page = 0; ; page += 1) {
      const reply = await request("GET", `${wsBase}/deleted`, {
        pageSize: String(DELETED_PAGE_SIZE),
        ...(cursor === null ? {} : { cursor }),
      });
      if (reply.kind === "failed") {
        seams.warn(unreachable(reply));
        return { exitCode: 1 };
      }
      if (!reply.ok) {
        if (routeAbsent(reply)) {
          seams.warn(notSupported(reply));
        } else if (reply.status === 404) {
          // Not distinguishable from here: say so rather than guess.
          seams.warn(
            `${command}: ${refusedText(reply)} Either workspace ${shown(workspaceId)} does not exist or this credential cannot ` +
              `list its deleted files, or the DraftMesh site at ${target.origin} does not support deleting documents yet; ` +
              "the answer is the same for each."
          );
        } else {
          seams.warn(`${command}: ${refusedText(reply)}${await actHint(reply)}`);
        }
        return { exitCode: 1 };
      }
      const body = reply.body;
      if (!isRecord(body) || !Array.isArray(body["items"])) {
        seams.warn(`${command}: the answer from ${target.origin} could not be read.`);
        return { exitCode: 1 };
      }
      for (const row of body["items"] as unknown[]) {
        if (isRecord(row) && typeof row["path"] === "string") items.push(row);
      }
      if (typeof body["historyWindowStart"] === "string") historyWindowStart = body["historyWindowStart"];
      const next = body["nextCursor"];
      if (typeof next !== "string" || next === "" || next === cursor) break;
      if (page + 1 >= DELETED_MAX_PAGES) {
        seams.warn(`${command}: stopped after ${DELETED_MAX_PAGES} pages; the list below is incomplete.`);
        break;
      }
      cursor = next;
    }
    if (json) {
      seams.log(JSON.stringify({ workspaceId, items, ...(historyWindowStart === null ? {} : { historyWindowStart }) }));
      return { exitCode: 0 };
    }
    if (items.length === 0) {
      seams.log(`No deleted files in workspace ${shown(workspaceId)}.`);
    } else {
      seams.log(`${items.length} deleted file${items.length === 1 ? "" : "s"} in workspace ${shown(workspaceId)}, newest first:`);
      for (const row of items) {
        const by = isRecord(row["deletedBy"]) && typeof row["deletedBy"]["name"] === "string" ? row["deletedBy"]["name"] : null;
        const facts = [
          typeof row["kind"] === "string" ? row["kind"] : null,
          typeof row["deletedAt"] === "string" ? `deleted ${row["deletedAt"]}` : null,
          by === null ? null : `by ${by}`,
          typeof row["bytes"] === "number" ? `${row["bytes"]} bytes` : null,
        ].filter((fact): fact is string => fact !== null);
        seams.log(`  ${shown(String(row["path"]))}${facts.length === 0 ? "" : `  (${shown(facts.join(", "))})`}`);
      }
      seams.log(`Restore one with: draftmesh doc restore <path> --ws ${shellWord(workspaceId)}`);
    }
    if (historyWindowStart !== null) {
      seams.log(`Files deleted before ${shown(historyWindowStart)} are outside this plan's history window and are not listed.`);
    }
    return { exitCode: 0 };
  }

  const shadow = shadowingRoute(verb, path);
  if (shadow !== null) {
    seams.warn(
      `${command}: ${shown(path)} cannot be ${verb === "delete" ? "deleted" : "restored"} through the DraftMesh API. ` +
        `A request for it is read as the \`${shadow}\` route of the document before it, not as a file, ` +
        "whoever asks. Nothing was sent and nothing was changed."
    );
    return { exitCode: 1 };
  }
  const restoreCommand = `draftmesh doc restore ${shellWord(path)} --ws ${shellWord(workspaceId)}`;

  // -------------------------------------------------------------------------
  // doc restore
  // -------------------------------------------------------------------------
  if (verb === "restore") {
    const reply = await request("POST", `${docUrl}/restore`);
    if (reply.kind === "failed") {
      seams.warn(
        connectRefused(reply.error)
          ? unreachable(reply)
          : `${command}: ${reply.timedOut ? `no answer from ${target.origin} within ${Math.round(timeoutMs / 1000)} s` : `the connection to ${target.origin} failed (${causeText(reply.error)})`}. ` +
              `The restore may or may not have landed: read ${shown(path)} before running it again.`
      );
      return { exitCode: 1 };
    }
    if (!reply.ok) {
      const code = isRecord(reply.body) ? reply.body["code"] : undefined;
      if (routeAbsent(reply)) {
        seams.warn(notSupported(reply));
      } else if (code === "not_found") {
        seams.warn(
          `${command}: ${refusedText(reply)} There is no deleted file to restore at ${shown(path)} that this credential can see ` +
            `(or the site at ${target.origin} does not support restoring yet; the answer is the same). ` +
            `\`draftmesh ws deleted ${shellWord(workspaceId)}\` lists what can be restored.`
        );
      } else if (code === "already_exists") {
        seams.warn(`${command}: ${refusedText(reply)} A file is live at ${shown(path)}; nothing was restored.`);
      } else {
        seams.warn(`${command}: ${refusedText(reply)}${await actHint(reply)}`);
      }
      return { exitCode: 1 };
    }
    const body = isRecord(reply.body) ? reply.body : null;
    if (body === null || typeof body["versionId"] !== "string") {
      seams.warn(`${command}: DraftMesh accepted the restore but its answer could not be read. Read ${shown(path)} to confirm it.`);
      return { exitCode: 1 };
    }
    if (json) {
      seams.log(JSON.stringify({ workspaceId, ...body }));
      return { exitCode: 0 };
    }
    seams.log(`Restored ${shown(path)} in workspace ${shown(workspaceId)}.`);
    seams.log(`Version: ${shown(body["versionId"])}`);
    if (typeof body["restoredFrom"] === "string") seams.log(`Restored from: ${shown(body["restoredFrom"])}`);
    return { exitCode: 0 };
  }

  // -------------------------------------------------------------------------
  // doc delete: read, then delete against what was read (D5)
  // -------------------------------------------------------------------------
  let base = parsed.value.baseVersionId;
  const readFirst = base === null;
  if (base === null) {
    const image = !isKnownDocPath(path) && isSyncableAssetPath(path);
    const assetUrl = `${wsBase}/assets/${encodePath(path)}`;
    /** The image's own read: its bytes are there, and (§4.1) the version they were read at. */
    const readImage = async (): Promise<{ ok: true; version: string | null } | { ok: false }> => {
      const asset = await request("GET", assetUrl, {}, true);
      if (asset.kind === "failed") {
        seams.warn(unreachable(asset));
        return { ok: false };
      }
      if (!asset.ok) {
        seams.warn(`${command}: could not read ${shown(path)}: ${refusedText(asset)} Nothing was deleted.`);
        return { ok: false };
      }
      return { ok: true, version: asset.assetVersion ?? null };
    };
    if (image) {
      const first = await readImage();
      if (!first.ok) return { exitCode: 1 };
      base = first.version;
    }
    if (base === null) {
      // A document's read names its version in its body. An image read from a
      // site that sends no version header falls back to the workspace's
      // current version, taken from a document read BEFORE the image is read
      // again: the host passes that base only while the image's bytes are
      // unchanged since.
      let versionSource = docUrl;
      if (image) {
        const listed = await request("GET", `${wsBase}/docs`, { pageSize: "1" });
        if (listed.kind === "failed") {
          seams.warn(unreachable(listed));
          return { exitCode: 1 };
        }
        if (!listed.ok) {
          seams.warn(`${command}: could not read workspace ${shown(workspaceId)}: ${refusedText(listed)} Nothing was deleted.`);
          return { exitCode: 1 };
        }
        const docs = isRecord(listed.body) && Array.isArray(listed.body["docs"]) ? (listed.body["docs"] as unknown[]) : [];
        const first = docs.find(
          (row): row is Record<string, unknown> =>
            isRecord(row) && typeof row["path"] === "string" && docPathProblem(row["path"]) === null && shadowingRoute("delete", row["path"]) === null
        );
        if (first === undefined) {
          seams.warn(
            `${command}: the site at ${target.origin} did not say which version it read ${shown(path)} at, and the workspace ` +
              `lists no document to take the current version from. Pass ${BASE_FLAG} <versionId>. Nothing was deleted.`
          );
          return { exitCode: 1 };
        }
        versionSource = `${wsBase}/docs/${encodePath(String(first["path"]))}`;
      }
      const read = await request("GET", versionSource);
      if (read.kind === "failed") {
        seams.warn(unreachable(read));
        return { exitCode: 1 };
      }
      if (!read.ok) {
        seams.warn(
          image
            ? `${command}: could not read the workspace's current version: ${refusedText(read)} Pass ${BASE_FLAG} <versionId>. Nothing was deleted.`
            : `${command}: could not read ${shown(path)}: ${refusedText(read)} Nothing was deleted.`
        );
        return { exitCode: 1 };
      }
      if (!isRecord(read.body) || typeof read.body["versionId"] !== "string" || read.body["versionId"] === "") {
        seams.warn(`${command}: the read from ${target.origin} named no version. Pass ${BASE_FLAG} <versionId>. Nothing was deleted.`);
        return { exitCode: 1 };
      }
      base = read.body["versionId"];
      if (image && !(await readImage()).ok) return { exitCode: 1 };
    }
  }

  const reply = await request("DELETE", docUrl, { baseVersionId: base });
  if (reply.kind === "failed") {
    seams.warn(
      connectRefused(reply.error)
        ? unreachable(reply)
        : `${command}: ${reply.timedOut ? `no answer from ${target.origin} within ${Math.round(timeoutMs / 1000)} s` : `the connection to ${target.origin} failed (${causeText(reply.error)})`}. ` +
            `The delete may or may not have landed: check \`draftmesh ws deleted ${shellWord(workspaceId)}\` before running it again.`
    );
    return { exitCode: 1 };
  }
  if (!reply.ok) {
    const body = isRecord(reply.body) ? reply.body : {};
    if (routeAbsent(reply)) {
      seams.warn(notSupported(reply));
    } else if (reply.status === 412) {
      const mover = isRecord(body["movedBy"]) ? body["movedBy"] : null;
      const movedBy = mover === null || typeof mover["name"] !== "string" ? "" : mover["you"] === true ? " by you" : ` by ${shown(mover["name"])}`;
      seams.warn(
        body["staleReason"] === "base_unknown"
          ? `${command}: ${refusedText(reply)} Nothing was deleted.`
          : readFirst
            ? `${command}: ${shown(path)} was changed${movedBy} after it was read, so it was not deleted. Run the command again.`
            : `${command}: ${shown(path)} was changed${movedBy} since version ${shown(base)}, so it was not deleted. ` +
              `Read it again, or run the command without ${BASE_FLAG}.`
      );
    } else if (body["code"] === "not_found") {
      seams.warn(
        `${command}: ${refusedText(reply)} Nothing live is at ${shown(path)} for this credential: ` +
          `it may already be deleted (\`draftmesh ws deleted ${shellWord(workspaceId)}\` lists what is).`
      );
    } else {
      seams.warn(`${command}: ${refusedText(reply)}${await actHint(reply)} Nothing was deleted.`);
    }
    return { exitCode: 1 };
  }
  const body = isRecord(reply.body) ? reply.body : null;
  if (body === null || typeof body["versionId"] !== "string") {
    seams.warn(
      `${command}: DraftMesh accepted the delete but its answer could not be read. ` +
        `Check \`draftmesh ws deleted ${shellWord(workspaceId)}\` before running it again.`
    );
    return { exitCode: 1 };
  }
  const referencedBy = Array.isArray(body["referencedBy"])
    ? (body["referencedBy"] as unknown[]).filter((p): p is string => typeof p === "string")
    : [];
  if (json) {
    seams.log(JSON.stringify({ workspaceId, ...body, restoreCommand }));
    return { exitCode: 0 };
  }
  seams.log(`Deleted ${shown(path)} from workspace ${shown(workspaceId)}.`);
  seams.log(`Version: ${shown(body["versionId"])}`);
  if (typeof body["lastVersionId"] === "string") seams.log(`Last version of the file: ${shown(body["lastVersionId"])}`);
  if (referencedBy.length > 0) {
    seams.log(`Still embedded in ${referencedBy.length} document${referencedBy.length === 1 ? "" : "s"}, which now show a missing image:`);
    for (const ref of referencedBy) seams.log(`  ${shown(ref)}`);
  }
  seams.log(`Restore it with: ${restoreCommand}`);
  return { exitCode: 0 };
}
