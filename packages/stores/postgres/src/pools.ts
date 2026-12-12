// ---------------------------------------------------------------------------
// One pg.Pool per (connectionString, encryption), ref-counted across the
// workspaces that open it: the first acquire creates the pool and runs the
// schema init once; every acquire waits for that init; the last release ends
// the pool. A failed init ends the pool and fails every acquirer waiting on
// it, and the next acquire starts over.
// ---------------------------------------------------------------------------

import pg from "pg";
import type { Pool, PoolConfig } from "pg";
import { STORE_SCHEMA } from "./schema.js";

export type PoolFactory = (config: PoolConfig) => Pool;

export interface PoolLease {
  pool: Pool;
  /** Drop this lease's ref. Idempotent: a second call does nothing. The last ref ends the pool. */
  release(): Promise<void>;
}

export interface PoolCache {
  acquire(connectionString: string, encryption: string): Promise<PoolLease>;
  /** Live pools (tests: 0 once every lease is released). */
  size(): number;
}

/**
 * Take every `options=` parameter out of a libpq URL's query, decoded, leaving the rest byte-for-byte.
 * (pg lets a URL's own params override the pool config, so a URL `options=` would replace ours.)
 */
function takeUrlOptions(connectionString: string): { connectionString: string; options: string[] } {
  const q = connectionString.indexOf("?");
  if (q < 0) return { connectionString, options: [] };
  const kept: string[] = [];
  const options: string[] = [];
  for (const piece of connectionString.slice(q + 1).split("&")) {
    let parsed: Array<[string, string]> = [];
    try {
      parsed = [...new URLSearchParams(piece)];
    } catch {
      parsed = [];
    }
    if (parsed.length === 1 && parsed[0]![0] === "options") {
      if (parsed[0]![1].trim() !== "") options.push(parsed[0]![1].trim());
    } else if (piece !== "") {
      kept.push(piece);
    }
  }
  const base = connectionString.slice(0, q);
  return { connectionString: kept.length === 0 ? base : `${base}?${kept.join("&")}`, options };
}

/**
 * The interactive pool settings apps/server's hosted pool used, plus the store's schema as search_path.
 * A URL's own `options=` (e.g. Neon's `endpoint=…`) is kept and merged BEFORE the store's search_path, so
 * the version-store queries always run in the store schema (a later `-c` of the same setting wins).
 */
export function storePoolConfig(connectionString: string): PoolConfig {
  const taken = takeUrlOptions(connectionString);
  return {
    connectionString: taken.connectionString,
    max: 10,
    connectionTimeoutMillis: 3_000,
    // Above the backend's 4.7 s commit lock wait (DEFAULT_COMMIT_LOCK_WAIT_MS).
    statement_timeout: 5_000,
    // A startup option, so every connection has it before its first statement.
    options: [...taken.options, `-c search_path=${STORE_SCHEMA}`].join(" "),
    application_name: "draftmesh-store",
  };
}

interface Entry {
  pool: Pool;
  refs: number;
  ready: Promise<void>;
  ended: boolean;
}

export function createPoolCache(opts: {
  init: (pool: Pool) => Promise<void>;
  createPool?: PoolFactory;
}): PoolCache {
  const make: PoolFactory = opts.createPool ?? ((config) => new pg.Pool(config));
  const entries = new Map<string, Entry>();

  async function endEntry(key: string, entry: Entry): Promise<void> {
    if (entries.get(key) === entry) entries.delete(key);
    if (entry.ended) return;
    entry.ended = true;
    await entry.pool.end().catch(() => {});
  }

  return {
    async acquire(connectionString, encryption) {
      const key = JSON.stringify([connectionString, encryption]);
      let entry = entries.get(key);
      if (entry === undefined) {
        const pool = make(storePoolConfig(connectionString));
        // An idle client's error (server restart, dropped socket) would
        // otherwise be thrown as uncaught; the pool has already discarded it.
        pool.on?.("error", () => {});
        const created: Entry = { pool, refs: 0, ready: Promise.resolve(), ended: false };
        created.ready = opts.init(pool).catch(async (err: unknown) => {
          await endEntry(key, created);
          throw err;
        });
        entries.set(key, created);
        entry = created;
      }
      // Synchronously counted, before any await, so concurrent acquires share one pool.
      const held = entry;
      held.refs += 1;
      try {
        await held.ready;
      } catch (err) {
        held.refs -= 1;
        throw err;
      }
      let released = false;
      return {
        pool: held.pool,
        async release() {
          if (released) return;
          released = true;
          held.refs -= 1;
          if (held.refs <= 0) await endEntry(key, held);
        },
      };
    },
    size() {
      return entries.size;
    },
  };
}
