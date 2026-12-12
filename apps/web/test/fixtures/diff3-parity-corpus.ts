/**
 * The node-diff3 parity corpus (issue #1224, specs/node-diff3-upgrade-parity-design.md D2).
 *
 * Named (base, ours, theirs) triples, and the results every node-diff3 call
 * site derives from them. `diff3-parity.test.ts` hashes those results into a
 * committed golden captured on node-diff3 3.2.0, so a later node-diff3 release
 * that moves one hunk boundary fails the gate instead of reaching a user.
 *
 * Groups, by name prefix:
 *   hand/    named triples lifted from the (deleted) sync merge and payload
 *            tests and the region tests
 *   gen/     the three-way-regions LCG + mutate generator, 4 seeds x 300
 *   real/    two real documents (frozen copies of the source-fidelity
 *            fixtures), lightly mutated
 *   poison/  lines spelling an Object.prototype name, the inputs node-diff3
 *            before 3.2.1 threw on (its LCS bucketed lines in a plain `{}`)
 *
 * Pure and deterministic: no clock, no Math.random, the same corpus on every
 * machine. Only the two real/ documents are read from disk.
 *
 * #1407 Wave E deleted the engine's sync merge (`mergeSnapshots`) and conflict
 * payload (`buildConflictPayload`), and with them the golden's `merge` and
 * `payload` keys. The golden was trimmed by deleting those keys, never
 * re-captured; every surviving key still holds its node-diff3 3.2.0 hash.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { diff3Merge, diffComm, diffIndices } from "node-diff3";
import { buildThreeWayRegions } from "../../src/ui/three-way-regions";

export interface ParityEntry {
  name: string;
  base: string;
  ours: string;
  theirs: string;
}

/** `Object.getOwnPropertyNames(Object.prototype)` on Node 22, sorted. */
export const PROTOTYPE_NAMES = [
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
  "__proto__",
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
] as const;

// ---------------------------------------------------------------------------
// hand/
// ---------------------------------------------------------------------------

const LAUNCH_BASE = `# Launch Plan

## Goals
Ship the sync engine by Q3.
Keep local-only mode first-class.

## Risks
Conflict UX could be too technical.`;

const LAUNCH_OURS = `# Launch Plan

## Goals
Ship the sync engine by Q3, validated end-to-end with the macOS app.
Keep local-only mode first-class.

## Risks
Conflict UX could be too technical.
<!-- @draftmesh{"type":"comment","id":"m1","author":"Sasha","principalKind":"user","payload":{"text":"We proved this in SPIKE-002."}} -->`;

const LAUNCH_THEIRS = `# Launch Plan

## Goals
Ship the sync engine by end of Q3 with a one-week buffer.
<!-- @draftmesh{"type":"answer","id":"d1","author":"planning-agent","principalKind":"agent","payload":{"questionId":"q1","selected":[],"free":"A buffer is safer given the spikes."}} -->
Keep local-only mode first-class.

## Risks
Conflict UX could be too technical.`;

const HAND: readonly [string, string, string, string][] = [
  // apps/web/test/three-way-regions.test.ts HAND_CASES
  ["identical on all three sides", "a\nb\nc", "a\nb\nc", "a\nb\nc"],
  ["only we changed a line", "a\nb\nc", "a\nB\nc", "a\nb\nc"],
  ["only disk changed a line", "a\nb\nc", "a\nb\nc", "a\nB\nc"],
  ["disjoint one-sided changes", "a\nb\nc\nd", "A\nb\nc\nd", "a\nb\nc\nD"],
  ["identical change on both sides", "a\nb\nc", "a\nX\nc", "a\nX\nc"],
  ["overlapping different changes", "a\nb\nc", "a\nX\nc", "a\nY\nc"],
  ["we deleted a line", "a\nb\nc", "a\nc", "a\nb\nc"],
  ["disk deleted a line", "a\nb\nc", "a\nb\nc", "a\nc"],
  ["both deleted the same line", "a\nb\nc", "a\nc", "a\nc"],
  ["we deleted, disk rewrote", "a\nb\nc", "a\nc", "a\nB\nc"],
  ["we inserted at the top", "a\nb", "X\na\nb", "a\nb"],
  ["disk appended at the end", "a\nb", "a\nb", "a\nb\nZ"],
  ["insertion at both ends", "a", "X\na", "a\nZ"],
  ["a line becomes blank", "a\nb\nc", "a\n\nc", "a\nb\nc"],
  ["a blank line is deleted", "a\n\nc", "a\nc", "a\n\nc"],
  ["blank vs deleted on the two sides", "a\nb\nc", "a\n\nc", "a\nc"],
  ["empty base", "", "hello", ""],
  ["empty ours", "a\nb", "", "a\nb"],
  ["everything replaced on both sides", "a\nb", "X\nY", "P\nQ"],
  ["trailing newline only on our side", "a\nb", "a\nb\n", "a\nb"],
  [
    "an annotated passage conflicts",
    "intro\nbody\nend",
    'intro\n<!-- @draftmesh{"type":"comment","author":"maya","payload":{"text":"check this"}} -->\nend',
    'intro\n<!-- @draftmesh{"type":"question","author":"agent","payload":{"prompt":"which one?"}} -->\nend',
  ],
  [
    "annotation on one side only",
    "intro\nbody\nend",
    'intro\n<!-- @draftmesh{"type":"suggestion","author":"agent","payload":{"replacement":"new body"}} -->\nend',
    "intro\nrewritten body\nend",
  ],
  // three-way-regions.test.ts region-kind cases
  ["two conflicts and a false conflict", "a\nb\nc\nd\ne", "a\nX\nc\nS\ne", "a\nY\nc\nS\ne"],
  ["two numbered conflicts", "a\nb\nc\nd\ne", "A\nb\nc\nD\ne", "1\nb\nc\n2\ne"],
  [
    "annotation against a rewrite",
    "intro\nbody\nend",
    'intro\n<!-- @draftmesh{"type":"comment","author":"maya","payload":{"text":"check this"}} -->\nend',
    "intro\nrewritten\nend",
  ],
  // test/sync/three-way-merge.test.ts (single-document inputs)
  [
    "non-overlapping spans in one file",
    "# Title\nEarly paragraph with some text here.\nMiddle line unchanged.\nAnother middle line.\nLate paragraph with other text here.\nFinal line.",
    "# Title\nEarly paragraph EDITED by ours.\nMiddle line unchanged.\nAnother middle line.\nLate paragraph with other text here.\nFinal line.",
    "# Title\nEarly paragraph with some text here.\nMiddle line unchanged.\nAnother middle line.\nLate paragraph EDITED by theirs.\nFinal line.",
  ],
  ["overlapping span", "line A\ncontest\nline C", "line A\nours version\nline C", "line A\ntheirs version\nline C"],
  ["identical edit on both sides (whole file)", "old content", "new content", "new content"],
  ["only ours changed (whole file)", "original", "changed by ours", "original"],
  ["only theirs changed (whole file)", "original", "original", "changed by theirs"],
  ["add/add identical from empty base", "", "brand new file", "brand new file"],
  ["add/add differing from empty base", "", "ours content", "theirs content"],
  ["edit vs delete-to-empty", "some content here", "", "edited content here"],
  ["delete-to-empty vs edit", "some content here", "edited content here", ""],
  ["determinism a.md", "alpha\nbeta\ngamma\ndelta", "alpha OURS\nbeta\ngamma\ndelta", "alpha\nbeta\ngamma THEIRS\ndelta"],
  ["determinism c.md", "will conflict\nhere", "conflict from OURS\nhere", "conflict from THEIRS\nhere"],
  ["two disjoint contested spans", "l1\nl2\nl3\nl4\nl5\n", "OURS1\nl2\nl3\nl4\nOURS5\n", "THEIRS1\nl2\nl3\nl4\nTHEIRS5\n"],
  [
    "byte-faithful clean line-merge",
    "line 1\nline 2\nline 3\nline 4\nline 5",
    "line 1 (ours)\nline 2\nline 3\nline 4\nline 5",
    "line 1\nline 2\nline 3\nline 4 (theirs)\nline 5",
  ],
  // test/sync/conflict-payload.build.test.ts
  ["launch plan (gate fixture)", LAUNCH_BASE, LAUNCH_OURS, LAUNCH_THEIRS],
  [
    "roadmap auto-merge (gate fixture)",
    "# Roadmap\n\n## P1\nmacOS sync.",
    "# Roadmap\n\n## P1\nmacOS sync.",
    "# Roadmap\n\n## P1\nmacOS sync (offline-first, single-owner).",
  ],
  ["empty document on ours side", "line one\nline two\nline three", "", "line one\nline two modified\nline three"],
  [
    "many conflicts, ids and count",
    "line 1 base\nshared A\nshared B\nline 4 base\nshared C\nshared D\nline 7 base",
    "line 1 ours\nshared A\nshared B\nline 4 ours\nshared C\nshared D\nline 7 ours",
    "line 1 theirs\nshared A\nshared B\nline 4 theirs\nshared C\nshared D\nline 7 theirs",
  ],
  // Shapes the lifted tests do not cover
  ["CRLF lines, one side each", "a\r\nb\r\nc\r\nd", "A\r\nb\r\nc\r\nd", "a\r\nb\r\nc\r\nD"],
  ["CRLF vs LF on the same line", "a\nb\r\nc", "a\nb\nc", "a\nb\r\nc!"],
  ["all-blank documents", "\n\n", "\n\n\n", "\n"],
  ["adjacent edits touch", "a\nb\nc\nd", "a\nB\nc\nd", "a\nb\nC\nd"],
  ["insert vs insert at the same point", "a\nb", "a\nX\nb", "a\nY\nb"],
  ["duplicate lines shift", "x\nx\nx\ny", "x\nx\ny", "x\nx\nx\nx\ny"],
  ["both append different tails", "a\nb", "a\nb\nours", "a\nb\ntheirs"],
  ["single line both rewritten", "only", "mine", "yours"],
];

// ---------------------------------------------------------------------------
// gen/ and real/: the three-way-regions generator
// ---------------------------------------------------------------------------

/** Deterministic 32-bit LCG, the one three-way-regions.test.ts uses. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function mutate(
  lines: readonly string[],
  rnd: () => number,
  alphabet: readonly string[],
  rate: number
): string[] {
  const out: string[] = [];
  const pick = (): string => alphabet[Math.floor(rnd() * alphabet.length)] ?? "alpha";
  for (const line of lines) {
    const roll = rnd() / rate;
    if (roll < 0.12) {
      // delete
    } else if (roll < 0.28) {
      out.push(pick());
    } else if (roll < 0.38) {
      out.push(pick());
      out.push(line);
    } else {
      out.push(line);
    }
  }
  if (rnd() < 0.2) out.push(pick());
  if (out.length === 0) out.push("");
  return out;
}

const GEN_ALPHABET = [
  "",
  "# Heading",
  "- a list item",
  '<!-- @draftmesh{"type":"comment","author":"maya","payload":{"text":"note"}} -->',
  "a CRLF-terminated line\r",
  "Plain prose about the plan.",
  "Another sentence of prose.",
];

function generated(
  group: string,
  seeds: readonly number[],
  perSeed: number,
  alphabet: readonly string[]
): ParityEntry[] {
  const out: ParityEntry[] = [];
  seeds.forEach((seed, s) => {
    const rnd = lcg(seed);
    for (let i = 0; i < perSeed; i++) {
      const baseLen = Math.floor(rnd() * 9);
      const baseLines: string[] = [];
      for (let j = 0; j < baseLen; j++) {
        baseLines.push(alphabet[Math.floor(rnd() * alphabet.length)] ?? "alpha");
      }
      if (baseLines.length === 0) baseLines.push("");
      const base = baseLines.join("\n");
      const ours = mutate(baseLines, rnd, alphabet, 1).join("\n");
      const shape = rnd();
      const theirs =
        shape < 0.15 ? base : shape < 0.35 ? ours : mutate(baseLines, rnd, alphabet, 1).join("\n");
      out.push({ name: `${group}/s${s}/${String(i).padStart(4, "0")}`, base, ours, theirs });
    }
  });
  return out;
}

// Frozen copies of apps/web/test/editor/source-fidelity-fixtures/, so an edit
// to that suite's fixtures never moves this golden. `-text` in .gitattributes
// keeps a CRLF checkout from changing their bytes.
const REAL_FIXTURE_DIR = fileURLToPath(new URL("./diff3-parity-real/", import.meta.url));
const REAL_FIXTURES = ["agent-memory-design.md", "spec-760-constructs.md"];

/** Each fixture as base, both sides edited at about 4% of lines per side. */
function realEntries(): ParityEntry[] {
  const out: ParityEntry[] = [];
  for (const path of REAL_FIXTURES) {
    const base = readFileSync(join(REAL_FIXTURE_DIR, path), "utf8");
    const baseLines = base.split("\n");
    const file = path.slice(path.lastIndexOf("/") + 1, -".md".length);
    // Fresh lines plus the document's own, so moved lines get matched too.
    const alphabet = [...baseLines.filter((_, i) => i % 7 === 0), "An inserted sentence.", ""];
    [0x0e1_1224, 0x0e2_1224].forEach((seed, s) => {
      const rnd = lcg(seed);
      for (let i = 0; i < 50; i++) {
        const ours = mutate(baseLines, rnd, alphabet, 0.1).join("\n");
        const theirs =
          rnd() < 0.2 ? ours : mutate(baseLines, rnd, alphabet, 0.1).join("\n");
        out.push({ name: `real/${file}/s${s}/${String(i).padStart(2, "0")}`, base, ours, theirs });
      }
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// poison/
// ---------------------------------------------------------------------------

/** Each name in base only, ours only, theirs only and all three; clean and conflicting. */
function poisonPlaced(): ParityEntry[] {
  const out: ParityEntry[] = [];
  for (const n of PROTOTYPE_NAMES) {
    const placed: [string, string, string, string][] = [
      ["base-only/clean", `a\n${n}\nb\nc`, "a\nb\nc", "a\nb\nC"],
      ["base-only/conflict", `a\n${n}\nb`, "a\nX\nb", "a\nY\nb"],
      ["ours-only/clean", "a\nb\nc\nd", `a\n${n}\nc\nd`, "a\nb\nc\nD"],
      ["ours-only/conflict", "a\nb", `a\n${n}`, "a\nc"],
      ["theirs-only/clean", "a\nb\nc\nd", "A\nb\nc\nd", `a\nb\nc\n${n}`],
      ["theirs-only/conflict", "a\nb", "a\nc", `a\n${n}`],
      ["all-three/clean", `a\n${n}\nb\nc`, `A\n${n}\nb\nc`, `a\n${n}\nb\nC`],
      ["all-three/conflict", `${n}\nb`, `${n}\nX`, `${n}\nY`],
    ];
    for (const [where, base, ours, theirs] of placed) {
      out.push({ name: `poison/${n}/${where}`, base, ours, theirs });
    }
  }
  return out;
}

const POISON_ALPHABET = ["alpha", "beta", "", "# Heading", "constructor", "toString", "__proto__", "valueOf"];

/** The whole corpus, in a fixed order. */
export function buildParityCorpus(): ParityEntry[] {
  return [
    ...HAND.map(([name, base, ours, theirs]) => ({ name: `hand/${name}`, base, ours, theirs })),
    ...generated("gen", [0x5eed_281, 0x5eed_1224, 0xd1ff_0003, 0x0dd_ba11], 300, GEN_ALPHABET),
    ...realEntries(),
    ...poisonPlaced(),
    ...generated("poison/gen", [0xbad_1224, 0xbad_0281], 100, POISON_ALPHABET),
  ];
}

// ---------------------------------------------------------------------------
// What each entry records
// ---------------------------------------------------------------------------

/**
 * One result per call site, keyed by a short name so the golden stays small:
 *   regions   buildThreeWayRegions (apps/web/src/ui/three-way-regions.ts)
 *   d3/d3i    raw diff3Merge(a, o, b), and on interned lines
 *   di/dii    raw diffIndices(o, a), and on interned lines
 *   dc/dci    raw diffComm(o, a), and on interned lines
 * Interned results are mapped back to the lines they stand for, so a raw and
 * an interned result that agree serialize identically. The web (conflict-diff)
 * and CLI (file-content) call sites only ever see interned input.
 */
export const RESULT_KEYS = ["regions", "d3", "d3i", "di", "dii", "dc", "dci"] as const;
export type ResultKey = (typeof RESULT_KEYS)[number];

/** A canonical JSON string, or the name of the error the call threw. */
export type ParityResult = { json: string } | { threw: string };

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) sorted[k] = (v as Record<string, unknown>)[k];
    return sorted;
  });
}

function run(fn: () => unknown): ParityResult {
  try {
    return { json: canonical(fn()) };
  } catch (error) {
    return { threw: error instanceof Error ? error.constructor.name : typeof error };
  }
}

/** One shared table, so equal lines get equal ids across every buffer. */
function interner(): { ids: (lines: string[]) => number[]; line: (id: number) => string } {
  const table = new Map<string, number>();
  const lines: string[] = [];
  return {
    ids: (buffer) =>
      buffer.map((l) => {
        let id = table.get(l);
        if (id === undefined) {
          id = lines.length;
          table.set(l, id);
          lines.push(l);
        }
        return id;
      }),
    line: (id) => lines[id] ?? "",
  };
}

export function parityResults(entry: ParityEntry): Record<ResultKey, ParityResult> {
  const { base, ours, theirs } = entry;
  const [a, o, b] = [ours.split("\n"), base.split("\n"), theirs.split("\n")];
  const interned = () => {
    const t = interner();
    return { t, a: t.ids(a), o: t.ids(o), b: t.ids(b) };
  };
  return {
    regions: run(() => buildThreeWayRegions(base, ours, theirs)),
    d3: run(() => diff3Merge(a, o, b)),
    d3i: run(() => {
      const i = interned();
      return diff3Merge(i.a, i.o, i.b).map((part) => {
        if ("ok" in part && part.ok) return { ok: part.ok.map(i.t.line) };
        const c = part.conflict!;
        return { conflict: { ...c, a: c.a.map(i.t.line), o: c.o.map(i.t.line), b: c.b.map(i.t.line) } };
      });
    }),
    di: run(() => diffIndices(o, a)),
    dii: run(() => {
      const i = interned();
      return diffIndices(i.o, i.a).map((d) => ({
        ...d,
        buffer1Content: d.buffer1Content.map(i.t.line),
        buffer2Content: d.buffer2Content.map(i.t.line),
      }));
    }),
    dc: run(() => diffComm(o, a)),
    dci: run(() => {
      const i = interned();
      // Typed loosely so both .d.ts shapes fit: 3.2.0's buffer-only chunk and 3.2.1's union.
      return diffComm(i.o, i.a).map((c: { common?: number[]; buffer1?: number[]; buffer2?: number[] }) =>
        c.common !== undefined
          ? { common: c.common.map(i.t.line) }
          : { buffer1: (c.buffer1 ?? []).map(i.t.line), buffer2: (c.buffer2 ?? []).map(i.t.line) }
      );
    }),
  };
}

/** A golden record: 16 hex of the result's sha256, or `{threw}`. */
export function goldenRecord(result: ParityResult): string | { threw: string } {
  if ("threw" in result) return { threw: result.threw };
  return createHash("sha256").update(result.json).digest("hex").slice(0, 16);
}
