import { describe, expect, it } from "vitest";
import {
  checkPasswordStrength,
  dummyPasswordHash,
  hashPassword,
  verifyPassword,
} from "@draftmesh/server/auth/password";

const FORMAT = /^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/;

describe("hashPassword / verifyPassword", () => {
  it("round-trips, in the documented storage format", async () => {
    const stored = await hashPassword("correct horse battery");
    expect(stored).toMatch(FORMAT);
    expect(await verifyPassword("correct horse battery", stored)).toBe(true);
  });

  it("rejects a wrong password", async () => {
    const stored = await hashPassword("correct horse battery");
    expect(await verifyPassword("correct horse batterz", stored)).toBe(false);
    expect(await verifyPassword("", stored)).toBe(false);
  });

  it("salts: two hashes of one password differ and both verify", async () => {
    const a = await hashPassword("same password here");
    const b = await hashPassword("same password here");
    expect(a).not.toBe(b);
    expect(await verifyPassword("same password here", a)).toBe(true);
    expect(await verifyPassword("same password here", b)).toBe(true);
  });

  it("returns false (never throws) for tampered hashes, params, and garbage", async () => {
    const pw = "correct horse battery";
    const stored = await hashPassword(pw);
    const parts = stored.split("$");
    const swap = (i: number, v: string): string => parts.map((p, j) => (j === i ? v : p)).join("$");
    // Change the FIRST hash character: the last base64url char of a 32-byte value carries padding
    // bits that decode identically, so flipping it may not change the bytes at all.
    const hashPart = parts[5] ?? "";
    const flipped = swap(5, (hashPart[0] === "A" ? "B" : "A") + hashPart.slice(1));

    const bad: unknown[] = [
      flipped,                                 // hash bit flipped
      swap(0, "bcrypt"),                       // unknown scheme
      swap(1, "16384"),                        // different N → different key
      swap(1, "30000"),                        // N not a power of two
      swap(1, "0"), swap(1, "1"), swap(1, "-2"), swap(1, "abc"), swap(1, ""),
      swap(2, "0"), swap(2, "17"), swap(2, "8.5"),
      swap(3, "0"), swap(3, "5"),
      swap(4, "c2FsdA"),                       // salt too short
      swap(4, "!!!!!!!!!!!!!!!!!!!!!!"),       // salt not base64url
      swap(5, "AAAA"),                         // hash too short
      swap(5, "A".repeat(200)),                // hash too long
      parts.slice(0, 5).join("$"),             // missing a field
      `${stored}$extra`,                       // extra field
      "", "scrypt", "$$$$$", "not a hash at all", "x".repeat(10_000),
      undefined, null, 42, {},
    ];
    for (const s of bad) {
      await expect(verifyPassword(pw, s as string)).resolves.toBe(false);
    }
  });

  it("refuses N=2^21 in a stored string (bounded before any scrypt work)", async () => {
    const stored = await hashPassword("correct horse battery");
    const big = stored.replace(/^scrypt\$32768\$/, `scrypt$${2 ** 21}$`);
    expect(big).toContain(`$${2 ** 21}$`);
    await expect(verifyPassword("correct horse battery", big)).resolves.toBe(false);
  });

  it("returns false when in-bounds params exceed the fixed memory ceiling", async () => {
    const stored = await hashPassword("correct horse battery");
    const heavy = stored.replace(/^scrypt\$32768\$8\$/, `scrypt$${2 ** 20}$16$`);
    await expect(verifyPassword("correct horse battery", heavy)).resolves.toBe(false);
  });
});

describe("checkPasswordStrength", () => {
  it("enforces 10..256 characters at the boundaries", () => {
    expect(checkPasswordStrength("a".repeat(9))).toBe("weak_password");
    expect(checkPasswordStrength("a".repeat(10))).toBe("ok");
    expect(checkPasswordStrength("a".repeat(256))).toBe("ok");
    expect(checkPasswordStrength("a".repeat(257))).toBe("weak_password");
    expect(checkPasswordStrength("")).toBe("weak_password");
  });

  it("counts a multi-byte / astral character as one", () => {
    // "😀" is 2 UTF-16 units and 4 UTF-8 bytes; nine of them is 9 characters → weak.
    expect(checkPasswordStrength("😀".repeat(9))).toBe("weak_password");
    expect(checkPasswordStrength("😀".repeat(10))).toBe("ok");
    expect(checkPasswordStrength("é".repeat(256))).toBe("ok");
    expect(checkPasswordStrength("😀".repeat(256))).toBe("ok");
    expect(checkPasswordStrength("😀".repeat(257))).toBe("weak_password");
  });
});

describe("dummyPasswordHash", () => {
  it("is a valid stored hash, computed once", async () => {
    const a = await dummyPasswordHash();
    const b = await dummyPasswordHash();
    expect(a).toBe(b);
    expect(a).toMatch(FORMAT);
    expect(await verifyPassword("anything at all", a)).toBe(false);
  });
});
