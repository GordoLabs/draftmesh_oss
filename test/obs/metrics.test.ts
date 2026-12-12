import { beforeEach, describe, expect, it } from "vitest";
import {
  increment,
  getCount,
  getCounterTags,
  record,
  getObservation,
  reset,
} from "@draftmesh/platform/obs/metrics";

beforeEach(() => {
  reset();
});

describe("counter (existing)", () => {
  it("increments and reads back", () => {
    increment("req.total");
    increment("req.total");
    expect(getCount("req.total")).toBe(2);
  });

  it("returns 0 for unknown counter", () => {
    expect(getCount("never.seen")).toBe(0);
  });
});

describe("record / getObservation", () => {
  it("accumulates count, sum, and tracks last value", () => {
    record("latency.ms", 10);
    record("latency.ms", 20);
    record("latency.ms", 30);

    const obs = getObservation("latency.ms");
    expect(obs).toBeDefined();
    expect(obs!.count).toBe(3);
    expect(obs!.sum).toBe(60);
    expect(obs!.last).toBe(30);
  });

  it("returns undefined for an unknown observation name", () => {
    expect(getObservation("never.recorded")).toBeUndefined();
  });

  it("passes optional tags without error", () => {
    record("op.ms", 5, { region: "us-east" });
    const obs = getObservation("op.ms");
    expect(obs?.count).toBe(1);
  });

  it("stores lastTags when tags are provided to record()", () => {
    record("m", 5, { surface: "desktop" });
    const obs = getObservation("m");
    expect(obs).toBeDefined();
    expect(obs!.count).toBe(1);
    expect(obs!.sum).toBe(5);
    expect(obs!.last).toBe(5);
    expect(obs!.lastTags).toEqual({ surface: "desktop" });
  });

  it("lastTags is undefined when record() is called without tags", () => {
    record("m2", 5);
    const obs = getObservation("m2");
    expect(obs).toBeDefined();
    expect(obs!.lastTags).toBeUndefined();
  });
});

describe("counter tags", () => {
  it("stores tags when increment() is called with tags", () => {
    increment("c", { surface: "desktop" });
    expect(getCount("c")).toBe(1);
    expect(getCounterTags("c")).toEqual({ surface: "desktop" });
  });

  it("returns undefined for counter with no tags", () => {
    increment("c2");
    expect(getCounterTags("c2")).toBeUndefined();
  });
});

describe("reset", () => {
  it("clears both counters and observations", () => {
    increment("counter.a");
    record("obs.a", 42);

    reset();

    expect(getCount("counter.a")).toBe(0);
    expect(getObservation("obs.a")).toBeUndefined();
  });

  it("clears lastTags and counter tags after reset", () => {
    record("m", 5, { surface: "desktop" });
    increment("c", { surface: "desktop" });

    reset();

    expect(getObservation("m")).toBeUndefined();
    expect(getCounterTags("c")).toBeUndefined();
  });
});
