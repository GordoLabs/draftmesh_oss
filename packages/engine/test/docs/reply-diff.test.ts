/**
 * Issue #1188: "which replies did this write add?" without assuming replies
 * are append-only.
 */
import { describe, it, expect } from "vitest";
import type { MarkerReply } from "@draftmesh/contracts";
import { addedReplyIndexes, replyIdOf } from "../../src/docs/reply-diff.js";

const r = (text: string, id?: string, author = "Alice"): MarkerReply => ({
  ...(id !== undefined ? { id } : {}),
  author,
  text,
});

describe("addedReplyIndexes", () => {
  it("a plain append adds the new reply (with and without ids)", () => {
    expect(addedReplyIndexes([r("a", "r-A")], [r("a", "r-A"), r("b", "r-B")])).toEqual([1]);
    expect(addedReplyIndexes([r("a")], [r("a"), r("b")])).toEqual([1]);
    expect(addedReplyIndexes([], [r("a", "r-A")])).toEqual([0]);
  });

  it("an insertion before the last reply adds only the inserted one", () => {
    const answer = r("Yes.", "r-ANS", "Bob");
    expect(addedReplyIndexes([answer], [r("Thanks", "r-NEW"), answer])).toEqual([0]);
  });

  it("a legacy id-less answer moved one slot down is not counted as added", () => {
    const legacyAnswer = r("Yes.", undefined, "Bob");
    expect(addedReplyIndexes([legacyAnswer], [r("Thanks", "r-NEW"), legacyAnswer])).toEqual([0]);
  });

  it("a withdraw adds nothing", () => {
    expect(addedReplyIndexes([r("a", "r-A"), r("b", "r-B")], [r("b", "r-B")])).toEqual([]);
    expect(addedReplyIndexes([r("a"), r("b")], [r("b")])).toEqual([]);
  });

  it("duplicate id-less replies are a multiset: a second identical one is added", () => {
    expect(addedReplyIndexes([r("+1")], [r("+1"), r("+1")])).toEqual([1]);
    expect(addedReplyIndexes([r("+1"), r("+1")], [r("+1"), r("+1")])).toEqual([]);
  });

  it("an edited reply keeps its id and is not added", () => {
    expect(addedReplyIndexes([r("a", "r-A")], [r("A!", "r-A")])).toEqual([]);
  });

  it("a legacy reply reworded by a whole save is not added; a reword plus an append adds only the append", () => {
    expect(addedReplyIndexes([r("old")], [r("new")])).toEqual([]);
    expect(addedReplyIndexes([r("old")], [r("new"), r("more")])).toEqual([1]);
  });

  it("replyIdOf treats a missing or empty id as legacy", () => {
    expect(replyIdOf(r("x", "r-X"))).toBe("r-X");
    expect(replyIdOf(r("x"))).toBeNull();
    expect(replyIdOf({ id: "", author: null, text: "x" })).toBeNull();
  });
});
