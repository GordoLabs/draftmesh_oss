// #1476: keep a list item's display-only `mdItemLoose` (pm-schema.ts) true to
// the bytes the item saves as.
//
// md-to-pm.ts reads it from the source (mdast's any-gap `listItem.spread`) so
// Read's tight-list rule (styles.css) draws a list loose exactly when a
// markdown renderer does. Nothing writes it back, an own save does not
// re-project and a mode switch does not re-parse, so an Edit change that
// removes an item's only blank gap (`- a\n\n  b\n  - c`, delete `b`) or adds
// one (a paragraph after a nested list) would leave Read drawing the item as
// it was. Which gaps the serializer writes blank depends on its join rules
// (pm-block-serialize.ts), so the flag is re-derived from the bytes
// themselves: on entering Read, each top-level block an edit touched since
// the last refresh that holds a list item is serialized and re-parsed, and
// every item's flag set to its mdast `spread`.
//
// Never per keystroke (#1461 U5): a transaction only maps and extends the
// touched ranges. The refresh is display only — the bytes are the same with
// or without it — so it is kept out of the undo history, and the mode
// transaction it rides on is not an edit (pm-editor.tsx `onTransaction`).
import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import type { ListItem, Nodes } from "mdast";

import { serializeBlockNode } from "./pm-block-serialize";
import { parseBlockMdast } from "./pm-mdast";
import { pmModeChange } from "./pm-mode";

/**
 * Transaction metas whose new content comes from a fresh parse of the bytes,
 * so its flags are already true (pm-hydrate.ts `PM_HYDRATE_META`, pm-editor.tsx
 * `PM_REPROJECT_META`; spelled here to keep pm-schema.ts free of their
 * imports, and pinned equal by pm-island-read-mode.test.ts).
 */
export const FRESH_PARSE_METAS: readonly string[] = ["pmProgressiveHydrate", "pmReproject"];

const itemLooseKey = new PluginKey<readonly number[]>("pmItemLooseRefresh");

/** `[from, to, from, to, …]`, sorted and merged. */
function merge(ranges: number[]): number[] {
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < ranges.length; i += 2) pairs.push([ranges[i]!, ranges[i + 1]!]);
  pairs.sort((a, b) => a[0] - b[0]);
  const out: number[] = [];
  for (const [from, to] of pairs) {
    const last = out.length - 1;
    if (last > 0 && from <= out[last]!) out[last] = Math.max(out[last]!, to);
    else out.push(from, to);
  }
  return out;
}

/** `ranges` (of the doc before `tr`) mapped through it, plus what its steps changed. */
function touched(ranges: readonly number[], tr: Transaction): number[] {
  const out: number[] = [];
  for (let i = 0; i < ranges.length; i += 2) {
    const from = tr.mapping.map(ranges[i]!, -1);
    out.push(from, Math.max(from, tr.mapping.map(ranges[i + 1]!, 1)));
  }
  if (!FRESH_PARSE_METAS.some((meta) => tr.getMeta(meta) === true)) {
    tr.mapping.maps.forEach((stepMap, index) => {
      const rest = tr.mapping.slice(index + 1);
      stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        const from = rest.map(newStart, -1);
        out.push(from, Math.max(from, rest.map(newEnd, 1)));
      });
    });
  }
  return merge(out);
}

function mdastListItems(node: Nodes, out: ListItem[]): ListItem[] {
  if (node.type === "listItem") out.push(node);
  if ("children" in node) for (const child of node.children as Nodes[]) mdastListItems(child, out);
  return out;
}

/**
 * Set every list item of top-level `block` (at `blockPos`) to the looseness
 * its own bytes have, on `tr`. A block that does not serialize, or whose
 * bytes re-parse to another shape of items, is left as it is.
 */
function refreshBlock(tr: Transaction, block: PMNode, blockPos: number): void {
  const items: Array<{ pos: number; node: PMNode }> = [];
  block.descendants((node, pos) => {
    if (node.type.name === "listItem") items.push({ pos: blockPos + 1 + pos, node });
    return !node.isTextblock;
  });
  if (items.length === 0) return;
  let parsed: ListItem[];
  try {
    const root = parseBlockMdast(serializeBlockNode(block));
    if (root.children.length !== 1) return;
    parsed = mdastListItems(root, []);
  } catch {
    return;
  }
  if (parsed.length !== items.length) return;
  items.forEach(({ pos, node }, index) => {
    const loose = parsed[index]!.spread === true;
    if (Boolean(node.attrs["mdItemLoose"]) !== loose) tr.setNodeAttribute(pos, "mdItemLoose", loose);
  });
}

export const ItemLooseRefresh = Extension.create({
  name: "itemLooseRefresh",
  addProseMirrorPlugins() {
    return [
      new Plugin<readonly number[]>({
        key: itemLooseKey,
        state: {
          init: () => [],
          apply: (tr, ranges) => {
            if (tr.getMeta(itemLooseKey) === true) return [];
            return tr.docChanged ? touched(ranges, tr) : ranges;
          },
        },
        appendTransaction(transactions, _oldState, newState) {
          if (!transactions.some((tr) => pmModeChange(tr) === "view")) return null;
          const ranges = itemLooseKey.getState(newState) ?? [];
          if (ranges.length === 0) return null;
          const tr = newState.tr;
          let r = 0;
          newState.doc.forEach((block, pos) => {
            const end = pos + block.nodeSize;
            while (r < ranges.length && ranges[r + 1]! < pos) r += 2;
            if (r < ranges.length && ranges[r]! <= end) refreshBlock(tr, block, pos);
          });
          tr.setMeta(itemLooseKey, true);
          tr.setMeta("addToHistory", false);
          return tr;
        },
      }),
    ];
  },
});
