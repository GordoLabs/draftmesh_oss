// ---------------------------------------------------------------------------
// The working-tree scanner (p3-interfaces §5): WHAT changed in the folder
// since DraftMesh last wrote or adopted it. The fs store decides when to scan
// and how to commit (fs-store.ts); this module only looks.
//
// Rules the walk keeps:
//   - iterative (an explicit stack, never recursion), entries sorted in
//     UTF-16 code-unit order, so a limit always cuts at the same file;
//   - skipped BY NAME before any type check: every refused location (all dot
//     segments: .draftmesh/, .git/, .dm-tmp-*, editor swap files) and every
//     entry named node_modules — a symlinked .venv or node_modules must not
//     cost the walk its completeness;
//   - only workspace export paths (registered document formats + images) and
//     the workspace policy file (`draftmesh.policy.yml` at the root) are
//     examined; anything else (`x.md~`, `.DS_Store`, `main.ts`) is never opened;
//   - symlinks are never followed (recorded, and the walk is then incomplete);
//   - a file larger than maxFileBytes is never read and never "deleted";
//   - unchanged fast path: the StatKey (size, mtimeMs, ino) DraftMesh last
//     recorded still matches AND its sha256 is the tip's → no read;
//   - the StatKey recorded for a read is taken from the open fd BEFORE the
//     read; a file that changed while being read is reported unreadable, so a
//     newer stat can never sit next to older bytes and hide an edit;
//   - a document or folder whose name is not valid UTF-8 or not NFC-stable
//     is unreadable (no invented mapping) and makes the walk incomplete; any
//     other such entry is skipped like its well-named kind;
//   - deletions only from a complete walk, and never for a tip path that is
//     out of scope or inside a subtree the walk did not look into.
// The scanner is stateless: index.ts (A9) hands a fresh one to every store,
// and the StatIndex passed in is never mutated (a fresh one is returned).
// ---------------------------------------------------------------------------

import { constants } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { isRefusedSyncLocation } from "@draftmesh/contracts";
import { isWorkspaceExportPath } from "@draftmesh/engine/export/workspace-archive";
import { POLICY_FILE_PATH } from "@draftmesh/engine/policy/policy-file";
import { codeUnitCompare, isValidPath, sha256Hex } from "@draftmesh/store-kit";
import type { ScanChange, ScanLimits, ScanResult, StatIndex, StatKey, WorkingTreeScanner } from "./scan-types.js";
import { watchTree } from "./watch.js";
import type { WatchOptions } from "./watch.js";

type SkipReason = ScanResult["skipped"][number]["reason"];
type Tip = ReadonlyMap<string, { sha256: string }>;

/** Test seams. `createWorkingTreeScanner()` is this with none set. */
export interface WorkingTreeScannerOptions {
  /** Called with the workspace path of every file whose bytes are actually read. */
  onRead?(path: string): void;
  /** Options for the folder watcher (watch.ts). */
  watch?: WatchOptions;
}

const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const NODE_MODULES = "node_modules";
const utf8 = new TextDecoder("utf-8", { fatal: true });

const errCode = (err: unknown): string | undefined =>
  typeof err === "object" && err !== null ? ((err as { code?: unknown }).code as string | undefined) : undefined;

const statKey = (st: Stats): StatKey => ({ size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
const sameKey = (a: StatKey, b: StatKey): boolean => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
const abs = (root: string, path: string): string => join(root, ...path.split("/"));

/**
 * A file the scanner examines: a workspace export path, or the workspace policy file. The policy
 * file is enforced from the version store's head, so an edit made to it in the folder must be
 * adopted like any document edit — otherwise a policy on disk is never enforced, a tightening or a
 * deletion there is ignored, and the owner's next write silently overwrites it.
 */
export function isScannedPath(path: string): boolean {
  return isWorkspaceExportPath(path) || path === POLICY_FILE_PATH;
}

/** A path the scanner never looks at: refused location, inside node_modules, or not a scanned path. */
function outOfScope(path: string): boolean {
  return isRefusedSyncLocation(path) || path.split("/").includes(NODE_MODULES) || !isScannedPath(path);
}

/** The path's ancestor folders, shortest first. */
function ancestorsOf(path: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < path.length; i++) if (path[i] === "/") out.push(path.slice(0, i));
  return out;
}

/** Decode a directory entry name: null when it is not valid UTF-8 or not NFC-stable. */
function decodeName(raw: Buffer): string | null {
  let name: string;
  try {
    name = utf8.decode(raw);
  } catch {
    return null;
  }
  return name.normalize("NFC") === name ? name : null;
}

class LimitReached extends Error {}

interface Run {
  root: string;
  tip: Tip;
  prev: StatIndex;
  limits: ScanLimits;
  onRead: ((path: string) => void) | undefined;
  index: StatIndex;
  changes: ScanChange[];
  skipped: ScanResult["skipped"];
  complete: boolean;
  /** Paths found on disk as files (examined, fast-pathed, or too large): never deletions. */
  seen: Set<string>;
  files: number;
  bytesRead: number;
}

function newRun(root: string, tip: Tip, prev: StatIndex, limits: ScanLimits, onRead?: (p: string) => void): Run {
  return {
    root,
    tip,
    prev,
    limits,
    onRead,
    index: new Map(),
    changes: [],
    skipped: [],
    complete: true,
    seen: new Set(),
    files: 0,
    bytesRead: 0,
  };
}

function skip(run: Run, path: string, reason: SkipReason): void {
  run.skipped.push({ path, reason });
  if (reason === "symlink" || reason === "unreadable" || reason === "limit") run.complete = false;
}

function limitReached(run: Run, path: string): never {
  skip(run, path, "limit");
  throw new LimitReached();
}

/** One regular file at `path` (lstat'd as `st`). Throws LimitReached when a limit stops the scan here. */
async function examineFile(run: Run, path: string, st: Stats): Promise<void> {
  run.files++;
  if (run.files > run.limits.maxFiles) limitReached(run, path);
  if (st.size > run.limits.maxFileBytes) {
    run.seen.add(path);
    skip(run, path, "too_large");
    return;
  }
  const tipSha = run.tip.get(path)?.sha256;
  const known = run.prev.get(path);
  if (known !== undefined && tipSha !== undefined && known.sha256 === tipSha && sameKey(known.stat, statKey(st))) {
    run.seen.add(path);
    run.index.set(path, { stat: { ...known.stat }, sha256: known.sha256 });
    return;
  }
  if (run.bytesRead + st.size > run.limits.maxTotalBytes) limitReached(run, path);
  let fh: FileHandle;
  try {
    fh = await open(abs(run.root, path), OPEN_FLAGS);
  } catch (err) {
    const code = errCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return; // gone between listing and opening
    run.seen.add(path);
    skip(run, path, code === "ELOOP" ? "symlink" : "unreadable");
    return;
  }
  run.seen.add(path);
  try {
    const before = await fh.stat();
    if (!before.isFile()) {
      skip(run, path, "unreadable");
      return;
    }
    if (before.size > run.limits.maxFileBytes) {
      skip(run, path, "too_large");
      return;
    }
    const buf = await fh.readFile();
    run.bytesRead += buf.byteLength;
    run.onRead?.(path);
    const after = await fh.stat();
    // Changed while being read: the bytes may be torn. Not adopted now; the
    // next scan (the writer's own event asks for one) reads it whole.
    if (!sameKey(statKey(before), statKey(after)) || buf.byteLength !== before.size) {
      skip(run, path, "unreadable");
      return;
    }
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const sha256 = sha256Hex(bytes);
    run.index.set(path, { stat: statKey(before), sha256 });
    if (sha256 !== tipSha) run.changes.push({ path, bytes });
  } catch {
    skip(run, path, "unreadable");
  } finally {
    await fh.close().catch(() => {});
  }
}

function finish(run: Run): ScanResult {
  run.changes.sort((a, b) => codeUnitCompare(a.path, b.path));
  run.skipped.sort((a, b) => codeUnitCompare(a.path, b.path));
  return { changes: run.changes, complete: run.complete, index: run.index, skipped: run.skipped };
}

type Kind = "file" | "dir" | "symlink" | "other";

function direntKind(d: Dirent<Buffer>): Kind | null {
  if (d.isSymbolicLink()) return "symlink";
  if (d.isDirectory()) return "dir";
  if (d.isFile()) return "file";
  if (d.isFIFO() || d.isSocket() || d.isCharacterDevice() || d.isBlockDevice()) return "other";
  return null; // DT_UNKNOWN: ask lstat
}

function statKind(st: Stats): Kind {
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return "other";
}

async function scanTree(run: Run): Promise<ScanResult> {
  /** Folders the walk did not look into (symlinked / unreadable): tip paths inside are never deletions. */
  const unlooked = new Set<string>();
  const stack: string[] = [""];
  try {
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: Dirent<Buffer>[];
      try {
        entries = await readdir(dir === "" ? run.root : abs(run.root, dir), { withFileTypes: true, encoding: "buffer" });
      } catch (err) {
        const code = errCode(err);
        if (dir !== "" && (code === "ENOENT" || code === "ENOTDIR")) continue; // removed since its parent was listed
        skip(run, dir, "unreadable");
        unlooked.add(dir);
        continue;
      }
      const named: Array<[string, Dirent<Buffer>]> = [];
      for (const entry of entries) {
        const name = decodeName(entry.name);
        if (name !== null) {
          named.push([name, entry]);
          continue;
        }
        // Not valid UTF-8 / not NFC-stable. Judged on a lossy spelling first: an entry the walk would skip
        // anyway (a dot name, node_modules, a source file) must not cost the walk its completeness.
        const shown = entry.name.toString("utf8");
        const path = dir === "" ? shown : `${dir}/${shown}`;
        if (shown === NODE_MODULES || isRefusedSyncLocation(path)) continue;
        if (entry.isFile() && !isScannedPath(path)) continue;
        skip(run, path, "unreadable"); // a document, a folder that may hold some, or an unknown type
      }
      named.sort((a, b) => codeUnitCompare(a[0], b[0]));
      const subdirs: string[] = [];
      for (const [name, entry] of named) {
        const path = dir === "" ? name : `${dir}/${name}`;
        // By name, before any type check (a symlinked .git / node_modules is just skipped).
        if (name === NODE_MODULES || isRefusedSyncLocation(path)) continue;
        let kind = direntKind(entry);
        let st: Stats | null = null;
        if (kind === null || (kind === "file" && isScannedPath(path))) {
          try {
            st = await lstat(abs(run.root, path));
            kind = statKind(st);
          } catch (err) {
            const code = errCode(err);
            if (code === "ENOENT" || code === "ENOTDIR") continue; // gone since the listing
            if (isScannedPath(path)) skip(run, path, "unreadable");
            continue;
          }
        }
        if (kind === "symlink") {
          skip(run, path, "symlink");
          unlooked.add(path);
          continue;
        }
        if (kind === "dir") {
          subdirs.push(path);
          continue;
        }
        if (!isScannedPath(path)) continue; // silently; tip paths are reported below
        if (kind === "other") {
          skip(run, path, "unreadable"); // a FIFO / socket / device under a document name is never opened
          continue;
        }
        await examineFile(run, path, st!);
      }
      for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]!);
    }
  } catch (err) {
    if (!(err instanceof LimitReached)) throw err;
  }
  // Tip paths the walk did not find as files: out of scope, not looked into, or deleted.
  for (const path of [...run.tip.keys()].sort(codeUnitCompare)) {
    if (run.seen.has(path) || !isValidPath(path)) continue;
    if (outOfScope(path)) {
      run.skipped.push({ path, reason: "not_export_path" });
      continue;
    }
    if (ancestorsOf(path).some((a) => unlooked.has(a))) continue;
    if (run.complete) run.changes.push({ path, bytes: null });
  }
  return finish(run);
}

/** Exactly `paths`: the targeted pre-commit check. */
async function scanListed(run: Run, paths: readonly string[]): Promise<ScanResult> {
  const gone = (path: string): void => {
    if (run.tip.has(path)) run.changes.push({ path, bytes: null });
  };
  try {
    for (const path of [...new Set(paths)].sort(codeUnitCompare)) {
      if (!isValidPath(path)) continue;
      if (outOfScope(path)) {
        if (run.tip.has(path)) run.skipped.push({ path, reason: "not_export_path" });
        continue;
      }
      // Every folder on the way: an lstat of the leaf alone follows a symlinked folder.
      let blocked: "gone" | "symlink" | "unreadable" | null = null;
      for (const folder of ancestorsOf(path)) {
        try {
          const st = await lstat(abs(run.root, folder));
          if (st.isSymbolicLink()) blocked = "symlink";
          else if (!st.isDirectory()) blocked = "gone";
        } catch (err) {
          const code = errCode(err);
          blocked = code === "ENOENT" || code === "ENOTDIR" ? "gone" : "unreadable";
        }
        if (blocked !== null) break;
      }
      if (blocked === "gone") {
        gone(path);
        continue;
      }
      if (blocked !== null) {
        skip(run, path, blocked);
        continue;
      }
      let st: Stats;
      try {
        st = await lstat(abs(run.root, path));
      } catch (err) {
        const code = errCode(err);
        if (code === "ENOENT" || code === "ENOTDIR") gone(path);
        else skip(run, path, "unreadable");
        continue;
      }
      const kind = statKind(st);
      if (kind === "symlink") skip(run, path, "symlink");
      else if (kind === "dir") gone(path); // the file became a folder
      else if (kind === "other") skip(run, path, "unreadable");
      else {
        await examineFile(run, path, st);
        if (!run.seen.has(path)) gone(path); // vanished between lstat and open
      }
    }
  } catch (err) {
    if (!(err instanceof LimitReached)) throw err;
  }
  // complete=true for exactly the listed paths unless one could not be read (or a limit cut the list).
  run.complete = !run.skipped.some((s) => s.reason === "unreadable" || s.reason === "limit");
  return finish(run);
}

/** The scanner with test seams. */
export function createWorkingTreeScannerWith(opts: WorkingTreeScannerOptions): WorkingTreeScanner {
  return {
    scan(root, tip, index, limits) {
      return scanTree(newRun(root, tip, index, limits, opts.onRead));
    },
    scanPaths(root, paths, tip, index, limits) {
      return scanListed(newRun(root, tip, index, limits, opts.onRead), paths);
    },
    watch(root, onDirty) {
      return watchTree(root, onDirty, opts.watch);
    },
  };
}

export function createWorkingTreeScanner(): WorkingTreeScanner {
  return createWorkingTreeScannerWith({});
}
