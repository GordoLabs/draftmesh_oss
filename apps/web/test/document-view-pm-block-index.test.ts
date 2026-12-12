// Issue #160: pure-logic tests for `findPmBlockIndexAtOffset`, the offset ->
// top-level-block-index mapper the PM reveal path uses.
//
// node env (same as document-view-helpers.test.ts): the function touches no
// DOM and no PM instance — `ParseResult.blocks` is a plain range list, so the
// fixtures below are hand-built literals rather than real
// `parseMarkdownToPm` output. That keeps every boundary (containment vs. the
// indent window vs. the preceding-block fallback) expressible directly,
// including gaps a real parse would never produce.
//
// The indent window is `MAX_ATX_HEADING_INDENT` (3) in document-view.tsx —
// not exported, so it's hardcoded here. It exists because
// `resolveSectionAnchor` reports a heading's LINE start (indent included)
// while the block range starts at the `#`, up to 3 characters ahead.

import { describe, it, expect } from "vitest";
import { findPmBlockIndexAtOffset } from "../src/ui/document-view";
import type { PmBlockRange } from "../src/editor/pm/md-to-pm";

/** `kind`/`editable` are required by PmBlockRange but irrelevant to the
 *  mapper — only `from`/`to` are read. */
function range(from: number, to: number, kind = "Paragraph"): PmBlockRange {
  return { from, to, kind, editable: true };
}

describe("findPmBlockIndexAtOffset", () => {
  it("returns the block that contains the offset (containment wins)", () => {
    // Two headings with their bodies, laid out contiguously the way a real
    // parse produces them (no gaps wider than the indent window).
    const blocks = [
      range(0, 10, "ATXHeading2"), // "## Alpha\n"
      range(10, 30), // body
      range(30, 41, "ATXHeading2"), // "## Beta\n"
      range(41, 60), // body
    ];
    expect(findPmBlockIndexAtOffset(blocks, 30)).toBe(2);
    expect(findPmBlockIndexAtOffset(blocks, 35)).toBe(2);
    // Exclusive end: the last offset inside block 2 is 40, and 41 belongs to
    // the next block.
    expect(findPmBlockIndexAtOffset(blocks, 40)).toBe(2);
    expect(findPmBlockIndexAtOffset(blocks, 41)).toBe(3);
  });

  it("names the block starting exactly at the offset (unindented heading line start)", () => {
    // The common case: an unindented ATX heading's block starts at the very
    // offset resolveSectionAnchor reports, so containment alone answers it —
    // the indent window is never consulted.
    const blocks = [range(0, 12, "ATXHeading1"), range(12, 40, "ATXHeading2")];
    expect(findPmBlockIndexAtOffset(blocks, 0)).toBe(0);
    expect(findPmBlockIndexAtOffset(blocks, 12)).toBe(1);
  });

  it("picks an INDENTED heading whose block starts 1-3 chars past the offset, not the preceding block", () => {
    // "  ## Indented" — the resolver reports offset 20 (line start), the
    // block range starts at 22 (the `#`). Containment fails for both blocks;
    // without the window this would fall back to the preceding block (0).
    for (const indent of [1, 2, 3]) {
      const blocks = [range(0, 20), range(20 + indent, 60, "ATXHeading2")];
      expect(findPmBlockIndexAtOffset(blocks, 20)).toBe(1);
    }
    // One past the window: the indented block is no longer claimed and the
    // preceding block wins instead.
    const tooFar = [range(0, 20), range(24, 60, "ATXHeading2")];
    expect(findPmBlockIndexAtOffset(tooFar, 20)).toBe(0);
  });

  it("names its own block for a mid-paragraph offset (a search-palette text hit)", () => {
    // Containment is checked FIRST precisely so this doesn't get hijacked by
    // the indent window of some later block.
    const blocks = [range(0, 10, "ATXHeading2"), range(10, 80), range(80, 90, "ATXHeading2")];
    expect(findPmBlockIndexAtOffset(blocks, 45)).toBe(1);
  });

  it("falls back to the nearest preceding block for an offset in a gap", () => {
    // The gap must be wider than the indent window for the fallback to be
    // the reachable branch — inside 3 chars the NEXT block legitimately
    // claims the offset (that is the indented-heading rule above).
    const blocks = [range(0, 10), range(20, 30)];
    expect(findPmBlockIndexAtOffset(blocks, 14)).toBe(0);
    // ...and 4+ chars before the next block's start is still the gap case,
    // while 3 or fewer flips to the next block.
    expect(findPmBlockIndexAtOffset(blocks, 16)).toBe(0);
    expect(findPmBlockIndexAtOffset(blocks, 17)).toBe(1);
  });

  it("returns null when the offset precedes every block by more than the indent window", () => {
    const blocks = [range(5, 10), range(10, 20)];
    expect(findPmBlockIndexAtOffset(blocks, 0)).toBeNull();
    expect(findPmBlockIndexAtOffset(blocks, 1)).toBeNull();
    // The boundary itself: 3 chars ahead is still inside the window, so the
    // first block is named rather than null.
    expect(findPmBlockIndexAtOffset(blocks, 2)).toBe(0);
  });

  it("returns null for an empty block list", () => {
    // An empty (or whitespace-only) source parses to `blocks: []` even though
    // the PM doc still carries one empty paragraph — there is no block to
    // name, and the caller degrades to no scroll.
    expect(findPmBlockIndexAtOffset([], 0)).toBeNull();
    expect(findPmBlockIndexAtOffset([], 99)).toBeNull();
  });
});
