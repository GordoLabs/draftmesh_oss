// ---------------------------------------------------------------------------
// The AWS KMS `KeyWrapper` (hosted-only Phase 2 wave C unit 2;
// specs/version-store-design.md D3, D13).
//
// A tenant's data-encryption key (DEK) is minted by `GenerateDataKey` and
// opened by `Decrypt`, both under ONE customer-managed key and both with the
// encryption context `{ "draftmesh:tenant": <tenant id> }`. That context is
// the cross-tenant guard: KMS binds the wrapped DEK to it (a DEK wrapped for
// tenant A presented as tenant B's fails `InvalidCiphertextException`), and
// the app user's IAM policy (infra/terraform/modules/tenant-kms/main.tf,
// `Null = false` on `kms:EncryptionContext:draftmesh:tenant`) refuses any
// call that omits it.
//
// Credentials and region come from the caller (the entrypoint parses env);
// this module reads no process.env. It never logs, and no error it throws
// carries, a key byte.
// ---------------------------------------------------------------------------

import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from "@aws-sdk/client-kms";
import { BLOB_DEK_BYTES } from "@draftmesh/engine/store/envelope";
import type { GeneratedDek, KeyWrapper } from "@draftmesh/engine/store/key-wrapper";

/** The encryption-context key the tenant-kms IAM policy requires on every call. */
export const KMS_TENANT_CONTEXT_KEY = "draftmesh:tenant";

export interface KmsKeyWrapperOptions {
  /** The customer-managed key's ARN (the tenant-kms module's output). */
  keyArn: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Injectable for tests; defaults to a real KMS client built from the fields above. */
  client?: KMSClient;
}

function tenantContext(tenantId: string): Record<string, string> {
  if (tenantId === "") throw new Error("KmsKeyWrapper: tenant id is empty");
  return { [KMS_TENANT_CONTEXT_KEY]: tenantId };
}

/** A bounded, key-free token from an SDK error, for the message we rethrow. */
function errorName(err: unknown): string {
  const raw =
    typeof err === "object" && err !== null && "name" in err && typeof err.name === "string" ? err.name : "unknown";
  return /^[A-Za-z][A-Za-z0-9]{0,63}$/u.test(raw) ? raw : "unknown";
}

function requireDekBytes(bytes: Uint8Array | undefined, op: string): Buffer {
  if (bytes === undefined) throw new Error(`KmsKeyWrapper: ${op} returned no plaintext`);
  if (bytes.byteLength !== BLOB_DEK_BYTES) {
    throw new Error(`KmsKeyWrapper: ${op} returned a ${bytes.byteLength}-byte key, expected ${BLOB_DEK_BYTES}`);
  }
  return Buffer.from(bytes);
}

export function createKmsKeyWrapper(opts: KmsKeyWrapperOptions): KeyWrapper {
  if (opts.keyArn === "") throw new Error("KmsKeyWrapper: keyArn is empty");
  const client =
    opts.client ??
    new KMSClient({
      region: opts.region,
      credentials: { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey },
    });

  return {
    async generateDek(tenantId: string): Promise<GeneratedDek> {
      const command = new GenerateDataKeyCommand({
        KeyId: opts.keyArn,
        KeySpec: "AES_256",
        EncryptionContext: tenantContext(tenantId),
      });
      const out = await client.send(command).catch((err: unknown) => {
        throw new Error(`KmsKeyWrapper: GenerateDataKey failed (${errorName(err)})`, { cause: err });
      });
      const plaintext = requireDekBytes(out.Plaintext, "GenerateDataKey");
      if (out.CiphertextBlob === undefined || out.CiphertextBlob.byteLength === 0) {
        plaintext.fill(0);
        throw new Error("KmsKeyWrapper: GenerateDataKey returned no ciphertext blob");
      }
      const keyArn = out.KeyId !== undefined && out.KeyId !== "" ? out.KeyId : opts.keyArn;
      return { plaintext, wrapped: Buffer.from(out.CiphertextBlob), keyArn };
    },

    async unwrap(tenantId: string, wrapped: Uint8Array, keyArn: string): Promise<Buffer> {
      if (keyArn === "") throw new Error("KmsKeyWrapper: keyArn is empty");
      const command = new DecryptCommand({
        CiphertextBlob: wrapped,
        KeyId: keyArn,
        EncryptionContext: tenantContext(tenantId),
      });
      const out = await client.send(command).catch((err: unknown) => {
        throw new Error(`KmsKeyWrapper: Decrypt failed (${errorName(err)})`, { cause: err });
      });
      return requireDekBytes(out.Plaintext, "Decrypt");
    },
  };
}
