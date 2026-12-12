// ---------------------------------------------------------------------------
// The `DMB1` blob envelope (hosted-only Phase 2 wave C; specs/version-store-
// design.md D3, §3.3).
//
// Every document version's bytes live in object storage as ONE object per
// distinct plaintext per tenant, at `tenants/<tenant_id>/blobs/<sha256 of the
// plaintext>`, sealed under that tenant's data-encryption key (DEK):
//
//   "DMB1" (4) ‖ dek_id (16, the ULID's 128 bits) ‖ nonce (12) ‖ ciphertext ‖ tag (16)
//
// AES-256-GCM, AAD = `<tenant_id>:<sha256 hex>`. The AAD is what makes the
// object key part of the ciphertext's identity: an object copied to another
// tenant's prefix, or renamed to another hash, fails authentication before a
// byte of plaintext exists. The DEK id is in the clear so a retired key still
// opens the blobs it sealed (the reader looks the key up by id, never by
// "whatever is active"); nothing else about the key is written.
//
// Pure functions over Buffers, no I/O and no key lookup: the caller resolves
// the DEK (`tenant_key` rows, the KMS unwrap, the process cache) and this file
// only ever sees 32 bytes of key material. Every failure is a
// `BlobEnvelopeError` with a code and no plaintext, no key byte and no partial
// decrypt in its message — the object key is the caller's to log.
// ---------------------------------------------------------------------------

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export const BLOB_ENVELOPE_MAGIC = Buffer.from("DMB1", "ascii");
export const BLOB_DEK_ID_BYTES = 16;
export const BLOB_NONCE_BYTES = 12;
export const BLOB_TAG_BYTES = 16;
/** Magic + dek id + nonce + tag: the envelope's cost over the plaintext. */
export const BLOB_ENVELOPE_OVERHEAD =
  BLOB_ENVELOPE_MAGIC.length + BLOB_DEK_ID_BYTES + BLOB_NONCE_BYTES + BLOB_TAG_BYTES;
/** A DEK is a 32-byte AES-256 key. */
export const BLOB_DEK_BYTES = 32;

export type BlobEnvelopeErrorCode =
  | "bad_magic"
  | "truncated"
  | "bad_dek_id"
  | "bad_dek"
  | "bad_sha256"
  | "auth_failed"
  | "sha256_mismatch";

export class BlobEnvelopeError extends Error {
  readonly code: BlobEnvelopeErrorCode;
  constructor(code: BlobEnvelopeErrorCode, detail: string) {
    super(`blob envelope: ${detail}`);
    this.name = "BlobEnvelopeError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// ULID ↔ 16 bytes (Crockford base32, the `ulid` package's alphabet)
// ---------------------------------------------------------------------------

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_VALUE_OF = new Map<string, number>();
for (let i = 0; i < ULID_ALPHABET.length; i++) ULID_VALUE_OF.set(ULID_ALPHABET[i]!, i);
/** 26 Crockford characters; the first carries only 3 bits (128 = 3 + 25 × 5). */
export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** The 128 bits of a ULID as 16 big-endian bytes. Case-insensitive on input. */
export function ulidToBytes(ulid: string): Buffer {
  const upper = ulid.toUpperCase();
  if (!ULID_PATTERN.test(upper)) {
    throw new BlobEnvelopeError("bad_dek_id", "dek id is not a ULID");
  }
  const out = Buffer.alloc(BLOB_DEK_ID_BYTES);
  // Accumulate 5 bits per character into a 130-bit stream; the leading 2 bits
  // are zero by the first-character rule, so the low 128 bits are the id.
  let acc = 0n;
  for (const ch of upper) acc = (acc << 5n) | BigInt(ULID_VALUE_OF.get(ch)!);
  for (let i = BLOB_DEK_ID_BYTES - 1; i >= 0; i--) {
    out[i] = Number(acc & 0xffn);
    acc >>= 8n;
  }
  return out;
}

/** The inverse of `ulidToBytes`: 16 bytes → the canonical upper-case ULID. */
export function bytesToUlid(bytes: Uint8Array): string {
  if (bytes.byteLength !== BLOB_DEK_ID_BYTES) {
    throw new BlobEnvelopeError("bad_dek_id", `dek id must be ${BLOB_DEK_ID_BYTES} bytes, got ${bytes.byteLength}`);
  }
  let acc = 0n;
  for (const b of bytes) acc = (acc << 8n) | BigInt(b);
  let out = "";
  for (let i = 0; i < 26; i++) {
    out = ULID_ALPHABET[Number(acc & 0x1fn)]! + out;
    acc >>= 5n;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Hash, AAD
// ---------------------------------------------------------------------------

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The content address: lower-case hex sha256 of the PLAINTEXT. */
export function blobSha256(plaintext: Uint8Array): string {
  return createHash("sha256").update(plaintext).digest("hex");
}

/** `<tenant_id>:<sha256>` — the additional authenticated data of every blob. */
export function blobAad(tenantId: string, sha256: string): Buffer {
  if (tenantId === "" || tenantId.includes(":")) {
    throw new BlobEnvelopeError("auth_failed", "tenant id must be non-empty and contain no ':'");
  }
  if (!SHA256_HEX.test(sha256)) {
    throw new BlobEnvelopeError("bad_sha256", "sha256 must be 64 lower-case hex characters");
  }
  return Buffer.from(`${tenantId}:${sha256}`, "utf8");
}

// ---------------------------------------------------------------------------
// Seal / parse / open
// ---------------------------------------------------------------------------

export interface BlobKey {
  /** The `tenant_key.dek_id` the 32 bytes belong to. */
  dekId: string;
  dek: Uint8Array;
}

export interface SealBlobInput {
  tenantId: string;
  /** `blobSha256(plaintext)`; passed in because the caller already has it (the object key). */
  sha256: string;
  key: BlobKey;
  /** Test seam only: a fixed nonce makes a seal reproducible. Production never passes one. */
  nonce?: Uint8Array;
}

function requireDek(dek: Uint8Array): Buffer {
  if (dek.byteLength !== BLOB_DEK_BYTES) {
    throw new BlobEnvelopeError("bad_dek", `dek must be ${BLOB_DEK_BYTES} bytes, got ${dek.byteLength}`);
  }
  return Buffer.isBuffer(dek) ? dek : Buffer.from(dek);
}

/**
 * Seal `plaintext` into a `DMB1` envelope. The sha256 is CHECKED against the
 * bytes, not trusted: a caller that mis-addresses a blob would otherwise seal
 * it under an AAD that no reader can ever present.
 */
export function sealBlob(plaintext: Uint8Array, input: SealBlobInput): Buffer {
  const actual = blobSha256(plaintext);
  if (actual !== input.sha256) {
    throw new BlobEnvelopeError("sha256_mismatch", "sha256 does not match the plaintext");
  }
  const aad = blobAad(input.tenantId, input.sha256);
  const dekId = ulidToBytes(input.key.dekId);
  const dek = requireDek(input.key.dek);
  const nonce = input.nonce !== undefined ? Buffer.from(input.nonce) : randomBytes(BLOB_NONCE_BYTES);
  if (nonce.length !== BLOB_NONCE_BYTES) {
    throw new BlobEnvelopeError("truncated", `nonce must be ${BLOB_NONCE_BYTES} bytes`);
  }
  const cipher = createCipheriv("aes-256-gcm", dek, nonce, { authTagLength: BLOB_TAG_BYTES });
  cipher.setAAD(aad, { plaintextLength: plaintext.byteLength });
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([BLOB_ENVELOPE_MAGIC, dekId, nonce, ciphertext, tag]);
}

export interface ParsedBlobEnvelope {
  /** The canonical ULID of the sealing DEK — look the key up by this, never by "active". */
  dekId: string;
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

/**
 * Split an envelope into its fields WITHOUT a key: the reader needs `dekId`
 * before it can decrypt. Refuses the wrong magic or a body too short to hold
 * nonce and tag; everything else is authenticated by `openBlob`.
 */
export function parseBlobEnvelope(envelope: Uint8Array): ParsedBlobEnvelope {
  const buf = Buffer.isBuffer(envelope) ? envelope : Buffer.from(envelope);
  if (buf.length < BLOB_ENVELOPE_OVERHEAD) {
    throw new BlobEnvelopeError("truncated", `envelope is ${buf.length} bytes, shorter than the ${BLOB_ENVELOPE_OVERHEAD}-byte minimum`);
  }
  if (!buf.subarray(0, BLOB_ENVELOPE_MAGIC.length).equals(BLOB_ENVELOPE_MAGIC)) {
    throw new BlobEnvelopeError("bad_magic", "not a DMB1 envelope");
  }
  let at = BLOB_ENVELOPE_MAGIC.length;
  const dekId = bytesToUlid(buf.subarray(at, at + BLOB_DEK_ID_BYTES));
  at += BLOB_DEK_ID_BYTES;
  const nonce = buf.subarray(at, at + BLOB_NONCE_BYTES);
  at += BLOB_NONCE_BYTES;
  const tag = buf.subarray(buf.length - BLOB_TAG_BYTES);
  const ciphertext = buf.subarray(at, buf.length - BLOB_TAG_BYTES);
  return { dekId, nonce, ciphertext, tag };
}

export interface OpenBlobInput {
  tenantId: string;
  /** The content address the reader asked for — the object key's last segment. */
  sha256: string;
  /** The key `parsed.dekId` names; the caller has already checked the ids agree. */
  key: BlobKey;
}

/**
 * Decrypt and authenticate. Fails closed on a wrong key, a wrong tenant, a
 * wrong hash, or any flipped bit (GCM), and THEN re-checks the plaintext's
 * sha256 against the address: the AAD already binds it, so this second check
 * costs one hash and turns a key/AAD bug into a loud `sha256_mismatch`
 * instead of a wrong document served under the right name.
 */
export function openBlob(parsed: ParsedBlobEnvelope, input: OpenBlobInput): Buffer {
  if (parsed.dekId !== input.key.dekId.toUpperCase()) {
    throw new BlobEnvelopeError("bad_dek_id", "the supplied key is not the one the envelope names");
  }
  const aad = blobAad(input.tenantId, input.sha256);
  const dek = requireDek(input.key.dek);
  const decipher = createDecipheriv("aes-256-gcm", dek, parsed.nonce, { authTagLength: BLOB_TAG_BYTES });
  decipher.setAAD(aad, { plaintextLength: parsed.ciphertext.length });
  decipher.setAuthTag(parsed.tag);
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
  } catch {
    throw new BlobEnvelopeError("auth_failed", "authentication failed (wrong key, tenant, hash, or a damaged object)");
  }
  if (blobSha256(plaintext) !== input.sha256) {
    throw new BlobEnvelopeError("sha256_mismatch", "decrypted bytes do not hash to the object's address");
  }
  return plaintext;
}
