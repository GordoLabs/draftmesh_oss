/**
 * The cloud host's OTel export module (#897). Every pipeline runs against the
 * SDK's in-memory exporters; nothing here opens a socket.
 *
 * Lives under apps/daemon/test (not test/daemon) because the @opentelemetry
 * packages are dependencies of @draftmesh/daemon only, and pnpm does not
 * hoist them to the root where test/ resolves from.
 */
import { afterEach, describe, expect, it } from "vitest";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  type MetricData,
} from "@opentelemetry/sdk-metrics";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { hostname } from "node:os";
import { SeverityNumber, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { increment, registerCounterSink, reset } from "@draftmesh/platform/obs/metrics";
import {
  _resetForTests,
  _setClockForTests,
  createOtelAlertSink,
  forceFlushOtel,
  noteServerError,
  observeHealthSample,
  observeVersionStoreBytes,
  otelEnabled,
  recordRequestEnd,
  shutdownOtel,
  startOtel,
} from "../src/obs/otel.js";

interface Harness {
  spans: InMemorySpanExporter;
  metrics: InMemoryMetricExporter;
  logs: InMemoryLogRecordExporter;
}

function start(instanceId?: string): Harness {
  const h: Harness = {
    spans: new InMemorySpanExporter(),
    metrics: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    logs: new InMemoryLogRecordExporter(),
  };
  startOtel({
    endpoint: "http://127.0.0.1:1",
    envName: "test",
    serviceVersion: "9.9.9",
    ...(instanceId !== undefined ? { instanceId } : {}),
    exporters: { traceExporter: h.spans, metricExporter: h.metrics, logExporter: h.logs },
  });
  return h;
}

/** Latest exported data for one instrument name. */
function metric(h: Harness, name: string): MetricData | undefined {
  const exports = h.metrics.getMetrics();
  for (let i = exports.length - 1; i >= 0; i--) {
    for (const scope of exports[i]?.scopeMetrics ?? []) {
      const m = scope.metrics.find((x) => x.descriptor.name === name);
      if (m !== undefined) return m;
    }
  }
  return undefined;
}

afterEach(async () => {
  await _resetForTests();
  delete process.env.DRAFTMESH_ALERT_5XX_SPIKE;
  delete process.env.DRAFTMESH_ALERT_5XX_WINDOW_MS;
  reset();
});

function exerciseNoOps(): void {
  expect(() => {
    recordRequestEnd({
      requestId: "r0",
      method: "GET",
      route: "/v1/x",
      status: 500,
      startTimeMs: Date.now(),
      durationMs: 1,
      hostKind: "cloud",
    });
    observeHealthSample({ rss_bytes: 1 });
    observeVersionStoreBytes({ versionBytes: 1 });
    noteServerError();
    createOtelAlertSink().raise({ alert: "a", severity: "page", count: 1 });
  }).not.toThrow();
}

describe("otel module (#897)", () => {
  it("(a) is off and every hook is a no-op before startOtel", async () => {
    expect(otelEnabled()).toBe(false);
    exerciseNoOps();
    await expect(forceFlushOtel()).resolves.toBeUndefined();
    await expect(shutdownOtel()).resolves.toBeUndefined();
    expect(otelEnabled()).toBe(false);
  });

  it("(b) a request becomes a SERVER span with ids, and a histogram point without them", async () => {
    const h = start();
    expect(otelEnabled()).toBe(true);
    const t0 = Date.UTC(2026, 9, 5, 12, 0, 0);
    recordRequestEnd({
      requestId: "req-1",
      method: "GET",
      route: "/v1/workspaces/:ws/docs/*",
      status: 200,
      startTimeMs: t0,
      durationMs: 25,
      hostKind: "cloud",
      tenantId: "tenant-A",
      principalId: "principal-A",
      wsId: "ws-A",
    });
    recordRequestEnd({
      requestId: "req-2",
      method: "POST",
      route: "/v1/x",
      status: "aborted",
      startTimeMs: t0,
      durationMs: 5,
      hostKind: "cloud",
      tenantId: null,
      principalId: null,
    });
    recordRequestEnd({
      requestId: "req-3",
      method: "GET",
      route: "/v1/y",
      status: 503,
      startTimeMs: t0,
      durationMs: 2,
      hostKind: "local",
    });
    await forceFlushOtel();

    const spans = h.spans.getFinishedSpans();
    expect(spans.map((s) => s.name)).toEqual([
      "GET /v1/workspaces/:ws/docs/*",
      "POST /v1/x",
      "GET /v1/y",
    ]);
    const [ok, aborted, failed] = spans;
    expect(ok?.kind).toBe(SpanKind.SERVER);
    expect(ok?.attributes).toEqual({
      "http.request.method": "GET",
      "http.route": "/v1/workspaces/:ws/docs/*",
      "http.response.status_code": 200,
      "draftmesh.request_id": "req-1",
      "draftmesh.host_kind": "cloud",
      "draftmesh.ws": "ws-A",
      "draftmesh.tenant_id": "tenant-A",
      "draftmesh.principal_id": "principal-A",
    });
    // Explicit start/end times: 25 ms span starting at t0.
    expect(ok?.startTime).toEqual([Math.floor(t0 / 1000), (t0 % 1000) * 1e6]);
    expect(ok?.duration).toEqual([0, 25e6]);
    expect(ok?.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(ok?.resource.attributes).toMatchObject({
      "service.name": "draftmesh-cloud",
      "service.version": "9.9.9",
      "deployment.environment": "test",
      // #1617: defaults to the host name (the container id in a container).
      "service.instance.id": hostname(),
    });

    expect(aborted?.attributes["draftmesh.aborted"]).toBe(true);
    expect(aborted?.attributes).not.toHaveProperty("http.response.status_code");
    expect(aborted?.attributes).not.toHaveProperty("draftmesh.tenant_id");
    expect(aborted?.attributes).not.toHaveProperty("draftmesh.principal_id");
    expect(failed?.status.code).toBe(SpanStatusCode.ERROR);

    const hist = metric(h, "http.server.duration");
    expect(hist?.descriptor.unit).toBe("ms");
    const points = hist?.dataPoints ?? [];
    expect(points).toHaveLength(3);
    for (const p of points) {
      expect(Object.keys(p.attributes).sort()).toEqual(
        ["draftmesh.host_kind", "http.response.status_code", "http.route"].sort()
      );
    }
    expect(points.map((p) => p.attributes["http.response.status_code"]).sort()).toEqual(
      [200, 503, "aborted"].sort()
    );
  });

  it("(b2) an MCP call names its method and tool on the span and on its own histogram (#1003)", async () => {
    const h = start();
    const t0 = Date.UTC(2026, 9, 18, 12, 0, 0);
    recordRequestEnd({
      requestId: "mcp-1",
      method: "POST",
      route: "/mcp",
      status: 200,
      startTimeMs: t0,
      durationMs: 40,
      hostKind: "cloud",
      mcp: { method: "tools/call", tool: "read_doc" },
    });
    recordRequestEnd({
      requestId: "mcp-2",
      method: "POST",
      route: "/mcp",
      status: 202,
      startTimeMs: t0,
      durationMs: 3,
      hostKind: "cloud",
      mcp: { method: "notifications/initialized" },
    });
    // A refused request never reached the server: no MCP point at all.
    recordRequestEnd({
      requestId: "mcp-3",
      method: "POST",
      route: "/mcp",
      status: 401,
      startTimeMs: t0,
      durationMs: 1,
      hostKind: "cloud",
    });
    await forceFlushOtel();

    const [call, note, refused] = h.spans.getFinishedSpans();
    expect(call?.attributes).toMatchObject({ "mcp.method": "tools/call", "mcp.tool": "read_doc" });
    expect(note?.attributes["mcp.method"]).toBe("notifications/initialized");
    expect(note?.attributes).not.toHaveProperty("mcp.tool");
    expect(refused?.attributes).not.toHaveProperty("mcp.method");

    const hist = metric(h, "draftmesh.mcp.call.duration");
    expect(hist?.descriptor.unit).toBe("ms");
    const points = hist?.dataPoints ?? [];
    expect(points.map((p) => p.attributes)).toEqual(
      expect.arrayContaining([
        {
          "mcp.method": "tools/call",
          "mcp.tool": "read_doc",
          "http.response.status_code": 200,
          "draftmesh.host_kind": "cloud",
        },
        { "mcp.method": "notifications/initialized", "http.response.status_code": 202, "draftmesh.host_kind": "cloud" },
      ])
    );
    expect(points).toHaveLength(2);
    // The route histogram still counts all three, with its labels unchanged.
    expect(metric(h, "http.server.duration")?.dataPoints.length).toBe(3);
  });

  it("(b3) service.instance.id tells replicas apart on spans, metrics and logs; an override wins (#1617)", async () => {
    const h = start("replica-7");
    recordRequestEnd({
      requestId: "r1",
      method: "GET",
      route: "/v1/x",
      status: 200,
      startTimeMs: Date.now(),
      durationMs: 1,
      hostKind: "cloud",
    });
    observeHealthSample({ rss_bytes: 1024 });
    createOtelAlertSink().raise({ alert: "a", severity: "warn", count: 1 });
    await forceFlushOtel();

    expect(h.spans.getFinishedSpans()[0]?.resource.attributes["service.instance.id"]).toBe(
      "replica-7",
    );
    const exported = h.metrics.getMetrics();
    expect(exported.length).toBeGreaterThan(0);
    for (const rm of exported) {
      expect(rm.resource.attributes["service.instance.id"]).toBe("replica-7");
    }
    expect(metric(h, "draftmesh.process.rss_bytes")).toBeDefined();
    const logs = h.logs.getFinishedLogRecords();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0]?.resource.attributes["service.instance.id"]).toBe("replica-7");
  });

  it("(c) counters bridge to OTel counters with tags as attributes; identity tags are dropped", async () => {
    const h = start();
    increment("x", { k: "v" });
    increment("x", { k: "v" });
    increment("y.count", { tenantId: "t-1", kind: "k" });

    // A throwing sink alongside the bridge never breaks increment.
    const unregister = registerCounterSink(() => {
      throw new Error("boom");
    });
    expect(() => increment("x", { k: "v" })).not.toThrow();
    unregister();

    await forceFlushOtel();
    const x = metric(h, "x");
    expect(x?.dataPoints).toHaveLength(1);
    expect(x?.dataPoints[0]?.attributes).toEqual({ k: "v" });
    expect(x?.dataPoints[0]?.value).toBe(3);
    expect(metric(h, "y.count")?.dataPoints[0]?.attributes).toEqual({ kind: "k" });
  });

  it("(c2) every lost-audit-row counter also moves an attribute-less alerting counter that starts at 0 (#1081)", async () => {
    const h = start();
    // The zero is exported on start, before any failure: an increase() over
    // the series then counts the first failure instead of reading a series
    // born at 1 as flat.
    await forceFlushOtel();
    const atStart = metric(h, "draftmesh.audit.write_failures");
    expect(atStart?.dataPoints).toHaveLength(1);
    expect(atStart?.dataPoints[0]?.value).toBe(0);
    expect(atStart?.dataPoints[0]?.attributes).toEqual({});
    expect(metric(h, "audit.write_failed")).toBeUndefined();

    increment("audit.write_failed");
    increment("audit.write_failed", { action: "doc.read" });
    increment("audit.write_failed", { action: "doc.merge", tenantId: "t-1" });
    increment("replica.audit.error");
    increment("auth.login.audit_failed");
    increment("audit.other");
    increment("audit.decision_tap_failed", { reason: "pass" });
    await forceFlushOtel();

    const alerting = metric(h, "draftmesh.audit.write_failures");
    expect(alerting?.dataPoints).toHaveLength(1);
    expect(alerting?.dataPoints[0]?.value).toBe(5);
    expect(alerting?.dataPoints[0]?.attributes).toEqual({});
    // The tagged source counter keeps its per-action breakdown for triage.
    expect(metric(h, "audit.write_failed")?.dataPoints).toHaveLength(3);
  });

  it("(d) health samples feed the observable gauges", async () => {
    const h = start();
    observeHealthSample({
      loop_delay_p50_ms: 1.5,
      loop_delay_max_ms: 12,
      rss_bytes: 1000,
      heap_used_bytes: 500,
      external_bytes: 40,
      array_buffers_bytes: 30,
      repo_volume_free_bytes: 9000,
      repo_volume_free_inodes: 77,
      uptime_s: 60,
      in_flight: 2,
    });
    await forceFlushOtel();
    const value = (name: string): unknown => metric(h, name)?.dataPoints[0]?.value;
    expect(value("draftmesh.loop_delay_p50_ms")).toBe(1.5);
    expect(value("draftmesh.loop_delay_max_ms")).toBe(12);
    expect(value("draftmesh.process.rss_bytes")).toBe(1000);
    expect(value("draftmesh.process.heap_used_bytes")).toBe(500);
    expect(value("draftmesh.process.external_bytes")).toBe(40);
    expect(value("draftmesh.process.array_buffers_bytes")).toBe(30);
    expect(value("draftmesh.repo_volume.free_bytes")).toBe(9000);
    expect(value("draftmesh.repo_volume.free_inodes")).toBe(77);
    expect(value("draftmesh.process.uptime_s")).toBe(60);
    expect(value("draftmesh.requests.in_flight")).toBe(2);
  });

  it("(d2) the version store's byte figures are gauges with no identity attribute (Phase 4 U10.2)", async () => {
    const h = start();
    await forceFlushOtel();
    // Nothing measured yet: no point, rather than a misleading zero.
    expect(metric(h, "draftmesh.version_store.version_bytes")?.dataPoints ?? []).toHaveLength(0);
    observeVersionStoreBytes({ versionBytes: 1009, blobBytes: 1008, liveBytes: 1001, maxTenantVersionBytes: 1000 });
    await forceFlushOtel();
    const point = (name: string) => metric(h, name)?.dataPoints[0];
    expect(point("draftmesh.version_store.version_bytes")?.value).toBe(1009);
    expect(point("draftmesh.version_store.blob_bytes")?.value).toBe(1008);
    expect(point("draftmesh.version_store.live_bytes")?.value).toBe(1001);
    expect(point("draftmesh.version_store.tenant_version_bytes_max")?.value).toBe(1000);
    expect(point("draftmesh.version_store.version_bytes")?.attributes).toEqual({});
  });

  it("(e) alerts become log records; the 5xx spike pages exactly once", async () => {
    process.env.DRAFTMESH_ALERT_5XX_SPIKE = "3";
    const h = start();
    createOtelAlertSink().raise({ alert: "a", severity: "page", count: 3 });
    createOtelAlertSink().raise({ alert: "w", severity: "warn", count: 1 });
    await forceFlushOtel();

    const records = h.logs.getFinishedLogRecords();
    expect(records).toHaveLength(2);
    expect(records[0]?.body).toBe("ops.alert a");
    expect(records[0]?.severityNumber).toBe(SeverityNumber.ERROR);
    expect(records[0]?.attributes).toEqual({
      "draftmesh.alert": "a",
      "draftmesh.alert_severity": "page",
      "draftmesh.alert_count": 3,
    });
    expect(records[1]?.severityNumber).toBe(SeverityNumber.WARN);

    h.logs.reset();
    for (let i = 0; i < 5; i++) noteServerError();
    await forceFlushOtel();
    const pages = h.logs.getFinishedLogRecords();
    expect(pages).toHaveLength(1);
    expect(pages[0]?.body).toBe("ops.alert server_error.spike");
    expect(pages[0]?.severityNumber).toBe(SeverityNumber.ERROR);
    expect(pages[0]?.attributes["draftmesh.alert_count"]).toBe(3);
  });

  it("(f) shutdownOtel turns everything back off; startOtel is idempotent while on", async () => {
    const h = start();
    // A second start is a no-op, not a second pipeline.
    startOtel({ endpoint: "http://127.0.0.1:2", envName: "other" });
    recordRequestEnd({
      requestId: "r",
      method: "GET",
      route: "/v1/z",
      status: 200,
      startTimeMs: Date.now(),
      durationMs: 1,
      hostKind: "cloud",
    });
    await shutdownOtel();
    expect(h.spans.getFinishedSpans()).toHaveLength(0); // exporter shut down clears it
    expect(otelEnabled()).toBe(false);
    exerciseNoOps();
    // The bridge is unregistered: increment works and nothing is exported.
    expect(() => increment("after.shutdown")).not.toThrow();

    // And it can start again after a shutdown.
    const h2 = start();
    expect(otelEnabled()).toBe(true);
    recordRequestEnd({
      requestId: "r2",
      method: "GET",
      route: "/v1/z",
      status: 200,
      startTimeMs: Date.now(),
      durationMs: 1,
      hostKind: "cloud",
    });
    await forceFlushOtel();
    expect(h2.spans.getFinishedSpans().map((s) => s.attributes["draftmesh.request_id"])).toEqual([
      "r2",
    ]);
  });

  it("(g) the shutdown health sample is exported by the final collect", async () => {
    const h = start();
    observeHealthSample({ rss_bytes: 123 });
    await shutdownOtel();
    const exports = h.metrics.getMetrics();
    const last = exports[exports.length - 1];
    const rss = last?.scopeMetrics
      .flatMap((sm) => sm.metrics)
      .find((m) => m.descriptor.name === "draftmesh.process.rss_bytes");
    expect(rss?.dataPoints[0]?.value).toBe(123);
  });

  describe("(h) windowed 5xx spike (default 50 per 300000 ms)", () => {
    let t = 0;
    const pages = async (h: Harness): Promise<number> => {
      await forceFlushOtel();
      return h.logs
        .getFinishedLogRecords()
        .filter((r) => r.body === "ops.alert server_error.spike").length;
    };

    it("49 errors spread over two windows never page; a slow trickle never pages", async () => {
      t = 1_000_000;
      _setClockForTests(() => t);
      const h = start();
      for (let i = 0; i < 49; i++) {
        noteServerError();
        t += 10_000; // 49 errors across 490 s: never more than 30 in any 300 s window
      }
      expect(await pages(h)).toBe(0);
      // Trickle: 2/day for 30 days.
      for (let i = 0; i < 60; i++) {
        noteServerError();
        t += 12 * 3_600_000;
      }
      expect(await pages(h)).toBe(0);
    });

    it("50 errors inside one window page exactly once; a sustained burst does not re-page within the window", async () => {
      t = 1_000_000;
      _setClockForTests(() => t);
      const h = start();
      for (let i = 0; i < 50; i++) {
        noteServerError();
        t += 1_000;
      }
      expect(await pages(h)).toBe(1);
      const rec = h.logs.getFinishedLogRecords()[0];
      expect(rec?.attributes["draftmesh.alert_count"]).toBe(50);
      for (let i = 0; i < 100; i++) noteServerError(); // same instant, still inside the window
      expect(await pages(h)).toBe(1);
    });

    it("after the window elapses, another 50 page again", async () => {
      t = 1_000_000;
      _setClockForTests(() => t);
      const h = start();
      for (let i = 0; i < 50; i++) noteServerError();
      expect(await pages(h)).toBe(1);
      t += 300_001;
      for (let i = 0; i < 50; i++) noteServerError();
      expect(await pages(h)).toBe(2);
    });

    it("honours DRAFTMESH_ALERT_5XX_WINDOW_MS", async () => {
      process.env.DRAFTMESH_ALERT_5XX_SPIKE = "3";
      process.env.DRAFTMESH_ALERT_5XX_WINDOW_MS = "1000";
      t = 0;
      _setClockForTests(() => t);
      const h = start();
      for (let i = 0; i < 6; i++) {
        noteServerError();
        t += 600; // at most 2 within any 1000 ms window
      }
      expect(await pages(h)).toBe(0);
      noteServerError();
      noteServerError();
      noteServerError();
      expect(await pages(h)).toBe(1);
    });
  });
});
