// ---------------------------------------------------------------------------
// The object-storage seam (specs/version-store-design.md D13).
//
// A `BlobStore` holds opaque bytes under string keys and nothing else: no
// metadata, no notion of a tenant or a hash. The sealing layer
// above it (`apps/server/src/store/sealed-blob-store.ts`) decides the key
// (`tenants/<tenant>/blobs/<sha256>`) and the bytes (a `DMB1` envelope); this
// seam is what lets tests run on `MemoryBlobStore`, the fixture host and the
// test harnesses on `FsBlobStore` (one file per key under the repository
// root, so a restarted dev host and a restore drill find their blobs), and the
// hosted composition on Spaces through the S3 API, with one contract test over
// all of them (`blob-store-contract.ts`).
//
// `put` is idempotent on (key, bytes): content-addressed keys mean a repeated
// put of the same object is a no-op, and a put of DIFFERENT bytes under an
// existing key is a bug the sealing layer never commits (the hash IS the key).
// Implementations may overwrite in that case; they must never fail the first
// writer because a second one raced it.
//
// `list` (issue #1709) names the keys under a prefix and reads no object. It
// exists for three callers only: the account-wide sweep of a deleted account's
// prefix (`apps/server/src/store/erasure-engine.ts`, the tenant scope), the
// recorded check that nothing is left there, and a host operator's re-apply of
// recorded deletions after a database restore, which lists the erasure
// journal (`apps/server/src/store/erasure-replay.ts`). No customer's request
// lists.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export interface BlobStore {
  /** Store `bytes` at `key`, replacing any object there. Resolves once the object is durable. */
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** The object at `key`, or null when there is none. Never a partial read. */
  get(key: string): Promise<Buffer | null>;
  /** True iff `key` holds an object. */
  has(key: string): Promise<boolean>;
  /** Remove the object at `key`; a missing key is a no-op. */
  delete(key: string): Promise<void>;
  /**
   * Issue #1709: every key that starts with `prefix` (a plain string prefix,
   * as S3's: it need not end at a `/`), each once, in no promised order. Keys
   * only: no object is read. The empty prefix lists every key. A key put or
   * deleted while the listing runs may or may not be in it; a caller that
   * must know a prefix is empty lists it again after its own work is done.
   */
  list(prefix: string): AsyncIterable<string>;
}

/** The object key of a tenant's blob: `tenants/<tenant_id>/blobs/<sha256>`. */
export function blobObjectKey(tenantId: string, sha256: string): string {
  return `tenants/${tenantId}/blobs/${sha256}`;
}

/**
 * The in-memory implementation every test and the fixture host take. Bytes
 * are copied in and out so a caller mutating a Buffer it handed in or got
 * back cannot change what the next reader is served — the same contract an
 * object store gives.
 */
export class MemoryBlobStore implements BlobStore {
  readonly #objects = new Map<string, Buffer>();

  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.#objects.set(key, Buffer.from(bytes));
  }

  async get(key: string): Promise<Buffer | null> {
    const hit = this.#objects.get(key);
    return hit === undefined ? null : Buffer.from(hit);
  }

  async has(key: string): Promise<boolean> {
    return this.#objects.has(key);
  }

  async delete(key: string): Promise<void> {
    this.#objects.delete(key);
  }

  async *list(prefix: string): AsyncIterable<string> {
    // A snapshot of the names: a put or delete during the walk cannot break it.
    for (const key of [...this.#objects.keys()]) if (key.startsWith(prefix)) yield key;
  }

  /** Test seam: how many objects are held. */
  get size(): number {
    return this.#objects.size;
  }

  /** Test seam: every key, in insertion order. */
  keys(): string[] {
    return [...this.#objects.keys()];
  }
}

/**
 * A filesystem blob store: one file per key at `<rootDir>/<key>` (keys are
 * `tenants/<t>/blobs/<sha>`, so the directories are created on demand). The
 * fixture host (`pnpm dev:web`), the cloud-host test harness and the restore
 * drill run on it, so blobs persist beside the Postgres rows across a restart
 * and travel in a tar of the repository root.
 *
 * `put` is atomic: the bytes are written to `<path>.tmp-<random>` and renamed
 * over the target, so a concurrent reader sees either no file or the whole
 * one, never a partial write. A key that escapes `rootDir` (an absolute path,
 * a `..` segment, an empty or `.` segment) is refused before any filesystem
 * call.
 */
export class FsBlobStore implements BlobStore {
  readonly #root: string;

  constructor(rootDir: string) {
    this.#root = resolve(rootDir);
  }

  /** The absolute path of `key`, or a throw when the key is not a plain relative path under the root. */
  #pathOf(key: string): string {
    if (key.length === 0 || isAbsolute(key) || key.includes("\\") || key.includes("\0")) {
      throw new Error(`FsBlobStore: refused key ${JSON.stringify(key)}`);
    }
    for (const segment of key.split("/")) {
      if (segment === "" || segment === "." || segment === "..") {
        throw new Error(`FsBlobStore: refused key ${JSON.stringify(key)}`);
      }
    }
    const path = resolve(this.#root, key);
    const rel = relative(this.#root, path);
    if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
      throw new Error(`FsBlobStore: refused key ${JSON.stringify(key)}`);
    }
    return path;
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const path = this.#pathOf(key);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${randomBytes(8).toString("hex")}`;
    try {
      await writeFile(tmp, bytes, { flush: true });
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async get(key: string): Promise<Buffer | null> {
    const path = this.#pathOf(key);
    try {
      return await readFile(path);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async has(key: string): Promise<boolean> {
    const path = this.#pathOf(key);
    try {
      return (await stat(path)).isFile();
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    const path = this.#pathOf(key);
    try {
      await rm(path);
    } catch (err) {
      if (isNotFound(err)) return;
      throw err;
    }
  }

  /**
   * Walks the deepest directory `prefix` names in full and yields the files
   * under it whose key starts with `prefix`. A `put` still in flight (its
   * `<path>.tmp-<random>` file) is not an object yet and is never listed. A
   * prefix whose directory part escapes the root is refused like a key.
   */
  async *list(prefix: string): AsyncIterable<string> {
    if (isAbsolute(prefix) || prefix.includes("\\") || prefix.includes("\0")) {
      throw new Error(`FsBlobStore: refused prefix ${JSON.stringify(prefix)}`);
    }
    const cut = prefix.lastIndexOf("/");
    const dirKey = cut < 0 ? "" : prefix.slice(0, cut);
    if (dirKey !== "") {
      for (const segment of dirKey.split("/")) {
        if (segment === "" || segment === "." || segment === "..") {
          throw new Error(`FsBlobStore: refused prefix ${JSON.stringify(prefix)}`);
        }
      }
    }
    const pending: string[] = [dirKey];
    while (pending.length > 0) {
      const dir = pending.pop()!;
      let entries;
      try {
        entries = await readdir(dir === "" ? this.#root : resolve(this.#root, dir), { withFileTypes: true });
      } catch (err) {
        // Nothing was ever put under it, or it went while the walk ran.
        if (isNotFound(err)) continue;
        throw err;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const key = dir === "" ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          // Only a directory the prefix can still lead into, or one under it.
          if (`${key}/`.startsWith(prefix) || prefix.startsWith(`${key}/`)) pending.push(key);
        } else if (entry.isFile() && key.startsWith(prefix) && !FS_PUT_TEMP.test(entry.name)) {
          yield key;
        }
      }
    }
  }
}

/** The name `FsBlobStore.put` writes under before its rename: not an object. */
const FS_PUT_TEMP = /\.tmp-[0-9a-f]{16}$/;

function isNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
