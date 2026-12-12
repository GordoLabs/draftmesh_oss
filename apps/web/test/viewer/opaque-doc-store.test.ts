// @vitest-environment node
// The opaque-doc read store (#141 D2): metadata-envelope parsing over a
// stubbed fetch, the lazy `?raw=1` byte fetch (INV-5: no byte request is ever
// issued when no renderer is registered), and the failure arms.

import { describe, expect, it, vi } from "vitest";
import { createOpaqueDocStore } from "../../src/viewer/opaque-doc-store";
import type { OpaqueDocStoreDeps } from "../../src/viewer/opaque-doc-store";
import type { DaemonRequest } from "../../src/connection/connection-store";
import type {
  OpaqueRendererComponent,
  OpaqueRendererLoader,
} from "../../src/viewer/renderer-registry";

const ENVELOPE = { path: "report.docx", encoding: "binary", byteSize: 4, versionId: "V1", contentHash: "h1" };
const BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
const RENDERER = (() => null) as unknown as OpaqueRendererComponent;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubRequest(routes: Record<string, () => Response | Promise<Response>>): {
  request: DaemonRequest;
  calls: string[];
} {
  const calls: string[] = [];
  const request: DaemonRequest = async (path) => {
    calls.push(path);
    const handler = routes[path];
    if (handler === undefined) throw new TypeError(`no route for ${path}`);
    return handler();
  };
  return { request, calls };
}

function withRenderer(loader: OpaqueRendererLoader | undefined): OpaqueDocStoreDeps["rendererFor"] {
  return () => loader;
}

const META_PATH = "/v1/workspaces/ws1/docs/report.docx";
const RAW_PATH = "/v1/workspaces/ws1/docs/report.docx?raw=1";

describe("createOpaqueDocStore", () => {
  it("no renderer registered: parses the metadata envelope, lands in fallback, issues NO ?raw=1 request", async () => {
    const { request, calls } = stubRequest({ [META_PATH]: () => jsonResponse(ENVELOPE) });
    const store = createOpaqueDocStore({ request, rendererFor: withRenderer(undefined) });

    await store.open("ws1", "report.docx");

    expect(store.getState()).toEqual({
      phase: "fallback",
      ws: "ws1",
      path: "report.docx",
      meta: { byteSize: 4, versionId: "V1", contentHash: "h1" },
    });
    expect(calls).toEqual([META_PATH]);
  });

  it("renderer registered: fetches bytes through ?raw=1 and reaches ready with the exact bytes", async () => {
    const { request, calls } = stubRequest({
      [META_PATH]: () => jsonResponse(ENVELOPE),
      [RAW_PATH]: () => new Response(BYTES.slice().buffer as ArrayBuffer, { status: 200 }),
    });
    const store = createOpaqueDocStore({
      request,
      rendererFor: withRenderer(async () => ({ default: RENDERER })),
    });

    await store.open("ws1", "report.docx");
    // The renderer chunk resolves on its own microtask chain.
    await vi.waitFor(() => {
      expect(store.getState().phase).toBe("ready");
    });

    const state = store.getState();
    if (state.phase === "ready") {
      expect(Array.from(state.bytes)).toEqual(Array.from(BYTES));
      expect(state.renderer).toBe(RENDERER);
    }
    expect(calls).toEqual([META_PATH, RAW_PATH]);
  });

  it("metadata HTTP error with an envelope body → meta_failed carrying the envelope", async () => {
    const envelope = {
      code: "not_found",
      action: "not_found",
      message: "No such document.",
      retryable: false,
    };
    const { request } = stubRequest({ [META_PATH]: () => jsonResponse(envelope, 404) });
    const store = createOpaqueDocStore({ request, rendererFor: withRenderer(undefined) });

    await store.open("ws1", "report.docx");

    expect(store.getState()).toMatchObject({
      phase: "meta_failed",
      failure: { kind: "envelope", envelope },
    });
  });

  it("transport throw → meta_failed unreachable; retry re-opens", async () => {
    let attempt = 0;
    const request: DaemonRequest = async (path) => {
      if (path === META_PATH) {
        attempt += 1;
        if (attempt === 1) throw new TypeError("network down");
        return jsonResponse(ENVELOPE);
      }
      throw new TypeError(`no route for ${path}`);
    };
    const store = createOpaqueDocStore({ request, rendererFor: withRenderer(undefined) });

    await store.open("ws1", "report.docx");
    expect(store.getState()).toMatchObject({ phase: "meta_failed", failure: { kind: "unreachable" } });

    store.retry();
    await vi.waitFor(() => {
      expect(store.getState().phase).toBe("fallback");
    });
  });

  it("a 200 body that is NOT the binary envelope → malformed-response, never fallback", async () => {
    const { request } = stubRequest({
      [META_PATH]: () =>
        jsonResponse({ path: "report.docx", content: "surprise text", markers: [], versionId: "V1" }),
    });
    const store = createOpaqueDocStore({ request, rendererFor: withRenderer(undefined) });

    await store.open("ws1", "report.docx");

    expect(store.getState()).toMatchObject({
      phase: "meta_failed",
      failure: { kind: "malformed-response" },
    });
  });

  it("bytes fetch failure → load_error; retry() refetches bytes only and recovers to ready", async () => {
    let rawAttempt = 0;
    const { request, calls } = stubRequest({
      [META_PATH]: () => jsonResponse(ENVELOPE),
      [RAW_PATH]: () => {
        rawAttempt += 1;
        if (rawAttempt === 1) return new Response(null, { status: 500 });
        return new Response(BYTES.slice().buffer as ArrayBuffer, { status: 200 });
      },
    });
    const store = createOpaqueDocStore({
      request,
      rendererFor: withRenderer(async () => ({ default: RENDERER })),
    });

    await store.open("ws1", "report.docx");
    await vi.waitFor(() => {
      expect(store.getState().phase).toBe("load_error");
    });

    store.retry();
    await vi.waitFor(() => {
      expect(store.getState().phase).toBe("ready");
    });
    // Exactly one metadata GET — retry touches only the raw door.
    expect(calls.filter((c) => c === META_PATH)).toHaveLength(1);
    expect(calls.filter((c) => c === RAW_PATH)).toHaveLength(2);
  });

  it("renderer chunk rejection → fallback even though bytes arrived", async () => {
    const { request } = stubRequest({
      [META_PATH]: () => jsonResponse(ENVELOPE),
      [RAW_PATH]: () => new Response(BYTES.slice().buffer as ArrayBuffer, { status: 200 }),
    });
    const store = createOpaqueDocStore({
      request,
      rendererFor: withRenderer(async () => {
        throw new Error("chunk 404");
      }),
    });

    await store.open("ws1", "report.docx");
    await vi.waitFor(() => {
      expect(store.getState().phase).toBe("fallback");
    });
  });

  it("renderFailed() collapses ready → fallback", async () => {
    const { request } = stubRequest({
      [META_PATH]: () => jsonResponse(ENVELOPE),
      [RAW_PATH]: () => new Response(BYTES.slice().buffer as ArrayBuffer, { status: 200 }),
    });
    const store = createOpaqueDocStore({
      request,
      rendererFor: withRenderer(async () => ({ default: RENDERER })),
    });
    await store.open("ws1", "report.docx");
    await vi.waitFor(() => {
      expect(store.getState().phase).toBe("ready");
    });

    store.renderFailed();
    expect(store.getState().phase).toBe("fallback");
  });

  it("a superseded open never clobbers the newer one (stale-drop)", async () => {
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const request: DaemonRequest = async (path) => {
      if (path === "/v1/workspaces/ws1/docs/slow.docx") {
        await firstGate;
        return jsonResponse({ ...ENVELOPE, path: "slow.docx", byteSize: 99 });
      }
      if (path === "/v1/workspaces/ws1/docs/fast.docx") {
        return jsonResponse({ ...ENVELOPE, path: "fast.docx" });
      }
      throw new TypeError(`no route for ${path}`);
    };
    const store = createOpaqueDocStore({ request, rendererFor: withRenderer(undefined) });

    const first = store.open("ws1", "slow.docx");
    const second = store.open("ws1", "fast.docx");
    await second;
    releaseFirst();
    await first;

    expect(store.getState()).toMatchObject({ phase: "fallback", path: "fast.docx" });
  });
});
