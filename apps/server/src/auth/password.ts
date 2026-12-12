/**
 * Password storage for the OSS `builtin` auth provider (Phase 2, auth-core).
 *
 * scrypt (node:crypto), N=32768, r=8, p=1, 32-byte key, 16-byte random salt. Stored format:
 *
 *   scrypt$<N>$<r>$<p>$<salt base64url>$<hash base64url>
 *
 * `verifyPassword` parses the parameters back out of the stored string with hard bounds, so a
 * tampered or hostile row can neither throw nor make the server allocate unbounded memory: the
 * `maxmem` ceiling is fixed here and NEVER derived from the stored parameters. Anything malformed,
 * out of bounds, or rejected by scrypt itself verifies as `false`.
 *
 * Never log a password or a hash.
 */

import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;
const SALT_LEN = 16;
/** The default scrypt maxmem (32 MiB) throws at N=2^15, r=8 (128 * N * r = 32 MiB plus overhead). */
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/** Upper bounds accepted when parsing a stored hash. */
const MAX_N = 2 ** 20;
const MAX_R = 16;
const MAX_P = 4;
const MIN_SALT_BYTES = 8;
const MAX_SALT_BYTES = 64;
const MIN_HASH_BYTES = 16;
const MAX_HASH_BYTES = 64;

const MIN_PASSWORD_CHARS = 10;
const MAX_PASSWORD_CHARS = 256;

function scrypt(password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, opts, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/** Hash a password for storage. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LEN);
  const key = await scrypt(password, salt, KEY_LEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

const DECIMAL = /^[1-9][0-9]{0,7}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;

interface ParsedHash { N: number; r: number; p: number; salt: Buffer; hash: Buffer }

function parseStored(stored: unknown): ParsedHash | null {
  if (typeof stored !== "string" || stored.length > 512) return null;
  const parts = stored.split("$");
  if (parts.length !== 6) return null;
  const [scheme, nStr, rStr, pStr, saltStr, hashStr] = parts as [string, string, string, string, string, string];
  if (scheme !== "scrypt") return null;
  if (!DECIMAL.test(nStr) || !DECIMAL.test(rStr) || !DECIMAL.test(pStr)) return null;
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  // N must be a power of two > 1.
  if (N < 2 || N > MAX_N || (N & (N - 1)) !== 0) return null;
  if (r < 1 || r > MAX_R) return null;
  if (p < 1 || p > MAX_P) return null;
  if (!B64URL.test(saltStr) || !B64URL.test(hashStr)) return null;
  const salt = Buffer.from(saltStr, "base64url");
  const hash = Buffer.from(hashStr, "base64url");
  if (salt.length < MIN_SALT_BYTES || salt.length > MAX_SALT_BYTES) return null;
  if (hash.length < MIN_HASH_BYTES || hash.length > MAX_HASH_BYTES) return null;
  return { N, r, p, salt, hash };
}

/** Constant-time verification against a stored hash. Never throws; malformed input → false. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    if (typeof password !== "string") return false;
    const parsed = parseStored(stored);
    if (parsed === null) return false;
    const key = await scrypt(password, parsed.salt, parsed.hash.length, {
      N: parsed.N, r: parsed.r, p: parsed.p, maxmem: SCRYPT_MAXMEM,
    });
    if (key.length !== parsed.hash.length) return false;
    return timingSafeEqual(key, parsed.hash);
  } catch {
    // scrypt rejects parameter combinations whose memory exceeds maxmem: treat as a mismatch.
    return false;
  }
}

/** 10..256 characters, counted as Unicode code points. */
export function checkPasswordStrength(password: string): "ok" | "weak_password" {
  if (typeof password !== "string") return "weak_password";
  const chars = [...password].length;
  return chars >= MIN_PASSWORD_CHARS && chars <= MAX_PASSWORD_CHARS ? "ok" : "weak_password";
}

let dummyHash: Promise<string> | null = null;

/**
 * The DUMMY password hash: a valid stored hash of a random string, computed once, lazily (an
 * async scrypt cannot back a plain `const` without blocking module load). Verifying against it
 * costs the same as a real verification, which equalises timing for unknown emails. Resolves to
 * the same string for the life of the process.
 */
export function dummyPasswordHash(): Promise<string> {
  if (dummyHash === null) {
    const pending = hashPassword(randomBytes(24).toString("base64url"));
    dummyHash = pending;
    // If hashing ever failed, allow a later retry rather than caching the rejection.
    pending.catch(() => { if (dummyHash === pending) dummyHash = null; });
  }
  return dummyHash;
}
