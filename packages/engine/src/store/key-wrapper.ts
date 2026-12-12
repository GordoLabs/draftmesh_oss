// ---------------------------------------------------------------------------
// The key-management seam (specs/version-store-design.md D3, D13).
//
// A tenant's blobs are sealed under a 32-byte data-encryption key (DEK) that
// exists in plaintext only in the wrapper's response and a short process
// cache; what the database holds (`tenant_key.wrapped_dek`) is the WRAPPED
// form, which only the wrapping key can open. `KmsKeyWrapper`
// (`apps/server/src/store/kms-key-wrapper.ts`) is AWS KMS with the
// `draftmesh:tenant` encryption context the IAM policy requires;
// `LocalKeyWrapper` below is a fixed 32-byte key for tests and the fixture
// host. Both bind the wrapped DEK to its tenant: a wrapped key presented with
// another tenant's id fails to unwrap.
// ---------------------------------------------------------------------------

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { BLOB_DEK_BYTES } from "./envelope.js";

export interface GeneratedDek {
  /** The 32 plaintext bytes. Held only by the caller's cache; never stored. */
  plaintext: Buffer;
  /** What `tenant_key.wrapped_dek` stores. */
  wrapped: Buffer;
  /** The wrapping key's identity, for `tenant_key.kms_key_arn` (the ARN, or `local`). */
  keyArn: string;
}

export interface KeyWrapper {
  /** Mint a new DEK for `tenantId`, bound to it. */
  generateDek(tenantId: string): Promise<GeneratedDek>;
  /**
   * The plaintext DEK of `wrapped`, which must have been wrapped for
   * `tenantId` under `keyArn`. Throws on any mismatch — never returns bytes
   * that did not authenticate.
   */
  unwrap(tenantId: string, wrapped: Uint8Array, keyArn: string): Promise<Buffer>;
}

export const LOCAL_KEY_ARN = "local";
const LOCAL_WRAP_NONCE_BYTES = 12;
const LOCAL_WRAP_TAG_BYTES = 16;

/**
 * Tests and the fixture host: the DEK is wrapped with AES-256-GCM under a
 * fixed key-encryption key, AAD = the tenant id, so the cross-tenant refusal
 * the KMS encryption context gives in production is exercised here too.
 * Wrapped form: nonce (12) ‖ ciphertext (32) ‖ tag (16).
 */
export class LocalKeyWrapper implements KeyWrapper {
  readonly #kek: Buffer;

  constructor(kek: Uint8Array) {
    if (kek.byteLength !== BLOB_DEK_BYTES) {
      throw new Error(`LocalKeyWrapper: key-encryption key must be ${BLOB_DEK_BYTES} bytes, got ${kek.byteLength}`);
    }
    this.#kek = Buffer.from(kek);
  }

  async generateDek(tenantId: string): Promise<GeneratedDek> {
    const plaintext = randomBytes(BLOB_DEK_BYTES);
    const nonce = randomBytes(LOCAL_WRAP_NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.#kek, nonce, { authTagLength: LOCAL_WRAP_TAG_BYTES });
    cipher.setAAD(Buffer.from(tenantId, "utf8"), { plaintextLength: plaintext.length });
    const wrapped = Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return { plaintext, wrapped, keyArn: LOCAL_KEY_ARN };
  }

  async unwrap(tenantId: string, wrapped: Uint8Array, keyArn: string): Promise<Buffer> {
    if (keyArn !== LOCAL_KEY_ARN) {
      throw new Error(`LocalKeyWrapper: cannot unwrap a key wrapped under "${keyArn}"`);
    }
    const buf = Buffer.from(wrapped);
    if (buf.length !== LOCAL_WRAP_NONCE_BYTES + BLOB_DEK_BYTES + LOCAL_WRAP_TAG_BYTES) {
      throw new Error("LocalKeyWrapper: wrapped key has the wrong length");
    }
    const nonce = buf.subarray(0, LOCAL_WRAP_NONCE_BYTES);
    const tag = buf.subarray(buf.length - LOCAL_WRAP_TAG_BYTES);
    const ciphertext = buf.subarray(LOCAL_WRAP_NONCE_BYTES, buf.length - LOCAL_WRAP_TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", this.#kek, nonce, { authTagLength: LOCAL_WRAP_TAG_BYTES });
    decipher.setAAD(Buffer.from(tenantId, "utf8"), { plaintextLength: ciphertext.length });
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error("LocalKeyWrapper: unwrap failed (wrong tenant or a damaged wrapped key)");
    }
  }
}
