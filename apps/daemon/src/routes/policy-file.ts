/**
 * Phase 4: the workspace policy file door, `draftmesh.policy.yml`.
 *
 *   GET /v1/workspaces/{ws}/policy[?path=<docPath>]  → 200 PolicyFileView
 *   PUT /v1/workspaces/{ws}/policy  { content, baseContentHash } → 200 PolicyFileView
 *
 * Both entries exist only when the host composed the seam
 * (`deps.policyFile`); without it the matcher skips them and the path is an
 * unknown route, exactly as before. The seam (OssDocAccess) owns every
 * access decision: who may read, that only an owner may write (agents never),
 * size and YAML validation, and the compare-and-set on `baseContentHash`.
 * This file only shapes the request and answers the seam's result.
 *
 * Tokens: GET is `policy-read` (allow), PUT is `policy-write` (deny), so an
 * API token or agent never reaches the write handler (local-agent-policy.ts).
 */
import { increment } from "@draftmesh/platform/obs/metrics";
import { POLICY_FILE_MAX_BYTES, type PolicyFileView, type PolicyFileWrite } from "@draftmesh/engine/policy/policy-file";
import { errorEnvelope, finishOutcome, withJsonBody } from "./respond.js";
import type { DocError } from "../types.js";
import type { Params, RouteCtx, RouteEntry } from "./types.js";
import { workspaceScope } from "./ws-collab.js";

/**
 * The PUT body cap: a policy file at its cap (POLICY_FILE_MAX_BYTES, 64 KiB of UTF-8) after
 * worst-case JSON escaping — a control character becomes a six-byte `\u00XX` — plus 1 KiB of
 * framing. The seam enforces the 64 KiB limit on the decoded `content`; this cap only keeps a
 * file the seam would accept from being refused as 413 for its escaping.
 */
export const POLICY_FILE_BODY_MAX_BYTES = 6 * POLICY_FILE_MAX_BYTES + 1024;
/** The longest `?path=` a read may ask about. */
const MAX_QUERY_PATH_CHARS = 1024;
const PUT_BODY_KEYS: ReadonlySet<string> = new Set(["content", "baseContentHash"]);

function badRequest(ctx: RouteCtx, detail: string): void {
  const env = errorEnvelope("bad_request", undefined, detail);
  ctx.respond(env.status, env.body);
}

/** The strict PUT body: exactly `content` (string) and `baseContentHash` (string | null). */
export function tryParsePolicyFileWriteBody(
  raw: unknown
): { ok: true; value: PolicyFileWrite } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    return { ok: false, error: "body must be a non-null plain object" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!PUT_BODY_KEYS.has(key)) return { ok: false, error: `unknown key: "${key}"` };
  }
  const content = obj["content"];
  if (typeof content !== "string") return { ok: false, error: '"content" must be a string' };
  if (!("baseContentHash" in obj)) return { ok: false, error: '"baseContentHash" must be a string or null' };
  const base = obj["baseContentHash"];
  if (base !== null && typeof base !== "string") {
    return { ok: false, error: '"baseContentHash" must be a string or null' };
  }
  return { ok: true, value: { content, baseContentHash: base } };
}

function answer(
  ctx: RouteCtx,
  label: string,
  ws: string,
  run: () => Promise<{ kind: "ok"; value: PolicyFileView } | { kind: "doc_error"; error: DocError }>,
  sessionToken: string | null,
  action: "read" | "commit",
  metric: string
): void {
  const { respond, deps, logServerError } = ctx;
  deps
    .authorize({ sessionToken, targetWorkspaceId: ws, action }, run)
    .then((outcome) => {
      finishOutcome(outcome, respond, (value) => {
        increment(metric);
        respond(200, value);
      });
    })
    .catch((err) => {
      logServerError(label, ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
}

function policyFileRoute(ctx: RouteCtx, params: Params): void {
  const { req, method, parsedUrl, respond, deps, callerCtx } = ctx;
  const seam = deps.policyFile;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws, sessionToken } = scope;
  if (seam === undefined) {
    // Unreachable: both entries are enabled only with the seam composed.
    req.resume();
    respond(404, errorEnvelope("not_found").body);
    return;
  }

  if (method === "GET") {
    req.resume();
    const rawPath = parsedUrl.searchParams.get("path");
    if (rawPath !== null) {
      if (rawPath === "" || rawPath.length > MAX_QUERY_PATH_CHARS || rawPath.includes("\0")) {
        badRequest(ctx, '"path" must be a non-empty document path of at most 1024 characters');
        return;
      }
    }
    answer(
      ctx,
      "GET /policy",
      ws,
      async () => {
        const result = await seam.read(callerCtx, ws, rawPath !== null ? { path: rawPath } : {});
        return result.ok ? { kind: "ok" as const, value: result.value } : { kind: "doc_error" as const, error: result.error };
      },
      sessionToken,
      "read",
      "docs.policy_file.read"
    );
    return;
  }

  if (method === "PUT") {
    withJsonBody(req, respond, POLICY_FILE_BODY_MAX_BYTES, (body) => {
      const parsed = tryParsePolicyFileWriteBody(body);
      if (!parsed.ok) {
        badRequest(ctx, parsed.error);
        return;
      }
      answer(
        ctx,
        "PUT /policy",
        ws,
        async () => {
          const result = await seam.write(callerCtx, ws, parsed.value);
          return result.ok ? { kind: "ok" as const, value: result.value } : { kind: "doc_error" as const, error: result.error };
        },
        sessionToken,
        "commit",
        "docs.policy_file.write"
      );
    });
    return;
  }

  req.resume();
  respond(405, { error: "method_not_allowed" });
}

const PATH = "/v1/workspaces/{ws}/policy";

/**
 * After the rename entries (1310, 1311), before the image assets and the
 * document routes: `/policy` is disjoint from every other workspace route.
 */
export const POLICY_FILE_ROUTES: readonly RouteEntry[] = [
  {
    id: "workspaces.policy.get",
    method: "GET",
    path: PATH,
    order: 1320,
    admittedBy: "session-or-token",
    tokenClass: "policy-read",
    wrongMethod: 405,
    wrongMethodDrains: true,
    enabled: (deps) => deps.policyFile !== undefined,
    handler: policyFileRoute,
  },
  {
    id: "workspaces.policy.put",
    method: "PUT",
    path: PATH,
    order: 1321,
    admittedBy: "session",
    tokenClass: "policy-write",
    wrongMethod: 405,
    wrongMethodDrains: true,
    enabled: (deps) => deps.policyFile !== undefined,
    handler: policyFileRoute,
  },
];
