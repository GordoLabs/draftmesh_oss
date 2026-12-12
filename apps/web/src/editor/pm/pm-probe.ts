// One-model editor (#1451, spec specs/one-model-editor-design.md D2 and
// invariant 5): the comparison every re-projection probe uses. A block's bytes
// are accepted, on load (md-to-pm.ts `acceptConverted`) and on save
// (pm-splice.ts), when parsing and converting them gives the PM node they
// stand for, attribute for attribute and mark for mark, except for the
// attributes below, which describe how a node is WRITTEN or a session's own
// bookkeeping, never what it means:
//   - `mdLegacySerialization` (LEGACY_SERIALIZATION_ATTR): the #760 pin, set
//     only by the projection's acceptance; a re-projection cannot know it.
//   - `mdSoftWrapBefore`: pm-soft-wrap-join.ts's session-only note of a soft
//     wrap an Enter split consumed; md-to-pm never sets it.
//   - a `codeBlock`'s fence bookkeeping (#1458, pm-code-block.ts): the fence's
//     characters and length, the closing fence line, the tail, an indented
//     block's prefix and blank line, the line ending. The serializer may
//     lengthen a fence, or write an indented block as a fence, so the bytes
//     of an edited block reload with different values for the same code. The
//     info string (`mdInfo`: language and meta) is meaning, and is compared.
//   - a link mark's `mdAutolink` (#1456): how the link is written (a GFM
//     autolink literal, `<url>`, `[text](href)`), never its target or text.
//   - a code mark's `mdTicks` / `mdPad` (#1456): the backtick run and padding
//     a code span is written with, never its value.
//   - `mdOrdinal` (#1457): an ordered item's digits as written. The list's
//     `start` is the meaning; an item's number follows from its position (or
//     a constant `1. 1. 1.` numbering), so an insert or delete renumbers it.
//   - `mdTailColumn` (#1457): a list's last item's source content column, a
//     floor the serializer keeps so the list never absorbs the next block.
import type { Node as PMNode } from "@tiptap/pm/model";
import { Mark } from "@tiptap/pm/model";

import { LEGACY_SERIALIZATION_ATTR } from "./pm-block-serialize";

/** Attributes the probe ignores: how a node is written, or session bookkeeping, never meaning. */
export const IGNORED_PROBE_ATTRS: ReadonlySet<string> = new Set([
  LEGACY_SERIALIZATION_ATTR,
  "mdSoftWrapBefore",
  "mdFence",
  "mdClose",
  "mdTail",
  "mdIndent",
  "mdBlank",
  "mdEmptyLine",
  "mdLineEnding",
  "mdOrdinal",
  "mdTailColumn",
  // #1457: whether every gap in a list item is a blank line, a way of writing
  // its children (a list item's blank lines are read from the list's spread
  // as well); the arm-3 fingerprint judges what the blank lines mean.
  "mdItemSpread",
  // #1476: whether ANY gap in a list item is a blank line (mdast's
  // `listItem.spread`), drawn only so Read sets the list loose as a renderer
  // would; nothing writes it.
  "mdItemLoose",
]);

export function attrsEqualIgnoring(a: PMNode, b: PMNode): boolean {
  for (const key of new Set([...Object.keys(a.attrs), ...Object.keys(b.attrs)])) {
    if (IGNORED_PROBE_ATTRS.has(key)) continue;
    if (a.attrs[key] !== b.attrs[key]) return false;
  }
  return true;
}

/**
 * #1456: a link's `mdAutolink` (`"literal"`, `"angle"` or null) says how the
 * link is WRITTEN, never where it points or what it reads: the same link
 * written `https://x.test`, `<https://x.test>` or `[https://x.test](https://x.test)`
 * means the same, and a literal whose text no longer implies its URL can
 * only be written `[text](href)`. So the probe reads every value as one, as
 * it does `mdLegacySerialization` on a node; the link's `href`, `title` and
 * text are still compared.
 */
function markAttrValue(mark: Mark, key: string): unknown {
  if (key === "mdAutolink" && mark.type.name === "link") return null;
  // #1456: the same for a code span's backtick run and padding.
  if ((key === "mdTicks" || key === "mdPad") && mark.type.name === "code") return null;
  return mark.attrs[key] as unknown;
}

/** `Mark.sameSet` with a link's `mdAutolink` and a code span's `mdTicks` / `mdPad` left out. */
function sameMarksIgnoring(a: readonly Mark[], b: readonly Mark[]): boolean {
  if (Mark.sameSet(a, b)) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.type !== y.type) return false;
    for (const key of new Set([...Object.keys(x.attrs), ...Object.keys(y.attrs)])) {
      if (markAttrValue(x, key) !== markAttrValue(y, key)) return false;
    }
  }
  return true;
}

/** `a.eq(b)` with the ignored attributes left out at every level. */
export function equalIgnoring(a: PMNode, b: PMNode): boolean {
  if (a === b) return true;
  if (a.type !== b.type || !attrsEqualIgnoring(a, b) || !sameMarksIgnoring(a.marks, b.marks)) return false;
  if (a.isText && a.text !== b.text) return false;
  if (a.childCount !== b.childCount) return false;
  for (let i = 0; i < a.childCount; i++) if (!equalIgnoring(a.child(i), b.child(i))) return false;
  return true;
}
