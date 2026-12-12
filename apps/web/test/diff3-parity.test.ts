/**
 * node-diff3 parity golden (issue #1224, specs/node-diff3-upgrade-parity-design.md D2b).
 *
 * Every corpus entry's result at every node-diff3 call site, hashed and held
 * against a golden captured on node-diff3 3.2.0. A node-diff3 release that
 * moves one hunk boundary, or changes which inputs throw, fails here before it
 * can change a conflict or an auto-merge for a user. On a mismatch the test
 * prints the whole actual result for that entry.
 *
 * A missing golden FAILS instead of being written. To capture it deliberately
 * (only with a node-diff3 change, and only `poison/*` records may move):
 *
 *   DM_DIFF3_GOLDEN_CAPTURE=1 pnpm vitest run apps/web/test/diff3-parity.test.ts -u
 *
 * The sync merge and conflict-payload call sites went with the engine's sync
 * code (#1407 Wave E). Their golden keys were deleted, never re-captured; the
 * survivors are the web's three-way regions and conflict diff and the CLI's
 * file-content diff.
 *
 * Pure module: no Docker, no daemon, no Postgres.
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildParityCorpus,
  goldenRecord,
  parityResults,
  RESULT_KEYS,
} from "./fixtures/diff3-parity-corpus";

const GOLDEN_URL = new URL("./__snapshots__/diff3-parity.golden.json", import.meta.url);
const GOLDEN_PATH = fileURLToPath(GOLDEN_URL);
const CAPTURE = process.env.DM_DIFF3_GOLDEN_CAPTURE === "1";

const corpus = buildParityCorpus();
const results = corpus.map((entry) => ({ entry, results: parityResults(entry) }));

/** One entry per line, so a diff names the entries that moved (`grep -v '"poison/'`). */
function serialize(): string {
  const lines = results.map(({ entry, results: r }) => {
    const record: Record<string, unknown> = {};
    for (const key of RESULT_KEYS) record[key] = goldenRecord(r[key]);
    return `  ${JSON.stringify(entry.name)}: ${JSON.stringify(record)}`;
  });
  return `{\n${lines.join(",\n")}\n}\n`;
}

describe("node-diff3 parity golden", () => {
  it("names every corpus entry once and covers every group", () => {
    const names = corpus.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
    const groups = new Map<string, number>();
    for (const name of names) {
      const group = name.slice(0, name.indexOf("/"));
      groups.set(group, (groups.get(group) ?? 0) + 1);
    }
    expect(groups.get("hand")).toBeGreaterThanOrEqual(40);
    expect(groups.get("gen")).toBe(1200);
    expect(groups.get("real")).toBe(200);
    expect(groups.get("poison")).toBeGreaterThanOrEqual(250);
  });

  it("agrees between raw and interned input wherever raw input returns", () => {
    // Interning is defence in depth (D3): it must never change a result.
    const disagree: string[] = [];
    for (const { entry, results: r } of results) {
      for (const [raw, interned] of [["d3", "d3i"], ["di", "dii"], ["dc", "dci"]] as const) {
        const a = r[raw];
        const b = r[interned];
        if ("json" in a && ("threw" in b || a.json !== b.json)) disagree.push(`${entry.name} ${raw}`);
      }
    }
    expect(disagree).toEqual([]);
  });

  it("matches the committed golden", async () => {
    if (!CAPTURE) {
      expect(existsSync(GOLDEN_PATH), `missing golden ${GOLDEN_PATH}; see this file's header`).toBe(true);
      const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, Record<string, unknown>>;
      const mismatches: string[] = [];
      for (const { entry, results: r } of results) {
        const want = golden[entry.name];
        for (const key of RESULT_KEYS) {
          const got = goldenRecord(r[key]);
          if (JSON.stringify(want?.[key]) !== JSON.stringify(got)) {
            mismatches.push(
              `${entry.name} ${key}: golden ${JSON.stringify(want?.[key])}, actual ${JSON.stringify(r[key])}\n` +
                `  input ${JSON.stringify({ base: entry.base, ours: entry.ours, theirs: entry.theirs })}`
            );
          }
        }
      }
      const names = new Set(corpus.map((e) => e.name));
      const extra = Object.keys(golden).filter((name) => !names.has(name));
      expect(extra, "golden entries no corpus entry produces").toEqual([]);
      expect(mismatches, mismatches.slice(0, 5).join("\n")).toEqual([]);
    }
    await expect(serialize()).toMatchFileSnapshot(GOLDEN_PATH);
  });
});
