// @vitest-environment node
//
// Pure unit tests for the anchor utility (selection-anchor.ts).
// All tests run in a node environment — no DOM required.

import { describe, expect, it } from "vitest";
import {
  parseSourcePos,
  selectionToAnchor,
} from "../src/workspaces/selection-anchor";

// ---------------------------------------------------------------------------
// parseSourcePos
// ---------------------------------------------------------------------------

describe("parseSourcePos", () => {
  it("parses a well-formed L:C:O-L:C:O attribute", () => {
    expect(parseSourcePos("1:1:0-1:20:19")).toEqual({
      startOffset: 0,
      endOffset: 19,
    });
  });

  it("parses when offsets are multi-digit", () => {
    expect(parseSourcePos("3:1:42-3:30:71")).toEqual({
      startOffset: 42,
      endOffset: 71,
    });
  });

  it("returns null on an empty string", () => {
    expect(parseSourcePos("")).toBeNull();
  });

  it("returns null when only two parts (no offset)", () => {
    expect(parseSourcePos("1:1-1:20")).toBeNull();
  });

  it("returns null when letters appear in offset position", () => {
    expect(parseSourcePos("1:1:abc-1:20:xyz")).toBeNull();
  });

  it("returns null on a completely malformed value", () => {
    expect(parseSourcePos("not-a-sourcepos")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// selectionToAnchor — core logic
// ---------------------------------------------------------------------------

describe("selectionToAnchor", () => {
  it("maps quote to absolute offset within block (ASCII)", () => {
    const blockSource = "Hello, ship by Q3 and more text here.";
    const blockStartOffset = 100;
    const quote = "ship by Q3";

    const result = selectionToAnchor(quote, blockSource, blockStartOffset);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe(quote);
    // indexOf gives 7 in blockSource; absolute = 100 + 7 = 107
    expect(result.hint.spliceByteOffset).toBe(blockStartOffset + blockSource.indexOf(quote));
  });

  it("returns quote-not-found when quote absent from block", () => {
    const result = selectionToAnchor("missing text", "Hello world", 0);
    expect(result).toEqual({ ok: false, reason: "quote-not-found" });
  });

  it("returns empty for an empty string", () => {
    const result = selectionToAnchor("", "Hello world", 0);
    expect(result).toEqual({ ok: false, reason: "empty" });
  });

  it("returns empty for a whitespace-only string", () => {
    const result = selectionToAnchor("   ", "Hello world", 0);
    expect(result).toEqual({ ok: false, reason: "empty" });
  });

  // ---------------------------------------------------------------------------
  // CRITICAL REGRESSION GUARD — CONFLICT 1 resolution
  //
  // The daemon's spliceMarker (anchor.ts:88) does content.slice(0, clamped) —
  // a pure JS-string char index (UTF-16 code units).
  // parseMarkers (parse.ts:432) sets spliceByteOffset = source.indexOf("<!--")
  // — also a JS-string index.
  // The renderer's data-sourcepos offsets come from unist Point.offset, which
  // micromark produces by scanning the JS source string — UTF-16 code units,
  // identical to what String.prototype.indexOf counts.
  //
  // This test proves that our computed spliceByteOffset matches JS-string
  // arithmetic and does NOT match TextEncoder (UTF-8 byte) arithmetic, which
  // would produce a different, wrong value for multi-byte content.
  // ---------------------------------------------------------------------------

  it("uses JS-string indices not UTF-8 bytes (multi-byte content)", () => {
    // "é" is 1 JS char (U+00E9) but 2 UTF-8 bytes.
    // "😀" is 2 JS chars (surrogate pair U+1F600) but 4 UTF-8 bytes.
    const blockSource = "héllo 😀 ship by Q3";
    const blockStartOffset = 0;
    const quote = "ship by Q3";

    const idx = blockSource.indexOf(quote);
    expect(idx).toBeGreaterThan(0); // sanity check that the quote is there

    const result = selectionToAnchor(quote, blockSource, blockStartOffset);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // JS-string index is idx.
    const jsStringOffset = blockStartOffset + idx;
    expect(result.hint.spliceByteOffset).toBe(jsStringOffset);

    // TextEncoder UTF-8 byte count up to `idx` is DIFFERENT because é (2 bytes)
    // and 😀 (4 bytes) are wider in UTF-8 than in UTF-16.
    const utf8ByteOffset =
      blockStartOffset + new TextEncoder().encode(blockSource.slice(0, idx)).length;
    expect(utf8ByteOffset).not.toBe(jsStringOffset);

    // Explicitly assert our value is NOT the UTF-8 byte count.
    expect(result.hint.spliceByteOffset).not.toBe(utf8ByteOffset);
  });

  it("disambiguates repeated text by block (different blockStartOffset → different offset)", () => {
    // The same quote appears in two blocks; each call gets a different
    // blockStartOffset, producing a different absolute spliceByteOffset.
    const sharedQuote = "same text";
    const block1Source = "some same text here";
    const block2Source = "other same text there";
    const block1Start = 0;
    const block2Start = 50; // simulated absolute position of block 2

    const r1 = selectionToAnchor(sharedQuote, block1Source, block1Start);
    const r2 = selectionToAnchor(sharedQuote, block2Source, block2Start);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    expect(r1.hint.spliceByteOffset).toBe(block1Start + block1Source.indexOf(sharedQuote));
    expect(r2.hint.spliceByteOffset).toBe(block2Start + block2Source.indexOf(sharedQuote));

    // Crucially, the two absolute offsets differ.
    expect(r1.hint.spliceByteOffset).not.toBe(r2.hint.spliceByteOffset);
  });

  it("handles a quote at the very start of the block", () => {
    const result = selectionToAnchor("Hello", "Hello world", 10);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.spliceByteOffset).toBe(10 + 0); // indexOf("Hello") = 0
  });

  it("handles a quote at the very end of the block", () => {
    const result = selectionToAnchor("world", "Hello world", 5);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.spliceByteOffset).toBe(5 + "Hello ".length);
  });
});
