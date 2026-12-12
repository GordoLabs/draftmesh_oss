import { describe, expect, it } from "vitest";
import { tryParseCreateWorkspaceBody } from "../src/parse.js";

describe("tryParseCreateWorkspaceBody datastore", () => {
  it("accepts an optional datastore id and leaves old bodies valid", () => {
    expect(tryParseCreateWorkspaceBody({ name: "Notes", datastore: "ds-01abc" })).toEqual({
      ok: true,
      value: { name: "Notes", datastore: "ds-01abc" },
    });
    expect(tryParseCreateWorkspaceBody({ name: "Notes", datastore: "default" })).toEqual({
      ok: true,
      value: { name: "Notes", datastore: "default" },
    });
    const old = tryParseCreateWorkspaceBody({ name: "Notes" });
    expect(old).toEqual({ ok: true, value: { name: "Notes" } });
    expect(old.ok && "datastore" in old.value).toBe(false);
  });

  it("refuses a datastore that is not a non-empty string of at most 64 characters", () => {
    for (const datastore of ["", "x".repeat(65), 7, null, ["ds-1"], { id: "ds-1" }]) {
      expect(tryParseCreateWorkspaceBody({ name: "Notes", datastore }).ok, JSON.stringify(datastore)).toBe(false);
    }
    expect(tryParseCreateWorkspaceBody({ name: "Notes", datastore: "x".repeat(64) }).ok).toBe(true);
  });

  it("still refuses unknown keys (a store URL can never ride in the create body)", () => {
    expect(tryParseCreateWorkspaceBody({ name: "Notes", store: "file:/etc" }).ok).toBe(false);
  });
});
