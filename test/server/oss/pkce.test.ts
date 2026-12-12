// Phase 6 contracts: PKCE helpers (RFC 7636 S256) and constant-time equality.
import { describe, expect, it } from "vitest";
import {
  codeChallengeS256,
  constantTimeEqual,
  generateCodeVerifier,
  generateNonce,
  generateState,
  isValidCodeChallenge,
  isValidCodeVerifier,
  verifyCodeChallenge,
} from "@draftmesh/server/auth/pkce";

const RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

describe("pkce", () => {
  it("matches the RFC 7636 Appendix B vector", () => {
    expect(codeChallengeS256(RFC_VERIFIER)).toBe(RFC_CHALLENGE);
    expect(verifyCodeChallenge(RFC_VERIFIER, RFC_CHALLENGE)).toBe(true);
  });

  it.each([
    ["generateState", generateState],
    ["generateNonce", generateNonce],
    ["generateCodeVerifier", generateCodeVerifier],
  ])("%s yields distinct 43-char base64url values", (_name, gen) => {
    const values = new Set(Array.from({ length: 50 }, () => gen()));
    expect(values.size).toBe(50);
    for (const v of values) {
      expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(isValidCodeVerifier(v)).toBe(true);
    }
  });

  it("a generated verifier round-trips through its challenge", () => {
    const v = generateCodeVerifier();
    const c = codeChallengeS256(v);
    expect(isValidCodeChallenge(c)).toBe(true);
    expect(verifyCodeChallenge(v, c)).toBe(true);
  });

  it("enforces the verifier grammar bounds and alphabet", () => {
    expect(isValidCodeVerifier("a".repeat(42))).toBe(false);
    expect(isValidCodeVerifier("a".repeat(43))).toBe(true);
    expect(isValidCodeVerifier("a".repeat(128))).toBe(true);
    expect(isValidCodeVerifier("a".repeat(129))).toBe(false);
    expect(isValidCodeVerifier("a".repeat(42) + "+")).toBe(false);
    expect(isValidCodeVerifier("-._~" + "A0z".repeat(13))).toBe(true);
    expect(isValidCodeVerifier(undefined)).toBe(false);
    expect(isValidCodeVerifier(123)).toBe(false);
  });

  it("enforces the challenge grammar", () => {
    expect(isValidCodeChallenge(RFC_CHALLENGE)).toBe(true);
    expect(isValidCodeChallenge(RFC_CHALLENGE.slice(1))).toBe(false);
    expect(isValidCodeChallenge(RFC_CHALLENGE + "A")).toBe(false);
    expect(isValidCodeChallenge(RFC_CHALLENGE.slice(1) + "+")).toBe(false);
    expect(isValidCodeChallenge(RFC_CHALLENGE.slice(1) + "=")).toBe(false);
    expect(isValidCodeChallenge(null)).toBe(false);
  });

  it("verifyCodeChallenge is false (never throws) for malformed or wrong input", () => {
    expect(verifyCodeChallenge(undefined, RFC_CHALLENGE)).toBe(false);
    expect(verifyCodeChallenge(null, RFC_CHALLENGE)).toBe(false);
    expect(verifyCodeChallenge(42, RFC_CHALLENGE)).toBe(false);
    expect(verifyCodeChallenge({}, RFC_CHALLENGE)).toBe(false);
    expect(verifyCodeChallenge(RFC_VERIFIER, 7 as unknown as string)).toBe(false);
    expect(verifyCodeChallenge(RFC_VERIFIER, "")).toBe(false);
    expect(verifyCodeChallenge(RFC_VERIFIER, codeChallengeS256(generateCodeVerifier()))).toBe(false);
    expect(verifyCodeChallenge(RFC_VERIFIER + "x", RFC_CHALLENGE)).toBe(false);
    // A too-short verifier whose S256 would otherwise be checked is refused by grammar first.
    const short = "a".repeat(42);
    expect(verifyCodeChallenge(short, codeChallengeS256(short))).toBe(false);
  });

  it("constantTimeEqual compares exactly and refuses missing, empty and mismatched lengths", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(false);
    expect(constantTimeEqual("abc", "")).toBe(false);
    expect(constantTimeEqual(null, "abc")).toBe(false);
    expect(constantTimeEqual("abc", undefined)).toBe(false);
    expect(constantTimeEqual(null, null)).toBe(false);
    expect(constantTimeEqual(1 as unknown as string, 1 as unknown as string)).toBe(false);
    // Same UTF-16 length, different UTF-8 byte length: false, never a throw.
    expect(constantTimeEqual("é", "e")).toBe(false);
  });
});
