// Turning a STORED anchor quote into the words a human is shown.
//
// ---------------------------------------------------------------------------
// WHAT IS STORED DOES NOT CHANGE. A comment's `anchor` is deliberately the RAW
// SOURCE slice: re-anchoring searches the document source (`resolveAnchor` in
// @draftmesh/contracts), so a quote projected to rendered text would stop
// finding its own passage. Everything here is DISPLAY-ONLY and must never feed
// a stored value, a re-anchor, or an editable pre-fill.
// ---------------------------------------------------------------------------
//
// Issue #208 part C: the raw slice is what four personas saw. `R3.**
// Invitations sent during setup…` reached the composer, the comments panel and
// — worst — the account-less guest surface above the reviewer's own name.
// "Two asterisks. Where did those come from? They are not on the screen I'm
// reading." Typesetting debris in the thing under review.
//
// This is NOT a third strip rule. The marker-byte removal is IMPORTED from
// `packages/engine/src/docs/strip-markers.ts` — which owns both the
// parser-driven rule (for documents; `contentHash` pins to it) and the
// byte-shaped display variant this needs, since an anchor quote is a slice cut
// at arbitrary offsets and may hold half an envelope with nothing to parse.
//
// What is local here is only the human-facing projection on top of that, and it
// deliberately does not merge with its one other neighbour:
// `mobile/reader/marker-highlight.ts`'s `renderedForm` is a MATCHER — its
// output is compared against DOM text under a byte-identical-DOM invariant, so
// it may not gain or lose a character the renderer would keep. This one is free
// to trim prefixes and collapse lines, because nothing compares its output to
// anything.

import { isTableDelimiterLine, tableRowCells } from "@draftmesh/contracts";
import { stripMarkerBytesForDisplay } from "@draftmesh/engine/docs/strip-markers";

/**
 * Best-effort projection of a raw-markdown text slice to the text a renderer
 * would display for it — inline syntax only (emphasis/strong/strike/code
 * delimiters removed, link/image syntax collapsed to its label text).
 *
 * Why: a suggestion's `anchor` is a RAW source quote, but both decoration
 * layers (`applySuggestionSpans` in editor/pm/suggestion-spans.ts over rendered
 * DOM text, and pm-suggestion-decor.ts's `resolveAnchorInBlocks` over PM
 * textblocks) match it against PROJECTED text. A type-over whose selection
 * crosses an inline-formatting boundary captures a window containing literal
 * `**`/`_`/… characters that the projected text simply doesn't have — the
 * exact match fails, the decoration was silently skipped, and the suggestion
 * degraded to a bare chip that reads as a comment (live-reported 2026-07-07).
 * Both layers retry a failed exact match with this stripped variant.
 *
 * Deliberately conservative: single `_` is left alone (intraword underscores
 * — `foo_bar` — are common and are NOT emphasis in GFM), and block syntax is
 * out of scope (anchors are block-local). A wrong strip only means the
 * fallback ALSO fails to match, which is exactly the old behavior.
 *
 * Lives here rather than in pm/suggestion-spans.ts since #208 because
 * {@link anchorDisplayText} needs the same projection; that module re-exports
 * it so its existing importers are unaffected.
 */
export function stripInlineMarkdown(text: string): string {
  return (
    text
      // images/links: `![alt](url)` / `[label](url)` → alt/label
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      // strong/emphasis/strike/code delimiters (never the text between them)
      .replace(/\*\*|__|~~|\*|`/g, "")
  );
}

/**
 * Remove COMPLETE `<!-- … -->` envelopes from a display string.
 *
 * Defined in `@draftmesh/engine/docs/strip-markers` alongside THE strip rule so
 * the ⌘K search snippet (`buildSnippet`) and every human-facing anchor quote
 * here cannot drift apart — re-exported rather than copied for exactly the
 * reason that module gives for never writing a second strip.
 *
 * It deliberately leaves HALF an envelope alone, and an anchor quote does not
 * need the clipped case: a stored anchor's endpoints came from rendered-text
 * positions, so they never land inside an envelope. Guessing from the fragment
 * instead — "drop everything before the first `-->`" — would silently eat the
 * front of any quote whose prose contains an arrow.
 */
export { stripMarkerBytesForDisplay };

/**
 * Leading block syntax on ONE line of an anchor quote: a list bullet, an
 * ordered-list number, an ATX heading's hashes, or a blockquote arrow. Each
 * needs its trailing space (or, for `>`, allows one) so that `*emphasis*`,
 * `#hashtag` and `-3` are left alone — they are prose, not prefixes.
 */
const LINE_PREFIX_RE = /^[ \t]*(?:[-*+][ \t]+|\d{1,9}[.)][ \t]+|#{1,6}[ \t]+|>[ \t]?)/;

/** A task-list box, which only ever follows a bullet. */
const TASK_BOX_RE = /^\[[ xX]\][ \t]+/;

function stripLinePrefixes(line: string): string {
  let out = line;
  // Loop: a nested item (`  - - deep`) or a quoted list (`> - item`) stacks
  // more than one prefix, and only the innermost text is the passage.
  for (;;) {
    const m = LINE_PREFIX_RE.exec(out);
    if (m === null || m[0].length === 0) break;
    out = out.slice(m[0].length);
  }
  return out.replace(TASK_BOX_RE, "");
}

/**
 * The anchor quote as a human should see it: no marker bytes, no list/heading/
 * blockquote prefixes, no inline markdown delimiters, one line.
 *
 * Apply at every surface that shows a comment's anchor to a person — and
 * NOWHERE else. In particular NOT on a suggestion's deleted/replacement text
 * (that IS source, and the diff is about the bytes) and NOT on the suggestion
 * composer's editable pre-fill (it becomes the replacement that gets written).
 *
 * Callers truncate AFTER this, never before: normalizing a string that was
 * already cut gives an inconsistent length and can leave a dangling `*`.
 */
export function anchorDisplayText(quote: string): string {
  const withoutMarkers = stripMarkerBytesForDisplay(quote);
  // Issue #1294: a quote that is a table ROW LINE (the table-safe anchor's
  // rule 3/4) reads as its cells, not as `| a | **b** |`. Consecutive row
  // lines join with " / "; a delimiter row and an all-empty row drop out.
  // Each line is classified AFTER its list/heading/blockquote prefix is
  // stripped, so a bullet never becomes a "cell" and a table quoted inside a
  // blockquote still reads as one.
  const bodies = withoutMarkers.split(/\r?\n/).map(stripLinePrefixes);
  const tabular = bodies.some(
    (b) => isTableDelimiterLine(b) || b.trim().startsWith("|")
  );
  let out = "";
  let prevWasRow = false;
  let first = true;
  for (const body of bodies) {
    if (isTableRowLine(body, tabular)) {
      if (isTableDelimiterLine(body)) continue;
      const cells = tableRowCells(body).map(tableCellDisplayText).filter((c) => c !== "");
      if (cells.length === 0) continue;
      out += (first ? "" : prevWasRow ? " / " : "\n") + cells.join(" · ");
      prevWasRow = true;
    } else {
      out += (first ? "" : "\n") + body;
      prevWasRow = false;
    }
    first = false;
  }
  return stripInlineMarkdown(out).replace(/\s+/g, " ").trim();
}

/** An unescaped `|` — one with no backslash immediately before it. */
const UNESCAPED_PIPE_RE = /(?<!\\)\|/;
const UNESCAPED_PIPE_ALL_RE = /(?<!\\)\|/g;

/**
 * Whether one (prefix-stripped) line of a quote is a table row line. Only
 * evidence that the text came from a table counts, because the same rule runs
 * on comment bodies and question prompts through `snippetPlainText`, and prose
 * like `ls | grep foo | wc -l` or `match (a|b|c)` must keep its pipes:
 *
 * - the line opens with `|`, or closes with an unescaped `|` and holds two or
 *   more unescaped pipes (every row of an edge-piped table, which is what rule
 *   3/4 quotes in practice; a lone trailing pipe — a shell continuation line
 *   such as `cat file |` — is not a row); or
 * - the quote as a whole is tabular — some line is a delimiter row or opens
 *   with `|` — and this line holds an unescaped pipe (a table written without
 *   edge pipes, quoted across several lines).
 *
 * Known limit: a ONE-line quote from a table written without edge pipes
 * (`Boss | TBD`) is indistinguishable from prose (`either | or`) and stays as
 * written.
 */
function isTableRowLine(line: string, tabular: boolean): boolean {
  const t = line.trim();
  if (t.startsWith("|")) return true;
  if (t.endsWith("|") && !t.endsWith("\\|") && (t.match(UNESCAPED_PIPE_ALL_RE) ?? []).length >= 2) return true;
  return tabular && UNESCAPED_PIPE_RE.test(t);
}

/**
 * One table cell's inline markdown as the rendered table reads it: delimiters
 * gone, `\|` a plain pipe, padding trimmed. Display only, like everything here.
 */
export function tableCellDisplayText(cell: string): string {
  return stripInlineMarkdown(cell).replace(/\\\|/g, "|").trim();
}
