// One-model editor, unit U1 (#1451, spec specs/one-model-editor-design.md):
// the span builder. Builds the SAME ProseMirror doc md-to-pm.ts builds, from
// ONE mdast parse of the whole document instead of one parse per block slice,
// and records for every node it creates the source range [from, to) it came
// from, in the ORIGINAL string's UTF-16 index space.
//
// Nothing in the product calls this yet. U1 runs it beside the projection and
// measures agreement (apps/web/test/editor/mdast-to-pm.test.ts and the
// corpus harness's inv5); U2 serializes by splicing unchanged nodes' slices.
//
// How it agrees with md-to-pm.ts by construction, and where it may not:
//  - The top-level sequence is md-to-pm's: Lezer's computeBlocks segments the
//    document, so every top-level span IS md-to-pm's block range. Lezer and
//    mdast disagree on block boundaries (frontmatter, a CRLF line's `\r`),
//    so mdast's root children cannot define the top level.
//  - Each block's interior comes from the whole-document mdast: the root
//    children that sit wholly inside the block, rebased to slice-relative
//    coordinates, run through md-to-pm's own conversion helpers and the same
//    round-trip probe. Context the per-slice parse cannot see (a link
//    reference definition elsewhere in the file, a construct that spans two
//    Lezer blocks) is where the two may disagree; the harness counts it.
//  - micromark drops a leading byte-order mark and reports offsets in the
//    BOM-stripped string; every offset is shifted back by one here.
import type { Nodes, PhrasingContent, Root, RootContent } from "mdast";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { findCommentRegions } from "@draftmesh/contracts";

import { type Block, computeBlocks } from "../block-model";
import { EDITABLE_KINDS } from "./pm-schema";
import { serializeBlockNode, serializeTableNode } from "./pm-block-serialize";
import { parseBlockMdast } from "./pm-mdast";
import {
  acceptConvertedArm,
  convertCodeBlock,
  convertNode,
  convertTable,
  emptyItemArmAllowed,
  emptyItemGate,
  findMarkerChips,
  makeOpaqueNode,
  type MarkerChipInfo,
} from "./md-to-pm";
import { codeBlockAttrsOf, codeBlockContentRange } from "./pm-code-block";
import { convertFrontmatter } from "./pm-frontmatter";

/** A node's source range: [from, to) in UTF-16 units of the original string. */
export interface SourceSpan {
  from: number;
  /** Exclusive. */
  to: number;
}

export interface SpannedBlock {
  node: PMNode;
  from: number;
  /** Exclusive. */
  to: number;
}

export interface PmWithSpans {
  /** Top-level children index-aligned with `blocks`, exactly as md-to-pm.ts's ParseResult (one empty paragraph and no blocks for an empty source). */
  doc: PMNode;
  /** Every node of `doc` (the doc itself, every block, inline atom and text node), keyed by identity. */
  spans: WeakMap<PMNode, SourceSpan>;
  blocks: SpannedBlock[];
}

/**
 * Rebase `node`'s subtree, IN PLACE, from whole-document mdast coordinates
 * into its block slice's: `offsetDelta` is added to every offset, `lineDelta`
 * to every line. md-to-pm's helpers read positions as offsets into the slice
 * they are handed, and `tableLayout` also compares row line numbers against
 * the slice's own lines. The tree is this module's own fresh parse, and a node
 * is only ever rebased once (it sits inside exactly one block).
 */
function rebase(node: Nodes, offsetDelta: number, lineDelta: number): void {
  const position = node.position;
  if (position !== undefined) {
    if (position.start.offset !== undefined) position.start.offset += offsetDelta;
    if (position.end.offset !== undefined) position.end.offset += offsetDelta;
    position.start.line += lineDelta;
    position.end.line += lineDelta;
  }
  if ("children" in node) for (const child of node.children as Nodes[]) rebase(child, offsetDelta, lineDelta);
}

/** 1-based line number of every offset: `lineOf(offset)` by binary search over line starts. */
function lineIndex(source: string): (offset: number) => number {
  // micromark ends a line at CRLF, a lone LF or a lone CR; count exactly those.
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (c === 10) starts.push(i + 1);
    else if (c === 13) {
      if (source.charCodeAt(i + 1) === 10) i++;
      starts.push(i + 1);
    }
  }
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

function markerChipNode(schema: Schema, chip: MarkerChipInfo): PMNode {
  return schema.nodes.markerChip!.createChecked({
    rawText: chip.rawText,
    markerId: chip.markerId,
    markerType: chip.markerType,
    author: chip.author,
    principalKind: chip.principalKind,
  });
}

/**
 * Mirrors md-to-pm.ts `tryStandaloneMarkerBlock`: a non-editable-kind block
 * whose whole content is genuine `@draftmesh` marker comment(s) becomes a
 * paragraph of chips when that is provably lossless. Null otherwise.
 */
function standaloneMarkerBlock(schema: Schema, slice: string, children: RootContent[]): PMNode | null {
  const markers = findMarkerChips(slice);
  if (markers.size === 0) return null;
  try {
    const chipNodes: PMNode[] = [];
    for (const child of children) {
      if (child.type !== "html") return null;
      const from = child.position?.start.offset;
      const to = child.position?.end.offset;
      if (from === undefined || to === undefined) return null;
      const chip = markers.get(from);
      if (chip === undefined || chip.rawText !== slice.slice(from, to)) return null;
      chipNodes.push(markerChipNode(schema, chip));
    }
    if (chipNodes.length === 0) return null;
    const node = schema.nodes.paragraph!.createChecked(null, chipNodes);
    return serializeBlockNode(node) === slice ? node : null;
  } catch {
    return null;
  }
}

/**
 * Mirrors md-to-pm.ts `convertEditableBlock` branch by branch, in the same
 * order, over `root` (the block's whole-document mdast children, rebased to
 * `slice`) instead of a fresh parse of the slice. Returns the node and
 * whether it is editable; an island is md-to-pm's opaqueBlock of the same
 * kind. Keep in step with md-to-pm.ts.
 */
function convertEditable(schema: Schema, slice: string, block: Block, root: Root, source: string): PMNode {
  const opaque = (kind: string): PMNode => makeOpaqueNode(schema, slice, block.from, kind);
  try {
    if (root.children.some((child) => child.type === "table")) {
      const only = root.children.length === 1 ? root.children[0]! : null;
      if (only?.type === "table" && schema.nodes.table !== undefined) {
        let table: PMNode | null = null;
        try {
          table = convertTable(schema, only, slice, findMarkerChips(slice));
        } catch {
          // An island of kind Table.
        }
        if (table !== null && serializeTableNode(table, { source: slice }) === slice) return table;
      }
      return opaque("Table");
    }

    if (root.children.length !== 1) return opaque(block.kind);

    const isRuleBlock = block.kind === "HorizontalRule";
    const isRuleNode = root.children[0]!.type === "thematicBreak";
    if (isRuleBlock || isRuleNode) {
      if (!(isRuleBlock && isRuleNode)) return opaque(block.kind);
      const rule = schema.nodes.thematicBreak!.createChecked({ rawText: slice });
      return serializeBlockNode(rule) === slice ? rule : opaque(block.kind);
    }

    // #1458: md-to-pm.ts's code branch, over the whole document's `code`.
    const isCodeBlock = block.kind === "FencedCode" || block.kind === "CodeBlock";
    const codeChild = root.children[0]!;
    if (isCodeBlock || codeChild.type === "code") {
      const code = isCodeBlock && codeChild.type === "code" ? convertCodeBlock(schema, slice, block.kind, codeChild, source, block.from) : null;
      return code ?? opaque(block.kind);
    }

    // #1532: md-to-pm.ts's allow-list for a block holding an empty list item.
    const emptyItems = emptyItemGate(root.children[0]!, slice, source, block.to);
    if (emptyItems === "island") return opaque(block.kind);

    // md-to-pm.ts's own acceptance (#1455), over the same converted node.
    let node = convertNode(schema, root.children[0]!, slice, findMarkerChips(slice));
    if (node.type.name === "paragraph") {
      const trailingWhitespace = /[ \t]+$/.exec(slice)?.[0] ?? "";
      if (trailingWhitespace !== "") {
        node = node.type.createChecked({ ...node.attrs, mdTrailingWhitespace: trailingWhitespace }, node.content, node.marks);
      }
    }
    const accepted = acceptConvertedArm(schema, node, slice);
    if (accepted !== null && emptyItemArmAllowed(emptyItems, accepted.arm)) return accepted.node;
    return opaque(block.kind);
  } catch {
    return opaque(block.kind);
  }
}

// -- Spans -------------------------------------------------------------------
//
// Assigned in a pass over the FINISHED doc, never during conversion: a
// fragment merges adjacent text nodes with equal marks, and the trailing-
// whitespace and legacy re-wraps replace a block's top node, so a span
// recorded on an intermediate node would be lost.

/** One inline leaf `convertInlines` emits, in the order it emits them. */
export interface Leaf {
  /** Text length for a text leaf; null for an atom (image, break, marker chip). */
  textLength: number | null;
  from: number;
  to: number;
  /** Index of the top-level phrasing child (of the paragraph, heading or cell) this leaf sits under. */
  top: number;
}

function positionOf(node: Nodes, base: number): SourceSpan {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  if (from === undefined || to === undefined) throw new Error("mdast-to-pm: node without a position");
  return { from: from + base, to: to + base };
}

/** Flatten phrasing the way md-to-pm's convertInlines walks it. `top` is set when recursing under a top-level child. */
export function inlineLeaves(nodes: PhrasingContent[], base: number, out: Leaf[], top?: number): Leaf[] {
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index]!;
    const under = top ?? index;
    switch (node.type) {
      case "text":
      case "inlineCode":
        if (node.value.length > 0) out.push({ textLength: node.value.length, ...positionOf(node, base), top: under });
        break;
      case "strong":
      case "emphasis":
      case "delete":
      case "link":
        inlineLeaves(node.children, base, out, under);
        break;
      case "image":
      case "break":
      case "html":
        out.push({ textLength: null, ...positionOf(node, base), top: under });
        break;
      default:
        throw new Error(`mdast-to-pm: unexpected inline ${node.type}`);
    }
  }
  return out;
}

/**
 * Which leaves each inline child of `textblock` was built from: `[first, last]`
 * leaf indices per child, in order. A text child spans the leaves whose text
 * lengths add up to its own (a fragment merges same-marked text); an atom is
 * exactly one atom leaf. Throws on any mismatch.
 */
export function leafRangesOf(textblock: PMNode, leaves: readonly Leaf[]): Array<{ first: number; last: number }> {
  const ranges: Array<{ first: number; last: number }> = [];
  let at = 0;
  textblock.forEach((child) => {
    const first = at;
    if (leaves[at] === undefined) throw new Error("mdast-to-pm: inline leaves exhausted");
    if (child.isText) {
      let need = child.text!.length;
      while (need > 0) {
        const leaf = leaves[at++];
        if (leaf === undefined || leaf.textLength === null) throw new Error("mdast-to-pm: text run does not match its leaves");
        need -= leaf.textLength;
      }
      if (need !== 0) throw new Error("mdast-to-pm: text run splits a leaf");
    } else {
      if (leaves[at]!.textLength !== null) throw new Error("mdast-to-pm: atom does not match its leaf");
      at++;
    }
    ranges.push({ first, last: at - 1 });
  });
  if (at !== leaves.length) throw new Error("mdast-to-pm: unconsumed inline leaves");
  return ranges;
}

/** Give each inline child of `textblock` the span of the leaves it was built from. */
export function spanInlines(textblock: PMNode, leaves: Leaf[], spans: WeakMap<PMNode, SourceSpan>): void {
  const ranges = leafRangesOf(textblock, leaves);
  textblock.forEach((child, _offset, index) => {
    const { first, last } = ranges[index]!;
    spans.set(child, { from: leaves[first]!.from, to: leaves[last]!.to });
  });
}

/**
 * A marker-only paragraph built from one flow `html` node (a list item's
 * continuation-line marker, md-to-pm convertListItem): its chips are the
 * comment regions of that node, in order.
 */
function spanFlowMarkers(paragraph: PMNode, html: Nodes, base: number, source: string, spans: WeakMap<PMNode, SourceSpan>): void {
  const own = positionOf(html, base);
  const regions = findCommentRegions(source.slice(own.from, own.to));
  if (regions.length !== paragraph.childCount) throw new Error("mdast-to-pm: marker chips do not match their comments");
  paragraph.forEach((chip, _offset, index) => {
    const region = regions[index]!;
    spans.set(chip, { from: own.from + region.start, to: own.from + region.end });
  });
}

/**
 * Pair `pm` with the mdast node it was converted from and record spans for
 * its subtree. `span` is `pm`'s own span (a top-level block's is its Lezer
 * range; a nested node's is its mdast position). Throws on any structural
 * mismatch: that is a builder bug, never a document property. With `pairs`,
 * also records the mdast node each block-level PM node (list items included)
 * was paired with — pm-splice.ts (#1451 U2) reads a textblock's top-level
 * phrasing children from it, and pm-node-spans.ts (#1462 U6) a textblock's or
 * a table cell's leaves.
 */
export function spanBlock(
  pm: PMNode,
  md: Nodes,
  span: SourceSpan,
  base: number,
  source: string,
  spans: WeakMap<PMNode, SourceSpan>,
  pairs?: WeakMap<PMNode, Nodes>
): void {
  spans.set(pm, span);
  pairs?.set(pm, md);
  const mismatch = (): Error => new Error(`mdast-to-pm: ${pm.type.name} paired with ${md.type}`);
  switch (pm.type.name) {
    case "paragraph":
    case "heading":
      if (md.type !== "paragraph" && md.type !== "heading") throw mismatch();
      spanInlines(pm, inlineLeaves(md.children, base, []), spans);
      return;
    case "blockquote":
      if (md.type !== "blockquote" || md.children.length !== pm.childCount) throw mismatch();
      pm.forEach((child, _offset, index) => {
        const mdChild = md.children[index]!;
        spanBlock(child, mdChild, positionOf(mdChild, base), base, source, spans, pairs);
      });
      return;
    case "bulletList":
    case "orderedList":
      if (md.type !== "list" || md.children.length !== pm.childCount) throw mismatch();
      pm.forEach((item, _offset, index) => {
        const mdItem = md.children[index]!;
        spans.set(item, positionOf(mdItem, base));
        pairs?.set(item, mdItem);
        if (mdItem.children.length === 0) {
          // #1532: an empty item (md-to-pm convertListItem) holds one empty
          // paragraph with no mdast node; it sits at the item's end, after
          // the bare marker. No pair: a splice into it falls back.
          if (item.childCount !== 1 || item.firstChild!.type.name !== "paragraph" || item.firstChild!.childCount !== 0) throw mismatch();
          const at = positionOf(mdItem, base).to;
          spans.set(item.firstChild!, { from: at, to: at });
          return;
        }
        if (mdItem.children.length !== item.childCount) throw mismatch();
        item.forEach((child, _o, k) => {
          const mdChild = mdItem.children[k]!;
          let childSpan = positionOf(mdChild, base);
          // #1457 (mirrors md-to-pm.ts textblockContentSpans): a task item's
          // first paragraph starts at its content, so the checkbox is the
          // item's own prefix bytes (micromark's paragraph position includes
          // it when the content does not start with text).
          if (k === 0 && typeof mdItem.checked === "boolean" && mdChild.type === "paragraph" && mdChild.children[0] !== undefined) {
            childSpan = { from: positionOf(mdChild.children[0], base).from, to: childSpan.to };
          }
          if (child.type.name === "paragraph" && mdChild.type === "html") {
            spans.set(child, childSpan);
            pairs?.set(child, mdChild);
            spanFlowMarkers(child, mdChild, base, source, spans);
          } else {
            spanBlock(child, mdChild, childSpan, base, source, spans, pairs);
          }
        });
      });
      return;
    case "listCodeBlock":
      // #1457: a list item's read-only code atom; no inline content.
      if (md.type !== "code") throw mismatch();
      return;
    case "table":
      // A table nested in a list item (#1457) has the same rows and cells;
      // its mdast positions are already its bytes in the slice.
      if (md.type !== "table" || md.children.length !== pm.childCount) throw mismatch();
      pm.forEach((row, _offset, r) => {
        const mdRow = md.children[r]!;
        spans.set(row, positionOf(mdRow, base));
        if (mdRow.children.length !== row.childCount) throw mismatch();
        row.forEach((cell, _o, c) => {
          const mdCell = mdRow.children[c]!;
          spans.set(cell, positionOf(mdCell, base));
          // #1462: a cell is a textblock whose leaves pm-node-spans.ts reads.
          pairs?.set(cell, mdCell);
          spanInlines(cell, inlineLeaves(mdCell.children, base, []), spans);
        });
      });
      return;
    case "codeBlock": {
      // #1458: a top-level code block (only ever top level); its one text
      // child spans the content bytes inside the fences.
      if (md.type !== "code") throw mismatch();
      const content = codeBlockContentRange(codeBlockAttrsOf(pm), pm.textContent);
      if (pm.firstChild !== null) spans.set(pm.firstChild, { from: span.from + content.from, to: span.from + content.to });
      return;
    }
    default:
      throw mismatch();
  }
}

/**
 * Parse `source` once (CommonMark + GFM, the projection's own extensions)
 * into md-to-pm.ts's ProseMirror doc, with the source span of every node.
 * Pure. Throws only on a builder bug (a node it cannot pair with its mdast).
 */
export function buildPmWithSpans(source: string, schema: Schema): PmWithSpans {
  const spans = new WeakMap<PMNode, SourceSpan>();
  const lezerBlocks = computeBlocks(source);
  // #1459: Lezer parses what follows the frontmatter on its own (block-model.ts
  // `computeBlocks`), so micromark must not read the YAML lines as markdown:
  // a `...` closer with no blank line after it would otherwise start a
  // paragraph running into the next block, which would then see no mdast
  // child and degrade here while md-to-pm.ts made it editable. Its bytes are
  // blanked to spaces, line breaks kept, so every offset and line stays put.
  const frontmatterEnd = lezerBlocks[0]?.kind === "Frontmatter" ? lezerBlocks[0].to : 0;
  const root = parseBlockMdast(
    frontmatterEnd === 0 ? source : source.slice(0, frontmatterEnd).replace(/[^\r\n]/g, " ") + source.slice(frontmatterEnd)
  );
  const shift = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const lineOf = lineIndex(source);

  // Each top-level mdast child goes to the Lezer block that wholly contains it
  // (original-index space). One that straddles a boundary or sits in a gap
  // belongs to no block; a block it overlaps sees fewer children and degrades.
  const childrenOf: RootContent[][] = lezerBlocks.map(() => []);
  let b = 0;
  for (const child of root.children) {
    const from = (child.position?.start.offset ?? -1) + shift;
    const to = (child.position?.end.offset ?? -1) + shift;
    while (b < lezerBlocks.length && lezerBlocks[b]!.to < to) b++;
    const block = lezerBlocks[b];
    if (block !== undefined && from >= block.from && to <= block.to) childrenOf[b]!.push(child);
  }

  const children: PMNode[] = [];
  const blocks: SpannedBlock[] = [];
  const pending: Array<{ node: PMNode; block: Block; mdChildren: RootContent[]; base: number }> = [];
  for (let i = 0; i < lezerBlocks.length; i++) {
    const block = lezerBlocks[i]!;
    const slice = source.slice(block.from, block.to);
    const mdChildren = childrenOf[i]!;
    // Rebase into the slice: offset' = offset + shift - block.from; lines so
    // that the block's first line is line 1.
    const offsetDelta = shift - block.from;
    const lineDelta = 1 - lineOf(block.from);
    for (const child of mdChildren) rebase(child, offsetDelta, lineDelta);

    let node: PMNode;
    const frontmatter = block.kind === "Frontmatter" ? convertFrontmatter(schema, slice, block.from) : null;
    if (frontmatter !== null) {
      node = frontmatter;
    } else if (!EDITABLE_KINDS.has(block.kind)) {
      node = standaloneMarkerBlock(schema, slice, mdChildren) ?? makeOpaqueNode(schema, slice, block.from, block.kind);
    } else {
      node = convertEditable(schema, slice, block, { type: "root", children: mdChildren }, source);
    }
    children.push(node);
    blocks.push({ node, from: block.from, to: block.to });
    pending.push({ node, block, mdChildren, base: block.from });
  }

  const doc =
    children.length > 0
      ? schema.nodes.doc!.createChecked(null, children)
      : schema.nodes.doc!.createChecked(null, [schema.nodes.paragraph!.createChecked(null, [])]);

  spans.set(doc, { from: 0, to: source.length });
  if (children.length === 0) {
    // md-to-pm's placeholder paragraph for an empty (or zero-block) source.
    spans.set(doc.child(0), { from: 0, to: source.length });
  }
  for (const { node, block, mdChildren, base } of pending) {
    const span = { from: block.from, to: block.to };
    if (node.type.name === "opaqueBlock" || node.type.name === "thematicBreak" || node.type.name === "frontmatter") {
      spans.set(node, span);
    } else if (node.type.name === "codeBlock") {
      // #1458: one text child, spanning the block's content bytes.
      spans.set(node, span);
      const content = codeBlockContentRange(codeBlockAttrsOf(node), node.textContent);
      if (node.firstChild !== null) spans.set(node.firstChild, { from: base + content.from, to: base + content.to });
    } else if (node.type.name === "paragraph" && mdChildren.length > 0 && mdChildren.every((c) => c.type === "html")) {
      // A standalone marker block: one chip per html child.
      spans.set(node, span);
      if (mdChildren.length !== node.childCount) throw new Error("mdast-to-pm: marker block chips do not match");
      node.forEach((chip, _offset, index) => spans.set(chip, positionOf(mdChildren[index]!, base)));
    } else {
      if (mdChildren.length !== 1) throw new Error(`mdast-to-pm: editable ${node.type.name} without one mdast node`);
      spanBlock(node, mdChildren[0]!, span, base, source, spans);
    }
  }

  return { doc, spans, blocks };
}
