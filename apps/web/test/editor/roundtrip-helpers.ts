// Shared helpers for the round-trip harnesses: the golden corpus
// (golden-roundtrip.test.ts) and the real-corpus measurement
// (corpus-roundtrip.test.ts, #1407 Phase 3). Both edit exactly one top-level
// block the way a user would — a text insertion inside its first text run —
// and need the same notion of "a block you can type into".
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

/** The text every edit-elsewhere check inserts. */
export const EDIT_TEXT = "EDIT-MARKER ";

/** Absolute PM position of the start of top-level child `index`. */
export function posOfChild(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

/**
 * A schema-valid position to splice a plain-text edit inside top-level block
 * `index`, regardless of that block's shape. For a simple block whose first
 * descendant is a text node, this is one character into that text run
 * (mirrors `posOfChild + 2` for a plain paragraph). For a block nested more
 * deeply (blockquote, list, table) where the immediate child isn't text, this
 * walks the block's own subtree to find the first real text run instead of
 * guessing a fixed offset, so it never throws a ProseMirror RangeError.
 */
export function editPositionForBlock(doc: PMNode, index: number): number {
  const start = posOfChild(doc, index);
  const blockNode = doc.child(index);
  const end = start + blockNode.nodeSize;

  let textPos: number | null = null;
  doc.nodesBetween(start, end, (node, pos) => {
    if (textPos !== null) return false;
    if (node.isText) {
      textPos = pos;
      return false;
    }
    return true;
  });

  if (textPos !== null) {
    const textNode = doc.nodeAt(textPos);
    const hasContent = Boolean(textNode?.isText && (textNode.text?.length ?? 0) > 0);
    return hasContent ? textPos + 1 : textPos;
  }

  // No text descendant anywhere in this block (callers filter these out with
  // hasTextDescendant) — fall back to just inside the block's own start.
  return start + 1;
}

/**
 * Issue #760: whether top-level block `index` has any text to type into. A
 * rule (`thematicBreak` atom) does not, and `editPositionForBlock`'s
 * fallback would then insert text just AFTER the atom — outside the block —
 * so such a block is never an edit target.
 */
export function hasTextDescendant(doc: PMNode, index: number): boolean {
  let found = false;
  doc.child(index).descendants((node) => {
    if (found) return false;
    if (node.isText) found = true;
    return !found;
  });
  return found;
}

/** Apply a realistic `EDIT_TEXT` insertion inside top-level block `index` and return the new doc. */
export function editBlock(schema: Schema, doc: PMNode, index: number): PMNode {
  const state0 = EditorState.create({ schema, doc });
  const insertPos = editPositionForBlock(doc, index);
  const tr = state0.tr.insertText(EDIT_TEXT, insertPos);
  return state0.apply(tr).doc;
}

// -- Failure classification (corpus-roundtrip.test.ts, #1407 Phase 3) ---------
//
// A re-serialized block that differs from its source slice is filed under ONE
// short category computed from the two strings, so a corpus report can say
// what kind of loss the projection has without ever printing document text.
// The checks run most-specific first; the first that explains the whole
// difference wins.

/** Index of the first UTF-16 unit where `a` and `b` differ (the shorter length when one is a prefix of the other). */
export function firstDiffOffset(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a.charCodeAt(i) !== b.charCodeAt(i)) return i;
  return n;
}

const ENVELOPE_RE = /<!--\s*@draftmesh\{/g;

/** How many `@draftmesh` marker envelopes open in `text`. */
export function countEnvelopes(text: string): number {
  return text.match(ENVELOPE_RE)?.length ?? 0;
}

/** Every complete `<!-- ... -->` comment carrying a `@draftmesh{` envelope, in order. */
function envelopeComments(text: string): string[] {
  const out: string[] = [];
  const re = /<!--\s*@draftmesh\{[\s\S]*?-->/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) out.push(m[0]);
  return out;
}

const ESCAPABLE = /\\([!-/:-@[-`{-~])/g;
const unescapeAscii = (s: string): string => s.replace(ESCAPABLE, "$1");
const escapeCount = (s: string): number => s.match(ESCAPABLE)?.length ?? 0;
const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
const decodeEntities = (s: string): string =>
  s
    .replace(/&#x([0-9a-f]{1,6});/gi, (m, hex: string) => safeCodePoint(parseInt(hex, 16), m))
    .replace(/&#([0-9]{1,7});/g, (m, dec: string) => safeCodePoint(parseInt(dec, 10), m))
    .replace(/&([a-z]+);/gi, (m, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
function safeCodePoint(cp: number, fallback: string): string {
  try {
    return String.fromCodePoint(cp);
  } catch {
    return fallback;
  }
}
const collapseWs = (s: string): string => s.replace(/\s+/g, " ").trim();
const newlineCount = (s: string): number => s.match(/\n/g)?.length ?? 0;
const sameEmphasis = (s: string): string => s.replace(/_/g, "*");
const LIST_MARKER_RE = /^([ \t>]*)(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)/gm;
const normalizeListMarkers = (s: string): string => s.replace(LIST_MARKER_RE, "$1\u2022");
const stripIndent = (s: string): string => s.replace(/^[ \t]+/gm, "");
const normalizeHeading = (s: string): string =>
  s
    .replace(/^ {0,3}#{1,6}(?=[ \t]|$)[ \t]*/gm, "")
    .replace(/[ \t]+#+[ \t]*$/gm, "")
    .replace(/\n {0,3}(=+|-+)[ \t]*$/, "")
    .trim();
const normalizeTable = (s: string): string =>
  s
    .split("\n")
    .map((line) => line.replace(/\r$/, "").split("|").map((cell) => (/^\s*:?-+:?\s*$/.test(cell) ? "-" : cell.trim())).filter((cell, i, all) => !(cell === "" && (i === 0 || i === all.length - 1))).join("|"))
    .join("\n");
const RULE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*\r?$/;
const normalizeBackticks = (s: string): string => s.replace(/`+/g, "`");

const stripTaskCheckbox = (s: string): string => s.replace(/^([ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[[ xX]\][ \t]+/gm, "$1");
const collapseBlankLines = (s: string): string => s.replace(/\n(?:[ \t>]*\n)+/g, "\n");
const stripEmphasisDelimiters = (s: string): string => s.replace(/[*_]+/g, "");

/**
 * One normalization the classifier may apply to BOTH strings, in this fixed
 * order: `name` is its short name inside a `mixed:` category, `single` its
 * category when it alone explains the difference (a function when the name
 * depends on the direction of the change).
 */
interface Step {
  name: string;
  single: string | ((source: string, output: string) => string);
  apply: (s: string) => string;
  tableOnly?: boolean;
}

const STEPS: readonly Step[] = [
  { name: "line-endings", single: "line-ending-changed", apply: (s) => s.replace(/\r/g, "") },
  { name: "trailing-ws", single: "trailing-whitespace", apply: (s) => s.replace(/[ \t]+$/gm, "") },
  {
    name: "escaping",
    single: (source, output) => {
      const delta = escapeCount(output) - escapeCount(source);
      return delta > 0 ? "escaping-added" : delta < 0 ? "escaping-removed" : "escaping-moved";
    },
    apply: unescapeAscii,
  },
  { name: "entities", single: "entity-encoding-changed", apply: decodeEntities },
  { name: "task-checkbox", single: "task-checkbox-dropped", apply: stripTaskCheckbox },
  { name: "emphasis-marker", single: "emphasis-marker-changed", apply: sameEmphasis },
  { name: "list-marker", single: "list-marker-changed", apply: normalizeListMarkers },
  { name: "list-indent", single: "list-indent-changed", apply: stripIndent },
  { name: "blank-lines", single: "blank-lines-changed", apply: collapseBlankLines },
  { name: "table-padding", single: "table-padding", apply: normalizeTable, tableOnly: true },
  { name: "heading-style", single: "heading-style-changed", apply: normalizeHeading },
  { name: "backticks", single: "code-span-delimiter-changed", apply: normalizeBackticks },
  {
    name: "rewrap",
    single: (source, output) => {
      const delta = newlineCount(source) - newlineCount(output);
      return delta > 0 ? "hard-wrap-joined" : delta < 0 ? "line-split-added" : "whitespace-only";
    },
    apply: collapseWs,
  },
  { name: "emphasis-placement", single: "emphasis-placement-changed", apply: stripEmphasisDelimiters },
];

/** Whether `source` and `output` agree once every step in `steps` has been applied to both, in order. */
function agreeUnder(steps: readonly Step[], source: string, output: string): boolean {
  let a = source;
  let b = output;
  for (const step of steps) {
    a = step.apply(a);
    b = step.apply(b);
  }
  return a === b;
}

/**
 * The short reason category for a re-serialization `output` that differs from
 * its `source` slice, or null when they are identical. `nodeType` is the PM
 * (or mdast) node type the output came from; only `table` changes the
 * outcome (cell padding). Never returns document text.
 *
 * Marker envelope bytes are checked first. Then each normalization in STEPS
 * is tried alone: the first that explains the whole difference names it.
 * Failing that, all of them together: if they explain it, the category is
 * `mixed:` plus the steps that cannot be left out. Otherwise `other`.
 */
export function classifyRoundTripDiff(source: string, output: string, nodeType = ""): string | null {
  if (source === output) return null;
  const srcMarkers = envelopeComments(source);
  const outMarkers = envelopeComments(output);
  if (srcMarkers.length !== outMarkers.length || srcMarkers.some((m, i) => m !== outMarkers[i])) {
    return "marker-bytes-changed";
  }
  if (RULE_RE.test(source) && RULE_RE.test(output)) return "thematic-break-style-changed";
  const steps = STEPS.filter((step) => !step.tableOnly || nodeType === "table");
  for (const step of steps) {
    if (step.apply(source) === step.apply(output)) {
      return typeof step.single === "string" ? step.single : step.single(source, output);
    }
  }
  if (!agreeUnder(steps, source, output)) return "other";
  // The steps that cannot be left out, then (when two steps can each stand in
  // for the other, so neither is strictly needed) the first of the rest, in
  // order, until the set explains the difference on its own.
  const needed = new Set(steps.filter((step) => !agreeUnder(steps.filter((other) => other !== step), source, output)));
  const chosen = new Set(needed);
  const explains = (set: ReadonlySet<Step>): boolean => agreeUnder(steps.filter((s) => set.has(s)), source, output);
  for (const step of steps) {
    if (explains(chosen)) break;
    chosen.add(step);
  }
  for (const step of steps) {
    if (needed.has(step) || !chosen.has(step)) continue;
    chosen.delete(step);
    if (!explains(chosen)) chosen.add(step);
  }
  return `mixed:${steps.filter((step) => chosen.has(step)).map((step) => step.name).join("+")}`;
}

// -- Span builder checks (one-model editor U1, #1451) --------------------------
//
// mdast-to-pm.ts builds md-to-pm.ts's doc from one whole-document mdast parse
// and records each node's source span. Shared by its unit test and the corpus
// harness's inv5. Like the classifier above, every result is a short category,
// never document text.

interface SpanSource {
  from: number;
  to: number;
}

interface SpannedBuild {
  doc: PMNode;
  spans: WeakMap<PMNode, SpanSource>;
  blocks: ReadonlyArray<{ node: PMNode; from: number; to: number }>;
}

/** Atoms whose span must slice to their verbatim source attribute. */
const VERBATIM_ATTR: Readonly<Record<string, string>> = {
  opaqueBlock: "rawText",
  thematicBreak: "rawText",
  image: "rawText",
  markerChip: "rawText",
  hardBreak: "mdRaw",
};

/**
 * Every way `built` breaks the span invariants, as categories:
 *  - every node (the doc, each block, inline atom and text node) has a span
 *    inside [0, source.length];
 *  - a child's span nests inside its parent's, and siblings are ordered and
 *    do not overlap;
 *  - `blocks[i]` is `doc.child(i)` with that child's span, and (when
 *    `ranges`, md-to-pm's ParseResult blocks, is given) equals ranges[i];
 *  - an island's (and every verbatim atom's) span slices to its rawText.
 */
export function spanInvariantViolations(
  source: string,
  built: SpannedBuild,
  ranges?: ReadonlyArray<{ from: number; to: number }>
): string[] {
  const out: string[] = [];
  const visit = (node: PMNode, parent: SpanSource | null): void => {
    const span = built.spans.get(node);
    const type = node.type.name;
    if (span === undefined) {
      out.push(`missing-span:${type}`);
      node.forEach((child) => visit(child, null));
      return;
    }
    if (span.from < 0 || span.to > source.length || span.from > span.to) out.push(`out-of-range:${type}`);
    if (parent !== null && (span.from < parent.from || span.to > parent.to)) out.push(`not-nested:${type}`);
    const attr = VERBATIM_ATTR[type];
    if (attr !== undefined && source.slice(span.from, span.to) !== node.attrs[attr]) out.push(`verbatim-mismatch:${type}`);
    let previous: SpanSource | null = null;
    node.forEach((child) => {
      const childSpan = built.spans.get(child);
      if (childSpan !== undefined && previous !== null && childSpan.from < previous.to) out.push(`sibling-overlap:${child.type.name}`);
      if (childSpan !== undefined) previous = childSpan;
      visit(child, span);
    });
  };
  visit(built.doc, null);

  const blockCount = built.blocks.length;
  if (blockCount > 0 && blockCount !== built.doc.childCount) out.push("blocks-not-doc-children");
  built.blocks.forEach((block, i) => {
    if (i < built.doc.childCount && block.node !== built.doc.child(i)) out.push("block-node-not-doc-child");
    const span = built.spans.get(block.node);
    if (span !== undefined && (span.from !== block.from || span.to !== block.to)) out.push("block-span-not-block-range");
  });
  if (ranges !== undefined) {
    if (ranges.length !== blockCount) out.push("block-count-differs-from-projection");
    else ranges.forEach((range, i) => {
      if (range.from !== built.blocks[i]!.from || range.to !== built.blocks[i]!.to) out.push("block-range-differs-from-projection");
    });
  }
  return out;
}

/**
 * Top-level agreement between md-to-pm.ts's doc (`projected`) and the span
 * builder's (`built`): how many top-level blocks `.eq()`, and a category for
 * each that does not, `<projected type>-><built type>:<reason>`, with its
 * top-level index (-1 when the block counts differ).
 */
export function compareTopLevel(
  projected: PMNode,
  built: PMNode
): { agree: number; disagreements: Array<{ index: number; category: string }> } {
  if (projected.childCount !== built.childCount) return { agree: 0, disagreements: [{ index: -1, category: "doc:block-count" }] };
  let agree = 0;
  const disagreements: Array<{ index: number; category: string }> = [];
  for (let i = 0; i < projected.childCount; i++) {
    const a = projected.child(i);
    const b = built.child(i);
    if (a.eq(b)) {
      agree++;
      continue;
    }
    let reason: string;
    if (a.type !== b.type) {
      reason = a.type.name === "opaqueBlock" ? "island-became-editable" : b.type.name === "opaqueBlock" ? "editable-became-island" : "type";
    } else if (a.type.name === "opaqueBlock") {
      reason = (["kind", "rawText", "sourceFrom"] as const).find((key) => a.attrs[key] !== b.attrs[key]) ?? "attrs";
    } else if (!a.sameMarkup(b)) {
      reason = "attrs";
    } else if (a.textContent !== b.textContent) {
      reason = "text";
    } else {
      reason = "structure-or-marks";
    }
    disagreements.push({ index: i, category: `${a.type.name}->${b.type.name}:${reason}` });
  }
  return { agree, disagreements };
}
