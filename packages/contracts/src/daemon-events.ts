// ---------------------------------------------------------------------------
// Wire-contract event union for /v1/events.
//
// Must stay import-free (contracts has no engine/platform deps). SyncSessionState
// is inlined as an equivalent literal union so this package stays leaf-level.
// ---------------------------------------------------------------------------

/**
 * Mirror of SyncSessionState from @draftmesh/engine. The daemon assigns
 * engine.state() into this field, so engine-side widening fails typecheck
 * here. Contracts-side extra literals would not be caught by the engine.
 */
export type SyncSessionState = "local_only" | "signing_in" | "synced";

/**
 * Every event the daemon pushes over /v1/events. This is the wire contract
 * the web client codes against; also used by the daemon itself (manager +
 * event hub).
 */
export type DaemonEvent =
  | {
      type: "workspace.file.changed";
      ws: string;
      path: string;
      /**
       * Issue #508: the sync token (the cloud `main` commit id) the change
       * produced. Set only by the CLOUD host's commit fan-out, so a daemon's
       * remote-pull subscription can recognise a tip it already holds — its
       * own push echoed back to every socket in the tenant — and skip the
       * no-op sync. OPTIONAL and advisory: an event without it (an older
       * server, the local daemon's hub) must still kick a sync. Browsers do
       * not use this field for document refresh decisions.
       */
      token?: string;
      /**
       * Issue #517: the document version space the browser receives from a
       * full document GET. Cloud commit fan-out sets it to the accepted
       * workspace tip so a viewer that already loaded that exact version can
       * skip its own echo. OPTIONAL and advisory: local and older hosts omit
       * it, and an absent value must still trigger normal refresh handling.
       *
       * Today `token` and `versionId` carry the same commit id on cloud
       * frames, but they remain separate fields because sync and browser
       * refresh are independent consumers.
       */
      versionId?: string;
    }
  /**
   * Issue #450: the workspace's SET of listable paths changed — a document
   * was added, removed or renamed (a rename is a remove plus an add), whether
   * by a disk write the replica captured, a save through a door, or a pull.
   * `workspace.file.changed` cannot carry this on its own: the web client
   * acts on it only for the document it has open, so a brand-new path never
   * reached the Files tree. This is the tree's cue to re-list.
   *
   * WORKSPACE ID ONLY, deliberately: no path, no count. It tells a client
   * "your listing may be stale" and nothing it could not learn by re-issuing
   * the listing it is already entitled to — the listing's own access checks
   * decide what the re-list shows.
   */
  | { type: "workspace.paths.changed"; ws: string }
  | { type: "sync.state.changed"; ws: string; state: SyncSessionState; syncEnabled: boolean }
  | { type: "conflict.appeared"; ws: string };

/**
 * The workspace-scoped members — what the WEB client's per-workspace routing
 * consumes. The web store's parser requires a `ws` field and ignores frames
 * without one.
 */
export type WorkspaceScopedDaemonEvent = Extract<DaemonEvent, { ws: string }>;
