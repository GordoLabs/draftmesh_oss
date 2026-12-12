// Side-by-side conflict diff (#233) — pure, framework-free, no DOM.
//
// WHY this module exists: the #75 conflict panel rendered base / ours / theirs
// as three stacked <pre> blocks.  In markdown a "line" is a whole paragraph, so
// two 200-word paragraphs that differ by one clause looked identical and the
// reader had to diff them by eye.  This module turns a conflict region into
// aligned rows so the panel can SHOW what differs.
//
// Alignment rule (spec §3):
//  - base non-empty → "three-way".  Each side is diffed against the base
//    independently, and rows are anchored on the BASE line index, so the reader
//    sees what you changed on the left and what they changed on the right
//    against the same anchor.
//  - base empty → "direct".  There is no anchor, so the two sides are diffed
//    against each other and each side's unique words are marked "ins" on its
//    OWN side.
//  - past the size guards (length caps AND the DIFF_MAX_MATCHES work budget)
//    → "too-large": the two sides are zipped raw, no marks.
//
// ASYMMETRY worth knowing before you "fix" it: in "three-way" a `changed` cell
// carries a MERGED word diff (base words the side dropped as "del", the side's
// new words as "ins"), so `segments.join("")` reproduces neither the base line
// nor the side line — it is git's `--word-diff` reading, and it is what §3 asks
// for ("the side's text with word-level <ins>/<del> against the base line").
// In "direct" mode only "ins" marks are used, so there `segments.join("")` does
// equal that side's line.  `diffWords` itself keeps the strict contract: its
// `a` half carries same/del and its `b` half same/ins, and each half joins back
// to its own input.
//
// Everything here is display-only.  Resolution POSTs verbs, never text built
// from these segments, so a lossy render can never corrupt a document.

import { diffComm } from "node-diff3";

/** Word-level LCS is O(n·m) — refuse it past this many tokens on either side. */
export const WORD_DIFF_MAX_TOKENS = 2000;
/** Line-level LCS is O(n·m) — refuse it past this many lines on any side. */
export const LINE_DIFF_MAX_LINES = 3000;
/**
 * Work budget for ONE LCS call, on top of the length caps (#233 verify).
 *
 * node-diff3's LCS is Hunt–Szymanski, whose cost follows the number of
 * MATCHING item pairs between the two inputs, not their lengths. Ordinary
 * markdown defeats a length cap: a 2,000-line document whose paragraphs are
 * separated by blank lines has a million blank↔blank pairs and cost 1.7 s of
 * synchronous render while sitting well inside LINE_DIFF_MAX_LINES; 3,000
 * identical lines cost 22 s. `matchCount` is that pair count, exact and O(n+m)
 * to compute, and any single pair over this budget degrades exactly the way
 * the length caps do. At ~2.5 µs per pair that is about a quarter of a second
 * for one call.
 */
export const DIFF_MAX_MATCHES = 100_000;
/**
 * Work budget for ONE WHOLE REGION — every LCS call `buildSideBySide` makes,
 * line level and word level together (#233 verify, round 4).
 *
 * The per-call cap alone is not a bound on the render: a region of 500 lines
 * of 300 repeated tokens, rewritten on both sides, keeps every word diff under
 * DIFF_MAX_MATCHES and still cost 11.6 s, because the number of word diffs is
 * bounded only by the line cap. So the region draws every call's match count
 * from this one pool; once it is spent, later word diffs render their cell
 * unmarked and a later line-level walk degrades the region, same as any other
 * guard. Ordinary content never comes near it (a 1,500-line document with
 * every line edited spends ~40 ms); the pool is ~0.75 s at the measured rate.
 */
export const REGION_DIFF_MAX_MATCHES = 300_000;

export type Segment = { kind: "same" | "ins" | "del"; text: string };

/**
 * One side of one row. `null` is an EMPTY cell — either opposite a row the
 * other side added, or every row of a side that is entirely gone (the panel
 * renders the "Deleted in this version" placeholder for that case, which it
 * decides from the region text, not from these cells).
 */
export type Cell =
  | { kind: "same" | "changed" | "added" | "removed"; segments: Segment[] }
  | null;

export type DiffRow = { left: Cell; right: Cell };

export type SideBySide = { mode: "three-way" | "direct" | "too-large"; rows: DiffRow[] };

// ---------------------------------------------------------------------------
// node-diff3 shim
//
// `diffComm` returns EITHER a common chunk `{ common }` OR a differing chunk
// `{ buffer1, buffer2 }`. The .d.ts declares that union from 3.2.1; before it
// declared only the latter. Narrow it here once, through `unknown` (never
// `any`), so the rest of the file is honestly typed against either copy.
// ---------------------------------------------------------------------------

type CommChunk<T> =
  | { common: T[]; buffer1?: undefined; buffer2?: undefined }
  | { common?: undefined; buffer1: T[]; buffer2: T[] };

/**
 * The Hunt–Szymanski match count of two sequences: Σ over distinct items of
 * count_a(item) × count_b(item). This is what node-diff3's LCS actually pays
 * for (see DIFF_MAX_MATCHES), so it is the number the budget must bound —
 * a length product would refuse two long, wholly different paragraphs that
 * cost nothing and admit two short, repetitive ones that cost seconds.
 */
function matchCount<T>(a: readonly T[], b: readonly T[]): number {
  const counts = new Map<T, number>();
  for (const item of a) counts.set(item, (counts.get(item) ?? 0) + 1);
  let total = 0;
  for (const item of b) total += counts.get(item) ?? 0;
  return total;
}

/** The per-region pool one `buildSideBySide` call draws from. */
interface WorkBudget {
  remaining: number;
}

function newBudget(): WorkBudget {
  return { remaining: REGION_DIFF_MAX_MATCHES };
}

/**
 * May this pair be diffed? True only when its match count fits BOTH the
 * per-call cap and what is left of the region's pool — and then the pool pays
 * for it, so the answer for later pairs in the same region changes.
 */
function affordable<T>(a: readonly T[], b: readonly T[], budget: WorkBudget): boolean {
  const matches = matchCount(a, b);
  if (matches > DIFF_MAX_MATCHES || matches > budget.remaining) return false;
  budget.remaining -= matches;
  return true;
}

/**
 * diffComm over INTERNED inputs.
 *
 * node-diff3 before 3.2.1 bucketed LCS items in a plain object keyed by the
 * item's string form (`equivalenceClasses[item].push(...)`). A line, or a
 * line-final word token, that spells an Object.prototype key — "constructor",
 * "toString", "valueOf", "hasOwnProperty", "__proto__", … — therefore read an
 * inherited function instead of a bucket and threw, and because this runs
 * inside a render that took the whole React tree down for any document
 * mentioning a class constructor (#233 verify). 3.2.1 fixed that upstream
 * (#1224); interning stays as defence in depth against an older copy, so the
 * raw text still never reaches diffComm:
 * both arrays are interned through ONE shared table into small integers,
 * which are safe keys, and the chunks are mapped back. One table, not one per
 * side — separate tables would make the two arrays disjoint and produce a
 * diff that silently matches nothing, which is worse than a crash.
 */
function comm<T>(a: readonly T[], b: readonly T[]): CommChunk<T>[] {
  const ids = new Map<T, number>();
  const items: T[] = [];
  const intern = (side: readonly T[]): number[] =>
    side.map((item) => {
      let id = ids.get(item);
      if (id === undefined) {
        id = items.length;
        ids.set(item, id);
        items.push(item);
      }
      return id;
    });
  const back = (encoded: number[]): T[] => encoded.map((id) => items[id] as T);

  const chunks = diffComm(intern(a), intern(b)) as unknown as CommChunk<number>[];
  return chunks.map((chunk) =>
    chunk.common !== undefined
      ? { common: back(chunk.common) }
      : { buffer1: back(chunk.buffer1), buffer2: back(chunk.buffer2) }
  );
}

// ---------------------------------------------------------------------------
// Lines and words
// ---------------------------------------------------------------------------

/**
 * Split a region body into display lines. Mirrors `countLines` in
 * conflict-panel.tsx EXACTLY (a trailing newline run is a separator, not a
 * line) — the column header says "3 lines" from `countLines` while the grid
 * renders rows from here, and the two must never contradict each other.
 */
export function splitLines(text: string): string[] {
  const trimmed = text.replace(/\n+$/, "");
  if (trimmed.length === 0) return [];
  return trimmed.split("\n");
}

/**
 * Tokenise a line on whitespace runs, each token KEEPING its trailing
 * whitespace, so `tokenizeWords(line).join("") === line` for every input. That
 * round-trip is what lets the renderer emit segments as plain text nodes and
 * still reproduce the author's spacing byte for byte.
 */
export function tokenizeWords(line: string): string[] {
  if (line.length === 0) return [];
  return line.match(/\S+\s*|\s+/g) ?? [];
}

/** Collapse adjacent segments of one kind — fewer DOM nodes, same text. */
function pushSegment(out: Segment[], kind: Segment["kind"], text: string): void {
  if (text.length === 0) return;
  const last = out[out.length - 1];
  if (last !== undefined && last.kind === kind) {
    last.text += text;
    return;
  }
  out.push({ kind, text });
}

/**
 * Word-level LCS of two lines, or `null` when either side blows the guard.
 * One pass feeds `diffWords` and the merged form used by three-way cells.
 */
function wordChunks(a: string, b: string, budget: WorkBudget): CommChunk<string>[] | null {
  const aTokens = tokenizeWords(a);
  const bTokens = tokenizeWords(b);
  if (
    aTokens.length > WORD_DIFF_MAX_TOKENS ||
    bTokens.length > WORD_DIFF_MAX_TOKENS ||
    !affordable(aTokens, bTokens, budget)
  ) {
    return null;
  }
  return comm(aTokens, bTokens);
}

/**
 * Word-level diff of two lines. `a`'s segments carry same/del, `b`'s carry
 * same/ins; each half joins back to its own input. Past
 * WORD_DIFF_MAX_TOKENS on either side both halves degrade to a single "same"
 * segment — no marks, never a wrong mark.
 */
export function diffWords(a: string, b: string): { a: Segment[]; b: Segment[] } {
  const chunks = wordChunks(a, b, newBudget());
  if (chunks === null) {
    return { a: [{ kind: "same", text: a }], b: [{ kind: "same", text: b }] };
  }
  const aOut: Segment[] = [];
  const bOut: Segment[] = [];
  for (const chunk of chunks) {
    if (chunk.common !== undefined) {
      const text = chunk.common.join("");
      pushSegment(aOut, "same", text);
      pushSegment(bOut, "same", text);
      continue;
    }
    pushSegment(aOut, "del", chunk.buffer1.join(""));
    pushSegment(bOut, "ins", chunk.buffer2.join(""));
  }
  return { a: aOut, b: bOut };
}

/**
 * The three-way `changed` reading: the side's text with the base words it
 * dropped struck through in place (`del`) and its own new words marked `ins`.
 * See the ASYMMETRY note at the top of the file.
 */
function mergedWordSegments(base: string, side: string, budget: WorkBudget): Segment[] {
  const chunks = wordChunks(base, side, budget);
  if (chunks === null) return [{ kind: "same", text: side }];
  const out: Segment[] = [];
  for (const chunk of chunks) {
    if (chunk.common !== undefined) {
      pushSegment(out, "same", chunk.common.join(""));
      continue;
    }
    pushSegment(out, "del", chunk.buffer1.join(""));
    pushSegment(out, "ins", chunk.buffer2.join(""));
  }
  return out;
}

/** Direct-mode marks: this side's whole line, its unique words marked "ins". */
function insOnlySegments(mine: string, other: string, budget: WorkBudget): Segment[] {
  const chunks = wordChunks(mine, other, budget);
  if (chunks === null) return [{ kind: "same", text: mine }];
  const out: Segment[] = [];
  for (const chunk of chunks) {
    if (chunk.common !== undefined) {
      pushSegment(out, "same", chunk.common.join(""));
      continue;
    }
    pushSegment(out, "ins", chunk.buffer1.join(""));
  }
  return out;
}

function plainCell(kind: "same" | "added" | "removed", text: string): Cell {
  const segKind: Segment["kind"] =
    kind === "removed" ? "del" : kind === "added" ? "ins" : "same";
  return { kind, segments: [{ kind: segKind, text }] };
}

// ---------------------------------------------------------------------------
// Three-way: how one side moved away from the base
// ---------------------------------------------------------------------------

interface SideWalk {
  /** base index → the side's rewritten text for that line. */
  changed: Map<number, string>;
  /** base indices this side deleted outright. */
  removed: Set<number>;
  /** anchor base index (-1 = before the first base line) → lines inserted after it. */
  addedAfter: Map<number, string[]>;
}

/**
 * Walk `diffComm(baseLines, sideLines)` into per-base-line facts.
 *
 * Within a differing hunk the removed base lines and the inserted side lines
 * are paired index-wise (removed[i] ↔ inserted[i]) — git's `--word-diff`
 * pairing, good enough for prose, where a hunk is a paragraph or two. The
 * unpaired remainder is a plain deletion or a plain insertion.
 */
function walkSide(baseLines: readonly string[], sideLines: readonly string[]): SideWalk {
  const walk: SideWalk = { changed: new Map(), removed: new Set(), addedAfter: new Map() };
  let baseCursor = 0;

  for (const chunk of comm(baseLines, sideLines)) {
    if (chunk.common !== undefined) {
      baseCursor += chunk.common.length;
      continue;
    }
    const removed = chunk.buffer1;
    const inserted = chunk.buffer2;
    const paired = Math.min(removed.length, inserted.length);

    for (let i = 0; i < paired; i += 1) {
      walk.changed.set(baseCursor + i, inserted[i] ?? "");
    }
    for (let i = paired; i < removed.length; i += 1) {
      walk.removed.add(baseCursor + i);
    }
    if (inserted.length > paired) {
      // Anchor on the LAST base line this hunk consumed, so the inserted lines
      // land after the base line they follow (-1 = before the first line).
      const anchor = baseCursor + removed.length - 1;
      const existing = walk.addedAfter.get(anchor) ?? [];
      for (let i = paired; i < inserted.length; i += 1) {
        existing.push(inserted[i] ?? "");
      }
      walk.addedAfter.set(anchor, existing);
    }
    baseCursor += removed.length;
  }

  return walk;
}

function threeWayCell(
  walk: SideWalk,
  baseIndex: number,
  baseLine: string,
  sideEmpty: boolean,
  budget: WorkBudget
): Cell {
  if (sideEmpty) return null;
  if (walk.removed.has(baseIndex)) return plainCell("removed", baseLine);
  const rewritten = walk.changed.get(baseIndex);
  if (rewritten !== undefined) {
    return { kind: "changed", segments: mergedWordSegments(baseLine, rewritten, budget) };
  }
  return plainCell("same", baseLine);
}

/**
 * Both sides' insertions after the SAME base anchor are laid out beside each
 * other (ours row i beside theirs row i), padded with null. Anything else puts
 * "you added three paragraphs" and "they added three paragraphs" six rows apart
 * and destroys the comparison the panel exists for.
 *
 * This is a deliberate divergence from the #233 spec's literal §3 wording ("an
 * empty cell opposite" per inserted line); a spec amendment describing the zip
 * is filed against specs/conflict-diff-view-design.md.
 */
function pairAddedRows(oursAdded: readonly string[], theirsAdded: readonly string[]): DiffRow[] {
  const rows: DiffRow[] = [];
  const n = Math.max(oursAdded.length, theirsAdded.length);
  for (let i = 0; i < n; i += 1) {
    const left = oursAdded[i];
    const right = theirsAdded[i];
    rows.push({
      left: left === undefined ? null : plainCell("added", left),
      right: right === undefined ? null : plainCell("added", right),
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// buildSideBySide
// ---------------------------------------------------------------------------

/** Zip two side line arrays as unmarked "same" cells — the too-large fallback. */
function zipPlain(oursLines: readonly string[], theirsLines: readonly string[]): DiffRow[] {
  const rows: DiffRow[] = [];
  const n = Math.max(oursLines.length, theirsLines.length);
  for (let i = 0; i < n; i += 1) {
    const left = oursLines[i];
    const right = theirsLines[i];
    rows.push({
      left: left === undefined ? null : plainCell("same", left),
      right: right === undefined ? null : plainCell("same", right),
    });
  }
  return rows;
}

/**
 * Display-only, so it must never throw into a render: the resolution POSTs
 * verbs, never text built here, and a region the panel cannot diff is still a
 * region the user must be able to resolve. Anything the diff cannot handle
 * degrades to the same raw two-column zip the size guards use.
 */
export function buildSideBySide(base: string, ours: string, theirs: string): SideBySide {
  try {
    return buildSideBySideUnguarded(base, ours, theirs);
  } catch {
    return { mode: "too-large", rows: zipPlain(splitLines(ours), splitLines(theirs)) };
  }
}

function buildSideBySideUnguarded(base: string, ours: string, theirs: string): SideBySide {
  const budget = newBudget();
  const baseLines = splitLines(base);
  const oursLines = splitLines(ours);
  const theirsLines = splitLines(theirs);

  // The guard covers the BASE too: three-way alignment is O(base × side), so a
  // huge common ancestor is exactly the blow-up this exists to refuse.
  if (
    baseLines.length > LINE_DIFF_MAX_LINES ||
    oursLines.length > LINE_DIFF_MAX_LINES ||
    theirsLines.length > LINE_DIFF_MAX_LINES
  ) {
    return { mode: "too-large", rows: zipPlain(oursLines, theirsLines) };
  }

  const oursEmpty = oursLines.length === 0;
  const theirsEmpty = theirsLines.length === 0;

  // "Base non-empty" uses the same predicate as the panel's ancestor
  // disclosure, so a whitespace-only base never opens a block nobody can read.
  if (base.trim().length > 0) {
    // The work budget, per pair the walk will actually run — and the line
    // level draws from the same region pool the word diffs below will.
    if (
      !affordable(baseLines, oursLines, budget) ||
      !affordable(baseLines, theirsLines, budget)
    ) {
      return { mode: "too-large", rows: zipPlain(oursLines, theirsLines) };
    }
    const oursWalk = walkSide(baseLines, oursLines);
    const theirsWalk = walkSide(baseLines, theirsLines);

    const rows: DiffRow[] = [];
    const emitAdded = (anchor: number): void => {
      rows.push(
        ...pairAddedRows(
          oursEmpty ? [] : (oursWalk.addedAfter.get(anchor) ?? []),
          theirsEmpty ? [] : (theirsWalk.addedAfter.get(anchor) ?? [])
        )
      );
    };

    emitAdded(-1);
    for (let i = 0; i < baseLines.length; i += 1) {
      const baseLine = baseLines[i] ?? "";
      rows.push({
        left: threeWayCell(oursWalk, i, baseLine, oursEmpty, budget),
        right: threeWayCell(theirsWalk, i, baseLine, theirsEmpty, budget),
      });
      emitAdded(i);
    }
    return { mode: "three-way", rows };
  }

  // Direct: no anchor, so the two sides are compared with each other.
  if (!affordable(oursLines, theirsLines, budget)) {
    return { mode: "too-large", rows: zipPlain(oursLines, theirsLines) };
  }
  const rows: DiffRow[] = [];
  for (const chunk of comm(oursLines, theirsLines)) {
    if (chunk.common !== undefined) {
      for (const line of chunk.common) {
        rows.push({ left: plainCell("same", line), right: plainCell("same", line) });
      }
      continue;
    }
    const mine = chunk.buffer1;
    const other = chunk.buffer2;
    const paired = Math.min(mine.length, other.length);
    for (let i = 0; i < paired; i += 1) {
      const l = mine[i] ?? "";
      const r = other[i] ?? "";
      rows.push({
        left: { kind: "changed", segments: insOnlySegments(l, r, budget) },
        right: { kind: "changed", segments: insOnlySegments(r, l, budget) },
      });
    }
    for (let i = paired; i < mine.length; i += 1) {
      rows.push({ left: plainCell("added", mine[i] ?? ""), right: null });
    }
    for (let i = paired; i < other.length; i += 1) {
      rows.push({ left: null, right: plainCell("added", other[i] ?? "") });
    }
  }
  return { mode: "direct", rows };
}

/**
 * The row's kind for `data-dm-diff-row`: "same" only when neither side moved,
 * otherwise the kind of the side that did.
 */
export function rowKind(row: DiffRow): "same" | "changed" | "added" | "removed" {
  const kinds: Array<"same" | "changed" | "added" | "removed"> = [];
  if (row.left !== null) kinds.push(row.left.kind);
  if (row.right !== null) kinds.push(row.right.kind);
  return kinds.find((k) => k !== "same") ?? "same";
}
