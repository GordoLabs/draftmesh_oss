// ---------------------------------------------------------------------------
// The working-tree scanner seam (p3-interfaces §5). The fs store orchestrates
// adoption of outside edits against this interface; `src/scan.ts` and
// `src/watch.ts` (unit fs-adopt) implement it.
// ---------------------------------------------------------------------------

export interface StatKey {
  size: number;
  mtimeMs: number;
  ino: number;
}
/** What DraftMesh last wrote or adopted at each path. */
export type StatIndex = Map<string, { stat: StatKey; sha256: string }>;
export interface ScanLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}
export const DEFAULT_SCAN_LIMITS: ScanLimits = Object.freeze({
  maxFiles: 20_000,
  maxFileBytes: 5_000_000,
  maxTotalBytes: 512 * 1024 * 1024,
});
export interface ScanChange {
  path: string;
  bytes: Uint8Array | null;
} // null = gone from disk
export interface ScanResult {
  changes: ScanChange[]; // sorted by path; only paths whose sha256 differs from tip
  /** false when a limit was hit or any directory was unreadable: callers adopt writes, NEVER deletions. */
  complete: boolean;
  /** Fresh index entries for every path examined. */
  index: StatIndex;
  skipped: Array<{ path: string; reason: "too_large" | "symlink" | "unreadable" | "limit" | "not_export_path" }>;
}
export interface WorkingTreeScanner {
  /** Whole tree. */
  scan(
    root: string,
    tip: ReadonlyMap<string, { sha256: string }>,
    index: StatIndex,
    limits: ScanLimits
  ): Promise<ScanResult>;
  /** Only `paths` (complete=true for exactly those). */
  scanPaths(
    root: string,
    paths: readonly string[],
    tip: ReadonlyMap<string, { sha256: string }>,
    index: StatIndex,
    limits: ScanLimits
  ): Promise<ScanResult>;
  /** Start watching root (recursive). onDirty fires after any change; returns stop(). Optional. */
  watch?(root: string, onDirty: () => void): () => void;
}
