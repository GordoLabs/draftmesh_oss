// Phase 2b: coverage for pm-suggest-payload.ts's pure region -> descriptor
// mapping. Regions are built via the REAL pipeline (parse a fixture, mount
// an EditorState with suggestCapturePlugins(), drive the real capture
// builders, scanPendingRegions the result) — never hand-assembled, so these
// tests exercise exactly the marks/segments the live editor would produce.
import { describe, it, expect } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { buildDeleteCaptureTr, buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions, type PendingRegion } from "../../src/editor/pm/pm-suggest-regions";
import {
  snapshotRegion,
  snapshotRegionPayload,
  pmPositionToSourceOffset,
  type SuggestPayloadDescriptor,
} from "../../src/editor/pm/pm-suggest-payload";
import { payloadFromDescriptor } from "../../src/editor/pm/pm-suggest-flush";
import { TABLE_AMBIGUOUS_ROW_REASON, TABLE_ROW_HAS_MARKER_REASON } from "../../src/editor/pm/pm-table-cell-text";
import type { Telemetry, WebTelemetryEvent, TagsFor } from "../../src/connection/telemetry";
import {
  blockContentRange,
  collectTextblocks,
  firstChipPos,
  posAtOffset,
  textLengthInRange,
} from "./suggest-capture-driver";

const schema = buildPmSchema();

function makeState(doc: PMNode): EditorState {
  return EditorState.create({ schema, doc, plugins: suggestCapturePlugins() });
}

function fixture(src: string): { parse: ParseResult; state: EditorState } {
  const parse = parseMarkdownToPm(src, schema);
  return { parse, state: makeState(parse.doc) };
}

function typeOver(state: EditorState, from: number, to: number, text: string): EditorState {
  const tr = buildTypeOverTr(state, from, to, text);
  if (tr === null) throw new Error("buildTypeOverTr returned null");
  return state.apply(tr);
}

function deleteRange(state: EditorState, from: number, to: number, dir: -1 | 1 = 1): EditorState {
  const tr = buildDeleteCaptureTr(state, from, to, dir);
  if (tr === null) throw new Error("buildDeleteCaptureTr returned null");
  return state.apply(tr);
}

/** The single pending region in `doc` — throws if there isn't exactly one (most fixtures below only ever produce one). */
function onlyRegion(doc: PMNode): PendingRegion {
  const regions = scanPendingRegions(doc);
  if (regions.length !== 1) {
    throw new Error(`onlyRegion: expected exactly 1 region, got ${regions.length}`);
  }
  return regions[0]!;
}

interface TelemetryCall<E extends WebTelemetryEvent = WebTelemetryEvent> {
  event: E;
  tags: TagsFor<E> | undefined;
}

function spyTelemetry(): { telemetry: Telemetry; calls: TelemetryCall[] } {
  const calls: TelemetryCall[] = [];
  return {
    telemetry: {
      emit(event, tags) {
        calls.push({ event, tags });
      },
    },
    calls,
  };
}

// A single, reusable @draftmesh comment marker fixture (recognized shape per
// md-to-pm.ts's DRAFTMESH_TOKEN check) — compact form, no interior spaces,
// matching the majority convention in md-to-pm-parser.test.ts.
const CHIP_MARKER = '<!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"hi"}}-->';

describe("snapshotRegionPayload — op inference", () => {
  it("pure insert -> op:insert, no del", () => {
    const { parse, state: state0 } = fixture("Hello world\n");
    const range = blockContentRange(state0.doc, 0);
    const pos = posAtOffset(state0.doc, range.from, range.to, 6); // right before "world"
    const state = typeOver(state0, pos, pos, "brave new ");

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse);
    expect(result).not.toBeNull();
    expect(result!.op).toBe("insert");
    expect(result!.blockFallback).toBe(false);
    expect(result!.replacement).toBe("brave new ");
    expect(result!.anchor).toBe("Hello "); // <= 32 preceding chars, block.from clamp not reached
    expect(result!.spliceByteOffset).toBe(6); // TAIL of the anchor === the insertion point
  });

  it("pure delete -> op:delete, no replacement field", () => {
    const { parse, state: state0 } = fixture("Hello world\n");
    const range = blockContentRange(state0.doc, 0);
    const from = posAtOffset(state0.doc, range.from, range.to, 0);
    const to = posAtOffset(state0.doc, range.from, range.to, 5); // "Hello"
    const state = deleteRange(state0, from, to);

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("delete");
    expect(result.anchor).toBe("Hello");
    expect(result.spliceByteOffset).toBe(5); // TAIL of "Hello" (occurrence start 0 + length 5)
    expect("replacement" in result).toBe(false);
  });

  it("both del+ins -> op:replace", () => {
    const { parse, state: state0 } = fixture("Hello world\n");
    const range = blockContentRange(state0.doc, 0);
    const from = posAtOffset(state0.doc, range.from, range.to, 6);
    const to = posAtOffset(state0.doc, range.from, range.to, 11); // "world"
    const state = typeOver(state0, from, to, "earth");

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("replace");
    expect(result.anchor).toBe("world");
    expect(result.replacement).toBe("earth");
  });

  it("interleaved del-A/ins-X/del-B/ins-Y -> replace{anchor:'AB', replacement:'XY'}", () => {
    const { parse, state: state0 } = fixture("AB\n");
    const range0 = blockContentRange(state0.doc, 0);
    const aPos = posAtOffset(state0.doc, range0.from, range0.to, 0);
    let state = typeOver(state0, aPos, aPos + 1, "X");

    // Doc is now "[del:A][ins:X]B" -- concatenated plain text (marks
    // ignored) is "A"+"X"+"B", so "B" sits at plain-text offset 2.
    const range1 = blockContentRange(state.doc, 0);
    const bPos = posAtOffset(state.doc, range1.from, range1.to, 2);
    state = typeOver(state, bPos, bPos + 1, "Y");

    const region = onlyRegion(state.doc);
    expect(region.segments.length).toBe(4);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("replace");
    expect(result.anchor).toBe("AB");
    expect(result.replacement).toBe("XY");
  });

  it("a region with neither del nor ins content (dissolved) -> null", () => {
    const { parse, state } = fixture("Hello\n");
    const dissolved: PendingRegion = { blockIndex: 0, from: 1, to: 1, segments: [] };
    expect(snapshotRegionPayload(state.doc, dissolved, parse)).toBeNull();
  });
});

describe("snapshotRegionPayload — fine-grained anchors with syntax context", () => {
  it("deleting 'ol' inside **bold** -> anchor 'ol' at its real (post-delimiter) offset", () => {
    const src = "This is **bold** text.\n";
    const { parse, state: state0 } = fixture(src);
    const blockSlice = parse.source.slice(parse.blocks[0]!.from, parse.blocks[0]!.to);
    expect(blockSlice).toBe("This is **bold** text.");

    // Concatenated plain text (marks ignored) is "This is bold text.";
    // "bold" starts at plain-text offset 8, "ol" is offset 9..11.
    const range = blockContentRange(state0.doc, 0);
    const from = posAtOffset(state0.doc, range.from, range.to, 9);
    const to = posAtOffset(state0.doc, range.from, range.to, 11);
    const state = deleteRange(state0, from, to);

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("delete");
    expect(result.anchor).toBe("ol");
    expect(result.blockFallback).toBe(false);
    // Real byte offset in blockSlice: "This is **b" = 11 chars, "ol" starts there.
    expect(blockSlice.indexOf("ol")).toBe(11);
    expect(result.spliceByteOffset).toBe(13); // TAIL: occurrence start 11 + "ol".length 2
  });

  // #1511: the host accepts a suggestion at the occurrence of its quote ending
  // nearest before the envelope it places after the paragraph, so a bare
  // `the` here was accepted at the THIRD one. The quote widens left until no
  // later occurrence in the block can win; its tail stays the edited one's.
  it("repeated substring ('the' x3) -> the SECOND 'the', widened past the third", () => {
    const src = "the cat and the dog and the bird\n";
    const { parse, state: state0 } = fixture(src);
    const firstIdx = src.indexOf("the");
    const secondIdx = src.indexOf("the", firstIdx + 1);
    const thirdIdx = src.indexOf("the", secondIdx + 1);
    expect(secondIdx).toBe(12);
    expect(thirdIdx).toBe(24);

    const range = blockContentRange(state0.doc, 0);
    const from = posAtOffset(state0.doc, range.from, range.to, secondIdx);
    const to = posAtOffset(state0.doc, range.from, range.to, secondIdx + 3);
    const state = deleteRange(state0, from, to);

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result).toEqual({ op: "replace", anchor: "cat and the", replacement: "cat and ", spliceByteOffset: secondIdx + 3, blockFallback: false });
  });

  // #1511 verify: in a list the host places the envelope inside the item that
  // holds the quote, so an occurrence in a LATER item never wins the accept,
  // and a quote widened across the item boundary would lose that placement.
  it("a word a later list item repeats stays the narrow in-item quote", () => {
    const src = "- x\n- the\n- the\n";
    const { parse, state: state0 } = fixture(src);
    const tb = collectTextblocks(state0.doc)[1]!;
    const state = typeOver(state0, tb.from, tb.to, "THE");
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    expect(result).toEqual({ op: "replace", anchor: "the", replacement: "THE", spliceByteOffset: 9, blockFallback: false });
  });

  it("an insert at the end of an item a later item repeats keeps its in-item anchor", () => {
    const line = "alpha beta gamma delta epsilon zeta";
    const src = `- x\n- ${line}\n- ${line}\n`;
    const { parse, state: state0 } = fixture(src);
    const tb = collectTextblocks(state0.doc)[1]!;
    const state = typeOver(state0, tb.to, tb.to, " end");
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    const tail = 6 + line.length;
    // The preceding window, unwidened: it never reaches back across the item's start.
    expect(result.op).toBe("insert");
    expect(result.spliceByteOffset).toBe(tail);
    expect(line.endsWith(result.anchor)).toBe(true);
  });

  it.each(["- x\n- the\n- the\n", "- x\n- the\n- y\n", "1. x\n2. the\n3. y\n"])(
    "an insert at the end of a short item never quotes the item before it: %j",
    (src) => {
      const { parse, state: state0 } = fixture(src);
      const tb = collectTextblocks(state0.doc)[1]!;
      const state = typeOver(state0, tb.to, tb.to, " end");
      const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
      // The item's own text, never its marker or the item before (the host
      // then places the envelope inside this item).
      expect(result).toEqual({ op: "insert", anchor: "the", replacement: " end", spliceByteOffset: src.indexOf("the") + 3, blockFallback: false });
    }
  );

  // #1514 verify: a last item with no newline after it gets no in-item
  // placement from the host (engine listMarkerPlacement is null there), so
  // the insert keeps the block's window, which is unique in the document,
  // rather than an in-item `the` the host's end-of-document path refuses.
  it.each([
    ["at the end", (tb: { from: number; to: number }) => tb.to, " end", "- the\n- the end"],
    ["at the start", (tb: { from: number; to: number }) => tb.from, "new ", "- the\n- new the"],
  ] as const)("an insert %s of a last item with no trailing newline uses the block's window", (_name, at, text, want) => {
    const src = "- the\n- the";
    const { parse, state: state0 } = fixture(src);
    const tb = collectTextblocks(state0.doc)[1]!;
    const state = typeOver(state0, at(tb), at(tb), text);
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    expect(result.blockFallback).toBe(false);
    const from = result.spliceByteOffset - result.anchor.length;
    expect(src.slice(from, result.spliceByteOffset)).toBe(result.anchor);
    // Unique in the document: the host's end-of-document path binds it.
    expect(src.indexOf(result.anchor)).toBe(src.lastIndexOf(result.anchor));
    const applied =
      result.op === "insert"
        ? src.slice(0, result.spliceByteOffset) + result.replacement + src.slice(result.spliceByteOffset)
        : src.slice(0, from) + result.replacement + src.slice(result.spliceByteOffset);
    expect(applied).toBe(want);
  });

  it("an insert at the start of an item's text anchors within that item", () => {
    const src = "- x\n- the\n- y\n";
    const { parse, state: state0 } = fixture(src);
    const tb = collectTextblocks(state0.doc)[1]!;
    const state = typeOver(state0, tb.from, tb.from, "new ");
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    const at = result.spliceByteOffset - result.anchor.length;
    expect(at).toBeGreaterThanOrEqual(src.indexOf("- the"));
    expect(result.spliceByteOffset).toBeLessThanOrEqual(src.indexOf("\n- y"));
  });

  it("a word its own item repeats later still widens, within that item", () => {
    const src = "- x\n- the cat and the dog\n- the\n";
    const { parse, state: state0 } = fixture(src);
    const tb = collectTextblocks(state0.doc)[1]!;
    const from = posAtOffset(state0.doc, tb.from, tb.to, 0);
    const state = typeOver(state0, from, from + 3, "THE");
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    const itemStart = src.indexOf("- the cat");
    expect(result.op).toBe("replace");
    expect(result.anchor).not.toBe("the");
    expect(result.anchor.includes("x")).toBe(false);
    expect(result.spliceByteOffset - result.anchor.length).toBeGreaterThanOrEqual(itemStart);
    expect(result.spliceByteOffset).toBeLessThanOrEqual(src.indexOf("\n- the\n"));
    // Applying it rewrites only the edited `the`.
    const at = result.spliceByteOffset - result.anchor.length;
    expect(src.slice(at, result.spliceByteOffset)).toBe(result.anchor);
    expect(src.slice(0, at) + result.replacement + src.slice(result.spliceByteOffset)).toBe("- x\n- THE cat and the dog\n- the\n");
  });
});

describe("snapshotRegionPayload — insert anchors", () => {
  it("mid-block: anchor is the (<=32-char) preceding source text, ending exactly at the insertion point", () => {
    const { parse, state: state0 } = fixture("Hello world\n");
    const range = blockContentRange(state0.doc, 0);
    const pos = posAtOffset(state0.doc, range.from, range.to, 11); // end of "Hello world"
    const state = typeOver(state0, pos, pos, "!");

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("insert");
    expect(result.anchor).toBe("Hello world");
    expect(result.spliceByteOffset).toBe(11); // TAIL of the anchor === the insertion point
    expect(result.replacement).toBe("!");
  });

  // Correction (Phase 2b): an insert whose PRECEDING window is empty no
  // longer emits `insert`/`anchor:""` (permanently un-acceptable — the
  // daemon orphans any accept whose stored anchor is ""). It now falls back
  // to the FOLLOWING window and emits `replace` instead, so accept still
  // yields "source with the typed text spliced at the caret point".

  it("block start: preceding window empty -> following-window replace", () => {
    const { parse, state: state0 } = fixture("Hello world\n\nSecond paragraph here.\n");
    const range = blockContentRange(state0.doc, 1); // second paragraph
    const pos = posAtOffset(state0.doc, range.from, range.to, 0);
    const state = typeOver(state0, pos, pos, "Note: ");

    const region = onlyRegion(state.doc);
    expect(region.blockIndex).toBe(1);
    const block = parse.blocks[1]!;
    const blockSlice = parse.source.slice(block.from, block.to);
    expect(blockSlice).toBe("Second paragraph here.");
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("replace");
    expect(result.anchor).toBe(blockSlice); // <=32 chars, whole block follows the insertion point
    expect(result.replacement).toBe(`Note: ${blockSlice}`);
    expect(result.spliceByteOffset).toBe(block.to); // TAIL of the following-window anchor
  });

  it("doc start: preceding window empty -> following-window replace", () => {
    const { parse, state: state0 } = fixture("Hello world\n");
    const range = blockContentRange(state0.doc, 0);
    const pos = posAtOffset(state0.doc, range.from, range.to, 0);
    const state = typeOver(state0, pos, pos, "Note: ");

    const region = onlyRegion(state.doc);
    const block = parse.blocks[0]!;
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("replace");
    expect(result.anchor).toBe("Hello world");
    expect(result.replacement).toBe("Note: Hello world");
    expect(result.spliceByteOffset).toBe(block.to);
  });

  // #630: before the fix the insertion point of a nested paragraph's start
  // was the BLOCK's first byte, so the typed text landed ahead of the list
  // marker (or the whole earlier item) on accept.
  it("start of a later list item: inserts after that item's marker, not at the list's first byte", () => {
    const { parse, state: state0 } = fixture("- alpha\n- beta\n");
    const beta = collectTextblocks(state0.doc)[1]!;
    const state = typeOver(state0, beta.from, beta.from, "New ");

    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    // #1511 verify: the anchor stays inside the item's text (a preceding
    // window would reach back past the marker into the item before), so the
    // insert takes the following window.
    expect(result).toEqual({
      op: "replace",
      anchor: "beta",
      replacement: "New beta",
      spliceByteOffset: 14,
      blockFallback: false,
    });
  });

  it("start of a blockquote's paragraph: inserts after the `> `", () => {
    const { parse, state: state0 } = fixture("> quoted line\n");
    const para = collectTextblocks(state0.doc)[0]!;
    const state = typeOver(state0, para.from, para.from, "New ");

    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    expect(result).toEqual({ op: "insert", anchor: "> ", replacement: "New ", spliceByteOffset: 2, blockFallback: false });
  });

  it(">32-char preceding prefix truncates to exactly the last 32 characters", () => {
    // One 78-char word: longer than the #1156 grow cap (64), so the window keeps its
    // fixed 32-char cut (a shorter one-word window grows to the whole word instead).
    const prefix = "abcdefghijklmnopqrstuvwxyz".repeat(3);
    const src = `${prefix}\n`;
    const { parse, state: state0 } = fixture(src);
    const range = blockContentRange(state0.doc, 0);
    const pos = posAtOffset(state0.doc, range.from, range.to, prefix.length);
    const state = typeOver(state0, pos, pos, "!");

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("insert"); // preceding window non-empty here, ordinary insert path
    expect(result.anchor.length).toBe(32);
    expect(result.anchor).toBe(prefix.slice(prefix.length - 32));
    expect(result.spliceByteOffset).toBe(prefix.length); // TAIL === the insertion point
  });

  it(">32-char following suffix truncates to exactly the first 32 characters (following-window replace)", () => {
    // One 78-char word: longer than the #1156 grow cap (64), so the window keeps its
    // fixed 32-char cut (a shorter one-word window grows to the whole word instead).
    // A suffix that does not repeat that cut later in the block: #1511 widens one that does.
    const suffix = "abcdefghijklmnopqrstuvwxyz".repeat(3).toUpperCase().slice(0, 26) + "0123456789".repeat(5) + "!?";
    expect(suffix.length).toBe(78);
    const src = `${suffix}\n`;
    const { parse, state: state0 } = fixture(src);
    const range = blockContentRange(state0.doc, 0);
    const pos = posAtOffset(state0.doc, range.from, range.to, 0); // doc/block start -> preceding window empty
    const state = typeOver(state0, pos, pos, "!");

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("replace");
    expect(result.anchor.length).toBe(32);
    expect(result.anchor).toBe(suffix.slice(0, 32));
    expect(result.replacement).toBe(`!${suffix.slice(0, 32)}`);
    expect(result.spliceByteOffset).toBe(32); // TAIL of the following-window anchor
  });

  it("#1511: a following window its block repeats later widens to the whole word", () => {
    // The first 32 characters of the alphabet run occur again from offset 26, where
    // the host would accept a 32-char quote: the window grows right instead.
    const suffix = "abcdefghijklmnopqrstuvwxyz".repeat(3);
    const src = `${suffix}\n`;
    const { parse, state: state0 } = fixture(src);
    const range = blockContentRange(state0.doc, 0);
    const pos = posAtOffset(state0.doc, range.from, range.to, 0); // doc/block start -> preceding window empty
    const state = typeOver(state0, pos, pos, "!");

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result).toEqual({ op: "replace", anchor: suffix, replacement: `!${suffix}`, spliceByteOffset: 78, blockFallback: false });
  });

  it("insert immediately after an inline marker chip with prose following -> following-window replace (no marker bytes)", () => {
    const src = `Hello ${CHIP_MARKER} world.\n`;
    const { parse, state: state0 } = fixture(src);
    const blockSlice = parse.source.slice(parse.blocks[0]!.from, parse.blocks[0]!.to);
    expect(blockSlice).toContain(CHIP_MARKER);

    // Insert right after the chip atom itself (nodeSize 1).
    const range = blockContentRange(state0.doc, 0);
    const chipPos = firstChipPos(state0.doc, range.from, range.to);
    const pos = chipPos + 1;
    const state = typeOver(state0, pos, pos, "X");

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    // Insertion point is exactly the marker's own end; the PRECEDING window
    // shrinks to "" (the chip fills it), but " world." follows within the
    // same block, so this takes the following-window replace path.
    const insertionPoint = blockSlice.indexOf(CHIP_MARKER) + CHIP_MARKER.length;
    expect(result.op).toBe("replace");
    expect(result.anchor).toBe(" world.");
    expect(result.replacement).toBe("X world.");
    expect(result.spliceByteOffset).toBe(insertionPoint + " world.".length);
  });

  it("insert after a standalone marker that fills the WHOLE block -> last-resort insert, anchor ''", () => {
    // The marker is the block's entire content: nothing precedes the
    // insertion point (chip fills the preceding window) AND nothing follows
    // it (the chip is also the last thing in the block) — the one corner
    // where NEITHER window has any text. KNOWN V1 LIMITATION: the daemon
    // unconditionally orphans an accept whose stored anchor is "" (see
    // pm-suggest-payload-daemon.test.ts's pinned orphan case for the real
    // daemon behavior); fixing it would require a daemon change, out of
    // scope here.
    const src = `${CHIP_MARKER}\n`;
    const { parse, state: state0 } = fixture(src);
    expect(parse.blocks[0]!.editable).toBe(true); // standalone marker block, converted (not opaque)
    const block = parse.blocks[0]!;
    const blockSlice = parse.source.slice(block.from, block.to);
    expect(blockSlice).toBe(CHIP_MARKER); // chip is the ENTIRE block

    const range = blockContentRange(state0.doc, 0);
    const chipPos = firstChipPos(state0.doc, range.from, range.to);
    const pos = chipPos + 1;
    const state = typeOver(state0, pos, pos, "!");

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("insert");
    expect(result.anchor).toBe("");
    expect(result.replacement).toBe("!");
    expect(result.spliceByteOffset).toBe(block.to); // insertion point === block.to here
  });
});

// Issue #1156: the insert anchor window's far edge snaps to a word boundary,
// so the card never shows a stored anchor like "uggestion shows who proposed it.".
describe("snapshotRegionPayload — insert anchor word-boundary snap (#1156)", () => {
  /** Type `text` at the very end of the `index`-th textblock and snapshot the one region. */
  function insertAtTextblockEnd(src: string, index: number, text: string) {
    const { parse, state: state0 } = fixture(src);
    const tb = collectTextblocks(state0.doc)[index]!;
    const state = typeOver(state0, tb.to, tb.to, text);
    return { parse, result: snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)! };
  }

  /** Type `text` at the very start of the `index`-th textblock (empty preceding window -> forward variant). */
  function insertAtTextblockStart(src: string, index: number, text: string) {
    const { parse, state: state0 } = fixture(src);
    const tb = collectTextblocks(state0.doc)[index]!;
    const state = typeOver(state0, tb.from, tb.from, text);
    return { parse, result: snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)! };
  }

  it("the issue's case: a mid-word start is snapped past the partial word", () => {
    const src = "1. Suggest mode is on.\n2. A suggestion shows who proposed it.\n";
    const { result } = insertAtTextblockEnd(src, 1, " Always.");
    const ip = src.indexOf(" proposed it.") + " proposed it.".length;
    // Today's 32-char window would have been "uggestion shows who proposed it.".
    expect(src.slice(ip - 32, ip)).toBe("uggestion shows who proposed it.");
    expect(result).toEqual({
      op: "insert",
      anchor: "shows who proposed it.",
      replacement: " Always.",
      spliceByteOffset: ip,
      blockFallback: false,
    });
  });

  it("a window that already starts on a word boundary is unchanged", () => {
    const src = "Intro text, and the tail is right here, exactly ok.\n";
    const { result } = insertAtTextblockEnd(src, 0, "!");
    const ip = src.indexOf("\n");
    // The window's first char is whitespace -> already a boundary, kept verbatim.
    expect(src.slice(ip - 32, ip)).toBe(" tail is right here, exactly ok.");
    expect(result.anchor).toBe(" tail is right here, exactly ok.");
    expect(result.spliceByteOffset).toBe(ip);
  });

  it("snapping that would lose uniqueness grows outward to the cut word's start instead", () => {
    const src = "Alpha shows who proposed it.\n\nA suggestion shows who proposed it.\n";
    const { result } = insertAtTextblockEnd(src, 1, " Always.");
    const ip = src.lastIndexOf("\n");
    // Raw "uggestion shows who proposed it." is unique; "shows who proposed it." is not.
    expect(src.split("uggestion shows who proposed it.").length - 1).toBe(1);
    expect(src.split("shows who proposed it.").length - 1).toBe(2);
    expect(result.op).toBe("insert");
    expect(result.anchor).toBe("suggestion shows who proposed it.");
    expect(result.anchor.length).toBe(33); // grew past INSERT_ANCHOR_MAX_CHARS to stay unique
    expect(result.spliceByteOffset).toBe(ip);
  });

  it("when no growth within the cap is unique, today's 32-char window is kept", () => {
    const longWord = "Pneumonoultramicroscopicsilicovolcanoconiosis-variant"; // 53 chars
    const src = `Other shows who proposed it.\n\n${longWord} shows who proposed it.\n`;
    const { result } = insertAtTextblockEnd(src, 1, "!");
    const ip = src.lastIndexOf("\n");
    // The cut word starts more than INSERT_ANCHOR_GROW_MAX_CHARS (64) before the insertion point.
    expect(ip - src.indexOf(longWord)).toBeGreaterThan(64);
    expect(result.anchor).toBe(src.slice(ip - 32, ip));
    expect(result.spliceByteOffset).toBe(ip);
  });

  it("marker-region shrink is unchanged: a window that starts at a marker's end is NOT snapped", () => {
    const src = `Lead ${CHIP_MARKER}tailword more\n`;
    const { result } = insertAtTextblockEnd(src, 0, "!");
    const ip = src.indexOf("\n");
    // The shrink leaves the window starting exactly at the marker's end; "tailword" is whole.
    expect(result).toEqual({
      op: "insert",
      anchor: "tailword more",
      replacement: "!",
      spliceByteOffset: ip,
      blockFallback: false,
    });
  });

  it("a surrogate pair at the kept window's edge is never split", () => {
    // One 81-unit "word" (longer than the 64 grow cap); 81 - 32 = 49 is a low surrogate.
    const src = `${"\u{1F600}".repeat(40)}x\n`;
    const { result } = insertAtTextblockEnd(src, 0, "!");
    const ip = src.indexOf("\n");
    expect(ip).toBe(81);
    expect(result.op).toBe("insert");
    expect(result.anchor).toBe(src.slice(50, 81)); // moved one unit inward, off the half pair
    expect(result.anchor.codePointAt(0)).toBe(0x1f600);
    expect(result.spliceByteOffset).toBe(ip);
  });

  it("a one-word window whose word fits the grow cap grows to the word's start (backward)", () => {
    const word = "Pneumonoultramicroscopicsilicovolcanoconiosis"; // 45 chars, no boundary in a 32 window
    const src = `Lead ${word}\n`;
    const { result } = insertAtTextblockEnd(src, 0, "!");
    const ip = src.indexOf("\n");
    expect(src.slice(ip - 32, ip)).toBe("microscopicsilicovolcanoconiosis");
    expect(result.op).toBe("insert");
    expect(result.anchor).toBe(word);
    expect(result.spliceByteOffset).toBe(ip);
  });

  it("forward variant: a one-word window whose word fits the grow cap grows to the word's end", () => {
    const src = "Pneumonoultramicroscopicsilicovolcanoconiosis is long.\n";
    const { result } = insertAtTextblockStart(src, 0, "A ");
    expect(src.slice(0, 32)).toBe("Pneumonoultramicroscopicsilicovo");
    expect(result).toEqual({
      op: "replace",
      anchor: "Pneumonoultramicroscopicsilicovolcanoconiosis",
      replacement: "A Pneumonoultramicroscopicsilicovolcanoconiosis",
      spliceByteOffset: "Pneumonoultramicroscopicsilicovolcanoconiosis".length,
      blockFallback: false,
    });
  });

  it("forward variant: a mid-word end is snapped back past the partial word", () => {
    const src = "Intro.\n\nThe suggestion shows who proposed it, then more.\n";
    const { result } = insertAtTextblockStart(src, 1, "Note: ");
    const ip = src.indexOf("The suggestion");
    expect(src.slice(ip, ip + 32)).toBe("The suggestion shows who propose");
    expect(result).toEqual({
      op: "replace",
      anchor: "The suggestion shows who",
      replacement: "Note: The suggestion shows who",
      spliceByteOffset: ip + "The suggestion shows who".length,
      blockFallback: false,
    });
  });

  it("forward variant: snapping that would lose uniqueness grows forward to the cut word's end", () => {
    const src = "See The suggestion shows who.\n\nThe suggestion shows who proposed it, then more.\n";
    const { result } = insertAtTextblockStart(src, 1, "Note: ");
    const ip = src.lastIndexOf("The suggestion");
    expect(result.op).toBe("replace");
    expect(result.anchor).toBe("The suggestion shows who proposed");
    expect(result.replacement).toBe("Note: The suggestion shows who proposed");
    expect(result.spliceByteOffset).toBe(ip + result.anchor.length);
  });
});

describe("snapshotRegionPayload — block fallback", () => {
  it("delete crossing a **bold** closing delimiter -> whole-block replace (op replace on the wire), telemetry op:replace", () => {
    const src = "**bold** word.\n";
    const { parse, state: state0 } = fixture(src);
    const block = parse.blocks[0]!;
    const blockSlice = parse.source.slice(block.from, block.to);
    expect(blockSlice).toBe("**bold** word.");

    // Concatenated plain text is "bold word."; deleting offsets 0..6 is
    // "bold w" -- crosses the closing "**" (real bytes are "bold** w").
    const range = blockContentRange(state0.doc, 0);
    const from = posAtOffset(state0.doc, range.from, range.to, 0);
    const to = posAtOffset(state0.doc, range.from, range.to, 6);
    const state = deleteRange(state0, from, to);

    const region = onlyRegion(state.doc);
    expect(region.segments.map((s) => s.text).join("")).toBe("bold w");
    expect(blockSlice.includes("bold w")).toBe(false); // confirms the fallback trigger

    const { telemetry, calls } = spyTelemetry();
    const result = snapshotRegionPayload(state.doc, region, parse, telemetry)!;
    // #1458 verify: a whole-block fallback is a `replace` even for a delete:
    // the wire drops a `delete`'s replacement, so accepting a `delete` here
    // removed the whole block.
    expect(result.op).toBe("replace");
    expect(result.blockFallback).toBe(true);
    expect(result.anchor).toBe(blockSlice);
    expect(result.spliceByteOffset).toBe(block.to); // TAIL of the whole-block anchor
    // "bold w" removed from "bold word." leaves "ord."; no bold mark
    // survives (the entire bold-marked leaf was deleted).
    expect(result.replacement).toBe("ord.");
    expect(payloadFromDescriptor(result)).toEqual({ op: "replace", replacement: "ord." });
    expect(calls).toEqual([{ event: "web.suggest.block_fallback", tags: { op: "replace" } }]);
  });

  it("replace crossing a **bold** boundary -> telemetry op:replace", () => {
    const src = "**bold** word.\n";
    const { parse, state: state0 } = fixture(src);
    const range = blockContentRange(state0.doc, 0);
    const from = posAtOffset(state0.doc, range.from, range.to, 0);
    const to = posAtOffset(state0.doc, range.from, range.to, 6); // "bold w"
    const state = typeOver(state0, from, to, "BOLD W");

    const region = onlyRegion(state.doc);
    const { telemetry, calls } = spyTelemetry();
    const result = snapshotRegionPayload(state.doc, region, parse, telemetry)!;
    expect(result.op).toBe("replace");
    expect(result.blockFallback).toBe(true);
    // Deleting "bold w" removes the entire bold-marked leaf plus the
    // leading " w" of " word."; the ins text "BOLD W" (unmarked) lands
    // right after it, followed by the surviving "ord." tail.
    expect(result.replacement).toBe("BOLD Word.");
    expect(calls).toEqual([{ event: "web.suggest.block_fallback", tags: { op: "replace" } }]);
  });

  it("#1466: a fallback in a block holding a chip quotes only the changed span (never the chip) and reverts an UNRELATED pending insert elsewhere in the same block", () => {
    const src = `**bold** middle ${CHIP_MARKER} tail.\n`;
    const { parse, state: state0 } = fixture(src);
    const block = parse.blocks[0]!;
    const blockSlice = parse.source.slice(block.from, block.to);

    // Region A (snapshotted): delete crossing the bold boundary, "bold m"
    // ("bold" + leading " m" of " middle ").
    const rangeA = blockContentRange(state0.doc, 0);
    const fromA = posAtOffset(state0.doc, rangeA.from, rangeA.to, 0);
    const toA = posAtOffset(state0.doc, rangeA.from, rangeA.to, 6);
    let state = deleteRange(state0, fromA, toA);

    // Region B (NOT snapshotted): an unrelated insert appended after "tail.".
    const rangeB = blockContentRange(state.doc, 0);
    const tailLen = textLengthInRange(state.doc, rangeB.from, rangeB.to);
    const tailPos = posAtOffset(state.doc, rangeB.from, rangeB.to, tailLen);
    state = typeOver(state, tailPos, tailPos, "!!");

    const regions = scanPendingRegions(state.doc);
    expect(regions.length).toBe(2);
    const regionA = regions.find((r) => r.segments.some((s) => s.kind === "del"))!;
    expect(regionA).toBeDefined();

    const { telemetry, calls } = spyTelemetry();
    const result = snapshotRegionPayload(state.doc, regionA, parse, telemetry)!;
    // #1466: the whole-block quote would hold the chip's `-->`, which the host
    // refuses, so the fallback takes the minimal changed span instead: a
    // delete of "**bold** m" (the `**` delimiters snapped in whole). Accepting
    // it leaves "iddle <chip> tail." — the chip's bytes untouched, and the
    // unrelated "!!" insert (region B) not carried.
    expect(blockSlice).toContain(CHIP_MARKER);
    expect(result.blockFallback).toBe(false);
    expect(result).toEqual({ op: "delete", anchor: "**bold** m", spliceByteOffset: 10, blockFallback: false });
    expect(calls).toEqual([]);
    const accepted =
      parse.source.slice(0, result.spliceByteOffset - result.anchor.length) + parse.source.slice(result.spliceByteOffset);
    expect(accepted).toBe(`iddle ${CHIP_MARKER} tail.\n`);
  });
});

describe("snapshotRegionPayload — determinism", () => {
  it("same (doc, region, parse) twice -> deep-equal descriptors", () => {
    const { parse, state: state0 } = fixture("Hello world\n");
    const range = blockContentRange(state0.doc, 0);
    const from = posAtOffset(state0.doc, range.from, range.to, 6);
    const to = posAtOffset(state0.doc, range.from, range.to, 11);
    const state = typeOver(state0, from, to, "earth");
    const region = onlyRegion(state.doc);

    const r1 = snapshotRegionPayload(state.doc, region, parse);
    const r2 = snapshotRegionPayload(state.doc, region, parse);
    expect(r1).toEqual(r2);
  });
});

describe("snapshotRegionPayload — whitespace-only content", () => {
  it("deleting a single space -> delete op, anchor ' '", () => {
    const { parse, state: state0 } = fixture("a b\n");
    const range = blockContentRange(state0.doc, 0);
    const from = posAtOffset(state0.doc, range.from, range.to, 1);
    const to = posAtOffset(state0.doc, range.from, range.to, 2);
    const state = deleteRange(state0, from, to);

    const region = onlyRegion(state.doc);
    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.op).toBe("delete");
    expect(result.anchor).toBe(" ");
  });
});

describe("pmPositionToSourceOffset", () => {
  it("a position in a plain block resolves exactly", () => {
    const { parse, state } = fixture("Hello world\n");
    const range = blockContentRange(state.doc, 0);
    const pos = posAtOffset(state.doc, range.from, range.to, 6);
    const located = pmPositionToSourceOffset(state.doc, pos, parse);
    expect(located).toEqual({ offset: 6, blockIndex: 0 });
  });

  it("a position strictly inside a **bold** run resolves to its real (post-delimiter) offset", () => {
    const src = "This is **bold** text.\n";
    const { parse, state } = fixture(src);
    const range = blockContentRange(state.doc, 0);
    // Concatenated plain text is "This is bold text."; "bold" starts at
    // plain-text offset 8, so offset 9 is right after "b" inside "bold".
    const pos = posAtOffset(state.doc, range.from, range.to, 9);
    const located = pmPositionToSourceOffset(state.doc, pos, parse);
    const blockSlice = parse.source.slice(parse.blocks[0]!.from, parse.blocks[0]!.to);
    // Real bytes: "This is **bold** text." -- "**" precedes "bold", so the
    // word itself starts at index 10 (not 8): right after "b" is index 11.
    expect(blockSlice.indexOf("bold")).toBe(10);
    expect(located).toEqual({ offset: 11, blockIndex: 0 });
  });

  it("a position immediately after a marker chip resolves to the marker's real end offset", () => {
    const src = `Hello ${CHIP_MARKER} world.\n`;
    const { parse, state } = fixture(src);
    const range = blockContentRange(state.doc, 0);
    const chipPos = firstChipPos(state.doc, range.from, range.to);
    const pos = chipPos + 1; // right after the chip atom
    const located = pmPositionToSourceOffset(state.doc, pos, parse);
    const blockSlice = parse.source.slice(parse.blocks[0]!.from, parse.blocks[0]!.to);
    const expected = blockSlice.indexOf(CHIP_MARKER) + CHIP_MARKER.length;
    expect(located).toEqual({ offset: expected, blockIndex: 0 });
  });

  it("a position inside a list item's own text resolves correctly", () => {
    const src = "- alpha\n- beta\n- gamma\n";
    const { parse, state } = fixture(src);
    const block = parse.blocks[0]!;
    const blockSlice = parse.source.slice(block.from, block.to);
    expect(blockSlice).toBe(src.slice(0, -1));

    // Locate the "beta" list item's own paragraph content range within the doc tree.
    const list = state.doc.child(0);
    let betaFrom = -1;
    let acc = 1; // position at doc.child(0)'s own content start
    list.forEach((item, offset) => {
      const itemPos = acc + offset;
      const para = item.firstChild!;
      if (para.textContent === "beta") betaFrom = itemPos + 2; // +1 into listItem, +1 into paragraph
    });
    expect(betaFrom).toBeGreaterThan(0);
    const pos = betaFrom + 2; // inside "beta", after "be"

    const located = pmPositionToSourceOffset(state.doc, pos, parse);
    const expectedOffset = blockSlice.indexOf("beta") + 2;
    expect(located).toEqual({ offset: expectedOffset, blockIndex: 0 });
  });

  it("#630: the very start of a nested paragraph resolves past its container syntax", () => {
    const cases: ReadonlyArray<readonly [string, number, number]> = [
      ["> quoted line\n", 0, 2],
      ["- alpha\n- beta\n", 1, 10],
      ["> - item\n", 0, 4],
      ["# Title\n", 0, 2],
    ];
    for (const [src, index, expected] of cases) {
      const { parse, state } = fixture(src);
      const tb = collectTextblocks(state.doc)[index]!;
      expect(pmPositionToSourceOffset(state.doc, tb.from, parse), src).toEqual({ offset: expected, blockIndex: 0 });
    }
  });

  it("a position inside an island (opaqueBlock) is unmappable -> null", () => {
    const src = "<div>\ncode here\n</div>\n";
    const { parse, state } = fixture(src);
    expect(parse.blocks[0]!.editable).toBe(false);
    const located = pmPositionToSourceOffset(state.doc, 1, parse);
    expect(located).toBeNull();
  });
});

describe("snapshotRegionPayload — block fallback over a paragraph holding an image (#170)", () => {
  // The block-fallback branch is the ONE place a marker's bytes are GENERATED
  // from the PM doc (`applyRegion` -> Transform -> `serializeBlockNode`) rather
  // than sliced out of the source. Everywhere else an anchor is verbatim source
  // bytes. So it is the one path where a mishandled image node would put a
  // replacement into a real marker that, once accepted, deletes the picture
  // from the file. Before #170 this was unreachable — an image paragraph was
  // always an island and `computeOffset` bailed at its `!block.editable` guard.
  it("regenerates the block with the image's source span intact", () => {
    const src = "**bold** word ![Logo](img/logo.png) tail\n";
    const { parse, state: state0 } = fixture(src);
    const block = parse.blocks[0]!;
    const blockSlice = parse.source.slice(block.from, block.to);
    expect(parse.blocks[0]!.editable).toBe(true);

    // Delete "bold w" — crosses the closing "**", so the deleted text does not
    // occur verbatim in the source slice and the fine-grained path cannot
    // anchor it.
    const range = blockContentRange(state0.doc, 0);
    const from = posAtOffset(state0.doc, range.from, range.to, 0);
    const to = posAtOffset(state0.doc, range.from, range.to, 6);
    const state = deleteRange(state0, from, to);

    const region = onlyRegion(state.doc);
    expect(blockSlice.includes(region.segments.map((s) => s.text).join(""))).toBe(false);

    const result = snapshotRegionPayload(state.doc, region, parse)!;
    expect(result.blockFallback).toBe(true);
    expect(result.anchor).toBe(blockSlice);
    // THE assertion: accepting this card splices `replacement` over the whole
    // block, so the image's verbatim source span has to survive the round trip
    // through the Transform and back out of the serializer.
    expect(result.replacement).toBe("ord ![Logo](img/logo.png) tail");
  });

  it("a type-over that sweeps ACROSS the image never deletes it", () => {
    // pm-suggest-capture classifies an inline atom as `"atom"` and never
    // generates a delete or a mark op for it, so the image survives the
    // capture walk itself; this pins that the regenerated block agrees.
    const src = "**bold** word ![Logo](img/logo.png) tail\n";
    const { parse, state: state0 } = fixture(src);
    const range = blockContentRange(state0.doc, 0);
    const from = posAtOffset(state0.doc, range.from, range.to, 0);
    const state = typeOver(state0, from, range.to, "REPLACED");

    for (const region of scanPendingRegions(state.doc)) {
      const result = snapshotRegionPayload(state.doc, region, parse);
      if (result === null || !result.blockFallback) continue;
      expect(result.replacement).toContain("![Logo](img/logo.png)");
    }
    // And whatever the capture did, the image node itself is still in the doc.
    let images = 0;
    state.doc.descendants((n) => {
      if (n.type.name === "image") images++;
      return true;
    });
    expect(images).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// #1172 Unit 5 (spec D10, invariant 11): a type-over inside an editable table
// cell is anchored by the table-safe rule — the typed-over text when it
// occurs once in the table, else the cell's content, else the row line —
// and never as a whole-table replace. When the row line repeats too, the
// flush is refused with the D3 reason and the pending marks stay.
// ---------------------------------------------------------------------------

const REQ_TABLE = [
  "# Requirements",
  "",
  "Yes, prose says Yes too.",
  "",
  "| ID | Requirement | Status |",
  "| --- | --- | --- |",
  "| R1 | Export keeps the record | Yes |",
  "| R2 | Guest links expire | No |",
  "| R3 | Tables can be redlined | Yes |",
  "",
  "After.",
  "",
].join("\n");

/** The content range of cell (row, column) of the `nth` table node in `doc` (row 0 = header). */
function cellRange(doc: PMNode, row: number, column: number, nth = 0): { from: number; to: number } {
  let seen = 0;
  let found: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.type.name !== "table") return true;
    if (seen++ !== nth) return false;
    let at = pos + 1;
    for (let r = 0; r < row; r++) at += node.child(r).nodeSize;
    at += 1;
    for (let c = 0; c < column; c++) at += node.child(row).child(c).nodeSize;
    found = { from: at + 1, to: at + 1 + node.child(row).child(column).content.size };
    return false;
  });
  if (found === null) throw new Error(`no table #${nth}`);
  return found;
}

/** Type `text` over the plain-text [offset, offset + length) of the cell, from the parse's own doc. */
function typeInCell(
  src: string,
  cell: { row: number; column: number },
  offset: number,
  length: number,
  text: string
): { parse: ParseResult; state: EditorState } {
  const { parse, state: state0 } = fixture(src);
  const range = cellRange(state0.doc, cell.row, cell.column);
  const from = posAtOffset(state0.doc, range.from, range.to, offset);
  const to = posAtOffset(state0.doc, range.from, range.to, offset + length);
  return { parse, state: typeOver(state0, from, to, text) };
}

/** The source after Accept splices `d` at its anchor (the TAIL convention). */
function spliced(src: string, d: SuggestPayloadDescriptor): string {
  return src.slice(0, d.spliceByteOffset - d.anchor.length) + (d.replacement ?? "") + src.slice(d.spliceByteOffset);
}

/** After the splice, the table at `blockIndex` is still an editable table of the same row count. */
function expectTableKept(src: string, d: SuggestPayloadDescriptor, blockIndex: number): void {
  const before = parseMarkdownToPm(src, schema);
  const after = parseMarkdownToPm(spliced(src, d), schema);
  const block = after.blocks[blockIndex];
  expect(block?.kind, `after splice:\n${spliced(src, d)}`).toBe("Table");
  expect(block?.editable).toBe(true);
  expect(after.doc.child(blockIndex).childCount).toBe(before.doc.child(blockIndex).childCount);
}

describe("snapshotRegion — a type-over inside an editable table cell (#1172 Unit 5)", () => {
  it("projects the table as a table node under suggest capture, its cells textblocks the capture can type in", () => {
    const { parse, state } = fixture(REQ_TABLE);
    expect(parse.blocks.find((b) => b.kind === "Table")?.editable).toBe(true);
    expect(state.doc.child(2).type.name).toBe("table");
  });

  it("rule 1: typed-over text that occurs once in the table is the quote; the replacement is the typed text", () => {
    const { parse, state } = typeInCell(REQ_TABLE, { row: 2, column: 1 }, "Guest links ".length, "expire".length, "lapse");
    const { telemetry, calls } = spyTelemetry();
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse, telemetry)!;
    expect(result).toEqual({
      op: "replace",
      anchor: "expire",
      replacement: "lapse",
      spliceByteOffset: REQ_TABLE.indexOf("expire") + "expire".length,
      blockFallback: false,
      tableRule: "selection",
    });
    expect(calls).toEqual([{ event: "web.suggest.table_anchor", tags: { rule: "selection" } }]);
  });

  it("a plain delete in a cell is a delete of that quote", () => {
    const { parse, state } = typeInCell(REQ_TABLE, { row: 2, column: 1 }, "Guest links ".length, "expire".length, "");
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    expect(result.op).toBe("delete");
    expect(result.anchor).toBe("expire");
    expect("replacement" in result).toBe(false);
    expect(result.tableRule).toBe("selection");
  });

  it("rule 3: a value that repeats in the table (not counting the prose above it) widens to the row line, and the replacement rewrites only that cell", () => {
    const { parse, state } = typeInCell(REQ_TABLE, { row: 3, column: 2 }, 0, "Yes".length, "Partly");
    const { telemetry, calls } = spyTelemetry();
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse, telemetry)!;
    const row = "| R3 | Tables can be redlined | Yes |";
    expect(result).toEqual({
      op: "replace",
      anchor: row,
      replacement: "| R3 | Tables can be redlined | Partly |",
      spliceByteOffset: REQ_TABLE.indexOf(row) + row.length,
      blockFallback: false,
      tableRule: "row",
    });
    expect(calls).toEqual([{ event: "web.suggest.table_anchor", tags: { rule: "row" } }]);
  });

  it("rule 2: a pure insert takes the cell's content as the quote, never a window that crosses pipes", () => {
    const cell = "Export keeps the record";
    const { parse, state } = typeInCell(REQ_TABLE, { row: 1, column: 1 }, cell.length, 0, "!");
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    expect(result).toEqual({
      op: "replace",
      anchor: cell,
      replacement: "Export keeps the record!",
      spliceByteOffset: REQ_TABLE.indexOf(cell) + cell.length,
      blockFallback: false,
      tableRule: "cell",
    });
  });

  it("rule 2: typed-over text that repeats in its cell takes the cell's content, written by the serializer", () => {
    const src = "| Word | Note |\n| --- | --- |\n| **bold** word | x |\n";
    // Deleting "bold w" crosses the closing `**`, so it never occurs in the
    // cell's bytes: the cell's content is the quote and the serializer writes
    // what is left.
    const { parse, state } = typeInCell(src, { row: 1, column: 0 }, 0, "bold w".length, "");
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    expect(result).toEqual({
      op: "replace",
      anchor: "**bold** word",
      replacement: "ord",
      spliceByteOffset: src.indexOf("**bold** word") + "**bold** word".length,
      blockFallback: false,
      tableRule: "cell",
    });
  });

  it("clearing a whole unique cell is a delete of its content", () => {
    const cell = "Export keeps the record";
    const { parse, state } = typeInCell(REQ_TABLE, { row: 1, column: 1 }, 0, cell.length, "");
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    expect(result.op).toBe("delete");
    expect(result.anchor).toBe(cell);
    expect(result.tableRule).toBe("selection");
  });

  it("a typed pipe is written `\\|`, and a `\\|` in the cell is quoted as its bytes", () => {
    const src = "| Key | Value |\n| --- | --- |\n| a\\|b | No |\n";
    // Typing over the status cell: the typed pipe cannot split the cell.
    let r = typeInCell(src, { row: 1, column: 1 }, 0, "No".length, "A|B");
    let result = snapshotRegionPayload(r.state.doc, onlyRegion(r.state.doc), r.parse)!;
    expect(result.anchor).toBe("No");
    expect(result.replacement).toBe("A\\|B");
    // Typing over the escaped-pipe cell: the PM text "a|b" is the source "a\|b".
    r = typeInCell(src, { row: 1, column: 0 }, 0, "a|b".length, "c");
    result = snapshotRegionPayload(r.state.doc, onlyRegion(r.state.doc), r.parse)!;
    expect(result.anchor).toBe("a\\|b");
    expect(result.spliceByteOffset).toBe(src.indexOf("a\\|b") + "a\\|b".length);
    expect(result.replacement).toBe("c");
  });

  it("a header cell takes the header row's line (line 0), never the delimiter row", () => {
    const src = "| Done | Note |\n| --- | --- |\n| Done | x |\n";
    const { parse, state } = typeInCell(src, { row: 0, column: 0 }, 0, "Done".length, "Status");
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    expect(result).toEqual({
      op: "replace",
      anchor: "| Done | Note |",
      replacement: "| Status | Note |",
      spliceByteOffset: "| Done | Note |".length,
      blockFallback: false,
      tableRule: "row",
    });
  });

  it("CRLF rows: the quote and the replacement carry no `\\r`", () => {
    const src = "| ID | Done |\r\n| --- | --- |\r\n| R1 | Yes |\r\n| R2 | Yes |\r\n";
    const { parse, state } = typeInCell(src, { row: 2, column: 1 }, 0, "Yes".length, "No");
    const result = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    expect(result.anchor).toBe("| R2 | Yes |");
    expect(result.replacement).toBe("| R2 | No |");
    expect(result.spliceByteOffset).toBe(src.indexOf("| R2 | Yes |") + "| R2 | Yes |".length);
  });

  it("a row that repeats is refused with the D3 reason; the pending marks stay and nothing is submitted", () => {
    const src = "# Req\n\n| ID | Done |\n| --- | --- |\n| R1 | Yes |\n| R1 | Yes |\n";
    const { parse, state } = typeInCell(src, { row: 2, column: 1 }, 0, "Yes".length, "No");
    const { telemetry, calls } = spyTelemetry();
    const region = onlyRegion(state.doc);
    expect(snapshotRegion(state.doc, region, parse, telemetry)).toEqual({ refused: true, reason: TABLE_AMBIGUOUS_ROW_REASON });
    expect(snapshotRegionPayload(state.doc, region, parse)).toBeNull();
    expect(scanPendingRegions(state.doc)).toHaveLength(1);
    expect(calls).toEqual([{ event: "web.suggest.table_anchor", tags: { rule: "refused" } }]);
  });

  it("a row holding a marker comment is refused with the marker reason when nothing shorter is unique", () => {
    const src = `| A | B |\n| --- | --- |\n| Yes | Yes ${CHIP_MARKER} |\n`;
    const { parse, state } = typeInCell(src, { row: 1, column: 0 }, 0, "Yes".length, "No");
    const region = onlyRegion(state.doc);
    expect(snapshotRegion(state.doc, region, parse)).toEqual({ refused: true, reason: TABLE_ROW_HAS_MARKER_REASON });
  });

  it("a pipe-less row keeps its shape: a blanked edge cell gains the edge pipe, line-start syntax is escaped, the header included", () => {
    const src = "h1 | h2\n-- | --\na | b\nc | d\n";
    // The serializer writes `| | b` for the blanked first cell, so the fine
    // quote's replacement is the edge pipe, not an empty string.
    let r = typeInCell(src, { row: 1, column: 0 }, 0, 1, "");
    let result = snapshotRegionPayload(r.state.doc, onlyRegion(r.state.doc), r.parse)!;
    expect(result).toMatchObject({ op: "replace", anchor: "a", replacement: "|", tableRule: "selection" });
    expect(spliced(src, result)).toBe("h1 | h2\n-- | --\n| | b\nc | d\n");
    expectTableKept(src, result, 0);
    // The last cell of a pipe-less row, blanked.
    r = typeInCell(src, { row: 1, column: 1 }, 0, 1, "");
    result = snapshotRegionPayload(r.state.doc, onlyRegion(r.state.doc), r.parse)!;
    expect(spliced(src, result)).toBe("h1 | h2\n-- | --\na | |\nc | d\n");
    expectTableKept(src, result, 0);
    // A header cell, blanked.
    r = typeInCell(src, { row: 0, column: 0 }, 0, 2, "");
    result = snapshotRegionPayload(r.state.doc, onlyRegion(r.state.doc), r.parse)!;
    expect(spliced(src, result)).toBe("| | h2\n-- | --\na | b\nc | d\n");
    expectTableKept(src, result, 0);
    // Line-start syntax typed into the first cell is escaped, so the row stays a row.
    r = typeInCell(src, { row: 1, column: 0 }, 0, 1, "# x");
    result = snapshotRegionPayload(r.state.doc, onlyRegion(r.state.doc), r.parse)!;
    expect(result.replacement).toBe("\\# x");
    expectTableKept(src, result, 0);
    // A typed `*` in a piped table is escaped too.
    const piped = "| a | b |\n| - | - |\n| x | y |\n";
    r = typeInCell(piped, { row: 1, column: 0 }, 0, 1, "*z");
    result = snapshotRegionPayload(r.state.doc, onlyRegion(r.state.doc), r.parse)!;
    expect(result.replacement).toBe("\\*z");
    expectTableKept(piped, result, 0);
  });

  it("every region of a sweep across the whole table anchors to one line of it, never the table", () => {
    const { parse, state: state0 } = fixture(REQ_TABLE);
    const block = parse.blocks.find((b) => b.kind === "Table")!;
    const tableSlice = parse.source.slice(block.from, block.to);
    const first = cellRange(state0.doc, 0, 0);
    const last = cellRange(state0.doc, 3, 2);
    const state = typeOver(state0, first.from, last.to, "swept");
    const regions = scanPendingRegions(state.doc);
    expect(regions.length).toBeGreaterThan(1);
    for (const region of regions) {
      const outcome = snapshotRegion(state.doc, region, parse);
      expect(outcome).not.toBeNull();
      if (outcome === null || "refused" in outcome) continue;
      expect(outcome.blockFallback).toBe(false);
      expect(outcome.anchor).not.toContain("\n");
      expect(outcome.anchor).not.toBe(tableSlice);
      expect(outcome.replacement ?? "").not.toContain("\n");
      expectTableKept(REQ_TABLE, outcome, region.blockIndex);
    }
  });
});
