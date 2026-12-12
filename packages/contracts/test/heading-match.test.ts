import { describe, expect, it } from "vitest";
import {
  MAX_HEADING_LINE_LENGTH,
  TABLE_DELIMITER_RE,
  matchAtxHeading,
  matchBlockquoteAtxHeading,
  matchListAtxHeading,
  replaceInlineLinks,
} from "../src/markers/heading-match.js";
import { listSectionHeadings, resolveSectionAnchor } from "../src/markers/section-anchor.js";

// Issue #1051. The pre-fix regexes, kept ONLY here as the differential oracle:
// shipped slugs are minted from their captures, so the linear replacements must
// reproduce them exactly. Never call these on long input — they are the ReDoS.
const OLD_ATX_HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const OLD_BLOCKQUOTE_ATX_RE = /^ {0,3}((?:>[ \t]?)+)(#{1,6})\s+(.+?)\s*#*\s*$/;
const OLD_LIST_ATX_RE = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+)(#{1,6})\s+(.+?)\s*#*\s*$/;
const OLD_TABLE_DELIMITER_RE =
  /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*\r?$/;
const OLD_IMAGE_RE = /!\[([^\]]*)\]\([^)]*\)/g;
const OLD_LINK_RE = /\[([^\]]*)\]\([^)]*\)/g;

function oldAtx(line: string): { level: number; text: string } | null {
  const m = OLD_ATX_HEADING_RE.exec(line);
  return m === null ? null : { level: (m[1] as string).length, text: m[2] as string };
}
function oldQuoted(line: string): { prefix: string; level: number; text: string } | null {
  const m = OLD_BLOCKQUOTE_ATX_RE.exec(line);
  return m === null
    ? null
    : { prefix: m[1] as string, level: (m[2] as string).length, text: m[3] as string };
}
function oldListed(line: string): { prefix: string; level: number; text: string } | null {
  const m = OLD_LIST_ATX_RE.exec(line);
  return m === null
    ? null
    : {
        prefix: `${m[1] as string}${m[2] as string}${m[3] as string}`,
        level: (m[4] as string).length,
        text: m[5] as string,
      };
}

function expectSameHeading(line: string): void {
  expect(matchAtxHeading(line), JSON.stringify(line)).toEqual(oldAtx(line));
  expect(matchBlockquoteAtxHeading(line), JSON.stringify(line)).toEqual(oldQuoted(line));
  expect(matchListAtxHeading(line), JSON.stringify(line)).toEqual(oldListed(line));
}

/** mulberry32 — a fixed seed keeps the fuzz reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomString(next: () => number, alphabet: string[], maxLen: number): string {
  const len = Math.floor(next() * (maxLen + 1));
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(next() * alphabet.length)] as string;
  return out;
}

const HEADING_BODIES = [
  "",
  " ",
  "  ",
  "\t",
  " \t ",
  "\r",
  " \r",
  "  \r",
  " Title",
  " Title\r",
  " Title  \r",
  "\tTitle\t",
  " Title #",
  " Title ##  ",
  " Title ## \r",
  " Title#",
  " Title #x",
  " ###",
  " # #",
  " #",
  " # ",
  "   #   ",
  " a\rb",
  " a\r",
  " \r a",
  " a b",
  "  ",
  "   ",
  " Title ",
  "  ",
  " Ti tle   with   spaces   ##   ",
  " `code` ## # ",
  " [link](u) #",
  " Title <!-- @draftmesh{} --> ##",
  "#",
  "Title",
];

describe("heading matchers — differential against the pre-#1051 regexes", () => {
  it("agree on a hand-written corpus (CRLF, `#` without space, only `#`, `# ###`, trailing ws, blockquote and list)", () => {
    const prefixes = [
      "",
      " ",
      "   ",
      "    ",
      "\t",
      ">",
      "> ",
      ">>",
      "> > ",
      ">\t",
      " >",
      "- ",
      "-\t",
      "+  ",
      "* ",
      "1. ",
      "1) ",
      "10. ",
      "123456789. ",
      "1234567890. ",
      " - ",
      "-",
    ];
    const hashes = ["#", "##", "######", "#######"];
    const lines: string[] = ["", "#", "######", "#######", "# ###", "#\r", "# \r", "#Title", "# Title\r"];
    for (const prefix of prefixes) {
      for (const hash of hashes) {
        for (const body of HEADING_BODIES) lines.push(`${prefix}${hash}${body}`);
      }
    }
    for (const line of lines) expectSameHeading(line);
    // The odd captures the replacement must keep (slugs depend on them).
    expect(matchAtxHeading("# ###")).toEqual({ level: 1, text: "#" });
    expect(matchAtxHeading("#   ")).toEqual({ level: 1, text: " " });
    expect(matchAtxHeading("# \r")).toBeNull();
    expect(matchAtxHeading("#  \r")).toEqual({ level: 1, text: " " });
    expect(matchAtxHeading("## Title ##\r")).toEqual({ level: 2, text: "Title" });
    expect(matchAtxHeading("#Title")).toBeNull();
    expect(matchAtxHeading("####### x")).toBeNull();
  });

  it("agree on a seeded fuzz of heading-shaped lines", () => {
    const next = rng(1051);
    const prefixes = ["", " ", "   ", "> ", ">>", "> >", "- ", "1. ", "1)\t", "  * "];
    const alphabet = [" ", " ", "\t", "#", "#", "a", "b", "\r", " ", " ", ">", "-", "1", "."];
    for (let n = 0; n < 30000; n++) {
      const prefix = prefixes[Math.floor(next() * prefixes.length)] as string;
      const hashes = "#".repeat(1 + Math.floor(next() * 7));
      expectSameHeading(`${prefix}${hashes}${randomString(next, alphabet, 10)}`);
      expectSameHeading(randomString(next, alphabet, 10));
    }
  });

  it("replaceInlineLinks agrees with the old image and link replaces", () => {
    const next = rng(230);
    const alphabet = ["[", "[", "]", "]", "(", ")", "!", "a", " ", "\n"];
    const corpus = [
      "",
      "[a](b)",
      "![a](b)",
      "[a[b](c)",
      "[a](b) and [c](d)",
      "![x](y)[z](w)",
      "[a] (b)",
      "[a](b",
      "[[[[",
      "]]](((",
      "[a](b)c)",
      "![![a](b)](c)",
      "[a\nb](c\nd)",
    ];
    for (let n = 0; n < 30000; n++) corpus.push(randomString(next, alphabet, 14));
    for (const text of corpus) {
      expect(replaceInlineLinks(text, true), JSON.stringify(text)).toBe(
        text.replace(OLD_IMAGE_RE, "$1")
      );
      expect(replaceInlineLinks(text, false), JSON.stringify(text)).toBe(
        text.replace(OLD_LINK_RE, "$1")
      );
    }
  });

  it("TABLE_DELIMITER_RE accepts exactly the old delimiter-row language", () => {
    const next = rng(161);
    const alphabet = ["|", "-", "-", ":", " ", "\t", "\r", "x"];
    const corpus = ["---", "|---|", "| --- | :-: |", "|-|-", " |:--|--:|  \r", "| - |   x", "|--| |"];
    for (let n = 0; n < 30000; n++) corpus.push(randomString(next, alphabet, 12));
    for (const line of corpus) {
      expect(TABLE_DELIMITER_RE.test(line), JSON.stringify(line)).toBe(OLD_TABLE_DELIMITER_RE.test(line));
    }
  });
});

describe("heading scan stays linear on pathological lines (#1051)", () => {
  const KB64 = 64 * 1024;
  const nearCap = MAX_HEADING_LINE_LENGTH - 16;
  // The pre-fix regex took 0.39 s on a 1 KB line and 26 s on 4 KB; measured
  // after the fix, each of these runs in about a millisecond. 50 ms leaves room
  // for a loaded shared machine while still failing on any super-linear path.
  const BOUND_MS = 50;

  function timed(source: string): number {
    listSectionHeadings(source); // warm up the JIT on this shape
    const t0 = performance.now();
    listSectionHeadings(source);
    resolveSectionAnchor(source, { kind: "heading", slug: "a", quote: null });
    return performance.now() - t0;
  }

  const shapes: Array<[string, (n: number) => string]> = [
    ["ATX, long whitespace run then a refused char", (n) => `# a${" ".repeat(n)}\ra`],
    ["ATX, long whitespace run then text", (n) => `# a${" ".repeat(n)}b`],
    ["blockquote ATX, long whitespace run", (n) => `> # a${" ".repeat(n)}\ra`],
    ["list ATX, long whitespace run", (n) => `- # a${" ".repeat(n)}\ra`],
    ["ATX of `[`", (n) => `# ${"[".repeat(n)}`],
    ["ATX of `![`", (n) => `# ${"![".repeat(n / 2)}`],
    ["table delimiter then long whitespace", (n) => `| a |\n|-${" ".repeat(n)}x`],
    ["setext paragraph of `[`", (n) => `${"[".repeat(n)}\n===`],
  ];

  for (const [name, build] of shapes) {
    it(`${name}: 64 KB line`, () => {
      expect(timed(build(KB64))).toBeLessThan(BOUND_MS);
    });
    it(`${name}: just under the cap`, () => {
      expect(timed(build(nearCap))).toBeLessThan(BOUND_MS);
    });
  }

  it("a long run of blockquoted headings walks each blockquote once", () => {
    // 20,000 lines took 24 s when every heading re-walked the whole run.
    const source = "> # a\n".repeat(20000);
    const t0 = performance.now();
    const headings = listSectionHeadings(source);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(headings).toHaveLength(20000);
    expect(new Set(headings.map((h) => h.containerId)).size).toBe(1);
    expect(headings[0]?.containerEnd).toBe(source.length);
  });

  it("headings interleaved with comments are checked against the comments in log time", () => {
    const source = "# a\n<!-- x -->\n".repeat(40000) + "<!--\n# hidden\n-->\n";
    const t0 = performance.now();
    const headings = listSectionHeadings(source);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(headings).toHaveLength(40000);
  });
});

describe("over-long lines are never headings (#1051)", () => {
  it("an ATX line over the cap is not a heading; one at the cap is", () => {
    const at = `## ${"x".repeat(MAX_HEADING_LINE_LENGTH - 3)}`;
    const over = `## ${"y".repeat(MAX_HEADING_LINE_LENGTH - 2)}`;
    expect(at).toHaveLength(MAX_HEADING_LINE_LENGTH);
    const headings = listSectionHeadings(`# Top\n\n${at}\n\n${over}\nbody\n`);
    expect(headings.map((h) => h.level)).toEqual([1, 2]);
    expect(headings[1]?.text).toBe("x".repeat(MAX_HEADING_LINE_LENGTH - 3));
  });

  it("an over-long line neither becomes nor carries a setext heading", () => {
    const long = "z".repeat(MAX_HEADING_LINE_LENGTH + 1);
    expect(listSectionHeadings(`${long}\n===\n`)).toEqual([]);
    expect(listSectionHeadings(`Para\n${"=".repeat(MAX_HEADING_LINE_LENGTH + 1)}\n`)).toEqual([]);
    // Still not a paragraph line either: an over-long ATX line above an
    // underline must not turn into a setext heading's text.
    expect(listSectionHeadings(`# ${long}\n---\n`)).toEqual([]);
  });
});
