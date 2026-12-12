import * as http from "node:http";
import { ulid } from "ulid";
import {
  scrubRouteTemplate,
  workspaceIdFromPath,
  redactPaths,
} from "@draftmesh/contracts";
import { increment, record } from "@draftmesh/platform/obs/metrics";
import { noteServerError, otelEnabled, recordRequestEnd } from "./obs/otel.js";
import { createBeaconRateLimiter } from "./obs/beacon-rate-limit.js";
import { mcpAttribution } from "./mcp/call-attribution.js";
import { PhaseCollector, requestPhasesSupported, runWithRequestPhases } from "@draftmesh/platform/obs/request-phases";
import { tmpdir } from "node:os";
import {
  IMPORT_REFUSAL_DRAIN,
  IMPORT_UPLOAD_LIMITS,
  spoolFreeBytes,
} from "./docs/import-spool.js";
import type { DocPrincipal } from "@draftmesh/engine/docs/doc-store";
import type { DaemonDeps, DocResult } from "./types.js";
import { ZIP_EXPORT_STREAM_LIMITS, createExportLimiter } from "./docs/export-limiter.js";
import { classifyApiTokenRoute } from "./auth/local-agent-policy.js";
import { docAccessContext } from "./docs/access-context.js";
import {
  ReturnedServerError,
  docErrorBody,
  errorEnvelope,
  returnedServerErrorCauses,
  tryDecodeSegment,
} from "./routes/respond.js";
import { dispatchRouteTable } from "./routes/table.js";
import type { ListenerState } from "./routes/types.js";

/**
 * The console half of a server-side error report. Kept byte-identical to what
 * `pnpm dev` has always printed, except that absolute paths are redacted; the
 * durable half is the per-request `logServerError` inside the listener, which
 * calls this and then appends an `error` diagnostic record (OBS-001). Pass
 * `err = null` when the cause is already encoded in the `route` label (e.g. an
 * engine errorId).
 *
 * Issue #1058: on the hosted service this line is container stdout, which the
 * Alloy sidecar ships to Grafana Cloud. An `ENOENT … open '/data/…/plan.md'`
 * names a document there exactly as it would in the diagnostic record, so the
 * same `redactPaths` applies to both.
 */
export function consoleServerError(route: string, ws: string | null, err: unknown): void {
  const where = `${route}${ws ? ` ws=${ws}` : ""}`;
  if (err === null || err === undefined) {
    console.error(`[daemon] ${where} server error`);
    return;
  }
  const detail =
    err instanceof Error
      ? redactPaths(err.stack ?? err.message)
      : typeof err === "string"
        ? redactPaths(err)
        : err;
  console.error(`[daemon] ${where} server error:`, detail);
}

/** Past this, a request record carries `slow: true` (OBS-001). Overridable per composition. */
const DEFAULT_SLOW_REQUEST_MS = 2000;

/** D12 (#1506): the workspace zip ceiling, import and export alike, when the composition sets none. */
export const DEFAULT_WORKSPACE_ZIP_MAX_BYTES = 1024 * 1024 * 1024;

export function createDaemonRequestListener(deps: DaemonDeps): http.RequestListener {
  // Issue #1080: one throttle per listener, shared by every beacon POST.
  const beaconLimiter = deps.beaconRateLimiter ?? createBeaconRateLimiter();
  // Issue #1064: one export bound per listener, shared by every request.
  const exportLimiter = deps.exportLimiter ?? createExportLimiter();
  // Issue #1501: the workspace zip has its own. A zip holds its slot for the
  // whole download, so on the shared limiter three slow downloads made every
  // tenant's PDF/docx export answer busy. One zip at a time (the memory
  // bound), a short queue, and no cache: a zip job never hands back bytes.
  const zipExportLimiter = deps.zipExportLimiter ?? createExportLimiter({ concurrency: 1, maxQueue: 2, cacheTtlMs: 0 });
  const zipStallMs = deps.zipExportStreamLimits?.stallMs ?? ZIP_EXPORT_STREAM_LIMITS.stallMs;
  const zipMaxMs = deps.zipExportStreamLimits?.maxMs ?? ZIP_EXPORT_STREAM_LIMITS.maxMs;
  // specs/workspace-export-import-design.md D7/D12: ONE ceiling on a
  // workspace zip — the import body, the inflated archive, and the largest
  // export zip — what goes out must be able to come back in.
  const maxImportBytes = deps.maxImportBytes ?? DEFAULT_WORKSPACE_ZIP_MAX_BYTES;
  // #1506 (D13/D15): where an import body is spooled, its progress bounds,
  // and the one import this listener runs at a time.
  const importSpoolRoot = deps.importSpoolDir ?? tmpdir();
  const importStallMs = deps.importUploadLimits?.stallMs ?? IMPORT_UPLOAD_LIMITS.stallMs;
  const importMaxMs = deps.importUploadLimits?.maxMs ?? IMPORT_UPLOAD_LIMITS.maxMs;
  const importFreeBytes = deps.importSpoolFreeBytes ?? spoolFreeBytes;
  const importRefusalDrain = {
    maxBytes: deps.importRefusalDrain?.maxBytes ?? IMPORT_REFUSAL_DRAIN.maxBytes,
    maxMs: deps.importRefusalDrain?.maxMs ?? IMPORT_REFUSAL_DRAIN.maxMs,
    lingerMs: deps.importRefusalDrain?.lingerMs ?? IMPORT_REFUSAL_DRAIN.lingerMs,
  };
  // R4 (#1506): spool directories a killed process left behind are removed
  // before every admitted import (see the import route); the age guard spares
  // a live spool of another process sharing the directory.
  // The table's routes reach per-listener state through this ONE object
  // (never a per-request copy): the beacon limiter, the export limiters and
  // the import settings above, and `importActive`, the one import this
  // listener runs at a time, which the import route reads and writes on it.
  const listenerState: ListenerState = {
    importActive: false,
    beaconLimiter,
    exportLimiter,
    zipExportLimiter,
    zipStallMs,
    zipMaxMs,
    importFreeBytes,
    importRefusalDrain,
    importSpoolRoot,
    importStallMs,
    importMaxMs,
    maxImportBytes,
  };
  const handle = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    phases: PhaseCollector | null
  ): void => {
    const t0 = Date.now();
    let responded = false;
    /** Set by `logServerError`; `respond` reports a 500 that nothing logged (#1490). */
    let serverErrorLogged = false;

    // Diagnostics (OBS-001). The request id is the join key: it rides out on
    // `x-request-id`, keys this request's error records, and shares its shape
    // with the audit sink's ids so the two trails correlate.
    const requestId = ulid();
    const slowRequestMs = deps.slowRequestMs ?? DEFAULT_SLOW_REQUEST_MS;
    // Set once the URL parses. The two pre-parse failure answers keep the
    // sentinel deliberately: an unparseable url is exactly the string that
    // must not reach the log un-scrubbed.
    let routeTemplate = "-";
    let wsId: string | null = null;

    /**
     * Cloud-host identity columns, mirroring the audit records. Reads the
     * headers directly rather than calling `callerPrincipal()`, which THROWS
     * on a missing session trio — a diagnostic write must never be the thing
     * that fails a request.
     */
    function identityFields(): { tenant_id: string | null; principal_id: string | null } | undefined {
      if (deps.requestPrincipal === undefined) return undefined;
      const principal = deps.requestPrincipal(req.headers);
      return {
        tenant_id: docAccessContext(req.headers).organizationId,
        principal_id: principal?.principalId ?? null,
      };
    }

    /**
     * Exactly one request record per request, whichever path gets here first.
     * The guard is load-bearing on an ABORT: `res` closes with `responded`
     * still false, and the handler that was mid-flight goes on to call
     * `respond` afterwards — which would otherwise file a second record for
     * a response that never reached anyone.
     */
    let recorded = false;

    function appendRequestRecord(status: number | "aborted"): void {
      if (recorded) return;
      recorded = true;
      // Totality, not defensiveness: this runs inside a synchronous `close`
      // listener, where a throw is an uncaughtException that takes the process
      // down — and `deps.requestPrincipal` is a seam any composition can
      // supply. The story's rule is that a failing sink never fails a request.
      try {
        const durationMs = Date.now() - t0;
        const identity = identityFields();
        // Counted as well as stamped (OBS-003): the health snapshot reports
        // "slow requests since boot", and grepping the ring for `slow:true`
        // cannot answer that once the ring has rotated past them.
        if (durationMs > slowRequestMs) increment("obs.slow_request");
        deps.diagnostics.append({
          kind: "request",
          request_id: requestId,
          method: req.method ?? "",
          route: routeTemplate,
          ws: wsId,
          status,
          duration_ms: durationMs,
          ...(durationMs > slowRequestMs ? { slow: true as const } : {}),
          ...(identity ?? {}),
        });
        // #897 OTel bridge: one span + one duration sample per request, from
        // the same once-only point as the diagnostics record (no-op when export
        // is off). `t0` is already wall-clock (Date.now()), so it is the span's
        // start time. `deps.requestPrincipal` is the cloud/local discriminator
        // used elsewhere in this listener (the multi-tenant host supplies it,
        // the local composition never does). A throw here lands in the catch
        // below like a diagnostics failure and never touches the response.
        recordRequestEnd({
          requestId,
          method: req.method ?? "",
          route: routeTemplate,
          status,
          startTimeMs: t0,
          durationMs,
          hostKind: deps.requestPrincipal !== undefined ? "cloud" : "local",
          tenantId: identity?.tenant_id ?? null,
          principalId: identity?.principal_id ?? null,
          wsId,
          ...(phases !== null ? { phases: phases.close() } : {}),
          ...mcpAttribution(req),
        });
      } catch {
        increment("obs.sink_write_failed");
      }
    }

    /**
     * The fallback record, for the two paths that never reach
     * respond/respondRaw: a client that went away first (`aborted`) and the
     * /v1/mcp transport, which writes to `res` directly — and whose SUCCESSES
     * would otherwise be logged as aborts, hence the `writableEnded` check
     * rather than a bare "no respond means aborted".
     */
    res.on("close", () => {
      if (responded) return;
      appendRequestRecord(res.writableEnded ? res.statusCode : "aborted");
    });

    /**
     * Report a route's server-side error: the console line `pnpm dev` has
     * always printed, plus a durable `error` record carrying the stack and
     * this request's id (OBS-001). `route` is the human label the call site
     * passes (it may name a conflict or engine error id); the record's own
     * `route` field stays the scrubbed template so both are greppable.
     */
    function logServerError(route: string, ws: string | null, err: unknown): void {
      serverErrorLogged = true;
      consoleServerError(route, ws, err);
      // #897: feeds the in-process 5xx spike tripwire (no-op when OTel is off).
      // Guarded like the record below: error reporting must not become an error.
      try {
        noteServerError();
      } catch {
        increment("obs.sink_write_failed");
      }
      // The console line above is the behavior this must never cost: a thrown
      // value with an exotic `toString`/`stack` getter cannot be allowed to
      // turn error reporting into a second error.
      try {
        deps.diagnostics.append({
          kind: "error",
          request_id: requestId,
          route: routeTemplate,
          label: route,
          ws,
          name: err instanceof Error ? err.name : err === null || err === undefined ? "none" : "unknown",
          // Path-redacted at WRITE time (OBS-003): an ENOENT message and a
          // stack frame both carry absolute paths, and OBS-003 makes these
          // records readable over HTTP and MCP — a document NAME in an error
          // message is the one way content can reach a diagnostics reader.
          // Applied here rather than on read so the bytes on disk are clean
          // too; records written BEFORE this landed stay as they were.
          message: redactPaths(
            err instanceof Error ? err.message : err === null || err === undefined ? "" : String(err)
          ),
          ...(err instanceof Error && err.stack !== undefined
            ? { stack: redactPaths(err.stack) }
            : {}),
        });
      } catch {
        increment("obs.sink_write_failed");
      }
    }

    /**
     * The shared "settle a DocResult" tail, used by ~18 routes.
     *
     * Lives INSIDE the listener closure (OBS review fix) purely so its 500
     * catch can reach `logServerError`: it is called from too many routes to
     * thread a label through, and the closure already holds the two things a
     * record needs — the scrubbed `routeTemplate` and this request's `wsId`.
     * Using the template as the label is route-shaped by construction, so no
     * document path can reach the log through it.
     */
    function respondDocResult<T>(
      promise: Promise<DocResult<T>>,
      respond: (status: number, body: unknown) => void
    ): void {
      promise
        .then((result) => {
          if (result.ok) {
            respond(200, result.value);
          } else {
            // `detail` rides along exactly as it does in finishOutcome above:
            // services write field-level messages ("invalid cursor", …) into
            // it, and dropping it here would strand every one of them
            // server-side. So does `reason` (#300).
            const env = docErrorBody(result.error);
            respond(env.status, env.body);
          }
        })
        .catch((err) => {
          logServerError(`${req.method ?? ""} ${routeTemplate}`, wsId, err);
          increment("daemon.server_error");
          respond(500, errorEnvelope("server_error").body);
        });
    }

    /**
     * `extraHeaders` is for advisory response metadata only (today: the
     * grant-capability echo on a doc read). Content-Type is applied LAST and
     * therefore wins: this seam adds metadata, it never changes how the body
     * is interpreted.
     */
    function respond(
      status: number,
      body: unknown,
      extraHeaders?: Record<string, string>
    ): void {
      if (responded) return;
      responded = true;
      // #1490: every 500 leaves its cause in the host log and the diagnostics
      // door. A route that caught a throw has already logged it; a store that
      // RETURNED `server_error` (a marker transform's failed self-check) used
      // to answer 500 with a request record and nothing else.
      // A client that went away mid-request is not a server error: its request
      // record is already filed `aborted`, and the body-read `error` handlers
      // answer 500 to a socket nobody is reading. A 500 a store returned is
      // one whether or not the caller waited for it.
      const cause = typeof body === "object" && body !== null ? returnedServerErrorCauses.get(body) : undefined;
      if (status === 500 && !serverErrorLogged && (cause !== undefined || (!recorded && !res.destroyed))) {
        logServerError(`${req.method ?? ""} ${routeTemplate}`, wsId, new ReturnedServerError(cause));
      }
      const json = JSON.stringify(body);
      res.writeHead(status, {
        ...extraHeaders,
        "x-request-id": requestId,
        "Content-Type": "application/json",
      });
      res.end(json);
      increment("api.request.count");
      record("api.request.latency", Date.now() - t0);
      increment("api.request.status." + status);
      appendRequestRecord(status);
    }

    const { method, url } = req;
    if (!url) {
      respond(404, errorEnvelope("not_found").body);
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url, "http://127.0.0.1");
    } catch {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }

    const pathname = parsedUrl.pathname;
    routeTemplate = scrubRouteTemplate(pathname);
    wsId = workspaceIdFromPath(pathname);

    // Per-request caller context for workspace resolution (CWEB-002) — see
    // docAccessContext. Computed once; every docStores.resolve call passes it.
    const callerCtx = docAccessContext(req.headers);

    if (callerCtx.apiToken !== undefined || callerCtx.apiAgent !== undefined) {
      const decision = classifyApiTokenRoute(method, parsedUrl, {
        documentDelete: deps.documentDelete === true,
      });
      if (callerCtx.apiToken?.workspaceId != null && decision.workspaceId !== undefined &&
          decision.workspaceId !== callerCtx.apiToken.workspaceId) {
        req.resume();
        respond(404, errorEnvelope("not_found").body);
        return;
      }
      if (decision.kind !== "allow") {
        req.resume();
        const env = docErrorBody({ code: "forbidden", reason: "api_token_not_permitted" });
        respond(env.status, env.body);
        return;
      }
    }

    // Per-request calling principal (CWEB-003): the verified session identity
    // from the front listener's `x-dm-principal-*` headers. A missing/partial
    // header trio (or a host with no `requestPrincipal`) means the request
    // reached an identity-consuming route without passing the session gate: a
    // 500-class invariant violation (the throw lands in each route's
    // server_error catch), never a fallback identity.
    function callerPrincipal(): DocPrincipal {
      const principal = deps.requestPrincipal?.(req.headers) ?? null;
      if (principal === null) {
        increment("identity.session_principal.missing");
        console.error(
          "[daemon] invariant violation: identity-consuming route reached without verified session identity headers",
          { pathname }
        );
        throw new Error("missing verified session identity headers");
      }
      return principal;
    }

    /**
     * Non-JSON writer (raw asset and export bodies). `respond` always emits
     * the JSON error envelope, so these routes write their own bodies, while
     * keeping the respond-once invariant and the api.request.* metric shape
     * identical to every other route.
     */
    function respondRaw(
      status: number,
      headers: Record<string, string>,
      body: string | Uint8Array
    ): void {
      if (responded) return;
      responded = true;
      res.writeHead(status, { ...headers, "x-request-id": requestId });
      res.end(body);
      increment("api.request.count");
      record("api.request.latency", Date.now() - t0);
      increment("api.request.status." + status);
      appendRequestRecord(status);
    }

    // #1407 Phase 3: the route table (apps/daemon/src/routes/). Dispatched
    // here, after the prelude above, at the slot the support-report and
    // ui-event intake routes held in this chain. Every other family the table
    // owns is answered from this one slot too: the CLI token and API tokens,
    // which sat above it; org requests, billing and
    // /v1/connect/*, which sat directly below it; the diagnostics events,
    // personal-tenant signals, Ops console and diagnostics read routes,
    // which sat below those; and groups, /v1/workspaces, the cloud
    // session, /v1/identity, the account routes and the workspace item and
    // rename routes, which sat further down; and the workspace collaboration
    // routes (routes/ws-collab.ts: the markers sweep through the map, then image
    // assets) and the export / import routes between them
    // (routes/export-import.ts), which sat below the `{ws}` decode and bearer
    // read that each of their handlers repeats first; and, last in the chain,
    // the document routes (routes/docs.ts and routes/doc-sub.ts: the list,
    // the suffix routes and the read / write core), which sat below those and
    // the not-`/docs` 404. Every path the table owns is
    // disjoint from every block between its old place and here, so no
    // request changes hands; the table's own `order` keeps their relative
    // precedence. A miss falls through to the chain unchanged.
    if (dispatchRouteTable({
      req,
      res,
      method,
      pathname,
      parsedUrl,
      deps,
      callerCtx,
      requestId,
      isResponded: () => responded,
      respond,
      respondRaw,
      respondDocResult,
      logServerError,
      callerPrincipal,
      routeTemplate,
      identityFields,
      listener: listenerState,
      t0,
      wsId,
      markResponded: () => {
        responded = true;
      },
      appendRequestRecord,
      isRecorded: () => recorded,
      isServerErrorLogged: () => serverErrorLogged,
    })) {
      return;
    }

    // Every `/v1/workspaces/{ws}/…` route, the documents included, is
    // answered from the route table. What reaches here is the chain's
    // fall-through, in its order: a path outside /v1/workspaces/, an empty
    // workspace id, an undecodable one (the undrained 400, whatever the
    // suffix), then any workspace path no table entry owns — not under
    // `/docs` (or `/docsx`) — which is the 404 it always was.

    // Route: /v1/workspaces/{ws}[/docs[/{docPath...}]]
    const wsDocsPrefix = "/v1/workspaces/";
    if (!pathname.startsWith(wsDocsPrefix)) {
      respond(404, errorEnvelope("not_found").body);
      return;
    }

    const afterPrefix = pathname.slice(wsDocsPrefix.length);
    const slashIdx = afterPrefix.indexOf("/");

    // Workspace item: PATCH /v1/workspaces/{ws} is answered from the route
    // table (routes/workspaces.ts). Only an empty id (`/v1/workspaces/`)
    // reaches here, and it is the 404 it always was.
    if (slashIdx === -1) {
      respond(404, errorEnvelope("not_found").body);
      return;
    }

    const ws = tryDecodeSegment(afterPrefix.slice(0, slashIdx));
    if (ws === null) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }

    respond(404, errorEnvelope("not_found").body);
  };
  // Issue #956: a per-request phase collector, opened only while OTel export
  // runs (the cloud host) on a frame-based AsyncLocalStorage — the local
  // daemon calls `handle` directly and pays nothing; see
  // `requestPhasesSupported` for why the older ALS is not worth its cost.
  // Steps below the listener time themselves with `timePhase`, and
  // `appendRequestRecord` hands the collection to `recordRequestEnd`.
  return (req, res) => {
    if (!otelEnabled() || !requestPhasesSupported()) {
      handle(req, res, null);
      return;
    }
    const phases = new PhaseCollector();
    runWithRequestPhases(phases, () => handle(req, res, phases));
  };
}
