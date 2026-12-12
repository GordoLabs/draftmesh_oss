// Phase 2b golden round-trip GATE: for every fixture in ./golden-corpus/, a
// randomized sequence of suggest-capture edits — driven through the REAL
// capture pipeline (buildDeleteCaptureTr/buildTypeOverTr/suggestInsStampPlugin
// /suggestCaptureBackstopPlugin, exactly as pm-suggest-capture.ts exports
// them, dispatched through EditorState.apply so filterTransaction and
// appendTransaction run for real) — must strip-serialize back to the exact
// original source bytes. This is a sibling pass to golden-roundtrip.test.ts
// (which pins the no-edit and single-block-edit invariants); this file pins
// the same corpus against Phase 2b's suggest-capture buffer.
//
// The corpus is read from disk at test-collection time, so dropping a new
// *.md file into golden-corpus/ is automatically covered with zero changes
// to this harness.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { history, undo, undoDepth } from "@tiptap/pm/history";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { snapshotRegion } from "../../src/editor/pm/pm-suggest-payload";
import { suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { stripPendingSuggestions } from "../../src/editor/pm/pm-suggest-strip";
import { applyRandomOpLogged, mulberry32, OP_KINDS, type OpKind } from "./suggest-capture-driver";

const CORPUS_DIR = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "golden-corpus");

const fixtureNames = readdirSync(CORPUS_DIR)
  .filter((name) => name.endsWith(".md"))
  .sort();

const schema = buildPmSchema();

/**
 * The base op mix, weighted 2x, plus the broader-coverage kinds at their
 * natural (lower) weight: "sweep" (cross-block type-over, D-3), "undo", and
 * "retract" (backspace inside an existing pending insertion). Doubling the
 * base kinds keeps most of a sequence looking like ordinary editing while
 * still exercising undo/retraction/cross-block sweeps regularly across N≈40
 * ops.
 */
const EXTENDED_OP_KINDS: readonly OpKind[] = [...OP_KINDS, ...OP_KINDS, "sweep", "undo", "retract"];

/** Fixed seeds (not re-rolled) so a failing sequence is always reproducible from the op log alone. */
const SEEDS = [0x2b3c4d5e, 0x0051583f, 0xc0ffee] as const;

/** large.md is 50KB — fewer ops keeps total suite runtime reasonable without skipping it. */
function opCountFor(fixtureName: string): number {
  return fixtureName === "large.md" ? 15 : 40;
}

interface SequenceResult {
  parse: ReturnType<typeof parseMarkdownToPm>;
  finalState: EditorState;
  opLog: string[];
}

/** Build a fresh capture-mode EditorState for `source` and drive `n` seeded random ops through it, recording a human-readable log of each attempted op for failure messages. */
function runSequence(source: string, seed: number, n: number): SequenceResult {
  const parse = parseMarkdownToPm(source, schema);
  let state = EditorState.create({
    schema,
    doc: parse.doc,
    plugins: [...suggestCapturePlugins(), history()],
  });

  const rng = mulberry32(seed);
  const opLog: string[] = [];
  for (let i = 0; i < n; i++) {
    const { state: next, description } = applyRandomOpLogged(state, rng, EXTENDED_OP_KINDS);
    state = next;
    opLog.push(`#${i} ${description}`);
  }

  return { parse, finalState: state, opLog };
}

function failureLabel(fixtureName: string, seed: number, opLog: string[]): string {
  return `fixture=${fixtureName} seed=0x${seed.toString(16)}\n${opLog.join("\n")}`;
}

/** Assert the Phase 2b buffer-cleanliness invariant: stripping every pending suggestIns/suggestDel mark reproduces the exact pre-edit doc and source bytes. */
function assertStripsBackToSource(result: SequenceResult, fixtureName: string, seed: number): void {
  const { parse, finalState, opLog } = result;
  const label = failureLabel(fixtureName, seed, opLog);

  const stripped = stripPendingSuggestions(finalState.doc);

  expect(stripped.childCount, label).toBe(parse.doc.childCount);
  for (let b = 0; b < parse.doc.childCount; b++) {
    expect(stripped.child(b).eq(parse.doc.child(b)), `${label}\n(block ${b} failed to strip back to its original)`).toBe(
      true
    );
  }
  expect(serializeDocument(parse, stripped), label).toBe(parse.source);
}

describe("golden suggest-capture corpus", () => {
  it("corpus contains every design-mandated fixture category", () => {
    // Same guard as golden-roundtrip.test.ts — this pass must not silently
    // run on an emptied/pruned corpus.
    expect(fixtureNames).toContain("markers-inline.md");
    expect(fixtureNames).toContain("table.md");
    expect(fixtureNames).toContain("frontmatter.md");
    expect(fixtureNames).toContain("combined-real.md");
    const hasWhitespaceOrLineEndingEdge =
      fixtureNames.includes("trailing-whitespace.md") || fixtureNames.includes("mixed-line-endings.md");
    expect(hasWhitespaceOrLineEndingEdge).toBe(true);
  });

  for (const fixtureName of fixtureNames) {
    describe(fixtureName, () => {
      const filePath = path.join(CORPUS_DIR, fixtureName);
      const source = readFileSync(filePath, "utf8");
      const n = opCountFor(fixtureName);

      for (const seed of SEEDS) {
        it(`seed=0x${seed.toString(16)}: ${n} randomized capture ops strip-serialize to byte-identical source (${fixtureName})`, () => {
          const result = runSequence(source, seed, n);
          assertStripsBackToSource(result, fixtureName, seed);
        });
      }
    });
  }

  // #1172 Unit 5 (invariant 11): over the table fixtures, every pending
  // region the random ops leave inside an editable table cell snapshots to a
  // quote on one line of its table (the typed-over text, the cell, or the
  // row), or is refused — never a whole-table replace, never a block
  // fallback, and never a quote holding a newline.
  for (const fixtureName of ["table.md", "tables.md", "tables-crlf.md"]) {
    for (const seed of SEEDS) {
      it(`${fixtureName} seed=0x${seed.toString(16)}: a region in a table cell never snapshots to the whole table`, () => {
        const source = readFileSync(path.join(CORPUS_DIR, fixtureName), "utf8");
        const result = runSequence(source, seed, opCountFor(fixtureName));
        const label = failureLabel(fixtureName, seed, result.opLog);
        const { parse, finalState } = result;
        let inTable = 0;
        for (const region of scanPendingRegions(finalState.doc)) {
          const top = finalState.doc.child(region.blockIndex);
          if (top.type.name !== "table") continue;
          inTable++;
          const block = parse.blocks[region.blockIndex]!;
          const tableSlice = parse.source.slice(block.from, block.to);
          const outcome = snapshotRegion(finalState.doc, region, parse);
          expect(outcome, label).not.toBeNull();
          if (outcome === null || "refused" in outcome) continue;
          expect(outcome.blockFallback, label).toBe(false);
          expect(outcome.tableRule, label).toBeDefined();
          expect(outcome.anchor, label).not.toBe(tableSlice);
          expect(outcome.anchor, label).not.toContain("\n");
          expect(outcome.replacement ?? "", label).not.toContain("\n");
          expect(parse.source.slice(outcome.spliceByteOffset - outcome.anchor.length, outcome.spliceByteOffset), label).toBe(outcome.anchor);
          // Accepting it keeps an editable table of the same shape at the same block.
          const spliced =
            parse.source.slice(0, outcome.spliceByteOffset - outcome.anchor.length) +
            (outcome.replacement ?? "") +
            parse.source.slice(outcome.spliceByteOffset);
          const after = parseMarkdownToPm(spliced, schema);
          expect(after.blocks[region.blockIndex]?.kind, `${label}\nafter splice:\n${spliced}`).toBe("Table");
          expect(after.blocks[region.blockIndex]?.editable, label).toBe(true);
          expect(after.doc.child(region.blockIndex).childCount, label).toBe(top.childCount);
        }
        // The fixtures hold editable tables, so some ops land in cells.
        expect(inTable, label).toBeGreaterThan(0);
      });
    }
  }

  it("plain-prose.md: strip AND full history undo both round-trip back to the original doc", () => {
    const fixtureName = "plain-prose.md";
    const source = readFileSync(path.join(CORPUS_DIR, fixtureName), "utf8");
    const seed = SEEDS[0];
    const n = opCountFor(fixtureName);

    const result = runSequence(source, seed, n);
    const label = failureLabel(fixtureName, seed, result.opLog);

    // 1. Strip-serialize invariant, same as every other fixture.
    assertStripsBackToSource(result, fixtureName, seed);

    // 2. Full retraction via history: undoing every recorded step (not just
    //    stripping) must also land back on the exact pre-edit doc — pins that
    //    capture transactions invert cleanly at corpus scale, not just that
    //    stripping happens to mask any drift.
    let undoState = result.finalState;
    let guard = 0;
    const maxSteps = n * 4 + 10; // generous bound: each op can append extra history-tracked transactions
    while (undoDepth(undoState) > 0 && guard < maxSteps) {
      let applied: EditorState = undoState;
      const didUndo = undo(undoState, (tr) => {
        applied = undoState.apply(tr);
      });
      if (!didUndo) break;
      undoState = applied;
      guard++;
    }

    expect(undoDepth(undoState), `${label}\n(history not exhausted after ${guard} undo steps)`).toBe(0);
    expect(undoState.doc.eq(result.parse.doc), label).toBe(true);
  });
});
