// ---------------------------------------------------------------------------
// The three `SealedBlobStore` builds the Postgres store can run on:
//
//   none   plaintext bytes in dm_store_blob (the default; the database's own
//          at-rest encryption is the operator's call)
//   local  envelope-sealed blobs, one DEK per install in tenant_key, wrapped
//          under a 32-byte key-encryption key from DRAFTMESH_STORE_KEY
//   kms    the same, the DEK wrapped by an AWS KMS key (kmsKeyArn)
//
// `resolveEncryption` validates the configuration BEFORE any pool is opened,
// so a misconfigured open costs no connection; no message ever carries a key,
// a secret or a credential value — only the variable's NAME.
// ---------------------------------------------------------------------------

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { StoreOpenError } from "@draftmesh/store-kit/adapter";
import type { PostgresLocation } from "@draftmesh/store-kit/adapter";
import type { BlobStore } from "@draftmesh/engine/store/blob-store";
import { blobObjectKey } from "@draftmesh/engine/store/blob-store";
import { BLOB_DEK_BYTES, blobSha256 } from "@draftmesh/engine/store/envelope";
import { LocalKeyWrapper } from "@draftmesh/engine/store/key-wrapper";
import type { KeyWrapper } from "@draftmesh/engine/store/key-wrapper";
import { createSealedBlobStore, SealedBlobError } from "@draftmesh/server/store/sealed-blob-store";
import type { KeySource, SealedBlobStore } from "@draftmesh/server/store/sealed-blob-store";
import { createTenantKeys } from "@draftmesh/server/store/tenant-keys";

export const STORE_KEY_ENV = "DRAFTMESH_STORE_KEY";

export type ResolvedEncryption =
  | { kind: "none" }
  | { kind: "local"; kek: Buffer }
  | { kind: "kms"; keyArn: string; region: string; accessKeyId: string; secretAccessKey: string };

type Env = Readonly<Record<string, string | undefined>>;

const LOCAL_KEY_MESSAGE = "encryption=local needs DRAFTMESH_STORE_KEY: 32 random bytes, base64.";
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;

/** The 32-byte KEK from DRAFTMESH_STORE_KEY (base64), or StoreOpenError misconfigured. */
export function readStoreKek(env: Env): Buffer {
  const raw = (env[STORE_KEY_ENV] ?? "").trim();
  // Buffer.from(…, "base64") is lenient (it skips junk), so the alphabet is checked first.
  if (raw === "" || !BASE64.test(raw)) throw new StoreOpenError(LOCAL_KEY_MESSAGE, "misconfigured");
  const kek = Buffer.from(raw, "base64");
  if (kek.byteLength !== BLOB_DEK_BYTES) {
    kek.fill(0);
    throw new StoreOpenError(LOCAL_KEY_MESSAGE, "misconfigured");
  }
  return kek;
}

/** Validates the encryption configuration from the location and env. Opens nothing. */
export function resolveEncryption(location: PostgresLocation, env: Env): ResolvedEncryption {
  switch (location.encryption) {
    case "none":
      return { kind: "none" };
    case "local":
      return { kind: "local", kek: readStoreKek(env) };
    case "kms": {
      const keyArn = location.kmsKeyArn ?? "";
      if (keyArn === "") {
        throw new StoreOpenError("encryption=kms needs kmsKeyArn: the ARN of the KMS key that wraps the data keys.", "misconfigured");
      }
      const need = (name: string): string => {
        const v = env[name];
        if (v === undefined || v === "") {
          throw new StoreOpenError(`encryption=kms needs ${name} in the environment.`, "misconfigured");
        }
        return v;
      };
      return {
        kind: "kms",
        keyArn,
        region: need("AWS_REGION"),
        accessKeyId: need("AWS_ACCESS_KEY_ID"),
        secretAccessKey: need("AWS_SECRET_ACCESS_KEY"),
      };
    }
    default:
      throw new StoreOpenError("unknown Postgres store encryption; use none, local or kms.", "misconfigured");
  }
}

/**
 * encryption=none: plaintext blobs, content-addressed and deduplicated per
 * tenant. Same SealedBlobError ("missing") shape on a miss as the sealed store.
 */
export function createPlainBlobStore(blobs: BlobStore): SealedBlobStore {
  return {
    async write(tenantId, plaintext) {
      const sha256 = blobSha256(plaintext);
      const key = blobObjectKey(tenantId, sha256);
      const byteSize = plaintext.byteLength;
      if (await blobs.has(key)) return { sha256, byteSize, stored: false };
      await blobs.put(key, plaintext);
      return { sha256, byteSize, stored: true };
    },
    async read(tenantId, sha256) {
      const key = blobObjectKey(tenantId, sha256);
      const bytes = await blobs.get(key);
      if (bytes === null) throw new SealedBlobError("missing", key);
      return bytes;
    },
    has(tenantId, sha256) {
      return blobs.has(blobObjectKey(tenantId, sha256));
    },
    async warmKeys() {},
    async erase(tenantId, sha256) {
      const key = blobObjectKey(tenantId, sha256);
      await blobs.delete(key);
      return { gone: !(await blobs.has(key)) };
    },
    evictTenant() {},
    evictAll() {},
  };
}

/**
 * A KeyWrapper whose unwrap failure (a wrong key-encryption key, a damaged
 * wrapped key) is the sealed store's typed `corrupt`, never a bare Error and
 * never `missing` (which the backend reads as "erased" and would answer as an
 * absent file). Carries no key material in the message.
 */
export function guardUnwrap(wrapper: KeyWrapper): KeyWrapper {
  return {
    generateDek: (tenantId) => wrapper.generateDek(tenantId),
    async unwrap(tenantId, wrapped, keyArn) {
      try {
        return await wrapper.unwrap(tenantId, wrapped, keyArn);
      } catch {
        throw new SealedBlobError("corrupt", `tenants/${tenantId}/keys`);
      }
    },
  };
}

/**
 * The blob scope of one workspace: `<installId>.<workspaceId>` (URI-encoded,
 * so it never holds the ':' or '/' a blob address refuses).
 */
export function workspaceBlobScope(installId: string, workspaceId: string): string {
  return `${installId}.${encodeURIComponent(workspaceId)}`;
}

/**
 * Every workspace of an install shares the backend's `tenantId` (the install
 * id), and the backend addresses blobs per tenant: a commit may name any blob
 * its tenant holds by address (`CommitInput.staged`). Pinning the blob scope
 * to the workspace keeps one workspace from committing (and so reading)
 * another workspace's bytes by their sha256, which its readers can see as
 * version oids. Dedup and keys are per workspace as a result.
 */
export function scopeBlobStore(inner: SealedBlobStore, scope: string): SealedBlobStore {
  return {
    write: (_tenantId, plaintext) => inner.write(scope, plaintext),
    read: (_tenantId, sha256, opts) => inner.read(scope, sha256, opts),
    has: (_tenantId, sha256) => inner.has(scope, sha256),
    warmKeys: () => inner.warmKeys(scope),
    erase: (_tenantId, sha256, opts) => inner.erase(scope, sha256, opts),
    evictTenant: () => inner.evictTenant(scope),
    evictAll: () => inner.evictAll(),
  };
}

/** encryption=local|kms: the server's sealed blob store over `blobs` and `keys`. */
export function createEncryptedBlobStore(input: { blobs: BlobStore; keys: KeySource }): SealedBlobStore {
  return createSealedBlobStore({ blobs: input.blobs, keys: input.keys });
}

async function kmsWrapper(enc: Extract<ResolvedEncryption, { kind: "kms" }>): Promise<KeyWrapper> {
  let mod: typeof import("@draftmesh/server/store/kms-key-wrapper");
  try {
    mod = await import("@draftmesh/server/store/kms-key-wrapper");
  } catch {
    throw new StoreOpenError("encryption=kms is not available in this build.", "unsupported");
  }
  return mod.createKmsKeyWrapper({
    keyArn: enc.keyArn,
    region: enc.region,
    accessKeyId: enc.accessKeyId,
    secretAccessKey: enc.secretAccessKey,
  });
}

/**
 * The sealed blob store for one open. Built per open (never cached on the
 * shared pool) so cached plaintext keys and blobs never outlive the open that
 * proved it held the right key.
 */
export async function buildSealedBlobStore(input: {
  encryption: ResolvedEncryption;
  blobs: BlobStore;
  db: NodePgDatabase;
}): Promise<SealedBlobStore> {
  const { encryption, blobs, db } = input;
  if (encryption.kind === "none") return createPlainBlobStore(blobs);
  const wrapper = encryption.kind === "local" ? new LocalKeyWrapper(encryption.kek) : await kmsWrapper(encryption);
  const keys = createTenantKeys({ db, wrapper: guardUnwrap(wrapper) });
  return createEncryptedBlobStore({ blobs, keys });
}
