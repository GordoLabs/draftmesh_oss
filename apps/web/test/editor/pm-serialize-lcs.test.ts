// #499: serializeDocument's block alignment used to build an O(blocks^2) LCS
// table with a deep `node.eq` in every cell, on every keystroke. `lcs` now
// trims the common prefix/suffix first and only tables the changed middle.
// The trim must be EXACT — `alignBlocks` (and so every emitted byte) depends
// on the whole-table backtrack's specific tie-breaking, not just on the LCS
// length — so the pre-#499 implementation is kept below, verbatim, as the
// oracle for randomized comparisons.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Node as PMNodeClass, type Node as PMNode } from "@tiptap/pm/model";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import type { ParseResult, PmBlockRange } from "../../src/editor/pm/md-to-pm";
import { lcs, replaceBlock, serializeDocument } from "../../src/editor/pm/pm-serialize";

const schema = buildPmSchema();

/** The pre-#499 `lcs`, verbatim apart from the pluggable equality. */
function oracleLcs<T>(originals: T[], currents: T[], equal: (a: T, b: T) => boolean): Array<[number, number]> {
  const n = originals.length;
  const m = currents.length;
  const dp: number[][] = [];
  for (let i = 0; i <= n; i++) {
    dp.push(new Array<number>(m + 1).fill(0));
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const dpRowI = dp[i]!;
      const dpRowI1 = dp[i + 1]!;
      if (equal(originals[i]!, currents[j]!)) {
        dpRowI[j] = dpRowI1[j + 1]! + 1;
      } else {
        dpRowI[j] = Math.max(dpRowI1[j]!, dpRowI[j + 1]!);
      }
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (equal(originals[i]!, currents[j]!)) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

const nodesEqual = (a: PMNode, b: PMNode): boolean => a === b || a.eq(b);
const numEqual = (a: number, b: number): boolean => a === b;

/** Deterministic PRNG (mulberry32) so a failure reproduces from its seed. */
function rng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random list, then a random edit of it (the shapes an editing session produces: replace, insert, delete, duplicate, move). */
function randomPair(rand: () => number, alphabet: number): { a: number[]; b: number[] } {
  const pick = (): number => Math.floor(rand() * alphabet);
  const n = Math.floor(rand() * 14);
  const a = Array.from({ length: n }, pick);
  const b = [...a];
  const edits = Math.floor(rand() * 4);
  for (let e = 0; e < edits; e++) {
    const at = Math.floor(rand() * (b.length + 1));
    switch (Math.floor(rand() * 5)) {
      case 0:
        if (b.length > 0) b[Math.min(at, b.length - 1)] = pick();
        break;
      case 1:
        b.splice(at, 0, pick());
        break;
      case 2:
        b.splice(at, 1);
        break;
      case 3:
        if (b.length > 0) b.splice(at, 0, b[Math.min(at, b.length - 1)]!);
        break;
      default: {
        const moved = b.splice(at, 1);
        b.splice(Math.floor(rand() * (b.length + 1)), 0, ...moved);
      }
    }
  }
  // Occasionally an unrelated list altogether.
  if (rand() < 0.1) return { a, b: Array.from({ length: Math.floor(rand() * 14) }, pick) };
  return { a, b };
}

function para(text: string): PMNode {
  return text.length > 0
    ? schema.nodes.paragraph!.createChecked(null, [schema.text(text)])
    : schema.nodes.paragraph!.createChecked(null, []);
}

describe("#499 lcs: prefix/suffix trimming reproduces the whole-table pairs exactly", () => {
  it("#813 sparse separated edits and repeated blocks preserve the table's exact ties", () => {
    const rand = rng(0x813);
    for (const alphabet of [2, 5, 1000]) {
      for (let run = 0; run < 100; run++) {
        const a = Array.from({ length: 100 }, () => Math.floor(rand() * alphabet));
        const b = [...a];
        b[0] = -1;
        b[b.length - 1] = -2;
        for (let e = 0; e < 8; e++) {
          const at = Math.floor(rand() * b.length);
          if (e % 2) b.splice(at, 1);
          else b.splice(at, 0, Math.floor(rand() * alphabet));
        }
        expect(lcs(a, b, numEqual)).toEqual(oracleLcs(a, b, numEqual));
      }
    }
  });

  it("#813 large unrelated middles and early repeated suffix matches preserve exact pairs", () => {
    const rand = rng(0x8131);
    for (let run = 0; run < 50; run++) {
      const a = Array.from({ length: 80 }, () => Math.floor(rand() * 20));
      const b = Array.from({ length: 90 }, () => Math.floor(rand() * 20));
      expect(lcs(a, b, numEqual)).toEqual(oracleLcs(a, b, numEqual));
    }
    const a = [9, ...Array<number>(100).fill(1)];
    const b = Array<number>(101).fill(1);
    expect(lcs(a, b, numEqual)).toEqual(oracleLcs(a, b, numEqual));
  });
  it("matches the pre-#499 oracle on 20,000 randomized integer lists (small alphabets force ties)", () => {
    for (const alphabet of [1, 2, 3, 5, 12]) {
      const rand = rng(0x499 + alphabet);
      for (let k = 0; k < 4000; k++) {
        const { a, b } = randomPair(rand, alphabet);
        expect(lcs(a, b, numEqual), `alphabet=${alphabet} a=${JSON.stringify(a)} b=${JSON.stringify(b)}`).toEqual(
          oracleLcs(a, b, numEqual)
        );
      }
    }
  });

  it("covers the boundary cases where the whole-table walk takes an early match against the suffix", () => {
    // [X, A] vs [A, A]: the common suffix is [A], but the whole-table walk
    // pairs the FIRST current A with the original A (a naive trim would pair
    // the last one) — so these must fall back, not trim.
    const cases: Array<[number[], number[]]> = [
      [[9, 1], [1, 1]],
      [[1, 1], [9, 1]],
      [[0, 9, 1, 2], [0, 1, 1, 2]],
      [[0, 1, 1, 2], [0, 9, 1, 2]],
      [[5, 7, 7, 7], [7, 7, 5, 7]],
    ];
    for (const [a, b] of cases) {
      expect(lcs(a, b, numEqual), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`).toEqual(oracleLcs(a, b, numEqual));
    }
  });

  it("matches the oracle on randomized PM block lists compared by node.eq (fresh, non-identical nodes)", () => {
    const texts = ["alpha", "beta", "gamma", ""];
    const rand = rng(0x4990);
    for (let k = 0; k < 2000; k++) {
      const { a, b } = randomPair(rand, texts.length);
      const originals = a.map((t) => para(texts[t]!));
      const currents = b.map((t) => para(texts[t]!));
      expect(lcs(originals, currents, nodesEqual)).toEqual(oracleLcs(originals, currents, nodesEqual));
    }
  });
});

describe("#499 serializeDocument: one edited block in a 5,000-block document", () => {
  const BLOCKS = 5000;
  const EDITED = 2500;

  /** A 5,000-paragraph ParseResult built directly (no markdown parse — this is the serializer's cost, not the parser's). */
  function bigParse(): ParseResult {
    const texts = Array.from({ length: BLOCKS }, (_, i) => `Paragraph number ${i}.`);
    const blocks: PmBlockRange[] = [];
    let source = "";
    for (const [i, text] of texts.entries()) {
      if (i > 0) source += "\n\n";
      blocks.push({ from: source.length, to: source.length + text.length, kind: "Paragraph", editable: true });
      source += text;
    }
    source += "\n";
    const doc = schema.nodes.doc!.createChecked(null, texts.map(para));
    return { doc, blocks, source };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("#813 editing near the top then the end does not compare every intervening block", () => {
    const parse = bigParse();
    const current = replaceBlock(replaceBlock(parse.doc, 1, para("Edited top.")), BLOCKS - 1, para("Edited end."));
    const eqSpy = vi.spyOn(PMNodeClass.prototype, "eq");
    expect(serializeDocument(parse, current)).toBe(parse.source
      .replace("Paragraph number 1.", "Edited top.")
      .replace(`Paragraph number ${BLOCKS - 1}.`, "Edited end."));
    expect(eqSpy.mock.calls.length).toBeLessThan(100000);
  });

  it("with the editor seeded from the parse's own doc (untouched blocks keep identity), deep node.eq runs a handful of times, not n^2", () => {
    const parse = bigParse();
    const current = replaceBlock(parse.doc, EDITED, para("An edited paragraph."));
    const eqSpy = vi.spyOn(PMNodeClass.prototype, "eq");

    const out = serializeDocument(parse, current);

    expect(out).toBe(parse.source.replace(`Paragraph number ${EDITED}.`, "An edited paragraph."));
    // Pre-#499 this was a 5,001 x 5,001 table whose every cell compared a
    // non-identical pair with `.eq` (~25 million calls).
    expect(eqSpy.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it("without node identity (edit-then-undo, a rebuilt doc) the cost stays linear in the block count", () => {
    const parse = bigParse();
    const rebuilt = schema.nodeFromJSON(parse.doc.toJSON());
    const current = replaceBlock(rebuilt, EDITED, para("An edited paragraph."));
    const eqSpy = vi.spyOn(PMNodeClass.prototype, "eq");

    const out = serializeDocument(parse, current);

    expect(out).toBe(parse.source.replace(`Paragraph number ${EDITED}.`, "An edited paragraph."));
    // Every top-level pair compared once or twice by the prefix/suffix scans
    // (plus the `.eq` recursion into each paragraph's own content), a 1x1
    // middle table — linear, where the old table was quadratic.
    expect(eqSpy.mock.calls.length).toBeLessThanOrEqual(4 * BLOCKS);
  });
});
