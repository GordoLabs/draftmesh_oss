// ---------------------------------------------------------------------------
// The local folder store (`file:` and `temp:/path`): the kit's commit-graph
// backend over the fs layer, with hooks that mirror every DraftMesh commit
// into the user's folder, and an adoption loop that records edits made
// OUTSIDE DraftMesh as commits by "filesystem".
//
// Adoption runs (always under the location's write lock, after rolling any
// owed folder write forward):
//   - at open (full scan);
//   - before every DraftMesh commit (a targeted scan of the paths the commit
//     touches or depends on; full when the watcher said the tree is dirty) —
//     a failed scan refuses the commit: a save never overwrites bytes it
//     could not check;
//   - before head-dependent reads (p3-interfaces §15), when the watcher said
//     dirty, or with no watcher once `adoptThrottleMs` has passed — one
//     coalesced full scan however many readers arrive;
//   - in the background, 300 ms after the watcher's last dirty signal.
// With no scanner, nothing is adopted (the folder is written, never read).
// ---------------------------------------------------------------------------

import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathFoldKey } from "@draftmesh/contracts";
import type { CommitInput, VersionBackend } from "@draftmesh/engine/version/backend";
import { POLICY_FILE_PATH } from "@draftmesh/engine/policy/policy-file";
import {
  StoreBusyError,
  StoreOpenError,
  StorePathRefusedError,
  codeUnitCompare,
  createCommitGraphBackend,
  sha256Hex,
} from "@draftmesh/store-kit";
import type {
  CommitGraphBackend,
  CommitGraphTx,
  FsOpenInput,
  OpenedStore,
  StoredCommit,
  TreeEntry,
} from "@draftmesh/store-kit";
import { openFsLayer, probeCaseFolding } from "./fs-layer.js";
import { DEFAULT_SCAN_LIMITS } from "./scan-types.js";
import type { ScanLimits, ScanResult, StatIndex, WorkingTreeScanner } from "./scan-types.js";
import { SimulatedCrash, createWorkingTree, isFolderPath } from "./working-tree.js";
import type { Intent, IntentEntry } from "./working-tree.js";

export const FILESYSTEM_AUTHOR: { name: "filesystem"; email: "filesystem@draftmesh.device" } = Object.freeze({
  name: "filesystem",
  email: "filesystem@draftmesh.device",
} as const);

export interface FsStoreTestOptions {
  scanner?: WorkingTreeScanner | null; // default: see index.ts
  adoptThrottleMs?: number; // default 1000
  scanLimits?: ScanLimits; // default DEFAULT_SCAN_LIMITS
  now?(): number;
  /** Crash-injection seam for recovery tests: throw at this point of the commit sequence. */
  failAt?: "after-intent" | "after-log" | "mid-tree";
}

/** The backend an fs store hands out: the kit backend behind the adoption refresh. */
export type FsBackend = VersionBackend &
  Pick<CommitGraphBackend, "versionsOf" | "invalidateHead" | "tombstones" | "stageBlob">;

const BACKGROUND_DEBOUNCE_MS = 300;

/** Scan skips that leave a path's bytes on disk unchecked (a pre-commit check refuses on them). */
const UNCHECKED = new Map<string, string>([
  ["unreadable", "it could not be read, or changed while being read"],
  ["too_large", "it is larger than the folder scan reads"],
  ["symlink", "it is a symbolic link, or inside one"],
  ["limit", "the scan limit was reached"],
]);

/** The same skips, when their cause stays until the user fixes the file: the refusal is not retryable. */
const STANDING = new Map<string, string>([
  ["unreadable", "could not be read"],
  ["too_large", "is larger than DraftMesh reads"],
  ["symlink", "is a symbolic link, or inside one"],
]);

const errCode = (err: unknown): string | undefined =>
  typeof err === "object" && err !== null ? ((err as { code?: unknown }).code as string | undefined) : undefined;

/**
 * True when a pre-commit skip will recur on every retry: too large, a symlink, or unreadable for want of
 * permission / because it is not a regular file. A file that changed while it was read (or vanished) is
 * transient: that refusal stays the retryable busy one.
 */
async function isStandingSkip(root: string, skip: { path: string; reason: string }): Promise<boolean> {
  if (skip.reason === "too_large" || skip.reason === "symlink") return true;
  if (skip.reason !== "unreadable") return false;
  const abs = join(root, ...skip.path.split("/"));
  const denied = (err: unknown): boolean => errCode(err) === "EACCES" || errCode(err) === "EPERM";
  try {
    if (!(await lstat(abs)).isFile()) return true; // a folder, FIFO, device… under that name
  } catch (err) {
    return denied(err);
  }
  try {
    const fh = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    await fh.close();
    return false;
  } catch (err) {
    return denied(err);
  }
}

const isHeadRef = (ref: string | undefined): boolean => ref === undefined || ref === "main" || ref === "HEAD";

/** The path and each of its ancestor folders, shortest first. */
function pathAndAncestors(path: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < path.length; i++) if (path[i] === "/") out.push(path.slice(0, i));
  out.push(path);
  return out;
}

const describeErr = (err: unknown): string =>
  err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 300) : typeof err;

type Scope = { full: true } | { full: false; paths: string[] };

export async function createFsStore(
  input: FsOpenInput,
  test: FsStoreTestOptions,
  defaultScanner: WorkingTreeScanner | null
): Promise<OpenedStore & { backend: FsBackend }> {
  const { ctx } = input;
  const log = ctx.log;
  if (typeof input.root !== "string" || !isAbsolute(input.root)) {
    throw new StoreOpenError("The workspace folder must be an absolute path.", "misconfigured");
  }
  try {
    await mkdir(input.root, { recursive: true });
  } catch (err) {
    const code = (err as { code?: string }).code ?? "error";
    throw new StoreOpenError(`${input.root} could not be created (${code}).`, "unreachable");
  }
  const root = await realpath(input.root);

  const scanner = test.scanner === undefined ? defaultScanner : test.scanner;
  const throttleMs = test.adoptThrottleMs ?? 1000;
  const limits = test.scanLimits ?? DEFAULT_SCAN_LIMITS;
  const now = test.now ?? (() => Date.now());
  let crashArmed = test.failAt !== undefined;
  const crashNow = (at: NonNullable<FsStoreTestOptions["failAt"]>): boolean => {
    if (!crashArmed || test.failAt !== at || adopting) return false;
    crashArmed = false;
    return true;
  };

  /** True while adopt() is committing: the folder already holds the bytes. */
  let adopting = false;

  const layer = await openFsLayer({
    root,
    log,
    afterLogAppended() {
      if (crashNow("after-log")) throw new SimulatedCrash("after-log");
    },
  });

  let kit: CommitGraphBackend;
  try {
    const caseFolds = await probeCaseFolding(layer.versionsDir);
    const index: StatIndex = new Map();
    const tree = createWorkingTree({ root, versionsDir: layer.versionsDir, index, log, getBlob: (sha) => layer.getBlob(sha) });

    /** Folder writes an earlier commit still owes (its tree write failed); carried into every new intent. */
    let owed: IntentEntry[] = [];
    let intentMayExist = true;
    let currentIntent: Intent | null = null;

    async function parentShas(commit: StoredCommit): Promise<Map<string, string | null>> {
      const out = new Map<string, string | null>();
      for (const [path] of commit.changes) {
        out.set(path, commit.parent === null ? null : await kit.pathOidAt!(commit.parent, path));
      }
      return out;
    }

    function refuseFoldTwins(newPaths: readonly string[], next: ReadonlyMap<string, TreeEntry>): void {
      if (newPaths.length === 0) return;
      const spellings = new Map<string, Set<string>>();
      for (const path of next.keys()) {
        if (!isFolderPath(path)) continue;
        for (const prefix of pathAndAncestors(path)) {
          const key = pathFoldKey(prefix);
          const set = spellings.get(key);
          if (set === undefined) spellings.set(key, new Set([prefix]));
          else set.add(prefix);
        }
      }
      for (const path of newPaths) {
        for (const prefix of pathAndAncestors(path)) {
          const set = spellings.get(pathFoldKey(prefix));
          if (set === undefined || set.size < 2) continue;
          const other = [...set].filter((s) => s !== prefix).sort(codeUnitCompare)[0]!;
          throw new Error(`version store: ${other} and ${prefix} differ only by case on this folder's volume`);
        }
      }
    }

    async function clearOwed(): Promise<void> {
      await tree.clearIntent();
      intentMayExist = false;
      owed = [];
    }

    /** Roll an owed folder write forward. Returns the paths still owed (excluded from adoption). */
    async function resumePending(): Promise<string[]> {
      if (!intentMayExist) return [];
      const intent = await tree.readIntent();
      if (intent === null) {
        intentMayExist = false;
        owed = [];
        return [];
      }
      const carried = intent.carried ?? [];
      // Not in the history: that commit never happened and never touched the folder; only carried writes are
      // owed. (In the history but no longer the head is still owed: an adoption commit since moves HEAD
      // without rewriting the intent.)
      // A row `pending.done` records as landed is never re-applied: the disk may hold a user's change since —
      // a deletion of a file the commit created, even, which the parent rule cannot tell from "never written".
      const entries = (layer.isPublished(intent.commitId) ? [...intent.changes, ...carried] : carried).filter(
        (e) => !intent.done.has(e[0])
      );
      const failed = entries.length === 0 ? [] : await tree.apply(entries, { mode: "recover" });
      if (failed.length === 0) {
        await clearOwed();
        return [];
      }
      const still = new Set(failed);
      await keepOwed(intent.commitId, entries.filter((e) => still.has(e[0])));
      log(`store: ${failed.length} folder write(s) are still owed; left out of adoption until they succeed`);
      return [...still].sort(codeUnitCompare);
    }

    /**
     * Narrow the intent record to exactly the writes still owed (as carried entries, applied whether or not
     * their commit is the head), so a later retry never re-applies a write that already landed — the user
     * may have changed that path since, back to the parent's bytes even.
     */
    async function keepOwed(commitId: string, still: IntentEntry[]): Promise<void> {
      owed = still;
      try {
        await tree.writeIntent({ commitId, changes: [], carried: still });
        intentMayExist = true;
      } catch (err) {
        log(`store: could not narrow the write-intent record: ${describeErr(err)}`);
      }
    }

    const hooks = {
      async beforePublish(commit: StoredCommit, next: ReadonlyMap<string, TreeEntry>): Promise<void> {
        const parents = await parentShas(commit);
        if (caseFolds) {
          const created = commit.changes
            .filter(([path, entry]) => entry !== null && parents.get(path) === null && isFolderPath(path))
            .map(([path]) => path);
          refuseFoldTwins(created, next);
        }
        if (adopting) return;
        const owedByPath = new Map(owed.map((e): [string, IntentEntry] => [e[0], e]));
        const changes: IntentEntry[] = [];
        for (const [path, entry] of commit.changes) {
          if (!isFolderPath(path)) continue;
          const prior = owedByPath.get(path);
          owedByPath.delete(path);
          // A path whose earlier write is still owed holds that write's parent bytes on disk.
          changes.push([path, entry, prior !== undefined ? prior[2] : (parents.get(path) ?? null)]);
        }
        const carried = [...owedByPath.values()];
        if (changes.length === 0 && carried.length === 0) {
          currentIntent = null;
        } else {
          currentIntent = { commitId: commit.id, changes, ...(carried.length > 0 ? { carried } : {}) };
          await tree.writeIntent(currentIntent);
          intentMayExist = true;
        }
        if (crashNow("after-intent")) throw new SimulatedCrash("after-intent");
      },
      async afterPublish(commit: StoredCommit): Promise<void> {
        if (adopting) return;
        const intent = currentIntent;
        currentIntent = null;
        if (intent === null || intent.commitId !== commit.id) return;
        const crash = crashNow("mid-tree");
        const failed = await tree.apply(intent.changes, { mode: "force", crashAfterFirstWrite: crash });
        const carried = intent.carried ?? [];
        if (carried.length > 0) failed.push(...(await tree.apply(carried, { mode: "recover" })));
        if (failed.length === 0) {
          await clearOwed();
          return;
        }
        const still = new Set(failed);
        await keepOwed(commit.id, [...intent.changes, ...carried].filter((e) => still.has(e[0])));
        throw new Error(`fs store: ${failed.length} path(s) could not be written to the folder; the write will be retried`);
      },
    };

    kit = createCommitGraphBackend({ layer, lockKey: `fs:${root}`, hooks, log });

    // ---- adoption -----------------------------------------------------------------
    let lastFullScanAt = Number.NEGATIVE_INFINITY;
    let dirty = false;

    function notify(versionId: string, allPaths: string[], allCreated: string[], allDeleted: string[]): void {
      // The policy file is adopted like a document but is not one: no file.changed for it (the
      // policy cache follows the head on its own).
      const doc = (p: string): boolean => p !== POLICY_FILE_PATH;
      const paths = allPaths.filter(doc);
      if (paths.length === 0) return;
      const createdPaths = allCreated.filter(doc);
      const deletedPaths = allDeleted.filter(doc);
      try {
        ctx.onExternalCommit?.({ versionId, paths, createdPaths, deletedPaths });
      } catch (err) {
        log(`store: onExternalCommit failed: ${describeErr(err)}`);
      }
    }

    /** Record outside edits as commits by "filesystem". strict: a scan failure refuses (pre-commit).
     *  Resolves false when a non-strict scan failed (nothing was checked). */
    async function adopt(tx: CommitGraphTx, scope: Scope, strict: boolean): Promise<boolean> {
      if (scanner === null) return true;
      const excluded = new Set(await resumePending());
      const tip = await tx.tipTree();
      if (scope.full) lastFullScanAt = now();
      let r: ScanResult;
      try {
        r = scope.full
          ? await scanner.scan(root, tip, index, limits)
          : await scanner.scanPaths(root, scope.paths, tip, index, limits);
      } catch (err) {
        if (strict) {
          log(`store: the folder scan before a save failed: ${describeErr(err)}`);
          throw new StoreBusyError("version store: could not check the folder for outside edits; try again");
        }
        log(`store: the folder scan failed; outside edits not recorded this time: ${describeErr(err)}`);
        return false;
      }
      if (strict) {
        // A target path the scan could not read (mid-save, unreadable), would not read (too large), or would
        // not follow (symlink) holds bytes nobody checked: never overwrite them.
        // A too-large file DraftMesh itself put there (its bytes are the tip's) is checked by hashing it here.
        let unchecked: ScanResult["skipped"][number] | undefined;
        for (const skip of r.skipped) {
          if (!UNCHECKED.has(skip.reason)) continue;
          if (skip.reason === "too_large") {
            const want = tip.get(skip.path)?.sha256;
            const state = want === undefined ? null : await tree.fileState(skip.path);
            if (state !== null && state !== "other" && state.sha256 === want) continue;
          }
          unchecked = skip;
          break;
        }
        if (unchecked !== undefined) {
          log(`store: a save was refused: "${unchecked.path}" could not be checked for outside edits (${unchecked.reason})`);
          if (await isStandingSkip(root, unchecked)) {
            throw new StorePathRefusedError(
              `"${unchecked.path}" in the workspace folder ${STANDING.get(unchecked.reason)}, so DraftMesh could not check it for edits made outside DraftMesh. Nothing was saved; fix or move that file, then save again.`,
              unchecked.path
            );
          }
          throw new StoreBusyError(
            `version store: "${unchecked.path}" could not be checked for outside edits (${UNCHECKED.get(unchecked.reason)}); try again`
          );
        }
      }
      for (const [path, entry] of r.index) index.set(path, entry);
      const inScope = scope.full ? null : new Set(scope.paths);
      const writes = new Map<string, Uint8Array>();
      const deletions: string[] = [];
      for (const change of r.changes) {
        const { path } = change;
        if (excluded.has(path) || !isFolderPath(path)) continue;
        if (inScope !== null && !inScope.has(path)) continue;
        if (change.bytes === null) {
          if (r.complete && tip.has(path)) deletions.push(path);
        } else if (tip.get(path)?.sha256 !== sha256Hex(change.bytes)) {
          writes.set(path, change.bytes);
        }
      }
      if (writes.size === 0 && deletions.length === 0) return true;
      adopting = true;
      try {
        if (writes.size > 0) {
          const paths = [...writes.keys()].sort(codeUnitCompare);
          const empty = (await tx.head()) === null;
          const n = paths.length;
          const id = await tx.commit({
            files: Object.fromEntries(paths.map((p): [string, Uint8Array] => [p, writes.get(p)!])),
            message: empty ? `Imported ${n} file(s) from the folder` : `Changed outside DraftMesh: ${n} file(s)`,
            author: { ...FILESYSTEM_AUTHOR, timestampMs: now() },
            kind: empty ? "import" : "save",
          });
          notify(id, paths, paths.filter((p) => !tip.has(p)), []);
        }
        if (deletions.length > 0) {
          const paths = [...deletions].sort(codeUnitCompare);
          const id = await tx.commit({
            files: {},
            deletePaths: paths,
            message: `Deleted outside DraftMesh: ${paths.length} file(s)`,
            author: { ...FILESYSTEM_AUTHOR, timestampMs: now() },
            kind: "delete",
          });
          notify(id, paths, [], paths);
        }
      } finally {
        adopting = false;
      }
      return true;
    }

    let inflight: Promise<void> | null = null;
    let closing: Promise<void> | null = null;

    function fullAdoptCoalesced(): Promise<void> {
      if (inflight !== null) return inflight;
      inflight = kit
        .withWriteLock(async (tx) => {
          dirty = false;
          await adopt(tx, { full: true }, false);
        })
        .catch((err: unknown) => {
          log(`store: recording outside edits failed: ${describeErr(err)}`);
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    }

    let watcherStop: (() => void) | null = null;

    async function refreshForRead(): Promise<void> {
      if (scanner === null || closing !== null) return;
      if (inflight !== null) return inflight;
      if (!dirty && (watcherStop !== null || now() - lastFullScanAt < throttleMs)) return;
      return fullAdoptCoalesced();
    }

    // ---- open: recover, adopt, watch ------------------------------------------------
    await kit.withWriteLock(async (tx) => {
      await resumePending();
      try {
        await adopt(tx, { full: true }, false);
      } catch (err) {
        if (err instanceof SimulatedCrash) throw err;
        log(`store: recording outside edits at open failed: ${describeErr(err)}`);
      }
    });

    let debounce: ReturnType<typeof setTimeout> | null = null;
    if (scanner?.watch !== undefined && input.watch !== false) {
      watcherStop = scanner.watch(root, () => {
        if (closing !== null) return;
        dirty = true;
        backend.invalidateHead();
        if (debounce !== null) clearTimeout(debounce);
        debounce = setTimeout(() => {
          debounce = null;
          if (closing === null) void fullAdoptCoalesced();
        }, BACKGROUND_DEBOUNCE_MS);
        debounce.unref?.();
      });
    }

    // ---- the backend handed out ------------------------------------------------------
    function targetPaths(c: CommitInput): string[] {
      const set = new Set<string>([
        ...Object.keys(c.files),
        ...(c.deletePaths ?? []),
        ...Object.keys(c.expectedDocuments ?? {}),
        ...Object.keys(c.staged ?? {}),
      ]);
      return [...set].filter(isFolderPath).sort(codeUnitCompare);
    }

    const backend: FsBackend & Pick<CommitGraphBackend, "ancestorWithin" | "pathOidAt" | "blobOids" | "blobEntries"> = {
      ...kit,
      async commit(c) {
        return kit.withWriteLock(async (tx) => {
          if (scanner === null) {
            await resumePending();
            return tx.commit(c);
          }
          // Dirty: the full scan the watcher asked for. If it fails, the save is not blocked on it. Either way the
          // paths this commit touches are then checked strictly (a full scan only skips a path it could not
          // read; the targeted check refuses): a save never overwrites bytes nobody read.
          if (dirty) {
            dirty = false;
            if (!(await adopt(tx, { full: true }, false))) dirty = true;
          }
          await adopt(tx, { full: false, paths: targetPaths(c) }, true);
          return tx.commit(c);
        });
      },
      async head(ref) {
        if (isHeadRef(ref)) await refreshForRead();
        return kit.head(ref);
      },
      async log(opts) {
        if ((opts?.cursor ?? null) === null && isHeadRef(opts?.ref)) await refreshForRead();
        return kit.log(opts);
      },
      async snapshot(ref, opts) {
        if (isHeadRef(ref)) await refreshForRead();
        return kit.snapshot(ref, opts);
      },
      async readFile(ref, path) {
        if (isHeadRef(ref)) await refreshForRead();
        return kit.readFile!(ref, path);
      },
      async pathOidAt(ref, path) {
        if (isHeadRef(ref)) await refreshForRead();
        return kit.pathOidAt!(ref, path);
      },
      async blobOids(ref, opts) {
        if (isHeadRef(ref)) await refreshForRead();
        return kit.blobOids!(ref, opts);
      },
      async blobEntries(ref, opts) {
        if (isHeadRef(ref)) await refreshForRead();
        return kit.blobEntries!(ref, opts);
      },
      async diff(a, b) {
        if (isHeadRef(a) || isHeadRef(b)) await refreshForRead();
        return kit.diff(a, b);
      },
      async parentOf(ref) {
        if (isHeadRef(ref)) await refreshForRead();
        return kit.parentOf!(ref);
      },
      async ancestorWithin(tip, candidate, limit) {
        if (isHeadRef(tip)) await refreshForRead();
        return kit.ancestorWithin!(tip, candidate, limit);
      },
      async versionsOf(q) {
        await refreshForRead();
        return kit.versionsOf(q);
      },
      async tombstones(q) {
        await refreshForRead();
        return kit.tombstones!(q);
      },
    };

    return {
      backend,
      close() {
        closing ??= (async () => {
          if (debounce !== null) clearTimeout(debounce);
          debounce = null;
          const stop = watcherStop;
          watcherStop = null;
          try {
            stop?.();
          } catch (err) {
            log(`store: stopping the folder watcher failed: ${describeErr(err)}`);
          }
          await inflight?.catch(() => {});
          await kit.withWriteLock(async () => {}).catch(() => {});
          await layer.close();
        })();
        return closing;
      },
    };
  } catch (err) {
    await layer.close();
    throw err;
  }
}
