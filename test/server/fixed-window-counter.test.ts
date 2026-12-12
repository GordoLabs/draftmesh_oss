import { describe, expect, it } from "vitest";
import { createFixedWindowCounter } from "@draftmesh/server/guest/rate-limit";

describe("bounded public fixed-window counter", () => {
  it("fails closed at the key ceiling and admits new keys after expiry", () => {
    let at = 0;
    const counter = createFixedWindowCounter(60_000, () => at, 2);
    expect(counter.hit("token:a", 20).ok).toBe(true);
    expect(counter.hit("token:b", 20).ok).toBe(true);
    expect(counter.hit("token:c", 20).ok).toBe(false);
    expect(counter.hit("token:a", 20).ok).toBe(true);
    at = 60_000;
    expect(counter.hit("token:c", 20).ok).toBe(true);
  });

  it("in evict mode admits a new key at the ceiling by dropping the oldest window", () => {
    let at = 0;
    const counter = createFixedWindowCounter(60_000, () => at, 2, "evict");
    expect(counter.hit("a", 1).ok).toBe(true);
    at = 1;
    expect(counter.hit("b", 1).ok).toBe(true);
    expect(counter.hit("c", 1).ok).toBe(true);
    // "a" was the oldest window and is gone; "b" still holds its count.
    expect(counter.peek("a").count).toBe(0);
    expect(counter.hit("b", 1).ok).toBe(false);
    expect(counter.peek("c").count).toBe(1);
  });
});
