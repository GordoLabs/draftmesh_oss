// ---------------------------------------------------------------------------
// planImageEmbed — where an `embed-image` request puts its image block
// (issue #478, spec `specs/phone-image-upload-design.md` D5).
//
// The phone never edits prose. Its one direct write is this: the SERVER builds
// `![alt](src)` from two validated parts and places it at a block boundary, so
// the verb can never write a marker (the alt and src alphabets cannot spell
// `<!--`) and never rewrites a byte the phone only rendered. The result goes
// through the store's ordinary `save()` with the client's base, so every rule
// the save path enforces about marker bytes and staleness still applies.
//
// Pure: content in, content out. No I/O, no clock, no randomness.
//
// Placement (D5):
//   - no `after` → end of document, after everything, trailing markers too;
//   - `after` → the quote must occur VERBATIM starting exactly at
//     `spliceByteOffset`, and that start must not sit inside a real comment
//     region. The per-document base rule guarantees the bytes read here are
//     the bytes the phone anchored against, so any other position means the
//     hint is wrong — refused, never re-matched nearby. Then, from the END of
//     that quote:
//       * inside a code block (fenced, closed or not) → after its last line;
//       * on an ATX heading line → after that line;
//       * otherwise → the next blank line at or after it that sits BETWEEN
//         top-level blocks (never inside a comment, a fence or a loose list),
//         or end of document if there is none.
//   A quote that is not at its offset — or is empty / whitespace — is
//   `anchor_not_found`. There is no fallback position, ever.
//
// "Real" comment regions: `findCommentRegions` pairs ANY `<!--` with the next
// `-->`, so a literal `<!--` in a code span would open a false region running
// across prose to an unrelated `-->`. Regions are intersected with the bytes
// markdown parses as html (`htmlNodeRanges`) — the render/strip path's own
// notion of a hidden comment — for both the anchor check and the placement.
//
// Spacing: the image line gets a blank line before it and after it, added
// only where one is not already there. Nothing but newlines and the image line
// is inserted, all at ONE point, so removing the inserted run gives back the
// original bytes exactly (the tests assert this for every placement).
// ---------------------------------------------------------------------------

import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { findCommentRegions } from "@draftmesh/contracts";
import { htmlNodeRanges, intersectSpans, type MarkerSpan } from "./strip-markers.js";

type CommentRegion = MarkerSpan;

/**
 * The only `src` shape `uploadImageAsset` returns: a file directly under
 * `images/`, lower-case safe characters, one of the four upload types.
 */
export const EMBED_IMAGE_SRC_RE = /^images\/[a-z0-9._-]+\.(png|jpg|gif|webp)$/;

/** Longest accepted alt text, in JS-string characters. */
export const EMBED_IMAGE_ALT_MAX = 120;

/**
 * `[`, `]`, `\` and `<` would let the alt text close the link text, escape it,
 * or open HTML (including a `<!--` marker envelope); `>` would let it CLOSE
 * one (`-->` completing a dangling `<!-- @draftmesh…` at the end of a
 * document), so with both refused the inserted bytes can never form or finish
 * a marker. Line breaks and other control characters would break the one-line
 * block. Stricter than the contract's `[ ] \ <` + line breaks by `>` and the
 * other C0 controls; the phone only ever sends a sanitized file base name.
 */
// eslint-disable-next-line no-control-regex
const ALT_FORBIDDEN_RE = /[[\]\\<>\u0000-\u001f\u007f\u2028\u2029]/u;

export function isValidEmbedImageSrc(src: string): boolean {
  return EMBED_IMAGE_SRC_RE.test(src);
}

export function isValidEmbedImageAlt(alt: string): boolean {
  return alt.length <= EMBED_IMAGE_ALT_MAX && !ALT_FORBIDDEN_RE.test(alt);
}

export interface ImageEmbedArgs {
  src: string;
  alt: string;
  /**
   * The phone's `AnchorHint`: the selected passage, and the JS-string index of
   * its START (`selectionToAnchor`'s convention).
   */
  after?: { quote: string; spliceByteOffset: number };
}

export type ImageEmbedPlan =
  | { ok: true; content: string }
  | { ok: false; code: "anchor_not_found" };

export function planImageEmbed(content: string, args: ImageEmbedArgs): ImageEmbedPlan {
  // Pre-validated by the route's parser; asserted here so the builder is
  // incapable of emitting anything but an image link, whoever calls it.
  if (!isValidEmbedImageSrc(args.src)) {
    throw new Error("planImageEmbed: src is not an images/ upload path");
  }
  if (!isValidEmbedImageAlt(args.alt)) {
    throw new Error("planImageEmbed: alt contains forbidden characters or is too long");
  }
  const imageLine = `![${args.alt}](${args.src})`;

  let at: number;
  if (args.after === undefined) {
    at = content.length;
  } else {
    const regions = realCommentRegions(content);
    const end = resolveQuoteEnd(content, args.after, regions);
    if (end === null) return { ok: false, code: "anchor_not_found" };
    at = insertionPoint(content, end, regions);
  }
  return { ok: true, content: spliceImageBlock(content, at, imageLine) };
}

// ---------------------------------------------------------------------------
// Anchor resolution
// ---------------------------------------------------------------------------

/**
 * The html-comment regions that are genuinely comments in the rendered
 * document: `findCommentRegions` intersected with the html nodes markdown
 * parses (the same rule as strip-markers.ts `hiddenCommentSpans`). A `<!--`
 * inside a code span or fence is text, not the start of a region.
 */
function realCommentRegions(content: string): CommentRegion[] {
  return intersectSpans(findCommentRegions(content), htmlNodeRanges(content));
}

/**
 * The JS-string index just past the quote, or null when the quote is not
 * VERBATIM at `spliceByteOffset` (the phone's selection START), or starts
 * inside a real comment region. Strict on purpose: no nearest-occurrence and
 * no partial match — a repeated passage must never take the image to a copy
 * the phone did not select.
 */
function resolveQuoteEnd(
  content: string,
  after: { quote: string; spliceByteOffset: number },
  regions: CommentRegion[]
): number | null {
  const { quote, spliceByteOffset: off } = after;
  if (quote.trim() === "") return null;
  // `startsWith` clamps a negative position to 0 and truncates a fraction.
  if (!Number.isInteger(off) || off < 0) return null;
  if (!content.startsWith(quote, off)) return null;
  if (regions.some((r) => off >= r.start && off < r.end)) return null;
  return off + quote.length;
}

/**
 * Every index at which `planImageEmbed` would accept `quote` as its `after`
 * anchor — the occurrences that do not start inside a real comment region.
 * The phone re-derives a stale selection against fresh content with this
 * (web `rebaseEmbedAnchor`), so client and server count copies by ONE rule: a
 * commented passage's quote also sits verbatim in its marker's envelope, and
 * that copy is not a place the image can go (#478 verify r2).
 */
export function embedAnchorStarts(content: string, quote: string): number[] {
  if (quote.trim() === "") return [];
  const regions = realCommentRegions(content);
  const starts: number[] = [];
  for (let at = content.indexOf(quote); at !== -1; at = content.indexOf(quote, at + 1)) {
    if (!regions.some((r) => at >= r.start && at < r.end)) starts.push(at);
  }
  return starts;
}

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------

interface Span {
  type: string;
  start: number;
  end: number;
}

/** Same frontmatter rule the render surfaces use (see strip-markers.ts). */
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/u;

/** An ATX heading line: up to three spaces, 1–6 `#`, then space/tab or end. */
const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;

/**
 * The document's top-level blocks with raw-content offsets, parsed the way
 * the render surfaces parse (mdast + gfm, frontmatter excluded and returned as
 * its own span). Code blocks, lists, tables and multi-line HTML comments are
 * the parser's answer, never a line-shape guess.
 */
function rootSpans(content: string): Span[] {
  const fm = FRONTMATTER_RE.exec(content);
  const shift = fm === null ? 0 : fm[0].length;
  const out: Span[] = fm === null ? [] : [{ type: "frontmatter", start: 0, end: shift }];
  const tree = fromMarkdown(content.slice(shift), {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  for (const node of tree.children) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (typeof start !== "number" || typeof end !== "number") continue;
    out.push({ type: node.type, start: start + shift, end: end + shift });
  }
  return out;
}

function lineStartAt(content: string, pos: number): number {
  return pos === 0 ? 0 : content.lastIndexOf("\n", pos - 1) + 1;
}

/** Index of the line break ending the line that holds `pos`, or content.length. */
function lineEndAt(content: string, pos: number): number {
  const nl = content.indexOf("\n", pos);
  return nl === -1 ? content.length : nl;
}

/** The start of the line after the one holding `pos`, or EOF. */
function nextLineStart(content: string, pos: number): number {
  const le = lineEndAt(content, pos);
  return le === content.length ? le : le + 1;
}

function isBlankLine(content: string, lineStart: number): boolean {
  return content.slice(lineStart, lineEndAt(content, lineStart)).trim() === "";
}

function insideComment(regions: CommentRegion[], pos: number): CommentRegion | undefined {
  return regions.find((r) => pos > r.start && pos < r.end);
}

function insertionPoint(content: string, quoteEnd: number, regions: CommentRegion[]): number {
  let pos = quoteEnd;
  // A quote ending inside a comment (its tail crossed a marker) continues
  // from the comment's end: nothing is ever placed inside an envelope.
  const inComment = insideComment(regions, pos);
  if (inComment !== undefined) pos = inComment.end;

  const spans = rootSpans(content);
  // A quote that ends with its line break leaves `pos` at the START of the
  // next line. When a top-level block begins exactly there (a fence or a
  // heading that interrupts a paragraph), that line start IS the boundary
  // after the quoted block.
  if (pos > 0 && content[pos - 1] === "\n" && spans.some((s) => s.start === pos)) {
    return pastMarkerLines(content, regions, pos);
  }
  const holder = spans.find((s) => s.start < pos && pos <= s.end);

  if (holder !== undefined && (holder.type === "code" || holder.type === "frontmatter")) {
    // After the closing fence line (EOF for an unclosed fence, whose block
    // runs to the end of the document).
    return pastMarkerLines(content, regions, nextLineStart(content, holder.end));
  }
  if (holder !== undefined && holder.type === "heading") {
    const ls = lineStartAt(content, pos);
    const line = content.slice(ls, lineEndAt(content, ls)).replace(/\r$/, "");
    if (ATX_HEADING_RE.test(line)) return pastMarkerLines(content, regions, nextLineStart(content, pos));
  }

  // The next blank line at or after `pos` that sits between top-level blocks:
  // not inside a comment (a multi-line marker), and not strictly inside a
  // block (a fence's blank lines, a loose list's gaps).
  let ls = lineStartAt(content, pos);
  while (ls < content.length) {
    const within =
      insideComment(regions, ls) !== undefined ||
      spans.some((s) => s.start < ls && ls < s.end);
    if (!within && isBlankLine(content, ls)) return ls;
    const le = lineEndAt(content, ls);
    if (le === content.length) break;
    ls = le + 1;
  }
  return content.length;
}

/**
 * From a line start, step over every following line that is WHOLLY a comment
 * (an own-line marker envelope, single- or multi-line). A marker line directly
 * after a block belongs to that block — it anchors the prose above it — so
 * the image goes after it, never between the block and its marker. The same
 * rule the blank-line scan applies by skipping comment regions.
 */
function pastMarkerLines(content: string, regions: CommentRegion[], at: number): number {
  let pos = at;
  while (pos < content.length) {
    const region = regions.find((r) => r.start === pos);
    if (region === undefined) break;
    const end = region.end;
    if (end === content.length) return end;
    if (content[end] === "\n") {
      pos = end + 1;
    } else if (content[end] === "\r" && content[end + 1] === "\n") {
      pos = end + 2;
    } else {
      break; // prose follows the comment on its line: not an own-line marker
    }
  }
  return pos;
}

// ---------------------------------------------------------------------------
// Spacing
// ---------------------------------------------------------------------------

/**
 * Insert `imageLine` at `at` (a line start, or EOF) with a blank line on each
 * side, adding only the line breaks that are not already there. Line breaks
 * follow the document's own convention (CRLF when its first line ends so).
 */
function spliceImageBlock(content: string, at: number, imageLine: string): string {
  const firstNl = content.indexOf("\n");
  const nl = firstNl > 0 && content[firstNl - 1] === "\r" ? "\r\n" : "\n";

  let before = "";
  if (at > 0) {
    if (content[at - 1] !== "\n") {
      // EOF of a document with no final newline: finish its last line first,
      // then the blank line unless that last line already is one.
      before += nl;
      if (!isBlankLine(content, lineStartAt(content, at))) before += nl;
    } else if (!isBlankLine(content, lineStartAt(content, at - 1))) {
      before += nl;
    }
  }

  let afterText = nl;
  if (at < content.length && !isBlankLine(content, at)) afterText += nl;

  return content.slice(0, at) + before + imageLine + afterText + content.slice(at);
}
