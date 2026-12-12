// @vitest-environment node
// The #141 D3 state machine, pure — every transition, including the fallback
// discipline: NETWORK failures fetching bytes get "load_error" + retry, while
// every RENDERER-side failure (no entry, chunk rejected, render threw)
// collapses to the identical "fallback" (INV-4), and no byte fetch is even
// modelled for a doc with no registry entry (INV-5 — the store test pins the
// fetch side).

import { describe, expect, it } from "vitest";
import {
  reduceOpaqueView,
  type OpaqueDocMeta,
  type OpaqueViewState,
} from "../../src/viewer/opaque-doc-store";
import type { OpaqueRendererComponent } from "../../src/viewer/renderer-registry";

const META: OpaqueDocMeta = { byteSize: 1234, versionId: "V1", contentHash: "h1" };
const RENDERER = (() => null) as unknown as OpaqueRendererComponent;
const BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

const IDLE: OpaqueViewState = { phase: "idle" };

function opened(): OpaqueViewState {
  return reduceOpaqueView(IDLE, { type: "open", ws: "ws1", path: "report.docx" });
}

function loading(): OpaqueViewState {
  return reduceOpaqueView(opened(), { type: "meta_loaded", meta: META, rendererRegistered: true });
}

describe("reduceOpaqueView", () => {
  it("open → meta_loading from any state", () => {
    expect(opened()).toEqual({ phase: "meta_loading", ws: "ws1", path: "report.docx" });
    const fromReady = reduceOpaqueView(
      { phase: "ready", ws: "w", path: "p.docx", meta: META, bytes: BYTES, renderer: RENDERER },
      { type: "open", ws: "ws2", path: "b.xlsx" }
    );
    expect(fromReady).toEqual({ phase: "meta_loading", ws: "ws2", path: "b.xlsx" });
  });

  it("meta_loading + meta_failed → meta_failed with the failure", () => {
    const next = reduceOpaqueView(opened(), {
      type: "meta_failed",
      failure: { kind: "unreachable" },
    });
    expect(next).toEqual({
      phase: "meta_failed",
      ws: "ws1",
      path: "report.docx",
      failure: { kind: "unreachable" },
    });
  });

  it("meta_loaded with NO registry entry → fallback (no preview_loading, ever)", () => {
    const next = reduceOpaqueView(opened(), {
      type: "meta_loaded",
      meta: META,
      rendererRegistered: false,
    });
    expect(next).toEqual({ phase: "fallback", ws: "ws1", path: "report.docx", meta: META });
  });

  it("meta_loaded with a registry entry → preview_loading with neither half resolved", () => {
    expect(loading()).toEqual({
      phase: "preview_loading",
      ws: "ws1",
      path: "report.docx",
      meta: META,
      bytes: null,
      renderer: null,
    });
  });

  it("bytes then renderer → ready (either order)", () => {
    const bytesFirst = reduceOpaqueView(
      reduceOpaqueView(loading(), { type: "bytes_loaded", bytes: BYTES }),
      { type: "renderer_loaded", renderer: RENDERER }
    );
    expect(bytesFirst.phase).toBe("ready");

    const rendererFirst = reduceOpaqueView(
      reduceOpaqueView(loading(), { type: "renderer_loaded", renderer: RENDERER }),
      { type: "bytes_loaded", bytes: BYTES }
    );
    expect(rendererFirst.phase).toBe("ready");
    if (rendererFirst.phase === "ready") {
      expect(rendererFirst.bytes).toBe(BYTES);
      expect(rendererFirst.renderer).toBe(RENDERER);
    }
  });

  it("bytes fetch failure → load_error (transient: retry offered), keeping a loaded renderer", () => {
    const withRenderer = reduceOpaqueView(loading(), { type: "renderer_loaded", renderer: RENDERER });
    const next = reduceOpaqueView(withRenderer, { type: "bytes_failed" });
    expect(next).toEqual({
      phase: "load_error",
      ws: "ws1",
      path: "report.docx",
      meta: META,
      renderer: RENDERER,
    });
  });

  it("chunk-load rejection → fallback, not an error state", () => {
    const next = reduceOpaqueView(loading(), { type: "renderer_failed" });
    expect(next).toEqual({ phase: "fallback", ws: "ws1", path: "report.docx", meta: META });
  });

  it("render throw from ready → fallback (identical to the other renderer-side failures)", () => {
    const ready = reduceOpaqueView(
      reduceOpaqueView(loading(), { type: "bytes_loaded", bytes: BYTES }),
      { type: "renderer_loaded", renderer: RENDERER }
    );
    const next = reduceOpaqueView(ready, { type: "render_failed" });
    expect(next).toEqual({ phase: "fallback", ws: "ws1", path: "report.docx", meta: META });
  });

  it("load_error + retry_bytes → preview_loading keeping the renderer", () => {
    const err = reduceOpaqueView(
      reduceOpaqueView(loading(), { type: "renderer_loaded", renderer: RENDERER }),
      { type: "bytes_failed" }
    );
    const next = reduceOpaqueView(err, { type: "retry_bytes" });
    expect(next).toEqual({
      phase: "preview_loading",
      ws: "ws1",
      path: "report.docx",
      meta: META,
      bytes: null,
      renderer: RENDERER,
    });
  });

  it("load_error: a late chunk rejection still collapses to fallback; a late load is kept", () => {
    const err = reduceOpaqueView(reduceOpaqueView(loading(), { type: "bytes_failed" }), {
      type: "renderer_failed",
    });
    expect(err.phase).toBe("fallback");

    const errKept = reduceOpaqueView(reduceOpaqueView(loading(), { type: "bytes_failed" }), {
      type: "renderer_loaded",
      renderer: RENDERER,
    });
    expect(errKept).toMatchObject({ phase: "load_error", renderer: RENDERER });
  });

  it("unknown state/event combinations leave the state untouched", () => {
    const fallback = reduceOpaqueView(opened(), {
      type: "meta_loaded",
      meta: META,
      rendererRegistered: false,
    });
    expect(reduceOpaqueView(fallback, { type: "bytes_loaded", bytes: BYTES })).toBe(fallback);
    expect(reduceOpaqueView(IDLE, { type: "bytes_failed" })).toBe(IDLE);
    expect(reduceOpaqueView(opened(), { type: "render_failed" })).toEqual(opened());
  });
});
