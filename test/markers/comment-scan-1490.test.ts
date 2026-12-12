// Issue #1490: the one `<!--` … `-->` pairing rule every marker scanner
// shares. A `<!--` that opens no DraftMesh marker never swallows one that does.

import { describe, it, expect } from "vitest";
import {
  findCommentRegions,
  findMarkerRegions,
  isMarkerOpenerAt,
  nextCommentRegion,
  parseMarkers,
  serializeMarker,
  unclosedCommentStart,
} from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";

function marker(id: string, text = "hello"): string {
  const annotation: Annotation = {
    type: "comment",
    id,
    author: "A",
    status: "open",
    replies: [],
    payload: { text },
    spliceByteOffset: 0,
  };
  const ser = serializeMarker(annotation);
  if (!ser.ok) throw new Error(ser.error);
  return ser.marker;
}

describe("nextCommentRegion", () => {
  it("pairs a `<!--` with the next `-->`, as before", () => {
    const src = "a <!-- one --> b <!-- two --> c";
    expect(nextCommentRegion(src, 0)).toEqual({ start: 2, end: 14 });
    expect(nextCommentRegion(src, 14)).toEqual({ start: 17, end: 29 });
    expect(nextCommentRegion(src, 29)).toBeNull();
  });

  it("stops at an unclosed `<!--`", () => {
    expect(nextCommentRegion("a <!-- never closed", 0)).toBeNull();
    expect(unclosedCommentStart("a <!-- never closed")).toBe(2);
  });

  it("keeps a plain comment that quotes `<!--` whole when no marker is inside", () => {
    const src = "<!-- note: `<!--` opens a comment -->";
    expect(nextCommentRegion(src, 0)).toEqual({ start: 0, end: src.length });
    expect(parseMarkers(src).annotations.map((a) => a.id)).toEqual(["plain-0"]);
  });

  it("treats a non-marker `<!--` as literal text when a marker opener follows before the close", () => {
    const m = marker("c-1");
    const src = `Prose with \`<!--\` in a code span.\n\nMore prose.\n${m}\n`;
    const start = src.indexOf(m);
    expect(nextCommentRegion(src, 0)).toEqual({ start, end: start + m.length });
    expect(findCommentRegions(src)).toEqual([{ start, end: start + m.length }]);
    expect(findMarkerRegions(src)).toEqual([{ start, end: start + m.length }]);
    const parsed = parseMarkers(src);
    expect(parsed.annotations.map((a) => [a.id, a.spliceByteOffset])).toEqual([["c-1", start]]);
    // The displaced opener is literal text, not an unclosed comment.
    expect(unclosedCommentStart(src)).toBe(-1);
  });

  it("skips several stray openers to reach the marker", () => {
    const m = marker("c-2");
    const src = `one <!-- two <!-- three ${m} tail`;
    const start = src.indexOf(m);
    expect(findCommentRegions(src)).toEqual([{ start, end: start + m.length }]);
  });

  it("keeps a marker whose own text quotes `<!--`, even one that names a marker token", () => {
    const m = marker("c-3", "the stray <!-- on line 9, and <!-- @draftmesh{ in the docs");
    const src = `before\n${m}\nafter\n`;
    const parsed = parseMarkers(src);
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations.map((a) => a.id)).toEqual(["c-3"]);
    expect(findMarkerRegions(src)).toEqual([{ start: 7, end: 7 + m.length }]);
  });

  it("recognizes every marker token, after any leading whitespace", () => {
    for (const token of ["@draftmesh{", "@comment{", "DRAFTMESH_ANSWER:", "DRAFTMESH_QUESTION:", "DRAFTMESH_SUGGESTION:"]) {
      expect(isMarkerOpenerAt(`<!--\n\t ${token}`, 0)).toBe(true);
      const src = `stray <!-- then <!-- ${token}"x"} -->`;
      expect(nextCommentRegion(src, 0)?.start).toBe(src.indexOf("<!--", 7));
    }
    expect(isMarkerOpenerAt("<!-- plain -->", 0)).toBe(false);
    expect(isMarkerOpenerAt("<!--->", 0)).toBe(false);
  });

  it("leaves two markers after a stray opener as two regions", () => {
    const a = marker("c-4");
    const b = marker("c-5");
    const src = `\`<!--\`\n${a}\ntext\n${b}\n`;
    expect(parseMarkers(src).annotations.map((x) => x.id)).toEqual(["c-4", "c-5"]);
  });
});
