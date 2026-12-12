// Pure unit tests for the side-by-side conflict diff (#233).
//
// No DOM, no React — conflict-diff.ts is deliberately framework-free, so the
// alignment rule can be pinned down without rendering anything.
//
// Scenarios:
//   (1) tokenizeWords round-trips the line byte for byte
//   (2) splitLines agrees with countLines — the header and the grid must never
//       contradict each other about how many lines a side has
//   (3) diffWords marks del on `a` and ins on `b`, each half joining to its input
//   (4) three-way: rows anchored on base lines; same / changed / removed / added
//   (5) both sides rewriting the SAME base line
//   (6) both sides' insertions after one anchor sit beside each other
//   (7) empty base → direct diff, ins-on-own-side
//   (8) one side entirely empty → null cells for that column
//   (9) the size guards degrade exactly as specified
//  (10) text that spells an Object.prototype key never reaches node-diff3 raw
//  (11) the DIFF_MAX_MATCHES work budget refuses repetitive input that the
//       length caps would admit

import { describe, expect, it } from "vitest";
import {
  DIFF_MAX_MATCHES,
  LINE_DIFF_MAX_LINES,
  REGION_DIFF_MAX_MATCHES,
  WORD_DIFF_MAX_TOKENS,
  buildSideBySide,
  diffWords,
  rowKind,
  splitLines,
  tokenizeWords,
  type Cell,
  type Segment,
} from "../src/ui/conflict-diff";
import { countLines } from "../src/ui/conflict-panel";

/** The text a cell actually shows, marks included. */
function cellText(cell: Cell): string {
  if (cell === null) return "";
  return cell.segments.map((s: Segment) => s.text).join("");
}

function kindsOf(cell: Cell, kind: Segment["kind"]): string[] {
  if (cell === null) return [];
  return cell.segments.filter((s) => s.kind === kind).map((s) => s.text);
}

// ---------------------------------------------------------------------------
// (1) tokenizeWords
// ---------------------------------------------------------------------------

describe("(1) tokenizeWords keeps trailing whitespace so the line round-trips", () => {
  const lines = [
    "the quick brown fox",
    "double  spaces   here",
    "  leading and trailing  ",
    "\ttabbed\tcolumns",
    "single",
    "",
  ];

  for (const line of lines) {
    it(`joins back to ${JSON.stringify(line)}`, () => {
      expect(tokenizeWords(line).join("")).toBe(line);
    });
  }

  it("splits on whitespace runs", () => {
    expect(tokenizeWords("the quick  brown fox")).toEqual([
      "the ",
      "quick  ",
      "brown ",
      "fox",
    ]);
  });

  it("an empty line has no tokens", () => {
    expect(tokenizeWords("")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (2) splitLines ↔ countLines
// ---------------------------------------------------------------------------

describe("(2) splitLines agrees with the panel's countLines", () => {
  const texts = ["", "a", "a\n", "a\nb", "a\nb\n", "a\n\nb", "\n", "a\n\n\n"];
  for (const text of texts) {
    it(`${JSON.stringify(text)} → same count both ways`, () => {
      expect(splitLines(text).length).toBe(countLines(text));
    });
  }
});

// ---------------------------------------------------------------------------
// (3) diffWords
// ---------------------------------------------------------------------------

describe("(3) diffWords marks del on a and ins on b", () => {
  it("common words stay 'same' on both halves", () => {
    const { a, b } = diffWords("base version text", "our version text");
    expect(a).toEqual([
      { kind: "del", text: "base " },
      { kind: "same", text: "version text" },
    ]);
    expect(b).toEqual([
      { kind: "ins", text: "our " },
      { kind: "same", text: "version text" },
    ]);
  });

  it("each half joins back to its own input", () => {
    const left = "alpha beta gamma delta";
    const right = "alpha gamma epsilon delta";
    const { a, b } = diffWords(left, right);
    expect(a.map((s) => s.text).join("")).toBe(left);
    expect(b.map((s) => s.text).join("")).toBe(right);
  });

  it("identical lines carry no marks", () => {
    const { a, b } = diffWords("same line", "same line");
    expect(a).toEqual([{ kind: "same", text: "same line" }]);
    expect(b).toEqual([{ kind: "same", text: "same line" }]);
  });
});

// ---------------------------------------------------------------------------
// (4) three-way alignment
// ---------------------------------------------------------------------------

describe("(4) three-way rows are anchored on the base's lines", () => {
  it("same / changed / removed / added land on the right rows", () => {
    // base:   l1 l2 l3
    // ours:   l1 l2-mine l3 l4     (rewrote l2, appended l4)
    // theirs: l1 l2 l3-theirs      (rewrote l3)
    const sbs = buildSideBySide("l1\nl2\nl3", "l1\nl2-mine\nl3\nl4", "l1\nl2\nl3-theirs");
    expect(sbs.mode).toBe("three-way");
    expect(sbs.rows).toHaveLength(4);

    const [r0, r1, r2, r3] = sbs.rows;

    expect(rowKind(r0!)).toBe("same");
    expect(cellText(r0!.left)).toBe("l1");
    expect(cellText(r0!.right)).toBe("l1");

    // ours rewrote base line 2; theirs left it alone
    expect(r1!.left?.kind).toBe("changed");
    expect(r1!.right?.kind).toBe("same");
    expect(kindsOf(r1!.left, "del")).toEqual(["l2"]);
    expect(kindsOf(r1!.left, "ins")).toEqual(["l2-mine"]);
    expect(cellText(r1!.right)).toBe("l2");

    // theirs rewrote base line 3; ours left it alone
    expect(r2!.left?.kind).toBe("same");
    expect(r2!.right?.kind).toBe("changed");
    expect(kindsOf(r2!.right, "ins")).toEqual(["l3-theirs"]);

    // ours appended a line the base never had — empty cell opposite
    expect(r3!.left?.kind).toBe("added");
    expect(kindsOf(r3!.left, "ins")).toEqual(["l4"]);
    expect(r3!.right).toBeNull();
    expect(rowKind(r3!)).toBe("added");
  });

  it("a line one side deleted renders as removed base text, struck through", () => {
    const sbs = buildSideBySide("keep\ndrop", "keep", "keep\ndrop");
    expect(sbs.rows).toHaveLength(2);
    const row = sbs.rows[1]!;
    expect(row.left?.kind).toBe("removed");
    // The removed cell shows the BASE text — that is what is going away.
    expect(cellText(row.left)).toBe("drop");
    expect(kindsOf(row.left, "del")).toEqual(["drop"]);
    expect(row.right?.kind).toBe("same");
    expect(rowKind(row)).toBe("removed");
  });

  it("an insertion before the first base line is anchored ahead of it", () => {
    const sbs = buildSideBySide("body", "intro\nbody", "body");
    expect(sbs.rows).toHaveLength(2);
    expect(sbs.rows[0]!.left?.kind).toBe("added");
    expect(cellText(sbs.rows[0]!.left)).toBe("intro");
    expect(sbs.rows[0]!.right).toBeNull();
    expect(sbs.rows[1]!.left?.kind).toBe("same");
  });
});

// ---------------------------------------------------------------------------
// (5) both sides rewrote the same base line
// ---------------------------------------------------------------------------

describe("(5) both sides rewriting one base line share the row", () => {
  it("each column shows its own text with del/ins against the base", () => {
    const sbs = buildSideBySide(
      "base version text",
      "our version text",
      "their version text"
    );
    expect(sbs.rows).toHaveLength(1);
    const row = sbs.rows[0]!;
    expect(row.left?.kind).toBe("changed");
    expect(row.right?.kind).toBe("changed");
    // The merged reading: the base word each side dropped, then its own word.
    expect(kindsOf(row.left, "del")).toEqual(["base "]);
    expect(kindsOf(row.left, "ins")).toEqual(["our "]);
    expect(kindsOf(row.right, "del")).toEqual(["base "]);
    expect(kindsOf(row.right, "ins")).toEqual(["their "]);
    // The unchanged tail is shared and unmarked on both sides.
    expect(kindsOf(row.left, "same")).toEqual(["version text"]);
    expect(kindsOf(row.right, "same")).toEqual(["version text"]);
    expect(rowKind(row)).toBe("changed");
  });
});

// ---------------------------------------------------------------------------
// (6) paired insertions
// ---------------------------------------------------------------------------

describe("(6) both sides' insertions after one anchor are laid side by side", () => {
  it("ours row i sits beside theirs row i, padded with null", () => {
    const sbs = buildSideBySide("anchor", "anchor\no1\no2", "anchor\nt1");
    expect(sbs.rows).toHaveLength(3);
    expect(sbs.rows[0]!.left?.kind).toBe("same");

    // Same anchor → the two additions face each other rather than stacking.
    expect(cellText(sbs.rows[1]!.left)).toBe("o1");
    expect(cellText(sbs.rows[1]!.right)).toBe("t1");
    expect(sbs.rows[1]!.left?.kind).toBe("added");
    expect(sbs.rows[1]!.right?.kind).toBe("added");

    // Ours added one more than theirs — the shorter side pads with null.
    expect(cellText(sbs.rows[2]!.left)).toBe("o2");
    expect(sbs.rows[2]!.right).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// (7) empty base → direct
// ---------------------------------------------------------------------------

describe("(7) an empty base falls back to a direct diff", () => {
  it("mode is direct and each side's unique words are ins on its OWN side", () => {
    const sbs = buildSideBySide("", "alpha beta", "alpha gamma");
    expect(sbs.mode).toBe("direct");
    expect(sbs.rows).toHaveLength(1);
    const row = sbs.rows[0]!;
    expect(kindsOf(row.left, "ins")).toEqual(["beta"]);
    expect(kindsOf(row.right, "ins")).toEqual(["gamma"]);
    // No del marks in direct mode — there is no ancestor to have dropped.
    expect(kindsOf(row.left, "del")).toEqual([]);
    expect(kindsOf(row.right, "del")).toEqual([]);
    // In direct mode each cell reproduces its own line exactly.
    expect(cellText(row.left)).toBe("alpha beta");
    expect(cellText(row.right)).toBe("alpha gamma");
  });

  it("a whitespace-only base is treated as empty", () => {
    expect(buildSideBySide("   \n  ", "a", "b").mode).toBe("direct");
  });

  it("lines only one side has become added rows with a null opposite", () => {
    const sbs = buildSideBySide("", "shared\nmine", "shared");
    expect(sbs.mode).toBe("direct");
    expect(sbs.rows).toHaveLength(2);
    expect(sbs.rows[0]!.left?.kind).toBe("same");
    expect(sbs.rows[1]!.left?.kind).toBe("added");
    expect(sbs.rows[1]!.right).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// (8) one side entirely empty
// ---------------------------------------------------------------------------

describe("(8) a side that is entirely empty renders as null cells", () => {
  it("with a base, every left cell is null and the right still diffs", () => {
    const sbs = buildSideBySide("b1\nb2", "", "b1\nb2x");
    expect(sbs.rows).toHaveLength(2);
    for (const row of sbs.rows) expect(row.left).toBeNull();
    expect(sbs.rows[0]!.right?.kind).toBe("same");
    expect(sbs.rows[1]!.right?.kind).toBe("changed");
  });

  it("with no base, the surviving side is all added rows", () => {
    const sbs = buildSideBySide("", "", "only\ntheirs");
    expect(sbs.mode).toBe("direct");
    expect(sbs.rows).toHaveLength(2);
    for (const row of sbs.rows) {
      expect(row.left).toBeNull();
      expect(row.right?.kind).toBe("added");
    }
  });

  it("both sides empty produces no rows at all", () => {
    expect(buildSideBySide("base", "", "").rows.every((r) => r.left === null && r.right === null))
      .toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (9) size guards
// ---------------------------------------------------------------------------

describe("(9) the size guards degrade rather than hang", () => {
  it("past WORD_DIFF_MAX_TOKENS a pair renders with NO marks", () => {
    const huge = Array.from({ length: WORD_DIFF_MAX_TOKENS + 1 }, (_, i) => `w${i}`).join(" ");
    const { a, b } = diffWords(huge, "short line");
    expect(a).toEqual([{ kind: "same", text: huge }]);
    expect(b).toEqual([{ kind: "same", text: "short line" }]);
  });

  it("a changed cell past the word guard keeps the side's text, unmarked", () => {
    const huge = Array.from({ length: WORD_DIFF_MAX_TOKENS + 1 }, (_, i) => `w${i}`).join(" ");
    const sbs = buildSideBySide("base line", huge, "base line");
    const row = sbs.rows[0]!;
    expect(row.left?.kind).toBe("changed");
    expect(row.left?.segments).toEqual([{ kind: "same", text: huge }]);
  });

  it("past LINE_DIFF_MAX_LINES the region is zipped raw with no marks", () => {
    const many = Array.from({ length: LINE_DIFF_MAX_LINES + 1 }, (_, i) => `l${i}`).join("\n");
    const sbs = buildSideBySide("", many, "t0\nt1");
    expect(sbs.mode).toBe("too-large");
    expect(sbs.rows).toHaveLength(LINE_DIFF_MAX_LINES + 1);
    expect(sbs.rows[0]!.left?.kind).toBe("same");
    expect(cellText(sbs.rows[0]!.left)).toBe("l0");
    expect(cellText(sbs.rows[0]!.right)).toBe("t0");
    // The shorter side pads with null rather than inventing text.
    expect(sbs.rows[2]!.right).toBeNull();
    for (const row of sbs.rows) {
      expect(kindsOf(row.left, "ins")).toEqual([]);
      expect(kindsOf(row.left, "del")).toEqual([]);
    }
  });

  it("a huge BASE trips the guard too — alignment is O(base × side)", () => {
    const many = Array.from({ length: LINE_DIFF_MAX_LINES + 1 }, (_, i) => `b${i}`).join("\n");
    expect(buildSideBySide(many, "a", "b").mode).toBe("too-large");
  });

  it("the guards are the documented constants", () => {
    expect(WORD_DIFF_MAX_TOKENS).toBe(2000);
    expect(LINE_DIFF_MAX_LINES).toBe(3000);
  });
});

// ---------------------------------------------------------------------------
// (10) Object.prototype keys as lines and tokens
//
// node-diff3 buckets items in a PLAIN OBJECT keyed by the item text, so a line
// or a line-final token spelling an inherited property name ("constructor",
// "toString", …) used to throw out of the render and unmount the whole tree.
// The inputs are interned to integers now; these pin every call site.
// ---------------------------------------------------------------------------

const PROTO_KEYS = [
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "__proto__",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "__defineGetter__",
];

describe("(10) Object.prototype keys never reach node-diff3 raw", () => {
  for (const key of PROTO_KEYS) {
    it(`three-way: a line-final token ${JSON.stringify(key)} on both sides`, () => {
      const sbs = buildSideBySide(
        `Use the guard ${key}`,
        `Use the guard ${key}`,
        `Prefer Object.hasOwn over ${key}`
      );
      expect(sbs.mode).toBe("three-way");
      expect(sbs.rows).toHaveLength(1);
      // Left is unchanged against the base; right rewrote the line and the
      // shared last word is a "same" segment — the interning must keep the
      // two sides in ONE table or nothing would match.
      expect(sbs.rows[0]?.left?.kind).toBe("same");
      expect(sbs.rows[0]?.right?.kind).toBe("changed");
      expect(kindsOf(sbs.rows[0]?.right ?? null, "same").join("")).toContain(key);
    });

    it(`direct: whole lines equal to ${JSON.stringify(key)}`, () => {
      const sbs = buildSideBySide("", `a\n${key}`, `a\n${key}\nb`);
      expect(sbs.mode).toBe("direct");
      expect(sbs.rows.map((r) => [r.left?.kind ?? null, r.right?.kind ?? null])).toEqual([
        ["same", "same"],
        ["same", "same"],
        [null, "added"],
      ]);
    });
  }

  it("diffWords with a prototype key as the only differing word", () => {
    const { a, b } = diffWords("call toString", "call valueOf");
    expect(kindsOf({ kind: "changed", segments: a }, "del")).toEqual(["toString"]);
    expect(kindsOf({ kind: "changed", segments: b }, "ins")).toEqual(["valueOf"]);
  });

  it("three-way: a whole base line that is a prototype key, deleted on one side", () => {
    const sbs = buildSideBySide("a\nconstructor\nz", "a\nz", "a\nconstructor\nz");
    expect(sbs.mode).toBe("three-way");
    expect(sbs.rows[1]?.left?.kind).toBe("removed");
    expect(sbs.rows[1]?.right?.kind).toBe("same");
  });
});

// ---------------------------------------------------------------------------
// (11) The work budget — a length cap is not a cost cap
// ---------------------------------------------------------------------------

describe("(11) DIFF_MAX_MATCHES refuses repetitive input under the length caps", () => {
  // 1,000 paragraphs separated by blank lines: 2,000 lines, far inside
  // LINE_DIFF_MAX_LINES, but the blank lines alone are 1,000 × 1,000 matching
  // pairs — the shape that cost 1.7 s of synchronous render.
  const paragraphs = (word: string): string =>
    Array.from({ length: 1000 }, (_, i) => `p${i} ${word}`).join("\n\n");

  it("three-way: blank-line-separated paragraphs degrade to too-large", () => {
    const base = paragraphs("base");
    const sbs = buildSideBySide(base, paragraphs("ours"), paragraphs("theirs"));
    expect(splitLines(base).length).toBeLessThan(LINE_DIFF_MAX_LINES);
    expect(sbs.mode).toBe("too-large");
    // The raw zip still shows every line of both sides, unmarked.
    expect(sbs.rows).toHaveLength(1999);
    expect(sbs.rows.every((r) => r.left?.kind === "same" && r.right?.kind === "same")).toBe(true);
  });

  it("direct: the same shape with no base also degrades", () => {
    const sbs = buildSideBySide("", paragraphs("ours"), paragraphs("theirs"));
    expect(sbs.mode).toBe("too-large");
  });

  it("word level: a long line from a tiny vocabulary renders unmarked", () => {
    // 1,500 tokens from 8 words on each side is ~280k matching pairs while
    // sitting under WORD_DIFF_MAX_TOKENS.
    const vocab = ["the", "a", "of", "to", "and", "in", "is", "it"];
    const line = (seed: number): string =>
      Array.from({ length: 1500 }, (_, i) => vocab[(i * 7 + seed) % vocab.length]).join(" ");
    expect(1500).toBeLessThan(WORD_DIFF_MAX_TOKENS);
    const { a, b } = diffWords(line(0), line(3));
    expect(a).toEqual([{ kind: "same", text: line(0) }]);
    expect(b).toEqual([{ kind: "same", text: line(3) }]);
  });

  it("the REGION pool bounds the sum of every word diff, not just each one", () => {
    // 100 lines of 300 repeated tokens, every line rewritten on both sides:
    // each word diff is ~90k matches (under DIFF_MAX_MATCHES) but 200 of them
    // are 18M — the shape that cost seconds with only a per-call cap. The
    // first pairs are marked; once the pool is spent the rest render as an
    // unmarked "changed" cell, and the region still shows every line.
    const line = (tail: string): string => `${Array.from({ length: 300 }, () => "x").join(" ")} ${tail}`;
    const side = (tag: string): string =>
      Array.from({ length: 100 }, (_, i) => line(`${tag}${i}`)).join("\n");
    const sbs = buildSideBySide(side("b"), side("o"), side("t"));
    expect(sbs.mode).toBe("three-way");
    expect(sbs.rows).toHaveLength(100);
    expect(sbs.rows.every((r) => r.left?.kind === "changed" && r.right?.kind === "changed")).toBe(true);
    const marked = sbs.rows.filter((r) => kindsOf(r.left, "ins").length > 0).length;
    expect(marked).toBeGreaterThan(0);
    expect(marked).toBeLessThan(100);
    // The tail rows carry the side's own text, unmarked — never a wrong mark.
    const last = sbs.rows[99]?.left;
    expect(last?.segments).toEqual([{ kind: "same", text: line("o99") }]);
    expect(REGION_DIFF_MAX_MATCHES).toBeGreaterThan(DIFF_MAX_MATCHES);
  });

  it("an ordinary region is nowhere near the budget", () => {
    // Two 200-word paragraphs with common English words: a few thousand pairs.
    const words = "the quick brown fox jumps over the lazy dog and the cat sat on the mat".split(" ");
    const para = Array.from({ length: 200 }, (_, i) => words[i % words.length]).join(" ");
    const sbs = buildSideBySide(para, para + " plus", para + " more");
    expect(sbs.mode).toBe("three-way");
    expect(sbs.rows[0]?.left?.kind).toBe("changed");
    expect(DIFF_MAX_MATCHES).toBe(100_000);
  });
});
