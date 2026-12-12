// @vitest-environment jsdom
//
// A document switch retargets the workspace-wide live socket instead of
// tearing it down and reconnecting.

import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDocumentEventSubscriptionStore,
  type DocumentEventSubscriptionStore,
} from "../src/connection/document-event-subscription-store";
import { useDocumentLiveTarget } from "../src/connection/use-document-live-target";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  closed = false;
  constructor() { FakeWebSocket.instances.push(this); }
  close(): void { this.closed = true; this.readyState = 3; }
  open(): void { this.readyState = 1; this.onopen?.({} as Event); }
  frame(value: unknown): void { this.onmessage?.({ data: JSON.stringify(value) } as MessageEvent); }
}

const changed = (ws: string, path: string) => ({ type: "workspace.file.changed", ws, path, versionId: "v2" });

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function makeStore(): DocumentEventSubscriptionStore {
  return createDocumentEventSubscriptionStore({
    discovery: { load: async () => ({ port: 4321, token: "secret" }) },
    WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
  });
}

afterEach(() => {
  cleanup();
  FakeWebSocket.instances = [];
});

type Props = { ws: string | null; path: string | null; loaded: boolean };

describe("useDocumentLiveTarget", () => {
  it("never passes a plain null on a switch, only on deselect and unmount", () => {
    const setDocument = vi.fn();
    const fake = { setDocument };
    const { rerender, unmount } = renderHook((p: Props) => useDocumentLiveTarget(fake, p.ws, p.path, p.loaded), {
      initialProps: { ws: "ws", path: "a.md", loaded: true } as Props,
    });
    expect(setDocument.mock.calls).toEqual([[{ workspaceId: "ws", path: "a.md" }]]);
    setDocument.mockClear();
    rerender({ ws: "ws", path: "b.md", loaded: false });
    rerender({ ws: "ws", path: "b.md", loaded: true });
    expect(setDocument.mock.calls).toEqual([[null, { keepSocket: true }], [{ workspaceId: "ws", path: "b.md" }]]);
    setDocument.mockClear();
    rerender({ ws: null, path: null, loaded: false });
    expect(setDocument.mock.calls).toEqual([[null]]);
    setDocument.mockClear();
    unmount();
    expect(setDocument.mock.calls).toEqual([[null]]);
  });

  it("a switch keeps the same socket and reconciles the new document over it", async () => {
    const store = makeStore();
    const reconcile = vi.fn(async () => "applied" as const);
    store.onReconcile(reconcile);
    const { rerender, unmount } = renderHook((p: Props) => useDocumentLiveTarget(store, p.ws, p.path, p.loaded), {
      initialProps: { ws: "ws", path: "a.md", loaded: true } as Props,
    });
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    await flush();
    expect(store.getState().status).toBe("live");

    rerender({ ws: "ws", path: "b.md", loaded: false });
    // Between documents: an old-target frame must not refresh a.md over b.md.
    reconcile.mockClear();
    socket.frame(changed("ws", "a.md"));
    await flush();
    expect(reconcile).not.toHaveBeenCalled();
    expect(socket.closed).toBe(false);

    rerender({ ws: "ws", path: "b.md", loaded: true });
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(socket.closed).toBe(false);
    expect(reconcile).toHaveBeenCalledWith({ workspaceId: "ws", path: "b.md" }, "ready");
    expect(store.getState().status).toBe("live");

    unmount();
    expect(socket.closed).toBe(true);
  });

  async function liveThenSwitching() {
    const store = makeStore();
    store.onReconcile(async () => "applied" as const);
    const hook = renderHook((p: Props) => useDocumentLiveTarget(store, p.ws, p.path, p.loaded), {
      initialProps: { ws: "ws", path: "a.md", loaded: true } as Props,
    });
    await flush();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    await flush();
    expect(store.getState().status).toBe("live");
    // b.md is still loading (or never loads: a 404): the socket is held.
    hook.rerender({ ws: "ws", path: "b.md", loaded: false });
    expect(socket.closed).toBe(false);
    return { store, socket, hook };
  }

  it("unmount mid-switch still closes the held socket and goes idle", async () => {
    const { store, socket, hook } = await liveThenSwitching();
    hook.unmount();
    expect(socket.closed).toBe(true);
    expect(store.getState().status).toBe("idle");
  });

  it("deselect mid-switch still closes the held socket and goes idle", async () => {
    const { store, socket, hook } = await liveThenSwitching();
    hook.rerender({ ws: null, path: null, loaded: false });
    expect(socket.closed).toBe(true);
    expect(store.getState().status).toBe("idle");
    hook.unmount();
  });

  it("a socket that opens while no target is set still reconciles the next target", async () => {
    const store = makeStore();
    const reconcile = vi.fn(async () => "applied" as const);
    store.onReconcile(reconcile);
    store.setDocument({ workspaceId: "ws", path: "a.md" });
    await flush();
    const socket = FakeWebSocket.instances[0]!;
    store.setDocument(null, { keepSocket: true });
    socket.open();
    await flush();
    expect(reconcile).not.toHaveBeenCalled();
    store.setDocument({ workspaceId: "ws", path: "b.md" });
    await flush();
    expect(reconcile).toHaveBeenCalledWith({ workspaceId: "ws", path: "b.md" }, "ready");
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(store.getState().status).toBe("live");
  });
});
