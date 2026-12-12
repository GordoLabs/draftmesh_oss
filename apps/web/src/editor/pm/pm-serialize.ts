// PM doc -> markdown serializer for the WHOLE document (Phase 2a save path).
//
// This is the "prefer-raw-slice made structural" step: every top-level block
// the user did NOT touch contributes its original source bytes verbatim
// (including the exact whitespace gaps between blocks); only touched blocks
// are re-serialized, by pm-splice.ts's splice of their unchanged parts (#1451
// U2) over pm-block-serialize.ts's serializeBlockNode as the fallback. The
// alignment between the current doc's top-level children and the original
// parse's blocks is computed with an LCS over node identity/equality, so
// edits (and edit-then-undo, which restores content but not node identity)
// are detected without any external dirty-tracking.
import type { Node as PMNode } from "@tiptap/pm/model";

import { leadingFrontmatterLength } from "../block-model";
import type { ParseResult } from "./md-to-pm";
import { lcs } from "./pm-lcs";
import { serializeBlockNode } from "./pm-block-serialize";
import { closingFenceAfter } from "./pm-code-block";
import { parseBlockMdast } from "./pm-mdast";
import { EDITABLE_KINDS } from "./pm-schema";
import { type SpliceObserver, spliceSerializeBlock } from "./pm-splice";

// `lcs` lives in pm-lcs.ts (#1451 U2); re-exported so its oracle test and
// other callers keep this import path.
export { lcs } from "./pm-lcs";

/** PM's own node equality: reference identity short-circuits, `.eq` compares markup+content. */
function nodesEqual(a: PMNode, b: PMNode): boolean {
  if (a === b) return true;
  // #1172 Unit 4: a table is one top-level block of up to hundreds of rows,
  // and ProseMirror keeps every untouched row identical, so its rows are
  // compared by identity before any deep `.eq` (spec invariant 12). Same
  // answer as `a.eq(b)`.
  if (a.type.name === "table" && a.sameMarkup(b) && a.childCount === b.childCount) {
    for (let i = 0; i < a.childCount; i++) {
      const row = a.child(i);
      if (row !== b.child(i) && !row.eq(b.child(i))) return false;
    }
    return true;
  }
  return a.eq(b);
}

/** #1470: a first line holding only list markers, the last of them bare (an empty item). */
const BARE_MARKER_FIRST_LINE = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*(?:[-+*]|\d{1,9}[.)])[ \t]*(?:\r?\n|$)/;

/**
 * #1507: a first line whose list markers open, after the first, an ordered
 * list at another number than the single digit `1` (`1. 2. b`, `- 01. b`),
 * which cannot interrupt a paragraph either. The first marker is not judged:
 * a list that starts at another number after a heading (`# h\n2. a`) is
 * already one, and its own line may stay where it is.
 */
const NON_INTERRUPTING_NESTED_MARKER = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)+(?!1[.)])\d{1,9}[.)](?:[ \t]|\r?\n|$)/;

/**
 * #1514: a first line that opens a list item (up to three spaces, then a
 * bullet or an ordinal and its delimiter). Only a gate on the parse below,
 * never the verdict: the parser alone says whether two lists are one.
 */
const LIST_ITEM_FIRST_LINE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|\r?\n|$)/;

/**
 * Whether `content`, written after `previous` with `separator` between them,
 * would be read as part of the list `previous` ends in (a list, or a
 * read-only block whose bytes end in one). Two ways:
 *  - #1509: after a blank line, a line indented to the list's last item's
 *    content column is still that item's, and indented code is at least four
 *    columns in, past any ordinary item's column: `- item\n\n    code` reloads
 *    the code as the item's paragraph.
 *  - #1514: a list of the same kind and marker (`-` after `-`, `1.` after
 *    `1.`) with only blank lines before it continues the previous list:
 *    `- a\n\n- b` reloads as one list of two items.
 * #1509 also: indented code `previous` ends in takes indented code after it,
 * since a blank line between indented lines is the code's own:
 * `    a\n\n    b` reloads as one code block (the block between them deleted).
 * So only a block whose first line is indented or opens a list item can be
 * taken (the separator is never a lone line ending here). The real parser
 * decides: the two parsed together must give as many top-level blocks as
 * each alone.
 */
function absorbedByPrevious(previous: string, separator: string, content: string): boolean {
  if (!/^[ \t]/.test(content) && !LIST_ITEM_FIRST_LINE.test(content)) return false;
  const before = parseBlockMdast(previous).children;
  const lastType = before.at(-1)?.type;
  if (lastType !== "list" && lastType !== "code") return false;
  const together = parseBlockMdast(previous + separator + content).children.length;
  return together < before.length + parseBlockMdast(content).children.length;
}

/**
 * #1508: whether a DIRTY paragraph whose original was a block of marker
 * comments alone (md-to-pm.ts `tryStandaloneMarkerBlock`: a Lezer block kind
 * outside EDITABLE_KINDS, an html block, shown as a paragraph of chips) no
 * longer reads as that block. The PM type is unchanged, so the type check
 * alone keeps its recorded gaps; but an html block may interrupt a paragraph
 * and ends on its own line, so those gaps can be single line endings, and
 * text typed before the chip makes the line a paragraph line that joins the
 * lines on either side into one paragraph. Its node type is the PM one, the
 * markdown it reads as is another: so it counts as retyped once its bytes no
 * longer parse as html alone. The real parser decides.
 */
function leftMarkerOnlyBlock(child: PMNode, originalKind: string, content: string): boolean {
  if (child.type.name !== "paragraph" || EDITABLE_KINDS.has(originalKind)) return false;
  const children = parseBlockMdast(content).children;
  return children.length === 0 || children.some((node) => node.type !== "html");
}

/** Per-current-child classification produced by the alignment step. */
type Alignment =
  | { status: "clean" | "dirty"; originalIndex: number }
  | { status: "new" };

/**
 * Align every current child to an original index (CLEAN/DIRTY) or mark it NEW,
 * per the two-step algorithm: LCS pairs are CLEAN; between/around LCS pairs,
 * unmatched currents pair off in order against unmatched originals of the
 * same segment (DIRTY); leftover currents are NEW; leftover originals are
 * simply dropped (never emitted).
 */
function alignBlocks(originals: PMNode[], currents: PMNode[]): Alignment[] {
  const matches = lcs(originals, currents, nodesEqual);
  // #1458 verify: prefer position over content among equal neighbours. An
  // edit that makes a block equal to the next one (a code block cleared next
  // to an empty one) lets the LCS match the EDITED block to the neighbour's
  // original, so the neighbour came out NEW and the recorded gaps after it
  // were replaced by "\n\n". So a run of consecutive matches is slid one
  // place right, onto the equal currents after it, while:
  //  - the current after the run is unmatched and equal, pair for pair;
  //  - its segment has more unmatched originals before the run than
  //    unmatched currents (the match count is unchanged); and
  //  - the current the slide frees pairs, in order, with an unmatched
  //    original of its own node type: the edited block with its original,
  //    as DIRTY. A different type (a deleted heading, then a pasted copy of
  //    the paragraph after it) would reuse a gap recorded for a different
  //    boundary and could glue two paragraphs into one.
  // Runs are taken last first, so a slide sees its successor's final place.
  {
    let j = matches.length - 1;
    while (j >= 0) {
      let i = j;
      while (i > 0 && matches[i - 1]![0] + 1 === matches[i]![0] && matches[i - 1]![1] + 1 === matches[i]![1]) i--;
      const prevO = i > 0 ? matches[i - 1]![0] : -1;
      const prevC = i > 0 ? matches[i - 1]![1] : -1;
      const nextC = j + 1 < matches.length ? matches[j + 1]![1] : currents.length;
      for (;;) {
        const firstO = matches[i]![0];
        const firstC = matches[i]![1];
        const lastC = matches[j]![1];
        if (lastC + 1 >= nextC) break;
        const freedRank = firstC - prevC - 1; // the freed current's place among the segment's unmatched currents
        if (freedRank >= firstO - prevO - 1) break;
        const partner = originals[prevO + 1 + freedRank]!;
        if (partner.type !== currents[firstC]!.type) break;
        let equal = true;
        for (let k = i; k <= j && equal; k++) equal = nodesEqual(originals[matches[k]![0]]!, currents[matches[k]![1] + 1]!);
        if (!equal) break;
        for (let k = i; k <= j; k++) matches[k] = [matches[k]![0], matches[k]![1] + 1];
      }
      j = i - 1;
    }
  }
  const alignments: Alignment[] = new Array(currents.length);

  for (const [oi, ci] of matches) {
    alignments[ci] = { status: "clean", originalIndex: oi };
  }

  // Walk the gaps between (and around) LCS matches, pairing unmatched
  // currents to unmatched originals of the same segment, in order.
  let prevOi = -1;
  let prevCi = -1;
  const segments = [...matches, [originals.length, currents.length] as [number, number]];
  for (const [oi, ci] of segments) {
    const unmatchedOriginalIndices: number[] = [];
    for (let o = prevOi + 1; o < oi; o++) unmatchedOriginalIndices.push(o);

    const unmatchedCurrentIndices: number[] = [];
    for (let c = prevCi + 1; c < ci; c++) unmatchedCurrentIndices.push(c);

    for (let k = 0; k < unmatchedCurrentIndices.length; k++) {
      const currentIndex = unmatchedCurrentIndices[k]!;
      const originalIndex = unmatchedOriginalIndices[k];
      alignments[currentIndex] =
        originalIndex !== undefined
          ? { status: "dirty", originalIndex }
          : { status: "new" };
    }

    prevOi = oi;
    prevCi = ci;
  }

  return alignments;
}

/** Fully-resolved per-child emission plan: what content to emit and which separator rule applies. */
type Resolved =
  | { aligned: true; originalIndex: number; clean: boolean }
  | { aligned: false };

/** Multiset of markerChip `rawText` values present anywhere in `doc` (inline nodes, so a plain top-level walk via `forEach` won't reach them — `descendants` does). */
function markerChipMultiset(doc: PMNode): Map<string, number> {
  const counts = new Map<string, number>();
  doc.descendants((node) => {
    if (node.type.name !== "markerChip") return;
    const rawText = typeof node.attrs["rawText"] === "string" ? node.attrs["rawText"] : "";
    counts.set(rawText, (counts.get(rawText) ?? 0) + 1);
  });
  return counts;
}

/**
 * #499: `markerChipMultiset(parse.doc)` per parse, not per keystroke. A
 * ParseResult's doc is immutable and serializeDocument runs against the same
 * one for a whole editing session, so its original chip counts are computed
 * once. Keyed weakly on the doc node itself (never on the ParseResult object,
 * which pm-editor.tsx may re-wrap around the same doc).
 */
const originalChipCountsCache = new WeakMap<PMNode, Map<string, number>>();
function originalMarkerChipMultiset(doc: PMNode): Map<string, number> {
  let counts = originalChipCountsCache.get(doc);
  if (counts === undefined) {
    counts = markerChipMultiset(doc);
    originalChipCountsCache.set(doc, counts);
  }
  return counts;
}

/**
 * Serialize the current PM doc back to markdown, emitting original source
 * bytes verbatim for every top-level block that is unchanged relative to
 * `parse` (the ParseResult the editing session started from), and
 * re-serializing only changed/new blocks, spliced at their recorded ranges.
 */
export interface SerializeDocumentOptions {
  /** Told how each DIRTY block was written: spliced, or which fallback (the corpus harness counts them). */
  spliceObserver?: SpliceObserver;
}

export function serializeDocument(parse: ParseResult, currentDoc: PMNode, options: SerializeDocumentOptions = {}): string {
  const { blocks, source } = parse;
  const schema = currentDoc.type.schema;
  // Empty-source exception: parse.doc's single placeholder paragraph isn't a
  // real original block — `originals` stays empty when blocks is empty.
  const originals: PMNode[] = [];
  for (let i = 0; i < blocks.length; i++) {
    originals.push(parse.doc.child(i));
  }

  const currents: PMNode[] = [];
  currentDoc.forEach((child) => currents.push(child));

  const gapBefore = (i: number): string =>
    source.slice(i === 0 ? 0 : blocks[i - 1]!.to, blocks[i]!.from);
  const trailing = blocks.length > 0 ? source.slice(blocks[blocks.length - 1]!.to) : source;

  const alignments = alignBlocks(originals, currents);
  // #1532: the line ending a separator the serializer writes itself uses:
  // CRLF in a document whose every line ends CRLF; a document that mixes
  // endings has no one convention, and keeps the LF default.
  const docEol = source.includes("\r\n") && !/(?:^|[^\r])\n/.test(source) ? "\r\n" : "\n";

  // Resolve every current child to a single shape up front: aligned
  // (clean/dirty, with a valid recorded range) or not. A structurally
  // impossible out-of-range index (defensive only — blocks/originals are
  // built together 1:1) degrades to "not aligned", i.e. treated like NEW.
  const resolved: Resolved[] = alignments.map((a) => {
    if (a.status !== "new" && a.originalIndex >= 0 && a.originalIndex < blocks.length) {
      return { aligned: true, originalIndex: a.originalIndex, clean: a.status === "clean" };
    }
    return { aligned: false };
  });

  let out = "";
  let emittedAny = false;
  // originalIndex of the most recently emitted ALIGNED block, or null if
  // nothing's been emitted yet OR the most recent emission was an unaligned
  // (NEW) block. Used to decide whether an aligned block's recorded gap is
  // safe to reuse verbatim (see the separator rule below).
  let prevEmittedOriginalIndex: number | null = null;
  // #1467: whether the most recently emitted block kept its original's node
  // type (CLEAN, or DIRTY with the same type). Meaningful only while
  // prevEmittedOriginalIndex is non-null.
  let prevKeptType = true;
  // #1458: the closing fence the last emitted block needs if anything is
  // emitted after it — a code block whose fence ran to the end of the
  // document, which would otherwise read what follows as more code.
  let pendingClose: string | null = null;
  // #1459: the first and the latest child that emitted anything (the
  // separator after frontmatter; the rule rewrite at the end).
  let firstEmitted: PMNode | null = null;
  let lastEmitted: PMNode | null = null;
  let lastEmittedClean = false;
  // #1509: the bytes the latest emitting child wrote.
  let lastEmittedContent = "";
  // #1509/#1514: the latest child that wrote bytes of its own, and what was
  // written after them since (separators and a fence close around children
  // that wrote nothing: an emptied paragraph). The list/code separator guard
  // judges against these, since an emptied block between a list and the next
  // block leaves only blank lines between them.
  let lastWritten: PMNode | null = null;
  let lastWrittenClean = false;
  let lastWrittenContent = "";
  let writtenSince = "";

  for (let k = 0; k < currents.length; k++) {
    const child = currents[k]!;
    const plan = resolved[k]!;

    // #1451 U2, on since #1455 (spec D2): a DIRTY block is written by splicing
    // its unchanged parts' source bytes around the changed ones
    // (pm-splice.ts), which falls back to the whole-block serializeBlockNode
    // when it cannot prove the splice; CLEAN blocks are their source slice and
    // NEW blocks are rendered whole.
    const content = plan.aligned
      ? plan.clean
        ? source.slice(blocks[plan.originalIndex]!.from, blocks[plan.originalIndex]!.to)
        : spliceSerializeBlock(
            child,
            originals[plan.originalIndex]!,
            source.slice(blocks[plan.originalIndex]!.from, blocks[plan.originalIndex]!.to),
            schema,
            options.spliceObserver
          )
      : serializeBlockNode(child);

    // SKIP RULE: an unaligned (NEW, or defensively-degraded) child whose
    // serialized content is empty emits nothing at all — no separator.
    if (!plan.aligned && content === "") {
      continue;
    }

    // Separator rule: a block's recorded `gapBefore(i)` is the verbatim source
    // bytes that sat between block i-1 and block i in the ORIGINAL document.
    // Reusing those bytes is only safe when the thing we just emitted really
    // is block i's original predecessor — i.e. the previously emitted child
    // was ALIGNED to `originalIndex - 1`. Any other case (this is the first
    // emitted child at all; the previous emission was a NEW block; or the
    // previous aligned block's originalIndex isn't the immediate predecessor,
    // e.g. an original block got deleted or a NEW block was inserted between
    // them) means the recorded gap no longer documents a real boundary in the
    // CURRENT doc, and reusing it can glue two blocks together with no
    // separator at all (or the wrong one) — so we fall back to the same
    // normalizing "\n\n" already used before NEW blocks.
    //
    // #1467: a recorded gap also documents what sat on BOTH sides of it. A
    // single newline is only enough between blocks that may abut (a heading,
    // a closing fence, then a paragraph); once either side changed node type
    // (a heading retyped as a paragraph, or as a bullet list that would read
    // the next paragraph as its lazy continuation) the gap is no longer one
    // the source vouches for. So it is reused only when the previous emission
    // and this block both kept their original's type. A NEW block or a
    // deleted neighbour already fails the contiguity check above.
    const keptType =
      !plan.aligned ||
      plan.clean ||
      (child.type === originals[plan.originalIndex]!.type && !leftMarkerOnlyBlock(child, blocks[plan.originalIndex]!.kind, content));
    const recordedGap =
      emittedAny &&
      plan.aligned &&
      keptType &&
      prevKeptType &&
      prevEmittedOriginalIndex !== null &&
      plan.originalIndex === prevEmittedOriginalIndex + 1;
    // #1532: the normalizing separator writes the document's own line
    // endings. A read-only CRLF block's recorded range ends on its last
    // line's "\r", so that line's ending is completed ("\n"), not doubled.
    const endsOnCr = (out + (pendingClose ?? "")).endsWith("\r");
    let separator = !emittedAny
      ? plan.aligned
        ? gapBefore(0) // first emitted child: the doc's original leading text, not gapBefore[i].
        : ""
      : recordedGap
        ? gapBefore(plan.originalIndex)
        : `${endsOnCr ? "\n" : docEol}${docEol}`;
    // #1459: frontmatter bytes end with their own line break, so one more
    // makes the blank line the projection expects after them ("\n\n" would
    // add a second). Only a clean frontmatter followed by its own original
    // successor keeps the recorded gap: any other (a paste made it, so it is
    // new or aligned to some other original block) has no real gap to reuse.
    if (
      emittedAny &&
      lastEmitted?.type.name === "frontmatter" &&
      !(lastEmittedClean && recordedGap) &&
      out.endsWith("\n")
    ) {
      separator = docEol;
    }

    // #1509: a block written after a list that the list would take as its
    // last item's (indented code, most often: a list created in the editor
    // right above it, or a read-only list left next to it by deleting the
    // block between them) is separated from it the way mdast-util-to-markdown
    // separates indented code after a list, with an empty comment, which
    // ends the list. #1514: so is a list of the same kind and marker the
    // previous list would continue (the block between them deleted, or a new
    // list inserted after one); its bytes, CLEAN ones included, are kept as
    // they are rather than given another marker. The reload shows the same
    // blocks, the comment as a read-only block between them. A CLEAN pair at
    // its recorded gap is the source's own bytes, which the parser already
    // read as two blocks. The same holds for indented code after indented
    // code, which the library separates the same way: `    a\n\n    b` is
    // one code block. The previous block is the latest one that wrote bytes:
    // an emptied paragraph between them writes only its separator, so the
    // next block still follows the list (or code) after blank lines alone.
    // A CLEAN pair is exempt only with nothing written between them.
    if (
      emittedAny &&
      (lastWritten?.type.name === "bulletList" ||
        lastWritten?.type.name === "orderedList" ||
        lastWritten?.type.name === "codeBlock" ||
        lastWritten?.type.name === "opaqueBlock") &&
      !(lastWrittenClean && writtenSince === "" && plan.aligned && plan.clean && recordedGap) &&
      // An unclosed fence's pending close is written before the separator.
      absorbedByPrevious(lastWrittenContent + writtenSince + (pendingClose ?? ""), separator, content)
    ) {
      const eol = separator.includes("\r") || source.includes("\r\n") ? "\r\n" : "\n";
      // A read-only CRLF block's recorded range can end on its last line's
      // "\r"; that line's ending is then completed, not doubled.
      const first = eol === "\r\n" && (lastWrittenContent + writtenSince).endsWith("\r") ? "\n" : eol;
      separator = `${first}${eol}<!---->${eol}${eol}`;
    }

    if (pendingClose !== null) out += pendingClose;
    // #1470: an empty list item cannot interrupt a paragraph. A changed list
    // whose first line is a bare marker (`-`, `1.`, `- -`) after a recorded
    // single line ending would read as the previous paragraph's setext
    // underline, or as its lazy continuation, so it follows a blank line.
    // #1507: as does one whose nested list, moved onto the marker line,
    // starts at another number (`1. 2. b`).
    // The splice's probe cannot see this: it re-reads the block alone. A
    // CLEAN block is its source's own bytes after its own gap.
    if (
      emittedAny &&
      !(plan.aligned && plan.clean) &&
      (BARE_MARKER_FIRST_LINE.test(content) || NON_INTERRUPTING_NESTED_MARKER.test(content)) &&
      !/\n[ \t]*\r?\n[ \t]*$/.test(out + separator)
    ) {
      // The blank line goes after the gap's last line ending, so a lead the
      // gap carries (`\n ` before ` -`) stays on the marker's line.
      const end = separator.lastIndexOf("\n");
      separator =
        end < 0
          ? "\n\n" + separator
          : separator.slice(0, end + 1) + (separator.slice(0, end).endsWith("\r") ? "\r\n" : "\n") + separator.slice(end + 1);
    }
    if (!emittedAny) firstEmitted = child;
    lastEmitted = child;
    lastEmittedClean = plan.aligned && plan.clean;
    lastEmittedContent = content;
    if (content !== "") {
      lastWritten = child;
      lastWrittenClean = plan.aligned && plan.clean;
      lastWrittenContent = content;
      writtenSince = "";
    } else {
      writtenSince += (pendingClose ?? "") + separator;
    }
    out += separator + content;
    pendingClose = closingFenceAfter(child, content);
    emittedAny = true;
    prevEmittedOriginalIndex = plan.aligned ? plan.originalIndex : null;
    prevKeptType = keptType;
  }

  out += trailing;

  // Deleted-chip byte preservation (product decision:
  // "deletable-but-orphans-the-marker"): a selection delete or type-over may
  // sweep a markerChip node away entirely, but the underlying marker's bytes
  // must still exist SOMEWHERE in the serialized file — only an explicit
  // resolve/accept/reject flow is allowed to actually destroy a marker
  // record, never an editing side effect. Placement rule (chosen for
  // simplicity, not fidelity): every rawText present in the original parse
  // but missing (by count) from currentDoc gets appended as its own trailing
  // chunk, separated by a blank line, after everything the emit loop above
  // produced — including `trailing`, so this never disturbs the document's
  // own trailing-newline shape, only adds after it. The daemon re-anchors
  // markers by quoted context; a marker with no anchor left in the document
  // simply reports `orphaned` via existing semantics, which is the intended
  // outcome, not a bug to work around here.
  const originalChipCounts = originalMarkerChipMultiset(parse.doc);
  // Nothing to preserve when the parse carried no chips — skip the current
  // doc's whole-tree walk entirely (#499: this runs on every keystroke).
  const currentChipCounts =
    originalChipCounts.size > 0 ? markerChipMultiset(currentDoc) : new Map<string, number>();
  for (const [rawText, originalCount] of originalChipCounts) {
    if (rawText === "") continue;
    let missingCount = originalCount - (currentChipCounts.get(rawText) ?? 0);
    if (missingCount <= 0) continue;
    // Guard against double-emitting bytes that already survived verbatim
    // via a CLEAN block (e.g. an unrelated part of the doc reproduced this
    // exact source slice) — only checked once per distinct rawText, which is
    // sufficient in practice since rawText embeds the marker's own unique id.
    if (out.includes(rawText)) {
      missingCount -= 1;
    }
    for (let i = 0; i < missingCount; i++) {
      if (pendingClose !== null) {
        out += pendingClose;
        pendingClose = null;
      }
      out += "\n\n" + rawText;
    }
  }

  // #1459: a document's leading `---`…`---` is its frontmatter, a hidden atom.
  // A document whose first block is a `---` rule (typed, or pasted as HTML)
  // and that later gains a `---` line would save bytes a reload reads as
  // frontmatter, so the body the editor showed would vanish into the atom.
  // That rule is written `***` instead, which reads back as the same rule.
  // An unedited document never gets here: its parse would have split them.
  if (firstEmitted?.type.name === "thematicBreak" && leadingFrontmatterLength(out) > 0) {
    out = "***" + out.slice(3);
  }

  return out;
}

/** Replace the top-level child at `index` with `node`, returning a new doc (content-only helper for tests/tools). */
export function replaceBlock(doc: PMNode, index: number, node: PMNode): PMNode {
  return doc.copy(doc.content.replaceChild(index, node));
}
