// Markdown -> ProseMirror projection (Phase 2a). Pure function: given source
// text and a schema, produces a PM doc whose top-level children are
// index-aligned with a per-block source-range map. "Editable" means provably
// lossless, and since #1455 (one-model editor U3.0, spec D2 and invariant 5)
// that is decided by `acceptConverted`: the block converts, and either the
// whole-block serializer (pm-block-serialize.ts) reproduces its source slice
// byte for byte, or the bytes that serializer WOULD write re-project to the
// same node. In the second case the source bytes are not the serializer's
// (an escape it would not write, blank lines between list items, a list's
// indent), and they survive because an untouched block emits its slice and an
// edited one is spliced (pm-splice.ts); the acceptance guarantees that the
// splice's whole-block fallback still writes the same content. Every block
// that is not provably lossless (or that fails conversion for any reason)
// degrades to an `opaqueBlock` carrying its verbatim source slice instead of
// ever being dropped or thrown away.
import type { Code, Heading, List, ListItem, PhrasingContent, Root, RootContent, Table } from "mdast";
import type { Fragment, Mark, Node as PMNode, Schema } from "@tiptap/pm/model";
import { findCommentRegions, findMarkerRegions, parseMarkers } from "@draftmesh/contracts";

import { type Block, computeBlocks, type ComputeBlocksOptions } from "../block-model";
import { EDITABLE_KINDS } from "./pm-schema";
import {
  codeSpanFits,
  LEGACY_SERIALIZATION_ATTR,
  libraryCodeSpanForm,
  serializeBlockNode,
  serializeTableNode,
} from "./pm-block-serialize";
import { parseBlockMdast } from "./pm-mdast";
import { codeBlockContentRange, codeBlockFromSlice, renderCodeBlock } from "./pm-code-block";
import { convertFrontmatter } from "./pm-frontmatter";
import { hasTextBracket, listGeometry, mdastFingerprint } from "./pm-mdast-fingerprint";
import { equalIgnoring } from "./pm-probe";

export interface PmBlockRange {
  /** UTF-16 offset of the block start in the ORIGINAL source string. */
  from: number;
  /** Exclusive end offset. Slicing source[from,to) reproduces the block's exact text. */
  to: number;
  /** Refined kind: the Lezer kind, or "Table" when a GFM table was detected inside a Lezer Paragraph. */
  kind: string;
  /**
   * false ⇒ doc.child(i) is an opaqueBlock (or, while `pending`, a pendingBlock) carrying the verbatim slice.
   * true ⇒ a real projected node that owns its bytes, which is not always
   * typeable: a `thematicBreak` rule, or (#1459) the `frontmatter` atom, which
   * is read-only and maps no position (it holds no textblock).
   */
  editable: boolean;
  /**
   * #1451 U1b (spec D11): set only on a progressive parse's not-yet-projected
   * blocks — doc.child(i) is a `pendingBlock` holding the slice, and `kind` is
   * the bare Lezer kind. Hydration replaces the range with the full parse's.
   * Never set on a `parseMarkdownToPm` result.
   */
  pending?: true;
  /**
   * #1455: set only on an editable block accepted by `acceptConverted`'s arm
   * 3 — its source bytes are NOT the whole-block serializer's (an entity, an
   * escape, a list indent), so anything that locates a PM position by
   * searching the serializer's text in the slice, or by measuring PM text
   * lengths against it, would be wrong inside it. pm-suggest-payload.ts
   * treats such a block like an island for anchoring (comments unmappable,
   * suggestions on the minimal changed span). Since U6 (#1462) positions map
   * through verified node spans (pm-node-spans.ts), which could anchor inside
   * it; the gate stays so wire bodies do not change, and lifting it is a
   * follow-up.
   */
  reprojected?: true;
}

export interface ParseResult {
  /**
   * Top-level children are 1:1 index-aligned with `blocks`, EXCEPT for empty
   * source: an empty (or whitespace-only, zero-block) source produces
   * `blocks: []` but `doc` still has one empty paragraph child (ProseMirror
   * docs require at least one block child).
   */
  doc: PMNode;
  blocks: PmBlockRange[];
  /** The exact input string. */
  source: string;
}

/** Internal signal: this construct can't be confidently converted — degrade the whole top-level block to opaque. */
class Unsupported extends Error {}

/** Chip-worthy metadata lifted from a parsed `Annotation`, keyed by the marker's own start offset within a block's slice. */
export interface MarkerChipInfo {
  rawText: string;
  markerId: string;
  markerType: string;
  author: string | null;
  principalKind: string | null;
}

/**
 * The canonical unified marker envelope's opening token (see
 * `docs/architecture/decisions` marker-format ADR). `parseMarkers`
 * also accepts legacy/md-redline shapes AND maps any other HTML comment to a
 * plain, author-less "comment" annotation (graceful degradation for human
 * notes) — so an Annotation existing at an offset is NOT by itself proof the
 * comment is a real `@draftmesh` marker. Only comments that are actually
 * shaped like the canonical envelope get promoted to chips; everything else
 * (a plain `<!-- note -->`, or a malformed `@draftmesh{...}` that failed to
 * parse) keeps degrading its block to an opaque island, same as today.
 */
const DRAFTMESH_TOKEN = "@draftmesh{";

/**
 * Find every genuine `@draftmesh` marker comment in `slice`, keyed by its own
 * start offset (matches mdast's inline/block `html` node position). Never
 * throws: `parseMarkers`/`findCommentRegions` are pure lexical scans.
 */
export function findMarkerChips(slice: string): Map<number, MarkerChipInfo> {
  const { annotations } = parseMarkers(slice);
  const byOffset = new Map<number, (typeof annotations)[number]>();
  for (const a of annotations) {
    byOffset.set(a.spliceByteOffset, a);
  }

  const chips = new Map<number, MarkerChipInfo>();
  for (const region of findCommentRegions(slice)) {
    const inner = slice.slice(region.start + 4, region.end - 3).trim();
    if (!inner.startsWith(DRAFTMESH_TOKEN)) continue;
    const annotation = byOffset.get(region.start);
    if (annotation === undefined) continue; // malformed @draftmesh JSON — stays a plain island
    chips.set(region.start, {
      rawText: slice.slice(region.start, region.end),
      markerId: annotation.id,
      markerType: annotation.type,
      author: annotation.author,
      principalKind: annotation.principalKind ?? null,
    });
  }
  return chips;
}

interface Position {
  start: { offset?: number };
  end: { offset?: number };
}

/** Slice of `slice` spanned by `node`'s own mdast position. Throws Unsupported if positions are missing. */
function requireSpan(slice: string, node: { position?: Position }): string {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  if (from === undefined || to === undefined) {
    throw new Unsupported("missing mdast position");
  }
  return slice.slice(from, to);
}

/** Read a fixed-length delimiter at a node's own start offset and validate it's one of `allowed`. */
function readDelimiter(slice: string, node: { position?: Position }, length: number, allowed: readonly string[]): string {
  const from = node.position?.start.offset;
  if (from === undefined) {
    throw new Unsupported("missing mdast position");
  }
  const marker = slice.slice(from, from + length);
  if (!allowed.includes(marker)) {
    throw new Unsupported(`unexpected delimiter: ${marker}`);
  }
  return marker;
}

/** Where the inlines being converted sit. `table`: inside a GFM table cell (#1172 Unit 4), where a code span's `|` is written `\|`. */
interface InlineContext {
  table?: boolean;
}

/**
 * #1456: one inline `html` node that is not a marker chip, as an `htmlInline`
 * atom. Refused (the block stays an island, as before #1456) when it:
 *  - overlaps any DraftMesh marker envelope the comment scanner sees in the
 *    slice, canonical, malformed or legacy (`findMarkerRegions`), or names
 *    `@draftmesh` at all: a malformed marker must never become editable;
 *  - is a comment the lexical comment scanner (`findCommentRegions`, which the
 *    host's marker parser shares) does not see as exactly this span, or any
 *    token a scanned comment overlaps: the two parsers would disagree about
 *    where a comment ends;
 *  - spans a line ending: a container's prefix sits inside such a token and
 *    the serializer would write it a second time;
 *  - in a table cell, holds a `|` or `\` (GFM splits the row at a pipe before
 *    any inline parsing).
 */
function convertHtmlInline(
  schema: Schema,
  value: string,
  ownSpan: string,
  from: number,
  slice: string,
  marks: readonly Mark[],
  context: InlineContext
): PMNode {
  const to = from + ownSpan.length;
  const htmlInline = schema.nodes["htmlInline"];
  if (htmlInline === undefined) throw new Unsupported("html: no htmlInline node in this schema");
  if (value !== ownSpan || /[\r\n]/.test(ownSpan)) throw new Unsupported("html: inline HTML across a line ending");
  if (context.table === true && /[|\\]/.test(ownSpan)) throw new Unsupported("html: inline HTML holding a pipe in a table cell");
  if (ownSpan.includes("@draftmesh")) throw new Unsupported("html: names @draftmesh but is not a marker chip");
  const regions = sliceRegions(slice);
  if (regions.markers.some((region) => region.start < to && region.end > from)) {
    throw new Unsupported("html: overlaps a marker envelope");
  }
  let exactComment = false;
  for (const region of regions.comments) {
    const exact = region.start === from && region.end === to;
    if (exact) exactComment = true;
    else if (region.start < to && region.end > from) throw new Unsupported("html: a comment the scanner reads differently");
  }
  if (ownSpan.startsWith("<!--") && !exactComment) throw new Unsupported("html: a comment the scanner does not see");
  return htmlInline.createChecked({ rawText: ownSpan }, null, marks);
}

/**
 * The marker and comment regions of one slice, scanned once per slice rather
 * than once per inline HTML token (a table of `<br>` cells holds many): a
 * one-entry cache, since a slice's tokens are converted one after another.
 */
let lastSliceRegions: { slice: string; markers: ReturnType<typeof findMarkerRegions>; comments: ReturnType<typeof findCommentRegions> } | null = null;

function sliceRegions(slice: string): { markers: ReturnType<typeof findMarkerRegions>; comments: ReturnType<typeof findCommentRegions> } {
  if (lastSliceRegions === null || lastSliceRegions.slice !== slice) {
    lastSliceRegions = { slice, markers: findMarkerRegions(slice), comments: findCommentRegions(slice) };
  }
  return lastSliceRegions;
}

/** Convert mdast phrasing (inline) content, accumulating marks down the recursion. */
function convertInlines(
  schema: Schema,
  nodes: PhrasingContent[],
  slice: string,
  marks: readonly Mark[],
  markers: ReadonlyMap<number, MarkerChipInfo>,
  context: InlineContext = {}
): PMNode[] {
  const out: PMNode[] = [];
  for (const node of nodes) {
    switch (node.type) {
      case "text": {
        if (node.value.length > 0) {
          out.push(schema.text(node.value, marks));
        }
        break;
      }
      case "strong": {
        const mdMarker = readDelimiter(slice, node, 2, ["**", "__"]);
        const mark = schema.marks.bold!.create({ mdMarker });
        out.push(...convertInlines(schema, node.children, slice, [...marks, mark], markers, context));
        break;
      }
      case "emphasis": {
        const mdMarker = readDelimiter(slice, node, 1, ["*", "_"]);
        const mark = schema.marks.italic!.create({ mdMarker });
        out.push(...convertInlines(schema, node.children, slice, [...marks, mark], markers, context));
        break;
      }
      case "inlineCode": {
        const ownSpan = requireSpan(slice, node);
        // GFM splits a table row at every unescaped `|`, code spans included,
        // so a pipe in a cell's code is written `\|` and mdast reads it back
        // as `|` (#1172 Unit 4, spec D8).
        const written = context.table === true ? node.value.replace(/\|/g, "\\|") : node.value;
        // #1456: the span's backtick run and padding (one space each side)
        // are remembered on the mark (`mdTicks` / `mdPad`) when they are not
        // what the serializer writes for this value, so `` `` a`b `` `` and
        // `` ` x ` `` reproduce byte for byte. A span whose content is not
        // its value with or without one space each side (a padding tab or
        // line ending) stays an island.
        //
        // A span wrapped across lines keeps its line endings in the value;
        // the continuation line's indent or container prefix is not in it,
        // so those are compared without it, and the whole-block acceptance
        // decides whether the serializer puts them back. Such a span is only
        // ever written as the library writes it (which turns a line ending
        // before a line-start construct into a space), so its source form
        // must be the library's.
        const ticks = /^`*/.exec(ownSpan)![0].length;
        const fence = "`".repeat(ticks);
        if (ticks === 0 || ownSpan.length < 2 * ticks || !ownSpan.endsWith(fence)) {
          throw new Unsupported("inlineCode: unexpected backtick fence");
        }
        const wrapped = /[\r\n]/.test(node.value);
        const linePrefixFree = (text: string): string => (wrapped ? text.replace(/(\r\n|\r|\n)[ \t>]*/g, "\n") : text);
        const inner = linePrefixFree(ownSpan.slice(ticks, ownSpan.length - ticks));
        const bare = linePrefixFree(written);
        const pad = inner === bare ? false : inner === " " + bare + " " ? true : null;
        const library = libraryCodeSpanForm(node.value);
        const fits = wrapped ? library.ticks === ticks && library.pad === pad : pad !== null && codeSpanFits(node.value, { ticks, pad });
        if (pad === null || !fits) {
          throw new Unsupported("inlineCode: a span this serializer cannot write back");
        }
        if (node.value.length > 0) {
          const remembered = library.ticks === ticks && library.pad === pad ? { mdTicks: null, mdPad: null } : { mdTicks: ticks, mdPad: pad };
          const mark = schema.marks.code!.create(remembered);
          out.push(schema.text(node.value, [...marks, mark]));
        }
        break;
      }
      case "link": {
        const ownSpan = requireSpan(slice, node);
        const isInlineLink = ownSpan.startsWith("[");
        const isAngleAutolink = ownSpan.startsWith("<") && ownSpan.endsWith(">");
        let mdAutolink: "literal" | "angle" | null = isAngleAutolink ? "angle" : null;
        if (!isInlineLink && !isAngleAutolink) {
          // #1456: a GFM autolink literal (`https://x.test`, `www.x.test`,
          // `a@b.test`) has no delimiter, so its text IS its bytes: accepted
          // only when the one text child's value is the span verbatim, which
          // pm-block-serialize.ts then writes back bare. Anything else (no
          // such shape is known) stays an island. Reference links remain a
          // distinct `linkReference` node, unsupported by the default case.
          const only = node.children.length === 1 ? node.children[0] : undefined;
          if (only?.type !== "text" || only.value !== ownSpan) {
            throw new Unsupported("link: an autolink literal whose text is not its source span");
          }
          mdAutolink = "literal";
        }
        const mark = schema.marks.link!.create({ href: node.url, title: node.title ?? null, mdAutolink });
        out.push(...convertInlines(schema, node.children, slice, [...marks, mark], markers, context));
        break;
      }
      case "delete": {
        // #1456: GFM strikethrough, remembering its delimiter (`~~` or `~`).
        const ownSpan = requireSpan(slice, node);
        const mdMarker = ownSpan.startsWith("~~") ? "~~" : "~";
        if (!ownSpan.startsWith(mdMarker) || !ownSpan.endsWith(mdMarker) || ownSpan.length < 2 * mdMarker.length) {
          throw new Unsupported("delete: unexpected delimiter");
        }
        const strike = schema.marks["strike"];
        if (strike === undefined) throw new Unsupported("delete: no strike mark in this schema");
        const mark = strike.create({ mdMarker });
        out.push(...convertInlines(schema, node.children, slice, [...marks, mark], markers, context));
        break;
      }
      case "image": {
        // Issue #170. An inline image becomes an atomic `image` node carrying
        // its VERBATIM source span, so the paragraph around it stays editable
        // instead of degrading the whole block to an opaque island. Only the
        // inline form is accepted: an autolink-style or reference-style image
        // is either a different mdast type (`imageReference`, handled by the
        // default case) or a span this projection cannot reproduce, and both
        // must keep degrading. src/alt/title are display-only derivatives —
        // pm-block-serialize.ts emits `rawText`, never a re-derived form. See
        // pm-schema.ts's ImageNode doc comment.
        const ownSpan = requireSpan(slice, node);
        if (!ownSpan.startsWith("![")) {
          throw new Unsupported("image: not an inline image");
        }
        // The image node is created without the marks around it, so a link-
        // or emphasis-wrapped image converts with that mark lost. Neither the
        // serializer nor the #760 one can then reproduce the slice, and arm 3
        // of `acceptConverted` refuses it (the written bytes' mdast has no
        // link around the image): the paragraph stays an island.
        out.push(
          schema.nodes.image!.createChecked({
            rawText: ownSpan,
            src: node.url,
            alt: node.alt ?? "",
            title: node.title ?? null,
          })
        );
        break;
      }
      case "break": {
        const from = node.position?.start.offset;
        const to = node.position?.end.offset;
        const mdRaw = from !== undefined && to !== undefined ? slice.slice(from, to) : "\\\n";
        out.push(schema.nodes.hardBreak!.createChecked({ mdRaw }));
        break;
      }
      case "html": {
        // Any inline HTML that ISN'T a recognized @draftmesh marker (a plain
        // human `<!-- note -->`, a malformed marker, or actual markup) falls
        // through to the same rejection as before this feature existed —
        // degrading the whole block to an opaque island.
        const from = node.position?.start.offset;
        const to = node.position?.end.offset;
        if (from === undefined || to === undefined) {
          throw new Unsupported("missing mdast position");
        }
        const ownSpan = slice.slice(from, to);
        const chip = markers.get(from);
        if (chip === undefined || chip.rawText !== ownSpan) {
          // #1456: any other inline HTML token is an `htmlInline` atom
          // holding its bytes, carrying the marks around it.
          out.push(convertHtmlInline(schema, node.value, ownSpan, from, slice, marks, context));
          break;
        }
        out.push(
          schema.nodes.markerChip!.createChecked({
            rawText: chip.rawText,
            markerId: chip.markerId,
            markerType: chip.markerType,
            author: chip.author,
            principalKind: chip.principalKind,
          })
        );
        break;
      }
      default:
        throw new Unsupported(`unsupported inline node: ${node.type}`);
    }
  }
  return out;
}

function convertHeading(schema: Schema, node: Heading, slice: string, markers: ReadonlyMap<number, MarkerChipInfo>): PMNode {
  const ownSpan = requireSpan(slice, node);
  const mdStyle = /^\s*#/.test(ownSpan) ? "atx" : "setext";
  return schema.nodes.heading!.createChecked(
    { level: node.depth, mdStyle, mdSetextUnderline: mdStyle === "setext" ? ownSpan.slice(ownSpan.lastIndexOf("\n") + 1) : null },
    convertInlines(schema, node.children, slice, [], markers)
  );
}

/**
 * #1457: where a block sits, for a list item's geometry. Every non-blank
 * line of it starts with `prefix`, the bytes its containers own, outermost
 * first: `"> "` for each blockquote (the blockquote handler's own prefix) and
 * a list item's content column in spaces, in whatever order they nest
 * (`"  > "` is a quote inside an item at column 2).
 */
export interface ContainerContext {
  prefix: string;
}

const TOP_LEVEL: ContainerContext = { prefix: "" };

/** One list item's first-line geometry, read from its source bytes (#1457). */
interface ItemSource {
  lead: string;
  /** The ordered item's digits, null for a bullet item. */
  ordinal: string | null;
  markerLength: number;
  gap: string;
  /** `[ ]` / `[x]` / `[X]` for a task item. */
  checkbox: string | null;
  checkboxGap: string;
}

/**
 * #1457 (one-model editor U3.2): read an item's lead, marker, gap and task
 * checkbox from the slice with a forward scan from the item's own start (its
 * marker), and cross-check the result against mdast's offsets. Throws
 * Unsupported for anything pm-block-serialize.ts's listItem handler could not
 * write back: an item that is not on its own line under exactly its
 * containers' prefix, a lead over 3 (any lead at all inside a blockquote), a
 * tab, an empty item or one whose content starts on a later line, a gap over
 * 4, and a checkbox not followed by one space and the content. Mis-measuring
 * is safe (the block fails arm 1); the scan is strict so that it is rare.
 */
function readItemSource(item: ListItem, ordered: boolean, slice: string, context: ContainerContext): ItemSource {
  const itemFrom = item.position?.start.offset;
  if (itemFrom === undefined) throw new Unsupported("missing mdast position");
  const lineStart = slice.lastIndexOf("\n", itemFrom - 1) + 1;
  const prefix = slice.slice(lineStart, itemFrom);
  const owned = context.prefix;
  if (!prefix.startsWith(owned)) throw new Unsupported("listItem: not under its containers' prefix");
  const lead = prefix.slice(owned.length);
  if (!/^ {0,3}$/.test(lead) || (owned.includes(">") && lead !== "")) {
    throw new Unsupported("listItem: lead");
  }

  const rest = slice.slice(itemFrom);
  const marker = ordered ? /^(\d{1,9})[.)]/.exec(rest) : /^[-*+]/.exec(rest);
  if (marker === null) throw new Unsupported("listItem: marker");
  const ordinal = ordered ? marker[1]! : null;
  const gapFrom = itemFrom + marker[0].length;
  if (item.children.length === 0) {
    // #1532: an empty item (`-`, `1.`) is the bare marker the serializer
    // writes for an item whose first paragraph is empty (pm-block-serialize.ts
    // `blankStart`): no gap, no checkbox. Trailing whitespace after the
    // marker is refused: the serializer never writes it, so accepting it
    // (even as a reprojected block) would let a splice keep `- ` where the
    // whole-block writer drops it.
    if (!/^(?:\r?\n|$)/.test(slice.slice(gapFrom))) throw new Unsupported("listItem: empty");
    return { lead, ordinal, markerLength: marker[0].length, gap: " ", checkbox: null, checkboxGap: " " };
  }
  const gap = /^[ \t]*/.exec(slice.slice(gapFrom))![0];
  if (gap === "" || gap.includes("\t") || gap.length > 4) throw new Unsupported("listItem: gap");
  const contentFrom = gapFrom + gap.length;
  if (contentFrom >= slice.length || slice[contentFrom] === "\n" || slice[contentFrom] === "\r") {
    throw new Unsupported("listItem: content starts on a later line");
  }

  const first = item.children[0];
  if (first === undefined) throw new Unsupported("listItem: empty");
  let checkbox: string | null = null;
  let checkboxGap = " ";
  if (typeof item.checked === "boolean") {
    checkbox = slice.slice(contentFrom, contentFrom + 3);
    if (!(item.checked ? checkbox === "[x]" || checkbox === "[X]" : checkbox === "[ ]")) {
      throw new Unsupported("listItem: checkbox");
    }
    checkboxGap = slice.slice(contentFrom + 3, contentFrom + 4);
    // The parser takes one whitespace character after `]`; more stay in the
    // text, which the serializer would write as a character reference.
    const head = first.type === "paragraph" ? first.children[0] : undefined;
    if (
      checkboxGap !== " " ||
      head === undefined ||
      head.position?.start.offset !== contentFrom + 4 ||
      (head.type === "text" && /^\s/.test(head.value))
    ) {
      throw new Unsupported("listItem: checkbox gap");
    }
  } else if (first.position?.start.offset !== contentFrom) {
    throw new Unsupported("listItem: content does not start after the gap");
  }
  return { lead, ordinal, markerLength: marker[0].length, gap, checkbox, checkboxGap };
}

/** A converted list item, with its content column relative to the list's container (lead + marker + gap). */
interface ConvertedItem {
  node: PMNode;
  column: number;
}

/**
 * #1457: whether a blank line separates EVERY two consecutive children of
 * `item` (the serializer then joins all of them with one, `mdItemSpread`).
 * mdast's own `listItem.spread` is true when ANY gap holds one, and joining
 * every gap on it would add a blank line to a tight gap of a mixed item that
 * the list's spread alone reproduces (`- a\n\n  b\n  - c`).
 */
function everyGapBlank(item: ListItem, slice: string): boolean {
  if (item.children.length < 2) return false;
  for (let k = 0; k + 1 < item.children.length; k++) {
    const end = item.children[k]!.position?.end.offset;
    const start = item.children[k + 1]!.position?.start.offset;
    if (end === undefined || start === undefined) return false;
    if ((slice.slice(end, start).match(/\n/g)?.length ?? 0) < 2) return false;
  }
  return true;
}

function convertListItem(
  schema: Schema,
  item: ListItem,
  parentList: List,
  slice: string,
  markers: ReadonlyMap<number, MarkerChipInfo>,
  context: ContainerContext
): ConvertedItem {
  const geometry = readItemSource(item, parentList.ordered === true, slice, context);
  const column = geometry.lead.length + geometry.markerLength + geometry.gap.length;
  const inner: ContainerContext = { prefix: context.prefix + " ".repeat(column) };
  const mdSpread = parentList.spread === true;
  // #1532: an empty item is a listItem whose first paragraph is empty, as an
  // emptied item is in the editor ("paragraph block*").
  const children: PMNode[] = item.children.length === 0 ? [schema.nodes.paragraph!.createChecked(null, [])] : [];
  for (let childIndex = 0; childIndex < item.children.length; childIndex++) {
    const child = item.children[childIndex]!;
    if (child.type === "paragraph") {
      children.push(
        schema.nodes.paragraph!.createChecked(null, convertInlines(schema, child.children, slice, [], markers))
      );
    } else if (child.type === "html") {
      // A marker on its own continuation line is flow HTML in mdast, rather
      // than inline HTML inside a paragraph. Keep the list editable only when
      // the ENTIRE html child is genuine DraftMesh envelope(s), applying the
      // same strict lookup used by standalone marker blocks. Foreign HTML,
      // plain comments and malformed envelopes still reject the whole list.
      const from = child.position?.start.offset;
      const to = child.position?.end.offset;
      if (from === undefined || to === undefined) {
        throw new Unsupported("missing mdast position");
      }
      const ownSpan = slice.slice(from, to);
      const regions = findCommentRegions(ownSpan);
      const chipNodes: PMNode[] = [];
      let cursor = 0;
      for (const region of regions) {
        // mdast normally emits one html child per comment. Accept a grouped
        // child too, but only when its envelopes occupy consecutive lines.
        const separator = ownSpan.slice(cursor, region.start);
        if (separator !== (cursor === 0 ? "" : "\n")) {
          throw new Unsupported("html: mixed content around marker envelope");
        }
        const chip = markers.get(from + region.start);
        const rawText = ownSpan.slice(region.start, region.end);
        if (chip === undefined || chip.rawText !== rawText) {
          throw new Unsupported("html: not a recognized @draftmesh marker");
        }
        chipNodes.push(
          schema.nodes.markerChip!.createChecked({
            rawText: chip.rawText,
            markerId: chip.markerId,
            markerType: chip.markerType,
            author: chip.author,
            principalKind: chip.principalKind,
          })
        );
        cursor = region.end;
      }
      if (chipNodes.length === 0 || cursor !== ownSpan.length) {
        throw new Unsupported("html: not exclusively @draftmesh markers");
      }
      const nextStart = item.children[childIndex + 1]?.position?.start.offset;
      const separator = nextStart === undefined ? "" : slice.slice(to, nextStart);
      const blankLinesAfter = Math.max(0, (separator.match(/\n/g)?.length ?? 0) - 1);
      // Reuse the paragraph's existing source-bookkeeping string for the one
      // otherwise invisible fact PM must retain here: blank lines AFTER this
      // flow marker before the next block in the same item. The serializer
      // reads it only on marker-only list paragraphs; ordinary paragraph
      // trailing-whitespace behavior remains unchanged.
      children.push(
        schema.nodes.paragraph!.createChecked(
          { mdTrailingWhitespace: "\n".repeat(blankLinesAfter) },
          chipNodes
        )
      );
    } else if (child.type === "list") {
      children.push(convertList(schema, child, slice, markers, inner));
    } else if (child.type === "blockquote") {
      // #1457: a quote inside an item; its lines start with the item's
      // column and then `> ` (the blockquote handler inside the listItem's).
      children.push(convertNode(schema, child, slice, markers, inner));
    } else if (child.type === "table" && schema.nodes.table !== undefined) {
      children.push(convertNestedTable(schema, child, slice, inner));
    } else if (child.type === "code" && schema.nodes.listCodeBlock !== undefined) {
      children.push(convertNestedCode(schema, child, slice, inner));
    } else {
      // listItem content model here is "paragraph block*"; anything else (a
      // heading, a rule, html that is not a marker, ...) degrades the whole
      // top-level block.
      throw new Unsupported(`unsupported listItem child: ${child.type}`);
    }
  }
  const node = schema.nodes.listItem!.createChecked(
    {
      mdSpread,
      mdItemSpread: everyGapBlank(item, slice),
      // #1476: the any-gap spread a renderer draws loose (display only).
      mdItemLoose: item.spread === true,
      mdLead: geometry.lead,
      mdGap: geometry.gap,
      mdOrdinal: geometry.ordinal,
      checked: typeof item.checked === "boolean" ? item.checked : null,
      mdCheckbox: geometry.checkbox,
      mdCheckboxGap: geometry.checkboxGap,
    },
    children
  );
  return { node, column };
}

function convertList(
  schema: Schema,
  node: List,
  slice: string,
  markers: ReadonlyMap<number, MarkerChipInfo>,
  context: ContainerContext
): PMNode {
  const ownSpan = requireSpan(slice, node);
  if (node.ordered) {
    const match = /^\s*\d+([.)])/.exec(ownSpan);
    if (!match) {
      throw new Unsupported("orderedList: could not detect delimiter");
    }
    const mdDelimiter = match[1]!;
    const start = node.start ?? 1;
    const items = node.children.map((item) => convertListItem(schema, item, node, slice, markers, context));
    return schema.nodes.orderedList!.createChecked(
      { start, mdDelimiter, mdTailColumn: items.at(-1)?.column ?? null },
      items.map((item) => item.node)
    );
  }
  const match = /^\s*([-*+])/.exec(ownSpan);
  if (!match) {
    throw new Unsupported("bulletList: could not detect bullet");
  }
  const mdBullet = match[1]!;
  const items = node.children.map((item) => convertListItem(schema, item, node, slice, markers, context));
  return schema.nodes.bulletList!.createChecked(
    { mdBullet, mdTailColumn: items.at(-1)?.column ?? null },
    items.map((item) => item.node)
  );
}

/**
 * #1457: the whole lines a block nested in a list item occupies in `slice`,
 * with its containers' prefix taken off each one. Only plain-space prefixes
 * (list items, no blockquote above the block): every non-blank line must
 * start with exactly `context.prefix`, a blank line (empty, or a lone CR) is
 * kept as it is, and nothing may follow the block on its last line.
 * `lineFrom[k]` is where dedented line k's bytes start in `slice`, and
 * `textFrom[k]` where they start in `text`, for `toSlice`.
 */
interface NestedLines {
  text: string;
  lineFrom: number[];
  textFrom: number[];
}

function nestedLines(slice: string, node: { position?: Position }, context: ContainerContext): NestedLines {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  if (from === undefined || to === undefined) throw new Unsupported("missing mdast position");
  const owned = context.prefix;
  if (!/^ +$/.test(owned)) throw new Unsupported("nested block: not under list items alone");
  const start = slice.lastIndexOf("\n", from - 1) + 1;
  const newline = slice.indexOf("\n", to);
  const end = newline === -1 ? slice.length : newline;
  if (!/^[ \t]*\r?$/.test(slice.slice(to, end))) throw new Unsupported("nested block: text after it on its line");
  const lines: string[] = [];
  const lineFrom: number[] = [];
  const textFrom: number[] = [];
  let at = start;
  let textAt = 0;
  for (const line of slice.slice(start, end).split("\n")) {
    let own: string;
    let skip: number;
    if (line === "" || line === "\r") {
      own = line;
      skip = 0;
    } else if (line.startsWith(owned)) {
      own = line.slice(owned.length);
      skip = owned.length;
    } else {
      throw new Unsupported("nested block: a line outside its containers' prefix");
    }
    lines.push(own);
    lineFrom.push(at + skip);
    textFrom.push(textAt);
    at += line.length + 1;
    textAt += own.length + 1;
  }
  return { text: lines.join("\n"), lineFrom, textFrom };
}

/** An offset in a `NestedLines`'s `text`, in its slice. */
function nestedToSlice(lines: NestedLines, offset: number): number {
  let k = lines.textFrom.length - 1;
  while (k > 0 && lines.textFrom[k]! > offset) k--;
  return lines.lineFrom[k]! + (offset - lines.textFrom[k]!);
}

/**
 * #1457: a GFM table inside a list item. Its lines, dedented, must be exactly
 * one table that `convertTable` holds and `serializeTableNode` writes back
 * byte for byte; pm-block-serialize.ts writes it as flow HTML the listItem
 * handler re-indents. Markers in its cells are found in the dedented text.
 */
function convertNestedTable(schema: Schema, node: Table, slice: string, context: ContainerContext): PMNode {
  const lines = nestedLines(slice, node, context);
  const root = parseBlockMdast(lines.text);
  const only = root.children.length === 1 ? root.children[0]! : null;
  if (only?.type !== "table") throw new Unsupported("table: its dedented lines are not one table");
  const table = convertTable(schema, only, lines.text, findMarkerChips(lines.text));
  if (serializeTableNode(table, { source: lines.text }) !== lines.text) throw new Unsupported("table: does not round-trip");
  return table;
}

/**
 * #1457: a fenced or indented code block inside a list item, as the
 * read-only `listCodeBlock` atom holding its lines dedented by the item's
 * content column (pm-schema.ts). Refused (Unsupported): a fence with no
 * closing fence (written anywhere else it would swallow what follows), a tab
 * in a line's leading whitespace (its width depends on the column), and a
 * `@draftmesh` envelope in the code (a marker the host reads in bytes the
 * editor would hold inert).
 */
function convertNestedCode(schema: Schema, node: Code, slice: string, context: ContainerContext): PMNode {
  const lines = nestedLines(slice, node, context);
  const raw = lines.text;
  const rawLines = raw.split("\n");
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(rawLines[0]!);
  if (open !== null) {
    const close = rawLines.length >= 2 ? /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(rawLines.at(-1)!) : null;
    if (close === null || close[1]![0] !== open[1]![0] || close[1]!.length < open[1]!.length) {
      throw new Unsupported("code: unclosed fence");
    }
  } else if (!/^ {4}/.test(rawLines[0]!)) {
    throw new Unsupported("code: neither fenced nor indented");
  }
  if (/^[ ]*\t/m.test(raw)) throw new Unsupported("code: tab in indentation");
  for (const region of findCommentRegions(raw)) {
    if (raw.slice(region.start + 4, region.end - 3).trim().startsWith(DRAFTMESH_TOKEN)) {
      throw new Unsupported("code: holds a marker envelope");
    }
  }
  return schema.nodes.listCodeBlock!.createChecked({ rawText: raw });
}

/** Where one GFM table cell's bytes sit in its block's slice (#1172 Unit 4). */
interface TableCellLayout {
  /** The whitespace between the cell's opening pipe (or the row start) and its content. */
  padBefore: string;
  /** The whitespace between its content and the next pipe (or the row end). */
  padAfter: string;
  /** [contentFrom, contentTo) is the cell's inline content in the slice. */
  contentFrom: number;
  contentTo: number;
}

/** One table row's line: its edge text and its cells. */
interface TableRowLayout {
  /** The line's indent and its leading pipe, if any. */
  lead: string;
  /** Its trailing pipe, if any, then whatever ends the line (spaces, a CRLF `\r`). */
  trail: string;
  cells: TableCellLayout[];
}

interface TableLayout {
  /** The delimiter line, verbatim (its `\r` included). */
  delimiterRow: string;
  /** Header first, then the body rows. */
  rows: TableRowLayout[];
}

const BLANK_RE = /^[ \t]*$/;

/**
 * #1172 Unit 4 (spec D7/D8): the byte layout of the one GFM `table` that
 * `slice` holds, from mdast's own row and cell positions. Every byte of the
 * slice lands in exactly one place: a row's `lead` or `trail`, a cell's
 * padding or content, the delimiter line, or the "\n" between lines. Throws
 * Unsupported for any table that layout cannot describe:
 *  - a line that is not exactly one row (a lazy continuation, a header that
 *    shares its line with other text);
 *  - a ragged row. mdast keeps a long row's excess cells and does not pad a
 *    short one, so the count is taken straight from mdast; GFM's HTML drops
 *    the excess and pads the shortfall, so such a table can never be written
 *    back as shown;
 *  - a cell whose inlines do not fill its content span exactly.
 * md-to-pm.ts's round-trip probe still runs on the result.
 */
function tableLayout(slice: string, table: Table): TableLayout {
  const lineStarts = [0];
  for (let i = slice.indexOf("\n"); i !== -1; i = slice.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lineEnd = (line: number): number =>
    line + 1 < lineStarts.length ? lineStarts[line + 1]! - 1 : slice.length;
  const rows = table.children;
  if (rows.length === 0 || rows.length + 1 !== lineStarts.length) throw new Unsupported("table: rows and lines disagree");
  const columns = rows[0]!.children.length;

  const layoutRows = rows.map((row, rowIndex): TableRowLayout => {
    const line = rowIndex === 0 ? 0 : rowIndex + 1;
    const rowFrom = row.position?.start.offset;
    const rowTo = row.position?.end.offset;
    if (rowFrom === undefined || rowTo === undefined || row.position?.start.line !== line + 1 || row.position.end.line !== line + 1) {
      throw new Unsupported("table: a row is not one line");
    }
    if (row.children.length !== columns) throw new Unsupported("table: ragged row");
    const indent = slice.slice(lineStarts[line]!, rowFrom);
    const tail = slice.slice(rowTo, lineEnd(line));
    if (!BLANK_RE.test(indent) || !/^[ \t]*\r?$/.test(tail)) throw new Unsupported("table: text beside a row");

    let leadPipe = "";
    let trailPipe = "";
    const cells = row.children.map((cell, cellIndex): TableCellLayout => {
      let from = cell.position?.start.offset;
      let to = cell.position?.end.offset;
      if (from === undefined || to === undefined) throw new Unsupported("missing mdast position");
      if (cellIndex > 0 || slice[from] === "|") {
        if (slice[from] !== "|") throw new Unsupported("table: a cell does not start at a pipe");
        if (cellIndex === 0) leadPipe = "|";
        from++;
      }
      if (cellIndex === columns - 1) {
        // The edge pipe, when the row has one: an unescaped `|` that only
        // whitespace follows. (`\|` there is the cell's own text.)
        const edge = /\|[ \t]*$/.exec(slice.slice(from, to));
        if (edge !== null) {
          const pipeAt = from + edge.index;
          let backslashes = 0;
          while (pipeAt - backslashes - 1 >= from && slice[pipeAt - backslashes - 1] === "\\") backslashes++;
          if (backslashes % 2 === 0) {
            trailPipe = slice.slice(pipeAt, to);
            to = pipeAt;
          }
        }
      }
      const inner = slice.slice(from, to);
      let padBefore = /^[ \t]*/.exec(inner)![0];
      let padAfter: string;
      if (padBefore.length === inner.length) {
        // An empty cell: its content goes after the first padding space, so
        // typing into `|   |` gives `| x  |`.
        padBefore = inner.slice(0, Math.min(1, inner.length));
        padAfter = inner.slice(padBefore.length);
      } else {
        padAfter = /[ \t]*$/.exec(inner)![0];
      }
      const contentFrom = from + padBefore.length;
      const contentTo = to - padAfter.length;
      const first = cell.children[0]?.position?.start.offset;
      const last = cell.children.at(-1)?.position?.end.offset;
      const filled = cell.children.length === 0 ? contentFrom === contentTo : first === contentFrom && last === contentTo;
      if (!filled) throw new Unsupported("table: a cell's inlines do not fill it");
      return { padBefore, padAfter, contentFrom, contentTo };
    });
    return { lead: indent + leadPipe, trail: trailPipe + tail, cells };
  });

  return { delimiterRow: slice.slice(lineStarts[1]!, lineEnd(1)), rows: layoutRows };
}

/** #1172 Unit 4: a GFM table as a `table` node, its byte layout on the row and cell attributes (pm-schema.ts). Throws Unsupported. */
export function convertTable(schema: Schema, node: Table, slice: string, markers: ReadonlyMap<number, MarkerChipInfo>): PMNode {
  const layout = tableLayout(slice, node);
  const rows = node.children.map((row, rowIndex) => {
    const rowLayout = layout.rows[rowIndex]!;
    const cellType = rowIndex === 0 ? schema.nodes.tableHeaderCell! : schema.nodes.tableCell!;
    const cells = row.children.map((cell, cellIndex) => {
      const cellLayout = rowLayout.cells[cellIndex]!;
      return cellType.createChecked(
        { align: node.align?.[cellIndex] ?? null, mdPadBefore: cellLayout.padBefore, mdPadAfter: cellLayout.padAfter },
        convertInlines(schema, cell.children, slice, [], markers, { table: true })
      );
    });
    return schema.nodes.tableRow!.createChecked({ mdLead: rowLayout.lead, mdTrail: rowLayout.trail }, cells);
  });
  return schema.nodes.table!.createChecked({ mdDelimiterRow: layout.delimiterRow }, rows);
}

/** Dispatch a single supported mdast block-level node to its PM equivalent. Throws Unsupported for anything else. */
export function convertNode(
  schema: Schema,
  node: RootContent,
  slice: string,
  markers: ReadonlyMap<number, MarkerChipInfo>,
  context: ContainerContext = TOP_LEVEL
): PMNode {
  switch (node.type) {
    case "paragraph":
      return schema.nodes.paragraph!.createChecked(
        null,
        convertInlines(schema, node.children, slice, [], markers)
      );
    case "heading":
      return convertHeading(schema, node, slice, markers);
    case "blockquote": {
      const inner: ContainerContext = { prefix: context.prefix + "> " };
      return schema.nodes.blockquote!.createChecked(
        null,
        node.children.map((child) => convertNode(schema, child, slice, markers, inner))
      );
    }
    case "list":
      return convertList(schema, node, slice, markers, context);
    default:
      throw new Unsupported(`unsupported block node: ${node.type}`);
  }
}

/** A top-level paragraph carries the horizontal whitespace mdast drops from its end (top-level only). */
function withTrailingWhitespace(node: PMNode, slice: string): PMNode {
  if (node.type.name !== "paragraph") return node;
  const trailingWhitespace = /[ \t]+$/.exec(slice)?.[0] ?? "";
  if (trailingWhitespace === "") return node;
  return node.type.createChecked({ ...node.attrs, mdTrailingWhitespace: trailingWhitespace }, node.content, node.marks);
}

/**
 * #1455 (spec D2): project `bytes` as ONE top-level block, the way
 * `convertEditableBlock` projects a slice before it decides acceptance: one
 * top-level mdast node, converted, with a top-level paragraph's trailing
 * whitespace. Null when the bytes are not exactly one node; throws what
 * `convertNode` throws for a construct it cannot hold. The re-projection
 * probes (here and in pm-splice.ts) compare the result with `equalIgnoring`.
 */
export function reprojectBlock(schema: Schema, bytes: string): PMNode | null {
  return reprojectRoot(schema, parseBlockMdast(bytes), bytes);
}

/** `reprojectBlock` over an mdast tree already parsed from `bytes`. */
function reprojectRoot(schema: Schema, root: Root, bytes: string): PMNode | null {
  if (root.children.length !== 1) return null;
  return withTrailingWhitespace(convertNode(schema, root.children[0]!, bytes, findMarkerChips(bytes)), bytes);
}

/**
 * #1455 verify: arm 3's preconditions on the SOURCE, beyond what it means.
 * The whole-block serializer's bytes are the splice's fallback, so arm 3 is
 * only sound where every byte it does not write is a way of WRITING the
 * block's content. These are not:
 *  - a carriage return ending the slice, or a leading byte-order mark: the
 *    parser drops them and the serializer never writes them, so a fallback
 *    would drop the CR of a CRLF block's last line ending or the file's BOM.
 *    (a CR inside the slice is soft-wrap text the node carries, and is kept);
 *  - an `@draftmesh` envelope the comment scanner sees in the slice that is not
 *    a marker chip in the node (an escaped `\<!--@draftmesh{…}-->`): it would
 *    be editable text, so an edit could rewrite bytes the host reads as a
 *    marker.
 * Arms 1 and 2 are unchanged (they were editable before #1455).
 */
function sourceMayStandIn(node: PMNode, slice: string): boolean {
  if (/^\uFEFF|\r$/.test(slice)) return false;
  let envelopes = 0;
  for (const region of findCommentRegions(slice)) {
    if (slice.slice(region.start + 4, region.end - 3).trim().startsWith(DRAFTMESH_TOKEN)) envelopes++;
  }
  if (envelopes === 0) return true;
  let chips = 0;
  node.descendants((child) => {
    if (child.type.name === "markerChip") chips++;
    return true;
  });
  return chips === envelopes;
}

/** Which arm of `acceptConverted` accepted a block (see there). */
export type AcceptArm = 1 | 2 | 3;

/**
 * #1455 (spec D2, invariant 5): the projection's acceptance for a converted
 * block. `node` is `slice` converted (with its trailing whitespace);
 * `sliceRoot`, when given, is `parseBlockMdast(slice)` (saves a parse).
 * Returns the node to mount and the arm that accepted it, or null for an
 * island:
 *
 *  1. the whole-block serializer reproduces the slice: editable, as always;
 *  2. only the pre-#760 serializer does: editable, pinned to it (#760);
 *  3. neither does, but the bytes the serializer writes (W) stand for the same
 *     block: editable, unpinned, its range flagged `reprojected`. "The same
 *     block" is all of:
 *       - `sourceMayStandIn` (no trailing CR or BOM, every envelope a chip);
 *       - no `text` node VALUE of the slice holds a `[` or `]`, in any
 *         written form (`hasTextBracket`): the serializer decides bracket
 *         escaping per block, never per document, so in document context
 *         a bare one may be a reference (`[foo][]` with `[foo]: …` in another
 *         block) its escape would break, and an escaped or entity-encoded one
 *         (`\[foo\]`, `&#91;foo&#93;`) written back bare may become one;
 *       - the slice and W have the same mdast fingerprint (`mdastFingerprint`:
 *         node types, child structure, meaning-bearing fields): PM equality
 *         alone cannot see one link or strong across a marker chip written
 *         as two;
 *       - W re-projects to `node` (`equalIgnoring`).
 *     The source bytes then differ from the serializer's only in how the same
 *     content is written. They are kept by the slice (untouched) and by the
 *     splice (edited); when the splice cannot be proven, its fallback writes W.
 *
 * Anything else is an island. Never throws.
 */
export function acceptConvertedArm(
  schema: Schema,
  node: PMNode,
  slice: string,
  sliceRoot?: Root
): { node: PMNode; arm: AcceptArm } | null {
  try {
    const roundTrip = serializeBlockNode(node);
    if (roundTrip === slice) return { node, arm: 1 };
    // Issue #760: a source only the pre-#760 serializer reproduces (the
    // escapes an earlier Edit save wrote, `a\n5\. b` / `\#707` /
    // `[a\_b](u)`, or same-mark spans split at a link, `**a**[**b**](u)`)
    // stays editable, pinned to that serializer so its later dirty saves
    // keep the user's bytes. Nothing editable before #760 becomes an island.
    const legacy = node.type.createChecked({ ...node.attrs, [LEGACY_SERIALIZATION_ATTR]: true }, node.content, node.marks);
    if (legacy.attrs[LEGACY_SERIALIZATION_ATTR] === true && serializeBlockNode(legacy) === slice) return { node: legacy, arm: 2 };
    if (!sourceMayStandIn(node, slice)) return null;
    const source = sliceRoot ?? parseBlockMdast(slice);
    if (hasTextBracket(source)) return null;
    const written = parseBlockMdast(roundTrip);
    if (mdastFingerprint(written) !== mdastFingerprint(source)) return null;
    // A tab in a line's indent or after a list marker is as wide as its
    // column makes it, and a list item's content column decides which
    // neighbouring lines it owns: neither survives a rewrite that only this
    // block's own parse has checked.
    if (/^[ >*+\-0-9.)]*\t/m.test(slice) || listGeometry(written) !== listGeometry(source)) return null;
    const reprojected = reprojectRoot(schema, written, roundTrip);
    return reprojected !== null && equalIgnoring(reprojected, node) ? { node, arm: 3 } : null;
  } catch {
    return null;
  }
}

/**
 * #1455 verify: the splice's probe (pm-splice.ts). `bytes` re-project to
 * `current` (`equalIgnoring`) AND the projection would accept them as an
 * editable block on reload (`acceptConvertedArm`): the same rule on save as
 * on load, so a splice never writes bytes that reload as an island (a `[`
 * typed into an arm-3 block is a bracket in a text value, which arm 3
 * refuses in any written form; the whole-block fallback escapes it).
 * Throws what `convertNode` throws.
 */
export function reprojectsAccepted(schema: Schema, bytes: string, current: PMNode): boolean {
  const root = parseBlockMdast(bytes);
  const node = reprojectRoot(schema, root, bytes);
  if (node === null || !equalIgnoring(node, current)) return false;
  return acceptConvertedArm(schema, node, bytes, root) !== null;
}

/** `acceptConvertedArm`'s node alone: the node to mount, or null for an island. Never throws. */
export function acceptConverted(schema: Schema, node: PMNode, slice: string, sliceRoot?: Root): PMNode | null {
  return acceptConvertedArm(schema, node, slice, sliceRoot)?.node ?? null;
}

/** Where one textblock's inline content sits within its top-level block's slice. */
export interface TextblockSpan {
  from: number;
  /** Exclusive. */
  to: number;
}

/**
 * Issue #630: the span of every textblock `convertNode` builds from `slice`
 * (one editable top-level block's source), in the order it builds them — so
 * the Nth textblock of the projected block has the Nth span. A paragraph's
 * span is its own mdast position, which starts AFTER the container syntax in
 * front of it (`> `, `- `, `1. `, a continuation indent) and AT any leading
 * inline delimiter (`**`), exactly where a top-level paragraph's block
 * starts. A heading's runs from its first inline to its last, past the `#`s.
 * An entry is null for a heading with no inlines; the result is null when
 * the slice isn't the single-node shape `convertEditableBlock` accepts (a
 * standalone marker block, say) or the walk meets a node it doesn't mirror.
 * Keep the walk in step with `convertNode`/`convertListItem`.
 */
export function textblockContentSpans(slice: string): Array<TextblockSpan | null> | null {
  try {
    const root = parseBlockMdast(slice);
    if (root.children.length !== 1) return null;
    const spans: Array<TextblockSpan | null> = [];
    const spanOf = (from: number | undefined, to: number | undefined): TextblockSpan | null =>
      from === undefined || to === undefined ? null : { from, to };
    // #1457: the walk threads convertNode's container context, so a table
    // nested in a list item is laid out over its dedented lines, exactly as
    // convertNestedTable converts it, and mapped back to the slice.
    const visitItem = (item: ListItem, ordered: boolean, context: ContainerContext): boolean => {
      const geometry = readItemSource(item, ordered, slice, context);
      const inner: ContainerContext = {
        prefix: context.prefix + " ".repeat(geometry.lead.length + geometry.markerLength + geometry.gap.length),
      };
      // #1457: a task item's first paragraph starts at its content, past
      // the checkbox (micromark's own paragraph position includes the
      // checkbox when the content does not start with text).
      const [first, ...rest] = item.children;
      if (first === undefined) {
        // #1532: an empty item's one empty paragraph (convertListItem), at the
        // end of its bare marker.
        const at = item.position?.end.offset;
        spans.push(spanOf(at, at));
        return true;
      }
      if (typeof item.checked === "boolean" && first?.type === "paragraph") {
        spans.push(spanOf(first.children[0]?.position?.start.offset, first.position?.end.offset));
        return rest.every((child) => visit(child, inner));
      }
      return item.children.every((child) => visit(child, inner));
    };
    const visit = (node: RootContent, context: ContainerContext): boolean => {
      switch (node.type) {
        case "paragraph":
          spans.push(spanOf(node.position?.start.offset, node.position?.end.offset));
          return true;
        case "heading":
          spans.push(spanOf(node.children[0]?.position?.start.offset, node.children.at(-1)?.position?.end.offset));
          return true;
        case "html":
          // A genuine flow marker inside a list item becomes one marker-only
          // paragraph in convertListItem, so it occupies one textblock slot.
          // Non-marker HTML never reaches span consumers because its block is
          // opaque, but retaining its source span keeps this walk aligned with
          // the editable conversion without duplicating marker validation.
          spans.push(spanOf(node.position?.start.offset, node.position?.end.offset));
          return true;
        case "blockquote":
          return node.children.every((child) => visit(child, { prefix: context.prefix + "> " }));
        case "list":
          return node.children.every((item) => visitItem(item, node.ordered === true, context));
        case "table": {
          // #1172 Unit 4: a table node's textblocks are its cells, header row
          // first. Each one's span is its content, inside the padding.
          if (context.prefix === "") {
            for (const row of tableLayout(slice, node).rows) {
              for (const cell of row.cells) spans.push({ from: cell.contentFrom, to: cell.contentTo });
            }
            return true;
          }
          const lines = nestedLines(slice, node, context);
          const dedented = parseBlockMdast(lines.text);
          const only = dedented.children.length === 1 ? dedented.children[0]! : null;
          if (only?.type !== "table") return false;
          for (const row of tableLayout(lines.text, only).rows) {
            for (const cell of row.cells) {
              spans.push({ from: nestedToSlice(lines, cell.contentFrom), to: nestedToSlice(lines, cell.contentTo) });
            }
          }
          return true;
        }
        case "code": {
          // #1457: a code block in a list item is the listCodeBlock atom, which
          // holds no textblock.
          if (context.prefix !== "") return true;
          // #1458: a top-level code block is one textblock; its span is its
          // content's bytes (past the opening fence line, before the closing
          // one; an indented block's line prefixes included).
          const read = codeBlockFromSlice(slice, node, /^[`~]/.test(slice));
          if (read === null) return false;
          spans.push(codeBlockContentRange(read.attrs, read.text));
          return true;
        }
        default:
          return false;
      }
    };
    return visit(root.children[0]!, TOP_LEVEL) ? spans : null;
  } catch {
    return null;
  }
}

/**
 * #1458 (spec D3): whether a top-level Lezer block of `kind` holding `slice`
 * (whose one mdast node is `code`) becomes an editable `codeBlock`, and the
 * node when it does. Lezer and micromark must agree: a FencedCode block is
 * exactly one fenced `code`, a CodeBlock exactly one indented `code`.
 * `fenceAtLineStart` is false when the block does not start a line of the
 * document (a fence indented 1-3 spaces: Lezer's block starts at the fence,
 * so the indent and the content lines' meaning are outside the slice). The
 * node must write the slice back byte for byte (arm 1 only: a code block is
 * never accepted by meaning). Null for an island. Throws nothing.
 * mdast-to-pm.ts calls this too, so the two projections agree by
 * construction.
 */
export function convertCodeBlock(
  schema: Schema,
  slice: string,
  kind: string,
  code: Code,
  source: string,
  from: number
): PMNode | null {
  try {
    const fenced = kind === "FencedCode";
    if (!fenced && kind !== "CodeBlock") return null;
    if (fenced !== /^[`~]/.test(slice) || !startsLine(source, from)) return null;
    // #1458 verify: the slice's own parse is not enough. The document must
    // read one top-level `code` over exactly this range (a BOM, or any
    // earlier block Lezer and micromark split differently, can make Lezer
    // open a fence at what micromark reads as a closing one), and no
    // document-level `@draftmesh` envelope may overlap it (the host's scan
    // pairs `<!--`/`-->` across block boundaries).
    const to = from + slice.length;
    if (documentEnvelopeOverlaps(source, from, to) || !documentReadsCodeAt(source, from, to)) return null;
    // An `@draftmesh` envelope inside code is code text to mdast but a marker
    // to the host's lexical scanner: editing around it could rewrite bytes
    // the host reads as a marker (`sourceMayStandIn`'s rule). Island.
    for (const region of findCommentRegions(slice)) {
      if (slice.slice(region.start + 4, region.end - 3).trim().startsWith(DRAFTMESH_TOKEN)) return null;
    }
    const read = codeBlockFromSlice(slice, code, fenced);
    if (read === null || schema.nodes.codeBlock === undefined) return null;
    const node = schema.nodes.codeBlock.createChecked(read.attrs, read.text === "" ? [] : [schema.text(read.text)]);
    return renderCodeBlock(node) === slice ? node : null;
  } catch {
    return null;
  }
}

/**
 * #1458 verify: how far a prefix parse reaches before `documentReadsCodeAt`
 * parses (and remembers) the whole document instead. Twice the progressive
 * eager window, so a first paint never pays a whole-document parse.
 */
const DOCUMENT_PREFIX_PARSE_LIMIT = 32_768;
let documentCodeMemo: { source: string; ranges: Map<number, number> } | null = null;
let documentPrefixMemo: { source: string; ranges: Map<number, number> } | null = null;
let documentCommentMemo: { source: string; regions: Array<{ start: number; end: number }> } | null = null;

/** Each top-level `code` node's start offset, mapped to its end. */
function topLevelCodeRanges(root: Root): Map<number, number> {
  const ranges = new Map<number, number>();
  for (const child of root.children) {
    const start = child.position?.start.offset;
    const end = child.position?.end.offset;
    if (child.type === "code" && start !== undefined && end !== undefined) ranges.set(start, end);
  }
  return ranges;
}

/**
 * #1458 verify: true when micromark, reading `source` as a whole, sees one
 * top-level `code` node spanning exactly [from, to). A block early in the
 * document is judged on a prefix running through the first non-blank line
 * after `to` (enough to see whether the code ends at `to`: an unclosed fence
 * would run on into that line), read from one parse of the document's first
 * DOCUMENT_PREFIX_PARSE_LIMIT chars; a later one on the whole document's
 * parse. Each is computed once per source.
 */
export function documentReadsCodeAt(source: string, from: number, to: number): boolean {
  // mdast's code ends before a CRLF line's `\r` (or trailing blanks) that Lezer's block keeps.
  const covers = (ranges: Map<number, number>): boolean => {
    const end = ranges.get(from);
    return end !== undefined && end <= to && /^[ \t\r]*$/.test(source.slice(end, to));
  };
  if (documentCodeMemo !== null && documentCodeMemo.source === source) return covers(documentCodeMemo.ranges);
  const nextLine = /\n[ \t]*[^ \t\r\n][^\n]*/g;
  nextLine.lastIndex = to;
  const match = nextLine.exec(source);
  const prefixEnd = match === null ? source.length : match.index + match[0].length;
  if (prefixEnd <= DOCUMENT_PREFIX_PARSE_LIMIT) {
    // One parse of the document's first DOCUMENT_PREFIX_PARSE_LIMIT chars
    // serves every early block: a `code` node's range does not depend on what
    // follows it, and this block's node plus the line after it fit in it.
    if (documentPrefixMemo === null || documentPrefixMemo.source !== source) {
      documentPrefixMemo = {
        source,
        ranges: topLevelCodeRanges(parseBlockMdast(source.slice(0, Math.min(source.length, DOCUMENT_PREFIX_PARSE_LIMIT)))),
      };
    }
    return covers(documentPrefixMemo.ranges);
  }
  documentCodeMemo = { source, ranges: topLevelCodeRanges(parseBlockMdast(source)) };
  return covers(documentCodeMemo.ranges);
}

/** #1458 verify: true when a document-level comment region holding an `@draftmesh` envelope overlaps [from, to). */
export function documentEnvelopeOverlaps(source: string, from: number, to: number): boolean {
  if (documentCommentMemo === null || documentCommentMemo.source !== source) {
    documentCommentMemo = { source, regions: findCommentRegions(source) };
  }
  for (const region of documentCommentMemo.regions) {
    if (region.start >= to) break;
    if (region.end <= from) continue;
    if (source.slice(region.start + 4, region.end - 3).trim().startsWith(DRAFTMESH_TOKEN)) return true;
  }
  return false;
}

/** #1458: true when the Lezer block starting at `from` starts a line of `source` (see `convertCodeBlock`). */
export function startsLine(source: string, from: number): boolean {
  return from === 0 || source[from - 1] === "\n";
}

export function makeOpaqueNode(schema: Schema, slice: string, from: number, kind: string): PMNode {
  return schema.nodes.opaqueBlock!.create({ rawText: slice, kind, sourceFrom: from });
}

/** Dev-only visibility into parser gaps: an EDITABLE_KINDS block that still degraded to opaque. */
function warnDegraded(originalKind: string): void {
  if (import.meta.env?.DEV) {
    console.warn(`[md-to-pm] block of kind "${originalKind}" degraded to opaque — parser gap`);
  }
}

/**
 * #1532: where a top-level block holding an empty list item (`-`, `1.`) may
 * be editable. The item's empty paragraph has no source span to splice into,
 * so any edit to it (or deleting it) rewrites the whole list block with the
 * serializer's bytes, and the reload must read those bytes as the same
 * blocks. That is proven for one shape only, an ALLOW-LIST; anything else
 * stays a read-only island, as every list with an empty item was before
 * #1532:
 *  1. the block is a list and its empty items are its own direct items (no
 *     empty item in a nested list, a blockquote or anything else);
 *  2. the block's bytes hold no `\r` (the whole-block writer writes LF);
 *  3. every item has no lead, the same marker width, no task checkbox and the
 *     one-space gap a fresh item is written with (an empty one its bare
 *     marker), so no item's content column differs from another's and
 *     deleting or filling one cannot move a sibling's marker or gap
 *     (`-\n-  c` would write ` -` once `c` is deleted, the serializer's tail
 *     floor);
 *  4. the document ends after the block, or at least one blank line and then
 *     a line with no leading whitespace follow it: neither lazy continuation
 *     (`- Z\nb`), a setext underline (`-\n===`) nor an indent (`- Z\n\n  b`)
 *     can join the next block to a filled item on reload.
 * The converted node must also round-trip byte for byte (acceptConvertedArm
 * arm 1 or 2, `emptyItemArmAllowed`): an arm-3 block's whole-block bytes
 * differ from the source's. mdast-to-pm.ts's `convertEditable` applies the
 * same two checks, so the two projections agree.
 *
 * `top` is the block's one mdast child, with offsets relative to `slice`.
 * Returns "none" when the block holds no empty item at all.
 */
export function emptyItemGate(top: RootContent, slice: string, source: string, blockTo: number): "none" | "allowed" | "island" {
  const holdsEmpty = (node: RootContent): boolean =>
    (node.type === "listItem" && node.children.length === 0) ||
    ("children" in node && (node.children as RootContent[]).some((child) => holdsEmpty(child)));
  if (!holdsEmpty(top)) return "none";
  if (top.type !== "list") return "island";
  if (top.children.some((item) => item.children.some((child) => holdsEmpty(child)))) return "island";
  if (slice.includes("\r")) return "island";
  // The slice may start at the first marker, past its line's lead.
  const blockFrom = blockTo - slice.length;
  // The list must open the document or follow a blank line: after indented
  // code or a link reference definition, CommonMark reads a bare "-" line as
  // paragraph text, and the span builder (whole-document parse) would disagree.
  if (blockFrom > 0 && !/\n[ \t]*\n[ \t]*$/.test(source.slice(0, blockFrom))) return "island";
  const lineStart = (at: number): boolean => (at > 0 ? slice[at - 1] === "\n" : blockFrom === 0 || source[blockFrom - 1] === "\n");
  let width: number | null = null;
  for (const item of top.children) {
    const from = item.position?.start.offset;
    if (from === undefined || typeof item.checked === "boolean") return "island";
    if (!lineStart(from)) return "island";
    const marker = (top.ordered === true ? /^\d{1,9}[.)]/ : /^[-*+]/).exec(slice.slice(from));
    if (marker === null || (width !== null && marker[0].length !== width)) return "island";
    width = marker[0].length;
    const after = slice.slice(from + width);
    if (!(item.children.length === 0 ? /^(?:\n|$)/ : /^ [^\s]/).test(after)) return "island";
  }
  const rest = source.slice(blockTo);
  if (!/^[\n \t]*$/.test(rest) && !/^\n(?:[ \t]*\n)+[^\s]/.test(rest)) return "island";
  return "allowed";
}

/** #1532: an allowed empty-item list must write its own bytes back (`emptyItemGate`). */
export function emptyItemArmAllowed(gate: "none" | "allowed" | "island", arm: AcceptArm): boolean {
  return gate !== "allowed" || arm !== 3;
}

/** Convert one Lezer block whose kind is in EDITABLE_KINDS. Never throws — falls back to opaque. */
function convertEditableBlock(
  schema: Schema,
  slice: string,
  block: Block,
  source: string
): { node: PMNode; range: PmBlockRange } {
  const opaque = (kind: string) => ({
    node: makeOpaqueNode(schema, slice, block.from, kind),
    range: { from: block.from, to: block.to, kind, editable: false },
  });

  try {
    const root = parseBlockMdast(slice);

    // The bare Lezer grammar has no GFM support, so a markdown table arrives
    // as block.kind "Paragraph" — re-parsing with GFM support reveals it.
    // #1172 Unit 4 (spec D7): a slice that is exactly one table becomes a
    // `table` node when the schema has one and the table's layout and
    // round-trip probe hold. Anything else stays an island.
    if (root.children.some((child) => child.type === "table")) {
      const only = root.children.length === 1 ? root.children[0]! : null;
      if (only?.type === "table" && schema.nodes.table !== undefined) {
        let table: PMNode | null = null;
        try {
          table = convertTable(schema, only, slice, findMarkerChips(slice));
        } catch {
          // Unsupported, or a cell content mismatch: an island of kind Table.
        }
        if (table !== null && serializeTableNode(table, { source: slice }) === slice) {
          return {
            node: table,
            range: { from: block.from, to: block.to, kind: "Table", editable: true },
          };
        }
      }
      warnDegraded(block.kind);
      return opaque("Table");
    }

    if (root.children.length !== 1) {
      warnDegraded(block.kind);
      return opaque(block.kind);
    }

    // Issue #760 (D2): a rule is editable only when Lezer (HorizontalRule)
    // and micromark (one top-level `thematicBreak`) agree. It becomes an atom
    // carrying its verbatim slice, so it round-trips by construction; the
    // probe below still runs. A HorizontalRule whose slice micromark reads as
    // anything else, or a `thematicBreak` under any other Lezer kind, stays an
    // island — never falls through to convertNode, which would let a
    // disagreeing slice pass the probe as some other node. A nested rule
    // (`> ---`, a rule inside a list) still throws in convertNode.
    const isRuleBlock = block.kind === "HorizontalRule";
    const isRuleNode = root.children[0]!.type === "thematicBreak";
    if (isRuleBlock || isRuleNode) {
      if (!(isRuleBlock && isRuleNode)) {
        warnDegraded(block.kind);
        return opaque(block.kind);
      }
      const rule = schema.nodes.thematicBreak!.createChecked({ rawText: slice });
      if (serializeBlockNode(rule) !== slice) {
        warnDegraded(block.kind);
        return opaque(block.kind);
      }
      return {
        node: rule,
        range: { from: block.from, to: block.to, kind: block.kind, editable: true },
      };
    }

    // #1458 (spec D3): a code block is editable only when Lezer (FencedCode or
    // CodeBlock) and micromark (one top-level `code`) agree, and the node
    // writes the slice back byte for byte. Any disagreement stays an island
    // and never falls through to convertNode (which throws for `code`, so a
    // code block in a quote or a list item stays an island too).
    const isCodeBlock = block.kind === "FencedCode" || block.kind === "CodeBlock";
    const codeChild = root.children[0]!;
    if (isCodeBlock || codeChild.type === "code") {
      const code = isCodeBlock && codeChild.type === "code" ? convertCodeBlock(schema, slice, block.kind, codeChild, source, block.from) : null;
      if (code === null) {
        warnDegraded(block.kind);
        return opaque(block.kind);
      }
      return {
        node: code,
        range: { from: block.from, to: block.to, kind: block.kind, editable: true },
      };
    }

    const emptyItems = emptyItemGate(root.children[0]!, slice, source, block.to);
    if (emptyItems === "island") {
      warnDegraded(block.kind);
      return opaque(block.kind);
    }

    // The load-bearing invariant: editable means provably lossless. A node
    // that converts without throwing can still be one the serializer cannot
    // write back (`acceptConverted`): conversion alone is never enough.
    const converted = withTrailingWhitespace(convertNode(schema, root.children[0]!, slice, findMarkerChips(slice)), slice);
    const accepted = acceptConvertedArm(schema, converted, slice, root);
    if (accepted === null || !emptyItemArmAllowed(emptyItems, accepted.arm)) {
      warnDegraded(block.kind);
      return opaque(block.kind);
    }
    return {
      node: accepted.node,
      range: {
        from: block.from,
        to: block.to,
        kind: block.kind,
        editable: true,
        ...(accepted.arm === 3 ? { reprojected: true as const } : {}),
      },
    };
  } catch {
    // Unsupported construct anywhere in the subtree, or a schema content
    // mismatch from createChecked — either way, never throw, just degrade.
    warnDegraded(block.kind);
    return opaque(block.kind);
  }
}

/**
 * A top-level block that isn't in EDITABLE_KINDS (so convertEditableBlock
 * never runs for it) but whose ENTIRE content is one or more genuine
 * `@draftmesh` marker comments — e.g. a standalone marker on its own line,
 * which Lezer gives its own block kind ("CommentBlock") rather than folding
 * into a Paragraph. Converts to a paragraph of chip(s) when — and only
 * when — that's provably lossless (same round-trip probe as
 * convertEditableBlock); otherwise returns null and the caller keeps the
 * existing opaque-island behavior. Never throws.
 */
function tryStandaloneMarkerBlock(schema: Schema, slice: string, block: Block): { node: PMNode; range: PmBlockRange } | null {
  const markers = findMarkerChips(slice);
  if (markers.size === 0) return null;

  try {
    const root = parseBlockMdast(slice);

    const chipNodes: PMNode[] = [];
    for (const child of root.children) {
      if (child.type !== "html") return null; // mixed content — not exclusively marker(s)
      const from = child.position?.start.offset;
      const to = child.position?.end.offset;
      if (from === undefined || to === undefined) return null;
      const chip = markers.get(from);
      if (chip === undefined || chip.rawText !== slice.slice(from, to)) return null;
      chipNodes.push(
        schema.nodes.markerChip!.createChecked({
          rawText: chip.rawText,
          markerId: chip.markerId,
          markerType: chip.markerType,
          author: chip.author,
          principalKind: chip.principalKind,
        })
      );
    }
    if (chipNodes.length === 0) return null;

    const node = schema.nodes.paragraph!.createChecked(null, chipNodes);
    const roundTrip = serializeBlockNode(node);
    if (roundTrip !== slice) return null;

    return {
      node,
      range: { from: block.from, to: block.to, kind: block.kind, editable: true },
    };
  } catch {
    return null;
  }
}

/**
 * #498: the last parse per schema. Edit mode used to re-parse the whole
 * document on every PmEditor render and ~3x on mount, and document-view.tsx's
 * PM helpers (anchor, reveal, flush `getParse`) each parse
 * `pmSourceRef.current` again — all for the same (source, schema) pair. A
 * one-entry-per-schema memo lets every one of those share a single result.
 * Weak on the schema, so an unmounted editor's schema (and its parse) is
 * collectable. Sharing is safe because a ParseResult is immutable: PM nodes
 * are, and `blocks`/the result object are frozen below.
 */
const lastParseBySchema = new WeakMap<Schema, ParseResult>();

/**
 * #498: record `result` as the current parse of `result.source` against
 * `schema`, for a caller that built an equivalent ParseResult without calling
 * `parseMarkdownToPm` itself — pm-editor.tsx re-bases its bootstrap parse onto
 * the live editor's own seeded doc (so untouched blocks keep node identity)
 * instead of parsing a second time against the editor's schema. `result.doc`
 * must be a doc of `schema`, index-aligned with `result.blocks` exactly as a
 * fresh parse of `result.source` would be.
 */
export function rememberPmParse(schema: Schema, result: ParseResult): ParseResult {
  const frozen = Object.isFrozen(result) ? result : Object.freeze({ ...result });
  lastParseBySchema.set(schema, frozen);
  return frozen;
}

/**
 * Parse `source` into a ProseMirror doc plus a per-block source-range map.
 * Pure: the output depends only on (source, schema), so a repeat call for the
 * same pair returns the SAME (frozen, immutable) result from a one-entry
 * per-schema memo (#498) rather than re-parsing; two different sources never
 * share node/range objects.
 */
/**
 * #1451 U1b: if an editor of `schema` is still hydrating `source`, project its
 * remaining blocks now (no parse otherwise). For a caller about to read the
 * editor's doc directly rather than through `parseMarkdownToPm`.
 */
export function hydratePendingFor(schema: Schema, source: string): void {
  const hydration = pendingHydrationBySchema.get(schema);
  if (hydration !== undefined && hydration.source === source) hydration.hydrateAll();
}

/**
 * #1460 U4 (spec D11): if an editor of `schema` is still hydrating `source`,
 * project only the pending blocks that source range `[from, to)` touches (a
 * collapsed `from === to` names the block containing that offset). For a
 * caller that needs ONE place in the document projected — a comment anchor,
 * a reveal, the focused-anchor cue, a suggestion's paint — and must not pay
 * for the whole document. The editor's parse (`PmEditorHandle.getParse()`)
 * stays partial afterwards; `parseMarkdownToPm` still hydrates everything.
 */
export function hydratePendingRangeFor(schema: Schema, source: string, from: number, to: number): void {
  hydratePendingRangesFor(schema, source, [{ from, to }]);
}

/** {@link hydratePendingRangeFor} for several ranges at once, in one editor transaction. */
export function hydratePendingRangesFor(
  schema: Schema,
  source: string,
  ranges: ReadonlyArray<{ from: number; to: number }>
): void {
  const hydration = pendingHydrationBySchema.get(schema);
  if (hydration !== undefined && hydration.source === source && ranges.length > 0) hydration.hydrateRanges(ranges);
}

export function parseMarkdownToPm(source: string, schema: Schema): ParseResult {
  hydratePendingFor(schema, source);
  const cached = lastParseBySchema.get(schema);
  if (cached !== undefined && cached.source === source) return cached;
  const result = parseMarkdownToPmUncached(source, schema);
  Object.freeze(result.blocks);
  return rememberPmParse(schema, Object.freeze(result));
}

/**
 * Issue #649: the block nodes a pasted plain-text slice projects to — the SAME
 * conversion a document load runs (headings, lists, quotes, inline marks;
 * anything the projection cannot prove lossless becomes an opaque island
 * carrying its bytes), minus the source-range map a paste has no use for.
 * Deliberately UNCACHED: the one-entry memo above is the document's own
 * parse, and a paste must not evict it.
 */
export function parseMarkdownFragment(
  source: string,
  schema: Schema,
  options: { frontmatter?: boolean } = {}
): Fragment {
  // #1459: a fragment's leading `---`…`---` is not the document's frontmatter
  // by default. The paste opts in (`frontmatter: true`) only where the
  // fragment lands at the very start of a document that has none
  // (pm-paste.ts): there its leading YAML becomes one `frontmatter` node
  // holding the bytes verbatim, as a reload of the saved file would read it.
  return parseMarkdownToPmUncached(source, schema, { frontmatter: options.frontmatter === true }).doc.content;
}

/**
 * Project ONE top-level Lezer block of `source` — the conversion every parse
 * runs per block (a whole parse, a progressive parse's eager prefix, and each
 * later hydration all go through here, so a hydrated block is exactly the
 * full parse's). Never throws.
 */
export function projectTopLevelBlock(
  schema: Schema,
  source: string,
  block: Block
): { node: PMNode; range: PmBlockRange } {
  const slice = source.slice(block.from, block.to);
  if (block.kind === "Frontmatter") {
    // #1459 (spec D3): the document's leading YAML block, a read-only atom
    // holding its bytes (pm-frontmatter.ts). Its range is `editable` in the
    // thematicBreak's sense: a real node owning its bytes, not an island.
    const frontmatter = convertFrontmatter(schema, slice, block.from);
    if (frontmatter !== null) {
      return { node: frontmatter, range: { from: block.from, to: block.to, kind: block.kind, editable: true } };
    }
  }
  if (!EDITABLE_KINDS.has(block.kind)) {
    const standalone = tryStandaloneMarkerBlock(schema, slice, block);
    if (standalone !== null) return standalone;
    return {
      node: makeOpaqueNode(schema, slice, block.from, block.kind),
      range: { from: block.from, to: block.to, kind: block.kind, editable: false },
    };
  }
  return convertEditableBlock(schema, slice, block, source);
}

function buildDoc(schema: Schema, children: PMNode[]): PMNode {
  return children.length > 0
    ? schema.nodes.doc!.createChecked(null, children)
    : schema.nodes.doc!.createChecked(null, [schema.nodes.paragraph!.createChecked(null, [])]);
}

function parseMarkdownToPmUncached(source: string, schema: Schema, options: ComputeBlocksOptions = {}): ParseResult {
  const blocks: PmBlockRange[] = [];
  const children: PMNode[] = [];
  for (const block of computeBlocks(source, options)) {
    const { node, range } = projectTopLevelBlock(schema, source, block);
    children.push(node);
    blocks.push(range);
  }
  return { doc: buildDoc(schema, children), blocks, source };
}

/**
 * #1451 U1b (spec D11): how much source a progressive parse projects before
 * the first paint. About two phone viewports of ordinary prose; U1 measured
 * the first 25 KB painting in ~430 ms at 4x CPU throttle.
 */
export const PROGRESSIVE_EAGER_CHARS = 16_384;

/**
 * #1451 U1b (spec D11): parse `source` for a first paint. Blocks are projected
 * in source order until `eagerChars` of source have been covered (the first
 * block always is); every later block becomes a `pendingBlock` atom holding
 * its verbatim slice, with a `pending: true` range. A pending block serializes
 * as its slice, so any partial state saves losslessly. `hydrateRange` turns a
 * pending range into exactly the full parse's node and range.
 *
 * A source that fits the budget gets the full parse itself (no pending block),
 * and is remembered in the parse memo like any `parseMarkdownToPm` result. A
 * partial result is NEVER remembered: `parseMarkdownToPm` always returns a
 * complete parse.
 */
export function parseMarkdownToPmProgressive(
  source: string,
  schema: Schema,
  options: { eagerChars?: number } = {}
): ParseResult {
  const cached = lastParseBySchema.get(schema);
  if (cached !== undefined && cached.source === source) return cached;
  const eagerChars = options.eagerChars ?? PROGRESSIVE_EAGER_CHARS;
  const lezerBlocks = computeBlocks(source);
  if (lezerBlocks.length === 0 || lezerBlocks[lezerBlocks.length - 1]!.to <= eagerChars) {
    return parseMarkdownToPm(source, schema);
  }
  const blocks: PmBlockRange[] = [];
  const children: PMNode[] = [];
  for (let i = 0; i < lezerBlocks.length; i++) {
    const block = lezerBlocks[i]!;
    if (i === 0 || block.to <= eagerChars) {
      const { node, range } = projectTopLevelBlock(schema, source, block);
      children.push(node);
      blocks.push(range);
      continue;
    }
    children.push(
      schema.nodes.pendingBlock!.createChecked({
        rawText: source.slice(block.from, block.to),
        kind: block.kind,
        sourceFrom: block.from,
      })
    );
    blocks.push({ from: block.from, to: block.to, kind: block.kind, editable: false, pending: true });
  }
  return Object.freeze({ doc: buildDoc(schema, children), blocks: Object.freeze(blocks) as PmBlockRange[], source });
}

/** #1451 U1b: project a progressive parse's pending range — the full parse's node and range for that block. */
export function hydrateRange(schema: Schema, source: string, range: PmBlockRange): { node: PMNode; range: PmBlockRange } {
  return projectTopLevelBlock(schema, source, { from: range.from, to: range.to, kind: range.kind });
}

/**
 * #1451 U1b: a mounted editor's pending hydration, per schema. A
 * `parseMarkdownToPm(source, schema)` call for the source the editor is still
 * hydrating first finishes it synchronously (`hydrateAll` projects every
 * pending block into the editor and remembers the complete parse), so every
 * consumer that asks for "the parse" — the suggest flush, a save — gets the
 * full parse, node-identical with the editor's doc. #1460 U4: a consumer that
 * needs only one place projected (document-view.tsx's anchor and reveal
 * helpers, the focused-anchor cue, a suggestion's paint) calls
 * `hydratePendingRangeFor` instead and reads the editor's own, still partial,
 * parse (`PmEditorHandle.getParse()`).
 */
interface PendingHydrationEntry {
  source: string;
  hydrateAll: () => void;
  /** #1460 U4: project only the pending blocks the source ranges `[from, to)` touch. */
  hydrateRanges: (ranges: ReadonlyArray<{ from: number; to: number }>) => void;
}

const pendingHydrationBySchema = new WeakMap<Schema, PendingHydrationEntry>();

export function registerPendingHydration(
  schema: Schema,
  source: string,
  hydrateAll: () => void,
  hydrateRanges: (ranges: ReadonlyArray<{ from: number; to: number }>) => void = hydrateAll
): () => void {
  const entry: PendingHydrationEntry = { source, hydrateAll, hydrateRanges };
  pendingHydrationBySchema.set(schema, entry);
  return () => {
    if (pendingHydrationBySchema.get(schema) === entry) pendingHydrationBySchema.delete(schema);
  };
}
