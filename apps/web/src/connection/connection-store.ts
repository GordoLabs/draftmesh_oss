// Connection state machine.
//
// Boot: read discovery (port + token) → GET /v1/info with the bearer token →
// check apiVersion compatibility → connected. Exactly one connected state and
// six mutually exclusive non-connected states:
//   - unreachable      (no/stale/malformed discovery, refused/timeout/5xx/
//                       retryable or unparseable non-ok body; retryable)
//   - unauthorized     (401 with unauthorized envelope, or any non-ok response
//                       carrying a non-retryable envelope, e.g. 403 forbidden;
//                       envelope message rendered verbatim → re-pair/attention)
//   - version-mismatch (incompatible apiVersion → upgrade needed)
//   - auth-required    (the host's session gate answered 401 on discovery —
//                       the user must sign in at /auth/login; never reached
//                       when the server runs without a session provider)
//   - access-denied    (the session gate answered 403 on discovery — signed
//                       in, but this account may not open this server)
//
// Token hygiene: the token lives only inside this closure for the duration of
// a connect attempt. It is never stored on the state object, never logged,
// never placed in a telemetry tag, and never part of a URL.

import {
  classifyError,
  isErrorEnvelope,
  syncMessage,
  type DaemonInfo,
  type ErrorEnvelope,
} from "@draftmesh/contracts";
import { parseDiscovery, isDiscoveryAuthGate, type DiscoveryProvider } from "./discovery";
import { isCompatibleApiVersion } from "./api-version";
import { noopTelemetry, type WebTelemetryEvent, type TagsFor, type Telemetry } from "./telemetry";
import { withTransportBeacons } from "./transport-beacons";
import { compareVersions } from "@draftmesh/contracts/release-version";

/**
 * Authed loopback fetch. Closes over base URL + bearer token — the token is
 * never exposed on state, in logs, telemetry, or URLs. Later stories make
 * every daemon call through this capability, never with a raw token.
 *
 * The optional `init` bag forwards HTTP method, body, and caller-supplied
 * headers (e.g. Content-Type for PUT requests). The bearer token is merged
 * last so it cannot be overridden by caller-supplied headers.
 */
export type DaemonRequest = (
  path: string,
  init?: {
    signal?: AbortSignal;
    method?: string;
    body?: string;
    /** A picked file sent as the body, as it is (the workspace zip import). Never set with `body`. */
    fileBody?: Blob;
    headers?: Record<string, string>;
    /**
     * Review iteration 1: `doc-read-store.ts`'s `silentRefresh()` can issue a
     * fresh GET to the SAME URL only moments after a prior GET/PATCH-driven
     * read to that same path — the marker-op adopt-canonical-content flow
     * (use-marker-op-adopt.ts) depends on that refresh actually reflecting
     * the write that just happened, not a browser-HTTP-cache-served copy of
     * an earlier response. Callers reading live, rapidly-changing document
     * state should pass `"no-store"`.
     */
    cache?: RequestCache;
    /**
     * Issue #451: `fetch(..., { keepalive: true })` — the request outlives the
     * page, so a write fired from `pagehide`/`visibilitychange` still reaches
     * the daemon when the tab is closing. Unlike `sendBeacon` this stays
     * INSIDE the authed capability (the bearer header rides along exactly as
     * on any other call). Browsers cap keepalive bodies at 64 KiB in flight,
     * so only small writes (a type-over suggestion) should ask for it.
     */
    keepalive?: boolean;
  }
) => Promise<Response>;

export type ConnectionState =
  | { status: "connecting" }
  | { status: "connected"; info: DaemonInfo; request: DaemonRequest }
  | { status: "unreachable"; retryable: true }
  | { status: "unauthorized"; envelope: ErrorEnvelope }
  | { status: "version-mismatch"; daemonApiVersion: string }
  | {
      status: "auth-required";
      /**
       * True when a session that WAS connected lost its credential mid-use
       * (expired, revoked, member disabled): a /v1 call answered 401 and the
       * re-run discovery answered the session gate's 401. Absent on a cold
       * signed-out visit.
       */
      sessionExpired?: true;
    }
  | { status: "access-denied" };

export interface ConnectionStore {
  getState(): ConnectionState;
  subscribe(listener: () => void): () => void;
  /**
   * Start (or retry) a connect attempt. In-flight attempts are deduped:
   * calling connect() while one is running returns the same promise, so
   * rapid retries cannot spawn parallel /v1/info storms. Never rejects.
   */
  connect(): Promise<void>;
}

export interface ConnectionStoreDeps {
  discovery: DiscoveryProvider;
  fetchFn?: typeof fetch;
  telemetry?: Telemetry;
  /** Abort the /v1/info call after this many ms (default 5000). */
  timeoutMs?: number;
  /** Override the daemon base URL (default loopback on the discovered port). */
  baseUrlFor?: (port: number) => string;
  /**
   * OBS-002: called once per connected transition with the freshly-minted
   * request capability, so the diagnostics exporter has somewhere to deliver
   * the events it queued while the daemon was unreachable. Additive and
   * optional — a composition that omits it behaves exactly as before. Errors
   * are swallowed: an observer must never fail a connect.
   */
  onRequestReady?: (request: DaemonRequest) => void;
}

/** Validate-then-use parse of the /v1/info body. Returns null when unusable. */
function parseDaemonInfo(raw: unknown): DaemonInfo | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const apiVersion = rec["apiVersion"];
  const deviceId = rec["deviceId"];
  if (typeof apiVersion !== "string" || typeof deviceId !== "string") return null;
  // A missing or non-string version is malformed — no silent "" default.
  if (typeof rec["version"] !== "string") return null;
  const version = rec["version"];
  const rawBuildCommit = rec["buildCommit"];
  // A malformed optional build stamp is ignored: older hosts never sent it,
  // and it must never prevent an otherwise compatible app from connecting.
  const buildCommit = typeof rawBuildCommit === "string" && /^[0-9a-f]{40}$/i.test(rawBuildCommit)
    ? rawBuildCommit.toLowerCase()
    : undefined;
  // engine must be a non-null, non-array object. An array, a primitive (string,
  // number, boolean), or an absent (undefined) engine field is malformed.
  // Absent engine is also rejected: DaemonInfo.engine is a required object field
  // and a missing engine indicates a response from a different or corrupt daemon.
  const rawEngine = rec["engine"];
  if (
    rawEngine === undefined ||
    rawEngine === null ||
    typeof rawEngine !== "object" ||
    Array.isArray(rawEngine)
  )
    return null;
  const engine = rawEngine as object;
  return {
    version,
    ...(buildCommit === undefined ? {} : { buildCommit }),
    engine,
    apiVersion,
    deviceId,
    ...(rec["documentSaveGzip"] === true ? { documentSaveGzip: true } : {}),
    ...parseUpdateField(rec["update"]),
  };
}

/**
 * Issue #1165: the optional update hint. Anything malformed, or a "newer"
 * version that is not actually newer, is dropped — it is advice and must
 * never block a connection or name a version that is not ahead.
 */
function parseUpdateField(raw: unknown): { update?: { installed: string; latest: string } } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const installed = rec["installed"];
  const latest = rec["latest"];
  if (typeof installed !== "string" || typeof latest !== "string") return {};
  return compareVersions(latest, installed) === 1 ? { update: { installed, latest } } : {};
}

/**
 * Read a 401 body defensively. A well-formed unauthorized envelope is used
 * as-is (the UI renders its contracts-supplied message); any other body falls
 * back to the envelope contracts itself derives for `unauthorized`.
 */
async function readUnauthorizedEnvelope(res: Response): Promise<ErrorEnvelope> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (isErrorEnvelope(body) && body.code === "unauthorized") return body;
  const policy = classifyError("unauthorized");
  return {
    code: "unauthorized",
    action: policy.action,
    message: syncMessage(policy.action),
    retryable: policy.retryable,
  };
}

export function createConnectionStore(deps: ConnectionStoreDeps): ConnectionStore {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const timeoutMs = deps.timeoutMs ?? 5000;
  const baseUrlFor = deps.baseUrlFor ?? ((port: number) => `http://127.0.0.1:${port}`);
  // Same-origin discovery (cloud host) means the daemon is the origin that
  // served the page: use relative URLs and ignore the internal port.
  const baseFor = (d: { port: number; sameOrigin?: boolean }): string =>
    d.sameOrigin === true ? "" : baseUrlFor(d.port);
  // Bind lazily so tests can stub globalThis.fetch and environments without
  // fetch at module-load time still work.
  const fetchFn: typeof fetch = deps.fetchFn ?? ((...args) => fetch(...args));

  let state: ConnectionState = { status: "connecting" };
  const listeners = new Set<() => void>();
  let inflight: Promise<void> | null = null;
  // Bumped on every connect attempt: a capability minted by a superseded
  // attempt can never move the current state.
  let sessionGeneration = 0;

  function setState(next: ConnectionState): void {
    state = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Subscriber errors are swallowed to preserve state-machine integrity.
        // A throwing subscriber must never corrupt state transitions or cause
        // connect() to reject despite its "never rejects" contract.
      }
    }
  }

  /** Swallow telemetry errors so observers never corrupt state transitions. */
  function safeEmit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
    try {
      telemetry.emit(event, tags as TagsFor<E>);
    } catch {
      // intentionally swallowed
    }
  }

  function toUnreachable(reason: string): void {
    setState({ status: "unreachable", retryable: true });
    safeEmit("web.connect.unreachable", { reason });
  }

  async function doConnect(): Promise<void> {
    sessionGeneration += 1;
    safeEmit("web.connect.attempt");
    const startedAt = Date.now();
    setState({ status: "connecting" });

    let raw: unknown = null;
    try {
      raw = await deps.discovery.load();
    } catch {
      raw = null;
    }
    const discovery = parseDiscovery(raw);
    if (discovery === null) {
      // A session gate (cookie-based 401/403 on the discovery
      // fetch itself) is distinct from "no daemon": no /v1/info request
      // leaves the client either way (no `Bearer undefined`), but the gate
      // routes to a dedicated sign-in/access state instead of unreachable.
      if (isDiscoveryAuthGate(raw)) {
        if (raw.httpStatus === 401) {
          setState({ status: "auth-required" });
          safeEmit("web.connect.auth_required", { httpStatus: 401 });
        } else {
          setState({ status: "access-denied" });
          safeEmit("web.connect.access_denied", { httpStatus: 403 });
        }
        return;
      }
      // Absent, stale, malformed, or partial discovery — same as no daemon.
      // No request leaves the client (no `Bearer undefined`).
      toUnreachable("no_discovery");
      return;
    }

    const controller = new AbortController();
    // The timer stays armed until the body is fully consumed — cleared only
    // after the last res.json() completes. An abort mid-body rejects the json
    // read, which the catches below route to the unreachable path.
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetchFn(`${baseFor(discovery)}/v1/info`, {
        headers: { authorization: `Bearer ${discovery.token}` },
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      // Refused, timed out, DNS, aborted — all collapse to unreachable.
      const reason = controller.signal.aborted ? "timeout" : "network";
      toUnreachable(reason);
      return;
    }

    if (res.status === 401) {
      let envelope: ErrorEnvelope;
      try {
        envelope = await readUnauthorizedEnvelope(res);
      } finally {
        clearTimeout(timer);
      }
      setState({ status: "unauthorized", envelope });
      safeEmit("web.connect.unauthorized", { latencyMs: Date.now() - startedAt });
      return;
    }

    if (!res.ok) {
      // Attempt to read the body to check for a non-retryable daemon envelope
      // (e.g. 403 forbidden). A validated non-retryable envelope routes to the
      // envelope-carrying unauthorized state so the UI can render its message.
      // Retryable or unparseable bodies and 5xx collapse to unreachable.
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      } finally {
        clearTimeout(timer);
      }
      if (isErrorEnvelope(body) && !body.retryable) {
        setState({ status: "unauthorized", envelope: body });
        safeEmit("web.connect.unauthorized", { latencyMs: Date.now() - startedAt });
        return;
      }
      toUnreachable(`status_${res.status}`);
      return;
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }
    const info = parseDaemonInfo(body);
    if (info === null) {
      toUnreachable("malformed_info");
      return;
    }

    if (!isCompatibleApiVersion(info.apiVersion)) {
      setState({ status: "version-mismatch", daemonApiVersion: info.apiVersion });
      safeEmit("web.connect.version_mismatch", { daemonApiVersion: info.apiVersion });
      return;
    }

    // Mint the authed-request capability for the connected session. The token
    // stays inside this closure — consumers get a function, never the token.
    // Caller-supplied headers (e.g. Content-Type) are merged in; authorization
    // is placed last so it cannot be overridden by caller headers.
    const base = baseFor(discovery);
    const generation = sessionGeneration;
    // The token is a mutable slot of THIS session, not a constant: a server
    // restart under provider `none` mints a new internal token, and the
    // recovery below swaps it in place. The capability's identity never
    // changes, so every store built from it keeps working (boot-reads and the
    // shell's stores are keyed on the function).
    let token = discovery.token;
    const send = (path: string, init: Parameters<DaemonRequest>[1], bearer: string): Promise<Response> =>
      fetchFn(`${base}${path}`, {
        method: init?.method,
        body: init?.fileBody ?? init?.body,
        headers: { ...(init?.headers ?? {}), authorization: `Bearer ${bearer}` },
        signal: init?.signal,
        ...(init?.cache !== undefined ? { cache: init.cache } : {}),
        ...(init?.keepalive === true ? { keepalive: true } : {}),
      });

    // One discovery re-run at a time, shared by every 401 that lands while
    // it is in flight.
    let recovering: Promise<void> | null = null;
    function recover(): Promise<void> {
      if (recovering !== null) return recovering;
      recovering = (async () => {
        let raw: unknown = null;
        try {
          raw = await deps.discovery.load();
        } catch {
          raw = null;
        }
        if (generation !== sessionGeneration || state.status !== "connected") return;
        const fresh = parseDiscovery(raw);
        if (fresh !== null) {
          // Same token: the 401 is the route's own answer; nothing to heal.
          if (fresh.token !== token) token = fresh.token;
          return;
        }
        if (isDiscoveryAuthGate(raw)) {
          // The session itself is gone (expired, revoked, member disabled):
          // the sign-in screen, never a retry loop.
          if (raw.httpStatus === 401) {
            setState({ status: "auth-required", sessionExpired: true });
            safeEmit("web.connect.auth_required", { httpStatus: 401 });
          } else {
            setState({ status: "access-denied" });
            safeEmit("web.connect.access_denied", { httpStatus: 403 });
          }
        }
        // No discovery at all (network, restart in progress): leave the state
        // alone and hand the caller its 401.
      })().finally(() => {
        recovering = null;
      });
      return recovering;
    }

    // A /v1 401 re-runs discovery once (single-flight) and retries the call
    // once when that yields a token other than the one it was sent with. The
    // retry never re-enters recovery, so nothing here can loop.
    // `/v1/auth/me` answers without the bearer and is never a token signal.
    const rawRequest: DaemonRequest = async (path, init) => {
      const sentWith = token;
      const res = await send(path, init, sentWith);
      if (res.status !== 401 || !path.startsWith("/v1") || path.startsWith("/v1/auth/me")) return res;
      if (generation !== sessionGeneration) return res;
      if (token === sentWith) await recover();
      if (token === sentWith || generation !== sessionGeneration || state.status !== "connected") return res;
      if (init?.signal?.aborted) return res;
      void res.body?.cancel().catch(() => {});
      return send(path, init, token);
    };

    // OBS-002: wrap ONCE, here, so every consumer of the capability is
    // instrumented without a per-store failure hook. The wrapper is
    // transparent — same Response, same rejection — and skips the beacon
    // endpoint's own path so a delivery failure can't beacon about itself.
    const request = withTransportBeacons(rawRequest, telemetry);

    try {
      deps.onRequestReady?.(request);
    } catch {
      // An observer must never fail a connect (mirrors setState's listener
      // discipline above).
    }

    setState({ status: "connected", info, request });
    safeEmit("web.connect.connected", { latencyMs: Date.now() - startedAt });
  }

  function connect(): Promise<void> {
    if (inflight !== null) return inflight;
    inflight = doConnect()
      .catch(() => {
        // doConnect is written to never throw; this is the last-resort net so
        // no uncaught rejection can ever escape a connect attempt.
        setState({ status: "unreachable", retryable: true });
        safeEmit("web.connect.unreachable", { reason: "internal" });
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    connect,
  };
}
