// #1456 (one-model editor U3.1), final fix round: the minimal changed span of
// a block a Suggest-mode region rewrites.
//
// A block whose source holds bytes the fine anchor's estimate cannot count
// (`anchorsByChangedSpan`, pm-suggest-payload.ts) or one accepted by arm 3
// (`reprojected`) used to be suggested as a WHOLE-BLOCK replace. A whole-block
// quote orphans a second suggestion in the same block, is refused by the host
// when the block holds a marker envelope, and is not painted. Instead the new
// block bytes R (written as an Edit save would write them) are diffed against
// the block's source slice B by longest common prefix and suffix, and the two
// cut points are SNAPPED outward so neither falls inside a source token (a
// comment region, an inline HTML token, a code span, an autolink, a link's
// `](dest "title")` tail, an image, a character reference, a backslash
// escape, a delimiter run, a CRLF pair or line prefix, a surrogate pair).
// Snapping moves the same bytes from the common prefix/suffix into both the
// old and the new middle, so `P + newMid + X === R` still holds and accepting
// the quote yields exactly R.
//
// Pure: no PM, no view; offsets are JS-string indices into B.
import type { Nodes } from "mdast";
import { findCommentRegions, type CommentRegion } from "@draftmesh/contracts";

import { parseBlockMdast } from "./pm-mdast";

/** A half-open [start, end) range of B no cut may fall strictly inside. */
interface Atom {
  start: number;
  end: number;
}

const ESCAPE_RE = /\\[!-/:-@[-`{-~]/g;
const CHAR_REF_RE = /&(?:#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g;
const DELIMITER_RUN_RE = /\*{2,}|_{2,}|~{2,}|`{2,}/g;
/** A line ending plus the container syntax at the next line's start (`> `, indentation). */
const LINE_BREAK_RE = /(?:\r\n|\r|\n)[ \t>]*/g;

function offsetsOf(node: Nodes): Atom | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? null : { start, end };
}

function addRegex(atoms: Atom[], text: string, base: number, re: RegExp): void {
  re.lastIndex = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m[0].length > 1) atoms.push({ start: base + m.index, end: base + m.index + m[0].length });
    if (m[0].length === 0) re.lastIndex++;
  }
}

/** The opening and closing syntax of a node with children: `[start, firstChild)` and `[lastChild, end)`; the whole node when it has none. */
function addFrame(atoms: Atom[], node: Nodes, own: Atom): void {
  const kids = "children" in node ? (node.children as Nodes[]) : [];
  const first = kids.length > 0 ? offsetsOf(kids[0]!) : null;
  const last = kids.length > 0 ? offsetsOf(kids[kids.length - 1]!) : null;
  if (first === null || last === null) {
    atoms.push(own);
    return;
  }
  if (first.start > own.start) atoms.push({ start: own.start, end: first.start });
  if (own.end > last.end) atoms.push({ start: last.end, end: own.end });
}

function visit(node: Nodes, slice: string, atoms: Atom[]): void {
  const own = offsetsOf(node);
  if (own !== null) {
    switch (node.type) {
      case "inlineCode":
      case "html":
      case "image":
      case "imageReference":
      case "linkReference":
      case "footnoteReference":
      case "break":
        atoms.push(own);
        return;
      case "link": {
        const first = node.children[0] !== undefined ? offsetsOf(node.children[0]) : null;
        // An angle autolink (`<https://x>`) or a literal one (its text IS its bytes).
        if (slice.charAt(own.start) === "<" || (first !== null && first.start === own.start)) {
          atoms.push(own);
          return;
        }
        addFrame(atoms, node, own);
        break;
      }
      case "strong":
      case "emphasis":
      case "delete":
        addFrame(atoms, node, own);
        break;
      case "text":
        addRegex(atoms, slice.slice(own.start, own.end), own.start, ESCAPE_RE);
        addRegex(atoms, slice.slice(own.start, own.end), own.start, CHAR_REF_RE);
        return;
      case "heading": {
        addFrame(atoms, node, own);
        break;
      }
      case "listItem": {
        const kids = node.children;
        const first = kids[0] !== undefined ? offsetsOf(kids[0]) : null;
        if (first !== null && first.start > own.start) atoms.push({ start: own.start, end: first.start });
        break;
      }
      default:
        break;
    }
  }
  if ("children" in node) for (const child of node.children as Nodes[]) visit(child, slice, atoms);
}

/**
 * The token ranges of block slice `slice`, merged where they overlap (two
 * ranges that only touch stay apart: a cut at their shared edge is allowed).
 */
export function tokenAtoms(slice: string): Atom[] {
  const atoms: Atom[] = [];
  for (const r of findCommentRegions(slice)) atoms.push({ start: r.start, end: r.end });
  try {
    visit(parseBlockMdast(slice) as Nodes, slice, atoms);
  } catch {
    // The byte-level atoms below still hold.
  }
  addRegex(atoms, slice, 0, DELIMITER_RUN_RE);
  addRegex(atoms, slice, 0, LINE_BREAK_RE);
  addRegex(atoms, slice, 0, CHAR_REF_RE);
  for (let i = 0; i + 1 < slice.length; i++) {
    const c = slice.charCodeAt(i);
    const d = slice.charCodeAt(i + 1);
    if (c >= 0xd800 && c <= 0xdbff && d >= 0xdc00 && d <= 0xdfff) atoms.push({ start: i, end: i + 2 });
  }
  atoms.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Atom[] = [];
  for (const atom of atoms) {
    if (atom.end <= atom.start) continue;
    const last = merged[merged.length - 1];
    if (last !== undefined && atom.start < last.end) last.end = Math.max(last.end, atom.end);
    else merged.push({ ...atom });
  }
  return merged;
}

/** The atom `cut` falls strictly inside, or null. */
function atomAround(atoms: readonly Atom[], cut: number): Atom | null {
  let lo = 0;
  let hi = atoms.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const atom = atoms[mid]!;
    if (cut <= atom.start) hi = mid - 1;
    else if (cut >= atom.end) lo = mid + 1;
    else return atom;
  }
  return null;
}

/** `cut` moved left (or right) out of any token it falls inside. */
export function snapCut(atoms: readonly Atom[], cut: number, direction: "left" | "right"): number {
  const atom = atomAround(atoms, cut);
  if (atom === null) return cut;
  return direction === "left" ? atom.start : atom.end;
}

/** The changed span of B → R: `B = B[0, start) + B[start, end) + B[end)`, `R = B[0, start) + R[start, newEnd) + B[end)`. */
export interface ChangedSpan {
  start: number;
  /** Exclusive, in B. */
  end: number;
  /** Exclusive, in R. */
  newEnd: number;
}

/**
 * The longest-common-prefix/suffix diff of `before` against `after`, its cut
 * points snapped out of `before`'s tokens. The prefix and suffix never
 * overlap in either string. Null when the two are equal.
 */
export function minimalChangedSpan(before: string, after: string, atoms: readonly Atom[]): ChangedSpan | null {
  if (before === after) return null;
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
  let start = prefix;
  let end = before.length - suffix;
  // Snap until stable: moving one cut can never put the other inside a token,
  // but a cut that lands on another atom's interior is moved again.
  for (;;) {
    const s = snapCut(atoms, start, "left");
    const e = snapCut(atoms, end, "right");
    if (s === start && e === end) break;
    start = s;
    end = e;
  }
  return { start, end, newEnd: after.length - (before.length - end) };
}

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * Where line `at`'s own content starts in `slice`: past its container prefix
 * (`> `, a list marker, a heading's `#`s, indentation). An insert's context
 * never reaches back across it, so the quote is the line's text, not its syntax.
 */
function lineContentStart(slice: string, at: number): number {
  let lineStart = at;
  while (lineStart > 0 && slice.charCodeAt(lineStart - 1) !== 0x0a && slice.charCodeAt(lineStart - 1) !== 0x0d) lineStart--;
  const prefix = /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])|#{1,6}(?=[ \t]))?[ \t]*)*/.exec(slice.slice(lineStart, at));
  return lineStart + (prefix?.[0].length ?? 0);
}

/**
 * One word further out from cut `at` (`left`: back over whitespace, then over
 * the word before; `right`: the same forward), snapped out of any token. `at`
 * itself when there is no room, or when the step would take in part of a
 * comment region (an envelope is never quoted).
 */
export function growWord(
  slice: string,
  at: number,
  direction: "left" | "right",
  atoms: readonly Atom[],
  comments: readonly CommentRegion[]
): number {
  let cut = at;
  if (direction === "left") {
    const floor = Math.max(0, ...comments.filter((r) => r.end <= at).map((r) => r.end));
    while (cut > floor && isSpace(slice.charCodeAt(cut - 1))) cut--;
    while (cut > floor && !isSpace(slice.charCodeAt(cut - 1))) cut--;
  } else {
    const ceiling = Math.min(slice.length, ...comments.filter((r) => r.start >= at).map((r) => r.start));
    while (cut < ceiling && isSpace(slice.charCodeAt(cut))) cut++;
    while (cut < ceiling && !isSpace(slice.charCodeAt(cut))) cut++;
  }
  cut = snapCut(atoms, cut, direction);
  const [from, to] = direction === "left" ? [cut, at] : [at, cut];
  return comments.some((r) => r.start < to && r.end > from) ? at : cut;
}

/** Maximum width an insert's context word may reach before it is cut (then snapped out of any token). */
const CONTEXT_MAX_CHARS = 64;

/**
 * A pure insert at `at` (B-relative) has nothing to quote; give it the word
 * (or token) before it on the same line as context, else the one after it.
 * The word is the run of non-whitespace (with any whitespace between it and
 * `at`), never crossing a comment region, the line's container prefix or
 * `CONTEXT_MAX_CHARS`, then snapped out of any token. Null when neither side
 * has anything to quote.
 */
export function insertContext(
  slice: string,
  at: number,
  atoms: readonly Atom[],
  comments: readonly CommentRegion[]
): { side: "before" | "after"; start: number; end: number } | null {
  // Backward.
  const floor = Math.max(
    lineContentStart(slice, at),
    at - CONTEXT_MAX_CHARS,
    ...comments.filter((r) => r.end <= at).map((r) => r.end)
  );
  let start = at;
  while (start > floor && isSpace(slice.charCodeAt(start - 1))) start--;
  while (start > floor && !isSpace(slice.charCodeAt(start - 1))) start--;
  if (start < at) {
    const snapped = snapCut(atoms, start, "left");
    if (!comments.some((r) => r.start < at && r.end > snapped)) return { side: "before", start: snapped, end: at };
  }
  // Forward.
  const ceiling = Math.min(slice.length, at + CONTEXT_MAX_CHARS, ...comments.filter((r) => r.start >= at).map((r) => r.start));
  let end = at;
  while (end < ceiling && isSpace(slice.charCodeAt(end))) end++;
  while (end < ceiling && !isSpace(slice.charCodeAt(end))) end++;
  if (end > at) {
    const snapped = snapCut(atoms, end, "right");
    if (!comments.some((r) => r.start < snapped && r.end > at)) return { side: "after", start: at, end: snapped };
  }
  return null;
}
