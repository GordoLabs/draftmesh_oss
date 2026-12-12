// Parent-side selection mapping for the sandboxed HTML doc-frame.
//
// The frame runs in an opaque origin (`sandbox="allow-scripts"`, no
// `allow-same-origin`), so the host page can never reach into its
// `contentDocument` to read a DOM Range. All it ever gets is the bridge's
// `DocFrameSelectionMessage`: the selected *rendered* text plus up to 64
// characters of rendered context on either side (see
// `@draftmesh/contracts`'s `doc-frame.ts`). This module turns that into the
// `AnchorHint` the daemon's marker routes accept — i.e. it re-finds the
// rendered text inside the *raw HTML source* the daemon holds.
//
// CRITICAL — indices, not bytes: `spliceByteOffset` is a JS UTF-16 code-unit
// index into the raw source string, exactly as documented in
// `selection-anchor.ts`. No TextEncoder — ever.
//
// Equally important: this module does NO html-safe offset adjustment. The
// engine owns relocating a marker out of a tag/script/comment span
// (`htmlSafeOffset`, packages/contracts/src/markers/html-offset.ts) server
// side; the client posts a plain `{quote, spliceByteOffset}` and lets it.
//
// Three passes, cheapest first:
//   1. Direct    — the selected text appears verbatim in the raw source, in a
//                  text-bearing region. Unique → done; repeated → scored by
//                  how much of `before`/`after` matches the raw neighbourhood.
//   2. Normalized — the selection crossed inline tags, entities, or line
//                  wraps, so it exists only in the *rendered* projection. Build
//                  a normalized shadow of the source (tags/comments/raw-text
//                  elements dropped, entities decoded, whitespace runs
//                  collapsed) alongside an index map back to raw offsets, and
//                  match there. TWO shadows are tried, because one projection
//                  cannot serve both markup shapes (see `buildShadow`):
//                  "tight" first (a tag contributes nothing, so `a<b>b</b>c`
//                  renders "abc"), then "spaced" (a run of markup+whitespace
//                  contributes exactly one space, so `…</p><p>…` renders the
//                  `\n` the browser's `Range.toString()` actually emits at a
//                  block boundary).
//   3. Fallback  — no match at all (JS-generated or DOM-mutated text that was
//                  never in the source). Return the selected text as the quote
//                  at end-of-document; the daemon writes an orphaned marker
//                  whose quote is preserved and which the existing orphan UI
//                  already renders. Losing the comment entirely would be worse.

import type { DocFrameSelectionMessage } from "@draftmesh/contracts";
import type { AnchorHint } from "./selection-anchor";

/**
 * The outcome of mapping a frame selection onto the raw source.
 *
 * `fallback: true` means the quote could not be located — the anchor points at
 * end-of-document and the resulting marker WILL be orphaned. Callers must
 * still let the submit proceed (see the module doc); they may skip the
 * `anchorStillValid` re-check, which such an anchor can never pass.
 */
export type HtmlSelectionMapping = {
  anchor: AnchorHint;
  fallback: boolean;
  /** Which pass produced the anchor — surfaced for tests/telemetry only. */
  strategy: "direct" | "normalized" | "fallback";
};

/** How far either side of a candidate to look when scoring `before`/`after`. */
const CONTEXT_WINDOW = 64;

// ---------------------------------------------------------------------------
// Source scanning
// ---------------------------------------------------------------------------

/**
 * Elements whose text content never reaches the rendered projection a user can
 * select. `pre` is deliberately ABSENT (unlike `htmlSafeOffset`'s raw-text
 * list): preformatted text is visible and selectable — it just must not be
 * whitespace-collapsed the way ordinary prose is, which is a nicety this
 * scanner does not attempt. Matching a `pre` selection therefore degrades to
 * the direct pass, which handles it exactly.
 */
const SKIPPED_TEXT_TAGS = ["script", "style", "title", "textarea"];

/** True when `ch` may begin a tag name (or the `/`, `!`, `?` that precede one). */
function startsTag(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return ch === "/" || ch === "!" || ch === "?" || /[A-Za-z]/.test(ch);
}

/** True when the opening tag for `tag` starts at `i` (with a name boundary, so
 *  `<pre` never matches `<preview>`). Mirrors html-offset.ts's own check. */
function opensTag(lower: string, i: number, tag: string): boolean {
  if (!lower.startsWith(`<${tag}`, i)) return false;
  const after = lower[i + tag.length + 1];
  return after === undefined || after === ">" || after === "/" || /\s/.test(after);
}

/**
 * End offset (exclusive) of an ordinary tag span starting at the `<` at `i`:
 * the first `>` outside a quoted attribute value, or end-of-source when the
 * tag is never closed. Quoted-attribute awareness is what keeps
 * `<a title="a > b">` from ending early.
 */
function endOfTagSpan(source: string, i: number): number {
  let quote: string | null = null;
  for (let j = i + 1; j < source.length; j++) {
    const ch = source[j];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return j + 1;
  }
  return source.length;
}

/** A half-open `[start, end)` span of the source that bears no rendered text. */
interface SkippedSpan {
  start: number;
  end: number;
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * Decode the HTML entity starting at the `&` at `i`.
 *
 * Returns the decoded text and the source index just past the terminating `;`,
 * or null when this `&` does not begin a recognized entity (a bare `&` in
 * prose is common and must stay a literal `&`). Deliberately a short list plus
 * numeric forms — the frame's own selection carries decoded text, and an
 * unrecognized entity simply keeps the direct pass in play.
 */
function decodeEntityAt(source: string, i: number): { text: string; next: number } | null {
  const semi = source.indexOf(";", i + 1);
  // An entity reference is short; a `;` far away belongs to something else.
  if (semi === -1 || semi - i > 10) return null;
  const body = source.slice(i + 1, semi);
  if (body.length === 0) return null;
  if (body[0] === "#") {
    const isHex = body[1] === "x" || body[1] === "X";
    const digits = isHex ? body.slice(2) : body.slice(1);
    if (digits.length === 0) return null;
    if (!(isHex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) return null;
    const code = parseInt(digits, isHex ? 16 : 10);
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return null;
    try {
      return { text: String.fromCodePoint(code), next: semi + 1 };
    } catch {
      // Lone surrogate / out-of-range — treat as literal text.
      return null;
    }
  }
  const named = NAMED_ENTITIES[body.toLowerCase()];
  if (named === undefined) return null;
  return { text: named, next: semi + 1 };
}

// ---------------------------------------------------------------------------
// Normalized shadow
// ---------------------------------------------------------------------------

/**
 * A whitespace-collapsed, entity-decoded, markup-free projection of the raw
 * source, plus the index maps that carry a shadow match back to raw offsets.
 *
 * `rawStart[j]` / `rawEnd[j]` are the half-open raw span that produced shadow
 * character `j` — one character for ordinary text, the whole `&amp;` run for a
 * decoded entity, the whole whitespace run for a collapsed space. A shadow
 * match `[a, b)` therefore maps to the raw span `[rawStart[a], rawEnd[b - 1])`.
 */
interface SourceShadow {
  shadow: string;
  rawStart: number[];
  rawEnd: number[];
  skipped: SkippedSpan[];
}

/**
 * End (exclusive) of the text-free span starting at `i` — a comment, a
 * raw-text element's whole `<script …>` … `</script>` run, or an ordinary tag
 * — or null when no such span starts there.
 */
function skippedSpanEnd(source: string, lower: string, i: number): number | null {
  // --- Comments: `<!--` … `-->` (this is also how markers are encoded). ---
  if (source.startsWith("<!--", i)) {
    const close = source.indexOf("-->", i + 4);
    return close === -1 ? source.length : close + 3;
  }
  if (source[i] !== "<" || !startsTag(source[i + 1])) return null;
  // --- Raw-text elements: the whole `<script …>` … `</script>` run. ---
  const rawTag = SKIPPED_TEXT_TAGS.find((tag) => opensTag(lower, i, tag));
  if (rawTag !== undefined) {
    const close = lower.indexOf(`</${rawTag}`, i);
    if (close === -1) return source.length;
    const gt = source.indexOf(">", close);
    return gt === -1 ? source.length : gt + 1;
  }
  // --- Any other tag span. ---
  return endOfTagSpan(source, i);
}

/**
 * Project the raw source into a matchable shadow of its *rendered* text.
 *
 * `mergeSkipped` picks which of two irreconcilable projections to build — no
 * single one can match both shapes, which is why the caller tries them in turn:
 *
 *   • false ("tight"): a skipped span contributes NO character, so
 *     `a<b>b</b>c` shadows as `abc` — exactly what `Range.toString()` reports
 *     for a selection across an inline tag.
 *   • true ("spaced"): a maximal run of [whitespace | skipped span] collapses
 *     to a SINGLE space, so `…world.</p><p>Second…` shadows as
 *     `world. Second` — matching the `\n` the browser emits at a block
 *     boundary, whether or not the source has any whitespace there. The space
 *     is suppressed while the shadow is still empty, so a leading `<html>\n…`
 *     preamble does not shift every match. This projection inserts a space
 *     mid-word for inline tags, which is precisely what the tight pass covers.
 *
 * In both modes whitespace runs collapse and entities decode; `skipped` holds
 * the same spans either way (the direct pass uses it to reject matches that
 * live inside markup).
 */
function buildShadow(source: string, mergeSkipped: boolean): SourceShadow {
  const lower = source.toLowerCase();
  const skipped: SkippedSpan[] = [];
  let shadow = "";
  const rawStart: number[] = [];
  const rawEnd: number[] = [];

  let i = 0;
  while (i < source.length) {
    const spanEnd = skippedSpanEnd(source, lower, i);
    const isWhitespace = spanEnd === null && /\s/.test(source[i]!);

    if (spanEnd !== null || isWhitespace) {
      if (mergeSkipped) {
        // Consume the whole [whitespace | skipped span] run as one space,
        // mapped to the entire run so the raw quote spans the markup between
        // the two text runs it joins.
        let j = i;
        while (j < source.length) {
          const end = skippedSpanEnd(source, lower, j);
          if (end !== null) {
            skipped.push({ start: j, end });
            j = end;
            continue;
          }
          if (/\s/.test(source[j]!)) {
            j++;
            continue;
          }
          break;
        }
        if (shadow.length > 0) {
          shadow += " ";
          rawStart.push(i);
          rawEnd.push(j);
        }
        i = j;
        continue;
      }

      if (spanEnd !== null) {
        skipped.push({ start: i, end: spanEnd });
        i = spanEnd;
        continue;
      }

      // --- Whitespace runs collapse to a single space mapped to the run. ---
      let j = i;
      while (j < source.length && /\s/.test(source[j]!)) j++;
      shadow += " ";
      rawStart.push(i);
      rawEnd.push(j);
      i = j;
      continue;
    }

    // --- Entities decode to their rendered characters. ---
    if (source[i] === "&") {
      const decoded = decodeEntityAt(source, i);
      if (decoded !== null) {
        for (const ch of decoded.text) {
          shadow += ch;
          rawStart.push(i);
          rawEnd.push(decoded.next);
        }
        i = decoded.next;
        continue;
      }
    }

    shadow += source[i]!;
    rawStart.push(i);
    rawEnd.push(i + 1);
    i++;
  }

  return { shadow, rawStart, rawEnd, skipped };
}

/** Collapse whitespace runs and trim — the same normalization `buildShadow`
 *  applies to the source, so both sides of a comparison agree. */
function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Occurrence scoring
// ---------------------------------------------------------------------------

/** Every index at which `needle` occurs in `haystack`. */
function allOccurrences(haystack: string, needle: string): number[] {
  const out: number[] = [];
  if (needle.length === 0) return out;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    out.push(idx);
    idx = haystack.indexOf(needle, idx + 1);
  }
  return out;
}

/**
 * How well the neighbourhood of a candidate match agrees with the rendered
 * context the frame reported: the length of the longest suffix of `before`
 * that sits immediately left of `start`, plus the longest prefix of `after`
 * immediately right of `end`. Higher is better; 0 means no agreement at all.
 */
function contextScore(
  haystack: string,
  start: number,
  end: number,
  before: string,
  after: string
): number {
  let score = 0;
  const maxBefore = Math.min(before.length, CONTEXT_WINDOW, start);
  for (let k = maxBefore; k > 0; k--) {
    if (haystack.slice(start - k, start) === before.slice(before.length - k)) {
      score += k;
      break;
    }
  }
  const maxAfter = Math.min(after.length, CONTEXT_WINDOW, haystack.length - end);
  for (let k = maxAfter; k > 0; k--) {
    if (haystack.slice(end, end + k) === after.slice(0, k)) {
      score += k;
      break;
    }
  }
  return score;
}

/**
 * Pick the single best candidate by context score.
 *
 * Returns the winner, or null when the field is empty or the top score is tied
 * — an ambiguous winner is no winner, and the caller escalates to the next
 * pass rather than guessing.
 */
function bestCandidate(
  candidates: number[],
  scoreOf: (start: number) => number
): number | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  let best = -1;
  let bestScore = -1;
  let tied = false;
  for (const c of candidates) {
    const s = scoreOf(c);
    if (s > bestScore) {
      bestScore = s;
      best = c;
      tied = false;
    } else if (s === bestScore) {
      tied = true;
    }
  }
  if (tied || bestScore <= 0) return null;
  return best;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** The unlocatable outcome: preserve the quote, orphan the marker. */
function orphan(quote: string, source: string): HtmlSelectionMapping {
  return {
    anchor: { quote, spliceByteOffset: source.length },
    fallback: true,
    strategy: "fallback",
  };
}

/**
 * Turn a shadow match into a raw-source anchor — the ONLY place a normalized
 * quote is built, so the `-->` guard below can never be bypassed.
 *
 * Because `normalizeText` trims, a needle never starts or ends with a space,
 * so a match can never begin or end on a collapsed-whitespace shadow character
 * — every quote's boundaries land on real text bytes.
 *
 * The raw span may swallow markup between the two ends of the selection, and
 * that markup can include an author's own `<!-- … -->`. A quote containing
 * `-->` is rejected outright by `serializeMarker` (it would terminate the
 * marker comment early), which would surface as an opaque 400. Degrade to an
 * orphan instead: the comment still lands, unanchored, which beats losing it.
 */
function rawSliceAnchor(
  source: string,
  shadowed: SourceShadow,
  idx: number,
  needleLength: number,
  selected: string
): HtmlSelectionMapping {
  const rawStart = shadowed.rawStart[idx]!;
  const rawEnd = shadowed.rawEnd[idx + needleLength - 1]!;
  const quote = source.slice(rawStart, rawEnd);
  // Normalized here (unlike pass 3's verbatim `selected`) because this quote is
  // standing in for a *rendered* projection that never existed in the bytes.
  if (quote.includes("-->")) return orphan(normalizeText(selected), source);
  return {
    anchor: { quote, spliceByteOffset: rawStart },
    fallback: false,
    strategy: "normalized",
  };
}

/**
 * Map a frame selection onto an `AnchorHint` against the raw HTML `source`.
 *
 * Returns null only for an empty/whitespace-only selection (nothing to anchor).
 * Every other input yields an anchor — see {@link HtmlSelectionMapping} for the
 * `fallback` case, which is a deliberate orphaned-marker outcome, not an error.
 */
export function htmlSelectionToAnchor(
  source: string,
  msg: DocFrameSelectionMessage
): HtmlSelectionMapping | null {
  const selected = msg.text;
  if (normalizeText(selected).length === 0) return null;

  const tight = buildShadow(source, false);

  const inSkippedSpan = (start: number, end: number): boolean =>
    tight.skipped.some((span) => start < span.end && end > span.start);

  // --- Pass 1: verbatim in the raw source, outside markup. ---
  const directCandidates = allOccurrences(source, selected).filter(
    (idx) => !inSkippedSpan(idx, idx + selected.length)
  );
  const direct = bestCandidate(directCandidates, (idx) =>
    contextScore(source, idx, idx + selected.length, msg.before, msg.after)
  );
  if (direct !== null) {
    return {
      anchor: { quote: selected, spliceByteOffset: direct },
      fallback: false,
      strategy: "direct",
    };
  }

  // --- Pass 2: the rendered projection, tight then spaced. ---
  const needle = normalizeText(selected);
  const beforeNorm = normalizeText(msg.before);
  const afterNorm = normalizeText(msg.after);
  const searchShadow = (shadowed: SourceShadow): number[] =>
    allOccurrences(shadowed.shadow, needle);
  const pickInShadow = (shadowed: SourceShadow, candidates: number[]): number | null =>
    bestCandidate(candidates, (idx) =>
      contextScore(shadowed.shadow, idx, idx + needle.length, beforeNorm, afterNorm)
    );

  const tightCandidates = searchShadow(tight);
  const tightMatch = pickInShadow(tight, tightCandidates);
  if (tightMatch !== null) {
    return rawSliceAnchor(source, tight, tightMatch, needle.length, selected);
  }

  // Only now pay for the second projection: a selection that crossed a block
  // boundary carries a `\n` the tight shadow has no character for.
  const spaced = buildShadow(source, true);
  const spacedCandidates = searchShadow(spaced);
  const spacedMatch = pickInShadow(spaced, spacedCandidates);
  if (spacedMatch !== null) {
    return rawSliceAnchor(source, spaced, spacedMatch, needle.length, selected);
  }

  // No pass produced a UNIQUE winner, but an ambiguous field is still better
  // evidence than none: prefer the first surviving candidate (document order)
  // over orphaning the comment outright — in the same pass order as above.
  if (directCandidates.length > 0) {
    const idx = directCandidates[0]!;
    return {
      anchor: { quote: selected, spliceByteOffset: idx },
      fallback: false,
      strategy: "direct",
    };
  }
  if (tightCandidates.length > 0) {
    return rawSliceAnchor(source, tight, tightCandidates[0]!, needle.length, selected);
  }
  if (spacedCandidates.length > 0) {
    return rawSliceAnchor(source, spaced, spacedCandidates[0]!, needle.length, selected);
  }

  // --- Pass 3: unlocatable. Preserve the quote, orphan the marker. ---
  return orphan(selected, source);
}
