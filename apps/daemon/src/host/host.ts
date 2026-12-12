import * as http from "node:http";
import * as crypto from "node:crypto";
import { errorSpec, classifyError, messageFor, EXPORT_OWNER_ONLY_MESSAGE, MEMBER_SUSPENDED_MESSAGE } from "@draftmesh/contracts";
import type { MessageAudience, SyncErrorCode } from "@draftmesh/contracts";
import { increment } from "@draftmesh/platform/obs/metrics";
import { mintToken, tokensMatch } from "./token.js";
import { isLoopbackHost, isAllowedHost, isAllowedOrigin } from "./origin.js";
import { serveStatic } from "./static.js";
import { installRequestTimeoutExemption } from "./request-timeout-exemption.js";

// The version facts live in version.ts so the light CLI entry can read them
// without evaluating this host (#998); re-exported so every importer of them
// from here keeps working.
export {
  DAEMON_API_VERSION,
  DAEMON_BUILD_COMMIT,
  DAEMON_VERSION,
  DAEMON_VERSION_UNKNOWN,
} from "./version.js";
import { DAEMON_API_VERSION, DAEMON_BUILD_COMMIT, DAEMON_VERSION } from "./version.js";

export interface DaemonHostOptions {
  inner: http.RequestListener;
  token: string;
  apiVersion?: string;
  allowedOrigins?: string[];
  /** Public hostnames accepted by the Host gate in addition to loopback (cloud host). */
  allowedHosts?: string[];
  /**
   * When set, serve the discovery payload at GET /__draftmesh/discovery on the
   * UI surface so a same-origin SPA can bootstrap without help from a shell or
   * dev harness — the cloud host and the published local `draftmesh` daemon
   * both need this. The payload includes the bearer token, so this surface
   * carries the same trust as the UI itself — it sits behind the
   * Host/Origin/fetch-metadata gates and, on deployed hosts, behind the
   * reverse proxy's access controls.
   */
  discoveryEndpoint?: { port: number };
  bundleDir?: string;
  info?: { version: string; engine: object; deviceId: string };
  /**
   * Issue #1080: the bearer that unlocks `buildCommit` on `GET /v1/health`.
   * The unauthenticated answer never carries the commit; a caller presenting
   * exactly this bearer (the ops worker's deploy watcher) gets it. Absent —
   * the local daemon, or a cloud host with no ops console configured — no
   * health answer carries it at all.
   */
  buildCommitToken?: string;
}

/**
 * The shared `{code, action, message, retryable}` envelope for a host-level
 * refusal. `audience` picks the SENTENCE only (issue #440): an agent door's
 * rejected credential keeps the shared `unauthorized` / `reauth`
 * classification every client keys on, and is told what actually happened to
 * it instead of the human sync client's "Please sign in again to sync".
 */
export function hostErrorEnvelope(
  code: SyncErrorCode,
  audience: MessageAudience = "sync_client"
): { status: number; body: object } {
  const spec = errorSpec(code);
  const policy = classifyError(code);
  const { action, retryable } = policy;
  const message =
    code === "member_suspended" ? MEMBER_SUSPENDED_MESSAGE :
    code === "export_owner_only" ? EXPORT_OWNER_ONLY_MESSAGE :
    messageFor(action, audience);
  return { status: spec.status, body: { code, action, message, retryable } };
}


function sendJson(res: http.ServerResponse, status: number, body: object): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(json);
}

const FETCH_METADATA_REFUSAL_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><title>DraftMesh</title>' +
  '<meta property="og:title" content="DraftMesh">' +
  '<meta property="og:description" content="Open this link in your browser">' +
  '</head><body><p>Open this link in your browser</p></body></html>';

// A plain (non-navigation) request for the root. Hosted-only (ADR-040) there is
// nothing to download: DraftMesh is this address in a browser (#1533).
const PLAIN_ROOT_REFUSAL_MESSAGE = "Open this address in a web browser to use DraftMesh.";
const PLAIN_ROOT_REFUSAL_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><title>DraftMesh</title>' +
  '<meta property="og:title" content="DraftMesh">' +
  '<meta property="og:description" content="Open this address in a web browser to use DraftMesh">' +
  '</head><body><p>Open this address in a web browser to use DraftMesh.</p></body></html>';

function acceptsHtml(req: http.IncomingMessage): boolean {
  const accept = req.headers["accept"];
  return (Array.isArray(accept) ? accept.join(",") : (accept ?? ""))
    .toLowerCase()
    .includes("text/html");
}

function sendFetchMetadataRefusal(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  jsonBody: object,
  htmlBody = FETCH_METADATA_REFUSAL_HTML
): void {
  if (acceptsHtml(req)) {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(req.method === "HEAD" ? undefined : htmlBody);
    return;
  }
  sendJson(res, status, jsonBody);
}

function bearerToken(req: http.IncomingMessage): string | undefined {
  const authHeader = req.headers["authorization"];
  if (typeof authHeader !== "string") return undefined;
  return authHeader.match(/^Bearer (.+)$/)?.[1];
}

function sendAgentForbidden(res: http.ServerResponse): void {
  const env = hostErrorEnvelope("forbidden");
  sendJson(res, env.status, { ...env.body, reason: "agent_session_not_permitted" });
}

export function createDaemonHostListener(opts: DaemonHostOptions): http.RequestListener {
  const { inner, token, allowedOrigins = [], allowedHosts = [] } = opts;
  const apiVersion = opts.apiVersion ?? DAEMON_API_VERSION;
  const info = opts.info ?? { version: DAEMON_VERSION, engine: {}, deviceId: "" };

  return (req, res) => {
    const hostHeader = req.headers["host"];
    if (!isLoopbackHost(hostHeader) && !isAllowedHost(hostHeader, allowedHosts)) {
      const env = hostErrorEnvelope("forbidden");
      increment("daemon.host.refused");
      sendJson(res, env.status, env.body);
      return;
    }

    const origin = req.headers["origin"] as string | undefined;
    // Top-level gate: reject requests with a forbidden Origin header (DNS-rebinding
    // defence). When Origin is absent (non-browser / same-origin clients), we do NOT
    // fail-closed here — the /v1 API surface is auth'd by bearer token, not Origin, so
    // header-less API clients (curl, daemon peers, SDKs) must not be blocked at this gate.
    // The fetch-metadata fail-closed check is applied only on the UI surface below.
    if (!isAllowedOrigin(origin, allowedOrigins)) {
      const env = hostErrorEnvelope("forbidden");
      increment("daemon.origin.refused");
      sendJson(res, env.status, env.body);
      return;
    }

    const { method, url } = req;

    let pathname = "/";
    if (url) {
      try {
        const parsed = new URL(url, "http://127.0.0.1");
        pathname = parsed.pathname;
      } catch {
        const env = hostErrorEnvelope("forbidden");
        sendJson(res, env.status, env.body);
        return;
      }
    }

    if (pathname.startsWith("/v1")) {
      // API surface — token-gated except /v1/health

      if (method === "GET" && pathname === "/v1/health") {
        // buildCommit (the baked DRAFTMESH_BUILD_COMMIT) is what the ops
        // worker's health poll watches to detect a deploy (#897 phase 2, spec
        // D5). Issue #1080: liveness is public, the exact deployed commit is
        // not — it times a patch window and fingerprints the build. So the
        // field rides only on an answer to a caller presenting the configured
        // `buildCommitToken` (the worker's ops bearer); every other caller,
        // and every host with no token configured, gets liveness alone. A
        // wrong bearer is not an error here: liveness must never 401.
        const commitToken = opts.buildCommitToken;
        const presented = bearerToken(req);
        const showCommit =
          DAEMON_BUILD_COMMIT !== undefined &&
          commitToken !== undefined &&
          commitToken !== "" &&
          presented !== undefined &&
          tokensMatch(presented, commitToken);
        sendJson(res, 200, {
          ok: true,
          apiVersion,
          ...(showCommit ? { buildCommit: DAEMON_BUILD_COMMIT } : {}),
        });
        return;
      }

      const providedToken = bearerToken(req);
      const ownerAuthenticated =
        providedToken !== undefined && tokensMatch(providedToken, token);

      if (!ownerAuthenticated) {
        const env = hostErrorEnvelope("unauthorized", "sync_client");
        increment("auth.unauthorized");
        sendJson(res, env.status, env.body);
        return;
      }

      if (method === "GET" && pathname === "/v1/info") {
        increment("daemon.info.served");
        const body = {
          version: info.version,
          ...(DAEMON_BUILD_COMMIT === undefined ? {} : { buildCommit: DAEMON_BUILD_COMMIT }),
          engine: info.engine,
          apiVersion,
          deviceId: info.deviceId,
          documentSaveGzip: true,
        };
        sendJson(res, 200, body);
        return;
      }

      inner(req, res);
      return;
    }

    // UI surface — tokenless, but behind Host + Origin allowlist above
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("Method not allowed");
      return;
    }

    // SEC-002: Fetch Metadata guard for the UI surface.
    // Requests with no Origin and no Sec-Fetch-* headers are ambiguous — they
    // could originate from non-browser clients (curl, scripts) or legacy browsers
    // that do not send Fetch Metadata. We require at least one of:
    //   • an Origin header (already validated loopback above), or
    //   • Sec-Fetch-Site: same-origin (browser same-origin navigation/fetch), or
    //   • Sec-Fetch-Dest: document with Sec-Fetch-Site absent === none (top-level navigation
    //     that the browser itself initiated — Sec-Fetch-Site is "none" when omitted and
    //     Sec-Fetch-Dest is "document"), or
    //   • Sec-Fetch-Dest: document with ANY Sec-Fetch-Site, including cross-site: a
    //     top-level document navigation. This is what a redirect back from the identity
    //     provider looks like on the cloud host — the whole chain (auth.workos.com →
    //     /auth/callback → /) is scored at its most restrictive hop, so the landing
    //     navigation arrives as cross-site with no Origin. Refusing it rendered a raw
    //     `forbidden` JSON page immediately after sign-in that a plain reload (site: none)
    //     cleared. Safe to allow: a cross-site navigation replaces the initiator's page and
    //     same-origin policy keeps them from reading the response, so they learn nothing.
    //     Cross-site SUBRESOURCE reads (dest empty/script/…) — the rebinding/exfiltration
    //     case this guard exists for — stay blocked, as does cross-site dest: iframe
    //     (clickjacking), which is still only permitted for none/same-origin.
    // Electron's in-process renderer does send Sec-Fetch-* so this is safe to enforce.
    if (origin === undefined) {
      const sfSite = req.headers["sec-fetch-site"] as string | undefined;
      const sfDest = req.headers["sec-fetch-dest"] as string | undefined;
      // Allow same-origin fetches (JS initiated within the loaded app).
      const isSameOriginFetch = sfSite === "same-origin";
      // Allow top-level navigations: Sec-Fetch-Site is "none" (first navigation)
      // or "same-origin" and Sec-Fetch-Dest is "document" or "iframe".
      const isNavigation =
        (sfSite === "none" || sfSite === "same-origin") &&
        (sfDest === "document" || sfDest === "iframe");
      // Any top-level document navigation, whatever the site relationship.
      const isTopLevelDocument = sfDest === "document";
      if (!isSameOriginFetch && !isNavigation && !isTopLevelDocument) {
        const env = hostErrorEnvelope("forbidden");
        increment("daemon.static.fetch_metadata_refused");
        const plainLocalRoot = pathname === "/" && sfSite === undefined && sfDest === undefined;
        sendFetchMetadataRefusal(
          req,
          res,
          env.status,
          plainLocalRoot
            ? { ...env.body, message: PLAIN_ROOT_REFUSAL_MESSAGE }
            : env.body,
          plainLocalRoot ? PLAIN_ROOT_REFUSAL_HTML : FETCH_METADATA_REFUSAL_HTML
        );
        return;
      }
    }

    // Reject raw traversal segments before URL normalization collapses them.
    // URL.pathname resolves `/../..` to `/`, losing the traversal intent, so
    // we check the raw path component here before any normalization.
    const rawPath = url ? (url.split("?")[0] ?? "") : "";
    if (/(?:^|\/)\.\.(?:\/|$)/.test(rawPath)) {
      increment("daemon.static.traversal_refused");
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad request");
      return;
    }

    // Same-origin discovery for a cloud-served SPA (see DaemonHostOptions).
    if (opts.discoveryEndpoint !== undefined && pathname === "/__draftmesh/discovery") {
      // The discovery payload contains the owner token. Any presented bearer
      // must already be that owner token: live, expired, evicted, malformed,
      // and unknown agent credentials must never trade up. Tokenless browser
      // bootstrap remains unchanged.
      const authorization = req.headers.authorization;
      const presented = bearerToken(req);
      if (
        authorization !== undefined &&
        (presented === undefined || !tokensMatch(presented, token))
      ) {
        sendAgentForbidden(res);
        return;
      }
      increment("daemon.discovery.same_origin_served");
      sendJson(res, 200, {
        port: opts.discoveryEndpoint.port,
        token,
        apiVersion,
        sameOrigin: true,
      });
      return;
    }

    serveStatic(res, opts.bundleDir, pathname, req.headers["if-none-match"]).catch(() => {
      increment("daemon.static.read_error");
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Internal server error");
      }
    });
  };
}

export function attachUpgradeGate(
  server: http.Server,
  opts: {
    token: string;
    allowedOrigins?: string[];
    allowedHosts?: string[];
    /** Invoked with the raw socket once the WS handshake has completed. */
    onWsConnection?: (
      socket: import("node:stream").Duplex,
      req: http.IncomingMessage,
    ) => void;
    /** Exact upgrade paths accepted by this host. Local defaults to /v1/events. */
    acceptedWsPaths?: readonly string[];
    /**
     * Cloud composition seam — mirrors wrapListener but for the upgrade path.
     * Runs BEFORE the token/Origin/Host checks below (which remain in force
     * as defense-in-depth once wrapUpgrade approves). The wrapper decides
     * per-request whether to call `next()` (proceed to the existing gate) or
     * reject the upgrade itself (write an HTTP response on the socket and
     * destroy it) — see composeCloudHost's session-cookie gate for /v1/events.
     */
    wrapUpgrade?: (
      req: http.IncomingMessage,
      socket: import("node:stream").Duplex,
      next: () => void
    ) => void;
  }
): void {
  const {
    token,
    allowedOrigins = [],
    allowedHosts = [],
    onWsConnection,
    acceptedWsPaths = ["/v1/events"],
    wrapUpgrade,
  } = opts;

  const runGate = (req: http.IncomingMessage, socket: import("node:stream").Duplex): void => {
    const { url } = req;

    let pathname = "/";
    if (url) {
      try {
        const parsed = new URL(url, "http://127.0.0.1");
        pathname = parsed.pathname;
      } catch {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
    }

    if (!acceptedWsPaths.includes(pathname)) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    const hostHeader = req.headers["host"];
    if (!isLoopbackHost(hostHeader) && !isAllowedHost(hostHeader, allowedHosts)) {
      increment("ws.upgrade.refused");
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const origin = req.headers["origin"] as string | undefined;
    // WS upgrade gate: same policy as the top-level HTTP gate — reject foreign Origins,
    // but allow header-less clients (token is the auth mechanism for /v1/events).
    if (!isAllowedOrigin(origin, allowedOrigins)) {
      increment("ws.upgrade.refused");
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const authHeader = req.headers["authorization"];
    let headerToken: string | undefined;
    if (typeof authHeader === "string") {
      const match = authHeader.match(/^Bearer (.+)$/);
      if (match) {
        headerToken = match[1];
      }
    }

    // Browsers cannot set the Authorization header on a WebSocket upgrade
    // request, so the web client offers the token as a WS subprotocol instead:
    //   Sec-WebSocket-Protocol: bearer, <token>
    // Node folds repeated Sec-WebSocket-Protocol header instances into a single
    // comma-joined string, so splitting on "," handles both forms per RFC 6455.
    const protocolHeader = req.headers["sec-websocket-protocol"];
    let subprotocolToken: string | undefined;
    if (typeof protocolHeader === "string") {
      const entries = protocolHeader
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      if (entries.includes("bearer")) {
        subprotocolToken = entries.find((entry) => entry !== "bearer");
      }
    }

    const headerAuthOk = headerToken !== undefined && tokensMatch(headerToken, token);
    const subprotocolAuthOk =
      subprotocolToken !== undefined && tokensMatch(subprotocolToken, token);

    if (!headerAuthOk && !subprotocolAuthOk) {
      increment("ws.upgrade.refused");
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    // Track whether the subprotocol carried the winning credential so the 101
    // response can echo it back — RFC 6455 §4.2.2 requires the server to select
    // a subprotocol from the client's offer, and browsers abort the connection
    // if they offered subprotocols and the response selects none.
    const authedViaSubprotocol = !headerAuthOk && subprotocolAuthOk;

    const secWebSocketKey = req.headers["sec-websocket-key"];
    if (typeof secWebSocketKey !== "string" || secWebSocketKey === "") {
      increment("ws.upgrade.refused");
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    const acceptKey = crypto
      .createHash("sha1")
      .update(secWebSocketKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");

    const responseHeaders = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey}`,
    ];
    if (authedViaSubprotocol) {
      // Echo only the "bearer" protocol name — never the token — per RFC 6455 §4.2.2.
      responseHeaders.push("Sec-WebSocket-Protocol: bearer");
    }
    socket.write(responseHeaders.join("\r\n") + "\r\n\r\n");

    try {
      onWsConnection?.(socket, req);
    } catch {
      increment("daemon.events.hook_error");
      socket.destroy();
    }
  };

  server.on("upgrade", (req, socket, _head) => {
    // wrapUpgrade (cloud composition) awaits an async session load before
    // deciding whether to proceed; if the client resets the connection during
    // that window, the eventual socket.write()/destroy() surfaces an
    // ECONNRESET/EPIPE 'error' event. Without a listener that's an uncaught
    // exception that kills the process — attach one here, before any async
    // work starts, so it covers both the wrapUpgrade and runGate paths.
    socket.on("error", () => {
      increment("ws.upgrade.socket_error");
      socket.destroy();
    });

    if (wrapUpgrade) {
      wrapUpgrade(req, socket, () => runGate(req, socket));
    } else {
      runGate(req, socket);
    }
  });
}

/**
 * What `drain()` reports: whether every in-flight HTTP request finished before
 * the deadline, and if not, how many were still running when it gave up.
 */
export interface HostDrainOutcome {
  drained: boolean;
  inFlight: number;
}

export async function startDaemonHost(opts: {
  inner: http.RequestListener;
  apiVersion?: string;
  allowedOrigins?: string[];
  /** Public hostnames accepted in addition to loopback (cloud host). */
  allowedHosts?: string[];
  /** Bind address (default 127.0.0.1 — local daemon). Cloud hosts bind 0.0.0.0. */
  bind?: string;
  /** Fixed listen port (default 0 = OS-assigned, local daemon). */
  port?: number;
  /** Operator-injected token; when absent one is minted per boot (local daemon). */
  token?: string;
  bundleDir?: string;
  info?: { version: string; engine: object; deviceId: string };
  /** Issue #1080: see DaemonHostOptions.buildCommitToken. */
  buildCommitToken?: string;
  /** Receives each /v1/events socket after its WS handshake (the event hub). */
  onWsConnection?: (
    socket: import("node:stream").Duplex,
    req: http.IncomingMessage,
  ) => void;
  /** Exact WebSocket paths; omission keeps the local /v1/events-only door. */
  acceptedWsPaths?: readonly string[];
  /**
   * Cloud composition seam — wraps the host listener before the server is
   * created.
   */
  wrapListener?: (inner: http.RequestListener) => http.RequestListener;
  /**
   * Issue #1049: `server.requestTimeout` — how long a client may take to send
   * a whole request (headers and body). Absent keeps Node's 300 s default.
   * Upgrades and event streams are complete once their headers arrive, so
   * this bounds slow uploads only.
   */
  requestTimeoutMs?: number;
  /**
   * Cloud composition seam for the /v1/events upgrade path — see
   * attachUpgradeGate's `wrapUpgrade` for the contract. Absent = current
   * (local/M1) behavior: only the token/Origin/Host checks apply.
   */
  wrapUpgrade?: (
    req: http.IncomingMessage,
    socket: import("node:stream").Duplex,
    next: () => void
  ) => void;
  /** Boot instrumentation hooks; called only after the named milestone succeeds. */
  onListening?: (port: number) => void;
}): Promise<{
  server: http.Server;
  port: number;
  token: string;
  close: () => Promise<void>;
  drain: (deadlineMs: number) => Promise<HostDrainOutcome>;
}> {
  const token = opts.token ?? mintToken();
  const apiVersion = opts.apiVersion ?? DAEMON_API_VERSION;
  const bind = opts.bind ?? "127.0.0.1";
  const requestedPort = opts.port ?? 0;

  // A mutable holder rather than a plain `{ port: requestedPort }`: when the
  // local daemon asks for an OS-assigned port (requestedPort 0), the listener
  // below is constructed and starts serving requests before `server.listen()`
  // resolves the real port, but no request can arrive before that resolves —
  // so mutating `.port` once it's known keeps the discovery endpoint honest
  // without restructuring listener construction. Cloud hosts pass a fixed,
  // already-correct port and this mutation is a same-value no-op.
  const discoveryPortHolder = { port: requestedPort };

  const baseListener = createDaemonHostListener({
    inner: opts.inner,
    token,
    apiVersion,
    allowedOrigins: opts.allowedOrigins,
    allowedHosts: opts.allowedHosts,
    discoveryEndpoint: discoveryPortHolder,
    bundleDir: opts.bundleDir,
    info: opts.info,
    buildCommitToken: opts.buildCommitToken,
  });
  const listener = opts.wrapListener ? opts.wrapListener(baseListener) : baseListener;

  const server = http.createServer(listener);
  if (opts.requestTimeoutMs !== undefined) server.requestTimeout = opts.requestTimeoutMs;
  // Issue #1506: the workspace import's upload is bounded by its own progress
  // watchdog, not by the whole-request timeout above; every other request,
  // and every other client error, keeps Node's handling exactly.
  installRequestTimeoutExemption(server);

  // Track all sockets (including upgraded WebSocket connections) so close() can
  // force-destroy them. http.Server.closeAllConnections() only covers HTTP-tracked
  // connections; upgraded sockets are handed off and must be tracked manually.
  const trackedSockets = new Set<import("node:net").Socket>();
  server.on("connection", (socket) => {
    trackedSockets.add(socket);
    socket.once("close", () => { trackedSockets.delete(socket); });
  });

  // Issue #484: in-flight NON-upgrade requests, so drain() can let a save that
  // is already running finish instead of close() cutting it off mid-write.
  // Upgrades never emit 'request', so a /v1/events socket is never counted —
  // it is open for the life of the tab and would pin every drain to its
  // deadline. The response's 'close' fires on completion AND on abort, so a
  // client that hangs up mid-request cannot leak a count either.
  const inFlight = new Set<http.ServerResponse>();
  // The subset that are standing event streams: a GET that asks for
  // text/event-stream is the MCP streamable-HTTP notification stream, which a
  // connected client holds open for as long as it stays connected (a stateless
  // door never even writes to it). It is no work in flight, so drain() cuts it
  // rather than letting every connected connector hold every deploy to the
  // deadline; the client reconnects to the next process. A POST that answers
  // as an event stream is a tool call still running, and is waited on.
  const eventStreams = new Set<http.ServerResponse>();
  let draining = false;
  const drainWaiters = new Set<() => void>();
  // Prepended so it runs before the host listener: a request arriving on a
  // keep-alive socket during a drain gets `Connection: close` before any
  // handler can write its head, and Node then ends that socket after the
  // response instead of feeding it another request.
  server.prependListener("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
    inFlight.add(res);
    const isEventStream =
      req.method === "GET" && (req.headers.accept ?? "").includes("text/event-stream");
    if (isEventStream) eventStreams.add(res);
    if (draining) {
      if (!res.headersSent) res.setHeader("Connection", "close");
      // One reopened mid-drain on a surviving connection is cut the same way,
      // after the handler has had its turn to attach.
      if (isEventStream) setImmediate(() => res.destroy());
    }
    res.once("close", () => {
      inFlight.delete(res);
      eventStreams.delete(res);
      if (!draining) return;
      // The connection is not necessarily on Node's idle list at the exact
      // moment the response closes, so sweep again on the next turn too.
      server.closeIdleConnections();
      setImmediate(() => server.closeIdleConnections());
      for (const waiter of drainWaiters) waiter();
    });
  });

  // One server.close() for the host's whole life, shared by drain() and
  // close(): a second call would fail with ERR_SERVER_NOT_RUNNING and turn a
  // clean drain-then-close into a rejected shutdown.
  let serverClosed: Promise<void> | null = null;
  const closeServer = (): Promise<void> => {
    serverClosed ??= new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    return serverClosed;
  };

  attachUpgradeGate(server, {
    token,
    allowedOrigins: opts.allowedOrigins,
    allowedHosts: opts.allowedHosts,
    onWsConnection: opts.onWsConnection,
    acceptedWsPaths: opts.acceptedWsPaths,
    wrapUpgrade: opts.wrapUpgrade,
  });

  // The 'error' listener is removed on success: left attached it would turn a
  // later runtime server error into a settled-promise no-op AND accumulate one
  // dead listener per listen attempt.
  const listenOn = (listenPort: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const onError = (err: unknown): void => reject(err);
      server.once("error", onError);
      server.listen(listenPort, bind, () => {
        server.removeListener("error", onError);
        resolve();
      });
    });

  await listenOn(requestedPort);

  // listenOn detaches its rejector on success, so without this the server has
  // NO 'error' listener while it runs — and a post-listen server error (Node
  // emits one on an accept() failure, e.g. EMFILE/ENOBUFS) would then be an
  // uncaughtException that kills the daemon and, with it, every client's only
  // discovery target. A dropped connection is recoverable; process death is not.
  server.on("error", (err: NodeJS.ErrnoException) => {
    increment("daemon.server.error", { code: err.code ?? "unknown" });
    console.warn(`[draftmesh] daemon server error (${err.code ?? "unknown"}): ${err.message}`);
  });

  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("startDaemonHost: unexpected server address");
  }
  const port = addr.port;
  discoveryPortHolder.port = port;
  opts.onListening?.(port);

  const close = (): Promise<void> => {
    for (const socket of trackedSockets) {
      socket.destroy();
    }
    return closeServer();
  };

  /**
   * Issue #484, opt-in (only the cloud entrypoint calls it): stop accepting
   * connections and wait up to `deadlineMs` for in-flight requests to finish.
   * Never waits on the server-close promise itself — an open /v1/events socket
   * keeps that pending until close() destroys it — and never touches upgraded
   * sockets. Standing event-stream GETs are cut, not waited on. close()
   * afterwards still tears down whatever is left.
   */
  const drain = (deadlineMs: number): Promise<HostDrainOutcome> => {
    draining = true;
    // Handled here so a server.close() error can never be an unhandled
    // rejection; close() still returns (and so still surfaces) the same promise.
    closeServer().catch(() => {});
    // An in-flight response whose head is not yet written ends its socket
    // afterwards rather than keeping it alive for another request.
    for (const res of inFlight) {
      if (!res.headersSent) res.setHeader("Connection", "close");
    }
    // Standing event streams are not in-flight work (see eventStreams above).
    // destroy() takes the socket down with the response, so the client cannot
    // reopen the stream on the same connection; each 'close' then settles its
    // count like any finished request.
    for (const res of eventStreams) res.destroy();
    server.closeIdleConnections();
    if (inFlight.size === 0) return Promise.resolve({ drained: true, inFlight: 0 });
    return new Promise<HostDrainOutcome>((resolve) => {
      const settle = (outcome: HostDrainOutcome): void => {
        clearTimeout(timer);
        drainWaiters.delete(onRequestDone);
        resolve(outcome);
      };
      const onRequestDone = (): void => {
        if (inFlight.size === 0) settle({ drained: true, inFlight: 0 });
      };
      const timer = setTimeout(
        () => settle({ drained: false, inFlight: inFlight.size }),
        deadlineMs
      );
      drainWaiters.add(onRequestDone);
    });
  };

  return { server, port, token, close, drain };
}
