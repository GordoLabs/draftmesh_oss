// #740 D1: the one definition of a version number. `vN` counts the versions
// whose TEXT changed; an annotation-only version carries the number of the
// text it sits on. Every surface (host and web) counts through this function.
import { describe, expect, it } from "vitest";
import { textVersionOrdinal, versionNumberLabel } from "@draftmesh/engine/history/text-ordinal";

describe("textVersionOrdinal", () => {
  // Newest first: approval, comment, text edit, comment, root.
  const flags = [false, false, true, false, true];

  it("a text edit advances the number", () => {
    expect(textVersionOrdinal(flags, true, 4)).toBe(1);
    expect(textVersionOrdinal(flags, true, 2)).toBe(2);
  });

  it("an annotation-only version does not: it reads the text it sits on", () => {
    expect(textVersionOrdinal(flags, true, 3)).toBe(1);
    expect(textVersionOrdinal(flags, true, 1)).toBe(2);
    expect(textVersionOrdinal(flags, true, 0)).toBe(2);
  });

  it("eight annotation writes on one text are all v1 (Dana's PRD)", () => {
    const dana = [false, false, false, false, false, false, false, false, true];
    for (let i = 0; i < dana.length; i += 1) expect(textVersionOrdinal(dana, true, i)).toBe(1);
  });

  it("a rollback is a text change and takes the next number; nothing is renumbered", () => {
    // Newest first: restore of v1's text, edit (v2), root (v1).
    const restored = [true, true, true];
    expect(textVersionOrdinal(restored, true, 0)).toBe(3);
    expect(textVersionOrdinal(restored, true, 1)).toBe(2);
    expect(textVersionOrdinal(restored, true, 2)).toBe(1);
  });

  it("an approval after annotations has the number of its pin and of the tip", () => {
    // Newest first: approval, ask, comment, comment, root. The approval pins
    // the document's version before its own write (the ask). The chip reads
    // the pin, History reads the approval's own row, Review reads the tip.
    const signed = [false, false, false, false, true];
    const chip = textVersionOrdinal(signed, true, 1);
    const historyRow = textVersionOrdinal(signed, true, 0);
    const review = textVersionOrdinal(signed, true, 0);
    expect([chip, historyRow, review]).toEqual([1, 1, 1]);
  });

  it("a markerless format numbers as before: every version is a text change", () => {
    const json = [true, true, true, true];
    expect(json.map((_, i) => textVersionOrdinal(json, true, i))).toEqual([4, 3, 2, 1]);
  });

  it("omits rather than guesses (I4)", () => {
    expect(textVersionOrdinal(flags, false, 0)).toBeNull();
    expect(textVersionOrdinal(null, true, 0)).toBeNull();
    expect(textVersionOrdinal(undefined, true, 0)).toBeNull();
    expect(textVersionOrdinal(flags, true, -1)).toBeNull();
    expect(textVersionOrdinal(flags, true, 5)).toBeNull();
    expect(textVersionOrdinal([], true, 0)).toBeNull();
    // One unflagged entry anywhere, even newer than the version asked about.
    expect(textVersionOrdinal([undefined, false, true], true, 2)).toBeNull();
    expect(textVersionOrdinal([false, undefined, true], true, 0)).toBeNull();
    // No "v0": a list whose oldest entry is not a text change is not a real list.
    expect(textVersionOrdinal([false, false], true, 0)).toBeNull();
  });
});

it("versionNumberLabel words a text version and an annotation on it", () => {
  expect(versionNumberLabel(18, true)).toBe("v18");
  expect(versionNumberLabel(18, false)).toBe("on v18");
});
