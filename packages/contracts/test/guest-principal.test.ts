// Guest author stamps (`gl_<id>_<nonce>`): the offline "guest · unverified"
// signal. A false positive would brand a teammate's comment as a stranger's.

import { describe, expect, it } from "vitest";
import { GUEST_PRINCIPAL_PREFIX, isGuestPrincipalId } from "../src/guest-principal.js";

describe("isGuestPrincipalId", () => {
  it("recognizes a gl_ session stamp", () => {
    expect(isGuestPrincipalId(`${GUEST_PRINCIPAL_PREFIX}01HQGUEST00000000000000000_a1b2c3`)).toBe(true);
    expect(GUEST_PRINCIPAL_PREFIX).toBe("gl_");
  });

  it("does not claim an ordinary principal id", () => {
    expect(isGuestPrincipalId("01HQPRINCIPAL00000000000000")).toBe(false);
    expect(isGuestPrincipalId("user_abc")).toBe(false);
    expect(isGuestPrincipalId("")).toBe(false);
  });

  it("is total over absent input rather than throwing", () => {
    expect(isGuestPrincipalId(null)).toBe(false);
    expect(isGuestPrincipalId(undefined)).toBe(false);
  });
});
