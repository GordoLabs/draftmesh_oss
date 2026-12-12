import { describe, expect, it } from "vitest";
import {
  SYNC_CLAIMS_HEADER_MAX_BYTES,
  decodeSyncClaims,
  encodeSyncClaims,
  pushClaimsFromMessage,
  pushClaimsTrailer,
} from "../src/sync-claims.js";
import type { SyncClaims } from "../src/sync-claims.js";

function rawWire(value: unknown): string {
  return `v1.${Buffer.from(JSON.stringify(value), "utf8").toString("base64url")}`;
}

describe("sync claims wire codec", () => {
  it("round-trips the versioned schema in deterministic path and field order", () => {
    const claims: SyncClaims = {
      v: 1,
      paths: {
        "z.md": { act: { m: "marker-z", t: "accept" }, id: "agent:7", n: "Planner", k: "agent" },
        "a.md": { k: "disk" },
      },
    };

    const encoded = encodeSyncClaims(claims);
    expect(encoded).toBe(
      rawWire({
        v: 1,
        paths: {
          "a.md": { k: "disk" },
          "z.md": { k: "agent", n: "Planner", id: "agent:7", act: { t: "accept", m: "marker-z" } },
        },
      })
    );
    expect(decodeSyncClaims(encoded!)).toEqual({
      v: 1,
      paths: {
        "a.md": { k: "disk" },
        "z.md": { k: "agent", n: "Planner", id: "agent:7", act: { t: "accept", m: "marker-z" } },
      },
    });
  });

  it("strips control and bidi characters from a declared agent name", () => {
    const encoded = rawWire({
      v: 1,
      paths: { "plan.md": { k: "agent", n: "\u202ePlan\u0000ner\u2069", id: "agent-1" } },
    });
    expect(decodeSyncClaims(encoded)?.paths["plan.md"]?.n).toBe("Planner");
  });

  it("preserves legal path keys that are special on Object.prototype", () => {
    const paths = Object.fromEntries([["__proto__", { k: "disk" as const }]]);
    const encoded = encodeSyncClaims({ v: 1, paths });
    expect(encoded).not.toBeNull();
    expect(decodeSyncClaims(encoded!)?.paths).toHaveProperty("__proto__", { k: "disk" });
  });

  it.each([
    ["unknown envelope key", { v: 1, paths: { "a.md": { k: "disk" } }, extra: true }],
    ["unknown claim key", { v: 1, paths: { "a.md": { k: "disk", extra: true } } }],
    ["unknown action key", { v: 1, paths: { "a.md": { k: "disk", act: { t: "accept", m: "m", extra: true } } } }],
    ["future version", { v: 2, paths: { "a.md": { k: "disk" } } }],
    ["unsafe path", { v: 1, paths: { "../a.md": { k: "disk" } } }],
    ["identity on a non-agent claim", { v: 1, paths: { "a.md": { k: "user", id: "user-1" } } }],
    ["bad agent id", { v: 1, paths: { "a.md": { k: "agent", id: "agent id" } } }],
    ["bad marker id", { v: 1, paths: { "a.md": { k: "disk", act: { t: "accept", m: "bad marker" } } } }],
  ])("rejects the whole value for %s", (_label, value) => {
    expect(decodeSyncClaims(rawWire(value))).toBeNull();
  });

  it("enforces the encoded byte cap and maximum path count", () => {
    const largePaths = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`folder/${String(i).padStart(3, "0")}-${"x".repeat(30)}.md`, { k: "disk" as const }])
    );
    expect(encodeSyncClaims({ v: 1, paths: largePaths })).toBeNull();

    const tooManyPaths = Object.fromEntries(
      Array.from({ length: 513 }, (_, i) => [`${i}.md`, { k: "disk" as const }])
    );
    expect(encodeSyncClaims({ v: 1, paths: tooManyPaths })).toBeNull();
    expect(decodeSyncClaims(`v1.${"a".repeat(SYNC_CLAIMS_HEADER_MAX_BYTES)}`)).toBeNull();
  });

  it("writes and reads exactly one message trailer", () => {
    const claims: SyncClaims = { v: 1, paths: { "plan.md": { k: "guest" } } };
    const trailer = pushClaimsTrailer(claims)!;
    expect(pushClaimsFromMessage(`sync from device\n\n${trailer}`)).toEqual(claims);
    expect(pushClaimsFromMessage(`sync from device\n\n${trailer}\n${trailer}`)).toBeNull();
    expect(pushClaimsFromMessage("sync from device")).toBeNull();
  });
});
