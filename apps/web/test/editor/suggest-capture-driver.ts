// Shared randomized suggest-capture edit driver: seeded PRNG, doc position
// helpers, and a single-op applicator used by BOTH pm-suggest-strip.test.ts
// (a hand-authored fixture) and golden-suggest-capture.test.ts (the golden
// corpus, at scale). Extracted here rather than duplicated because the two
// suites need the exact same "pick a valid position, drive it through the
// REAL capture builders" logic — only the fixture and the exact op mix
// differ per caller.
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import { undo } from "@tiptap/pm/history";

import { buildDeleteCaptureTr, buildTypeOverTr } from "../../src/editor/pm/pm-suggest-capture";

// --- Seeded PRNG (mulberry32) --------------------------------------------

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randInt(rng: () => number, maxExclusive: number): number {
  return Math.floor(rng() * maxExclusive);
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz";

export function randChar(rng: () => number): string {
  return ALPHABET[randInt(rng, ALPHABET.length)]!;
}

export function randWord(rng: () => number, maxLen = 4): string {
  const len = 1 + randInt(rng, maxLen);
  let out = "";
  for (let i = 0; i < len; i++) out += randChar(rng);
  return out;
}

// --- Position-mapping helpers -----------------------------------------
//
// These map a plain-text offset within some [from,to) doc range to an
// absolute PM position, by concatenating text runs in document order and
// ignoring atoms (markerChip, opaqueBlock) entirely — an atom simply
// contributes zero length (it has no text descendants), so a chip/island
// never becomes a selectable offset and the text immediately before/after it
// stays contiguous in offset space. Passing [0, doc.content.size) as the
// range therefore walks the WHOLE document and naturally skips opaqueBlock
// islands without any name-based special-casing.

export interface TextRun {
  pos: number;
  text: string;
}

export function collectTextRunsInRange(doc: PMNode, from: number, to: number): TextRun[] {
  const runs: TextRun[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isText) {
      runs.push({ pos, text: node.text ?? "" });
      return false;
    }
    return true;
  });
  return runs;
}

export function textLengthInRange(doc: PMNode, from: number, to: number): number {
  return collectTextRunsInRange(doc, from, to).reduce((sum, run) => sum + run.text.length, 0);
}

export function concatTextInRange(doc: PMNode, from: number, to: number): string {
  return collectTextRunsInRange(doc, from, to)
    .map((run) => run.text)
    .join("");
}

export function textOffsetOf(doc: PMNode, from: number, to: number, needle: string): number {
  const idx = concatTextInRange(doc, from, to).indexOf(needle);
  if (idx === -1) throw new Error(`textOffsetOf: "${needle}" not found in range [${from},${to})`);
  return idx;
}

/** Absolute PM position of plain-text offset `target` (0 = right before the range's first character) within [from,to). */
export function posAtOffset(doc: PMNode, from: number, to: number, target: number): number {
  const runs = collectTextRunsInRange(doc, from, to);
  if (runs.length === 0) {
    if (target === 0) return from;
    throw new Error(`posAtOffset: offset ${target} out of range for an empty [${from},${to})`);
  }
  let consumed = 0;
  for (const run of runs) {
    if (target <= consumed + run.text.length) {
      return run.pos + (target - consumed);
    }
    consumed += run.text.length;
  }
  throw new Error(`posAtOffset: offset ${target} out of range (text length ${consumed})`);
}

/** The content range (inside a top-level child's own open/close tokens) of `doc.child(index)`. */
export function blockContentRange(doc: PMNode, index: number): { from: number; to: number } {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return { from: pos + 1, to: pos + doc.child(index).nodeSize - 1 };
}

/** Every non-island textblock's own content range (paragraph, heading, a listItem's paragraph, ...), doc order. Islands (opaqueBlock) are skipped entirely — never a valid edit target. */
export function collectTextblocks(doc: PMNode): { from: number; to: number }[] {
  const blocks: { from: number; to: number }[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "opaqueBlock") return false;
    if (node.isTextblock) {
      blocks.push({ from: pos + 1, to: pos + node.nodeSize - 1 });
      return false;
    }
    return true;
  });
  return blocks;
}

export function firstChipPos(doc: PMNode, from: number, to: number): number {
  let found: number | null = null;
  doc.nodesBetween(from, to, (node, pos) => {
    if (found !== null) return false;
    if (node.type.name === "markerChip") {
      found = pos;
      return false;
    }
    return true;
  });
  if (found === null) throw new Error(`firstChipPos: no markerChip found in range [${from},${to})`);
  return found;
}

/** Every contiguous suggestIns-marked text span currently in `doc`, doc order — used to target "retraction" ops (backspacing inside a pending insertion) rather than leaving that case to chance. */
export function collectInsSpans(doc: PMNode): { from: number; to: number }[] {
  const suggestIns = doc.type.schema.marks["suggestIns"];
  const spans: { from: number; to: number }[] = [];
  if (suggestIns === undefined) return spans;

  let current: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (!node.isText) {
      current = null;
      return true;
    }
    if (!suggestIns.isInSet(node.marks)) {
      current = null;
      return false;
    }
    const from = pos;
    const to = pos + node.nodeSize;
    if (current !== null && current.to === from) {
      current.to = to;
    } else {
      current = { from, to };
      spans.push(current);
    }
    return false;
  });
  return spans;
}

// --- Randomized op driver -------------------------------------------------

/** Base op mix: a plain insert, a capture-backspace, a capture-forward-delete, or a capture type-over — all scoped to ONE randomly chosen textblock. */
export const OP_KINDS = ["insert", "backspace", "forward-delete", "type-over"] as const;
export type BaseOpKind = (typeof OP_KINDS)[number];

/** Extra op kinds available to callers that want broader coverage: "sweep" is a type-over whose span is chosen over the WHOLE document (so it may legally cross a block boundary — D-3), "undo" pops one entry off `@tiptap/pm/history`, and "retract" targets an existing suggestIns span specifically (rather than leaving that case to chance). */
export type OpKind = BaseOpKind | "sweep" | "undo" | "retract";

export interface AppliedOp {
  state: EditorState;
  /** Human-readable description of what was attempted (and whether it was a no-op), for failure-message op logs. */
  description: string;
}

/**
 * One random edit against a randomly chosen textblock/offset (or, for
 * "sweep"/"undo"/"retract", against the doc/history as a whole). Invalid or
 * blocked choices are silently treated as no-ops — the property under test
 * only needs the doc to end up in SOME reachable capture state after the
 * full sequence, not every individual op to succeed.
 */
export function applyRandomOpLogged(
  state: EditorState,
  rng: () => number,
  opKinds: readonly OpKind[] = OP_KINDS
): AppliedOp {
  const kind = opKinds[randInt(rng, opKinds.length)]!;

  if (kind === "undo") {
    let next: EditorState = state;
    const didUndo = undo(state, (tr) => {
      next = state.apply(tr);
    });
    return { state: next, description: didUndo ? "undo" : "undo (no-op: empty history)" };
  }

  if (kind === "retract") {
    const spans = collectInsSpans(state.doc);
    if (spans.length === 0) return { state, description: "retract (no-op: no pending insertions)" };
    const span = spans[randInt(rng, spans.length)]!;
    const pos = span.from + 1 + randInt(rng, span.to - span.from);
    const tr = buildDeleteCaptureTr(state, pos - 1, pos, -1);
    return {
      state: tr ? state.apply(tr) : state,
      description: `retract backspace@${pos} in ins-span[${span.from},${span.to}) ${tr ? "" : "(builder returned null)"}`,
    };
  }

  if (kind === "sweep") {
    const docSize = state.doc.content.size;
    const length = textLengthInRange(state.doc, 0, docSize);
    if (length === 0) return { state, description: "sweep (no-op: no text in doc)" };
    const offset = randInt(rng, length);
    const remaining = length - offset;
    const spanLen = Math.min(1 + randInt(rng, 5), remaining);
    if (spanLen <= 0) return { state, description: "sweep (no-op: zero-length span)" };
    const fromPos = posAtOffset(state.doc, 0, docSize, offset);
    const toPos = posAtOffset(state.doc, 0, docSize, offset + spanLen);
    if (toPos <= fromPos) return { state, description: `sweep (no-op: [${fromPos},${toPos}) collapsed)` };
    const word = randWord(rng);
    const tr = buildTypeOverTr(state, fromPos, toPos, word);
    return {
      state: tr ? state.apply(tr) : state,
      description: `sweep type-over [${fromPos},${toPos}) -> "${word}" ${tr ? "" : "(builder returned null)"}`,
    };
  }

  const blocks = collectTextblocks(state.doc);
  if (blocks.length === 0) return { state, description: `${kind} (no-op: no textblocks)` };
  const block = blocks[randInt(rng, blocks.length)]!;
  const length = textLengthInRange(state.doc, block.from, block.to);
  const offset = randInt(rng, length + 1);

  let pos: number;
  try {
    pos = posAtOffset(state.doc, block.from, block.to, offset);
  } catch {
    return { state, description: `${kind} (no-op: offset ${offset} unresolvable in [${block.from},${block.to}))` };
  }

  switch (kind) {
    case "insert": {
      const ch = randChar(rng);
      // insertText (not tr.insert(pos, schema.text(...))) so the inserted
      // text resolves marks AT `pos` the way real typing does — including
      // inheriting an enclosing suggestDel span, which is exactly the case
      // suggestInsStampPlugin's mark-correction branch exists to fix up
      // (see pm-suggest-capture.ts's suggestInsStampPlugin doc comment).
      return {
        state: state.apply(state.tr.insertText(ch, pos)),
        description: `insert "${ch}"@${pos}`,
      };
    }
    case "backspace": {
      const tr = buildDeleteCaptureTr(state, pos - 1, pos, -1);
      return {
        state: tr ? state.apply(tr) : state,
        description: `backspace@${pos} ${tr ? "" : "(builder returned null)"}`,
      };
    }
    case "forward-delete": {
      const tr = buildDeleteCaptureTr(state, pos, pos + 1, 1);
      return {
        state: tr ? state.apply(tr) : state,
        description: `forward-delete@${pos} ${tr ? "" : "(builder returned null)"}`,
      };
    }
    case "type-over": {
      const remaining = length - offset;
      if (remaining <= 0) return { state, description: `type-over (no-op: at end of block, offset ${offset})` };
      const spanLen = Math.min(1 + randInt(rng, 3), remaining);
      const toPos = posAtOffset(state.doc, block.from, block.to, offset + spanLen);
      if (toPos <= pos) return { state, description: `type-over (no-op: [${pos},${toPos}) collapsed)` };
      const word = randWord(rng);
      const tr = buildTypeOverTr(state, pos, toPos, word);
      return {
        state: tr ? state.apply(tr) : state,
        description: `type-over [${pos},${toPos}) -> "${word}" ${tr ? "" : "(builder returned null)"}`,
      };
    }
  }
}

/** Convenience wrapper for callers that don't need the op log (e.g. a scripted deterministic sequence that already describes itself). */
export function applyRandomOp(
  state: EditorState,
  rng: () => number,
  opKinds: readonly OpKind[] = OP_KINDS
): EditorState {
  return applyRandomOpLogged(state, rng, opKinds).state;
}
