// ---------------------------------------------------------------------------
// Commit audit: the version-result shape a doc store's write reports, the
// audit sink that records it (`doc.commit` / `asset.write` / `doc.rollback`),
// and the restore outcome. Storage-free.
// ---------------------------------------------------------------------------

export interface CaptureResult {
  /** Opaque version id. Never surfaced to a user as "commit"/"oid"/"sha". */
  versionId: string;
  /** Working-tree-relative paths included in this version. */
  changedPaths: string[];
  /**
   * Issue #450: the subset of {@link changedPaths} that did not exist in the
   * previous version (new files), and the subset this version removed. Either
   * non-empty means the workspace's set of paths changed, not just a file's
   * bytes — the daemon's cue to tell clients to re-list. Optional so bespoke
   * CaptureEngine fakes stay valid; ABSENT means "cannot tell", which the
   * daemon reads as "no path-set change" (never a spurious re-list).
   */
  addedPaths?: string[];
  removedPaths?: string[];
  /**
   * The commit author this capture was attributed to (the per-call override,
   * or the engine's default). Carried on the result so audit sinks can record
   * the ACTOR alongside the row's operator identity (AGENT-002.1) — the sink
   * otherwise only ever sees version + paths. Optional so bespoke
   * CaptureEngine fakes stay valid.
   */
  commitAuthor?: { name: string; email: string };
}

/**
 * Per-call audit refinement for a captured version (issue #473, spec D9).
 * `asset.write` marks a version an attributed DOOR wrote an image asset in —
 * the save of a `.png` through `save_doc` / `PUT …/docs/{path}` — so the log
 * answers "who uploaded this image" apart from ordinary document commits. A
 * watcher capture of a dropped-in image never carries it: absent means the
 * sink's default `doc.commit`.
 */
export interface CommitAuditOptions {
  /**
   * Issue #1648 (specs/document-delete-design.md D18): `doc.deleted` marks
   * the tombstone a person's DELETE wrote (asked for by the hosted resolver on
   * a `delete` resolve only, so a memory Reject or Retract keeps its
   * `doc.commit` row), and `doc.restored` the version a restore of a deleted
   * file wrote.
   */
  action?: "asset.write" | "doc.deleted" | "doc.restored";
}

export interface CommitAuditSink {
  /**
   * Record exactly one audit event for a captured version: `doc.commit`, or
   * the action `opts` names.
   */
  record(result: CaptureResult, opts?: CommitAuditOptions): Promise<void>;
  /** Record exactly one doc.rollback audit event for a restored version. */
  recordRollback(result: CaptureResult): Promise<void>;
  /**
   * Issue #1579: record exactly one `workspace.exported` event for a
   * workspace zip export that is about to stream. THROWS when the row cannot
   * be written: the export is refused rather than leaving unrecorded.
   * Optional so a sink that predates it (and every test double) still
   * satisfies the interface; a host whose sink omits it records no export.
   */
  recordWorkspaceExport?(input: WorkspaceExportAuditInput): Promise<void>;
}

/** Issue #1579: the facts one `workspace.exported` row records. */
export interface WorkspaceExportAuditInput {
  /** The version the zip holds; `""` for a workspace with no version yet. */
  versionId: string;
  /** Files in the zip, the manifest not counted (`X-DM-Export-Files`). */
  files: number;
  /** Files the export left out (`X-DM-Export-Omitted`). */
  omitted: number;
  /** The HTTP request id, so the row joins the request's diagnostics record. */
  requestId?: string;
}

/**
 * Issue #1579: a `workspace.exported` row's `target_ref`,
 * `<ws>@<versionId>//files=<n>//omitted=<n>`, which the console reads as the
 * workspace plus `version`, `files` and `omitted` fields. A workspace with no
 * version yet (an empty one) records the version as `none`, because `<ws>@`
 * with nothing after it is not a reference the console can read.
 */
export function workspaceExportTargetRef(workspaceId: string, input: WorkspaceExportAuditInput): string {
  const version = input.versionId === "" ? "none" : input.versionId;
  return `${workspaceId}@${version}//files=${input.files}//omitted=${input.omitted}`;
}

export type RestoreOutcome =
  | { kind: "restored"; version: CaptureResult }
  | { kind: "noop" }          // chosen version already equals current content; nothing captured
  | { kind: "unavailable" }   // that version/path is no longer available locally
  | { kind: "error" };        // local write/capture failed; document left whole, nothing captured

/**
 * The reserved email domain of the "Changed on disk" capture author (issue
 * #207 A): versions an unattributed local capture recorded. Never a principal;
 * `deriveAttribution` (history/version-history.ts) maps it to the "disk"
 * attribution. No new version carries it, but existing history does.
 */
export const DISK_CAPTURE_EMAIL_DOMAIN = "@draftmesh.device";
