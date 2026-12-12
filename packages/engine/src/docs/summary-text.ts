/**
 * Summary text for the workspace map (issue #774): a chosen candidate
 * paragraph turned into safe plain text through the markdown parser, then
 * clamped to whole sentences.
 *
 * WHY A PARSER, AND WHY ONLY HERE. `extractDocFacts` still chooses candidates
 * with its line scan (`paragraphs`, `dropCommentBlocks`, `isProseParagraph`),
 * because a whole-document mdast parse measured at 17x the entire extraction
 * on a request path. What the line scan cannot tell is whether a candidate is
 * really a paragraph: a list whose items open with `**[link]**` read as prose,
 * was flattened by the inline regexes, and became a folder's description with
 * its `- ` bullets run together. Parsing only the chosen candidate costs a few
 * small parses per document and lets the parser say what the block is.
 *
 * Dependency direction is one way: `workspace-map.ts` imports this module,
 * never the reverse.
 */
import type { Nodes, Paragraph, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/** Summary length cap, in characters, after whitespace collapse. */
export const WORKSPACE_MAP_SUMMARY_CHARS = 200;

/** Truncate on a word boundary with an ellipsis; never mid-word. */
export function clampSummary(text: string, max: number = WORKSPACE_MAP_SUMMARY_CHARS): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  const head = lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut;
  return `${head.replace(/[\s,;:.\-–—]+$/u, "")}…`;
}

const PARSE_OPTIONS = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };

/**
 * A reference-definition line (`[label]: …`, up to three spaces of indent).
 * Input to the parser only, never a projection: a misdetected line adds at
 * most a definition node, which never becomes text.
 */
const DEFINITION_LINE_RE = /^ {0,3}\[([^\]]+)\]:/u;

/** One node of `DefinitionLines`' trie over REVERSED normalized labels, keyed by UTF-16 code unit. */
interface LabelNode {
  next: Map<number, LabelNode>;
  /** The normalized label that ends here (read backward from a `]`), if any. */
  label?: string;
}

/**
 * Every reference-definition line of a document, indexed by normalized label
 * so `definitionsUsedBy` costs the candidate's length, not candidate × lines
 * (#1675: a document of N footnoted paragraphs paid N² there).
 */
export interface DefinitionLines {
  readonly lines: readonly string[];
  /** Line indexes per normalized label, ascending. */
  readonly byLabel: ReadonlyMap<string, readonly number[]>;
  /** Trie over every label reversed, built on first use. */
  trie?: LabelNode;
}

/** Every reference-definition line among `paragraphs` (fenced code already skipped). */
export function definitionLines(paragraphs: readonly string[]): DefinitionLines {
  const lines: string[] = [];
  const byLabel = new Map<string, number[]>();
  for (const para of paragraphs) {
    if (!para.includes("]:")) continue;
    for (const line of para.split(/\r?\n/u)) {
      const m = DEFINITION_LINE_RE.exec(line);
      if (m === null) continue;
      const label = normalizeLabel(m[1] ?? "");
      const at = byLabel.get(label);
      if (at === undefined) byLabel.set(label, [lines.length]);
      else at.push(lines.length);
      lines.push(line);
    }
  }
  return { lines, byLabel };
}

function normalizeLabel(label: string): string {
  return label.replace(/\s+/gu, " ").trim().toLowerCase();
}

function labelTrie(byLabel: ReadonlyMap<string, readonly number[]>): LabelNode {
  const root: LabelNode = { next: new Map() };
  for (const label of byLabel.keys()) {
    let node = root;
    for (let i = label.length - 1; i >= 0; i -= 1) {
      const c = label.charCodeAt(i);
      let child = node.next.get(c);
      if (child === undefined) {
        child = { next: new Map() };
        node.next.set(c, child);
      }
      node = child;
    }
    node.label = label;
  }
  return root;
}

const OPEN_BRACKET = 0x5b;

/**
 * The definition lines whose label the candidate mentions as `[label]`,
 * compared case-insensitively, as micromark normalizes labels. In line order.
 *
 * A mention is the substring `[` + label + `]` of the normalized candidate.
 * A label never holds a `]` (`DEFINITION_LINE_RE`), so each `]` closes at most
 * the labels read backward from it to the previous `]`: one walk of the
 * reversed-label trie per `]`, each character of the candidate visited at
 * most once.
 */
export function definitionsUsedBy(candidate: string, defs: DefinitionLines): string[] {
  if (defs.lines.length === 0 || !candidate.includes("[")) return [];
  const haystack = normalizeLabel(candidate);
  defs.trie ??= labelTrie(defs.byLabel);
  const used = new Set<string>();
  for (let close = haystack.indexOf("]"); close !== -1; close = haystack.indexOf("]", close + 1)) {
    let node: LabelNode | undefined = defs.trie;
    let at = close - 1;
    while (node !== undefined) {
      if (node.label !== undefined && at >= 0 && haystack.charCodeAt(at) === OPEN_BRACKET) used.add(node.label);
      if (at < 0) break;
      node = node.next.get(haystack.charCodeAt(at));
      at -= 1;
    }
  }
  if (used.size === 0) return [];
  const indexes: number[] = [];
  for (const label of used) for (const i of defs.byLabel.get(label) ?? []) indexes.push(i);
  indexes.sort((a, b) => a - b);
  return indexes.map((i) => defs.lines[i] as string);
}

/** Does this subtree carry text a reader sees, other than image alt? */
function hasNonImageText(node: Nodes): boolean {
  switch (node.type) {
    case "text":
    case "inlineCode":
      return node.value.trim() !== "";
    case "image":
    case "imageReference":
    case "html":
    case "footnoteReference":
    case "break":
      return false;
    default:
      return "children" in node && (node.children as Nodes[]).some(hasNonImageText);
  }
}

function collectText(node: Nodes, withImages: boolean, out: string[]): void {
  switch (node.type) {
    case "text":
    case "inlineCode":
      out.push(node.value);
      return;
    case "image":
    case "imageReference":
      if (withImages && typeof node.alt === "string") out.push(node.alt);
      return;
    case "break":
      out.push(" ");
      return;
    case "html":
    case "footnoteReference":
      return;
    default:
      if ("children" in node) {
        for (const child of node.children as Nodes[]) collectText(child, withImages, out);
      }
  }
}

/** An unclosed marker opener left in visible text (a degraded marker's residue). */
const MARKER_OPENER_RE = /<!--\s*@draftmesh|@draftmesh\{/u;

/**
 * One candidate paragraph as plain text, or `undefined` when the parser says
 * it is not a paragraph (a list, fenced code, table, heading, html block,
 * thematic break or definition) or it leaves no text. A blockquote whose first
 * child is a paragraph counts (the llms.txt convention). Only the FIRST block
 * is read: a list interrupting the paragraph is never appended.
 *
 * Link and reference text survives, URLs never do; image alt only when the
 * paragraph has other text, so a badge row (linked or not) is refused; inline
 * html and footnote calls are dropped. Anything from an unclosed `<!--
 * @draftmesh` / `@draftmesh{` opener on is cut: the parser keeps a degraded
 * marker on a lazy-continuation line as literal text.
 */
export function paragraphPlainText(candidate: string, definitions: readonly string[]): string | undefined {
  const source = definitions.length === 0 ? candidate : `${candidate}\n\n${definitions.join("\n")}`;
  const root = fromMarkdown(source, PARSE_OPTIONS);
  const first: RootContent | undefined = root.children[0];
  let para: Paragraph | undefined;
  if (first?.type === "paragraph") para = first;
  else if (first?.type === "blockquote" && first.children[0]?.type === "paragraph") para = first.children[0];
  if (para === undefined) return undefined;

  const parts: string[] = [];
  collectText(para, hasNonImageText(para), parts);
  let text = parts.join("").replace(/\s+/gu, " ").trim();
  const opener = MARKER_OPENER_RE.exec(text);
  if (opener !== null) text = text.slice(0, opener.index).trim();
  return text === "" ? undefined : text;
}

const WORD_RE = /[\p{L}\p{N}]+/gu;
function wordCount(text: string): number {
  return (text.match(WORD_RE) ?? []).length;
}

/** Short abbreviations whose period never ends a sentence. */
const ABBREVIATIONS = new Set(["e.g.", "i.e.", "etc.", "vs.", "cf."]);

/** Below either floor a sentence-bounded result is a fragment, not a summary. */
const FRAGMENT_MIN_CHARS = 40;
const FRAGMENT_MIN_WORDS = 6;

/**
 * The end index (exclusive, just past the punctuation) of every sentence
 * boundary in `text`: terminal `.`, `!` or `?` followed by whitespace, except
 * when the next word starts lowercase or the token is a known abbreviation.
 */
function sentenceEnds(text: string): number[] {
  const ends: number[] = [];
  const re = /[.!?]\s+/gu;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const end = m.index + 1;
    const next = text.charAt(m.index + m[0].length);
    if (next !== "" && /\p{Ll}/u.test(next)) continue;
    if (text.charAt(m.index) === ".") {
      const start = text.lastIndexOf(" ", m.index) + 1;
      const token = text.slice(start, end).replace(/^[([{"'`“‘]+/u, "").toLowerCase();
      if (ABBREVIATIONS.has(token)) continue;
    }
    ends.push(end);
  }
  return ends;
}

/**
 * Whole sentences while they fit within `max`, else the word-boundary clamp.
 * A sentence-bounded result under 40 characters or 6 words is a fragment, and
 * the word clamp is used instead.
 */
export function clampToSentences(text: string, max: number = WORKSPACE_MAP_SUMMARY_CHARS): string {
  if (text.length <= max) return text;
  let best = -1;
  for (const end of sentenceEnds(text)) {
    if (end > max) break;
    best = end;
  }
  if (best < 0) return clampSummary(text, max);
  const out = text.slice(0, best).trimEnd();
  if (out.length < FRAGMENT_MIN_CHARS || wordCount(out) < FRAGMENT_MIN_WORDS) return clampSummary(text, max);
  return out;
}

/** A trailing colon introduces something the summary does not show: make it `…`. */
export function introducesSomething(text: string): string {
  return /:\s*$/u.test(text) ? `${text.replace(/\s*:\s*$/u, "")}…` : text;
}
