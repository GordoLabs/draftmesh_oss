import { describe, it, expect } from "vitest";
import {
  findCommentRegions,
  resolveAnchor,
  spliceMarker,
  commentEndAt,
  markdownSafeOffset,
  resolveTableSafeOffset,
  ANCHOR_MIN_SURVIVING_CHARS,
  ANCHOR_MIN_SURVIVING_FRACTION,
  type ResolveAnchorOptions,
} from "../../packages/contracts/src/markers/anchor.js";

// ---------------------------------------------------------------------------
// findCommentRegions
// ---------------------------------------------------------------------------

describe("findCommentRegions", () => {
  it("returns two regions with correct [start,end) for a source with two comments", () => {
    const source = "Hello <!-- first --> world <!-- second --> end";
    const regions = findCommentRegions(source);

    expect(regions).toHaveLength(2);

    const first = regions[0];
    expect(first).toBeDefined();
    if (!first) return;
    expect(source.slice(first.start, first.start + 4)).toBe("<!--");
    expect(source.slice(first.end - 3, first.end)).toBe("-->");
    expect(first.start).toBe(source.indexOf("<!--"));
    expect(first.end).toBe(source.indexOf("-->") + 3);

    const second = regions[1];
    expect(second).toBeDefined();
    if (!second) return;
    expect(source.slice(second.start, second.start + 4)).toBe("<!--");
    expect(source.slice(second.end - 3, second.end)).toBe("-->");
    expect(second.start).toBe(source.indexOf("<!--", first.end));
    expect(second.end).toBe(source.indexOf("-->", second.start + 4) + 3);
  });

  it("does not return a region for an unclosed <!-- at the tail", () => {
    const source = "<!-- closed --> trailing text <!-- unclosed";
    const regions = findCommentRegions(source);
    expect(regions).toHaveLength(1);
    const r = regions[0];
    expect(r).toBeDefined();
    if (!r) return;
    expect(r.start).toBe(0);
    expect(r.end).toBe("<!-- closed -->".length);
  });

  it("returns empty array when no comments are present", () => {
    expect(findCommentRegions("just plain text")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// resolveAnchor
// ---------------------------------------------------------------------------

describe("resolveAnchor", () => {
  it("binds to the end of the single prose occurrence", () => {
    const source = "The quick brown fox";
    const quote = "quick brown";
    const regions = findCommentRegions(source);
    const result = resolveAnchor(source, quote, regions);
    expect(result.orphaned).toBe(false);
    expect(result.offset).toBe(source.indexOf(quote) + quote.length);
  });

  it("binds to the LAST occurrence when quote appears multiple times", () => {
    const source = "foo bar baz foo bar baz";
    const quote = "foo bar";
    const regions = findCommentRegions(source);
    const result = resolveAnchor(source, quote, regions);
    expect(result.orphaned).toBe(false);
    // Last occurrence starts at index 12
    const lastIdx = source.lastIndexOf(quote);
    expect(result.offset).toBe(lastIdx + quote.length);
  });

  it("returns orphaned:true when quote appears ONLY inside a comment region", () => {
    const quote = "secret prose";
    // The quote is embedded in a marker JSON — it must not match
    const markerBody = `<!-- @draftmesh{"anchor":"${quote}"} -->`;
    const source = `Some text. ${markerBody} More text.`;
    const regions = findCommentRegions(source);
    const result = resolveAnchor(source, quote, regions);
    expect(result.orphaned).toBe(true);
    expect(result.offset).toBeNull();
  });

  it("returns orphaned:true and offset:null when quote is absent entirely", () => {
    const source = "Nothing relevant here";
    const regions = findCommentRegions(source);
    const result = resolveAnchor(source, "missing phrase", regions);
    expect(result.orphaned).toBe(true);
    expect(result.offset).toBeNull();
  });

  it("returns { offset: null, orphaned: false } for empty string quote", () => {
    const source = "some content";
    const result = resolveAnchor(source, "", []);
    expect(result).toEqual({ offset: null, orphaned: false, fuzzy: false });
  });

  it("returns { offset: null, orphaned: false } for undefined quote", () => {
    const source = "some content";
    const result = resolveAnchor(source, undefined, []);
    expect(result).toEqual({ offset: null, orphaned: false, fuzzy: false });
  });

  it("binds to prose occurrence even when quote also appears in a comment", () => {
    const quote = "shared text";
    const markerBody = `<!-- @draftmesh{"anchor":"${quote}"} -->`;
    // quote appears in prose AND inside the comment
    const source = `${quote} and more. ${markerBody}`;
    const regions = findCommentRegions(source);
    const result = resolveAnchor(source, quote, regions);
    // The prose occurrence at index 0 is outside the region → should bind
    expect(result.orphaned).toBe(false);
    expect(result.offset).toBe(quote.length);
  });

  // ---------------------------------------------------------------------------
  // New: longest-surviving-span behavior
  // ---------------------------------------------------------------------------

  // Case 1: Partial PREFIX survives → re-anchors to tail of surviving span.
  it("re-anchors to tail of surviving prefix when full quote is gone", () => {
    const quote = "ship the beta by Q3 2026";
    const source = "ship the beta by end of year";
    // Surviving prefix: "ship the beta by " (18 chars; 18/24 = 75% ≥ 25%, 18 ≥ 12)
    const survivingSpan = "ship the beta by ";
    const regions = findCommentRegions(source);
    const result = resolveAnchor(source, quote, regions);
    const expectedOffset = source.indexOf(survivingSpan) + survivingSpan.length;
    expect(result.orphaned).toBe(false);
    expect(result.offset).not.toBeNull();
    expect(result.offset).toBe(expectedOffset);
  });

  // Case 2: Partial SUFFIX survives → re-anchors to tail of surviving span.
  it("re-anchors to tail of surviving suffix when full quote is gone", () => {
    const quote = "the old preamble before the final clause here";
    const source = "brand new intro the final clause here";
    // Surviving suffix: " the final clause here" (22 chars; 22/45 ≈ 49% ≥ 25%, 22 ≥ 12)
    const survivingSpan = " the final clause here";
    const regions = findCommentRegions(source);
    const result = resolveAnchor(source, quote, regions);
    const expectedOffset = source.indexOf(survivingSpan) + survivingSpan.length;
    expect(result.orphaned).toBe(false);
    expect(result.offset).not.toBeNull();
    expect(result.offset).toBe(expectedOffset);
  });

  // Case 3: Whole-quote exact match unchanged (regression guard for new behavior path).
  it("exact match relocated to new position resolves correctly", () => {
    const quote = "the relocated paragraph";
    const source = `some preamble. ${quote} and some epilogue.`;
    const regions = findCommentRegions(source);
    const result = resolveAnchor(source, quote, regions);
    expect(result.orphaned).toBe(false);
    expect(result.offset).toBe(source.lastIndexOf(quote) + quote.length);
  });

  // Case 4: Sub-threshold survival → orphan.
  it("orphans when only a short common fragment survives", () => {
    // quote: 36 chars. " the " (5 chars) is the only common fragment:
    // 5 < 12 (minChars) AND 5/36 ≈ 14% < 25% (minFraction) → orphan
    const quote = "a uniquely worded original statement";
    const source = "completely rewritten prose with the usual connectors";
    const regions = findCommentRegions(source);
    const result = resolveAnchor(source, quote, regions);
    expect(result.orphaned).toBe(true);
    expect(result.offset).toBeNull();
    // Confirm the marker is NOT spliced at the short fragment location
    const spliced = spliceMarker(source, "<!-- mark -->", result.offset ?? 0);
    expect(spliced.startsWith("<!-- mark -->")).toBe(true); // offset 0 → front (null clamped)
  });

  // Case 5: Threshold boundary cases.
  it("threshold boundary: exactly 12 chars & exactly 25% re-anchors; one below either bar orphans", () => {
    // --- Build exact-boundary strings ---
    // We want a surviving span of exactly 12 chars that is exactly 25% of quote length.
    // 25% of Q chars = 12 → Q = 48 chars.
    // quote (48 chars): survivingSpan (12) + garbage that won't appear in source (36 chars)
    const survivingSpan12 = "abcdefghijkl"; // exactly 12 chars
    const garbage36 = "ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ"; // 36 chars, won't appear in source
    const quote48 = survivingSpan12 + garbage36;
    // quote48.length === 48; survivingSpan12.length === 12; 12/48 === 0.25
    expect(quote48.length).toBe(48);
    expect(survivingSpan12.length).toBe(12);
    expect(survivingSpan12.length / quote48.length).toBe(0.25);

    const source48 = `prefix text ${survivingSpan12} suffix text`;
    const regions = findCommentRegions(source48);

    // Exactly at threshold → re-anchor
    const resultAt = resolveAnchor(source48, quote48, regions);
    expect(resultAt.orphaned).toBe(false);
    expect(resultAt.offset).toBe(source48.indexOf(survivingSpan12) + survivingSpan12.length);

    // One char below minChars (11 chars, which is 11/48 ≈ 22.9% < 25%) → orphan
    // Use a quote of 48 chars where only 11 chars survive — also fails the fraction bar
    const survivingSpan11 = "abcdefghijk"; // 11 chars (< 12 minChars)
    const garbage37 = "ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ"; // 37 chars
    const quote48b = survivingSpan11 + garbage37;
    expect(quote48b.length).toBe(48);
    const source48b = `prefix text ${survivingSpan11} suffix text`;
    const regions48b = findCommentRegions(source48b);
    const resultBelowChar = resolveAnchor(source48b, quote48b, regions48b);
    expect(resultBelowChar.orphaned).toBe(true); // 11 < 12 minChars → orphan

    // Below fraction bar only (chars ≥ 12 but fraction < 25%):
    // quote of 52 chars, surviving span of 12 → 12/52 ≈ 23.1% < 25% → orphan
    const garbage40 = "ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ"; // 40 chars
    const quote52 = survivingSpan12 + garbage40;
    expect(quote52.length).toBe(52);
    expect(12 / 52).toBeLessThan(0.25);
    const source52 = `prefix text ${survivingSpan12} suffix text`;
    const regions52 = findCommentRegions(source52);
    const resultBelowFraction = resolveAnchor(source52, quote52, regions52);
    expect(resultBelowFraction.orphaned).toBe(true); // 12/52 < 25% → orphan

    // One above char bar with fraction also above (threshold + 1 chars):
    // quote 48 chars, surviving span 13 chars → 13/48 ≈ 27.1% > 25%, 13 > 12 → re-anchor
    const survivingSpan13 = "abcdefghijklm"; // 13 chars
    const garbage35 = "ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ"; // 35 chars
    const quote48c = survivingSpan13 + garbage35;
    expect(quote48c.length).toBe(48);
    expect(13 / 48).toBeGreaterThan(0.25);
    const source48c = `prefix text ${survivingSpan13} suffix text`;
    const regions48c = findCommentRegions(source48c);
    const resultAbove = resolveAnchor(source48c, quote48c, regions48c);
    expect(resultAbove.orphaned).toBe(false);
    expect(resultAbove.offset).toBe(source48c.indexOf(survivingSpan13) + survivingSpan13.length);
  });

  // Case 6: Ambiguous surviving span → tail of LAST occurrence, deterministic.
  it("binds to LAST occurrence of surviving span when it repeats in source", () => {
    // The surviving span appears twice in source; should pick the last one.
    const survivingSpan = "the recurring phrase";
    const garbage = "XXXXXXXXXXXXXXXXXXXXXXXXX"; // won't appear in source
    const quote = survivingSpan + garbage; // full quote won't match, but span will
    const source = `first: ${survivingSpan} middle text and then ${survivingSpan} at the end`;
    const regions = findCommentRegions(source);

    const result1 = resolveAnchor(source, quote, regions);
    const result2 = resolveAnchor(source, quote, regions);

    const lastOccStart = source.lastIndexOf(survivingSpan);
    const expectedOffset = lastOccStart + survivingSpan.length;

    // Deterministic: two calls return identical offset
    expect(result1.offset).toBe(result2.offset);
    expect(result1.orphaned).toBe(false);
    expect(result1.offset).toBe(expectedOffset);
  });

  // Case 7: Options override both directions.
  it("options override thresholds: orphans under default but re-anchors with lower thresholds, and vice versa", () => {
    // Sub-threshold under defaults: surviving span is 8 chars (< 12 minChars) and
    // 8/40 = 20% (< 25% minFraction) → orphan by default.
    const survivingSpan8 = "abcdefgh"; // 8 chars
    const garbage32 = "ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ"; // 32 chars
    const quote40 = survivingSpan8 + garbage32; // 40 chars total
    expect(quote40.length).toBe(40);
    expect(survivingSpan8.length / quote40.length).toBe(0.2);
    const source40 = `some text ${survivingSpan8} more text`;
    const regions40 = findCommentRegions(source40);

    // Under defaults: orphan
    const defaultResult = resolveAnchor(source40, quote40, regions40);
    expect(defaultResult.orphaned).toBe(true);

    // With lower thresholds: re-anchor (minSurvivingChars=6, minSurvivingFraction=0.15)
    const looseOpts: ResolveAnchorOptions = { minSurvivingChars: 6, minSurvivingFraction: 0.15 };
    const looseResult = resolveAnchor(source40, quote40, regions40, looseOpts);
    expect(looseResult.orphaned).toBe(false);
    expect(looseResult.offset).toBe(source40.indexOf(survivingSpan8) + survivingSpan8.length);

    // Reverse: re-anchors under defaults (exactly at threshold) but orphans with higher thresholds.
    // Use the boundary quote48 from case 5: surviving 12 chars, 12/48 = 25%.
    const survivingSpan12 = "abcdefghijkl"; // 12 chars
    const garbage36 = "ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ"; // 36 chars
    const quote48 = survivingSpan12 + garbage36;
    const source48 = `prefix text ${survivingSpan12} suffix text`;
    const regions48 = findCommentRegions(source48);

    // Under defaults: re-anchor (12 >= 12, 0.25 >= 0.25)
    const defaultResult2 = resolveAnchor(source48, quote48, regions48);
    expect(defaultResult2.orphaned).toBe(false);

    // With higher thresholds: orphan (minChars=13 > 12)
    const strictOpts: ResolveAnchorOptions = { minSurvivingChars: 13, minSurvivingFraction: 0.1 };
    const strictResult = resolveAnchor(source48, quote48, regions48, strictOpts);
    expect(strictResult.orphaned).toBe(true);

    // Confirm 3-arg call equals default-threshold behavior (no options arg = same as options={})
    const threeArgResult = resolveAnchor(source48, quote48, regions48);
    expect(threeArgResult.orphaned).toBe(defaultResult2.orphaned);
    expect(threeArgResult.offset).toBe(defaultResult2.offset);
  });

  // Case 8: Exported constants exist and equal documented defaults.
  it("exports ANCHOR_MIN_SURVIVING_CHARS=12 and ANCHOR_MIN_SURVIVING_FRACTION=0.25", () => {
    expect(ANCHOR_MIN_SURVIVING_CHARS).toBe(12);
    expect(ANCHOR_MIN_SURVIVING_FRACTION).toBe(0.25);
  });

  // Case 9: Comment-region exclusion retained for surviving span.
  it("orphans when the only surviving span appears only inside a comment region", () => {
    const survivingSpan = "the only survivor";
    const garbage = "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"; // 33 chars, won't appear in source
    const quote = survivingSpan + garbage; // 17 + 33 = 50 chars; 17/50 = 34% ≥ 25%, 17 ≥ 12
    // survivingSpan appears only inside a comment
    const source = `<!-- ${survivingSpan} --> completely different prose here`;
    const regions = findCommentRegions(source);

    const result = resolveAnchor(source, quote, regions);
    expect(result.orphaned).toBe(true);
    expect(result.offset).toBeNull();
    // Confirm offset is not inside the comment region
    if (result.offset !== null) {
      const r = regions[0];
      if (r) {
        expect(result.offset < r.start || result.offset >= r.end).toBe(true);
      }
    }
  });

  // Case 10: Quote longer than whole prose.
  it("handles quote longer than source: sub-threshold remnant orphans, above-threshold re-anchors", () => {
    // (a) Sub-threshold: only a short fragment survives (< 12 chars)
    const longQuoteA =
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
      "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    // source is much shorter; only "AAAAAA" (6 chars) survives — below threshold
    const sourceA = "intro AAAAAA end";
    const regionsA = findCommentRegions(sourceA);
    const resultA = resolveAnchor(sourceA, longQuoteA, regionsA);
    expect(resultA.orphaned).toBe(true);

    // (b) Above-threshold: a 20-char prefix survives in a short source
    const survivingPart = "abcdefghijklmnopqrst"; // 20 chars
    const longQuoteB = survivingPart + "ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ";
    // longQuoteB ≈ 70 chars; 20/70 ≈ 28.6% ≥ 25%, 20 ≥ 12 → re-anchor
    const sourceB = `prefix ${survivingPart} suffix`;
    const regionsB = findCommentRegions(sourceB);
    const resultB = resolveAnchor(sourceB, longQuoteB, regionsB);
    expect(resultB.orphaned).toBe(false);
    expect(resultB.offset).toBe(sourceB.indexOf(survivingPart) + survivingPart.length);
  });

  // Case 11: Unicode / surrogate safety.
  it("handles astral-plane chars adjacent to surviving span without splitting surrogates", () => {
    // Emoji are 2 code units each in JS strings. survivingSpan is pure ASCII so
    // indexOf returns a code-unit index that doesn't split surrogates.
    const emoji = "🎉"; // 2 code units: "🎉"
    const survivingSpan = "the important part";
    const garbage = "YYYYYYYYYYYYYYYYYYYYYYYYYYY"; // won't appear in source
    const quote = emoji + survivingSpan + garbage;
    // source: emoji removed, but survivingSpan present
    const source = `some ${emoji} text ${survivingSpan} end`;
    const regions = findCommentRegions(source);

    const result = resolveAnchor(source, quote, regions);
    const spanStart = source.indexOf(survivingSpan);
    const expectedOffset = spanStart + survivingSpan.length;

    expect(result.orphaned).toBe(false);
    expect(result.offset).toBe(expectedOffset);
    // Confirm offset matches source.indexOf (code-unit index, no surrogate split)
    expect(result.offset).toBe(source.indexOf(survivingSpan) + survivingSpan.length);
    // Sanity: the char just before the span start is not a lone surrogate
    if (spanStart > 0) {
      const charBefore = source.charCodeAt(spanStart - 1);
      // Low surrogate range: 0xDC00–0xDFFF; high: 0xD800–0xDBFF
      // A well-formed string won't leave an unpaired surrogate at the boundary
      // (emoji occupies positions spanStart-2 and spanStart-1 as a pair)
      expect(charBefore >= 0xD800 && charBefore <= 0xDBFF).toBe(false); // not a lone high surrogate
    }
  });

  // Case 12: Bounded performance.
  it("completes within 1000 ms for a large quote and large source with no above-threshold surviving span", () => {
    // Build a 2000-char quote of unique content
    const uniqueChar = "Q";
    const quote2k = uniqueChar.repeat(2000);
    // Build a 50k-char source with entirely different content — no overlap at all
    const source50k = "X".repeat(50_000);

    const start = Date.now();
    const result = resolveAnchor(source50k, quote2k, []);
    const elapsed = Date.now() - start;

    expect(result.orphaned).toBe(true); // no span survives
    expect(elapsed).toBeLessThan(1000);
  });

  // ---------------------------------------------------------------------------
  // nearOffset: marker-proximal disambiguation among full-quote occurrences
  // (Step 1 only — the erosion/partial-match path never sees this option).
  // ---------------------------------------------------------------------------

  describe("nearOffset (marker-proximal disambiguation)", () => {
    it("with multiple occurrences and nearOffset set, picks the occurrence whose end is nearest AT OR BEFORE nearOffset", () => {
      // Three occurrences of "foo bar" in source. nearOffset sits right after
      // the SECOND occurrence — the picked occurrence must be the second one,
      // not the last (which the no-option default would pick).
      const source = "foo bar one. foo bar two. foo bar three.";
      const quote = "foo bar";
      const regions = findCommentRegions(source);

      const secondOccStart = source.indexOf("foo bar", source.indexOf("foo bar") + 1);
      const nearOffset = secondOccStart + quote.length; // exactly the end of occurrence 2

      const result = resolveAnchor(source, quote, regions, { nearOffset });
      expect(result.orphaned).toBe(false);
      expect(result.offset).toBe(secondOccStart + quote.length);

      // Sanity: without nearOffset, the default (last-occurrence) picks a
      // DIFFERENT occurrence than this test's target, proving the option
      // actually changed the outcome.
      const defaultResult = resolveAnchor(source, quote, regions);
      expect(defaultResult.offset).not.toBe(result.offset);
    });

    it("prefers the nearest FOLLOWING occurrence when none end at or before nearOffset", () => {
      // nearOffset sits BEFORE every occurrence's end — none qualify as
      // "ends at or before nearOffset" — so the nearest following (smallest
      // start) occurrence wins.
      const source = "xxx foo bar aaa foo bar bbb foo bar ccc";
      const quote = "foo bar";
      const regions = findCommentRegions(source);

      const firstOccStart = source.indexOf(quote);
      const nearOffset = 0; // before every occurrence entirely

      const result = resolveAnchor(source, quote, regions, { nearOffset });
      expect(result.orphaned).toBe(false);
      expect(result.offset).toBe(firstOccStart + quote.length);
    });

    it("nearOffset undefined preserves the last-occurrence default (byte-identical to omitting the option)", () => {
      const source = "foo bar baz foo bar baz";
      const quote = "foo bar";
      const regions = findCommentRegions(source);

      const withUndefinedNear = resolveAnchor(source, quote, regions, { nearOffset: undefined });
      const withoutOption = resolveAnchor(source, quote, regions);
      const lastIdx = source.lastIndexOf(quote);

      expect(withUndefinedNear).toEqual(withoutOption);
      expect(withUndefinedNear.offset).toBe(lastIdx + quote.length);
    });

    it("single occurrence is unaffected by nearOffset regardless of its value", () => {
      const source = "The quick brown fox jumps.";
      const quote = "quick brown fox";
      const regions = findCommentRegions(source);
      const expectedOffset = source.indexOf(quote) + quote.length;

      expect(resolveAnchor(source, quote, regions, { nearOffset: 0 }).offset).toBe(expectedOffset);
      expect(resolveAnchor(source, quote, regions, { nearOffset: source.length }).offset).toBe(expectedOffset);
      expect(resolveAnchor(source, quote, regions, { nearOffset: expectedOffset }).offset).toBe(expectedOffset);
    });

    it("nearOffset at or past source.length with multiple occurrences: every occurrence ends at-or-before it, so the LAST wins", () => {
      // Every occurrence's end is <= nearOffset when nearOffset >= source.length,
      // so pickNearestOccurrence's "bestPreceding" scan (ascending order, last
      // match wins) picks the final occurrence — same as the no-nearOffset
      // default, but reached via the "ends at or before near" branch rather
      // than the "no occurrence qualifies" fallback.
      const source = "foo bar one. foo bar two. foo bar three.";
      const quote = "foo bar";
      const regions = findCommentRegions(source);
      const lastIdx = source.lastIndexOf(quote);

      const resultAtLength = resolveAnchor(source, quote, regions, { nearOffset: source.length });
      expect(resultAtLength.orphaned).toBe(false);
      expect(resultAtLength.offset).toBe(lastIdx + quote.length);

      const resultPastLength = resolveAnchor(source, quote, regions, { nearOffset: source.length + 1000 });
      expect(resultPastLength.orphaned).toBe(false);
      expect(resultPastLength.offset).toBe(lastIdx + quote.length);
    });

    it("does not affect the erosion/partial-match path — a partial match still uses the last-occurrence tie-break", () => {
      // The surviving span repeats twice; nearOffset must NOT influence which
      // one wins — Step 2 (erosion) ignores nearOffset entirely.
      const survivingSpan = "the recurring phrase";
      const garbage = "XXXXXXXXXXXXXXXXXXXXXXXXX";
      const quote = survivingSpan + garbage; // full quote won't match; span will
      const source = `first: ${survivingSpan} middle text and then ${survivingSpan} at the end`;
      const regions = findCommentRegions(source);

      const lastOccStart = source.lastIndexOf(survivingSpan);
      // nearOffset points at the FIRST occurrence — if it wrongly influenced
      // the erosion path, offset would resolve near the first occurrence
      // instead of the (unaffected) last-occurrence default.
      const firstOccStart = source.indexOf(survivingSpan);
      const nearOffset = firstOccStart + survivingSpan.length;

      const result = resolveAnchor(source, quote, regions, { nearOffset });
      expect(result.orphaned).toBe(false);
      expect(result.fuzzy).toBe(true);
      expect(result.offset).toBe(lastOccStart + survivingSpan.length);
    });

    // -------------------------------------------------------------------------
    // Containment: `nearOffset` may point at an occurrence's START, its END, or
    // anywhere inside it — all three name the same occurrence (issue #86).
    //
    // Before this, only "ends at or before nearOffset" was recognised, so a
    // START-convention hint (the CM6 popup composer's) matched nothing and fell
    // through to the "nearest FOLLOWING occurrence" fallback — i.e. the FIRST
    // occurrence in the document, whichever one the author had selected.
    // -------------------------------------------------------------------------

    it("a withinOffset at an occurrence's START picks that occurrence, not the first", () => {
      const source = "foo bar one. foo bar two. foo bar three.";
      const quote = "foo bar";
      const regions = findCommentRegions(source);

      const secondOccStart = source.indexOf(quote, source.indexOf(quote) + 1);
      const result = resolveAnchor(source, quote, regions, { withinOffset: secondOccStart });

      expect(result.orphaned).toBe(false);
      expect(result.offset).toBe(secondOccStart + quote.length);
      // Proves the option changed the outcome: neither the no-option default
      // (last occurrence) nor the old fallback (first occurrence) is this.
      expect(result.offset).not.toBe(source.lastIndexOf(quote) + quote.length);
      expect(result.offset).not.toBe(source.indexOf(quote) + quote.length);
    });

    it("a withinOffset INSIDE an occurrence picks that occurrence", () => {
      const source = "foo bar one. foo bar two. foo bar three.";
      const quote = "foo bar";
      const regions = findCommentRegions(source);

      const secondOccStart = source.indexOf(quote, source.indexOf(quote) + 1);
      for (let interior = 0; interior <= quote.length; interior++) {
        const result = resolveAnchor(source, quote, regions, { withinOffset: secondOccStart + interior });
        expect(result.offset).toBe(secondOccStart + quote.length);
      }
    });

    it("containment and end-at-or-before agree wherever both apply", () => {
      // An occurrence that both CONTAINS nearOffset and ends at or before it
      // must end exactly AT it — so the added rule can never disagree with the
      // pre-existing one. This is what makes the change strictly additive.
      const source = "foo bar one. foo bar two. foo bar three.";
      const quote = "foo bar";
      const regions = findCommentRegions(source);

      const secondOccStart = source.indexOf(quote, source.indexOf(quote) + 1);
      const atEnd = resolveAnchor(source, quote, regions, { withinOffset: secondOccStart + quote.length });
      expect(atEnd.offset).toBe(secondOccStart + quote.length);
    });

    it("a withinOffset in the gap BETWEEN occurrences falls back to the preceding one", () => {
      // The marker-adjacent convention: decideSuggestion/readDoc pass a
      // marker's own splice offset, which sits past the quote it anchors.
      const source = "foo bar one. foo bar two. foo bar three.";
      const quote = "foo bar";
      const regions = findCommentRegions(source);

      const secondOccStart = source.indexOf(quote, source.indexOf(quote) + 1);
      const inGap = secondOccStart + quote.length + 3; // inside " two."
      const result = resolveAnchor(source, quote, regions, { withinOffset: inGap });

      expect(result.offset).toBe(secondOccStart + quote.length);
    });
  });

  // ---------------------------------------------------------------------------
  // STORY-004: resolveAnchor cross-boundary prose-to-table re-anchoring
  // ---------------------------------------------------------------------------
  //
  // The quote represents a span that crosses from a paragraph tail through a
  // blank line into GFM table rows — the kind of anchor a user might place
  // at the end of an expository paragraph whose evidence lives in the table
  // immediately below it.
  //
  // Shared quote construction (used by all four sub-cases):
  //   proseTail  — the final words of the prose paragraph
  //   tableRows  — "\n\n" separator + two pipe-row lines
  //   quote      — proseTail + tableRows  (a contiguous cross-boundary span)

  describe("cross-boundary prose-to-table re-anchoring (STORY-004)", () => {
    const proseTail = "end of the paragraph text";
    const tableRows =
      "\n\n| Column A | Column B |\n| --- | --- |\n| cell one | cell two |";
    const quote = proseTail + tableRows;

    // Case 1: TABLE MOVED — full verbatim quote survives in the new source.
    // Expected: exact re-anchor (orphaned false, fuzzy false,
    //           offset === lastOccurrenceStart + quote.length).
    it("TABLE MOVED: exact re-anchor when full cross-boundary quote still appears verbatim", () => {
      const source =
        "New preamble paragraph.\n\n" + quote + "\n\nContent that follows.";
      const regions = findCommentRegions(source);
      const result = resolveAnchor(source, quote, regions);

      const lastOccStart = source.lastIndexOf(quote);
      expect(result.orphaned).toBe(false);
      expect(result.fuzzy).toBe(false);
      expect(result.offset).toBe(lastOccStart + quote.length);
    });

    // Case 2: TABLE DELETED — only the surviving prose portion (proseTail) remains
    // in the source; the table rows are gone.  proseTail (25 chars) satisfies
    // both the ANCHOR_MIN_SURVIVING_CHARS (25 >= 12) and
    // ANCHOR_MIN_SURVIVING_FRACTION (25/88 ≈ 28.4% >= 25%) bars.
    // Expected: fuzzy re-anchor onto the surviving prose span
    //           (orphaned false, fuzzy true, offset === proseTail end in source).
    it("TABLE DELETED: fuzzy re-anchor onto surviving prose when table rows are gone", () => {
      // source ends proseTail with a non-quote character (" [TABLE REMOVED]")
      // so the algorithm cannot extend the surviving span beyond proseTail.
      const source = "Intro text here. " + proseTail + " [TABLE REMOVED]";
      const regions = findCommentRegions(source);
      const result = resolveAnchor(source, quote, regions);

      const expectedOffset = source.indexOf(proseTail) + proseTail.length;
      expect(result.orphaned).toBe(false);
      expect(result.fuzzy).toBe(true);
      expect(result.offset).toBe(expectedOffset);
    });

    // Case 3: NON-CONTIGUOUS PAIR — both the paragraph AND the table exist in
    // source, but each has been rewritten so that no contiguous sub-span of
    // quote of length >= max(ANCHOR_MIN_SURVIVING_CHARS,
    // ceil(ANCHOR_MIN_SURVIVING_FRACTION * quote.length)) appears verbatim.
    // Expected: orphaned (the marker cannot span a now-non-contiguous pair).
    it("NON-CONTIGUOUS: orphaned when paragraph and table both exist but share no qualifying sub-span with quote", () => {
      // Both the prose paragraph and the table have been rewritten with new
      // content that does not share any 22+-char run with the original quote.
      const source =
        "completely rewritten paragraph ending differently\n\n" +
        "| New Header | Other |\n| --- | --- |\n| different | values |";
      const regions = findCommentRegions(source);
      const result = resolveAnchor(source, quote, regions);

      expect(result.orphaned).toBe(true);
      expect(result.offset).toBeNull();
    });

    // Case 4: SHORT FRAGMENT ONLY — only a very short common fragment (well
    // below both ANCHOR_MIN_SURVIVING_CHARS and ANCHOR_MIN_SURVIVING_FRACTION)
    // survives between the quote and the source.
    // Expected: orphaned (sub-threshold fragment does not qualify for re-anchor).
    it("SHORT FRAGMENT: orphaned when only a short common fragment survives", () => {
      // The source shares no 12+-char run with the quote.
      const source = "Completely new document with totally different prose";
      const regions = findCommentRegions(source);
      const result = resolveAnchor(source, quote, regions);

      expect(result.orphaned).toBe(true);
      expect(result.offset).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// spliceMarker
// ---------------------------------------------------------------------------

describe("spliceMarker", () => {
  it("inserts the marker at the given offset", () => {
    const content = "Hello world";
    const marker = "<!-- mark -->";
    const result = spliceMarker(content, marker, 5);
    expect(result).toBe("Hello<!-- mark --> world");
  });

  it("clamps offset > length to the end", () => {
    const content = "abc";
    const marker = "[M]";
    const result = spliceMarker(content, marker, 999);
    expect(result).toBe("abc[M]");
  });

  it("clamps offset < 0 to 0", () => {
    const content = "abc";
    const marker = "[M]";
    const result = spliceMarker(content, marker, -5);
    expect(result).toBe("[M]abc");
  });

  it("inserts at offset 0 correctly", () => {
    const result = spliceMarker("hello", ">>", 0);
    expect(result).toBe(">>hello");
  });

  it("inserts at the exact end when offset equals content.length", () => {
    const content = "end";
    const result = spliceMarker(content, "!", content.length);
    expect(result).toBe("end!");
  });
});

// ---------------------------------------------------------------------------
// markdownSafeOffset
// ---------------------------------------------------------------------------

describe("markdownSafeOffset", () => {
  // --- safe offsets pass through unchanged ---

  it("returns offset unchanged for plain prose", () => {
    const content = "Hello world\nSecond line\n";
    expect(markdownSafeOffset(content, 5)).toBe(5);
  });

  it("clamps negative offset to 0", () => {
    const content = "abc";
    expect(markdownSafeOffset(content, -3)).toBe(0);
  });

  it("clamps offset beyond content.length to content.length", () => {
    const content = "abc";
    expect(markdownSafeOffset(content, 999)).toBe(content.length);
  });

  // --- table pipe row ---

  it("relocates offset inside a table row to the start of the next line", () => {
    // content: "header\n| A | B |\n| - | - |\nfooter\n"
    const content = "header\n| A | B |\n| - | - |\nfooter\n";
    // "| A | B |" starts at index 7; offset 10 is inside the pipe row
    const pipeRowStart = content.indexOf("| A | B |");
    const offsetInRow = pipeRowStart + 3; // lands on " B "
    const result = markdownSafeOffset(content, offsetInRow);
    // Next line starts at pipeRowStart + "| A | B |\n".length = 7 + 10 = 17
    const nextLineStart = content.indexOf("| - | - |");
    expect(result).toBe(nextLineStart);
  });

  it("relocates offset on a separator row line (| - | - |) to start of next line", () => {
    const content = "| A | B |\n| - | - |\nfooter\n";
    const sepStart = content.indexOf("| - | - |");
    const offsetInSep = sepStart + 2;
    const result = markdownSafeOffset(content, offsetInSep);
    const nextLineStart = content.indexOf("footer");
    expect(result).toBe(nextLineStart);
  });

  it("returns offset unchanged when offset is AFTER the table row (on footer line)", () => {
    const content = "| A | B |\nfooter text\n";
    const footerStart = content.indexOf("footer");
    const result = markdownSafeOffset(content, footerStart + 2);
    expect(result).toBe(footerStart + 2);
  });

  // --- list-item marker prefix ---

  it("relocates offset inside `- ` prefix to just past the prefix", () => {
    const content = "intro\n- list item text\noutro\n";
    const lineStart = content.indexOf("- list");
    // offset 0 inside the line = the '-' character
    const result = markdownSafeOffset(content, lineStart);
    // "- " is 2 chars; relocation = lineStart + 2
    expect(result).toBe(lineStart + 2);
  });

  it("relocates offset on `* ` prefix to just past the prefix", () => {
    const content = "* item\n";
    const result = markdownSafeOffset(content, 0); // on the '*'
    expect(result).toBe(2); // past "* "
  });

  it("relocates offset on `1. ` prefix to just past the prefix", () => {
    const content = "1. first item\n";
    const result = markdownSafeOffset(content, 1); // on the '.'
    expect(result).toBe(3); // past "1. "
  });

  it("returns offset unchanged when offset is in list item CONTENT (past the prefix)", () => {
    const content = "- list item text\n";
    // "- " is 2 chars; offset 5 is in the content
    const result = markdownSafeOffset(content, 5);
    expect(result).toBe(5);
  });

  it("handles indented list item: `  - ` prefix", () => {
    const content = "  - indented item\n";
    // offset 0 is inside the leading spaces (which are part of the marker prefix)
    const result = markdownSafeOffset(content, 1);
    // "  - " is 4 chars
    expect(result).toBe(4);
  });

  // --- fenced code block ---

  it("relocates offset inside a fenced code block to the line after the closing fence", () => {
    const content = "before\n```\ncode line\n```\nafter\n";
    // The fenced block spans from "```\n" at index 7 to the second "```\n".
    // offset 12 is inside "code line"
    const result = markdownSafeOffset(content, 12);
    // Line after closing fence is "after\n" — its start:
    const afterStart = content.indexOf("after");
    expect(result).toBe(afterStart);
  });

  it("relocates offset on the opening fence line itself to line after closing fence", () => {
    const content = "before\n```js\ncode\n```\nafter\n";
    const openFenceStart = content.indexOf("```js");
    const result = markdownSafeOffset(content, openFenceStart + 1);
    const afterStart = content.indexOf("after");
    expect(result).toBe(afterStart);
  });

  it("relocates offset on the closing fence line to line after closing fence", () => {
    const content = "before\n```\ncode\n```\nafter\n";
    const closeFenceStart = content.lastIndexOf("```");
    const result = markdownSafeOffset(content, closeFenceStart + 1);
    const afterStart = content.indexOf("after");
    expect(result).toBe(afterStart);
  });

  it("returns content.length when the fenced block is at the end and there is no next line", () => {
    const content = "before\n```\ncode\n```";
    const result = markdownSafeOffset(content, content.indexOf("code"));
    expect(result).toBe(content.length);
  });

  it("returns offset unchanged for offset before a fenced block", () => {
    const content = "before\n```\ncode\n```\nafter\n";
    const beforeEnd = content.indexOf("before") + "before".length;
    const result = markdownSafeOffset(content, beforeEnd);
    expect(result).toBe(beforeEnd);
  });

  it("handles ~~~ fenced blocks the same as ``` blocks", () => {
    const content = "text\n~~~\ncode here\n~~~\nnext\n";
    const codeStart = content.indexOf("code here");
    const result = markdownSafeOffset(content, codeStart);
    const nextStart = content.indexOf("next");
    expect(result).toBe(nextStart);
  });

  // --- unterminated fenced code block ---

  it("relocates offset inside an unterminated ``` block to content.length", () => {
    // No closing fence — the block runs to the end of the document.
    const content = "intro\n```js\ncode line that | has pipes\nmore code\n";
    // offset on "more code" — inside the unterminated block
    const moreCodeStart = content.indexOf("more code");
    const result = markdownSafeOffset(content, moreCodeStart);
    expect(result).toBe(content.length);
  });

  it("relocates offset on the opening fence line of an unterminated block to content.length", () => {
    const content = "intro\n```\nunfinished code\n";
    const fenceStart = content.indexOf("```");
    const result = markdownSafeOffset(content, fenceStart + 1);
    expect(result).toBe(content.length);
  });

  it("returns offset unchanged for offset BEFORE an unterminated fence", () => {
    const content = "safe prose\n```\nunfinished code\n";
    const introEnd = content.indexOf("safe prose") + "safe prose".length;
    const result = markdownSafeOffset(content, introEnd);
    expect(result).toBe(introEnd);
  });

  // --- indented fence-looking line inside a real code block ---

  it("does not treat a 4+-space-indented ```-looking line inside a code block as a real fence", () => {
    // This document has a real code block that happens to contain a line that
    // LOOKS like a fence (4 spaces + ```) — this must not disrupt pairing.
    // Layout:
    //   line 0: "prose before"
    //   line 1: "```"          ← real opening fence (0 leading spaces)
    //   line 2: "    ```nested" ← 4-space indented; looks like a fence but is NOT
    //   line 3: "code content"
    //   line 4: "```"          ← real closing fence
    //   line 5: "prose after"
    const content = "prose before\n```\n    ```nested\ncode content\n```\nprose after\n";
    // offset inside "code content" — should be relocated to after the real closing fence
    const codeContentStart = content.indexOf("code content");
    const result = markdownSafeOffset(content, codeContentStart + 3);
    const afterStart = content.indexOf("prose after");
    expect(result).toBe(afterStart);
  });

  it("does not modify spliceMarker — spliceMarker still works independently", () => {
    const content = "Hello world";
    // Confirm spliceMarker signature is unchanged
    expect(spliceMarker(content, "[M]", 5)).toBe("Hello[M] world");
  });
});

// ---------------------------------------------------------------------------
// commentEndAt
// ---------------------------------------------------------------------------

describe("commentEndAt", () => {
  it("returns the index just past --> for a comment starting at the given index", () => {
    const source = "text <!-- a comment --> more";
    const start = source.indexOf("<!--");
    const end = commentEndAt(source, start);
    expect(end).toBe(source.indexOf("-->") + 3);
    expect(source.slice(end - 3, end)).toBe("-->");
  });

  it("returns -1 when no --> follows", () => {
    const source = "<!-- no closing";
    const result = commentEndAt(source, 0);
    expect(result).toBe(-1);
  });

  it("returns -1 for an empty string", () => {
    expect(commentEndAt("", 0)).toBe(-1);
  });
});

// ---------------------------------------------------------------------------
// markdownSafeOffset — extended coverage
// ---------------------------------------------------------------------------

describe("markdownSafeOffset — extended coverage", () => {
  // --- out-of-range / clamping ---

  it("clamps negative offset to 0", () => {
    const content = "abc";
    expect(markdownSafeOffset(content, -5)).toBe(0);
  });

  it("clamps offset beyond content.length to content.length", () => {
    const content = "abc";
    expect(markdownSafeOffset(content, 999)).toBe(content.length);
  });

  // --- prose (safe) ---

  it("returns offset unchanged for plain prose", () => {
    const content = "Hello world\nSecond line\n";
    expect(markdownSafeOffset(content, 5)).toBe(5);
  });

  it("returns offset unchanged when offset is zero on a plain prose line", () => {
    const content = "plain text";
    expect(markdownSafeOffset(content, 0)).toBe(0);
  });

  // --- table row ---

  it("relocates offset inside a GFM table data row to the start of the next line", () => {
    // "| A | B |\n| - | - |\nfooter\n"
    const content = "header\n| A | B |\n| - | - |\nfooter\n";
    // "| A | B |" starts at index 7; pick a mid-row offset
    const pipeRowStart = content.indexOf("| A | B |");
    const offsetInRow = pipeRowStart + 3; // lands on " B "
    const result = markdownSafeOffset(content, offsetInRow);
    // Next line after "| A | B |\n" is the delimiter row
    const nextLineStart = content.indexOf("| - | - |");
    expect(result).toBe(nextLineStart);
  });

  // --- delimiter row ---

  it("relocates offset on a table delimiter row (| - | - |) to the start of the next line", () => {
    const content = "| A | B |\n| - | - |\nfooter\n";
    const sepStart = content.indexOf("| - | - |");
    const offsetInSep = sepStart + 2;
    const result = markdownSafeOffset(content, offsetInSep);
    const nextLineStart = content.indexOf("footer");
    expect(result).toBe(nextLineStart);
  });

  it("returns offset unchanged when offset is on the line AFTER a table row", () => {
    const content = "| A | B |\nfooter text\n";
    const footerStart = content.indexOf("footer");
    const result = markdownSafeOffset(content, footerStart + 2);
    expect(result).toBe(footerStart + 2);
  });

  // --- stray-pipe guard ---
  // A line that contains a `|` but does not look like a real GFM table still
  // triggers the pipe guard because the implementation detects any line whose
  // trimmed content contains `|`.

  it("relocates offset on a stray-pipe line (contains | but not a true table) to the next line", () => {
    const content = "Some text with a pipe | character here\nnext line\n";
    const pipeLineStart = content.indexOf("Some text");
    const offsetOnPipeLine = pipeLineStart + 5;
    const result = markdownSafeOffset(content, offsetOnPipeLine);
    // Any line with `|` in its trimmed content is relocated to the next line
    const nextLineStart = content.indexOf("next line");
    expect(result).toBe(nextLineStart);
  });

  // --- escaped-pipe ---
  // In raw markdown source, an escaped pipe `\|` still contains a literal `|`
  // character.  The pipe guard fires on the raw character, so a line with `\|`
  // is treated the same as any pipe-containing line.

  it("relocates offset on a line containing an escaped pipe (\\|) to the next line", () => {
    const content = "A line with \\| an escaped pipe\nnext line\n";
    const pipeLineStart = content.indexOf("A line with");
    const offsetOnPipeLine = pipeLineStart + 4;
    const result = markdownSafeOffset(content, offsetOnPipeLine);
    const nextLineStart = content.indexOf("next line");
    expect(result).toBe(nextLineStart);
  });

  // --- list marker prefix ---

  it("relocates offset inside `- ` prefix to just past the prefix (list marker zone)", () => {
    const content = "intro\n- list item text\noutro\n";
    const lineStart = content.indexOf("- list");
    // offset on the '-' character — inside the marker prefix
    const result = markdownSafeOffset(content, lineStart);
    // "- " is 2 chars; relocation = lineStart + 2
    expect(result).toBe(lineStart + 2);
  });

  it("relocates offset inside `* ` prefix to just past the prefix", () => {
    const content = "* item\n";
    const result = markdownSafeOffset(content, 0); // on the '*'
    expect(result).toBe(2); // past "* "
  });

  it("relocates offset inside `1. ` prefix to just past the prefix", () => {
    const content = "1. first item\n";
    const result = markdownSafeOffset(content, 1); // on the '.'
    expect(result).toBe(3); // past "1. "
  });

  it("relocates offset inside `+ ` prefix to just past the prefix", () => {
    const content = "+ item text\n";
    const result = markdownSafeOffset(content, 0); // on the '+'
    expect(result).toBe(2); // past "+ "
  });

  // --- list content (safe) ---

  it("returns offset unchanged when offset is in list item CONTENT past the marker prefix", () => {
    const content = "- list item text\n";
    // "- " is 2 chars; offset 5 is past the prefix, in the content
    const result = markdownSafeOffset(content, 5);
    expect(result).toBe(5);
  });

  it("returns offset unchanged for an indented list item when offset is past the marker prefix", () => {
    const content = "  - indented item\n";
    // "  - " is 4 chars; offset 6 is in content
    const result = markdownSafeOffset(content, 6);
    expect(result).toBe(6);
  });

  // --- fenced code block ---

  it("relocates offset inside a fenced code block (```) to the line after the closing fence", () => {
    const content = "before\n```\ncode line\n```\nafter\n";
    // offset inside "code line"
    const codeStart = content.indexOf("code line");
    const result = markdownSafeOffset(content, codeStart + 2);
    const afterStart = content.indexOf("after");
    expect(result).toBe(afterStart);
  });

  it("relocates offset on the opening fence line itself to the line after the closing fence", () => {
    const content = "before\n```js\ncode\n```\nafter\n";
    const openFenceStart = content.indexOf("```js");
    const result = markdownSafeOffset(content, openFenceStart + 1);
    const afterStart = content.indexOf("after");
    expect(result).toBe(afterStart);
  });

  it("relocates offset on the closing fence line to the line after the closing fence", () => {
    const content = "before\n```\ncode\n```\nafter\n";
    const closeFenceStart = content.lastIndexOf("```");
    const result = markdownSafeOffset(content, closeFenceStart + 1);
    const afterStart = content.indexOf("after");
    expect(result).toBe(afterStart);
  });

  it("returns content.length when fenced block is at the end and there is no subsequent line", () => {
    const content = "before\n```\ncode\n```";
    const codeStart = content.indexOf("code");
    const result = markdownSafeOffset(content, codeStart);
    expect(result).toBe(content.length);
  });

  it("returns offset unchanged for offset that falls BEFORE a fenced block", () => {
    const content = "before\n```\ncode\n```\nafter\n";
    const beforeEnd = content.indexOf("before") + "before".length;
    const result = markdownSafeOffset(content, beforeEnd);
    expect(result).toBe(beforeEnd);
  });

  it("handles ~~~ fenced blocks the same as ``` blocks", () => {
    const content = "text\n~~~\ncode here\n~~~\nnext\n";
    const codeStart = content.indexOf("code here");
    const result = markdownSafeOffset(content, codeStart);
    const nextStart = content.indexOf("next");
    expect(result).toBe(nextStart);
  });

  // --- unterminated fenced code block (extended) ---

  it("relocates offset inside an unterminated ``` block (no closing fence) to content.length", () => {
    const content = "intro\n```js\ncode line that | has pipes\nmore code\n";
    const moreCodeStart = content.indexOf("more code");
    const result = markdownSafeOffset(content, moreCodeStart);
    expect(result).toBe(content.length);
  });

  it("returns offset unchanged for prose before an unterminated fence", () => {
    const content = "safe prose\n```\nunfinished code\n";
    const introEnd = content.indexOf("safe prose") + "safe prose".length;
    const result = markdownSafeOffset(content, introEnd);
    expect(result).toBe(introEnd);
  });

  // --- indented fence-looking lines inside real blocks (extended) ---

  it("ignores 4-space-indented fence-looking lines when pairing real fences", () => {
    const content = "prose before\n```\n    ```nested\ncode content\n```\nprose after\n";
    const codeContentStart = content.indexOf("code content");
    const result = markdownSafeOffset(content, codeContentStart + 3);
    const afterStart = content.indexOf("prose after");
    expect(result).toBe(afterStart);
  });

  it("allows 1-3-space indented fence lines to be recognised as real fences", () => {
    // CommonMark allows up to 3 spaces of indentation on fence markers.
    const content = "before\n   ```\ncode\n   ```\nafter\n";
    const codeStart = content.indexOf("code");
    const result = markdownSafeOffset(content, codeStart);
    const afterStart = content.indexOf("after");
    expect(result).toBe(afterStart);
  });
});

// ---------------------------------------------------------------------------
// STORY-005: multi-block span reconstruction via survivingLength
//
// ADR-005 outcome (a): reuse the quote — no persisted offset wire field. The
// highlight span [start, end) is reconstructed at read time as
// [offset - survivingLength, offset). These tests prove that reconstruction is
// unambiguous for prose-multi-block, table-multi-cell, and cross-boundary quotes
// (incl. partial edits), which is what AC scenario 3 requires for outcome (a).
// ---------------------------------------------------------------------------

describe("resolveAnchor survivingLength — span reconstruction (ADR-005 reuse-the-quote)", () => {
  it("exact match: survivingLength === quote.length and [offset - survivingLength, offset) is the original span", () => {
    const source = "The quick brown fox jumps over the lazy dog.";
    const quote = "quick brown fox";
    const r = resolveAnchor(source, quote, findCommentRegions(source));
    expect(r.orphaned).toBe(false);
    expect(r.fuzzy).toBe(false);
    expect(r.survivingLength).toBe(quote.length);
    const start = r.offset! - r.survivingLength!;
    expect(start).toBe(source.indexOf(quote));
    expect(source.slice(start, r.offset!)).toBe(quote);
  });

  it("multi-block exact: a 3-paragraph span reconstructs byte-identically (start + end)", () => {
    const source = "Heading intro.\n\nMiddle paragraph body.\n\nFinal paragraph tail.";
    // Span from partway through para A, across B, into para C.
    const quote = "intro.\n\nMiddle paragraph body.\n\nFinal";
    const r = resolveAnchor(source, quote, findCommentRegions(source));
    expect(r.orphaned).toBe(false);
    expect(r.survivingLength).toBe(quote.length);
    const start = r.offset! - r.survivingLength!;
    expect(start).toBe(source.indexOf(quote));
    expect(source.slice(start, r.offset!)).toBe(quote);
  });

  it("partial edit: a partially-eroded span reports the SURVIVING length, reconstructing only the surviving region", () => {
    const quote = "alpha bravo charlie delta echo foxtrot golf hotel"; // 49 chars
    // The head was rewritten; the contiguous tail survives verbatim.
    const survivingTail = "delta echo foxtrot golf hotel"; // 29 chars
    const source = `REWRITTEN HEAD ${survivingTail} and more.`;
    const r = resolveAnchor(source, quote, findCommentRegions(source));
    expect(r.orphaned).toBe(false);
    expect(r.fuzzy).toBe(true);
    expect(r.survivingLength).toBeLessThan(quote.length);
    expect(r.survivingLength).toBeGreaterThanOrEqual(ANCHOR_MIN_SURVIVING_CHARS);
    const start = r.offset! - r.survivingLength!;
    const reconstructed = source.slice(start, r.offset!);
    // The reconstructed span is a real region of the CURRENT source AND a
    // contiguous piece of the original quote — never unrelated prose.
    expect(quote).toContain(reconstructed);
    expect(reconstructed).toContain(survivingTail);
  });

  it("eroded below the confidence bar: orphaned, survivingLength undefined (no zero-width span)", () => {
    const quote = "alpha bravo charlie delta echo foxtrot golf hotel";
    const source = "only delta survived here."; // "delta" = 5 chars < ANCHOR_MIN_SURVIVING_CHARS
    const r = resolveAnchor(source, quote, findCommentRegions(source));
    expect(r.orphaned).toBe(true);
    expect(r.offset).toBeNull();
    expect(r.survivingLength).toBeUndefined();
  });

  it("cross-boundary quote (prose + GFM table syntax) reconstructs its span", () => {
    const source = "Intro paragraph.\n\n| A | B |\n| - | - |\n| x | y |\n";
    const quote = "paragraph.\n\n| A | B"; // prose tail through into the header row
    const r = resolveAnchor(source, quote, findCommentRegions(source));
    expect(r.orphaned).toBe(false);
    expect(r.survivingLength).toBe(quote.length);
    const start = r.offset! - r.survivingLength!;
    expect(source.slice(start, r.offset!)).toBe(quote);
  });

  it("duplicate quote binds deterministically (stable, suffix-preferred last occurrence)", () => {
    const source = "foo bar baz qux. Later: foo bar baz qux again.";
    const quote = "foo bar baz qux";
    const regions = findCommentRegions(source);
    const r1 = resolveAnchor(source, quote, regions);
    const r2 = resolveAnchor(source, quote, regions);
    expect(r1).toEqual(r2); // deterministic — no Date/random/locale
    // Last-occurrence preferred (DOCIO-007 tie-break).
    expect(r1.offset).toBe(source.lastIndexOf(quote) + quote.length);
    expect(r1.offset! - r1.survivingLength!).toBe(source.lastIndexOf(quote));
  });

  it("perf-shaped: a large multi-block quote present verbatim resolves exactly (bounded, no blowup)", () => {
    const block = "lorem ipsum dolor sit amet consectetur adipiscing elit";
    const blocks: string[] = [];
    for (let i = 0; i < 40; i++) blocks.push(`${block} ${i}`);
    const source = blocks.join("\n\n");
    // Quote spans the whole document (dozens of blocks).
    const quote = source;
    const r = resolveAnchor(source, quote, findCommentRegions(source));
    expect(r.orphaned).toBe(false);
    expect(r.survivingLength).toBe(quote.length);
    expect(r.offset! - r.survivingLength!).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// STORY-005: resolveTableSafeOffset — the shared full-table-block walk now lives
// in contracts (used by docs/markers.ts).
// ---------------------------------------------------------------------------

describe("resolveTableSafeOffset (shared)", () => {
  const table = [
    "| H1 | H2 |",
    "| -- | -- |",
    "| a  | b  |",
    "| c  | d  |",
  ].join("\n");

  it("relocates an offset inside the header row to AFTER the whole multi-row table block", () => {
    const content = `${table}\nAfter the table.\n`;
    const headerMid = content.indexOf("H1");
    const result = resolveTableSafeOffset(content, headerMid);
    expect(result).toBe(content.indexOf("After the table."));
  });

  it("relocates an offset inside a middle data row past the whole table (not to the next pipe row)", () => {
    const content = `${table}\nAfter the table.\n`;
    const midRow = content.indexOf("| a");
    const result = resolveTableSafeOffset(content, midRow + 2);
    expect(result).toBe(content.indexOf("After the table."));
  });

  it("leaves a non-table (prose) offset unchanged", () => {
    const content = "Just some prose with no pipes here.\n";
    const mid = 10;
    expect(resolveTableSafeOffset(content, mid)).toBe(mid);
  });

  it("walks to content.length when the table runs to the end of the document", () => {
    const content = table; // no trailing prose
    const headerMid = content.indexOf("H1");
    expect(resolveTableSafeOffset(content, headerMid)).toBe(content.length);
  });
});
