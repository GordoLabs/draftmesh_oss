/**
 * The caller's own credentials and identity (#1407 Phase 3, plan PR 2): the
 * CLI token's self-revoke, personal API tokens and
 * GET / PUT /v1/identity. Each handler is the inline `http.ts` block it
 * replaced, verbatim. Statuses, body bytes, headers, `req.resume()` drains,
 * error mapping and the `logServerError` labels are unchanged.
 *
 * The API-token block answers its 501 BEFORE it looks at the method, so its
 * entries set `wrongMethodToHandler`: an undeclared method runs the block
 * too and gets the same 501.
 */
import { increment } from "@draftmesh/platform/obs/metrics";
import { errorEnvelope, finishOutcome } from "./respond.js";
import type { RouteCtx, RouteEntry } from "./types.js";

// -----------------------------------------------------------------------
// DELETE /v1/auth/cli-token and every /v1/api-tokens path: personal API
// token management, a hosted-service surface this server has no service for.
// Both answer the honest 501 feature_unavailable on every method, after
// draining the body, exactly as they did with no service composed.
// -----------------------------------------------------------------------
function cliTokenRevoke(ctx: RouteCtx): void {
  const { req, respond } = ctx;
  req.resume();
  respond(501, errorEnvelope("feature_unavailable").body);
}

/** Every /v1/api-tokens path: one block, as inline. */
function apiTokensRoute(ctx: RouteCtx): void {
  const { req, respond } = ctx;
  req.resume();
  respond(501, errorEnvelope("feature_unavailable").body);
}

// Identity routes (IDENT-001): GET /v1/identity, PUT /v1/identity
function identityRoute(ctx: RouteCtx): void {
  const { req, method, respond, deps, callerCtx, logServerError, callerPrincipal } = ctx;
  // Extract Bearer token for the authorizer (session mode AUTH-002 will
  // check it; local mode ignores it since targetWorkspaceId is null).
  const identityAuthHeader = req.headers["authorization"];
  let identitySessionToken: string | null = null;
  if (typeof identityAuthHeader === "string") {
    const m = identityAuthHeader.match(/^Bearer (.+)$/);
    if (m) identitySessionToken = m[1] ?? null;
  }

  if (method === "GET") {
    req.on("error", () => {
      if (!ctx.isResponded()) {
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      }
    });
    req.resume();
    deps.authorize(
      { sessionToken: identitySessionToken, targetWorkspaceId: null, action: "read" },
      async () => {
        // CWEB-003: on the cloud host this is the verified session
        // principal — the per-process device identity is never served.
        const p = callerPrincipal();
        // Issue #274: the other ids this host knows the caller by (the
        // principal row id on the cloud host), so the browser can tell a
        // sign-off request the roster addressed by row id is addressed
        // to it. Omitted, not empty, when there are none — an older
        // client reads the same body it always did.
        const aliases =
          deps.requestPrincipalAliases !== undefined
            ? await deps.requestPrincipalAliases(req.headers)
            : ([] as readonly string[]);
        return {
          kind: "ok" as const,
          value: {
            principalId: p.principalId,
            displayName: p.displayName,
            email: p.email,
            principalKind: p.principalKind,
            ...(aliases.length > 0 ? { aliases: [...aliases] } : {}),
            // #1001: a personal API token learns its own ceiling — the
            // workspace it is bound to, its capability and its expiry —
            // so hosted-mode `whoami` can say what the token may do.
            // Additive, and only ever the caller's own token.
            ...(callerCtx.apiToken !== undefined
              ? {
                  apiToken: {
                    name: callerCtx.apiToken.name,
                    workspaceId: callerCtx.apiToken.workspaceId,
                    capability: callerCtx.apiToken.capability,
                    ...(callerCtx.apiToken.expiresAt !== undefined
                      ? { expiresAt: callerCtx.apiToken.expiresAt }
                      : {}),
                    // Issue #1169 D8: who this token writes as. Always
                    // present for a token (null = unbound), so a client
                    // can tell "unbound" from "an older host".
                    agent: callerCtx.apiToken.agent ?? null,
                  },
                }
              : {}),
          },
        };
      }
    )
      .then((outcome) => {
        finishOutcome(outcome, respond, (value) => {
          increment("identity.get");
          respond(200, value);
        });
      })
      .catch((err) => {
        logServerError("GET /v1/identity", null, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });
    return;
  }

  // PUT. The identity is the verified WorkOS session, managed by the IdP —
  // there is no identity record to rename. Honest 501.
  req.resume();
  const env = errorEnvelope("feature_unavailable");
  respond(env.status, env.body);
}

const TO_HANDLER = { wrongMethodToHandler: true } as const;

/**
 * `order` keeps the inline chain's relative order: the CLI token's
 * self-revoke, then the API tokens sat ahead of the support-report slot (1000), and the
 * CLI token keeps its precedence over the API tokens. /v1/identity sat after
 * /v1/workspaces and the cloud session probe (1100), before the account
 * routes (1200).
 *
 * `/v1/auth/cli-token` matched DELETE only; any other method fell through
 * the whole chain to its final, undrained 404 `not_found`, which is this
 * entry's declared wrong-method answer.
 */
export const IDENTITY_ROUTES: readonly RouteEntry[] = [
  { id: "auth.cli-token.revoke-self", method: "DELETE", path: "/v1/auth/cli-token", order: 900, admittedBy: "token", tokenClass: "token-self-revoke", wrongMethod: 404, wrongMethodDrains: false, handler: cliTokenRevoke },
  { id: "api-tokens.list", method: "GET", path: "/v1/api-tokens", order: 910, admittedBy: "session", tokenClass: "api-tokens", wrongMethod: 405, wrongMethodDrains: true, ...TO_HANDLER, handler: apiTokensRoute },
  { id: "api-tokens.create", method: "POST", path: "/v1/api-tokens", order: 911, admittedBy: "session", tokenClass: "api-tokens", wrongMethod: 405, wrongMethodDrains: true, ...TO_HANDLER, handler: apiTokensRoute },
  { id: "api-tokens.revoke", method: "POST", path: "/v1/api-tokens/{rest*}", order: 912, admittedBy: "session", tokenClass: "api-tokens", wrongMethod: 405, wrongMethodDrains: true, ...TO_HANDLER, handler: apiTokensRoute },
  { id: "identity.read", method: "GET", path: "/v1/identity", order: 1150, admittedBy: "session-or-token", tokenClass: "identity-read", wrongMethod: 405, wrongMethodDrains: false, handler: identityRoute },
  { id: "identity.write", method: "PUT", path: "/v1/identity", order: 1151, admittedBy: "session", tokenClass: "identity", wrongMethod: 405, wrongMethodDrains: false, handler: identityRoute },
];
