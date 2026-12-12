// Docker-free: the three sealings over the engine's in-memory BlobStore and a
// fake in-memory KeySource.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryBlobStore, blobObjectKey } from "@draftmesh/engine/store/blob-store";
import type { BlobKey } from "@draftmesh/engine/store/envelope";
import { LocalKeyWrapper } from "@draftmesh/engine/store/key-wrapper";
import type { KeyWrapper } from "@draftmesh/engine/store/key-wrapper";
import type { KeySource } from "@draftmesh/server/store/sealed-blob-store";
import { SealedBlobError } from "@draftmesh/server/store/sealed-blob-store";
import { StoreOpenError } from "@draftmesh/store-kit/adapter";
import type { PostgresLocation } from "@draftmesh/store-kit/adapter";
import {
  createEncryptedBlobStore,
  createPlainBlobStore,
  guardUnwrap,
  readStoreKek,
  resolveEncryption,
  scopeBlobStore,
  workspaceBlobScope,
} from "../src/sealing.js";

const T = "01JINSTALL0000000000000000";
const loc = (encryption: PostgresLocation["encryption"], kmsKeyArn: string | null = null): PostgresLocation => ({
  connectionString: "postgres://u:p@h/db",
  encryption,
  kmsKeyArn,
});

/** One DEK per tenant, wrapped and unwrapped through `wrapper` (as tenant-keys does), cached nowhere. */
function memoryKeySource(wrapper: KeyWrapper): KeySource & { rows: Map<string, { dekId: string; wrapped: Buffer; arn: string }> } {
  const rows = new Map<string, { dekId: string; wrapped: Buffer; arn: string }>();
  let n = 0;
  return {
    rows,
    async activeKey(tenantId): Promise<BlobKey> {
      let row = rows.get(tenantId);
      if (row === undefined) {
        const g = await wrapper.generateDek(tenantId);
        row = { dekId: `01JDEK${String(n++).padStart(20, "0")}`, wrapped: g.wrapped, arn: g.keyArn };
        rows.set(tenantId, row);
        return { dekId: row.dekId, dek: g.plaintext };
      }
      return { dekId: row.dekId, dek: await wrapper.unwrap(tenantId, row.wrapped, row.arn) };
    },
    async keyById(tenantId, dekId) {
      const row = rows.get(tenantId);
      if (row === undefined || row.dekId !== dekId) throw new Error("unknown dek");
      return { dekId, dek: await wrapper.unwrap(tenantId, row.wrapped, row.arn) };
    },
  };
}

describe("encryption none", () => {
  it("round-trips plaintext and dedups by sha256", async () => {
    const blobs = new MemoryBlobStore();
    const store = createPlainBlobStore(blobs);
    const bytes = Buffer.from("# Hello\n");
    const first = await store.write(T, bytes);
    expect(first.stored).toBe(true);
    expect(first.byteSize).toBe(bytes.byteLength);
    const second = await store.write(T, bytes);
    expect(second).toEqual({ ...first, stored: false });
    expect(await blobs.get(blobObjectKey(T, first.sha256))).toEqual(bytes);
    expect(await store.read(T, first.sha256)).toEqual(bytes);
    expect(await store.has(T, first.sha256)).toBe(true);
    expect(await store.erase(T, first.sha256)).toEqual({ gone: true });
    expect(await store.has(T, first.sha256)).toBe(false);
  });

  it("a miss is SealedBlobError missing", async () => {
    const store = createPlainBlobStore(new MemoryBlobStore());
    await expect(store.read(T, "a".repeat(64))).rejects.toMatchObject({ name: "SealedBlobError", code: "missing" });
    await expect(store.read(T, "a".repeat(64))).rejects.toBeInstanceOf(SealedBlobError);
  });
});

describe("encryption local", () => {
  it("seals: stored bytes are not the plaintext and round-trip", async () => {
    const blobs = new MemoryBlobStore();
    const keys = memoryKeySource(guardUnwrap(new LocalKeyWrapper(randomBytes(32))));
    const store = createEncryptedBlobStore({ blobs, keys });
    const plaintext = Buffer.from("needle-in-the-store\n");
    const { sha256 } = await store.write(T, plaintext);
    const stored = await blobs.get(blobObjectKey(T, sha256));
    expect(stored).not.toBeNull();
    expect(stored!.includes(plaintext)).toBe(false);
    expect(await store.read(T, sha256)).toEqual(plaintext);
  });

  it("a wrong KEK on unwrap is SealedBlobError corrupt, never bytes", async () => {
    const blobs = new MemoryBlobStore();
    const right = memoryKeySource(guardUnwrap(new LocalKeyWrapper(randomBytes(32))));
    const { sha256 } = await createEncryptedBlobStore({ blobs, keys: right }).write(T, Buffer.from("secret\n"));
    const wrongKeys = memoryKeySource(guardUnwrap(new LocalKeyWrapper(randomBytes(32))));
    for (const [t, row] of right.rows) wrongKeys.rows.set(t, row);
    const wrong = createEncryptedBlobStore({ blobs, keys: wrongKeys });
    const err = await wrong.read(T, sha256).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealedBlobError);
    expect((err as SealedBlobError).code).toBe("corrupt");
  });

  it("DRAFTMESH_STORE_KEY of 31 bytes is misconfigured, naming the variable and not the key", () => {
    const short = randomBytes(31).toString("base64");
    const err = (() => {
      try {
        resolveEncryption(loc("local"), { DRAFTMESH_STORE_KEY: short });
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(StoreOpenError);
    expect((err as StoreOpenError).reason).toBe("misconfigured");
    expect((err as Error).message).toContain("DRAFTMESH_STORE_KEY");
    expect((err as Error).message).not.toContain(short);
  });

  it("DRAFTMESH_STORE_KEY missing or not base64 is misconfigured", () => {
    for (const env of [{}, { DRAFTMESH_STORE_KEY: "" }, { DRAFTMESH_STORE_KEY: "!!not base64!!" + "A".repeat(40) }]) {
      expect(() => readStoreKek(env)).toThrow(StoreOpenError);
      try {
        readStoreKek(env);
      } catch (e) {
        expect((e as StoreOpenError).reason).toBe("misconfigured");
        expect((e as Error).message).toBe("encryption=local needs DRAFTMESH_STORE_KEY: 32 random bytes, base64.");
      }
    }
  });

  it("a 32-byte base64 key is accepted", () => {
    const kek = randomBytes(32);
    const resolved = resolveEncryption(loc("local"), { DRAFTMESH_STORE_KEY: kek.toString("base64") });
    expect(resolved.kind).toBe("local");
    expect(resolved.kind === "local" && resolved.kek.equals(kek)).toBe(true);
  });
});

describe("encryption kms", () => {
  const full = { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKIAEXAMPLE", AWS_SECRET_ACCESS_KEY: "s3cr3t-value" };

  it.each(["AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"])("missing %s is misconfigured, naming it", (name) => {
    const env: Record<string, string> = { ...full };
    delete env[name];
    try {
      resolveEncryption(loc("kms", "arn:aws:kms:us-east-1:111122223333:key/k"), env);
      expect.unreachable();
    } catch (e) {
      expect((e as StoreOpenError).reason).toBe("misconfigured");
      expect((e as Error).message).toContain(name);
      expect((e as Error).message).not.toContain("s3cr3t-value");
    }
  });

  it("no kmsKeyArn is misconfigured", () => {
    expect(() => resolveEncryption(loc("kms"), full)).toThrow(/kmsKeyArn/u);
  });

  it("a full configuration resolves", () => {
    expect(resolveEncryption(loc("kms", "arn:k"), full)).toMatchObject({ kind: "kms", keyArn: "arn:k", region: "us-east-1" });
  });
});

describe("workspace blob scope", () => {
  it("pins every call to the workspace's scope, whatever tenant the backend passes", async () => {
    const blobs = new MemoryBlobStore();
    const inner = createPlainBlobStore(blobs);
    const a = scopeBlobStore(inner, workspaceBlobScope(T, "ws-a"));
    const b = scopeBlobStore(inner, workspaceBlobScope(T, "ws-b"));
    const { sha256 } = await a.write(T, Buffer.from("A\n"));
    expect(await a.has(T, sha256)).toBe(true);
    expect(await b.has(T, sha256)).toBe(false);
    await expect(b.read(T, sha256)).rejects.toMatchObject({ code: "missing" });
    expect(await inner.has(T, sha256)).toBe(false);
  });

  it("encodes characters a blob address refuses", () => {
    expect(workspaceBlobScope(T, "a/b:c")).toBe(`${T}.a%2Fb%3Ac`);
  });
});
