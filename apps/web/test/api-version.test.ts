// Boundary pins: one in-range and one out-of-range value on both sides of the
// documented min-floor/ceiling policy.

import { describe, it, expect } from "vitest";
import {
  isCompatibleApiVersion,
  MIN_SUPPORTED_API_VERSION,
  MAX_SUPPORTED_API_VERSION,
} from "../src/connection/api-version";

describe("isCompatibleApiVersion", () => {
  it("pins the supported range the tests below assume", () => {
    expect(MIN_SUPPORTED_API_VERSION).toBe(1);
    expect(MAX_SUPPORTED_API_VERSION).toBe(1);
  });

  it("accepts an in-range version (the daemon's current apiVersion)", () => {
    expect(isCompatibleApiVersion("1")).toBe(true);
  });

  it("rejects a daemon older than the supported floor", () => {
    expect(isCompatibleApiVersion("0")).toBe(false);
  });

  it("rejects a daemon newer than the supported ceiling", () => {
    expect(isCompatibleApiVersion("99")).toBe(false);
  });

  it("rejects non-integer-string versions defensively", () => {
    expect(isCompatibleApiVersion("")).toBe(false);
    expect(isCompatibleApiVersion("one")).toBe(false);
    expect(isCompatibleApiVersion("1.0")).toBe(false);
    expect(isCompatibleApiVersion("-1")).toBe(false);
  });
});
