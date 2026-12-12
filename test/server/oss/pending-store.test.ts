// Phase 6 contracts: the in-memory single-use TTL store.
import { describe, expect, it } from "vitest";
import { createPendingStore } from "@draftmesh/server/auth/pending-store";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe("createPendingStore", () => {
  it("put then take returns the value once", () => {
    const s = createPendingStore<{ a: number }>({ ttlMs: 1000, maxEntries: 10 });
    const id = s.put({ a: 1 });
    expect(s.size()).toBe(1);
    expect(s.take(id)).toEqual({ a: 1 });
    expect(s.take(id)).toBeNull();
    expect(s.size()).toBe(0);
  });

  it("peek does not consume", () => {
    const s = createPendingStore<string>({ ttlMs: 1000, maxEntries: 10 });
    const id = s.put("v");
    expect(s.peek(id)).toBe("v");
    expect(s.peek(id)).toBe("v");
    expect(s.take(id)).toBe("v");
    expect(s.peek(id)).toBeNull();
  });

  it("expired entries are gone from take and peek (and deleted)", () => {
    const c = clock();
    const s = createPendingStore<string>({ ttlMs: 1000, maxEntries: 10, now: c.now });
    const a = s.put("a");
    const b = s.put("b");
    c.advance(999);
    expect(s.peek(a)).toBe("a");
    c.advance(1);
    expect(s.peek(a)).toBeNull();
    expect(s.size()).toBe(1);
    expect(s.take(b)).toBeNull();
    expect(s.size()).toBe(0);
  });

  it("put sweeps expired entries before counting room", () => {
    const c = clock();
    const s = createPendingStore<string>({ ttlMs: 100, maxEntries: 2, now: c.now });
    s.put("old1");
    s.put("old2");
    c.advance(100);
    const fresh = s.put("fresh");
    expect(s.size()).toBe(1);
    expect(s.peek(fresh)).toBe("fresh");
  });

  it("maxEntries evicts the oldest", () => {
    const s = createPendingStore<string>({ ttlMs: 60_000, maxEntries: 2 });
    const a = s.put("a");
    const b = s.put("b");
    const c = s.put("c");
    expect(s.size()).toBe(2);
    expect(s.peek(a)).toBeNull();
    expect(s.peek(b)).toBe("b");
    expect(s.peek(c)).toBe("c");
  });

  it("refuses over-long and non-string ids without a lookup", () => {
    const s = createPendingStore<string>({ ttlMs: 60_000, maxEntries: 10 });
    s.put("x");
    expect(s.take("a".repeat(129))).toBeNull();
    expect(s.peek("a".repeat(129))).toBeNull();
    expect(s.take(undefined as any)).toBeNull();
    expect(s.peek(42 as any)).toBeNull();
    expect(s.take({ toString: () => "x" } as any)).toBeNull();
    expect(s.size()).toBe(1);
  });

  it("ids are distinct 43-char base64url", () => {
    const s = createPendingStore<number>({ ttlMs: 60_000, maxEntries: 1000 });
    const ids = new Set(Array.from({ length: 200 }, (_, i) => s.put(i)));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("clear drops everything", () => {
    const s = createPendingStore<string>({ ttlMs: 60_000, maxEntries: 10 });
    const id = s.put("x");
    s.clear();
    expect(s.size()).toBe(0);
    expect(s.take(id)).toBeNull();
  });
});
