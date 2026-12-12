/**
 * The proof family for the route table (#1407 Phase 3, plan PR 1): the
 * caller's own account routes and the cloud session probe. Each handler body
 * is the inline `http.ts` block it replaced, verbatim from the point after its
 * method check — the table's declared
 * wrong-method answer is that check. Statuses, body bytes, headers,
 * `req.resume()` drains and error mapping are unchanged.
 */
import { errorEnvelope } from "./respond.js";
import type { RouteCtx, RouteEntry } from "./types.js";

// GET /v1/cloud/session: the host-kind signal (CWEB-006), still read by
// the web's boot probe. A request that reached here already passed the
// front listener's session gate, and there is no device credential to
// probe, so it answers immediately. signedIn stays false so a
// version-skewed client never calls the deleted device-only
// GET /v1/cloud/workspaces (see CloudSessionInfo in contracts).
// Its wrong-method 405 does NOT drain the body first, as it never has.
function cloudSession(ctx: RouteCtx): void {
  const { req, respond } = ctx;
  req.resume();
  respond(200, { signedIn: false, host: "cloud" });
}

// -----------------------------------------------------------------------
// The account routes — connected OAuth connectors, the connector-decide
// opt-in and the AI-training opt-out — belong to the hosted service, whose
// per-person rows this server does not keep. Every one answers the honest
// 501 feature_unavailable after draining the body, as it did with no service
// composed; the table's declared wrong-method answer (a drained 405) still
// comes first.
// -----------------------------------------------------------------------
function accountUnavailable(ctx: RouteCtx): void {
  const { req, respond } = ctx;
  req.resume();
  const env = errorEnvelope("feature_unavailable");
  respond(env.status, env.body);
}

const DRAINING_405 = { wrongMethod: 405, wrongMethodDrains: true } as const;

/**
 * `order` keeps the inline chain's relative order (the cloud session after
 * /v1/workspaces; the account routes after /v1/identity). Every path here is disjoint from every
 * other route in the table and in the chain, so the order is documentation
 * that the table test pins, not a tie-break that changes an answer.
 */
export const ACCOUNT_ROUTES: readonly RouteEntry[] = [
  { id: "cloud.session", method: "GET", path: "/v1/cloud/session", order: 1100, admittedBy: "session", tokenClass: "cloud", wrongMethod: 405, wrongMethodDrains: false, handler: cloudSession },
  { id: "account.connectors.list", method: "GET", path: "/v1/account/connectors", order: 1220, admittedBy: "session", tokenClass: "account", ...DRAINING_405, handler: accountUnavailable },
  { id: "account.connectors.rename", method: "PATCH", path: "/v1/account/connectors/{id*}", order: 1221, admittedBy: "session", tokenClass: "account", ...DRAINING_405, handler: accountUnavailable },
  { id: "account.connector-decide.read", method: "GET", path: "/v1/account/connector-decide", order: 1230, admittedBy: "session", tokenClass: "account", ...DRAINING_405, handler: accountUnavailable },
  { id: "account.connector-decide.write", method: "POST", path: "/v1/account/connector-decide", order: 1231, admittedBy: "session", tokenClass: "account", ...DRAINING_405, handler: accountUnavailable },
  { id: "account.ai-training.read", method: "GET", path: "/v1/account/ai-training", order: 1260, admittedBy: "session", tokenClass: "account", ...DRAINING_405, handler: accountUnavailable },
  { id: "account.ai-training.write", method: "POST", path: "/v1/account/ai-training", order: 1261, admittedBy: "session", tokenClass: "account", ...DRAINING_405, handler: accountUnavailable },
];
