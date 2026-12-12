// PM -> markdown serializer for ONE top-level block node (Phase 2a).
//
// This is the inverse of md-to-pm.ts's convertNode/convertInlines: it walks a
// PM node back into an mdast tree, then hands that tree to
// mdast-util-to-markdown. md-to-pm.ts uses the result as a "round-trip
// probe" — a block is only classified editable if serializing the
// just-parsed node reproduces the exact source slice; otherwise it degrades
// to an opaqueBlock. That means this file must NOT import from md-to-pm.ts
// (it would be circular) and must stay a pure function of the PM node it's
// given. The one parse it shares with md-to-pm.ts (the #760 reparse guard's)
// lives in pm-mdast.ts for exactly that reason.
import type {
  BlockContent,
  Nodes,
  Root,
  Blockquote,
  Break,
  Code,
  Heading,
  Html,
  InlineCode,
  Link,
  List,
  ListContent,
  Paragraph,
  Parents,
  PhrasingContent,
  ThematicBreak,
} from "mdast";
import { defaultHandlers, toMarkdown } from "mdast-util-to-markdown";
import type {
  ConstructName,
  Handle,
  Handlers,
  Info,
  Join,
  Options as ToMarkdownOptions,
  State,
  Unsafe,
} from "mdast-util-to-markdown";
import { Fragment, type Mark, type Node as PMNode } from "@tiptap/pm/model";

import { parseBlockMdast } from "./pm-mdast";
import { serializeCodeBlock } from "./pm-code-block";

/** A mdast `break` carrying the exact source span it was parsed from, read back by our custom `break` handler. */
type RawBreak = Break & { mdRaw: string };
/** #1456: a link carrying how it was written (pm-schema.ts `mdAutolink`), read back by `makeLinkHandler`. */
type RawLink = Link & { mdAutolink?: unknown };
/** #1456: a GFM strikethrough (mdast `delete`) carrying its delimiter, written by `DELETE_HANDLER`. */
interface RawDelete {
  type: "delete";
  children: PhrasingContent[];
  mdMarker: "~" | "~~";
}
type RawParagraph = Paragraph & { mdTrailingWhitespace: string };
/** #1456: a code span carrying how it was written (pm-schema.ts `mdTicks` / `mdPad`), read back by `CODE_HANDLER`. */
type RawInlineCode = InlineCode & { mdTicks?: unknown; mdPad?: unknown };

/** Private tag used only while rendering one mdast tree. */
const MARKER_ONLY_LIST_HTML = Symbol("markerOnlyListHtml");
type MarkerOnlyListHtml = Html & { [MARKER_ONLY_LIST_HTML]: true; blankLinesAfter: number };

function isMarkerOnlyListHtml(node: { type: string }): node is MarkerOnlyListHtml {
  return node.type === "html" && MARKER_ONLY_LIST_HTML in node;
}

/** Private tag on a nested table's verbatim lines, for its join (#1228). */
const NESTED_TABLE_HTML = Symbol("nestedTableHtml");

function isNestedTableHtml(node: { type: string }): boolean {
  return node.type === "html" && NESTED_TABLE_HTML in node;
}

/** #1457: private tag on a list code atom's verbatim lines; `indented` for indented (not fenced) code. */
const LIST_CODE_HTML = Symbol("listCodeHtml");
type ListCodeHtml = Html & { [LIST_CODE_HTML]: { indented: boolean } };

function isListCodeHtml(node: { type: string }): node is ListCodeHtml {
  return node.type === "html" && LIST_CODE_HTML in node;
}

/**
 * Thrown by `serializeBlockNode` (via `wrapMark`/`convertBlockNode`'s
 * `default:` cases) when it's handed a mark or node type it has no conversion
 * for. Today this is unreachable from ordinary user input — pm-schema.ts's
 * `pmExtensions()` is manually curated to only expose types this file
 * handles — but nothing enforces that sync, so every call site on the live
 * editing path (pm-editor.tsx's memoized `serialize()`, which document-view.tsx's
 * saves and `switchMode` read through) must still catch this rather than let it propagate. `kind`
 * distinguishes which switch tripped; `typeName` is the offending PM type's
 * name, both useful for telemetry without needing to parse the message text.
 */
export class PmSerializeError extends Error {
  constructor(
    public readonly kind: "node" | "mark",
    public readonly typeName: string,
    message: string
  ) {
    super(message);
    this.name = "PmSerializeError";
  }
}

/**
 * Style choices observed while walking the PM tree, used to configure
 * mdast-util-to-markdown for this specific block. "First seen" (in document
 * order) wins when a block mixes styles (e.g. `**bold**` and `__also
 * bold__`) — a real mix can never round-trip byte-exact anyway, so whichever
 * option we pick, the probe in md-to-pm.ts demotes the block to opaque. The
 * choice only matters for making the common (single-style) case reproduce
 * exactly.
 */
interface CollectedStyle {
  bullet?: "-" | "*" | "+";
  bulletOrdered?: "." | ")";
  emphasis?: "*" | "_";
  strong?: "*" | "_";
  /**
   * Not observed but SET by serializeBlockNode before the walk (#760): how
   * `groupInlines` chooses the mark to peel. It rides on this object because
   * it is the one value threaded through every converter.
   */
  grouping?: Grouping;
  /**
   * #1456: SET, like `grouping`, from the render's `RelaxPass`: true on the
   * relaxed pass, the only one that writes a literal autolink bare, so the
   * only one where `groupInlines` peels an outer mark over it.
   */
  relax?: boolean;
  /** #1456: SET for a table cell's render, where a literal holding `|` is not written bare (`literalAutolinkText`). */
  inTable?: boolean;
}

/**
 * Issue #760: how `groupInlines` picks the mark to peel.
 *  - `"d6"`: the longest run among bold/italic/link (D6).
 *  - `"d6-astral-safe"`: D6, except it never takes the longer run next to an
 *    astral character (see `touchesAstral`). Used only when the `"d6"` render
 *    encoded one (`needsAstralSafeRetry`).
 *  - `"legacy"`: `marks[0]`, exactly the pre-#760 grouping (a pinned block,
 *    see `LEGACY_SERIALIZATION_ATTR`).
 */
type Grouping = "d6" | "d6-astral-safe" | "legacy";

/** Collect this PM node's own inline (text-level) children as an array, in document order. */
function inlineChildren(node: PMNode): PMNode[] {
  const out: PMNode[] = [];
  node.forEach((child) => out.push(child));
  return out;
}

/** Collect this PM node's own block-level children as an array, in document order. */
function blockChildren(node: PMNode): PMNode[] {
  const out: PMNode[] = [];
  node.forEach((child) => out.push(child));
  return out;
}

function leafToPhrasing(node: PMNode): PhrasingContent {
  if (node.type.name === "hardBreak") {
    const mdRaw = typeof node.attrs["mdRaw"] === "string" ? node.attrs["mdRaw"] : "\\\n";
    const raw: RawBreak = { type: "break", mdRaw };
    return raw;
  }
  if (node.type.name === "markerChip") {
    // Verbatim marker bytes, contributed as an mdast `html` node so
    // mdast-util-to-markdown emits them unescaped at exactly this position —
    // the inverse of md-to-pm.ts's convertInlines "html" case.
    const rawText = typeof node.attrs["rawText"] === "string" ? node.attrs["rawText"] : "";
    const html: Html = { type: "html", value: rawText };
    return html;
  }
  if (node.type.name === "image") {
    // Issue #170: same verbatim-bytes contract as markerChip. The node's
    // `rawText` IS the exact source span md-to-pm.ts parsed it from, and the
    // node is an atom with no editable interior, so emitting it as an mdast
    // `html` node reproduces every inline image form byte-for-byte without
    // this serializer having to re-derive markdown punctuation (destination
    // escaping, angle brackets, title quoting). Emitting a real mdast `image`
    // instead would normalize those and demote most images to islands via
    // md-to-pm.ts's round-trip probe. See pm-schema.ts's ImageNode.
    const rawText = typeof node.attrs["rawText"] === "string" ? node.attrs["rawText"] : "";
    const html: Html = { type: "html", value: rawText };
    return html;
  }
  if (node.type.name === "htmlInline") {
    // #1456: the same verbatim-bytes contract, for an inline HTML token.
    const rawText = typeof node.attrs["rawText"] === "string" ? node.attrs["rawText"] : "";
    const html: Html = { type: "html", value: rawText };
    return html;
  }
  return { type: "text", value: node.text ?? "" };
}

function wrapMark(mark: Mark, children: PhrasingContent[], style: CollectedStyle): PhrasingContent {
  switch (mark.type.name) {
    case "bold": {
      const marker = typeof mark.attrs["mdMarker"] === "string" ? mark.attrs["mdMarker"] : "**";
      if (style.strong === undefined) {
        style.strong = marker.charAt(0) === "_" ? "_" : "*";
      }
      const strong: import("mdast").Strong = { type: "strong", children };
      return strong;
    }
    case "italic": {
      const marker = typeof mark.attrs["mdMarker"] === "string" ? mark.attrs["mdMarker"] : "*";
      if (style.emphasis === undefined) {
        style.emphasis = marker === "_" ? "_" : "*";
      }
      const emphasis: import("mdast").Emphasis = { type: "emphasis", children };
      return emphasis;
    }
    case "link": {
      const href = typeof mark.attrs["href"] === "string" ? mark.attrs["href"] : "";
      const title = typeof mark.attrs["title"] === "string" ? mark.attrs["title"] : null;
      const link: RawLink = { type: "link", url: href, title, children, mdAutolink: mark.attrs["mdAutolink"] };
      return link;
    }
    case "strike": {
      // #1456: no library handler; `DELETE_HANDLER` writes it.
      const strike: RawDelete = { type: "delete", children, mdMarker: mark.attrs["mdMarker"] === "~" ? "~" : "~~" };
      return strike as unknown as PhrasingContent;
    }
    default:
      throw new PmSerializeError(
        "mark",
        mark.type.name,
        `serializeBlockNode: unsupported mark type "${mark.type.name}"`
      );
  }
}

/** Marks D6 may choose to peel outermost; `code` stays innermost and the suggest marks carry no syntax. */
const OUTER_MARK_NAMES: ReadonlySet<string> = new Set(["bold", "italic", "link", "strike"]);

/**
 * True when no mark continues across the boundary before `nodes[end]` — the
 * run `[…, end)` can close without splitting another span there. When two
 * spans PARTIALLY overlap (`*e[mph*] owne**` with italic over "emph" and bold
 * over "mph owne"), one must be split, and the split leaves two delimiter runs
 * of the same character touching (`***` then `**`), which CommonMark reads as
 * one run. D6 only overrides the old choice when its longer run ends cleanly,
 * so it never introduces such a split the old grouping did not already make.
 */
function closesCleanly(nodes: readonly PMNode[], end: number): boolean {
  if (end >= nodes.length) return true;
  const last = nodes[end - 1]!.marks;
  const next = nodes[end]!.marks;
  return !last.some((mark) => mark.isInSet(next));
}

/**
 * True when the run `[start, end)` has an astral character right outside it:
 * the text after it starts with a high surrogate, or the text before it ends
 * with a low surrogate. mdast-util-to-markdown may have to encode the
 * character next to a `*`/`_` run as a character reference. 2.2.0 writes the
 * astral character whole (`&#x1F600;`, #1228); 2.1.2 split it and left a lone
 * surrogate on disk. Either way, peeling bold over a link or other delimiter
 * puts an attention run where the old grouping had `)`, `]` or none, and the
 * old grouping kept the raw character, so D6 declines such a run when the
 * render shows the encoding (`needsAstralSafeRetry`).
 */
function touchesAstral(nodes: readonly PMNode[], start: number, end: number): boolean {
  const after = end < nodes.length && nodes[end]!.isText ? (nodes[end]!.text ?? "") : "";
  const before = start > 0 && nodes[start - 1]!.isText ? (nodes[start - 1]!.text ?? "") : "";
  const head = after.charCodeAt(0);
  const tail = before.charCodeAt(before.length - 1);
  return (head >= 0xd800 && head <= 0xdbff) || (tail >= 0xdc00 && tail <= 0xdfff);
}

/**
 * Group a run of PM inline (leaf) nodes into mdast phrasing content, honoring
 * each node's mark stack. Algorithm: peel one mark shared by a maximal run of
 * consecutive nodes, wrap that run's (mark-stripped) recursion in the
 * corresponding mdast node, and continue past the run.
 *
 * Which mark is peeled (issue #760, D6): PM orders a node's marks by schema
 * RANK, not by source nesting, so `marks[0]` is not necessarily the outer
 * delimiter — `*a **b** c*` gives "b" the marks [bold, italic], and peeling
 * `bold` first split the outer emphasis into `*a* ***b*** *c*`. So among
 * `bold`, `italic` and `link`, the mark whose run of consecutive nodes
 * CONTAINING it is longest is peeled; a tie keeps the old `marks[0]` choice
 * (today's output). Marks with the same extent (`**[x](u)**` versus
 * `[**x**](u)`) cannot be told apart from PM marks and keep `marks[0]`, so
 * those sources stay islands through md-to-pm.ts's probe. The longer run is
 * taken only when it ends cleanly (`closesCleanly`): for partially
 * overlapping spans the old choice stands.
 *
 * `code` is a special case: it's always the innermost mark in this
 * projection (see md-to-pm.ts's convertInlines) and is never chosen by the
 * rule above, so a run whose peeled mark is `code` becomes a leaf
 * `inlineCode` node directly, with no further recursion.
 */
function groupInlines(inputNodes: PMNode[], style: CollectedStyle): PhrasingContent[] {
  // #1456: a code span holds text only. A code mark toggled over a range
  // also lands on the atoms in it (an image, a marker chip, an inline HTML
  // token), and a code run is written as its text: the atom would vanish.
  // Such an atom is written outside the span instead.
  const nodes = inputNodes.map((node) => {
    if (node.isText) return node;
    const code = node.marks.find((mark) => mark.type.name === "code");
    return code === undefined ? node : node.mark(code.removeFromSet(node.marks));
  });
  // #1456: adjacent strike runs are ONE strike, whatever delimiter (`mdMarker`)
  // each remembers, as adjacent code is one code span: GFM cannot write two
  // touching strikes (`~a~~~b~~` is one run of tildes). Every node of a run of
  // consecutive struck nodes takes the first one's strike.
  let runStrike: Mark | null = null;
  for (let k = 0; k < nodes.length; k++) {
    const strike = nodes[k]!.marks.find((mark) => mark.type.name === "strike");
    if (strike === undefined) {
      runStrike = null;
      continue;
    }
    if (runStrike === null) runStrike = strike;
    else if (!strike.eq(runStrike)) nodes[k] = nodes[k]!.mark(runStrike.addToSet(strike.removeFromSet(nodes[k]!.marks)));
  }
  const out: PhrasingContent[] = [];
  let i = 0;
  while (i < nodes.length) {
    const node = nodes[i]!;
    let firstMark = node.marks[0];
    if (firstMark === undefined) {
      out.push(leafToPhrasing(node));
      i++;
      continue;
    }

    let j = i + 1;
    while (j < nodes.length) {
      const nextFirstMark = nodes[j]!.marks[0];
      if (nextFirstMark === undefined) break;
      // #1456: adjacent code text is ONE code span whatever form each piece
      // remembers (`mdTicks` / `mdPad`): two spans written back to back
      // (`` ``a`` `b` ``) would read back as one span holding backticks.
      const sameCode = firstMark.type.name === "code" && nextFirstMark.type === firstMark.type;
      if (!sameCode && !firstMark.eq(nextFirstMark)) break;
      j++;
    }
    const grouping = style.grouping ?? "d6";
    for (const candidate of grouping === "legacy" ? [] : node.marks) {
      if (!OUTER_MARK_NAMES.has(candidate.type.name)) continue;
      let k = i + 1;
      while (k < nodes.length && candidate.isInSet(nodes[k]!.marks)) k++;
      if (grouping === "d6-astral-safe" && touchesAstral(nodes, i, k)) continue;
      if (k > j && closesCleanly(nodes, k)) {
        firstMark = candidate;
        j = k;
      }
    }
    // #1456: a literal autolink WRITTEN BARE holds no markup, so it is the
    // innermost of the marks that cover it (`*https://x.test*`). PM's rank
    // puts `link` first, which would wrap the emphasis inside the link and
    // lose the literal form: peel another outer mark over it first. Only on
    // the relaxed pass and only while it is written bare: otherwise the link
    // stays outermost (PM's rank), so the save writes `[*…*](url)` /
    // `[~~…~~](url)`, which reloads editable (`*<url>*` would not).
    if (firstMark.type.name === "link" && style.relax === true && literalRunText(nodes, i, firstMark, style.inTable === true) !== null) {
      const outer = node.marks.find((mark) => mark !== firstMark && OUTER_MARK_NAMES.has(mark.type.name));
      if (outer !== undefined) {
        let k = i + 1;
        while (k < nodes.length && outer.isInSet(nodes[k]!.marks)) k++;
        firstMark = outer;
        j = k;
      }
    }
    const peeled = firstMark;
    const run = nodes.slice(i, j);

    if (firstMark.type.name === "code") {
      const value = run.map((n) => n.text ?? "").join("");
      // #1456: the first piece's remembered form; `CODE_HANDLER` keeps it only while it fits the value.
      const inlineCode: RawInlineCode = { type: "inlineCode", value, mdTicks: firstMark.attrs["mdTicks"], mdPad: firstMark.attrs["mdPad"] };
      out.push(inlineCode);
      i = j;
      continue;
    }

    if (firstMark.type.name === "suggestIns" || firstMark.type.name === "suggestDel") {
      // Pending type-over suggestion marks (pm-suggest-marks.ts) carry no
      // markdown syntax of their own — the suggest-capture plugins strip
      // them (turning the range into a real `@draftmesh` marker) before a
      // doc ever reaches this serializer. If one somehow arrives here
      // anyway, serialize the run transparently (as if unmarked) rather than
      // inventing syntax or throwing.
      const unmarked = run.map((n) => n.mark(peeled.removeFromSet(n.marks)));
      out.push(...groupInlines(unmarked, style));
      i = j;
      continue;
    }

    const stripped = run.map((n) => n.mark(peeled.removeFromSet(n.marks)));
    const children = groupInlines(stripped, style);
    // #1456: a strike over nothing but whitespace has no way to be written
    // (no `~` run can open or close against whitespace on both sides, and
    // the library's own encoding would leave it unparseable): drop the mark.
    if (firstMark.type.name === "strike" && run.every((n) => n.isText && /^[ \t\r\n]*$/.test(n.text ?? ""))) {
      out.push(...children);
      i = j;
      continue;
    }
    out.push(wrapMark(firstMark, children, style));
    i = j;
  }
  return out;
}

// -- List geometry (#1457, one-model editor U3.2) ------------------------------
//
// Each list item writes its own lead, marker, gap and task checkbox
// (pm-schema.ts's listItem attributes, read from the source by md-to-pm.ts),
// and each list its own bullet or delimiter. The values are resolved per list
// in `convertList` (below) and stamped on the mdast nodes, read back by the
// `list` and `listItem` handlers of `blockMarkdownOptions`. Defaults write
// exactly what `listItemIndent: "one"` wrote before.
//
// Backstops (an edit must never write geometry that reparses as a different
// structure, since the whole-block fallback is saved even when the splice's
// probe refuses it):
//  - a lead over 3, or one reaching the previous sibling item's content
//    column (it would nest under it, or continue it), is written as none;
//  - an item whose first line is written empty (its first paragraph has no
//    text) has its content column one past the marker, whatever its gap
//    (CommonMark: an item starting with a blank line), so its continuation
//    lines, the next sibling's lead and the last item's tail floor all
//    measure that column, and a task item writes no checkbox (`- [ ]` alone
//    reloads as a plain item whose text is `[ ]`);
//  - #1470: an item whose emptied first line has more blocks after it is
//    written in a form CommonMark reads as the same item (`itemFormOf`): the
//    next block moves up onto the marker line (`- b`, `-    - b`), or, where
//    it cannot, the bare marker is followed by that block on the very next
//    line (an item may start with at most one blank line, so `-\n\n  b`
//    would put `b` outside it). The empty line itself has no markdown form;
//  - #1470: an empty item cannot interrupt a paragraph (a bare `-` under a
//    paragraph line is a setext underline, a bare `1.` lazy text), so a list
//    whose first line is a bare marker always follows a blank line
//    (`joinBareMarkerList`; pm-serialize.ts does the same between top-level
//    blocks). Where the source was tight, that makes the item loose: the only
//    form that keeps the structure. #1507: the same for a nested ordered list
//    moved onto the marker line that starts at another number (`1. 2. b`),
//    and a table, fence or nested list whose first line keeps leading spaces
//    is not moved there (they would widen the gap);
//  - #1472: a block written after a nested list in the same item stays the
//    outer item's: a blank line before a table or a paragraph the nested
//    list would take as lazy text and before a block an empty last item
//    would hold, the last item widened past the block's first line, or an empty
//    comment between them where no such form exists (`joinAfterNestedList`);
//  - a gap that is not 1-4 spaces is written as one space;
//  - a renumbered item whose ordinal changes width keeps its content column
//    by resizing its gap (within 1-4), so the lines it owns stay its own;
//  - a plain item whose content starts with `[ ]`, `[x]` or `[X]` and
//    whitespace gets its `[` escaped, or it would reload as a task item.

/** The resolved first-line geometry of one mdast list item, stamped by `convertList`. */
interface ItemGeometry {
  lead: string;
  /** The ordered item's digits; null for a bullet item. */
  ordinal: string | null;
  gap: string;
  /** `[ ]` / `[x]` / `[X]` plus the whitespace after it, or "" for a plain item (and for a blank-start one). */
  checkbox: string;
  /** The first line is written empty (the bare marker): the content column is lead + marker + 1. */
  blankStart: boolean;
  /**
   * #1470, #1507: the item's first line cannot interrupt a paragraph: it is
   * its bare marker, or a chain of markers one of which cannot
   * (`lineCannotInterrupt`).
   */
  cannotInterrupt: boolean;
  /** #1470: the item's emptied first line is followed by its next block on the very next line (no blank line). */
  tightAfterBlank: boolean;
}

function isEmptyParagraph(node: PMNode | null | undefined): boolean {
  return node !== null && node !== undefined && node.type.name === "paragraph" && node.childCount === 0;
}

/** An item whose first line is written empty: its first child is a paragraph with no content. */
function startsBlank(item: PMNode): boolean {
  const first = item.firstChild;
  return first === null || isEmptyParagraph(first);
}

/**
 * #1470: how an item whose first paragraph is empty writes its children.
 *  - `plain`: its first paragraph has content (nothing to decide);
 *  - `blank`: only empty paragraphs, written as the bare marker;
 *  - `pullUp`: the first block after the empty ones (`skip` of them) is
 *    written on the marker line, the empty ones not at all;
 *  - `bareThen`: the bare marker line, then that block on the next line (the
 *    empty paragraphs between are not written). For a block that cannot sit
 *    on the marker line, or a list whose own first line is already two bare
 *    markers (three in a row, `- - -`, is a thematic break);
 *  - `boxThen`: a list's first task item, which keeps its `- [ ]` line (the
 *    U3.2 rule for an emptied first task item), then that block. A paragraph
 *    is never left there: `[ ]` would join it as text.
 */
type ItemForm =
  | { kind: "plain" | "blank" }
  | { kind: "pullUp" | "bareThen" | "boxThen"; skip: number };

/** Block types that read the same on an item's marker line as on the line after it (verified with mdast-util-from-markdown + gfm). */
const PULL_UP_TYPES: ReadonlySet<string> = new Set(["paragraph", "table", "blockquote", "heading", "bulletList", "orderedList"]);

function itemFormOf(item: PMNode, index: number): ItemForm {
  if (!startsBlank(item) || item.firstChild === null) return { kind: item.firstChild === null ? "blank" : "plain" };
  let skip = 0;
  while (skip < item.childCount && isEmptyParagraph(item.child(skip))) skip++;
  if (skip === item.childCount) return { kind: "blank" };
  const next = item.child(skip);
  if (next.type.name === "paragraph") return { kind: "pullUp", skip };
  if (index === 0 && checkboxOf(item) !== "") return { kind: "boxThen", skip };
  // A nested list whose own first line is two bare markers would make three
  // on this line (`- - -`, a thematic break when they are one character).
  const nestedChain = (next.type.name === "bulletList" || next.type.name === "orderedList") && next.firstChild !== null ? bareChain(next.firstChild, 0) : 0;
  // A fenced code block opens on the marker line as well (a fence right
  // after the gap); an indented one would need its four spaces after the gap,
  // so it does not.
  const fencedCode = next.type.name === "listCodeBlock" && /^(`{3,}|~{3,})/.test(typeof next.attrs["rawText"] === "string" ? (next.attrs["rawText"] as string) : "");
  // #1507: a table, a fence or a nested list whose first line keeps up to
  // three spaces (a table row's or a fence's own, a nested item's lead) stays
  // on the next line: on the marker line those spaces would join the gap
  // (`-    - b`) and move the item's content column past the lines written
  // after it, which would then leave the item. On the next line the block
  // keeps its own geometry. A table's spaces are the bytes
  // `columnFloorAfterNestedList` measures.
  const firstLead = next.type.name === "bulletList" || next.type.name === "orderedList" ? next.firstChild && attrString(next.firstChild, "mdLead") : null;
  const indented = (next.type.name === "table" && /^ /.test(serializeTableNode(next))) || (firstLead !== null && /^ {1,3}$/.test(firstLead));
  return ((PULL_UP_TYPES.has(next.type.name) && !indented) || fencedCode) && nestedChain < 2 ? { kind: "pullUp", skip } : { kind: "bareThen", skip };
}

/**
 * #1507: the digits a list's first item is written with (`listGeometryOf`'s
 * numbering for item 0: its own digits when they have the list's start, else
 * the start).
 */
function firstOrdinal(list: PMNode): string {
  const start = typeof list.attrs["start"] === "number" ? (list.attrs["start"] as number) : 1;
  const own = list.firstChild === null ? null : attrString(list.firstChild, "mdOrdinal");
  return own !== null && /^\d{1,9}$/.test(own) && Number(own) === start ? own : String(start);
}

/**
 * #1470, #1507: whether an item's first line cannot interrupt a paragraph.
 * Every list marker opened on that line is judged as interrupting while a
 * paragraph is open above it (micromark): an empty item cannot, nor an
 * ordered item whose number is anything but the single digit `1`. So a line
 * of bare markers (`bareChain`) cannot, and neither can one whose nested list
 * moved onto the marker line starts at another number (`1. 2. b`, `- 01. b`:
 * under a paragraph line the `2. b` is the item's text). The item's own marker
 * is not judged here: a list that starts at another number never followed a
 * paragraph line in the source, and that line's own context says whether it
 * may.
 */
function lineCannotInterrupt(item: PMNode, index: number): boolean {
  if (bareChain(item, index) > 0) return true;
  const form = itemFormOf(item, index);
  if (form.kind !== "pullUp") return false;
  const next = item.child(form.skip);
  if ((next.type.name !== "bulletList" && next.type.name !== "orderedList") || next.firstChild === null) return false;
  if (next.type.name === "orderedList" && firstOrdinal(next) !== "1") return true;
  return lineCannotInterrupt(next.firstChild, 0);
}

/**
 * #1470: how many list markers an item's first line holds when that line is
 * nothing but markers (`-`, `- -`, `1. -`), else 0. Such a line is an empty
 * item, which cannot interrupt a paragraph.
 */
function bareChain(item: PMNode, index: number): number {
  const form = itemFormOf(item, index);
  if (form.kind === "blank") return index === 0 && checkboxOf(item) !== "" ? 0 : 1;
  if (form.kind === "bareThen") return 1;
  if (form.kind !== "pullUp") return 0;
  const next = item.child(form.skip);
  if ((next.type.name !== "bulletList" && next.type.name !== "orderedList") || next.firstChild === null) return 0;
  const nested = bareChain(next.firstChild, 0);
  return nested > 0 ? 1 + nested : 0;
}

/** The children an item writes for its form (`itemFormOf`). */
function writtenChildren(item: PMNode, form: ItemForm): PMNode[] {
  const all = blockChildren(item);
  switch (form.kind) {
    case "pullUp":
      return all.slice(form.skip);
    case "bareThen":
    case "boxThen":
      return [all[0]!, ...all.slice(form.skip)];
    default:
      return all;
  }
}

const ITEM_GEOMETRY = Symbol("itemGeometry");
const LIST_MARKER = Symbol("listMarker");

type GeometryListItem = import("mdast").ListItem & { [ITEM_GEOMETRY]?: ItemGeometry };
type MarkedList = List & { [LIST_MARKER]?: string };

function attrString(node: PMNode, name: string): string | null {
  const value = node.attrs[name] as unknown;
  return typeof value === "string" ? value : null;
}

/**
 * The `[ ]` / `[x]` / `[X]` an item writes (no gap): its source form when it
 * agrees with `checked`, else the canonical one; "" for a plain item.
 * pm-splice.ts writes a toggled box with it.
 */
export function taskCheckboxBytes(item: PMNode): string {
  const checked = item.attrs["checked"] as unknown;
  if (typeof checked !== "boolean") return "";
  const written = attrString(item, "mdCheckbox");
  const agrees = written !== null && (checked ? written === "[x]" || written === "[X]" : written === "[ ]");
  return agrees ? written : checked ? "[x]" : "[ ]";
}

/** The checkbox bytes an item writes, with the space after it. */
function checkboxOf(item: PMNode): string {
  const box = taskCheckboxBytes(item);
  if (box === "") return "";
  const gap = attrString(item, "mdCheckboxGap");
  return box + (gap === " " ? gap : " ");
}

/**
 * Every item's geometry for one list (see the section comment). Ordered
 * numbering: when at least two items carry a written ordinal and all of them
 * equal `start` (`1. 1. 1.`), every item is numbered `start`; otherwise item
 * i is `start + i`. An item keeps its written digits when they have that value
 * (`01.`), else the value is written.
 */
function listGeometryOf(
  items: readonly PMNode[],
  ordered: boolean,
  start: number,
  tailColumn: number | null,
  floor = 0,
  onMarkerLine = false,
): ItemGeometry[] {
  const ordinals = items.map((item) => {
    const ordinal = attrString(item, "mdOrdinal");
    return ordinal !== null && /^\d{1,9}$/.test(ordinal) ? ordinal : null;
  });
  const present = ordinals.filter((o): o is string => o !== null);
  const constant = present.length >= 2 && present.every((o) => Number(o) === start);
  const out: ItemGeometry[] = [];
  let previousSize = Infinity;
  items.forEach((item, index) => {
    let ordinal: string | null = null;
    let gap = attrString(item, "mdGap") ?? " ";
    if (!/^ {1,4}$/.test(gap)) gap = " ";
    if (ordered) {
      const expected = constant ? start : start + index;
      const own = ordinals[index] ?? null;
      ordinal = own !== null && Number(own) === expected ? own : String(expected);
      if (own !== null && own.length !== ordinal.length) {
        // Keep the content column: the gap absorbs the width change.
        const resized = gap.length + own.length - ordinal.length;
        if (resized >= 1 && resized <= 4) gap = " ".repeat(resized);
      }
    }
    let lead = attrString(item, "mdLead") ?? "";
    const markerLength = ordinal === null ? 1 : ordinal.length + 1;
    // #1507: the first item of a list written on its parent item's marker
    // line (`pullUp`) has no lead, before or after the tail floor below: the
    // spaces would join the parent's gap (`-   -`) and move the parent's
    // content column past the lines it writes after this list. Such a list's
    // source lead is none (`itemFormOf`), a gap reaches any floor a written
    // first line needs, and an item that is only its bare marker ends at the
    // blank line after it, so nothing after it needs its column.
    const pinned = onMarkerLine && index === 0;
    if (pinned || !/^ {0,3}$/.test(lead) || (index > 0 && lead.length >= previousSize)) lead = "";
    // An emptied task item is written as the bare marker, since `- [ ]` on its
    // own reloads as a plain item whose text is `[ ]`. The exception is a
    // list's first item: the line above it may be a paragraph line, and an
    // empty item cannot interrupt a paragraph (a bare `-` would turn that
    // line into a setext heading), so a first item keeps its box. That gives
    // the literal-text wart, but the structure survives.
    const box = checkboxOf(item);
    // #1470: an emptied first line ahead of more blocks is written in the
    // item's form; a block other than a paragraph moved onto the marker line
    // takes no checkbox (`- [ ] - b` reads `- b` as the task's text).
    const form = itemFormOf(item, index);
    const blankStart = form.kind === "bareThen" || (form.kind === "blank" && !(index === 0 && box !== ""));
    const keepsBox = form.kind !== "pullUp" || item.child(form.skip).type.name === "paragraph";
    // The content column: a blank first line puts it one past the marker.
    const column = (): number => lead.length + markerLength + (blankStart ? 1 : gap.length);
    // #1472: `floor` is the column the block written after this (nested) list
    // needs the last item's content column to reach, so that its own first
    // line is not inside that item (`convertListItem`). An item that is only
    // its bare marker has no gap to grow and takes nothing: it ends at a blank
    // line, which `joinAfterNestedList` writes before a block it would hold.
    const tailFloor = Math.max(tailColumn ?? 0, form.kind === "blank" && blankStart ? 0 : floor);
    if (index === items.length - 1 && tailFloor > 0) {
      // The last item never moves its content column below the source's
      // last item's: a block after the list indented less was not that
      // item's, and must not become this one's. The gap grows first (it does
      // not count on a blank first line), then the lead (never reaching the
      // previous sibling's column). A column out of reach is written as wide
      // as it can be.
      const short = tailFloor - column();
      if (short > 0 && !blankStart) gap = " ".repeat(Math.min(4, gap.length + short));
      const still = tailFloor - column();
      const leadCap = Math.min(3, index > 0 ? previousSize - 1 : 3);
      if (still > 0 && !pinned) lead = " ".repeat(Math.max(lead.length, Math.min(leadCap, lead.length + still)));
    }
    previousSize = column();
    out.push({
      lead,
      ordinal,
      gap,
      checkbox: blankStart || !keepsBox ? "" : box,
      blankStart,
      cannotInterrupt: lineCannotInterrupt(item, index),
      tightAfterBlank: form.kind === "bareThen",
    });
  });
  return out;
}

/** A plain item's content that a GFM parser would read as a task checkbox. */
const CHECKBOX_LOOKALIKE = /^\[[ xX]\](?=\s)/;

/**
 * The `listItem` handler: mdast-util-to-markdown 2.2.0's own, with the first
 * line's prefix and the continuation indent taken from the item's geometry.
 * Continuation lines are indented to the content column (lead + marker +
 * gap); a task checkbox is part of the first line's content, never of it.
 */
const listItemHandler: Handle = (node, parent, state, info) => {
  const item = node as GeometryListItem;
  const geometry = item[ITEM_GEOMETRY] ?? { lead: "", ordinal: null, gap: " ", checkbox: "", blankStart: false, cannotInterrupt: false, tightAfterBlank: false };
  const delimiter = state.bulletCurrent ?? (parent !== undefined && "ordered" in parent && parent.ordered ? "." : "-");
  const marker =
    parent !== undefined && parent.type === "list" && parent.ordered
      ? (geometry.ordinal ?? String((typeof parent.start === "number" && parent.start > -1 ? parent.start : 1) + parent.children.indexOf(item))) + delimiter
      : delimiter;
  const firstPrefix = geometry.lead + marker + geometry.gap + geometry.checkbox;
  const blankSize = geometry.lead.length + marker.length + 1;
  const tracker = state.createTracker(info);
  tracker.move(geometry.blankStart ? geometry.lead + marker : firstPrefix);
  tracker.shift(geometry.blankStart ? blankSize : geometry.lead.length + marker.length + geometry.gap.length);
  const exit = state.enter("listItem");
  let content = state.containerFlow(item, tracker.current());
  exit();
  if (geometry.checkbox === "" && CHECKBOX_LOOKALIKE.test(content)) content = "\\" + content;
  // A first line written empty is the bare marker (no gap, no checkbox: a
  // GFM parser reads `- [ ]` alone as a plain item whose text is `[ ]`), and
  // the item's content column is then one past the marker (CommonMark), so
  // the lines after it are indented to that column, not to the gap's.
  // `convertListItems` measured the same column for the next sibling's lead
  // and the tail floor; reading the written line here keeps the item's own
  // lines right even if the two ever disagreed.
  const blankFirst = /^\r?(?:\n|$)/.test(content) && geometry.checkbox === "";
  const size = blankFirst ? blankSize : geometry.lead.length + marker.length + geometry.gap.length;
  return state.indentLines(content, (line, index, blank) => {
    if (index) return (blank ? "" : " ".repeat(size)) + line;
    if (blank) return geometry.checkbox === "" ? geometry.lead + marker : firstPrefix.trimEnd();
    return firstPrefix + line;
  });
};

/** The `list` handler: the library's own, with this list's bullet or delimiter as the option it reads. */
const listHandler: Handle = withLineEndingProfile((node, parent, state, info) => {
  const own = (node as MarkedList)[LIST_MARKER];
  const saved = { bullet: state.options.bullet, bulletOrdered: state.options.bulletOrdered };
  if ((node as List).ordered) {
    if (own === "." || own === ")") state.options.bulletOrdered = own;
  } else if (own === "-" || own === "*" || own === "+") {
    state.options.bullet = own;
  }
  try {
    return (defaultHandlers.list as Handle)(node, parent, state, info);
  } finally {
    state.options.bullet = saved.bullet;
    state.options.bulletOrdered = saved.bulletOrdered;
  }
});

function convertListItem(item: PMNode, style: CollectedStyle, form: ItemForm): ListContent {
  // #1457: the item's children join on the list's spread or its own.
  const mdSpread = Boolean(item.attrs["mdSpread"]) || Boolean(item.attrs["mdItemSpread"]);
  const written = writtenChildren(item, form);
  const children = written.map((child, index) => {
    if (child.type.name === "bulletList" || child.type.name === "orderedList") {
      // #1472: the block written after a nested list is this item's, so the
      // nested list's last item must not reach its first line's indent.
      const next = written[index + 1];
      // #1507: the first block of a `pullUp` item is written on its marker line.
      return convertList(child, style, next === undefined ? 0 : columnFloorAfterNestedList(next), index === 0 && form.kind === "pullUp");
    }
    if (child.type.name === "paragraph") {
      const inlines = inlineChildren(child);
      if (inlines.length > 0 && inlines.every((inline) => inline.type.name === "markerChip")) {
        // A block marker inside a list item must stay flow HTML. Rendering the
        // chip paragraph as ordinary phrasing makes to-markdown insert blank
        // lines around it in a spread item and can merge it into neighboring
        // prose. One envelope per line matches the source shape accepted by
        // md-to-pm.ts and keeps every envelope's raw bytes untouched.
        const html: MarkerOnlyListHtml = {
          type: "html",
          value: inlines.map((inline) => inline.attrs["rawText"] as string).join("\n"),
          [MARKER_ONLY_LIST_HTML]: true,
          blankLinesAfter:
            typeof child.attrs["mdTrailingWhitespace"] === "string"
              ? (child.attrs["mdTrailingWhitespace"] as string).split("\n").length - 1
              : 0,
        };
        return html;
      }
    }
    return convertBlockNode(child, style);
  });
  const listItem: import("mdast").ListItem = {
    type: "listItem",
    spread: mdSpread,
    // ListItem's mdast content model is FlowContent; convertBlockNode returns
    // BlockContent. md-to-pm.ts's convertListItem nests a paragraph, a list,
    // a blockquote, a table or a code atom here (#1457), the last two as
    // tagged flow html, and a heading or rule only arrives by an edit, which
    // the library writes as flow all the same.
    children: children as import("mdast").ListItem["children"],
  };
  return listItem;
}

/**
 * #1472: the content column a nested list's last item must reach for `next`,
 * the block written after that list in the same item, to stay out of it: one
 * past the spaces before `next`'s first line, relative to the outer item's
 * content column (a table row or a fence may keep up to three, indented code
 * has four or more; any other block has none). 0 (no demand) for indented
 * code of more than one line, which `joinAfterNestedList` separates another
 * way.
 */
function columnFloorAfterNestedList(next: PMNode): number {
  const bytes =
    next.type.name === "table"
      ? serializeTableNode(next)
      : next.type.name === "listCodeBlock" && typeof next.attrs["rawText"] === "string"
        ? (next.attrs["rawText"] as string)
        : "";
  const indent = /^ */.exec(bytes)![0].length;
  return next.type.name === "listCodeBlock" && indent >= 4 && bytes.includes("\n") ? 0 : indent + 1;
}

/** `convertListItem` for every item of `node`, each stamped with its resolved geometry (#1457). */
function convertListItems(
  list: PMNode,
  items: readonly PMNode[],
  ordered: boolean,
  start: number,
  style: CollectedStyle,
  floor = 0,
  onMarkerLine = false,
): ListContent[] {
  const tail = list.attrs["mdTailColumn"] as unknown;
  const geometry = listGeometryOf(items, ordered, start, typeof tail === "number" && Number.isInteger(tail) && tail >= 0 ? tail : null, floor, onMarkerLine);
  return items.map((item, index) => {
    const converted = convertListItem(item, style, itemFormOf(item, index)) as GeometryListItem;
    converted[ITEM_GEOMETRY] = geometry[index]!;
    return converted;
  });
}

/**
 * #1228 (profile, D3b): a nested table's lines join their list-item siblings
 * as 2.1.2 joined them, on the list's own spread. 2.1.3 puts a blank line
 * before and after any `html` that is not one of HTML's own kinds 1-5, which
 * the `|` lines of a table never are, so a table right under an item's first
 * line would move a line down.
 */
const joinNestedTableHtml: Join = (left, right, parent) => {
  if (!("spread" in parent) || typeof parent.spread !== "boolean") return;
  if (isNestedTableHtml(left) || isNestedTableHtml(right)) return parent.spread ? 1 : 0;
};

/**
 * #1457: a list code atom's lines join their list-item siblings on the
 * list's own spread, like a nested table (the 2.1.3 html join would put a
 * blank line around them). Indented code cannot interrupt a paragraph, so a
 * blank line always comes before one, whatever the spread.
 */
const joinListCodeHtml: Join = (left, right, parent) => {
  if (!isListCodeHtml(left) && !isListCodeHtml(right)) return;
  if (isListCodeHtml(right) && right[LIST_CODE_HTML].indented) return 1;
  if (!("spread" in parent) || typeof parent.spread !== "boolean") return;
  return parent.spread ? 1 : 0;
};

/**
 * #1472: a block written after a nested list in the same item. A line joined
 * tight under the nested list's last line is lazy text of the paragraph that
 * list ends in, when it cannot interrupt a paragraph (a table's rows, a
 * paragraph), and after a blank line a line indented to the nested item's
 * content column is still that item's (indented code is always four past the
 * outer column, and reads there as a paragraph). So a table or a paragraph
 * follows a blank line whatever the spread when the nested list ends in a
 * paragraph (`endsInLazyText`), and `convertListItem` has widened the nested
 * list's last item past the block's first line (`listGeometryOf`'s floor).
 * After any other last block the join is the list's own spread, as it was: a
 * blank line there would only turn a tight item loose.
 *
 * A last item that is only its bare marker cannot be widened. It ends at a
 * blank line and not before, so a table or a fence indented to its content
 * column follows one (joined tight, the fence is that empty item's code).
 *
 * Two shapes have no such form, and take the library's own separator for a
 * block that must not join a list: an empty comment at the outer column,
 * which ends the nested list, so the reload shows the same blocks and never
 * the code or the table as the nested item's (the comment makes the list an
 * island). One is a column out of reach (a gap is at most four, a lead three
 * and less than the previous sibling's column). The other is indented code
 * of more than one line: micromark closes the nested list on the code's
 * first line and reads each later line as a code block of its own (verified
 * with mdast-util-from-markdown + gfm; after flow html it reads one block).
 */
const joinAfterNestedList: Join = (left, right, parent) => {
  if (left.type !== "list" || parent.type !== "listItem") return;
  if (isListCodeHtml(right) && right[LIST_CODE_HTML].indented && right.value.includes("\n")) return false;
  if (isNestedTableHtml(right) || isListCodeHtml(right)) {
    const geometry = ((left as List).children.at(-1) as GeometryListItem | undefined)?.[ITEM_GEOMETRY];
    if (geometry !== undefined) {
      const marker = geometry.ordinal === null ? 1 : geometry.ordinal.length + 1;
      const column = geometry.lead.length + marker + (geometry.blankStart ? 1 : geometry.gap.length);
      // An item that is only its bare marker ends at the blank line after it.
      if (column <= /^ */.exec((right as Html).value)![0].length) return geometry.blankStart && !geometry.tightAfterBlank ? 1 : false;
    }
  }
  if ((right.type === "paragraph" || isNestedTableHtml(right)) && endsInLazyText(left as List, isNestedTableHtml(right))) return 1;
};

/**
 * #1472: whether a table's rows (`table`) or a paragraph line written right
 * under `list`'s last line would be read as part of that line's block: the
 * list's last leaf block, through last items and blockquotes, is a paragraph.
 * A fence, indented code, a heading, a rule, flow html (a marker line) and a
 * bare-marker item take no lazy line. A table takes no paragraph line either,
 * but a table's rows under it are read as a paragraph, so those count
 * (each verified with mdast-util-from-markdown + gfm).
 */
function endsInLazyText(list: List, table: boolean): boolean {
  const item = list.children.at(-1) as GeometryListItem | undefined;
  const geometry = item?.[ITEM_GEOMETRY];
  if (item === undefined || (geometry !== undefined && geometry.blankStart && !geometry.tightAfterBlank)) return false;
  let last: { type: string } | undefined = item.children.at(-1);
  while (last !== undefined && last.type === "blockquote") last = (last as Blockquote).children.at(-1);
  if (last === undefined) return true;
  if (last.type === "list") return endsInLazyText(last as List, table);
  if (isNestedTableHtml(last)) return table;
  return last.type === "paragraph";
}

/**
 * #1470, #1507: whether `node` is a list whose first line cannot interrupt a
 * paragraph: a bare marker (`-`, `1.`), or a nested list moved onto the
 * marker line that starts at another number (`1. 2. b`).
 */
function startsWithNonInterruptingLine(node: { type: string }): boolean {
  if (node.type !== "list") return false;
  const first = (node as List).children[0] as GeometryListItem | undefined;
  return first?.[ITEM_GEOMETRY]?.cannotInterrupt === true;
}

/**
 * #1470: an empty list item cannot interrupt a paragraph (a bare `-` under a
 * paragraph line is its setext underline, a bare `1.` lazy text), and #1507
 * neither can an ordered list that starts at another number than `1`, even
 * opened further along a marker line (`1. 2. b` under a paragraph line reads
 * `2. b` as text). So a list whose first line cannot interrupt follows a
 * blank line, in any container. After anything else the blank line changes
 * nothing but a tight item's spread, which is the cost of the only form that
 * keeps the structure.
 */
const joinBareMarkerList: Join = (_left, right) => {
  if (startsWithNonInterruptingLine(right)) return 1;
};

/**
 * #1470: a `bareThen` item (`itemFormOf`): its bare marker line is followed
 * by the next block on the very next line. An item may start with at most one
 * blank line, so a blank line there (a spread item's join) would put the
 * block outside the item.
 */
const joinTightAfterBlank: Join = (left, _right, parent) => {
  if (parent.type !== "listItem") return;
  const item = parent as GeometryListItem;
  if (item[ITEM_GEOMETRY]?.tightAfterBlank === true && item.children[0] === left) return 0;
};

/** Keep a block-marker line tight to both neighbors inside its list item. */
const joinMarkerOnlyListHtml: Join = (left, right, parent) => {
  if (parent.type === "listItem") {
    if (isMarkerOnlyListHtml(left)) return left.blankLinesAfter;
    if (isMarkerOnlyListHtml(right)) return 0;
  }
};

function convertList(node: PMNode, style: CollectedStyle, floor = 0, onMarkerLine = false): List {
  const items = blockChildren(node);
  const spread = items.some((item) => Boolean(item.attrs["mdSpread"]));

  if (node.type.name === "bulletList") {
    const bullet = typeof node.attrs["mdBullet"] === "string" ? node.attrs["mdBullet"] : "-";
    if (style.bullet === undefined && (bullet === "-" || bullet === "*" || bullet === "+")) {
      style.bullet = bullet;
    }
    const list: MarkedList = {
      type: "list",
      ordered: false,
      spread,
      children: convertListItems(node, items, false, 1, style, floor, onMarkerLine),
    };
    list[LIST_MARKER] = bullet;
    return list;
  }

  const start = typeof node.attrs["start"] === "number" ? node.attrs["start"] : 1;
  const mdDelimiter = typeof node.attrs["mdDelimiter"] === "string" ? node.attrs["mdDelimiter"] : ".";
  if (style.bulletOrdered === undefined) {
    style.bulletOrdered = mdDelimiter === ")" ? ")" : ".";
  }
  const list: MarkedList = {
    type: "list",
    ordered: true,
    start,
    spread,
    children: convertListItems(node, items, true, start, style, floor, onMarkerLine),
  };
  list[LIST_MARKER] = mdDelimiter;
  return list;
}

/** Dispatch a single PM block node to its mdast equivalent — the inverse of md-to-pm.ts's convertNode. */
function convertBlockNode(node: PMNode, style: CollectedStyle): BlockContent {
  switch (node.type.name) {
    case "paragraph": {
      const paragraph: RawParagraph = {
        type: "paragraph",
        children: groupInlines(inlineChildren(node), style),
        mdTrailingWhitespace:
          typeof node.attrs["mdTrailingWhitespace"] === "string" ? node.attrs["mdTrailingWhitespace"] : "",
      };
      return paragraph;
    }
    case "heading": {
      const level = node.attrs["level"];
      const depth = level === 1 || level === 2 || level === 3 || level === 4 || level === 5 || level === 6
        ? level
        : 1;
      const heading: Heading = {
        type: "heading",
        depth,
        children: groupInlines(inlineChildren(node), style),
      };
      return heading;
    }
    case "blockquote": {
      const blockquote: Blockquote = {
        type: "blockquote",
        children: blockChildren(node).map((child) =>
          convertBlockNode(child, style)
        ) as Blockquote["children"],
      };
      return blockquote;
    }
    case "bulletList":
    case "orderedList":
      return convertList(node, style);
    case "table": {
      // #1172 Unit 4: a table only reaches this switch nested, from a paste or
      // a wrap inside a container. Its lines go out verbatim as flow HTML, so
      // the container's own handler indents or quotes each one.
      const html: Html & { [NESTED_TABLE_HTML]: true } = {
        type: "html",
        value: serializeTableNode(node),
        [NESTED_TABLE_HTML]: true,
      };
      return html;
    }
    case "listCodeBlock": {
      // #1457: a code block in a list item, read-only: its dedented lines go
      // out verbatim as flow HTML, so the listItem handler re-indents each
      // one (and a blockquote, after a wrap, quotes each one).
      const rawText = typeof node.attrs["rawText"] === "string" ? (node.attrs["rawText"] as string) : "";
      const html: ListCodeHtml = {
        type: "html",
        value: rawText,
        [LIST_CODE_HTML]: { indented: !/^ {0,3}(`{3,}|~{3,})/.test(rawText) },
      };
      return html;
    }
    case "thematicBreak": {
      // Issue #760 (D2): a rule only reaches this switch NESTED — a list or
      // blockquote wrap over a range containing one, or a paste inside a
      // container (a top-level rule returns its own rawText from
      // serializeBlockNode). A nested rule is always a user edit, so its bytes
      // need not match any source slice; emitting a real mdast node (not
      // rawText) lets mdast-util-to-markdown's list handler pick a bullet that
      // cannot read as a rule (a raw `- ---` line would reparse as a
      // top-level rule).
      const rule: ThematicBreak = { type: "thematicBreak" };
      return rule;
    }
    case "codeBlock": {
      // #1458: a code block only reaches this switch NESTED (a paste inside a
      // list item or a quote; the projection makes only top-level ones). It
      // is always a user edit, so mdast-util-to-markdown writes it as a
      // fresh fence long enough for its content, inside the container's
      // prefix. Reloaded, the container is an island holding those bytes
      // until code in a list item is editable (#1457).
      const info = typeof node.attrs["mdInfo"] === "string" ? node.attrs["mdInfo"].trim() : "";
      const split = /^(\S+)(?:\s+([\s\S]*))?$/.exec(info);
      const code: Code = {
        type: "code",
        lang: split?.[1] ?? null,
        meta: split?.[2] !== undefined && split[2] !== "" ? split[2] : null,
        value: node.textContent,
      };
      return code;
    }
    default:
      throw new PmSerializeError(
        "node",
        node.type.name,
        `serializeBlockNode: unsupported node type "${node.type.name}"`
      );
  }
}

// -- Narrowed escaping for `_` and `[` in plain prose text ------------------
//
// mdast-util-to-markdown's default `unsafe` list (lib/unsafe.js) backslash-
// escapes every `_` that is not intraword (2.2.0; 2.1.2 escaped every one) and
// every `[` anywhere in phrasing content — more conservative than CommonMark
// actually requires:
//
//   - `_` only starts/ends emphasis when it's "flanking" in a way that could
//     pair with another `_` delimiter (see CommonMark's emphasis rules,
//     specifically the underscore-only "intraword" restriction). An
//     intraword underscore (`focus_group`) can never open OR close emphasis,
//     so it never needs escaping. A lone unpaired underscore elsewhere
//     (`_index.md`) may be "openable" but never finds a matching closer, so
//     it also renders as literal text either way.
//   - `[` only starts a link/image/reference if it's eventually followed by
//     a matching `]` and a `(`/`[` tail (or, at the very start of a
//     construct, a `]:` definition tail). A bare `replies[]` or `[TODO]`
//     with no such tail is always literal.
//
// `toMarkdown`'s `unsafe` OPTION only *appends* patterns (lib/configure.js
// `list()` pushes, never replaces) — there is no way to remove or narrow the
// base patterns through options. So this narrowing is done via a custom
// `handlers.text` that computes its own escaping for exactly `_` and `[`,
// then delegates to `state.safe()` (unmodified `state.unsafe` list) for every
// other character — asterisk, backtick, `<`, `#`, entity/backslash handling,
// atBreak leads, etc. are completely unaffected by this change.
//
// Left untouched on purpose: `*` (CommonMark DOES allow intraword `*`
// emphasis, so the conservative default is actually required there — see the
// "odd * star" probe-demotion test), and any `[`/`]` inside an actual link's
// label/reference (state.stack includes "label"/"reference" — the
// unconditional label-scoped escape rule stays fully in force there).

// CommonMark's emphasis-flanking rules define "punctuation character" as
// ASCII punctuation OR any Unicode `P*`/`S*` category character — NOT just
// ASCII. This regex is a strict superset of the old ASCII-only ranges (every
// ASCII punctuation/symbol char is itself in Unicode P or S), so widening it
// only ever ADDS characters that get treated as punctuation; nothing that was
// escaped before stops being escaped. Without this, underscores flanked by
// smart quotes / em-dashes / ellipses / guillemets etc. are misclassified as
// non-punctuation-flanked, left unescaped, and reparse as emphasis.
const CM_PUNCTUATION = /[\p{P}\p{S}]/u;

function isWs(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

function isPunct(ch: string | undefined): boolean {
  return ch !== undefined && CM_PUNCTUATION.test(ch);
}

/**
 * Decide, for every `_` at the given indices in `value`, whether it needs a
 * backslash escape to reproduce the same literal text. Runs of 2+ consecutive
 * underscores (`__`, `___`) fall back to "always escape" (the old
 * conservative behavior) — narrowing strong-marker-style runs is out of
 * scope here. Single underscores are classified per CommonMark's
 * left/right-flanking + open/close-eligibility rules, then paired up
 * left-to-right with a stack: only underscores that actually pair into a real
 * emphasis span are marked for escaping; unpaired ones are safe as literal.
 */
function computeUnderscoreEscapes(value: string, indices: readonly number[]): Map<number, boolean> {
  const decisions = new Map<number, boolean>();
  const openStack: number[] = [];

  for (const i of indices) {
    const prev = i > 0 ? value[i - 1] : undefined;
    const next = i + 1 < value.length ? value[i + 1] : undefined;

    if (prev === "_" || next === "_") {
      // Part of a longer run (__, ___, ...) — leave to conservative default.
      decisions.set(i, true);
      continue;
    }

    const leftFlanking = !isWs(next) && (!isPunct(next) || isWs(prev) || isPunct(prev));
    const rightFlanking = !isWs(prev) && (!isPunct(prev) || isWs(next) || isPunct(next));
    const canOpen = leftFlanking && (!rightFlanking || isPunct(prev));
    const canClose = rightFlanking && (!leftFlanking || isPunct(next));

    if (canClose && openStack.length > 0) {
      const openIndex = openStack.pop()!;
      decisions.set(openIndex, true);
      decisions.set(i, true);
    } else if (canOpen) {
      openStack.push(i);
    } else {
      decisions.set(i, false);
    }
  }

  // Unmatched openers never found a closer, so no emphasis span actually forms.
  for (const openIndex of openStack) {
    if (!decisions.has(openIndex)) decisions.set(openIndex, false);
  }

  return decisions;
}

// Matches a `[` that is immediately followed by a same-line `]` and then a
// real link/image tail: `(` (inline destination) or `[` (full/collapsed
// reference). Deliberately non-nested (`[^\]\n]*`) — a literal `[` inside a
// bracket run that itself contains a real nested link would already have
// been parsed as a Link mdast node, not literal Text, so this is never
// reached for genuine links (see this file's header comment).
// Shortcut references (`[foo]` / `![foo]` with no `(`/`[` tail here) are
// intentionally NOT escaped, even though a `[foo]: url` definition elsewhere
// in the document could in principle turn them into a real link. This is
// safe under DraftMesh's own reload because `parseMarkdownToPm` parses each
// block in isolation — a definition living in another block is never visible
// while reparsing this one, so `[foo]` always comes back as literal text
// (confirmed: `See [TODO] now.\n\n[TODO]: http://x` reparses with no link
// mark). Escaping every shortcut `[foo]` here would fix that narrow,
// non-reproducing case at the cost of always backslash-escaping ordinary
// bracketed text like `[TODO]` / `[edit]`, which must stay literal and
// user-editable (AC2). The only real exposure is an external whole-document
// renderer that also has a matching definition elsewhere — a documented,
// accepted limitation, not something this per-block serializer can see or
// fix without document-label-aware escaping threaded in from
// `serializeDocument` (tracked as a follow-up, out of scope here).
const LINK_TAIL = /^\[[^\]\n]*\][([]/;
// A `[label]:` at the very start of this text is a link/image reference
// DEFINITION lead-in, which is only meaningful once it starts its own block —
// approximated here as "nothing precedes this node in its block".
const DEFINITION_TAIL = /^\[[^\]\n]*\]:/;

/**
 * Decide, for every `[` at the given indices in `value`, whether it needs a
 * backslash escape to avoid forming a real link/image/reference on reparse.
 * `atStart` is true when this Text node is the very first content of its
 * top-level block (so index 0 could plausibly start a definition line).
 */
function computeBracketEscapes(value: string, indices: readonly number[], atStart: boolean): Map<number, boolean> {
  const decisions = new Map<number, boolean>();
  for (const i of indices) {
    const rest = value.slice(i);
    const isDefinition = atStart && i === 0 && DEFINITION_TAIL.test(rest);
    decisions.set(i, LINK_TAIL.test(rest) || isDefinition);
  }
  return decisions;
}

// Private-use sentinels: stand in for `_`/`[` while state.safe() escapes
// every OTHER character normally, then get swapped back for the real
// character (bare or backslash-escaped per the narrow decision above).
// Chosen from the Unicode Private Use Area — not valid CommonMark/ASCII
// punctuation, so no built-in unsafe pattern or backslash-doubling logic
// touches them; they pass through state.safe() completely inert.
const UNDERSCORE_PLACEHOLDER = "";
const BRACKET_PLACEHOLDER = "";

/**
 * Issue #760: one serialization pass's relaxation switch, and whether any
 * relaxation in it actually changed the library's escaped output. A fresh
 * object per pass (never module state), so a pass that throws cannot leave a
 * later serialization with relaxation stuck off.
 */
interface RelaxPass {
  /** false ⇒ the conservative pass: D4/D5 relaxations are not applied. */
  readonly relax: boolean;
  /** Set by a relaxation that changed the output; read by serializeBlockNode's reparse guard. */
  fired: boolean;
  /**
   * #1456: set only on the reparse guard's conservative pass (never on the
   * #760 legacy render): every `~` of text is escaped (`GFM_TEXT_UNSAFE`), so
   * no text can read back as a strikethrough. The relaxed pass writes it
   * bare and fires (`guardGfmText`).
   */
  readonly gfmStrict?: boolean;
}

/**
 * Custom `handlers.text` for `toMarkdown`: escapes `_`/`[` per the narrowed
 * rules above, and defers to the library's own `state.safe()` (full default
 * escaping) for everything else. Inside a link's REFERENCE it stays fully
 * strict; inside a link LABEL only `_` is narrowed (#760 D5), with `[`/`]`
 * keeping the unconditional label-scoped escape. In a paragraph, line-start
 * escapes CommonMark gives no meaning are dropped (#760 D4). Every #760
 * relaxation marks `pass.fired`, so the result is checked by the reparse
 * guard in serializeBlockNode.
 */
function makeTextHandler(pass: RelaxPass): Handle {
  const handle = makeGfmBlindTextHandler(pass);
  return (node, parent, state, info) => {
    // #1456: inside an angle autolink nothing is an escape (CommonMark reads
    // its bytes verbatim, and a link's text only goes there when it is its
    // URL, which holds no `<`, `>` or space), so the text is written as is.
    if (state.stack.includes("autolink")) {
      const value = (node as { value?: unknown }).value;
      return typeof value === "string" ? value : "";
    }
    return guardGfmText(handle(node, parent, state, info), pass);
  };
}

/**
 * #1456: a `~` of text is GFM strikethrough syntax, which the frozen 2.1.2
 * profile never escapes. mdast-util-gfm's own pattern, scoped out of the
 * constructs that are not text; only the reparse guard's conservative pass
 * uses it. (No such escape exists for a bare URL: mdast-util-gfm-autolink-
 * literal links a text node's decoded value whatever escapes wrote it, so a
 * URL in text is a link in GFM, and is written bare.)
 */
const GFM_TEXT_UNSAFE: Unsafe[] = [
  {
    character: "~",
    inConstruct: "phrasing",
    notInConstruct: ["autolink", "destinationLiteral", "destinationRaw", "reference", "titleQuote", "titleApostrophe"],
  },
];

/**
 * #1456: the relaxed pass writes a text `~` bare and fires, so the reparse
 * guard keeps it bare only when the block reads back the same as the
 * conservative pass's `\~`. A render with no `~` is untouched.
 */
function guardGfmText(rendered: string, pass: RelaxPass): string {
  if (pass.relax && rendered.includes("~")) pass.fired = true;
  return rendered;
}

function makeGfmBlindTextHandler(pass: RelaxPass): Handle {
  return (node: { value?: unknown }, parent: unknown, state: State, info: Info): string => {
    const value = typeof node.value === "string" ? node.value : "";

    if (state.stack.includes("reference")) {
      return state.safe(value, info);
    }
    if (state.stack.includes("label")) {
      const strict = strictSafe(state, value, info);
      if (!pass.relax) return strict;
      const narrowed = narrowLabelUnderscores(value, state, info);
      if (narrowed !== strict) pass.fired = true;
      return narrowed;
    }

    const siblings = (parent as { children?: unknown } | undefined)?.children;
    // #1451 U2: an inline run rendered on its own (`renderInlineRun`) that is
    // not its paragraph's first content has the whole paragraph's earlier
    // children before it, so its first text is never the paragraph's first;
    // it is right after a hard break when the run's context says so.
    const inRun = (parent as { type?: unknown } | undefined)?.type === INLINE_RUN;
    const firstInParent = !inRun && Array.isArray(siblings) && siblings[0] === node;
    const rendered = relaxSpaceReferences(narrowEscapeText(value, state, info), state, info, firstInParent);
    if (!pass.relax || !state.stack.includes("paragraph")) return rendered;

    const index = Array.isArray(siblings) ? siblings.indexOf(node) : -1;
    const afterBreak =
      index > 0
        ? (siblings as Array<{ type?: unknown } | undefined>)[index - 1]?.type === "break"
        : index === 0 && (parent as { afterBreak?: unknown } | undefined)?.afterBreak === true;
    const lastBefore = info.before === "" ? "\n" : info.before.charAt(info.before.length - 1);
    const atLineStart = afterBreak || lastBefore === "\n" || lastBefore === "\r";
    // Nothing of this paragraph but blank lines precedes this text: it is the
    // first child, or only whitespace-only text and two-space hard breaks come
    // before it (a backslash break leaves a non-blank `\` on its line). A "\n"
    // before this text's first non-whitespace character then does not make the
    // next line a continuation (an Edit that emptied the first line leaves
    // exactly that leading "\n", or a leading break when the line ended in one).
    const paragraphStart =
      (parent as { type?: unknown } | undefined)?.type === "paragraph" &&
      index >= 0 &&
      (siblings as Array<{ type?: unknown; value?: unknown } | undefined>)
        .slice(0, index)
        .every((s) =>
          s?.type === "break"
            ? !/\S/.test(typeof (s as Partial<RawBreak>).mdRaw === "string" ? (s as RawBreak).mdRaw : "\\\n")
            : s?.type === "text" && typeof s.value === "string" && !/\S/.test(s.value)
        );
    const relaxed = relaxContinuationEscapes(rendered, afterBreak, atLineStart, paragraphStart);
    if (relaxed !== rendered) pass.fired = true;
    return relaxed;
  };
}

// -- Continuation-line escapes (issue #760, D4) ------------------------------
//
// mdast-util-to-markdown's `atBreak` unsafe patterns escape a digit run before
// `.`/`)`, and any `#`, at EVERY line start — including a paragraph's
// continuation lines, where CommonMark gives most of them no meaning. That is
// why a hard-wrapped `**Policy**\n5. Under …` came back as `5\.` and the
// whole paragraph had to stay a source-only island. Exactly two escapes are
// dropped, and only inside a paragraph:
//
//   - ORDINAL `D\.` / `D\)` on a CONTINUATION line (after a "\n" in this
//     text, or at offset 0 of a text that follows a hard break), when D is
//     1–10 digits not matching /^0*1$/. Only an ordered list starting at 1 may
//     interrupt a paragraph (micromark; cmark reads `01` as 1, so `0*1` stays
//     escaped). Never on a block's first line, where `5.` starts a list —
//     and a line that only blank lines of the same paragraph precede is that
//     first line too (the leading "\n" an Edit leaves after emptying it).
//   - HASH `\#…` at any paragraph line start (the first line included) when
//     the run is followed by a character that is not a space, tab, line
//     ending or backslash (and not the end of this text): an ATX heading
//     needs whitespace or a line end after its run, so `#707` and `#x` are
//     text.
//
// Up to three spaces may precede either (a fourth would be indented code,
// which relaxSpaceReferences never produces). Everything else (`~`, `=`, `-`,
// `+`, `*`, `>`, backtick, `<`) stays escaped. No `u` flag: these are
// JS-string (UTF-16) offsets over document text, and `\d` must stay ASCII.
const CONTINUATION_ESCAPE = /(^|\n)( {0,3})(?:(\d{1,10})\\([.)])|\\(#+)(?=[^ \t\n\r\\#]))/g;
const ORDINAL_ONE = /^0*1$/;

function relaxContinuationEscapes(
  rendered: string,
  afterBreak: boolean,
  atLineStart: boolean,
  paragraphStart: boolean
): string {
  if (!rendered.includes("\\")) return rendered;
  return rendered.replace(
    CONTINUATION_ESCAPE,
    (
      whole: string,
      lead: string,
      spaces: string,
      digits: string | undefined,
      delim: string | undefined,
      hashes: string | undefined,
      offset: number
    ) => {
      // `lead === ""` is offset 0 of this text (the regex has no `m` flag).
      if (digits !== undefined && delim !== undefined) {
        if (lead === "" && !afterBreak) return whole;
        // A line is a continuation only when a non-blank line of the same
        // paragraph comes before it. At the paragraph's start, a "\n" with
        // only whitespace before it leaves this the paragraph's FIRST line,
        // where `5.` starts a list. (`&#x20;` counts as content: it makes its
        // line non-blank.)
        if (paragraphStart && !/\S/.test(rendered.slice(0, offset))) return whole;
        if (ORDINAL_ONE.test(digits)) return whole;
        return lead + spaces + digits + delim;
      }
      if (hashes !== undefined) {
        if (lead === "" && !atLineStart) return whole;
        return lead + spaces + hashes;
      }
      return whole;
    }
  );
}

/**
 * Issue #760 (D5): a link LABEL's `_` gets the same CommonMark flanking test
 * as prose (`computeUnderscoreEscapes`), so `[draftmesh_example](u)` no longer
 * comes back as `draftmesh\_storage`. Every other character — `[`/`]`
 * included — keeps the library's strict label escaping.
 */
function narrowLabelUnderscores(value: string, state: State, info: Info): string {
  if (!value.includes("_") || value.includes(UNDERSCORE_PLACEHOLDER)) return strictSafe(state, value, info);
  const indices: number[] = [];
  for (let i = 0; i < value.length; i++) if (value[i] === "_") indices.push(i);
  const decisions = computeUnderscoreEscapes(value, indices);
  const safeValue = state.safe(value.replace(/_/g, UNDERSCORE_PLACEHOLDER), info);
  let out = "";
  let k = 0;
  for (const ch of safeValue) {
    if (ch === UNDERSCORE_PLACEHOLDER) {
      const idx = indices[k++]!;
      out += (decisions.get(idx) === true ? "\\" : "") + "_";
    } else {
      out += ch;
    }
  }
  return out;
}

// -- Plain spaces at line edges (issue #436) --------------------------------
//
// mdast-util-to-markdown's `unsafe` list encodes EVERY space that touches a
// line ending — right after one (`{character: ' ', before: '[\r\n]'}`,
// which includes the very start of a block) or right before one — as the
// character reference `&#x20;`, so the space survives a reparse. That is
// how a user who pressed Home and typed " TWO" got `&#x20;TWO` on disk: a
// visible entity where they typed a space. The reference is only NEEDED
// where a plain space would change the parse; everywhere else CommonMark
// simply drops the space as insignificant line-edge whitespace and the
// rendered document is the same. So a library-produced `&#x20;` is turned
// back into a plain space when, and only when:
//
//   - LEADING (start of a line): the whole run of line-leading spaces it
//     starts is at most 3 long (4 would open an indented code block at the
//     start of a block) and is followed by a non-whitespace character on the
//     same line (a whitespace-only line would be a blank line and split the
//     paragraph). Never inside a list item: there the first line's leading
//     spaces move the item's content column, which re-parents any nested
//     block. Line-start syntax after the spaces (`#`, `-`, `1.`, `>`...) is
//     already backslash-escaped by the library's `atBreak` patterns, which
//     match through `[\t ]*`, so the plain spaces never expose it.
//     At the FIRST line of a block (the text is its paragraph's/heading's
//     first child) the run may be only ONE space: the block is serialized on
//     its own, so it cannot see a list that precedes it, and 2-3 leading
//     spaces after `- a` + blank line reach that item's content column and
//     reparse as a continuation paragraph INSIDE the list. No list marker's
//     content column is below 2, so a single space can never do that.
//   - TRAILING (end of a line): it is preceded by a non-whitespace
//     character, so at most one plain space ends the line — two would be a
//     hard break.
//
// Tabs (`&#x9;`) are left encoded; this narrows only the space case. An
// occurrence preceded by a backslash is left alone too: that is either the
// user's literal "&#x20;" text (the library escapes its `&`) or a reference
// behind an escaped backslash, and in both cases the bytes must stay as-is.
const SPACE_REFERENCE = "&#x20;";

function isLineEnd(ch: string | undefined): boolean {
  return ch === "\n" || ch === "\r";
}

function isBlank(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || isLineEnd(ch);
}

function relaxSpaceReferences(rendered: string, state: State, info: Info, firstInParent: boolean): string {
  if (!rendered.includes(SPACE_REFERENCE)) return rendered;
  const inListItem = state.stack.includes("listItem");
  const beforeChar = info.before === "" ? "\n" : info.before.charAt(info.before.length - 1);
  const afterChar = info.after === "" ? "\n" : info.after.charAt(0);

  let out = "";
  let i = 0;
  while (i < rendered.length) {
    if (!rendered.startsWith(SPACE_REFERENCE, i)) {
      out += rendered[i]!;
      i++;
      continue;
    }
    const end = i + SPACE_REFERENCE.length;
    // `out` holds everything already emitted, so its last char is the real
    // preceding output character (a relaxed space included).
    const prev = out.length > 0 ? out.charAt(out.length - 1) : beforeChar;
    const next = end < rendered.length ? rendered.charAt(end) : afterChar;

    let plain = false;
    if (prev === "\\") {
      // `\&#x20;` is the user's own literal text "&#x20;" with its `&`
      // escaped (or an escaped backslash before a real reference) — never
      // touch it.
      plain = false;
    } else if (isLineEnd(prev) && !inListItem) {
      let runEnd = end;
      while (runEnd < rendered.length && rendered[runEnd] === " ") runEnd++;
      const afterRun = runEnd < rendered.length ? rendered.charAt(runEnd) : afterChar;
      // Nothing emitted yet, line end before, first child of its parent:
      // this is the block's own first line (see the comment above).
      const maxRun = out.length === 0 && firstInParent ? 1 : 3;
      plain = 1 + (runEnd - end) <= maxRun && !isBlank(afterRun) && !rendered.startsWith(SPACE_REFERENCE, runEnd);
    } else if (isLineEnd(next)) {
      plain = !isBlank(prev);
    }
    out += plain ? " " : SPACE_REFERENCE;
    i = end;
  }
  return out;
}

/** The `_`/`[`-narrowed escaping described above, for text outside a link label/reference. */
function narrowEscapeText(value: string, state: State, info: Info): string {

  if (value.includes(UNDERSCORE_PLACEHOLDER) || value.includes(BRACKET_PLACEHOLDER)) {
    // Exotic input already containing our sentinel codepoints — bail out to
    // fully conservative default escaping rather than risk misreading it.
    return strictSafe(state, value, info);
  }

  const underscoreIndices: number[] = [];
  const bracketIndices: number[] = [];
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "_") underscoreIndices.push(i);
    else if (value[i] === "[") bracketIndices.push(i);
  }

  if (underscoreIndices.length === 0 && bracketIndices.length === 0) {
    return state.safe(value, info);
  }

  const atStart = info.before === "" || info.before === "\n" || info.before === "\r";
  const underscoreDecisions = computeUnderscoreEscapes(value, underscoreIndices);
  const bracketDecisions = computeBracketEscapes(value, bracketIndices, atStart);

  let placeholderValue = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    placeholderValue += ch === "_" ? UNDERSCORE_PLACEHOLDER : ch === "[" ? BRACKET_PLACEHOLDER : ch;
  }

  const safeValue = state.safe(placeholderValue, info);

  const originalOrder: Array<{ index: number; char: "_" | "[" }> = [];
  for (const i of underscoreIndices) originalOrder.push({ index: i, char: "_" });
  for (const i of bracketIndices) originalOrder.push({ index: i, char: "[" });
  originalOrder.sort((a, b) => a.index - b.index);

  let out = "";
  let orderIndex = 0;
  for (const ch of safeValue) {
    if (ch === UNDERSCORE_PLACEHOLDER || ch === BRACKET_PLACEHOLDER) {
      const entry = originalOrder[orderIndex++]!;
      const shouldEscape =
        entry.char === "_" ? underscoreDecisions.get(entry.index) === true : bracketDecisions.get(entry.index) === true;
      out += (shouldEscape ? "\\" : "") + entry.char;
    } else {
      out += ch;
    }
  }
  return out;
}

// -- The 2.1.2 escaping profile (issue #1228) --------------------------------
//
// mdast-util-to-markdown 2.1.3/2.2.0 changed escaping in four ways that reach
// this serializer's bytes (specs/legacy-serializer-pin-escaping-design.md).
// Three are undone here, so a library bump moves no byte the #760 pin and the
// editability probe depend on; the fourth (astral characters next to a
// delimiter run, written lossless) is taken, see `needsAstralSafeRetry`. Each
// part is inert on 2.1.2, which is how it can land before the bump, and the
// golden fixtures recorded on 2.1.2 (serializer-escaping-golden.test.ts) are
// what holds the freeze.

/** The library's per-node attention hook (2.2.0); 2.1.2 never reads it. Declared here: 2.1.2's types have no `Attention`. */
type AttentionHandle = Handle & {
  peek?: Handle;
  attention?: (node: unknown, state: State) => { construct: ConstructName; markers: string[]; sizes: number[] };
};

/**
 * D2: `strong`/`emphasis` offer ONLY the configured marker. 2.2.0 otherwise
 * switches `*`↔`_` wherever it predicts a mis-pairing, so the same-extent
 * bold+italic our PM marks hold as a set renders `**_x_**` where the source
 * had `***x***`. With one marker there is nothing to switch to, and the
 * library keeps its first render, 2.1.2's. 2.2.0 renders attention itself
 * from this field and never calls the handler for such a node, so the field
 * must be present on every handler registered for these types.
 */
function singleMarkerAttention(construct: "strong" | "emphasis"): Handle {
  const base = defaultHandlers[construct] as AttentionHandle;
  const handle: AttentionHandle = (node, parent, state, info) => base(node, parent, state, info);
  if (base.peek !== undefined) handle.peek = base.peek;
  handle.attention = (_node, state) => ({
    construct,
    markers: [(construct === "strong" ? state.options.strong : state.options.emphasis) ?? "*"],
    sizes: [construct === "strong" ? 2 : 1],
  });
  return handle;
}

const STRONG_HANDLER = singleMarkerAttention("strong");
const EMPHASIS_HANDLER = singleMarkerAttention("emphasis");

/**
 * D3: drop the line-ending patterns scoped to plain `phrasing` (2.1.3 added
 * four, which write a `\n` at a paragraph edge or doubled inside it as
 * `&#xA;`). 2.1.2's own line-ending patterns name narrower constructs (fence
 * info, `destinationLiteral`, `headingAtx`) and stay. `state.unsafe` is a copy
 * per `toMarkdown` call, so this never leaks into another render.
 */
function dropPhrasingLineEndingPatterns(state: State): void {
  state.unsafe = state.unsafe.filter(
    (pattern) => !((pattern.character === "\n" || pattern.character === "\r") && pattern.inConstruct === "phrasing")
  );
}

/** A block handler that applies D3 on entry; the root node of every render goes through one. */
function withLineEndingProfile(base: Handle): Handle {
  return (node, parent, state, info) => {
    dropPhrasingLineEndingPatterns(state);
    return base(node, parent, state, info);
  };
}

/**
 * D4: `state.safe()` with every `_` escaped, as 2.1.2 escaped it on the strict
 * paths (2.1.3 leaves an intraword `_` bare). Exact: the library leaves a `_`
 * bare only after a non-punctuation character, never after a backslash, so a
 * `_` behind an even run of backslashes (none included) is exactly a bare one.
 * Not for a link `reference`, where 2.1.2 never escaped `_` either.
 */
function strictSafe(state: State, value: string, info: Info): string {
  const out = state.safe(value, info);
  if (!out.includes("_")) return out;
  let result = "";
  let slashes = 0;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!;
    if (ch === "_" && slashes % 2 === 0) result += "\\";
    result += ch;
    slashes = ch === "\\" ? slashes + 1 : 0;
  }
  return result;
}

/**
 * D5: astral character references (`&#x1F600;`: five or six hex digits, from
 * 10000) in `text`. 2.2.0 writes one where an astral character sits against a
 * `*`/`_` run and must be encoded, which 2.1.2 did by splitting it into a lone
 * surrogate. Scanned with a plain regex: no lookbehind (Safari before 16.4),
 * no `u` flag (offsets are UTF-16).
 */
const ASTRAL_REFERENCE = /&#x([0-9A-Fa-f]{5,6});/g;

function astralReferenceCount(text: string): number {
  if (!text.includes("&#x")) return 0;
  let count = 0;
  for (const match of text.matchAll(ASTRAL_REFERENCE)) {
    if (parseInt(match[1]!, 16) >= 0x10000) count++;
  }
  return count;
}

/**
 * Everything `node` carries verbatim or as text that the library writes back
 * without inventing references: text (inline code included), link targets
 * and titles, and the raw bytes of marker chips and images. An astral
 * reference the output holds beyond these is one the library wrote.
 */
function literalContent(node: PMNode | Fragment): string {
  const parts: string[] = [];
  node.descendants((child) => {
    if (child.isText) {
      parts.push(child.text ?? "");
      for (const mark of child.marks) {
        if (mark.type.name === "link") parts.push(String(mark.attrs["href"] ?? ""), String(mark.attrs["title"] ?? ""));
      }
    } else if (typeof child.attrs["rawText"] === "string") {
      parts.push(child.attrs["rawText"] as string);
    }
    return true;
  });
  return parts.join("\n");
}

/** How many astral references in a render of `node` the library wrote, rather than copied from it. */
function libraryAstralReferences(rendered: string, node: PMNode | Fragment): number {
  const out = astralReferenceCount(rendered);
  return out === 0 ? 0 : out - astralReferenceCount(literalContent(node));
}

/**
 * Whether a `"d6"` render put an attention run where the library had to
 * encode the astral character beside it: 2.1.2 leaves a lone surrogate, 2.2.0
 * an astral character reference. Either way the old grouping kept the raw
 * character, so the render is retried with `"d6-astral-safe"`. Never true on
 * 2.1.2 for a reference alone, which it never writes.
 */
function needsAstralSafeRetry(rendered: string, node: PMNode | Fragment): boolean {
  return hasLoneSurrogate(rendered) || libraryAstralReferences(rendered, node) > 0;
}

/**
 * D5b: the library encodes the astral character before a run AFTER it has
 * escaped the text it ends, so a backslash the user typed before that
 * character (`a\😀` then `***`), left bare because it preceded no
 * punctuation, comes to precede the reference's `&`: `a\&#x1F600;` reads back
 * as the text "a&#x1F600;", losing both. Such a backslash is doubled. Only
 * when every astral reference in the render is the library's, so a user's own
 * literal "&#x1F600;" (written `\&#x1F600;`) is never touched; inert on
 * 2.1.2, which writes none.
 */
function escapeBackslashBeforeLibraryReferences(rendered: string, node: PMNode | Fragment): string {
  const made = libraryAstralReferences(rendered, node);
  if (made <= 0 || made !== astralReferenceCount(rendered)) return rendered;
  return rendered.replace(ASTRAL_REFERENCE, (whole: string, hex: string, offset: number) => {
    if (parseInt(hex, 16) < 0x10000) return whole;
    let slashes = 0;
    for (let i = offset - 1; i >= 0 && rendered[i] === "\\"; i--) slashes++;
    return slashes % 2 === 1 ? "\\" + whole : whole;
  });
}

/**
 * Serialize ONE top-level PM block node back to markdown text (no trailing
 * newline). opaqueBlock nodes return attrs.rawText verbatim. Editable nodes
 * are converted PM -> mdast -> mdast-util-to-markdown, honoring the style
 * attributes captured at parse time so an unedited block reproduces its
 * original bytes. Pure function; never returns undefined; throws
 * `PmSerializeError` only on a node/mark type absent from the projection
 * schema (programmer error — see that class's doc comment). Every call site
 * on the live editing path must catch this.
 */
export function serializeBlockNode(node: PMNode): string {
  if (node.type.name === "opaqueBlock" || node.type.name === "pendingBlock") {
    const rawText = node.attrs["rawText"];
    return typeof rawText === "string" ? rawText : "";
  }
  if (node.type.name === "thematicBreak") {
    // Issue #760 (D1): a top-level rule is an atom carrying its verbatim line,
    // so every rule variant (`* * *`, ` ***`, `---  `, a CRLF `\r`) is
    // byte-identical by construction — the image/markerChip contract.
    const rawText = node.attrs["rawText"];
    return typeof rawText === "string" && rawText !== "" ? rawText : "---";
  }
  if (node.type.name === "frontmatter") {
    // #1459: the document's frontmatter, a read-only atom holding its bytes.
    const rawText = node.attrs["rawText"];
    return typeof rawText === "string" ? rawText : "";
  }
  if (node.type.name === "table") return serializeTableNode(node);
  // #1458: a top-level code block, written from its source attributes and
  // re-read before it is trusted (pm-code-block.ts).
  if (node.type.name === "codeBlock") return serializeCodeBlock(node);
  if (node.type.name === "listCodeBlock") {
    // #1457: a list item's code atom only reaches the top level by an edit (a
    // lift, a paste). Its dedented lines are a closed fence or indented code
    // (md-to-pm.ts convertNestedCode), so they stand alone.
    const rawText = node.attrs["rawText"];
    return typeof rawText === "string" ? rawText : "";
  }

  // A block md-to-pm.ts could reproduce only with the pre-#760 serializer
  // (escapes an earlier Edit save wrote, or same-mark spans split at a link):
  // keep writing it that way, so a later edit never rewrites the user's
  // escapes on lines they did not touch.
  if (node.attrs[LEGACY_SERIALIZATION_ATTR] === true) {
    return renderEditable(node, { relax: false, fired: false }, "legacy");
  }

  const out = serializeGuarded(node, "d6");
  // D6 can move an attention run next to an astral character, where the
  // library encodes it (see `touchesAstral`, `needsAstralSafeRetry`). Only
  // then, render again with D6 declining those runs. If the encoding remains
  // it is the pre-#760 route, which the old grouping takes too.
  if (!needsAstralSafeRetry(out, node)) return out;
  return serializeGuarded(node, "d6-astral-safe");
}

/**
 * Issue #760: the top-level node attribute (pm-schema.ts) that pins a block to
 * the pre-#760 serializer — no D4/D5 relaxation and `marks[0]` grouping.
 * md-to-pm.ts sets it only on a block whose source the current serializer
 * cannot reproduce but the pre-#760 one can, so nothing editable before #760
 * becomes an island.
 */
export const LEGACY_SERIALIZATION_ATTR = "mdLegacySerialization";

// A UTF-16 surrogate without its partner, scanned by code unit. A regex needs
// a lookbehind for the trailing half, and lookbehind throws at module load on
// Safari before 16.4 (Vite does not transpile regex syntax).
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}

/**
 * Issue #760 reparse guard: render with the D4/D5 relaxations on; when one
 * actually fired, render again with them off and keep the relaxed text only if
 * it parses to the same tree. A wrong relaxation therefore costs one extra
 * backslash, never a structure change — for the classification probe and
 * dirty saves alike, since both come through here.
 */
function serializeGuarded(node: PMNode, grouping: Grouping): string {
  const relaxedPass: RelaxPass = { relax: true, fired: false };
  const relaxed = renderEditable(node, relaxedPass, grouping);
  if (!relaxedPass.fired) return relaxed;
  const conservative = renderEditable(node, { relax: false, fired: false, gfmStrict: true }, grouping);
  return chooseRelaxed(relaxed, conservative);
}

/** The `position`-free JSON shape of a block parse — what chooseRelaxed compares. */
function positionlessTree(root: Root): string {
  return JSON.stringify(sameExtentWrappersSorted(root), (key, value: unknown) => (key === "position" ? undefined : value));
}

/** The phrasing wrappers a PM mark becomes; nested over the same extent, their order is not PM meaning. */
const MARK_WRAPPERS: ReadonlySet<string> = new Set(["strong", "emphasis", "delete", "link"]);

/**
 * #1456: `node` with every chain of mark wrappers over the same extent
 * (`strong > link > text` and `link > strong > text`) put in one order. PM
 * holds marks as a set, so both read back as the same marks; a literal
 * autolink written bare sits innermost in the relaxed pass (`**https://x.test**`)
 * but outermost in the conservative one (`[**https://x.test**](https://x.test)`,
 * `groupInlines`), and the reparse guard must still find them equal. Mutates
 * and returns `node` (a fresh parse).
 */
function sameExtentWrappersSorted<T extends Nodes>(node: T): T {
  if (!("children" in node)) return node;
  const parent = node as unknown as { children: Nodes[] };
  parent.children = parent.children.map((child) => {
    sameExtentWrappersSorted(child);
    const chain: Array<Nodes & { children: Nodes[] }> = [];
    let at: Nodes = child;
    while (MARK_WRAPPERS.has(at.type) && "children" in at) {
      chain.push(at as Nodes & { children: Nodes[] });
      if (at.children.length !== 1 || !MARK_WRAPPERS.has(at.children[0]!.type)) break;
      at = at.children[0]!;
    }
    if (chain.length < 2) return child;
    const leaves = chain[chain.length - 1]!.children;
    const key = (wrapper: Nodes): string => JSON.stringify([wrapper.type, (wrapper as { url?: unknown }).url, (wrapper as { title?: unknown }).title]);
    const sorted = [...chain].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    for (let k = 0; k < sorted.length; k++) sorted[k]!.children = k + 1 < sorted.length ? [sorted[k + 1]!] : leaves;
    return sorted[0]!;
  });
  return node;
}

/**
 * #1456: a link with no source position. mdast-util-gfm-autolink-literal's
 * transform links a URL in a text node that micromark did not (after a `)`
 * or a `#`, say), without a position; the projection cannot place it, so a
 * block holding one is an island (md-to-pm.ts `requireSpan`).
 */
function hasUnplacedLink(root: Root): boolean {
  const visit = (node: Nodes): boolean =>
    (node.type === "link" && node.position === undefined) || ("children" in node && (node.children as Nodes[]).some(visit));
  return visit(root);
}

/**
 * Issue #760 (D4): the relaxed rendering if it parses to exactly the same
 * mdast tree (positions aside) as the conservative one, else the conservative
 * rendering. #1456: never a relaxed rendering whose parse holds a link the
 * projection cannot place (a bare autolink literal that only the autolink
 * transform reads). Pure.
 */
export function chooseRelaxed(relaxed: string, conservative: string): string {
  if (relaxed === conservative) return relaxed;
  const relaxedRoot = parseBlockMdast(relaxed);
  if (hasUnplacedLink(relaxedRoot)) return conservative;
  return positionlessTree(relaxedRoot) === positionlessTree(parseBlockMdast(conservative)) ? relaxed : conservative;
}

function renderEditable(node: PMNode, pass: RelaxPass, grouping: Grouping): string {
  const style: CollectedStyle = { grouping, relax: pass.relax };
  const mdastNode = convertBlockNode(node, style);
  let rendered = toMarkdown(mdastNode, blockMarkdownOptions(node, style, pass));
  // #811: a text edit must not resize the original setext underline. Retain
  // its indentation/run/trailing spaces, provided it still denotes this level.
  const underline = node.attrs["mdSetextUnderline"] as unknown;
  if (node.type.name === "heading" && node.attrs["mdStyle"] === "setext" &&
      typeof underline === "string" &&
      (node.attrs["level"] === 1 ? /^ {0,3}=+[ \t]*$/.test(underline) : /^ {0,3}-+[ \t]*$/.test(underline))) {
    rendered = rendered.replace(/\n[=-]+\n$/, `\n${underline}\n`);
  }
  rendered = escapeBackslashBeforeLibraryReferences(rendered, node);
  return rendered.endsWith("\n") ? rendered.slice(0, -1) : rendered;
}

// -- One inline run, for the splice (#1451 U2, pm-splice.ts) -----------------
//
// A changed run of a textblock's inlines, rendered with the block's own
// profile — its grouping (the #760 legacy pin included), the frozen 2.1.2
// escaping, the D4/D5 relaxations and the astral-character retry — against
// the bytes that will sit around it in the spliced output, so the library's
// context-sensitive escapes (`info.before` / `info.after`, the constructs on
// the stack) are decided as they would be inside the whole block. The caller
// splices the result between source slices and runs the reparse guard and the
// re-projection probe over the whole block; this function never reparses.

/** The synthetic parent of a run that is not its paragraph's first content (see `makeTextHandler`). */
const INLINE_RUN = "dmInlineRun";

export interface InlineRunContext {
  /**
   * What precedes the run in the output, as the library's `containerPhrasing`
   * would pass it to the run's first child: the construct's own lead (`"\n"`
   * for a paragraph, `"# "` for an ATX heading) when the run starts the
   * content, else the ONE character emitted before it.
   */
  before: string;
  /** What follows it: the one character emitted after it, or `"\n"` at the content's end. */
  after: string;
  /** The constructs enclosing the run, outermost first (`"list"`, `"listItem"`, `"blockquote"`, then `"paragraph"` / `"headingAtx"` / `"headingSetext"`). */
  constructs: readonly ConstructName[];
  /** True when the run starts the paragraph's content, where a line-start ordinal still starts a list (#760 D4). */
  atParagraphStart: boolean;
  /** True when the inline node emitted right before the run is a hard break (#760 D4 relaxes an ordinal there). */
  afterBreak: boolean;
  /** The node whose marks set the delimiters a new mark is written with (the original block); `block`'s own fill in the rest. */
  styleFrom?: PMNode;
}

export interface InlineRunRender {
  /** The run with the D4/D5 relaxations applied (or the legacy render for a pinned block). */
  relaxed: string;
  /** The conservative render when a relaxation fired, for the caller's reparse guard; null when none did. */
  conservative: string | null;
}

/**
 * Render `nodes` (consecutive inline children of a textblock of `block`, the
 * top-level node whose profile applies) as markdown for the given context.
 * Throws `PmSerializeError` like `serializeBlockNode` for an unsupported type.
 */
export function renderInlineRun(block: PMNode, nodes: readonly PMNode[], context: InlineRunContext): InlineRunRender {
  const fragment = Fragment.from([...nodes]);
  if (block.attrs[LEGACY_SERIALIZATION_ATTR] === true) {
    return { relaxed: renderRun(block, fragment, context, { relax: false, fired: false }, "legacy"), conservative: null };
  }
  let grouping: Grouping = "d6";
  let pass: RelaxPass = { relax: true, fired: false };
  let relaxed = renderRun(block, fragment, context, pass, grouping);
  if (needsAstralSafeRetry(relaxed, fragment)) {
    grouping = "d6-astral-safe";
    pass = { relax: true, fired: false };
    relaxed = renderRun(block, fragment, context, pass, grouping);
  }
  if (!pass.fired) return { relaxed, conservative: null };
  return {
    relaxed,
    conservative: renderRun(block, fragment, context, { relax: false, fired: false, gfmStrict: true }, grouping),
  };
}

/**
 * The style a whole-block render collects — its FIRST bold, italic and list
 * markers in document order — read from `styleFrom` (the ORIGINAL block, whose
 * untouched bytes the run will sit between) and then from `block` for marks
 * the original had none of. A new mark is written with the delimiter the
 * block's existing marks use, so the spliced bytes stay consistent and are
 * what `serializeBlockNode` writes for the re-projected block.
 */
function blockStyle(block: PMNode, styleFrom: PMNode | undefined, grouping: Grouping): CollectedStyle {
  const style: CollectedStyle = { grouping };
  if (styleFrom !== undefined) collectStyle(styleFrom, style);
  collectStyle(block, style);
  return style;
}

function collectStyle(block: PMNode, style: CollectedStyle): void {
  block.descendants((node) => {
    if (node.type.name === "bulletList") {
      const bullet = node.attrs["mdBullet"];
      if (style.bullet === undefined && (bullet === "-" || bullet === "*" || bullet === "+")) style.bullet = bullet;
    } else if (node.type.name === "orderedList") {
      if (style.bulletOrdered === undefined) style.bulletOrdered = node.attrs["mdDelimiter"] === ")" ? ")" : ".";
    } else if (node.isText) {
      for (const mark of node.marks) {
        if (mark.type.name === "bold" && style.strong === undefined) {
          const marker = typeof mark.attrs["mdMarker"] === "string" ? mark.attrs["mdMarker"] : "**";
          style.strong = marker.charAt(0) === "_" ? "_" : "*";
        } else if (mark.type.name === "italic" && style.emphasis === undefined) {
          style.emphasis = mark.attrs["mdMarker"] === "_" ? "_" : "*";
        }
      }
    }
    return true;
  });
}

function renderRun(block: PMNode, fragment: Fragment, context: InlineRunContext, pass: RelaxPass, grouping: Grouping): string {
  const style = blockStyle(block, context.styleFrom, grouping);
  style.relax = pass.relax;
  const nodes: PMNode[] = [];
  fragment.forEach((node) => nodes.push(node));
  const children = groupInlines(nodes, style);
  // The handler's own value is kept: toMarkdown appends a "\n" to a result
  // that does not already end in a line ending, and a run may end in one (a
  // soft wrap before the next, untouched run), so the result cannot say which.
  let value = "";
  const run: Handle = (node, _parent, state, info) => {
    dropPhrasingLineEndingPatterns(state);
    const exits = context.constructs.map((construct) => state.enter(construct));
    const subexit = state.enter("phrasing");
    value = state.containerPhrasing(node as Paragraph, { ...info, before: context.before, after: context.after });
    subexit();
    for (let i = exits.length - 1; i >= 0; i--) exits[i]!();
    return value;
  };
  const type = context.atParagraphStart ? "paragraph" : INLINE_RUN;
  const options = blockMarkdownOptions(block, style, pass);
  toMarkdown({ type, children, afterBreak: context.afterBreak } as unknown as Paragraph, {
    ...options,
    handlers: { ...options.handlers, paragraph: run, [INLINE_RUN]: run } as Partial<Handlers>,
  });
  return escapeBackslashBeforeLibraryReferences(value, fragment);
}

// -- GFM tables (#1172 Unit 4, spec D8) --------------------------------------
//
// A table re-serializes row by row, never through mdast-util-gfm-table's
// handler, which re-aligns every column: one changed number would rewrite
// every row, orphan every other row anchor and collide with concurrent edits
// in sync, which merges line by line. Instead each row is its verbatim lead,
// its cells (verbatim padding around serialized content) joined by `|`, and
// its verbatim trail; the delimiter row and line endings are verbatim too
// (pm-schema.ts's table attributes, set by md-to-pm.ts). An untouched cell
// reproduces its bytes because it passed md-to-pm.ts's probe and this is
// deterministic.

/** mdast-util-gfm-table's construct name, so its escaping rules read the same here. */
const TABLE_CELL_CONSTRUCT = "tableCell" as ConstructName;

/** The node type a cell's content renders as: its own handler below, never part of a real mdast tree. */
const TABLE_CELL_CONTENT = "dmTableCellContent";

/**
 * A `|` would end the cell: GFM's rule is `\|`, code spans included
 * (mdast-util-gfm-table's own pattern, which this file does not load). A cell
 * also holds one line, but its line-break patterns are deliberately left out:
 * matched against the "\n" a pipe-less row's first cell sits after, they make
 * the library skip that cell's line-start escapes (it assumes the "\n" will be
 * encoded). A line break in cell text is folded to a space instead
 * (`cellText`).
 */
const TABLE_CELL_UNSAFE: Unsafe[] = [{ character: "|", inConstruct: TABLE_CELL_CONSTRUCT }];

/**
 * The strict pass's extra escapes, for what GFM reads that this projection has
 * no mark for: `~` (strikethrough) and the autolink-literal triggers (`www.`,
 * `scheme://`, `name@host`), mdast-util-gfm's own patterns. Strict only, so a
 * cell that reads back right keeps its tildes and URLs bare.
 */
const TABLE_CELL_STRICT_UNSAFE: Unsafe[] = [
  ...TABLE_CELL_UNSAFE,
  { character: "~", inConstruct: "phrasing" },
  { character: "@", before: "[+\\-.\\w]", after: "[\\-.\\w]", inConstruct: "phrasing" },
  { character: ".", before: "[Ww]", after: "[\\-.\\w]", inConstruct: "phrasing" },
  { character: ":", before: "[ps]", after: "\\/", inConstruct: "phrasing" },
];

/** A cell's text on one line: a line break (which only a paste could have put there) reads as the space it would show as. */
function cellText(value: unknown): string {
  return typeof value === "string" ? value.replace(/\r\n?|\n/g, " ") : "";
}

function stringAttr(node: PMNode, name: string, fallback: string): string {
  const value = node.attrs[name] as unknown;
  return typeof value === "string" ? value : fallback;
}

/**
 * One cell's content as markdown. `strict` is the reparse guard's conservative
 * pass: the library's full escaping, without this file's `_`/`[` and space
 * narrowing. The character the content sits against sets the escaping
 * context: a pipe or padding space, or (a pipe-less row's first or last cell)
 * the line's own start or end, where line-start syntax like `#` or `>` would
 * end the table. Cached on the cell node, which ProseMirror keeps identical
 * while the cell is untouched, per context.
 */
function renderTableCell(cell: PMNode, row: PMNode, index: number, strict: boolean): string {
  const lineStart = index === 0 && !stringAttr(row, "mdLead", "|").includes("|");
  const lineEnd = index === row.childCount - 1 && !stringAttr(row, "mdTrail", "|").includes("|");
  const before = lineStart ? "\n" : stringAttr(cell, "mdPadBefore", " ") === "" ? "|" : " ";
  const after = lineEnd ? "\n" : stringAttr(cell, "mdPadAfter", " ") === "" ? "|" : " ";
  const key = `${strict ? "strict" : "narrow"}:${before}:${after}`;
  let byContext = cellRenderCache.get(cell);
  const cached = byContext?.get(key);
  if (cached !== undefined) return cached;
  let out = renderTableCellWith(cell, before, after, strict, "d6");
  // The same astral-character fallback serializeBlockNode applies to prose.
  if (needsAstralSafeRetry(out, cell)) out = renderTableCellWith(cell, before, after, strict, "d6-astral-safe");
  if (byContext === undefined) {
    byContext = new Map();
    cellRenderCache.set(cell, byContext);
  }
  byContext.set(key, out);
  return out;
}

const cellRenderCache = new WeakMap<PMNode, Map<string, string>>();

function renderTableCellWith(cell: PMNode, before: string, after: string, strict: boolean, grouping: Grouping): string {
  const style: CollectedStyle = { grouping, relax: !strict, inTable: true };
  const children = groupInlines(inlineChildren(cell), style);
  const narrow = makeTextHandler({ relax: true, fired: false });
  const text: Handle = strict
    ? (node: { value?: unknown }, _parent: unknown, state: State, info: Info) =>
        // #1456: an angle autolink's bytes are verbatim (no escape is read
        // inside one), so the strict pass's extra patterns must not reach it.
        state.stack.includes("autolink") ? cellText(node.value) : strictSafe(state, cellText(node.value), info)
    : (node, parent, state, info) => narrow({ ...node, value: cellText((node as { value?: unknown }).value) } as never, parent, state, info);
  const content: Handle = (node, _parent, state, info) => {
    dropPhrasingLineEndingPatterns(state);
    const exit = state.enter(TABLE_CELL_CONSTRUCT);
    const subexit = state.enter("phrasing");
    const value = state.containerPhrasing(node as Paragraph, { ...info, before, after });
    subexit();
    exit();
    return value;
  };
  const rendered = toMarkdown({ type: TABLE_CELL_CONTENT, children } as unknown as Paragraph, {
    emphasis: style.emphasis ?? "*",
    strong: style.strong ?? "*",
    unsafe: strict ? TABLE_CELL_STRICT_UNSAFE : TABLE_CELL_UNSAFE,
    handlers: {
      [TABLE_CELL_CONTENT]: content,
      strong: STRONG_HANDLER,
      emphasis: EMPHASIS_HANDLER,
      text,
      // #1456: a literal autolink stays bare in the narrow pass only; the
      // strict pass writes it as the library writes a link.
      link: makeLinkHandler({ relax: !strict, fired: false }, true),
      delete: DELETE_HANDLER,
      inlineCode: (node, parent, state, info) => CODE_HANDLER(node, parent, state, info).replace(/\|/g, "\\|"),
    } as Partial<Handlers>,
  });
  const safe = escapeBackslashBeforeLibraryReferences(rendered, cell);
  return safe.endsWith("\n") ? safe.slice(0, -1) : safe;
}

/** A table made in the editor has no source delimiter row: a plain one, from the header cells' alignment. */
function defaultDelimiterRow(header: PMNode | null): string {
  const columns: string[] = [];
  header?.forEach((cell) => {
    const align = cell.attrs["align"];
    columns.push(align === "left" ? " :-- " : align === "right" ? " --: " : align === "center" ? " :-: " : " --- ");
  });
  return `|${columns.join("|")}|`;
}

function delimiterRowOf(node: PMNode): string {
  const delimiter = node.attrs["mdDelimiterRow"];
  return typeof delimiter === "string" ? delimiter : defaultDelimiterRow(node.firstChild);
}

/**
 * One row's line: its verbatim lead and trail around its cells, each cell's
 * verbatim padding around its content. The one byte added outside a cell: GFM
 * reads a pipe at either end of a row as an edge pipe, never as an empty
 * cell's boundary, so a pipe-less row whose first or last cell is now blank
 * gets that edge pipe, or the cell would vanish and the row go ragged.
 */
function renderTableRow(row: PMNode, strict: ReadonlySet<PMNode>): string {
  const cells: string[] = [];
  const contents: string[] = [];
  row.forEach((cell, _offset, index) => {
    const content = renderTableCell(cell, row, index, strict.has(cell));
    contents.push(content);
    cells.push(stringAttr(cell, "mdPadBefore", " ") + content + stringAttr(cell, "mdPadAfter", " "));
  });
  let lead = stringAttr(row, "mdLead", "|");
  let trail = stringAttr(row, "mdTrail", "|");
  if (!lead.includes("|") && contents[0]!.trim() === "") lead += "|";
  if (!trail.includes("|") && contents.at(-1)!.trim() === "") trail = "|" + trail;
  return lead + cells.join("|") + trail;
}

/**
 * Row lines known good: reproduced from the source by md-to-pm.ts's probe, or
 * already through the reparse guard. Keyed on the row node, which ProseMirror
 * keeps identical while the row is untouched, so a keystroke re-renders and
 * re-guards only its own row (spec invariant 12).
 */
const verifiedRowLines = new WeakMap<PMNode, string>();

/** A cell's content as a list of runs (text with its marks, or verbatim HTML), for the guard's comparison. */
type CellRun = { text: string; marks: string } | { html: string };

/** Adjacent text runs with the same marks merge, and the cell's outer whitespace is dropped: GFM trims a cell. */
function normalizeRuns(runs: CellRun[]): string {
  const merged: CellRun[] = [];
  for (const run of runs) {
    const last = merged.at(-1);
    if ("text" in run && last !== undefined && "text" in last && last.marks === run.marks) {
      merged[merged.length - 1] = { text: last.text + run.text, marks: run.marks };
    } else if (!("text" in run) || run.text !== "") {
      merged.push(run);
    }
  }
  const first = merged[0];
  if (first !== undefined && "text" in first) merged[0] = { ...first, text: first.text.trimStart() };
  const end = merged.at(-1);
  if (end !== undefined && "text" in end) merged[merged.length - 1] = { ...end, text: end.text.trimEnd() };
  return JSON.stringify(merged.filter((run) => !("text" in run) || run.text !== ""));
}

const GUARDED_MARKS: ReadonlySet<string> = new Set(["bold", "italic", "code", "link", "strike"]);

function pmCellRuns(cell: PMNode): string {
  const runs: CellRun[] = [];
  cell.forEach((child) => {
    if (child.isText) {
      const marks = child.marks
        .filter((mark) => GUARDED_MARKS.has(mark.type.name))
        .map((mark) =>
          mark.type.name === "link" ? `link:${String(mark.attrs["href"] ?? "")}:${String(mark.attrs["title"] ?? "")}` : mark.type.name
        )
        .sort()
        .join(",");
      runs.push({ text: child.text ?? "", marks });
    } else {
      runs.push({ html: stringAttr(child, "rawText", "") });
    }
  });
  return normalizeRuns(runs);
}

function mdastCellRuns(nodes: readonly PhrasingContent[], md: string): string {
  const runs: CellRun[] = [];
  const walk = (children: readonly PhrasingContent[], marks: readonly string[]): void => {
    for (const child of children) {
      const sorted = (extra: string): string => [...marks, extra].filter((m) => m !== "").sort().join(",");
      switch (child.type) {
        case "text":
          runs.push({ text: child.value, marks: sorted("") });
          break;
        case "inlineCode":
          runs.push({ text: child.value, marks: sorted("code") });
          break;
        case "strong":
          walk(child.children, [...marks, "bold"]);
          break;
        case "emphasis":
          walk(child.children, [...marks, "italic"]);
          break;
        case "delete":
          walk(child.children, [...marks, "strike"]);
          break;
        case "link":
          walk(child.children, [...marks, `link:${child.url}:${child.title ?? ""}`]);
          break;
        default: {
          // A marker chip or an image (each written as its verbatim bytes),
          // or anything the cell could not have held: compare its source.
          const from = child.position?.start.offset;
          const to = child.position?.end.offset;
          runs.push({ html: from === undefined || to === undefined ? `<${child.type}>` : md.slice(from, to) });
        }
      }
    }
  };
  walk(nodes, []);
  return normalizeRuns(runs);
}

/**
 * The reparse guard (D8) over the rows at `rowIndices` of `node` (0 = the
 * header), rendered as `lines`: those cells whose text does not read back as
 * written, or every one of their cells when the lines are not one table of
 * `node`'s shape. GFM reads each body row from its own line against the
 * header's column count, so the header, the delimiter row and just these rows
 * make a table that parses exactly as these rows do in the whole one.
 */
function tableGuardFailures(node: PMNode, lines: readonly string[], rowIndices: readonly number[]): GuardResult {
  const rows = rowIndices.map((r) => node.child(r));
  const bodyIndices = rowIndices.filter((r) => r > 0);
  const md = [lines[0]!, delimiterRowOf(node), ...bodyIndices.map((r) => lines[r]!)].join("\n");
  const all = new Set<PMNode>();
  for (const row of rows) row.forEach((cell) => all.add(cell));
  const root = parseBlockMdast(md);
  const table = root.children.length === 1 && root.children[0]!.type === "table" ? root.children[0] : null;
  if (table === null || table.children.length !== 1 + bodyIndices.length) return { cells: all, shape: false };
  const failures = new Set<PMNode>();
  for (const r of rowIndices) {
    const row = node.child(r);
    const parsed = table.children[r === 0 ? 0 : 1 + bodyIndices.indexOf(r)]!;
    if (parsed.children.length !== row.childCount) return { cells: all, shape: false };
    for (let c = 0; c < row.childCount; c++) {
      if (mdastCellRuns(parsed.children[c]!.children, md) !== pmCellRuns(row.child(c))) failures.add(row.child(c));
    }
  }
  return { cells: failures, shape: true };
}

/** The guard's verdict: the cells that do not read back, and whether the rows still parse as rows of this table. */
interface GuardResult {
  cells: Set<PMNode>;
  shape: boolean;
}

/**
 * #1172 Unit 4: let `target`'s tables use the row lines already verified for
 * `source`'s. For two docs built block for block from one parse — pm-editor's
 * seeded doc and its bootstrap parse, whose nodes are equal but not identical
 * — so the editor's first keystroke in a table re-guards only its own row.
 */
export function adoptVerifiedTables(target: PMNode, source: PMNode): void {
  if (target.childCount !== source.childCount) return;
  for (let i = 0; i < target.childCount; i++) {
    const to = target.child(i);
    const from = source.child(i);
    if (to.type.name !== "table" || from.type.name !== "table" || to.childCount !== from.childCount) continue;
    for (let r = 0; r < to.childCount; r++) {
      const line = verifiedRowLines.get(from.child(r));
      if (line !== undefined) verifiedRowLines.set(to.child(r), line);
    }
  }
}

/**
 * #1172 Unit 4: serialize a `table` node (see the section comment above).
 *
 * Every row not already known good goes through the reparse guard (D8): it
 * must reparse as a row of one table of the same shape whose cells read back
 * as their PM content. A cell that does not is written again with the
 * conservative escaping pass, as `serializeGuarded` does for prose. With
 * `source` (md-to-pm.ts's round-trip probe, which compares against the bytes
 * the table was parsed from), a render that reproduces it needs no guard.
 */
export function serializeTableNode(node: PMNode, options: { source?: string } = {}): string {
  const lines: string[] = [];
  const fresh: number[] = [];
  node.forEach((row, _offset, index) => {
    const known = verifiedRowLines.get(row);
    if (known !== undefined) {
      lines.push(known);
    } else {
      lines.push(renderTableRow(row, new Set()));
      fresh.push(index);
    }
  });
  const join = (): string => [lines[0]!, delimiterRowOf(node), ...lines.slice(1)].join("\n");
  const out = join();
  if (options.source !== undefined) {
    if (out === options.source) for (const r of fresh) verifiedRowLines.set(node.child(r), lines[r]!);
    return out;
  }
  if (fresh.length === 0) return out;
  const first = tableGuardFailures(node, lines, fresh);
  if (first.cells.size === 0) {
    for (const r of fresh) verifiedRowLines.set(node.child(r), lines[r]!);
    return out;
  }
  for (const r of fresh) {
    const row = node.child(r);
    let failed = false;
    row.forEach((cell) => {
      if (first.cells.has(cell)) failed = true;
    });
    if (failed) lines[r] = renderTableRow(row, first.cells);
  }
  // The conservative pass is checked too. A cell it still cannot make read
  // back exactly is written as prose's would be (the serializer's limits are
  // shared, #760). But a table that would no longer parse as this table — a
  // code span holding `\|`, which GFM's cell split cannot express — is never
  // written: the edit is refused, which the editor reports with its
  // "couldn't be captured" banner, rather than saving a ragged row that hides
  // the cells after it.
  const second = tableGuardFailures(node, lines, fresh);
  if (!second.shape) {
    throw new PmSerializeError("node", "table", "serializeTableNode: this edit cannot be written as a GFM table row");
  }
  for (const r of fresh) verifiedRowLines.set(node.child(r), lines[r]!);
  return join();
}

// -- Autolink literals and strikethrough (#1456, one-model editor U3.1) ------
//
// Neither has a library handler here: mdast-util-gfm's to-markdown extension
// is NOT loaded, because it adds phrasing-wide unsafe patterns (every `~`,
// the autolink-literal triggers) that would move the frozen 2.1.2 profile for
// every block. Instead:
//  - a link written as a GFM autolink literal (`mdAutolink: "literal"`) is
//    written bare, verbatim, in a relaxed pass while its text still implies
//    its URL. That fires the pass, so the reparse guard keeps the bare bytes
//    only when they read back exactly as the conservative pass's, which
//    writes the link as the library does (`<url>`, or `[text](href)` for a
//    `www.` literal or text that no longer implies the URL). A character
//    typed right after the URL that GFM would take into it (a letter, a `)`
//    closing nothing) fails the guard; one it strips (`.`, `)`) passes.
//  - a strikethrough is its delimiter (`~~` or `~`, `mdMarker`) around its
//    content, written as the library writes `strong` (`DELETE_HANDLER`). A
//    `~` of text is guarded by `guardGfmText`.

/**
 * The PM-side `literalAutolinkText`: the text the link `link` starting at
 * `nodes[start]` is written as bare, or null. Bare needs the link to cover
 * exactly one text node (a single text child once every other mark is peeled
 * off it); PM merges adjacent text with the same marks, so a longer run
 * carries some other mark on part of it and cannot be bare.
 */
function literalRunText(nodes: readonly PMNode[], start: number, link: Mark, inTable: boolean): string | null {
  if (link.attrs["mdAutolink"] !== "literal") return null;
  const only = nodes[start]!;
  if (!only.isText || (start + 1 < nodes.length && link.isInSet(nodes[start + 1]!.marks))) return null;
  const href = typeof link.attrs["href"] === "string" ? link.attrs["href"] : "";
  const title = typeof link.attrs["title"] === "string" ? link.attrs["title"] : null;
  const node: RawLink = { type: "link", url: href, title, children: [{ type: "text", value: only.text ?? "" }], mdAutolink: "literal" };
  return literalAutolinkText(node, inTable);
}

/** The text a literal autolink is written as: its one text child, when that still implies the URL. Null otherwise. */
function literalAutolinkText(node: RawLink, inTable: boolean): string | null {
  if (node.mdAutolink !== "literal" || (node.title ?? "") !== "" || node.children.length !== 1) return null;
  const only = node.children[0]!;
  if (only.type !== "text") return null;
  const value = only.value;
  if (value === "" || /[\s<>]/.test(value) || (inTable && value.includes("|"))) return null;
  return node.url === value || node.url === "http://" + value || node.url === "mailto:" + value ? value : null;
}

function makeLinkHandler(pass: RelaxPass, inTable: boolean): Handle {
  const base = defaultHandlers.link as AttentionHandle;
  const handle: AttentionHandle = (node, parent, state, info) => {
    const literal = pass.relax ? literalAutolinkText(node as RawLink, inTable) : null;
    if (literal === null) return base(node, parent, state, info);
    pass.fired = true;
    return literal;
  };
  handle.peek = (node, parent, state, info) => {
    const literal = pass.relax ? literalAutolinkText(node as RawLink, inTable) : null;
    if (literal !== null) return literal.charAt(0);
    return base.peek !== undefined ? base.peek(node, parent, state, info) : "[";
  };
  return handle;
}

/**
 * A strikethrough, written exactly as mdast-util-to-markdown 2.2.0 writes a
 * `strong` (lib/handle/strong.js): the node goes through `containerPhrasing`
 * as attention, whose render encodes (`encodeInfo`,
 * `encodeCharacterReference`) the character outside a delimiter run, or the
 * edge character inside it, when the run would not be left/right flanking
 * (`x&#x78;~~(r)~~`, a struck edge space as `&#x20;`). The one sequence it
 * offers is the remembered `~` or `~~` (D2's single-marker rule), so nothing
 * is ever switched; `check()` pairs a `~` run whole, as GFM does. A strike
 * that is entirely whitespace never reaches here (`groupInlines` drops it).
 */
const DELETE_HANDLER: AttentionHandle = (node, _parent, state, info) => {
  const exit = state.enter("phrasing");
  const value = state.containerPhrasing({ type: "root", children: [node] } as unknown as Paragraph, info);
  exit();
  return value;
};
DELETE_HANDLER.peek = () => "~";
DELETE_HANDLER.attention = (node) => ({
  construct: "strikethrough" as ConstructName,
  markers: ["~"],
  sizes: [(node as Partial<RawDelete>).mdMarker === "~" ? 1 : 2],
});

// -- Code spans as written (#1456, one-model editor U3.1) --------------------
//
// CommonMark reads a code span as its content between two backtick runs of
// the same length, with one space stripped from each end when the content
// both starts and ends with a space and is not all spaces. So one value has
// many spellings (`` `x` ``, `` ` x ` ``, ``` ``x`` ```), and the library
// writes one of them. The code mark remembers the source's (`mdTicks`,
// `mdPad`) when it is not the library's; `CODE_HANDLER` writes it back while
// it still reads back as the same value, else the library's form.

/** How a code span is written: `ticks` backticks each side, one padding space each side when `pad`. */
export interface CodeSpanForm {
  ticks: number;
  pad: boolean;
}

/** The lengths of every maximal run of backticks in `value`. */
function backtickRuns(value: string): number[] {
  return (value.match(/`+/g) ?? []).map((run) => run.length);
}

/**
 * Whether `value` written with `form` reads back as a code span of exactly
 * `value`: no backtick run of `ticks` inside it (it would close the span),
 * and the padding rule gives back what was written. A value with a line
 * ending (CommonMark folds it to a space) never fits a remembered form.
 */
export function codeSpanFits(value: string, form: CodeSpanForm): boolean {
  if (value === "" || /[\r\n]/.test(value) || !Number.isInteger(form.ticks) || form.ticks < 1) return false;
  if (backtickRuns(value).includes(form.ticks)) return false;
  if (form.pad) return /[^ ]/.test(value);
  if (value.startsWith("`") || value.endsWith("`")) return false;
  return !(value.startsWith(" ") && value.endsWith(" ") && /[^ ]/.test(value));
}

/** The form mdast-util-to-markdown's own `inlineCode` handler writes `value` with (line endings aside). */
export function libraryCodeSpanForm(value: string): CodeSpanForm {
  const runs = new Set(backtickRuns(value));
  let ticks = 1;
  while (runs.has(ticks)) ticks++;
  const pad = /[^ \r\n]/.test(value) && ((/^[ \r\n]/.test(value) && /[ \r\n]$/.test(value)) || /^`|`$/.test(value));
  return { ticks, pad };
}

/** `value` written with `form`. */
export function writeCodeSpan(value: string, form: CodeSpanForm): string {
  const fence = "`".repeat(form.ticks);
  const space = form.pad ? " " : "";
  return fence + space + value + space + fence;
}

/** The remembered form a code mark (or the mdast node built from it) carries, or null for the library's. */
function rememberedCodeSpanForm(ticks: unknown, pad: unknown): CodeSpanForm | null {
  return typeof ticks === "number" && typeof pad === "boolean" ? { ticks, pad } : null;
}

const CODE_HANDLER: AttentionHandle = (node, parent, state, info) => {
  const code = node as RawInlineCode;
  const form = rememberedCodeSpanForm(code.mdTicks, code.mdPad);
  if (form !== null && codeSpanFits(code.value, form)) return writeCodeSpan(code.value, form);
  return (defaultHandlers.inlineCode as Handle)(node, parent, state, info);
};
CODE_HANDLER.peek = () => "`";

// -- Inline HTML at a line start (#1456) -------------------------------------
//
// An `htmlInline` atom is inline only while it does not start a line: a line
// that starts with a block-level tag (`<div>`, `<details>`) or a comment
// reads back as an HTML block. Deleting the text before the atom can put it
// there. Its bytes are written as they are, never refused: the token
// survives, and the block reloads as an HTML-block island, exactly as a
// marker chip whose leading text was deleted does.
//
// Except a type-1 tag (`<pre`, `<script`, `<style`, `<textarea`): its HTML
// block ends only at the matching closing tag, not at a blank line, so every
// later block of the document would reload inside one island. Such a token at
// a line start is written after the character reference `&#x20;`: the line
// then starts a paragraph and the tag stays inline. The block gains one
// visible leading space, the honest cost.

/** CommonMark HTML block start condition 1 (raw text elements). */
const RAW_HTML_BLOCK_START = /^<(?:pre|script|style|textarea)(?=[ \t>]|\r|\n|$)/i;
/** A paragraph whose one plain leading space is followed by a type-1 tag. */
const RAW_HTML_AFTER_LEADING_SPACE = /^ <(?:pre|script|style|textarea)(?=[ \t>]|\r|\n|$)/i;

const HTML_HANDLER: Handle = (node, parent, state, info) => {
  const value = (defaultHandlers.html as Handle)(node, parent, state, info);
  // (`before: ""` is containerPhrasing's peek for the previous node's `after`, never a position.)
  const lineStart = info.before.endsWith("\n") || info.before.endsWith("\r");
  return lineStart && RAW_HTML_BLOCK_START.test((node as Html).value) ? `${SPACE_REFERENCE}${value}` : value;
};

/**
 * The mdast-util-to-markdown options for one top-level block: the style
 * observed while converting it, the source-faithful handlers, and (#760) the
 * relaxation pass the text handler reports into. The one place these options
 * are built.
 */
function blockMarkdownOptions(node: PMNode, style: CollectedStyle, pass: RelaxPass): ToMarkdownOptions {
  return {
    listItemIndent: "one",
    bullet: style.bullet ?? "-",
    bulletOrdered: style.bulletOrdered ?? ".",
    emphasis: style.emphasis ?? "*",
    strong: style.strong ?? "*",
    setext: node.type.name === "heading" && node.attrs["mdStyle"] === "setext",
    // Evaluated last first: a marker line's own join wins, and #1470's two
    // win over both (a bare-marker line's next block, then a bare-marker list).
    join: [joinNestedTableHtml, joinListCodeHtml, joinMarkerOnlyListHtml, joinBareMarkerList, joinAfterNestedList, joinTightAfterBlank],
    ...(pass.gfmStrict === true ? { unsafe: GFM_TEXT_UNSAFE } : {}),
    handlers: {
      break: (n) => {
        const mdRaw = (n as Partial<RawBreak>).mdRaw;
        return typeof mdRaw === "string" ? mdRaw : "\\\n";
      },
      text: makeTextHandler(pass),
      strong: STRONG_HANDLER,
      emphasis: EMPHASIS_HANDLER,
      link: makeLinkHandler(pass, false),
      delete: DELETE_HANDLER,
      inlineCode: CODE_HANDLER,
      html: HTML_HANDLER,
      heading: withLineEndingProfile(defaultHandlers.heading as Handle),
      blockquote: withLineEndingProfile(defaultHandlers.blockquote as Handle),
      list: listHandler,
      listItem: withLineEndingProfile(listItemHandler),
      paragraph: (n, _parent, state, info) => {
        dropPhrasingLineEndingPatterns(state);
        const exit = state.enter("paragraph");
        const subexit = state.enter("phrasing");
        const value = state.containerPhrasing(n as Paragraph, info);
        subexit();
        exit();
        const suffix = (n as Partial<RawParagraph>).mdTrailingWhitespace;
        // #1456: a plain leading space (`relaxSpaceReferences`) before a
        // type-1 tag still lets the tag open an HTML block (up to three spaces
        // of indentation are allowed): keep that one space a reference.
        const guarded = RAW_HTML_AFTER_LEADING_SPACE.test(value) ? SPACE_REFERENCE + value.slice(1) : value;
        return guarded + (typeof suffix === "string" ? suffix : "");
      },
    },
  };
}
