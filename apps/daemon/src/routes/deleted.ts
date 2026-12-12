/**
 * Issue #1648 (specs/document-delete-design.md §4.3, D22): the deleted list,
 * `GET /v1/workspaces/{ws}/deleted?pageSize=&cursor=`.
 *
 * One switched entry (`enabled`): with DRAFTMESH_DOCUMENT_DELETE off the
 * matcher skips it entirely, so the path answers exactly what it answered
 * before the build (the chain's own 404). On, the route opts the
 * workspace-grained resolve into the deleted list (`deletedList`, the shape of
 * `workspaceExport`); the resolver attaches `listDeleted` only for a caller
 * allowed to read deleted files (D10), names the 403 in `deletedListRefusal`
 * for a person who reaches the whole workspace below Edit, and attaches
 * neither for anyone else, which is `not_found`. Paged like the document list
 * (`parseListQuery`); a cursor the store cannot resolve is `bad_request`.
 *
 * No empty-workspace-id twin: `/v1/workspaces//deleted` keeps the chain's
 * answer whatever the switch.
 */
import { increment } from "@draftmesh/platform/obs/metrics";
import { parseListQuery } from "../parse.js";
import { errorEnvelope, finishOutcome } from "./respond.js";
import type { Params, RouteCtx, RouteEntry } from "./types.js";
import { workspaceScope } from "./ws-collab.js";

function deletedListRoute(ctx: RouteCtx, params: Params): void {
  const { req, method, parsedUrl, respond, deps, callerCtx, logServerError, isResponded } = ctx;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws, sessionToken } = scope;
  if (method !== "GET") {
    req.resume();
    respond(405, { error: "method_not_allowed" });
    return;
  }
  req.on("error", () => {
    if (!isResponded()) {
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    }
  });
  req.resume();

  const queryResult = parseListQuery(parsedUrl.searchParams);
  if (!queryResult.ok) {
    respond(400, errorEnvelope("bad_request").body);
    return;
  }
  const query = queryResult.value;

  deps.authorize(
    { sessionToken, targetWorkspaceId: ws, action: "read" },
    async () => {
      const resolved = await deps.docStores.resolve(ws, { ...callerCtx, deletedList: true });
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;
      if (store.listDeleted === undefined) {
        return { kind: "doc_error" as const, error: store.deletedListRefusal ?? { code: "not_found" as const } };
      }
      const result = await store.listDeleted(query);
      if (result.ok) return { kind: "ok" as const, value: result.value };
      return { kind: "doc_error" as const, error: result.error };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, (value) => {
        increment("docs.deleted_list");
        respond(200, value);
      });
    })
    .catch((err) => {
      logServerError("GET /deleted", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
}

const WS = "/v1/workspaces/{ws}";

export const DELETED_ROUTES: readonly RouteEntry[] = [
  {
    id: "workspaces.deleted",
    method: "GET",
    path: `${WS}/deleted`,
    // After the image assets (1531) and the export / import blocks, before
    // the document routes (1540): `/deleted` is disjoint from all of them.
    order: 1535,
    admittedBy: "session-or-token",
    tokenClass: "deleted-list",
    wrongMethod: 405,
    wrongMethodDrains: true,
    wrongMethodToHandler: true,
    enabled: (deps) => deps.documentDelete === true,
    handler: deletedListRoute,
  },
];
