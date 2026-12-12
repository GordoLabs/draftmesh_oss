// @vitest-environment node
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeSaveBody, GZIP_SAVE_THRESHOLD_BYTES } from "../src/workspaces/gzip-save";
import type { SaveTrigger } from "../src/workspaces/doc-save-store";
import { createConnectionStore } from "../src/connection/connection-store";
import { stubProvider, TOKEN } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

const largeJson = JSON.stringify({
  content: "# Notes\nCafé 😀 漢字\n<!-- @draftmesh{\"id\":\"m1\"} -->\n".repeat(1500),
  baseVersionId: "original-base",
});

describe("save request gzip encoding", () => {
  it.each(["manual", "auto"] as const)("round-trips the exact JSON for %s saves", async (trigger) => {
    const encoded = await encodeSaveBody(largeJson, { documentSaveGzip: true, trigger });
    expect(encoded.headers).toEqual({ "Content-Type": "application/json", "Content-Encoding": "gzip" });
    expect(encoded.body).toBeInstanceOf(Uint8Array);
    if (typeof encoded.body === "string") throw new Error("expected compressed bytes");
    expect(encoded.body.buffer).toBeInstanceOf(ArrayBuffer);
    expect(encoded.body.byteLength).toBeLessThan(new TextEncoder().encode(largeJson).byteLength);
    expect(gunzipSync(encoded.body).toString("utf8")).toBe(largeJson);
  });

  it("leaves an envelope at exactly 32 KiB uncompressed", async () => {
    const json = JSON.stringify({ content: "" });
    const boundary = JSON.stringify({ content: "a".repeat(GZIP_SAVE_THRESHOLD_BYTES - json.length) });
    expect(new TextEncoder().encode(boundary).byteLength).toBe(GZIP_SAVE_THRESHOLD_BYTES);
    expect(await encodeSaveBody(boundary, { documentSaveGzip: true })).toEqual({
      body: boundary, headers: { "Content-Type": "application/json" },
    });
    const overBoundary = await encodeSaveBody(`${boundary} `, { documentSaveGzip: true });
    expect(overBoundary.headers["Content-Encoding"]).toBe("gzip");
  });

  it("uses UTF-8 byte length rather than JavaScript string length", async () => {
    const json = JSON.stringify({ content: "漢".repeat(12000) });
    expect(json.length).toBeLessThan(GZIP_SAVE_THRESHOLD_BYTES);
    expect((await encodeSaveBody(json, { documentSaveGzip: true })).headers["Content-Encoding"]).toBe("gzip");
  });

  it.each([undefined, false])("requires an explicit host capability (%s)", async (documentSaveGzip) => {
    const construct = vi.fn();
    vi.stubGlobal("CompressionStream", construct);
    expect((await encodeSaveBody(largeJson, { documentSaveGzip })).body).toBe(largeJson);
    expect(construct).not.toHaveBeenCalled();
  });

  it.each(["blur", "surface_switch", "navigate", "hidden", "beforeunload", "combine"] satisfies SaveTrigger[])(
    "does not start compression for %s", async (trigger) => {
      const construct = vi.fn();
      vi.stubGlobal("CompressionStream", construct);
      expect((await encodeSaveBody(largeJson, { documentSaveGzip: true, trigger })).body).toBe(largeJson);
      expect(construct).not.toHaveBeenCalled();
    }
  );

  it("falls back when CompressionStream is unavailable", async () => {
    vi.stubGlobal("CompressionStream", undefined);
    expect((await encodeSaveBody(largeJson, { documentSaveGzip: true })).body).toBe(largeJson);
  });

  it("falls back on compression construction failure", async () => {
    vi.stubGlobal("CompressionStream", class {
      constructor() { throw new Error("unsupported compression"); }
    });
    expect((await encodeSaveBody(largeJson, { documentSaveGzip: true })).body).toBe(largeJson);
  });

  it("falls back on asynchronous compression failure", async () => {
    vi.stubGlobal("CompressionStream", class {
      constructor() {
        return new TransformStream({ transform() { throw new Error("compression failed"); } });
      }
    });
    expect((await encodeSaveBody(largeJson, { documentSaveGzip: true })).body).toBe(largeJson);
  });

  it("uses plain JSON when compression does not reduce size", async () => {
    vi.stubGlobal("CompressionStream", class {
      constructor() {
        return new TransformStream({ transform(chunk, controller) { controller.enqueue(chunk); } });
      }
    });
    expect(await encodeSaveBody(largeJson, { documentSaveGzip: true })).toEqual({
      body: largeJson, headers: { "Content-Type": "application/json" },
    });
  });

  it("does not start compression after cancellation", async () => {
    const construct = vi.fn();
    vi.stubGlobal("CompressionStream", construct);
    const controller = new AbortController();
    controller.abort();
    expect((await encodeSaveBody(largeJson, { documentSaveGzip: true, signal: controller.signal })).body).toBe(largeJson);
    expect(construct).not.toHaveBeenCalled();
  });

  it("settles safely when cancellation occurs while compressing", async () => {
    const controller = new AbortController();
    const result = encodeSaveBody(largeJson, { documentSaveGzip: true, signal: controller.signal });
    controller.abort();
    expect((await result).body).toBe(largeJson);
  });

  it.each([undefined, false, true, "true", {}])("negotiates only literal true from host info (%s)", async (wire) => {
    const store = createConnectionStore({
      discovery: stubProvider({ port: 8080, token: TOKEN, sameOrigin: true }),
      fetchFn: (async () => Response.json({
        version: "0.1.0", engine: {}, apiVersion: "1", deviceId: "device-1", documentSaveGzip: wire,
      })) as typeof fetch,
    });
    await store.connect();
    const state = store.getState();
    expect(state.status).toBe("connected");
    if (state.status !== "connected") throw new Error("expected connection");
    expect(state.info.documentSaveGzip).toBe(wire === true ? true : undefined);
  });

  it("forwards compressed bytes and encoding through the authenticated request capability", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({
      version: "0.1.0", engine: {}, apiVersion: "1", deviceId: "device-1", documentSaveGzip: true,
    }));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 8080, token: TOKEN, sameOrigin: true }), fetchFn,
    });
    await store.connect();
    const state = store.getState();
    if (state.status !== "connected") throw new Error("expected connection");
    const encoded = await encodeSaveBody(largeJson, { documentSaveGzip: state.info.documentSaveGzip });
    await state.request("/v1/workspaces/ws/docs/a.md", {
      method: "PUT", headers: encoded.headers, body: encoded.body as string,
    });
    const sent = fetchFn.mock.calls.at(-1)?.[1];
    expect(sent?.body).toBe(encoded.body);
    expect(new Headers(sent?.headers).get("content-encoding")).toBe("gzip");
    expect(new Headers(sent?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  });
});
