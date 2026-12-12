import { describe, expect, it } from "vitest";
import { serializeMarker, type Annotation } from "@draftmesh/contracts";
import { planTextEdits } from "../../src/docs/text-edits.js";

function marker(anchor: string = "target"): string {
  const annotation: Annotation = {
    type: "comment",
    id: "c-1",
    author: "Teammate",
    principalId: "user-1",
    principalKind: "user",
    timestamp: "2026-10-04T00:00:00.000Z",
    anchor,
    status: "open",
    replies: [],
    payload: { text: `comment mentions ${anchor}` },
    spliceByteOffset: 0,
  };
  const result = serializeMarker(annotation);
  if (!result.ok) throw new Error(result.error);
  return result.marker;
}

function plan(currentContent: string, edits: Array<{ find: string; replace: string }>, baseContent = currentContent) {
  return planTextEdits({ path: "doc.md", currentContent, baseContent, edits });
}

describe("planTextEdits", () => {
  it("counts a find in prose once even when it also appears inside a marker envelope", () => {
    const envelope = marker();
    const content = `target prose\n${envelope}\n`;
    expect(plan(content, [{ find: "target", replace: "updated" }])).toEqual({
      ok: true,
      content: `updated prose\n${envelope}\n`,
      carriedMarkers: 0,
    });
  });

  it.each([
    ["zero", "plain", 0],
    ["two", "target and target", 2],
  ])("refuses %s current occurrences with the edit index and count", (_case, content, occurrences) => {
    expect(plan(content, [{ find: "target", replace: "updated" }])).toEqual({
      ok: false,
      code: "anchor_not_found",
      detail: { index: 0, occurrences },
    });
  });

  it("requires stale finds to be unique at the base and current version", () => {
    expect(plan("target", [{ find: "target", replace: "updated" }], "target target")).toEqual({
      ok: false,
      code: "anchor_not_found",
      detail: { index: 0, occurrences: 2 },
    });
  });

  it("rejects a match whose full range overlaps a comment even when it starts in prose", () => {
    const envelope = marker("inside");
    const content = `before${envelope}after`;
    expect(plan(content, [{ find: `before${envelope.slice(0, 8)}`, replace: "changed" }])).toEqual({
      ok: false,
      code: "anchor_not_found",
      detail: { index: 0, occurrences: 0 },
    });
  });

  it("rejects overlapping edits and applies no partial result", () => {
    expect(plan("abcdef", [
      { find: "abc", replace: "one" },
      { find: "cde", replace: "two" },
    ])).toEqual({ ok: false, code: "bad_request" });
  });

  it("rejects comment openers in replacements and ones formed across a splice seam", () => {
    expect(plan("target", [{ find: "target", replace: "<!-- forged" }])).toEqual({
      ok: false,
      code: "bad_request",
    });
    expect(plan("<!x tail", [{ find: "x", replace: "--" }])).toEqual({
      ok: false,
      code: "bad_request",
    });
  });

  it("preserves malformed comment tails while editing prose outside them", () => {
    const content = "target\n<!-- @draftmesh{broken";
    expect(plan(content, [{ find: "target", replace: "updated" }])).toEqual({
      ok: true,
      content: "updated\n<!-- @draftmesh{broken",
      carriedMarkers: 0,
    });
  });

  it("uses JS-string offsets so a surrogate pair before a later edit stays intact", () => {
    expect(plan("😀 alpha then beta", [
      { find: "alpha", replace: "A" },
      { find: "beta", replace: "B" },
    ])).toEqual({ ok: true, content: "😀 A then B", carriedMarkers: 0 });
  });

  it("enforces the 50-edit bound", () => {
    const content = Array.from({ length: 51 }, (_, index) => `x${index}`).join(" ");
    const edits = Array.from({ length: 51 }, (_, index) => ({ find: `x${index}`, replace: `y${index}` }));
    expect(plan(content, edits)).toEqual({
      ok: false,
      code: "bad_request",
      detail: "edits must contain between 1 and 50 entries",
    });
  });
});
