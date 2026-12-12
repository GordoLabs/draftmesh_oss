// Locating a marker's anchored text in the source (epic #406 Phase 2).
//
// The rule under test is ONE rule: the anchored occurrence is the one that ENDS
// at the marker's own offset. Every case here is a way that rule differs from
// "find the quote in the document" — a repeated phrase, a stacked marker, a
// quote that isn't there at all — plus the coordinate-space claim (JS-string
// indices, so an emoji earlier in the document does not shift anything).
//
// No jsdom: this is a pure string function and nothing here touches a DOM.

import { describe, expect, it } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { anchorRangeFor } from "../src/workspaces/anchor-range";

/** A marker anchored to `anchor`, sitting at `spliceByteOffset`. */
function marker(over: Partial<Annotation> & { anchor?: string; spliceByteOffset: number }): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "Maya Chen",
    status: "open",
    replies: [],
    payload: { text: "…" },
    ...over,
  } as Annotation;
}

/** Serialize a marker envelope the way the document holds one — bytes only; nothing here parses it. */
function envelope(id: string): string {
  return `<!-- @draftmesh{"v":1,"type":"comment","id":"${id}"} -->`;
}

describe("anchorRangeFor", () => {
  it("picks the occurrence that ENDS at the marker's offset", () => {
    const anchor = "file on disk is truth";
    const source = `The ${anchor}, always.\n`;
    const at = source.indexOf(anchor) + anchor.length;

    expect(anchorRangeFor(source, marker({ anchor, spliceByteOffset: at }))).toEqual({
      from: source.indexOf(anchor),
      to: at,
    });
  });

  it("does NOT choose an earlier duplicate of the same quote", () => {
    const anchor = "the merge path";
    // Same words twice; the marker sits after the SECOND one.
    const source = `We rewrote ${anchor} last spring.\n\nNobody has touched ${anchor} since.\n`;
    const second = source.lastIndexOf(anchor);
    const at = second + anchor.length;

    const range = anchorRangeFor(source, marker({ anchor, spliceByteOffset: at }));

    expect(range).toEqual({ from: second, to: at });
    expect(range!.from).not.toBe(source.indexOf(anchor));
  });

  it("finds the anchor behind a STACKED marker's envelope (two comments, one passage)", () => {
    const anchor = "seats are per-principal";
    // The second comment on the same words serializes after the first one, so
    // its offset is past that envelope and the exact test misses by its width.
    const prefix = `Billing note: ${anchor}`;
    const source = `${prefix}${envelope("c-1")}${envelope("c-2")} — see ADR-008.\n`;
    const at = prefix.length + envelope("c-1").length;

    expect(anchorRangeFor(source, marker({ id: "c-2", anchor, spliceByteOffset: at }))).toEqual({
      from: prefix.length - anchor.length,
      to: prefix.length,
    });
  });

  it("keeps markdown noise in the quote — a stored anchor is a RAW source slice", () => {
    const anchor = "**never** a sidecar `store`";
    const source = `Markers are ${anchor} of any kind.\n`;
    const at = source.indexOf(anchor) + anchor.length;

    expect(anchorRangeFor(source, marker({ anchor, spliceByteOffset: at }))).toEqual({
      from: source.indexOf(anchor),
      to: at,
    });
  });

  it("refuses a preceding occurrence across a blank line (different block)", () => {
    const anchor = "one engine";
    const source = `ADR-001 named ${anchor}.\n\nA later paragraph, unrelated.\n`;
    // An offset in the SECOND block, with the only occurrence back in the first.
    const at = source.length - 1;

    expect(anchorRangeFor(source, marker({ anchor, spliceByteOffset: at }))).toBeNull();
  });

  it("returns null for a quote that is absent, empty, or missing entirely", () => {
    const source = "Plain prose with nothing quoted.\n";
    expect(anchorRangeFor(source, marker({ anchor: "words never written", spliceByteOffset: 20 }))).toBeNull();
    expect(anchorRangeFor(source, marker({ anchor: "", spliceByteOffset: 20 }))).toBeNull();
    expect(anchorRangeFor(source, marker({ anchor: "   ", spliceByteOffset: 20 }))).toBeNull();
    expect(anchorRangeFor(source, marker({ spliceByteOffset: 20 }))).toBeNull();
  });

  it("returns null for an ORPHANED marker rather than re-anchoring it", () => {
    // The quote is still findable — the daemon has said it is not the passage.
    const anchor = "a passage that moved";
    const source = `Elsewhere: ${anchor}.\n`;
    const at = source.indexOf(anchor) + anchor.length;

    expect(anchorRangeFor(source, marker({ anchor, spliceByteOffset: at, orphaned: true }))).toBeNull();
  });

  it("returns null when the only occurrence starts AFTER the marker's offset", () => {
    const anchor = "later words";
    const source = `A short lead-in, then ${anchor}.\n`;
    // Offset before the quote begins: nothing anchored can end here.
    expect(anchorRangeFor(source, marker({ anchor, spliceByteOffset: 5 }))).toBeNull();
  });

  it("reports JS-STRING indices — an astral character earlier in the doc shifts them by 2, not 1", () => {
    const anchor = "the sync/merge path";
    const lead = "Careful 🧨 here: ";
    const source = `${lead}${anchor} is high-risk.\n`;
    const from = lead.length; // 17 UTF-16 units — 16 code points
    const at = from + anchor.length;

    // Sanity: the lead really does contain a surrogate pair.
    expect([...lead].length).toBe(lead.length - 1);

    const range = anchorRangeFor(source, marker({ anchor, spliceByteOffset: at }));
    expect(range).toEqual({ from, to: at });
    expect(source.slice(range!.from, range!.to)).toBe(anchor);
  });

  it("rejects an out-of-range offset instead of guessing", () => {
    const source = "Short.\n";
    expect(anchorRangeFor(source, marker({ anchor: "Short", spliceByteOffset: 999 }))).toBeNull();
    expect(anchorRangeFor(source, marker({ anchor: "Short", spliceByteOffset: -1 }))).toBeNull();
  });
});

describe("issue #465: a list item's marker follows the whole list", () => {
  it("crosses a LOOSE list's blank lines back to the item — they are inside the one block", () => {
    const source = `- one\n\n- two\n\n- three\n${envelope("c-2")}\n\nAfter.\n`;
    const at = source.indexOf("<!--");
    const range = anchorRangeFor(source, marker({ anchor: "- two", spliceByteOffset: at }));
    expect(range).toEqual({ from: source.indexOf("- two"), to: source.indexOf("- two") + "- two".length });
  });

  it("…a tight list needs no exception at all, and a legacy between-items marker still binds the item above", () => {
    const tight = `- one\n- two\n- three\n${envelope("c-2")}\n`;
    expect(anchorRangeFor(tight, marker({ anchor: "- two", spliceByteOffset: tight.indexOf("<!--") }))).toEqual({
      from: tight.indexOf("- two"),
      to: tight.indexOf("- two") + 5,
    });
    const legacy = `- one\n- two\n${envelope("c-2")}\n- three\n`;
    expect(anchorRangeFor(legacy, marker({ anchor: "- two", spliceByteOffset: legacy.indexOf("<!--") }))).toEqual({
      from: legacy.indexOf("- two"),
      to: legacy.indexOf("- two") + 5,
    });
  });

  it("still refuses when the blank line is AFTER the list — the marker is past a different block", () => {
    const source = `- one\n- two\n\nA paragraph.\n${envelope("c-2")}\n`;
    expect(anchorRangeFor(source, marker({ anchor: "- two", spliceByteOffset: source.indexOf("<!--") }))).toBeNull();
  });
});
