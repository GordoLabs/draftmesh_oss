// @vitest-environment jsdom
//
// The lifecycle half of the exporter's flush triggers. Separated from
// diagnostics-exporter.test.ts because those cases assert the node-environment
// guards (no document/window) that these need present.

import { describe, it, expect, afterEach } from "vitest";
import { createDiagnosticsExporter } from "../src/connection/diagnostics-exporter";
import type { DaemonRequest } from "../src/connection/connection-store";

function capturing(): { request: DaemonRequest; posts: number } {
  const state = { posts: 0 };
  const request: DaemonRequest = () => {
    state.posts += 1;
    return Promise.resolve(new Response(null, { status: 204 }));
  };
  return {
    request,
    get posts() {
      return state.posts;
    },
  };
}

/** Drive visibilityState, which jsdom exposes as a read-only getter. */
function setVisibility(value: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => value,
  });
}

const disposers: Array<() => void> = [];
afterEach(() => {
  while (disposers.length > 0) disposers.pop()?.();
  setVisibility("visible");
});

describe("diagnostics exporter — page lifecycle flushes", () => {
  it("flushes when the page becomes hidden", async () => {
    const sink = capturing();
    // A long interval, so only the lifecycle edge can explain a delivery.
    const exporter = createDiagnosticsExporter({ flushIntervalMs: 10 * 60 * 1000 });
    disposers.push(() => exporter.dispose());
    exporter.bind(sink.request);
    exporter.emit("web.connect.attempt");

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    await Promise.resolve();

    expect(sink.posts).toBe(1);
  });

  it("does NOT flush when the page merely becomes visible again", async () => {
    const sink = capturing();
    const exporter = createDiagnosticsExporter({ flushIntervalMs: 10 * 60 * 1000 });
    disposers.push(() => exporter.dispose());
    exporter.bind(sink.request);
    exporter.emit("web.connect.attempt");

    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    await Promise.resolve();

    expect(sink.posts).toBe(0);
  });

  it("flushes on pagehide", async () => {
    const sink = capturing();
    const exporter = createDiagnosticsExporter({ flushIntervalMs: 10 * 60 * 1000 });
    disposers.push(() => exporter.dispose());
    exporter.bind(sink.request);
    exporter.emit("web.connect.attempt");

    window.dispatchEvent(new Event("pagehide"));
    await Promise.resolve();
    await Promise.resolve();

    expect(sink.posts).toBe(1);
  });

  it("dispose() removes both listeners", async () => {
    const sink = capturing();
    const exporter = createDiagnosticsExporter({ flushIntervalMs: 10 * 60 * 1000 });
    exporter.bind(sink.request);
    exporter.emit("web.connect.attempt");

    exporter.dispose();

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
    await Promise.resolve();
    await Promise.resolve();

    expect(sink.posts).toBe(0);
  });
});
