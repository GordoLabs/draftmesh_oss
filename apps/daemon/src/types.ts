import type { IncomingHttpHeaders } from "node:http";
import type {
  DocAccessContext,
  DocPrincipal,
  DocResult as DocResultT,
  DocStoreResolver,
} from "@draftmesh/engine/docs/doc-store";
import type { WorkspaceKind, WorkspaceSummary } from "@draftmesh/contracts";
import type { WorkspaceFactsStore } from "./workspaces/facts-store.js";
import type { Authorize } from "./auth/authorize.js";
import type { SessionAuditSink } from "./host/session-audit-sink.js";
import type { DiagnosticSink } from "@draftmesh/platform/obs/diagnostic-log";
import type { DiagnosticsReadSurface } from "./obs/diagnostics-surface.js";
import type { ConnectServiceDeps } from "./connect/service.js";
import type { SemanticSearcher } from "@draftmesh/engine/docs/search";
import type { EmbeddingIndexStore } from "@draftmesh/engine/docs/semantic-index";
import type { WorkspaceMapStore } from "@draftmesh/engine/docs/workspace-map";
import type { DocTextExtraction } from "@draftmesh/engine/docs/extract";
import type { OptionalPdfFontProvider } from "@draftmesh/engine/export/pdf-font-provider";
import type { exportDocument } from "@draftmesh/engine/export/export-document";
import type { ExportLimiter } from "./docs/export-limiter.js";
import type { PolicyFileSeam } from "@draftmesh/engine/policy/policy-file";

// DocError/DocResult moved to the shared DocStore seam (CWEB-001) so every
// implementation shares one error envelope; re-exported here so existing
// daemon-internal imports stay valid.
export type { DocError, DocResult } from "@draftmesh/engine/docs/doc-store";

/**
 * Per-caller workspace directory for GET /v1/workspaces (CWEB-002). The cloud
 * composition supplies one that lists the caller's OWNED Postgres workspace
 * rows (ACCT-001 filter) in the local daemon's existing wire shape; when
 * absent, the route serves the local manager's registration list unchanged.
 */
export type WorkspaceDirectory = (
  ctx: DocAccessContext
) => Promise<DocResultT<WorkspaceSummary[]>>;

/**
 * Per-caller create-empty-workspace seam for POST /v1/workspaces on the cloud
 * host (ADR-018 decision 1). Owner scoping comes from the same authenticated
 * caller context `WorkspaceDirectory` receives — never from the request body.
 *
 * Answers a single `WorkspaceSummary` in the SAME shape
 * `WorkspaceDirectory` lists, so the web can select the new workspace
 * immediately without a refetch. Absent on the local daemon, where the route
 * keeps registering an on-disk folder path unchanged.
 */
export interface CreateWorkspaceInput {
  name: string;
  /**
   * ADR-018: absolute path of the folder on the CREATING machine, when the
   * client supplied one. Advisory only — a daemon may later bind that folder
   * in place rather than materializing a fresh copy. Stored verbatim; never
   * an identity or an authorization input.
   */
  originPath?: string;
  /**
   * Issue #257 D5: the kind the new cloud workspace is created AS. Absent is
   * "never chosen" (the row's kind stays null) — never a default.
   */
  kind?: WorkspaceKind;
  /**
   * Issue #257 D4/D5: workspace ids the new one is `part_of`. Every one must
   * be owned by the caller; the cloud store checks that BEFORE inserting, so
   * a refused link leaves no stray workspace behind.
   */
  partOf?: string[];
  /**
   * Named datastores (OSS host): the id of the datastore the workspace is stored on. Absent or
   * "default" = the server's default store. A lookup key only; hosts without datastores ignore it.
   */
  datastore?: string;
}

export type WorkspaceCreator = (
  ctx: DocAccessContext,
  input: CreateWorkspaceInput
) => Promise<DocResultT<WorkspaceSummary>>;

export interface DaemonDeps {
  authorize: Authorize;
  /**
   * The single per-workspace DocStore resolution seam (CWEB-001): all /v1 doc
   * routes obtain their store here. The local composition wires an FsDocStore
   * resolver over the workspace registry; the cloud composition (CWEB-002)
   * plugs in Postgres owner-scoped resolution + BackendDocStore.
   */
  docStores: DocStoreResolver;
  /**
   * Owner-scoped Postgres workspace listing for GET /v1/workspaces (CWEB-002).
   */
  workspaceDirectory: WorkspaceDirectory;
  /**
   * Create an owned, empty workspace row for POST /v1/workspaces (ADR-018).
   */
  createWorkspace: WorkspaceCreator;
  /**
   * Workspace kind + `part_of` links (issue #257). REQUIRED, unlike the
   * host-specific seams below, because both hosts have one and every
   * workspace-listing route reads it: an optional seam would make "this host
   * has no facts" indistinguishable from "no kind chosen", and the wire says
   * `kind: null` means the latter. The local composition builds the
   * manifest-backed store; the cloud composition overrides it with the
   * Postgres one. The store enforces the D4 ownership and cycle rules itself.
   */
  workspaceFacts: WorkspaceFactsStore;
  maxDocumentBytes: number;
  /** Durable append-only sink for auth/session events (DENG-002). */
  sessionAudit: SessionAuditSink;
  /**
   * Durable diagnostic log (OBS-001): one record per request outcome, one per
   * server-side throw. Required rather than optional so that every production
   * composition wiring the real sink is a compile-time fact — a test that does
   * not care passes `createNoopDiagnosticLog()`. Distinct from `sessionAudit`,
   * which stays the security trail; the two join on `request_id`.
   */
  diagnostics: DiagnosticSink;
  /**
   * Duration past which a request record is stamped `slow: true` (OBS-001).
   * Defaults to 2000ms; compositions lower it in tests.
   */
  slowRequestMs?: number;
  /**
   * The READ half of the diagnostic log (OBS-003) — what
   * `GET /v1/diagnostics/health`, `GET /v1/diagnostics/records` and the MCP
   * tool `get_health` answer from.
   *
   * Optional, unlike `diagnostics`: a hand-built DaemonDeps in a unit test has
   * nothing to read, and the routes answer their honest feature_unavailable
   * (501) rather than pretending an empty ring. `composeHost` builds one over
   * the same directory the sink writes to, so every integration host gets it.
   */
  diagnosticsRead?: DiagnosticsReadSurface;
  /**
   * Issue #1080: the `POST /v1/diagnostics/events` throttle (per principal and
   * per tenant). Optional — the listener builds the default one — so a test
   * can hand it a tighter limit or a clock.
   */
  beaconRateLimiter?: import("./obs/beacon-rate-limit.js").BeaconRateLimiter;
  /** One process-owned MCP transfer manager; request surfaces never own it. */
  chunkUploads?: import("@draftmesh/mcp/chunk-upload").ChunkUploadStore;
  /**
   * Cloud host only (CWEB-003): derive the calling principal per-request from
   * the front listener's verified `x-dm-principal-*` headers. When present,
   * the per-process IdentityManager is NEVER consulted for doc-op
   * attribution or /v1/identity — and a null return (headers absent on a
   * request that reached an identity-consuming route) is a 500-class
   * invariant violation, never a fallback identity. Absent (a hand-built test
   * host) reads the same as a null return.
   */
  requestPrincipal?: (headers: IncomingHttpHeaders) => DocPrincipal | null;
  /**
   * Cloud host only (issue #240, specs/operator-diagnostics-design.md D3): is
   * the verified session's PERSON a host operator — `principal.host_operator`
   * on their own row, written by the operator CLI and nothing else. Consulted
   * by `GET /v1/diagnostics/*` on a multi-tenant host, per request with no
   * cache, and only there: `true` serves the host view (full health, the
   * unfiltered ring, the CPU profiles) instead of the tenant projection.
   * A throw is treated as `false` by the route (fail-closed). Absent on the
   * local daemon, which serves the host view to its one token holder anyway.
   */
  hostOperator?: (ctx: DocAccessContext) => Promise<boolean>;
  /**
   * Cloud host only (issue #274): every OTHER id the calling principal is
   * known by on this host — the principal ROW id beside the WorkOS user id
   * `requestPrincipal` stamps with. Served on GET /v1/identity as `aliases`
   * so the desktop and the phone recognise a sign-off request the roster
   * addressed by row id as their own — the same set the addressee door and
   * the request auto-close read. Never throws: a lookup failure is an empty
   * list, not a failed identity. Absent on the local daemon, which knows a
   * person by one id.
   */
  requestPrincipalAliases?: (headers: IncomingHttpHeaders) => Promise<readonly string[]>;
  /**
   * The directory this host keeps its own state in (device id, audit, logs,
   * profiles, the PDF font pack). Set by `composeHost`.
   */
  stateDir?: string;
  /**
   * Connect-an-AI-assistant surface (AGENT-010). Set on BOTH hosts, but not
   * with the same service: the local daemon's reads and writes the USER'S
   * harness config files, while the cloud host's is `onDevice: false` — it
   * builds the same per-harness instructions for the hosted MCP door without
   * touching (or claiming anything about) a filesystem it cannot see. The
   * config-writing routes stay local-only regardless; unset entirely, the whole
   * /v1/connect family answers feature_unavailable (501).
   */
  assistantConnect?: ConnectServiceDeps;
  /**
   * Embedding search (SEARCH-001 Phase C). BOTH hosts wire this — semantic
   * search is not an account-tier capability, it runs wherever the documents
   * are — but only from a process entrypoint, never from a compose function,
   * so no test harness inherits a live model.
   *
   * Absent -> `mode: "semantic"` answers the engine's honest
   * `bad_request` / "semantic search is not available"; name and text modes are
   * untouched either way.
   */
  semantic?: SemanticSearcher;
  /** Optional local or provisioned-host PDF fallbacks. This provider performs no network access. */
  pdfFontProvider?: OptionalPdfFontProvider;
  /**
   * Issue #1064: bounds `?export=` rendering — concurrency, a bounded queue,
   * a per-job deadline and a short-TTL cache (docs/export-limiter.ts).
   * Absent → `createDaemonRequestListener` builds the default one, once per
   * listener, so every host is bounded.
   */
  exportLimiter?: ExportLimiter;
  /**
   * Issue #1501: the workspace zip export's OWN bound, so a zip stream — which
   * holds its slot for the whole download — never makes a document export
   * wait or answer busy. Absent → one zip at a time, a queue of two, nothing
   * cached, built once per listener.
   */
  zipExportLimiter?: ExportLimiter;
  /**
   * Issue #1501: a zip stream's stall window and absolute cap, in ms. Absent
   * → `ZIP_EXPORT_STREAM_LIMITS` (30 s without progress, 60 minutes in all).
   */
  zipExportStreamLimits?: { stallMs?: number; maxMs?: number };
  /**
   * specs/workspace-export-import-design.md D7/D12: the ONE workspace zip
   * ceiling — an import body, the inflated archive, and the largest export
   * the route will build. Absent → 1 GiB.
   */
  maxImportBytes?: number;
  /**
   * D13 (#1506): the directory an import body is spooled to while it is read,
   * one temporary directory per request, removed however the request ends.
   * Must be disk-backed. Absent → `os.tmpdir()`.
   */
  importSpoolDir?: string;
  /**
   * D13 (#1506): an import upload is bounded by progress, not by the server's
   * whole-request timeout: torn down after `stallMs` with no bytes and at
   * `maxMs` in all. Absent → `IMPORT_UPLOAD_LIMITS` (30 s, 60 minutes).
   */
  importUploadLimits?: { stallMs?: number; maxMs?: number };
  /**
   * #1506 R5 test seam: free bytes on the volume holding the spool directory,
   * or null when the platform cannot say. Absent → `statfs`.
   */
  importSpoolFreeBytes?: (dir: string) => Promise<number | null>;
  /**
   * #1506 R1: how much of an import body still arriving is read and discarded
   * after an early refusal, so the answer reaches the client before the socket
   * closes. Absent → `IMPORT_REFUSAL_DRAIN` (32 MiB or 5 s, whichever first;
   * a socket past the byte bound is held unread for 1 s before it goes).
   */
  importRefusalDrain?: { maxBytes?: number; maxMs?: number; lingerMs?: number };
  /** Test seam (issue #1064): stands in for `exportDocument`. */
  exportRenderer?: typeof exportDocument;
  /**
   * The workspace-map cache (issue #246): titles, one-line summaries and
   * heading outlines per document, derived by the map sweep and read by the
   * /v1 map route and the MCP `read_workspace_map` tool: one SEALED Postgres
   * row per workspace (`doc_map`) — the map carries PROSE, which the embedding
   * index never persists, and the ADR-017 §3 amendment (owner, 2026-09-10)
   * allows it at rest only under the deployment key. It is `durable`, so a
   * contributed summary lasts until its document changes. Absent → the sweep runs
   * uncached, which is correct and merely slower.
   */
  workspaceMap?: WorkspaceMapStore;
  /**
   * The semantic index store (issue #246, slice 3) — the SAME one `semantic`
   * was composed over, exposed so the workspace map can READ a document's
   * vectors where the index already holds them and summarize a weak lead
   * from its most representative section. Wired from the same ENTRYPOINTS
   * as `semantic` and for the same reason; the map only ever calls `load`
   * on it (the engine takes a load-only view) and never starts a build.
   * Absent → the map's extraction floor stands, unchanged.
   */
  embeddingIndex?: EmbeddingIndexStore;
  /**
   * Text extraction for binary-format docs (issue #142): the process-wide
   * `{ registry, cache }` pair, wired from the same ENTRYPOINTS as `semantic`
   * and for the same reason — composition there keeps "no extractor wired" a
   * real state and tests injectable. Read by the /v1 search route and the MCP
   * surface (search_docs + read_doc). Absent -> binary docs stay dark to
   * search and read_doc serves the bare #139 metadata envelope.
   */
  extraction?: DocTextExtraction;
  /**
   * Issue #1648 (specs/document-delete-design.md D22, §4): document delete
   * and restore — `DELETE /v1/workspaces/{ws}/docs/{path}`,
   * `POST /v1/workspaces/{ws}/docs/{path}/restore` and
   * `GET /v1/workspaces/{ws}/deleted`, and their API-token route classes.
   * Set only when DRAFTMESH_DOCUMENT_DELETE=1; absent, every one of those
   * requests answers exactly as it did before the build (the route table
   * skips the entries, the token classifier and dispatch take main's path).
   */
  documentDelete?: true;
  /** Phase 4: draftmesh.policy.yml read/write (OSS host). Absent → the policy routes are unknown routes. */
  policyFile?: PolicyFileSeam;
  /**
   * GET /v1/workspaces/{ws}/mentionables (OSS host): the instance roster the
   * web mention / assign / sign-off pickers offer. The seam runs the
   * workspace read gate itself (a workspace the caller may not read is
   * not_found). Absent → the route answers 501 feature_unavailable on every
   * method, before method discrimination.
   */
  mentionables?: MentionablesSeam;
}

/** One roster row, exactly as apps/web `parseMentionables` reads it. Never carries an email. */
export interface MentionableRef {
  name: string;
  principalId: string;
  principalKind: "user" | "agent";
}

/** The wire body of GET /v1/workspaces/{ws}/mentionables. */
export interface MentionablesWire {
  people: MentionableRef[];
  groups: Array<{ groupId: string; name: string; memberCount: number }>;
  agents: MentionableRef[];
  partial: boolean;
}

export interface MentionablesSeam {
  list(ws: string, ctx: DocAccessContext): Promise<DocResultT<MentionablesWire>>;
}
