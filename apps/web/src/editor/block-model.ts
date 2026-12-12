import { parser } from "@lezer/markdown";

export interface Block {
  /** JS-string (UTF-16) offset of the block start. */
  from: number;
  /** JS-string offset of the block end (exclusive). */
  to: number;
  /** Lezer node name, e.g. "Paragraph", "ATXHeading1", "BulletList", "FencedCode".
   *  "Frontmatter" is a synthetic kind (see below) — Lezer's bare markdown
   *  grammar has no frontmatter support. */
  kind: string;
}

/**
 * A leading YAML frontmatter block: `---` on its own line, content, `---` (or
 * `...`) on its own line, all at doc offset 0. `@lezer/markdown`'s bare
 * grammar (used by computeBlocks below) has no frontmatter awareness, so
 * without this pre-pass the delimiter lines and body would each parse as
 * ordinary paragraphs/thematic breaks and — critically — block-render.ts
 * would receive the frontmatter BODY as an isolated slice with no delimiters,
 * so `remark-frontmatter` (which needs the `---`...`---` wrapper in the same
 * parse) could never recognize and hide it. Matching it as one block up front
 * keeps the delimiters together with the body so block-render's ReactMarkdown
 * pass sees a real frontmatter node and drops it (frontmatter is never shown
 * as prose).
 */
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/**
 * #1459: the length of `doc`'s leading frontmatter block as `computeBlocks`
 * splits it, or 0 when `doc` has none.
 */
export function leadingFrontmatterLength(doc: string): number {
  return FRONTMATTER_RE.exec(doc)?.[0].length ?? 0;
}

/** Only spaces/tabs between a line start and an indented code block's Lezer start (#1179). */
const LEADING_INDENT_RE = /^[ \t]*$/;

export interface ComputeBlocksOptions {
  /**
   * #1459: false when `doc` is not a whole document (a pasted fragment), so a
   * leading `---`…`---` is not the document's frontmatter: its lines parse as
   * whatever they are without the split (a rule, a setext heading, …).
   * Defaults to true.
   */
  frontmatter?: boolean;
}

/**
 * Parse `doc` with the Lezer markdown grammar and return its ordered top-level
 * block ranges. Only the direct children of the Document node are returned
 * (a list is ONE block, not one-per-item), which is the widget granularity the
 * rendered surfaces work at. A leading frontmatter block (see FRONTMATTER_RE)
 * is split off first and returned as its own synthetic "Frontmatter" block.
 *
 * Issue #1179: Lezer's indented `CodeBlock` node starts AFTER its first line's
 * indentation, so a raw `doc.slice(from, to)` of it ("pnpm install\n    pnpm
 * build") reads to every consumer that re-parses the slice in isolation (the
 * PM opaque island) as a paragraph with lazy
 * continuation lines. A top-level `CodeBlock`'s `from` is therefore widened
 * back to the start of its first line when only spaces/tabs sit in between,
 * clamped to the frontmatter end and the previous block's `to`. Only
 * `CodeBlock` is widened: a paragraph, heading or list with 1-3 leading spaces
 * keeps Lezer's range, or md-to-pm's lossless round-trip probe would demote it
 * from editable to an island.
 */
export function computeBlocks(doc: string, options: ComputeBlocksOptions = {}): Block[] {
  const blocks: Block[] = [];
  let rest = doc;
  let base = 0;
  const fm = options.frontmatter === false ? null : FRONTMATTER_RE.exec(doc);
  if (fm) {
    blocks.push({ from: 0, to: fm[0].length, kind: "Frontmatter" });
    base = fm[0].length;
    rest = doc.slice(base);
  }
  const tree = parser.parse(rest);
  let child = tree.topNode.firstChild;
  while (child) {
    let from = child.from + base;
    if (child.name === "CodeBlock") {
      const lineStart = doc.lastIndexOf("\n", from - 1) + 1;
      if (LEADING_INDENT_RE.test(doc.slice(lineStart, from))) {
        const prevTo = blocks.length > 0 ? blocks[blocks.length - 1]!.to : 0;
        from = Math.max(lineStart, base, prevTo);
      }
    }
    blocks.push({ from, to: child.to + base, kind: child.name });
    child = child.nextSibling;
  }
  return blocks;
}

/** The block whose [from,to] contains `pos` (to inclusive), or null. */
export function blockAt(blocks: Block[], pos: number): Block | null {
  for (const b of blocks) {
    if (pos >= b.from && pos <= b.to) return b;
  }
  return null;
}
