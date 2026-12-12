/**
 * Issue #1675: the workspace-map extraction must cost linear time in the
 * document, and the fix must not move one extracted fact.
 *
 * Two quadratic steps were found by profiling `extractDocFacts`:
 *  - the GFM table parser's EditMap (`micromark-extension-gfm-table` 2.1.1)
 *    scanned every edit recorded so far for each new edit, and one map serves
 *    every table in a document — fixed upstream in 2.1.2, which the lockfile
 *    now pins;
 *  - `definitionsUsedBy` scanned every reference-definition line for every
 *    candidate paragraph — now one trie walk per candidate.
 *
 * The scaling tests count operations, never wall time: the shared machine
 * makes a stopwatch ratio meaningless. Each instruments the step that was
 * quadratic, checks that doubling the input at most ~doubles the count, and
 * (where the old code is still to hand) that the same counter on the old
 * shape grows ~4x, so the counter is proven to see the regression.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { stripMarkers } from "../../src/docs/strip-markers.js";
import { definitionLines, definitionsUsedBy, paragraphPlainText } from "../../src/docs/summary-text.js";
import {
  dropCommentBlocks,
  extractDocFacts,
  MAP_EXTRACTION_VERSION,
  paragraphs,
} from "../../src/docs/workspace-map.js";
import { legacyDefinitionLines, legacyDefinitionsUsedBy } from "./definitions-used-by-legacy.js";
import { extractionCorpus, mulberry32 } from "./extraction-corpus.js";

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), "extraction-corpus-1675.golden.json");
const SEED = 1675;
const COUNT = 400;

interface Golden {
  issue: number;
  seed: number;
  count: number;
  extraction: number;
  corpus: string;
  facts: string[];
}

const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex").slice(0, 16);

function formatGolden(g: Golden): string {
  const rows: string[] = [];
  for (let i = 0; i < g.facts.length; i += 6) rows.push(`  ${g.facts.slice(i, i + 6).map((f) => `"${f}"`).join(", ")}`);
  const head = `{\n "issue": ${g.issue},\n "seed": ${g.seed},\n "count": ${g.count},\n "extraction": ${g.extraction},\n "corpus": "${g.corpus}",\n`;
  return `${head} "facts": [\n${rows.join(",\n")}\n ]\n}\n`;
}

describe("#1675 extraction output is unchanged (differential, seeded)", () => {
  const corpus = extractionCorpus(SEED, COUNT);

  it("every corpus document's facts match the digests recorded before the fix", () => {
    // The digests were recorded from the pre-fix extraction (gfm-table 2.1.1,
    // the old definitionsUsedBy) at MAP_EXTRACTION_VERSION 10. An intended
    // change to extractDocFacts bumps MAP_EXTRACTION_VERSION and re-records
    // them: DM_REGEN_EXTRACTION_GOLDEN=1 pnpm vitest run <this file>.
    const facts = corpus.map((d) => digest(extractDocFacts(d.path, d.content)));
    const now: Golden = {
      issue: 1675,
      seed: SEED,
      count: COUNT,
      extraction: MAP_EXTRACTION_VERSION,
      corpus: digest(corpus),
      facts,
    };
    if (process.env.DM_REGEN_EXTRACTION_GOLDEN === "1") writeFileSync(GOLDEN, formatGolden(now));
    const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Golden;
    expect(golden.corpus, "the corpus generator changed; re-record the golden").toBe(now.corpus);
    expect(golden.extraction, "MAP_EXTRACTION_VERSION moved; re-record the golden").toBe(MAP_EXTRACTION_VERSION);
    const moved = facts.flatMap((f, i) => (f === golden.facts[i] ? [] : [`${i} ${corpus[i]?.path}`]));
    expect(moved).toEqual([]);
  });

  it("definitionsUsedBy equals the legacy scan on every corpus paragraph and adversarial labels", () => {
    let nonEmpty = 0;
    const check = (paras: string[], candidates: string[]): void => {
      const legacy = legacyDefinitionLines(paras);
      const defs = definitionLines(paras);
      expect(defs.lines).toEqual(legacy);
      for (const c of candidates) {
        const want = legacyDefinitionsUsedBy(c, legacy);
        if (want.length > 0) nonEmpty += 1;
        expect(definitionsUsedBy(c, defs), c).toEqual(want);
      }
    };
    for (const d of corpus) {
      const paras = paragraphs(dropCommentBlocks(stripMarkers(d.content)));
      check(paras, paras);
    }
    const r = mulberry32(SEED);
    const alphabet = ["[", "]", "a", "A", "b", " ", "\t", "\n", "^", "İ", "Σ", "ς", "😀", "x y", ":"];
    for (let n = 0; n < 300; n += 1) {
      const gen = (len: number): string => {
        let s = "";
        for (let i = 0; i < len; i += 1) s += alphabet[Math.floor(r() * alphabet.length)];
        return s;
      };
      const defs: string[] = [];
      for (let i = 0; i < 1 + Math.floor(r() * 6); i += 1) {
        defs.push(`${" ".repeat(Math.floor(r() * 5))}[${gen(1 + Math.floor(r() * 4))}]: u${i}`);
      }
      const paras = [defs.join("\n"), "[ ]: blank", "[  a\tB ]: spaced"];
      const candidates = [gen(5 + Math.floor(r() * 30)), `[[${gen(3)}]]`, "[]", "[ ]", "[a b]", "[[a b]"];
      check(paras, candidates);
    }
    expect(nonEmpty).toBeGreaterThan(50);
  });
});

/** A Proxy over an array that counts every property read (index, length, method). */
function countingArray<T>(arr: T[], counter: { n: number }): T[] {
  return new Proxy(arr, {
    get(target, prop, receiver) {
      counter.n += 1;
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
}

describe("#1675 extraction scales linearly (operation counts, not wall time)", () => {
  it("the GFM table parser's EditMap does constant work per edit", async () => {
    // The step that was quadratic: EditMap.add scanned `map` for an entry at
    // the same index. One map serves every table in a document, so a 2,000-row
    // table paid ~10k² tuple reads. Count reads of `map` for n and 2n edits.
    const require = createRequire(import.meta.url);
    const gfmEntry = require.resolve("micromark-extension-gfm");
    const tableEntry = createRequire(gfmEntry).resolve("micromark-extension-gfm-table");
    const mod = (await import(pathToFileURL(join(dirname(tableEntry), "lib", "edit-map.js")).href)) as {
      EditMap: new () => {
        map: unknown[];
        add(at: number, remove: number, add: unknown[]): void;
        consume(events: unknown[]): void;
      };
    };
    const reads = (n: number): number => {
      const counter = { n: 0 };
      const map = new mod.EditMap();
      map.map = countingArray(map.map, counter);
      // The resolver's pattern: edits at ascending indexes, a few sharing one.
      for (let i = 0; i < n; i += 1) {
        map.add(i * 3, 0, [["enter", { i }]]);
        if (i % 4 === 0) map.add(i * 3, 0, [["exit", { i }]]);
      }
      map.consume(Array.from({ length: n * 3 + 1 }, (_, i) => ["enter", { i }]));
      return counter.n;
    };
    const small = reads(2_000);
    const large = reads(4_000);
    expect(large / small).toBeLessThan(2.5);
  });

  function footnoteParas(n: number): string[] {
    const paras: string[] = [];
    for (let i = 0; i < n; i += 1) paras.push(`Text[^f${i}] and [ref ${i}].`, `[^f${i}]: note ${i}`, `[ref ${i}]: r-${i}.md`);
    return paras;
  }

  it("definitionsUsedBy's work per document is linear in its paragraphs", () => {
    const work = (n: number): { now: number; legacy: number } => {
      const paras = footnoteParas(n);
      const lineReads = { n: 0 };
      const defs = definitionLines(paras);
      const counted = { ...defs, lines: countingArray([...defs.lines], lineReads) };
      const gets = vi.spyOn(Map.prototype, "get");
      try {
        for (const p of paras) definitionsUsedBy(p, counted);
      } finally {
        gets.mockRestore();
      }
      const now = lineReads.n + gets.mock.calls.length;
      const legacyReads = { n: 0 };
      const legacy = countingArray(legacyDefinitionLines(paras), legacyReads);
      for (const p of paras) legacyDefinitionsUsedBy(p, legacy);
      return { now, legacy: legacyReads.n };
    };
    const small = work(500);
    const large = work(1_000);
    expect(large.now / small.now).toBeLessThan(2.5);
    // The counter sees the old shape: candidates × lines quadruples.
    expect(large.legacy / small.legacy).toBeGreaterThan(3.5);
  });

  it("a footnoted document's candidates get the same definitions, so the same plain text", () => {
    const paras = paragraphs(`# Notes\n\n${footnoteParas(300).join("\n\n")}\n`);
    const legacy = legacyDefinitionLines(paras);
    const defs = definitionLines(paras);
    for (const p of paras) {
      expect(paragraphPlainText(p, definitionsUsedBy(p, defs))).toBe(
        paragraphPlainText(p, legacyDefinitionsUsedBy(p, legacy))
      );
    }
    // The footnote definition swallows the reference definition after it as a
    // lazy continuation line, so `[ref 0]` stays literal — before and after.
    expect(extractDocFacts("notes.md", paras.join("\n\n")).summary).toBe("Text and [ref 0].");
  });
});
