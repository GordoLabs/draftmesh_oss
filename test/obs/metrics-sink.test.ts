/**
 * The counter-sink seam on the in-memory metrics registry (#897): the OTel
 * bridge mirrors every counter movement without the registry losing its role
 * as the source of truth for snapshot().
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  getCount,
  increment,
  incrementBy,
  registerCounterSink,
  reset,
} from "@draftmesh/platform/obs/metrics";

const unregisters: Array<() => void> = [];

afterEach(() => {
  for (const u of unregisters.splice(0)) u();
  reset();
});

function capture(): Array<[string, number, Record<string, string> | undefined]> {
  const calls: Array<[string, number, Record<string, string> | undefined]> = [];
  unregisters.push(registerCounterSink((name, by, tags) => calls.push([name, by, tags])));
  return calls;
}

describe("registerCounterSink", () => {
  it("receives (name, by, tags) from increment and incrementBy, after the map updates", () => {
    const seenCounts: number[] = [];
    unregisters.push(registerCounterSink((name) => seenCounts.push(getCount(name))));
    const calls = capture();

    increment("a.count", { k: "v" });
    increment("a.count");
    incrementBy("b.count", 5, { kind: "x" });

    expect(calls).toEqual([
      ["a.count", 1, { k: "v" }],
      ["a.count", 1, undefined],
      ["b.count", 5, { kind: "x" }],
    ]);
    expect(seenCounts).toEqual([1, 2, 5]);
  });

  it("does not notify for an incrementBy the registry rejects", () => {
    const calls = capture();
    incrementBy("c.count", 0);
    incrementBy("c.count", -3);
    incrementBy("c.count", Number.NaN);
    expect(calls).toEqual([]);
    expect(getCount("c.count")).toBe(0);
  });

  it("stops delivery once unregistered", () => {
    const calls: string[] = [];
    const unregister = registerCounterSink((name) => calls.push(name));
    increment("d.count");
    unregister();
    increment("d.count");
    expect(calls).toEqual(["d.count"]);
    expect(getCount("d.count")).toBe(2);
  });

  it("keeps sinks across reset()", () => {
    const calls = capture();
    increment("e.count");
    reset();
    increment("e.count");
    expect(calls.map((c) => c[0])).toEqual(["e.count", "e.count"]);
    expect(getCount("e.count")).toBe(1);
  });

  it("a throwing sink never breaks increment or starves the other sinks", () => {
    unregisters.push(
      registerCounterSink(() => {
        throw new Error("sink broke");
      })
    );
    const calls = capture();
    expect(() => increment("f.count")).not.toThrow();
    expect(() => incrementBy("f.count", 2)).not.toThrow();
    expect(getCount("f.count")).toBe(3);
    expect(calls.map((c) => c[1])).toEqual([1, 2]);
  });
});
