import { GITHUB_ISSUE_URL, tokenizeReferences, type DocRefToken } from "../workspaces/doc-ref-tokenizer";

/**
 * Issue #883 — autodetected references, at RENDER time (spec D1: the file on
 * disk is never modified). A remark (mdast) plugin that runs after
 * `remarkGfm`: it splits prose `text` nodes around each reference the
 * tokenizer finds and emits
 *
 * - for `owner/repo#N` (and bare `#N` when `defaultRepo` is known — D4) a
 *   standard mdast `link` to github.com, carrying `data.dmRef` and the hast
 *   attribute `data-dm-autolink="github"`;
 * - for a document path, a `dmDocRef` node that becomes
 *   `<span data-dm-docref="…">` — NOT a link yet: whether it is one depends
 *   on the document list (D2), which the rendering surface resolves.
 *
 * Text inside `link`, `linkReference`, `image`, `imageReference`,
 * `inlineCode`, `code`, `html` and `definition` is never touched.
 *
 * OFFSETS. Every emitted node and every remaining text piece carries a
 * `position` in SOURCE coordinates, so `rehypeSourcePos` keeps stamping
 * correct `data-sourcepos` and selection anchoring / suggestion decorations
 * land where they would on a document with no references (AC 14). A text
 * node's `value` is NOT always its source slice — backslash escapes and
 * character references shrink it, and a soft-broken line inside a blockquote
 * or list item drops its `> ` / indent prefix — so the value is mapped to the
 * source (the `file` the processor parsed) LINE BY LINE, and a token is
 * emitted only where its text is verbatim in the source at the mapped
 * offset. A token that does not map stays plain text: a missed link, never a
 * shifted offset.
 * The visible text of an emitted node is therefore byte-for-byte its source
 * slice.
 */

export interface RemarkDmReferencesOptions {
  defaultRepo: { owner: string; repo: string } | null;
}

export type DmRefData =
  | { kind: "github"; owner: string; repo: string; number: number }
  | { kind: "doc"; path: string; fragment?: string };

/** Minimal structural mdast shapes — the `dmDocRef` node is deliberately not
 *  added to mdast's content maps (module augmentation would widen every
 *  exhaustive switch over phrasing content in the app). */
interface Point {
  line: number;
  column: number;
  offset?: number;
}
interface Position {
  start: Point;
  end: Point;
}
interface MdNode {
  type: string;
  value?: string;
  url?: string;
  position?: Position;
  data?: Record<string, unknown>;
  children?: MdNode[];
}

const SKIP_TYPES = new Set([
  "link",
  "linkReference",
  "image",
  "imageReference",
  "inlineCode",
  "code",
  "html",
  "definition",
  "dmDocRef",
]);

/** A source-mapped line of a text node's value. */
interface LineMap {
  /** Start of this line within `value`. */
  valueStart: number;
  /** The line's text (no `\n`). */
  text: string;
  /** Source offset of `text[0]` when the line is verbatim in the source. */
  sourceStart: number | null;
  /** Otherwise (an escape or character reference on the line): each value
   *  character's source offset by a greedy in-order alignment, or null. A
   *  token mapped through it is kept only if its source run is contiguous
   *  and equal to its text, so a wrong alignment can only lose a link. */
  charMap: number[] | null;
}

function greedyAlign(text: string, sourceLine: string, base: number): number[] | null {
  const map: number[] = [];
  let j = 0;
  for (let k = 0; k < text.length; k++) {
    while (j < sourceLine.length && sourceLine.charCodeAt(j) !== text.charCodeAt(k)) j++;
    if (j >= sourceLine.length) return null;
    map.push(base + j);
    j++;
  }
  return map;
}

/** Leading bytes a continuation line may carry in the source but not in the
 *  value: indentation and blockquote markers. */
const CONTINUATION_PREFIX = /^[ \t>]*$/;

function mapLines(value: string, source: string | null, pos: Position | undefined): LineMap[] {
  const lines = value.split("\n");
  const out: LineMap[] = [];
  const startOffset = pos?.start.offset;
  const endOffset = pos?.end.offset;
  let slice: string | null = null;
  if (startOffset !== undefined && endOffset !== undefined) {
    if (source !== null) slice = source.slice(startOffset, endOffset);
    else if (endOffset - startOffset === value.length) slice = value; // no source: trust an equal-length value
  }
  const sourceLines = slice?.split("\n") ?? null;
  const aligned = sourceLines !== null && sourceLines.length === lines.length && startOffset !== undefined;
  let valueStart = 0;
  let sourceLineStart = startOffset ?? 0;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] ?? "";
    let sourceStart: number | null = null;
    let charMap: number[] | null = null;
    if (aligned) {
      const sourceLine = sourceLines[i] ?? "";
      if (i === 0) {
        if (sourceLine.startsWith(text)) sourceStart = sourceLineStart;
      } else {
        const at = sourceLine.indexOf(text);
        // A continuation line is verbatim after an indent / `>` prefix run.
        if (at !== -1 && CONTINUATION_PREFIX.test(sourceLine.slice(0, at))) sourceStart = sourceLineStart + at;
      }
      if (sourceStart === null && source !== null) charMap = greedyAlign(text, sourceLine, sourceLineStart);
      sourceLineStart += sourceLine.length + 1;
    }
    out.push({ valueStart, text, sourceStart, charMap });
    valueStart += text.length + 1;
  }
  return out;
}

/** unist point for source offset `offset`, counted from the node's start. */
function pointAt(source: string | null, value: string, start: Point, offset: number): Point {
  const base = start.offset ?? 0;
  const text = source ?? value;
  const from = source !== null ? base : 0;
  const to = from + (offset - base);
  let line = start.line;
  let lastNewline = -1;
  for (let k = from; k < to; k++) {
    if (text.charCodeAt(k) === 10) {
      line++;
      lastNewline = k;
    }
  }
  const column = lastNewline === -1 ? start.column + (offset - base) : to - lastNewline;
  return { line, column, offset };
}

interface Piece {
  /** [from, to) in the text node's value. */
  from: number;
  to: number;
  /** Source offsets of the piece, when known. */
  sourceFrom: number | null;
  sourceTo: number | null;
  token: DocRefToken | null;
}

function emitted(token: DocRefToken, defaultRepo: RemarkDmReferencesOptions["defaultRepo"]): MdNode | null {
  if (token.kind === "github") {
    const owner = token.owner ?? defaultRepo?.owner;
    const repo = token.repo ?? defaultRepo?.repo;
    if (owner === undefined || repo === undefined) return null; // bare #N with no repo stays text
    const dmRef: DmRefData = { kind: "github", owner, repo, number: token.number };
    return {
      type: "link",
      url: GITHUB_ISSUE_URL(owner, repo, token.number),
      data: { dmRef, hProperties: { "data-dm-autolink": "github" } },
      children: [{ type: "text", value: token.raw }],
    };
  }
  const dmRef: DmRefData =
    token.fragment !== undefined
      ? { kind: "doc", path: token.path, fragment: token.fragment }
      : { kind: "doc", path: token.path };
  return {
    type: "dmDocRef",
    data: {
      dmRef,
      hName: "span",
      hProperties: {
        "data-dm-docref": token.path,
        ...(token.fragment !== undefined ? { "data-dm-docref-fragment": token.fragment } : {}),
      },
    },
    children: [{ type: "text", value: token.raw }],
  };
}

/** The replacement nodes for one text node, or null to keep it as is. */
function splitText(
  node: MdNode,
  source: string | null,
  defaultRepo: RemarkDmReferencesOptions["defaultRepo"]
): MdNode[] | null {
  const value = node.value ?? "";
  if (value.length === 0) return null;
  const pieces: Piece[] = [];
  let cursor = 0;
  for (const line of mapLines(value, source, node.position)) {
    if (line.sourceStart === null && line.charMap === null) continue;
    for (const token of tokenizeReferences(line.text)) {
      const from = line.valueStart + token.start;
      const to = line.valueStart + token.end;
      let sourceFrom: number;
      let sourceTo: number;
      if (line.sourceStart !== null) {
        sourceFrom = line.sourceStart + token.start;
        sourceTo = line.sourceStart + token.end;
      } else {
        const first = line.charMap?.[token.start];
        const last = line.charMap?.[token.end - 1];
        if (first === undefined || last === undefined) continue;
        sourceFrom = first;
        sourceTo = last + 1;
      }
      // The visible text must BE the source slice, byte for byte.
      if (source !== null && source.slice(sourceFrom, sourceTo) !== token.raw) continue;
      const tokenNode = emitted(token, defaultRepo);
      if (tokenNode === null) continue;
      if (from > cursor) pieces.push({ from: cursor, to: from, sourceFrom: null, sourceTo: null, token: null });
      pieces.push({ from, to, sourceFrom, sourceTo, token });
      cursor = to;
    }
  }
  if (pieces.length === 0) return null;
  if (cursor < value.length) pieces.push({ from: cursor, to: value.length, sourceFrom: null, sourceTo: null, token: null });

  const pos = node.position;
  const nodeStart = pos?.start.offset;
  const nodeEnd = pos?.end.offset;
  const out: MdNode[] = [];
  for (let k = 0; k < pieces.length; k++) {
    const piece = pieces[k]!;
    let position: Position | undefined;
    if (pos !== undefined && nodeStart !== undefined && nodeEnd !== undefined) {
      // A plain piece spans from the previous token's end (or the node's
      // start) to the next token's start (or the node's end), in source.
      const s = piece.sourceFrom ?? (k === 0 ? nodeStart : (pieces[k - 1]!.sourceTo ?? nodeStart));
      const e = piece.sourceTo ?? (k === pieces.length - 1 ? nodeEnd : (pieces[k + 1]!.sourceFrom ?? nodeEnd));
      position = { start: pointAt(source, value, pos.start, s), end: pointAt(source, value, pos.start, e) };
    }
    const text = value.slice(piece.from, piece.to);
    if (piece.token === null) {
      out.push(position !== undefined ? { type: "text", value: text, position } : { type: "text", value: text });
      continue;
    }
    const tokenNode = emitted(piece.token, defaultRepo)!;
    if (position !== undefined) {
      tokenNode.position = position;
      for (const child of tokenNode.children ?? []) child.position = { start: { ...position.start }, end: { ...position.end } };
    }
    out.push(tokenNode);
  }
  return out;
}

function walk(node: MdNode, source: string | null, defaultRepo: RemarkDmReferencesOptions["defaultRepo"]): void {
  const children = node.children;
  if (children === undefined) return;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (SKIP_TYPES.has(child.type)) continue;
    if (child.type === "text") {
      const replacement = splitText(child, source, defaultRepo);
      if (replacement !== null) {
        children.splice(i, 1, ...replacement);
        i += replacement.length - 1; // never re-enter the emitted nodes
      }
      continue;
    }
    walk(child, source, defaultRepo);
  }
}

/** unified plugin: `remarkPlugins: [remarkGfm, [remarkDmReferences, { defaultRepo }]]`. */
export default function remarkDmReferences(options: RemarkDmReferencesOptions) {
  const defaultRepo = options?.defaultRepo ?? null;
  return (tree: unknown, file?: { value?: unknown }): void => {
    const value = file?.value;
    const source =
      typeof value === "string" ? value : value instanceof Uint8Array ? new TextDecoder().decode(value) : null;
    walk(tree as MdNode, source, defaultRepo);
  };
}
