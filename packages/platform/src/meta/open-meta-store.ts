// MetaStore URL → opened store. Phase 2 supports SQLite only:
//   "sqlite::memory:"  → an in-process, non-durable store
//   "sqlite:<path>"    → a file, resolved against opts.baseDir; parent dirs are created
//   "postgres://…"     → MetaUnavailableError (not built yet)
//   anything else      → MetaUrlError

import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";

import type { MetaStore } from "./meta-store.js";
import { openSqliteMetaStore } from "./sqlite-meta-store.js";

export { openSqliteMetaStore };

export class MetaUrlError extends Error {
  readonly code = "meta_url_invalid";
  constructor(message: string) {
    super(message);
    this.name = "MetaUrlError";
  }
}

export class MetaUnavailableError extends Error {
  readonly code = "meta_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "MetaUnavailableError";
  }
}

const SQLITE_PREFIX = "sqlite:";
const MEMORY = ":memory:";

/** Owner-only file mode for the SQLite meta db and its sidecars. */
export const META_DB_FILE_MODE = 0o600;

/**
 * Create `file` 0600 when missing and chmod it (and any existing -wal/-shm) to 0600. Best effort:
 * a filesystem that ignores or refuses modes never stops the store from opening. Skipped on win32.
 */
function restrictDbFileMode(file: string): void {
  if (process.platform === "win32") return;
  try {
    closeSync(openSync(file, "a", META_DB_FILE_MODE));
  } catch {
    // SQLite reports a real open failure itself.
  }
  for (const target of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      if (existsSync(target)) chmodSync(target, META_DB_FILE_MODE);
    } catch {
      // Best effort (e.g. a mounted filesystem without POSIX modes).
    }
  }
}

/** Open the MetaStore named by `url`. Relative sqlite paths resolve against `opts.baseDir`. */
export async function openMetaStore(url: string, opts: { baseDir: string }): Promise<MetaStore> {
  const trimmed = url.trim();
  const lower = trimmed.toLowerCase();

  if (lower.startsWith(SQLITE_PREFIX)) {
    const rest = trimmed.slice(SQLITE_PREFIX.length);
    if (rest === MEMORY) return openSqliteMetaStore(MEMORY);
    if (rest.length === 0) throw new MetaUrlError("MetaStore URL sqlite: needs a path (sqlite:<path> or sqlite::memory:)");
    const file = path.resolve(opts.baseDir, rest);
    // meta.db holds password hashes and session hashes: owner-only. Directories DraftMesh creates
    // are 0700 (an existing directory is left alone); the db file is created 0600 before SQLite
    // opens it (SQLite gives -wal/-shm the main file's mode), and an existing one is tightened.
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    restrictDbFileMode(file);
    return openSqliteMetaStore(file);
  }

  if (lower.startsWith("postgres:") || lower.startsWith("postgresql:")) {
    throw new MetaUnavailableError("MetaStore postgres: is not available yet; use sqlite:");
  }

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1];
  throw new MetaUrlError(
    scheme
      ? `MetaStore URL scheme "${scheme}:" is not supported; use sqlite:<path> or sqlite::memory:`
      : "MetaStore URL must start with sqlite: (e.g. sqlite:./data/meta.db or sqlite::memory:)",
  );
}
