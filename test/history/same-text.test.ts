// #740 D9: the one "same text as vK" rule every surface prints. Under text
// ordinals (D1) it reads the pinned hashes only; see text-ordinal.test.ts.
import { describe, expect, it } from "vitest";
import {
  sameTextClause,
  sameTextOrdinalsByHash,
} from "@draftmesh/engine/history/same-text";

describe("sameTextOrdinalsByHash", () => {
  it("every decision above the lowest ordinal sharing its hash reads that ordinal", () => {
    expect(
      sameTextOrdinalsByHash([
        { ordinal: 19, contentHash: "sha256:a" },
        { ordinal: 18, contentHash: "sha256:a" },
        { ordinal: 20, contentHash: "sha256:a" },
        { ordinal: 21, contentHash: "sha256:b" },
      ])
    ).toEqual([18, null, 18, null]);
  });

  it("a decision with no ordinal or no hash takes no part", () => {
    expect(
      sameTextOrdinalsByHash([
        { ordinal: null, contentHash: "sha256:a" },
        { ordinal: 5, contentHash: "sha256:a" },
        { ordinal: 6, contentHash: "" },
        { ordinal: 7, contentHash: undefined },
      ])
    ).toEqual([null, null, null, null]);
  });

  it("sees a return to an earlier wording (A→B→A) the flags cannot", () => {
    expect(
      sameTextOrdinalsByHash([
        { ordinal: 5, contentHash: "sha256:A" },
        { ordinal: 3, contentHash: "sha256:A" },
      ])
    ).toEqual([3, null]);
  });
});

it("sameTextClause words the clause once", () => {
  expect(sameTextClause(18)).toBe("same text as v18");
});
