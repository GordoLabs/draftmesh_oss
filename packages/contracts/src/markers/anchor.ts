import { nextCommentRegion } from "./comment-scan.js";

export interface CommentRegion {
  /** Start index (inclusive) of the `<` in `<!--`. */
  start: number;
  /** End index (exclusive) — just past the `>` in `-->`. */
  end: number;
}

/**
 * All HTML-comment spans in the source, in document order.
 * The parser's own scan (`nextCommentRegion`): for each `<!--` find the next
 * `-->`, except that a non-marker `<!--` never swallows a marker opener
 * (#1490). Stops at an unclosed `<!--`.
 */
export function findCommentRegions(source: string): CommentRegion[] {
  const regions: CommentRegion[] = [];
  let pos = 0;
  while (pos < source.length) {
    const region = nextCommentRegion(source, pos);
    if (region === null) break; // none left, or unclosed — stop
    regions.push(region);
    pos = region.end;
  }
  return regions;
}

/**
 * Index of the unclosed `<!--` the parser's scan stops at, or -1 when every
 * `<!--` is closed. Issue #1241: a marker spliced after it lends that `<!--`
 * its own `-->`, so the pair parses as one plain comment and the marker is
 * swallowed. A lone `` `<!--` `` in a code span is enough; the scan is not
 * markdown-aware, by design. A `<!--` that a later marker displaced
 * (`nextCommentRegion`, #1490) is literal text, not an unclosed comment.
 */
export function unclosedCommentStart(source: string): number {
  const regions = findCommentRegions(source);
  const last = regions[regions.length - 1];
  return source.indexOf("<!--", last === undefined ? 0 : last.end);
}

export interface AnchorResolution {
  /** JS-string index where the marker should be re-bound, or null. */
  offset: number | null;
  /** True when a non-empty quote was supplied but no prose occurrence survived. */
  orphaned: boolean;
  /**
   * True when the anchor bound to a PARTIAL (eroded) span rather than the full
   * verbatim quote.  Only meaningful when `orphaned` is false and `offset` is
   * non-null.  Callers that surface re-anchoring results to users should
   * distinguish fuzzy re-anchors (approximate placement, needs review) from
   * exact re-anchors (verbatim match, high confidence).
   */
  fuzzy: boolean;
  /**
   * Length L (JS-string code units) of the longest surviving contiguous span
   * that produced `offset`. Because `offset` is the span TAIL, the span START
   * is `offset - survivingLength`. On an exact match this equals `quote.length`;
   * on an eroded (fuzzy) match it is shorter. Undefined when `offset` is null
   * (orphaned / no-quote). This lets a consumer reconstruct the full span
   * [start, end) without persisting any offset on the wire (ADR-005: reuse the
   * quote — the span is recomputed from the surviving substring at read time).
   */
  survivingLength?: number;
}

/**
 * Minimum number of characters that must survive in the longest contiguous
 * span for re-anchoring (inclusive — exactly 12 chars passes the bar).
 *
 * Re-anchoring only occurs when the longest surviving contiguous span is
 * >= ANCHOR_MIN_SURVIVING_CHARS AND >= ANCHOR_MIN_SURVIVING_FRACTION of the
 * original quote length. Both conditions must hold simultaneously.
 */
export const ANCHOR_MIN_SURVIVING_CHARS = 12;

/**
 * Minimum fraction of the original quote length that must survive in the
 * longest contiguous span for re-anchoring (inclusive — exactly 25% passes
 * the bar; floating comparison L >= minFraction * quote.length is used).
 *
 * Re-anchoring only occurs when the longest surviving contiguous span is
 * >= ANCHOR_MIN_SURVIVING_CHARS AND >= ANCHOR_MIN_SURVIVING_FRACTION of the
 * original quote length. Both conditions must hold simultaneously.
 */
export const ANCHOR_MIN_SURVIVING_FRACTION = 0.25;

/**
 * Options for {@link resolveAnchor}. All fields are optional; omitted fields
 * fall back to the module-level constants.
 */
export interface ResolveAnchorOptions {
  /** Override {@link ANCHOR_MIN_SURVIVING_CHARS} for this call. */
  minSurvivingChars?: number;
  /** Override {@link ANCHOR_MIN_SURVIVING_FRACTION} for this call. */
  minSurvivingFraction?: number;
  /**
   * Disambiguate among multiple occurrences of the FULL quote by proximity to
   * this JS-string offset — for a caller whose offset sits AFTER the quote.
   * Only affects Step 1 (the full-quote exact-match fast path) — the
   * erosion/partial-match path (Step 2) is untouched and always uses its own
   * last-occurrence tie-break, regardless of this option.
   *
   * This is the MARKER-POSITION convention: `decideSuggestion` and `readDoc`
   * re-anchor against a marker's own splice offset, and a marker always sits
   * after the prose it anchors. The occurrence whose END is nearest AT OR
   * BEFORE `nearOffset` is chosen; if none qualifies, the occurrence with the
   * smallest start (the nearest FOLLOWING occurrence) is chosen instead. The
   * choice is deterministic.
   *
   * Use {@link withinOffset} instead when the offset points AT the intended
   * occurrence rather than past it — see that field for why the two cannot be
   * the same option.
   *
   * When `nearOffset` is undefined (the default), behavior is byte-identical
   * to omitting the option entirely: the LAST outside-region occurrence wins,
   * exactly as before this option was introduced.
   */
  nearOffset?: number;
  /**
   * Disambiguate among multiple occurrences of the FULL quote by an offset
   * that falls WITHIN the intended occurrence — its start, its end, or any
   * position inside it. This is the SELECTION convention: a client points at
   * the passage a human highlighted.
   *
   * ## Why this is a separate option from {@link nearOffset}
   *
   * The two conventions collide on one value and cannot be merged. When
   * `decideSuggestion` removes a marker's span before re-anchoring, whatever
   * followed that marker shifts to begin at EXACTLY the marker's old offset —
   * so a following occurrence of the quote would read as "containing" the
   * hint and win, when the caller meant "the quote is somewhere before here".
   * A single number cannot express both intents; naming them can.
   *
   * ## The rule
   *
   * 1. the occurrence CONTAINING `withinOffset` (`occ <= within <= occ +
   *    length`) wins — the latest such, for determinism;
   * 2. otherwise the rules of {@link nearOffset} apply to the same value, so a
   *    hint made stale by an edit still degrades to a defined answer rather
   *    than to the whole-document default.
   *
   * Tie-break note: two occurrences ABUTTING with no separator (`"abab"`,
   * quote `"ab"`) are genuinely ambiguous from one offset — the hint is
   * simultaneously the first's end and the second's start. Rule 1 takes the
   * LATEST, which favours a start-convention client. Real quotes are phrases
   * with separators between them, so this corner is documented rather than
   * solved.
   *
   * Both options never widen what may be MATCHED — the quote must still occur
   * verbatim, outside every comment region; a hint only ever selects among
   * occurrences of it. A stale or hostile offset therefore cannot bind a
   * marker to text that is not the quote.
   *
   * When both are supplied, `withinOffset` wins. When neither is, the LAST
   * outside-region occurrence wins (the historical default).
   */
  withinOffset?: number;
}

/**
 * Resolve where a marker's anchored prose now lives after an edit.
 *
 * ## Basic cases
 * - `quote` undefined or empty → `{ offset: null, orphaned: false }`.
 *
 * ## Longest-surviving-span search
 * When `quote` is non-empty the function looks for the LONGEST contiguous
 * substring of `quote` that still appears verbatim in `source` outside any
 * HTML comment region.  The search uses prefix/suffix erosion with early exit:
 * starting at the full quote length and shrinking by 1 each round, it tries
 * every window of the current length against `source` and stops at the FIRST
 * length for which any window matches.
 *
 * Performance: the full-quote case (quote moved but not changed) exits on the
 * first round — O(occurrences × quote.length), same as the previous exact-
 * match implementation.  The worst case is O(quote.length² × prose.length)
 * but the early-exit makes this rare in practice.
 *
 * ## Tie-break within a length
 * Among all windows of the winning length L:
 * 1. Prefer the SUFFIX window (window whose right edge === quote.length).
 *    If it has an outside-regions occurrence in `source`, use it — offset =
 *    lastOccurrence(suffixWindow).start + L.
 * 2. Otherwise pick the window + occurrence with the greatest start index in
 *    `source` (deterministic last-occurrence tiebreak across all windows of L).
 *
 * The suffix preference keeps the marker landing just after the quoted region
 * when the quote's tail survives an edit to its head.
 *
 * ## Confidence bar
 * Re-anchoring only occurs when the longest surviving span length L satisfies:
 *   L >= minChars  AND  L >= minFraction × quote.length
 * where `minChars` and `minFraction` default to {@link ANCHOR_MIN_SURVIVING_CHARS}
 * and {@link ANCHOR_MIN_SURVIVING_FRACTION} but can be overridden via `options`.
 * Exactly 25% passes (floating comparison, no tolerance).
 * If the bar is not met → `{ offset: null, orphaned: true }`.
 *
 * ## Regression invariant
 * When the FULL quote occurs verbatim outside comment regions (possibly
 * relocated, possibly multiple times), the longest surviving span IS the whole
 * quote, the suffix window IS the whole quote, and
 * offset === lastExactOccurrenceStart + quote.length — byte-identical to the
 * previous implementation.
 *
 * ## Determinism
 * No Date/Math.random/locale-dependent logic. Identical inputs always produce
 * identical output.
 *
 * @param source         The current document text.
 * @param quote          The anchored prose string recorded at annotation time.
 * @param commentRegions Regions to exclude (from {@link findCommentRegions}).
 * @param options        Optional threshold overrides.
 */
export function resolveAnchor(
  source: string,
  quote: string | undefined,
  commentRegions: CommentRegion[],
  options?: ResolveAnchorOptions,
): AnchorResolution {
  if (quote === undefined || quote === "") {
    return { offset: null, orphaned: false, fuzzy: false };
  }

  const minChars = options?.minSurvivingChars ?? ANCHOR_MIN_SURVIVING_CHARS;
  const minFraction = options?.minSurvivingFraction ?? ANCHOR_MIN_SURVIVING_FRACTION;

  /**
   * Returns true when `idx` is NOT within [region.start, region.end) for any
   * region in commentRegions.
   */
  function isOutsideRegions(idx: number): boolean {
    for (const region of commentRegions) {
      if (idx >= region.start && idx < region.end) {
        return false;
      }
    }
    return true;
  }

  /**
   * Scan `source` for all occurrences of `sub` via indexOf in a loop,
   * tracking the LAST occurrence whose start passes isOutsideRegions.
   * Returns that start index, or -1 if none found.
   */
  function lastOutsideOccurrence(sub: string): number {
    let last = -1;
    let from = 0;
    while (from <= source.length) {
      const idx = source.indexOf(sub, from);
      if (idx === -1) break;
      if (isOutsideRegions(idx)) {
        last = idx;
      }
      from = idx + 1;
    }
    return last;
  }

  /**
   * Scan `source` for ALL occurrences of `sub` whose start passes
   * isOutsideRegions. Returns their start indices in ascending order.
   */
  function allOutsideOccurrences(sub: string): number[] {
    const occurrences: number[] = [];
    let from = 0;
    while (from <= source.length) {
      const idx = source.indexOf(sub, from);
      if (idx === -1) break;
      if (isOutsideRegions(idx)) {
        occurrences.push(idx);
      }
      from = idx + 1;
    }
    return occurrences;
  }

  /**
   * Choose among multiple full-quote occurrences by proximity to `near`. See
   * {@link ResolveAnchorOptions.nearOffset} / {@link
   * ResolveAnchorOptions.withinOffset} for the exact tie-break rules.
   * `occurrences` must be sorted ascending (as returned by
   * `allOutsideOccurrences`).
   */
  function pickNearestOccurrence(
    occurrences: number[],
    quoteLength: number,
    near: number,
    /** True for {@link ResolveAnchorOptions.withinOffset}: try containment first. */
    allowContaining: boolean,
  ): number {
    let bestContaining = -1;
    let bestPreceding = -1;
    for (const occ of occurrences) {
      const end = occ + quoteLength;
      // Containment: `near` points AT this occurrence (its start, its end, or
      // anywhere inside). Ascending occurrences ⇒ the last match is the
      // latest containing one.
      if (allowContaining && occ <= near && near <= end) {
        bestContaining = occ;
      }
      // Ascending occurrences ⇒ the last one satisfying end <= near is the
      // occurrence whose end is closest to (but not past) `near`.
      if (end <= near) {
        bestPreceding = occ;
      }
    }
    if (bestContaining !== -1) {
      return bestContaining;
    }
    if (bestPreceding !== -1) {
      return bestPreceding;
    }
    // No occurrence ends at or before `near` — take the nearest FOLLOWING
    // occurrence, i.e. the smallest start (occurrences is ascending).
    return occurrences[0] as number;
  }

  // --- Step 1: fast full-quote exact-match check ---
  //
  // When the FULL quote occurs verbatim in the source (outside comment regions)
  // we always bind — regardless of the minChars/minFraction thresholds (which
  // only apply to PARTIAL / eroded matches).  Checking the full quote first also
  // makes the common case O(occurrences × quote.length), identical to the
  // pre-erosion implementation.  This preserves the documented regression
  // invariant: an exact match returns offset === lastExactOccurrenceStart +
  // quote.length — UNLESS a positional hint (`options.nearOffset` /
  // `options.withinOffset`) is set and multiple occurrences exist, in which
  // case the hinted occurrence wins (see {@link
  // ResolveAnchorOptions.nearOffset} and {@link
  // ResolveAnchorOptions.withinOffset}).
  // `withinOffset` wins when both are supplied; it is the stronger claim (the
  // offset is IN the occurrence, not merely after it).
  const hint = options?.withinOffset ?? options?.nearOffset;
  const hintAllowsContaining = options?.withinOffset !== undefined;
  let fullOcc: number;
  if (hint !== undefined) {
    const occurrences = allOutsideOccurrences(quote);
    fullOcc = occurrences.length === 0
      ? -1
      : pickNearestOccurrence(occurrences, quote.length, hint, hintAllowsContaining);
  } else {
    fullOcc = lastOutsideOccurrence(quote);
  }
  if (fullOcc !== -1) {
    return { offset: fullOcc + quote.length, orphaned: false, fuzzy: false, survivingLength: quote.length };
  }

  // --- Step 2: erosion search for the longest surviving partial span ---
  //
  // We try each candidate length L from (quote.length - 1) down to floorL.
  // For each L we slide a window of length L across `quote` and call
  // lastOutsideOccurrence for each window.  As soon as ANY window of the
  // current length L matches we have found the longest surviving length and
  // we stop shrinking (early exit).
  //
  // Lower-bound optimisation: once L drops below max(minChars, ceil(minFraction
  // * quote.length)) no span can ever pass the confidence bar, so there is no
  // point searching further.  This caps the worst case (no span survives) to
  // O((quote.length − floorL) × quote.length × source.length) rather than
  // O(quote.length² × source.length).
  const floorL = Math.max(minChars, Math.ceil(minFraction * quote.length));

  // Character-presence pre-check: if NO character from the quote appears
  // anywhere in the source (outside comment regions), no window of any length
  // can possibly match — orphan immediately without running the erosion loop.
  // This avoids O(quote.length² × source.length) in the common "complete
  // rewrite with entirely different vocabulary" case.
  const quoteCharSet = new Set(quote);
  let anyCharInSource = false;
  for (let i = 0; i < source.length; i++) {
    if (quoteCharSet.has(source[i] as string) && isOutsideRegions(i)) {
      anyCharInSource = true;
      break;
    }
  }
  if (!anyCharInSource) {
    return { offset: null, orphaned: true, fuzzy: false };
  }

  let winningL = 0;
  let winningOccurrenceStart = -1;

  // Start from quote.length - 1: the full-quote case was already handled above.
  outer: for (let L = quote.length - 1; L >= floorL; L--) {
    // Tie-break rule: prefer the suffix window (end === quote.length).
    // Try it first so we can exit early if it matches.
    const suffixStart = quote.length - L;
    const suffixWindow = quote.slice(suffixStart, quote.length);
    const suffixOcc = lastOutsideOccurrence(suffixWindow);
    if (suffixOcc !== -1) {
      // Suffix window matches — use it directly (suffix preferred).
      winningL = L;
      winningOccurrenceStart = suffixOcc;
      break outer;
    }

    // Try all other windows of length L (prefix to suffix-1), tracking the
    // best (greatest occurrence start) for the last-occurrence tiebreak.
    let bestOcc = -1;
    for (let w = 0; w <= quote.length - L - 1; w++) {
      const candidate = quote.slice(w, w + L);
      const occ = lastOutsideOccurrence(candidate);
      if (occ > bestOcc) {
        bestOcc = occ;
      }
    }

    if (bestOcc !== -1) {
      winningL = L;
      winningOccurrenceStart = bestOcc;
      break outer;
    }
  }

  if (winningL === 0 || winningOccurrenceStart === -1) {
    // No partial span of qualifying length survived.
    return { offset: null, orphaned: true, fuzzy: false };
  }

  // Apply the confidence bar to partial matches: both conditions must hold.
  if (winningL >= minChars && winningL >= minFraction * quote.length) {
    // fuzzy: true — the span is partial (eroded); caller may want to surface a review cue.
    return { offset: winningOccurrenceStart + winningL, orphaned: false, fuzzy: true, survivingLength: winningL };
  }

  return { offset: null, orphaned: true, fuzzy: false };
}

/**
 * Return a safe insertion offset that avoids placing a marker inside markdown
 * structural syntax.
 *
 * If `offset` lands in one of the three unsafe zones below it is relocated to
 * the character just after the end of that zone (i.e. the start of the next
 * line, or in the case of a list-item marker prefix, just past the prefix):
 *
 * 1. **Table pipe row** — any line whose trimmed content starts and ends with
 *    `|` (or contains interior `|` separators).  The entire line is unsafe;
 *    relocation moves to the start of the next line.
 *
 * 2. **List-item marker prefix** — the leading `- `, `* `, `+ `, or `N. `
 *    portion of a list item line.  Only the prefix characters are unsafe;
 *    relocation moves to just past the prefix (the content start).
 *
 * 3. **Fenced code block** — all characters between (and including) the
 *    opening ` ``` ` (or `~~~`) fence line and the matching closing fence
 *    line.  Relocation moves to the start of the first line after the closing
 *    fence.
 *
 * If `offset` is already safe (none of the three conditions match) it is
 * returned unchanged.  The return value is always clamped to
 * `[0, content.length]`.
 *
 * This function never modifies `content` or calls `spliceMarker`.
 */
export function markdownSafeOffset(content: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, content.length));

  // Split content into lines, recording the absolute start offset of each line.
  const lines: Array<{ text: string; start: number }> = [];
  let pos = 0;
  for (const line of content.split("\n")) {
    lines.push({ start: pos, text: line });
    pos += line.length + 1; // +1 for the '\n'
  }

  // Find which line the offset falls on.
  let lineIndex = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l === undefined) break;
    const lineEnd = l.start + l.text.length; // exclusive end (before '\n')
    if (clamped >= l.start && clamped <= lineEnd) {
      lineIndex = i;
      break;
    }
    // If offset equals the '\n' position, attribute it to this line as well.
    if (clamped === lineEnd + 1 && i < lines.length - 1) {
      lineIndex = i + 1;
      break;
    }
    lineIndex = i; // fallback: last line
  }

  // Helper: return the absolute start of the next line, or content.length if
  // lineIndex is the last line.
  function startOfNextLine(idx: number): number {
    const next = lines[idx + 1];
    return next !== undefined ? next.start : content.length;
  }

  // --- Check 3: Fenced code block ---
  // A fence is a line whose content starts with ``` or ~~~ with at most 3
  // leading spaces (CommonMark spec §4.5: 4+ leading spaces makes it an
  // indented code block, not a fenced one).  Restricting to ≤3 spaces prevents
  // fence-looking lines that appear inside an already-open code block (which
  // a renderer will have indented ≥4 spaces) from being collected as real fence
  // markers and corrupting the pairing.
  const FENCE_RE = /^ {0,3}(```|~~~)/;

  // Scan forward and backward from the offset line to detect fenced blocks.
  // First, build a map of fence lines so we can pair them.
  const fenceLines: number[] = []; // indices into `lines`
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l !== undefined && FENCE_RE.test(l.text)) {
      fenceLines.push(i);
    }
  }

  // Pair fences greedily: fence[0] opens, fence[1] closes, fence[2] opens, …
  for (let f = 0; f + 1 < fenceLines.length; f += 2) {
    const openIdx = fenceLines[f] as number;
    const closeIdx = fenceLines[f + 1] as number;
    const openLine = lines[openIdx];
    const closeLine = lines[closeIdx];
    if (openLine === undefined || closeLine === undefined) continue;

    // The unsafe range is [start of opening fence line, end of closing fence line].
    const blockStart = openLine.start;
    const blockEnd = closeLine.start + closeLine.text.length; // inclusive last char of closing fence

    if (clamped >= blockStart && clamped <= blockEnd) {
      // Relocate to the start of the line after the closing fence.
      return Math.min(startOfNextLine(closeIdx), content.length);
    }
  }

  // Handle unterminated fence: if the number of collected fence lines is odd,
  // the last one opened a block that was never closed.  Any offset at or after
  // that open fence belongs to the unterminated block — relocate to
  // content.length (end of document) to avoid splicing a marker into raw code.
  if (fenceLines.length % 2 === 1) {
    const lastFenceIdx = fenceLines[fenceLines.length - 1] as number;
    const lastFenceLine = lines[lastFenceIdx];
    if (lastFenceLine !== undefined && clamped >= lastFenceLine.start) {
      return content.length;
    }
  }

  // --- Check 1: Table pipe row ---
  // A table row line contains at least one '|' character.
  const currentLine = lines[lineIndex];
  if (currentLine !== undefined) {
    const trimmed = currentLine.text.trim();
    if (trimmed.includes("|")) {
      return Math.min(startOfNextLine(lineIndex), content.length);
    }

    // --- Check 2: List-item marker prefix ---
    // Matches: optional leading spaces, then one of: - / * / + followed by space,
    // or digits followed by . or ) followed by space.
    const LIST_MARKER_RE = /^(\s*(?:[-*+]|\d+[.)]) )/;
    const match = LIST_MARKER_RE.exec(currentLine.text);
    if (match !== null) {
      const markerEnd = currentLine.start + match[0].length;
      // Only unsafe if offset falls within the marker prefix itself.
      if (clamped < markerEnd) {
        return markerEnd;
      }
    }
  }

  return clamped;
}

/**
 * If `offset` falls inside any row of a contiguous GFM table block (lines that
 * each contain at least one `|` pipe character), relocate the offset to just
 * after the newline that terminates the LAST row of that block. Otherwise
 * return `offset` unchanged.
 *
 * `markdownSafeOffset` only single-steps a table row (it moves to the start of
 * the NEXT line, which for a multi-row table is still a pipe row), so a marker
 * spliced there would land BETWEEN table rows and break the table. This helper
 * walks forward past the WHOLE contiguous block of pipe-rows, so the marker can
 * be placed on its own line after the entire table. The single shared helper
 * (DOCIO-005 / ADR-005 storage-parity) is used by the edit re-anchor path
 * (docs/markers.ts) — no per-call-site fork.
 *
 * The source is treated as untrusted markdown (no assumption of a well-formed
 * table). The return value is clamped to `[0, content.length]`.
 */
export function resolveTableSafeOffset(content: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, content.length));

  // Walk backwards to the start of the line containing `clamped`.
  const lineStart = content.lastIndexOf("\n", clamped - 1) + 1; // 0 when no "\n" before
  const firstLineEnd = content.indexOf("\n", clamped);
  const firstLineEndIdx = firstLineEnd === -1 ? content.length : firstLineEnd;
  const firstLine = content.slice(lineStart, firstLineEndIdx);

  // A GFM table row is identified by containing at least one `|`.
  if (!firstLine.includes("|")) {
    return clamped;
  }

  // Advance past the entire contiguous block of pipe-containing rows.
  let pos = firstLineEnd === -1 ? content.length : firstLineEnd + 1;
  while (pos < content.length) {
    const nextLineEnd = content.indexOf("\n", pos);
    const nextLineEndIdx = nextLineEnd === -1 ? content.length : nextLineEnd;
    const nextLine = content.slice(pos, nextLineEndIdx);
    if (!nextLine.includes("|")) {
      break;
    }
    pos = nextLineEnd === -1 ? content.length : nextLineEnd + 1;
  }

  return pos;
}

/**
 * Insert `marker` into `content` at JS-string index `offset`.
 * The offset is clamped to `[0, content.length]`.
 */
export function spliceMarker(content: string, marker: string, offset: number): string {
  const clamped = Math.max(0, Math.min(offset, content.length));
  return content.slice(0, clamped) + marker + content.slice(clamped);
}

/**
 * Return the index just past `-->` of the comment that STARTS at `start`
 * (i.e. where `source[start]` === `<` of `<!--`), or -1 if no matching `-->`
 * exists.
 */
export function commentEndAt(source: string, start: number): number {
  const closeIdx = source.indexOf("-->", start + 4);
  if (closeIdx === -1) return -1;
  return closeIdx + 3;
}
