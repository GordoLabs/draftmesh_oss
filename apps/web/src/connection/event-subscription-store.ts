// Daemon-wide WebSocket event subscription store.
//
// Manages a SINGLE persistent WebSocket to /v1/events. This is a LIVENESS
// OPTIMIZATION only — it MUST NEVER gate or block any screen. Consumers that
// need the current state must read it via HTTP; the socket is a hint that
// state may have changed.
//
// ─────────────────────────────────────────────────────────────────────────────
// Subprotocol token bridge (AT-35):
//
// The browser WebSocket API does not allow setting an `Authorization` header
// on the upgrade request. To bridge this, the token is passed as a WebSocket
// subprotocol argument instead:
//
//   new WebSocket(url, ['bearer', token])
//
// The daemon's /v1/events upgrade gate (apps/daemon/src/host/host.ts,
// attachUpgradeGate) accepts this directly: it parses the
// `Sec-WebSocket-Protocol` request header, and treats an offer of
// `bearer, <token>` as a valid credential (checked with the same
// constant-time compare used for the Authorization-header path). On success
// via this path the 101 response echoes `Sec-WebSocket-Protocol: bearer` back
// per RFC 6455 §4.2.2, which is required for the browser to accept the
// upgrade. The Vite dev proxy and the Electron desktop shell may still
// translate the subprotocol into an Authorization header upstream of the
// daemon — both paths are accepted, so that translation is an optimization,
// not a requirement. See test/daemon/events-ws.integration.test.ts for
// coverage of the daemon-side subprotocol auth path.
//
// Security invariants — token hygiene:
//   • The token is NEVER appended to the URL (e.g. ?token=...).
//   • The token is NEVER logged, never emitted in telemetry tags.
//   • The token lives inside this closure only for the duration of a connect
//     attempt and is not stored on any exported state object.
// ─────────────────────────────────────────────────────────────────────────────
//
// Workspace routing: a single socket is reused across workspace changes.
// setActiveWorkspace(ws) re-scopes the router; events for a non-active
// workspace are ignored without being painted on any screen. Frames that
// arrive before a workspace is set are ignored.
//
// Reconnection: capped jittered exponential backoff. On each reconnect the
// store re-reads discovery to pick up any token rotation (DESK-003). A stale
// token simply yields another bounded backoff cycle — never a crash.
//
// Teardown: stop() closes the socket, clears all timers, and removes
// listeners. No leaked/double sockets; no post-teardown setState calls.

import { parseDiscovery, type DiscoveryProvider } from "./discovery";
import {
  noopTelemetry,
  type TagsFor,
  type Telemetry,
  type WebTelemetryEvent,
} from "./telemetry";
import type { DaemonEvent, WorkspaceScopedDaemonEvent } from "@draftmesh/contracts";

// ---------------------------------------------------------------------------
// Public state type — liveness indicator only
// ---------------------------------------------------------------------------

export type EventSubscriptionStatus =
  | "connecting"
  | "open"
  | "reconnecting"
  | "idle";

export interface EventSubscriptionState {
  status: EventSubscriptionStatus;
}

// ---------------------------------------------------------------------------
// Handler types
// ---------------------------------------------------------------------------

/** Called on each valid, active-workspace-scoped DaemonEvent. */
export type DaemonEventHandler = (event: WorkspaceScopedDaemonEvent) => void;

/** Called after a reconnect so the caller can reconcile HTTP state. */
export type ReconnectHandler = () => void;

// ---------------------------------------------------------------------------
// Store interface
// ---------------------------------------------------------------------------

export interface EventSubscriptionStore {
  getState(): EventSubscriptionState;
  subscribe(listener: () => void): () => void;

  /**
   * Re-scope the router to the given workspace. Events for a non-active
   * workspace are ignored. Pass null to clear the active workspace (all
   * events are ignored until a workspace is set again). This does NOT
   * re-open the socket; the single socket is reused.
   */
  setActiveWorkspace(ws: string | null): void;

  /**
   * Register the handler invoked for each valid, active-workspace-scoped
   * DaemonEvent. Only one handler is active at a time; calling onEvent again
   * replaces the prior one. The store is deliberately decoupled from the
   * individual stores — the ProtectedShell wiring (T9) supplies the handler.
   */
  onEvent(handler: DaemonEventHandler): void;

  /**
   * Register a handler called after each reconnect. The caller is responsible
   * for re-reading active workspace state + conflict list, since the socket is
   * a liveness optimization and not the source of truth. Only one handler is
   * active at a time.
   */
  onReconnect(handler: ReconnectHandler): void;

  /**
   * Open the WebSocket connection. Reads discovery (port + token), opens a
   * WebSocket to /v1/events, and begins the reconnect loop. Never rejects.
   */
  start(): void;

  /**
   * Close the socket, clear all timers, and remove all listeners.
   * Safe to call multiple times. No post-teardown state mutations.
   */
  stop(): void;
}

// ---------------------------------------------------------------------------
// Dependency injection
// ---------------------------------------------------------------------------

export interface BackoffConfig {
  /** Initial backoff delay in ms (default 500). */
  baseMs?: number;
  /** Maximum backoff delay in ms (default 30_000). */
  capMs?: number;
  /** Jitter factor 0–1; actual delay is randomized within ±jitter * delay (default 0.3). */
  jitter?: number;
}

export interface EventSubscriptionStoreDeps {
  discovery: DiscoveryProvider;
  telemetry?: Telemetry;
  /**
   * Injectable WebSocket constructor. Defaults to globalThis.WebSocket.
   * Pass a mock class in jsdom/node tests so no real socket is opened.
   */
  WebSocketCtor?: typeof WebSocket;
  /**
   * Override the base WebSocket URL. Defaults to ws://127.0.0.1:{port}.
   * Used in tests to point at a local server without modifying discovery.
   */
  baseWsUrl?: (port: number) => string;
  backoff?: BackoffConfig;
}

// ---------------------------------------------------------------------------
// Validated DaemonEvent types (trust-boundary parsing)
// ---------------------------------------------------------------------------

const KNOWN_EVENT_TYPES = new Set<string>([
  "workspace.file.changed",
  "workspace.paths.changed",
  "sync.state.changed",
  "conflict.appeared",
]);

/**
 * Validate-then-use parse of a raw wire frame. Returns null when:
 *   - JSON.parse fails (malformed)
 *   - `type` field is missing or not a string
 *   - `ws` field is missing or not a string (all events are workspace-scoped)
 *   - the type is not in the known DaemonEvent union (tolerate+ignore unknown)
 *
 * NEVER throws. Unknown type fields are treated as "not a known event" and
 * return null so the caller can emit frame-ignored without routing anything.
 */
function parseFrame(
  text: string
): { known: true; event: WorkspaceScopedDaemonEvent } | { known: false } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null; // malformed JSON
  }

  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;

  const type = rec["type"];
  if (typeof type !== "string") return null;

  const ws = rec["ws"];
  if (typeof ws !== "string") return null;

  if (!KNOWN_EVENT_TYPES.has(type)) {
    // Unknown / not-yet-contracted type — tolerate and ignore, but signal "not known"
    // so the caller can emit frame-ignored for observability.
    return { known: false };
  }

  // Validate the specific event shape at the trust boundary.
  if (type === "workspace.file.changed") {
    const path = rec["path"];
    if (typeof path !== "string") return null;
    const versionId = rec["versionId"];
    return {
      known: true,
      event: {
        type: "workspace.file.changed",
        ws,
        path,
        ...(typeof versionId === "string" && versionId.trim() !== "" ? { versionId } : {}),
      },
    };
  }

  if (type === "workspace.paths.changed") {
    // Issue #450: workspace id only — the tree's cue to re-list.
    return { known: true, event: { type: "workspace.paths.changed", ws } };
  }

  if (type === "sync.state.changed") {
    const state = rec["state"];
    const syncEnabled = rec["syncEnabled"];
    if (
      (state !== "local_only" && state !== "signing_in" && state !== "synced") ||
      typeof syncEnabled !== "boolean"
    ) {
      return null;
    }
    return {
      known: true,
      event: {
        type: "sync.state.changed",
        ws,
        state: state as "local_only" | "signing_in" | "synced",
        syncEnabled,
      },
    };
  }

  if (type === "conflict.appeared") {
    return { known: true, event: { type: "conflict.appeared", ws } };
  }

  // Exhaustiveness guard — should be unreachable given KNOWN_EVENT_TYPES.
  return null;
}

// ---------------------------------------------------------------------------
// Backoff
// ---------------------------------------------------------------------------

function computeBackoff(attempt: number, config: Required<BackoffConfig>): number {
  const exponential = Math.min(config.baseMs * Math.pow(2, attempt), config.capMs);
  const jitterRange = exponential * config.jitter;
  return exponential - jitterRange + Math.random() * jitterRange * 2;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createEventSubscriptionStore(
  deps: EventSubscriptionStoreDeps
): EventSubscriptionStore {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const backoffConfig: Required<BackoffConfig> = {
    baseMs: deps.backoff?.baseMs ?? 500,
    capMs: deps.backoff?.capMs ?? 30_000,
    jitter: deps.backoff?.jitter ?? 0.3,
  };
  const baseWsUrl = deps.baseWsUrl ?? ((port: number) => `ws://127.0.0.1:${port}`);
  // Same-origin discovery (cloud host): connect back to the page's own origin,
  // upgrading to wss on https pages, and ignore the internal port.
  const wsBaseFor = (d: { port: number; sameOrigin?: boolean }): string => {
    if (d.sameOrigin === true && typeof window !== "undefined") {
      const scheme = window.location.protocol === "https:" ? "wss" : "ws";
      return `${scheme}://${window.location.host}`;
    }
    return baseWsUrl(d.port);
  };

  // Use globalThis.WebSocket lazily so module load in environments without
  // WebSocket (Node.js without undici) does not immediately throw.
  function getWebSocketCtor(): typeof WebSocket {
    return deps.WebSocketCtor ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket!;
  }

  // ── Closure state ─────────────────────────────────────────────────────────

  let storeState: EventSubscriptionState = { status: "idle" };
  const listeners = new Set<() => void>();

  let activeWs: string | null = null;
  let eventHandler: DaemonEventHandler | null = null;
  let reconnectHandler: ReconnectHandler | null = null;

  // Lifecycle flags — set by stop() to prevent post-teardown mutations.
  let stopped = false;
  // Each start() call bumps the session generation. A socket whose callbacks
  // fire after a new session has started simply discards its event.
  let sessionGeneration = 0;

  // Single active socket + pending reconnect timer.
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;

  // Debounce/coalesce: track the last-scheduled reconnect timestamp so rapid
  // close+reopen bursts collapse to a single attempt.
  let pendingReconnectScheduled = false;

  // ── Internal helpers ───────────────────────────────────────────────────────

  function setState(next: EventSubscriptionState): void {
    if (stopped) return;
    storeState = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Subscriber errors are swallowed to preserve state-machine integrity.
        // A throwing subscriber must never corrupt state transitions.
      }
    }
  }

  function safeEmit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
    try {
      telemetry.emit(event, tags as TagsFor<E>);
    } catch {
      // intentionally swallowed — telemetry errors must never affect the store
    }
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    pendingReconnectScheduled = false;
  }

  function detachSocket(ws: WebSocket): void {
    // Remove all event listeners from the socket so stale callbacks cannot
    // fire after we have moved on to a new connection attempt.
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      // Ignore errors from closing an already-closed socket.
    }
  }

  function scheduleReconnect(gen: number): void {
    if (stopped) return;
    if (pendingReconnectScheduled) return; // coalesce rapid bursts
    pendingReconnectScheduled = true;

    const delay = computeBackoff(reconnectAttempt, backoffConfig);
    reconnectAttempt += 1;

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      pendingReconnectScheduled = false;
      if (stopped) return;
      if (gen !== sessionGeneration) return; // a newer start() has taken over
      // Re-read discovery on each reconnect to pick up token rotation (DESK-003).
      void openSocket(gen, true);
    }, delay);
  }

  async function openSocket(gen: number, isReconnect: boolean): Promise<void> {
    if (stopped) return;
    if (gen !== sessionGeneration) return;

    // Re-read discovery to get the current token (handles DESK-003 token rotation).
    let rawDiscovery: unknown = null;
    try {
      rawDiscovery = await deps.discovery.load();
    } catch {
      rawDiscovery = null;
    }

    if (stopped || gen !== sessionGeneration) return;

    const discovery = parseDiscovery(rawDiscovery);
    if (discovery === null) {
      // No discovery available — schedule a reconnect and stay in reconnecting.
      if (!isReconnect) {
        setState({ status: "connecting" });
      }
      scheduleReconnect(gen);
      return;
    }

    const url = `${wsBaseFor(discovery)}/v1/events`;
    // The token is passed via subprotocol — NEVER in the URL or logs.
    // See top comment for the auth gap / bridge explanation.
    const token = discovery.token;

    setState({ status: isReconnect ? "reconnecting" : "connecting" });

    let ws: WebSocket;
    try {
      const WS = getWebSocketCtor();
      ws = new WS(url, ["bearer", token]);
    } catch {
      // Constructor threw (e.g. invalid URL). Schedule reconnect.
      scheduleReconnect(gen);
      return;
    }

    // Detach any previous socket before attaching the new one.
    if (socket !== null) {
      detachSocket(socket);
      socket = null;
    }
    socket = ws;

    ws.onopen = () => {
      if (stopped || gen !== sessionGeneration) return;
      reconnectAttempt = 0; // reset backoff on successful open
      setState({ status: "open" });
      safeEmit("web.events.socket", { event: "open" });
      if (isReconnect) {
        // Notify the wiring to reconcile HTTP state after reconnect.
        safeEmit("web.events.socket", { event: "reconnect-reconcile" });
        try {
          reconnectHandler?.();
        } catch {
          // Handler errors must never crash the store.
        }
      }
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (stopped || gen !== sessionGeneration) return;
      if (typeof ev.data !== "string") return;

      const parsed = parseFrame(ev.data);
      if (parsed === null) {
        // Malformed / missing required fields — ignore and emit observability event.
        safeEmit("web.events.socket", { event: "frame-ignored" });
        return;
      }

      if (!parsed.known) {
        // Unknown event type — tolerate and ignore (future-proofing).
        safeEmit("web.events.socket", { event: "frame-ignored" });
        return;
      }

      const { event } = parsed;

      // Workspace routing: ignore events for non-active workspaces.
      // connect-before-workspace: if activeWs is null, ignore the event.
      if (activeWs === null || event.ws !== activeWs) {
        return;
      }

      try {
        eventHandler?.(event);
      } catch {
        // Handler errors must never crash the store or interrupt the connection.
      }
    };

    ws.onerror = () => {
      // onerror is always followed by onclose in the browser; we do nothing
      // here and let onclose drive the reconnect.
    };

    ws.onclose = () => {
      if (stopped) return;
      if (gen !== sessionGeneration) return;
      if (socket === ws) {
        socket = null;
      }
      safeEmit("web.events.socket", { event: "closed" });
      safeEmit("web.events.socket", { event: "reconnect" });
      setState({ status: "reconnecting" });
      scheduleReconnect(gen);
    };
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  function getState(): EventSubscriptionState {
    return storeState;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function setActiveWorkspace(ws: string | null): void {
    activeWs = ws;
  }

  function onEvent(handler: DaemonEventHandler): void {
    eventHandler = handler;
  }

  function onReconnect(handler: ReconnectHandler): void {
    reconnectHandler = handler;
  }

  function start(): void {
    // A stopped store is restartable: React 18 StrictMode runs the
    // subscribing effect as mount → cleanup → mount (start → stop → start),
    // and a stop() that latched the store dead left every dev session with
    // no live events at all — workspace.file.changed simply never reached
    // the page. The generation bump below already orphans anything a prior
    // session left in flight, so un-latching here is safe.
    stopped = false;
    // Bump generation — any in-flight socket from a prior start() is orphaned.
    sessionGeneration += 1;
    const gen = sessionGeneration;

    // Clear any pending reconnect timer from a prior session.
    clearReconnectTimer();
    reconnectAttempt = 0;

    // Detach and close the prior socket if any.
    if (socket !== null) {
      detachSocket(socket);
      socket = null;
    }

    void openSocket(gen, false);
  }

  function stop(): void {
    stopped = true;
    sessionGeneration += 1; // invalidate all outstanding callbacks
    clearReconnectTimer();
    if (socket !== null) {
      detachSocket(socket);
      socket = null;
    }
    // Clear handlers to release any captured closures.
    eventHandler = null;
    reconnectHandler = null;
    // Set state directly (bypassing the stopped guard) so getState() returns
    // "idle" after stop() — listeners are NOT notified (store is torn down).
    storeState = { status: "idle" };
  }

  return {
    getState,
    subscribe,
    setActiveWorkspace,
    onEvent,
    onReconnect,
    start,
    stop,
  };
}
