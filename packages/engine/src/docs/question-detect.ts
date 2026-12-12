// ---------------------------------------------------------------------------
// Embedded-question detection (issue #250, spec D3).
//
// READ-ONLY AND HUMAN-PROMOTED. This module finds questions already sitting in
// a document's prose and returns CANDIDATES. It never writes a marker: a
// marker is a version, a sync, an audit row and bytes another tool sees, so
// promoting a candidate to a tracked question is an act a principal performs
// (`POST …/markers` with `payload.kind:"heuristic"`), not something a scan
// decides. Nothing here mutates its input.
//
// A LINE SCAN, NEVER A MARKDOWN PARSE. This is the same constraint the
// workspace-map extractor measured and wrote down (`workspace-map.ts:442-444`):
// an mdast parse cost 17x the entire extraction over 641 real documents, and
// this runs on a request path too. The block rules are therefore the map's
// rules — fence-aware on the delimiter character, column-zero html-comment
// blocks, blank-line paragraph splitting — and the PREDICATES are literally
// the map's functions (`isProseParagraph`, `plainInline`, `stripLeadingHeadings`,
// `outlineHeadings`). They are applied PER UNIT here, not per block: the map
// summarises a paragraph, this offers a sentence, and a whole-block veto hid
// every question under a bold lead line. See `readsAsProse`.
//
// WHY THE BLOCK SPLIT IS RE-SCANNED HERE rather than calling `paragraphs()` /
// `dropCommentBlocks()` directly: both return TEXT, and a candidate has to
// carry an offset a marker can be anchored at. The joined string they hand
// back has no way home to the document — dropped comment lines and skipped
// fences shift everything after them. So the scan below keeps a cursor while
// applying the same rules, and `question-detect.test.ts` pins block-level
// agreement with `paragraphs(dropCommentBlocks(...))` so the two can never
// drift apart silently.
//
// OFFSETS ARE JS-STRING INDICES, not UTF-8 bytes, despite the field name.
// `spliceByteOffset` is a misnomer the whole marker stack shares: `parseMarkers`
// sets it from `String.indexOf`, `markerSpans` feeds it to `content.slice`, and
// `apps/web/src/workspaces/selection-anchor.ts` carries a capitalised header
// note plus a regression test forbidding `TextEncoder`. A candidate's offset is
// the END of its quote in the ORIGINAL content (markers included), which
// `computeAddMarker` passes to `resolveAnchor` as `withinOffset` — an offset
// that may be the quote's start, its end, or anywhere inside it.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { markerSpans, stripSpansWithMap, type MarkerSpan } from "./strip-markers.js";
import {
  isProseParagraph,
  outlineHeadings,
  plainInline,
  stripLeadingHeadings,
} from "./workspace-map.js";

/** Why a candidate was picked up — spec D3's rule table. */
export type QuestionCandidateSource = "section" | "interrogative" | "prefix";

export interface QuestionCandidate {
  /**
   * Stable across unrelated edits: a short hash of (enclosing heading slug,
   * normalized candidate text). Two documents can therefore mint the same id
   * for the same sentence under the same heading — ids are scoped to a
   * document by their caller, never globally unique.
   */
  id: string;
  /** The candidate as a reader sees it — inline markdown resolved. */
  text: string;
  /** 1-based line number of the candidate's first character in `content`. */
  line: number;
  /**
   * JS-string index (UTF-16 code units) of the END of `quote` in the ORIGINAL
   * content, markers included — see the file header. Pair it with `quote` as
   * `anchor` on a `POST …/markers` and the marker lands on this sentence.
   */
  spliceByteOffset: number;
  /** Exact source slice to anchor on: the sentence or the list item's text, without its bullet. */
  quote: string;
  /** The innermost heading the candidate sits under, when it sits under one. */
  heading?: { text: string; slug: string };
  source: QuestionCandidateSource;
}

export interface DetectEmbeddedQuestionsOptions {
  /**
   * `anchor` of every `question` marker already in the document, open OR
   * resolved. Tracked once is tracked: a candidate matching one of these is
   * dropped before the cap, so the cap counts candidates a person can act on.
   */
  existingAnchors: readonly string[];
}

export interface EmbeddedQuestions {
  candidates: QuestionCandidate[];
  /** True when the document held more candidates than {@link QUESTION_CANDIDATE_CAP}. */
  truncated: boolean;
}

/**
 * The wire body of `GET /v1/workspaces/{ws}/docs/{path}/questions` (spec D4).
 *
 * Declared HERE rather than in `packages/contracts/daemon-api.ts` because
 * `contracts` cannot import `engine` (the dependency runs the other way), so a
 * contracts home would mean re-declaring every `QuestionCandidate` field plus a
 * drift guard — the `EngineConflictSummary` dance, which exists only because
 * that type genuinely crosses a package boundary it cannot import across. This
 * one does not: `apps/web` already imports engine subpaths directly.
 */
export interface DocQuestions {
  /** The document version the counts and candidates were computed from. */
  versionId: string;
  /** The read's marker-stripped content hash — the daemon's own value, never re-derived. */
  contentHash: string;
  /** `type:"question"` markers in the document with `status:"open"`. */
  open: number;
  /** `type:"question"` markers with `status:"resolved"`. */
  resolved: number;
  /** D3 candidates, already de-duplicated against every question marker's anchor. */
  candidates: QuestionCandidate[];
  truncated: boolean;
}

/** Spec D3: at most this many candidates per document, in document order. */
export const QUESTION_CANDIDATE_CAP = 50;

/**
 * Spec D3's section-heading rule. Every alternative is anchored to the START
 * of the heading text: "Decisions needed" opens a section, "How to decide"
 * and "Notes on unresolved bugs" do not. A heading that says the questions
 * are settled ({@link SETTLED_HEADING_RE}) never opens one, whatever it
 * starts with — "Questions we answered" is a record, not a to-do list.
 */
const SECTION_HEADING_RE =
  /^(?:(?:open )?questions?\b|decisions? (?:needed|pending|to (?:be )?(?:made|make|decide))|unresolved\b|to decide\b|needs? (?:a )?decision\b)/i;

/** A heading whose questions are already closed — the opposite of a section to work. */
const SETTLED_HEADING_RE = /\b(?:answered|resolved|closed|decided|settled)\b/i;

function opensQuestionsSection(headingText: string): boolean {
  return SECTION_HEADING_RE.test(headingText) && !SETTLED_HEADING_RE.test(headingText);
}

/** Questions under an FAQ heading are answered right below them. */
const FAQ_HEADING_RE = /faq|frequently asked/i;

/**
 * Spec D3's `prefix` list — `Q:`, `Question:`, `Open question:`, `Decision:`,
 * `TODO: decide`, `TBD:`, `[?]`, `(?)` — tested after the bullet has been
 * stripped, and tolerant of one leading emphasis run (`**Q:** …`).
 */
const PREFIX_RE =
  /^(?:\*\*|__|\*|_)?\s*(?:open question|question|decision|tbd|q)\s*:|^(?:\*\*|__|\*|_)?\s*todo\s*:\s*decide\b|^(?:\[\?\]|\(\?\))/iu;

/** A list bullet opening a line: `- `, `* `, `+ `, `1. `, `1) `. */
const BULLET_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/u;

/** A unit that is nothing but one link or one image is navigation, not a question. */
const LINK_ONLY_RE = /^!?\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])$/u;

/** Sentence split — the same boundary `workspace-map.ts` uses for its lead. */
const SENTENCE_BOUNDARY = /(?<=[.!?])\s+/u;

// ---------------------------------------------------------------------------
// Line scan
// ---------------------------------------------------------------------------

interface ScanLine {
  /** The line without its terminator; a CRLF document keeps its "\r" here. */
  text: string;
  /** Offset of the line's first character in the marker-stripped text. */
  start: number;
}

function splitLines(text: string): ScanLine[] {
  const out: ScanLine[] = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) {
      out.push({ text: text.slice(start), start });
      return out;
    }
    out.push({ text: text.slice(start, nl), start });
    start = nl + 1;
  }
}

/**
 * Split marker-stripped text into the same blocks `paragraphs(dropCommentBlocks(…))`
 * produces, keeping each line's offset.
 *
 * Fence handling mirrors `paragraphs()` EXACTLY, including the part that is
 * easy to miss: the closing fence CLEARS the buffer (`buf = []`), so a block
 * interrupted by a fenced example does not resume afterwards.
 *
 * Comment handling mirrors `dropCommentBlocks()`: a `<!--` at COLUMN ZERO
 * outside a fence opens an html block that hides every byte through the line
 * carrying `-->`, and with no `-->` below it hides the rest of the document —
 * at which point the scan stops, exactly as that function returns early.
 */
function scanBlocks(stripped: string): ScanLine[][] {
  const lines = splitLines(stripped);
  const blocks: ScanLine[][] = [];
  let buf: ScanLine[] = [];
  let fence: { char: string; len: number } | null = null;
  let inComment = false;
  const flush = (): void => {
    if (buf.length > 0) blocks.push(buf);
    buf = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as ScanLine;
    const text = line.text;

    // A hidden comment block swallows everything, fences included.
    if (inComment) {
      if (text.includes("-->")) inComment = false;
      continue;
    }

    const delim = /^[ \t]*(`{3,}|~{3,})/u.exec(text);
    if (delim !== null) {
      const run = delim[1] as string;
      const char = run[0] as string;
      const len = run.length;
      if (fence !== null) {
        if (char === fence.char && len >= fence.len) {
          fence = null;
          buf = [];
        }
        continue;
      }
      flush();
      fence = { char, len };
      continue;
    }
    if (fence !== null) continue;

    if (text.startsWith("<!--")) {
      if (text.includes("-->")) continue;
      let close = i + 1;
      while (close < lines.length && !(lines[close] as ScanLine).text.includes("-->")) close += 1;
      if (close >= lines.length) {
        // Nothing closes it: the rest of the document is hidden.
        flush();
        return blocks;
      }
      inComment = true;
      continue;
    }

    if (text.trim() === "") {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return blocks;
}

/** A span of the marker-stripped text, plus the text itself. */
export interface Span {
  text: string;
  /** Offset of `text[0]` in the marker-stripped text. */
  start: number;
}

/**
 * The stripped-text span a run of lines occupies. Contiguous runs (the
 * overwhelming majority) are a single slice, so the span's text is byte-exact
 * source — CRLF terminators included. A run broken by a dropped comment line
 * falls back to a "\n" join, which is what the PREDICATES want and which is
 * NOT byte-exact source.
 *
 * That join used to carry a note saying `resolveAnchor`'s erosion search would
 * still bind such a quote. It does not: `computeAddMarker` re-anchors with
 * `minSurvivingFraction: 1` (marker-ops.ts) — an exact match, no erosion — so a
 * joined quote lands as `orphaned: true` at the clamped requested offset. The
 * emit-time guard in {@link detectEmbeddedQuestions} therefore drops any
 * candidate whose quote is not the raw document's own bytes, and this fallback
 * survives only so the block PREDICATES still see the whole block.
 */
function spanOfLines(stripped: string, lines: readonly ScanLine[]): Span {
  const first = lines[0] as ScanLine;
  const last = lines[lines.length - 1] as ScanLine;
  let contiguous = true;
  for (let i = 1; i < lines.length; i += 1) {
    const prev = lines[i - 1] as ScanLine;
    if ((lines[i] as ScanLine).start !== prev.start + prev.text.length + 1) {
      contiguous = false;
      break;
    }
  }
  if (!contiguous) return { text: lines.map((l) => l.text).join("\n"), start: first.start };
  return { text: stripped.slice(first.start, last.start + last.text.length), start: first.start };
}

/** Trim `span` on both sides, moving its start with the leading whitespace. */
function trimSpan(span: Span): Span {
  const lead = span.text.length - span.text.trimStart().length;
  return { text: span.text.trim(), start: span.start + lead };
}

/** Drop `n` leading characters, moving the start with them. */
function advance(span: Span, n: number): Span {
  return { text: span.text.slice(n), start: span.start + n };
}

/**
 * One prose block, kept as its own LINES rather than only as a joined span.
 *
 * The lines are what the unit split below works from, and that is not a
 * convenience: a block's span degrades to a `"\n"` join the moment its line run
 * is broken (a dropped comment line, a degraded marker the strip left behind),
 * and every offset derived by indexing INTO that join is then short by the
 * dropped line's bytes. Deriving each unit's span from its OWN lines confines
 * that damage to the unit actually interrupted — the sibling bullets either
 * side keep byte-exact offsets and stay candidates. Splitting at block level
 * instead would change what `proseBlocks` returns and break its agreement with
 * `paragraphs(dropCommentBlocks(…))`, which is the drift guard, not a detail.
 */
interface ProseBlockRun {
  /** `trimSpan`ned, leading-heading-stripped — exactly what {@link proseBlocks} returns. */
  span: Span;
  /** The run's surviving lines, each with its own stripped-text offset and its INDENT intact. */
  lines: ScanLine[];
}

function proseBlockRuns(stripped: string): ProseBlockRun[] {
  const out: ProseBlockRun[] = [];
  for (const block of scanBlocks(stripped)) {
    const raw = spanOfLines(stripped, block);
    // `paragraphs()` drops a block's LEADING heading lines (#251) so a heading
    // glued to its paragraph still reads as prose; the same here, dropping the
    // whole LINES that prefix covers (`LEADING_HEADINGS_RE` only ever matches
    // whole lines, terminator included) so the surviving lines keep their own
    // offsets.
    const removed = raw.text.length - stripLeadingHeadings(raw.text).length;
    let lines = block;
    if (removed > 0) {
      let consumed = 0;
      let i = 0;
      while (i < lines.length && consumed < removed) {
        consumed += (lines[i] as ScanLine).text.length + 1;
        i += 1;
      }
      lines = lines.slice(i);
    }
    if (lines.length === 0) continue;
    const span = trimSpan(spanOfLines(stripped, lines));
    if (span.text === "") continue;
    out.push({ span, lines });
  }
  return out;
}

/**
 * The prose blocks of already-marker-stripped text, each with its offset.
 *
 * This is `paragraphs(dropCommentBlocks(text))` with a cursor kept, and
 * `question-detect.test.ts` asserts exactly that: `proseBlocks(x).map(b => b.text)`
 * must equal `paragraphs(dropCommentBlocks(x))` over the fixture corpus, so the
 * two scans cannot drift. Exported for that test and for the detector itself.
 */
export function proseBlocks(stripped: string): Span[] {
  return proseBlockRuns(stripped).map((run) => run.span);
}

// ---------------------------------------------------------------------------
// Heading context
// ---------------------------------------------------------------------------

interface HeadingCtx {
  text: string;
  slug: string;
  /** Offset in the ORIGINAL content — `outlineHeadings` works in raw coordinates. */
  start: number;
  /**
   * End of the heading's section in raw coordinates: the next same-or-higher
   * heading in the same container, or the container's end — so a blockquoted
   * or list-nested heading governs its blockquote or item, never the rest of
   * the document (`outlineHeadings` already computes this, as `byteSize`).
   */
  end: number;
  level: number;
  /** This heading or any ancestor matches {@link SECTION_HEADING_RE}. */
  inQuestions: boolean;
  /** This heading or any ancestor matches {@link FAQ_HEADING_RE}. */
  inFaq: boolean;
}

function headingContexts(content: string): HeadingCtx[] {
  const stack: HeadingCtx[] = [];
  const out: HeadingCtx[] = [];
  const headings = outlineHeadings(content);
  // THE TITLE IS NOT A SECTION. `inQuestions` is inherited by every descendant
  // heading — correct for a real `## Open questions` with `### Deployment`
  // under it, and catastrophic when the matching heading is the DOCUMENT'S
  // TITLE, because a single-H1 document has no later level-≤1 heading to close
  // it: every paragraph in the file becomes a `section` candidate. This
  // spec's own document is the proof — its H1 is "Questions — a first-class
  // ask, answered and counted", and before this rule it returned a truncated
  // 50 candidates spanning Problem, D1–D8, Non-goals and Acceptance.
  //
  // So the document's opening level-1 heading, when it is the only one, names
  // the document rather than opening a section within it. Narrow on purpose:
  // a file that really is a list of questions under `# Open questions` still
  // yields its interrogative and prefixed units, and a document with SEVERAL
  // H1s is using them as sections, so they keep the rule.
  //
  // `inFaq` deliberately does NOT get this exemption: `# FAQ` as a title
  // should suppress the whole document, and suppression is the safe direction.
  const firstLevelOne = headings.findIndex((h) => h.level === 1);
  const onlyLevelOne =
    firstLevelOne !== -1 && headings.filter((h) => h.level === 1).length === 1;
  const titleIndex = onlyLevelOne && firstLevelOne === 0 ? 0 : -1;

  for (let i = 0; i < headings.length; i += 1) {
    const h = headings[i] as (typeof headings)[number];
    while (stack.length > 0 && (stack[stack.length - 1] as HeadingCtx).level >= h.level) stack.pop();
    const parent = stack[stack.length - 1];
    const ctx: HeadingCtx = {
      text: h.text,
      slug: h.slug,
      start: h.start,
      end: h.start + h.byteSize,
      level: h.level,
      inQuestions:
        (parent?.inQuestions ?? false) || (i !== titleIndex && opensQuestionsSection(h.text)),
      inFaq: (parent?.inFaq ?? false) || FAQ_HEADING_RE.test(h.text),
    };
    stack.push(ctx);
    out.push(ctx);
  }
  return out;
}

/**
 * The innermost heading whose SECTION contains a raw-content offset, if any.
 *
 * Range-tested, not "last heading above": a heading inside a blockquote or a
 * list item ends with its container, so `> # FAQ` quoted mid-document
 * suppresses the quote and nothing after it, and a top-level section still
 * runs to the next same-or-higher heading exactly as spec D3 says.
 */
function headingAt(headings: readonly HeadingCtx[], rawOffset: number): HeadingCtx | undefined {
  let found: HeadingCtx | undefined;
  for (const h of headings) {
    if (h.start > rawOffset) break;
    if (rawOffset < h.end) found = h;
  }
  return found;
}

// ---------------------------------------------------------------------------
// Unit rules
// ---------------------------------------------------------------------------

/**
 * Split a prose block into the units a candidate can be: each list item on its
 * own, and any run of non-bullet lines as one paragraph. `isProseParagraph`
 * only ever looks at a block's FIRST line, so every per-unit exclusion below
 * has to be re-tested here — otherwise one link-only or indented-code item
 * inside an otherwise prose list slips through.
 *
 * Takes the block's LINES, not its joined text, and re-derives each unit's span
 * from the lines that unit actually holds — {@link spanOfLines} per unit rather
 * than once per block. That is what keeps a block whose line run is broken (a
 * dropped comment line, a degraded marker the strip left in place) from losing
 * its whole tail: only the unit straddling the break degrades to the join and
 * fails the anchorability guard; every other unit is still byte-exact source at
 * a correct offset. Each unit's first line also arrives with its INDENT intact,
 * which is what makes the indented-code exclusion testable at all.
 */
function unitsOf(
  stripped: string,
  lines: readonly ScanLine[],
  fusedAt: readonly number[]
): Span[] {
  const units: Span[] = [];
  let current: ScanLine[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    units.push(spanOfLines(stripped, current));
    current = [];
  };
  for (const line of splitFusedLines(lines, fusedAt)) {
    if (BULLET_RE.test(line.text) && current.length > 0) flush();
    current.push(line);
  }
  flush();
  return units;
}

/**
 * Re-open the line breaks {@link markerSpans} swallowed.
 *
 * THE STRIP RULE EATS A TRAILING NEWLINE: a marker's span is
 * `[spliceByteOffset, commentEndAt)` **plus the "\n" that terminates it**, which
 * is exactly right for an own-line marker (the line disappears whole) and fuses
 * two lines into one when the marker sits at the END of a line of prose —
 * `- Do we ship on Friday?<!-- … -->` + the next bullet arrive as a single
 * stripped line. `BULLET_RE` only matches at a line start, so the two list
 * items become ONE unit whose quote occurs nowhere in the raw document, and the
 * anchorability guard drops BOTH — the marker's own item, which is fair, and an
 * untouched sibling, which is not.
 *
 * So split the stripped line back at every offset a swallowed newline left
 * behind. Deliberately confined to the unit split: `scanBlocks` and
 * {@link proseBlocks} keep the un-split lines, because an artificial break
 * would put a "\n" into a block's text that the source does not have and break
 * that scan's agreement with `paragraphs(dropCommentBlocks(…))`.
 *
 * An own-line marker produces an offset that IS a line start, where no split is
 * possible and none is wanted — the condition below is what makes that a no-op.
 */
function splitFusedLines(lines: readonly ScanLine[], fusedAt: readonly number[]): ScanLine[] {
  if (fusedAt.length === 0) return [...lines];
  const out: ScanLine[] = [];
  for (const line of lines) {
    let start = line.start;
    let text = line.text;
    for (const at of fusedAt) {
      if (at > start && at < start + text.length) {
        out.push({ text: text.slice(0, at - start), start });
        text = text.slice(at - start);
        start = at;
      }
    }
    out.push({ text, start });
  }
  return out;
}

/**
 * Stripped-text offsets at which a removed marker span took a LINE BREAK with
 * it — ascending, because {@link markerSpans} is.
 */
function newlinesEatenByMarkers(content: string, spans: readonly MarkerSpan[]): number[] {
  const out: number[] = [];
  let removed = 0;
  for (const s of spans) {
    if (content[s.end - 1] === "\n") out.push(s.start - removed);
    removed += s.end - s.start;
  }
  return out;
}

/**
 * ONE leading emphasis run on the first line — `**Q:**`, `__Note:__`, `*TBD:*`.
 *
 * Spec D3's prefix rule reads "after list bullets and emphasis", and
 * {@link PREFIX_RE} already tolerates the run. What defeated it was
 * `isProseParagraph`, whose `**Status:** …` metadata heuristic refuses any
 * short bold-lead line — correct for summary extraction (a metadata line is
 * not a document's lead sentence) and wrong here, where the bold is just how
 * the author emphasised the label on a real ask.
 */
const LEADING_EMPHASIS_RE = /^([ \t]*)(\*\*|__|\*|_)([^*_\n]{1,60})\2/u;

/**
 * `isProseParagraph`, retried once with the first line's leading emphasis run
 * removed.
 *
 * Applied PER UNIT, never as a whole-block veto — that was the second half of
 * the same defect: one `**Note:**` lead line glued to the list under it (the
 * house style of hard-wrapped agent-written markdown) made `isProseParagraph`
 * reject the block and took every question in the list with it.
 *
 * The retry is deliberately narrow: if the text carries no leading emphasis
 * run, the first verdict stands, so every OTHER exclusion `isProseParagraph`
 * owns (headings, fences, tables, images, raw html, link-only lists, setext
 * underlines) is untouched. `workspace-map.ts` itself is not changed — the
 * metadata rule is right for the map; it is the granularity that was wrong
 * here.
 */
function readsAsProse(text: string): boolean {
  if (isProseParagraph(text)) return true;
  const nl = text.indexOf("\n");
  const first = nl === -1 ? text : text.slice(0, nl);
  const bare = first.replace(LEADING_EMPHASIS_RE, "$1$3");
  if (bare === first) return false;
  return isProseParagraph(bare + (nl === -1 ? "" : text.slice(nl)));
}

/**
 * Exclusions that are decided per unit rather than per block.
 *
 * MUST be given the unit as it sits in the document, INDENT AND ALL. The
 * indented-code test is a statement about column zero, and a caller that trims
 * first asks a question whose answer is always "not indented" — which is how
 * `    const ok = ready ? ship() : wait();` was offered as a question, and how
 * the sentence splitter went on to quote a fragment of that ternary. Every
 * other test here tolerates leading whitespace, so the indent costs them
 * nothing.
 */
function unitIsProse(unit: string): boolean {
  const first = (splitLines(unit)[0] as ScanLine).text;
  if (/^\s*>/u.test(first)) return false; // a blockquote is quoting someone
  // Indented code — but never a nested list item, which is indented for
  // structure and is ordinary prose (`    - Do we ship behind a flag?`).
  if (/^(?: {4,}|\t)/u.test(first) && !BULLET_RE.test(first)) return false;
  if (/^\s*\|/u.test(first)) return false; // table row
  if (/^\s*#{1,6}(\s|$)/u.test(first)) return false; // a heading is a title
  if (/^\s*!\[/u.test(first)) return false; // image-only
  if (LINK_ONLY_RE.test(unit.trim())) return false; // link-only
  return true;
}

/** Collapse whitespace for the tracked-already comparison. */
function collapse(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/**
 * Is this candidate already carried by an existing question marker's anchor?
 *
 * ONE DIRECTION ONLY. Equality is the spec's rule (D3: "any candidate whose
 * `quote` is already the `anchor` of an existing `question` marker"), and the
 * containment arm that survives is the one that is a re-statement of it: an
 * anchor that CONTAINS the candidate is that question, recorded on a longer
 * slice than the scan picked up.
 *
 * The other direction — a candidate that contains a SHORTER anchor — was a
 * silent list-emptier and is gone. Anchors are author-chosen selections, so a
 * one-word anchor ("Friday", "we") is ordinary, and treating it as containment
 * suppressed every unrelated sentence carrying that word — up to the whole
 * list, with the Found-in-the-text block simply rendering empty and no
 * explanation anywhere. A false NEGATIVE here costs one duplicate row a person
 * can see and ignore; a false positive hides work nobody knows is hidden.
 */
function alreadyTracked(quote: string, anchors: readonly string[]): boolean {
  const needle = collapse(quote);
  if (needle === "") return true;
  for (const anchor of anchors) {
    const hay = collapse(anchor);
    if (hay === "") continue;
    if (hay === needle || hay.includes(needle)) return true;
  }
  return false;
}

function candidateId(slug: string, text: string): string {
  const norm = text.toLowerCase().replace(/\s+/gu, " ").trim();
  return `q-${createHash("sha256").update(`${slug}\u0000${norm}`).digest("hex").slice(0, 12)}`;
}

/** Newline positions in the original content, for 1-based line numbers. */
function newlineIndex(content: string): number[] {
  const out: number[] = [];
  for (let i = content.indexOf("\n"); i !== -1; i = content.indexOf("\n", i + 1)) out.push(i);
  return out;
}

function lineOf(newlines: readonly number[], offset: number): number {
  let lo = 0;
  let hi = newlines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((newlines[mid] as number) < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo + 1;
}

/**
 * The quote a unit contributes, or undefined when the unit is not a question.
 *
 * `section` wins over everything (every prose unit under an *Open questions*
 * heading is a candidate, `?` or no `?`), then `prefix`, then `interrogative`
 * — so a unit yields at most ONE candidate and its `source` names the
 * strongest rule that fired.
 */
function classifyUnit(
  unit: Span,
  ctx: { inQuestionsSection: boolean; isListItem: boolean }
): { quote: Span; source: QuestionCandidateSource } | undefined {
  if (ctx.inQuestionsSection) return { quote: unit, source: "section" };
  if (PREFIX_RE.test(unit.text)) return { quote: unit, source: "prefix" };

  const isListItem = ctx.isListItem;
  // A list item is interrogative when the ITEM ends in "?"; a paragraph when
  // its LAST SENTENCE does. A "?" sentence followed by more prose in the same
  // paragraph is rhetorical (spec D3) and is skipped by construction: only the
  // last sentence is ever considered.
  if (unit.text.trimEnd().endsWith("?")) {
    if (isListItem) return { quote: unit, source: "interrogative" };
    const parts = unit.text.split(SENTENCE_BOUNDARY);
    const last = parts[parts.length - 1] as string;
    const offset = unit.text.length - last.length;
    return { quote: trimSpan({ text: last, start: unit.start + offset }), source: "interrogative" };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Find the questions already written into `content`'s prose.
 *
 * Pure and total: any input yields a (possibly empty) list. `content` is the
 * document as it sits on disk, markers included — the strip and the offset
 * mapping back to raw coordinates happen here, so a caller never has to hold
 * two copies of the bytes.
 */
export function detectEmbeddedQuestions(
  content: string,
  opts: DetectEmbeddedQuestionsOptions
): EmbeddedQuestions {
  const candidates: QuestionCandidate[] = [];
  if (content === "") return { candidates, truncated: false };

  // One `markerSpans` pass feeds BOTH the strip map and the fused-line repair,
  // so the bytes one removes and the breaks the other re-opens can never
  // disagree (`stripSpansWithMap(content, markerSpans(content))` is exactly
  // what `stripMarkersWithMap` does).
  const spans = markerSpans(content);
  const map = stripSpansWithMap(content, spans);
  const fusedAt = newlinesEatenByMarkers(content, spans);
  const headings = headingContexts(content);
  const newlines = newlineIndex(content);
  const seenIds = new Set<string>();

  for (const run of proseBlockRuns(map.text)) {
    for (const unitRaw of unitsOf(map.text, run.lines, fusedAt)) {
      const trimmed = trimSpan(unitRaw);
      if (trimmed.text === "") continue;
      // BOTH prose gates run on the unit WITH ITS BULLET still attached.
      // `isProseParagraph`'s "every line is a link" rule and `unitIsProse`'s
      // heading/blockquote/table tests all match on the bullet-bearing line;
      // stripping first would let a `- [Read the ADR](../adr.md)` row through
      // as a candidate under an *Open questions* heading.
      //
      // `unitIsProse` gets the UNTRIMMED unit, because the one exclusion it
      // owns that lives in the whitespace — spec D3's "indented code" — is
      // unanswerable once the indent has been trimmed off. Everything else it
      // tests (`>`, `|`, `#`, `![`, link-only) already tolerates leading
      // whitespace, so the two calls disagree about nothing else.
      if (!readsAsProse(trimmed.text)) continue;
      if (!unitIsProse(unitRaw.text)) continue;

      // The quote is the item's TEXT — the bullet is markdown structure, not
      // the question, and a quote carrying it re-anchors badly once the list
      // is renumbered or re-bulleted.
      const bullet = BULLET_RE.exec(trimmed.text);
      const unit = bullet === null ? trimmed : trimSpan(advance(trimmed, (bullet[0] as string).length));
      if (unit.text === "") continue;

      const heading = headingAt(headings, map.toSourceStart(unit.start));
      if (heading?.inFaq === true) continue; // answered right below — not an open ask

      const hit = classifyUnit(unit, {
        inQuestionsSection: heading?.inQuestions === true,
        isListItem: bullet !== null,
      });
      if (hit === undefined) continue;

      const quote = hit.quote.text;
      const text = plainInline(quote);
      if (text === "") continue;
      // A marker body may not contain `-->` (marker-format § The marker), and
      // the anchor is stored in the body — so this quote can never be tracked.
      // Offering it would be a one-click action that always fails.
      if (quote.includes("-->")) continue;

      // THE ANCHORABILITY GUARD. Everything above works in MARKER-STRIPPED
      // coordinates; every consumer of a candidate — `computeAddMarker` →
      // `resolveAnchor`, on the route, through MCP `ask_question`, and behind
      // desktop "Track as question" — searches the RAW document. A unit whose
      // span contains a marker (a marker `ownLineMarker` parked at the start
      // of the line FOLLOWING the one it was left on — the everyday shape in a
      // hard-wrapped paragraph before #284 walked markers to the paragraph's
      // end, and still the shape for lazy list/quote continuations and for
      // every marker written before then) yields a quote
      // that is short by the marker's bytes and occurs nowhere on disk — and
      // the add path re-anchors with `minSurvivingFraction: 1`, so there is no
      // erosion rescue: the marker is appended `orphaned: true`, invisible in
      // the open-questions list and the header badge while the route still
      // counts it.
      //
      // So: emit only what the document itself says. DROP, never repair —
      // rebuilding the quote from raw bytes would put the marker's own JSON
      // inside a stored anchor, and splitting the unit at the interruption
      // re-derives the very offsets that produced this defect. A false
      // negative on a commented paragraph is the right price for a read-only
      // advisory list; an orphaned write into somebody's file is not.
      //
      // Placed BEFORE the id and cap bookkeeping so an unanchorable row can
      // neither burn a `seenIds` slot nor flip `truncated` on a document with
      // fewer than the cap's worth of real candidates.
      const rawStart = map.toSourceStart(hit.quote.start);
      const rawEnd = map.toSourceEnd(hit.quote.start + quote.length);
      if (content.slice(rawStart, rawEnd) !== quote) continue;

      if (alreadyTracked(quote, opts.existingAnchors)) continue;

      // The same sentence twice under one heading is two candidates, not one:
      // the first keeps the stable (slug, text) id, each repeat gets an
      // occurrence-numbered id, so neither is silently dropped and a repeat
      // never changes the first one's id.
      let id = candidateId(heading?.slug ?? "", text);
      for (let occurrence = 2; seenIds.has(id); occurrence += 1) {
        id = candidateId(heading?.slug ?? "", `${text} ${occurrence}`);
      }
      seenIds.add(id);

      if (candidates.length >= QUESTION_CANDIDATE_CAP) return { candidates, truncated: true };

      candidates.push({
        id,
        text,
        line: lineOf(newlines, rawStart),
        spliceByteOffset: rawEnd,
        quote,
        ...(heading !== undefined ? { heading: { text: heading.text, slug: heading.slug } } : {}),
        source: hit.source,
      });
    }
  }

  return { candidates, truncated: false };
}
