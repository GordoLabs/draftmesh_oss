// Client-side stale-while-revalidate cache for a workspace's document list.
//
// Purpose: re-opening a recently used workspace should render its tree with
// ZERO spinner. The full drained doc list is persisted to localStorage keyed
// by opaque workspace id; on the next open() the cached list is shown
// immediately while the normal full fetch runs behind it.
//
// NFR: Trust-boundary & Failure-classification
//   - Everything read back is UNTRUSTED: it may have been written by an older
//     app version, truncated, or injected. Parse defensively; anything that
//     does not match the exact current schema (including a workspace-id
//     mismatch) is discarded AND removed.
//   - Every localStorage access is wrapped: private-browsing policies, quota
//     exhaustion, and blocked-storage errors must never throw or block render.
//   - localStorage is origin-scoped, so cloud and desktop deployments cannot
//     collide; no cross-origin reasoning is needed here.
//
// Caps: a list whose serialized payload exceeds MAX_ENTRY_BYTES is not
// persisted at all (a huge workspace is not worth the quota, and a partial
// write would be worse than none), and at most MAX_CACHED_WORKSPACES entries
// are retained — the oldest by storedAt are evicted on each write.
//
// This is the ONLY place localStorage is touched for the doc list.

import type { DocListItem } from "@draftmesh/contracts";

/** Bumped whenever the persisted shape changes; older entries are discarded. */
export const DOCS_CACHE_SCHEMA_VERSION = 1;

export const DOCS_CACHE_KEY_PREFIX = "dm.docsCache.";

/** Skip persisting payloads larger than ~1 MB. */
export const MAX_ENTRY_BYTES = 1_000_000;

/** Keep at most this many workspaces cached; oldest storedAt evicted first. */
export const MAX_CACHED_WORKSPACES = 8;

export interface DocsCacheEntry {
  ws: string;
  docs: DocListItem[];
  /** Epoch ms at which the full drain completed. */
  storedAt: number;
}

export function docsCacheKey(ws: string): string {
  return `${DOCS_CACHE_KEY_PREFIX}${ws}`;
}

/**
 * The localStorage implementation, or null when unavailable (node/SSR, storage
 * blocked). Never throws — merely touching `localStorage` can throw in some
 * browser privacy modes.
 */
function storage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/**
 * Same defensive discipline as parseDocListPage: validate-then-use. Returns
 * null when the payload is unusable for `ws`.
 */
function parseEntry(raw: string, ws: string): DocsCacheEntry | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (body === null || typeof body !== "object") return null;
  const rec = body as Record<string, unknown>;
  if (rec["v"] !== DOCS_CACHE_SCHEMA_VERSION) return null;
  if (rec["ws"] !== ws) return null;
  const storedAt = rec["storedAt"];
  if (typeof storedAt !== "number" || !Number.isFinite(storedAt)) return null;
  const rawDocs = rec["docs"];
  if (!Array.isArray(rawDocs)) return null;

  const docs: DocListItem[] = [];
  for (const item of rawDocs) {
    if (item === null || typeof item !== "object") return null;
    const docRec = item as Record<string, unknown>;
    const path = docRec["path"];
    if (typeof path !== "string") return null;
    const byteSize = docRec["byteSize"];
    const modifiedAt = docRec["modifiedAt"];
    const createdAt = docRec["createdAt"];
    // #406: `title` round-trips through the cache like its four siblings.
    // `writeDocsCache` stringifies the rows wholesale, so the write side needs
    // nothing — dropping it HERE would mean a warm open renders untitled rows
    // that a cold open renders titled, which reads as the title flickering in.
    // Same validate-then-use rule as the siblings: a wrong TYPE discards the
    // whole entry rather than silently blanking one row.
    const title = docRec["title"];
    if (byteSize !== undefined && typeof byteSize !== "number") return null;
    if (modifiedAt !== undefined && typeof modifiedAt !== "string") return null;
    if (createdAt !== undefined && typeof createdAt !== "string") return null;
    if (title !== undefined && typeof title !== "string") return null;
    const doc: DocListItem = { path };
    if (typeof byteSize === "number") doc.byteSize = byteSize;
    if (typeof modifiedAt === "string") doc.modifiedAt = modifiedAt;
    if (typeof createdAt === "string") doc.createdAt = createdAt;
    if (typeof title === "string") doc.title = title;
    docs.push(doc);
  }
  return { ws, docs, storedAt };
}

/**
 * Read the cached doc list for `ws`, or null when absent/unusable. A malformed
 * or schema-mismatched entry is removed as a side effect so it can never be
 * re-parsed on a later open. Never throws.
 */
export function readDocsCache(ws: string): DocsCacheEntry | null {
  const store = storage();
  if (store === null) return null;
  const key = docsCacheKey(ws);
  let raw: string | null;
  try {
    raw = store.getItem(key);
  } catch {
    return null;
  }
  if (raw === null) return null;

  const entry = parseEntry(raw, ws);
  if (entry === null) {
    try {
      store.removeItem(key);
    } catch {
      // Intentionally swallowed — an un-removable stale entry is harmless.
    }
    return null;
  }
  return entry;
}

/** Remove the cached entry for one workspace. Never throws. */
export function clearDocsCache(ws: string): void {
  const store = storage();
  if (store === null) return;
  try {
    store.removeItem(docsCacheKey(ws));
  } catch {
    // Intentionally swallowed.
  }
}

/**
 * Enumerate our cache keys with their storedAt, oldest-parseable-first sort
 * done by the caller. Keys whose payload is unreadable sort oldest (storedAt
 * 0) so eviction clears them out first.
 */
function cachedKeys(store: Storage): Array<{ key: string; storedAt: number }> {
  const out: Array<{ key: string; storedAt: number }> = [];
  try {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key === null || !key.startsWith(DOCS_CACHE_KEY_PREFIX)) continue;
      let storedAt = 0;
      try {
        const raw = store.getItem(key);
        if (raw !== null) {
          const body: unknown = JSON.parse(raw);
          if (body !== null && typeof body === "object") {
            const at = (body as Record<string, unknown>)["storedAt"];
            if (typeof at === "number" && Number.isFinite(at)) storedAt = at;
          }
        }
      } catch {
        // Unparseable → storedAt 0 → first to be evicted.
      }
      out.push({ key, storedAt });
    }
  } catch {
    return out;
  }
  return out;
}

/**
 * Persist the fully-drained doc list for `ws`. A legitimately empty list IS
 * persisted (an empty workspace should also open without a spinner). Payloads
 * over MAX_ENTRY_BYTES are skipped entirely, and the total number of cached
 * workspaces is trimmed to MAX_CACHED_WORKSPACES (most recent storedAt kept).
 * Never throws.
 */
export function writeDocsCache(ws: string, docs: DocListItem[], now: number = Date.now()): void {
  const store = storage();
  if (store === null) return;
  const key = docsCacheKey(ws);

  let payload: string;
  try {
    payload = JSON.stringify({
      v: DOCS_CACHE_SCHEMA_VERSION,
      ws,
      storedAt: now,
      docs,
    });
  } catch {
    return;
  }
  if (payload.length > MAX_ENTRY_BYTES) {
    // Too big to be worth the quota; drop any older entry so we never serve a
    // stale list for a workspace whose current list we refused to cache.
    clearDocsCache(ws);
    return;
  }

  try {
    store.setItem(key, payload);
  } catch {
    // Quota/blocked — nothing else to do; the next open just fetches cold.
    return;
  }

  // Evict oldest beyond the cap (the entry just written always survives: it
  // carries the newest storedAt).
  const entries = cachedKeys(store);
  if (entries.length <= MAX_CACHED_WORKSPACES) return;
  entries.sort((a, b) => a.storedAt - b.storedAt);
  for (const victim of entries.slice(0, entries.length - MAX_CACHED_WORKSPACES)) {
    try {
      store.removeItem(victim.key);
    } catch {
      // Intentionally swallowed.
    }
  }
}
