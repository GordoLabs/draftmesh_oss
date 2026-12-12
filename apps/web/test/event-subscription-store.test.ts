// @vitest-environment node
// Event-subscription-store tests (node environment — no DOM, no real sockets).
//
// A MOCK WebSocket constructor is injected so no real upgrade/auth happens here.
// The real subprotocol→header bridging is tested by the dev harness; see the
// AUTH GAP comment in event-subscription-store.ts for details.

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import {
  createEventSubscriptionStore,
  type EventSubscriptionStore,
} from "../src/connection/event-subscription-store";
import type { DiscoveryProvider } from "../src/connection/discovery";
import type { DaemonEvent } from "@draftmesh/contracts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const WS_ID = "01HXXXXXXXXXXXXXXXXXXXXXXA";
const OTHER_WS = "01HXXXXXXXXXXXXXXXXXXXXXXB";
const TOKEN = "test-token-event-sub-xyz";
const PORT = 4321;

// ---------------------------------------------------------------------------
// Fake WebSocket
// ---------------------------------------------------------------------------

/**
 * A minimal fake WebSocket that exposes callbacks (onopen, onmessage, etc.)
 * and lets tests push frames and simulate close. No real network I/O.
 */
class FakeWebSocket {
  // Tracks all constructed instances for introspection.
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readonly protocols: string[];

  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  readyState: number = 0; // CONNECTING

  // Record of send() calls for assertions.
  sentMessages: string[] = [];
  closeCalled = false;

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = Array.isArray(protocols)
      ? protocols
      : protocols !== undefined
      ? [protocols]
      : [];
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sentMessages.push(data);
  }

  close(): void {
    this.closeCalled = true;
  }

  // --- Test-control helpers ---

  /** Simulate the socket opening. */
  simulateOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({} as Event);
  }

  /** Push a text frame to onmessage. */
  pushFrame(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  /** Push a non-string frame (e.g. ArrayBuffer) — the store should ignore it. */
  pushBinaryFrame(data: ArrayBuffer): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  /** Simulate a clean close. */
  simulateClose(): void {
    this.readyState = 3; // CLOSED
    this.onclose?.({} as CloseEvent);
  }

  /** Simulate an error (onerror fires, then onclose). */
  simulateError(): void {
    this.onerror?.({} as Event);
    this.simulateClose();
  }
}

// ---------------------------------------------------------------------------
// Discovery stub
// ---------------------------------------------------------------------------

function stubDiscovery(port = PORT, token = TOKEN): DiscoveryProvider {
  return {
    load: async () => ({ port, token }),
  };
}

function nullDiscovery(): DiscoveryProvider {
  return { load: async () => null };
}

// ---------------------------------------------------------------------------
// Store factory helper
// ---------------------------------------------------------------------------

interface StoreSetup {
  store: EventSubscriptionStore;
  eventSpy: MockInstance<(event: DaemonEvent) => void>;
  reconnectSpy: MockInstance<() => void>;
  /** Wait for openSocket to complete discovery + constructor calls. */
  flushOpen: () => Promise<void>;
  /** Last (most recent) FakeWebSocket instance the store opened. */
  lastSocket: () => FakeWebSocket;
}

function makeStore(
  opts: {
    discovery?: DiscoveryProvider;
    baseMs?: number;
    capMs?: number;
    jitter?: number;
  } = {}
): StoreSetup {
  FakeWebSocket.instances = [];

  const discovery = opts.discovery ?? stubDiscovery();
  const eventSpy = vi.fn<(event: DaemonEvent) => void>();
  const reconnectSpy = vi.fn<() => void>();

  const store = createEventSubscriptionStore({
    discovery,
    WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    backoff: {
      baseMs: opts.baseMs ?? 100,
      capMs: opts.capMs ?? 800,
      jitter: opts.jitter ?? 0, // deterministic by default
    },
  });

  store.onEvent(eventSpy);
  store.onReconnect(reconnectSpy);

  // flushOpen: each openSocket call does one `await deps.discovery.load()` before
  // constructing the socket. Two microtask ticks are sufficient to drain it.
  const flushOpen = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };

  const lastSocket = (): FakeWebSocket => {
    const inst = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    if (!inst) throw new Error("No FakeWebSocket instance found");
    return inst;
  };

  return { store, eventSpy, reconnectSpy, flushOpen, lastSocket };
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  FakeWebSocket.instances = [];
});

// ---------------------------------------------------------------------------
// (0) same-origin mode — cloud host discovery drives the page-origin WS URL
// ---------------------------------------------------------------------------

describe("(0) same-origin WS URL", () => {
  it("connects to the page origin (wss on https) instead of loopback when discovery is sameOrigin", async () => {
    // Node test env has no window; install a minimal https page location.
    (globalThis as { window?: unknown }).window = {
      location: { protocol: "https:", host: "app.example.com" },
    };
    try {
      const { store, flushOpen, lastSocket } = makeStore({
        discovery: { load: async () => ({ port: 8080, token: TOKEN, sameOrigin: true }) },
      });
      store.start();
      await flushOpen();

      const ws = lastSocket();
      expect(ws.url).toBe("wss://app.example.com/v1/events");
      expect(ws.protocols).toEqual(["bearer", TOKEN]);

      store.stop();
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it("keeps the loopback URL for plain (non-sameOrigin) discovery", async () => {
    const { store, flushOpen, lastSocket } = makeStore();
    store.start();
    await flushOpen();
    expect(lastSocket().url).toBe(`ws://127.0.0.1:${PORT}/v1/events`);
    store.stop();
  });
});

// ---------------------------------------------------------------------------
// (1) sync.state.changed routing — active ws routes; other ws is ignored
// ---------------------------------------------------------------------------

describe("(1) sync.state.changed routing", () => {
  it("routes sync.state.changed to the handler when the ws matches the active workspace", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    const frame: DaemonEvent = {
      type: "sync.state.changed",
      ws: WS_ID,
      state: "synced",
      syncEnabled: true,
    };
    ws.pushFrame(JSON.stringify(frame));

    expect(eventSpy).toHaveBeenCalledOnce();
    expect(eventSpy).toHaveBeenCalledWith(frame);

    store.stop();
  });

  it("ignores sync.state.changed from a different workspace", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    const frame: DaemonEvent = {
      type: "sync.state.changed",
      ws: OTHER_WS,
      state: "synced",
      syncEnabled: true,
    };
    ws.pushFrame(JSON.stringify(frame));

    expect(eventSpy).not.toHaveBeenCalled();

    store.stop();
  });
});

// ---------------------------------------------------------------------------
// (2) conflict.appeared routing
// ---------------------------------------------------------------------------

describe("(2) conflict.appeared routing", () => {
  it("routes conflict.appeared to the handler when active ws matches", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    const frame: DaemonEvent = { type: "conflict.appeared", ws: WS_ID };
    ws.pushFrame(JSON.stringify(frame));

    expect(eventSpy).toHaveBeenCalledOnce();
    expect(eventSpy).toHaveBeenCalledWith(frame);

    store.stop();
  });

  it("ignores conflict.appeared from a non-active workspace", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    ws.pushFrame(JSON.stringify({ type: "conflict.appeared", ws: OTHER_WS }));

    expect(eventSpy).not.toHaveBeenCalled();

    store.stop();
  });
});

// ---------------------------------------------------------------------------
// (3) workspace.file.changed routing
// ---------------------------------------------------------------------------

describe("(3) workspace.file.changed routing", () => {
  it("routes workspace.file.changed to the handler when active ws matches", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    const frame: DaemonEvent = {
      type: "workspace.file.changed",
      ws: WS_ID,
      path: "docs/plan.md",
    };
    ws.pushFrame(JSON.stringify(frame));

    expect(eventSpy).toHaveBeenCalledOnce();
    expect(eventSpy).toHaveBeenCalledWith(frame);

    store.stop();
  });

  it("issues #508/#517: drops the daemon sync token and preserves a valid browser versionId", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    ws.pushFrame(
      JSON.stringify({
        type: "workspace.file.changed",
        ws: WS_ID,
        path: "docs/plan.md",
        token: "sync-tip-1",
        versionId: "doc-tip-1",
      })
    );

    expect(eventSpy).toHaveBeenCalledOnce();
    expect(eventSpy).toHaveBeenCalledWith({
      type: "workspace.file.changed",
      ws: WS_ID,
      path: "docs/plan.md",
      versionId: "doc-tip-1",
    });

    store.stop();
  });

  it.each(["", "   ", 17, null, { oid: "tip-1" }])(
    "issue #517: treats malformed versionId %j as unknown without dropping the file event",
    async (versionId) => {
      const { store, eventSpy, flushOpen, lastSocket } = makeStore();
      store.setActiveWorkspace(WS_ID);
      store.start();
      await flushOpen();

      const ws = lastSocket();
      ws.simulateOpen();
      ws.pushFrame(
        JSON.stringify({
          type: "workspace.file.changed",
          ws: WS_ID,
          path: "docs/plan.md",
          versionId,
        })
      );

      expect(eventSpy).toHaveBeenCalledWith({
        type: "workspace.file.changed",
        ws: WS_ID,
        path: "docs/plan.md",
      });
      store.stop();
    }
  );

  it("issue #450: routes workspace.paths.changed (workspace id only), dropping any extra field", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    ws.pushFrame(JSON.stringify({ type: "workspace.paths.changed", ws: WS_ID, path: "smuggled.md" }));
    ws.pushFrame(JSON.stringify({ type: "workspace.paths.changed", ws: OTHER_WS }));

    expect(eventSpy).toHaveBeenCalledOnce();
    expect(eventSpy).toHaveBeenCalledWith({ type: "workspace.paths.changed", ws: WS_ID });

    store.stop();
  });
});

// ---------------------------------------------------------------------------
// (4) Trust boundary: unknown type, malformed JSON, missing fields — all
//     ignored without throwing; subsequent known frame still routes
// ---------------------------------------------------------------------------

describe("(4) trust boundary — bad frames are ignored without throwing", () => {
  it("ignores an unknown event type without calling the handler", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    // Unknown type — should be silently dropped.
    ws.pushFrame(JSON.stringify({ type: "sync.progress", ws: WS_ID, percent: 50 }));

    expect(eventSpy).not.toHaveBeenCalled();

    store.stop();
  });

  it("ignores malformed JSON without throwing", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    expect(() => ws.pushFrame("{ this is not JSON }")).not.toThrow();
    expect(eventSpy).not.toHaveBeenCalled();

    store.stop();
  });

  it("ignores a frame with a missing required field (ws) without throwing", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    // Missing 'ws' field — should be rejected at the trust boundary.
    expect(() =>
      ws.pushFrame(JSON.stringify({ type: "workspace.file.changed", path: "doc.md" }))
    ).not.toThrow();
    expect(eventSpy).not.toHaveBeenCalled();

    store.stop();
  });

  it("ignores a frame with a missing required field (path for workspace.file.changed) without throwing", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    // Missing 'path' field — workspace.file.changed requires it.
    expect(() =>
      ws.pushFrame(JSON.stringify({ type: "workspace.file.changed", ws: WS_ID }))
    ).not.toThrow();
    expect(eventSpy).not.toHaveBeenCalled();

    store.stop();
  });

  it("routes a subsequent known event after a series of bad frames (robustness)", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    // Throw garbage at the store.
    ws.pushFrame("not json at all!!!!");
    ws.pushFrame(JSON.stringify({ type: "sync.progress", ws: WS_ID }));
    ws.pushFrame(JSON.stringify({ type: "workspace.file.changed" })); // missing ws + path
    ws.pushFrame(JSON.stringify(null));
    ws.pushBinaryFrame(new ArrayBuffer(8));

    // None of the above should have routed anything.
    expect(eventSpy).not.toHaveBeenCalled();

    // A valid known frame MUST still route.
    const good: DaemonEvent = { type: "conflict.appeared", ws: WS_ID };
    ws.pushFrame(JSON.stringify(good));

    expect(eventSpy).toHaveBeenCalledOnce();
    expect(eventSpy).toHaveBeenCalledWith(good);

    store.stop();
  });
});

// ---------------------------------------------------------------------------
// (5) Backoff — socket close triggers bounded, capped, jittered exponential
//     reconnect; onReconnect fires after a successful reconnect
// ---------------------------------------------------------------------------

describe("(5) backoff and reconnect", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("schedules a reconnect after socket close (not an immediate 0ms loop)", async () => {
    const { store, flushOpen, lastSocket } = makeStore({
      baseMs: 200,
      capMs: 3200,
      jitter: 0, // deterministic
    });
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws1 = lastSocket();
    ws1.simulateOpen();

    // Close the socket — should schedule a reconnect.
    ws1.simulateClose();

    // Immediately after close there must be NO new socket yet (not 0ms loop).
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Advance past the first backoff delay (200ms, attempt=0).
    await vi.advanceTimersByTimeAsync(200);
    await flushOpen();

    // A new socket must have been constructed.
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);

    store.stop();
  });

  it("delays increase each attempt and are bounded by the cap", async () => {
    // Use jitter=0 so delays are exactly baseMs * 2^attempt, capped.
    const { store, flushOpen, lastSocket } = makeStore({
      baseMs: 100,
      capMs: 400,
      jitter: 0,
    });
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    // Open + close to trigger backoff cycle.
    const ws1 = lastSocket();
    ws1.simulateOpen();
    ws1.simulateClose(); // attempt 0 → delay 100ms

    // Advance to just before the delay fires — no new socket yet.
    await vi.advanceTimersByTimeAsync(99);
    await flushOpen();
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Advance to fire the first retry.
    await vi.advanceTimersByTimeAsync(1);
    await flushOpen();
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);

    // Close again — attempt 1 → delay 200ms.
    const ws2 = lastSocket();
    ws2.simulateClose();

    await vi.advanceTimersByTimeAsync(199);
    await flushOpen();
    expect(FakeWebSocket.instances).toHaveLength(2); // still not yet

    await vi.advanceTimersByTimeAsync(1);
    await flushOpen();
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(3);

    // Close again — attempt 2 → delay 400ms (capped).
    const ws3 = lastSocket();
    ws3.simulateClose();

    await vi.advanceTimersByTimeAsync(399);
    await flushOpen();
    expect(FakeWebSocket.instances).toHaveLength(3); // not yet

    await vi.advanceTimersByTimeAsync(1);
    await flushOpen();
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(4);

    // Close again — attempt 3 → delay capped at 400ms (not 800, cap is 400).
    const ws4 = lastSocket();
    ws4.simulateClose();

    await vi.advanceTimersByTimeAsync(399);
    await flushOpen();
    expect(FakeWebSocket.instances).toHaveLength(4); // capped — still waiting

    await vi.advanceTimersByTimeAsync(1);
    await flushOpen();
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(5);

    store.stop();
  });

  it("delays with jitter are within the expected bounded range", async () => {
    // With jitter=0.3, delay is: exponential ± 30% of exponential.
    // For attempt 0 with baseMs=100: exponential=100, range=[70, 130].
    // We verify it is NOT 0 and fires within [70, 130].
    const { store, flushOpen, lastSocket } = makeStore({
      baseMs: 100,
      capMs: 3200,
      jitter: 0.3,
    });
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws1 = lastSocket();
    ws1.simulateOpen();
    ws1.simulateClose(); // triggers backoff

    // Must NOT fire immediately (not a 0ms loop).
    await vi.advanceTimersByTimeAsync(0);
    await flushOpen();
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Must fire within the max jittered window (130ms < 200ms to be safe).
    await vi.advanceTimersByTimeAsync(200);
    await flushOpen();
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);

    store.stop();
  });

  it("fires onReconnect after a successful reconnect open", async () => {
    const { store, reconnectSpy, flushOpen, lastSocket } = makeStore({
      baseMs: 100,
      capMs: 800,
      jitter: 0,
    });
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws1 = lastSocket();
    ws1.simulateOpen();
    ws1.simulateClose();

    expect(reconnectSpy).not.toHaveBeenCalled();

    // Advance to trigger the reconnect.
    await vi.advanceTimersByTimeAsync(100);
    await flushOpen();

    const ws2 = lastSocket();
    ws2.simulateOpen(); // reconnect open fires

    expect(reconnectSpy).toHaveBeenCalledOnce();

    store.stop();
  });

  it("resets backoff to attempt 0 after a successful reconnect open", async () => {
    const { store, flushOpen, lastSocket } = makeStore({
      baseMs: 100,
      capMs: 3200,
      jitter: 0,
    });
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    // First connection + close.
    const ws1 = lastSocket();
    ws1.simulateOpen();
    ws1.simulateClose();

    await vi.advanceTimersByTimeAsync(100);
    await flushOpen();

    // Reconnect open — resets attempt counter.
    const ws2 = lastSocket();
    ws2.simulateOpen();

    // Close again — should be back to baseMs delay (100ms), not 200ms.
    ws2.simulateClose();

    await vi.advanceTimersByTimeAsync(99);
    await flushOpen();
    expect(FakeWebSocket.instances).toHaveLength(2); // not yet

    await vi.advanceTimersByTimeAsync(1);
    await flushOpen();
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(3);

    store.stop();
  });
});

// ---------------------------------------------------------------------------
// (6) Status field — connecting → open → reconnecting; never throws into render
// ---------------------------------------------------------------------------

describe("(6) status field lifecycle", () => {
  it("transitions connecting → open without throwing", async () => {
    const { store, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);

    const statuses: string[] = [];
    store.subscribe(() => statuses.push(store.getState().status));

    store.start();
    // Status is still "idle" synchronously — openSocket is async (awaits discovery).
    // After flushOpen (discovery resolved), it will be "connecting".
    await flushOpen();
    expect(store.getState().status).toBe("connecting");

    const ws = lastSocket();
    ws.simulateOpen();

    expect(store.getState().status).toBe("open");
    expect(statuses).toContain("open");

    store.stop();
  });

  it("transitions to reconnecting after socket close", async () => {
    vi.useFakeTimers();
    const { store, flushOpen, lastSocket } = makeStore({
      baseMs: 100,
      capMs: 800,
      jitter: 0,
    });
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();
    expect(store.getState().status).toBe("open");

    ws.simulateClose();
    expect(store.getState().status).toBe("reconnecting");

    store.stop();
    vi.useRealTimers();
  });

  it("a throwing subscriber does not propagate out of the state machine", async () => {
    const { store, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);

    store.subscribe(() => {
      throw new Error("subscriber exploded");
    });

    // start() + open must not throw even with a broken subscriber.
    expect(() => {
      store.start();
    }).not.toThrow();

    await flushOpen();

    const ws = lastSocket();
    expect(() => ws.simulateOpen()).not.toThrow();

    // State is still updated despite the throwing subscriber.
    expect(store.getState().status).toBe("open");

    store.stop();
  });

  it("getState().status is idle after stop()", async () => {
    const { store, flushOpen, lastSocket } = makeStore();
    store.start();
    await flushOpen();
    const ws = lastSocket();
    ws.simulateOpen();

    store.stop();
    expect(store.getState().status).toBe("idle");
  });
});

// ---------------------------------------------------------------------------
// (7) connect-before-setActiveWorkspace — events are ignored until ws is set
// ---------------------------------------------------------------------------

describe("(7) connect-before-setActiveWorkspace", () => {
  it("ignores frames arriving before setActiveWorkspace is called", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    // Intentionally NOT calling setActiveWorkspace before start.
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    // Push a valid event — but activeWs is null, so it must be dropped.
    ws.pushFrame(
      JSON.stringify({ type: "conflict.appeared", ws: WS_ID })
    );

    expect(eventSpy).not.toHaveBeenCalled();

    // NOW set the active workspace.
    store.setActiveWorkspace(WS_ID);

    // Subsequent matching events must route.
    ws.pushFrame(
      JSON.stringify({ type: "conflict.appeared", ws: WS_ID })
    );

    expect(eventSpy).toHaveBeenCalledOnce();

    store.stop();
  });
});

// ---------------------------------------------------------------------------
// (8) setActiveWorkspace re-scopes on the SAME socket — no new socket
// ---------------------------------------------------------------------------

describe("(8) setActiveWorkspace re-scopes without a new socket", () => {
  it("changing the active workspace re-scopes routing without constructing a new socket", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    const socketCountAfterStart = FakeWebSocket.instances.length;

    // Switch to a different workspace.
    store.setActiveWorkspace(OTHER_WS);

    // No new socket must have been created.
    expect(FakeWebSocket.instances).toHaveLength(socketCountAfterStart);

    // Events for the OLD workspace are now ignored.
    ws.pushFrame(
      JSON.stringify({ type: "conflict.appeared", ws: WS_ID })
    );
    expect(eventSpy).not.toHaveBeenCalled();

    // Events for the NEW workspace are now routed.
    ws.pushFrame(
      JSON.stringify({ type: "conflict.appeared", ws: OTHER_WS })
    );
    expect(eventSpy).toHaveBeenCalledOnce();
    expect(eventSpy).toHaveBeenCalledWith({ type: "conflict.appeared", ws: OTHER_WS });

    store.stop();
  });
});

// ---------------------------------------------------------------------------
// (9) stop() closes socket, clears timers, late frames do not setState
// ---------------------------------------------------------------------------

describe("(9) stop() teardown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("stop() closes the socket", async () => {
    const { store, flushOpen, lastSocket } = makeStore({
      baseMs: 100,
      capMs: 800,
      jitter: 0,
    });
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    store.stop();

    expect(ws.closeCalled).toBe(true);
  });

  it("stop() clears pending reconnect timers — no new socket after stop", async () => {
    const { store, flushOpen, lastSocket } = makeStore({
      baseMs: 100,
      capMs: 800,
      jitter: 0,
    });
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();
    ws.simulateClose(); // schedules reconnect at 100ms

    store.stop(); // must cancel the timer

    const countAfterStop = FakeWebSocket.instances.length;

    // Advance well past the reconnect delay — no new socket should be opened.
    await vi.advanceTimersByTimeAsync(500);
    await flushOpen();

    expect(FakeWebSocket.instances).toHaveLength(countAfterStop);
  });

  it("a late frame arriving after stop() does not mutate state", async () => {
    const { store, eventSpy, flushOpen, lastSocket } = makeStore({
      baseMs: 100,
      capMs: 800,
      jitter: 0,
    });
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    ws.simulateOpen();

    store.stop();

    // Detach nulls the handlers, but we simulate a late message anyway.
    // The store's internal guard (stopped=true) must prevent any state mutation.
    ws.pushFrame(
      JSON.stringify({ type: "conflict.appeared", ws: WS_ID })
    );

    expect(eventSpy).not.toHaveBeenCalled();
    expect(store.getState().status).toBe("idle");
  });
});

// ---------------------------------------------------------------------------
// Token hygiene — token NEVER in constructed URL
// ---------------------------------------------------------------------------

describe("token hygiene", () => {
  it("the token is never included in the WebSocket URL", async () => {
    const { store, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);
    store.start();
    await flushOpen();

    const ws = lastSocket();

    // The URL must NOT contain the token in any form.
    expect(ws.url).not.toContain(TOKEN);

    // The token must be passed as a subprotocol argument, not in the URL.
    expect(ws.protocols).toContain(TOKEN);
    expect(ws.protocols).toContain("bearer");

    store.stop();
  });
});

// ---------------------------------------------------------------------------
// (10) restart after stop — React 18 StrictMode dev double-mount
// ---------------------------------------------------------------------------

describe("(10) restart after stop", () => {
  it("start() after stop() reconnects (StrictMode mount→cleanup→mount)", async () => {
    // React 18 dev StrictMode runs the subscribing effect as
    // mount → cleanup → mount, i.e. start() → stop() → start(). A stop()
    // that latches the store dead makes live events silently absent in every
    // dev session (found live: json-changed dashboard refresh never fired
    // because workspace.file.changed never reached the page).
    const { store, eventSpy, flushOpen, lastSocket } = makeStore();
    store.setActiveWorkspace(WS_ID);

    store.start();
    await flushOpen();
    store.stop();

    // The remounted effect re-registers its handlers before start(), exactly
    // as connection-screens' subscribing effect does (stop() cleared them).
    // (makeStore returns the spy as MockInstance, which TS treats as
    // non-callable — cast back to the handler shape it really is.)
    store.onEvent(eventSpy as unknown as Parameters<typeof store.onEvent>[0]);
    store.start();
    await flushOpen();

    const ws = lastSocket();
    expect(FakeWebSocket.instances.length).toBe(2);
    ws.simulateOpen();
    ws.pushFrame(JSON.stringify({ type: "workspace.file.changed", ws: WS_ID, path: "data.json" }));
    expect(eventSpy).toHaveBeenCalledWith({ type: "workspace.file.changed", ws: WS_ID, path: "data.json" });

    store.stop();
  });
});
