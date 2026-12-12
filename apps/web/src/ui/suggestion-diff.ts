// Word-level diff projection for a SUGGESTION marker (epic #406, Phase 0+1).
//
// The chip used to print the whole original struck through followed by the
// whole replacement — two full paragraphs to read a six-word change. The board
// prints one line: grey context, the changed span, grey context. This module
// is the projection that makes that possible, and the pop-out's two-column
// "in full" view reuses the same diff so the chip and the modal can never
// disagree about what changed.
//
// It owns NO rendering. `conflict-diff.ts`'s `diffWords` does the actual LCS
// (a guarded, already-tested word diff); everything here is reshaping its two
// parallel halves into the forms the two surfaces want. It lives in its own
// module rather than in annotation-chip.tsx because BOTH the chip and the
// pop-out need it and the chip imports the pop-out — putting it in either
// would close an import cycle.

import { diffWords } from "./conflict-diff";
import type { Segment } from "./conflict-diff";

export type { Segment };

/** Unchanged context kept on each side of the changed span, in characters. */
export const DIFF_CONTEXT_CHARS = 20;

/**
 * The before/after pair a suggestion payload actually proposes.
 *
 * `delete` proposes an empty after; `insert` proposes an empty before. Every
 * other op (including an unrecognized one — payload parsing is deliberately
 * lenient) is a replace of the anchored passage. The anchor is advisory
 * display bytes, exactly as everywhere else on this card.
 */
export function suggestionBeforeAfter(marker: {
  anchor?: string;
  payload: unknown;
}): { before: string; after: string; op: string | undefined } {
  const payload = marker.payload as { op?: unknown; replacement?: unknown };
  const op = typeof payload.op === "string" ? payload.op : undefined;
  const anchor = marker.anchor ?? "";
  const replacement = typeof payload.replacement === "string" ? payload.replacement : "";
  if (op === "delete") return { before: anchor, after: "", op };
  if (op === "insert") return { before: "", after: replacement, op };
  return { before: anchor, after: replacement, op };
}

/**
 * ONE ordered segment list carrying both sides: `same` text once, then each
 * removed run (`del`) immediately followed by the run that replaced it
 * (`ins`).
 *
 * `diffWords` emits its two halves chunk-for-chunk — a common chunk pushes the
 * identical `same` text onto both, a differing chunk pushes `del` onto `a` and
 * `ins` onto `b` — so walking the two in step reconstructs the merged reading
 * without diffing anything a second time. Either half may be shorter than the
 * other (an empty side contributes no segment at all: `pushSegment` drops
 * empty text), which is why the walk advances each side independently rather
 * than by index.
 */
export function mergeWordDiff(before: string, after: string): Segment[] {
  const { a, b } = diffWords(before, after);
  const out: Segment[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const sa = a[i];
    const sb = b[j];
    if (sa !== undefined && sb !== undefined && sa.kind === "same" && sb.kind === "same") {
      out.push(sa);
      i += 1;
      j += 1;
      continue;
    }
    if (sa !== undefined && sa.kind === "del") {
      out.push(sa);
      i += 1;
      continue;
    }
    if (sb !== undefined && sb.kind === "ins") {
      out.push(sb);
      j += 1;
      continue;
    }
    // One side has run out of changes while the other still holds `same`
    // text (degraded diff, or a one-sided op). Emit it and advance.
    if (sa !== undefined) {
      out.push(sa);
      i += 1;
      continue;
    }
    if (sb !== undefined) {
      out.push(sb);
      j += 1;
      continue;
    }
  }
  return out;
}

/**
 * The chip's line: only the changed span, plus ~`context` characters of
 * unchanged text on each side, elided with a horizontal ellipsis where more
 * was dropped.
 *
 * Interior `same` runs BETWEEN two changes are kept in full — cutting them
 * would let two edits read as one. When nothing changed at all (identical
 * before/after, or a diff that degraded past its guard) the result is the
 * single `same` segment, trimmed to the context window, which is the honest
 * "no marks rather than a wrong mark" fallback `diffWords` itself takes.
 */
export function suggestionDiffPreview(
  before: string,
  after: string,
  context: number = DIFF_CONTEXT_CHARS
): Segment[] {
  const merged = mergeWordDiff(before, after);
  const firstChanged = merged.findIndex((s) => s.kind !== "same");
  if (firstChanged === -1) {
    const whole = merged.map((s) => s.text).join("");
    if (whole === "") return [];
    return [{ kind: "same", text: whole.length > context ? `${whole.slice(0, context)}…` : whole }];
  }
  let lastChanged = firstChanged;
  for (let k = merged.length - 1; k >= 0; k -= 1) {
    if (merged[k]!.kind !== "same") {
      lastChanged = k;
      break;
    }
  }

  const out: Segment[] = [];
  const lead = merged
    .slice(0, firstChanged)
    .map((s) => s.text)
    .join("");
  if (lead !== "") {
    out.push({
      kind: "same",
      text: lead.length > context ? `…${lead.slice(-context)}` : lead,
    });
  }
  for (const seg of merged.slice(firstChanged, lastChanged + 1)) out.push(seg);
  const trail = merged
    .slice(lastChanged + 1)
    .map((s) => s.text)
    .join("");
  if (trail !== "") {
    out.push({
      kind: "same",
      text: trail.length > context ? `${trail.slice(0, context)}…` : trail,
    });
  }
  return out;
}

/**
 * The pop-out's two columns: the WHOLE before text with its removed words
 * marked, and the WHOLE after text with its added words marked. No context
 * window — "in full" means in full.
 */
export function suggestionFullColumns(
  before: string,
  after: string
): { before: Segment[]; after: Segment[] } {
  const { a, b } = diffWords(before, after);
  return { before: a, after: b };
}

// ---------------------------------------------------------------------------
// Issue #762: the shared card lane model.
//
// `suggestionLanes` is the phone's #758 op-aware model (formerly `suggestionDiff` in
// mobile/sheets/open-threads-sheet.tsx) generalised to return UNCLAMPED, RAW
// text, so one `SuggestionChange` component can render the desktop card, the
// desktop full change, the phone card and the phone review screen.
//
// The lane strings are the exact bytes `computeDecideSuggestion` applies
// (packages/engine/src/docs/marker-ops.ts): the raw `marker.anchor` and the
// raw `replacement`. `anchorDisplayText` is NEVER applied here — its own
// contract forbids it on a suggestion's deleted/replacement text, and it would
// break "Source equals the bytes". Clamping is the renderer's job
// (`lanePreview`), never the model's.
// ---------------------------------------------------------------------------

export type SuggestionLaneOp = "insert" | "delete" | "replace";

export interface SuggestionLanes {
  op: SuggestionLaneOp;
  /** insert only: the raw anchor the replacement is glued after. */
  context: string | null;
  /** delete / replace: the raw anchor. */
  removed: string | null;
  /** insert / replace: the raw replacement (a replace's may be ""). */
  added: string | null;
}

/**
 * The op-aware lanes, or null for a payload #758 would not draw (wrong marker
 * type, non-object payload, unknown op, a replace with no string replacement,
 * an insert with a missing or empty replacement). Payloads arrive through
 * parseAnnotation's blind cast, so every field is narrowed here.
 */
export function suggestionLanes(marker: {
  type?: string;
  anchor?: string;
  payload: unknown;
}): SuggestionLanes | null {
  if (marker.type !== undefined && marker.type !== "suggestion") return null;
  const payload = marker.payload;
  if (payload === null || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const op = record["op"];
  if (op !== "replace" && op !== "insert" && op !== "delete") return null;
  const rawReplacement = record["replacement"];
  const replacement = typeof rawReplacement === "string" ? rawReplacement : null;
  if (op === "replace" && replacement === null) return null;
  if (op === "insert" && (replacement === null || replacement === "")) return null;
  const anchor = typeof marker.anchor === "string" ? marker.anchor : "";
  if (op === "insert") return { op, context: anchor, removed: null, added: replacement };
  if (op === "delete") return { op, context: null, removed: anchor, added: null };
  return { op, context: null, removed: anchor, added: replacement };
}

/** The card's diff budget, in visible lines (insert/delete; replace is 3+3). */
export const CARD_DIFF_LINES = 6;
/** The character cap per budgeted line. */
export const LANE_LINE_CHARS = 80;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

/** The fence still open at the end of `text`, or null. */
function openFence(text: string): string | null {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const m = FENCE_OPEN_RE.exec(line);
    if (m === null) continue;
    const run = m[1]!;
    if (open === null) {
      // A backtick fence's info string may not contain a backtick.
      if (run[0] === "`" && line.slice(m[0].length).includes("`")) continue;
      open = run;
      continue;
    }
    if (
      run[0] === open[0] &&
      run.length >= open.length &&
      line.slice(m[0].length).trim() === ""
    ) {
      open = null;
    }
  }
  return open;
}

/**
 * The card preview of one lane: the first `maxLines` non-blank source lines,
 * at most `maxLines × LANE_LINE_CHARS` characters, cut on a word boundary
 * (hard-cut only when the run has no whitespace, and never between the two
 * halves of a surrogate pair). An unterminated ``` / ~~~ fence is closed so
 * the rest of the card never renders as code. `clipped` is true exactly when
 * non-blank content was dropped.
 */
export function lanePreview(text: string, maxLines: number): { preview: string; clipped: boolean } {
  const lines = text.split("\n");
  const kept: string[] = [];
  let nonBlank = 0;
  for (const line of lines) {
    if (nonBlank >= maxLines) break;
    kept.push(line);
    if (line.trim() !== "") nonBlank += 1;
  }
  let cut = kept.join("\n");
  const cap = Math.max(0, maxLines) * LANE_LINE_CHARS;
  if (cut.length > cap) {
    let end = -1;
    for (let i = cap; i > 0; i -= 1) {
      if (/\s/.test(cut[i]!)) {
        end = i;
        break;
      }
    }
    if (end <= 0) {
      end = cap;
      if (end > 0 && isHighSurrogate(cut.charCodeAt(end - 1))) end -= 1;
    }
    cut = cut.slice(0, end);
  }
  const clipped = text.slice(cut.length).trim() !== "";
  let preview = cut.replace(/\s+$/, "");
  const fence = openFence(preview);
  if (fence !== null) preview = `${preview}\n${fence}`;
  return { preview, clipped };
}

/** The suggester's reason (`payload.text`) when it says something, else null. */
export function reasonText(marker: { payload: unknown }): string | null {
  const payload = marker.payload;
  if (payload === null || typeof payload !== "object") return null;
  const text = (payload as Record<string, unknown>)["text"];
  if (typeof text !== "string" || text.trim() === "") return null;
  return text;
}

/** Above 180 characters or 3 source lines, the card collapses the reason. */
export function reasonNeedsClamp(reason: string): boolean {
  return reason.length > 180 || reason.trim().split(/\r?\n/).length > 3;
}

// ---------------------------------------------------------------------------
// Issue #1532 (item 1): the changed core of a replace.
//
// A replace's quote can hold bytes the edit never touched: #1511 widens a
// fine quote a word at a time until no later occurrence can win the accept,
// and carries the grown bytes into the replacement verbatim. Striking the
// whole quote then shows unchanged words as removed and re-added. The core is
// what the decoration strikes and inserts instead; the payload, the anchor
// and what Accept splices are untouched.
// ---------------------------------------------------------------------------

/** A letter, digit, combining mark or connector: one that continues a word. */
const WORD_CHAR = /^[\p{L}\p{N}\p{M}\p{Pc}]$/u;

/** The code point that ends just before JS-string index `i`, or "" at 0. */
function codePointBefore(text: string, i: number): string {
  if (i <= 0) return "";
  const low = text.charCodeAt(i - 1);
  if (i >= 2 && low >= 0xdc00 && low <= 0xdfff) {
    const high = text.charCodeAt(i - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(i - 2, i);
  }
  return text.slice(i - 1, i);
}

/** The code point that starts at JS-string index `i`, or "" at the end. */
function codePointAt(text: string, i: number): string {
  const cp = text.codePointAt(i);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

function isWordChar(ch: string): boolean {
  return ch !== "" && WORD_CHAR.test(ch);
}

/** True when index `i` of `text` falls between the two halves of a surrogate pair, or of a CRLF. */
function splitsPair(text: string, i: number): boolean {
  if (i <= 0 || i >= text.length) return false;
  const before = text.charCodeAt(i - 1);
  const at = text.charCodeAt(i);
  if (before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff) return true;
  return before === 0x0d && at === 0x0a;
}

/** One grapheme segmenter for the module, or null where `Intl.Segmenter` is missing. */
let graphemeSegmenter: Intl.Segmenter | null | undefined;

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (graphemeSegmenter === undefined) {
    graphemeSegmenter =
      typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter("und", { granularity: "grapheme" })
        : null;
  }
  return graphemeSegmenter;
}

/**
 * The grapheme cluster of `text` that index `i` falls strictly inside, as
 * `[start, end)`, or null when `i` is a cluster boundary (or no segmenter
 * exists, where the code-point and CRLF checks of {@link splitsPair} stand).
 * A skin-tone modifier, a regional-indicator pair, a ZWJ sequence or a VS16
 * belongs to the cluster it follows, so cutting there would strike half an
 * emoji (#1532).
 */
function graphemeAround(text: string, i: number): [number, number] | null {
  if (i <= 0 || i >= text.length) return null;
  const segmenter = getGraphemeSegmenter();
  if (segmenter === null) return null;
  const seg = segmenter.segment(text).containing(i);
  if (seg === undefined || seg.index === i) return null;
  return [seg.index, seg.index + seg.segment.length];
}

/** True when index `i` of `text` falls inside a word (a word character on both sides). */
function splitsWord(text: string, i: number): boolean {
  return isWordChar(codePointBefore(text, i)) && isWordChar(codePointAt(text, i));
}

/**
 * The lengths of the prefix and suffix a replace's `before` (its quote) and
 * `after` (its replacement) share, trimmed so that what is left between them
 * is the changed core. Both sides keep the same `prefix` and `suffix`, so
 * `before.slice(prefix, before.length - suffix)` is struck and
 * `after.slice(prefix, after.length - suffix)` is inserted at the same point.
 *
 * Character-level, the way a fine quote is cut (pm-suggest-min-span.ts), with
 * three snaps outward that only ever move shared bytes into the core:
 *  - the suffix never overlaps the prefix (`"aa"` → `"aaa"` keeps 2 + 0);
 *  - no cut falls inside a grapheme cluster, a surrogate pair or a CRLF, on
 *    either side (`👍🏻` → `👍🏽` strikes the whole `👍🏻`);
 *  - no cut falls inside a word of either side, so a word is struck or
 *    inserted whole (`Q3` → `Q4`, not `3` → `4`). A cut between a word and
 *    a space is a word boundary even when the space is what changed, so a
 *    deleted space shows as that space alone.
 *
 * `{0, 0}` when nothing is shared or both sides are equal.
 */
export function replaceChangedCore(before: string, after: string): { prefix: number; suffix: number } {
  if (before === after) return { prefix: 0, suffix: 0 };
  const max = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < max && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < max - prefix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix++;
  }
  // Move each cut outward until neither splits a pair or a word. Moving one
  // cut can give the other side a core it lacked (`abcd` → `ab Xcd`), which
  // makes a cut that was allowed a split, so repeat until neither moves.
  for (;;) {
    const prefix0 = prefix;
    const suffix0 = suffix;
    prefix = snapPrefix(before, after, prefix, suffix);
    suffix = snapSuffix(before, after, prefix, suffix);
    if (prefix === prefix0 && suffix === suffix0) break;
  }
  return { prefix, suffix };
}

/** The prefix cut moved left until it splits no pair, and no word on a side whose core is not empty. */
function snapPrefix(before: string, after: string, prefix: number, suffix: number): number {
  for (;;) {
    if (prefix > 0 && (splitsPair(before, prefix) || splitsPair(after, prefix))) {
      prefix--;
      continue;
    }
    const gb = graphemeAround(before, prefix);
    const ga = graphemeAround(after, prefix);
    if (gb !== null || ga !== null) {
      prefix = Math.min(gb?.[0] ?? prefix, ga?.[0] ?? prefix);
      continue;
    }
    // A word split on the side whose core is empty is no split: nothing is
    // drawn there (a deleted space leaves `onemore` in the replacement).
    const beforeCore = before.length - suffix > prefix;
    const afterCore = after.length - suffix > prefix;
    if (prefix > 0 && ((beforeCore && splitsWord(before, prefix)) || (afterCore && splitsWord(after, prefix)))) {
      prefix -= codePointBefore(before, prefix).length;
      continue;
    }
    return prefix;
  }
}

/** The suffix cut moved right (the suffix shortened) under the same rules as {@link snapPrefix}. */
function snapSuffix(before: string, after: string, prefix: number, suffix: number): number {
  for (;;) {
    const b = before.length - suffix;
    const a = after.length - suffix;
    if (suffix > 0 && (splitsPair(before, b) || splitsPair(after, a))) {
      suffix--;
      continue;
    }
    const gb = graphemeAround(before, b);
    const ga = graphemeAround(after, a);
    if (gb !== null || ga !== null) {
      suffix = Math.min(
        gb !== null ? before.length - gb[1] : suffix,
        ga !== null ? after.length - ga[1] : suffix
      );
      continue;
    }
    const beforeCore = b > prefix;
    const afterCore = a > prefix;
    if (suffix > 0 && ((beforeCore && splitsWord(before, b)) || (afterCore && splitsWord(after, a)))) {
      suffix -= codePointAt(before, b).length;
      continue;
    }
    return suffix;
  }
}
