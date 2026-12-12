/**
 * three-way-regions — the disk-conflict decomposition (issue #281, spec §4).
 *
 * The load-bearing claim of this module is that its conflict regions ARE
 * `diff3Merge`'s conflicts, and that its assembly agrees with the line-join
 * reassembly of those parts. Until #1407 Wave E that reference was the engine's
 * sync `buildConflictPayload` / `assembleMergedContent`, which were thin
 * wrappers over `diff3Merge`; with the sync code deleted, `diff3Reference`
 * below is the same reference in a dozen lines. The claim is asserted against
 * hand cases AND a seeded corpus, together with the round-trip invariants that
 * make the combined output trustworthy.
 *
 * Pure module: no Docker, no daemon, no Postgres.
 */

import { describe, expect, it } from "vitest";
import { diff3Merge } from "node-diff3";
import {
  buildThreeWayRegions,
  assembleThreeWay,
  classifyText,
} from "../src/ui/three-way-regions";
import type {
  ConflictAnnotation,
  ThreeWayRegion,
  ThreeWayChoice,
} from "../src/ui/three-way-regions";
import { PROTOTYPE_NAMES } from "./fixtures/diff3-parity-corpus";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Side = "base" | "ours" | "theirs";

/**
 * The lines one region contributes to one side of the document, as a span
 * (either the joined text, or nothing at all when the side spans zero lines).
 *
 * Reading the COUNT rather than testing `text === ""` is the whole point: a
 * deletion and a single empty line both join to `""`.
 */
function span(text: string, lines: number): string[] {
  return lines > 0 ? [text] : [];
}

function regionSide(region: ThreeWayRegion, side: Side): string[] {
  switch (region.kind) {
    case "same":
      return span(region.text, region.lines);
    case "ours":
      // Only we changed it: theirs still reads the base span.
      return side === "ours"
        ? span(region.text, region.textLines)
        : span(region.base, region.baseLines);
    case "theirs":
      return side === "theirs"
        ? span(region.text, region.textLines)
        : span(region.base, region.baseLines);
    case "both":
      // Identical change on both sides: only the base differs from the text.
      return side === "base"
        ? span(region.base, region.baseLines)
        : span(region.text, region.textLines);
    case "conflict":
      if (side === "base") return span(region.base, region.baseLines);
      if (side === "ours") return span(region.ours, region.oursLines);
      return span(region.theirs, region.theirsLines);
  }
}

function rebuild(regions: readonly ThreeWayRegion[], side: Side): string {
  const parts: string[] = [];
  for (const region of regions) parts.push(...regionSide(region, side));
  return parts.join("\n");
}

interface ReferenceConflict {
  id: string;
  base: string;
  ours: string;
  theirs: string;
  annotation: ConflictAnnotation | null;
}

type ReferencePart = { kind: "clean"; text: string } | ({ kind: "conflict" } & ReferenceConflict);

/**
 * The reference decomposition: `diff3Merge(ours, base, theirs)` as the deleted
 * sync `buildConflictPayload` read it — each ok run one clean part, each
 * conflict numbered c1, c2, … in document order with `classifyText` chips.
 */
function diff3Reference(base: string, ours: string, theirs: string): ReferencePart[] {
  const parts: ReferencePart[] = [];
  let n = 0;
  for (const part of diff3Merge(ours.split("\n"), base.split("\n"), theirs.split("\n"))) {
    if ("ok" in part && part.ok) {
      parts.push({ kind: "clean", text: part.ok.join("\n") });
    } else if ("conflict" in part && part.conflict) {
      const c = part.conflict;
      n += 1;
      const oursText = c.a.join("\n");
      const theirsText = c.b.join("\n");
      const oursMarker = classifyText(oursText);
      const theirsMarker = classifyText(theirsText);
      parts.push({
        kind: "conflict",
        id: `c${n}`,
        base: c.o.join("\n"),
        ours: oursText,
        theirs: theirsText,
        annotation:
          oursMarker !== null || theirsMarker !== null ? { ours: oursMarker, theirs: theirsMarker } : null,
      });
    }
  }
  return parts;
}

/** The reference reassembly: every part's text joined with "\n", one verb for every conflict. */
function referenceAssemble(parts: readonly ReferencePart[], verb: "take_ours" | "take_theirs"): string {
  return parts
    .map((p) => (p.kind === "clean" ? p.text : verb === "take_ours" ? p.ours : p.theirs))
    .join("\n");
}

/** The conflict-only fields the two implementations must agree on. */
function conflictFields(region: ThreeWayRegion | ReferencePart): unknown {
  if (region.kind !== "conflict") throw new Error("not a conflict region");
  return {
    id: region.id,
    base: region.base,
    ours: region.ours,
    theirs: region.theirs,
    annotation: region.annotation,
  };
}

function everyChoice(
  regions: readonly ThreeWayRegion[],
  verb: "take_ours" | "take_theirs"
): Map<string, ThreeWayChoice> {
  const choices = new Map<string, ThreeWayChoice>();
  for (const region of regions) {
    if (region.kind === "conflict") choices.set(region.id, { verb, customText: "" });
  }
  return choices;
}

/** `diff3Merge`'s own output for an input that has no conflicts. */
function okRunJoin(base: string, ours: string, theirs: string): string | null {
  const parts = diff3Merge(ours.split("\n"), base.split("\n"), theirs.split("\n"));
  const lines: string[] = [];
  for (const part of parts) {
    if ("ok" in part && part.ok) lines.push(...part.ok);
    else return null; // conflicted — not this test's case
  }
  return lines.join("\n");
}

/**
 * Assert every §4 invariant for one (base, ours, theirs) triple, and report
 * which region kinds it exercised so the corpus can prove its own coverage.
 */
function checkTriple(base: string, ours: string, theirs: string, label: string): Set<string> {
  const { regions, conflictCount } = buildThreeWayRegions(base, ours, theirs);
  const ctx = `[${label}]`;

  // (a) conflicts are byte-identical to diff3Merge's.
  const reference = diff3Reference(base, ours, theirs);
  const mine = regions.filter((r) => r.kind === "conflict").map(conflictFields);
  const referenceConflicts = reference.filter((r) => r.kind === "conflict").map(conflictFields);
  expect(mine, `${ctx} conflict regions`).toEqual(referenceConflicts);
  expect(conflictCount, `${ctx} conflictCount`).toBe(referenceConflicts.length);

  // (b) every side round-trips, deletion-only hunks included.
  expect(rebuild(regions, "base"), `${ctx} base round-trip`).toBe(base);
  expect(rebuild(regions, "ours"), `${ctx} ours round-trip`).toBe(ours);
  expect(rebuild(regions, "theirs"), `${ctx} theirs round-trip`).toBe(theirs);

  // (c) assembly agrees with the reference reassembly for the same choices.
  expect(
    assembleThreeWay(regions, everyChoice(regions, "take_ours")),
    `${ctx} assemble take_ours`
  ).toBe(referenceAssemble(reference, "take_ours"));
  expect(
    assembleThreeWay(regions, everyChoice(regions, "take_theirs")),
    `${ctx} assemble take_theirs`
  ).toBe(referenceAssemble(reference, "take_theirs"));

  if (conflictCount === 0) {
    const ok = okRunJoin(base, ours, theirs);
    expect(ok, `${ctx} expected a clean diff3Merge`).not.toBeNull();
    expect(assembleThreeWay(regions, new Map()), `${ctx} clean assembly`).toBe(ok);
  }

  return new Set(regions.map((r) => r.kind));
}

// ---------------------------------------------------------------------------
// Hand cases
// ---------------------------------------------------------------------------

const HAND_CASES: { name: string; base: string; ours: string; theirs: string }[] = [
  { name: "identical on all three sides", base: "a\nb\nc", ours: "a\nb\nc", theirs: "a\nb\nc" },
  { name: "only we changed a line", base: "a\nb\nc", ours: "a\nB\nc", theirs: "a\nb\nc" },
  { name: "only disk changed a line", base: "a\nb\nc", ours: "a\nb\nc", theirs: "a\nB\nc" },
  { name: "disjoint one-sided changes", base: "a\nb\nc\nd", ours: "A\nb\nc\nd", theirs: "a\nb\nc\nD" },
  { name: "identical change on both sides", base: "a\nb\nc", ours: "a\nX\nc", theirs: "a\nX\nc" },
  { name: "overlapping different changes", base: "a\nb\nc", ours: "a\nX\nc", theirs: "a\nY\nc" },
  { name: "we deleted a line", base: "a\nb\nc", ours: "a\nc", theirs: "a\nb\nc" },
  { name: "disk deleted a line", base: "a\nb\nc", ours: "a\nb\nc", theirs: "a\nc" },
  { name: "both deleted the same line", base: "a\nb\nc", ours: "a\nc", theirs: "a\nc" },
  { name: "we deleted, disk rewrote", base: "a\nb\nc", ours: "a\nc", theirs: "a\nB\nc" },
  { name: "we inserted at the top", base: "a\nb", ours: "X\na\nb", theirs: "a\nb" },
  { name: "disk appended at the end", base: "a\nb", ours: "a\nb", theirs: "a\nb\nZ" },
  { name: "insertion at both ends", base: "a", ours: "X\na", theirs: "a\nZ" },
  { name: "a line becomes blank", base: "a\nb\nc", ours: "a\n\nc", theirs: "a\nb\nc" },
  { name: "a blank line is deleted", base: "a\n\nc", ours: "a\nc", theirs: "a\n\nc" },
  { name: "blank vs deleted on the two sides", base: "a\nb\nc", ours: "a\n\nc", theirs: "a\nc" },
  { name: "empty base", base: "", ours: "hello", theirs: "" },
  { name: "empty ours", base: "a\nb", ours: "", theirs: "a\nb" },
  { name: "everything replaced on both sides", base: "a\nb", ours: "X\nY", theirs: "P\nQ" },
  { name: "trailing newline only on our side", base: "a\nb", ours: "a\nb\n", theirs: "a\nb" },
  {
    name: "an annotated passage conflicts",
    base: "intro\nbody\nend",
    ours: 'intro\n<!-- @draftmesh{"type":"comment","author":"maya","payload":{"text":"check this"}} -->\nend',
    theirs: 'intro\n<!-- @draftmesh{"type":"question","author":"agent","payload":{"prompt":"which one?"}} -->\nend',
  },
  {
    name: "annotation on one side only",
    base: "intro\nbody\nend",
    ours: 'intro\n<!-- @draftmesh{"type":"suggestion","author":"agent","payload":{"replacement":"new body"}} -->\nend',
    theirs: "intro\nrewritten body\nend",
  },
];

describe("buildThreeWayRegions: hand cases", () => {
  for (const c of HAND_CASES) {
    it(`holds every invariant — ${c.name}`, () => {
      checkTriple(c.base, c.ours, c.theirs, c.name);
    });
  }
});

describe("buildThreeWayRegions: region kinds", () => {
  it("labels an unchanged run as same and a one-sided change by its side", () => {
    const { regions, conflictCount } = buildThreeWayRegions("a\nb\nc\nd", "a\nB\nc\nd", "a\nb\nc\nD");
    expect(conflictCount).toBe(0);
    expect(regions.map((r) => r.kind)).toEqual(["same", "ours", "same", "theirs"]);
    const ourRegion = regions[1];
    expect(ourRegion).toMatchObject({ kind: "ours", base: "b", text: "B", baseLines: 1, textLines: 1 });
    const theirRegion = regions[3];
    expect(theirRegion).toMatchObject({ kind: "theirs", base: "d", text: "D" });
  });

  it("labels an identical change on both sides as both, with no conflict id", () => {
    const { regions, conflictCount } = buildThreeWayRegions("a\nb\nc", "a\nX\nc", "a\nX\nc");
    expect(conflictCount).toBe(0);
    expect(regions.map((r) => r.kind)).toEqual(["same", "both", "same"]);
    expect(regions[1]).toMatchObject({ kind: "both", base: "b", text: "X" });
  });

  it("numbers conflicts c1, c2, … in document order and skips false conflicts", () => {
    const base = "a\nb\nc\nd\ne";
    const ours = "a\nX\nc\nS\ne";
    const theirs = "a\nY\nc\nS\ne";
    const { regions, conflictCount } = buildThreeWayRegions(base, ours, theirs);
    expect(conflictCount).toBe(1);
    const ids = regions.filter((r) => r.kind === "conflict").map((r) => (r as { id: string }).id);
    expect(ids).toEqual(["c1"]);
    expect(regions.some((r) => r.kind === "both")).toBe(true);

    const two = buildThreeWayRegions("a\nb\nc\nd\ne", "A\nb\nc\nD\ne", "1\nb\nc\n2\ne");
    expect(two.conflictCount).toBe(2);
    expect(
      two.regions.filter((r) => r.kind === "conflict").map((r) => (r as { id: string }).id)
    ).toEqual(["c1", "c2"]);
  });

  it("carries the annotation classifyText reads off the conflicting side", () => {
    const base = "intro\nbody\nend";
    const ours = 'intro\n<!-- @draftmesh{"type":"comment","author":"maya","payload":{"text":"check this"}} -->\nend';
    const theirs = "intro\nrewritten\nend";
    const { regions } = buildThreeWayRegions(base, ours, theirs);
    const conflict = regions.find((r) => r.kind === "conflict");
    expect(conflict).toBeDefined();
    if (conflict?.kind !== "conflict") throw new Error("expected a conflict region");
    expect(conflict.annotation).toEqual({
      ours: { type: "comment", author: "maya", body: "check this" },
      theirs: null,
    });
  });
});

// ---------------------------------------------------------------------------
// (e) Deletions — the hunk diff3MergeRegions drops
// ---------------------------------------------------------------------------

describe("buildThreeWayRegions: one-sided deletions", () => {
  it("keeps our deletion as an ours region spanning zero lines", () => {
    const { regions } = buildThreeWayRegions("a\nb\nc", "a\nc", "a\nb\nc");
    const deletion = regions.find((r) => r.kind === "ours");
    expect(deletion).toMatchObject({ kind: "ours", base: "b", text: "", baseLines: 1, textLines: 0 });
    // node-diff3 emits nothing at all for this hunk — the reason it is kept here.
    const raw = diff3Merge("a\nc".split("\n"), "a\nb\nc".split("\n"), "a\nb\nc".split("\n"));
    expect(raw).toEqual([{ ok: ["a", "c"] }]);
  });

  it("keeps a disk deletion as a theirs region spanning zero lines", () => {
    const { regions } = buildThreeWayRegions("a\nb\nc", "a\nb\nc", "a\nc");
    expect(regions.find((r) => r.kind === "theirs")).toMatchObject({
      kind: "theirs",
      base: "b",
      text: "",
      textLines: 0,
    });
  });

  it("does not confuse a deletion with a line that became blank", () => {
    const deleted = buildThreeWayRegions("a\nb\nc", "a\nc", "a\nb\nc").regions.find(
      (r) => r.kind === "ours"
    );
    const blanked = buildThreeWayRegions("a\nb\nc", "a\n\nc", "a\nb\nc").regions.find(
      (r) => r.kind === "ours"
    );
    // Same text on both — only the line count tells them apart.
    expect(deleted).toMatchObject({ text: "", textLines: 0 });
    expect(blanked).toMatchObject({ text: "", textLines: 1 });
    expect(assembleThreeWay(buildThreeWayRegions("a\nb\nc", "a\nc", "a\nb\nc").regions, new Map())).toBe(
      "a\nc"
    );
    expect(
      assembleThreeWay(buildThreeWayRegions("a\nb\nc", "a\n\nc", "a\nb\nc").regions, new Map())
    ).toBe("a\n\nc");
  });
});

// ---------------------------------------------------------------------------
// (d) Object.prototype keys
// ---------------------------------------------------------------------------

describe("buildThreeWayRegions: Object.prototype key lines", () => {
  const POISON = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"];

  it("round-trips lines that spell prototype keys, on every side", () => {
    const base = ["intro", ...POISON, "end"].join("\n");
    const ours = ["intro", "constructor", "toString", "mine", "valueOf", "end"].join("\n");
    const theirs = ["intro", "constructor", "theirs", "__proto__", "valueOf", "end"].join("\n");

    const { regions } = buildThreeWayRegions(base, ours, theirs);
    expect(rebuild(regions, "base")).toBe(base);
    expect(rebuild(regions, "ours")).toBe(ours);
    expect(rebuild(regions, "theirs")).toBe(theirs);
  });

  it("names every Object.prototype key this runtime has", () => {
    // So a runtime that adds a name is noticed, and the cases below cover it.
    expect([...PROTOTYPE_NAMES]).toEqual(Object.getOwnPropertyNames(Object.prototype).sort());
  });

  it("diff3Merge agrees with buildThreeWayRegions on Object.prototype key lines", () => {
    // node-diff3 3.2.1 fixed the plain-object LCS bucket that made raw
    // diff3Merge throw on these lines (#1224); the interning here stays as
    // defence in depth. Before 3.2.1 this was a documented divergence.
    for (const name of PROTOTYPE_NAMES) {
      checkTriple("a\nb", `a\n${name}`, "a\nc", `${name} conflicting`);
      checkTriple("a\nb\nc\nd", `a\n${name}\nc\nd`, "a\nb\nc\nD", `${name} clean`);
    }
    expect(diff3Reference("a\nb", "a\nconstructor", "a\nc")).toEqual([
      { kind: "clean", text: "a" },
      { kind: "conflict", id: "c1", base: "b", ours: "constructor", theirs: "c", annotation: null },
    ]);
  });
});

// ---------------------------------------------------------------------------
// (f) assembleThreeWay refusals
// ---------------------------------------------------------------------------

describe("assembleThreeWay: refusals", () => {
  const conflicted = () => buildThreeWayRegions("a\nb\nc", "a\nX\nc", "a\nY\nc").regions;

  it("throws when a conflict has no choice", () => {
    expect(() => assembleThreeWay(conflicted(), new Map())).toThrow(/no choice/i);
  });

  it("throws when a custom choice has empty text", () => {
    for (const customText of ["", "   ", "\n\t "]) {
      const choices = new Map<string, ThreeWayChoice>([["c1", { verb: "custom", customText }]]);
      expect(() => assembleThreeWay(conflicted(), choices)).toThrow(/custom text/i);
    }
  });

  it("throws on an unknown verb", () => {
    const choices = new Map<string, ThreeWayChoice>([
      ["c1", { verb: "take_everything" as unknown as ThreeWayChoice["verb"], customText: "" }],
    ]);
    expect(() => assembleThreeWay(conflicted(), choices)).toThrow(/verb/i);
  });
});

describe("assembleThreeWay: verbs", () => {
  const regions = () => buildThreeWayRegions("a\nb\nc", "a\nX\nc", "a\nY\nc").regions;
  const with_ = (verb: ThreeWayChoice["verb"], customText = ""): string =>
    assembleThreeWay(regions(), new Map([["c1", { verb, customText }]]));

  it("applies each verb the way the payload's reassembly does", () => {
    expect(with_("take_ours")).toBe("a\nX\nc");
    expect(with_("take_theirs")).toBe("a\nY\nc");
    expect(with_("take_both_ours_first")).toBe("a\nX\nY\nc");
    expect(with_("take_both_theirs_first")).toBe("a\nY\nX\nc");
    expect(with_("custom", "Z")).toBe("a\nZ\nc");
  });

  it("keeps one-sided changes from both sides without asking", () => {
    const { regions: r, conflictCount } = buildThreeWayRegions(
      "a\nb\nc\nd",
      "a\nB\nc\nd",
      "a\nb\nc\nD"
    );
    expect(conflictCount).toBe(0);
    expect(assembleThreeWay(r, new Map())).toBe("a\nB\nc\nD");
  });
});

// ---------------------------------------------------------------------------
// (a)+(b)+(c) A seeded corpus
// ---------------------------------------------------------------------------

/** Deterministic 32-bit LCG — no dependency, same corpus on every machine. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

/**
 * The alphabet the corpus draws lines from. It deliberately includes the empty
 * line (the case that makes "" ambiguous) and a marker line (so annotations are
 * compared too). It EXCLUDES `constructor` / `toString` for a historical
 * reason: before node-diff3 3.2.1 raw `diff3Merge` threw on those, so a
 * corpus containing them could not be compared against it at all. The
 * POISON_ALPHABET run below now covers them (#1224).
 */
const ALPHABET = [
  "alpha",
  "beta",
  "gamma",
  "",
  "# Heading",
  "- a list item",
  '<!-- @draftmesh{"type":"comment","author":"maya","payload":{"text":"note"}} -->',
];

/** ALPHABET plus four Object.prototype names, which every implementation now merges (#1224). */
const POISON_ALPHABET = [...ALPHABET, "constructor", "toString", "__proto__", "valueOf"];

function mutate(
  lines: readonly string[],
  rnd: () => number,
  alphabet: readonly string[] = ALPHABET
): string[] {
  const out: string[] = [];
  const pick = (): string => alphabet[Math.floor(rnd() * alphabet.length)] ?? "alpha";
  for (const line of lines) {
    const roll = rnd();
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

function runCorpus(seed: number, alphabet: readonly string[]): void {
  const rnd = lcg(seed);
  const kinds = new Set<string>();
  let withConflicts = 0;
  let clean = 0;

  for (let i = 0; i < 200; i++) {
    const baseLen = Math.floor(rnd() * 9);
    const baseLines: string[] = [];
    for (let j = 0; j < baseLen; j++) {
      baseLines.push(alphabet[Math.floor(rnd() * alphabet.length)] ?? "alpha");
    }
    if (baseLines.length === 0) baseLines.push("");
    const base = baseLines.join("\n");

    const ours = mutate(baseLines, rnd, alphabet).join("\n");
    const shape = rnd();
    const theirs =
      shape < 0.15 ? base : shape < 0.35 ? ours : mutate(baseLines, rnd, alphabet).join("\n");

    for (const kind of checkTriple(base, ours, theirs, `seed case ${i}`)) kinds.add(kind);
    if (buildThreeWayRegions(base, ours, theirs).conflictCount > 0) withConflicts += 1;
    else clean += 1;
  }

  // Green proves little unless the corpus actually reached every branch.
  expect([...kinds].sort()).toEqual(["both", "conflict", "ours", "same", "theirs"]);
  expect(withConflicts).toBeGreaterThan(20);
  expect(clean).toBeGreaterThan(20);
}

describe("buildThreeWayRegions: seeded corpus vs diff3Merge", () => {
  it("holds every invariant across 200 generated triples", () => {
    runCorpus(0x5eed_281, ALPHABET);
  });

  it("holds every invariant across 200 triples with Object.prototype key lines", () => {
    runCorpus(0x5eed_1224, POISON_ALPHABET);
  });
});
