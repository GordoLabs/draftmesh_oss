// #1458 (one-model editor U3.3, spec D3 and §5 "Fenced and indented code"):
// a top-level code block as an editable `codeBlock` textblock whose text is
// the code exactly as mdast gives it, and whose attributes hold every byte the
// text does not: the opening fence and its info string, the closing fence (or
// its absence), an indented block's line prefix, the line ending. An unchanged
// block writes its source slice; an edited one is written here, from those
// attributes, and re-read before it is trusted (`serializeCodeBlock`).
//
// This module sits below md-to-pm.ts and pm-block-serialize.ts (both import
// it), so it imports neither.
//
// Shapes that stay islands (md-to-pm.ts `convertCodeBlock` refuses them, or
// the arm-1 comparison does):
//  - code holding `@draftmesh` envelope text, or overlapped by a
//    document-level envelope that starts or ends outside it: mdast reads it
//    as code, the host's lexical scanner as a marker (md-to-pm.ts
//    `convertCodeBlock`);
//  - a block the document's own parse does not read as one top-level `code`
//    over exactly its range (a leading BOM, or any earlier block Lezer and
//    micromark split differently: md-to-pm.ts `documentReadsCodeAt`);
//  - a fence indented 1-3 spaces: Lezer's block starts AT the fence, so the
//    indent is in the gap before the slice and the slice's own parse would
//    keep the content lines' indent the document strips;
//  - an empty fenced block with more than one blank line between its fences
//    (`` ```\n``` `` and `` ```\n\n``` `` are both held: `mdEmptyLine`);
//  - an indented block whose lines do not share one prefix (`    ` on one
//    line, a tab on another), or whose blank lines are not all written the
//    same way;
//  - mixed line endings, or a lone CR;
//  - a code block inside a blockquote or a list item (convertNode throws for
//    `code`: the list case is #1457's child slot).
import type { Code } from "mdast";
import type { Node as PMNode } from "@tiptap/pm/model";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { ReplaceAroundStep, ReplaceStep } from "@tiptap/pm/transform";

import { computeBlocks } from "../block-model";
import { parseBlockMdast } from "./pm-mdast";

/** The `codeBlock` node's source bookkeeping (pm-schema.ts `CodeBlockNode`). */
export interface CodeBlockAttrs {
  /** The opening fence's characters (`` ``` ``, `~~~~`), or "" for an indented block. */
  mdFence: string;
  /** Everything after the opening fence on its line, verbatim (spaces included, its line ending not). */
  mdInfo: string;
  /** The closing fence line, verbatim (indent, trailing spaces, a CRLF line's `\r`); null when the fence runs to the end of the document, and for an indented block. */
  mdClose: string | null;
  /** With no closing fence: the bytes after the last content line (a run of line endings, or a CRLF line's `\r`). */
  mdTail: string;
  /** An indented block's per-line prefix (`    ` or `\t`). */
  mdIndent: string;
  /** An indented block's empty line, verbatim (a blank line may carry fewer spaces than the prefix). */
  mdBlank: string;
  /** An empty fenced block written with one blank line between its fences. */
  mdEmptyLine: boolean;
  /** "\n" or "\r\n": how the block's lines end. */
  mdLineEnding: string;
}

export const DEFAULT_CODE_BLOCK_ATTRS: Readonly<CodeBlockAttrs> = Object.freeze({
  mdFence: "```",
  mdInfo: "",
  mdClose: "```",
  mdTail: "",
  mdIndent: "    ",
  mdBlank: "",
  mdEmptyLine: false,
  mdLineEnding: "\n",
});

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/** A node's attributes, read defensively (a node made without them still writes a canonical fence). */
export function codeBlockAttrsOf(node: PMNode): CodeBlockAttrs {
  const a = node.attrs as Record<string, unknown>;
  return {
    mdFence: stringOr(a["mdFence"], DEFAULT_CODE_BLOCK_ATTRS.mdFence),
    mdInfo: stringOr(a["mdInfo"], ""),
    mdClose: a["mdClose"] === null ? null : stringOr(a["mdClose"], DEFAULT_CODE_BLOCK_ATTRS.mdFence),
    mdTail: stringOr(a["mdTail"], ""),
    mdIndent: stringOr(a["mdIndent"], DEFAULT_CODE_BLOCK_ATTRS.mdIndent),
    mdBlank: stringOr(a["mdBlank"], ""),
    mdEmptyLine: a["mdEmptyLine"] === true,
    mdLineEnding: a["mdLineEnding"] === "\r\n" ? "\r\n" : "\n",
  };
}

/**
 * True for a code block whose text is NOT its source bytes line for line (an
 * indented block's per-line prefix, CRLF line endings): a position inside it
 * has no exact source offset, so comments and suggestions anchor on the whole
 * block (pm-suggest-payload.ts).
 */
export function codeBlockTextIsInexact(node: PMNode): boolean {
  const attrs = codeBlockAttrsOf(node);
  return attrs.mdFence === "" || attrs.mdLineEnding !== "\n";
}

const FENCE_RE = /^(`{3,}|~{3,})/;
const INDENT_RE = /^( {4}| {0,3}\t)/;
const BLANK_RE = /^[ \t]*$/;

/** The text's lines, as the block writes them. */
function linesOf(text: string, attrs: CodeBlockAttrs): string[] {
  if (text === "") return attrs.mdFence !== "" && attrs.mdEmptyLine ? [""] : [];
  return text.split(/\r\n|\r|\n/);
}

/** Longest run of `char` on a line that would close a fence of it (up to 3 spaces, the run, then only spaces or tabs). */
function longestClosingRun(lines: readonly string[], char: string): number {
  const re = char === "`" ? /^ {0,3}(`+)[ \t]*$/ : /^ {0,3}(~+)[ \t]*$/;
  let longest = 0;
  for (const line of lines) {
    const m = re.exec(line);
    if (m !== null) longest = Math.max(longest, m[1]!.length);
  }
  return longest;
}

/** A fenced block of `lines`, its fence lengthened past any content line that would close it. */
function writeFenced(lines: readonly string[], attrs: CodeBlockAttrs): string {
  const le = attrs.mdLineEnding;
  const fence = FENCE_RE.test(attrs.mdFence) ? attrs.mdFence : "```";
  const char = fence[0]!;
  // A backtick fence's info string cannot hold a backtick; never write one.
  const info = char === "`" && attrs.mdInfo.includes("`") ? "" : attrs.mdInfo.replace(/[\r\n]/g, "");
  const length = Math.max(fence.length, longestClosingRun(lines, char) + 1);
  let out = char.repeat(length) + info;
  for (const line of lines) out += le + line;
  if (attrs.mdClose === null) return out + attrs.mdTail;
  const close = /^( {0,3})(`+|~+)(.*)$/s.exec(attrs.mdClose);
  const sameChar = close !== null && close[2]![0] === char && /^[ \t]*\r?$/.test(close[3]!);
  const closeLine = !sameChar
    ? char.repeat(length)
    : close![2]!.length >= length
      ? attrs.mdClose
      : close![1]! + char.repeat(length) + close![3]!;
  return out + le + closeLine;
}

/** An indented block, or null when `lines` cannot be one (no content, or a blank first or last line). */
function writeIndented(lines: readonly string[], attrs: CodeBlockAttrs): string | null {
  if (lines.length === 0 || BLANK_RE.test(lines[0]!) || BLANK_RE.test(lines[lines.length - 1]!)) return null;
  const indent = INDENT_RE.test(attrs.mdIndent) ? attrs.mdIndent : "    ";
  const blank = BLANK_RE.test(attrs.mdBlank) ? attrs.mdBlank : "";
  return lines.map((line) => (line === "" ? blank : indent + line)).join(attrs.mdLineEnding) + attrs.mdTail;
}

/** The bytes the attributes and text describe, before any check. Null for an indented shape that cannot be indented code. */
function render(text: string, attrs: CodeBlockAttrs): string | null {
  const lines = linesOf(text, attrs);
  return attrs.mdFence === "" ? writeIndented(lines, attrs) : writeFenced(lines, attrs);
}

/**
 * `serializeCodeBlock` without the reload check: what md-to-pm.ts compares
 * with a slice at load (arm 1). Null when the attributes describe no block.
 */
export function renderCodeBlock(node: PMNode): string | null {
  return render(node.textContent, codeBlockAttrsOf(node));
}

/**
 * #1458 verify: true when the code block `slice` (the ORIGINAL block's source)
 * holds no code. The node's attributes are its original ones (typing never
 * changes them), and an editable block's attributes and text render its slice
 * exactly (arm 1), so the original text was empty exactly when the empty text
 * renders the slice.
 */
export function codeBlockSliceIsEmpty(node: PMNode, slice: string): boolean {
  return render("", codeBlockAttrsOf(node)) === slice;
}

/** True when `bytes` load back as exactly one code block (Lezer and micromark agreeing) holding `text`. */
export function reloadsAsCode(bytes: string, text: string, lineEnding: string): boolean {
  try {
    const blocks = computeBlocks(bytes);
    if (blocks.length !== 1 || (blocks[0]!.kind !== "FencedCode" && blocks[0]!.kind !== "CodeBlock")) return false;
    const root = parseBlockMdast(bytes);
    if (root.children.length !== 1 || root.children[0]!.type !== "code") return false;
    const value = (root.children[0] as Code).value;
    return (lineEnding === "\r\n" ? value.replace(/\r\n/g, "\n") : value) === text.replace(/\r\n|\r/g, "\n");
  } catch {
    return false;
  }
}

/**
 * Serialize a `codeBlock` (pm-block-serialize.ts calls this). The bytes are
 * re-read before they are returned. When they would not load back as one code
 * block holding the node's text (an indented block emptied, or given a blank
 * first or last line), the block is written as a canonical backtick fence
 * instead, long enough to stay open past any backtick line it holds.
 */
export function serializeCodeBlock(node: PMNode): string {
  const attrs = codeBlockAttrsOf(node);
  const text = node.textContent;
  const written = render(text, attrs);
  if (written !== null && reloadsAsCode(written, text, attrs.mdLineEnding)) return written;
  const canonical: CodeBlockAttrs = {
    ...DEFAULT_CODE_BLOCK_ATTRS,
    mdInfo: attrs.mdFence !== "" && !attrs.mdInfo.includes("`") ? attrs.mdInfo : "",
    mdLineEnding: attrs.mdLineEnding,
  };
  const fenced = writeFenced(linesOf(text, canonical), canonical);
  if (reloadsAsCode(fenced, text, canonical.mdLineEnding)) return fenced;
  const tilde: CodeBlockAttrs = { ...canonical, mdFence: "~~~", mdClose: "~~~" };
  return writeFenced(linesOf(text, tilde), tilde);
}

/**
 * The bytes that end a block whose fence runs to the end of the document
 * (`mdClose` null) where it now stands: its fence again, on its own line.
 * Null for any other block. pm-serialize.ts writes it when anything follows
 * such a block, which would otherwise load as more code.
 */
export function closingFenceAfter(node: PMNode, written: string): string | null {
  if (node.type.name !== "codeBlock") return null;
  const attrs = codeBlockAttrsOf(node);
  if (attrs.mdFence === "" || attrs.mdClose !== null) return null;
  const fence = FENCE_RE.exec(written)?.[1];
  if (fence === undefined) return null;
  if (written.endsWith("\n")) return fence;
  return (written.endsWith("\r") ? "\n" : attrs.mdLineEnding) + fence;
}

/**
 * The attributes and text that describe `slice` as the code block `code` (its
 * mdast node, positions in `slice`), or null when this module cannot hold the
 * shape. The caller still compares `renderCodeBlock` with the slice (arm 1):
 * these attributes are a best reading, never a proof.
 */
export function codeBlockFromSlice(slice: string, code: Code, fenced: boolean): { attrs: CodeBlockAttrs; text: string } | null {
  const lineEnding = slice.includes("\r\n") ? "\r\n" : "\n";
  const text = lineEnding === "\r\n" ? code.value.replace(/\r\n/g, "\n") : code.value;
  if (text.includes("\r")) return null;
  const sourceLines = slice
    .split("\n")
    .map((line, i, all) => (lineEnding === "\r\n" && i < all.length - 1 ? line.replace(/\r$/, "") : line));
  if (fenced) {
    const open = FENCE_RE.exec(sourceLines[0]!);
    if (open === null) return null;
    const mdFence = open[1]!;
    const mdInfo = sourceLines[0]!.slice(mdFence.length);
    const last = sourceLines.length > 1 ? sourceLines[sourceLines.length - 1]! : null;
    const closeMatch = last === null ? null : /^ {0,3}(`+|~+)[ \t]*\r?$/.exec(last);
    const closes = closeMatch !== null && closeMatch[1]![0] === mdFence[0] && closeMatch[1]!.length >= mdFence.length;
    const attrs: CodeBlockAttrs = { ...DEFAULT_CODE_BLOCK_ATTRS, mdFence, mdInfo, mdLineEnding: lineEnding, mdClose: closes ? last : null };
    if (!closes) {
      // The tail is whatever follows the content lines: a run of line endings.
      const head = writeFenced(linesOf(text, attrs), { ...attrs, mdTail: "" });
      if (!slice.startsWith(head)) return null;
      attrs.mdTail = slice.slice(head.length);
    }
    if (text === "" && render(text, attrs) !== slice) attrs.mdEmptyLine = true;
    return { attrs, text };
  }
  const indent = INDENT_RE.exec(slice)?.[1];
  if (indent === undefined) return null;
  const valueLines = text.split("\n");
  const blankAt = valueLines.indexOf("");
  const mdBlank = blankAt === -1 ? "" : (sourceLines[blankAt] ?? "");
  const attrs: CodeBlockAttrs = { ...DEFAULT_CODE_BLOCK_ATTRS, mdFence: "", mdClose: null, mdIndent: indent, mdBlank, mdLineEnding: lineEnding };
  const body = writeIndented(valueLines, attrs);
  if (body === null || !slice.startsWith(body)) return null;
  attrs.mdTail = slice.slice(body.length);
  return { attrs, text };
}

/** [from, to) of a code block's content within its own source slice: where its text's bytes sit. Valid for an unchanged block only. */
export function codeBlockContentRange(attrs: CodeBlockAttrs, text: string): { from: number; to: number } {
  const lines = linesOf(text, attrs);
  if (attrs.mdFence === "") {
    return { from: 0, to: (writeIndented(lines, { ...attrs, mdTail: "" }) ?? "").length };
  }
  const openLength = attrs.mdFence.length + attrs.mdInfo.length;
  if (lines.length === 0) return { from: openLength, to: openLength };
  const from = openLength + attrs.mdLineEnding.length;
  return { from, to: from + lines.join(attrs.mdLineEnding).length };
}

/** True when `block`'s content from `offset` (relative to its content start) to its end holds anything a code block cannot: a non-text inline (a marker chip, an image, a hard break) or a mark the code block refuses. */
export function holdsWhatCodeCannot(block: PMNode, offset: number, code: PMNode["type"]): boolean {
  let found = false;
  block.nodesBetween(offset, block.content.size, (child) => {
    if (found) return false;
    if (!child.isText) {
      found = true;
      return false;
    }
    if (child.marks.some((mark) => !code.allowsMarkType(mark.type))) found = true;
    return false;
  });
  return found;
}

/**
 * #1458 verify: true when `step` (a ReplaceAroundStep: setBlockType, a wrap
 * in a quote or a list, a lift) turns a code block in [from, to) into another
 * node type, or moves a top-level one into a container. StarterKit's commands
 * and shortcuts (Mod-Alt-0..6, Mod-Shift-7/8, Mod-Shift-B) would otherwise
 * convert code into a heading, a paragraph with hard breaks or a list,
 * rewriting its indentation; the toolbar turns those controls off in code.
 */
function retypesOrNestsCode(before: PMNode, after: PMNode, step: ReplaceAroundStep, range: { from: number; to: number }): boolean {
  let found = false;
  const map = step.getMap();
  before.nodesBetween(range.from, range.to, (node, pos) => {
    if (found) return false;
    if (node.type.name !== "codeBlock") return true;
    const mapped = map.map(pos, 1);
    const moved = mapped <= after.content.size ? after.nodeAt(mapped) : null;
    if (moved === null || moved.type.name !== "codeBlock" || after.resolve(mapped).depth !== before.resolve(pos).depth) found = true;
    return false;
  });
  return found;
}

/**
 * #1458 verify: refuse a transaction that retypes or nests a code block
 * (`retypesOrNestsCode`), or that joins a textblock onto the end of a
 * `codeBlock` (Backspace at the start of the paragraph after code, Delete at
 * the end of code, any other `join` caller) when the part pulled in holds
 * anything code cannot: PM's join clears it (`clearIncompatible`), so a
 * comment's marker chip was dropped (and re-emitted at the end of the
 * document by the serializer's lost-chip net) and formatting lost. Judged per
 * step against the transaction's ORIGINAL document, because the join's own
 * `clearIncompatible` steps strip the paragraph before the join step runs.
 * Installed beside the island guard (pm-islands.ts `islandExtensions`), on
 * the live editor only.
 */
export function codeBlockJoinGuard(bypassMeta: string): Plugin {
  return new Plugin({
    key: new PluginKey("codeBlockJoinGuard"),
    filterTransaction(tr, state) {
      if (!tr.docChanged) return true;
      // A re-projection or hydration (`bypassMeta`, pm-islands.ts
      // ISLAND_GUARD_BYPASS) and undo/redo replay states the editor already
      // held: refusing one would split the editor from its source.
      if (tr.getMeta(bypassMeta) === true || isHistoryTransaction(tr)) return true;
      for (let i = 0; i < tr.steps.length; i++) {
        const step = tr.steps[i]!;
        if (!(step instanceof ReplaceStep) && !(step instanceof ReplaceAroundStep)) continue;
        const range = step as unknown as { from: number; to: number };
        const doc = tr.docs[i]!;
        if (range.to > doc.content.size || range.from >= range.to) continue;
        if (step instanceof ReplaceAroundStep && retypesOrNestsCode(doc, tr.docs[i + 1] ?? tr.doc, step, range)) return false;
        const $from = doc.resolve(range.from);
        const $to = doc.resolve(range.to);
        if ($from.parent.type.name !== "codeBlock" || $to.parent === $from.parent || !$to.parent.isTextblock) continue;
        if ($to.parent.type.name === "codeBlock") continue;
        // Where the pulled-in text starts, in the transaction's original document.
        const back = tr.mapping.slice(0, i).invert();
        const original = state.doc.resolve(Math.min(back.map(range.to, 1), state.doc.content.size));
        if (!original.parent.isTextblock || original.parent.type.name === "codeBlock") continue;
        if (holdsWhatCodeCannot(original.parent, original.parentOffset, $from.parent.type)) return false;
      }
      return true;
    },
  });
}
