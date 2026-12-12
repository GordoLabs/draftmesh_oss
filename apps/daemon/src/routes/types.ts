/**
 * The route table's types (#1407 Phase 3, plan
 * plans/2026-11-12-registry-generated-routes.md; ADR-041).
 *
 * A `RouteEntry` declares one method × path operation. The table is
 * dispatched INSIDE `createDaemonRequestListener`, after the per-request
 * prelude (the request record, `classifyApiTokenRoute`'s token gate,
 * `callerPrincipal`), so nothing here is an auth layer: `admittedBy` and
 * `tokenClass` are declarations the table test pins, never re-checks.
 */
import type * as http from "node:http";
import type { DocPrincipal } from "@draftmesh/engine/docs/doc-store";
import type { AgentRouteClass } from "../auth/local-agent-policy.js";
import type { docAccessContext } from "../docs/access-context.js";
import type { DaemonDeps, DocResult } from "../types.js";

export type RouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Path parameters, RAW (still percent-encoded): a handler decodes its own, as it did inline. */
export type Params = Readonly<Record<string, string>>;

/**
 * Everything a handler reaches for one request. Built once per request by the
 * listener; every function here is the listener closure's own, so a route
 * answers with the same request record, diagnostics `route` label,
 * `x-request-id` and respond-once guard as a route still inline in http.ts.
 */
export interface RouteCtx {
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly method: string | undefined;
  readonly pathname: string;
  readonly parsedUrl: URL;
  readonly deps: DaemonDeps;
  readonly callerCtx: ReturnType<typeof docAccessContext>;
  readonly requestId: string;
  /** Read live: a listener registered early may fire after another path answered. */
  readonly isResponded: () => boolean;
  readonly respond: (status: number, body: unknown, extraHeaders?: Record<string, string>) => void;
  /** A non-JSON body (the admin CSV exports): same respond-once guard, `x-request-id` and request record. */
  readonly respondRaw: (status: number, headers: Record<string, string>, body: string | Uint8Array) => void;
  readonly respondDocResult: <T>(
    promise: Promise<DocResult<T>>,
    respond: (status: number, body: unknown) => void
  ) => void;
  readonly logServerError: (route: string, ws: string | null, err: unknown) => void;
  readonly callerPrincipal: () => DocPrincipal;
  /** The listener's `scrubRouteTemplate(pathname)`, set before dispatch; the diagnostics routes label their errors with it. */
  readonly routeTemplate: string;
  /** The listener's request-record identity columns (never throws on a missing session trio, unlike `callerPrincipal`). */
  readonly identityFields: () => { tenant_id: string | null; principal_id: string | null } | undefined;
  /**
   * A reference to the per-listener state, built ONCE per listener — never a
   * per-request copy. The diagnostics events route reads its beacon limiter;
   * the export / import routes its zip limiter, spool settings and the
   * one-import-at-a-time guard, which they read and write ON this object.
   */
  readonly listener: ListenerState;
  /**
   * The listener's own request bookkeeping, for the routes that write to
   * `res` directly (the streamed workspace zip, the import's draining
   * answer): its start time, the request's workspace id as the request
   * record keys it, a claim of the respond-once guard (the `close` fallback
   * and `respond` read the same flag), the once-only request record, and the
   * live state of the two flags `respond`'s #1490 rule reads.
   */
  readonly t0: number;
  readonly wsId: string | null;
  readonly markResponded: () => void;
  readonly appendRequestRecord: (status: number | "aborted") => void;
  readonly isRecorded: () => boolean;
  readonly isServerErrorLogged: () => boolean;
}

/**
 * Per-LISTENER state (the one-import-at-a-time guard, the export and beacon
 * limiters, the import spool settings). It must never be folded into the
 * per-request `RouteCtx`, or the import guard silently stops guarding. A
 * route reaches it only through `RouteCtx.listener`, a reference to the one
 * object the listener built: the diagnostics events route reads its
 * `beaconLimiter`; the export / import routes (routes/export-import.ts) the
 * rest, and `importActive` is read and written on that object only.
 */
export interface ListenerState {
  importActive: boolean;
  readonly beaconLimiter: NonNullable<DaemonDeps["beaconRateLimiter"]>;
  readonly exportLimiter: NonNullable<DaemonDeps["exportLimiter"]>;
  readonly zipExportLimiter: NonNullable<DaemonDeps["zipExportLimiter"]>;
  readonly zipStallMs: number;
  readonly zipMaxMs: number;
  readonly importFreeBytes: NonNullable<DaemonDeps["importSpoolFreeBytes"]>;
  readonly importRefusalDrain: { maxBytes: number; maxMs: number; lingerMs: number };
  readonly importSpoolRoot: string;
  readonly importStallMs: number;
  readonly importMaxMs: number;
  readonly maxImportBytes: number;
}

export interface RouteEntry {
  /** Stable label (not the diagnostics route label, which stays `scrubRouteTemplate`'s). */
  readonly id: string;
  readonly method: RouteMethod;
  /** `{name}` is one non-empty segment; a trailing `{name*}` is the raw rest, possibly empty or holding `/`. */
  readonly path: string;
  /** Narrows a path that several routes share by query (`/export`). */
  readonly query?: (q: URLSearchParams) => boolean;
  /** Explicit precedence, unique across the table, pinned by the table test. */
  readonly order: number;
  readonly admittedBy: "session" | "token" | "session-or-token" | "none";
  /** Must equal `classifyApiTokenRoute(method, path).routeClass`. */
  readonly tokenClass: AgentRouteClass;
  readonly capability?: "view" | "comment" | "edit" | "admin" | "org-admin";
  /** The status a method no entry on this path declares gets today. */
  readonly wrongMethod: 405 | 404 | 501;
  /** Whether that wrong-method answer drains the body (`req.resume()`) first, as today. */
  readonly wrongMethodDrains: boolean;
  /**
   * The inline block answered something BEFORE it read the method — a 501
   * when its service is not composed, a 400 / 404 for an id or sub-path it
   * could not route — so a static wrong-method answer would change what an
   * undeclared method gets on those paths. Set, an undeclared method runs the
   * owner's handler instead, and the handler's own trailing answer (the
   * block's 405 / 404, verbatim) is the wrong-method answer;
   * `wrongMethod` / `wrongMethodDrains` then document that answer for the
   * case where the block gets that far.
   */
  readonly wrongMethodToHandler?: true;
  /**
   * Issue #1648 (spec D22): a deployment switch the entry exists behind. When
   * it answers false the matcher skips the entry ENTIRELY — it owns nothing,
   * declares no method — so every request it would have matched follows
   * exactly the path it followed before the entry was added. Absent: always.
   */
  readonly enabled?: (deps: DaemonDeps) => boolean;
  readonly handler: (ctx: RouteCtx, params: Params) => void;
}
