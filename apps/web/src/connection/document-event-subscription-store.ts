/**
 * Live signal for the one open document.
 *
 * The store rides the server's workspace-wide `/v1/events` broadcast and filters it to one
 * `(workspaceId, path)`: a `workspace.file.changed` frame for that pair runs a `"changed"`
 * reconcile over ordinary HTTP. Every other frame is ignored. The upgrade answers 101 only after
 * the bearer check, so `onopen` means the server adopted the socket; it runs the `"ready"`
 * catch-up reconcile and the store goes `live` once that completes.
 *
 * Because the socket is workspace-wide, moving to another document does not reconnect; it only
 * retargets the filter and reconciles the new document.
 *
 * Notes:
 * - This is a second `/v1/events` socket beside `event-subscription-store`'s. That is accepted for
 *   now; a follow-up could share one.
 * - The server broadcasts every commit to every connected member, so frames for documents this
 *   client is not looking at arrive and are dropped here.
 * - The token travels only in the subprotocol (`["bearer", token]`), never in the URL or a log.
 */
import { parseDiscovery, type DiscoveryProvider } from "./discovery";

export type DocumentLiveStatus = "idle" | "connecting" | "live" | "unavailable" | "access_lost";

export interface DocumentLiveState {
  status: DocumentLiveStatus;
}

export interface DocumentLiveTarget {
  workspaceId: string;
  path: string;
}

export type DocumentReconcileReason = "ready" | "changed" | "manual";
/**
 * "deferred": the caller could not apply the change now (unsaved edits, a
 * save in flight) and has scheduled the refresh itself; the channel stays
 * live. A reconcile that cannot schedule it throws instead (unavailable).
 */
export type DocumentReconcileResult = "applied" | "deferred" | "access_lost";
export type DocumentReconcile = (
  target: DocumentLiveTarget,
  reason: DocumentReconcileReason,
) => Promise<DocumentReconcileResult>;

export interface DocumentEventSubscriptionStore {
  getState(): DocumentLiveState;
  subscribe(listener: () => void): () => void;
  /**
   * Retarget the client-side filter. `null` with `keepSocket` clears the
   * target but keeps an existing workspace-wide socket open, so a document
   * switch (old target → loading → new target) retargets instead of
   * reconnecting. Plain `null` tears the socket down.
   */
  setDocument(target: DocumentLiveTarget | null, opts?: { keepSocket?: boolean }): void;
  onReconcile(reconcile: DocumentReconcile): void;
  refresh(): void;
  stop(): void;
}

export interface DocumentEventSubscriptionStoreOptions {
  discovery: DiscoveryProvider;
  WebSocketCtor?: typeof WebSocket;
  baseWsUrl?: (port: number) => string;
  backoffMs?: number;
  maxBackoffMs?: number;
  /**
   * Consecutive failed connection attempts before the state becomes
   * `unavailable`. Below it the state stays `connecting`, so a socket the
   * server keeps closing does not alternate the two banners (#1728).
   */
  unavailableAfterFailures?: number;
}

function sameTarget(a: DocumentLiveTarget | null, b: DocumentLiveTarget | null): boolean {
  return a?.workspaceId === b?.workspaceId && a?.path === b?.path;
}

/**
 * True only for a well-formed `workspace.file.changed` frame naming exactly `target`. Every other
 * frame (other paths or workspaces, `workspace.paths.changed`, unknown types, malformed JSON) is
 * ignored at this narrow trust boundary.
 */
function isTargetChange(raw: unknown, target: DocumentLiveTarget): boolean {
  if (typeof raw !== "string") return false;
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return false;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const frame = value as Record<string, unknown>;
  return frame["type"] === "workspace.file.changed"
    && typeof frame["ws"] === "string"
    && typeof frame["path"] === "string"
    && frame["ws"] === target.workspaceId
    && frame["path"] === target.path;
}

export function createDocumentEventSubscriptionStore(
  opts: DocumentEventSubscriptionStoreOptions,
): DocumentEventSubscriptionStore {
  const baseWsUrl = opts.baseWsUrl ?? ((port: number) => `ws://127.0.0.1:${port}`);
  const baseBackoffMs = opts.backoffMs ?? 500;
  const maxBackoffMs = opts.maxBackoffMs ?? 30_000;
  const unavailableAfterFailures = Math.max(1, opts.unavailableAfterFailures ?? 3);
  const listeners = new Set<() => void>();
  let state: DocumentLiveState = { status: "idle" };
  let target: DocumentLiveTarget | null = null;
  let reconcile: DocumentReconcile | null = null;
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let reconnectAttempt = 0;
  // Failed attempts since the last socket that reached a reconciled ready.
  let failures = 0;
  // The current socket has opened: the server answers 101 only after auth, so it adopted it.
  let socketReady = false;
  let reconciling = false;
  let dirty = false;
  let stopped = false;

  function emit(next: DocumentLiveStatus): void {
    if (stopped || state.status === next) return;
    state = { status: next };
    for (const listener of listeners) {
      try { listener(); } catch { /* state observers cannot break the transport */ }
    }
  }

  function detach(): void {
    const current = socket;
    socket = null;
    socketReady = false;
    if (current === null) return;
    current.onopen = null;
    current.onmessage = null;
    current.onerror = null;
    current.onclose = null;
    try { current.close(); } catch { /* already closed */ }
  }

  function clearReconnect(): void {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function scheduleReconnect(gen: number): void {
    if (stopped || target === null || gen !== generation || reconnectTimer !== null) return;
    const delay = Math.min(baseBackoffMs * 2 ** reconnectAttempt, maxBackoffMs);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!stopped && target !== null && generation === gen) void connect(gen);
    }, delay);
  }

  /**
   * One failed attempt: discovery, the constructor, or a socket that closed.
   * The state holds at `connecting` until the failures are sustained, and
   * once `unavailable` it stays there until a socket is live again.
   */
  function noteFailure(): void {
    failures += 1;
    if (failures >= unavailableAfterFailures) emit("unavailable");
    else if (state.status !== "unavailable") emit("connecting");
  }

  /** A new attempt never replaces the `unavailable` banner; only `live` does. */
  function emitConnecting(): void {
    if (state.status !== "unavailable") emit("connecting");
  }

  async function runReconcile(gen: number, reason: DocumentReconcileReason): Promise<void> {
    if (stopped || gen !== generation || target === null || reconcile === null) return;
    if (reconciling) {
      dirty = true;
      return;
    }
    reconciling = true;
    let nextReason = reason;
    try {
      do {
        dirty = false;
        const selected = target;
        let result: DocumentReconcileResult;
        try {
          result = await reconcile(selected, nextReason);
        } catch {
          if (gen === generation) emit("unavailable");
          return;
        }
        if (stopped || gen !== generation || !sameTarget(selected, target)) return;
        if (result === "access_lost") {
          generation += 1;
          clearReconnect();
          detach();
          dirty = false;
          emit("access_lost");
          return;
        }
        if (result === "deferred") {
          // The caller holds unsent editor state and has recorded the refresh
          // as pending; the editor runs it once its buffer is clean. The
          // channel itself is healthy, so this is not "unavailable" (that
          // banner flickered on every autosave's own echo). A change that
          // arrived during this pass still gets its own pass below.
          if (!dirty) break;
        }
        nextReason = "changed";
      } while (dirty);
      if (socket?.readyState === 1 && socketReady) {
        // Only a socket the server adopted, caught up over HTTP, is healthy.
        // An open alone is not: a socket closed right after its handshake
        // must keep growing the backoff (#1728).
        reconnectAttempt = 0;
        failures = 0;
        emit("live");
      }
    } finally {
      // A navigation can start the next document's reconciliation while this
      // promise is still resolving. The old completion must not clear the new
      // target's in-flight guard.
      if (gen === generation) reconciling = false;
    }
  }

  async function connect(gen: number): Promise<void> {
    if (stopped || gen !== generation || target === null) return;
    emitConnecting();
    let raw: unknown = null;
    try { raw = await opts.discovery.load(); } catch { /* visible fallback below */ }
    if (stopped || gen !== generation || target === null) return;
    const discovery = parseDiscovery(raw);
    if (discovery === null) {
      noteFailure();
      scheduleReconnect(gen);
      return;
    }
    const sameOrigin = discovery.sameOrigin === true && typeof window !== "undefined";
    const base = sameOrigin
      ? `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}`
      : baseWsUrl(discovery.port);
    let ws: WebSocket;
    try {
      const Ctor = opts.WebSocketCtor ?? globalThis.WebSocket;
      // Workspace-wide: the target is filtered client-side and never sent to the server.
      ws = new Ctor(`${base}/v1/events`, ["bearer", discovery.token]);
    } catch {
      noteFailure();
      scheduleReconnect(gen);
      return;
    }
    detach();
    socket = ws;
    // The handlers read the live `generation`: a retarget keeps this socket (it is
    // workspace-wide) and bumps the generation, and `socket === ws` alone marks a
    // stale socket, since every path that drops one detaches it.
    ws.onopen = () => {
      if (stopped || socket !== ws) return;
      // Adopted (101 after auth). Catch up over HTTP; `live` follows that
      // reconcile, which also resets the backoff. A socket kept open across a
      // document switch may open with no target: it is still adopted, and the
      // next setDocument reconciles the new target over it.
      socketReady = true;
      failures = 0;
      if (target === null) return;
      void runReconcile(generation, "ready");
    };
    ws.onmessage = (event) => {
      if (stopped || socket !== ws || target === null || !socketReady) return;
      if (isTargetChange(event.data, target)) void runReconcile(generation, "changed");
    };
    const unavailable = () => {
      if (stopped || socket !== ws) return;
      const gen = generation;
      const wasReady = socketReady;
      socket = null;
      socketReady = false;
      noteFailure();
      if (!wasReady && failures % unavailableAfterFailures !== 0) {
        // Never adopted by the server: no document GET on the retry hot path.
        // Every `unavailableAfterFailures`-th failure still falls through to
        // one, because that ordinary HTTP request is what rotates an expired
        // session (the upgrade cannot, so it answers 401 until then) and what
        // turns a refused upgrade for a revoked document into access_lost.
        scheduleReconnect(gen);
        return;
      }
      // A server-side revocation closes the socket. Reconcile over ordinary
      // HTTP before reconnecting so that close becomes access_lost when the
      // document is no longer readable; an ordinary network drop remains the
      // visible fallback and reconnects after the accepted GET completes.
      void runReconcile(gen, "ready").finally(() => {
        if (!stopped && gen === generation && state.status !== "access_lost") {
          scheduleReconnect(gen);
        }
      });
    };
    ws.onerror = unavailable;
    ws.onclose = unavailable;
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setDocument(next, setOpts) {
      if (stopped) return;
      if (sameTarget(target, next)) {
        // A plain null after a keepSocket null still has a socket (or a pending
        // reconnect, or a non-idle state) to tear down: deselect and unmount
        // must not be swallowed by the between-documents limbo.
        const limbo = next === null && setOpts?.keepSocket !== true
          && (socket !== null || reconnectTimer !== null || state.status !== "idle");
        if (!limbo) return;
      }
      generation += 1;
      target = next;
      reconciling = false;
      dirty = false;
      if (next === null && setOpts?.keepSocket === true && socket !== null) {
        // Between documents: hold the socket, drop the target. Frames are
        // ignored until the next target is set.
        return;
      }
      if (next !== null && socket !== null) {
        // The socket is workspace-wide: retarget the filter, do not reconnect.
        // A socket still handshaking reconciles the new target from onopen.
        if (socket.readyState === 1 && socketReady) void runReconcile(generation, "ready");
        return;
      }
      reconnectAttempt = 0;
      failures = 0;
      clearReconnect();
      detach();
      if (next === null) emit("idle");
      else {
        emit("connecting");
        void connect(generation);
      }
    },
    onReconcile(next) { reconcile = next; },
    refresh() {
      if (stopped || target === null || state.status === "access_lost") return;
      void runReconcile(generation, "manual");
    },
    stop() {
      if (stopped) return;
      generation += 1;
      clearReconnect();
      detach();
      target = null;
      dirty = false;
      reconciling = false;
      state = { status: "idle" };
      listeners.clear();
      stopped = true;
    },
  };
}
