// asset-cache.ts — one document's image object URLs, shared by every surface
// that paints them (issue #512).
//
// Before this, each surface minted its own object URL per `<img>`: the CM6
// block widgets (deleted in #1460 U4), `DmImage` (markdown-view.tsx) and the
// PM image NodeView (pm/pm-image.ts). A rendered block is rebuilt whenever its
// block's bytes change, and a rebuilt `<img>` started SRCLESS — the layout
// collapsed to alt text, then the image was re-read through the authed asset
// door (a head resolve + tree walk + decrypt per image on the cloud host) and
// the layout jumped back. Viewers got that on every remote autosave, authors on
// every keystroke in the block.
//
// The cache keys on the RESOLVED workspace-relative path and hands out leases:
//
//   - `acquire(path)` returns a lease whose `url` is available SYNCHRONOUSLY
//     when the bytes are already cached, so a rebuilt `<img>` gets its `src`
//     in the same `toDOM` call that creates it. Concurrent acquires of one
//     path share one fetch.
//   - A lease holds a reference. A referenced URL is never revoked — it may be
//     on screen. An unreferenced entry is kept (a widget scrolled out of the
//     viewport and back, or rebuilt, finds it) until more than `maxIdle`
//     unreferenced entries pile up, when the oldest is EVICTED and revoked.
//   - `dispose()` is the document-close point: it revokes every URL and
//     forgets every entry. It is restartable — a later `acquire` simply
//     fetches again — because document-view.tsx wires it through an effect
//     cleanup, and StrictMode runs setup → cleanup → setup on one instance.
//
//   - `invalidate()` is the "the document refreshed" point (round-1 verify
//     F3): the bytes behind a path may have been overwritten in place by
//     something outside the editor (an agent's save_doc with contentBase64, a
//     script on disk), and nothing else would ever re-read them while the doc
//     stays open. Idle entries are dropped outright. A LEASED entry is only
//     marked stale — its URL may be on screen, so it is never revoked under
//     its holders — and the next `acquire` of that path fetches fresh bytes
//     instead of sharing it; the stale entry is revoked once its last holder
//     releases. It costs no read by itself: only a surface that asks again
//     pays for one. #1460 U4: the one ProseMirror view stays mounted across
//     modes, so its images ask again on the refresh itself (`onRefresh`):
//     each displayed image of the refreshed document is re-read once.
//
// A failed read is NOT cached: the entry is dropped so the next acquire (a
// later rebuild, a re-open) retries rather than pinning alt text for the
// session. Guest/share/mobile surfaces pass no cache and keep their original
// per-image fetch — every consumer treats the cache as optional.

import type { AssetFetcher } from "../ui/doc-links";

export interface AssetLease {
  /** The object URL, synchronously, when the bytes were already cached at
   *  acquire time; null while a fetch is still in flight. */
  readonly url: string | null;
  /** Resolves the object URL, or null when the read failed (or the cache was
   *  disposed first). Never rejects. */
  readonly ready: Promise<string | null>;
  /** Drop this lease's reference. Idempotent. */
  release(): void;
}

export interface DocAssetCache {
  acquire(path: string): AssetLease;
  /** The document refreshed: drop idle entries, and make the next `acquire`
   *  of a leased one read fresh bytes (see the module comment). */
  invalidate(): void;
  /** Revoke every URL and forget every entry — the document closed. */
  dispose(): void;
  /**
   * #1460 U4: call `listener` after every `invalidate()`. A surface that stays
   * mounted across a refresh (the one ProseMirror view, in every mode — there
   * is no longer a remount per mode to ask again) re-acquires the paths it
   * shows from here. Returns the unsubscribe.
   */
  onRefresh?(listener: () => void): () => void;
}

interface Entry {
  refs: number;
  url: string | null;
  ready: Promise<string | null>;
  /** Invalidated while leased: never handed to a new `acquire`. */
  stale: boolean;
  /** Replaced in `entries` by a fresh read; revoked when `refs` reaches 0. */
  retired: boolean;
}

/** Unreferenced entries kept for reuse before the oldest is evicted. */
const DEFAULT_MAX_IDLE = 32;

export function createDocAssetCache(
  fetchAsset: AssetFetcher,
  options?: { maxIdle?: number }
): DocAssetCache {
  const maxIdle = options?.maxIdle ?? DEFAULT_MAX_IDLE;
  const entries = new Map<string, Entry>();
  /** Unreferenced paths, oldest first (a Set iterates in insertion order). */
  const idle = new Set<string>();
  /** Stale entries a fresh read replaced, still held by some lease. */
  const retired = new Set<Entry>();
  /** Bumped by `dispose()`, so a fetch that lands after it can tell. */
  let generation = 0;

  const evict = (path: string): void => {
    const entry = entries.get(path);
    idle.delete(path);
    if (entry === undefined) return;
    entries.delete(path);
    if (entry.url !== null) URL.revokeObjectURL(entry.url);
  };

  const trimIdle = (): void => {
    for (const path of idle) {
      if (idle.size <= maxIdle) return;
      evict(path);
    }
  };

  const load = (path: string, entry: Entry, gen: number): Promise<string | null> =>
    (async () => {
      let blob: Blob | null = null;
      try {
        blob = await fetchAsset(path);
      } catch {
        blob = null;
      }
      const live = gen === generation && entries.get(path) === entry;
      // A retired entry's read still belongs to the leases that hold it: they
      // are waiting on `ready` for something to paint.
      const heldRetired = gen === generation && entry.retired && entry.refs > 0;
      if (blob === null) {
        if (live) {
          entries.delete(path);
          idle.delete(path);
        }
        return null;
      }
      if (!live && !heldRetired) return null;
      let url: string;
      try {
        url = URL.createObjectURL(blob);
      } catch {
        // A platform without object URLs is a fetch failure by another name.
        if (live) {
          entries.delete(path);
          idle.delete(path);
        }
        return null;
      }
      entry.url = url;
      if (live) trimIdle();
      return url;
    })();

  const refreshListeners = new Set<() => void>();
  return {
    acquire(path) {
      let entry = entries.get(path);
      if (entry !== undefined && entry.stale) {
        // Invalidated while on screen: leave it to its holders, read afresh.
        entries.delete(path);
        entry.retired = true;
        retired.add(entry);
        entry = undefined;
      }
      if (entry === undefined) {
        const created: Entry = {
          refs: 0,
          url: null,
          ready: Promise.resolve(null),
          stale: false,
          retired: false,
        };
        entries.set(path, created);
        created.ready = load(path, created, generation);
        entry = created;
      }
      const held = entry;
      held.refs += 1;
      idle.delete(path);
      let released = false;
      return {
        url: held.url,
        ready: held.ready,
        release() {
          if (released) return;
          released = true;
          held.refs -= 1;
          if (held.refs > 0) return;
          if (held.retired) {
            // The last holder of bytes a fresh read replaced.
            if (retired.delete(held) && held.url !== null) URL.revokeObjectURL(held.url);
            return;
          }
          // A lease on an entry that was since dropped (failed, evicted,
          // disposed) has nothing left to account for.
          if (entries.get(path) !== held) return;
          // Invalidated while held: nobody holds it now, so drop it rather
          // than keep possibly-overwritten bytes for the next acquire.
          if (held.stale) {
            evict(path);
            return;
          }
          idle.add(path);
          trimIdle();
        },
      };
    },
    onRefresh(listener) {
      refreshListeners.add(listener);
      return () => {
        refreshListeners.delete(listener);
      };
    },
    invalidate() {
      for (const [path, entry] of Array.from(entries)) {
        if (entry.refs === 0) evict(path);
        else entry.stale = true;
      }
      for (const listener of Array.from(refreshListeners)) listener();
    },
    dispose() {
      generation += 1;
      for (const entry of entries.values()) {
        if (entry.url !== null) URL.revokeObjectURL(entry.url);
      }
      for (const entry of retired) {
        if (entry.url !== null) URL.revokeObjectURL(entry.url);
      }
      entries.clear();
      idle.clear();
      retired.clear();
    },
  };
}
