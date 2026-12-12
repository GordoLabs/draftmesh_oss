// ---------------------------------------------------------------------------
// The folder watcher behind WorkingTreeScanner.watch (p3-interfaces §5): one
// recursive fs.watch on the working-tree root; `onDirty` fires on any event
// that could be an outside edit. Events inside a refused location (any dot
// segment: DraftMesh's own .draftmesh/ and .dm-tmp-* files, .git/, editor
// swap files) or inside node_modules are ignored — the scanner never looks
// there, so they can never be an edit to adopt. An event with no filename is
// dirty (the platform could not say what changed).
//
// When recursive watching is unavailable (throws at start) or the watcher
// fails later (e.g. ENOSPC: the inotify watch limit), it logs once and falls
// back to polling: `onDirty` every 2 s — the store's scan is cheap on an
// unchanged tree (the stat index skips every read).
// ---------------------------------------------------------------------------

import { watch as fsWatch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { isRefusedSyncLocation } from "@draftmesh/contracts";

export const POLL_INTERVAL_MS = 2000;

export interface WatchOptions {
  /** fs.watch stand-in (tests force the fallback with a failing one). */
  watchImpl?: typeof fsWatch;
  /** Polling interval of the fallback. Default POLL_INTERVAL_MS. */
  pollMs?: number;
  /** Where the one fallback notice goes. Default console.warn. */
  warn?(line: string): void;
}

const errCode = (err: unknown): string =>
  typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : "error";

/** True when an event at this root-relative name could be an outside edit. */
export function isDirtyEvent(filename: string | Buffer | null | undefined): boolean {
  if (filename === null || filename === undefined) return true;
  const name = typeof filename === "string" ? filename : filename.toString("utf8");
  if (name === "") return true;
  if (name.split(/[\\/]/).includes("node_modules")) return false;
  return !isRefusedSyncLocation(name);
}

/** Watch `root` recursively; returns an idempotent stop(). */
export function watchTree(root: string, onDirty: () => void, opts: WatchOptions = {}): () => void {
  const impl = opts.watchImpl ?? fsWatch;
  const pollMs = opts.pollMs ?? POLL_INTERVAL_MS;
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  let stopped = false;
  let watcher: FSWatcher | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let warned = false;

  const fire = (): void => {
    if (stopped) return;
    try {
      onDirty();
    } catch {
      // the store's handler never throws; a throwing one must not kill the watcher
    }
  };

  const closeWatcher = (): void => {
    const w = watcher;
    watcher = null;
    try {
      w?.close();
    } catch {
      // already closed
    }
  };

  const fallBack = (err: unknown): void => {
    if (stopped) return;
    closeWatcher();
    if (!warned) {
      warned = true;
      warn(
        `store: the folder watcher is unavailable (${errCode(err)}); checking for outside edits every ${Math.round(pollMs / 1000)} s instead`
      );
    }
    if (timer !== null) return;
    timer = setInterval(fire, pollMs);
    timer.unref?.();
  };

  try {
    const w = impl(root, { recursive: true, persistent: false }, (_event, filename) => {
      if (isDirtyEvent(filename)) fire();
    });
    watcher = w;
    w.on("error", (err) => fallBack(err));
  } catch (err) {
    fallBack(err);
  }

  return () => {
    if (stopped) return;
    stopped = true;
    closeWatcher();
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
}
