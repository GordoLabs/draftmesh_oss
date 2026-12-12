/**
 * `snapshot()` (OBS-001) — the drain that finally lets the in-memory registry
 * reach a log. The one property with teeth is that it COPIES: the health
 * sampler holds the previous snapshot across an interval, and an aliased entry
 * would silently zero every delta it computes.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { increment, record, reset, snapshot } from "@draftmesh/platform/obs/metrics";

beforeEach(() => {
  reset();
});

describe("snapshot", () => {
  it("returns every counter and observation currently registered", () => {
    increment("docs.search.semantic_refresh_embedded");
    increment("docs.search.semantic_refresh_embedded");
    increment("daemon.server_error", { host: "local" });
    record("api.request.latency", 10);
    record("api.request.latency", 30);

    const taken = snapshot();
    expect(taken.counters["docs.search.semantic_refresh_embedded"]).toEqual({ count: 2 });
    expect(taken.counters["daemon.server_error"]).toEqual({ count: 1, tags: { host: "local" } });
    expect(taken.observations["api.request.latency"]).toEqual({ count: 2, sum: 40, last: 30 });
  });

  it("is empty on a fresh registry", () => {
    expect(snapshot()).toEqual({ counters: {}, observations: {} });
  });

  it("does not alias the registry — a held snapshot stays frozen", () => {
    increment("api.request.count");
    record("api.request.latency", 5);
    const before = snapshot();

    increment("api.request.count");
    record("api.request.latency", 15);
    const after = snapshot();

    expect(before.counters["api.request.count"]!.count).toBe(1);
    expect(after.counters["api.request.count"]!.count).toBe(2);
    expect(before.observations["api.request.latency"]!.sum).toBe(5);
    expect(after.observations["api.request.latency"]!.sum).toBe(20);
  });

  it("copies tag objects too", () => {
    increment("daemon.server_error", { host: "local" });
    const taken = snapshot();
    taken.counters["daemon.server_error"]!.tags!["host"] = "mutated";
    expect(snapshot().counters["daemon.server_error"]!.tags).toEqual({ host: "local" });
  });
});
