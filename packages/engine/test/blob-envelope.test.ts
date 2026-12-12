/**
 * The DMB1 blob envelope (hosted-only Phase 2 wave C unit 2; #1407): ULID
 * packing, seal/open round trips across sizes, the fixed-nonce determinism
 * seam, every-byte tamper evidence, AAD binding (tenant, hash, key) and the
 * input refusals. Pure functions, no Docker.
 *
 * Randomness is a seeded xorshift32 so any failure is reproducible: the seed
 * is printed in each randomized case's name. Override with BLOB_FUZZ_SEED.
 */
import { describe, it, expect } from "vitest";
import { ulid } from "ulid";
import {
  BLOB_DEK_BYTES,
  BLOB_DEK_ID_BYTES,
  BLOB_ENVELOPE_MAGIC,
  BLOB_ENVELOPE_OVERHEAD,
  BLOB_NONCE_BYTES,
  BLOB_TAG_BYTES,
  BlobEnvelopeError,
  blobAad,
  blobSha256,
  bytesToUlid,
  openBlob,
  parseBlobEnvelope,
  sealBlob,
  ulidToBytes,
  type BlobEnvelopeErrorCode,
  type BlobKey,
} from "../src/store/envelope.js";

const SEED = Number(process.env["BLOB_FUZZ_SEED"] ?? 0x5eed1407) >>> 0 || 1;

/** xorshift32: tiny, seeded, good enough to pick sizes and fill buffers. */
function makeRng(seed: number): { u32: () => number; float: () => number; int: (n: number) => number; bytes: (n: number) => Buffer } {
  let s = seed >>> 0 || 1;
  const u32 = (): number => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
  const float = (): number => u32() / 0x1_0000_0000;
  const int = (n: number): number => Math.floor(float() * n);
  const bytes = (n: number): Buffer => {
    const out = Buffer.alloc(n);
    for (let i = 0; i < n; i += 4) {
      const v = u32();
      out[i] = v & 0xff;
      if (i + 1 < n) out[i + 1] = (v >>> 8) & 0xff;
      if (i + 2 < n) out[i + 2] = (v >>> 16) & 0xff;
      if (i + 3 < n) out[i + 3] = (v >>> 24) & 0xff;
    }
    return out;
  };
  return { u32, float, int, bytes };
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function randomUlid(rng: ReturnType<typeof makeRng>): string {
  // The ulid package with a seeded time and PRNG (times stay below 2^48).
  return ulid(rng.int(2 ** 47), rng.float).toUpperCase();
}

/** A ULID over the full 128-bit space (first char 0..7), not just plausible times. */
function randomFullRangeUlid(rng: ReturnType<typeof makeRng>): string {
  let s = CROCKFORD[rng.int(8)]!;
  for (let i = 0; i < 25; i++) s += CROCKFORD[rng.int(32)]!;
  return s;
}

function codeOf(fn: () => unknown): BlobEnvelopeErrorCode {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(BlobEnvelopeError);
    return (err as BlobEnvelopeError).code;
  }
  throw new Error("expected a BlobEnvelopeError, nothing was thrown");
}

function makeKey(rng: ReturnType<typeof makeRng>, dekId?: string): BlobKey {
  return { dekId: dekId ?? randomUlid(rng), dek: rng.bytes(BLOB_DEK_BYTES) };
}

const TENANT = "01JTENANT0000000000000000A";
const OTHER_TENANT = "01JTENANT0000000000000000B";

function seal(plaintext: Buffer, key: BlobKey, tenantId = TENANT, nonce?: Uint8Array): { envelope: Buffer; sha256: string } {
  const sha256 = blobSha256(plaintext);
  const envelope = sealBlob(plaintext, { tenantId, sha256, key, ...(nonce !== undefined ? { nonce } : {}) });
  return { envelope, sha256 };
}

function open(envelope: Uint8Array, key: BlobKey, sha256: string, tenantId = TENANT): Buffer {
  return openBlob(parseBlobEnvelope(envelope), { tenantId, sha256, key });
}

describe("ULID <-> 16 bytes", () => {
  it(`round-trips 500 random ULIDs from the ulid package plus 500 full-range ones (seed ${SEED})`, () => {
    const rng = makeRng(SEED);
    for (let i = 0; i < 500; i++) {
      const u = randomUlid(rng);
      const b = ulidToBytes(u);
      expect(b.length).toBe(BLOB_DEK_ID_BYTES);
      expect(bytesToUlid(b), `ulid ${u}`).toBe(u);
    }
    for (let i = 0; i < 500; i++) {
      const u = randomFullRangeUlid(rng);
      expect(bytesToUlid(ulidToBytes(u)), `ulid ${u}`).toBe(u);
    }
  });

  it("maps the extremes and a known vector exactly", () => {
    expect(ulidToBytes("00000000000000000000000000").equals(Buffer.alloc(16))).toBe(true);
    expect(bytesToUlid(Buffer.alloc(16))).toBe("00000000000000000000000000");
    expect(ulidToBytes("7ZZZZZZZZZZZZZZZZZZZZZZZZZ").equals(Buffer.alloc(16, 0xff))).toBe(true);
    expect(bytesToUlid(Buffer.alloc(16, 0xff))).toBe("7ZZZZZZZZZZZZZZZZZZZZZZZZZ");
    const one = Buffer.alloc(16);
    one[15] = 1;
    expect(ulidToBytes("00000000000000000000000001").equals(one)).toBe(true);
    const top = Buffer.alloc(16);
    top[0] = 0x80; // the highest bit is the low bit of the first character's 3
    expect(ulidToBytes("40000000000000000000000000").equals(top)).toBe(true);
  });

  it("accepts lower-case input and returns the canonical upper-case form", () => {
    const rng = makeRng(SEED ^ 0x1111);
    for (let i = 0; i < 50; i++) {
      const u = randomFullRangeUlid(rng);
      expect(ulidToBytes(u.toLowerCase()).equals(ulidToBytes(u))).toBe(true);
      expect(bytesToUlid(ulidToBytes(u.toLowerCase()))).toBe(u);
    }
  });

  it("refuses a first character above 7, the wrong length, and the excluded letters", () => {
    for (const first of ["8", "9", "A", "Z"]) {
      expect(codeOf(() => ulidToBytes(first + "0".repeat(25)))).toBe("bad_dek_id");
    }
    expect(codeOf(() => ulidToBytes("0".repeat(25)))).toBe("bad_dek_id");
    expect(codeOf(() => ulidToBytes("0".repeat(27)))).toBe("bad_dek_id");
    expect(codeOf(() => ulidToBytes(""))).toBe("bad_dek_id");
    for (const bad of ["I", "L", "O", "U", "i", "l", "o", "u", "-", " "]) {
      expect(codeOf(() => ulidToBytes("0".repeat(13) + bad + "0".repeat(12))), `char ${JSON.stringify(bad)}`).toBe("bad_dek_id");
    }
  });

  it("refuses 15 or 17 bytes", () => {
    expect(codeOf(() => bytesToUlid(Buffer.alloc(15)))).toBe("bad_dek_id");
    expect(codeOf(() => bytesToUlid(Buffer.alloc(17)))).toBe("bad_dek_id");
    expect(codeOf(() => bytesToUlid(new Uint8Array(0)))).toBe("bad_dek_id");
  });
});

describe("seal / open round trip", () => {
  it(`round-trips fixed and 200 random sizes byte-identically (seed ${SEED})`, () => {
    const rng = makeRng(SEED ^ 0x2222);
    const sizes = [0, 1, 15, 16, 17, 1023, 1024 * 1024];
    for (let i = 0; i < 200; i++) sizes.push(rng.int(64 * 1024));
    for (const size of sizes) {
      const key = makeKey(rng);
      const plaintext = rng.bytes(size);
      const { envelope, sha256 } = seal(plaintext, key);
      expect(envelope.length, `size ${size}`).toBe(plaintext.length + BLOB_ENVELOPE_OVERHEAD);
      expect(envelope.subarray(0, 4).toString("ascii")).toBe("DMB1");
      expect(envelope.subarray(0, 4).equals(BLOB_ENVELOPE_MAGIC)).toBe(true);
      const parsed = parseBlobEnvelope(envelope);
      expect(parsed.dekId).toBe(key.dekId);
      expect(parsed.nonce.length).toBe(BLOB_NONCE_BYTES);
      expect(parsed.tag.length).toBe(BLOB_TAG_BYTES);
      expect(parsed.ciphertext.length).toBe(size);
      const out = openBlob(parsed, { tenantId: TENANT, sha256, key });
      expect(out.equals(plaintext), `size ${size}`).toBe(true);
    }
  });

  it("opens with a lower-case dekId on the key (the envelope stores the canonical form)", () => {
    const rng = makeRng(SEED ^ 0x2323);
    const key = makeKey(rng);
    const plaintext = rng.bytes(64);
    const { envelope, sha256 } = seal(plaintext, { dekId: key.dekId.toLowerCase(), dek: key.dek });
    expect(parseBlobEnvelope(envelope).dekId).toBe(key.dekId);
    expect(open(envelope, { dekId: key.dekId.toLowerCase(), dek: key.dek }, sha256).equals(plaintext)).toBe(true);
  });
});

describe("the fixed-nonce determinism seam", () => {
  it("seals identical bytes for the same plaintext, key and nonce", () => {
    const rng = makeRng(SEED ^ 0x3333);
    const key = makeKey(rng);
    const plaintext = rng.bytes(777);
    const nonce = rng.bytes(BLOB_NONCE_BYTES);
    const a = seal(plaintext, key, TENANT, nonce).envelope;
    const b = seal(plaintext, key, TENANT, nonce).envelope;
    expect(a.equals(b)).toBe(true);
    expect(parseBlobEnvelope(a).nonce.equals(nonce)).toBe(true);
  });

  it("uses a fresh random nonce when none is given, and both seals open", () => {
    const rng = makeRng(SEED ^ 0x3434);
    const key = makeKey(rng);
    const plaintext = rng.bytes(777);
    const a = seal(plaintext, key);
    const b = seal(plaintext, key);
    expect(a.envelope.equals(b.envelope)).toBe(false);
    expect(parseBlobEnvelope(a.envelope).nonce.equals(parseBlobEnvelope(b.envelope).nonce)).toBe(false);
    expect(open(a.envelope, key, a.sha256).equals(plaintext)).toBe(true);
    expect(open(b.envelope, key, b.sha256).equals(plaintext)).toBe(true);
  });

  it("refuses a nonce of the wrong length", () => {
    const rng = makeRng(SEED ^ 0x3535);
    const key = makeKey(rng);
    const plaintext = rng.bytes(8);
    expect(codeOf(() => seal(plaintext, key, TENANT, rng.bytes(11)))).toBe("truncated");
    expect(codeOf(() => seal(plaintext, key, TENANT, rng.bytes(13)))).toBe("truncated");
  });
});

describe("tamper evidence", () => {
  it(`every single-bit flip at every byte position fails closed (seed ${SEED})`, () => {
    const rng = makeRng(SEED ^ 0x4444);
    const key = makeKey(rng);
    const plaintext = rng.bytes(300);
    const { envelope, sha256 } = seal(plaintext, key);
    const magicEnd = BLOB_ENVELOPE_MAGIC.length;
    const dekIdEnd = magicEnd + BLOB_DEK_ID_BYTES;
    const seen = new Map<BlobEnvelopeErrorCode, number>();
    for (let pos = 0; pos < envelope.length; pos++) {
      const tampered = Buffer.from(envelope);
      const bit = 1 << rng.int(8);
      tampered[pos] = tampered[pos]! ^ bit;
      const code = codeOf(() => open(tampered, key, sha256));
      seen.set(code, (seen.get(code) ?? 0) + 1);
      const where = `pos ${pos} bit 0x${bit.toString(16)}`;
      if (pos < magicEnd) {
        expect(code, where).toBe("bad_magic");
        // The magic is refused before any key is consulted.
        expect(codeOf(() => parseBlobEnvelope(tampered)), where).toBe("bad_magic");
      } else if (pos < dekIdEnd) {
        expect(["bad_dek_id", "auth_failed"], where).toContain(code);
      } else {
        expect(code, where).toBe("auth_failed");
      }
    }
    expect(seen.get("bad_magic")).toBe(BLOB_ENVELOPE_MAGIC.length);
    expect((seen.get("bad_dek_id") ?? 0) + (seen.get("auth_failed") ?? 0)).toBe(envelope.length - BLOB_ENVELOPE_MAGIC.length);
    expect(seen.get("sha256_mismatch")).toBeUndefined();
  });

  it("also fails closed for every one of the 8 bits at a sample of positions", () => {
    const rng = makeRng(SEED ^ 0x4545);
    const key = makeKey(rng);
    const plaintext = rng.bytes(300);
    const { envelope, sha256 } = seal(plaintext, key);
    for (const pos of [4, 19, 20, 31, 32, 100, envelope.length - 17, envelope.length - 16, envelope.length - 1]) {
      for (let b = 0; b < 8; b++) {
        const tampered = Buffer.from(envelope);
        tampered[pos] = tampered[pos]! ^ (1 << b);
        const code = codeOf(() => open(tampered, key, sha256));
        expect(["bad_dek_id", "auth_failed"], `pos ${pos} bit ${b}`).toContain(code);
      }
    }
  });

  it("truncating by 1..OVERHEAD bytes fails (truncated or auth_failed), from either end", () => {
    const rng = makeRng(SEED ^ 0x4646);
    const key = makeKey(rng);
    for (const size of [0, 300]) {
      const plaintext = rng.bytes(size);
      const { envelope, sha256 } = seal(plaintext, key);
      for (let cut = 1; cut <= BLOB_ENVELOPE_OVERHEAD; cut++) {
        const tail = codeOf(() => open(envelope.subarray(0, envelope.length - cut), key, sha256));
        expect(["truncated", "auth_failed"], `size ${size} cut tail ${cut}`).toContain(tail);
      }
      // An empty-plaintext envelope is exactly OVERHEAD long: any cut is under the minimum.
      if (size === 0) {
        expect(codeOf(() => parseBlobEnvelope(envelope.subarray(0, envelope.length - 1)))).toBe("truncated");
      }
    }
    expect(codeOf(() => parseBlobEnvelope(Buffer.alloc(0)))).toBe("truncated");
  });

  it("appending bytes fails authentication", () => {
    const rng = makeRng(SEED ^ 0x4747);
    const key = makeKey(rng);
    const plaintext = rng.bytes(300);
    const { envelope, sha256 } = seal(plaintext, key);
    for (const extra of [1, 16, 100]) {
      const longer = Buffer.concat([envelope, rng.bytes(extra)]);
      expect(codeOf(() => open(longer, key, sha256))).toBe("auth_failed");
    }
  });
});

describe("AAD and key binding", () => {
  const rng = makeRng(SEED ^ 0x5555);
  const key = makeKey(rng);
  const plaintext = rng.bytes(500);
  const { envelope, sha256 } = seal(plaintext, key);

  it("baseline: the right tenant, hash and key open it", () => {
    expect(open(envelope, key, sha256).equals(plaintext)).toBe(true);
  });

  it("another tenant id fails authentication", () => {
    expect(codeOf(() => open(envelope, key, sha256, OTHER_TENANT))).toBe("auth_failed");
    expect(codeOf(() => open(envelope, key, sha256, TENANT + "x"))).toBe("auth_failed");
  });

  it("a different valid sha256 fails authentication", () => {
    const other = blobSha256(Buffer.concat([plaintext, Buffer.from([0])]));
    expect(other).not.toBe(sha256);
    expect(codeOf(() => open(envelope, key, other))).toBe("auth_failed");
  });

  it("a different 32-byte key under the same dekId fails authentication", () => {
    const wrong: BlobKey = { dekId: key.dekId, dek: rng.bytes(BLOB_DEK_BYTES) };
    expect(codeOf(() => open(envelope, wrong, sha256))).toBe("auth_failed");
  });

  it("a key whose dekId differs is refused before decrypting", () => {
    const otherId: BlobKey = { dekId: randomUlid(rng), dek: key.dek };
    expect(otherId.dekId).not.toBe(key.dekId);
    expect(codeOf(() => open(envelope, otherId, sha256))).toBe("bad_dek_id");
  });

  it("the tenant boundary holds for a blob sealed by the other tenant with the same key and nonce", () => {
    const nonce = rng.bytes(BLOB_NONCE_BYTES);
    const a = seal(plaintext, key, TENANT, nonce).envelope;
    const b = seal(plaintext, key, OTHER_TENANT, nonce).envelope;
    // Same key, nonce and plaintext: only the tag (the AAD's contribution) differs.
    expect(a.subarray(0, a.length - BLOB_TAG_BYTES).equals(b.subarray(0, b.length - BLOB_TAG_BYTES))).toBe(true);
    expect(a.subarray(a.length - BLOB_TAG_BYTES).equals(b.subarray(b.length - BLOB_TAG_BYTES))).toBe(false);
    expect(codeOf(() => open(b, key, sha256, TENANT))).toBe("auth_failed");
    expect(open(b, key, sha256, OTHER_TENANT).equals(plaintext)).toBe(true);
  });
});

describe("input refusals", () => {
  const rng = makeRng(SEED ^ 0x6666);
  const key = makeKey(rng);
  const plaintext = rng.bytes(64);

  it("sealBlob refuses a sha256 that is not the plaintext's", () => {
    const wrongSha = blobSha256(Buffer.from("something else"));
    expect(codeOf(() => sealBlob(plaintext, { tenantId: TENANT, sha256: wrongSha, key }))).toBe("sha256_mismatch");
    // The upper-case spelling of the right hash is not the address either.
    expect(codeOf(() => sealBlob(plaintext, { tenantId: TENANT, sha256: blobSha256(plaintext).toUpperCase(), key }))).toBe(
      "sha256_mismatch",
    );
  });

  it("sealBlob and openBlob refuse a DEK that is not 32 bytes", () => {
    const sha256 = blobSha256(plaintext);
    for (const n of [0, 16, 31, 33]) {
      expect(codeOf(() => sealBlob(plaintext, { tenantId: TENANT, sha256, key: { dekId: key.dekId, dek: rng.bytes(n) } })), `${n} bytes`).toBe(
        "bad_dek",
      );
    }
    const { envelope } = seal(plaintext, key);
    expect(codeOf(() => open(envelope, { dekId: key.dekId, dek: rng.bytes(31) }, sha256))).toBe("bad_dek");
  });

  it("sealBlob refuses a dekId that is not a ULID", () => {
    const sha256 = blobSha256(plaintext);
    expect(codeOf(() => sealBlob(plaintext, { tenantId: TENANT, sha256, key: { dekId: "not-a-ulid", dek: key.dek } }))).toBe("bad_dek_id");
  });

  it("blobAad refuses an upper-case or malformed sha256 and a tenant with ':' or empty", () => {
    const sha256 = blobSha256(plaintext);
    expect(blobAad(TENANT, sha256).toString("utf8")).toBe(`${TENANT}:${sha256}`);
    expect(() => blobAad(TENANT, sha256.toUpperCase())).toThrow(BlobEnvelopeError);
    expect(codeOf(() => blobAad(TENANT, sha256.toUpperCase()))).toBe("bad_sha256");
    expect(codeOf(() => blobAad(TENANT, sha256.slice(1)))).toBe("bad_sha256");
    expect(codeOf(() => blobAad(TENANT, sha256 + "0"))).toBe("bad_sha256");
    expect(() => blobAad("ten:ant", sha256)).toThrow(BlobEnvelopeError);
    expect(() => blobAad("", sha256)).toThrow(BlobEnvelopeError);
    // openBlob runs the same refusal rather than authenticating a malformed address.
    const { envelope } = seal(plaintext, key);
    expect(codeOf(() => open(envelope, key, sha256.toUpperCase()))).toBe("bad_sha256");
    expect(() => open(envelope, key, sha256, "ten:ant")).toThrow(BlobEnvelopeError);
  });

  it("no error message carries plaintext or key bytes", () => {
    const sha256 = blobSha256(plaintext);
    const { envelope } = seal(plaintext, key);
    const tampered = Buffer.from(envelope);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
    const errs: unknown[] = [];
    for (const fn of [
      () => open(tampered, key, sha256),
      () => open(envelope, { dekId: key.dekId, dek: rng.bytes(32) }, sha256),
      () => sealBlob(plaintext, { tenantId: TENANT, sha256: "0".repeat(64), key }),
    ]) {
      try {
        fn();
      } catch (err) {
        errs.push(err);
      }
    }
    expect(errs).toHaveLength(3);
    const hexKey = Buffer.from(key.dek).toString("hex");
    const hexPlain = plaintext.toString("hex");
    for (const err of errs) {
      const msg = (err as Error).message;
      expect(msg).not.toContain(hexKey);
      expect(msg).not.toContain(hexPlain.slice(0, 16));
      expect(msg).not.toContain(Buffer.from(key.dek).toString("base64"));
    }
  });
});

describe("the post-decrypt sha256 check (structural)", () => {
  it("is the baseline for the AAD cases: ciphertext sealed under S1, presented with S1 and the right key, opens", () => {
    // GCM makes an envelope that authenticates yet decrypts to other bytes
    // infeasible to construct, so the second check (decrypted bytes must hash
    // to the address) cannot be reached by forging. This documents the intent:
    // the only way past authentication is the correct (tenant, S1, key), and
    // the bytes that come out then do hash to S1.
    const rng = makeRng(SEED ^ 0x7777);
    const key = makeKey(rng);
    const plaintext = rng.bytes(300);
    const s1 = blobSha256(plaintext);
    const envelope = sealBlob(plaintext, { tenantId: TENANT, sha256: s1, key });
    const parsed = parseBlobEnvelope(envelope);
    const out = openBlob(parsed, { tenantId: TENANT, sha256: s1, key });
    expect(out.equals(plaintext)).toBe(true);
    expect(blobSha256(out)).toBe(s1);
  });
});
