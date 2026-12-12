// One-model editor, unit U6 (#1462, spec specs/one-model-editor-design.md D8):
// node spans for the live document, read off the PARSE, never the live doc.
//
// A PM position maps to a source offset through the original block's own
// mdast parse, paired with its PM node by the U1 span builder (`spanBlock`):
//
//   - the live top-level child i is index-aligned with `parse.doc.child(i)`
//     (Suggest cannot change block structure; Edit maps through
//     pm-edit-anchor-align.ts first), so the live textblock at ordinal n
//     among its top block's textblocks pairs with the original's n-th;
//   - the live textblock's REAL sequence (its text without pending
//     `suggestIns`, `suggestDel` text counted as the original text it is,
//     atoms as type + raw bytes) must equal the original's, or nothing maps
//     (content edited and moved, or unpairable);
//   - k real units before the position name an original mdast leaf: inside a
//     text leaf the offset is the leaf's start plus a VERIFIED alignment of
//     its value with its source bytes (`alignLeafOffset`); at a leaf boundary
//     it is the preceding leaf's end (before a closing `**`); right after a
//     hard break it is the next text leaf's start (#668, past the
//     continuation prefix); with nothing before it, the textblock's content
//     start (`textblockSourceSpan`, #630).
//
// Nothing here runs per keystroke: the pairing is one `parseBlockMdast` of the
// original block's slice plus `spanBlock`, made on first ask and held per
// original node, and a position is mapped only when a flush or an anchor asks.
// No span attribute is ever put on the live doc (`buildPmWithSpans` stays a
// test oracle). The top-level LCS (pm-lcs.ts `alignBlocks`) stays for the
// serializer.
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Nodes, PhrasingContent } from "mdast";
import { findCommentRegions, type CommentRegion } from "@draftmesh/contracts";

import { textblockContentSpans, type ParseResult, type PmBlockRange, type TextblockSpan } from "./md-to-pm";
import { inlineLeaves, leafRangesOf, type Leaf, type SourceSpan, spanBlock } from "./mdast-to-pm";
import { codeBlockAttrsOf } from "./pm-code-block";
import { parseBlockMdast } from "./pm-mdast";

// -- The original block's pairing with its slice (moved from pm-splice.ts) -----

export interface Pairing {
  slice: string;
  spans: WeakMap<PMNode, SourceSpan>;
  pairs: WeakMap<PMNode, Nodes>;
}

/** Per original node: O is immutable and always paired against the same slice, so its parse and pairing are computed once. */
const pairingCache = new WeakMap<PMNode, Pairing | null>();

function isMarkerOnlyParagraph(node: PMNode): boolean {
  if (node.type.name !== "paragraph" || node.childCount === 0) return false;
  let only = true;
  node.forEach((child) => {
    if (child.type.name !== "markerChip") only = false;
  });
  return only;
}

/**
 * The original top-level node's pairing with its slice: the span of every
 * node (slice-relative) and the mdast node every block-level node, list item
 * and table cell was converted from. A marker-only paragraph (a standalone
 * marker block) has no mdast paragraph; its chips take the slice's comment
 * regions in order, and the counts must agree. Null when the slice does not
 * pair (a leading byte-order mark, a parse of more than one block, a builder
 * mismatch).
 */
export function blockPairing(original: PMNode, slice: string): Pairing | null {
  const cached = pairingCache.get(original);
  if (cached !== undefined && (cached === null || cached.slice === slice)) return cached;
  let pairing: Pairing | null = null;
  if (isMarkerOnlyParagraph(original)) {
    const regions = findCommentRegions(slice);
    if (regions.length === original.childCount) {
      const spans = new WeakMap<PMNode, SourceSpan>();
      spans.set(original, { from: 0, to: slice.length });
      original.forEach((chip, _offset, index) => spans.set(chip, { from: regions[index]!.start, to: regions[index]!.end }));
      pairing = { slice, spans, pairs: new WeakMap() };
    }
  } else if (slice.charCodeAt(0) !== 0xfeff) {
    // micromark drops a leading byte-order mark and reports offsets in the
    // stripped string; such a block is an island anyway.
    try {
      const root = parseBlockMdast(slice);
      if (root.children.length === 1) {
        const spans = new WeakMap<PMNode, SourceSpan>();
        const pairs = new WeakMap<PMNode, Nodes>();
        spanBlock(original, root.children[0]!, { from: 0, to: slice.length }, 0, slice, spans, pairs);
        pairing = { slice, spans, pairs };
      }
    } catch {
      pairing = null;
    }
  }
  pairingCache.set(original, pairing);
  return pairing;
}

// -- Locating a PM position in the top-level / textblock structure ------------

export interface TopLevelHit {
  node: PMNode;
  /** Absolute PM position AT the node (content starts at pos + 1). */
  pos: number;
  index: number;
}

export interface TextblockHit {
  node: PMNode;
  /** Absolute PM position AT the textblock node. */
  pos: number;
}

/** Which top-level `doc.child(i)` contains `pos` (boundary-inclusive), plus its own start position. */
export function findTopLevelBlock(doc: PMNode, pos: number): TopLevelHit | null {
  let running = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    const start = running;
    const end = running + child.nodeSize;
    if (pos >= start && pos <= end) return { node: child, pos: start, index: i };
    running = end;
  }
  return null;
}

/** The innermost textblock (paragraph/heading/a listItem's paragraph/a cell's/...) containing `target`, recursing into containers — mirrors pm-suggest-regions.ts's `scanContainer` traversal. */
export function findTextblockWithin(node: PMNode, nodePos: number, target: number): TextblockHit | null {
  if (node.isTextblock) {
    if (target >= nodePos && target <= nodePos + node.nodeSize) return { node, pos: nodePos };
    return null;
  }
  let running = nodePos + 1;
  let found: TextblockHit | null = null;
  node.content.forEach((child) => {
    if (found !== null) return;
    const start = running;
    const end = running + child.nodeSize;
    if (target >= start && target <= end) found = findTextblockWithin(child, start, target);
    running = end;
  });
  return found;
}

/** Absolute positions of every textblock of top-level node `top` at `topPos`, in document order (the top node itself when it is one). */
function textblockPositionsOf(top: PMNode, topPos: number): number[] {
  const out: number[] = [];
  if (top.isTextblock) {
    out.push(topPos);
    return out;
  }
  top.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    out.push(topPos + 1 + pos);
    return false;
  });
  return out;
}

/** The `ordinal`-th textblock of `top` (document order), or null. */
function nthTextblock(top: PMNode, ordinal: number): PMNode | null {
  if (top.isTextblock) return ordinal === 0 ? top : null;
  let seen = 0;
  let found: PMNode | null = null;
  top.descendants((node) => {
    if (found !== null) return false;
    if (!node.isTextblock) return true;
    if (seen++ === ordinal) found = node;
    return false;
  });
  return found;
}

// -- The textblock content start (#630; moved from pm-suggest-payload.ts) ------

/**
 * #630: per ParseResult (immutable, see md-to-pm.ts's #498 memo), each
 * block's `textblockContentSpans`, keyed by the block's `from` — a selection
 * drag maps both endpoints on every change, and the spans only depend on the
 * block's bytes.
 */
const textblockSpansByParse = new WeakMap<ParseResult, Map<number, Array<TextblockSpan | null> | null>>();

function blockTextblockSpans(parse: ParseResult, block: PmBlockRange): Array<TextblockSpan | null> | null {
  let byBlock = textblockSpansByParse.get(parse);
  if (byBlock === undefined) {
    byBlock = new Map();
    textblockSpansByParse.set(parse, byBlock);
  }
  if (!byBlock.has(block.from)) {
    byBlock.set(block.from, textblockContentSpans(parse.source.slice(block.from, block.to)));
  }
  return byBlock.get(block.from) ?? null;
}

/**
 * Issue #630: the absolute source span holding textblock `tb`'s own inline
 * content. A top-level paragraph's is its whole block. Any other textblock (a
 * list item's or a blockquote's paragraph, a heading, a cell) starts behind
 * syntax no leaf holds — `> `, `- `, `1. `, a continuation indent, `# ` — so
 * its span comes from the parser: the Nth textblock of the top-level node is
 * the Nth of `textblockContentSpans`. When the two don't line up (never for a
 * parse's own doc; a defensive case for the live Editing doc) this keeps the
 * whole block. A heading's starts at its first inline, not at the `#` the
 * pairing's heading span starts on.
 */
export function textblockSourceSpan(top: TopLevelHit, tb: TextblockHit, block: PmBlockRange, parse: ParseResult): SourceSpan {
  const whole: SourceSpan = { from: block.from, to: block.to };
  if (tb.pos === top.pos && tb.node.type.name === "paragraph") return whole;
  const textblockPositions = textblockPositionsOf(top.node, top.pos);
  const ordinal = textblockPositions.indexOf(tb.pos);
  const spans = blockTextblockSpans(parse, block);
  if (ordinal === -1 || spans === null || spans.length !== textblockPositions.length) return whole;
  const span = spans[ordinal];
  return span == null ? whole : { from: block.from + span.from, to: block.from + span.to };
}

// -- Leaves of an original textblock ------------------------------------------

export interface LeafSpans {
  /** The original textblock. */
  tb: PMNode;
  /** Its mdast leaves in conversion order, ABSOLUTE source offsets. */
  leaves: Leaf[];
  /** Per inline child of `tb`, the [first, last] leaf indices it was built from. */
  ranges: Array<{ first: number; last: number }>;
}

const leafSpansCache = new WeakMap<PMNode, { from: number; value: LeafSpans | null }>();

/**
 * The `textblockOrdinal`-th textblock of `parse.doc.child(blockIndex)` with the
 * absolute span of every mdast leaf it was built from, or null when the block
 * is not an editable projected block, the textblock does not exist, or the
 * block does not pair with its slice. A marker-only paragraph's leaves are
 * its chips' comment regions.
 */
export function leafSpansOf(parse: ParseResult, blockIndex: number, textblockOrdinal: number): LeafSpans | null {
  const block = parse.blocks[blockIndex];
  if (block === undefined || !block.editable || blockIndex >= parse.doc.childCount) return null;
  const original = parse.doc.child(blockIndex);
  const tb = nthTextblock(original, textblockOrdinal);
  if (tb === null) return null;
  const cached = leafSpansCache.get(tb);
  if (cached !== undefined && cached.from === block.from) return cached.value;
  let value: LeafSpans | null = null;
  const pairing = blockPairing(original, parse.source.slice(block.from, block.to));
  if (pairing !== null) {
    try {
      value = leavesOfPaired(tb, pairing, block.from);
    } catch {
      value = null;
    }
  }
  leafSpansCache.set(tb, { from: block.from, value });
  return value;
}

function leavesOfPaired(tb: PMNode, pairing: Pairing, base: number): LeafSpans | null {
  const md = pairing.pairs.get(tb);
  let leaves: Leaf[];
  // `html` first: once `"children" in md` has narrowed to the parent node
  // types, `Html` (a literal) is no longer in the union.
  if (md !== undefined && md.type !== "html" && "children" in md) {
    leaves = inlineLeaves(md.children as PhrasingContent[], base, []);
  } else if (isMarkerOnlyParagraph(tb)) {
    // A marker-only paragraph (top level, or a list item's flow `html`): its
    // chips' own spans, recorded by the pairing.
    leaves = [];
    let ok = true;
    tb.forEach((chip) => {
      const span = pairing.spans.get(chip);
      if (span === undefined) ok = false;
      else leaves.push({ textLength: null, from: base + span.from, to: base + span.to, top: leaves.length });
    });
    if (!ok) return null;
  } else {
    return null;
  }
  return { tb, leaves, ranges: leafRangesOf(tb, leaves) };
}

// -- Delimited inline nodes' content extents -----------------------------------

/** A delimited inline node's absolute source extents: its content (`from`/`to`) and its whole node, delimiters included (`outerFrom`/`outerTo`). */
interface DelimitedExtent extends SourceSpan {
  outerFrom: number;
  outerTo: number;
}

const delimitedCache = new WeakMap<PMNode, { from: number; value: DelimitedExtent[] | null }>();

/**
 * The absolute source extents of the CONTENT of every delimited inline node of
 * the original textblock (`strong`, `emphasis`, `delete`, link text, inline
 * code): from its first child's start to its last child's end, or for inline
 * code inside its fences (and pad), each with its whole node's extent. A node
 * whose content extent is its whole extent (a literal autolink) has no
 * delimiters and is left out. Null when the block does not pair.
 */
function delimitedContentExtents(parse: ParseResult, blockIndex: number, ordinal: number): DelimitedExtent[] | null {
  const block = parse.blocks[blockIndex];
  if (block === undefined || !block.editable || blockIndex >= parse.doc.childCount) return null;
  const original = parse.doc.child(blockIndex);
  const tb = nthTextblock(original, ordinal);
  if (tb === null) return null;
  const cached = delimitedCache.get(tb);
  if (cached !== undefined && cached.from === block.from) return cached.value;
  let value: DelimitedExtent[] | null = null;
  const pairing = blockPairing(original, parse.source.slice(block.from, block.to));
  const md = pairing?.pairs.get(tb);
  if (md !== undefined && md.type !== "html" && "children" in md) {
    const role = tb.type.spec["tableRole"];
    const cell = role === "cell" || role === "header_cell";
    const out: DelimitedExtent[] = [];
    const walk = (nodes: readonly PhrasingContent[]): void => {
      for (const node of nodes) {
        const nodeFrom = node.position?.start.offset;
        const nodeTo = node.position?.end.offset;
        if (nodeFrom === undefined || nodeTo === undefined) continue;
        let content: SourceSpan | null = null;
        if (node.type === "inlineCode") {
          const slice = pairing!.slice.slice(nodeFrom, nodeTo);
          const from = alignCodeLeafOffset(node.value, slice, 0, cell);
          const to = alignCodeLeafOffset(node.value, slice, node.value.length, cell);
          if (from !== null && to !== null) content = { from: nodeFrom + from, to: nodeFrom + to };
        } else if (node.type === "strong" || node.type === "emphasis" || node.type === "delete" || node.type === "link") {
          const first = node.children[0]?.position?.start.offset;
          const last = node.children[node.children.length - 1]?.position?.end.offset;
          if (first !== undefined && last !== undefined) content = { from: first, to: last };
          walk(node.children);
        }
        if (content !== null && content.from < content.to && (content.from > nodeFrom || content.to < nodeTo)) {
          out.push({
            from: block.from + content.from,
            to: block.from + content.to,
            outerFrom: block.from + nodeFrom,
            outerTo: block.from + nodeTo,
          });
        }
      }
    };
    try {
      walk(md.children as PhrasingContent[]);
      value = out;
    } catch {
      value = null;
    }
  }
  delimitedCache.set(tb, { from: block.from, value });
  return value;
}

/**
 * #1462/#1482: how source range [start, end) — a fine quote of the region
 * whose start is PM position `pos` (a deletion or replacement; empty for a
 * pure insertion at `start`) — meets the delimited inline nodes of that
 * textblock (emphasis, strong, strikethrough, link text, inline code):
 *
 * - `"covers"`: it covers some node's whole content (nested pairs emptied
 *   together included). Deleting it leaves the delimiters as literal text
 *   (`Some **** and more.`).
 * - `"edge"`: it lies inside some node's content and starts at its content
 *   start or ends at its content end. Whether the delimiters still flank what
 *   remains (`**bold **` does not) is for the caller to check.
 * - `"flank"` (#1482): it lies outside a node and ends where the node's
 *   opening delimiter starts or starts where its closing delimiter ends, so
 *   it changes the character beside a delimiter run. Under CommonMark's
 *   left/right-flanking rules that can stop the run opening or closing
 *   (`word _em_` without its space: `_` is intraword, `*` is not affected
 *   the same way). Whether it does is for the caller to check, by reparsing.
 * - null: none of these.
 *
 * Read off the original block's mdast pairing, never off the bytes around the
 * offset.
 */
export function delimitedDeleteTouch(
  doc: PMNode,
  pos: number,
  parse: ParseResult,
  start: number,
  end: number
): "covers" | "edge" | "flank" | null {
  const top = findTopLevelBlock(doc, pos);
  if (top === null) return null;
  const tb = findTextblockWithin(top.node, top.pos, pos);
  if (tb === null) return null;
  const ordinal = textblockPositionsOf(top.node, top.pos).indexOf(tb.pos);
  if (ordinal === -1) return null;
  const extents = delimitedContentExtents(parse, top.index, ordinal);
  if (extents === null) return null;
  if (start < end && extents.some((c) => start <= c.from && c.to <= end)) return "covers";
  if (extents.some((c) => c.from <= start && end <= c.to && (start === c.from || end === c.to))) return "edge";
  if (extents.some((c) => end === c.outerFrom || start === c.outerTo)) return "flank";
  return null;
}

// -- The real sequence (the guard) --------------------------------------------

/** True when `node` is a text node carrying `suggestIns` (a pending insertion, never in the source). */
export function isPendingIns(node: PMNode, insName: string): boolean {
  return node.isText && node.marks.some((m) => m.type.name === insName);
}

/**
 * The verbatim SOURCE text a leaf contributes, or null when it contributes
 * none (a pending `suggestIns` text node, or an atom with no raw bytes).
 * `markerChip`'s, `image`'s and `htmlInline`'s `rawText` and `hardBreak`'s
 * `mdRaw` are exact source spans.
 */
export function searchableText(node: PMNode, insName: string): string | null {
  if (node.isText) return isPendingIns(node, insName) ? null : node.text ?? "";
  if (node.type.name === "markerChip" || node.type.name === "image" || node.type.name === "htmlInline") {
    const rawText = node.attrs["rawText"];
    return typeof rawText === "string" ? rawText : "";
  }
  if (node.type.name === "hardBreak") {
    const mdRaw = node.attrs["mdRaw"];
    return typeof mdRaw === "string" ? mdRaw : "\\\n";
  }
  return null;
}

type Unit = string | { atom: string; raw: string | null };

/** A textblock's real sequence: text runs (pending ins dropped, merged), atoms as type + raw bytes. */
function realSequence(tb: PMNode, insName: string): Unit[] {
  const out: Unit[] = [];
  tb.forEach((child) => {
    if (child.isText) {
      if (isPendingIns(child, insName)) return;
      const text = child.text ?? "";
      if (text === "") return;
      const last = out[out.length - 1];
      if (typeof last === "string") out[out.length - 1] = last + text;
      else out.push(text);
      return;
    }
    out.push({ atom: child.type.name, raw: searchableText(child, insName) });
  });
  return out;
}

function sameSequence(a: readonly Unit[], b: readonly Unit[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (typeof x === "string" || typeof y === "string") {
      if (x !== y) return false;
    } else if (x.atom !== y.atom || x.raw !== y.raw) {
      return false;
    }
  }
  return true;
}

// -- Leaf alignment -----------------------------------------------------------

function isAsciiPunctuation(ch: string): boolean {
  return /^[!-/:-@[-`{-~]$/.test(ch);
}

/**
 * The offset, inside a text leaf's source bytes `slice`, at which value unit
 * `local` begins (`local === value.length` gives the end), or null when the
 * two cannot be aligned exactly. `value` is the leaf's text as mdast gives
 * it. Identity when the bytes are the value (in a table cell, the value with
 * every `|` written `\|`). Otherwise a two-pointer walk VERIFIED to the end of
 * both strings that accounts only for a backslash before ASCII punctuation
 * (#434's neighbour: `\*` is `*`), and, around a line ending in the value, the
 * line's trailing spaces or tabs, the line ending, and the next line's
 * container prefix (spaces, tabs, `>`). Anything else (a character reference,
 * an entity) is null. A unit preceded in source by a backslash or a line
 * prefix begins before the backslash / at the end of the prefix; a line
 * ending begins before the trailing whitespace.
 */
export function alignLeafOffset(value: string, slice: string, local: number, cell: boolean): number | null {
  if (local < 0 || local > value.length) return null;
  if (slice === value) return local;
  if (cell && slice === value.replace(/\|/g, "\\|")) {
    return local + (value.slice(0, local).match(/\|/g)?.length ?? 0);
  }
  let i = 0;
  let at: number | null = null;
  for (let j = 0; j < value.length; j++) {
    if (j === local) at = i;
    const c = value[j]!;
    if (c === "\n") {
      // A wrapped line: its trailing whitespace, the line ending, the next
      // line's container prefix. A next line starting with `>` would be
      // ambiguous with the prefix: unaligned.
      if (value[j + 1] === ">") return null;
      let t = i;
      while (slice[t] === " " || slice[t] === "\t") t++;
      if (slice[t] === "\r" && slice[t + 1] === "\n") t += 2;
      else if (slice[t] === "\n" || slice[t] === "\r") t += 1;
      else return null;
      while (slice[t] === " " || slice[t] === "\t" || slice[t] === ">") t++;
      i = t;
      continue;
    }
    if (slice[i] === "\\" && slice[i + 1] === c && isAsciiPunctuation(c)) {
      i += 2;
      continue;
    }
    if (slice[i] === c) {
      i += 1;
      continue;
    }
    return null;
  }
  if (i !== slice.length) return null;
  return at ?? i;
}

/** An inline code leaf's alignment: its fence and CommonMark's one stripped space each side, then the value verbatim (in a cell, `|` written `\|`). */
function alignCodeLeafOffset(value: string, slice: string, local: number, cell: boolean): number | null {
  let n = 0;
  while (slice[n] === "`") n++;
  if (n === 0 || slice.length < 2 * n || slice.slice(slice.length - n) !== "`".repeat(n)) return null;
  let from = n;
  let inner = slice.slice(n, slice.length - n);
  const form = cell ? value.replace(/\|/g, "\\|") : value;
  if (inner !== form && inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.slice(1, -1) === form) {
    from += 1;
    inner = inner.slice(1, -1);
  }
  if (inner === value) return from + local;
  if (cell && inner === form) return from + local + (value.slice(0, local).match(/\|/g)?.length ?? 0);
  return null;
}

// -- The mapping --------------------------------------------------------------

/**
 * #1458 verify: the exact source offset of `pos` inside a fenced LF code block
 * that anchors finely. Its text is its content bytes, so the offset is the
 * content's start plus the real (non-pending) text before `pos`.
 */
export function codeBlockSourceOffset(node: PMNode, nodePos: number, pos: number, block: PmBlockRange, insName: string): number {
  const attrs = codeBlockAttrsOf(node);
  let offset = block.from + attrs.mdFence.length + attrs.mdInfo.length + attrs.mdLineEnding.length;
  node.forEach((child, childOffset) => {
    const start = nodePos + 1 + childOffset;
    if (start >= pos) return;
    offset += Math.min((searchableText(child, insName) ?? "").length, pos - start);
  });
  return offset;
}

/**
 * #1458 verify: true when source range [from, to) (a point when equal) meets
 * an HTML comment region: the host's anchor search skips comment regions and
 * a marker spliced inside one is swallowed by it.
 */
export function meetsCommentRegion(commentRegions: readonly CommentRegion[], from: number, to: number): boolean {
  return commentRegions.some((r) => (from === to ? r.start < from && from < r.end : r.start < to && r.end > from));
}

/**
 * The exact source offset of PM position `pos` of `doc` (the live doc,
 * top-level index-aligned with `parse`), or null when it does not map: an
 * island or out-of-range block, a position outside any textblock, a live
 * textblock whose real sequence differs from its original's, a block that
 * does not pair, or a leaf whose bytes do not align with its text. A fenced
 * code block's offsets come from `codeBlockSourceOffset`. Callers gate
 * blocks that anchor whole (pm-suggest-payload.ts `anchorsWhole`) first.
 */
export function sourceOffsetAt(
  doc: PMNode,
  pos: number,
  parse: ParseResult,
  side: "before" | "after" = "before"
): { offset: number; blockIndex: number } | null {
  const top = findTopLevelBlock(doc, pos);
  if (top === null) return null;
  const block = parse.blocks[top.index];
  if (block === undefined || !block.editable || top.index >= parse.doc.childCount) return null;
  const insName = doc.type.schema.marks["suggestIns"]?.name ?? "suggestIns";

  if (top.node.type.name === "codeBlock") {
    const offset = codeBlockSourceOffset(top.node, top.pos, pos, block, insName);
    return meetsCommentRegion(findCommentRegions(parse.source), offset, offset) ? null : { offset, blockIndex: top.index };
  }

  const tb = findTextblockWithin(top.node, top.pos, pos);
  if (tb === null) return null;
  const ordinal = textblockPositionsOf(top.node, top.pos).indexOf(tb.pos);
  if (ordinal === -1) return null;
  const spans = leafSpansOf(parse, top.index, ordinal);
  if (spans === null || spans.tb.type !== tb.node.type) return null;
  if (!sameSequence(realSequence(tb.node, insName), realSequence(spans.tb, insName))) return null;

  // k: the real units before `pos` (a position inside a pending insertion
  // counts the real units before the insertion).
  let k = 0;
  tb.node.forEach((child, offset) => {
    const start = tb.pos + 1 + offset;
    if (pos <= start) return;
    const end = start + child.nodeSize;
    if (child.isText) {
      if (isPendingIns(child, insName)) return;
      k += Math.min(child.text?.length ?? 0, pos - start);
    } else if (pos >= end) {
      k += 1;
    }
  });

  const role = tb.node.type.spec["tableRole"];
  const cell = role === "cell" || role === "header_cell";
  if (side === "after") {
    const opening = openingOffset(spans, k, parse.source, cell);
    if (opening !== undefined) return opening === null ? null : { offset: opening, blockIndex: top.index };
  }
  if (k === 0) return { offset: textblockSourceSpan(top, tb, block, parse).from, blockIndex: top.index };
  const located = offsetAtUnit(spans, k, parse.source, cell);
  return located === null ? null : { offset: located, blockIndex: top.index };
}

interface UnitHit {
  leaf: Leaf;
  /** Units of this leaf before the unit (text leaves); 0 for an atom. */
  local: number;
  /** The leaf's text (text leaves), null for an atom. */
  value: string | null;
  code: boolean;
  isBreak: boolean;
}

/** The leaf holding real unit `u` of the original textblock (0-based), or null past the end. */
function unitAt(spans: LeafSpans, u: number): UnitHit | null {
  let base = 0;
  for (let c = 0; c < spans.tb.childCount; c++) {
    const child = spans.tb.child(c);
    const range = spans.ranges[c]!;
    if (!child.isText) {
      if (u === base) {
        return { leaf: spans.leaves[range.first]!, local: 0, value: null, code: false, isBreak: child.type.name === "hardBreak" };
      }
      base += 1;
      continue;
    }
    const text = child.text ?? "";
    if (u >= base + text.length) {
      base += text.length;
      continue;
    }
    const code = child.marks.some((mark) => mark.type.name === "code");
    let within = u - base;
    let textAt = 0;
    for (let l = range.first; l <= range.last; l++) {
      const leaf = spans.leaves[l]!;
      const length = leaf.textLength ?? 0;
      if (within < length) {
        return { leaf, local: within, value: text.slice(textAt, textAt + length), code, isBreak: false };
      }
      within -= length;
      textAt += length;
    }
    return null;
  }
  return null;
}

/**
 * `side: "after"` (where a range that STARTS at the position begins, e.g. the
 * first deleted character): at a leaf boundary, or with nothing before, the
 * start of real unit `k`'s own leaf rather than the end of the one before it
 * (after an opening `**`, not before it). Undefined when `k` is inside a
 * leaf or past the end: the "before" rule already answers there.
 */
function openingOffset(spans: LeafSpans, k: number, source: string, cell: boolean): number | null | undefined {
  const next = unitAt(spans, k);
  if (next === null) return undefined;
  if (k > 0) {
    const prev = unitAt(spans, k - 1);
    if (prev !== null && prev.leaf === next.leaf) return undefined;
  }
  if (next.value === null) return next.leaf.from;
  const slice = source.slice(next.leaf.from, next.leaf.to);
  const local = next.code ? alignCodeLeafOffset(next.value, slice, 0, cell) : alignLeafOffset(next.value, slice, 0, cell);
  return local === null ? null : next.leaf.from + local;
}

function offsetAtUnit(spans: LeafSpans, k: number, source: string, cell: boolean): number | null {
  const prev = unitAt(spans, k - 1);
  if (prev === null) return null;
  const next = unitAt(spans, k);
  // Strictly inside one text leaf: its start plus the verified alignment.
  if (next !== null && next.leaf === prev.leaf && next.value !== null) {
    const slice = source.slice(next.leaf.from, next.leaf.to);
    const local = next.code
      ? alignCodeLeafOffset(next.value, slice, next.local, cell)
      : alignLeafOffset(next.value, slice, next.local, cell);
    return local === null ? null : next.leaf.from + local;
  }
  // #668: right after a hard break, the next text leaf's own start (past the
  // continuation prefix the break's line ending leaves).
  if (prev.isBreak && next !== null && next.value !== null) return next.leaf.from;
  // A leaf boundary: the preceding leaf's end (before a closing delimiter).
  // An inline code leaf's own bytes hold its fences: its content ends before
  // the closing one (and its pad), where text typed at the end of a code span
  // is written.
  if (prev.code && prev.value !== null) {
    const end = alignCodeLeafOffset(prev.value, source.slice(prev.leaf.from, prev.leaf.to), prev.value.length, cell);
    return end === null ? null : prev.leaf.from + end;
  }
  return prev.leaf.to;
}
