// Coverage for pm-selection-anchor.ts's pure PM-selection -> AnchorHint
// mapping. Fixtures follow the same schema/parse conventions as
// pm-suggest-payload.test.ts (buildPmSchema + parseMarkdownToPm + the shared
// suggest-capture-driver position helpers).
import { describe, it, expect } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import {
  pmSelectionToAnchor,
  pmContainingBlockAnchor,
  pmReprojectedSelectionAnchor,
} from "../../src/editor/pm/pm-selection-anchor";
import { pmReprojectedBlockIndex } from "../../src/editor/pm/pm-suggest-payload";
import { islandCommentAnchor } from "../../src/editor/pm/pm-island-anchor";
import { enclosingHeadingSlug } from "../../src/workspaces/doc-headings";
import {
  blockContentRange,
  collectTextblocks,
  collectTextRunsInRange,
  firstChipPos,
  posAtOffset,
} from "./suggest-capture-driver";

const schema = buildPmSchema();

function fixture(src: string): { parse: ParseResult; doc: PMNode } {
  const parse = parseMarkdownToPm(src, schema);
  return { parse, doc: parse.doc };
}

/** Applies `mark` (by schema mark name) over `[from,to)` in `doc`, returning the resulting doc. */
function withMark(doc: PMNode, from: number, to: number, markName: "suggestIns" | "suggestDel"): PMNode {
  const state = EditorState.create({ schema, doc });
  const markType = schema.marks[markName]!;
  const tr = state.tr.addMark(from, to, markType.create());
  return state.apply(tr).doc;
}

const CHIP_MARKER = '<!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"hi"}}-->';

describe("pmSelectionToAnchor", () => {
  it("plain-paragraph word selection -> ok, quote equals the verbatim source slice (CM6-parity assertion)", () => {
    const { parse, doc } = fixture("Hello world\n");
    const range = blockContentRange(doc, 0);
    // Plain-text offsets 6..11 == "world" -- the CM6-era popup composer would
    // have produced this same verbatim source slice via docSource.slice(from,to),
    // so equality to the source-derived expectation IS the parity check.
    const from = posAtOffset(doc, range.from, range.to, 6);
    const to = posAtOffset(doc, range.from, range.to, 11);
    const result = pmSelectionToAnchor(doc, from, to, parse);
    expect(result).toEqual({ ok: true, hint: { quote: "world", spliceByteOffset: 6 } });
  });

  it("selection spanning inline markdown syntax (across a **bold** boundary) -> ok, quote is the verbatim SOURCE slice including the ** bytes", () => {
    const src = "This is **bold** text.\n";
    const { parse, doc } = fixture(src);
    const blockSlice = parse.source.slice(parse.blocks[0]!.from, parse.blocks[0]!.to);
    expect(blockSlice).toBe("This is **bold** text.");

    // Concatenated plain text is "This is bold text."; offset 5 is the start
    // of "is bold" (mid-word 2nd "is"), offset 12 is right after "bold" ends
    // (both boundary positions -- neither strictly inside a marked leaf).
    const range = blockContentRange(doc, 0);
    const from = posAtOffset(doc, range.from, range.to, 5);
    const to = posAtOffset(doc, range.from, range.to, 12);
    const result = pmSelectionToAnchor(doc, from, to, parse);
    // PINNED ACTUAL BEHAVIOR: both endpoints resolve (boundary positions
    // refine via resolveBoundary's occurrence search). The END endpoint (plain-
    // text offset 12, right after "bold") resolves to the real byte offset
    // immediately after "bold" itself -- BEFORE the closing "**" -- because
    // resolveBoundary's occurrence search locates the last REAL LEAF's ("bold")
    // own text and adds its length, and the closing "**" isn't part of that
    // leaf's text. So the verbatim slice includes the opening "**" (crossed by
    // the START endpoint) but not the closing one.
    expect(result).toEqual({ ok: true, hint: { quote: "is **bold", spliceByteOffset: 5 } });
  });

  it("collapsed selection -> empty", () => {
    const { parse, doc } = fixture("Hello world\n");
    const range = blockContentRange(doc, 0);
    const pos = posAtOffset(doc, range.from, range.to, 6);
    expect(pmSelectionToAnchor(doc, pos, pos, parse)).toEqual({ ok: false, reason: "empty" });
  });

  it("cross-block selection -> multi-block", () => {
    const { parse, doc } = fixture("Hello world\n\nSecond paragraph here.\n");
    const range0 = blockContentRange(doc, 0);
    const range1 = blockContentRange(doc, 1);
    const from = posAtOffset(doc, range0.from, range0.to, 0);
    const to = posAtOffset(doc, range1.from, range1.to, 6);
    expect(pmSelectionToAnchor(doc, from, to, parse)).toEqual({ ok: false, reason: "multi-block" });
  });

  it("selection touching an island (opaqueBlock) -> unmappable", () => {
    const src = "<div>\ncode here\n</div>\n";
    const { parse, doc } = fixture(src);
    expect(parse.blocks[0]!.editable).toBe(false);
    // The opaqueBlock is an atom (nodeSize 1 at its own position, 0..2 spans it).
    const result = pmSelectionToAnchor(doc, 0, doc.child(0).nodeSize, parse);
    expect(result).toEqual({ ok: false, reason: "unmappable" });
  });

  it("selection containing a markerChip -> marker-span", () => {
    const src = `Hello ${CHIP_MARKER} world.\n`;
    const { parse, doc } = fixture(src);
    const range = blockContentRange(doc, 0);
    const chipPos = firstChipPos(doc, range.from, range.to);
    const result = pmSelectionToAnchor(doc, chipPos, chipPos + 1, parse);
    expect(result).toEqual({ ok: false, reason: "marker-span" });
  });

  it("selection overlapping suggestIns-marked text -> pending-region", () => {
    const { parse, doc: doc0 } = fixture("Hello world\n");
    const range = blockContentRange(doc0, 0);
    const from = posAtOffset(doc0, range.from, range.to, 0);
    const to = posAtOffset(doc0, range.from, range.to, 5); // "Hello"
    const doc = withMark(doc0, from, to, "suggestIns");
    const result = pmSelectionToAnchor(doc, from, to, parse);
    expect(result).toEqual({ ok: false, reason: "pending-region" });
  });

  it("unicode: offsets are UTF-16 code-unit indices, not byte math", () => {
    const src = "café ✨ naïve\n";
    const { parse, doc } = fixture(src);
    const range = blockContentRange(doc, 0);
    const startIdx = src.indexOf("✨ naïve");
    const endIdx = startIdx + "✨ naïve".length;
    const from = posAtOffset(doc, range.from, range.to, startIdx);
    const to = posAtOffset(doc, range.from, range.to, endIdx);
    const result = pmSelectionToAnchor(doc, from, to, parse);
    expect(result).toEqual({ ok: true, hint: { quote: "✨ naïve", spliceByteOffset: startIdx } });
  });
});

describe("issue #630: a selection from the very start of a nested paragraph quotes no container syntax", () => {
  /** The anchor for the first `length` characters of the `index`th textblock (doc order) — a selection from that paragraph's own start. */
  function anchorFromTextblockStart(src: string, index: number, length: number) {
    const { parse, doc } = fixture(src);
    const tb = collectTextblocks(doc)[index]!;
    return pmSelectionToAnchor(doc, tb.from, tb.from + length, parse);
  }

  it.each([
    ["a blockquote (the issue's repro)", "> quoted line\n", 0, "quoted", 2],
    ["a bullet list item", "- item text\n", 0, "item", 2],
    ["an ordered list item", "1. item\n", 0, "item", 3],
    ["a list inside a blockquote", "> - item\n", 0, "item", 4],
    ["a nested blockquote", "> > deep\n", 0, "deep", 4],
    ["a blockquote paragraph that wraps", "> first line\n> second line\n", 0, "first", 2],
    ["a later list item", "- alpha\n- beta\n", 1, "beta", 10],
    ["a later list item repeating an earlier one", "- same\n- same\n", 1, "same", 9],
    ["a nested list item", "- a\n  - nested\n", 1, "nested", 8],
    ["a list item's second paragraph", "- first\n\n  second para\n", 1, "second", 11],
    ["a blockquote's second paragraph", "> first\n>\n> second para\n", 1, "second", 12],
    ["an ATX heading", "# Title here\n", 0, "Title", 2],
    ["a heading inside a blockquote", "> # Heading\n", 0, "Heading", 4],
  ] as const)("%s", (_label, src, index, quote, offset) => {
    expect(src.slice(offset, offset + quote.length)).toBe(quote);
    expect(anchorFromTextblockStart(src, index, quote.length)).toEqual({
      ok: true,
      hint: { quote, spliceByteOffset: offset },
    });
  });

  it("a top-level paragraph's start is unchanged", () => {
    expect(anchorFromTextblockStart("Intro.\n\nplain para\n", 1, "plain".length)).toEqual({
      ok: true,
      hint: { quote: "plain", spliceByteOffset: 8 },
    });
  });

  it("a leading inline delimiter stays in the quote, exactly as it does for a top-level paragraph", () => {
    // A boundary start resolves to the byte after whatever precedes it, so the
    // opening `**` is quoted (the mid-paragraph "is **bold" case above pins
    // the same rule). What changes under a `> ` is only the prefix.
    expect(anchorFromTextblockStart("**bold** rest\n", 0, "bold".length)).toEqual({
      ok: true,
      hint: { quote: "**bold", spliceByteOffset: 0 },
    });
    expect(anchorFromTextblockStart("> **bold** rest\n", 0, "bold".length)).toEqual({
      ok: true,
      hint: { quote: "**bold", spliceByteOffset: 2 },
    });
  });

  it("mid-word in a later list item repeating an earlier one quotes the later item", () => {
    const { parse, doc } = fixture("- same\n- same\n");
    const tb = collectTextblocks(doc)[1]!;
    expect(pmSelectionToAnchor(doc, tb.from + 1, tb.from + 3, parse)).toEqual({
      ok: true,
      hint: { quote: "am", spliceByteOffset: 10 },
    });
  });

  it.each([
    ["a two-space hard break inside a blockquote", "> a  \n> bee\n", 8],
    ["a backslash hard break inside a list item", "- a\\\n  bee\n", 7],
  ] as const)("a selection starting after %s excludes the continuation prefix", (_label, src, offset) => {
    const { parse, doc } = fixture(src);
    const tb = collectTextblocks(doc)[0]!;
    const bee = collectTextRunsInRange(doc, tb.from, tb.to).find((run) => run.text.includes("bee"))!;
    const from = bee.pos + bee.text.indexOf("bee");
    expect(src.slice(offset, offset + 3)).toBe("bee");
    expect(pmSelectionToAnchor(doc, from, from + 3, parse)).toEqual({
      ok: true,
      hint: { quote: "bee", spliceByteOffset: offset },
    });
  });

  it("a repeated marked leaf after a hard break resolves after that break", () => {
    const src = "**bee**  \n**bee** tail\n";
    const { parse, doc } = fixture(src);
    expect(pmSelectionToAnchor(doc, 5, 13, parse)).toEqual({
      ok: true,
      hint: { quote: "bee** tail", spliceByteOffset: 12 },
    });
  });

  it("#1457: a task-list item is editable, and a selection from its text's start quotes no `- [ ] `", () => {
    const { parse, doc } = fixture("- [ ] task item\n");
    expect(parse.blocks[0]!.editable).toBe(true);
    const tb = collectTextblocks(doc)[0]!;
    expect(pmSelectionToAnchor(doc, tb.from, tb.from + "task".length, parse)).toEqual({
      ok: true,
      hint: { quote: "task", spliceByteOffset: 6 },
    });
  });
});

describe("pmContainingBlockAnchor", () => {
  it("on a paragraph -> the block's verbatim slice + block start offset", () => {
    const { parse, doc } = fixture("Hello world\n");
    const range = blockContentRange(doc, 0);
    const pos = posAtOffset(doc, range.from, range.to, 3);
    const block = parse.blocks[0]!;
    expect(pmContainingBlockAnchor(doc, pos, parse)).toEqual({
      quote: parse.source.slice(block.from, block.to),
      spliceByteOffset: block.from,
    });
  });

  it("on an island -> null", () => {
    const src = "<div>\ncode here\n</div>\n";
    const { parse, doc } = fixture(src);
    expect(parse.blocks[0]!.editable).toBe(false);
    expect(pmContainingBlockAnchor(doc, 1, parse)).toBeNull();
  });

  it("truncates a block longer than BLOCK_COMMENT_QUOTE_MAX_CHARS (200) to exactly 200 characters", () => {
    const long = "x".repeat(250);
    const { parse, doc } = fixture(`${long}\n`);
    const block = parse.blocks[0]!;
    const result = pmContainingBlockAnchor(doc, block.from + 1, parse);
    expect(result).not.toBeNull();
    expect(result!.quote.length).toBe(200);
    expect(result!.quote).toBe(long.slice(0, 200));
    expect(result!.spliceByteOffset).toBe(block.from);
  });
});

// #1455 round-2 re-verify finding (regression): an arm-3 (`reprojected`) block
// maps no position (`computeOffset` fails closed there), and it renders as an
// ordinary PM node, so neither the fine anchor nor the island path applied:
// no Comment or Ask at all. On main such a block was an island, commented
// whole through `islandCommentAnchor` (#1187). Now: the whole-block anchor
// from the block's own range and raw slice, mirroring document-view.tsx's
// `currentCommentAnchor` (fine anchor when ok; `marker-span` -> containing
// block; `unmappable` in one arm-3 block -> that block; else refused).
describe("#1455: an arm-3 block stays commentable at block level", () => {
  /** document-view.tsx `currentCommentAnchor`'s decision, without the view. */
  function commentAnchor(doc: PMNode, from: number, to: number, parse: ParseResult) {
    const fine = pmSelectionToAnchor(doc, from, to, parse);
    if (fine.ok) return fine.hint;
    if (fine.reason === "marker-span") return pmContainingBlockAnchor(doc, from, parse);
    if (fine.reason === "unmappable") return pmReprojectedSelectionAnchor(doc, from, to, parse);
    return null;
  }
  /** [from, to) of the first occurrence of `needle` in a text node of `doc`. */
  function rangeOf(doc: PMNode, needle: string): { from: number; to: number } {
    let from = -1;
    doc.descendants((node, pos) => {
      if (from === -1 && node.isText && node.text!.includes(needle)) from = pos + node.text!.indexOf(needle);
      return from === -1;
    });
    expect(from, needle).toBeGreaterThanOrEqual(0);
    return { from, to: from + needle.length };
  }

  const CASES: Array<[string, string, string]> = [
    // #1457: `1.`/`1.` numbering is arm 1 now; a lazy continuation line in a
    // list item is still arm 3 (the serializer indents it).
    ["a lazy list continuation", "Intro text.\n\n- first item\nlazy continuation\n\nAfter text.\n", "continuation"],
    ["a lazy blockquote", "Intro text.\n\n> quoted line\nlazy continuation\n\nAfter text.\n", "continuation"],
    ["an entity paragraph", "Intro text.\n\nTom &amp; Jerry went home\n\nAfter text.\n", "Jerry"],
  ];
  for (const [what, source, word] of CASES) {
    it(`${what}: a Comment yields the whole-block anchor, byte-correct quote and spliceByteOffset`, () => {
      const { parse, doc } = fixture(source);
      const block = parse.blocks[1]!;
      expect(block).toMatchObject({ editable: true, reprojected: true });
      const { from, to } = rangeOf(doc, word);
      expect(pmSelectionToAnchor(doc, from, to, parse)).toEqual({ ok: false, reason: "unmappable" });
      const expected = { quote: source.slice(block.from, block.to), spliceByteOffset: block.from };
      expect(commentAnchor(doc, from, to, parse)).toEqual(expected);
      expect(pmContainingBlockAnchor(doc, from, parse)).toEqual(expected);
      // The same anchor main's island path gave this block.
      expect(islandCommentAnchor(null, source, { kind: "Paragraph", rawText: source.slice(block.from, block.to), sourceFrom: block.from })).toEqual(expected);
    });
  }

  it("an arm-1 control still yields the fine anchor", () => {
    const source = "Intro text.\n\nTom and Jerry went home\n\nAfter text.\n";
    const { parse, doc } = fixture(source);
    expect(parse.blocks[1]!.reprojected).toBeUndefined();
    const { from, to } = rangeOf(doc, "Jerry");
    const at = source.indexOf("Jerry");
    expect(commentAnchor(doc, from, to, parse)).toEqual({ quote: "Jerry", spliceByteOffset: at });
  });

  it("a marker chip in an arm-3 block: the containing-block fallback is that block", () => {
    const source = `Intro text.\n\nTom &amp; Jerry ${CHIP_MARKER} went home\n`;
    const { parse, doc } = fixture(source);
    const block = parse.blocks[1]!;
    expect(block).toMatchObject({ editable: true, reprojected: true });
    const chip = firstChipPos(doc, 0, doc.content.size);
    expect(pmSelectionToAnchor(doc, chip - 2, chip + 2, parse)).toEqual({ ok: false, reason: "marker-span" });
    expect(commentAnchor(doc, chip - 2, chip + 2, parse)).toEqual({
      quote: source.slice(block.from, Math.min(block.to, block.from + 200)),
      spliceByteOffset: block.from,
    });
  });

  it("a selection running from an arm-3 block into another block is refused, never widened", () => {
    const source = "Tom &amp; Jerry went home\n\nAfter text.\n";
    const { parse, doc } = fixture(source);
    expect(parse.blocks[0]!.reprojected).toBe(true);
    const from = rangeOf(doc, "Jerry").from;
    const to = rangeOf(doc, "After").to;
    expect(pmSelectionToAnchor(doc, from, to, parse)).toEqual({ ok: false, reason: "unmappable" });
    expect(pmReprojectedSelectionAnchor(doc, from, to, parse)).toBeNull();
    expect(commentAnchor(doc, from, to, parse)).toBeNull();
    // And the other direction.
    const back = pmReprojectedSelectionAnchor(doc, rangeOf(doc, "After").from, rangeOf(doc, "After").to, parse);
    expect(back).toBeNull();
  });

  it("an island is still not block-anchored by the arm-3 path", () => {
    // #1457: a task list is editable now; a heading inside an item is not.
    const source = "Intro.\n\n- open item\n\n  # a heading in it\n";
    const { parse, doc } = fixture(source);
    expect(parse.blocks[1]!.editable).toBe(false);
    const pos = doc.child(0).nodeSize + 1;
    expect(pmReprojectedBlockIndex(doc, pos, parse)).toBeNull();
    expect(pmReprojectedSelectionAnchor(doc, pos, pos + 1, parse)).toBeNull();
    expect(pmContainingBlockAnchor(doc, pos, parse)).toBeNull();
  });

  it("Copy link to section: an arm-3 block resolves its enclosing heading from the block's start offset", () => {
    const source = "# Intro\n\nText.\n\n## Section\n\nTom &amp; Jerry went home\n";
    const { parse, doc } = fixture(source);
    const { from } = rangeOf(doc, "Jerry");
    const index = pmReprojectedBlockIndex(doc, from, parse);
    expect(index).toBe(3);
    expect(enclosingHeadingSlug(parse.source, parse.blocks[index!]!.from)).toBe("section");
  });

  it("Copy link to section: an arm-3 heading (closing hashes) resolves to itself from its own start", () => {
    const source = "# Intro\n\nText.\n\n## Closing ##\n\nMore text.\n";
    const { parse, doc } = fixture(source);
    expect(parse.blocks[2]).toMatchObject({ editable: true, reprojected: true });
    const { from } = rangeOf(doc, "Closing");
    const index = pmReprojectedBlockIndex(doc, from, parse);
    expect(index).toBe(2);
    expect(enclosingHeadingSlug(parse.source, parse.blocks[index!]!.from)).toBe("closing");
  });
});
