// Issue #450 — re-list an open Files tree when its workspace's SET of paths
// changes.
//
// `workspace.file.changed` only ever refreshes the document a client has open,
// so a file written straight to disk (or created by an agent, or pulled from a
// teammate) never reached the tree until a full reload. The daemon now sends a
// workspace-scoped `workspace.paths.changed` whenever a capture/commit adds or
// removes a listable path; this scheduler turns those — and the window
// regaining focus, the belt-and-braces fallback — into one silent
// `DocsStore.refresh(ws)` per workspace per burst.
//
// Debounced because a bulk change (a `git checkout`, an unzip, a pull) arrives
// as a run of captures, and each re-list drains every page of the listing.
// Only a workspace the tree has ALREADY expanded is refreshed: creating a
// store here would expand a workspace nobody opened (ensureWorkspace's first
// open() is itself the fetch that a later expand issues).

//
// Issue #518: debouncing alone is not enough — an agent writing a doc every
// second leaves a 250 ms quiet gap after each write, so every write drained
// the whole listing. On top of the debounce, re-lists of one
// workspace are throttled to one per TREE_RELIST_THROTTLE_MS, leading and
// trailing: the first change re-lists after the debounce, changes inside the
// window collapse into ONE trailing re-list at the window's end, so the last
// event in a burst is always reflected.

import type { DocTreeStore } from "./doc-tree-store";

export const TREE_RELIST_DEBOUNCE_MS = 250;
/** Issue #518: at most one re-list per workspace per this window. */
export const TREE_RELIST_THROTTLE_MS = 2500;

export interface TreeRelistScheduler {
  /** Queue a silent re-list of `ws`'s tree; bursts coalesce per debounce/throttle window. */
  schedule(ws: string): void;
  /** Drop anything queued (unmount). Safe to call repeatedly; schedule() works again after. */
  cancel(): void;
}

export interface TreeRelistSchedulerDeps {
  treeStore: Pick<DocTreeStore, "getWorkspace">;
  /**
   * Issue #633: called on every fired re-list, tree expanded or not, with the
   * same debounce and throttle. The shell uses it to refresh the workspace
   * map (the landing page's document count and directories), which is
   * fetched only on mount and by its Refresh button otherwise — so a
   * document a resolve or a pull restored stayed at "0 documents" until a
   * navigation.
   */
  onRelist?: (ws: string) => void;
  debounceMs?: number;
  throttleMs?: number;
  now?: () => number;
}

export function createTreeRelistScheduler(deps: TreeRelistSchedulerDeps): TreeRelistScheduler {
  const debounceMs = deps.debounceMs ?? TREE_RELIST_DEBOUNCE_MS;
  const throttleMs = deps.throttleMs ?? TREE_RELIST_THROTTLE_MS;
  const now = deps.now ?? Date.now;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  // When each workspace last re-listed — survives cancel() so a StrictMode
  // remount cannot be used to bypass the throttle.
  const lastFiredAt = new Map<string, number>();

  function fire(ws: string): void {
    timers.delete(ws);
    lastFiredAt.set(ws, now());
    // refresh() never rejects and no-ops for a store that never loaded.
    void deps.treeStore.getWorkspace(ws)?.refresh(ws);
    deps.onRelist?.(ws);
  }

  return {
    schedule(ws: string): void {
      const existing = timers.get(ws);
      if (existing !== undefined) clearTimeout(existing);
      // Debounced, but never earlier than the throttle window allows: a
      // change inside the window is carried by the window's trailing re-list.
      const t = now();
      const last = lastFiredAt.get(ws);
      const due = Math.max(t + debounceMs, last === undefined ? 0 : last + throttleMs);
      timers.set(ws, setTimeout(() => fire(ws), due - t));
    },
    cancel(): void {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
