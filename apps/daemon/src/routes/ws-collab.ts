/**
 * The workspace collaboration routes under `/v1/workspaces/{ws}` that are not
 * under `/docs` and not export / import (#1407 Phase 3, plan PR 6): the
 * markers sweep, mentionables, search, the map and image assets. Each handler is the inline `http.ts`
 * block it replaced, verbatim. Statuses, body bytes, headers, `req.resume()`
 * drains, error mapping and the `logServerError` labels are unchanged.
 *
 * The chain decoded `{ws}` (an undecodable one is the undrained 400, whatever
 * the method) and read the bearer BEFORE it reached any of these blocks, and
 * only then did a block read the method — or answer its 501 when its service
 * is not composed — so every handler starts with that same prelude
 * (`workspaceScope`) and every entry sets `wrongMethodToHandler`: an
 * undeclared method runs the block, and the block's own answer is the
 * wrong-method answer, exactly as inline.
 */
import {
  assetContentTypeForPath,
  assetResponseHeaders,
  ASSET_VERSION_HEADER,
  docFormatForPath,
  isSafeStoredPath,
  isSyncableAssetPath,
} from "@draftmesh/contracts";
import { searchDocs } from "@draftmesh/engine/docs/search";
import { parseWorkspaceMapRequest, readWorkspaceMap } from "@draftmesh/engine/docs/workspace-map";
import { increment } from "@draftmesh/platform/obs/metrics";
import { docScoped } from "../docs/access-context.js";
import { apiTokenStampId } from "../docs/author-stamp.js";
import { tryParseMarkersQuery, tryParseSearchBody } from "../parse.js";
import { decorateWorkspaceFacts } from "../workspaces/decorate-facts.js";
import { workspaceMapFacts } from "../workspaces/map-facts.js";
import { errorEnvelope, finishOutcome, tryDecodeSegment, withJsonBody } from "./respond.js";
import type { Params, RouteCtx, RouteEntry } from "./types.js";
import { listVisibleWorkspaces } from "./workspaces.js";

type CallerCtx = RouteCtx["callerCtx"];

const WORKSPACES_PREFIX = "/v1/workspaces/";

/**
 * The chain's prelude for every `/v1/workspaces/{ws}/…` block, in its order:
 * decode `{ws}` — an undecodable id is the undrained 400, whatever the method
 * and before any service gate — then read the bearer. `afterWs` is the raw
 * suffix the inline blocks matched on (everything from the slash after the
 * id). `null` means the 400 was answered.
 */
export function workspaceScope(
  ctx: RouteCtx,
  params: Params
): { ws: string; afterWs: string; sessionToken: string | null } | null {
  const { req, respond, pathname } = ctx;
  const rawWs = params["ws"] ?? "";
  const ws = tryDecodeSegment(rawWs);
  if (ws === null) {
    respond(400, errorEnvelope("bad_request").body);
    return null;
  }
  const afterWs = pathname.slice(WORKSPACES_PREFIX.length + rawWs.length);

  // Extract Bearer token (needed by all routes below)
  const authHeader = req.headers["authorization"];
  let sessionToken: string | null = null;
  if (typeof authHeader === "string") {
    const match = authHeader.match(/^Bearer (.+)$/);
    if (match) {
      sessionToken = match[1] ?? null;
    }
  }
  return { ws, afterWs, sessionToken };
}

/**
 * Raw HTTP writes from a scoped session cannot self-declare another author.
 * The listener's own `localAgentAuthorFields` binds this to its `callerCtx`
 * for the routes still in http.ts.
 */
export function localAgentAuthorFields(
  callerCtx: CallerCtx
): { author: string; principalKind: "agent"; principalId: string } | undefined {
  if (callerCtx.apiToken !== undefined) {
    // Issue #1169 D4: a token bound to a personal agent ALWAYS writes as
    // that agent ("Jig — Tomasz Nowak"), whatever the body or the
    // `x-draftmesh-agent` header says; the person is the committer and
    // `on_behalf_of` through the connector overlay.
    const bound = callerCtx.apiToken.agent;
    if (bound !== undefined) {
      return { author: bound.name, principalKind: "agent", principalId: bound.principalId };
    }
    return {
      author: `${callerCtx.apiToken.name} (API token)`,
      principalKind: "agent",
      principalId: apiTokenStampId(callerCtx.apiToken.id),
    };
  }
  if (callerCtx.apiAgent !== undefined) {
    return {
      author: callerCtx.apiAgent.name,
      principalKind: "agent",
      principalId: callerCtx.apiAgent.principalId,
    };
  }
  return undefined;
}

/**
 * An AbortSignal that fires when this request's connection closes before
 * a response was written (issues #514/#506) — the client gave up, so a
 * whole-workspace sweep serving it should stop at its next document. A
 * close AFTER `respond` is the normal end of a request and aborts nothing.
 */
function abortOnClose(ctx: RouteCtx): AbortSignal {
  const controller = new AbortController();
  ctx.res.on("close", () => {
    if (!ctx.isResponded()) controller.abort();
  });
  return controller.signal;
}

// Markers query route (threaded-replies spec 2026-07-04):
// GET /v1/workspaces/{ws}/markers?assignedTo=&mentions=&status=&type=
function markersRoute(ctx: RouteCtx, params: Params): void {
  const { req, method, parsedUrl, respond, deps, callerCtx, logServerError, callerPrincipal } = ctx;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws, sessionToken } = scope;
  if (method !== "GET") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  req.on("error", () => {
    if (!ctx.isResponded()) {
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    }
  });
  req.resume();

  const queryResult = tryParseMarkersQuery(parsedUrl.searchParams);
  if (!queryResult.ok) {
    respond(400, errorEnvelope("bad_request").body);
    return;
  }

  // Issue #506: the shell sweeps every workspace's inbox, and a closed
  // request must stop its sweep rather than read on for nobody.
  const sweepSignal = abortOnClose(ctx);
  deps.authorize(
    { sessionToken, targetWorkspaceId: ws, action: "read" },
    async () => {
      const resolved = await deps.docStores.resolve(ws, callerCtx);
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;
      const result = await store.queryMarkers(queryResult.value, callerPrincipal(), {
        signal: sweepSignal,
      });
      if (result.ok) {
        return { kind: "ok" as const, value: result.value };
      }
      return { kind: "doc_error" as const, error: result.error };
    }
  )
    .then((outcome) => {
      // Nobody is listening: the close already filed the `aborted`
      // request record, and an aborted sweep's result is not an answer.
      if (sweepSignal.aborted) return;
      finishOutcome(outcome, respond, (value) => {
        respond(200, value);
      });
    })
    .catch((err) => {
      logServerError("GET /markers", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
  return;
}

// Mentionables route (issue #163, spec D2):
// GET /v1/workspaces/{ws}/mentionables
//
// Served only when the composition supplies `deps.mentionables` (the OSS host:
// the instance's enabled members and agents, from the MetaStore). Absent, the
// route answers the honest 501 feature_unavailable on every method, after its
// workspace-id check and BEFORE method discrimination. The seam runs the
// workspace read gate itself (doc-access `people`: a workspace the caller may
// not read is not_found), so no `deps.authorize` wrapper, as before.
function mentionablesRoute(ctx: RouteCtx, params: Params): void {
  const { req, method, respond, respondDocResult, deps, callerCtx } = ctx;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws } = scope;
  const mentionables = deps.mentionables;
  if (mentionables === undefined) {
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
  req.on("error", () => {
    if (!ctx.isResponded()) {
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    }
  });
  req.resume();
  respondDocResult(mentionables.list(ws, callerCtx), respond);
}

// Workspace search route (SEARCH-001 Phase A):
// POST /v1/workspaces/{ws}/search { query, mode, limit? }
//
// POST rather than GET even though the operation is a pure read: the query
// is whatever the user typed into a search box, and a URL carries it into
// access logs, proxy logs, referrers and browser history. Keeping it in the
// body means search prose is never durably recorded as a side effect of
// being searched for.
//
// Authorization is workspace-grained — action "read", no docPath/docOp —
// exactly as /markers is, and for the same reason: the search sweep spans
// documents, so there is no single path to pin. Doc-scoped share grants
// stay fail-CLOSED because the scoping lives in the store this resolves to
// (the grant projection / path pin decorators), and searchDocs drives THAT
// store's own list()/read() from the outside rather than adding a DocStore
// method a spread-built decorator would inherit un-scoped.
function searchRoute(ctx: RouteCtx, params: Params): void {
  const { req, method, respond, deps, callerCtx, logServerError } = ctx;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws, sessionToken } = scope;
  if (method !== "POST") {
    respond(405, { error: "method_not_allowed" });
    return;
  }

  // No req.on("error") / req.resume() here (unlike the GET routes above):
  // withJsonBody consumes the stream and installs its own error handler,
  // and a second one would race it into a double respond.
  withJsonBody(req, respond, deps.maxDocumentBytes, (body) => {
    const parsed = tryParseSearchBody(body);
    if (!parsed.ok) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }

    // Issue #514: the palette aborts the superseded query on every typing
    // pause; the close stops that query's sweep at the next document.
    const sweepSignal = abortOnClose(ctx);
    deps.authorize(
      { sessionToken, targetWorkspaceId: ws, action: "read" },
      async () => {
        const resolved = await deps.docStores.resolve(ws, callerCtx);
        if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
        // A DocStore is structurally a SearchSweepSource, so no adapter —
        // and no principal argument: search matches text, not authorship.
        //
        // `workspaceId` travels with the searcher, never without it: the
        // embedding index is per-workspace, and the engine treats a wired
        // searcher with no workspace id as a composition bug (500), not a
        // caller error. Passing `undefined` when nothing is wired keeps
        // name/text on the exact Phase A path.
        const result = await searchDocs(
          resolved.value,
          parsed.value,
          deps.semantic !== undefined || deps.extraction !== undefined
            ? {
                workspaceId: ws,
                ...(deps.semantic !== undefined ? { semantic: deps.semantic } : {}),
                ...(deps.extraction !== undefined ? { extraction: deps.extraction } : {}),
                signal: sweepSignal,
              }
            : { signal: sweepSignal }
        );
        if (result.ok) {
          return { kind: "ok" as const, value: result.value };
        }
        // Range/mode failures arrive as bad_request carrying the engine's
        // own `detail` (including "semantic search is not available");
        // finishOutcome forwards detail verbatim, so there is exactly one
        // source of truth for those strings.
        return { kind: "doc_error" as const, error: result.error };
      }
    )
      .then((outcome) => {
        // A closed request has no one to answer (see /markers above).
        if (sweepSignal.aborted) return;
        finishOutcome(outcome, respond, (value) => {
          // Deliberately no increment here: searchDocs owns the
          // `docs.search` count, mirroring sweepMarkers owning
          // `markers.query`. Counting again at respond time would double
          // every successful search.
          respond(200, value);
        });
      })
      .catch((err) => {
        logServerError("POST /search", ws, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });
  });
  return;
}

// Workspace map route (issue #246):
// GET /v1/workspaces/{ws}/map?path=&depth=&format=
//
// The progressive-disclosure table of contents: titles, one-line
// summaries and folder counts derived from the documents themselves,
// scoped by `path` (a folder, or one document for its heading outline)
// and expanded `depth` folder levels. Authorization is workspace-grained
// — action "read", no docPath/docOp — exactly as /search and /markers
// are, and for the same reason: the map spans documents, and the sweep
// drives the RESOLVED store's own list()/read() so a doc-scoped grant
// fails closed inside the store rather than here. GET, because the
// arguments are a folder path and two enums — nothing a person typed.
function mapRoute(ctx: RouteCtx, params: Params): void {
  const { req, method, parsedUrl, respond, deps, callerCtx, logServerError } = ctx;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws, sessionToken } = scope;
  if (method !== "GET") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  req.on("error", () => {
    if (!ctx.isResponded()) {
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    }
  });
  req.resume();

  const mapReq = parseWorkspaceMapRequest({
    path: parsedUrl.searchParams.get("path"),
    depth: parsedUrl.searchParams.get("depth"),
    format: parsedUrl.searchParams.get("format"),
    changedSince: parsedUrl.searchParams.get("changedSince"),
  });
  if (!mapReq.ok) {
    respond(400, errorEnvelope("bad_request", undefined, mapReq.detail).body);
    return;
  }

  deps.authorize(
    { sessionToken, targetWorkspaceId: ws, action: "read" },
    async () => {
      // Issue #1529: the map reads past versions only through the skill
      // install facts' strict approval walk, so its store is exempt from
      // the history read window (an approved pin stays addressable).
      const resolved = await deps.docStores.resolve(ws, { ...callerCtx, approvedVersionsRead: true });
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      // The SAME cache the MCP door reads off DaemonDeps (one map per
      // workspace, whichever door asks); absent, the sweep runs uncached.
      const result = await readWorkspaceMap(resolved.value, mapReq.value, {
        workspaceId: ws,
        ...(deps.workspaceMap !== undefined ? { store: deps.workspaceMap } : {}),
        // Slice 3: the SAME index the semantic searcher maintains, read
        // (never built) for a representative passage where a lead is weak.
        ...(deps.embeddingIndex !== undefined ? { passages: deps.embeddingIndex } : {}),
        // Slice 6b: no `changes` source on this host, so the engine
        // refuses `changedSince` rather than serving a full map.
        // #257 D5: the workspace-facts block — kind, part-of links and,
        // for a skill, its catalog and validity. A CALLBACK, invoked by
        // the engine after the sweep (rendered at the root scope; below
        // it only the #1086 owner provenance is read), because the
        // catalog is derived by that sweep. The SAME builder the MCP
        // doors use, over this request's own decorated visible list, so
        // the route and `read_workspace_map` cannot disagree.
        facts: workspaceMapFacts({
          workspaceId: ws,
          // `decorateWorkspaceFacts` alone, NOT `decorateWorkspaceRows`:
          // the builder reads only `kind` and `links`, and the map half of
          // that pair loads one stored map PER VISIBLE WORKSPACE — N cache
          // reads whose whole output would be discarded, on the hottest
          // orientation path. It is also the identical decoration the MCP
          // door's `mapFacts` applies, which is what makes the two doors'
          // facts the same by construction rather than by coincidence.
          visible: async () => {
            const listed = await listVisibleWorkspaces(deps, callerCtx);
            if (!listed.ok) return [];
            return decorateWorkspaceFacts(listed.value, deps.workspaceFacts, callerCtx);
          },
          store: resolved.value,
        }),
      });
      if (result.ok) return { kind: "ok" as const, value: result.value };
      return { kind: "doc_error" as const, error: result.error };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, (value) => {
        respond(200, value);
      });
    })
    .catch((err) => {
      logServerError("GET /map", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
  return;
}

// -----------------------------------------------------------------------
// Image assets (issue #73, spec §4): GET /v1/workspaces/{ws}/assets/{path…}
//
// ONE route, BOTH hosts — it dispatches through the same DocStore resolver
// the docs branch uses, so the local fs store and the cloud
// BackendDocStore answer it with their own implementations and neither
// host can grow a divergent asset door.
//
// Gate order mirrors the docs branch: auth (the host wrapper's bearer /
// the cloud front listener's session, both already applied above), then
// workspace resolution, then path safety, then the ASSET-EXTENSION gate —
// a non-image path is `not_found` here, because this route serves images
// and never document text. Success is raw bytes via respondRaw; every
// failure renders the ordinary JSON error envelope.
//
// The resolve is deliberately WORKSPACE-grained (plain `callerCtx`, no
// `docScoped`): an asset URL names no document, and the spec's
// authorization rule is "whoever the resolver admits to the workspace may
// read asset paths" — owner, member, or a doc grantee reaching the
// workspace as a member. Bounded to image files by the extension gate.
function assetsRoute(ctx: RouteCtx, params: Params): void {
  const { req, method, respond, respondRaw, deps, callerCtx, logServerError } = ctx;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws, afterWs, sessionToken } = scope;
  if (method !== "GET") {
    respond(405, { error: "method_not_allowed" });
    return;
  }

  req.on("error", () => {
    if (!ctx.isResponded()) {
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    }
  });
  req.resume();

  const rawAssetPath = afterWs.slice("/assets".length).replace(/^\//, "");
  if (rawAssetPath === "") {
    respond(404, errorEnvelope("not_found").body);
    return;
  }

  // Decode per SEGMENT and rejoin — the same shape as the docs branch's
  // segment parse, so a `%2F` inside one segment can never smuggle in an
  // extra path separator.
  const assetSegments: string[] = [];
  for (const s of rawAssetPath.split("/")) {
    const decoded = tryDecodeSegment(s);
    if (decoded === null) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    assetSegments.push(decoded);
  }
  const assetRelPath = assetSegments.join("/");

  // A lookup, gated as the store's `readAssetBytes` gates it (#1494).
  if (!isSafeStoredPath(assetRelPath) || !isSyncableAssetPath(assetRelPath)) {
    respond(404, errorEnvelope("not_found").body);
    return;
  }

  const contentType = assetContentTypeForPath(assetRelPath);
  if (contentType === null) {
    // Unreachable behind the predicate above; keeps the predicate/MIME
    // pair honest rather than serving bytes under a guessed type.
    respond(404, errorEnvelope("not_found").body);
    return;
  }

  deps.authorize(
    { sessionToken, targetWorkspaceId: ws, action: "read" },
    async () => {
      const resolved = await deps.docStores.resolve(ws, callerCtx);
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;

      // Optional seam method: a store that serves only documents has no
      // asset door, and the honest answer is that the asset is not here.
      if (store.readAssetBytes === undefined) {
        return { kind: "doc_error" as const, error: { code: "not_found" as const } };
      }

      const result = await store.readAssetBytes(assetRelPath);
      if (result.ok) {
        return { kind: "ok" as const, value: result.value };
      }
      return { kind: "doc_error" as const, error: result.error };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, (value) => {
        const body = Buffer.from(
          value.bytes.buffer,
          value.bytes.byteOffset,
          value.bytes.byteLength
        );
        respondRaw(
          200,
          {
            // One shared derivation for every asset door (issue #168):
            // Content-Type + nosniff/inline/no-store, plus the sandbox
            // CSP on the SVG arm. Only Content-Length is per-response.
            ...assetResponseHeaders(contentType),
            "Content-Length": String(body.byteLength),
            // Issue #1648 (spec §4.1): the workspace version these bytes were
            // read at, which is the base a delete of this image sends. The
            // body is raw bytes, so it rides a header; absent when the store
            // names none. Additive, and not behind the delete switch.
            ...(value.versionId !== undefined && value.versionId !== "" ? { [ASSET_VERSION_HEADER]: value.versionId } : {}),
          },
          body
        );
      });
    })
    .catch((err) => {
      logServerError("GET /assets/{path}", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });

  return;
}

const DRAINED_405 = { wrongMethod: 405, wrongMethodDrains: true, wrongMethodToHandler: true } as const;
const UNDRAINED_405 = { wrongMethod: 405, wrongMethodDrains: false, wrongMethodToHandler: true } as const;

const WS = "/v1/workspaces/{ws}";

/**
 * `order` keeps the inline chain's relative order: these blocks sat after the
 * workspace item and rename routes (1300s), in this sequence, with image
 * assets last. Between the table's slot and their old place the chain held
 * only the non-workspace 404, the empty-suffix 404 (`/v1/workspaces/{id}`
 * with no further slash), the `{ws}` decode and the bearer read — the first
 * two match none of these paths and the last two are each handler's
 * `workspaceScope` — so dispatching them from the table's one slot changes no
 * request's owner. The skill / zip export and import blocks that sat
 * between the map and assets match `/export` and `/import` exactly, disjoint
 * from `/assets`.
 */
const WS_COLLAB_BASE: readonly RouteEntry[] = [
  { id: "markers.query", method: "GET", path: `${WS}/markers`, order: 1490, admittedBy: "session-or-token", tokenClass: "marker-query", ...UNDRAINED_405, handler: markersRoute },
  { id: "mentionables.list", method: "GET", path: `${WS}/mentionables`, order: 1500, admittedBy: "session", tokenClass: "sharing", ...DRAINED_405, handler: mentionablesRoute },
  { id: "search.query", method: "POST", path: `${WS}/search`, order: 1510, admittedBy: "session-or-token", tokenClass: "search", ...UNDRAINED_405, handler: searchRoute },
  { id: "map.read", method: "GET", path: `${WS}/map`, order: 1520, admittedBy: "session-or-token", tokenClass: "map", ...UNDRAINED_405, handler: mapRoute },
  { id: "assets.root", method: "GET", path: `${WS}/assets`, order: 1530, admittedBy: "session", tokenClass: "unknown", ...UNDRAINED_405, handler: assetsRoute },
  { id: "assets.read", method: "GET", path: `${WS}/assets/{rest*}`, order: 1531, admittedBy: "session-or-token", tokenClass: "asset-read", ...UNDRAINED_405, handler: assetsRoute },
];

/**
 * `{ws}` never matches an empty segment, but the chain decoded
 * `/v1/workspaces//markers` to the empty workspace id and ran the block
 * against it, as it did `/v1/workspaces//rename`. Each entry gets a literal
 * twin for that path (the same handler, `{ws}` absent so `workspaceScope`
 * reads it as ""), ordered after every non-empty-id entry and in the same
 * relative order. `classifyApiTokenRoute` reads an empty workspace id as
 * `unknown`.
 */
export function emptyWorkspaceTwin(entry: RouteEntry): RouteEntry {
  return {
    ...entry,
    id: `${entry.id}.empty-id`,
    path: entry.path.replace(`${WS}/`, "/v1/workspaces//"),
    order: entry.order + 200,
    admittedBy: "session",
    tokenClass: "unknown",
  };
}

export const WS_COLLAB_ROUTES: readonly RouteEntry[] = [
  ...WS_COLLAB_BASE,
  ...WS_COLLAB_BASE.map(emptyWorkspaceTwin),
];
