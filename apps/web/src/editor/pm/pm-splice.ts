// One-model editor, unit U2 (#1451, spec specs/one-model-editor-design.md D2):
// the splice serializer for ONE dirty top-level block.
//
// `serializeDocument` (pm-serialize.ts) aligns the current doc's top-level
// children to the original parse's blocks; a DIRTY aligned block used to be
// re-rendered whole by `serializeBlockNode`, which re-encodes untouched text
// in it (an entity, an escape, a space before a delimiter). Here the current
// node C is walked against its original O and O's source slice:
//
//   - a child that `.eq()`s its aligned original emits that original's source
//     bytes; the bytes between two children that are still neighbours are
//     source bytes too;
//   - a container (blockquote, bulletList, orderedList, listItem) aligns its
//     children with the same LCS `serializeDocument` uses (pm-lcs.ts); a dirty
//     child of the same type recurses; any other change of shape (a child
//     added, removed, moved or retyped, an attribute changed) is a whole-block
//     fallback, counted, except a task item's ticked or unticked box (#1457),
//     whose `[.]` bytes alone are rewritten;
//   - inside a changed textblock (paragraph, heading) the unchanged inline runs
//     emit their source slices and only the changed runs are rendered, with
//     the block's own profile (`renderInlineRun`, pm-block-serialize.ts).
//
// SPLICE BOUNDARIES INSIDE A TEXTBLOCK (the mark-neutral rule). A run cannot
// be cut anywhere: a rendered run inside `**bold**` or `[a link](u)` would get
// its own delimiters, glued to the source's. So the textblock's inlines are
// partitioned into GROUPS at the boundaries of the original mdast's top-level
// phrasing children (a `strong`, a `link`, a bare `text`, an atom) — a mark
// never spans such a boundary in the source — and a group is the unit that
// is either kept verbatim or rendered whole. A group is INTACT when every
// inline node of its original is matched by the LCS to consecutive current
// nodes (so a `[*a* b](u)` whose " b" changed is rendered entire, its "a"
// included). Then, at every boundary between an intact group and a changed
// run, the two adjacent CURRENT nodes must share no mark: if they do (the
// user extended a bold run into the next group, or the source had
// `**a**[**b**](u)`), the intact group joins the changed run, until stable.
// A line ending inside a changed run of a NESTED textblock (a soft wrap in a
// `> ` quote or a list item's continuation) needs the container's line prefix
// this module does not reconstruct: whole-block fallback, counted. So does a
// line ending typed into a heading, which the whole-block render answers by
// restyling the heading as setext.
//
// A changed run is rendered in the context the whole block would give it
// (`renderInlineRun`): the one character before and after it, the enclosing
// constructs, whether it starts the paragraph or follows a hard break, and
// the delimiters the ORIGINAL block's marks use for a new bold or italic. So
// the spliced bytes are the bytes `serializeBlockNode` writes for the block
// read back, except where a source run holds bytes that serializer would not
// write (an entity, an escape): those stay the source's.
//
// THE PROBE (the whole correctness argument). The spliced bytes are
// re-projected the way md-to-pm.ts projects a block (`reprojectBlock`: exactly
// one top-level node, converted, a top-level paragraph's trailing whitespace)
// and the result must equal C, attribute for attribute and mark for mark,
// except for the attributes pm-probe.ts ignores (`IGNORED_PROBE_ATTRS`). Every
// other attribute is read back from the bytes (`mdMarker`, `mdRaw`,
// `mdBullet`, `mdDelimiter`, `start`, `mdSpread`, `mdStyle`,
// `mdSetextUnderline`, `level`, `mdTrailingWhitespace`, `rawText`, a link's
// `href`/`title`) and must agree. Not equal, or anything throws: the block is
// written by `serializeBlockNode(C)`. The #760 reparse guard runs over the
// whole spliced block when a relaxation fired in a run.
//
// THE SAME RULE ON LOAD (#1455, U3.0). md-to-pm.ts's `acceptConverted` makes
// a block editable when its bytes re-project, so the bytes a splice writes are
// read back as the block that wrote them. Arm 3 has preconditions beyond the
// re-projection (an unescaped bracket in text, the mdast fingerprint, a
// trailing CR), so the probe also asks the load rule itself
// (`reprojectsAccepted`): spliced bytes the projection would refuse fall back
// to the whole block rather than reload as an island. The transitional reload gate U2
// carried (a splice was refused unless the whole-block serializer wrote the
// same bytes) is gone with the round-trip rule it stood in for.
//
// Not spliced (whole-block `serializeBlockNode`, counted): `table` (row reuse
// already), `thematicBreak`, `codeBlock`, `frontmatter`, `opaqueBlock`, `pendingBlock`, a marker-only
// paragraph, and every NEW (unaligned) block, which `serializeDocument` never
// sends here. Pure: nothing here logs; the optional observer counts outcomes.
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import type { Heading, Nodes, Paragraph } from "mdast";
import type { ConstructName } from "mdast-util-to-markdown";

import { reprojectsAccepted } from "./md-to-pm";
import { inlineLeaves, leafRangesOf, type Leaf, type SourceSpan } from "./mdast-to-pm";
import { chooseRelaxed, type InlineRunRender, renderInlineRun, serializeBlockNode, taskCheckboxBytes } from "./pm-block-serialize";
import { lcs } from "./pm-lcs";
import { blockPairing, type Pairing } from "./pm-node-spans";
import { attrsEqualIgnoring, IGNORED_PROBE_ATTRS } from "./pm-probe";

// The probe's ignored attributes live in pm-probe.ts; re-exported for callers of this module.
export { IGNORED_PROBE_ATTRS };

/** Why a block was written whole instead of spliced. The `not-spliceable:<type>` family names the node type. */
export type SpliceFallbackReason =
  | `not-spliceable:${string}`
  | "type-changed"
  | "original-unpairable"
  | "attrs-changed"
  | "structure-changed"
  | "empty-original-textblock"
  | "nested-line-break"
  | "heading-line-break"
  | "render-threw"
  | "probe-mismatch"
  | "probe-threw";

export type SpliceOutcome =
  | { kind: "spliced"; construct: string }
  | { kind: "fallback"; reason: SpliceFallbackReason; construct: string };

/** Told the outcome of every `spliceSerializeBlock` call (the corpus harness counts them). */
export type SpliceObserver = (outcome: SpliceOutcome) => void;

// #1458: a `codeBlock` is written whole from its source attributes
// (pm-code-block.ts), which keeps every byte but its content by construction.
const NOT_SPLICEABLE: ReadonlySet<string> = new Set(["table", "thematicBreak", "codeBlock", "frontmatter", "opaqueBlock", "pendingBlock"]);

// -- The original's pairing with its slice: pm-node-spans.ts `blockPairing` (#1462) --

// -- The walk --------------------------------------------------------------------

/** Signals a whole-block fallback from anywhere in the walk. */
class Fallback extends Error {
  constructor(
    readonly reason: SpliceFallbackReason,
    readonly construct: string
  ) {
    super(`pm-splice: ${reason} at ${construct}`);
  }
}

/** The two renders of one block built side by side: every source byte goes to both, a run's relaxed and conservative renders to each. */
class Output {
  relaxed = "";
  conservative = "";
  fired = false;
  source(bytes: string): void {
    this.relaxed += bytes;
    this.conservative += bytes;
  }
  run(render: InlineRunRender): void {
    this.relaxed += render.relaxed;
    this.conservative += render.conservative ?? render.relaxed;
    if (render.conservative !== null) this.fired = true;
  }
}

interface Walk {
  slice: string;
  pairing: Pairing;
  /** The top-level current node, whose profile (the legacy pin) every run takes. */
  block: PMNode;
  /** The top-level original node, whose marks set the delimiters a new mark is written with. */
  original: PMNode;
  out: Output;
}

function children(node: PMNode): PMNode[] {
  const out: PMNode[] = [];
  node.forEach((child) => out.push(child));
  return out;
}

function spanOf(walk: Walk, node: PMNode): SourceSpan {
  const span = walk.pairing.spans.get(node);
  if (span === undefined) throw new Fallback("original-unpairable", node.type.name);
  return span;
}

/** The mdast-util-to-markdown construct a container or textblock enters, so a run's escaping context matches the whole block's. */
function constructOf(node: PMNode): ConstructName[] {
  switch (node.type.name) {
    case "blockquote":
      return ["blockquote"];
    case "bulletList":
    case "orderedList":
      return ["list"];
    case "listItem":
      return ["listItem"];
    case "paragraph":
      return ["paragraph"];
    case "heading":
      return [node.attrs["mdStyle"] === "setext" ? "headingSetext" : "headingAtx"];
    default:
      return [];
  }
}

function spliceNode(current: PMNode, original: PMNode, walk: Walk, constructs: readonly ConstructName[], depth: number): void {
  const span = spanOf(walk, original);
  if (current === original || current.eq(original)) {
    walk.out.source(walk.slice.slice(span.from, span.to));
    return;
  }
  if (current.type !== original.type) throw new Fallback("type-changed", current.type.name);
  const md = walk.pairing.pairs.get(original);
  if (md === undefined) throw new Fallback("original-unpairable", current.type.name);
  switch (current.type.name) {
    case "paragraph":
    case "heading":
      if (md.type !== "paragraph" && md.type !== "heading") throw new Fallback("not-spliceable:marker-only", current.type.name);
      spliceTextblock(current, original, md, walk, [...constructs, ...constructOf(current)], depth);
      return;
    case "blockquote":
    case "bulletList":
    case "orderedList":
    case "listItem":
      spliceContainer(current, original, walk, [...constructs, ...constructOf(current)], depth);
      return;
    default:
      throw new Fallback(`not-spliceable:${current.type.name}`, current.type.name);
  }
}

/** Attributes a ticked or unticked task item changes: its state and its box's bytes. */
const CHECKBOX_ATTRS: ReadonlySet<string> = new Set(["checked", "mdCheckbox"]);

/**
 * #1457: a task item whose only change is its box (`checked`, `mdCheckbox`)
 * keeps its prefix bytes but the box: the item's bytes before its first child
 * end in the original's `[.]` and the whitespace after it, and only those
 * three bytes are rewritten, to what the whole-block serializer writes for
 * the box. `onlyBoxChanged` admits it (a task item on both sides, nothing
 * else changed); `toggledPrefix` is null when the prefix does not end in the
 * original's box (both fall back, `attrs-changed`). The probe re-checks the
 * spliced block like any other.
 */
function onlyBoxChanged(current: PMNode, original: PMNode): boolean {
  if (current.type.name !== "listItem") return false;
  if (typeof current.attrs["checked"] !== "boolean" || typeof original.attrs["checked"] !== "boolean") return false;
  for (const key of new Set([...Object.keys(current.attrs), ...Object.keys(original.attrs)])) {
    if (IGNORED_PROBE_ATTRS.has(key) || CHECKBOX_ATTRS.has(key)) continue;
    if (current.attrs[key] !== original.attrs[key]) return false;
  }
  return true;
}

function toggledPrefix(current: PMNode, original: PMNode, prefix: string): string | null {
  const match = /\[[ xX]\](?=[ \t]*$)/.exec(prefix);
  if (match === null || match[0] !== original.attrs["mdCheckbox"]) return null;
  return prefix.slice(0, match.index) + taskCheckboxBytes(current) + prefix.slice(match.index + match[0].length);
}

function spliceContainer(current: PMNode, original: PMNode, walk: Walk, constructs: readonly ConstructName[], depth: number): void {
  const construct = current.type.name;
  const toggled = !attrsEqualIgnoring(current, original);
  if (toggled && !onlyBoxChanged(current, original)) throw new Fallback("attrs-changed", construct);
  const originals = children(original);
  const currents = children(current);
  if (originals.length !== currents.length || originals.length === 0) throw new Fallback("structure-changed", construct);
  const clean = new Set<number>();
  for (const [oi, ci] of lcs(originals, currents, (a, b) => a === b || a.eq(b))) {
    if (oi !== ci) throw new Fallback("structure-changed", construct);
    clean.add(oi);
  }
  const span = spanOf(walk, original);
  const prefix = walk.slice.slice(span.from, spanOf(walk, originals[0]!).from);
  if (toggled) {
    const written = toggledPrefix(current, original, prefix);
    if (written === null) throw new Fallback("attrs-changed", construct);
    walk.out.source(written);
  } else {
    walk.out.source(prefix);
  }
  for (let k = 0; k < originals.length; k++) {
    const childSpan = spanOf(walk, originals[k]!);
    if (k > 0) walk.out.source(walk.slice.slice(spanOf(walk, originals[k - 1]!).to, childSpan.from));
    if (clean.has(k)) walk.out.source(walk.slice.slice(childSpan.from, childSpan.to));
    else spliceNode(currents[k]!, originals[k]!, walk, constructs, depth + 1);
  }
  walk.out.source(walk.slice.slice(spanOf(walk, originals[originals.length - 1]!).to, span.to));
}

/** A maximal run of the original's inline nodes under one or more whole top-level phrasing children, with its source range. */
interface Group {
  oFrom: number;
  /** Exclusive. */
  oTo: number;
  from: number;
  /** Exclusive. */
  to: number;
}

/** An intact group's place in the current inline sequence. */
interface Intact extends Group {
  cFrom: number;
  /** Exclusive. */
  cTo: number;
}

function sharesMark(a: PMNode | undefined, b: PMNode | undefined): boolean {
  return a !== undefined && b !== undefined && a.marks.some((mark) => mark.isInSet(b.marks));
}

function spliceTextblock(
  current: PMNode,
  original: PMNode,
  md: Paragraph | Heading,
  walk: Walk,
  constructs: readonly ConstructName[],
  depth: number
): void {
  const construct = current.type.name;
  if (!attrsEqualIgnoring(current, original)) {
    // A top-level paragraph's trailing whitespace is bookkeeping the splice
    // writes itself (below); any other attribute change is a different block.
    const onlyTrailing =
      depth === 0 &&
      construct === "paragraph" &&
      Object.keys({ ...current.attrs, ...original.attrs }).every(
        (key) => IGNORED_PROBE_ATTRS.has(key) || key === "mdTrailingWhitespace" || current.attrs[key] === original.attrs[key]
      );
    if (!onlyTrailing) throw new Fallback("attrs-changed", construct);
  }
  const span = spanOf(walk, original);
  const originals = children(original);
  const currents = children(current);
  if (md.children.length === 0 || originals.length === 0) throw new Fallback("empty-original-textblock", construct);
  // A line ending typed into a heading: the whole-block render turns an ATX
  // heading into a setext one for it (mdast-util-to-markdown), which a run
  // cannot; written as `&#xA;` the block would be an island on reload.
  if (construct === "heading" && currents.some((node) => node.isText && /[\r\n]/.test(node.text ?? ""))) {
    throw new Fallback("heading-line-break", construct);
  }

  // Groups: cut the original's inline sequence wherever two neighbouring
  // nodes sit under different top-level phrasing children.
  const leaves: Leaf[] = inlineLeaves(md.children, 0, []);
  const ranges = leafRangesOf(original, leaves);
  const topOf = (child: { position?: { start: { offset?: number }; end: { offset?: number } } }): SourceSpan => {
    const from = child.position?.start.offset;
    const to = child.position?.end.offset;
    if (from === undefined || to === undefined) throw new Fallback("original-unpairable", construct);
    return { from, to };
  };
  const groups: Group[] = [];
  let start = 0;
  for (let i = 0; i < originals.length; i++) {
    const last = i + 1 === originals.length || leaves[ranges[i]!.last]!.top !== leaves[ranges[i + 1]!.first]!.top;
    if (!last) continue;
    groups.push({
      oFrom: start,
      oTo: i + 1,
      from: topOf(md.children[leaves[ranges[start]!.first]!.top]!).from,
      to: topOf(md.children[leaves[ranges[i]!.last]!.top]!).to,
    });
    start = i + 1;
  }

  // Which groups are intact: every node matched, to consecutive current nodes.
  const matched = new Map<number, number>(lcs(originals, currents, (a, b) => a === b || a.eq(b)));
  const intact: Array<Intact | null> = groups.map((group) => {
    const first = matched.get(group.oFrom);
    const last = matched.get(group.oTo - 1);
    if (first === undefined || last === undefined || last - first !== group.oTo - 1 - group.oFrom) return null;
    for (let i = group.oFrom; i < group.oTo; i++) if (matched.get(i) !== first + (i - group.oFrom)) return null;
    return { ...group, cFrom: first, cTo: last + 1 };
  });

  // The mark-neutral rule: an intact group whose edge current node shares a
  // mark with the neighbouring current node of a changed run joins that run.
  for (let changed = true; changed; ) {
    changed = false;
    for (let g = 0; g < intact.length; g++) {
      const group = intact[g];
      if (group === null || group === undefined) continue;
      const left = intact[g - 1];
      const leftIsSource = left !== undefined && left !== null && left.cTo === group.cFrom;
      const right = intact[g + 1];
      const rightIsSource = right !== undefined && right !== null && right.cFrom === group.cTo;
      if (
        (!leftIsSource && sharesMark(currents[group.cFrom - 1], currents[group.cFrom])) ||
        (!rightIsSource && sharesMark(currents[group.cTo], currents[group.cTo - 1]))
      ) {
        intact[g] = null;
        changed = true;
      }
    }
  }

  // Emit: the textblock's lead (`# `), then alternately a changed run and an
  // intact group's bytes, then its tail (a closing sequence, a setext
  // underline, the trailing whitespace).
  const contentFrom = groups[0]!.from;
  const contentTo = groups[groups.length - 1]!.to;
  const lead = walk.slice.slice(span.from, contentFrom);
  // The tail: a setext underline, or a top-level paragraph's trailing
  // whitespace, which is the CURRENT node's bookkeeping (pm-trailing-
  // whitespace.ts moves it on a split or join), as serializeBlockNode writes.
  let tail = walk.slice.slice(contentTo, span.to);
  let tailCore = tail;
  if (depth === 0 && construct === "paragraph") {
    const sourceWs = /[ \t]+$/.exec(tail)?.[0] ?? "";
    const currentWs = typeof current.attrs["mdTrailingWhitespace"] === "string" ? current.attrs["mdTrailingWhitespace"] : "";
    tailCore = tail.slice(0, tail.length - sourceWs.length);
    tail = tailCore + currentWs;
  }
  walk.out.source(lead);
  // A run's context is what the library's `containerPhrasing` would pass to
  // its first and last child inside the whole block: the construct's own lead
  // (`# `, else the "\n" a paragraph — a list item's or a quote's included —
  // and a setext heading see) when the run starts the content, else the one
  // character before it; the one character after it, or "\n" at the end. So
  // the line-start escapes (`#`, `-`, `1.`) and every other context-sensitive
  // escape are decided as in the whole block, and the bytes stay canonical.
  const constructBefore = lead !== "" ? lead.slice(-2) : "\n";

  const emitRun = (cFrom: number, cTo: number, following: string, first: boolean): void => {
    if (cFrom === cTo) return;
    const render = renderInlineRun(walk.block, currents.slice(cFrom, cTo), {
      before: first ? constructBefore : walk.out.relaxed.slice(-1),
      after: following === "" ? "\n" : following.charAt(0),
      constructs,
      atParagraphStart: first && construct === "paragraph",
      afterBreak: cFrom > 0 && currents[cFrom - 1]!.type.name === "hardBreak",
      styleFrom: walk.original,
    });
    if (depth > 0 && /[\r\n]/.test(render.relaxed + (render.conservative ?? ""))) {
      throw new Fallback("nested-line-break", construct);
    }
    walk.out.run(render);
  };

  let cursorC = 0;
  let cursorSource = contentFrom;
  let deletedSinceLast = false;
  let first = true;
  for (let g = 0; g < groups.length; g++) {
    const group = intact[g];
    if (group === null || group === undefined) {
      // The bytes between the previous intact group and this changed one are a
      // container's line prefix (`> `, a list item's continuation indent) when
      // that group ended a line. A changed run would replace them, and the
      // probe cannot see the loss (lazy continuation reads the bare line back
      // as the same paragraph), so the whole block falls back. Only the first
      // changed group after an intact one: at g = 0 the gap is empty.
      if (!deletedSinceLast && depth > 0 && walk.slice.slice(cursorSource, groups[g]!.from) !== "") {
        throw new Fallback("nested-line-break", construct);
      }
      deletedSinceLast = true;
      continue;
    }
    const following = walk.slice.slice(group.from, group.to) || tailCore;
    if (group.cFrom > cursorC) {
      // An inserted run standing where a non-empty source gap was (a line
      // prefix after a hard break) is the same loss as a changed group above.
      if (!deletedSinceLast && depth > 0 && walk.slice.slice(cursorSource, group.from) !== "") {
        throw new Fallback("nested-line-break", construct);
      }
      emitRun(cursorC, group.cFrom, following, first);
    }
    else if (!deletedSinceLast) walk.out.source(walk.slice.slice(cursorSource, group.from));
    walk.out.source(walk.slice.slice(group.from, group.to));
    cursorC = group.cTo;
    cursorSource = group.to;
    deletedSinceLast = false;
    first = false;
  }
  if (currents.length > cursorC) emitRun(cursorC, currents.length, tailCore, first);
  else if (!deletedSinceLast) walk.out.source(walk.slice.slice(cursorSource, contentTo));
  walk.out.source(tail);
}

// -- The probe ---------------------------------------------------------------------

/**
 * Re-project `spliced` as md-to-pm.ts projects a block and compare with
 * `current`: true when they are equal and the projection would accept the
 * bytes as editable on reload. Throws on a conversion it cannot do.
 */
function probe(spliced: string, current: PMNode, schema: Schema): boolean {
  return reprojectsAccepted(schema, spliced, current);
}

function isMarkerOnly(node: PMNode): boolean {
  return node.childCount > 0 && children(node).every((child) => child.type.name === "markerChip");
}

/**
 * Serialize dirty top-level block `current` by splicing the unchanged parts
 * of `original` (the parse's node it is aligned to, projected from
 * `originalSlice`) around its changed ones — see the header. Returns
 * `serializeBlockNode(current)` whenever the splice cannot be proven, so the
 * result is always a serialization of `current`; throws only what
 * `serializeBlockNode` throws.
 */
export function spliceSerializeBlock(
  current: PMNode,
  original: PMNode,
  originalSlice: string,
  schema: Schema,
  observer?: SpliceObserver
): string {
  const fallback = (reason: SpliceFallbackReason, construct: string): string => {
    observer?.({ kind: "fallback", reason, construct });
    return serializeBlockNode(current);
  };
  const construct = current.type.name;
  if (current.type !== original.type) return fallback("type-changed", construct);
  if (NOT_SPLICEABLE.has(construct)) return fallback(`not-spliceable:${construct}`, construct);
  if (construct === "paragraph" && (isMarkerOnly(original) || isMarkerOnly(current))) {
    return fallback("not-spliceable:marker-only", construct);
  }
  const pairing = blockPairing(original, originalSlice);
  if (pairing === null) return fallback("original-unpairable", construct);

  const walk: Walk = { slice: originalSlice, pairing, block: current, original, out: new Output() };
  try {
    spliceNode(current, original, walk, [], 0);
  } catch (error) {
    if (error instanceof Fallback) return fallback(error.reason, error.construct);
    return fallback("render-threw", construct);
  }
  let spliced: string;
  let accepted: boolean;
  try {
    spliced = walk.out.fired ? chooseRelaxed(walk.out.relaxed, walk.out.conservative) : walk.out.relaxed;
    accepted = probe(spliced, current, schema);
  } catch {
    return fallback("probe-threw", construct);
  }
  if (!accepted) return fallback("probe-mismatch", construct);
  observer?.({ kind: "spliced", construct });
  return spliced;
}
