// Phase 6 shared contract: PKCE (RFC 7636 S256), state/nonce generation and constant-time
// equality (p6-interfaces §3). Pure: no imports beyond node:crypto.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const CODE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

function random32(): string {
  return randomBytes(32).toString("base64url");
}

/** 32 random bytes, base64url (43 chars). */
export function generateState(): string {
  return random32();
}

export function generateNonce(): string {
  return random32();
}

export function generateCodeVerifier(): string {
  return random32();
}

/** base64url(sha256(ascii(verifier))) — RFC 7636 S256. */
export function codeChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** RFC 7636 verifier grammar: 43..128 chars of [A-Za-z0-9-._~]. */
export function isValidCodeVerifier(value: unknown): value is string {
  return typeof value === "string" && CODE_VERIFIER_RE.test(value);
}

/** 43 chars of base64url (an S256 challenge). */
export function isValidCodeChallenge(value: unknown): value is string {
  return typeof value === "string" && CODE_CHALLENGE_RE.test(value);
}

/** Constant-time: codeChallengeS256(verifier) === challenge. False for any malformed input. */
export function verifyCodeChallenge(verifier: unknown, challenge: string): boolean {
  try {
    if (!isValidCodeVerifier(verifier) || !isValidCodeChallenge(challenge)) return false;
    return constantTimeEqual(codeChallengeS256(verifier), challenge);
  } catch {
    return false;
  }
}

/** Constant-time string equality; false when either side is missing/empty or lengths differ. */
export function constantTimeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a === "" || b === "") return false;
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
