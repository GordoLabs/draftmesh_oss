/**
 * The workspace routes that are not under `/docs` (#1407 Phase 3, plan PR 2):
 * GET / POST /v1/workspaces, PATCH /v1/workspaces/{ws} and
 * POST /v1/workspaces/{ws}/rename. Each handler is the inline `http.ts`
 * block it replaced, verbatim. Statuses, body bytes, headers (none of these
 * drains on a wrong method, as none ever did), error mapping and the
 * `logServerError` labels are unchanged.
 *
 * The workspace-row helpers (#257) live here too, taking the `deps` and
 * `callerCtx` the listener closure used to supply.
 */
import { isSkillInstallGate, isWorkspaceKind } from "@draftmesh/contracts";
import type {
  SkillInstallGate,
  WorkspaceKind,
  WorkspaceSummary,
} from "@draftmesh/contracts";
import { decorateWorkspaceList } from "@draftmesh/engine/docs/workspace-map";
import { increment } from "@draftmesh/platform/obs/metrics";
import { tryParseCreateWorkspaceBody, tryParsePatchWorkspaceBody, tryParseRenameBody } from "../parse.js";
import type { CreateWorkspaceInput, DaemonDeps, DocResult } from "../types.js";
import { decorateWorkspaceFacts } from "../workspaces/decorate-facts.js";
import { isWorkspaceFactsError } from "../workspaces/facts-store.js";
import { errorEnvelope, finishOutcome, tryDecodeSegment, withJsonBody } from "./respond.js";
import type { Params, RouteCtx, RouteEntry } from "./types.js";

type CallerCtx = RouteCtx["callerCtx"];

// -----------------------------------------------------------------------
// #257 workspace facts (kind + `part_of` links)
// -----------------------------------------------------------------------

/**
 * The caller's COMPLETE visible workspace set — the cloud host's
 * owner-∪-shared-in directory. It is the input
 * the D4 leak rule is defined against (a link whose target is not in this
 * set is omitted from the caller's rendering), so nothing may filter it
 * before the decoration runs.
 */
export function listVisibleWorkspaces(deps: DaemonDeps, callerCtx: CallerCtx): Promise<DocResult<WorkspaceSummary[]>> {
  return deps.workspaceDirectory(callerCtx);
}

/**
 * The two decorations every workspace row gets, in order: the map's
 * `docCount`/`entryDoc`/`agentGuides` (issue #246), then #257's `kind` and
 * `links`. Kept as one function so a single-row response (PATCH, the link
 * routes) is byte-shaped exactly like the same row inside GET
 * /v1/workspaces — a client that swaps the row into its cached list must
 * not see fields appear and disappear.
 */
export function decorateWorkspaceRows(
  deps: DaemonDeps,
  callerCtx: CallerCtx,
  list: WorkspaceSummary[]
): Promise<WorkspaceSummary[]> {
  // A document grant may reveal the workspace's existence, but its global
  // map cache is outside the per-document grant gate. Keep the registered
  // agent directory's deliberately sparse metadata instead of decorating
  // it with an unrelated entry document or agent guides.
  // Issue #1169: a personal agent given single documents must not learn a
  // workspace's entry document or guides from the map either.
  if (callerCtx.apiAgent !== undefined || callerCtx.apiToken?.agent !== undefined) return Promise.resolve(list);
  return decorateWorkspaceList(list, deps.workspaceMap).then((withMap) =>
    decorateWorkspaceFacts(withMap, deps.workspaceFacts, callerCtx)
  );
}

/**
 * The refreshed row for one workspace, as the contract requires PATCH and
 * both link routes to answer. Re-lists rather than decorating a single
 * summary because `links` cannot be resolved without the caller's whole
 * visible set. A workspace absent from that set is a 404 — the same answer
 * an unknown id gets, so the route is no existence oracle.
 */
export async function refreshedWorkspaceSummary(
  deps: DaemonDeps,
  callerCtx: CallerCtx,
  ws: string
): Promise<DocResult<WorkspaceSummary>> {
  const listed = await listVisibleWorkspaces(deps, callerCtx);
  if (!listed.ok) return listed;
  const decorated = await decorateWorkspaceRows(deps, callerCtx, listed.value);
  const found = decorated.find((summary) => summary.ws === ws);
  if (found === undefined) return { ok: false as const, error: { code: "not_found" as const } };
  // The parity rule above holds for `deletedFiles` too (#1648): the client
  // swaps this row into its cached list, and a row without the field would
  // withdraw Delete and Deleted files until the next full listing. Asked of
  // this one row only.
  const [withDeletedFiles] = await decorateDeletedFiles(deps, callerCtx, [found]);
  return { ok: true as const, value: withDeletedFiles ?? found };
}

/**
 * Turn a facts-store refusal into a wire result. The store throws a typed
 * carrier (`WorkspaceFactsError`) rather than returning a result — see its
 * file header — so every route that writes facts funnels through this;
 * never match on the message, which is for logs.
 *
 * Rethrows anything else, so a genuine bug still lands in the route's
 * server_error catch instead of masquerading as a 403.
 */
export function factsRefusal(err: unknown): DocResult<never> {
  if (isWorkspaceFactsError(err)) return { ok: false, error: { code: err.code } };
  throw err;
}

/**
 * Validate a wrapped `kind` from a request body. `null` is legal ("no kind
 * chosen"); anything else that is not a `WorkspaceKind` is `kind_invalid`
 * (400) — deliberately NOT the generic `bad_request`, so a client sending
 * a kind a newer daemon knows and this one does not gets a message about
 * the kind rather than about its JSON.
 */
function readKindField(
  wrapped: { value: unknown } | undefined
): { ok: true; kind?: WorkspaceKind | null } | { ok: false } {
  if (wrapped === undefined) return { ok: true };
  const raw = wrapped.value;
  if (raw === null) return { ok: true, kind: null };
  if (isWorkspaceKind(raw)) return { ok: true, kind: raw };
  return { ok: false };
}

/** GET and POST /v1/workspaces: one block, as inline. */
/** How many rows' authority the listing asks at once (#1648): the listing is the hottest route. */
export const DELETED_FILES_CONCURRENCY = 4;

/**
 * Issue #1648 (spec D10, D22): each listed row's `deletedFiles`, the caller's
 * authority over that workspace's deleted files.
 *
 *   - Switch off (the default): the list is returned untouched and nothing is
 *     resolved, so the listing is byte for byte what it was.
 *   - An agent-shaped caller (a registered agent, a token bound to a personal
 *     agent): untouched and nothing resolved, exactly as
 *     `decorateWorkspaceRows` skips them. No agent reads deleted files (D3),
 *     and asking would be a workspace-grained resolve an agent with document
 *     grants is denied on every listing.
 *   - Otherwise the answer is the deleted-list route's own decision: the same
 *     workspace-grained resolve with `deletedList`, asked as a pure question
 *     (`deletedFilesQuestion`: no audit row for a denial, no refusal named or
 *     counted), whose store carries the fact exactly when it carries
 *     `listDeleted`. Exactly one resolve per row, at most
 *     `DELETED_FILES_CONCURRENCY` in flight; a refused or failed one adds
 *     nothing (fail closed).
 */
export async function decorateDeletedFiles(
  deps: DaemonDeps,
  callerCtx: CallerCtx,
  list: WorkspaceSummary[]
): Promise<WorkspaceSummary[]> {
  if (deps.documentDelete !== true) return list;
  if (callerCtx.apiAgent !== undefined || callerCtx.apiToken?.agent !== undefined) return list;
  const out = list.slice();
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      const row = list[index];
      if (row === undefined) return;
      try {
        const resolved = await deps.docStores.resolve(row.ws, {
          ...callerCtx,
          deletedList: true,
          deletedFilesQuestion: true,
        });
        const authority = resolved.ok ? resolved.value.deletedFiles : undefined;
        if (authority !== undefined) out[index] = { ...row, deletedFiles: authority };
      } catch {
        // Fail closed: the row keeps no field.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DELETED_FILES_CONCURRENCY, list.length) }, worker));
  return out;
}

function workspacesRoute(ctx: RouteCtx): void {
  const { req, method, respond, respondDocResult, deps, callerCtx } = ctx;
  if (method === "POST") {
    withJsonBody(req, respond, deps.maxDocumentBytes, (body) => {
      // ADR-018: create a NAMED, empty owned workspace row. There is no
      // folder to register — the browser has no disk — so the body is
      // `{ name }` (a `{ path }` body is a 400) and the response is the
      // same WorkspaceSummary GET answers, letting the web select the new
      // workspace at once.
      const parsed = tryParseCreateWorkspaceBody(body);
      if (!parsed.ok) {
        respond(400, errorEnvelope("bad_request").body);
        return;
      }
      // #257 D5: "New workspace" can name the kind and the projects the
      // new workspace is part of. The kind is validated HERE, before
      // the row is created — a bogus kind must never leave a workspace
      // behind that the caller did not ask for. `null` is not a choice
      // at creation (there is nothing to clear), so it is refused like
      // any other non-kind value.
      const createKind = readKindField(parsed.value.kind);
      if (!createKind.ok || createKind.kind === null) {
        respond(400, errorEnvelope("kind_invalid").body);
        return;
      }
      // Issue #1079: `originPath` is parsed (an old client's body stays
      // a 200) but never stored. Every owner's daemon reads the hint
      // back and may adopt the folder it names, and no first-party
      // client sends it — a browser has no local folder to name — so
      // a cookie session must not be able to point devices at a path.
      const createInput: CreateWorkspaceInput = { name: parsed.value.name };
      // Absent, never undefined-valued: a pre-#257 body forwards
      // neither field, so the creator sees exactly what it saw before.
      if (createKind.kind !== undefined) createInput.kind = createKind.kind;
      if (parsed.value.partOf !== undefined) createInput.partOf = parsed.value.partOf;
      if (parsed.value.datastore !== undefined) createInput.datastore = parsed.value.datastore;
      respondDocResult(deps.createWorkspace(callerCtx, createInput), respond);
    });
    return;
  }

  // GET.
  req.resume();
  // Cloud host (CWEB-002): the owner-scoped Postgres directory replaces
  // the local registration list — same wire shape (WorkspaceSummary[]),
  // filtered to the calling session's owned workspaces.
  const listed = listVisibleWorkspaces(deps, callerCtx);
  // Issue #246: each row carries `docCount`/`entryDoc` from the map the
  // host ALREADY holds for it — the same cache the map route and the
  // MCP door read — and nothing when no map exists yet. Listing
  // workspaces stays a lifecycle read: no sweep, no document is opened.
  // #257 adds `kind` and `links` on top, resolved against THIS list.
  respondDocResult(
    listed.then(async (result) =>
      result.ok
        ? {
            ok: true as const,
            value: await decorateDeletedFiles(deps, callerCtx, await decorateWorkspaceRows(deps, callerCtx, result.value)),
          }
        : result
    ),
    respond
  );
}

// Workspace item: PATCH (kind and policies); GET and DELETE are 405.
// The id is decoded BEFORE the method is read (an undecodable one is a 400
// whatever the method), so the entry sets `wrongMethodToHandler`.
function workspaceItemRoute(ctx: RouteCtx, params: Params): void {
  const { req, method, respond, respondDocResult, deps, callerCtx } = ctx;
  const wsId = tryDecodeSegment(params["ws"] ?? "");
  if (wsId === null) {
    respond(400, errorEnvelope("bad_request").body);
    return;
  }
  if (wsId === "") {
    respond(404, errorEnvelope("not_found").body);
    return;
  }

  if (method === "PATCH") {
    withJsonBody(req, respond, deps.maxDocumentBytes, (body) => {
      const parsed = tryParsePatchWorkspaceBody(body);
      if (!parsed.ok) {
        respond(400, errorEnvelope("bad_request").body);
        return;
      }
      // The sync toggle belonged to the deleted local daemon's folder
      // registry (#1407). A body carrying it is an honest 501, answered
      // BEFORE anything is applied so a kind in the same body is never
      // half-applied. (The local-assistant switches are gone in Phase 4:
      // the parser refuses them as unknown keys; draftmesh.policy.yml
      // governs agents now.)
      if (parsed.value.syncEnabled !== undefined) {
        const env = errorEnvelope("feature_unavailable");
        respond(env.status, env.body);
        return;
      }
      const patchKind = readKindField(parsed.value.kind);
      if (!patchKind.ok) {
        respond(400, errorEnvelope("kind_invalid").body);
        return;
      }
      // Issue #707: the skill install gate — a known value or a present
      // `null` (clear), refused BEFORE anything is applied so a bad value
      // never half-applies the request.
      const gateField = parsed.value.skillInstallGate;
      if (gateField !== undefined && gateField.value !== null && !isSkillInstallGate(gateField.value)) {
        const env = errorEnvelope(
          "bad_request",
          undefined,
          "workspace.policy_invalid: skillInstallGate must be latest, approved or null"
        );
        respond(env.status, env.body);
        return;
      }
      const nextGate =
        gateField === undefined ? undefined : (gateField.value as SkillInstallGate | null);
      const setGate = deps.workspaceFacts.setSkillInstallGate?.bind(deps.workspaceFacts);
      // A facts store that does not hold the fact yet answers an honest
      // 501 — never a 200 for a write that landed nowhere.
      if (nextGate !== undefined && setGate === undefined) {
        const env = errorEnvelope("feature_unavailable");
        respond(env.status, env.body);
        return;
      }
      const nextKind = patchKind.kind;

      respondDocResult(
        (async (): Promise<DocResult<WorkspaceSummary>> => {
          if (nextKind !== undefined) {
            try {
              await deps.workspaceFacts.setKind(wsId, nextKind, callerCtx);
            } catch (err) {
              return factsRefusal(err);
            }
          }
          if (nextGate !== undefined && setGate !== undefined) {
            try {
              await setGate(wsId, nextGate, callerCtx);
            } catch (err) {
              return factsRefusal(err);
            }
            increment("workspace.skill_install_gate_changed", { gate: nextGate ?? "unset" });
          }
          return refreshedWorkspaceSummary(deps, callerCtx, wsId);
        })(),
        respond
      );
    });
    return;
  }

  respond(405, { error: "method_not_allowed" });
  return;
}

// Rename route: POST /v1/workspaces/{ws}/rename
// The chain decoded `{ws}` (400 when it does not decode) and read the
// bearer before it reached this block, and only then read the method, so
// the entry sets `wrongMethodToHandler` and the handler does all three.
function renameRoute(ctx: RouteCtx, params: Params): void {
  const { req, method, respond, deps, callerCtx, logServerError } = ctx;
  const ws = tryDecodeSegment(params["ws"] ?? "");
  if (ws === null) {
    respond(400, errorEnvelope("bad_request").body);
    return;
  }

  // Extract Bearer token (needed by all routes below)
  const authHeader = req.headers["authorization"];
  let sessionToken: string | null = null;
  if (typeof authHeader === "string") {
    const match = authHeader.match(/^Bearer (.+)$/);
    if (match) {
      sessionToken = match[1] ?? null;
    }
  }

  if (method !== "POST") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  withJsonBody(req, respond, deps.maxDocumentBytes, (body) => {
    const parsed = tryParseRenameBody(body);
    if (!parsed.ok) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    deps.authorize(
      { sessionToken, targetWorkspaceId: ws, action: "commit" },
      async () => {
        const resolved = await deps.docStores.resolve(ws, callerCtx);
        if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
        const store = resolved.value;
        const result = await store.rename(parsed.value);
        return result.ok
          ? { kind: "ok" as const, value: result.value }
          : { kind: "doc_error" as const, error: result.error };
      }
    )
      .then((outcome) => {
        finishOutcome(outcome, respond, (value) => {
          increment("docs.rename");
          respond(200, value);
        });
      })
      .catch((err) => {
        logServerError("POST /rename", ws, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });
  });
  return;
}

const NOT_DRAINED_405 = { wrongMethod: 405, wrongMethodDrains: false } as const;

/**
 * `order` keeps the inline chain's relative order: /v1/workspaces sat after
 * groups (1040s) and before the cloud session probe (1100); the item and
 * rename routes sat after the account routes (1200s), first among the
 * `/v1/workspaces/{ws}` routes.
 *
 * `{ws}` never matches an empty segment, so `/v1/workspaces/` stays with the
 * chain (its 404), and `/v1/workspaces//rename` — which the chain decoded to
 * the empty workspace id and renamed against — has its own literal entry.
 */
export const WORKSPACE_ROUTES: readonly RouteEntry[] = [
  { id: "workspaces.list", method: "GET", path: "/v1/workspaces", order: 1050, admittedBy: "session-or-token", tokenClass: "workspace-list", ...NOT_DRAINED_405, handler: workspacesRoute },
  { id: "workspaces.create", method: "POST", path: "/v1/workspaces", order: 1051, admittedBy: "session", tokenClass: "workspace-register", ...NOT_DRAINED_405, handler: workspacesRoute },
  { id: "workspaces.item.patch", method: "PATCH", path: "/v1/workspaces/{ws}", order: 1300, admittedBy: "session", tokenClass: "workspace-lifecycle", ...NOT_DRAINED_405, wrongMethodToHandler: true, handler: workspaceItemRoute },
  { id: "workspaces.rename", method: "POST", path: "/v1/workspaces/{ws}/rename", order: 1310, admittedBy: "session-or-token", tokenClass: "document-rename", ...NOT_DRAINED_405, wrongMethodToHandler: true, handler: renameRoute },
  { id: "workspaces.rename.empty-id", method: "POST", path: "/v1/workspaces//rename", order: 1311, admittedBy: "session", tokenClass: "unknown", ...NOT_DRAINED_405, wrongMethodToHandler: true, handler: renameRoute },
];
