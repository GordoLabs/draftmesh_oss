// Issue #1228 (specs/legacy-serializer-pin-escaping-design.md, D7.1): the
// golden bytes of the block serializer, recorded on mdast-util-to-markdown
// 2.1.2. About 2,000 deterministic paragraphs and headings, built straight as
// PM nodes, each serialized on the D6 path and pinned (the #760 legacy path).
// On 2.1.2 every case must be byte-identical. On a later version two classes
// may differ, and nothing else:
//   (a) 2.1.2 wrote a lone surrogate or a surrogate character reference (an
//       astral character it split): the output must hold neither, and differ
//       only in how it writes the same astral characters (`astralWhole`).
//   (b) 2.1.2 wrote `&#xA;`/`&#xD;` right before a `*`/`_` run (C5, D6 of the
//       spec): the output is that with a raw line ending, and parses to the
//       same tree.
//   (c) within (a), a backslash the user typed right before the astral
//       character is doubled (D5b), so the reference after it is not escaped.
import { describe, expect, it } from "vitest";
import type { Mark, Node as PMNode } from "@tiptap/pm/model";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { chooseRelaxed, LEGACY_SERIALIZATION_ATTR, serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import {
  FROZEN_VERSION,
  readFrozenFixture,
  RECORDING,
  resolvedToMarkdownVersion,
  writeFrozenFixture,
} from "./serializer-escaping-fixtures";

const schema = buildPmSchema();
const FIXTURE = "serializer-escaping-2.1.2.json";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One case: a block kind (`p`, `h1`…`h6`) and its text runs, each with mark codes (`b**`, `i_`, `l:u`, `c`). */
interface GoldenCase {
  k: string;
  runs: Array<[string, string[]]>;
}

const PIECES = [
  "_", "x_y", "a_", "_b", "*", "#", "5.", "1.", "\n", "\n5. b", "\n#9 c", "😀", " ", "&", "<", "`", "\\",
  "a", "b c", "word", " ", ".", "x", "!", "(", ")", "]",
];

function generateCase(rng: () => number): GoldenCase {
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
  const heading = rng() < 0.2;
  const star = rng() < 0.75;
  const pieces = heading ? PIECES.filter((p) => !p.includes("\n")) : PIECES;
  const runs: Array<[string, string[]]> = [];
  const runCount = 1 + Math.floor(rng() * 6);
  for (let r = 0; r < runCount; r++) {
    const marks: string[] = [];
    if (rng() < 0.4) marks.push(star ? "b**" : "b__");
    if (rng() < 0.35) marks.push(star ? "i*" : "i_");
    if (rng() < 0.2) marks.push(rng() < 0.5 ? "l:u" : "l:v");
    const code = rng() < 0.12;
    if (code) marks.push("c");
    let text = "";
    const count = 1 + Math.floor(rng() * 3);
    for (let p = 0; p < count; p++) text += pick(code ? pieces.filter((x) => !x.includes("\n")) : pieces);
    runs.push([text, marks]);
  }
  return { k: heading ? `h${1 + Math.floor(rng() * 6)}` : "p", runs };
}

function markOf(code: string): Mark {
  if (code.startsWith("b")) return schema.marks.bold!.create({ mdMarker: code.slice(1) });
  if (code.startsWith("i")) return schema.marks.italic!.create({ mdMarker: code.slice(1) });
  if (code.startsWith("l:")) return schema.marks.link!.create({ href: code.slice(2) });
  return schema.marks.code!.create();
}

function buildNode(c: GoldenCase): PMNode {
  const content = c.runs.map(([text, marks]) => schema.text(text, marks.map(markOf)));
  return c.k === "p"
    ? schema.nodes.paragraph!.createChecked(null, content)
    : schema.nodes.heading!.createChecked({ level: Number(c.k.slice(1)) }, content);
}

const pinned = (node: PMNode): PMNode =>
  node.type.createChecked({ ...node.attrs, [LEGACY_SERIALIZATION_ATTR]: true }, node.content, node.marks);

function generateCorpus(): GoldenCase[] {
  const rng = mulberry32(1228);
  return Array.from({ length: 2000 }, () => generateCase(rng));
}

// -- the two allowed classes ---------------------------------------------------

/** A lone surrogate, or a character reference to a surrogate code point (`&#xD83D;`). */
function hasSurrogateDamage(text: string): boolean {
  if (/&#x[Dd][89A-Fa-f][0-9A-Fa-f]{2};/.test(text)) return true;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}

/** The number of backslashes right before `offset`; an odd count escapes the character there. */
function backslashesBefore(text: string, offset: number): number {
  let slashes = 0;
  for (let i = offset - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
  return slashes;
}

/**
 * Every astral character written as itself: a pair split across a surrogate
 * reference (2.1.2's damage: `&#xD83D;` plus the raw low half, or the
 * mirror, or both as references) and an astral reference (`&#x1F600;`, 2.2.0)
 * alike. A reference behind an escaping backslash is the user's literal text
 * and stays. Two renders equal under this differ only in how they encode the
 * same astral characters.
 */
function astralWhole(text: string): string {
  const split = /(?:&#x(D[89AB][0-9A-F]{2});|([\uD800-\uDBFF]))(?:&#x(D[C-F][0-9A-F]{2});|([\uDC00-\uDFFF]))/gi;
  const joined = text.replace(split, (whole, highRef?: string, high?: string, lowRef?: string, low?: string, offset = 0) => {
    if (highRef === undefined && lowRef === undefined) return whole;
    if (highRef !== undefined && backslashesBefore(text, offset) % 2 === 1) return whole;
    return (high ?? String.fromCharCode(parseInt(highRef!, 16))) + (low ?? String.fromCharCode(parseInt(lowRef!, 16)));
  });
  return joined.replace(/&#x([0-9A-F]{5,6});/gi, (whole, hex: string, offset: number) => {
    const code = parseInt(hex, 16);
    return code >= 0x10000 && code <= 0x10ffff && backslashesBefore(joined, offset) % 2 === 0
      ? String.fromCodePoint(code)
      : whole;
  });
}

/** `&#xA;`/`&#xD;` (not behind an escaping backslash) right before a `*`/`_` run, made a raw line ending. */
function rawLineEndingBeforeRuns(text: string): string {
  return text.replace(/&#x([AD]);(?=[*_])/g, (whole, hex: string, offset: number) =>
    backslashesBefore(text, offset) % 2 === 0 ? (hex === "A" ? "\n" : "\r") : whole
  );
}

/** A doubled backslash right before an astral character made single: D5b's one added byte. */
const singleBackslashBeforeAstral = (text: string): string => text.replace(/\\\\(?=[\uD800-\uDBFF])/g, "\\");

type Verdict = "same" | "a" | "b" | "c" | "differs";

function judge(recorded: string, actual: string): Verdict {
  if (actual === recorded) return "same";
  if (hasSurrogateDamage(recorded)) {
    if (hasSurrogateDamage(actual)) return "differs";
    const [now, then] = [astralWhole(actual), astralWhole(recorded)];
    if (now === then) return "a";
    return singleBackslashBeforeAstral(now) === singleBackslashBeforeAstral(then) ? "c" : "differs";
  }
  const fixed = rawLineEndingBeforeRuns(recorded);
  return fixed !== recorded && actual === fixed && chooseRelaxed(actual, recorded) === actual ? "b" : "differs";
}

// -----------------------------------------------------------------------------

interface GoldenFixture {
  cases: Array<GoldenCase & { d6: string; legacy: string }>;
}

describe("#1228: serializer escaping is frozen at mdast-util-to-markdown 2.1.2's bytes", () => {
  const version = resolvedToMarkdownVersion();

  if (RECORDING) {
    it("records the fixture (2.1.2 only)", () => {
      const cases = generateCorpus().map((c) => {
        const node = buildNode(c);
        return { ...c, d6: serializeBlockNode(node), legacy: serializeBlockNode(pinned(node)) };
      });
      writeFrozenFixture(FIXTURE, { cases });
    });
    return;
  }

  const fixture = readFrozenFixture<GoldenFixture>(FIXTURE);

  it("the fixture is 2.1.2's and the corpus generator has not drifted from it", () => {
    expect(fixture.library).toBe(FROZEN_VERSION);
    expect(fixture.cases.map(({ k, runs }) => ({ k, runs }))).toEqual(generateCorpus());
  });

  it(`every case reproduces its recorded bytes on ${version}`, () => {
    const counts: Record<Verdict, number> = { same: 0, a: 0, b: 0, c: 0, differs: 0 };
    const failures: string[] = [];
    fixture.cases.forEach((c, index) => {
      const node = buildNode(c);
      for (const [path, recorded, actual] of [
        ["d6", c.d6, serializeBlockNode(node)],
        ["legacy", c.legacy, serializeBlockNode(pinned(node))],
      ] as const) {
        // 2.1.2 is the version the bytes come from: no exception applies.
        const verdict = version === FROZEN_VERSION ? (actual === recorded ? "same" : "differs") : judge(recorded, actual);
        counts[verdict]++;
        if (verdict === "differs" && failures.length < 20) {
          failures.push(`#${index} ${path}: recorded ${JSON.stringify(recorded)}, got ${JSON.stringify(actual)}`);
        }
      }
    });
    if (version !== FROZEN_VERSION) {
      console.info(`#1228 golden on ${version}: ${JSON.stringify(counts)}`);
    }
    expect(failures).toEqual([]);
  });

  it("the corpus reaches what the profile freezes", () => {
    // Non-vacuity: the cases the profile exists for are in the record.
    const all = fixture.cases.flatMap((c) => [c.d6, c.legacy]);
    expect(all.some((s) => s.includes("***") || s.includes("___"))).toBe(true);
    expect(fixture.cases.some((c) => c.legacy.includes("\\_") && c.runs.some(([, m]) => m.some((x) => x.startsWith("l:"))))).toBe(true);
    expect(all.some((s) => /\n\n|\n$|^\n/.test(s))).toBe(true);
    expect(all.some(hasSurrogateDamage)).toBe(true);
  });
});
