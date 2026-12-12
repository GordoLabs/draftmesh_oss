import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { Nodes, List, ListItem, Root } from "mdast";
import { commentEndAt, findCommentRegions, parseMarkers, resolveAnchor } from "@draftmesh/contracts";
import { renderedMarkdownPrefix } from "./strip-markers.js";

export interface ListMarkerPlacement { offset: number; indent: string }

/**
 * On by default since every package from 0.3.20 carries the shared reader
 * (#738); `DRAFTMESH_IN_ITEM_MARKERS=0` is the rollback to legacy placement.
 */
export function inItemMarkersEnabled(): boolean {
  return typeof process === "undefined" || process.env["DRAFTMESH_IN_ITEM_MARKERS"] !== "0";
}

function parse(content: string): { root: Root; shift: number } {
  const shift = renderedMarkdownPrefix(content).contentStart;
  return { root: fromMarkdown(content.slice(shift), { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }), shift };
}

function children(node: Nodes): Nodes[] {
  return "children" in node ? node.children : [];
}

function column(text: string): number {
  let width = 0;
  for (const char of text) width = char === "\t" ? width + 4 - width % 4 : width + 1;
  return width;
}

/** A parse done earlier for exactly `text` (placement-outline.ts, #1642), or undefined. */
export type PlacementOutlineSource = (text: string) => { root: Root; shift: number } | undefined;

/**
 * The parser supplies membership; the item prefix supplies its content column.
 * `outlineOf` answers this same parse of a text done earlier, off the event
 * loop (placement-outline.ts, #1642: pruned to the fields read here) — the
 * document's, and the trial's with the probe placed; a text it does not have
 * is parsed now.
 */
export function listMarkerPlacement(
  content: string,
  end: number,
  quote: string,
  outlineOf?: PlacementOutlineSource
): ListMarkerPlacement | null {
  const { root, shift } = outlineOf?.(content) ?? parse(content);
  let selected: { item: ListItem; list: List; block: Nodes } | undefined;
  const quoteStart = quote !== "" && content.slice(end - quote.length, end) === quote ? end - quote.length : end;
  function visit(node: Nodes, parent?: Nodes, quoted = false): void {
    if (quoted || node.type === "blockquote") return;
    if (node.type === "listItem" && parent?.type === "list") {
      const start = (node.position?.start.offset ?? -1) + shift;
      const tail = (node.position?.end.offset ?? -1) + shift;
      if (start <= quoteStart && end > start && end <= tail) {
        const block = node.children.find(child => {
          const a = (child.position?.start.offset ?? -1) + shift;
          const b = (child.position?.end.offset ?? -1) + shift;
          return end > a && end <= b;
        });
        if (block !== undefined) selected = { item: node, list: parent, block };
      }
    }
    for (const child of children(node)) visit(child, node, quoted);
  }
  visit(root);
  if (selected === undefined) return null;
  const { item, block } = selected;
  const itemStart = item.position!.start.offset! + shift;
  const lineStart = content.lastIndexOf("\n", itemStart - 1) + 1;
  const lineEnd = content.indexOf("\n", itemStart);
  const line = content.slice(lineStart, lineEnd < 0 ? content.length : lineEnd);
  const prefix = /^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+|$)/.exec(line);
  if (prefix === null) return null;
  const baseColumn = column(prefix[1]! + prefix[2]!);
  const padding = column(prefix[1]! + prefix[2]! + prefix[3]!) - baseColumn;
  const indent = " ".repeat(baseColumn + (padding >= 1 && padding <= 4 ? padding : 1));
  const nextLf = content.indexOf("\n", end);
  if (nextLf < 0) return null; // Unterminated block uses the separate safe-boundary policy.
  const blockEnd = block.position!.end.offset! + shift;
  const blockLf = content.indexOf("\n", blockEnd);
  let offset = blockLf < 0 ? content.length : blockLf + 1;
  if (quote !== "") {
    let occurrence = content.indexOf(quote, Math.max(0, end - quote.length + 1));
    while (occurrence >= 0 && occurrence + quote.length <= offset) {
      if (occurrence + quote.length > end) { offset = nextLf + 1; break; }
      occurrence = content.indexOf(quote, occurrence + 1);
    }
  }
  const regions = findCommentRegions(content);
  const byOffset = new Map(parseMarkers(content).annotations.map(marker => [marker.spliceByteOffset, marker]));
  while (content.startsWith(indent + "<!--", offset)) {
    const existing = byOffset.get(offset + indent.length);
    if (existing === undefined) break;
    const close = commentEndAt(content, existing.spliceByteOffset);
    if (close < 0 || content[close] !== "\n") break;
    const resolved = resolveAnchor(content, existing.anchor ?? "", regions, { minSurvivingFraction: 1, nearOffset: existing.spliceByteOffset });
    if (!resolved.orphaned && resolved.offset !== null && resolved.offset - (existing.anchor?.length ?? 0) > quoteStart) break;
    offset = close + 1;
  }
  const placeholder = '<!-- @draftmesh{"type":"comment","id":"placement-probe","author":"probe","payload":{"text":"probe"}} -->';
  const trial = content.slice(0, offset) + indent + placeholder + "\n" + content.slice(offset);
  const parsed = outlineOf?.(trial) ?? parse(trial);
  const htmlAt = offset + indent.length - parsed.shift;
  let owner: ListItem | undefined;
  function findOwner(node: Nodes, parent?: Nodes): void {
    if (node.type === "html" && node.position?.start.offset === htmlAt && parent?.type === "listItem") owner = parent;
    for (const child of children(node)) findOwner(child, node);
  }
  findOwner(parsed.root);
  // Every list retains its nesting, item count and loose/tight state.
  function shape(node: Nodes): string {
    if (node.type === "html") return "";
    return (node.type === "list" ? `list:${node.spread}:${node.ordered}:${node.children.length}` : node.type === "listItem" ? `item:${node.spread}` : "") + children(node).map(shape).filter(Boolean).join("|");
  }
  if (owner?.position?.start.offset !== item.position?.start.offset || shape(root) !== shape(parsed.root)) return null;
  if (root.children.map(node => node.type).join() !== parsed.root.children.map(node => node.type).join()) return null;
  return { offset, indent };
}
