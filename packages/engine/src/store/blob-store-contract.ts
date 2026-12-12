// ---------------------------------------------------------------------------
// BlobStore contract suite (specs/version-store-design.md D13; #1407 wave C
// unit 2).
//
// Behaviour every `BlobStore` implementation must share, as framework-neutral
// cases (plain throws, no vitest dependency) in the style of
// `docs/doc-store-contract.ts`, so each implementation's own test file runs
// them under its harness:
//
//   import { blobStoreContractCases } from "@draftmesh/engine/store/blob-store-contract";
//   describe("MyBlobStore contract", () => {
//     for (const c of blobStoreContractCases()) it(c.name, () => c.run(makeStore));
//   });
//
// `makeStore` must return a store over an EMPTY key space per call — or at
// least one in which the keys a case uses do not yet exist. Every case mints
// its keys from a fresh random prefix, so a shared bucket (the MinIO run) is
// fine as long as nothing else writes under `contract-<random>/`.
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { blobObjectKey } from "./blob-store.js";
import type { BlobStore } from "./blob-store.js";

export type MakeBlobStore = () => Promise<BlobStore>;

export interface BlobStoreContractCase {
  name: string;
  run(makeStore: MakeBlobStore): Promise<void>;
}

function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`blob-store contract: ${msg}`);
}

function sameBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  return a !== null && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
}

/** A key under a per-case random prefix, so cases never see each other's objects. */
function freshKey(label: string): string {
  return `contract-${randomBytes(8).toString("hex")}/${label}`;
}

/** A random 64-hex string shaped like a sha256 digest. */
function fakeSha(): string {
  return randomBytes(32).toString("hex");
}

/** A tenant id shaped like a ULID-ish string, unique per call. */
function fakeTenant(): string {
  return `01T${randomBytes(12).toString("hex").toUpperCase().slice(0, 23)}`;
}

/** Every key `list(prefix)` yields, sorted; a key yielded twice fails the case. */
async function listed(store: BlobStore, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  for await (const key of store.list(prefix)) keys.push(key);
  assert(new Set(keys).size === keys.length, `list of ${prefix} yielded a key more than once`);
  return keys.sort();
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, i) => key === b[i]);
}

async function roundTrip(store: BlobStore, size: number): Promise<void> {
  const key = freshKey(`size-${size}`);
  const bytes = randomBytes(size);
  await store.put(key, bytes);
  const got = await store.get(key);
  assert(got !== null, `get after put of ${size} bytes returned null`);
  assert(Buffer.isBuffer(got), `get of ${size} bytes did not return a Buffer`);
  assert(got.length === size, `get of ${size} bytes returned ${got.length} bytes`);
  assert(sameBytes(got, bytes), `get of ${size} bytes returned different bytes`);
  assert((await store.has(key)) === true, `has after put of ${size} bytes was false`);
}

export function blobStoreContractCases(): readonly BlobStoreContractCase[] {
  return [
    {
      name: "put/get round-trips a 0-byte object",
      run: async (make) => roundTrip(await make(), 0),
    },
    {
      name: "put/get round-trips a 1-byte object",
      run: async (make) => roundTrip(await make(), 1),
    },
    {
      name: "put/get round-trips 3 MiB of random bytes",
      run: async (make) => roundTrip(await make(), 3 * 1024 * 1024),
    },
    {
      name: "get of a missing key is null",
      run: async (make) => {
        const store = await make();
        assert((await store.get(freshKey("never-put"))) === null, "get of a missing key was not null");
      },
    },
    {
      name: "has is true for a stored key and false for a missing one",
      run: async (make) => {
        const store = await make();
        const key = freshKey("present");
        await store.put(key, Buffer.from("x"));
        assert((await store.has(key)) === true, "has of a stored key was false");
        assert((await store.has(freshKey("absent"))) === false, "has of a missing key was true");
      },
    },
    {
      name: "delete removes the object: get is null and has is false after it",
      run: async (make) => {
        const store = await make();
        const key = freshKey("doomed");
        await store.put(key, randomBytes(64));
        await store.delete(key);
        assert((await store.get(key)) === null, "get after delete was not null");
        assert((await store.has(key)) === false, "has after delete was true");
      },
    },
    {
      name: "delete of a missing key resolves",
      run: async (make) => {
        const store = await make();
        await store.delete(freshKey("never-put"));
      },
    },
    {
      name: "a repeated put of identical bytes is fine and get returns them",
      run: async (make) => {
        const store = await make();
        const key = freshKey("twice");
        const bytes = randomBytes(256);
        await store.put(key, bytes);
        await store.put(key, Buffer.from(bytes));
        assert(sameBytes(await store.get(key), bytes), "get after a repeated put returned different bytes");
      },
    },
    {
      name: "a put of different bytes under an existing key overwrites: get returns the last bytes",
      run: async (make) => {
        const store = await make();
        const key = freshKey("overwrite");
        const first = randomBytes(100);
        const last = randomBytes(37);
        await store.put(key, first);
        await store.put(key, last);
        assert(sameBytes(await store.get(key), last), "get after an overwrite did not return the last bytes");
      },
    },
    {
      name: "real-shaped keys: two tenants' identical sha are independent objects",
      run: async (make) => {
        const store = await make();
        const sha = fakeSha();
        const keyA = blobObjectKey(fakeTenant(), sha);
        const keyB = blobObjectKey(fakeTenant(), sha);
        assert(keyA !== keyB, "two tenants produced the same object key");
        const a = randomBytes(48);
        const b = randomBytes(48);
        await store.put(keyA, a);
        assert((await store.has(keyB)) === false, "tenant B saw tenant A's object");
        assert((await store.get(keyB)) === null, "tenant B read tenant A's object");
        await store.put(keyB, b);
        assert(sameBytes(await store.get(keyA), a), "tenant A's bytes changed after tenant B's put");
        assert(sameBytes(await store.get(keyB), b), "tenant B's bytes did not round-trip");
        await store.delete(keyA);
        assert((await store.get(keyA)) === null, "tenant A's object survived its delete");
        assert(sameBytes(await store.get(keyB), b), "tenant A's delete removed tenant B's object");
      },
    },
    {
      name: "list yields every key under a prefix once, at any depth, and no key outside it",
      run: async (make) => {
        const store = await make();
        const root = freshKey("listed");
        const inside = [`${root}/a`, `${root}/b`, `${root}/deep/er/c`, `${root}/deep/d`];
        const outside = [`${root}-sibling/a`, freshKey("elsewhere")];
        for (const key of [...inside, ...outside]) await store.put(key, Buffer.from(key));
        assert(sameKeys(await listed(store, `${root}/`), [...inside].sort()), "list of a prefix did not yield exactly its keys");
        assert(
          sameKeys(await listed(store, `${root}/deep/`), [`${root}/deep/d`, `${root}/deep/er/c`]),
          "list of a nested prefix did not yield exactly its keys"
        );
      },
    },
    {
      name: "list matches by string prefix, not by path segment",
      run: async (make) => {
        const store = await make();
        const root = freshKey("prefix");
        const keys = [`${root}/ab/1`, `${root}/abc`, `${root}/a/2`, `${root}/b/3`];
        for (const key of keys) await store.put(key, Buffer.from("x"));
        assert(
          sameKeys(await listed(store, `${root}/a`), [`${root}/a/2`, `${root}/ab/1`, `${root}/abc`]),
          "list of a prefix that ends inside a segment did not match by string"
        );
        assert(sameKeys(await listed(store, `${root}/abc`), [`${root}/abc`]), "list of a whole key did not yield that key");
      },
    },
    {
      name: "list of a prefix nothing is under yields nothing",
      run: async (make) => {
        const store = await make();
        assert((await listed(store, `${freshKey("empty")}/`)).length === 0, "list of an unused prefix yielded a key");
      },
    },
    {
      name: "list no longer yields a deleted key, and yields a key put after an earlier listing",
      run: async (make) => {
        const store = await make();
        const root = freshKey("moving");
        await store.put(`${root}/one`, Buffer.from("1"));
        await store.put(`${root}/two`, Buffer.from("2"));
        assert((await listed(store, `${root}/`)).length === 2, "list did not yield both keys");
        await store.delete(`${root}/one`);
        await store.put(`${root}/three`, Buffer.from("3"));
        assert(
          sameKeys(await listed(store, `${root}/`), [`${root}/three`, `${root}/two`]),
          "list after a delete and a put did not yield the keys now held"
        );
      },
    },
    {
      name: "list yields 1,100 keys under one prefix, each once (more than one page of an object store)",
      run: async (make) => {
        const store = await make();
        const root = freshKey("many");
        const keys = Array.from({ length: 1100 }, (_, i) => `${root}/${String(i).padStart(4, "0")}`);
        for (let i = 0; i < keys.length; i += 50) {
          await Promise.all(keys.slice(i, i + 50).map((key) => store.put(key, Buffer.from("x"))));
        }
        assert(sameKeys(await listed(store, `${root}/`), keys), "list did not yield every one of 1,100 keys once");
      },
    },
    {
      name: "buffers are copies: mutating the input or a returned Buffer does not change the next get",
      run: async (make) => {
        const store = await make();
        const key = freshKey("copy");
        const original = randomBytes(32);
        const input = Buffer.from(original);
        await store.put(key, input);
        input.fill(0);
        const first = await store.get(key);
        assert(first !== null, "get after put returned null");
        assert(sameBytes(first, original), "mutating the put input changed the stored bytes");
        first.fill(0xff);
        assert(sameBytes(await store.get(key), original), "mutating a returned Buffer changed the next get");
      },
    },
    {
      name: "20 concurrent puts of distinct keys all land",
      run: async (make) => {
        const store = await make();
        const prefix = freshKey("concurrent");
        const entries = Array.from({ length: 20 }, (_, i) => ({
          key: `${prefix}/${i}`,
          bytes: randomBytes(1024 + i),
        }));
        await Promise.all(entries.map((e) => store.put(e.key, e.bytes)));
        const got = await Promise.all(entries.map((e) => store.get(e.key)));
        entries.forEach((e, i) => {
          assert(sameBytes(got[i] ?? null, e.bytes), `concurrent put ${i} did not land`);
        });
      },
    },
  ];
}
