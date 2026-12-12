// ---------------------------------------------------------------------------
// composeHost — the ONE hosted composition (#1407, hosted-only Phase 1 Wave C).
//
// Builds exactly what the cloud host needs from the shared listener, and
// nothing else: the boot
// record, the device id, the session audit sink, the diagnostics read surface,
// the chunk-upload store, the /v1 request listener (the cloud-reachable
// subset of `DaemonDeps`), the health sampler and the process diagnostics,
// and the host listener. It owns none of `composeCloudHost`'s service
// construction (Postgres stores, the front listener, the workers): those are
// handed in as flat options.
//
// Deliberately NOT here, and never to be added: a host-kind option, a "local
// mode", a folder registry, a per-process identity, a discovery FILE. The
// local daemon that once composed through `local/compose.ts` is deleted
// (#1407 Wave D).
// ---------------------------------------------------------------------------

import { join } from "node:path";
import type * as http from "node:http";
import type { Duplex } from "node:stream";
import { createChunkUploadStore } from "@draftmesh/mcp/chunk-upload";
import type { HealthSnapshotBoot } from "@draftmesh/contracts";
import type { DbPoolSample, DiagnosticSink, InFlightOperation } from "@draftmesh/platform/obs/diagnostic-log";
import { createDaemonRequestListener } from "../http.js";
import type { DaemonDeps } from "../types.js";
import type { SessionAuditSink } from "./session-audit-sink.js";
import { createLocalSessionAuditSink } from "./session-audit-sink.js";
import { resolveDeviceId } from "./device-id.js";
import { createInstalledPdfFontProvider } from "../export/pdf-font-pack.js";
import {
  createDiagnosticsReadSurface,
  defaultDiagnosticLogDir,
  inFlightOperations,
} from "../obs/diagnostics-surface.js";
import { createHealthSampler, type RepoVolumeSample } from "../obs/health-sampler.js";
import { observeHealthSample } from "../obs/otel.js";
import { createLoopWatchdog } from "../obs/loop-watchdog.js";
import { createCpuProfiler, defaultCpuProfileDir } from "../obs/cpu-profile.js";
import { createStallRecorder } from "../obs/stall-recorder.js";
import { stopBlockTableWorker } from "@draftmesh/engine/docs/block-table-pool";
import {
  DAEMON_API_VERSION,
  DAEMON_VERSION,
  startDaemonHost,
  type HostDrainOutcome,
} from "./host.js";

/**
 * The optional service seams: absent, the route that reads one answers its
 * honest 501 (`feature_unavailable`), exactly as `DaemonDeps` already treats
 * them. Forwarded verbatim, never constructed here.
 */
const OPTIONAL_SERVICE_KEYS = [
  "semantic",
  "embeddingIndex",
  "extraction",
  "requestPrincipalAliases",
  "hostOperator",
  // Issue #1648: document delete and restore, only with
  // DRAFTMESH_DOCUMENT_DELETE=1 (absent: its routes are unknown routes).
  "documentDelete",
  // Phase 4: draftmesh.policy.yml read/write (absent: the policy routes are unknown routes).
  "policyFile",
  // GET /v1/workspaces/{ws}/mentionables (absent: the route's 501).
  "mentionables",
] as const satisfies readonly (keyof DaemonDeps)[];

type OptionalServiceKey = (typeof OPTIONAL_SERVICE_KEYS)[number];

/** The optional service seams, each as `DaemonDeps` types it. */
export type ComposeHostOptionalServices = Partial<Pick<DaemonDeps, OptionalServiceKey>>;

export interface ComposeHostOptions extends ComposeHostOptionalServices {
  // --- Runner, required ----------------------------------------------------
  /** The built web bundle the host serves; undefined serves no UI surface. */
  bundleDir: string | undefined;
  /** Holds the device id, `audit/`, `logs/` and `profiles/`. */
  stateDir: string;
  maxDocumentBytes: number;
  /** The workspace zip ceiling (D12); undefined keeps the listener default (1 GiB). */
  maxImportBytes?: number;
  /** D13: the disk-backed import spool directory; undefined keeps `os.tmpdir()`. */
  importSpoolDir?: string;
  /** The repository volume the health sampler statfs-es. */
  repoRoot: string;
  /** Bind address; undefined keeps startDaemonHost's default. */
  bind: string | undefined;
  /** Listen port; undefined (or 0) is OS-assigned. */
  port: number | undefined;
  /** The internal bearer token the front listener presents. */
  token: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  /**
   * The diagnostic sink, built by the caller because its auth listener
   * writes to the same ring (issue #236). Closed by `close()`.
   */
  diagnostics: DiagnosticSink;
  acceptedWsPaths: readonly string[];
  onWsConnection: (socket: Duplex, req: http.IncomingMessage) => void;
  /** Issue #1049: `server.requestTimeout`. */
  requestTimeoutMs: number;
  wrapListener: (inner: http.RequestListener) => http.RequestListener;
  wrapUpgrade: (req: http.IncomingMessage, socket: Duplex, next: () => void) => void;

  // --- Runner, optional ----------------------------------------------------
  /**
   * The event-loop stall watchdog and the SIGUSR2 CPU-profile door (#85).
   * Per-PROCESS facilities, so off by default: only the entrypoint enables it.
   */
  processDiagnostics?: boolean;
  /** Issue #952: the rolling-profile stall recorder; off by default. */
  stallRecorder?: boolean;
  /** Postgres pool occupancy for each health sample (issue #492). */
  dbPools?: () => Record<string, DbPoolSample>;
  /** Issue #1080: the bearer that makes GET /v1/health name the commit. */
  buildCommitToken?: string;
  /** Health-sample interval; defaults to 30s. Test seam. */
  healthSampleIntervalMs?: number;
  /** Slow-request threshold for diagnostic records; defaults to 2s. Test seam. */
  slowRequestMs?: number;

  // --- Service seams, required ---------------------------------------------
  docStores: DaemonDeps["docStores"];
  workspaceDirectory: NonNullable<DaemonDeps["workspaceDirectory"]>;
  createWorkspace: NonNullable<DaemonDeps["createWorkspace"]>;
  workspaceFacts: DaemonDeps["workspaceFacts"];
  workspaceMap: NonNullable<DaemonDeps["workspaceMap"]>;
  authorize: DaemonDeps["authorize"];
  requestPrincipal: NonNullable<DaemonDeps["requestPrincipal"]>;
  assistantConnect: NonNullable<DaemonDeps["assistantConnect"]>;
}

export interface HostHandle {
  port: number;
  token: string;
  /** Idempotent. */
  close: () => Promise<void>;
  /** Issue #484: stop accepting, let in-flight requests finish up to the deadline. */
  drain: (deadlineMs: number) => Promise<HostDrainOutcome>;
}

function pickOptionalServices(opts: ComposeHostOptionalServices): ComposeHostOptionalServices {
  const picked: ComposeHostOptionalServices = {};
  for (const key of OPTIONAL_SERVICE_KEYS) {
    if (opts[key] !== undefined) Object.assign(picked, { [key]: opts[key] });
  }
  return picked;
}

export async function composeHost(opts: ComposeHostOptions): Promise<HostHandle> {
  // 1. Boot record. No reattach phase exists on this host: the two reattach
  //    stamps are set at listen (step 8) because `draftmesh status` and the
  //    health snapshot read them. `published_at` stays null — no discovery
  //    file is ever written.
  const boot: HealthSnapshotBoot = {
    started_at: new Date().toISOString(),
    compose_completed_at: null,
    listening_at: null,
    published_at: null,
    reattach_started_at: null,
    reattach_completed_at: null,
  };
  let repoVolume: RepoVolumeSample | undefined;

  // 2. State paths and the device id (fed to /v1/info, the health snapshot
  //    and the audit sink).
  const stateDir = opts.stateDir;
  const auditDir = join(stateDir, "audit");
  const deviceId = await resolveDeviceId(stateDir);
  const diagnostics = opts.diagnostics;

  // 3. Session audit: JSONL under `<stateDir>/audit`.
  const sessionAudit: SessionAuditSink = createLocalSessionAuditSink({ deviceId, auditDir });

  // 4. The diagnostics read half, over the same `<stateDir>/logs` the
  //    caller's sink writes to.
  const semantic = opts.semantic;
  const diagnosticsRead = createDiagnosticsReadSurface({
    dir: defaultDiagnosticLogDir(stateDir),
    profilesDir: defaultCpuProfileDir(stateDir),
    version: DAEMON_VERSION,
    apiVersion: DAEMON_API_VERSION,
    deviceId,
    // No folder registry on this host.
    workspaces: () => [],
    inFlight: () => semantic?.inFlightSweeps?.() ?? [],
    boot: () => ({ ...boot }),
    repoVolume: () => repoVolume,
    // What the cloud host's empty manager always answered: no device auth,
    // nothing bound.
    cloudSync: () => ({ capable: false, boundWorkspaces: [] }),
  });

  // 5. The process-owned MCP chunk-upload store for the /v1 listener.
  const chunkUploads = createChunkUploadStore();

  // 6. The /v1 request listener.
  const listener = createDaemonRequestListener({
    ...pickOptionalServices(opts),
    chunkUploads,
    docStores: opts.docStores,
    diagnosticsRead,
    stateDir,
    pdfFontProvider: createInstalledPdfFontProvider(stateDir),
    maxDocumentBytes: opts.maxDocumentBytes,
    ...(opts.maxImportBytes !== undefined ? { maxImportBytes: opts.maxImportBytes } : {}),
    ...(opts.importSpoolDir !== undefined ? { importSpoolDir: opts.importSpoolDir } : {}),
    authorize: opts.authorize,
    sessionAudit,
    diagnostics,
    ...(opts.slowRequestMs !== undefined ? { slowRequestMs: opts.slowRequestMs } : {}),
    requestPrincipal: opts.requestPrincipal,
    workspaceDirectory: opts.workspaceDirectory,
    createWorkspace: opts.createWorkspace,
    workspaceFacts: opts.workspaceFacts,
    workspaceMap: opts.workspaceMap,
    assistantConnect: opts.assistantConnect,
  });
  boot.compose_completed_at = new Date().toISOString();

  // 7. Health sampler, CPU profiler, loop watchdog, stall recorder.
  const inFlightOps = (): InFlightOperation[] =>
    inFlightOperations(semantic?.inFlightSweeps?.() ?? []);
  const healthSampler = createHealthSampler({
    diagnostics,
    inFlight: inFlightOps,
    // #897: feeds the OTel health gauges (a no-op until export is started).
    onSample: (sample) => observeHealthSample({ ...sample, in_flight: sample.in_flight.length }),
    ...(opts.dbPools !== undefined ? { dbPools: opts.dbPools } : {}),
    repoRoot: opts.repoRoot,
    onRepoVolume: (sample: RepoVolumeSample) => {
      repoVolume = sample;
    },
    ...(opts.healthSampleIntervalMs !== undefined ? { intervalMs: opts.healthSampleIntervalMs } : {}),
  });
  healthSampler.start();

  const cpuProfiler =
    opts.processDiagnostics === true ? createCpuProfiler({ stateDir: stateDir }) : null;
  cpuProfiler?.start();
  const loopWatchdog =
    opts.processDiagnostics === true
      ? createLoopWatchdog({
          inFlight: inFlightOps,
          onStall: () => void cpuProfiler?.capture(30_000),
        })
      : null;
  loopWatchdog?.start();
  const stallRecorder =
    opts.stallRecorder === true ? createStallRecorder({ stateDir: stateDir }) : null;
  await stallRecorder?.start();

  const stopProcessDiagnostics = async (): Promise<void> => {
    loopWatchdog?.stop();
    await stallRecorder?.stop();
    await cpuProfiler?.stop();
  };

  // 8. The host: the same-origin discovery endpoint (always on; no discovery file).
  let host: Awaited<ReturnType<typeof startDaemonHost>>;
  try {
    host = await startDaemonHost({
      inner: listener,
      bundleDir: opts.bundleDir,
      info: { version: DAEMON_VERSION, engine: {}, deviceId },
      onWsConnection: opts.onWsConnection,
      acceptedWsPaths: opts.acceptedWsPaths,
      bind: opts.bind,
      port: opts.port,
      token: opts.token,
      allowedHosts: opts.allowedHosts,
      allowedOrigins: opts.allowedOrigins,
      wrapListener: opts.wrapListener,
      requestTimeoutMs: opts.requestTimeoutMs,
      wrapUpgrade: opts.wrapUpgrade,
      buildCommitToken: opts.buildCommitToken,
      onListening: () => {
        const at = new Date().toISOString();
        boot.listening_at = at;
        // Nothing to reattach: the phase starts and ends at listen.
        boot.reattach_started_at = at;
        boot.reattach_completed_at = at;
      },
    });
  } catch (err) {
    // A refused launch (a port in use) must not leak what was built above.
    await chunkUploads.close();
    healthSampler.stop();
    await stopProcessDiagnostics();
    await diagnostics.close();
    throw err;
  }

  // 9. close(): the host first, then the stores, then the final health sample
  //    and the process diagnostics, then the sink (a sink closed before the
  //    final sample would swallow it).
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      await host.close();
      // #1642: the block-table worker is unref'd, but terminate it rather than
      // leave a thread behind a closed host (restartable: a later read starts one).
      await stopBlockTableWorker();
      await chunkUploads.close();
      healthSampler.stop();
      await stopProcessDiagnostics();
      await diagnostics.close();
    })();
    return closing;
  };

  return {
    port: host.port,
    token: host.token,
    close,
    drain: (deadlineMs) => host.drain(deadlineMs),
  };
}
