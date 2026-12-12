import type { VersionBackend } from "@draftmesh/engine/version/backend";

export type StoreLog = (line: string) => void;

/** What every adapter open returns. */
export interface OpenedStore {
  backend: VersionBackend;
  /** Release watchers, pools, timers, locks. Idempotent. Never deletes data. */
  close(): Promise<void>;
  /**
   * Optional (additive): the location this store serves as the open resolved it, in the daemon registry's
   * location-key form (github: `github:<owner>/<repo>#<resolved branch>:<dir>`, owner/repo lower-cased).
   * The registry re-checks "location in use" against it after the open.
   */
  location?: string;
}

/** A commit a store made on its own (fs: adopted external edit). Paths sorted. */
export interface ExternalCommitNotice {
  versionId: string;
  paths: string[];
  createdPaths: string[];
  deletedPaths: string[];
}

export interface StoreOpenContext {
  workspaceId: string;
  workspaceName: string;
  /** The process env as the daemon saw it (tests pass a literal). Adapters read credentials ONLY here. */
  env: Readonly<Record<string, string | undefined>>;
  log: StoreLog;
  onExternalCommit?(notice: ExternalCommitNotice): void;
}

export type StoreOpenFailure =
  | "not_installed" | "unreachable" | "unauthorized" | "not_found"
  | "unsupported" | "misconfigured" | "location_in_use";

/** Any open-time refusal. code matches doc-access's isStoreUnavailable and the daemon's StoreUnavailableError. */
export class StoreOpenError extends Error {
  readonly code = "store_unavailable" as const;
  constructor(message: string, readonly reason: StoreOpenFailure) {
    super(message);
    this.name = "StoreOpenError";
  }
}

/** CAS retries exhausted with no expectedHead: nothing committed; the wire answers retryable rate_limited
 *  (engine isWorkspaceLockBusy). */
export class StoreBusyError extends Error {
  readonly code = "workspace_lock_busy" as const;
  constructor(message = "version store: the workspace kept changing; try again") {
    super(message);
    this.name = "StoreBusyError";
  }
}

/** A save refused for a standing condition of one of its paths in the store's own location (a folder file the
 *  store will not overwrite unchecked: too large to read, a symbolic link, unreadable). Nothing committed, and a
 *  retry of the same save fails the same way until the file is fixed: the wire answers `path_refused` with this
 *  message (engine isStorePathRefused), never the retryable `rate_limited`. */
export class StorePathRefusedError extends Error {
  readonly code = "store_path_refused" as const;
  constructor(message: string, readonly path: string) {
    super(message);
    this.name = "StorePathRefusedError";
  }
}

// ---- adapter module shapes (the daemon registry dynamic-imports these packages) ----

export interface FsOpenInput {
  /** Absolute path of the working tree. Created (mkdir -p) if missing. */
  root: string;
  /** false for temp:/<path>: same behaviour, but the storage fact says "not kept". */
  durable: boolean;
  ctx: StoreOpenContext;
  /** Watch the tree for outside edits. Default true. */
  watch?: boolean;
}
export interface FsAdapterModule { openFsStore(input: FsOpenInput): Promise<OpenedStore> }

export interface S3Location {
  bucket: string;
  /** No leading/trailing slash; "" = bucket root. */
  prefix: string;
  /** Also write readable copies at <prefix>/tree/<path>. */
  mirror: boolean;
  endpoint: string | null;      // null → ctx.env.DRAFTMESH_S3_ENDPOINT → AWS default
  region: string | null;        // null → ctx.env.AWS_REGION → "us-east-1"
  forcePathStyle: boolean | null; // null → true iff an endpoint is set
}
export interface S3AdapterModule { openS3Store(input: { location: S3Location; ctx: StoreOpenContext }): Promise<OpenedStore> }

export interface GitHubLocation {
  owner: string;
  repo: string;
  /** Branch name; null = the repo's default branch. The branch must exist. */
  ref: string | null;
  /** Workspace root inside the repo; "" = repo root. No leading/trailing slash. */
  dir: string;
  /** Default "https://api.github.com"; GitHub Enterprise: "https://<host>/api/v3". */
  apiUrl: string;
  /** Env var holding the token; null → DRAFTMESH_GITHUB_TOKEN → GITHUB_TOKEN. */
  tokenEnv: string | null;
}
export interface GitHubAdapterModule { openGitHubStore(input: { location: GitHubLocation; ctx: StoreOpenContext }): Promise<OpenedStore> }

export type PostgresEncryption = "none" | "local" | "kms";
export interface PostgresLocation {
  /** libpq URL WITHOUT DraftMesh query params (encryption, kmsKeyArn removed). */
  connectionString: string;
  encryption: PostgresEncryption;   // default "none"
  kmsKeyArn: string | null;         // required iff encryption === "kms"
}
export interface PostgresAdapterModule {
  openPostgresStore(input: { location: PostgresLocation; installId: string; ctx: StoreOpenContext }): Promise<OpenedStore>;
}
