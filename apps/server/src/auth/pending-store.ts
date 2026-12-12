// Phase 6 shared contract: in-memory single-use records with a TTL (p6-interfaces §4).
// No timers: expiry is checked lazily on every call and swept on `put`, so nothing keeps the
// process alive.

import { randomBytes } from "node:crypto";

/** In-memory single-use records with a TTL (OAuth flow state, CLI approval requests, CLI codes).
 *  Single-process by design (the OSS host is one process; documented ceiling). */
export interface PendingStore<T> {
  /** Stores `value` under a fresh 32-byte base64url id. Evicts expired first; when still at `maxEntries`, evicts the oldest. */
  put(value: T): string;
  /** Returns and DELETES the record (single use). null when unknown or expired (expired is deleted too). */
  take(id: string): T | null;
  /** Non-consuming read (approval page re-render). null when unknown or expired. */
  peek(id: string): T | null;
  size(): number;
  /** Drops everything (provider close). */
  clear(): void;
}

const MAX_ID_LENGTH = 128;

export function createPendingStore<T>(opts: { ttlMs: number; maxEntries: number; now?: () => number }): PendingStore<T> {
  const now = opts.now ?? Date.now;
  const maxEntries = Math.max(1, Math.floor(opts.maxEntries));
  const entries = new Map<string, { value: T; expiresAt: number }>();

  const usableId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH;

  function sweep(at: number): void {
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(id);
    }
  }

  /** The live entry for `id`, deleting it when expired. */
  function live(id: string): { value: T; expiresAt: number } | null {
    const entry = entries.get(id);
    if (entry === undefined) return null;
    if (entry.expiresAt <= now()) {
      entries.delete(id);
      return null;
    }
    return entry;
  }

  return {
    put(value: T): string {
      const at = now();
      sweep(at);
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
      let id = randomBytes(32).toString("base64url");
      while (entries.has(id)) id = randomBytes(32).toString("base64url");
      entries.set(id, { value, expiresAt: at + opts.ttlMs });
      return id;
    },
    take(id: string): T | null {
      if (!usableId(id)) return null;
      const entry = live(id);
      if (entry === null) return null;
      entries.delete(id);
      return entry.value;
    },
    peek(id: string): T | null {
      if (!usableId(id)) return null;
      return live(id)?.value ?? null;
    },
    size(): number {
      return entries.size;
    },
    clear(): void {
      entries.clear();
    },
  };
}
