// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDocumentEventSubscriptionStore,
  type DocumentReconcile,
} from "../src/connection/document-event-subscription-store";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  readonly protocols: string[];
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  closed = false;

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = Array.isArray(protocols) ? protocols : protocols === undefined ? [] : [protocols];
    FakeWebSocket.instances.push(this);
  }
  close(): void { this.closed = true; this.readyState = 3; }
  open(): void { this.readyState = 1; this.onopen?.({} as Event); }
  frame(value: unknown): void { this.onmessage?.({ data: JSON.stringify(value) } as MessageEvent); }
  raw(data: unknown): void { this.onmessage?.({ data } as MessageEvent); }
  disconnect(): void { this.readyState = 3; this.onclose?.({} as CloseEvent); }
}

/** The server's per-path commit frame (`compose-oss-host.ts` broadcastCommit). */
function changed(ws: string, path: string) {
  return { type: "workspace.file.changed", ws, path, versionId: "v2" };
}

const discovery = { load: async () => ({ port: 4321, token: "secret" }) };

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function makeStore(extra: { backoffMs?: number; maxBackoffMs?: number; unavailableAfterFailures?: number } = {}) {
  return createDocumentEventSubscriptionStore({
    discovery,
    WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    ...extra,
  });
}

afterEach(() => {
  vi.useRealTimers();
  FakeWebSocket.instances = [];
});

describe("document event subscription store", () => {
  it("connects to the workspace broadcast with the token only in the subprotocol", async () => {
    const store = makeStore();
    store.onReconcile(async () => "applied");
    store.setDocument({ workspaceId: "workspace 1", path: "folder/a & b.md" });
    await flush();
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe("ws://127.0.0.1:4321/v1/events");
    expect(ws.url).not.toContain("?");
    expect(ws.url).not.toContain("secret");
    expect(ws.url).not.toContain("document-events");
    expect(ws.protocols).toEqual(["bearer", "secret"]);
    store.stop();
  });

  it("treats the open as adopted: reconciles ready, then goes live", async () => {
    const reconcile = vi.fn<DocumentReconcile>(async () => "applied");
    const store = makeStore();
    store.onReconcile(reconcile);
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    const ws = FakeWebSocket.instances[0]!;
    expect(store.getState()).toEqual({ status: "connecting" });
    expect(reconcile).not.toHaveBeenCalled();
    ws.open();
    await flush();
    expect(reconcile).toHaveBeenCalledWith({ workspaceId: "ws", path: "doc.md" }, "ready");
    expect(store.getState()).toEqual({ status: "live" });
    store.stop();
  });

  it("reconciles changed on a workspace.file.changed frame for the target", async () => {
    const reconcile = vi.fn<DocumentReconcile>(async () => "applied");
    const store = makeStore();
    store.onReconcile(reconcile);
    store.setDocument({ workspaceId: "workspace 1", path: "folder/a & b.md" });
    await flush();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await flush();
    ws.frame(changed("workspace 1", "folder/a & b.md"));
    await flush();
    expect(reconcile.mock.calls).toEqual([
      [{ workspaceId: "workspace 1", path: "folder/a & b.md" }, "ready"],
      [{ workspaceId: "workspace 1", path: "folder/a & b.md" }, "changed"],
    ]);
    expect(store.getState()).toEqual({ status: "live" });
    store.stop();
  });

  it("ignores every frame that is not a change to the target", async () => {
    const reconcile = vi.fn<DocumentReconcile>(async () => "applied");
    const store = makeStore();
    store.onReconcile(reconcile);
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await flush();
    expect(reconcile).toHaveBeenCalledTimes(1);
    ws.frame(changed("ws", "other.md"));
    ws.frame(changed("other-ws", "doc.md"));
    ws.frame(changed("ws", "DOC.md"));
    ws.frame({ type: "workspace.paths.changed", ws: "ws" });
    ws.frame({ type: "document.changed" });
    ws.frame({ type: "document.ready" });
    ws.frame({ type: "workspace.file.changed", ws: "ws" });
    ws.frame({ type: "workspace.file.changed", ws: ["ws"], path: "doc.md" });
    ws.frame([changed("ws", "doc.md")]);
    ws.frame(null);
    ws.frame("workspace.file.changed");
    ws.raw("{not json");
    ws.raw(42);
    ws.raw(new Uint8Array([123, 125]));
    await flush();
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual({ status: "live" });
    store.stop();
  });

  it("buffers one dirty bit when changes arrive during reconciliation", async () => {
    let release!: (value: "applied") => void;
    const first = new Promise<"applied">((resolve) => { release = resolve; });
    const reconcile = vi.fn<DocumentReconcile>()
      .mockImplementationOnce(async () => await first)
      .mockResolvedValue("applied");
    const store = makeStore();
    store.onReconcile(reconcile);
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.frame(changed("ws", "doc.md"));
    ws.frame(changed("ws", "doc.md"));
    release("applied");
    await flush();
    expect(reconcile.mock.calls.map((call) => call[1])).toEqual(["ready", "changed"]);
    expect(store.getState()).toEqual({ status: "live" });
    store.stop();
  });

  it("stays live when the caller defers to its own pending refresh (no flicker on an autosave echo)", async () => {
    const reconcile = vi.fn<DocumentReconcile>(async () => "deferred");
    const store = makeStore();
    store.onReconcile(reconcile);
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await flush();
    expect(store.getState()).toEqual({ status: "live" });
    const statuses: string[] = [];
    store.subscribe(() => statuses.push(store.getState().status));
    ws.frame(changed("ws", "doc.md"));
    await flush();
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(statuses).toEqual([]);
    store.stop();
  });

  it("a deferred pass still runs a change that arrived during it", async () => {
    let release!: (value: "deferred") => void;
    const first = new Promise<"deferred">((resolve) => { release = resolve; });
    const reconcile = vi.fn<DocumentReconcile>()
      .mockImplementationOnce(async () => await first)
      .mockResolvedValue("applied");
    const store = makeStore();
    store.onReconcile(reconcile);
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.frame(changed("ws", "doc.md"));
    release("deferred");
    await flush();
    expect(reconcile.mock.calls.map((call) => call[1])).toEqual(["ready", "changed"]);
    expect(store.getState()).toEqual({ status: "live" });
    store.stop();
  });

  it("a reconcile that throws is still the visible fallback", async () => {
    const store = makeStore();
    store.onReconcile(async () => { throw new Error("could not hold"); });
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    FakeWebSocket.instances[0]!.open();
    await flush();
    expect(store.getState()).toEqual({ status: "unavailable" });
    store.stop();
  });

  describe("retargeting", () => {
    it("keeps the open socket and reconciles the new document ready", async () => {
      const reconcile = vi.fn<DocumentReconcile>(async () => "applied");
      const store = makeStore();
      store.onReconcile(reconcile);
      store.setDocument({ workspaceId: "ws", path: "old.md" });
      await flush();
      const ws = FakeWebSocket.instances[0]!;
      ws.open();
      await flush();
      store.setDocument({ workspaceId: "ws", path: "new.md" });
      await flush();
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(ws.closed).toBe(false);
      expect(reconcile.mock.calls.at(-1)).toEqual([{ workspaceId: "ws", path: "new.md" }, "ready"]);
      expect(store.getState()).toEqual({ status: "live" });

      // The filter follows the target.
      reconcile.mockClear();
      ws.frame(changed("ws", "old.md"));
      await flush();
      expect(reconcile).not.toHaveBeenCalled();
      ws.frame(changed("ws", "new.md"));
      await flush();
      expect(reconcile).toHaveBeenCalledWith({ workspaceId: "ws", path: "new.md" }, "changed");
      store.stop();
    });

    it("a socket still handshaking reconciles the new target when it opens", async () => {
      const reconcile = vi.fn<DocumentReconcile>(async () => "applied");
      const store = makeStore();
      store.onReconcile(reconcile);
      store.setDocument({ workspaceId: "ws", path: "old.md" });
      await flush();
      store.setDocument({ workspaceId: "ws", path: "new.md" });
      await flush();
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(reconcile).not.toHaveBeenCalled();
      FakeWebSocket.instances[0]!.open();
      await flush();
      expect(reconcile.mock.calls).toEqual([[{ workspaceId: "ws", path: "new.md" }, "ready"]]);
      expect(store.getState()).toEqual({ status: "live" });
      store.stop();
    });

    it("cancels the old document's in-flight reconciliation", async () => {
      let release!: (value: "access_lost") => void;
      const old = new Promise<"access_lost">((resolve) => { release = resolve; });
      const reconcile = vi.fn<DocumentReconcile>()
        .mockImplementationOnce(async () => await old)
        .mockResolvedValue("applied");
      const store = makeStore();
      store.onReconcile(reconcile);
      store.setDocument({ workspaceId: "ws", path: "old.md" });
      await flush();
      FakeWebSocket.instances[0]!.open();
      store.setDocument({ workspaceId: "ws", path: "new.md" });
      await flush();
      release("access_lost");
      await flush();
      expect(store.getState()).toEqual({ status: "live" });
      expect(FakeWebSocket.instances[0]!.closed).toBe(false);
      store.stop();
    });

    it("setDocument(null) closes the socket and goes idle", async () => {
      const store = makeStore();
      store.onReconcile(async () => "applied");
      store.setDocument({ workspaceId: "ws", path: "doc.md" });
      await flush();
      const ws = FakeWebSocket.instances[0]!;
      ws.open();
      await flush();
      store.setDocument(null);
      expect(ws.closed).toBe(true);
      expect(store.getState()).toEqual({ status: "idle" });
      store.stop();
    });
  });

  it("a plain null after a keepSocket null tears the held socket down", async () => {
    const store = makeStore();
    store.onReconcile(async () => "applied");
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await flush();
    expect(store.getState()).toEqual({ status: "live" });
    store.setDocument(null, { keepSocket: true });
    store.setDocument(null, { keepSocket: true });
    expect(ws.closed).toBe(false);
    store.setDocument(null);
    expect(ws.closed).toBe(true);
    expect(store.getState()).toEqual({ status: "idle" });
    store.stop();
  });

  it("a plain null after a held socket closed clears the stale state and pending reconnect", async () => {
    vi.useFakeTimers();
    const store = makeStore({ backoffMs: 10 });
    store.onReconcile(async () => "applied");
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    FakeWebSocket.instances[0]!.open();
    await flush();
    store.setDocument(null, { keepSocket: true });
    FakeWebSocket.instances[0]!.disconnect();
    await flush();
    expect(store.getState().status).not.toBe("idle");
    store.setDocument(null);
    expect(store.getState()).toEqual({ status: "idle" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    store.stop();
  });

  it("moves to access_lost and stops reconnecting when HTTP denies the document", async () => {
    vi.useFakeTimers();
    const store = makeStore({ backoffMs: 10 });
    store.onReconcile(async () => "access_lost");
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await flush();
    expect(store.getState()).toEqual({ status: "access_lost" });
    expect(ws.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(1);
    store.stop();
  });

  it("holds at connecting on one disconnect and reconciles after the reconnect opens", async () => {
    vi.useFakeTimers();
    const reconcile = vi.fn<DocumentReconcile>(async () => "applied");
    const store = makeStore({ backoffMs: 10 });
    store.onReconcile(reconcile);
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    const first = FakeWebSocket.instances[0]!;
    first.open();
    await flush();
    first.disconnect();
    expect(store.getState()).toEqual({ status: "connecting" });
    await flush();
    // The HTTP probe before reconnecting.
    expect(reconcile.mock.calls.map((call) => call[1])).toEqual(["ready", "ready"]);

    await vi.advanceTimersByTimeAsync(10);
    await flush();
    const second = FakeWebSocket.instances[1]!;
    expect(second.url).toBe("ws://127.0.0.1:4321/v1/events");
    second.open();
    await flush();
    expect(reconcile).toHaveBeenCalledTimes(3);
    expect(store.getState()).toEqual({ status: "live" });
    store.stop();
  });

  it("turns a revoked socket close into access_lost before reconnecting", async () => {
    vi.useFakeTimers();
    const reconcile = vi.fn<DocumentReconcile>()
      .mockResolvedValueOnce("applied")
      .mockResolvedValueOnce("access_lost");
    const store = makeStore({ backoffMs: 10 });
    store.onReconcile(reconcile);
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    const first = FakeWebSocket.instances[0]!;
    first.open();
    await flush();
    first.disconnect();
    expect(store.getState()).toEqual({ status: "connecting" });
    await flush();
    expect(store.getState()).toEqual({ status: "access_lost" });
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(1);
    store.stop();
  });

  it("stop closes the socket and ignores later frames", async () => {
    const reconcile = vi.fn<DocumentReconcile>(async () => "applied");
    const store = makeStore();
    store.onReconcile(reconcile);
    store.setDocument({ workspaceId: "ws", path: "doc.md" });
    await flush();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await flush();
    store.stop();
    expect(ws.closed).toBe(true);
    expect(store.getState()).toEqual({ status: "idle" });
    ws.frame(changed("ws", "doc.md"));
    await flush();
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  // The upgrade answers 101 only after auth, so a refused upgrade never opens.
  describe("a socket that never opens", () => {
    function setup(extra: { unavailableAfterFailures?: number } = {}) {
      vi.useFakeTimers();
      const reconcile = vi.fn<DocumentReconcile>(async () => "applied");
      const store = makeStore({ backoffMs: 500, maxBackoffMs: 4_000, ...extra });
      store.onReconcile(reconcile);
      const statuses: string[] = [];
      store.subscribe(() => statuses.push(store.getState().status));
      store.setDocument({ workspaceId: "ws", path: "doc.md" });
      return { store, reconcile, statuses };
    }

    /** Close the newest socket before it opens, then report the delay to the next one. */
    async function failAndMeasure(): Promise<number> {
      const count = FakeWebSocket.instances.length;
      FakeWebSocket.instances[count - 1]!.disconnect();
      await flush();
      let waited = 0;
      while (FakeWebSocket.instances.length === count) {
        if (waited > 60_000) throw new Error("no reconnect was scheduled");
        await vi.advanceTimersByTimeAsync(250);
        waited += 250;
      }
      return waited;
    }

    it("doubles the reconnect delay up to the cap", async () => {
      const { store } = setup();
      await flush();
      const delays: number[] = [];
      for (let i = 0; i < 6; i += 1) delays.push(await failAndMeasure());
      expect(delays).toEqual([500, 1_000, 2_000, 4_000, 4_000, 4_000]);
      store.stop();
    });

    it("resets the backoff once an opened socket has reconciled live", async () => {
      const { store, reconcile } = setup();
      await flush();
      expect(await failAndMeasure()).toBe(500);
      expect(await failAndMeasure()).toBe(1_000);
      const healthy = FakeWebSocket.instances.at(-1)!;
      healthy.open();
      await flush();
      expect(store.getState()).toEqual({ status: "live" });
      healthy.disconnect();
      await flush();
      expect(reconcile).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(FakeWebSocket.instances).toHaveLength(4);
      store.stop();
    });

    it("makes one reconcile GET per failure threshold, not one per close", async () => {
      const { store, reconcile } = setup();
      await flush();
      await failAndMeasure();
      await failAndMeasure();
      expect(reconcile).not.toHaveBeenCalled();
      // The GET that rotates an expired session and detects revoked access.
      await failAndMeasure();
      expect(reconcile).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 3; i += 1) await failAndMeasure();
      expect(reconcile).toHaveBeenCalledTimes(2);
      store.stop();
    });

    it("reaches access_lost when the upgrade keeps being refused for a revoked document", async () => {
      const { store, reconcile } = setup();
      reconcile.mockResolvedValue("access_lost");
      await flush();
      await failAndMeasure();
      await failAndMeasure();
      FakeWebSocket.instances.at(-1)!.disconnect();
      await flush();
      expect(store.getState()).toEqual({ status: "access_lost" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeWebSocket.instances).toHaveLength(3);
      store.stop();
    });

    it("three closes before any open go unavailable; a later open goes live", async () => {
      const { store, statuses } = setup();
      await flush();
      await failAndMeasure();
      await failAndMeasure();
      expect(store.getState()).toEqual({ status: "connecting" });
      expect(statuses).toEqual(["connecting"]);
      await failAndMeasure();
      expect(store.getState()).toEqual({ status: "unavailable" });
      // Further attempts must not flip the banner back to connecting.
      await failAndMeasure();
      expect(statuses).toEqual(["connecting", "unavailable"]);
      FakeWebSocket.instances.at(-1)!.open();
      await flush();
      expect(statuses).toEqual(["connecting", "unavailable", "live"]);
      store.stop();
    });

    it("honours a custom failure threshold", async () => {
      const { store } = setup({ unavailableAfterFailures: 1 });
      await flush();
      await failAndMeasure();
      expect(store.getState()).toEqual({ status: "unavailable" });
      store.stop();
    });
  });
});
