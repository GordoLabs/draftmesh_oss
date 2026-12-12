// ---------------------------------------------------------------------------
// The sealing layer over the object-storage seam (#1407, Phase 2 wave C
// unit 2): `createSealedBlobStore` over `MemoryBlobStore` and a stub key
// source backed by `LocalKeyWrapper`. Docker-free.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryBlobStore, blobObjectKey } from "@draftmesh/engine/store/blob-store";
import type { BlobStore } from "@draftmesh/engine/store/blob-store";
import { BlobEnvelopeError, blobSha256, bytesToUlid } from "@draftmesh/engine/store/envelope";
import type { BlobKey } from "@draftmesh/engine/store/envelope";
import { LocalKeyWrapper } from "@draftmesh/engine/store/key-wrapper";
import {
  SealedBlobError,
  createSealedBlobStore,
} from "../../apps/server/src/store/sealed-blob-store.js";

const T1 = "01J0000000000000000000TEN1";
const T2 = "01J0000000000000000000TEN2";

class UnknownDekError extends Error {
  constructor() {
    super("stub key source: unknown dek");
    this.name = "UnknownDekError";
  }
}

/** One wrapped DEK per (tenant, dekId); `rotate` moves the active one, the old stays readable. */
class StubKeys {
  readonly wrapper = new LocalKeyWrapper(randomBytes(32));
  readonly #wrapped = new Map<string, Map<string, { wrapped: Buffer; keyArn: string }>>();
  readonly #active = new Map<string, string>();
  activeCalls = 0;
  byIdCalls = 0;

  async #mint(tenantId: string): Promise<string> {
    const generated = await this.wrapper.generateDek(tenantId);
    const dekId = bytesToUlid(randomBytes(16));
    let forTenant = this.#wrapped.get(tenantId);
    if (forTenant === undefined) {
      forTenant = new Map();
      this.#wrapped.set(tenantId, forTenant);
    }
    forTenant.set(dekId, { wrapped: generated.wrapped, keyArn: generated.keyArn });
    this.#active.set(tenantId, dekId);
    return dekId;
  }

  async activeKey(tenantId: string): Promise<BlobKey> {
    this.activeCalls++;
    const dekId = this.#active.get(tenantId) ?? (await this.#mint(tenantId));
    return this.#resolve(tenantId, dekId);
  }

  async keyById(tenantId: string, dekId: string): Promise<BlobKey> {
    this.byIdCalls++;
    return this.#resolve(tenantId, dekId);
  }

  async rotate(tenantId: string): Promise<string> {
    return this.#mint(tenantId);
  }

  activeId(tenantId: string): string | undefined {
    return this.#active.get(tenantId);
  }

  async #resolve(tenantId: string, dekId: string): Promise<BlobKey> {
    const row = this.#wrapped.get(tenantId)?.get(dekId);
    if (row === undefined) throw new UnknownDekError();
    return { dekId, dek: await this.wrapper.unwrap(tenantId, row.wrapped, row.keyArn) };
  }
}

/** Counts every call through to an inner store. */
class CountingBlobStore implements BlobStore {
  gets = 0;
  puts = 0;
  hasCalls = 0;
  constructor(readonly inner: MemoryBlobStore) {}
  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.puts++;
    return this.inner.put(key, bytes);
  }
  async get(key: string): Promise<Buffer | null> {
    this.gets++;
    return this.inner.get(key);
  }
  async has(key: string): Promise<boolean> {
    this.hasCalls++;
    return this.inner.has(key);
  }
  async delete(key: string): Promise<void> {
    return this.inner.delete(key);
  }
  list(prefix: string): AsyncIterable<string> {
    return this.inner.list(prefix);
  }
}

function setup(cache?: { maxTotalBytes?: number; maxBlobBytes?: number }) {
  const memory = new MemoryBlobStore();
  const blobs = new CountingBlobStore(memory);
  const keys = new StubKeys();
  const store = createSealedBlobStore({ blobs, keys, ...(cache === undefined ? {} : { cache }) });
  return { memory, blobs, keys, store };
}

async function expectSealedError(p: Promise<unknown>, code: "missing" | "corrupt"): Promise<SealedBlobError> {
  const err = await p.then(
    () => {
      throw new Error("expected a SealedBlobError");
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(SealedBlobError);
  const sealed = err as SealedBlobError;
  expect(sealed.code).toBe(code);
  return sealed;
}

describe("createSealedBlobStore", () => {
  it("round-trips text and reports the content address, size and object key", async () => {
    const { memory, store } = setup();
    const text = Buffer.from("# Title\n\nSome prose with a marker <!-- @draftmesh{} -->\n", "utf8");
    const res = await store.write(T1, text);
    expect(res).toEqual({ sha256: blobSha256(text), byteSize: text.byteLength, stored: true });
    expect(memory.keys()).toEqual([`tenants/${T1}/blobs/${res.sha256}`]);
    expect(memory.keys()[0]).toBe(blobObjectKey(T1, res.sha256));
    // The object is the sealed envelope, not the plaintext.
    const raw = await memory.get(blobObjectKey(T1, res.sha256));
    expect(raw!.subarray(0, 4).toString("ascii")).toBe("DMB1");
    expect(raw!.includes(Buffer.from("Some prose"))).toBe(false);
    expect((await store.read(T1, res.sha256)).equals(text)).toBe(true);
    expect(await store.has(T1, res.sha256)).toBe(true);
    expect(await store.has(T2, res.sha256)).toBe(false);
  });

  it("round-trips a 2 MiB binary blob", async () => {
    const { store } = setup();
    const bin = randomBytes(2 * 1024 * 1024);
    const res = await store.write(T1, bin);
    expect(res.byteSize).toBe(bin.byteLength);
    expect((await store.read(T1, res.sha256)).equals(bin)).toBe(true);
  });

  it("dedups identical bytes within a tenant: one put, no second key fetch", async () => {
    const { memory, blobs, keys, store } = setup();
    const bytes = Buffer.from("same bytes");
    const first = await store.write(T1, bytes);
    const activeAfterFirst = keys.activeCalls;
    const second = await store.write(T1, Uint8Array.from(bytes));
    expect(first.stored).toBe(true);
    expect(second.stored).toBe(false);
    expect(second.sha256).toBe(first.sha256);
    expect(second.byteSize).toBe(first.byteSize);
    expect(blobs.puts).toBe(1);
    expect(memory.size).toBe(1);
    expect(keys.activeCalls).toBe(activeAfterFirst);
  });

  it("two tenants writing identical bytes produce two objects with different ciphertext", async () => {
    const { memory, store } = setup();
    const bytes = Buffer.from("shared content");
    const a = await store.write(T1, bytes);
    const b = await store.write(T2, bytes);
    expect(a.sha256).toBe(b.sha256);
    expect(a.stored && b.stored).toBe(true);
    expect(memory.size).toBe(2);
    const o1 = await memory.get(blobObjectKey(T1, a.sha256));
    const o2 = await memory.get(blobObjectKey(T2, b.sha256));
    expect(o1!.equals(o2!)).toBe(false);
    expect((await store.read(T1, a.sha256)).equals(bytes)).toBe(true);
    expect((await store.read(T2, b.sha256)).equals(bytes)).toBe(true);
  });

  it("a never-written sha reads as 'missing', naming the object key", async () => {
    const { store } = setup();
    const sha = blobSha256(Buffer.from("never written"));
    const err = await expectSealedError(store.read(T1, sha), "missing");
    expect(err.objectKey).toBe(blobObjectKey(T1, sha));
    expect(err.message).toContain(blobObjectKey(T1, sha));
  });

  it("an object copied under another tenant's prefix fails AAD as 'corrupt', and is not cached", async () => {
    const { memory, keys, store } = setup();
    const secret = Buffer.from("tenant one only: confidential text");
    const { sha256 } = await store.write(T1, secret);
    await memory.put(blobObjectKey(T2, sha256), (await memory.get(blobObjectKey(T1, sha256)))!);
    // A key source that resolves a DEK id whatever tenant asks (dek ids are
    // global ULIDs): T2's read gets T1's real key, and only the AAD
    // (`<tenant>:<sha>`) stands between T2 and T1's plaintext.
    const crossTenant = createSealedBlobStore({
      blobs: memory,
      keys: {
        activeKey: (t) => keys.activeKey(t),
        keyById: (_t, dekId) => keys.keyById(T1, dekId),
      },
    });
    const err = await expectSealedError(crossTenant.read(T2, sha256), "corrupt");
    expect(err.cause).toBeInstanceOf(BlobEnvelopeError);
    expect((err.cause as BlobEnvelopeError).code).toBe("auth_failed");
    expect(err.objectKey).toBe(blobObjectKey(T2, sha256));
    expect(err.message).not.toContain("confidential");
    // A failed read is never cached: still corrupt on a second read.
    await expectSealedError(crossTenant.read(T2, sha256), "corrupt");
    // With a strictly per-tenant key source, T1's DEK id is unknown to T2:
    // that surfaces as the key source's own error, unchanged.
    await expect(store.read(T2, sha256)).rejects.toBeInstanceOf(UnknownDekError);
  });

  it("a flipped byte in the stored object reads as 'corrupt' without leaking plaintext", async () => {
    const { memory, store } = setup();
    const text = Buffer.from("integrity matters here");
    const { sha256 } = await store.write(T1, text);
    const key = blobObjectKey(T1, sha256);
    const raw = (await memory.get(key))!;
    raw[raw.length - 20] = raw[raw.length - 20]! ^ 0x01;
    await memory.put(key, raw);
    const err = await expectSealedError(store.read(T1, sha256), "corrupt");
    expect((err.cause as BlobEnvelopeError).code).toBe("auth_failed");
    expect(err.message).not.toContain("integrity");
    await expectSealedError(store.read(T1, sha256), "corrupt");
  });

  it("a damaged envelope header (bad magic) reads as 'corrupt'", async () => {
    const { memory, store } = setup();
    const { sha256 } = await store.write(T1, Buffer.from("header"));
    const key = blobObjectKey(T1, sha256);
    const raw = (await memory.get(key))!;
    raw[0] = 0x58;
    await memory.put(key, raw);
    const err = await expectSealedError(store.read(T1, sha256), "corrupt");
    expect((err.cause as BlobEnvelopeError).code).toBe("bad_magic");
  });

  it("mutating a returned Buffer does not change the next read", async () => {
    const { store } = setup();
    const text = Buffer.from("immutable");
    const { sha256 } = await store.write(T1, text);
    const first = await store.read(T1, sha256);
    first.fill(0);
    const second = await store.read(T1, sha256);
    expect(second.equals(text)).toBe(true);
    second.fill(0);
    expect((await store.read(T1, sha256)).equals(text)).toBe(true);
  });

  it("the cache serves a second read without a blobs.get or a key lookup", async () => {
    const { blobs, keys, store } = setup();
    const { sha256 } = await store.write(T1, Buffer.from("cache me"));
    await store.read(T1, sha256);
    expect(blobs.gets).toBe(1);
    const byId = keys.byIdCalls;
    expect((await store.read(T1, sha256)).toString()).toBe("cache me");
    expect(blobs.gets).toBe(1);
    expect(keys.byIdCalls).toBe(byId);
  });

  it("cache: false serves a cached plaintext but never adds one (#1501: an export must not evict documents)", async () => {
    const { blobs, store } = setup();
    const { sha256 } = await store.write(T1, Buffer.from("read once"));
    expect((await store.read(T1, sha256, { cache: false })).toString()).toBe("read once");
    expect((await store.read(T1, sha256, { cache: false })).toString()).toBe("read once");
    expect(blobs.gets).toBe(2); // nothing was retained
    await store.read(T1, sha256);
    expect(blobs.gets).toBe(3);
    // Now it is cached, and an uncached read is still served from it.
    expect((await store.read(T1, sha256, { cache: false })).toString()).toBe("read once");
    expect(blobs.gets).toBe(3);
  });

  it("the cache is keyed by tenant: another tenant's read of the same sha goes to the store", async () => {
    const { blobs, store } = setup();
    const bytes = Buffer.from("same for both");
    const { sha256 } = await store.write(T1, bytes);
    await store.write(T2, bytes);
    await store.read(T1, sha256);
    await store.read(T2, sha256);
    expect(blobs.gets).toBe(2);
  });

  it("a blob above maxBlobBytes is served but not held", async () => {
    const { blobs, store } = setup({ maxBlobBytes: 8 });
    const { sha256 } = await store.write(T1, Buffer.from("more than eight bytes"));
    await store.read(T1, sha256);
    await store.read(T1, sha256);
    expect(blobs.gets).toBe(2);
  });

  it("evicts least-recently-used entries past maxTotalBytes", async () => {
    const { blobs, store } = setup({ maxTotalBytes: 10 });
    const a = await store.write(T1, Buffer.from("aaaaaa"));
    const b = await store.write(T1, Buffer.from("bbbbbb"));
    await store.read(T1, a.sha256); // get 1, holds a
    await store.read(T1, b.sha256); // get 2, holds b, evicts a
    await store.read(T1, b.sha256); // hit
    expect(blobs.gets).toBe(2);
    await store.read(T1, a.sha256); // get 3
    expect(blobs.gets).toBe(3);
  });

  it("a retired key still opens the blobs it sealed after activeKey moves on", async () => {
    const { keys, memory, store } = setup({ maxTotalBytes: 0 });
    const old = Buffer.from("sealed under the first key");
    const { sha256: oldSha } = await store.write(T1, old);
    const firstId = keys.activeId(T1)!;
    const secondId = await keys.rotate(T1);
    expect(secondId).not.toBe(firstId);
    const fresh = Buffer.from("sealed under the second key");
    const { sha256: newSha } = await store.write(T1, fresh);
    const dekIdOf = async (sha: string) =>
      bytesToUlid((await memory.get(blobObjectKey(T1, sha)))!.subarray(4, 20));
    expect(await dekIdOf(oldSha)).toBe(firstId);
    expect(await dekIdOf(newSha)).toBe(secondId);
    expect((await store.read(T1, oldSha)).equals(old)).toBe(true);
    expect((await store.read(T1, newSha)).equals(fresh)).toBe(true);
  });

  it("a key lookup that throws (unknown dek) propagates unchanged, not as 'corrupt'", async () => {
    const { memory, store } = setup();
    const { sha256 } = await store.write(T1, Buffer.from("orphaned key"));
    const keyless = createSealedBlobStore({
      blobs: memory,
      keys: {
        activeKey: () => Promise.reject(new Error("unused")),
        keyById: () => Promise.reject(new UnknownDekError()),
      },
    });
    const err = await keyless.read(T1, sha256).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnknownDekError);
    expect(err).not.toBeInstanceOf(SealedBlobError);
  });

  it("refuses a malformed address before it becomes an object key", async () => {
    const { store } = setup();
    await expect(store.read(T1, "../../etc")).rejects.toThrow();
    await expect(store.has("a/b", blobSha256(Buffer.from("x")))).rejects.toThrow(TypeError);
    await expect(store.write("a:b", Buffer.from("x"))).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Issue #1708 (specs/self-serve-purge-design.md §4.3): `erase` is the one
// place a tenant blob is deleted, and the two evictions drop cached
// plaintexts another instance's erasure made stale.
// ---------------------------------------------------------------------------

/** A store whose `get` and `delete` can be held open, and whose `delete` can be made a no-op. */
class HeldBlobStore implements BlobStore {
  readonly inner = new MemoryBlobStore();
  /** Awaited by `get` AFTER it has fetched the object (the bytes are in hand, not yet returned). */
  afterGet: (() => Promise<void>) | null = null;
  /** Awaited by `delete` AFTER the object is removed. */
  afterDelete: (() => Promise<void>) | null = null;
  /** True: `delete` resolves and removes nothing (an object store that still answers). */
  deleteIsNoop = false;
  deleteFails = false;
  deletes = 0;
  async put(key: string, bytes: Uint8Array): Promise<void> {
    return this.inner.put(key, bytes);
  }
  async get(key: string): Promise<Buffer | null> {
    const hit = await this.inner.get(key);
    await this.afterGet?.();
    return hit;
  }
  async has(key: string): Promise<boolean> {
    return this.inner.has(key);
  }
  async delete(key: string): Promise<void> {
    this.deletes++;
    if (this.deleteFails) throw new Error("object store: delete failed");
    if (!this.deleteIsNoop) await this.inner.delete(key);
    await this.afterDelete?.();
  }
  list(prefix: string): AsyncIterable<string> {
    return this.inner.list(prefix);
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("createSealedBlobStore: erase and eviction (#1708)", () => {
  function heldSetup() {
    const blobs = new HeldBlobStore();
    const store = createSealedBlobStore({ blobs, keys: new StubKeys() });
    return { blobs, store };
  }

  it("erase deletes the object and the cached plaintext: the next read is 'missing', has is false", async () => {
    const { memory, blobs, store } = setup();
    const { sha256 } = await store.write(T1, Buffer.from("erase me"));
    await store.read(T1, sha256); // cached
    expect(blobs.gets).toBe(1);

    expect(await store.erase(T1, sha256)).toEqual({ gone: true });
    expect(memory.size).toBe(0);
    expect(await store.has(T1, sha256)).toBe(false);
    // Not answered from the cache: the read goes to the store and misses.
    await expectSealedError(store.read(T1, sha256), "missing");
    expect(blobs.gets).toBe(2);
  });

  it("erase is idempotent: an address with no object is gone", async () => {
    const { store } = setup();
    const sha256 = blobSha256(Buffer.from("never written"));
    expect(await store.erase(T1, sha256)).toEqual({ gone: true });
    expect(await store.erase(T1, sha256)).toEqual({ gone: true });
  });

  it("erase touches one tenant's object only: the same bytes under another tenant stay readable", async () => {
    const { memory, store } = setup();
    const bytes = Buffer.from("shared bytes");
    const { sha256 } = await store.write(T1, bytes);
    await store.write(T2, bytes);
    await store.read(T1, sha256);
    await store.read(T2, sha256);

    await store.erase(T1, sha256);
    expect(memory.keys()).toEqual([blobObjectKey(T2, sha256)]);
    expect((await store.read(T2, sha256)).equals(bytes)).toBe(true);
    await expectSealedError(store.read(T1, sha256), "missing");
  });

  it("erase answers gone: false when the object still answers after the delete, and still drops the cache", async () => {
    const { blobs, store } = heldSetup();
    const { sha256 } = await store.write(T1, Buffer.from("sticky"));
    await store.read(T1, sha256);
    blobs.deleteIsNoop = true;
    expect(await store.erase(T1, sha256)).toEqual({ gone: false });
    expect(blobs.deletes).toBe(1);
    expect(await store.has(T1, sha256)).toBe(true);
  });

  // Round-2 review of #1708: asked first, an object that is already gone is
  // settled with one read and no delete (the eraser's retry of an address
  // whose earlier delete it could not confirm).
  it("erase with a probe: an absent object is gone with no delete; a present one is deleted unless the caller says not to", async () => {
    const { blobs, store } = heldSetup();
    const probe = { probeWithinMs: () => 1_000 };
    const absent = blobSha256(Buffer.from("never written"));
    expect(await store.erase(T1, absent, probe)).toEqual({ gone: true });
    expect(blobs.deletes).toBe(0);

    const { sha256 } = await store.write(T1, Buffer.from("present"));
    await store.read(T1, sha256); // cached
    // Present, and the caller's budget is spent: nothing is deleted, and the cache is dropped all the same.
    expect(await store.erase(T1, sha256, { ...probe, mayDelete: () => false })).toEqual({ gone: false, skipped: true });
    expect(blobs.deletes).toBe(0);
    expect(await store.has(T1, sha256)).toBe(true);
    let gets = 0;
    blobs.afterGet = async () => {
      gets++;
    };
    expect((await store.read(T1, sha256)).toString()).toBe("present");
    expect(gets).toBe(1);
    blobs.afterGet = null;

    // Present, and allowed: deleted and confirmed, as without a probe.
    let asked = 0;
    const allowed = {
      ...probe,
      mayDelete: () => {
        asked++;
        return true;
      },
    };
    expect(await store.erase(T1, sha256, allowed)).toEqual({ gone: true });
    expect(asked).toBe(1);
    expect(blobs.deletes).toBe(1);
    // Gone now: the next ask settles it, and `mayDelete` is not even consulted.
    expect(await store.erase(T1, sha256, allowed)).toEqual({ gone: true });
    expect(asked).toBe(1);
    expect(blobs.deletes).toBe(1);
  });

  it("erase with a probe that is not answered in time goes on to the delete; one that fails is the erase's failure", async () => {
    const blobs = new HeldBlobStore();
    const store = createSealedBlobStore({ blobs, keys: new StubKeys() });
    const { sha256 } = await store.write(T1, Buffer.from("slow head"));
    const key = blobObjectKey(T1, sha256);
    const release = deferred();
    let hasCalls = 0;
    const has = blobs.has.bind(blobs);
    blobs.has = async (k: string) => {
      hasCalls++;
      if (hasCalls === 1) await release.promise; // the probe hangs
      return has(k);
    };
    expect(await store.erase(T1, sha256, { probeWithinMs: () => 20 })).toEqual({ gone: true });
    expect(blobs.deletes).toBe(1);
    expect(blobs.inner.keys()).not.toContain(key);
    release.resolve();

    const again = await store.write(T1, Buffer.from("failing head"));
    blobs.has = async () => {
      throw new Error("object store: unreachable");
    };
    await expect(store.erase(T1, again.sha256, { probeWithinMs: () => 1_000 })).rejects.toThrow(/unreachable/);
    expect(blobs.deletes).toBe(1);
  });

  it("a failed delete propagates, and the cached plaintext is dropped all the same", async () => {
    const { blobs, store } = heldSetup();
    const { sha256 } = await store.write(T1, Buffer.from("fails"));
    await store.read(T1, sha256);
    blobs.deleteFails = true;
    await expect(store.erase(T1, sha256)).rejects.toThrow(/delete failed/);
    // The object is still there (the delete failed) and is read from the store, not the cache.
    let gets = 0;
    blobs.afterGet = async () => {
      gets++;
    };
    expect((await store.read(T1, sha256)).toString()).toBe("fails");
    expect(gets).toBe(1);
  });

  it("a read in flight across an erase never puts the erased plaintext back in the cache", async () => {
    const { blobs, store } = heldSetup();
    const { sha256 } = await store.write(T1, Buffer.from("in flight"));
    const fetched = deferred();
    const release = deferred();
    blobs.afterGet = async () => {
      fetched.resolve();
      await release.promise;
    };
    // The read has the envelope in hand, and waits.
    const reading = store.read(T1, sha256);
    await fetched.promise;
    blobs.afterGet = null;
    expect(await store.erase(T1, sha256)).toEqual({ gone: true });
    release.resolve();
    // The reader caught mid-read gets the bytes it had already fetched ...
    expect((await reading).toString()).toBe("in flight");
    // ... and nobody after it does.
    await expectSealedError(store.read(T1, sha256), "missing");
  });

  it("a read that fetches while the delete is in flight is not cached either", async () => {
    const { blobs, store } = heldSetup();
    const { sha256 } = await store.write(T1, Buffer.from("racing"));
    const key = blobObjectKey(T1, sha256);
    const envelope = (await blobs.inner.get(key))!;
    const deleted = deferred();
    const release = deferred();
    blobs.afterDelete = async () => {
      deleted.resolve();
      await release.promise;
    };
    const erasing = store.erase(T1, sha256);
    await deleted.promise;
    // An object store that still serves the object for a moment after the delete.
    await blobs.inner.put(key, envelope);
    expect((await store.read(T1, sha256)).toString()).toBe("racing");
    await blobs.inner.delete(key);
    release.resolve();
    expect(await erasing).toEqual({ gone: true });
    await expectSealedError(store.read(T1, sha256), "missing");
  });

  it("evictTenant drops that tenant's cached plaintexts and no other tenant's, and touches no object", async () => {
    const { memory, blobs, store } = setup();
    const a = await store.write(T1, Buffer.from("tenant one a"));
    const b = await store.write(T1, Buffer.from("tenant one b"));
    const c = await store.write(T2, Buffer.from("tenant two"));
    await store.read(T1, a.sha256);
    await store.read(T1, b.sha256);
    await store.read(T2, c.sha256);
    expect(blobs.gets).toBe(3);

    store.evictTenant(T1);
    expect(memory.size).toBe(3);
    await store.read(T2, c.sha256);
    expect(blobs.gets).toBe(3); // still cached
    await store.read(T1, a.sha256);
    await store.read(T1, b.sha256);
    expect(blobs.gets).toBe(5); // both re-fetched
  });

  it("evictTenant does not take a tenant whose id only starts with the evicted one", async () => {
    const { blobs, store } = setup();
    const longer = `${T1}X`;
    const { sha256 } = await store.write(longer, Buffer.from("prefix twin"));
    await store.read(longer, sha256);
    store.evictTenant(T1);
    await store.read(longer, sha256);
    expect(blobs.gets).toBe(1);
  });

  it("evictAll drops every cached plaintext, and the cache fills again afterwards", async () => {
    const { memory, blobs, store } = setup();
    const a = await store.write(T1, Buffer.from("one"));
    const b = await store.write(T2, Buffer.from("two"));
    await store.read(T1, a.sha256);
    await store.read(T2, b.sha256);
    store.evictAll();
    expect(memory.size).toBe(2);
    await store.read(T1, a.sha256);
    await store.read(T2, b.sha256);
    expect(blobs.gets).toBe(4);
    await store.read(T1, a.sha256);
    await store.read(T2, b.sha256);
    expect(blobs.gets).toBe(4);
  });

  it("an eviction after another instance's erasure: this instance's cached read becomes 'missing'", async () => {
    // Two sealed stores over one object store are two instances; B erases, A is told to evict.
    const memory = new MemoryBlobStore();
    const keys = new StubKeys();
    const a = createSealedBlobStore({ blobs: memory, keys });
    const b = createSealedBlobStore({ blobs: memory, keys });
    const { sha256 } = await a.write(T1, Buffer.from("two instances"));
    await a.read(T1, sha256);
    await b.erase(T1, sha256);
    // Until it evicts, A still serves what it cached (a reader caught mid-purge gets bytes or a miss).
    expect((await a.read(T1, sha256)).toString()).toBe("two instances");
    a.evictTenant(T1);
    await expectSealedError(a.read(T1, sha256), "missing");
  });

  it("erase refuses a malformed address before it becomes an object key", async () => {
    const { blobs, store } = heldSetup();
    await expect(store.erase("a/b", blobSha256(Buffer.from("x")))).rejects.toThrow(TypeError);
    await expect(store.erase(T1, "not-a-hash")).rejects.toThrow();
    expect(blobs.deletes).toBe(0);
  });
});
