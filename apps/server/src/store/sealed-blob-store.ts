// ---------------------------------------------------------------------------
// The sealing layer over the object-storage seam (hosted-only Phase 2 wave C,
// unit 2; specs/version-store-design.md D3, D13).
//
// `BlobStore` holds opaque bytes under string keys; this file is the one place
// that decides both halves of a tenant blob: the key
// (`tenants/<tenant_id>/blobs/<sha256 of the plaintext>`, `blobObjectKey`) and
// the bytes (a `DMB1` envelope sealed under the tenant's active DEK,
// `sealBlob`). The version store (unit 3) calls `write` when it captures a
// version and `read` when it serves one; nothing above this layer ever sees
// ciphertext or key material.
//
// write — content-addressed, so a blob the store already holds for the tenant
//   is NOT re-sealed and NOT re-put (`stored: false`), and the key source is
//   not even consulted. Two tenants writing identical bytes produce two
//   objects with unrelated ciphertext (different DEK, nonce and AAD).
// read  — the envelope names its DEK in the clear; the reader looks that key
//   up BY ID (`keyById`), never "whatever is active", so a retired key still
//   opens the blobs it sealed. A missing object is `SealedBlobError('missing')`;
//   an object that fails to parse or authenticate (a flipped bit, an object
//   copied under another tenant's prefix, renamed to another hash) is
//   `SealedBlobError('corrupt')` wrapping the `BlobEnvelopeError`. A failure
//   of the KEY lookup itself propagates unchanged: an unknown DEK id is an
//   operator problem (a lost `tenant_key` row, a KMS outage), not a damaged
//   object, and must not be mis-reported as one.
//
// The plaintext cache is this store's own byte-bounded LRU keyed by
// (tenant id, sha256) — not `@draftmesh/engine/version/blob-plaintext-cache`,
// whose caps are module globals (one test-only setter that also clears it),
// which would make per-store `cache` options impossible to honour. The
// composition builds ONE `SealedBlobStore`, so the cache is process-wide in
// practice. The key is safe without a key fingerprint because `openBlob`
// re-hashes the plaintext against the address, so a cached value under
// (tenant, sha) is exactly the bytes that sha names, forever; the tenant half
// keeps one tenant's read from ever being served another tenant's entry
// (which would skip the AAD check that refuses a cross-tenant copy). Only a
// SUCCESSFUL open is cached. Values are copied in and out so a caller
// mutating a returned Buffer cannot change what the next reader is served.
//
// No error message here carries plaintext, ciphertext or key bytes; they name
// the object key and the envelope error code.
//
// erase — issue #1708 (specs/self-serve-purge-design.md §4.3): the ONLY place
//   a tenant blob is ever deleted. It removes the object and this process's
//   cached plaintext, and answers whether the object is really gone (a second
//   `has`), because the caller dequeues an address only on that answer. It
//   decides nothing: whether an address MAY be erased is `blob-erasure.ts`'s,
//   under the tenant blob lock. `evictTenant` / `evictAll` drop cached
//   plaintexts only (another instance erased; this one must stop serving
//   them). Every one of the three also stops a read that is in flight from
//   caching what it fetched before the eviction (`evictions`, below).
// ---------------------------------------------------------------------------

import type { BlobStore } from "@draftmesh/engine/store/blob-store";
import { blobObjectKey } from "@draftmesh/engine/store/blob-store";
import type { BlobKey, ParsedBlobEnvelope } from "@draftmesh/engine/store/envelope";
import {
  BlobEnvelopeError,
  blobAad,
  blobSha256,
  openBlob,
  parseBlobEnvelope,
  sealBlob,
} from "@draftmesh/engine/store/envelope";

/**
 * The slice of `TenantKeys` (`./tenant-keys.ts`) this layer needs, declared
 * structurally so the two files compile independently.
 */
export interface KeySource {
  /** The tenant's active DEK, minting one when the tenant has none. */
  activeKey(tenantId: string): Promise<BlobKey>;
  /** The DEK `dekId` names for `tenantId`, active or retired; throws when there is none. */
  keyById(tenantId: string, dekId: string): Promise<BlobKey>;
  /** Issue #1558: load every DEK of the tenant into the cache (optional: a source with no cache has nothing to warm). */
  warm?(tenantId: string): Promise<void>;
}

export interface SealedBlobStore {
  /** Seal and store `plaintext` for `tenantId`; returns its sha256 (the content address). A blob the store already holds is NOT re-sealed or re-put (dedup within the tenant). */
  write(tenantId: string, plaintext: Uint8Array): Promise<{ sha256: string; byteSize: number; stored: boolean }>;
  /**
   * The plaintext at (tenant, sha256); throws SealedBlobError 'missing' when there is no object, 'corrupt' (wrapping a BlobEnvelopeError) when it fails to open.
   * `cache: false` (issue #1501) still serves a cached plaintext but never
   * ADDS one: a workspace export reads every blob once and must not evict
   * the documents the doc surface is serving.
   */
  read(tenantId: string, sha256: string, opts?: { cache?: boolean }): Promise<Buffer>;
  has(tenantId: string, sha256: string): Promise<boolean>;
  /**
   * Issue #1558: make the tenant's keys a cache hit for the next while (the
   * key source's TTL), so a `read` inside a locked transaction (an import's
   * staged read-back) takes no second pool connection for its key.
   */
  warmKeys(tenantId: string): Promise<void>;
  /**
   * Issue #1708: delete the object at (tenant, sha256) and drop its cached
   * plaintext. `gone` is true only when the store no longer holds the object
   * AFTER the delete (a `has` that answers false); false means the object
   * still answers and the caller must not treat the address as erased. A
   * missing object is `gone: true` (the delete is idempotent). ONLY the blob
   * eraser (`blob-erasure.ts`) calls this, under the tenant blob lock, after
   * it has checked that no version row of the tenant names the address.
   *
   * `confirmWithinMs` bounds the CONFIRMATION only: asked once the delete
   * has returned, it says how long the `has` may take. Past that the answer
   * is `gone: false` (not confirmed; the eraser leaves the address queued
   * and asks again later) and the read is left to finish on its own, which
   * is harmless. The DELETE itself is never abandoned: the eraser must know
   * it has settled before it lets go of the tenant blob lock.
   *
   * `probeWithinMs` asks FIRST whether the object is there at all (a `has`,
   * for at most that long, then left to finish on its own). Answered "not
   * there": nothing is deleted and the answer is `gone: true` — the delete an
   * earlier attempt issued has landed, and one call settles the address.
   * Without it a store whose DELETE and confirmation together outlast the
   * eraser's budget would be sent the same deletes for ever and never be
   * believed. Answered "there", or not answered in time: `mayDelete` is
   * asked (the eraser's budget may be spent by now); false is
   * `{ gone: false, skipped: true }` with no delete issued, anything else
   * goes on to the delete and its confirmation as above.
   */
  erase(
    tenantId: string,
    sha256: string,
    opts?: { confirmWithinMs?: () => number; probeWithinMs?: () => number; mayDelete?: () => boolean }
  ): Promise<{ gone: boolean; skipped?: true }>;
  /** Issue #1708: drop every cached plaintext of `tenantId` (no object is touched). */
  evictTenant(tenantId: string): void;
  /** Issue #1708: drop every cached plaintext (no object is touched). */
  evictAll(): void;
}

export interface SealedBlobStoreOptions {
  blobs: BlobStore;
  keys: KeySource;
  cache?: {
    /** Total plaintext bytes held (default 64 MiB; 0 disables the cache). */
    maxTotalBytes?: number;
    /** A single blob above this is served but never held (default 4 MiB). */
    maxBlobBytes?: number;
  };
}

export type SealedBlobErrorCode = "missing" | "corrupt";

export class SealedBlobError extends Error {
  readonly code: SealedBlobErrorCode;
  readonly objectKey: string;
  constructor(code: SealedBlobErrorCode, objectKey: string, cause?: BlobEnvelopeError) {
    super(
      code === "missing"
        ? `sealed blob store: no object at ${objectKey}`
        : `sealed blob store: object at ${objectKey} failed to open (${cause?.code ?? "unknown"})`,
      cause === undefined ? undefined : { cause },
    );
    this.name = "SealedBlobError";
    this.code = code;
    this.objectKey = objectKey;
  }
}

const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_BLOB_BYTES = 4 * 1024 * 1024;

/** A byte-bounded LRU of plaintexts; a Map's insertion order is the recency order. */
class PlaintextLru {
  readonly #entries = new Map<string, Buffer>();
  readonly #maxTotal: number;
  readonly #maxBlob: number;
  #total = 0;

  constructor(maxTotal: number, maxBlob: number) {
    this.#maxTotal = maxTotal;
    this.#maxBlob = maxBlob;
  }

  get(key: string): Buffer | undefined {
    const hit = this.#entries.get(key);
    if (hit === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, hit);
    return Buffer.from(hit);
  }

  set(key: string, value: Buffer): void {
    const bytes = value.byteLength;
    if (bytes > this.#maxBlob || bytes > this.#maxTotal) return;
    const prior = this.#entries.get(key);
    if (prior !== undefined) {
      this.#entries.delete(key);
      this.#total -= prior.byteLength;
    }
    this.#entries.set(key, Buffer.from(value));
    this.#total += bytes;
    for (const [k, entry] of this.#entries) {
      if (this.#total <= this.#maxTotal) break;
      this.#entries.delete(k);
      this.#total -= entry.byteLength;
    }
  }

  delete(key: string): void {
    const prior = this.#entries.get(key);
    if (prior === undefined) return;
    this.#entries.delete(key);
    this.#total -= prior.byteLength;
  }

  /** Drop every entry whose key starts with `prefix`. */
  deletePrefix(prefix: string): void {
    for (const [key, entry] of this.#entries) {
      if (!key.startsWith(prefix)) continue;
      this.#entries.delete(key);
      this.#total -= entry.byteLength;
    }
  }

  clear(): void {
    this.#entries.clear();
    this.#total = 0;
  }
}

/**
 * Refuse an address that is not a tenant id + lower-case sha256 hex before it
 * becomes an object key: `blobAad` rejects an empty tenant, a ':' and a
 * non-hex hash; a '/' would let a tenant id reach outside its own prefix.
 */
function assertAddress(tenantId: string, sha256: string): void {
  if (tenantId.includes("/")) {
    throw new TypeError("sealed blob store: tenant id must not contain '/'");
  }
  blobAad(tenantId, sha256);
}

export function createSealedBlobStore(opts: SealedBlobStoreOptions): SealedBlobStore {
  const { blobs, keys } = opts;
  const cache = new PlaintextLru(
    opts.cache?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    opts.cache?.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES,
  );
  // `blobAad` refuses a ':' in a tenant id, so `<tenant>:` is a prefix only
  // that tenant's entries carry (`evictTenant`).
  const cacheKey = (tenantId: string, sha256: string): string => `${tenantId}:${sha256}`;
  // Issue #1708: bumped by every erase and eviction. A read that fetched its
  // envelope before one of them must not cache the plaintext after it, or an
  // erased blob would come back into the cache the eviction just emptied.
  // Coarse on purpose (any eviction stops every in-flight read from caching):
  // erasures are rare and a skipped cache fill costs one later re-read.
  let evictions = 0;

  return {
    async write(tenantId, plaintext) {
      const sha256 = blobSha256(plaintext);
      assertAddress(tenantId, sha256);
      const objectKey = blobObjectKey(tenantId, sha256);
      const byteSize = plaintext.byteLength;
      if (await blobs.has(objectKey)) return { sha256, byteSize, stored: false };
      const key = await keys.activeKey(tenantId);
      const envelope = sealBlob(plaintext, { tenantId, sha256, key });
      await blobs.put(objectKey, envelope);
      return { sha256, byteSize, stored: true };
    },

    async read(tenantId, sha256, readOpts) {
      assertAddress(tenantId, sha256);
      const ck = cacheKey(tenantId, sha256);
      const hit = cache.get(ck);
      if (hit !== undefined) return hit;
      const evictionsAtStart = evictions;
      const objectKey = blobObjectKey(tenantId, sha256);
      const envelope = await blobs.get(objectKey);
      if (envelope === null) throw new SealedBlobError("missing", objectKey);
      let parsed: ParsedBlobEnvelope;
      try {
        parsed = parseBlobEnvelope(envelope);
      } catch (err) {
        if (err instanceof BlobEnvelopeError) throw new SealedBlobError("corrupt", objectKey, err);
        throw err;
      }
      // Outside the try: a key-lookup failure is the key source's error, unchanged.
      const key = await keys.keyById(tenantId, parsed.dekId);
      let plaintext: Buffer;
      try {
        plaintext = openBlob(parsed, { tenantId, sha256, key });
      } catch (err) {
        if (err instanceof BlobEnvelopeError) throw new SealedBlobError("corrupt", objectKey, err);
        throw err;
      }
      if (readOpts?.cache !== false && evictions === evictionsAtStart) cache.set(ck, plaintext);
      return plaintext;
    },

    async has(tenantId, sha256) {
      assertAddress(tenantId, sha256);
      return blobs.has(blobObjectKey(tenantId, sha256));
    },

    async warmKeys(tenantId) {
      await keys.warm?.(tenantId);
    },

    async erase(tenantId, sha256, eraseOpts) {
      assertAddress(tenantId, sha256);
      const ck = cacheKey(tenantId, sha256);
      const objectKey = blobObjectKey(tenantId, sha256);
      // Before the delete, so no read from here on is answered from the
      // cache; and again after it, so a read that fetched the envelope while
      // the delete was in flight does not cache it (`evictions`).
      evictions += 1;
      cache.delete(ck);
      if (eraseOpts?.probeWithinMs !== undefined) {
        // A read: safe to stop waiting for. "Unknown" goes on to the delete.
        const probe = blobs.has(objectKey);
        let probeTimer: ReturnType<typeof setTimeout> | undefined;
        const unknown = new Promise<null>((resolve) => {
          probeTimer = setTimeout(() => resolve(null), Math.max(0, eraseOpts.probeWithinMs!()));
        });
        let held: boolean | null;
        try {
          held = await Promise.race([probe, unknown]);
        } finally {
          if (probeTimer !== undefined) clearTimeout(probeTimer);
          probe.catch(() => {});
        }
        if (held === false) return { gone: true };
        if (eraseOpts.mayDelete !== undefined && !eraseOpts.mayDelete()) return { gone: false, skipped: true };
      }
      try {
        await blobs.delete(objectKey);
      } finally {
        evictions += 1;
        cache.delete(ck);
      }
      const confirmed = blobs.has(objectKey).then((held) => !held);
      if (eraseOpts?.confirmWithinMs === undefined) return { gone: await confirmed };
      // Bounded: the eraser is holding the tenant blob lock. A confirmation
      // that loses the race settles on its own later; its failure is nobody's.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, eraseOpts.confirmWithinMs!()));
      });
      try {
        const gone = await Promise.race([confirmed, late]);
        return { gone };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        confirmed.catch(() => {});
      }
    },

    evictTenant(tenantId) {
      evictions += 1;
      cache.deletePrefix(`${tenantId}:`);
    },

    evictAll() {
      evictions += 1;
      cache.clear();
    },
  };
}
