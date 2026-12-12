/**
 * The assistant-connect catalog (#1407 Phase 3, plan PR 4): `/v1/connect/*`.
 * The handler is the inline `http.ts` block it replaced, verbatim. It answered
 * its 501 (no service composed, or any path but the catalog) BEFORE it read
 * the method, so the entry sets `wrongMethodToHandler`: an undeclared method
 * runs the block, and the block's own 405 / 501 is the wrong-method answer.
 */
import { increment } from "@draftmesh/platform/obs/metrics";
import { buildConnectInfo } from "../connect/service.js";
import { errorEnvelope } from "./respond.js";
import type { RouteCtx, RouteEntry } from "./types.js";

// Connect an AI assistant (AGENT-010): the harness catalog only. It is
// instructions — a cloud-only, copy-only catalog (`onDevice: false`) for
// pointing an assistant at the hosted MCP door. The config-file writes
// that once hung off `/v1/connect/{id}` belonged to the local daemon and
// answer the same honest 501 as every other not-here affordance.
function connectRoute(ctx: RouteCtx): void {
  const { req, method, pathname, respond, deps, logServerError } = ctx;
  const connect = deps.assistantConnect;
  if (connect === undefined || pathname !== "/v1/connect/harnesses") {
    req.resume();
    const env = errorEnvelope("feature_unavailable");
    respond(env.status, env.body);
    return;
  }
  if (method !== "GET") {
    req.resume();
    respond(405, { error: "method_not_allowed" });
    return;
  }
  req.resume();
  buildConnectInfo(connect)
    .then((info) => respond(200, info))
    .catch((err) => {
      logServerError("GET /v1/connect/harnesses", null, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
  return;
}

const SESSION_405 = { admittedBy: "session", wrongMethod: 405, wrongMethodDrains: true, wrongMethodToHandler: true } as const;

/**
 * `order` keeps the inline chain's place, directly below the table's dispatch
 * slot. `{rest*}` is the old `startsWith(prefix + "/")`: every sub-path reaches
 * the one block, which routes, 405s or 501s it itself. `/v1/connect` without a
 * slash was never this block's.
 */
export const CONNECT_ROUTES: readonly RouteEntry[] = [
  { id: "connect.harnesses", method: "GET", path: "/v1/connect/{rest*}", order: 1017, tokenClass: "connect", ...SESSION_405, handler: connectRoute },
];
