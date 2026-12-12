// ---------------------------------------------------------------------------
// The diagnostics READ surface (OBS-003).
//
// One object behind both doors: `GET /v1/diagnostics/{health,records}` and the
// MCP tool `get_health` call THIS, so the two answers
// cannot drift. It is the third member of the OBS trio — 001 writes, 002
// enriches, and this is what finally makes the log readable by the agents the
// product is for.
//
// The health half touches nothing but memory: the metric registry, a live
// event-loop histogram, the workspace registry's own array, and the searcher's
// sweep report. No disk, no workspace walk, no await. That is not an
// optimization — the route's whole purpose is to answer WHILE the daemon is
// stalled, and anything that queued behind the stall would describe the daemon
// as it was, not as it is.
// ---------------------------------------------------------------------------

import { homedir } from "node:os";
import { join } from "node:path";
import { getCount } from "@draftmesh/platform/obs/metrics";
import type { InFlightOperation } from "@draftmesh/platform/obs/diagnostic-log";
import {
  createDiagnosticLogReader,
  type DiagnosticReadFilter,
} from "@draftmesh/platform/obs/diagnostic-log-reader";
import type {
  CoarseHealthSnapshot,
  CpuProfileSummary,
  DiagnosticRecordsPage,
  HealthSnapshot,
  HealthSnapshotInFlight,
  HealthSnapshotWorkspace,
  HealthSnapshotBoot,
} from "@draftmesh/contracts";
import { createCpuProfileStore, type CpuProfileStore } from "./cpu-profile-store.js";
import type { HealthSnapshotCloudSyncConfig } from "@draftmesh/contracts";
import type { SemanticSweepStatus } from "@draftmesh/engine/docs/search";
import { readLiveLoopDelay, startLiveLoopDelay } from "./loop-delay.js";
import type { RepoVolumeSample } from "./health-sampler.js";

/** Metric names the snapshot's counter block projects. */
const COUNTER_SERVER_ERRORS = "daemon.server_error";
const COUNTER_SLOW_REQUESTS = "obs.slow_request";
const COUNTER_SINK_DROPPED = "obs.sink_dropped";
const COUNTER_SINK_WRITE_FAILED = "obs.sink_write_failed";
const COUNTER_BEACON_DROPPED = "obs.beacon_dropped";
const COUNTER_BEACON_REJECTED = "obs.beacon_rejected";

export interface DiagnosticsReadSurface {
  /** Synchronous BY CONTRACT — see the module header. */
  health(): HealthSnapshot;
  /**
   * What a MULTI-TENANT host answers instead (see coarseHealthNow). Same
   * constructor the hosted `/mcp` door uses, so the two cloud doors cannot
   * drift apart in what they disclose.
   */
  coarseHealth(): CoarseHealthSnapshot;
  records(filter: DiagnosticReadFilter): Promise<DiagnosticRecordsPage>;
  /**
   * The captured CPU profiles (issue #236), newest first. HOST-LEVEL: there is
   * no per-tenant projection of a process profile, so the multi-tenant door
   * refuses the routes outright rather than calling these.
   */
  profiles(): Promise<CpuProfileSummary[]>;
  /** One profile by NAME (never a path); null when unknown. See CpuProfileStore.open. */
  profile(name: string): Promise<{ path: string; sizeBytes: number } | null>;
}

export interface DiagnosticsReadSurfaceOptions {
  /** The diagnostic log directory the sink writes to — `<stateDir>/logs`. */
  dir: string;
  /**
   * The profiler's output directory — `<stateDir>/profiles` (issue #236).
   * Optional only for hand-built surfaces in unit tests; both real hosts
   * supply it. Absent, the profile doors honestly list nothing and find
   * nothing, exactly as a daemon that has never captured.
   */
  profilesDir?: string;
  version: string;
  apiVersion: string;
  deviceId: string;
  /** The registry's live list; called per snapshot, never captured at boot. */
  workspaces: () => readonly HealthSnapshotWorkspace[];
  /** Live boot milestones; omitted for custom/cloud test compositions. */
  boot?: () => HealthSnapshotBoot;
  /**
   * Sweeps in flight. Absent (or an absent `inFlightSweeps`) is honest "nothing
   * to report", exactly as the health sampler treats it — a test stub and a
   * future remote searcher both track nothing.
   *
   * SCOPE: the semantic index build is the ONLY long operation reported today.
   * The story's AC also names "sync in flight", but nothing in-memory answers
   * it — `SyncSessionState` is local_only|signing_in|synced with no "syncing"
   * member, and the workspace manager exposes no in-flight accessor. Reporting
   * it would mean instrumenting the sync path, which is a change to sync, not
   * to diagnostics. Named here so the omission is a decision, not an oversight.
   */
  inFlight?: () => readonly SemanticSweepStatus[];
  /**
   * #153: cloud-sync capability of THIS composition plus the registry's
   * cloud-bound, sync-enabled ws ids. Required, and live like `workspaces` —
   * a local-only daemon that took discovery from a cloud one is the whole
   * condition being reported, and a boot-time snapshot of the registry would
   * miss every workspace bound afterwards.
   */
  cloudSync: () => {
    capable: boolean;
    boundWorkspaces: string[];
    /** #234: the resolved environment + its source; present iff capable. */
    config?: HealthSnapshotCloudSyncConfig;
  };
  /** Deployed hosts set DRAFTMESH_COMMIT; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Test seams for the process-level readings (health-sampler.ts' seams). */
  uptimeS?: () => number;
  memory?: () => NodeJS.MemoryUsage;
  /** Latest successful async statfs sample; reading health never touches disk. */
  repoVolume?: () => RepoVolumeSample | undefined;
}

/**
 * The searcher's in-flight index work as health entries — the ONE mapping the
 * /v1 health snapshot and the periodic health sample (local/run.ts) share.
 * Issue #515: `kind` is carried through when the searcher reports one and
 * omitted (not `undefined`) when it does not, so a pre-#515 reader sees the
 * exact shape it always did.
 */
export function inFlightOperations(sweeps: readonly SemanticSweepStatus[]): InFlightOperation[] {
  return sweeps.map((sweep) => ({
    op: "semantic_index_build" as const,
    ws: sweep.workspaceId,
    docs_swept: sweep.docsSwept,
    ...(sweep.kind !== undefined ? { kind: sweep.kind } : {}),
  }));
}

export function createDiagnosticsReadSurface(
  opts: DiagnosticsReadSurfaceOptions
): DiagnosticsReadSurface {
  // Start measuring at COMPOSITION, so a snapshot taken a minute later reports
  // the minute, not the microsecond since the first caller asked.
  startLiveLoopDelay();

  const reader = createDiagnosticLogReader({ dir: opts.dir });
  const profileStore: CpuProfileStore | null =
    opts.profilesDir !== undefined ? createCpuProfileStore({ dir: opts.profilesDir }) : null;
  const env = opts.env ?? process.env;
  const uptimeS = opts.uptimeS ?? (() => process.uptime());
  const memory = opts.memory ?? (() => process.memoryUsage());
  const commit = env["DRAFTMESH_COMMIT"];

  return {
    health(): HealthSnapshot {
      const usage = memory();
      const loop = readLiveLoopDelay();
      const inFlight: HealthSnapshotInFlight[] = inFlightOperations(opts.inFlight?.() ?? []);

      const cloudSync = opts.cloudSync();

      return {
        ok: true,
        uptime_s: Math.round(uptimeS()),
        version: opts.version,
        apiVersion: opts.apiVersion,
        deviceId: opts.deviceId,
        ...(commit !== undefined && commit !== "" ? { commit } : {}),
        loop_delay_p50_ms: loop.p50_ms,
        loop_delay_max_ms: loop.max_ms,
        rss_bytes: usage.rss,
        heap_used_bytes: usage.heapUsed,
        external_bytes: usage.external,
        array_buffers_bytes: usage.arrayBuffers,
        ...opts.repoVolume?.(),
        ...(opts.boot !== undefined ? { boot: opts.boot() } : {}),
        // Copied into a plain wire shape rather than passed through: a
        // WorkspaceSummary also carries the absolute folder PATH, which is
        // render-only and must never reach a diagnostics reader.
        workspaces: opts.workspaces().map((ws) => ({
          ws: ws.ws,
          availability: ws.availability,
        })),
        in_flight: inFlight,
        // Ids only — the accessor is contractually id-bearing, but this is the
        // projection boundary the path rule is enforced at, same as workspaces.
        cloud_sync: {
          capable: cloudSync.capable,
          bound_workspaces: [...cloudSync.boundWorkspaces],
          // Public config, never a credential (see the contract's doc) —
          // copied field by field like everything else at this boundary.
          ...(cloudSync.config !== undefined
            ? {
                config: {
                  source: cloudSync.config.source,
                  authkit_url: cloudSync.config.authkit_url,
                  client_id: cloudSync.config.client_id,
                  origin: cloudSync.config.origin,
                },
              }
            : {}),
        },
        counters: {
          server_errors: getCount(COUNTER_SERVER_ERRORS),
          slow_requests: getCount(COUNTER_SLOW_REQUESTS),
          sink_dropped: getCount(COUNTER_SINK_DROPPED),
          // Read from the in-memory registry like every other counter here,
          // which is precisely why it answers when the ring itself cannot be
          // written: the disk being dead is the condition it reports.
          sink_write_failed: getCount(COUNTER_SINK_WRITE_FAILED),
          beacon_dropped: getCount(COUNTER_BEACON_DROPPED),
          beacon_rejected: getCount(COUNTER_BEACON_REJECTED),
        },
      };
    },

    coarseHealth: () => coarseHealthNow({ apiVersion: opts.apiVersion, uptimeS }),

    records: (filter) => reader.read(filter),

    profiles: () => (profileStore === null ? Promise.resolve([]) : profileStore.list()),

    profile: (name) => (profileStore === null ? Promise.resolve(null) : profileStore.open(name)),
  };
}

/**
 * The hosted door's health answer (OBS-003 tenancy NFR): up, for how long, and
 * which API — and nothing else. A tenant's agent must not learn other tenants'
 * workspaces, in-flight index builds, memory pressure or this host's device id,
 * so the coarse shape is BUILT rather than projected from the full snapshot: a
 * field added to `HealthSnapshot` later cannot leak through a constructor that
 * never reads one.
 */
export function coarseHealthNow(opts: {
  apiVersion: string;
  uptimeS?: () => number;
}): CoarseHealthSnapshot {
  return {
    ok: true,
    uptime_s: Math.round((opts.uptimeS ?? (() => process.uptime()))()),
    apiVersion: opts.apiVersion,
  };
}

/** `<stateDir>/logs` — the one place the sink writes and the reader reads. */
export function defaultDiagnosticLogDir(stateDir?: string): string {
  return join(stateDir ?? join(homedir(), ".draftmesh"), "logs");
}
