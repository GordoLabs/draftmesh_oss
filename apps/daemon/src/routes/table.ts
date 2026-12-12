/**
 * The route table (#1407 Phase 3, plan plans/2026-11-12-registry-generated-routes.md).
 *
 * Dispatched from INSIDE `createDaemonRequestListener`, after its per-request
 * prelude, at the point in the inline chain where the moved families used to
 * be matched. `createDaemonHostListener` and the cloud front listener still
 * wrap the whole listener; nothing is mounted around them.
 */
import { ACCOUNT_ROUTES } from "./account.js";
import { CONNECT_ROUTES } from "./connect.js";
import { DIAGNOSTICS_ROUTES } from "./diagnostics.js";
import { DOC_ROUTES } from "./docs.js";
import { EXPORT_IMPORT_ROUTES } from "./export-import.js";
import { IDENTITY_ROUTES } from "./identity.js";
import { matchRoute } from "./match.js";
import { POLICY_FILE_ROUTES } from "./policy-file.js";
import { errorEnvelope } from "./respond.js";
import type { RouteCtx, RouteEntry } from "./types.js";
import { DELETED_ROUTES } from "./deleted.js";
import { WORKSPACE_ROUTES } from "./workspaces.js";
import { WS_COLLAB_ROUTES } from "./ws-collab.js";

/** Every entry, in precedence order. Sorted once; `order` is unique (the table test pins it). */
export const ROUTE_TABLE: readonly RouteEntry[] = [
  ...IDENTITY_ROUTES,
  ...CONNECT_ROUTES,
  ...DIAGNOSTICS_ROUTES,
  ...WORKSPACE_ROUTES,
  ...POLICY_FILE_ROUTES,
  ...ACCOUNT_ROUTES,
  ...WS_COLLAB_ROUTES,
  ...EXPORT_IMPORT_ROUTES,
  ...DELETED_ROUTES,
  ...DOC_ROUTES,
].sort((a, b) => a.order - b.order);

/** The body each declared wrong-method status answers with today. */
export function wrongMethodBody(status: RouteEntry["wrongMethod"]): unknown {
  if (status === 405) return { error: "method_not_allowed" };
  if (status === 404) return errorEnvelope("not_found").body;
  return errorEnvelope("feature_unavailable").body;
}

/**
 * Answer the request from the table when an entry owns its path. Returns
 * `false` when none does, and the listener's inline chain carries on exactly
 * as before. Synchronous: a handler starts its own async work, as inline.
 */
export function dispatchRouteTable(ctx: RouteCtx): boolean {
  const match = matchRoute(
    ROUTE_TABLE,
    ctx.method,
    ctx.pathname,
    ctx.parsedUrl.searchParams,
    (entry) => entry.enabled === undefined || entry.enabled(ctx.deps)
  );
  if (match.kind === "none") return false;
  if (match.kind === "wrong-method") {
    if (match.entry.wrongMethodToHandler === true) {
      match.entry.handler(ctx, match.params);
      return true;
    }
    if (match.entry.wrongMethodDrains) ctx.req.resume();
    ctx.respond(match.entry.wrongMethod, wrongMethodBody(match.entry.wrongMethod));
    return true;
  }
  match.entry.handler(ctx, match.params);
  return true;
}
