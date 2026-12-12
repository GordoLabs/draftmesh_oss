import { describe, expect, it } from "vitest";
import {
  CAPABILITY_ORDER,
  capabilityAtLeast,
  tryParseCapability,
  type Capability,
} from "../src/capability.js";

describe("CAPABILITY_ORDER", () => {
  it("is the four capabilities ascending by privilege", () => {
    expect([...CAPABILITY_ORDER]).toEqual(["view", "comment", "suggest", "edit"]);
  });
});

describe("capabilityAtLeast", () => {
  it("is reflexive for every capability", () => {
    for (const cap of CAPABILITY_ORDER) {
      expect(capabilityAtLeast(cap, cap), `${cap} >= ${cap}`).toBe(true);
    }
  });

  it("agrees with the index order for every ordered pair", () => {
    for (const have of CAPABILITY_ORDER) {
      for (const need of CAPABILITY_ORDER) {
        const expected =
          CAPABILITY_ORDER.indexOf(have) >= CAPABILITY_ORDER.indexOf(need);
        expect(
          capabilityAtLeast(have, need),
          `capabilityAtLeast("${have}", "${need}") should be ${expected}`
        ).toBe(expected);
      }
    }
  });

  it("edit satisfies every requirement", () => {
    for (const need of CAPABILITY_ORDER) {
      expect(capabilityAtLeast("edit", need)).toBe(true);
    }
  });

  it("view satisfies only view", () => {
    expect(capabilityAtLeast("view", "view")).toBe(true);
    expect(capabilityAtLeast("view", "comment")).toBe(false);
    expect(capabilityAtLeast("view", "suggest")).toBe(false);
    expect(capabilityAtLeast("view", "edit")).toBe(false);
  });

  it("comment does not satisfy suggest or edit", () => {
    expect(capabilityAtLeast("comment", "view")).toBe(true);
    expect(capabilityAtLeast("comment", "comment")).toBe(true);
    expect(capabilityAtLeast("comment", "suggest")).toBe(false);
    expect(capabilityAtLeast("comment", "edit")).toBe(false);
  });

  it("suggest does not satisfy edit", () => {
    expect(capabilityAtLeast("suggest", "suggest")).toBe(true);
    expect(capabilityAtLeast("suggest", "edit")).toBe(false);
  });
});

describe("tryParseCapability", () => {
  it("accepts each of the four capabilities", () => {
    for (const cap of CAPABILITY_ORDER) {
      expect(tryParseCapability(cap)).toBe(cap);
    }
  });

  it("rejects unknown strings, casing variants, and non-strings", () => {
    const rejected: unknown[] = [
      "",
      "Edit",
      "VIEW",
      "write",
      "read",
      "admin",
      " view",
      null,
      undefined,
      0,
      1,
      true,
      {},
      [],
      ["view"],
      { kind: "view" },
    ];
    for (const value of rejected) {
      expect(
        tryParseCapability(value),
        `${JSON.stringify(value)} must not parse`
      ).toBeNull();
    }
  });
});
