/**
 * Diagnostics (#1407 Phase 3, plan PR 5): the client beacon sink and the
 * diagnostics read surface (health, records, profiles). Each handler is the inline `http.ts`
 * block it replaced, verbatim from the point after its method check — the
 * table's declared wrong-method answer is that check — save that the
 * listener's respond-once flag is read through `ctx.isResponded()`, the
 * listener's one beacon limiter through `ctx.listener`, and the scrubbed
 * route template through `ctx.routeTemplate`. Statuses, body bytes, headers,
 * `req.resume()` drains, error mapping and every `logServerError` label are
 * unchanged.
 */
import { readFile } from "node:fs/promises";
import {
  DIAGNOSTICS_EVENTS_PATH,
  DIAGNOSTICS_MAX_BODY_BYTES,
  DIAGNOSTICS_MAX_DROPPED_PER_BATCH,
  DIAGNOSTICS_HEALTH_PATH,
  DIAGNOSTICS_PROFILES_PATH,
  DIAGNOSTICS_RECORDS_PATH,
} from "@draftmesh/contracts";
import { increment, incrementBy } from "@draftmesh/platform/obs/metrics";
import {
  InvalidDiagnosticCursorError,
  InvalidDiagnosticFilterError,
} from "@draftmesh/platform/obs/diagnostic-log-reader";
import { tryParseDiagnosticsBatch, tryParseDiagnosticsRecordsQuery } from "../parse.js";
import { errorEnvelope, tryDecodeSegment, withJsonBody } from "./respond.js";
import type { RouteCtx, RouteEntry } from "./types.js";

// Client beacon sink (OBS-002): POST /v1/diagnostics/events.
//
// Non-workspace, like GET /v1/workspaces above: no per-route authorize
// call, because the host wrapper already gates all of /v1 behind the
// daemon token and the cloud host's front listener has already
// established the session. A guest session reaching here is deliberate —
// guest failures matter most, and the record carries the guest principal
// via identityFields() exactly as every request record does.
//
// The body cap is DIAGNOSTICS_MAX_BODY_BYTES, not deps.maxDocumentBytes:
// this route accepts telemetry, not documents, and withJsonBody's own
// 413 path is what enforces it before a byte is parsed.
function diagnosticsEvents(ctx: RouteCtx): void {
  const { req, respond, respondRaw, deps, requestId, identityFields, logServerError } = ctx;
  const beaconLimiter = ctx.listener.beaconLimiter;

  // Issue #1080: per-principal and per-tenant throttle, counted BEFORE the
  // body is read so a flood costs neither a parse nor a sink write. A 429
  // is terminal to the web exporter (any 4xx is), which folds the batch
  // into its next `dropped` count rather than retrying it.
  // A throwing identity seam counts against the shared unattributed
  // bucket rather than skipping the throttle.
  let identity: ReturnType<typeof identityFields>;
  try {
    identity = identityFields();
  } catch {
    identity = undefined;
  }
  // Wave D D4: the limiter may count on the shared Postgres counter, so
  // the verdict is awaited. The counter fails open on a storage error;
  // only an injected limiter that throws lands in the catch.
  void (async (): Promise<void> => {
    const limited = await beaconLimiter.check(identity);
    if (!limited.allowed) {
      req.resume();
      const env = errorEnvelope("rate_limited");
      respond(env.status, env.body, {
        "Retry-After": String(Math.max(1, Math.ceil(limited.retryAfterMs / 1000))),
      });
      return;
    }

    // NOTE: this route registers NO `req.on("error")` of its own. withJsonBody
    // already registers one, and a second copy double-counted
    // `daemon.server_error` for a single aborted upload.

    /**
     * Every REFUSAL of a beacon batch, counted (OBS review fix).
     *
     * The client cannot report this: it has no channel left except the one
     * that is rejecting it. The scenario this exists for is version skew — a
     * deployed web build emitting an event name this daemon's contracts copy
     * does not know 400s every batch, forever, silently. Wrapping `respond`
     * rather than counting at the parse site catches withJsonBody's own two
     * terminal answers (the 413 byte cap and the malformed-JSON 400) as well.
     * Guarded on `responded` so a 413-then-something sequence, where the
     * second `respond` is a no-op, cannot count the same batch twice.
     */
    const respondBeacon = (status: number, body: unknown): void => {
      if (!ctx.isResponded() && (status === 400 || status === 413)) {
        increment("obs.beacon_rejected");
      }
      respond(status, body);
    };

    withJsonBody(req, respondBeacon, DIAGNOSTICS_MAX_BODY_BYTES, (body) => {
      const parsed = tryParseDiagnosticsBatch(body);
      if (!parsed.ok) {
        // errorEnvelope("payload_too_large") renders "larger than N MB" from
        // its limitMb argument — a lie for a COUNT cap, so the real reason
        // goes in `detail` and limitMb is left out.
        const env = errorEnvelope(parsed.code, undefined, parsed.error);
        respondBeacon(env.status, env.body);
        return;
      }

      // Guarded for the same reason the close-listener sites above are: this
      // body runs inside withJsonBody's synchronous `req.on("end")` callback,
      // where a throw is an uncaughtException that takes the daemon down —
      // and `identityFields` (via deps.requestPrincipal) and
      // `deps.diagnostics.append` are both composition seams. Diagnostics
      // never fail the observed system: the client still gets its 204.
      try {
        // Atomic by construction: the parse above either accepted the whole
        // batch or answered terminally, so nothing is appended for a batch
        // that was rejected for any reason.
        const identity = identityFields();
        // CLAMPED (OBS review fix): `dropped` is a number the browser
        // asserts, and a single POST claiming 1e15 would pin the health
        // snapshot's `beacon_dropped` for the life of the process. The cap is
        // an order of magnitude above the exporter's own queue bound, so a
        // truthful client is never clipped.
        const droppedCount = Math.min(parsed.value.dropped ?? 0, DIAGNOSTICS_MAX_DROPPED_PER_BATCH);
        // The counter behind the health snapshot's `beacon_dropped`. `by`, not
        // a loop: incrementBy ignores anything non-positive or non-finite.
        incrementBy("obs.beacon_dropped", droppedCount);
        parsed.value.events.forEach((event, index) => {
          deps.diagnostics.append({
            kind: "client",
            request_id: requestId,
            event: event.name,
            // The CLIENT's asserted emit time. The sink stamps its own `ts`
            // (daemon receive time) on every record — the two are deliberately
            // separate fields, and a clock-skewed client can move `at` but
            // never `ts`.
            at: event.at,
            ...(event.tags !== undefined ? { tags: event.tags } : {}),
            // The exporter's bounded-queue eviction count since its last
            // DELIVERED batch. Ride-along on the batch's FIRST record only —
            // it is a property of the batch, not of the event, and repeating
            // it would make a reader summing the field over-count the loss.
            ...(index === 0 && droppedCount > 0 ? { dropped: droppedCount } : {}),
            // Everything above except request_id/ts came from the browser.
            // A reader must never mistake it for something the daemon
            // observed.
            client_asserted: true,
            ...(identity ?? {}),
          });
        });
      } catch {
        increment("obs.sink_write_failed");
      }

      // 204 via respondRaw: `respond` always stamps Content-Type and
      // stringifies a body, which a No Content answer must not carry. This
      // keeps x-request-id, the api.request.* metrics, and the OBS-001
      // request record identical to every other route.
      //
      // Deliberately not awaited — `append` is fire-and-forget by contract,
      // and the story requires the answer not to wait on the sink.
      respondRaw(204, {}, "");
    });
  })().catch((err) => {
    logServerError("POST " + DIAGNOSTICS_EVENTS_PATH, null, err);
    increment("daemon.server_error");
    req.resume();
    respond(500, errorEnvelope("server_error").body);
  });
}

// Diagnostics READ surface (OBS-003): the health snapshot and the ring.
//
// Placed and gated exactly like the beacon sink above — non-workspace, no
// per-route `authorize` call, because the host wrapper token-gates ALL of
// /v1 and the cloud host's front listener has already established the
// session before anything reaches this listener.
//
// GUESTS ARE STRUCTURALLY EXCLUDED, and not by a check here. A guest holds
// a link token, not a session cookie, and its traffic is served entirely by
// the guest listener at `/guest/api/…` (cloud/front-listener.ts routes
// `isGuestApiPath` BEFORE the /v1 branch, and the /v1 branch then requires
// a WorkOS session). So a guest reaches neither route: the guest listener
// has no such path, and /v1 answers 401 without a session. The local daemon
// has no guests at all. That is the exclusion the story's NFR asks for —
// an `if (guest)` here would be a second, weaker copy of it.
//
// The block drained the body BEFORE its method check, so the table's
// drained 405 is that check; the handler keeps the drain for GET.
function diagnosticsReadRoute(ctx: RouteCtx): void {
  const { req, pathname, parsedUrl, respond, respondRaw, deps, callerCtx, routeTemplate, logServerError } = ctx;
  const isProfilesRoute =
    pathname === DIAGNOSTICS_PROFILES_PATH || pathname.startsWith(DIAGNOSTICS_PROFILES_PATH + "/");
  req.resume();
  const diagnosticsRead = deps.diagnosticsRead;
  if (diagnosticsRead === undefined) {
    // A composition with no state dir to read (a hand-built DaemonDeps in a
    // unit test) says so rather than serving an empty ring, which would be
    // indistinguishable from a daemon that has logged nothing.
    const env = errorEnvelope("feature_unavailable");
    respond(env.status, env.body);
    return;
  }

  // TENANT SCOPING (OBS review fix). `DRAFTMESH_ALLOWED_ORG_IDS` is a LIST,
  // so a cloud deployment can serve several orgs from one process and one
  // ring — and until this landed, any signed-in session read every org's
  // records and the whole host's health snapshot. The hosted `/mcp` door
  // has always scoped both (cloud/agent-mcp.ts createTenantDiagnostics);
  // these two routes are the same surface through a different door and get
  // the same two restrictions:
  //   - records filtered to the caller's org INSIDE the reader, which also
  //     excludes untenanted records (health samples, pre-session traffic)
  //     rather than sharing them;
  //   - health COARSE — in-flight builds, memory and this host's device id
  //     are facts about a machine several tenants share.
  //
  // `deps.requestPrincipal` is the cloud/local discriminator, deliberately
  // NOT the presence of an org id: a null org on a cloud composition means
  // an identity-consuming route was reached without the front listener's
  // verified session headers, and falling back to the LOCAL branch there
  // would serve the unscoped answer to exactly the request that could not
  // be scoped. The local daemon (no requestPrincipal) is unchanged — one
  // person's own machine, no tenants to separate.
  //
  // HOST OPERATOR (issue #240, specs/operator-diagnostics-design.md). A
  // multi-tenant host had no way to tell an operator from a tenant, so the
  // host view — full health, the unfiltered ring, the profiles — was
  // SSH-only there. Now `deps.hostOperator` (cloud composition only: one
  // indexed read of the session's own principal row, `host_operator =
  // true`, written by the operator CLI and by nothing else) says whether
  // THIS person is served the host view. It is consulted after the
  // verified-session invariant and BEFORE the org requirement, so an
  // operator signed in without selecting an organization is still served;
  // it fails CLOSED (any error → the tenant answer, never a 500 and never
  // the host view); and every operator answer says so with
  // `x-dm-host-operator: 1`, the same honesty device as
  // `x-dm-role-admitted` — a runbook step can assert it read the host view
  // rather than a coarse answer that happens to look plausible.
  const isMultiTenantHost = deps.requestPrincipal !== undefined;

  /**
   * One serving function for both views, so the operator's answer is the
   * local daemon's answer byte-for-byte (same reader calls, same headers,
   * same name grammar) and cannot drift from it.
   */
  const serveDiagnostics = (
    view:
      | { host: true; operator: boolean }
      | { host: false; tenantId: string; principalIds?: readonly string[] }
  ): void => {
    const extraHeaders: Record<string, string> =
      view.host && view.operator ? { "x-dm-host-operator": "1" } : {};
    const answer = (status: number, body: unknown): void =>
      respond(status, body, extraHeaders);

    // CPU profiles (issue #236): `GET /v1/diagnostics/profiles` lists the
    // watchdog's and SIGUSR2's captures, `/{name}` serves one. HOST-LEVEL by
    // nature — a process profile has no per-tenant projection, and unlike
    // health there is no coarse form of it to serve instead — so the
    // tenant view refuses outright, at exactly the point where the health
    // door coarsens. The host view (the local daemon, or an operator on a
    // multi-tenant host) serves them under the same gate as its siblings.
    if (isProfilesRoute) {
      if (!view.host) {
        const env = errorEnvelope(
          "forbidden",
          undefined,
          "host-level diagnostics are not served per tenant"
        );
        respond(env.status, env.body);
        return;
      }
      if (pathname === DIAGNOSTICS_PROFILES_PATH) {
        diagnosticsRead
          .profiles()
          .then((profiles) => answer(200, { profiles }))
          .catch((err) => {
            logServerError("GET /v1/diagnostics/profiles", null, err);
            increment("daemon.server_error");
            respond(500, errorEnvelope("server_error").body);
          });
        return;
      }
      // One decoded segment and nothing below it. The store then validates
      // the NAME grammar, so `..` and a nested path are unknown before any
      // filesystem call — not_found, never a 500 and never a file.
      const name = tryDecodeSegment(pathname.slice(DIAGNOSTICS_PROFILES_PATH.length + 1));
      if (name === null || name === "" || name.includes("/")) {
        const env = errorEnvelope("not_found");
        respond(env.status, env.body);
        return;
      }
      diagnosticsRead
        .profile(name)
        .then(async (found) => {
          if (found === null) {
            const env = errorEnvelope("not_found");
            respond(env.status, env.body);
            return;
          }
          let body: Buffer;
          try {
            body = await readFile(found.path);
          } catch (err) {
            // Unlinked between the store's stat and this read — an
            // operator's rm, or a future retention sweep. Gone is
            // not_found, not a server error the counters should alarm on.
            if ((err as { code?: unknown }).code === "ENOENT") {
              const env = errorEnvelope("not_found");
              respond(env.status, env.body);
              return;
            }
            throw err;
          }
          respondRaw(
            200,
            {
              ...extraHeaders,
              // A `.cpuprofile` is JSON. Attachment + nosniff + no-store is
              // the assets door's recipe for bytes a browser should save,
              // not render — and DevTools opens the saved file by name.
              "Content-Type": "application/json",
              "Content-Length": String(body.byteLength),
              "X-Content-Type-Options": "nosniff",
              "Content-Disposition": `attachment; filename="${name}"`,
              "Cache-Control": "private, no-store",
            },
            body
          );
        })
        .catch((err) => {
          logServerError("GET /v1/diagnostics/profiles/*", null, err);
          increment("daemon.server_error");
          respond(500, errorEnvelope("server_error").body);
        });
      return;
    }

    if (pathname === DIAGNOSTICS_HEALTH_PATH) {
      try {
        answer(200, view.host ? diagnosticsRead.health() : diagnosticsRead.coarseHealth());
      } catch (err) {
        logServerError("GET /v1/diagnostics/health", null, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      }
      return;
    }

    const query = tryParseDiagnosticsRecordsQuery(parsedUrl.searchParams);
    if (!query.ok) {
      const env = errorEnvelope("bad_request", undefined, query.error);
      respond(env.status, env.body);
      return;
    }

    diagnosticsRead
      .records({
        limit: query.value.limit,
        ...(!view.host ? { tenantId: view.tenantId } : {}),
        ...(!view.host && view.principalIds !== undefined
          ? { principalIds: view.principalIds }
          : {}),
        ...(query.value.since !== undefined ? { since: query.value.since } : {}),
        ...(query.value.kinds !== undefined ? { kinds: query.value.kinds } : {}),
        ...(query.value.cursor !== undefined ? { cursor: query.value.cursor } : {}),
      })
      .then((page) => answer(200, page))
      .catch((err) => {
        // A cursor or a filter the caller supplied is THEIR error (400), not
        // the daemon's. Everything else is a 500 — including a ring the
        // reader could not read (DiagnosticLogUnreadableError): a dead disk
        // must NOT reach the caller as an empty 200, which is
        // indistinguishable from a daemon that logged nothing.
        if (err instanceof InvalidDiagnosticCursorError) {
          const env = errorEnvelope("bad_request", undefined, "invalid cursor");
          respond(env.status, env.body);
          return;
        }
        if (err instanceof InvalidDiagnosticFilterError) {
          const env = errorEnvelope("bad_request", undefined, err.detail);
          respond(env.status, env.body);
          return;
        }
        logServerError("GET /v1/diagnostics/records", null, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });
  };

  if (!isMultiTenantHost) {
    serveDiagnostics({ host: true, operator: false });
    return;
  }

  // The verified-session invariant, classified exactly as callerPrincipal()
  // classifies the same headers: a 500-class violation, never a fallback.
  // Checked on the principal id rather than the org, because post-MT-003 an
  // org-less (personal) session is a VALID identity with an empty org — and
  // an operator's session may be one.
  const invariantViolation = (): void => {
    increment("identity.session_principal.missing");
    logServerError(
      `GET ${routeTemplate}`,
      null,
      new Error("diagnostics read reached without a verified session organization")
    );
    increment("daemon.server_error");
    respond(500, errorEnvelope("server_error").body);
  };
  if (callerCtx.principalId === null) {
    invariantViolation();
    return;
  }

  const resolveHostOperator = async (): Promise<boolean> => {
    if (deps.hostOperator === undefined) return false;
    try {
      return await deps.hostOperator(callerCtx);
    } catch (err) {
      // FAIL CLOSED: an unreachable registry makes nobody an operator. The
      // caller gets the tenant answer they would have got with no flag;
      // the counter is what says the door is degraded.
      increment("diagnostics.operator.lookup_error");
      logServerError(`GET ${routeTemplate}`, null, err);
      return false;
    }
  };

  resolveHostOperator().then((isOperator) => {
    if (isOperator) {
      increment("diagnostics.operator_read");
      serveDiagnostics({ host: true, operator: true });
      return;
    }
    const tenantId = callerCtx.organizationId;
    if (tenantId === null) {
      invariantViolation();
      return;
    }
    if (pathname !== DIAGNOSTICS_RECORDS_PATH) {
      serveDiagnostics({ host: false, tenantId });
      return;
    }
    // Issue #1080: the tenant's whole ring is an activity timeline of
    // every member — who called which route on which workspace, when. A
    // member reads only the records their OWN requests left, under every id
    // form their identity carries.
    const principalId = callerCtx.principalId as string;
    return (async () => {
      const aliases =
        deps.requestPrincipalAliases !== undefined
          ? await deps.requestPrincipalAliases(req.headers).catch(() => [] as string[])
          : [];
      serveDiagnostics({ host: false, tenantId, principalIds: [principalId, ...aliases] });
    })();
  })
    .catch((err) => {
      // `serveDiagnostics` guards its own async legs; this catches a
      // synchronous throw inside the `.then` above, which would otherwise
      // be an unhandled rejection with the request left hanging.
      logServerError(`GET ${routeTemplate}`, null, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
}

const DRAINING_405 = { wrongMethod: 405, wrongMethodDrains: true } as const;

/**
 * `order` keeps the inline chain's place: these blocks sat after
 * `/v1/connect/*` (1017) and before shared-with-me (1020), in this order,
 * hence the fractional orders. Every path is exact but the profile item,
 * whose `{name*}` is the old `startsWith("/v1/diagnostics/profiles/")`; all
 * are disjoint from every other route in the table and in the chain, so the
 * order is documentation that the table test pins, not a tie-break that
 * changes an answer. Every wrong method is the drained JSON 405: the events
 * block drained inside its method check, and the read block before it.
 */
export const DIAGNOSTICS_ROUTES: readonly RouteEntry[] = [
  { id: "diagnostics.events", method: "POST", path: DIAGNOSTICS_EVENTS_PATH, order: 1017.1, admittedBy: "session", tokenClass: "diagnostics", ...DRAINING_405, handler: diagnosticsEvents },
  { id: "diagnostics.health", method: "GET", path: DIAGNOSTICS_HEALTH_PATH, order: 1017.4, admittedBy: "session", tokenClass: "diagnostic-read", ...DRAINING_405, handler: diagnosticsReadRoute },
  { id: "diagnostics.records", method: "GET", path: DIAGNOSTICS_RECORDS_PATH, order: 1017.41, admittedBy: "session", tokenClass: "diagnostic-read", ...DRAINING_405, handler: diagnosticsReadRoute },
  { id: "diagnostics.profiles.list", method: "GET", path: DIAGNOSTICS_PROFILES_PATH, order: 1017.42, admittedBy: "session", tokenClass: "diagnostics", ...DRAINING_405, handler: diagnosticsReadRoute },
  { id: "diagnostics.profiles.read", method: "GET", path: `${DIAGNOSTICS_PROFILES_PATH}/{name*}`, order: 1017.43, admittedBy: "session", tokenClass: "diagnostics", ...DRAINING_405, handler: diagnosticsReadRoute },
];
