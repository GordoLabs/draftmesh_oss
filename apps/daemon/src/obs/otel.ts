// ---------------------------------------------------------------------------
// OpenTelemetry export for the cloud host (issue #897, ops-monitoring phase 0).
//
// The daemon's diagnostics ring explains one process to whoever asks it; this
// module pushes the same signals OUT, over OTLP/HTTP, to a collector sidecar
// (Grafana Alloy) so an external ops stack can see request latency, counters,
// alerts and process health without polling the daemon.
//
// Deliberately small and bundle-safe: no sdk-node, no auto-instrumentation
// (both drag require-in-the-middle into the esbuild image), no context manager.
// Request spans are built after the fact from the request record's own start
// time and duration, so nothing here needs AsyncLocalStorage.
//
// Everything is a no-op until `startOtel` runs — the local daemon never calls
// it, so the hooks wired into shared code (the health sampler's `onSample`,
// the request-record path) cost one boolean check there.
//
// Cardinality rule: tenant, principal and workspace ids are SPAN attributes
// only. They never appear on a metric — not on the request histogram, and the
// counter bridge strips identity-shaped tag keys before forwarding.
// ---------------------------------------------------------------------------

import {
  ROOT_CONTEXT,
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  logs,
  metrics,
  propagation,
  trace,
  type Attributes,
  type Counter,
  type Histogram,
  type Logger,
  type Meter,
  type Tracer,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  TracerProvider,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from "@opentelemetry/sdk-metrics";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type LogRecordExporter,
} from "@opentelemetry/sdk-logs";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { hostname } from "node:os";
import {
  ATTR_SERVICE_INSTANCE_ID,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import { registerCounterSink } from "@draftmesh/platform/obs/metrics";
import type { PhaseRecord, PhaseTotal } from "@draftmesh/platform/obs/request-phases";

/** One operational alert: a named condition, how loud, and how many events tripped it. */
export interface OpsAlert {
  alert: string;
  severity: "page" | "warn";
  count: number;
}

/** Where alerts go. The OTel sink below is the only one this server installs. */
export interface OpsAlertSink {
  raise(a: OpsAlert): void;
}

const METRIC_EXPORT_INTERVAL_MS = 30_000;
const DEFAULT_SERVICE_NAME = "draftmesh-cloud";
const DEFAULT_5XX_SPIKE_THRESHOLD = 50;
const DEFAULT_5XX_WINDOW_MS = 300_000;
const INSTRUMENTATION_SCOPE = "draftmesh";
/** Distinct counter names the bridge will create instruments for. */
const MAX_BRIDGED_COUNTERS = 5_000;
/**
 * Issue #1081: the counter the *Audit write failed* Grafana rule watches.
 * The source counters are bridged lazily, so each series is born at its first
 * value (an `increase()` of 0) and per-`action` label sets split it; this
 * mirror has no attributes and is recorded at 0 when the host starts, so
 * every process (and every version) begins its series at 0. Each name below
 * counts an `audit_event` row that failed to insert: the shared safe-audit
 * catches, the cloud commit/rollback rows, and the browser sign-in row.
 */
const AUDIT_ROW_LOST_COUNTERS: ReadonlySet<string> = new Set([
  "audit.write_failed",
  "replica.audit.error",
  "auth.login.audit_failed",
]);
const AUDIT_WRITE_FAILURES_ALERT_COUNTER = "draftmesh.audit.write_failures";

export interface OtelExportersOverride {
  traceExporter?: SpanExporter;
  metricExporter?: PushMetricExporter;
  logExporter?: LogRecordExporter;
}

export interface StartOtelOptions {
  /** OTLP/HTTP base, e.g. `http://alloy:4318`; `/v1/{traces,metrics,logs}` is appended. */
  endpoint: string;
  /** `deployment.environment` on the resource (DRAFTMESH_ENV_NAME). */
  envName: string;
  serviceName?: string;
  /** `service.version`; omitted from the resource when absent. */
  serviceVersion?: string;
  headers?: Record<string, string>;
  /**
   * `service.instance.id` (#1617). Defaults to the host name, which in a
   * container is the container id, so two app replicas never share one.
   * Grafana Cloud's OTLP gateway turns it into the `instance` label on every
   * metric series, so each replica's draftmesh_process_* gauges stay apart.
   * Never a person, tenant or document id.
   */
  instanceId?: string;
  /** Test seam: in-memory exporters in place of OTLP. */
  exporters?: OtelExportersOverride;
}

export interface RequestEndRecord {
  requestId: string;
  method: string;
  route: string;
  status: number | "aborted";
  startTimeMs: number;
  durationMs: number;
  hostKind: "cloud" | "local";
  tenantId?: string | null;
  principalId?: string | null;
  wsId?: string | null;
  /**
   * Issue #956: the request's timed steps (`timePhase`), emitted as INTERNAL
   * child spans of the server span so a slow request reads as a breakdown in
   * Tempo instead of one opaque bar. Spans only — never a metric label.
   */
  phases?: {
    records: readonly PhaseRecord[];
    totals: ReadonlyMap<string, PhaseTotal>;
    dropped: number;
  };
  /**
   * Issue #1003: the JSON-RPC call an MCP request carried. Becomes `mcp.method`
   * / `mcp.tool` on the span and the labels of `draftmesh.mcp.call.duration`.
   * Both are closed sets (call-attribution.ts); absent when no message reached
   * the server (a refused request, a GET stream).
   */
  mcp?: { method: string; tool?: string };
}

export interface HealthGaugeSample {
  loop_delay_p50_ms?: number;
  loop_delay_max_ms?: number;
  rss_bytes?: number;
  heap_used_bytes?: number;
  external_bytes?: number;
  array_buffers_bytes?: number;
  repo_volume_free_bytes?: number;
  repo_volume_free_inodes?: number;
  uptime_s?: number;
  in_flight?: number;
}

/**
 * #1073 / Phase 4 U10.2: the version store's bytes, deployment-wide, from the
 * usage reconcile loop's hourly pass (`runVersionStoreBytesPass`). No field
 * names a tenant: the largest tenant's figure is a number, not an identity.
 */
export interface VersionStoreGaugeSample {
  versionBytes?: number;
  blobBytes?: number;
  liveBytes?: number;
  maxTenantVersionBytes?: number;
}

interface OtelState {
  tracerProvider: TracerProvider;
  meterProvider: MeterProvider;
  loggerProvider: LoggerProvider;
  tracer: Tracer;
  meter: Meter;
  logger: Logger;
  durationHistogram: Histogram;
  mcpCallHistogram: Histogram;
  counters: Map<string, Counter>;
  auditWriteFailures: Counter;
  unregisterCounterBridge: () => void;
  serverErrorSpike: WindowedSpikeDetector;
}

interface WindowedSpikeDetector {
  record(): void;
}

let state: OtelState | null = null;
let latestHealth: HealthGaugeSample = {};
let latestVersionStore: VersionStoreGaugeSample = {};
let now: () => number = () => Date.now();

/** Health-sample field → exported gauge name (and unit). */
const HEALTH_GAUGES: ReadonlyArray<readonly [keyof HealthGaugeSample, string, string]> = [
  ["loop_delay_p50_ms", "draftmesh.loop_delay_p50_ms", "ms"],
  ["loop_delay_max_ms", "draftmesh.loop_delay_max_ms", "ms"],
  ["rss_bytes", "draftmesh.process.rss_bytes", "By"],
  ["heap_used_bytes", "draftmesh.process.heap_used_bytes", "By"],
  ["external_bytes", "draftmesh.process.external_bytes", "By"],
  ["array_buffers_bytes", "draftmesh.process.array_buffers_bytes", "By"],
  ["repo_volume_free_bytes", "draftmesh.repo_volume.free_bytes", "By"],
  ["repo_volume_free_inodes", "draftmesh.repo_volume.free_inodes", "{inode}"],
  ["uptime_s", "draftmesh.process.uptime_s", "s"],
  ["in_flight", "draftmesh.requests.in_flight", "{request}"],
];

/**
 * Version-store sample field → exported gauge name. `version_bytes` minus
 * `live_bytes` is what history holds; `blob_bytes` tracks the bucket (before
 * sealing overhead). The ops alert on bucket growth reads these.
 */
const VERSION_STORE_GAUGES: ReadonlyArray<readonly [keyof VersionStoreGaugeSample, string]> = [
  ["versionBytes", "draftmesh.version_store.version_bytes"],
  ["blobBytes", "draftmesh.version_store.blob_bytes"],
  ["liveBytes", "draftmesh.version_store.live_bytes"],
  ["maxTenantVersionBytes", "draftmesh.version_store.tenant_version_bytes_max"],
];

/**
 * Counter tag keys that carry an identity rather than a category. Dropped by
 * the bridge: a per-tenant label would explode series cardinality and ship
 * customer identifiers to the metrics backend. Spans are where ids belong.
 */
const IDENTITY_TAG_KEY = /^(tenant_?id|principal_?id|workspace_?id|ws_?id|ws|request_?id|user_?id|doc_?path|path)$/i;

function spikeThresholdFromEnv(): number {
  const raw = process.env.DRAFTMESH_ALERT_5XX_SPIKE;
  if (raw === undefined || raw.trim() === "") return DEFAULT_5XX_SPIKE_THRESHOLD;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_5XX_SPIKE_THRESHOLD;
}

function spikeWindowMsFromEnv(): number {
  const raw = process.env.DRAFTMESH_ALERT_5XX_WINDOW_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_5XX_WINDOW_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_5XX_WINDOW_MS;
}

/**
 * Pages when `threshold` events land within a rolling `windowMs`. After a page
 * the counted events are discarded and the detector holds off for one window,
 * so a sustained burst pages once per window rather than once per error, and a
 * slow trickle (whose events age out of the window) never pages. No timers:
 * timestamps are pruned on each call.
 */
function createWindowedSpikeDetector(opts: {
  name: string;
  threshold: number;
  windowMs: number;
  sink: OpsAlertSink;
}): WindowedSpikeDetector {
  let stamps: number[] = [];
  let quietUntil = Number.NEGATIVE_INFINITY;
  return {
    record(): void {
      const t = now();
      const cutoff = t - opts.windowMs;
      let drop = 0;
      while (drop < stamps.length && (stamps[drop] ?? t) <= cutoff) drop++;
      if (drop > 0) stamps = stamps.slice(drop);
      stamps.push(t);
      if (stamps.length >= opts.threshold && t >= quietUntil) {
        const count = stamps.length;
        stamps = [];
        quietUntil = t + opts.windowMs;
        opts.sink.raise({ alert: opts.name, severity: "page", count });
      }
      // Bound memory while held off during a sustained burst.
      if (stamps.length > opts.threshold) stamps = stamps.slice(stamps.length - opts.threshold);
    },
  };
}

function otlpUrl(endpoint: string, signal: "traces" | "metrics" | "logs"): string {
  return `${endpoint.replace(/\/+$/, "")}/v1/${signal}`;
}

export function otelEnabled(): boolean {
  return state !== null;
}

export function startOtel(opts: StartOtelOptions): void {
  if (state !== null) return;

  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: opts.serviceName ?? DEFAULT_SERVICE_NAME,
    ...(opts.serviceVersion !== undefined ? { [ATTR_SERVICE_VERSION]: opts.serviceVersion } : {}),
    "deployment.environment": opts.envName,
    [ATTR_SERVICE_INSTANCE_ID]: opts.instanceId ?? hostname(),
  });
  const headers = opts.headers ?? {};

  const traceExporter =
    opts.exporters?.traceExporter ??
    new OTLPTraceExporter({ url: otlpUrl(opts.endpoint, "traces"), headers });
  const metricExporter =
    opts.exporters?.metricExporter ??
    new OTLPMetricExporter({ url: otlpUrl(opts.endpoint, "metrics"), headers });
  const logExporter =
    opts.exporters?.logExporter ??
    new OTLPLogExporter({ url: otlpUrl(opts.endpoint, "logs"), headers });

  const tracerProvider = new TracerProvider({
    resource,
    spanProcessors: [new BatchSpanProcessor({ exporter: traceExporter })],
  });
  const meterProvider = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: metricExporter,
        exportIntervalMillis: METRIC_EXPORT_INTERVAL_MS,
      }),
    ],
  });
  const loggerProvider = new LoggerProvider({
    resource,
    processors: [new BatchLogRecordProcessor({ exporter: logExporter })],
  });

  // Globals for any library that asks the API; this module itself holds its
  // own provider references so it never depends on registration winning.
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(meterProvider);
  logs.setGlobalLoggerProvider(loggerProvider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  const meter = meterProvider.getMeter(INSTRUMENTATION_SCOPE);
  for (const [field, name, unit] of HEALTH_GAUGES) {
    meter.createObservableGauge(name, { unit }).addCallback((result) => {
      const v = latestHealth[field];
      if (typeof v === "number" && Number.isFinite(v)) result.observe(v);
    });
  }
  for (const [field, name] of VERSION_STORE_GAUGES) {
    meter.createObservableGauge(name, { unit: "By" }).addCallback((result) => {
      const v = latestVersionStore[field];
      if (typeof v === "number" && Number.isFinite(v)) result.observe(v);
    });
  }

  // Assigned before the bridge registers so a counter fired during startup
  // already finds a live state.
  const next: OtelState = {
    tracerProvider,
    meterProvider,
    loggerProvider,
    tracer: tracerProvider.getTracer(INSTRUMENTATION_SCOPE),
    meter,
    logger: loggerProvider.getLogger(INSTRUMENTATION_SCOPE),
    durationHistogram: meter.createHistogram("http.server.duration", {
      unit: "ms",
      description: "Duration of HTTP requests served by the DraftMesh host.",
    }),
    mcpCallHistogram: meter.createHistogram("draftmesh.mcp.call.duration", {
      unit: "ms",
      description: "Duration of MCP requests by JSON-RPC method and, for tools/call, tool.",
    }),
    counters: new Map(),
    auditWriteFailures: meter.createCounter(AUDIT_WRITE_FAILURES_ALERT_COUNTER, {
      description: "Audit rows that failed to write, every action together (alerting series).",
    }),
    unregisterCounterBridge: () => {},
    serverErrorSpike: createWindowedSpikeDetector({
      name: "server_error.spike",
      threshold: spikeThresholdFromEnv(),
      windowMs: spikeWindowMsFromEnv(),
      sink: createOtelAlertSink(),
    }),
  };
  state = next;
  next.unregisterCounterBridge = registerCounterBridge();
  // Export the zero now rather than at the first 30 s tick, so a failure in
  // the first interval still lands on a series that already read 0.
  next.auditWriteFailures.add(0);
  void meterProvider.forceFlush().catch(() => {});
}

/** Flush all three pipelines without shutting them down. Safe when off. */
export async function forceFlushOtel(): Promise<void> {
  const s = state;
  if (s === null) return;
  await Promise.all([
    s.tracerProvider.forceFlush(),
    s.meterProvider.forceFlush(),
    s.loggerProvider.forceFlush(),
  ]);
}

export async function shutdownOtel(): Promise<void> {
  const s = state;
  if (s === null) return;
  // Off first: anything recorded while the providers drain is dropped rather
  // than handed to a provider mid-shutdown.
  state = null;
  s.unregisterCounterBridge();
  trace.disable();
  metrics.disable();
  logs.disable();
  propagation.disable();
  const results = await Promise.allSettled([
    s.tracerProvider.shutdown(),
    s.meterProvider.shutdown(),
    s.loggerProvider.shutdown(),
  ]);
  // Cleared only now: the metric reader's shutdown runs one final collect,
  // whose gauge callbacks must still see the last (shutdown) health sample.
  // A restart that raced in meanwhile keeps its own samples.
  if (state === null) latestHealth = {};
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed !== undefined) throw failed.reason;
}

export function recordRequestEnd(rec: RequestEndRecord): void {
  const s = state;
  if (s === null) return;
  try {
    const aborted = rec.status === "aborted";
    const spanAttrs: Attributes = {
      "http.request.method": rec.method,
      "http.route": rec.route,
      "draftmesh.request_id": rec.requestId,
      "draftmesh.host_kind": rec.hostKind,
    };
    if (aborted) spanAttrs["draftmesh.aborted"] = true;
    else spanAttrs["http.response.status_code"] = rec.status;
    if (rec.wsId !== undefined && rec.wsId !== null) spanAttrs["draftmesh.ws"] = rec.wsId;
    if (rec.tenantId !== undefined && rec.tenantId !== null) {
      spanAttrs["draftmesh.tenant_id"] = rec.tenantId;
    }
    if (rec.principalId !== undefined && rec.principalId !== null) {
      spanAttrs["draftmesh.principal_id"] = rec.principalId;
    }
    if (rec.mcp !== undefined) {
      spanAttrs["mcp.method"] = rec.mcp.method;
      if (rec.mcp.tool !== undefined) spanAttrs["mcp.tool"] = rec.mcp.tool;
    }

    const span = s.tracer.startSpan(
      `${rec.method} ${rec.route}`,
      { kind: SpanKind.SERVER, startTime: rec.startTimeMs, attributes: spanAttrs },
      ROOT_CONTEXT
    );
    if (typeof rec.status === "number" && rec.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    if (rec.phases !== undefined) emitPhaseSpans(s.tracer, span, rec.phases);
    span.end(rec.startTimeMs + rec.durationMs);

    // Metric labels: bounded categories only — never tenant/principal/ws.
    s.durationHistogram.record(rec.durationMs, {
      "http.route": rec.route,
      "http.response.status_code": aborted ? "aborted" : rec.status,
      "draftmesh.host_kind": rec.hostKind,
    });
    if (rec.mcp !== undefined) {
      s.mcpCallHistogram.record(rec.durationMs, {
        "mcp.method": rec.mcp.method,
        ...(rec.mcp.tool !== undefined ? { "mcp.tool": rec.mcp.tool } : {}),
        "http.response.status_code": aborted ? "aborted" : rec.status,
        "draftmesh.host_kind": rec.hostKind,
      });
    }
  } catch {
    // Telemetry must never fail the request path it describes.
  }
}

/**
 * Issue #956: one INTERNAL child span per recorded phase, plus per-name totals
 * on the server span (`draftmesh.phase.<name>.ms` / `.count`) — the totals
 * keep counting past the collector's record cap, so a step repeated a hundred
 * times still shows its whole cost on the parent.
 */
function emitPhaseSpans(
  tracer: Tracer,
  parent: ReturnType<Tracer["startSpan"]>,
  phases: NonNullable<RequestEndRecord["phases"]>
): void {
  const ctx = trace.setSpan(ROOT_CONTEXT, parent);
  for (const p of phases.records) {
    const child = tracer.startSpan(p.name, { kind: SpanKind.INTERNAL, startTime: p.startTimeMs }, ctx);
    if (p.failed === true) child.setStatus({ code: SpanStatusCode.ERROR });
    child.end(p.startTimeMs + p.durationMs);
  }
  for (const [name, total] of phases.totals) {
    parent.setAttribute(`draftmesh.phase.${name}.ms`, Math.round(total.totalMs * 10) / 10);
    parent.setAttribute(`draftmesh.phase.${name}.count`, total.count);
  }
  if (phases.dropped > 0) parent.setAttribute("draftmesh.phase.dropped", phases.dropped);
}

export function registerCounterBridge(): () => void {
  return registerCounterSink((name, by, tags) => {
    const s = state;
    if (s === null) return;
    // Before the cardinality cap: the alerting series must never be dropped.
    if (AUDIT_ROW_LOST_COUNTERS.has(name)) s.auditWriteFailures.add(by);
    let counter = s.counters.get(name);
    if (counter === undefined) {
      // Counter names are static or enum-suffixed today; the cap is a guard
      // against a future name built from an id, which would grow without bound.
      if (s.counters.size >= MAX_BRIDGED_COUNTERS) return;
      counter = s.meter.createCounter(name);
      s.counters.set(name, counter);
    }
    let attrs: Attributes | undefined;
    if (tags !== undefined) {
      attrs = {};
      for (const [k, v] of Object.entries(tags)) {
        if (!IDENTITY_TAG_KEY.test(k)) attrs[k] = v;
      }
    }
    counter.add(by, attrs);
  });
}

export function createOtelAlertSink(): OpsAlertSink {
  return {
    raise(a): void {
      const s = state;
      if (s === null) return;
      try {
        const page = a.severity === "page";
        s.logger.emit({
          severityNumber: page ? SeverityNumber.ERROR : SeverityNumber.WARN,
          severityText: page ? "ERROR" : "WARN",
          body: `ops.alert ${a.alert}`,
          attributes: {
            "draftmesh.alert": a.alert,
            "draftmesh.alert_severity": a.severity,
            "draftmesh.alert_count": a.count,
          },
        });
      } catch {
        // An alert path that throws would take down whatever raised it.
      }
    },
  };
}

/**
 * One 5xx answered. Feeds a windowed spike detector that pages when
 * DRAFTMESH_ALERT_5XX_SPIKE (default 50) errors land within
 * DRAFTMESH_ALERT_5XX_WINDOW_MS (default 300000), at most once per window.
 */
export function noteServerError(): void {
  const s = state;
  if (s === null) return;
  s.serverErrorSpike.record();
}

export function observeHealthSample(sample: HealthGaugeSample): void {
  if (state === null) return;
  latestHealth = { ...sample };
}

/** U10.2: the latest version-store measurement, for the gauges above. A no-op until OTel starts. */
export function observeVersionStoreBytes(sample: VersionStoreGaugeSample): void {
  if (state === null) return;
  latestVersionStore = { ...sample };
}

/** Test seam: shut down (best effort) and clear every bit of module state. */
export async function _resetForTests(): Promise<void> {
  try {
    await shutdownOtel();
  } catch {
    // Reset must always leave the module off.
  }
  state = null;
  latestHealth = {};
  latestVersionStore = {};
  now = () => Date.now();
}

/** Test seam: replace the detector clock (null restores Date.now). */
export function _setClockForTests(clock: (() => number) | null): void {
  now = clock ?? (() => Date.now());
}
