// storage-fact (Phase 5 §5.1): the strict parse of a workspace row's
// `storage` fact, and the reader that works whether or not contracts
// declares the field.

import { describe, expect, it } from "vitest";
import { parseStorageFact, storageFactOf, type StoreKind } from "../src/workspaces/storage-fact";

describe("parseStorageFact", () => {
  it("accepts each of the five store kinds", () => {
    const kinds: StoreKind[] = ["temp", "file", "s3", "github", "postgres"];
    for (const kind of kinds) {
      expect(parseStorageFact({ kind, durable: kind !== "temp", label: `${kind} store` })).toEqual({
        kind,
        durable: kind !== "temp",
        label: `${kind} store`,
      });
    }
  });

  it("rejects an unknown kind", () => {
    expect(parseStorageFact({ kind: "floppy", durable: true, label: "a" })).toBeUndefined();
    expect(parseStorageFact({ kind: "TEMP", durable: false, label: "a" })).toBeUndefined();
    expect(parseStorageFact({ durable: true, label: "a" })).toBeUndefined();
  });

  it("rejects a non-boolean durable", () => {
    expect(parseStorageFact({ kind: "file", durable: "true", label: "a" })).toBeUndefined();
    expect(parseStorageFact({ kind: "file", durable: 1, label: "a" })).toBeUndefined();
    expect(parseStorageFact({ kind: "file", label: "a" })).toBeUndefined();
  });

  it("rejects an empty or missing label", () => {
    expect(parseStorageFact({ kind: "s3", durable: true, label: "" })).toBeUndefined();
    expect(parseStorageFact({ kind: "s3", durable: true })).toBeUndefined();
    expect(parseStorageFact({ kind: "s3", durable: true, label: 7 })).toBeUndefined();
  });

  it("rejects anything that is not an object", () => {
    for (const raw of [undefined, null, "temp", 3, true, [{ kind: "temp", durable: false, label: "temp" }]]) {
      expect(parseStorageFact(raw)).toBeUndefined();
    }
  });

  it("returns a fresh object holding only the three fields", () => {
    const raw = { kind: "postgres", durable: true, label: "postgres://db.example.com/dm", password: "x" };
    const fact = parseStorageFact(raw);
    expect(fact).toEqual({ kind: "postgres", durable: true, label: "postgres://db.example.com/dm" });
    expect(fact).not.toBe(raw);
  });
});

describe("storageFactOf", () => {
  it("reads storage from a summary", () => {
    expect(storageFactOf({ ws: "a", storage: { kind: "temp", durable: false, label: "temp" } })).toEqual({
      kind: "temp",
      durable: false,
      label: "temp",
    });
  });

  it("returns undefined when there is none", () => {
    expect(storageFactOf({ ws: "a" })).toBeUndefined();
    expect(storageFactOf(null)).toBeUndefined();
    expect(storageFactOf(undefined)).toBeUndefined();
  });

  it("returns undefined when the summary's storage is malformed", () => {
    expect(storageFactOf({ storage: { kind: "temp", durable: "no", label: "temp" } })).toBeUndefined();
  });
});
