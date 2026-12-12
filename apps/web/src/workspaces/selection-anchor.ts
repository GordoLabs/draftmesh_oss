// Anchor utility for WEB-006: maps a DOM text selection to an {AnchorHint}
// that the daemon's POST /markers endpoint accepts as { quote, spliceByteOffset }.
//
// CRITICAL — field-name misnomer: `spliceByteOffset` sounds like a UTF-8 byte
// offset, but the daemon's spliceMarker (anchor.ts:88) does
//   content.slice(0, clamped) + marker + content.slice(clamped)
// — a pure JS-string char index (UTF-16 code units). parseMarkers (parse.ts:432)
// sets spliceByteOffset = source.indexOf("<!--") — also a JS-string index. The
// renderer's data-sourcepos offsets come from unist Point.offset, which
// micromark produces by scanning the JS source string — UTF-16 code units,
// identical to what String.prototype.indexOf counts. All arithmetic here is pure
// JS-string math. No TextEncoder — ever.
//
// See WP3 test `selectionToAnchor uses JS-string indices not UTF-8 bytes` for
// the regression guard that proves TextEncoder would produce a wrong value for
// multi-byte content.

import { stripMarkersForRender } from "../ui/markdown-strip";

export type AnchorHint = {
  quote: string;
  /** JS UTF-16 code-unit index into the raw document source string. */
  spliceByteOffset: number;
};

export type AnchorFailure = {
  ok: false;
  reason: "empty" | "multi-block" | "not-prose" | "quote-not-found" | "unmappable";
};

export type AnchorResult = { ok: true; hint: AnchorHint } | AnchorFailure;

/**
 * Parse a `data-sourcepos` attribute of the form `"L:C:O-L:C:O"` where each
 * half is `line:column:offset`.
 *
 * Returns `{ startOffset, endOffset }` (JS-string char indices into the raw
 * markdown source) or `null` when the attribute is absent or malformed.
 */
export function parseSourcePos(
  attr: string
): { startOffset: number; endOffset: number } | null {
  const m = /^(\d+):(\d+):(\d+)-(\d+):(\d+):(\d+)$/.exec(attr);
  if (!m || m[3] === undefined || m[6] === undefined) return null;
  return { startOffset: parseInt(m[3], 10), endOffset: parseInt(m[6], 10) };
}

/**
 * Pure core: locate `quote` within `blockSource` and compute its absolute
 * JS-string index by adding `blockStartOffset`.
 *
 * - Empty or whitespace-only `quote` → `{ ok: false, reason: "empty" }`.
 * - `quote` not found in `blockSource` → `{ ok: false, reason: "quote-not-found" }`.
 * - Otherwise → `{ ok: true, hint: { quote, spliceByteOffset } }`.
 *
 * Repeated-text disambiguation is implicit: `blockSource` is already the
 * single enclosing block's slice, so `indexOf` within it resolves to the first
 * occurrence in that block; the absolute offset (`blockStartOffset + idx`)
 * disambiguates duplicate text across blocks because each call receives a
 * different `blockStartOffset`.
 *
 * The insertion point is the START of the matched quote (so the daemon splices
 * the `<!-- @draftmesh … -->` marker immediately before the quoted span).
 */
export function selectionToAnchor(
  quote: string,
  blockSource: string,
  blockStartOffset: number
): AnchorResult {
  if (quote.trim() === "") {
    return { ok: false, reason: "empty" };
  }

  const idx = blockSource.indexOf(quote);
  if (idx === -1) {
    return { ok: false, reason: "quote-not-found" };
  }

  return {
    ok: true,
    hint: {
      quote,
      // Pure JS-string arithmetic — NOT TextEncoder byte math.
      spliceByteOffset: blockStartOffset + idx,
    },
  };
}

/**
 * DOM bridge: converts `window.getSelection()` to an `AnchorResult`.
 *
 * MECHANISM (source-derived quote via endpoint resolution).
 *
 * `sel.toString()` returns RENDERED text — markdown syntax stripped (a selection
 * over rendered "Hello bold world" never matches raw "Hello **bold** world").
 * Locating rendered text in the raw source therefore fails for any selection
 * crossing inline markup. Instead we resolve each selection ENDPOINT
 * (container, offset) to a precise JS-string index into `docSource`, then take
 * the RAW SOURCE slice between them as the quote. That slice naturally includes
 * inline syntax (`**`, `[]()`), which is exactly what the daemon re-anchors
 * against (it searches the source string — `resolveAnchor` in
 * `@draftmesh/contracts`).
 *
 * Endpoint resolution (`resolveEndpointOffset`):
 *  1. Find the endpoint's nearest INLINE-OR-BLOCK `data-sourcepos` ancestor
 *     (inline elements ARE allowed here — that precision is the whole point).
 *  2. Slice that element's source span out of `docSource`.
 *  3. Locate the endpoint's text node `textContent` within that small slice
 *     (`indexOf`; disambiguated by accumulated prior-sibling text; fail safe on
 *     ambiguity), then add the endpoint's character offset within the text node.
 *
 * All offsets are JS-string (UTF-16 code-unit) indices — identical to what the
 * daemon's `indexOf` math and the renderer's unist `Point.offset` count. No
 * TextEncoder. See the file-header note above.
 *
 * Failure cases:
 * - No selection or collapsed selection → `{ ok: false, reason: "empty" }`.
 * - Either endpoint is outside `[data-dm-render-root]` (e.g. inside a chip) →
 *   `{ ok: false, reason: "not-prose" }`.
 * - An endpoint cannot be resolved to a source index (no inline/block sourcepos
 *   ancestor, ambiguous text, or a degenerate range) → fail safe with
 *   `{ ok: false, reason: "unmappable" }`.
 *
 * NOTE: The pure `selectionToAnchor` core (rendered-text-in-block-slice) is kept
 * for the node-env unit tests and for plain-text endpoints, where it produces
 * results identical to endpoint resolution. In jsdom component tests the caller
 * mocks `window.getSelection` and passes a fake `Selection` object directly.
 */
export function domSelectionToAnchor(
  sel: Selection | null,
  docSource: string
): AnchorResult {
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    return { ok: false, reason: "empty" };
  }

  if (sel.toString().trim() === "") {
    return { ok: false, reason: "empty" };
  }

  const range = sel.getRangeAt(0);

  // Both endpoints must be inside the render root (prose check). startBlock /
  // endBlock are still computed to confirm both endpoints are in prose — they
  // need not be the *same* block.
  // STORY-002 relaxed this for prose -- resolveEndpointOffset already handles
  // cross-block endpoints, so quote=docSource.slice(startIdx,endIdx),
  // spliceByteOffset=startIdx.
  const startBlock = findSourcePosAncestor(range.startContainer);
  const endBlock = findSourcePosAncestor(range.endContainer);

  if (!startBlock || !endBlock) {
    return { ok: false, reason: "not-prose" };
  }

  // Resolve each endpoint to a precise JS-string index into docSource. Inline
  // sourcepos ancestors ARE permitted here — that is what makes the source slice
  // exact when the selection crosses inline markup.
  const startIdx = resolveEndpointOffset(
    range.startContainer,
    range.startOffset,
    docSource,
    "start"
  );
  const endIdx = resolveEndpointOffset(
    range.endContainer,
    range.endOffset,
    docSource,
    "end"
  );

  if (startIdx === null || endIdx === null || endIdx <= startIdx) {
    return { ok: false, reason: "unmappable" };
  }

  // Quote is the RAW SOURCE between the two resolved indices — inline syntax
  // included. spliceByteOffset is the start index (JS-string code-unit index).
  const quote = docSource.slice(startIdx, endIdx);
  if (quote.trim() === "") {
    return { ok: false, reason: "empty" };
  }

  return {
    ok: true,
    hint: { quote, spliceByteOffset: startIdx },
  };
}

/**
 * Resolve a selection endpoint `(container, offset)` to its absolute JS-string
 * index into `docSource`, or `null` (fail safe) when it cannot be located.
 *
 * Strategy:
 * - If `container` is a TEXT node, find its nearest `data-sourcepos` ancestor
 *   (inline OR block — `findInlineOrBlockSourcePosAncestor`), slice that
 *   element's source span out of `docSource`, locate the text node's content
 *   within that slice, and add `offset` (the char index within the text node).
 *   The slice is small (one inline/block span), so `indexOf` is unambiguous in
 *   the common case; when the text appears more than once we disambiguate by
 *   accumulating the rendered text of prior sibling text nodes under the same
 *   sourcepos element, and fail safe (`null`) if still ambiguous.
 * - If `container` is an ELEMENT node, `offset` is a child index; we recurse to
 *   the boundary text node (the child's content, or the previous child's tail).
 *
 * Cell normalization: when the sourcepos ancestor is a `td` or `th` and the
 * plain `indexOf` fails, a cell-normalized fallback is attempted. GFM table
 * cells render their content with leading/trailing whitespace stripped and
 * `\|` escape sequences resolved to `|`. The fallback converts the rendered
 * `text` back to a source-compatible form (re-escaping `|` → `\|`) and
 * searches again, then maps the resolved source position back to an absolute
 * index while accounting for the extra `\` chars.
 *
 * Marker normalization (issue #208): since the render surfaces strip marker
 * spans BEFORE parsing, one rendered text node can span bytes that a marker
 * envelope sits inside — `"foo <!-- @draftmesh… --> bar"` renders as the single
 * text node `"foo  bar"`, which the raw slice does not contain. That used to
 * fail here as `unmappable` (a real, reproducible "This selection can't be
 * commented on"). The same shape as the cell fallback: search the
 * marker-stripped slice instead and map the hit back to raw offsets.
 *
 * `bias` says which end of the caller's range this endpoint is, and matters
 * only on that marker-stripped path: a position sitting exactly where a marker
 * was removed belongs AFTER the marker when it opens a range and BEFORE it when
 * it closes one, so the quote between two endpoints never gains marker bytes it
 * did not have to.
 *
 * Continuation normalization (issue #434): a list item or blockquote paragraph
 * wrapped onto a continuation line renders its line break as a bare `\n`, but
 * the source carries the continuation indent / `> ` after it. The last retry
 * is a whitespace-tolerant match ({@link whitespaceTolerantOffset}); the quote
 * built from its endpoints is still the exact raw source slice, which is what
 * the daemon's `resolveAnchor` searches for.
 */
function resolveEndpointOffset(
  container: Node,
  offset: number,
  docSource: string,
  bias: "start" | "end" = "start"
): number | null {
  // Element container: offset is a child index. Resolve to a text boundary.
  if (container.nodeType === Node.ELEMENT_NODE) {
    const children = container.childNodes;
    // Boundary at/after the child at `offset`: descend to its first text node.
    if (offset < children.length) {
      const child = children[offset]!;
      const tn = firstTextNode(child);
      if (tn) return resolveEndpointOffset(tn, 0, docSource, bias);
    }
    // Boundary at the end: descend to the last text node of the prior child.
    if (offset > 0) {
      const prev = children[offset - 1]!;
      const tn = lastTextNode(prev);
      if (tn) return resolveEndpointOffset(tn, tn.textContent?.length ?? 0, docSource, bias);
    }
    return null;
  }

  if (container.nodeType !== Node.TEXT_NODE) return null;
  const textNode = container as Text;

  const anchor = findInlineOrBlockSourcePosAncestor(textNode);
  if (!anchor) return null;

  const pos = parseSourcePos((anchor as HTMLElement).dataset.sourcepos ?? "");
  if (!pos) return null;

  const slice = docSource.slice(pos.startOffset, pos.endOffset);
  const text = textNode.textContent ?? "";

  // Empty text node: the endpoint sits at the slice start.
  if (text === "") return pos.startOffset + Math.min(offset, slice.length);

  const first = slice.indexOf(text);
  if (first === -1) {
    // Primary indexOf failed. For td/th cells, GFM rendering strips surrounding
    // whitespace and resolves \| escape sequences. Attempt a cell-normalized
    // search before falling back to null.
    const tag = anchor.tagName.toLowerCase();
    if (tag === "td" || tag === "th") {
      const result = cellNormalizedOffset(slice, text, offset);
      if (result !== null) return pos.startOffset + result;
    }
    // Issue #208: the slice may carry marker bytes the rendered text node does
    // not (the render surfaces strip markers before parsing). Retry against the
    // stripped slice and map the hit back into raw offsets.
    const viaStrip = markerStrippedOffset(slice, text, offset, textNode, anchor, bias);
    if (viaStrip !== null) return pos.startOffset + viaStrip;
    // Issue #434: a list item / blockquote paragraph that wraps onto a
    // continuation line renders as ONE text node whose "\n" has lost the
    // source's continuation prefix ("\n  ", "\n> "). Retry with a
    // whitespace-tolerant match and map the endpoint back to raw offsets.
    const viaWs = whitespaceTolerantOffset(slice, text, offset, textNode, anchor, bias);
    if (viaWs !== null) return pos.startOffset + viaWs;
    return null; // rendered text not present in source slice → fail safe
  }

  // Disambiguate a repeated occurrence by accumulating prior-sibling text under
  // the SAME sourcepos anchor (the text rendered before this node).
  const second = slice.indexOf(text, first + 1);
  let base = first;
  if (second !== -1) {
    const prior = priorSiblingTextWithinAnchor(textNode, anchor);
    if (prior.length === 0) {
      // This is the FIRST rendered text node under the anchor, so its content
      // maps to the FIRST source occurrence — any later occurrence in the slice
      // is non-rendered markup, not selectable text. The canonical case is a
      // link whose label also appears in its URL:
      //   `[STORY-001](web-delivery-performance/STORY-001-…​.md)`
      // where the <a> slice contains "STORY-001" twice. The visible label the
      // user selected is always the first occurrence; bailing here was the cause
      // of a false "This selection can't be commented on" on such links.
      base = first;
    } else {
      const disambiguated = slice.indexOf(text, prior.length);
      if (disambiguated === -1) return null; // fail safe
      base = disambiguated;
    }
  }

  const within = Math.min(offset, text.length);
  return pos.startOffset + base + within;
}

/**
 * Marker-normalized search for a source slice that contains marker bytes.
 *
 * Issue #208 sibling of {@link cellNormalizedOffset}, and called only after the
 * primary `slice.indexOf(text)` already returned -1. The render surfaces remove
 * every parsed marker span before markdown parses the string, so a single
 * rendered text node can straddle a marker envelope: `"…are d <!-- @draftmesh…
 * --> Pilot…"` reaches the DOM as one text node with the envelope simply gone.
 *
 * It strips with `stripMarkersForRender` — the same NARROWED rule the render
 * surfaces use (only the bytes markdown parsed as html), not the wider
 * parser-driven one. A block can hold both a removed marker and a `<!--` that
 * markdown kept as code, and this retry has to search the string the renderer
 * actually produced: the offset it returns becomes a STORED anchor endpoint,
 * which is not a place to search a string that never existed. The two rules
 * happen to agree wherever a text node can be reached today — a kept marker is
 * always inside its own `code` element, which the primary `indexOf` path
 * resolves without ever entering here — so this is consistency by construction
 * rather than a fixed bug, and the coverage in selection-anchor-dom.test.ts
 * says so.
 *
 * Repeated-occurrence disambiguation mirrors the primary path: prior rendered
 * sibling text under the same sourcepos anchor picks the occurrence, and an
 * occurrence that still cannot be pinned fails safe (`null`) rather than
 * guessing.
 */
function markerStrippedOffset(
  slice: string,
  text: string,
  offset: number,
  textNode: Text,
  anchor: Element,
  bias: "start" | "end"
): number | null {
  const map = stripMarkersForRender(slice);
  if (map.text === slice) return null; // no markers here — nothing new to try
  const first = map.text.indexOf(text);
  if (first === -1) {
    // Issue #434: a marker AND a wrapped continuation line in the same block.
    const viaWs = whitespaceTolerantOffset(map.text, text, offset, textNode, anchor, bias);
    if (viaWs === null) return null;
    return bias === "start" ? map.toSourceStart(viaWs) : map.toSourceEnd(viaWs);
  }

  let base = first;
  if (map.text.indexOf(text, first + 1) !== -1) {
    const prior = priorSiblingTextWithinAnchor(textNode, anchor);
    if (prior.length !== 0) {
      const disambiguated = map.text.indexOf(text, prior.length);
      if (disambiguated === -1) return null; // fail safe
      base = disambiguated;
    }
  }

  const within = Math.min(offset, text.length);
  const at = base + within;
  return bias === "start" ? map.toSourceStart(at) : map.toSourceEnd(at);
}

/**
 * Whitespace-tolerant search for a rendered text node inside a source slice
 * (issue #434).
 *
 * Markdown drops a paragraph's container prefix from each continuation line:
 *
 *   - **R1.** When the admin          renders as the one text node
 *     completes workspace setup       " When the admin\ncompletes workspace setup"
 *
 * and a blockquote's `> ` goes the same way. The rendered text keeps the
 * `\n` but not the indent or `>` after it, so the primary
 * `slice.indexOf(text)` failed and Comment/Ask silently did nothing on any
 * phrase that crossed the wrap.
 *
 * Matching rule: every non-whitespace character of `text` must match the
 * slice exactly; every run of ASCII whitespace in `text` matches a non-empty
 * run of source whitespace in which each newline may be followed by
 * blockquote `>` markers (with their surrounding spaces/tabs). Nothing else
 * is skipped, so this cannot bridge real content the renderer dropped.
 *
 * Returns the slice-relative JS-string index of the endpoint at rendered
 * `offset` (never a byte offset), or `null` — fail safe — when there is no
 * match or a repeated occurrence cannot be pinned (same prior-sibling rule as
 * the primary path).
 *
 * `bias` decides the one ambiguous spot: the position just past a rendered
 * whitespace run. Opening a range there lands AFTER the source's continuation
 * prefix (the quote starts at the word); closing one there lands just past the
 * rendered whitespace, so a range never gains an indent or `>` it did not
 * select.
 */
function whitespaceTolerantOffset(
  slice: string,
  text: string,
  offset: number,
  textNode: Text,
  anchor: Element,
  bias: "start" | "end"
): number | null {
  if (!/[ \t\r\n]/.test(text)) return null; // no whitespace — nothing to tolerate
  const first = findWhitespaceTolerant(slice, text, 0);
  if (first === null) return null;

  let hit = first;
  const second = findWhitespaceTolerant(slice, text, first.start + 1);
  if (second !== null) {
    const prior = priorSiblingTextWithinAnchor(textNode, anchor);
    if (prior.length !== 0) {
      // Source is never shorter than its rendering, so the rendered prefix
      // length is a lower bound on this node's source position.
      const disambiguated = findWhitespaceTolerant(slice, text, prior.length);
      if (disambiguated === null) return null; // fail safe
      hit = disambiguated;
    }
  }

  const at = Math.min(offset, text.length);
  return (bias === "end" ? hit.endMap[at] : undefined) ?? hit.map[at]!;
}

function isAsciiSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

/**
 * Consume one source whitespace run starting at `k`: spaces, tabs, CRs and
 * newlines, where each newline may be followed by any number of `>` container
 * markers (each optionally preceded by spaces/tabs). Returns the index just
 * past the run (`k` itself when nothing was consumed).
 */
function consumeSourceWhitespace(src: string, k: number): number {
  let p = k;
  while (p < src.length) {
    const ch = src[p];
    if (ch === " " || ch === "\t" || ch === "\r") {
      p++;
      continue;
    }
    if (ch === "\n") {
      p++;
      for (;;) {
        let q = p;
        while (q < src.length && (src[q] === " " || src[q] === "\t")) q++;
        if (src[q] !== ">") break;
        p = q + 1;
      }
      continue;
    }
    break;
  }
  return p;
}

type WsMatch = {
  start: number;
  /** `map[t]`: the `src` index of rendered position `t` (`0 <= t <= text.length`). */
  map: number[];
  /** End-bias overrides at the position just past each whitespace run. */
  endMap: Array<number | undefined>;
};

/**
 * First whitespace-tolerant occurrence of `text` in `src` starting at or after
 * `from`, or `null`.
 *
 * Candidate starts are tried WITHOUT building the offset maps; only the one
 * that matches pays for them. This retry also runs for every text node whose
 * primary `indexOf` failed for an unrelated reason (an `&amp;` entity, a
 * backslash escape) — and on every `selectionchange` in the guest and phone
 * readers — so allocating two `text.length` arrays per candidate start made a
 * long paragraph quadratic in memory churn (a ~30k-character paragraph with
 * one entity froze the tab for seconds per endpoint).
 */
function findWhitespaceTolerant(src: string, text: string, from: number): WsMatch | null {
  for (let i = Math.max(0, from); i < src.length; i++) {
    if (matchWhitespaceTolerantAt(src, i, text, false) === null) continue;
    return matchWhitespaceTolerantAt(src, i, text, true);
  }
  return null;
}

function matchWhitespaceTolerantAt(src: string, i: number, text: string, record: false): true | null;
function matchWhitespaceTolerantAt(src: string, i: number, text: string, record: true): WsMatch | null;
function matchWhitespaceTolerantAt(
  src: string,
  i: number,
  text: string,
  record: boolean
): WsMatch | true | null {
  const map: number[] = record ? new Array<number>(text.length + 1) : [];
  const endMap: Array<number | undefined> = record ? new Array<number | undefined>(text.length + 1) : [];
  let k = i;
  let j = 0;
  while (j < text.length) {
    if (isAsciiSpace(text[j])) {
      let j2 = j;
      while (j2 < text.length && isAsciiSpace(text[j2])) j2++;
      const k0 = k;
      const k1 = consumeSourceWhitespace(src, k0);
      if (k1 === k0) return null;
      // Positions inside the run step through the source run one-for-one,
      // clamped to its end: the run's START maps to where it starts in the
      // source (a range ending before the wrap never swallows the indent) and
      // the position AFTER it maps past the whole prefix.
      if (record) {
        for (let t = j; t < j2; t++) map[t] = Math.min(k0 + (t - j), k1);
        endMap[j2] = Math.min(k0 + (j2 - j), k1);
      }
      // A TRAILING run is not greedy: it must not reach across into the next
      // block's container prefix just because the rendered node ends there.
      k = j2 === text.length ? Math.min(k0 + (j2 - j), k1) : k1;
      j = j2;
      continue;
    }
    if (src[k] !== text[j]) return null;
    if (record) map[j] = k;
    k++;
    j++;
  }
  if (!record) return true;
  map[text.length] = k;
  return { start: i, map, endMap };
}

/**
 * Cell-normalized search for GFM `td`/`th` source slices.
 *
 * GFM table cells strip leading/trailing whitespace and unescape `\|` → `|`
 * when rendering. When `slice.indexOf(text)` fails on a cell slice (because
 * the rendered `text` was trimmed and/or contains unescaped pipes), this
 * function attempts to locate `text` by normalizing the source slice the same
 * way the renderer would.
 *
 * Algorithm:
 * 1. Build a parallel "rendered" string from `slice` by:
 *    - Stripping all leading whitespace characters (matching GFM cell trimming).
 *    - For each subsequent character: if the source has a backslash immediately
 *      followed by `|`, emit `|` and skip the backslash (unescape `\|`).
 *    - Track a `srcOffset[]` array that maps each rendered char index → its
 *      index in `slice` (so we can convert a rendered match position back to a
 *      source position).
 * 2. Find `text` in the rendered string.
 * 3. Compute `sliceIdx` = the `slice` index of the first char of the match.
 * 4. Compute `within` by walking forward `offset` rendered chars from the
 *    match start, following the srcOffset map to get the corresponding source
 *    position delta.
 *
 * Returns the source-relative offset within `slice` (i.e. `sliceIdx + within`),
 * or `null` if `text` is not found in the normalized view.
 *
 * Existing failure modes (empty quote, quote genuinely absent, outside render
 * root) are unchanged — this function is only called when the primary
 * `slice.indexOf(text)` already returned -1.
 */
function cellNormalizedOffset(
  slice: string,
  text: string,
  offset: number
): number | null {
  // Build rendered string and a map: rendered index → source (slice) index.
  const srcOffset: number[] = [];
  let rendered = "";
  let strippingLeadingWhitespace = true;

  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i]!;

    // Strip leading whitespace (space, tab).
    if (strippingLeadingWhitespace) {
      if (ch === " " || ch === "\t") continue;
      strippingLeadingWhitespace = false;
    }

    // Unescape \| → |: backslash immediately before a pipe.
    if (ch === "\\" && i + 1 < slice.length && slice[i + 1] === "|") {
      // The backslash is consumed; the pipe becomes the rendered char.
      srcOffset.push(i + 1); // rendered "|" maps to source position of the "|"
      rendered += "|";
      i++; // skip the "|" in the next iteration
      continue;
    }

    srcOffset.push(i);
    rendered += ch;
  }

  const matchIdx = rendered.indexOf(text);
  if (matchIdx === -1) return null;

  // The source index of the first char of the match.
  const sliceIdx = srcOffset[matchIdx]!;

  // Map `offset` rendered chars forward from matchIdx → source delta.
  // `offset` is clamped to the text length (mirrors the primary code path).
  const clampedOffset = Math.min(offset, text.length);
  const renderedEnd = matchIdx + clampedOffset;

  let within: number;
  if (renderedEnd < srcOffset.length) {
    // The source position of the char AT renderedEnd, relative to sliceIdx.
    within = srcOffset[renderedEnd]! - sliceIdx;
  } else {
    // offset points past the end of the rendered string — use the last mapped
    // source position + 1 (same clamping behaviour as the primary path).
    within = (srcOffset[srcOffset.length - 1]! + 1) - sliceIdx;
  }

  return sliceIdx + within;
}

/** First descendant text node of `node` (or `node` itself), or null. */
function firstTextNode(node: Node): Text | null {
  if (node.nodeType === Node.TEXT_NODE) return node as Text;
  for (const child of Array.from(node.childNodes)) {
    const tn = firstTextNode(child);
    if (tn) return tn;
  }
  return null;
}

/** Last descendant text node of `node` (or `node` itself), or null. */
function lastTextNode(node: Node): Text | null {
  if (node.nodeType === Node.TEXT_NODE) return node as Text;
  const children = Array.from(node.childNodes);
  for (let i = children.length - 1; i >= 0; i--) {
    const tn = lastTextNode(children[i]!);
    if (tn) return tn;
  }
  return null;
}

/**
 * Concatenated text content rendered BEFORE `textNode` but still inside the
 * `anchor` element — used to disambiguate a repeated text occurrence within the
 * anchor's source slice.
 */
function priorSiblingTextWithinAnchor(textNode: Text, anchor: Element): string {
  let acc = "";
  const walker = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT);
  let n = walker.nextNode();
  while (n) {
    if (n === textNode) break;
    acc += n.textContent ?? "";
    n = walker.nextNode();
  }
  return acc;
}

// Block-level HTML tags that rehype emits for block-level markdown nodes.
// rehypeSourcePos stamps data-sourcepos on ALL elements — both block and inline.
// When walking up from a selection endpoint we must skip inline elements
// (strong, em, code, a, del, etc.) and continue to the enclosing block.
// This prevents a selection that starts in plain text and ends inside a <strong>
// from resolving to two different data-sourcepos elements (the <p> and the <strong>),
// which would cause a false "multi-block" rejection for a valid single-paragraph selection.
//
// Source: GFM block elements produced by remark-rehype. Only block tags are
// permitted — inline tags are skipped so the walk continues up to the block.
const BLOCK_SOURCEPOS_TAGS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6",
  "blockquote", "pre", "ul", "ol", "li",
  "table", "thead", "tbody", "tr", "th", "td",
  "hr", "div", "section", "article", "aside",
]);

/**
 * Walk up the DOM from `node` to find the nearest BLOCK-LEVEL ancestor
 * `Element` that (a) has a `data-sourcepos` attribute and (b) is inside
 * `[data-dm-render-root]`.
 *
 * Inline elements with `data-sourcepos` (e.g. `<strong>`, `<em>`, `<code>`,
 * `<a>`) are skipped — rehypeSourcePos stamps data-sourcepos on every element
 * node, including inlines. Returning an inline element would cause a selection
 * spanning plain text and a bold word in the same paragraph to resolve to two
 * different sourcepos elements, producing a false "multi-block" rejection.
 *
 * Returns `null` when no such ancestor exists (selection is outside prose).
 */
function findSourcePosAncestor(node: Node): Element | null {
  let el: Node | null = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;

  while (el && el.nodeType === Node.ELEMENT_NODE) {
    const element = el as Element;

    // Stop if we have left the render root entirely.
    if (element.hasAttribute("data-dm-render-root")) {
      return null; // reached the root without finding a sourcepos element
    }

    if (
      element.hasAttribute("data-sourcepos") &&
      BLOCK_SOURCEPOS_TAGS.has(element.tagName.toLowerCase())
    ) {
      // Verify there is a [data-dm-render-root] ancestor above us.
      if (hasRenderRootAncestor(element)) {
        return element;
      }
      return null;
    }

    el = el.parentElement;
  }

  return null;
}

/**
 * Walk up from `node` to the nearest ancestor `Element` with `data-sourcepos`,
 * INLINE elements included (unlike `findSourcePosAncestor`, which skips them).
 *
 * This is used for precise endpoint resolution: when a selection ends inside a
 * `<strong>`/`<a>`/`<code>`, that inline element's `data-sourcepos` span is the
 * tightest source slice in which to locate the endpoint, giving an exact
 * JS-string index — including the inline markup that the rendered text omits.
 *
 * Returns `null` when the node is outside `[data-dm-render-root]` or no
 * sourcepos ancestor exists.
 */
function findInlineOrBlockSourcePosAncestor(node: Node): Element | null {
  let el: Node | null =
    node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;

  while (el && el.nodeType === Node.ELEMENT_NODE) {
    const element = el as Element;

    if (element.hasAttribute("data-dm-render-root")) {
      return null; // reached the root without finding a sourcepos element
    }

    if (element.hasAttribute("data-sourcepos")) {
      return hasRenderRootAncestor(element) ? element : null;
    }

    el = el.parentElement;
  }

  return null;
}

/**
 * Thin wrapper around the existing endpoint-resolution machinery.
 *
 * Returns `{ start, end }` (JS-string char indices into `docSource`) for the
 * current `window.getSelection()` WITHOUT requiring a non-empty quote — i.e.
 * even a collapsed caret position can produce a `start === end` result.
 *
 * Unlike `domSelectionToAnchor` (which rejects collapsed/empty selections for
 * the annotation flow), this wrapper is used by the rich editor's `applyFormat`
 * to determine WHERE in the source the selection lands so it can pick the right
 * block and intra-block range.
 *
 * Returns `null` when:
 * - `window.getSelection()` is absent (SSR / jsdom without selection).
 * - Either endpoint cannot be resolved to a source offset.
 * - The selection is outside `[data-dm-render-root]`.
 *
 * All offsets are JS-string (UTF-16 code-unit) indices — identical to the rest
 * of the selection-anchor module.
 */
export function selectionToSourceRange(
  docSource: string
): { start: number; end: number } | null {
  if (typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;

  const range = sel.getRangeAt(0);

  const startIdx = resolveEndpointOffset(
    range.startContainer,
    range.startOffset,
    docSource,
    "start"
  );
  const endIdx = resolveEndpointOffset(range.endContainer, range.endOffset, docSource, "end");

  if (startIdx === null || endIdx === null) return null;

  return { start: Math.min(startIdx, endIdx), end: Math.max(startIdx, endIdx) };
}

/** Returns true when `el` has a `[data-dm-render-root]` ancestor. */
function hasRenderRootAncestor(el: Element): boolean {
  let parent = el.parentElement;
  while (parent) {
    if (parent.hasAttribute("data-dm-render-root")) return true;
    parent = parent.parentElement;
  }
  return false;
}

/**
 * Returns true when the current `window.getSelection()` focus node is inside a
 * `[data-dm-render-root]` element, i.e. the selection is within the editor's
 * prose area even if endpoint resolution fails.
 *
 * Used by the selectionchange listener to distinguish "caret is in the editor
 * but we couldn't resolve the offset" (stale `lastCaretOffsetRef` must be
 * cleared) from "caret moved away from the editor entirely" (stale ref is fine
 * to keep until focus returns).
 */
export function isSelectionWithinRenderRoot(): boolean {
  if (typeof window === "undefined") return false;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const node = sel.getRangeAt(0).startContainer;
  let el: Node | null = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  while (el && el.nodeType === Node.ELEMENT_NODE) {
    if ((el as Element).hasAttribute("data-dm-render-root")) return true;
    el = (el as Element).parentElement;
  }
  return false;
}
