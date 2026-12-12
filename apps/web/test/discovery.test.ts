// @vitest-environment jsdom
//
// Discovery provider validation tests: malformed/partial payloads are
// validated-then-used and never throw; provider implementations behave
// correctly across success and failure cases.

import { describe, it, expect, vi } from "vitest";
import {
  parseDiscovery,
  compositeDiscoveryProvider,
  devHarnessDiscoveryProvider,
  isDiscoveryAuthGate,
  sameOriginDiscoveryProvider,
  type DiscoveryProvider,
  type DiscoveryAuthGate,
} from "../src/connection/discovery";
import { stubProvider } from "./helpers";

describe("parseDiscovery", () => {
  it("accepts a well-formed discovery record (extra fields ignored)", () => {
    const parsed = parseDiscovery({ port: 43210, token: "tok-abc", pid: 99, apiVersion: "1" });
    expect(parsed).toEqual({ port: 43210, token: "tok-abc" });
  });

  it("accepts a JSON-string payload", () => {
    const parsed = parseDiscovery(JSON.stringify({ port: 1234, token: "t" }));
    expect(parsed).toEqual({ port: 1234, token: "t" });
  });

  it.each([
    ["empty string", ""],
    ["non-JSON", "not-json{"],
    ["empty object", {}],
    ["port only", { port: 4242 }],
    ["token only", { token: "tok" }],
    ["null", null],
    ["undefined", undefined],
    ["empty token", { port: 4242, token: "" }],
    ["non-numeric port", { port: "4242", token: "tok" }],
    ["fractional port", { port: 42.5, token: "tok" }],
    ["out-of-range port", { port: 0, token: "tok" }],
    ["array", [1, 2, 3]],
  ])("collapses %s to null without throwing", (_label, raw) => {
    expect(() => parseDiscovery(raw)).not.toThrow();
    expect(parseDiscovery(raw)).toBeNull();
  });

  it("preserves sameOrigin: true (cloud-host payload)", () => {
    const parsed = parseDiscovery({ port: 8080, token: "tok", sameOrigin: true });
    expect(parsed).toEqual({ port: 8080, token: "tok", sameOrigin: true });
  });

  it.each([["false", false], ["string", "true"], ["number", 1]])(
    "drops a non-true sameOrigin (%s) instead of trusting it",
    (_label, value) => {
      expect(parseDiscovery({ port: 8080, token: "tok", sameOrigin: value })).toEqual({
        port: 8080,
        token: "tok",
      });
    }
  );
});

describe("compositeDiscoveryProvider", () => {
  it("returns the first payload that validates", async () => {
    const provider = compositeDiscoveryProvider([
      stubProvider(null),
      stubProvider({ port: 4 }), // partial — skipped
      stubProvider({ port: 5555, token: "winner" }),
      stubProvider({ port: 6666, token: "loser" }),
    ]);
    expect(parseDiscovery(await provider.load())).toEqual({ port: 5555, token: "winner" });
  });

  it("returns null when no provider yields a valid payload, even if one throws", async () => {
    const throwing: DiscoveryProvider = {
      load: () => Promise.reject(new Error("boom")),
    };
    const provider = compositeDiscoveryProvider([throwing, stubProvider("not-json{"), stubProvider({})]);
    await expect(provider.load()).resolves.toBeNull();
  });

  it("all-null providers still resolve null", async () => {
    const provider = compositeDiscoveryProvider([stubProvider(null), stubProvider(null)]);
    await expect(provider.load()).resolves.toBeNull();
  });

  it("propagates an auth-gate sentinel when no provider yields valid discovery", async () => {
    const gate: DiscoveryAuthGate = { kind: "dm-auth-gate", httpStatus: 401 };
    const provider = compositeDiscoveryProvider([stubProvider(null), stubProvider(gate)]);
    await expect(provider.load()).resolves.toEqual(gate);
  });

  it("valid discovery from an earlier provider beats a later auth gate", async () => {
    const provider = compositeDiscoveryProvider([
      stubProvider({ port: 5555, token: "winner" }),
      stubProvider({ kind: "dm-auth-gate", httpStatus: 401 }),
    ]);
    expect(parseDiscovery(await provider.load())).toEqual({ port: 5555, token: "winner" });
  });
});

describe("devHarnessDiscoveryProvider", () => {
  it("200 + valid JSON → payload returned", async () => {
    const payload = { port: 8080, token: "dev-token" };
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

    const provider = devHarnessDiscoveryProvider(fetchFn);
    const result = await provider.load();
    expect(result).toEqual(payload);
    expect(fetchFn).toHaveBeenCalledWith("/__draftmesh/discovery");
  });

  it("404 → null", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Not Found", { status: 404 }));

    const provider = devHarnessDiscoveryProvider(fetchFn);
    const result = await provider.load();
    expect(result).toBeNull();
  });

  it("500 → null", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Internal Server Error", { status: 500 }));

    const provider = sameOriginDiscoveryProvider(fetchFn);
    const result = await provider.load();
    expect(result).toBeNull();
  });

  it("non-JSON response → null", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response("not json{", { status: 200, headers: { "Content-Type": "text/plain" } })
      );

    const provider = devHarnessDiscoveryProvider(fetchFn);
    const result = await provider.load();
    expect(result).toBeNull();
  });

  it("throwing fetch → null", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError("network error"));

    const provider = devHarnessDiscoveryProvider(fetchFn);
    const result = await provider.load();
    expect(result).toBeNull();
  });

  it("401 → auth-gate sentinel, not null", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("unauthorized", { status: 401 }));

    const provider = devHarnessDiscoveryProvider(fetchFn);
    const result = await provider.load();
    expect(isDiscoveryAuthGate(result)).toBe(true);
    expect(result).toEqual({ kind: "dm-auth-gate", httpStatus: 401 });
  });

  it("403 → auth-gate sentinel, not null", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("forbidden", { status: 403 }));

    const provider = devHarnessDiscoveryProvider(fetchFn);
    const result = await provider.load();
    expect(isDiscoveryAuthGate(result)).toBe(true);
    expect(result).toEqual({ kind: "dm-auth-gate", httpStatus: 403 });
  });

  it("403 carries no reason: the body is ignored", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ error: "forbidden", reason: "waitlist_required", legal: {}, email: "must-not-pass" }),
      { status: 403, headers: { "Content-Type": "application/json" } }
    ));
    expect(await devHarnessDiscoveryProvider(fetchFn).load()).toEqual({ kind: "dm-auth-gate", httpStatus: 403 });
  });

  it("sentinel does not parse as discovery", () => {
    expect(parseDiscovery({ kind: "dm-auth-gate", httpStatus: 401 })).toBeNull();
  });
});

describe("isDiscoveryAuthGate", () => {
  it.each([
    ["401 sentinel", { kind: "dm-auth-gate", httpStatus: 401 }],
    ["403 sentinel", { kind: "dm-auth-gate", httpStatus: 403 }],
  ])("returns true for %s", (_label, value) => {
    expect(isDiscoveryAuthGate(value)).toBe(true);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["empty object", {}],
    ["missing httpStatus", { kind: "dm-auth-gate" }],
    ["non-gating httpStatus", { kind: "dm-auth-gate", httpStatus: 500 }],
    ["wrong kind", { kind: "other", httpStatus: 401 }],
    ["a string", "dm-auth-gate"],
    ["an array", [1, 2, 3]],
  ])("returns false (without throwing) for %s", (_label, value) => {
    expect(() => isDiscoveryAuthGate(value)).not.toThrow();
    expect(isDiscoveryAuthGate(value)).toBe(false);
  });
});
