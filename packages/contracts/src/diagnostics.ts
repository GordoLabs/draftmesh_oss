// ---------------------------------------------------------------------------
// The diagnostics READ surface's wire contract (OBS-003).
//
// One authority for two doors. `GET /v1/diagnostics/health` +
// `GET /v1/diagnostics/records` and the MCP tools `get_health` +
// `read_diagnostics` return exactly these shapes — the MCP tool schemas mirror
// the query params below rather than growing their own, for the same reason
// `search_docs` mirrors the search route: an agent comparing its view against
// the web app's must see the same bytes.
//
// The WRITE half (POST /v1/diagnostics/events) lives in web-telemetry-events.ts
// with the client's event vocabulary; only the reader is here.
// ---------------------------------------------------------------------------

/**
 * Rich, token-gated health snapshot: `GET /v1/diagnostics/health`.
 *
 * NOT the same route as `GET /v1/health`, which stays the unauthenticated
 * two-field liveness probe the desktop shell and the droplet's deploy check
 * poll (`{ok, apiVersion}`, host/host.ts). The split resolves OBS-003's open
 * question #1 in favour of two routes: liveness must answer without a
 * credential, and everything below is operator detail that must not.
 */
export const DIAGNOSTICS_HEALTH_PATH = "/v1/diagnostics/health";

/** Paged, newest-first read of the OBS-001 ring: `GET /v1/diagnostics/records`. */
export const DIAGNOSTICS_RECORDS_PATH = "/v1/diagnostics/records";

/**
 * The CPU profiles this daemon captured (issue #236): `GET
 * /v1/diagnostics/profiles` lists them, `GET /v1/diagnostics/profiles/{name}`
 * serves one as `application/json` (a `.cpuprofile` is JSON — open it in Chrome
 * DevTools or VS Code). Until this door existed the watchdog's automatic
 * captures under `<stateDir>/profiles` were reachable only over SSH, so the
 * one artifact that names the function behind a stall was the one the
 * `monitor` runbook could not fetch.
 *
 * HOST-LEVEL by nature: a profile describes the whole process, not a tenant,
 * and there is no coarse form of it. It is served on a single-tenant host
 * (the local daemon) under the same token gate as the other two doors, and
 * REFUSED (403) on a multi-tenant host, where the health door likewise
 * withholds in-flight builds and memory — see the tenancy NFR on
 * `CoarseHealthSnapshot`.
 */
export const DIAGNOSTICS_PROFILES_PATH = "/v1/diagnostics/profiles";

/**
 * What started a capture. `watchdog` is the event-loop stall watchdog's
 * automatic 30-second capture at stall onset; `signal` is an operator's
 * SIGUSR2; `stall` is the stall recorder's rolling profile, written when a
 * single loop block crossed its threshold (issue #952); `unknown` is a file
 * written before the trigger rode in the name.
 */
export const CPU_PROFILE_TRIGGERS = ["watchdog", "signal", "stall", "unknown"] as const;

export type CpuProfileTrigger = (typeof CPU_PROFILE_TRIGGERS)[number];

/** One captured profile, as the listing names it. */
export interface CpuProfileSummary {
  /** The file name — the only handle the fetch route accepts. Never a path. */
  name: string;
  size_bytes: number;
  trigger: CpuProfileTrigger;
  /**
   * ISO-8601 capture instant. Read from the file NAME (the profiler stamps it
   * there so two stalls cannot overwrite each other); a name that carries no
   * parseable stamp falls back to the file's mtime.
   */
  captured_at: string;
}

/**
 * The record kinds a `kind=` filter may name — CLOSED, so an unknown value is a
 * 400 rather than a silently empty page. Mirrors
 * `DiagnosticRecordKind` in @draftmesh/platform/obs/diagnostic-log; that module
 * frames the records, this one is what a caller is allowed to ask for.
 */
export const DIAGNOSTIC_RECORD_KINDS = [
  "request",
  "error",
  "health",
  "metrics",
  "client",
] as const;

export type DiagnosticRecordKindName = (typeof DIAGNOSTIC_RECORD_KINDS)[number];

const KIND_SET: ReadonlySet<string> = new Set<string>(DIAGNOSTIC_RECORD_KINDS);

export function isDiagnosticRecordKind(value: string): value is DiagnosticRecordKindName {
  return KIND_SET.has(value);
}

/** Records per page when `limit` is omitted. */
export const DIAGNOSTICS_DEFAULT_LIMIT = 100;

/**
 * Hard ceiling on `limit` (the story's proposed 500). A request asking for more
 * is CLAMPED rather than rejected: the cap is a resource bound, not a contract
 * the caller violated, and a 400 here would make a generous client fail instead
 * of paginate.
 */
export const DIAGNOSTICS_MAX_LIMIT = 500;

/** One registered workspace, as the health snapshot names it. */
export interface HealthSnapshotWorkspace {
  ws: string;
  availability: "available" | "attaching" | "unavailable";
}

/** Milestones for the current process boot, exposed only on authenticated diagnostics. */
export interface HealthSnapshotBoot {
  started_at: string;
  compose_completed_at: string | null;
  listening_at: string | null;
  published_at: string | null;
  reattach_started_at: string | null;
  reattach_completed_at: string | null;
}

/**
 * A long operation running right now. Structurally the platform's
 * `InFlightOperation`, restated here because this is the WIRE shape (the health
 * record in the ring carries the same fields).
 */
export interface HealthSnapshotInFlight {
  op: string;
  ws: string;
  docs_swept: number;
  /**
   * Issue #515: what kind of index work this is — a query-led sweep, or a
   * save-time path job (`docs_swept` then counts documents it has read).
   * Absent means a sweep, as every report before #515 was.
   */
  kind?: "query" | "paths";
}

/**
 * Counters since boot. Deliberately a small NAMED set rather than the whole
 * metric registry: a snapshot route that dumps every counter becomes a wire
 * contract over internal metric names, and those get renamed.
 */
export interface HealthSnapshotCounters {
  /** `daemon.server_error` — 500-class answers. */
  server_errors: number;
  /** `obs.slow_request` — requests past the slow threshold. */
  slow_requests: number;
  /** `obs.sink_dropped` — diagnostic records the sink shed under backpressure. */
  sink_dropped: number;
  /**
   * `obs.sink_write_failed` — records the sink could not put on disk.
   *
   * The one counter that survives a DEAD diagnostics disk. Every other signal
   * here is read back out of the ring, so a full/read-only/permission-denied
   * log directory would otherwise present as "healthy, and nothing happened" —
   * which is the same shape as a quiet daemon and the opposite of the truth.
   */
  sink_write_failed: number;
  /** `obs.beacon_dropped` — client beacons the browser's exporter evicted before delivery. */
  beacon_dropped: number;
  /**
   * `obs.beacon_rejected` — beacon batches the daemon REFUSED (400/413).
   *
   * Server-side on purpose: the client cannot report a failure through the
   * channel that is rejecting it. A web build carrying an event name this
   * daemon's contracts copy does not know 400s every batch forever, and this
   * is the only place that version skew becomes visible to an operator.
   */
  beacon_rejected: number;
}

/**
 * Whether this composition can serve cloud sync, and what the registry expects
 * of it (#153). A local-only daemon that owns discovery answers every cloud
 * route with an honest 501, which is indistinguishable from "the user never
 * configured cloud" unless something states both halves — hence the pair. The
 * SHADOWED condition is derived, never stored: `!capable && bound_workspaces
 * .length > 0`.
 */
export interface HealthSnapshotCloudSync {
  /**
   * True when the composition wired an account-workspaces client, i.e. the
   * `DRAFTMESH_AUTHKIT_URL` / `DRAFTMESH_WORKOS_CLIENT_ID` /
   * `DRAFTMESH_CLOUD_ORIGIN` trio was all present at boot.
   */
  capable: boolean;
  /**
   * ws ids — never paths (same telemetry rule as `workspaces`) — of the
   * cloud-bound, sync-enabled workspaces in this daemon's registry, including
   * ones whose folder is currently unavailable.
   */
  bound_workspaces: string[];
  /**
   * Which cloud environment this daemon resolved, and where it came from
   * (issue #234). Present only when `capable`. All three values are PUBLIC
   * config — the client id is a device-flow public OAuth client (ADR-010 §1)
   * and the two URLs are public endpoints — so they may ride the diagnostics
   * door; no credential ever appears here. `source` says which layer of the
   * precedence gate answered: the explicit environment, the state dir's
   * persisted `cloud/cloud-env.json` (#154), or the environment baked into the
   * published artifact (`DRAFTMESH_CLOUD_ENV_FILE`).
   */
  config?: HealthSnapshotCloudSyncConfig;
}

export interface HealthSnapshotCloudSyncConfig {
  source: "env" | "persisted" | "bundled";
  authkit_url: string;
  client_id: string;
  origin: string;
}

/**
 * The full snapshot. Every field is read from IN-MEMORY state (the metric
 * registry, a live event-loop histogram, the workspace registry) — the route
 * never sweeps a workspace or touches the ring, which is what lets it answer
 * while the daemon is busy, the exact condition it exists to describe.
 */
export interface HealthSnapshot {
  ok: true;
  uptime_s: number;
  version: string;
  apiVersion: string;
  deviceId: string;
  /** Build commit, when `DRAFTMESH_COMMIT` is set (deployed hosts). Absent locally. */
  commit?: string;
  /**
   * Event-loop delay from a live histogram that is never reset, so `max` is a
   * since-boot high-water mark rather than a per-interval figure. The
   * per-interval movement lives in the ring's `health` records (OBS-001); this
   * is the "is it stalling *now*, and has it" read.
   */
  loop_delay_p50_ms: number;
  loop_delay_max_ms: number;
  rss_bytes: number;
  heap_used_bytes: number;
  external_bytes: number;
  array_buffers_bytes: number;
  /** Last successful statfs sample of the configured repository volume. */
  repo_volume_free_bytes?: number;
  repo_volume_free_inodes?: number;
  /** Present on hosts composed through composeHost; absent on older/custom hosts. */
  boot?: HealthSnapshotBoot;
  workspaces: HealthSnapshotWorkspace[];
  in_flight: HealthSnapshotInFlight[];
  counters: HealthSnapshotCounters;
  cloud_sync: HealthSnapshotCloudSync;
}

/**
 * What the HOSTED `/mcp` door answers instead (OBS-003 tenancy NFR): coarse
 * status only. A tenant learns that the service is up and which API it speaks,
 * and nothing about other tenants' workspaces, in-flight builds, or memory.
 */
export interface CoarseHealthSnapshot {
  ok: true;
  uptime_s: number;
  apiVersion: string;
}

/**
 * One page, newest-first.
 *
 * `nextCursor` is null ONLY when the ring is exhausted — the standard cursor
 * contract. `truncated` is NOT "more pages remain" (that is `nextCursor`): it
 * means records were LOST to rotation between the cursor being issued and this
 * read, so the page resumes from the oldest data still retained and there is a
 * hole. A first page (no cursor) against an already-rotated ring is not
 * truncated — nothing was promised to that caller and nothing was withheld.
 *
 * `records` are the raw JSONL objects verbatim (`{v, ts, kind, …}`); they are
 * not re-projected, because a reader correlating them against the file on disk
 * must see the same bytes.
 */
export interface DiagnosticRecordsPage {
  records: unknown[];
  nextCursor: string | null;
  truncated: boolean;
}
