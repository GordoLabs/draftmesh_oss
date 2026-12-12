// The workspaces this browser opened most recently (epic #406, Phase 2).
//
// The workspace SWITCHER leads with "the ones you were just in" — a list the
// registry itself cannot produce: `workspaces-store` knows what is registered
// and in what order the daemon happens to return it, never what this person
// actually works in. `recent-docs.ts` records the same fact one level down
// (documents within one workspace); this is its sibling one level up, and the
// two are deliberately separate keys — unregistering a workspace clears its
// document list without disturbing anybody else's.
//
// Scope is one browser, like recent-docs: a convenience, not a fact about the
// account, so it lives in `localStorage` and never travels. Every read and
// write is wrapped — merely TOUCHING `window.localStorage` throws in Safari's
// private mode, and a switcher that cannot open because a convenience list
// failed would be a far worse bug than a switcher with no "Recent" section.
//
// One key, not one per workspace (the opposite of recent-docs): the whole
// point of this list is the ORDER ACROSS workspaces, which per-workspace keys
// could only reconstruct by enumerating storage on every render.

/** The slice of `Storage` this module uses — so a test can hand it a fake. */
export interface RecentWorkspacesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface RecentWorkspace {
  /** Opaque workspace ulid. */
  ws: string;
  /** Epoch ms of the most recent open. */
  at: number;
}

export type WorkspaceBootFallback = "desktop-sole" | "phone-first";
export type WorkspaceBootDecision =
  | { kind: "select"; ws: string; reason: "recent" | "sole" | "first" }
  | { kind: "wait"; ws: string; reason: "recent" | "sole" | "first" }
  | { kind: "none" };

interface BootWorkspace {
  ws: string;
  reach?: "device" | "cloud";
  availability: "available" | "attaching" | "unavailable";
}

/** Pure cold-start choice. Recent ids are joined to the current list first. */
export function chooseWorkspaceOnBoot(
  rows: readonly BootWorkspace[],
  recents: readonly Pick<RecentWorkspace, "ws">[],
  fallback: WorkspaceBootFallback
): WorkspaceBootDecision {
  const local = rows.filter((row) => row.reach !== "cloud");
  const byId = new Map(local.map((row) => [row.ws, row]));
  for (const recent of recents) {
    const row = byId.get(recent.ws);
    if (row === undefined || row.availability === "unavailable") continue;
    return row.availability === "attaching"
      ? { kind: "wait", ws: row.ws, reason: "recent" }
      : { kind: "select", ws: row.ws, reason: "recent" };
  }
  const candidate = fallback === "desktop-sole"
    ? (local.length === 1 ? local[0] : undefined)
    : local[0];
  if (candidate === undefined || candidate.availability === "unavailable") return { kind: "none" };
  const reason = fallback === "desktop-sole" ? "sole" as const : "first" as const;
  return candidate.availability === "attaching"
    ? { kind: "wait", ws: candidate.ws, reason }
    : { kind: "select", ws: candidate.ws, reason };
}

/** Beyond this a "recent" list is just history. */
const MAX_WORKSPACES = 20;

export const RECENT_WORKSPACES_KEY = "dm.recentWorkspaces";

/**
 * The browser's storage, or null when there isn't one.
 *
 * Reading `window.localStorage` is itself the throwing operation in a locked
 * down browser, which is why the access — not just the call — sits in a try.
 */
function defaultStorage(): RecentWorkspacesStorage | null {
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
 * rather than throwing — the next `rememberWorkspaceOpened` overwrites it.
 */
function parse(raw: string | null): RecentWorkspace[] {
  if (raw === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const out: RecentWorkspace[] = [];
  for (const row of value) {
    if (row === null || typeof row !== "object") continue;
    const ws = (row as { ws?: unknown }).ws;
    const at = (row as { at?: unknown }).at;
    if (typeof ws !== "string" || ws === "") continue;
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    out.push({ ws, at });
  }
  return out;
}

/**
 * Record that `ws` was opened at `at`.
 *
 * Re-opening a workspace MOVES it to the front rather than adding a second row
 * — a recents list whose five rows are one workspace opened five times is
 * useless — and the newer `at` wins, so the printed age is the last open.
 *
 * Never throws. A full or unavailable storage silently records nothing; the
 * switcher then shows a shorter list, which is the correct degradation.
 */
export function rememberWorkspaceOpened(
  ws: string,
  at: number,
  storage: RecentWorkspacesStorage | null = defaultStorage()
): void {
  if (storage === null) return;
  if (ws === "") return;
  if (!Number.isFinite(at)) return;
  try {
    const existing = parse(storage.getItem(RECENT_WORKSPACES_KEY));
    const next: RecentWorkspace[] = [{ ws, at }];
    for (const row of existing) {
      if (row.ws === ws) continue;
      next.push(row);
      if (next.length >= MAX_WORKSPACES) break;
    }
    storage.setItem(RECENT_WORKSPACES_KEY, JSON.stringify(next));
  } catch {
    // Quota, private mode, a disabled store — all of them mean "no recents".
  }
}

/**
 * The recently opened workspaces, newest first, deduped.
 *
 * Sorted on read as well as written in order: a blob written by a different
 * tab (or an older build) may not be ordered, and the switcher renders this
 * list straight down the page.
 *
 * Rows for workspaces that no longer exist are NOT filtered here — this module
 * has no registry to check against. The caller joins against its own list and
 * drops what it cannot resolve, which is also what makes an unregister
 * self-healing without a second write.
 */
export function readRecentWorkspaces(
  limit: number = MAX_WORKSPACES,
  storage: RecentWorkspacesStorage | null = defaultStorage()
): RecentWorkspace[] {
  if (storage === null || limit <= 0) return [];
  let rows: RecentWorkspace[];
  try {
    rows = parse(storage.getItem(RECENT_WORKSPACES_KEY));
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const deduped: RecentWorkspace[] = [];
  for (const row of [...rows].sort((a, b) => b.at - a.at)) {
    if (seen.has(row.ws)) continue;
    seen.add(row.ws);
    deduped.push(row);
    if (deduped.length >= limit) break;
  }
  return deduped;
}
