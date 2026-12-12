// The documents this browser opened most recently, per workspace (epic #406).
//
// The palette's empty query has to show SOMETHING, and "the files you were
// just in" is the only list the app can produce without asking the daemon for
// anything. Nothing else in this app records it: docs-store knows what exists,
// navStack knows where you are *now* and forgets on reload.
//
// Scope is deliberately one browser: this is a convenience, not a fact about
// the workspace, so it lives in `localStorage` and never travels. Every read
// and write is wrapped — Safari's private mode throws on `localStorage` access
// itself, not merely on `setItem`, and a palette that cannot open because a
// convenience list failed would be a far worse bug than a missing section.
//
// Per-workspace keys rather than one blob: a workspace is unregistered by
// removing one key, and two workspaces cannot push each other out of the cap.

/** The slice of `Storage` this module uses — so a test can hand it a fake. */
export interface RecentDocsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface RecentDoc {
  path: string;
  /** Epoch ms of the most recent open. */
  at: number;
}

/** Newest-first, capped. Beyond this a "recent" list is just history. */
const MAX_PER_WORKSPACE = 20;

const KEY_PREFIX = "dm.recentDocs.";

function keyFor(ws: string): string {
  return `${KEY_PREFIX}${ws}`;
}

/**
 * The browser's storage, or null when there isn't one.
 *
 * Reading `window.localStorage` is itself the throwing operation in a locked
 * -down browser, which is why the access — not just the call — sits in a try.
 */
function defaultStorage(): RecentDocsStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Parse a stored blob into rows, dropping anything that doesn't narrow.
 *
 * Storage is a value the user (or a previous version of this code) can have
 * written, so every field is checked. A malformed blob reads as an empty list
 * rather than throwing — the next `rememberRecentDoc` then overwrites it.
 */
function parse(raw: string | null): RecentDoc[] {
  if (raw === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const out: RecentDoc[] = [];
  for (const row of value) {
    if (row === null || typeof row !== "object") continue;
    const path = (row as { path?: unknown }).path;
    const at = (row as { at?: unknown }).at;
    if (typeof path !== "string" || path === "") continue;
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    out.push({ path, at });
  }
  return out;
}

/**
 * Record that `path` was opened in `ws` at `at`.
 *
 * Re-opening a document MOVES it to the front rather than adding a second row
 * — a recents list whose five rows are one document opened five times is
 * useless — and the newer `at` wins, so the printed age is the last open.
 *
 * Never throws. A full or unavailable storage silently records nothing; the
 * palette then shows a shorter list, which is the correct degradation.
 */
export function rememberRecentDoc(
  ws: string,
  path: string,
  at: number,
  storage: RecentDocsStorage | null = defaultStorage()
): void {
  if (storage === null) return;
  if (ws === "" || path === "") return;
  if (!Number.isFinite(at)) return;
  try {
    const existing = parse(storage.getItem(keyFor(ws)));
    const next: RecentDoc[] = [{ path, at }];
    for (const row of existing) {
      if (row.path === path) continue;
      next.push(row);
      if (next.length >= MAX_PER_WORKSPACE) break;
    }
    storage.setItem(keyFor(ws), JSON.stringify(next));
  } catch {
    // Quota, private mode, a disabled store — all of them mean "no recents".
  }
}

/**
 * Issue #1734: a document was renamed. Its recent row now names the new path,
 * keeping its time; a row already at the new path keeps the newer time. Never
 * throws, and writes nothing when no row named the old path.
 */
export function renameRecentDoc(
  ws: string,
  from: string,
  to: string,
  storage: RecentDocsStorage | null = defaultStorage()
): void {
  if (storage === null || ws === "" || from === "" || to === "" || from === to) return;
  try {
    const existing = parse(storage.getItem(keyFor(ws)));
    const moved = existing.find((row) => row.path === from);
    if (moved === undefined) return;
    const prior = existing.find((row) => row.path === to);
    const at = prior === undefined ? moved.at : Math.max(prior.at, moved.at);
    const next: RecentDoc[] = [];
    let placed = false;
    for (const row of existing) {
      if (row.path === from || row.path === to) {
        if (!placed) next.push({ path: to, at });
        placed = true;
        continue;
      }
      next.push(row);
    }
    storage.setItem(keyFor(ws), JSON.stringify(next));
  } catch {
    // As rememberRecentDoc: no usable storage means no recents to fix.
  }
}

/**
 * The workspace's recent documents, newest first.
 *
 * Sorted on read as well as written in order: a blob written by a different
 * tab (or an older build) may not be ordered, and the palette renders this
 * list straight down the page.
 */
export function readRecentDocs(
  ws: string,
  limit: number = MAX_PER_WORKSPACE,
  storage: RecentDocsStorage | null = defaultStorage()
): RecentDoc[] {
  if (storage === null || ws === "" || limit <= 0) return [];
  let rows: RecentDoc[];
  try {
    rows = parse(storage.getItem(keyFor(ws)));
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const deduped: RecentDoc[] = [];
  for (const row of [...rows].sort((a, b) => b.at - a.at)) {
    if (seen.has(row.path)) continue;
    seen.add(row.path);
    deduped.push(row);
    if (deduped.length >= limit) break;
  }
  return deduped;
}
