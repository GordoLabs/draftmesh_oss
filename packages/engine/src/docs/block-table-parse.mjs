// ---------------------------------------------------------------------------
// The anchored-block table (#741 D13): THE one implementation, shared by the
// main thread's synchronous fallback (anchored-block.ts) and the parse worker
// (block-table-worker.mjs, #1642). Plain JavaScript so a worker_thread can
// load it from source as well as from a bundle beside the host. Its types
// live in block-table-parse.d.mts.
//
// What a stored `blockHash` is computed over depends on this table, so it must
// never change shape: the innermost `paragraph`, `heading`, `tableRow` or
// `code` node from `mdast-util-from-markdown` + GFM (never an approximation of
// the parser), as `[start, end, depth]` triples of JS-string offsets.
// ---------------------------------------------------------------------------

import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/** The block node types a comment's context is measured over (D13.2). */
const BLOCK_TYPES = new Set(["paragraph", "heading", "tableRow", "code"]);

/**
 * Every measured block in `text`, parsed from `shift` on (the renderer-owned
 * BOM and front matter excluded by the caller), as `[start, end, depth]` per
 * block in `text`'s own offsets. Holds no text.
 *
 * @param {string} text
 * @param {number} shift
 * @returns {Int32Array}
 */
export function parseBlockTable(text, shift) {
  const tree = fromMarkdown(text.slice(shift), {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  /** @type {number[]} */
  const out = [];
  /** @param {any} node @param {number} depth */
  const walk = (node, depth) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (BLOCK_TYPES.has(node.type) && start !== undefined && end !== undefined) {
      out.push(start + shift, end + shift, depth);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child, depth + 1);
    }
  };
  walk(tree, 0);
  return Int32Array.from(out);
}

/** The flow containers: the only nodes a Markdown list can sit under (GFM, no directives). */
const OUTLINE_CONTAINERS = new Set(["root", "blockquote", "list", "listItem", "footnoteDefinition"]);
/** Int32 slots per outline node: type index | flags << 8, start, end, parent index. */
export const OUTLINE_STRIDE = 4;
/** Deeper container nesting than this answers an error, and the caller parses itself. */
export const MAX_OUTLINE_DEPTH = 256;
const HAS_SPREAD = 1;
const SPREAD = 2;
const HAS_ORDERED = 4;
const ORDERED = 8;
const HAS_POSITION = 16;
/** Distinct node types an outline can name (the low byte of slot 0). */
const MAX_OUTLINE_TYPES = 256;

/**
 * The same parse's OUTLINE for marker placement (#1642), FLAT: the flow
 * containers (root, blockquote, list, listItem, footnoteDefinition) and their
 * direct children, in pre-order, as OUTLINE_STRIDE int32s each — the `types`
 * index with the `spread` / `ordered` flags above it, start and end offset
 * (relative to `text.slice(shift)`, as `fromMarkdown` reports them; -1 when
 * absent) and the parent node index (-1 for the root): 16 bytes per block. Everything list-marker-placement.ts
 * reads of a tree, and nothing else: inline nodes and the inside of leaf
 * blocks are dropped (no list can sit there), and no text is kept. Flat, so it
 * transfers without a structured-clone walk however deep the nesting; a
 * nesting past MAX_OUTLINE_DEPTH throws instead.
 *
 * @param {string} text
 * @param {number} shift
 * @returns {{ nodes: Int32Array, types: string[] }}
 */
export function parseRenderedOutline(text, shift) {
  const tree = fromMarkdown(text.slice(shift), {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  /** @type {string[]} */
  const types = [];
  /** @type {Map<string, number>} */
  const typeIndex = new Map();
  /** @type {number[]} */
  const out = [];
  /** @type {Array<[any, number, number]>} node, parent index, container depth */
  const stack = [[tree, -1, 0]];
  while (stack.length > 0) {
    const [node, parent, depth] = /** @type {[any, number, number]} */ (stack.pop());
    let type = typeIndex.get(node.type);
    if (type === undefined) {
      if (types.length >= MAX_OUTLINE_TYPES) throw new Error("outline names too many node types");
      type = types.length;
      types.push(node.type);
      typeIndex.set(node.type, type);
    }
    let flags = 0;
    if ("spread" in node) flags |= HAS_SPREAD | (node.spread === true ? SPREAD : 0);
    if ("ordered" in node) flags |= HAS_ORDERED | (node.ordered === true ? ORDERED : 0);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    const positioned = typeof start === "number" && typeof end === "number";
    if (positioned) flags |= HAS_POSITION;
    const index = out.length / OUTLINE_STRIDE;
    out.push(type | (flags << 8), positioned ? start : -1, positioned ? end : -1, parent);
    if (OUTLINE_CONTAINERS.has(node.type) && Array.isArray(node.children)) {
      if (depth + 1 > MAX_OUTLINE_DEPTH) throw new Error(`outline deeper than ${MAX_OUTLINE_DEPTH} containers`);
      // Reversed onto the stack so the children come off it in order.
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push([node.children[i], index, depth + 1]);
    }
  }
  return { nodes: Int32Array.from(out), types };
}

/**
 * The flat outline back as the tree shape list-marker-placement.ts walks:
 * `type`, `position` offsets, `spread` / `ordered` where the parse had them,
 * and `children` on every container (direct children only below it).
 *
 * @param {Int32Array} nodes
 * @param {string[]} types
 * @returns {any}
 */
export function decodeRenderedOutline(nodes, types) {
  /** @type {any[]} */
  const built = [];
  for (let i = 0; i < nodes.length; i += OUTLINE_STRIDE) {
    const type = types[nodes[i] & 0xff];
    const flags = nodes[i] >> 8;
    /** @type {any} */
    const node = { type };
    if (flags & HAS_POSITION) node.position = { start: { offset: nodes[i + 1] }, end: { offset: nodes[i + 2] } };
    if (flags & HAS_SPREAD) node.spread = (flags & SPREAD) !== 0;
    if (flags & HAS_ORDERED) node.ordered = (flags & ORDERED) !== 0;
    if (OUTLINE_CONTAINERS.has(type)) node.children = [];
    const parent = nodes[i + 3];
    if (parent >= 0) built[parent].children.push(node);
    built.push(node);
  }
  return built[0];
}
