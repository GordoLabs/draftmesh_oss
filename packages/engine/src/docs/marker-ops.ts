// ---------------------------------------------------------------------------
// Marker/approval mutation computes (CWEB-004).
//
// The content-transform halves of addMarker / patchMarker / decideSuggestion /
// recordApproval, lifted VERBATIM from the daemon's docs/markers.ts and
// docs/approvals.ts so both DocStore implementations share ONE set of marker
// semantics (parse/insert/decide, orphan rules) — shared code, not forks
// (CWEB-004 AC3). Everything here is pure content-in/content-out: reading the
// current bytes, persisting the new bytes (fs write+capture vs
// backend.commit), CAS, mutexing, and per-impl metrics stay in each
// implementation.
//
// The daemon modules delegate here; the cloud host's BackendDocStore calls
// the same functions over snapshot content.
// ---------------------------------------------------------------------------

import { ulid } from "ulid";
import {
  parseMarkers,
  serializeMarker,
  spliceMarker,
  findCommentRegions,
  unclosedCommentStart,
  resolveAnchor,
  commentEndAt,
  tryParseMarkerEnvelope,
  markdownSafeOffset,
  resolveTableSafeOffset,
  tableSpanAt,
  isAmbiguousTableQuote,
  AMBIGUOUS_TABLE_QUOTE_DETAIL,
  htmlSafeOffset,
  docFormatForPath,
  supportsMarkers,
  DRAFTMESH_MARKER_TOKEN,
  approvalReviewerKey,
  standingApprovals,
  isCalendarDate,
  normalizeRejectReason,
  isMarkerRequirement,
  markerTypeTakesRequirement,
  normalizeRequirement,
} from "@draftmesh/contracts";
import type {
  Annotation,
  ApprovalPayload,
  ApprovalRequestPayload,
  CommentPayload,
  ThreadContextStamp,
  DocFormat,
  MarkerPayload,
  MarkerReply,
  MarkerRequirement,
  MarkerType,
  PrincipalKind,
  PrincipalRef,
  QuestionPayload,
  SuggestionPayload,
  SyncErrorCode,
} from "@draftmesh/contracts";
import { increment, incrementBy } from "@draftmesh/platform/obs/metrics";
import type { AddMarkerBody, ApprovalBody, PatchMarkerBody } from "./doc-store.js";
import { approvalCommitMessage } from "./approval-commit-message.js";
import { suggestionDecisionCommitMessage } from "./decision-commit-messages.js";
import { isNonHumanStampId, type AuthorStamp } from "./author-stamp.js";
import { contentHash } from "./content-hash.js";
import { anchoredBlockHash, measuresThreadContext } from "./anchored-block.js";
import { reanchorTableRowMarkers, type ReanchoredMarker } from "./table-row-reanchor.js";
import { listItemSpans, ownLineSpan, renderedMarkdownPrefix, rootBlockSpans } from "./strip-markers.js";
import { inItemMarkersEnabled, listMarkerPlacement } from "./list-marker-placement.js";
import { placementOutlineFor } from "./placement-outline.js";
import { refMatchesStamp } from "./marker-query.js";
import { refNamesCaller } from "./addressee-decide-right.js";
import { replyIdOf } from "./reply-diff.js";
import { suggestionReplacementIsValid } from "./read-result.js";
import { QUESTION_OPTIONS_MAX, QUESTION_OPTION_MAX_CHARS } from "./question-limits.js";
import {
  AGENT_SIGNOFF_ADDRESSEE_DETAIL,
  ANCHOR_QUOTE_NOT_FOUND_DETAIL,
  REQUIRES_ADDRESSEE_DETAIL,
  REQUIRES_HUMAN_AGENT_DETAIL,
  REQUIRES_INVALID_DETAIL,
  REQUIRES_WRONG_TYPE_DETAIL,
} from "./marker-refusal-details.js";

/**
 * `detail` is OPTIONAL prose for the operator/client, carried on the shared
 * `DocError` envelope and rendered by `errorEnvelope`. It exists because
 * several distinct refusals share one `SyncErrorCode`: three different
 * `bad_request`s on the marker PATCH route (an approval is immutable; a
 * request's payload is server-owned; its assignee is not reassignable) are
 * indistinguishable without it, and the caller has to be told which rule they
 * hit. Never load-bearing — nothing branches on it.
 */
export type MarkerOpError = {
  ok: false;
  code: SyncErrorCode;
  detail?: string;
  /**
   * Which internal check failed, on a `server_error` only (#1490). For the
   * host's log and diagnostics record; never sent to a caller.
   */
  cause?: string;
};

/** Caps on a question's `payload.options`; defined in question-limits.ts (#1011). */
export { QUESTION_OPTIONS_MAX, QUESTION_OPTION_MAX_CHARS };

interface ReAnchorResult {
  offset: number;
  /** True when the quoted prose was absent or comment-only — marker placed at fallback position. */
  orphaned: boolean;
  /** True when the anchor resolved via a partial (eroded) fuzzy match. */
  fuzzy: boolean;
}

/**
 * Compute a re-anchored splice offset for a new marker given the current
 * document content and the client's requested offset.
 *
 * If `quote` is non-empty, `resolveAnchor` is used to find the true tail of
 * the quoted prose (the verbatim passage the user highlighted).  When the
 * anchor resolves to a concrete offset we use that; when it is orphaned (prose
 * absent or comment-only), we fall back to the client-supplied
 * `requestedOffset` clamped to `[0, content.length]`, and set `orphaned:true`.
 *
 * If `quote` is empty or undefined the function returns `requestedOffset`
 * clamped to `[0, content.length]` — no re-anchoring is attempted.
 *
 * patchMarker uses { minSurvivingFraction: 1 } to require an exact match.
 * addMarker deliberately mirrors that policy: a new comment whose quote does
 * not match the freshly-read content is a staleness condition, so the
 * caller MUST see `orphaned:true` rather than silently accepting a fuzzy match.
 *
 * `withinOffset`, when provided, is forwarded to `resolveAnchor` so that when
 * the quote occurs more than once in `content` the occurrence the CLIENT
 * POINTED AT wins, rather than always the last occurrence in the document.
 * See `ResolveAnchorOptions.withinOffset` for the contract: a selection's
 * start, its tail, or any offset inside it all name the same occurrence, so
 * the two web composers (which measure from opposite edges) both resolve
 * correctly. Every anchored marker type passes it — a comment landing on a
 * later copy of the passage the reader actually selected is the same defect as
 * a suggestion doing so, differing only in whether a marker or prose moves
 * (issue #86).
 */
/**
 * A half-open `[start, end)` byte range of the document that a quote search
 * may consider — the SCOPE BOUNDARY for a guest write (ADR-008 §5).
 *
 * Why this exists at all: `resolveAnchor` picks the LAST occurrence of the
 * quote in the whole document. A guest scoped to one section who quotes text
 * that ALSO appears later in the document would otherwise have their comment
 * re-anchored to the out-of-scope copy — the marker lands outside the granted
 * slice even though every offset the client sent was in-scope. Bounding the
 * SEARCH (not merely checking the result afterwards) is what makes the
 * in-scope occurrence win, which is the behaviour the guest actually needs.
 */
export interface SearchWindow {
  start: number;
  end: number;
}

/** `window` clamped to `content`, with `end` never below `start`. */
function clampWindow(content: string, window: SearchWindow): SearchWindow {
  const start = Math.max(0, Math.min(window.start, content.length));
  const end = Math.max(start, Math.min(window.end, content.length));
  return { start, end };
}

/**
 * Re-anchor `quote` considering ONLY `[window.start, window.end)`.
 *
 * The comment regions are derived from the FULL document and then translated
 * into window coordinates rather than recomputed from the substring. That
 * matters: a window whose start falls inside an existing `@draftmesh` marker
 * would, under a substring-local scan, expose that marker's tail as ordinary
 * prose and let a guest anchor onto another comment's body.
 */
function reAnchorWithinWindow(
  content: string,
  quote: string,
  clampedRequestedOffset: number,
  window: SearchWindow,
  withinOffset?: number,
): ReAnchorResult {
  const { start, end } = clampWindow(content, window);
  const sub = content.slice(start, end);
  const regions = findCommentRegions(content)
    .map((region) => ({ start: region.start - start, end: region.end - start }))
    .filter((region) => region.end > 0 && region.start < sub.length);

  // A granted slice can contain the quote twice just as a whole document can,
  // so the occurrence hint matters here too — translated into window-local
  // coordinates, since `sub` is what is being searched. An out-of-window hint
  // clamps to a window edge, which degrades to the pre-hint default rather
  // than resolving somewhere the caller cannot see.
  const localWithin =
    withinOffset === undefined ? undefined : Math.max(0, Math.min(withinOffset - start, sub.length));

  const res = resolveAnchor(sub, quote, regions, { minSurvivingFraction: 1, withinOffset: localWithin });
  if (!res.orphaned && res.offset !== null) {
    return { offset: start + res.offset, orphaned: false, fuzzy: res.fuzzy ?? false };
  }
  // Not present in-window. The caller's requested offset is NOT a safe
  // fallback for a scoped write (it is client-supplied), so callers that pass
  // a window must treat `orphaned` as a denial — see computeAddMarker.
  return { offset: clampedRequestedOffset, orphaned: true, fuzzy: false };
}

/** Where a marker WOULD be spliced, without building or inserting one. */
export interface SplicePlan {
  /** Post re-anchor, structural-safety and own-line normalization. */
  offset: number;
  /** True when the quote did not resolve; `offset` is the clamped request. */
  orphaned: boolean;
  /** Parser-proven list continuation prefix; absent for legacy placement. */
  indent?: string;
  /** No byte/hash/anchor-safe placement exists for an unterminated block. */
  invalid?: boolean;
  /** The quote repeats in the table the marker would follow, so it would bind to another cell (#1172). */
  ambiguousTable?: boolean;
}

/**
 * Public preview of `computeAddMarker`'s offset arithmetic, exported so a
 * caller can VALIDATE a placement before committing to it and be certain the
 * answer matches what the splice will actually do — the two share this code
 * rather than each deriving offsets their own way.
 *
 * Note the asymmetry that makes a window safe here: the quote search is
 * bounded to the window, but structural safety (`safeSpliceOffset`) always
 * runs against the FULL document. Running it on a bare slice would be blind
 * to a fenced code block or GFM table that opened before `window.start`, and
 * the marker could be spliced into the middle of one.
 *
 * EXEMPT: `approval_request` never reaches this anchor arithmetic. It is a
 * doc-level obligation placed at a parser-safe document boundary — there is
 * no selected passage to bound, so a scoped caller cannot express one at all
 * and `computeAddMarker` denies the pairing (`resolution_invalid`) before any
 * offset is computed.
 *
 * A validating caller MUST pass the same `withinOffset` the write will use, or
 * the preview and the splice can pick different occurrences of a repeated quote
 * and the guarantee above quietly stops holding. `computeAddMarker` always
 * passes the client's `anchor.spliceByteOffset`, so a validator that has that
 * offset should pass it here too.
 */
export function planSpliceOffset(
  content: string,
  quote: string,
  requestedOffset: number,
  docPath: string = "",
  /**
   * `markerType` is the type the write will carry: the #465 list walk applies
   * to every type but a suggestion (`walksLists`). Absent — a caller that
   * does not know it — plans the no-walk placement; `computeAddMarker`
   * re-checks its own final offset against any window regardless.
   */
  opts?: { withinOffset?: number; searchWindow?: SearchWindow; markerType?: Annotation["type"] },
): SplicePlan {
  const reAnchored = reAnchorOffset(
    content,
    quote,
    requestedOffset,
    opts?.withinOffset,
    opts?.searchWindow,
  );
  const safe = safeSpliceOffset(
    content,
    reAnchored.offset,
    docFormatForPath(docPath),
    quote,
    opts?.markerType !== undefined && walksLists(opts.markerType),
  );
  return {
    offset: safe.final,
    orphaned: reAnchored.orphaned,
    ...(safe.indent ? { indent: safe.indent } : {}),
    ...(safe.invalid ? { invalid: true } : {}),
    ...(safe.ambiguousTable ? { ambiguousTable: true } : {}),
  };
}

function reAnchorOffset(
  content: string,
  quote: string,
  requestedOffset: number,
  withinOffset?: number,
  searchWindow?: SearchWindow,
): ReAnchorResult {
  const clamped = Math.max(0, Math.min(requestedOffset, content.length));
  if (quote === "" || quote === undefined) {
    return { offset: clamped, orphaned: false, fuzzy: false };
  }
  if (searchWindow !== undefined) {
    return reAnchorWithinWindow(content, quote, clamped, searchWindow, withinOffset);
  }
  const regions = findCommentRegions(content);
  // Require exact match (minSurvivingFraction: 1), mirroring computePatchMarker's policy:
  // a new comment should never be silently relocated to only-partially-matching prose.
  const res = resolveAnchor(content, quote, regions, {
    minSurvivingFraction: 1,
    // resolveAnchor treats `withinOffset: undefined` identically to the key
    // being absent entirely, so this can be a plain conditional value rather
    // than a conditional spread.
    withinOffset:
      withinOffset !== undefined ? Math.max(0, Math.min(withinOffset, content.length)) : undefined,
  });
  if (!res.orphaned && res.offset !== null) {
    return { offset: res.offset, orphaned: false, fuzzy: res.fuzzy ?? false };
  }
  return { offset: clamped, orphaned: true, fuzzy: false };
}

/**
 * Adjust `offset` so the marker lands on its own line in the document — and
 * BETWEEN markdown blocks rather than inside one.
 *
 * HTML-comment markers embedded mid-paragraph confuse renderers and produce
 * jagged inline placeholders.  This function ensures the insertion point is
 * either:
 *   - at the start of the document (offset 0), or
 *   - immediately after a newline character.
 *
 * If the character at `offset` is already a newline (or `offset` is 0), that
 * line boundary is kept.  Otherwise the function walks forward to the next
 * `\n` (end of the current line) so the marker sits at the start of the
 * following line, or `content.length` when there is no subsequent newline
 * (the marker is appended after the last line).
 *
 * Issue #284: own-lining alone is not enough in a hard-wrapped paragraph. The
 * "following line" there is the next line of the SAME paragraph, and `<!--`
 * opens a CommonMark type-2 HTML block, which CAN interrupt a paragraph — so
 * the marker cut the block in half on every surface ("…twenty lines and" /
 * marker / "loses data."), and #254's blanking of the hidden bytes still
 * leaves a blank line, which is still a paragraph break. So when the line the
 * marker would land on CONTINUES the paragraph the anchor sits in, keep
 * walking to the END of that paragraph (`paragraphEnd`), where the marker
 * sits between blocks. The same walk covers a paragraph that BEGINS as a list
 * item (`- an item whose text\nwraps onto a second line`: the marker follows
 * the wrapped item — and, since #465, the rest of its list — rather than
 * splitting its clause) and a
 * blockquote (`> first\n> second`: the marker follows the whole quoted run —
 * a `> <!-- … -->` line is not wanted, and an unquoted marker mid-run would
 * cut the quote in two). A landing line that is blank or opens a block of
 * its own — heading, list item, fence, blockquote, table row, HTML block
 * (including another marker), thematic break — and an anchor line that is
 * neither prose, a list item nor quoted (a heading, a table row; see
 * `isParagraphLine`) keep the byte-identical pre-#284 placement.
 *
 * `quote` guards the walk. A marker persists NO offset — only its quote — and
 * every later re-resolution of a suggestion (`buildReadResult`, the patch
 * path, `decideSuggestion`) disambiguates a repeated quote by proximity to the
 * marker's own position (`nearOffset`: the occurrence whose end is nearest AT
 * OR BEFORE the marker). Walking past a second occurrence of the same quote
 * would silently re-bind the marker to it — the issue #86 defect back from
 * the other side. So the walk is refused when another occurrence of the quote
 * ends inside the span it would skip; that marker keeps the next-line
 * placement (still position-exact, still rendered split — the documented
 * trade-off for a quote that repeats within its own paragraph).
 *
 * Issue #465: "between blocks" is not enough INSIDE a list either — between
 * two items is still inside the list, and a marker line there splits it in
 * two. So a landing line that is still inside a top-level list walks on to
 * the end of the whole list (`enclosingListEnd`), under the same quote guard —
 * but only when `walkLists` (not a suggestion) AND the quote is a whole list
 * item (`quotesWholeListItem`); any other list anchor keeps the pre-#465
 * placement. A marker landing just past a list is then ordered among the
 * marker lines already there by anchor (`inAnchorOrderAfterList`).
 */
function ownLineMarker(
  content: string,
  offset: number,
  quote: string = "",
  walkLists: boolean = false,
): number {
  const clamped = Math.max(0, Math.min(offset, content.length));
  if (clamped === 0) return 0;
  let lineStart: number;
  if (content[clamped - 1] === "\n") {
    // Already at a newline boundary — the current position is own-line.
    lineStart = clamped;
  } else {
    const nextNl = content.indexOf("\n", clamped);
    if (nextNl === -1) {
      // No subsequent newline — append after last line.
      return content.length;
    }
    // Place after the newline so the marker begins a fresh line.
    lineStart = nextNl + 1;
  }

  let landing = lineStart;
  const end = paragraphEnd(content, lineStart);
  if (end !== lineStart) {
    if (quoteEndsBetween(content, quote, lineStart, end)) return lineStart;
    landing = end;
  }
  // Issue #465: the same guard, same trade-off, for the walk out of a list —
  // and ONLY for the block-comment shape (see `quotesWholeListItem`).
  const anchorStart = quoteStartAt(content, clamped, quote);
  if (walkLists && quotesWholeListItem(content, anchorStart, clamped, quote)) {
    const afterList = enclosingListEnd(content, landing);
    if (afterList !== landing && !quoteEndsBetween(content, quote, landing, afterList)) landing = afterList;
  }
  return inAnchorOrderAfterList(content, landing, anchorStart);
}

/**
 * Where the quote that ends at `quoteEnd` starts — `quoteEnd - quote.length`
 * when the bytes there ARE the quote (the re-anchored case), else `quoteEnd`
 * itself (an orphaned request, or an offset structural safety moved).
 */
function quoteStartAt(content: string, quoteEnd: number, quote: string): number {
  const start = quoteEnd - quote.length;
  return quote !== "" && start >= 0 && content.slice(start, quoteEnd) === quote ? start : quoteEnd;
}

/**
 * Issue #465 review: which marker types the list walk may move. Not a
 * suggestion — its quote is what an accept EDITS, so a later item repeating
 * that quote between the item and the marker must never be able to win
 * `nearOffset`; a suggestion keeps the pre-#465 placement whatever its quote.
 * Every other type walks only with the whole-item quote shape
 * (`quotesWholeListItem`).
 */
function walksLists(type: Annotation["type"]): boolean {
  return type !== "suggestion";
}

/** The cap `anchorFromBlockRange` (apps/web annotation-controller.ts) truncates a block quote at. */
const BLOCK_QUOTE_MAX_CHARS = 200;
/** A quote that opens with a list-item marker — the cheap gate before {@link quotesWholeListItem} parses. */
const LIST_ITEM_QUOTE_RE = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

/**
 * Issue #465 review: the list walk is for the BLOCK-COMMENT shape only — a
 * quote that is a whole list item's own source (`anchorFromBlockRange` sends
 * the hovered `li`'s slice from its bullet, trailing whitespace trimmed, cut
 * at {@link BLOCK_QUOTE_MAX_CHARS}; a whole-list quote starts at its first
 * item and qualifies the same way). A sub-item quote ("TBD" inside R2) keeps
 * the pre-#465 placement: walked to the list's end, a later item repeating
 * the quote between R2 and the marker would win `nearOffset` and a suggestion
 * would edit the wrong item. `[start, end)` is the quote's occurrence.
 */
function quotesWholeListItem(content: string, start: number, end: number, quote: string): boolean {
  if (quote === "" || end - start !== quote.length || !LIST_ITEM_QUOTE_RE.test(quote)) return false;
  for (const item of listItemSpans(content)) {
    if (item.start > start) break;
    if (item.start !== start) continue;
    let itemEnd = item.end;
    while (itemEnd > item.start && /\s/.test(content[itemEnd - 1] ?? "")) itemEnd -= 1;
    // A cut quote may run past this item (a whole-LIST block quote starts at
    // its first item and is cut at the cap too) — still the block shape.
    if (end === itemEnd || quote.length >= BLOCK_QUOTE_MAX_CHARS) return true;
  }
  return false;
}

/**
 * Issue #465 review: several markers after one list must stack in ANCHOR
 * order. Every marker placed after a list lands on the same line start, so
 * splicing each new one THERE put the run in reverse insertion order (R3's
 * above R1's) — and numbering sorts by `spliceByteOffset`, so gutter numbers
 * and the Comments list ran out of document order.
 *
 * When `landing` is the line start just past a top-level list and marker
 * envelopes follow it, step over each envelope whose anchor does NOT start
 * after `anchorStart` (resolved exactly as every reader resolves it:
 * `resolveAnchor`, exact, `nearOffset` = the marker's own offset; an envelope
 * with no resolvable anchor is stepped over too), stopping before the first
 * that starts later. Only whole envelope LINES are stepped over, so the
 * splice still lands at a line start with nothing but envelopes skipped — the
 * strip rule gives the original bytes back exactly as before, and no prose
 * moves between the quote and the marker, so `nearOffset` binding is
 * unchanged.
 */
function inAnchorOrderAfterList(content: string, landing: number, anchorStart: number): number {
  if (landing <= 0 || content[landing - 1] !== "\n" || !content.startsWith("<!--", landing)) return landing;
  if (!ROOT_LIST_ITEM_LINE_RE.test(content.slice(0, landing))) return landing;
  let followsList = false;
  for (const block of rootBlockSpans(content)) {
    if (block.start >= landing) break;
    if (block.type !== "list") continue;
    const nl = content.indexOf("\n", block.end);
    if (nl !== -1 && nl + 1 === landing) followsList = true;
  }
  if (!followsList) return landing;

  const byOffset = new Map(parseMarkers(content).annotations.map((a) => [a.spliceByteOffset, a]));
  const regions = findCommentRegions(content);
  let pos = landing;
  while (pos < content.length) {
    const marker = byOffset.get(pos);
    if (marker === undefined) break;
    const close = commentEndAt(content, pos);
    if (close === -1) break;
    const quote = marker.anchor ?? "";
    if (quote !== "") {
      const res = resolveAnchor(content, quote, regions, {
        minSurvivingFraction: 1,
        nearOffset: marker.spliceByteOffset,
      });
      if (!res.orphaned && res.offset !== null && res.offset - quote.length > anchorStart) break;
    }
    if (close === content.length) return close;
    if (content[close] !== "\n") break;
    pos = close + 1;
  }
  return pos;
}

/** A top-level list item's first line — the cheap gate before {@link enclosingListEnd} parses. */
const ROOT_LIST_ITEM_LINE_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/m;

/**
 * Issue #465: when `landing` (a line start) lies INSIDE a top-level list —
 * between two of its items, or between an item and its own nested list or
 * later paragraph — the line start just past that WHOLE list. Otherwise
 * `landing` unchanged.
 *
 * #284 own-lines a marker between blocks, and inside a list "the next line"
 * is the next ITEM. A marker line at column 0 there is not a lazy
 * continuation (an HTML block start never is), so it closes the list: a
 * CommonMark reader sees `list, html, list`, the read surface draws two lists
 * with a gap between R3 and R4, and the gutter badge — positioned at the
 * marker — sits beside R4. The placements that would keep the marker INSIDE
 * the item are all worse: indented to the content column, or glued inline to
 * the end of the item's line, the strip rule (`markerSpans`: envelope plus ONE
 * trailing newline) no longer gives the original bytes back, so merely
 * commenting would move `contentHash` and stale every approval on the
 * document; and at the start of the item's text the envelope would swallow
 * the item in any other renderer (a type-2 HTML block runs to the end of its
 * line). So the marker walks to the end of the list, exactly as #284 walks it
 * to the end of a hard-wrapped paragraph, and every marker consumer re-binds
 * it to its quote by proximity (`resolveAnchor`'s `nearOffset`), guarded by
 * `quoteEndsBetween` in the caller.
 *
 * Only a ROOT-level list: a list inside a blockquote is already carried to
 * the end of the quoted run by `quotedRunEnd`. The boundary is the parser's
 * (`rootBlockSpans`, mdast-util-from-markdown + gfm), never a line-shape guess
 * — a loose list's blank lines, a nested list and an item's indented second
 * paragraph are all "inside" only because the parser says so.
 */
function enclosingListEnd(content: string, landing: number): number {
  if (landing <= 0 || landing >= content.length) return landing;
  if (!ROOT_LIST_ITEM_LINE_RE.test(content.slice(0, landing))) return landing;
  for (const block of rootBlockSpans(content)) {
    if (block.start >= landing) break;
    if (block.type !== "list" || block.end < landing) continue;
    const nl = content.indexOf("\n", block.end);
    return nl === -1 ? content.length : nl + 1;
  }
  return landing;
}

/** The text of the line that starts at `start`, without its newline. */
function lineAt(content: string, start: number): string {
  const nl = content.indexOf("\n", start);
  return content.slice(start, nl === -1 ? content.length : nl);
}

/** The text of the line that ENDS at `lineStart - 1`, or null at the top. */
function lineBefore(content: string, lineStart: number): string | null {
  if (lineStart === 0) return null;
  const prevStart = content.lastIndexOf("\n", lineStart - 2) + 1;
  return content.slice(prevStart, lineStart - 1);
}

/**
 * A line that opens a markdown block of its own, so a marker placed just
 * before it sits between blocks. Deliberately BROADER than "can interrupt a
 * paragraph" (an ordered item not numbered 1 cannot): every doubtful line
 * stops the walk and keeps the pre-#284 placement, because a walk that stops
 * short only leaves the old split behind, while one that runs long could
 * carry the marker into the next block. The `<` alternative is what stops the
 * walk at a marker already in the paragraph; the table test lives in
 * `isParagraphLine` as the `|` rule `resolveTableSafeOffset` uses. An
 * indented line is here too, but `paragraphEnd` walks over one that FOLLOWS
 * prose — indented code cannot interrupt a paragraph, so that line is the
 * paragraph's own continuation (`INDENTED_LINE_RE`).
 */
const BLOCK_START_RE =
  /^(?: {0,3}(?:#{1,6}(?:\s|$)|```|~~~|>|<|(?:[-*+]|\d{1,9}[.)])(?:\s|$)|(?:[-*_]\s*){3,}$)| {4}|\t)/;
/** A setext underline belongs to the paragraph above it and closes it AS a heading. */
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+) *$/;
/** A list item's first line: the paragraph it opens may hard-wrap onto lazy lines. */
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
/** A blockquote line; `quotedText` is what it quotes. */
const QUOTE_LINE_RE = /^ {0,3}>/;
const QUOTE_PREFIX_RE = /^ {0,3}> ?/;
const INDENTED_LINE_RE = /^(?: {4}|\t)/;

function isParagraphLine(line: string): boolean {
  return (
    line.trim() !== "" &&
    !BLOCK_START_RE.test(line) &&
    !SETEXT_UNDERLINE_RE.test(line) &&
    !line.includes("|")
  );
}

/**
 * A line that CONTINUES an open paragraph: prose, or an indented line (which
 * cannot interrupt a paragraph, so it is continuation text, not code). The
 * `|` rule still stops the walk — `resolveTableSafeOffset` reads any such line
 * as a table row, and the two must agree.
 */
function continuesParagraph(line: string): boolean {
  return isParagraphLine(line) || (INDENTED_LINE_RE.test(line) && line.trim() !== "" && !line.includes("|"));
}

function quotedText(line: string): string {
  return line.replace(QUOTE_PREFIX_RE, "");
}

/**
 * If the line at `lineStart` continues the block the previous line belongs to
 * — a paragraph, the paragraph a list item opens, or a blockquote — the
 * offset just past that block's last line (newline included, so the result is
 * again a line start — or `content.length`). Otherwise `lineStart` unchanged:
 * the position is already a block boundary.
 */
function paragraphEnd(content: string, lineStart: number): number {
  const prev = lineBefore(content, lineStart);
  if (prev === null) return lineStart;
  if (QUOTE_LINE_RE.test(prev)) return quotedRunEnd(content, lineStart, prev);
  const inListItem = LIST_ITEM_RE.test(prev);
  if (!inListItem && !isParagraphLine(prev)) return lineStart;
  let pos = lineStart;
  while (pos < content.length) {
    const line = lineAt(content, pos);
    const next = Math.min(pos + line.length + 1, content.length);
    if (SETEXT_UNDERLINE_RE.test(line)) {
      // "Title\n---": splicing between the two would turn a heading into a
      // paragraph and a rule, so the underline is walked over, then stop.
      // After a list item the same bytes are a thematic break that closes
      // the list (a lazy line cannot be an underline) — stop short instead.
      if (inListItem) break;
      return next;
    }
    if (!continuesParagraph(line)) break;
    pos = next;
  }
  return pos;
}

/**
 * The end of the quoted run `prev` belongs to: every following `>` line, plus
 * a plain prose line that lazily continues a quoted PARAGRAPH (`> a\nb`). A
 * `>` line quoting a non-paragraph (`>`, `> # h`, `> - item`) ends the lazy
 * privilege, so the walk never carries the marker past a paragraph that only
 * looks quoted. Stops at a blank line or any unquoted block start.
 */
function quotedRunEnd(content: string, lineStart: number, prev: string): number {
  let inQuotedParagraph = isParagraphLine(quotedText(prev));
  let pos = lineStart;
  while (pos < content.length) {
    const line = lineAt(content, pos);
    if (QUOTE_LINE_RE.test(line)) {
      inQuotedParagraph = isParagraphLine(quotedText(line));
    } else if (!(inQuotedParagraph && isParagraphLine(line))) {
      break;
    }
    pos = Math.min(pos + line.length + 1, content.length);
  }
  return pos;
}

/** True when some occurrence of `quote` ends inside `(from, to]`. */
function quoteEndsBetween(content: string, quote: string, from: number, to: number): boolean {
  if (quote === "") return false;
  let at = content.indexOf(quote, Math.max(0, from - quote.length + 1));
  while (at !== -1) {
    const end = at + quote.length;
    if (end > to) return false;
    if (end > from) return true;
    at = content.indexOf(quote, at + 1);
  }
  return false;
}

interface SafeSpliceOffset {
  /**
   * The offset after format-structural safety but BEFORE own-line
   * normalization — the value the `marker.splice.relocated` metric compares
   * against, so ordinary own-lining never inflates the counter.
   */
  structural: number;
  /** The offset to splice at: on its own line AND outside every unsafe zone. */
  final: number;
  indent?: string;
  invalid?: boolean;
  /** See {@link ambiguousTablePlacement}. */
  ambiguousTable?: boolean;
}

/**
 * #1172 (spec table-editing-and-row-anchors D4): would a marker spliced at
 * `final` bind to a different occurrence of `quote` than the one ending at
 * `reanchored`? Two ways, each a real misbind:
 *
 * - `final` directly follows a table in which the quote occurs more than
 *   once. That is the read and Accept rule (`isAmbiguousTableQuote`), so a
 *   marker create allows is never stale on the read that follows it.
 * - The quote ends on a table row and another copy ends between it and
 *   `final`. The paragraph walk has the same guard (`quoteEndsBetween` in
 *   `ownLineMarker`); the table walk had none, so a comment on the first of
 *   two `Yes` cells silently attached to the second.
 *
 * Copies inside comment regions do not count: no resolution can bind there.
 */
function ambiguousTablePlacement(content: string, quote: string, reanchored: number, final: number): boolean {
  if (quote === "") return false;
  const regions = findCommentRegions(content);
  if (isAmbiguousTableQuote(content, quote, final, regions)) return true;
  if (reanchored <= 0 || final <= reanchored || tableSpanAt(content, reanchored - 1, regions) === null) return false;
  const outside = (idx: number) => !regions.some((r) => idx >= r.start && idx < r.end);
  let at = content.indexOf(quote, Math.max(0, reanchored - quote.length + 1));
  while (at !== -1 && at + quote.length <= final) {
    if (at + quote.length > reanchored && outside(at)) return true;
    at = content.indexOf(quote, at + 1);
  }
  return false;
}

/**
 * Compute the structural-safety + own-line splice offset for `format`.
 *
 * The two formats BRANCH rather than compose — the markdown safety rules are
 * actively wrong for HTML. `resolveTableSafeOffset` treats any line containing
 * a `|` as a GFM table row, so a script block full of `||` operators reads as
 * one giant table and the marker gets flung to the end of it; and
 * `markdownSafeOffset` knows nothing about tags, scripts or attribute values.
 *
 * - **markdown** — markdown-structural safety, then the full-table-block walk,
 *   then own-line (which, since #284, also carries the marker to the end of
 *   a hard-wrapped paragraph — `quote` is what lets it do so safely).
 * - **html** — `htmlSafeOffset` only, and NO `ownLineMarker` step.
 *   `ownLineMarker` MOVES an offset forward to the next line start, which is
 *   actively harmful here: `htmlSafeOffset` returns *region boundaries*, which
 *   are usually mid-line, and in ordinary pretty-printed HTML almost every
 *   line starts with a tag — so the walk lands back inside an unsafe region,
 *   and nudging out then re-own-lining just repeats until the marker reaches
 *   end-of-document (verified: a 128-byte pretty-printed page marches every
 *   marker to EOF). Skipping it costs nothing, because `padMarkerForSplice`
 *   already gives the marker its own line by ADDING newlines on either side —
 *   an option Markdown does not have (a newline mid-paragraph is meaningful
 *   there, which is why `ownLineMarker` relocates instead), but which is free
 *   in whitespace-insensitive HTML. The one element where added newlines would
 *   be visible, `<pre>`, is already an unsafe region `htmlSafeOffset` excludes.
 */
function safeSpliceOffset(
  content: string,
  offset: number,
  format: DocFormat,
  quote: string = "",
  /** Issue #465: may a whole-list-item quote walk to the list's end? See {@link walksLists}. */
  walkLists: boolean = false,
): SafeSpliceOffset {
  if (format !== "html") {
    const safe = markdownSafeSpliceOffset(content, offset, quote, walkLists);
    return ambiguousTablePlacement(content, quote, offset, safe.final) ? { ...safe, ambiguousTable: true } : safe;
  }

  const structural = htmlSafeOffset(content, offset);
  return { structural, final: structural };
}

/** The line-shape safe offset list placement starts from. */
function structuralOffset(content: string, offset: number): number {
  return resolveTableSafeOffset(content, markdownSafeOffset(content, offset));
}

/**
 * #1642: what `computeAddMarker` will ask `listMarkerPlacement` for when it
 * places `input` in `content` — the same re-anchor and the same structural
 * offset — so the async write path can have the parses placement needs done
 * on the worker first (`warmPlacementOutline`). Null when placement will not
 * ask: an HTML document, or in-item markers rolled back.
 */
export function listPlacementQuery(
  content: string,
  input: Pick<AddMarkerBody, "anchor">,
  docPath: string,
  searchWindow?: SearchWindow
): { end: number; quote: string } | null {
  if (docFormatForPath(docPath) === "html" || !supportsMarkers(docFormatForPath(docPath)) || !inItemMarkersEnabled()) return null;
  const rawOffset = input.anchor.spliceByteOffset;
  const reanchored = reAnchorOffset(content, input.anchor.quote, rawOffset, rawOffset, searchWindow).offset;
  return { end: structuralOffset(content, reanchored), quote: input.anchor.quote };
}

function markdownSafeSpliceOffset(content: string, offset: number, quote: string, walkLists: boolean): SafeSpliceOffset {
  const structural = structuralOffset(content, offset);
  if (inItemMarkersEnabled()) {
    // #1642: outlines the async write path parsed on the worker, if any.
    const list = listMarkerPlacement(content, structural, quote, placementOutlineFor);
    if (list !== null) return { structural, final: list.offset, indent: list.indent };
  }
  const final = ownLineMarker(content, structural, quote, walkLists);
  if (final === content.length && content !== "" && !content.endsWith("\n")) {
    // Preserve an unterminated document without gluing HTML into its last
    // line or manufacturing a prose newline. The existing boundary before
    // its final root block is safe only when it still binds this occurrence.
    const blocks = rootBlockSpans(content);
    const last = blocks[blocks.length - 1];
    if (last !== undefined) {
      const prefix = renderedMarkdownPrefix(content);
      const before = Math.max(prefix.bomEnd, content.lastIndexOf("\n", last.start - 1) + 1);
      const marker = '<!-- @draftmesh{"type":"comment","id":"eof-probe","author":"probe","payload":{"text":"probe"}} -->';
      const trial = content.slice(0, before) + marker + "\n" + content.slice(before);
      const resolved = quote === "" ? null : resolveAnchor(trial, quote, findCommentRegions(trial), { minSurvivingFraction: 1, nearOffset: before });
      const expected = offset + (offset >= before ? marker.length + 1 : 0);
      if (isStandaloneRootHtmlMarker(trial, before, marker) && (quote === "" || (!resolved?.orphaned && resolved?.offset === expected))) {
        return { structural, final: before };
      }
    }
    return { structural, final, invalid: true };
  }
  return { structural, final };
}

/**
 * Wrap a serialized marker with the newline padding that gives it its own
 * line on BOTH sides. A trailing newline prevents gluing to the following
 * line; a leading newline prevents gluing to the preceding line when the
 * offset lands at EOF of a document with no final newline (ownLineMarker
 * returns content.length there, where the trailing guard is disabled).
 *
 * AT-64: when the offset lands INSIDE a pre-existing blank-line gap (both the
 * char before and the char after are already "\n" — i.e. ownLineMarker walked
 * the anchor forward into the "\n\n" that separates two paragraphs), neither
 * side needs a padding newline by the naive rule below, so the marker is
 * spliced in without adding any bytes of its own. That is ambiguous on
 * removal: removeMarkerSpan sees "\n<marker>\n" and cannot tell those two
 * newlines apart from a marker that DID add both of its own (the case of a
 * marker parked before a block start) — so it strips the trailing one, which
 * here is the paragraph separator itself, silently merging the two
 * paragraphs. Forcing a trailing newline in this specific case gives the
 * marker a byte of its own padding to give back: on removal, exactly one of
 * the two now-trailing newlines is trimmed (the one the marker added) and the
 * original "\n\n" gap survives intact. See markers-sequential.test.ts /
 * suggestion-decide.test.ts for the accept-two-adjacent-per-block-deletes
 * regression this fixes.
 *
 * Since #284 this is the EVERYDAY shape, not a corner: a marker anchored
 * anywhere in a hard-wrapped paragraph is walked to the paragraph's end, so
 * it lands in the "\n\n" before the next block whenever there is one. The
 * round trip is unchanged — "A\nB\n\nC" gains `<m>\n` at the gap and
 * `removeMarkerSpan` gives exactly that byte back (pinned in
 * marker-ops-paragraph-boundary.test.ts).
 *
 * Unterminated Markdown is planned before its final root block only when
 * parser and occurrence checks prove that boundary safe. This helper must
 * preserve that exact insertion shape; it never glues a Markdown marker to
 * an unterminated prose line. HTML retains its existing whitespace padding.
 */
export function padMarkerForSplice(content: string, marker: string, offset: number, indent: string = ""): string {
  if (indent !== "") return `${indent}${marker}\n`;
  // A BOM prefixes the document's first line; it is not prose requiring a
  // leading separator. The safe-boundary plan can insert immediately after it.
  if (offset === 1 && content.charCodeAt(0) === 0xfeff) return `${marker}\n`;
  // Issue #738 D8: at the EOF of an empty or newline-terminated file the
  // marker takes its own line AND keeps the file's final newline ("A\n" →
  // "A\n<m>\n"). The strip (span + one trailing "\n") gives back "A\n", so
  // contentHash does not move, and removeMarkerSpan returns "A\n" exactly.
  // Before, the marker was appended bare ("A\n<m>"), which left the file
  // without a final newline; such a file heals on its next patch, since
  // removal gives "A\n" and the re-splice lands here.
  if (offset >= content.length && (content === "" || content.endsWith("\n"))) return `${marker}\n`;
  const charAfter = content[offset];
  const charBefore = offset > 0 ? content[offset - 1] : undefined;
  const sandwichedInBlankLineGap = charBefore === "\n" && charAfter === "\n";
  const needsTrailingNewline = (offset !== content.length && charAfter !== "\n") || sandwichedInBlankLineGap;
  const needsLeadingNewline = offset > 0 && charBefore !== "\n";
  return `${needsLeadingNewline ? "\n" : ""}${marker}${needsTrailingNewline ? "\n" : ""}`;
}

/**
 * Whether the marker at `offset` is its own top-level HTML block in the
 * Markdown tree. `parseMarkers` deliberately recognizes envelopes even when
 * they are inside code or inline prose, so it cannot establish render safety;
 * the renderer-facing root parse can.
 */
function isStandaloneRootHtmlMarker(content: string, offset: number, marker: string): boolean {
  return rootBlockSpans(content).some(
    (block) => block.type === "html" && block.start === offset && block.end === offset + marker.length
  );
}

/**
 * Place a document-level sign-off marker without changing the strip/hash
 * contract.
 *
 * Markdown EOF is safe only when the parser sees the appended envelope as a
 * standalone top-level HTML node. An open fence, escaped line break, or other
 * unfinished block can absorb an EOF comment even though the byte scanner
 * still calls it a marker. In that case — and for every file with no final
 * newline — insert immediately before the last parser-derived root block.
 * The block's reported start may follow up to three indentation spaces, so
 * rewind to its existing column-zero line start. Inserting `marker + LF`
 * there makes the marker removable under the existing span rule and leaves
 * every original byte untouched.
 *
 * HTML keeps its established append behavior; HTML comments have different
 * structural rules and #831 is specifically the Markdown parser boundary.
 */
function placeDocumentLevelMarker(
  content: string,
  marker: string,
  format: DocFormat,
): { ok: true; newContent: string } | MarkerOpError {
  if (format === "html") {
    const unclosed = unclosedCommentRefusal(content, content.length);
    if (unclosed !== null) return unclosed;
    return {
      ok: true,
      newContent:
        content === "" || content.endsWith("\n") ? `${content}${marker}\n` : `${content}${marker}`,
    };
  }

  if (content === "" || content.endsWith("\n")) {
    const appended = `${content}${marker}\n`;
    if (isStandaloneRootHtmlMarker(appended, content.length, marker)) {
      return unclosedCommentRefusal(content, content.length) ?? { ok: true, newContent: appended };
    }
  }

  const prefix = renderedMarkdownPrefix(content);
  const frontmatterEnd = prefix.frontmatterEnd;
  if (!content.endsWith("\n") && frontmatterEnd === content.length) {
    return {
      ok: false,
      code: "bad_request",
      detail:
        "Add a final newline after the closing frontmatter fence before recording an approval or approval request.",
    };
  }

  const blocks = rootBlockSpans(content);
  const last = blocks[blocks.length - 1];
  let offset: number;
  if (last !== undefined) {
    const lineStart = content.lastIndexOf("\n", Math.max(0, last.start - 1)) + 1;
    offset = Math.max(prefix.bomEnd, lineStart);
  } else if (frontmatterEnd !== undefined) {
    // A frontmatter-only parse can still have an existing whitespace line
    // after the fence. Put the marker on that line boundary; offset zero
    // would make the YAML fence cease to be document frontmatter.
    offset = frontmatterEnd + (content.startsWith("\r\n", frontmatterEnd) ? 2 : 1);
  } else {
    offset = prefix.bomEnd;
  }
  const unclosed = unclosedCommentRefusal(content, offset);
  if (unclosed !== null) return unclosed;
  const placed = `${content.slice(0, offset)}${marker}\n${content.slice(offset)}`;

  // This should follow from using a parser-derived root boundary. Keep the
  // assertion here because a parser upgrade that changes node positioning
  // must fail closed instead of writing another invisible approval.
  if (!isStandaloneRootHtmlMarker(placed, offset, marker)) {
    increment("docs.approvals.placement_failed");
    return { ok: false, code: "server_error", cause: "docs.approvals.placement_failed" };
  }
  return { ok: true, newContent: placed };
}

// ---------------------------------------------------------------------------
// addMarker
// ---------------------------------------------------------------------------

export type AddMarkerCompute =
  | {
      ok: true;
      newContent: string;
      /** The created annotation as it parses back out of newContent, `orphaned` stamped (response-only) when re-anchoring fell back. */
      marker: Annotation;
      orphaned: boolean;
    }
  | MarkerOpError;

/**
 * Issue #1241: refuse a splice the parser could not read back. Past an
 * unclosed `<!--` the new marker's `-->` would close that comment instead, so
 * the write was answered `server_error` after the re-parse missed it. Named
 * here, with the line, so the author can close or remove the stray `<!--`.
 * A section-scoped write gets no line: the stray may sit outside its slice.
 */
function unclosedCommentRefusal(content: string, offset: number, scoped = false): MarkerOpError | null {
  const open = unclosedCommentStart(content);
  if (open < 0 || offset <= open) return null;
  const where = scoped ? "This document" : `Line ${content.slice(0, open).split("\n").length}`;
  return {
    ok: false,
    code: "bad_request",
    detail:
      `${where} has a \`<!--\` with no closing \`-->\` (it can be inside a code span). ` +
      "DraftMesh stores comments, questions and sign-offs as HTML comments, so one placed after it would be swallowed. " +
      "Close it with `-->` or remove it, then try again.",
  };
}

export {
  AGENT_SIGNOFF_ADDRESSEE_DETAIL,
  ANCHOR_QUOTE_NOT_FOUND_DETAIL,
  REQUIRES_ADDRESSEE_DETAIL,
  REQUIRES_HUMAN_AGENT_DETAIL,
  REQUIRES_INVALID_DETAIL,
  REQUIRES_WRONG_TYPE_DETAIL,
};

/**
 * Does this addressee name an agent, as far as the marker bytes and the
 * writer's own stamp can tell? Pure — the kind hint, a non-human id namespace
 * (`agent-…`, `apitoken-…`), or an agent writer addressing ITSELF.
 *
 * Phase 4: no longer a refusal on its own (#1170 lifted — a person or an agent
 * may be asked to sign off). Used ONLY by {@link checkRequirementShape}.
 */
export function addresseeLooksLikeAgent(
  assignedTo: { principalId?: string; principalKind?: string },
  writer: { principalId?: string; principalKind: string }
): boolean {
  if (assignedTo.principalKind === "agent") return true;
  const id = assignedTo.principalId;
  if (id === undefined || id === "") return false;
  if (isNonHumanStampId(id)) return true;
  return writer.principalKind === "agent" && writer.principalId === id;
}

/**
 * Phase 4: the SHAPE rules for a marker's `requires` on the interactive write
 * paths (addMarker, patchMarker). Who may raise or lower it is the policy
 * decorator's call, not this function's. Never run on `save_doc`, sync or
 * hand-authored markers: the parser fails closed on those instead.
 */
export function checkRequirementShape(
  type: MarkerType,
  requires: unknown,
  assignedTo: PrincipalRef | undefined,
  writer: { principalId?: string; principalKind: string }
): { ok: true; requires: MarkerRequirement | undefined } | { ok: false; detail: string } {
  if (requires === undefined) return { ok: true, requires: undefined };
  if (!markerTypeTakesRequirement(type)) return { ok: false, detail: REQUIRES_WRONG_TYPE_DETAIL };
  if (!isMarkerRequirement(requires)) return { ok: false, detail: REQUIRES_INVALID_DETAIL };
  if (requires === "addressee") {
    const id = assignedTo?.principalId;
    if (assignedTo === undefined || id === undefined || id.trim() === "" || addresseeLooksLikeAgent(assignedTo, writer)) {
      return { ok: false, detail: REQUIRES_ADDRESSEE_DETAIL };
    }
    return { ok: true, requires };
  }
  if (assignedTo !== undefined && addresseeLooksLikeAgent(assignedTo, writer)) {
    return { ok: false, detail: REQUIRES_HUMAN_AGENT_DETAIL };
  }
  return { ok: true, requires };
}

/**
 * Phase 4: set `key` on a raw envelope in the serializer's key order — in place
 * when it is already there, else immediately before `before` (or last when
 * `before` is absent), so a patched envelope reads the same as a fresh one.
 */
function setEnvelopeKeyBefore(
  envelope: Record<string, unknown>,
  key: string,
  value: unknown,
  before: string
): void {
  if (Object.prototype.hasOwnProperty.call(envelope, key) || !Object.prototype.hasOwnProperty.call(envelope, before)) {
    envelope[key] = value;
    return;
  }
  const entries = Object.entries(envelope);
  for (const k of Object.keys(envelope)) delete envelope[k];
  for (const [k, v] of entries) {
    if (k === before) envelope[key] = value;
    envelope[k] = v;
  }
}

/** The validate → build → serialize → splice → re-parse half of addMarker. */
/**
 * #741 D13: the host-owned context stamp for a comment or question at `marker`
 * in `content` — the block hash of its anchor and the version it was written
 * on — or null when there is neither (no quote to measure and no version).
 * Shared by the add path and the reply re-stamp, so both measure one way.
 */
function threadContextStamp(content: string, marker: Annotation, versionId: string): ThreadContextStamp | null {
  const blockHash = anchoredBlockHash(content, marker);
  if (blockHash === null) return null;
  return { ...(versionId !== "" ? { versionId } : {}), blockHash };
}

/** `payload` without the two host-owned context keys (#741 D13). */
function withoutContextStamp(payload: MarkerPayload): MarkerPayload {
  const { versionId: _v, blockHash: _b, ...rest } = payload as unknown as Record<string, unknown>;
  return rest as unknown as MarkerPayload;
}

/** Just the context stamp a stored payload carries (#741 D13). */
function contextStampOf(payload: MarkerPayload): ThreadContextStamp {
  const { versionId, blockHash } = payload as ThreadContextStamp;
  return {
    ...(versionId !== undefined ? { versionId } : {}),
    ...(blockHash !== undefined ? { blockHash } : {}),
  };
}

export function computeAddMarker(
  content: string,
  input: AddMarkerBody,
  stamp: AuthorStamp,
  /**
   * The document's workspace-relative path, used ONLY to pick the
   * splice-offset safety rules (`docFormatForPath`). Optional and defaulting
   * to markdown so pre-HTML callers and tests keep working unchanged.
   */
  docPath: string = "",
  /**
   * SCOPE BOUNDARY for a guest write (ADR-008 §5). Absent — every existing
   * caller — leaves behaviour byte-identical. When present:
   *   - the quote is searched ONLY inside the window, so an in-scope
   *     occurrence beats an out-of-scope one;
   *   - a quote that does not resolve in-window is a REJECTION, never the
   *     usual "place it at the client's requested offset, flagged orphaned"
   *     fallback (that offset is untrusted on this path);
   *   - the final splice offset is re-checked against the window, because
   *     `safeSpliceOffset`/`ownLineMarker` can legitimately move it.
   * Both rejections are `resolution_invalid`, which the guest surface maps to
   * its no-leak 404 rather than surfacing as a distinct oracle.
   *
   * `docVersionId` (issue #206) is THIS DOCUMENT'S OWN latest version, which
   * only the host can resolve (`latestVersionOf`). An `approval_request`
   * records it so a client can number the ask against per-document history;
   * see the pin below. Absent — every pre-#206 caller and every non-request
   * type — leaves behaviour byte-identical.
   */
  opts?: { searchWindow?: SearchWindow; docVersionId?: string }
): AddMarkerCompute {
  if (!supportsMarkers(docFormatForPath(docPath))) {
    return { ok: false, code: "unsupported_format" };
  }

  // Validate comment text is non-empty
  if (input.type === "comment") {
    const commentPayload = input.payload as CommentPayload;
    if (commentPayload.text.trim() === "") {
      return { ok: false, code: "bad_request" };
    }
  }

  // A question must be answerable (issue #250, spec D1). An empty prompt is an
  // ask nobody can act on — writable until now — and the choice caps the
  // composer applies belong here too, or MCP and raw HTTP simply get round
  // them. Blanks are DROPPED and duplicates COLLAPSED before the count is
  // tested, so a nine-line Choices box with one blank line passes rather than
  // failing on a line the author cannot see.
  let questionPayload: QuestionPayload | null = null;
  if (input.type === "question") {
    const asked = input.payload as QuestionPayload;
    if (typeof asked.prompt !== "string" || asked.prompt.trim() === "") {
      return { ok: false, code: "bad_request" };
    }
    let options: string[] | null = null;
    if (asked.options !== undefined) {
      if (!Array.isArray(asked.options)) return { ok: false, code: "bad_request" };
      const kept: string[] = [];
      for (const raw of asked.options) {
        const option = typeof raw === "string" ? raw.trim() : "";
        if (option === "") continue;
        if (option.length > QUESTION_OPTION_MAX_CHARS) return { ok: false, code: "bad_request" };
        if (!kept.includes(option)) kept.push(option);
      }
      if (kept.length > QUESTION_OPTIONS_MAX) return { ok: false, code: "bad_request" };
      options = kept;
    }
    // The prompt is stored UNTRIMMED, exactly as a comment's text is: the
    // trim is the emptiness test, not a rewrite of what somebody wrote.
    questionPayload = {
      prompt: asked.prompt,
      ...(options !== null && options.length > 0 ? { options } : {}),
      ...(asked.kind !== undefined ? { kind: asked.kind } : {}),
    };
  }

  // Strict suggestion semantics (HTTP add path only — file-parsing leniency
  // in contracts is untouched). A suggestion must carry enough information to
  // later be applied by decideSuggestion: replace/delete need a quoted anchor
  // to splice against; replace needs a replacement STRING (may be empty — an
  // explicit empty-string replacement means "replace with nothing", which is
  // valid input here); insert needs a NON-EMPTY replacement string (an empty
  // insert would be a silent no-op). This is the same rule decideSuggestion
  // enforces at apply time (see suggestionReplacementIsValid) — applied here
  // too so malformed suggestions are rejected at add time, not just accept time.
  if (input.type === "suggestion") {
    const suggestionPayload = input.payload as SuggestionPayload;
    if (!suggestionReplacementIsValid(suggestionPayload)) {
      return { ok: false, code: "bad_request" };
    }
    if ((suggestionPayload.op === "replace" || suggestionPayload.op === "delete") && input.anchor.quote === "") {
      return { ok: false, code: "bad_request" };
    }
  }

  // An approval_request is an obligation over the WHOLE document, not a write
  // into a section of it.
  const isApprovalRequest = input.type === "approval_request";
  if (isApprovalRequest) {
    // A scoped caller holds one slice; the ask it would be recording binds the
    // rest of the document too, so the pairing is denied outright rather than
    // narrowed. `resolution_invalid` matches the window rejections below, which
    // the guest surface maps to its no-leak 404.
    if (opts?.searchWindow !== undefined) {
      return { ok: false, code: "resolution_invalid" };
    }
    // A request nobody can answer is not a request: the assignee IS the ask,
    // and `computeApproval` resolves by matching it.
    if (input.assignedTo === undefined) {
      return { ok: false, code: "bad_request" };
    }
    // Phase 4: an agent addressee is accepted (#1170 lifted). Whether a
    // PERSON must decide is the marker's `requires`, checked below.
    // Issue #469: a due date must be a real calendar day. The HTTP door has
    // already run `tryParseMarkerEnvelope`; a host-side caller (the MCP
    // surface builds its body directly) has not, and a marker written with a
    // malformed date would degrade to prose on the very next read.
    const requestedDue = (input.payload as ApprovalRequestPayload).dueDate;
    if (requestedDue !== undefined && !isCalendarDate(requestedDue)) {
      return { ok: false, code: "bad_request" };
    }
  }

  // Phase 4: `requires` — shape only; raising/lowering is the policy
  // decorator's decision.
  const requirement = checkRequirementShape(input.type, input.requires, input.assignedTo, stamp.marker);
  if (!requirement.ok) {
    return { ok: false, code: "bad_request", detail: requirement.detail };
  }

  // The pin a request records: the prose as it stands right now. A client-sent
  // contentHash/versionId is DISCARDED, not rejected — the same
  // ignore-don't-reject rule the approval path applies to a client-supplied
  // author (D5, see computeApproval), so no caller can pin an obligation to
  // prose nobody actually saw. Held as a value because belt 2 below asserts
  // this same write did not move it.
  const requestHash = isApprovalRequest ? contentHash(content) : null;
  // An empty `docVersionId` is treated as absent, exactly like an omitted one:
  // hosts pass through whatever their lookup returned, and "" is the shape a
  // failed/unavailable lookup can arrive in.
  const pinnedVersionId =
    opts?.docVersionId !== undefined && opts.docVersionId !== ""
      ? opts.docVersionId
      : input.baseVersionId;
  // #741 D13: a comment's payload is rebuilt from its one client field, so a
  // client-sent `versionId`/`blockHash` is discarded like a request's pin. The
  // question payload above is already rebuilt field by field.
  let payload: MarkerPayload =
    questionPayload ??
    (input.type === "comment" ? { text: (input.payload as CommentPayload).text } : input.payload);
  if (requestHash !== null) {
    const requested = input.payload as ApprovalRequestPayload;
    payload = {
      contentHash: requestHash,
      // audit only — never used for staleness, same rule as ApprovalPayload.
      //
      // THE DOCUMENT'S OWN LATEST VERSION when the host could resolve one
      // (issue #206), so a client can find this pin in the per-document
      // history it numbers against; the base is the fallback, and it is a
      // workspace-global HEAD that frequently names a commit which touched
      // some other document — absent from this document's history, hence a
      // silently dropped ordinal.
      ...(pinnedVersionId !== "" ? { versionId: pinnedVersionId } : {}),
      ...(requested.note !== undefined && requested.note !== "" ? { note: requested.note } : {}),
      // Issue #469: the requester's due date is theirs to set, unlike the pin
      // above — carried through as given (validated at the top of this
      // function).
      ...(requested.dueDate !== undefined ? { dueDate: requested.dueDate } : {}),
    };
  }

  const id = `c-${ulid()}`;
  const annotation: Annotation = {
    type: input.type,
    id,
    author: stamp.marker.author,
    ...(stamp.marker.principalId !== undefined ? { principalId: stamp.marker.principalId } : {}),
    ...(stamp.marker.principalKind !== undefined ? { principalKind: stamp.marker.principalKind } : {}),
    ...(stamp.marker.onBehalfOf !== undefined ? { onBehalfOf: stamp.marker.onBehalfOf } : {}),
    // A request carries NO anchor: it is about the document, and a quote would
    // read as a claim that only that passage needs signing off.
    ...(!isApprovalRequest && input.anchor.quote !== "" ? { anchor: input.anchor.quote } : {}),
    status: "open",
    replies: [],
    payload,
    spliceByteOffset: 0,
    timestamp: new Date().toISOString(),
    ...(input.mentions !== undefined && input.mentions.length > 0 ? { mentions: input.mentions } : {}),
    ...(input.assignedTo !== undefined ? { assignedTo: input.assignedTo } : {}),
    ...(requirement.requires !== undefined ? { requires: requirement.requires } : {}),
  };

  // Serialize (injection guard)
  const ser = serializeMarker(annotation);
  if (!ser.ok) {
    return { ok: false, code: "bad_request" };
  }

  if (requestHash !== null) {
    const placed = placeDocumentLevelMarker(content, ser.marker, docFormatForPath(docPath));
    if (!placed.ok) return placed;
    const appended = placed.newContent;

    // Belt 2, mirroring computeApproval's: recording an obligation is a
    // marker-only op and must not move contentHash. A request born pinned to
    // prose the document no longer has can never be satisfied, so a regression
    // here fails loudly instead of shipping one.
    if (contentHash(appended) !== requestHash) {
      increment("docs.markers.request_hash_drift");
      return { ok: false, code: "server_error", cause: "docs.markers.request_hash_drift" };
    }

    const reparsedRequest = parseMarkers(appended);
    const createdRequest = reparsedRequest.annotations.find((a) => a.id === id);
    if (createdRequest === undefined) {
      increment("docs.markers.add_reparse_miss");
      return { ok: false, code: "server_error", cause: "docs.markers.add_reparse_miss" };
    }
    return { ok: true, newContent: appended, marker: createdRequest, orphaned: false };
  }

  // Compute the safe splice offset:
  //   a) Re-anchor by quote text (find where the quoted passage ends in the doc).
  //   b) Apply format-structural safety and own-line normalization
  //      (markdown: code fences/list prefixes/full table block; html: tags,
  //      attribute values, comments, script/style/pre/textarea/title bodies).
  const rawOffset = input.anchor.spliceByteOffset;
  // Disambiguate duplicate quote occurrences by the client's requested offset,
  // for EVERY anchored type, under the SELECTION convention (the offset points
  // at the passage the author highlighted). Withholding it from comments left
  // them on `resolveAnchor`'s last-occurrence default, so a comment on the
  // first of two identical passages attached to the second — the client sent
  // the right offset and the daemon discarded it (issue #86, defect 2).
  const searchWindow = opts?.searchWindow;
  const reAnchorResult = reAnchorOffset(
    content,
    input.anchor.quote,
    rawOffset,
    rawOffset,
    searchWindow,
  );
  // Issue #1245: a caller that asked for an anchor gets a refusal, not a
  // marker parked at its fallback offset. A scoped write keeps its own
  // no-leak `resolution_invalid` below.
  if (input.requireAnchor === true && searchWindow === undefined && input.anchor.quote !== "" && reAnchorResult.orphaned) {
    increment("docs.markers.anchor_not_found");
    return { ok: false, code: "anchor_not_found", detail: ANCHOR_QUOTE_NOT_FOUND_DETAIL };
  }
  const reanchored = reAnchorResult.offset;
  const safe = safeSpliceOffset(
    content,
    reanchored,
    docFormatForPath(docPath),
    input.anchor.quote,
    walksLists(input.type),
  );
  const finalOffset = safe.final;
  if (safe.invalid) return { ok: false, code: "bad_request", detail: "Add a final newline before annotating this passage; no placement preserves both its bytes and anchor." };
  const unclosed = unclosedCommentRefusal(content, finalOffset, searchWindow !== undefined);
  if (unclosed !== null) return unclosed;
  if (safe.ambiguousTable) {
    increment("docs.markers.ambiguous_table_quote");
    return { ok: false, code: "bad_request", detail: AMBIGUOUS_TABLE_QUOTE_DETAIL };
  }

  if (searchWindow !== undefined) {
    // Fail closed on a scoped write. `orphaned` here means the quote is not in
    // the granted slice at all (it may well be elsewhere in the document —
    // that is precisely the case that must NOT be honoured).
    if (reAnchorResult.orphaned) {
      return { ok: false, code: "resolution_invalid" };
    }
    // The window is inclusive of its END offset for this check: own-lining a
    // quote that ends on the slice's last line walks forward to that line's
    // newline, which IS the slice's end offset. Splicing there puts the marker
    // at the tail of the granted section, still ahead of anything out of
    // scope, so it is in-bounds — one past it is not.
    const bounds = clampWindow(content, searchWindow);
    if (finalOffset < bounds.start || finalOffset > bounds.end) {
      return { ok: false, code: "resolution_invalid" };
    }
  }

  // Increment relocated metric ONLY when a format-structural safety step
  // actually moved the offset past a boundary (markdown: table row, fenced code
  // block, list-item marker prefix; html: tag span, comment, raw-text element)
  // — NOT for ordinary quote re-anchoring and NOT for the ownLineMarker
  // normalization (which always runs and is not structural). Compare
  // `safe.structural` against `reanchored` (post-re-anchor, pre-structural) so
  // the counter reflects genuine zone escapes.
  if (safe.structural !== reanchored) {
    increment("marker.splice.relocated");
  }

  let spliceStr = padMarkerForSplice(content, ser.marker, finalOffset, safe.indent);

  // Splice marker into content
  let newContent = spliceMarker(content, spliceStr, finalOffset);

  // Re-parse to find the annotation with this id
  let reparsed = parseMarkers(newContent);
  let created = reparsed.annotations.find((a) => a.id === id);
  if (created === undefined) {
    increment("docs.markers.add_reparse_miss");
    return { ok: false, code: "server_error", cause: "docs.markers.add_reparse_miss" };
  }

  // #741 D13: stamp a comment or question with the block its anchor sits in.
  // Measured in the bytes just written, by the read path's own rule (the same
  // resolution from the marker's own offset), then the stamped marker replaces
  // the unstamped one at the SAME offset — only the envelope grows, so the read
  // that follows measures exactly what was stamped. A marker-only op, so the
  // belt below asserts contentHash did not move.
  if (
    (input.type === "comment" || input.type === "question") &&
    !reAnchorResult.orphaned &&
    measuresThreadContext(docPath)
  ) {
    const stamp = threadContextStamp(newContent, created, pinnedVersionId);
    if (stamp !== null) {
      const stamped = serializeMarker({ ...annotation, payload: { ...payload, ...stamp } as MarkerPayload });
      if (!stamped.ok) return { ok: false, code: "bad_request" };
      spliceStr = padMarkerForSplice(content, stamped.marker, finalOffset, safe.indent);
      newContent = spliceMarker(content, spliceStr, finalOffset);
      if (contentHash(newContent) !== contentHash(content)) {
        increment("docs.markers.context_stamp_hash_drift");
        return { ok: false, code: "server_error", cause: "docs.markers.context_stamp_hash_drift" };
      }
      reparsed = parseMarkers(newContent);
      created = reparsed.annotations.find((a) => a.id === id);
      if (created === undefined) {
        increment("docs.markers.add_reparse_miss");
        return { ok: false, code: "server_error", cause: "docs.markers.add_reparse_miss" };
      }
    }
  }

  // Propagate orphaned flag (response-only, not serialized into the marker
  // body), mirroring computePatchMarker's behaviour so callers can detect
  // staleness.
  if (reAnchorResult.orphaned) {
    created.orphaned = true;
  }

  return { ok: true, newContent, marker: created, orphaned: reAnchorResult.orphaned };
}

// ---------------------------------------------------------------------------
// In-place marker rewriting
//
// Change a marker by replacing its own envelope bytes where they already sit,
// leaving every surrounding byte alone.
//
// Shared by every PATCH-by-id and the sign-off path that MUST NOT move
// `contentHash`: `computeApproval`'s auto-resolution of the requests a
// decision answers. A patch changes one identified envelope; replacing those
// bytes in place preserves the passage it belongs to, co-located marker order,
// and every byte outside the envelope. For sign-off markers that byte stability
// also keeps their content-hash pins alive.
// ---------------------------------------------------------------------------

/**
 * The span a marker occupies for contentHash, including own-line
 * indentation and one trailing LF. Envelope rewrites use its end while
 * retaining the original indentation; removal uses both boundaries.
 * Null when no `-->` close is found.
 *
 * `removeMarkerSpan` (used by decideSuggestion)
 * only strips the trailing "\n" when the span is ALSO preceded by one — that
 * rule exists so a marker sandwiched between two paragraph-separating blank
 * lines doesn't accidentally merge the paragraphs on removal (see the long
 * comment at padMarkerForSplice). In-place rewrites don't have that
 * paragraph-merge concern, and a *glued* marker (no-final-newline doc, AC2) is
 * exactly the case where the two rules disagree: it isn't preceded by a
 * newline, but IS often followed by one (e.g. addMarker's needsLeadingNewline
 * padding when another marker is appended after it). `removeMarkerSpan`'s rule
 * would then leave that "\n" behind as real prose — a marker-only op that
 * moves contentHash, which is exactly the invariant this feature exists to
 * protect (D2). This helper mirrors the hasher instead, so every span its
 * callers touch — the prior decision dropped outright and every marker
 * rewritten in place — can never drift the hash.
 * Do not change `removeMarkerSpan` itself for its other call sites without
 * confirming they want this rule too.
 */
function approvalMarkerSpan(
  content: string,
  start: number
): { start: number; end: number; consumedNewline: boolean } | null {
  const close = commentEndAt(content, start);
  if (close === -1) return null;
  const consumedNewline = content[close] === "\n";
  return { ...ownLineSpan(content, start, close), consumedNewline };
}

/**
 * One span replacement in the pre-edit coordinates of `content`: drop
 * `[start, end)` and put `replacement` there. `replacement` is "" for a marker
 * dropped outright (the approver's prior decision) and a re-serialized marker
 * for one rewritten in place.
 */
interface MarkerSpanEdit {
  start: number;
  end: number;
  replacement: string;
}

type InPlaceMarkerEdit =
  | { ok: true; end: number; replacement: string }
  | {
      ok: false;
      /** No `-->` close at `start` — parser/content mismatch, a server bug. */
      reason: "span_missing";
    }
  | {
      ok: false;
      /**
       * The bytes at `start` are not a canonical `@draftmesh{…}` envelope, or
       * the rewritten body would contain `-->` and break the comment. Both are
       * the CALLER's problem, not a server fault: a hand-authored or foreign
       * marker, or reply text carrying the close sequence.
       */
      reason: "reserialize_failed";
    };

/**
 * Rewrite the marker at `start` IN PLACE, applying `mutate` to the envelope
 * JSON **as it appears in the document** rather than to the typed `Annotation`
 * the parser produced.
 *
 * Why raw and not `serializeMarker(mutated)`: the typed round-trip is LOSSY.
 * `validatePayload` keeps only the fields it knows, so re-serializing a
 * hand-authored request whose payload carries e.g. `severity` or `policyRef`
 * silently drops them — a marker-only status flip quietly deleting someone
 * else's data. Parsing the envelope back out of its own bytes and setting one
 * key preserves every payload field verbatim, known or not.
 *
 * This does NOT extend to unknown ENVELOPE-level keys: `tryParseMarkerEnvelope`
 * rejects those outright, so such a marker degrades at parse and is never
 * resolvable by id in the first place. That trust-boundary behavior is
 * unchanged. Unknown payload fields already accepted by a type-specific
 * parser survive patches which do not replace the payload.
 *
 * The result is the exact byte range to replace and what to put there: the
 * trailing "\n" is re-emitted iff the span consumed one, so the bytes AROUND
 * the marker are identical to before and `contentHash` cannot move.
 *
 * KEY ORDER: `mutate` setting a key the envelope does not already have appends
 * it at the END of the object (`JSON.stringify` follows insertion order), which
 * can differ from `serializeMarker`'s canonical order — e.g. a first reply on a
 * marker with no `replies` key lands after `payload`. Harmless: the parser is
 * order-insensitive and the hasher strips the whole span either way. Not a bug.
 */
function rewriteMarkerEnvelopeInPlace(
  content: string,
  start: number,
  mutate: (envelope: Record<string, unknown>) => void
): InPlaceMarkerEdit {
  const span = approvalMarkerSpan(content, start);
  if (span === null) return { ok: false, reason: "span_missing" };

  // The `-->` close sits at the end of the span, minus the trailing newline
  // the span may have consumed. Slice out the comment's interior exactly the
  // way parseMarkers does, trim included.
  const close = span.consumedNewline ? span.end - 1 : span.end;
  const inner = content.slice(start + "<!--".length, close - "-->".length).trim();
  if (!inner.startsWith(DRAFTMESH_MARKER_TOKEN)) {
    return { ok: false, reason: "reserialize_failed" };
  }

  let raw: unknown;
  try {
    // The token ends WITH the opening brace, so back up one to re-include it.
    raw = JSON.parse(inner.slice(DRAFTMESH_MARKER_TOKEN.length - 1));
  } catch {
    return { ok: false, reason: "reserialize_failed" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "reserialize_failed" };
  }

  const envelope = raw as Record<string, unknown>;
  mutate(envelope);
  const json = JSON.stringify(envelope);
  // Same injection guard serializeMarker applies: a body containing `-->`
  // would terminate the comment early and corrupt the document. The ORIGINAL
  // bytes cannot contain it (the parser would have closed there), so this only
  // ever fires on something `mutate` introduced — reply text, in practice.
  if (json.includes("-->")) {
    return { ok: false, reason: "reserialize_failed" };
  }

  const marker = `<!-- ${DRAFTMESH_MARKER_TOKEN.slice(0, -1)}${json} -->`;
  return {
    ok: true,
    end: span.end,
    replacement: span.consumedNewline ? `${marker}\n` : marker,
  };
}

/** Whether the accepted marker at `start` is already the canonical envelope. */
function isCanonicalMarkerEnvelope(content: string, start: number): boolean {
  const close = commentEndAt(content, start);
  if (close === -1) return false;
  return content
    .slice(start + "<!--".length, close - "-->".length)
    .trim()
    .startsWith(DRAFTMESH_MARKER_TOKEN);
}

/**
 * The raw JSON object for a reply added in place.
 *
 * It mirrors `serializeReply`'s full shape and key order: id, author,
 * principalId, principalKind, timestamp, text, mentions. Since #1188 every
 * reply a PATCH adds carries an `id` (`r-<ulid>`, the handle Edit and
 * Withdraw target) and a `timestamp` (ISO, "when answered"); the typed arm in
 * `computePatchMarker` stamps the same two fields, so both arms write the
 * same bytes.
 *
 * Kept here rather than reached for in contracts because this is the ONE place
 * that needs a reply as untyped JSON: everywhere else goes through
 * `serializeMarker`, which owns the typed path.
 */
function rawReplyObject(
  stamp: AuthorStamp,
  reply: { text: string; mentions?: PrincipalRef[] },
  meta: NewReplyMeta
): Record<string, unknown> {
  return {
    id: meta.id,
    author: stamp.marker.author,
    ...(stamp.marker.principalId !== undefined ? { principalId: stamp.marker.principalId } : {}),
    ...(stamp.marker.principalKind !== undefined ? { principalKind: stamp.marker.principalKind } : {}),
    ...(stamp.marker.onBehalfOf !== undefined ? { onBehalfOf: rawPrincipalRef(stamp.marker.onBehalfOf) } : {}),
    timestamp: meta.timestamp,
    text: reply.text,
    ...(reply.mentions !== undefined && reply.mentions.length > 0
      ? { mentions: rawMentionRefs(reply.mentions) }
      : {}),
  };
}

/** A reply's mention refs as untyped JSON, in `serializePrincipalRef`'s key order. */
function rawMentionRefs(refs: readonly PrincipalRef[]): Record<string, unknown>[] {
  return refs.map(rawPrincipalRef);
}

/** One principal ref as untyped JSON, in `serializePrincipalRef`'s key order. */
function rawPrincipalRef(ref: PrincipalRef): Record<string, unknown> {
  return {
    name: ref.name,
    ...(ref.principalId !== undefined ? { principalId: ref.principalId } : {}),
    ...(ref.principalKind !== undefined ? { principalKind: ref.principalKind } : {}),
    ...(ref.groupId !== undefined ? { groupId: ref.groupId } : {}),
  };
}

/** The two fields a PATCH stamps on every reply it adds (#1188). */
interface NewReplyMeta {
  id: string;
  timestamp: string;
}

/**
 * The optional seams `computePatchMarker` takes (#1188).
 *
 *   - `aliases`: every OTHER id the host knows the caller by (the cloud's
 *     principal row id beside the WorkOS user id the stamp carries). Read only
 *     by the reply-author gate of `editReply` / `withdrawReply`.
 *   - `now` / `newReplyId`: the clock and the id minter for a new reply, so a
 *     test can pin the exact bytes.
 */
export interface PatchMarkerOptions {
  aliases?: readonly string[];
  now?: () => string;
  newReplyId?: () => string;
}

/** Mentions normalized for an edit's no-op test: absent and empty are the same. */
function mentionsKey(refs: readonly PrincipalRef[] | undefined): string {
  return JSON.stringify(rawMentionRefs(refs ?? []));
}

// ---------------------------------------------------------------------------
// patchMarker
// ---------------------------------------------------------------------------

export type PatchMarkerCompute =
  | {
      ok: true;
      kind: "noop";
      /** The unmodified target — nothing to write; the caller supplies the current versionId. */
      marker: Annotation;
    }
  | {
      ok: true;
      kind: "write";
      newContent: string;
      /** The mutated annotation as it parses back out of newContent, `orphaned` stamped (response-only). */
      marker: Annotation;
      orphaned: boolean;
    }
  | MarkerOpError;

/** The parse → validate → mutate-in-place → re-parse half of patchMarker. */
export function computePatchMarker(
  content: string,
  markerId: string,
  input: PatchMarkerBody,
  stamp: AuthorStamp,
  /**
   * The document's workspace-relative path, used ONLY to pick the
   * splice-offset safety rules (`docFormatForPath`). Optional and defaulting
   * to markdown so pre-HTML callers and tests keep working unchanged.
   */
  docPath: string = "",
  opts?: PatchMarkerOptions
): PatchMarkerCompute {
  if (!supportsMarkers(docFormatForPath(docPath))) {
    return { ok: false, code: "unsupported_format" };
  }

  // #1188: editReply / withdrawReply each stand alone. The wire parser
  // refuses a combination first; this is the same belt for a direct caller.
  const replyOps = (input.editReply !== undefined ? 1 : 0) + (input.withdrawReply !== undefined ? 1 : 0);
  if (
    replyOps > 1 ||
    (replyOps === 1 &&
      (input.addReply !== undefined ||
        input.status !== undefined ||
        input.payload !== undefined ||
        input.assignedTo !== undefined ||
        input.requires !== undefined ||
        input.action !== undefined ||
        input.reason !== undefined))
  ) {
    return {
      ok: false,
      code: "bad_request",
      detail: "editReply and withdrawReply cannot be combined with any other operation",
    };
  }

  // Defensive guard: decide actions (accept/reject) MUST go through
  // decideSuggestion, not patchMarker. The HTTP route already branches on
  // `input.action !== undefined` before choosing which function to call, so
  // this is unreachable via the HTTP route today — but a direct caller that
  // forwards a parsed PatchMarkerBody carrying `action` must not have that
  // intent silently dropped (PatchMarkerBody has no field-level enforcement
  // that action and payload/status/addReply are mutually exclusive at the
  // type level).
  if (input.action !== undefined) {
    return { ok: false, code: "bad_request" };
  }

  // Parse markers and find target
  const parsed = parseMarkers(content);
  const target = parsed.annotations.find((a) => a.id === markerId);
  if (target === undefined) {
    return { ok: false, code: "not_found" };
  }

  // -------------------------------------------------------------------------
  // Sign-off types: what a PATCH may touch, decided from the TARGET's type
  // before any mutation is validated or any byte is computed.
  // -------------------------------------------------------------------------

  // A decision record is IMMUTABLE on this route. It changes exactly one way —
  // POST /approvals, whose latest-wins replacement rewrites the decider's own
  // marker under the hash invariant (D4/D6). Everything a PATCH could do to it
  // is wrong: flipping `status` mislabels a live decision as closed; a
  // `payload` write forges another reviewer's verdict and its content pin; a
  // reply puts commentary in the audit trail.
  if (target.type === "approval") {
    increment("docs.markers.approval_patch_refused");
    return {
      ok: false,
      code: "bad_request",
      detail: "an approval marker is immutable: record a new decision through POST /approvals",
    };
  }

  // A request accepts ONLY a status flip (answer/cancel) and replies. The rest
  // of it is not the caller's to change:
  //
  //   - `payload` is SERVER-STAMPED. It carries the contentHash pin of the
  //     prose the requester actually saw; letting a client rewrite it would
  //     let anyone re-point an obligation at prose nobody reviewed, which is
  //     the exact attack computeAddMarker discards a client-sent pin to
  //     prevent.
  //   - `assignedTo` IS THE ASK. Re-addressing a request in place would
  //     silently hand one person's obligation to another and leave the
  //     original requestee's inbox item quietly gone. Reassignment is cancel
  //     (status → resolved) plus a new request.
  //
  // Refused on PRESENCE, not on difference: the fields are server-owned, so
  // sending one at all is a category error, and an "it happened to match"
  // exemption would make the rule depend on state the caller can't see.
  if (target.type === "approval_request") {
    // #1188: a reply on a sign-off request is part of its record; Edit and
    // Withdraw are offered on comment-family threads only.
    if (input.editReply !== undefined || input.withdrawReply !== undefined) {
      increment("docs.markers.request_patch_refused", {
        field: input.editReply !== undefined ? "editReply" : "withdrawReply",
      });
      return {
        ok: false,
        code: "bad_request",
        detail: "a reply on an approval_request cannot be edited or withdrawn",
      };
    }
    if (input.payload !== undefined) {
      increment("docs.markers.request_patch_refused", { field: "payload" });
      return {
        ok: false,
        code: "bad_request",
        detail: "an approval_request's payload is server-stamped and cannot be patched",
      };
    }
    if (input.assignedTo !== undefined) {
      increment("docs.markers.request_patch_refused", { field: "assignedTo" });
      return {
        ok: false,
        code: "bad_request",
        detail:
          "an approval_request's assignedTo cannot be patched: cancel the request and create a new one",
      };
    }
  }

  // Phase 4: the RESULTING requirement — null lifts, undefined keeps the
  // stored (normalized) value, a value replaces — validated for shape against
  // the resulting addressee whenever this patch names either field. Who may
  // raise or lower it is the policy decorator's call.
  const storedRequirement = normalizeRequirement(target.requires);
  const resultingRequires: unknown =
    input.requires === null ? undefined : input.requires === undefined ? storedRequirement : input.requires;
  if (input.requires !== undefined || input.assignedTo !== undefined) {
    const resultingAssignedTo =
      input.assignedTo === undefined ? target.assignedTo : input.assignedTo === null ? undefined : input.assignedTo;
    const shape = checkRequirementShape(target.type, resultingRequires, resultingAssignedTo, stamp.marker);
    if (!shape.ok) {
      return { ok: false, code: "bad_request", detail: shape.detail };
    }
  }
  const nextRequirement = resultingRequires as MarkerRequirement | undefined;

  // Build mutation and detect change
  let changed = false;

  if (input.requires !== undefined && nextRequirement !== storedRequirement) {
    changed = true;
  }

  // Validate addReply
  if (input.addReply !== undefined) {
    if (input.addReply.text.trim() === "") {
      return { ok: false, code: "bad_request" };
    }
    changed = true;
  }

  // A new reply's id and time (#1188), minted once so every arm writes the same.
  const newReplyMeta: NewReplyMeta | undefined =
    input.addReply !== undefined
      ? {
          id: opts?.newReplyId !== undefined ? opts.newReplyId() : `r-${ulid()}`,
          timestamp: opts?.now !== undefined ? opts.now() : new Date().toISOString(),
        }
      : undefined;

  // Question-markers D2: "the last reply is the answer". A plain reply on a
  // RESOLVED question (one that already has its answer) goes in just BEFORE
  // that answer, so every reader that takes the last reply as the answer —
  // old builds, MCP, the phone — keeps naming the real answerer. A patch that
  // carries `status` appends as it always has: answering (reply + resolve)
  // puts the answer last, and a reopen-with-reply is an ordinary new reply.
  const insertBeforeAnswer =
    target.type === "question" &&
    target.status === "resolved" &&
    target.replies.length >= 1 &&
    input.addReply !== undefined &&
    input.status === undefined;

  // #1188: editReply / withdrawReply on one of the caller's OWN replies. The
  // reply is found by its `id` (a legacy id-less reply cannot be targeted),
  // and the author gate reads the STORED reply's principalId against the
  // host-vouched caller ids — the stamp's principalId plus the host's aliases
  // for the same person. No author field on the wire is ever read, and no
  // capability lifts the gate: rewording or removing someone else's words is
  // not an edit-rights act on this route.
  let ownReplyIndex = -1;
  let withdrawReopens = false;
  const targetReplyId = input.editReply?.replyId ?? input.withdrawReply?.replyId;
  if (targetReplyId !== undefined) {
    if (input.editReply !== undefined && input.editReply.text.trim() === "") {
      return { ok: false, code: "bad_request" };
    }
    ownReplyIndex = target.replies.findIndex((r) => replyIdOf(r) === targetReplyId);
    if (ownReplyIndex === -1) {
      increment("docs.markers.reply_not_found");
      return { ok: false, code: "precondition_failed", detail: "reply_not_found" };
    }
    const reply = target.replies[ownReplyIndex];
    const caller = {
      principalId: stamp.marker.principalId ?? "",
      ...(opts?.aliases !== undefined ? { aliases: opts.aliases } : {}),
    };
    if (reply === undefined || !refNamesCaller(reply, caller)) {
      increment("docs.markers.not_reply_author");
      return { ok: false, code: "forbidden", detail: "not_reply_author" };
    }
    if (input.editReply !== undefined) {
      if (
        reply.text !== input.editReply.text ||
        mentionsKey(reply.mentions) !== mentionsKey(input.editReply.mentions)
      ) {
        changed = true;
      }
    } else {
      // Withdrawing the ANSWER (the last reply) of a resolved question would
      // leave the card naming a false answerer, so it reopens the question in
      // the same write.
      withdrawReopens =
        target.type === "question" &&
        target.status === "resolved" &&
        ownReplyIndex === target.replies.length - 1;
      changed = true;
    }
  }

  // Validate payload against the target's type
  let validatedPayload = target.payload;
  if (input.payload !== undefined) {
    const payloadEnv = { type: target.type, id: target.id, payload: input.payload };
    const envResult = tryParseMarkerEnvelope(payloadEnv);
    if (!envResult.ok) {
      return { ok: false, code: "bad_request" };
    }
    // For a suggestion target, structural parsing alone is not enough: a
    // payload update could turn a valid suggestion into e.g. op:"insert" with
    // no replacement, which decideSuggestion's accept path would then reject
    // forever (accept always 400s, with no way to fix it back through
    // patchMarker). Enforce the same op-conditional rule computeAddMarker and
    // computeDecideSuggestion apply, so a malformed payload update is rejected
    // here instead of silently persisting an unacceptable suggestion.
    if (target.type === "suggestion" && !suggestionReplacementIsValid(envResult.value.payload as SuggestionPayload)) {
      return { ok: false, code: "bad_request" };
    }
    validatedPayload = envResult.value.payload;
    // #741 D13: the context stamp is host-owned. A payload patch keeps the
    // stored stamp and discards any the client sent, as add does.
    if (target.type === "comment" || target.type === "question") {
      validatedPayload = {
        ...withoutContextStamp(validatedPayload),
        ...contextStampOf(target.payload),
      } as MarkerPayload;
    }
    // Check if payload actually changed (deep equality via JSON)
    if (JSON.stringify(validatedPayload) !== JSON.stringify(target.payload)) {
      changed = true;
    }
  }

  // Check status change
  if (input.status !== undefined && input.status !== target.status) {
    changed = true;
  }

  // assignedTo change: set (ref) or clear (null). Compare via JSON against the
  // target's current value; identical value = no-op (idempotent).
  if (input.assignedTo !== undefined) {
    const next = input.assignedTo === null ? undefined : input.assignedTo;
    if (JSON.stringify(next ?? null) !== JSON.stringify(target.assignedTo ?? null)) {
      changed = true;
    }
  }

  // Idempotent no-op: nothing actually changed
  if (!changed) {
    return { ok: true, kind: "noop", marker: target };
  }

  // #741 D13: a new reply re-stamps a comment's or question's context, so
  // "the paragraph changed after this comment" always measures from the newest
  // reply — answering after seeing the change clears it. Measured in the
  // pre-write bytes: the envelope grows in place, which moves no occurrence the
  // marker's own offset would bind differently. Nothing to measure (an
  // orphaned quote) drops the stamp, so the state reads as unknown rather than
  // as an old block. Edits and withdrawals of a reply leave it alone.
  const restamp: ThreadContextStamp | undefined =
    input.addReply !== undefined &&
    (target.type === "comment" || target.type === "question") &&
    measuresThreadContext(docPath)
      ? threadContextStamp(content, target, input.baseVersionId) ?? {}
      : undefined;
  if (restamp !== undefined) {
    validatedPayload = { ...withoutContextStamp(validatedPayload), ...restamp } as MarkerPayload;
  }

  // -------------------------------------------------------------------------
  // approval_request: apply the (status / reply) mutation IN PLACE and assert
  // the content-hash invariant specific to sign-off pins. The ordinary branch
  // below is also in-place, but requests keep this extra fail-closed belt.
  if (target.type === "approval_request") {
    const nextStatus = input.status;
    const reply = input.addReply;
    const edit = rewriteMarkerEnvelopeInPlace(content, target.spliceByteOffset, (envelope) => {
      // Only the keys this patch actually names are touched. A reply-only
      // patch must not write a `status` the envelope never carried (the
      // parser defaults an absent one to "open") — the point of going through
      // the raw bytes is to leave everything unasked-for exactly as it was.
      if (nextStatus !== undefined) {
        envelope["status"] = nextStatus;
      }
      if (input.requires !== undefined) {
        if (nextRequirement === undefined) delete envelope["requires"];
        else setEnvelopeKeyBefore(envelope, "requires", nextRequirement, "payload");
      }
      if (reply !== undefined && newReplyMeta !== undefined) {
        const existing = envelope["replies"];
        envelope["replies"] = [
          ...(Array.isArray(existing) ? (existing as unknown[]) : []),
          rawReplyObject(stamp, reply, newReplyMeta),
        ];
      }
    });
    if (!edit.ok) {
      if (edit.reason === "span_missing") {
        increment("docs.markers.commentEndAt_miss");
        return { ok: false, code: "server_error", cause: "docs.markers.commentEndAt_miss" };
      }
      // Not a server fault: a foreign/hand-authored envelope shape, or reply
      // text carrying `-->`. Same code the typed serializer's injection guard
      // returns below.
      return { ok: false, code: "bad_request" };
    }

    const newContent =
      content.slice(0, target.spliceByteOffset) + edit.replacement + content.slice(edit.end);

    // Belt, mirroring computeApproval's: patching a request is a marker-only
    // op and must NEVER move contentHash. Asserted rather than trusted — this
    // is the invariant whose silent violation is the whole reason this branch
    // exists, so a future regression fails loudly instead of shipping
    // permanently-stale pins.
    if (contentHash(newContent) !== contentHash(content)) {
      increment("docs.markers.request_patch_hash_drift");
      return { ok: false, code: "server_error", cause: "docs.markers.request_patch_hash_drift" };
    }

    const reparsedRequest = parseMarkers(newContent);
    const updatedRequest = reparsedRequest.annotations.find((a) => a.id === markerId);
    if (updatedRequest === undefined) {
      increment("docs.markers.patch_reparse_miss");
      return { ok: false, code: "server_error", cause: "docs.markers.patch_reparse_miss" };
    }
    // A request has no anchor, so it can never be orphaned — reported as false
    // rather than omitted, because the field is part of this route's response.
    updatedRequest.orphaned = false;
    return { ok: true, kind: "write", newContent, marker: updatedRequest, orphaned: false };
  }

  // The typed mutation is retained for accepted legacy and plain-comment
  // forms. Those have no raw canonical envelope to update, so their first
  // PATCH upgrades them in place through the canonical serializer. Canonical
  // markers take the raw path below so unknown accepted payload fields survive.
  let newReplies: MarkerReply[] = target.replies;
  if (input.addReply !== undefined && newReplyMeta !== undefined) {
    const added: MarkerReply = {
      id: newReplyMeta.id,
      author: stamp.marker.author,
      ...(stamp.marker.principalId !== undefined ? { principalId: stamp.marker.principalId } : {}),
      ...(stamp.marker.principalKind !== undefined ? { principalKind: stamp.marker.principalKind } : {}),
      ...(stamp.marker.onBehalfOf !== undefined ? { onBehalfOf: stamp.marker.onBehalfOf } : {}),
      timestamp: newReplyMeta.timestamp,
      text: input.addReply.text,
      ...(input.addReply.mentions !== undefined && input.addReply.mentions.length > 0
        ? { mentions: input.addReply.mentions }
        : {}),
    };
    newReplies = insertBeforeAnswer
      ? [...target.replies.slice(0, -1), added, ...target.replies.slice(-1)]
      : [...target.replies, added];
  } else if (input.editReply !== undefined && ownReplyIndex !== -1) {
    const edit = input.editReply;
    newReplies = target.replies.map((reply, idx) => {
      if (idx !== ownReplyIndex) return reply;
      // id, timestamp and the author stamp are kept; only the words change.
      const { mentions: _dropped, ...kept } = reply;
      return {
        ...kept,
        text: edit.text,
        ...(edit.mentions !== undefined && edit.mentions.length > 0 ? { mentions: edit.mentions } : {}),
      };
    });
  } else if (input.withdrawReply !== undefined && ownReplyIndex !== -1) {
    newReplies = target.replies.filter((_, idx) => idx !== ownReplyIndex);
  }
  const mutated: Annotation = {
    ...target,
    replies: newReplies,
    status: input.status ?? (withdrawReopens ? "open" : target.status),
    payload: validatedPayload,
  };
  if (input.assignedTo !== undefined) {
    if (input.assignedTo === null) {
      delete mutated.assignedTo;
    } else {
      mutated.assignedTo = input.assignedTo;
    }
  }
  if (input.requires !== undefined) {
    if (nextRequirement === undefined) delete mutated.requires;
    else mutated.requires = nextRequirement;
  }

  const start = target.spliceByteOffset;

  // A patch-by-id changes the identified envelope where it already sits. It
  // must not re-run placement policy: doing so can bind a recurring quote to a
  // different passage, reverse two co-located markers, or manufacture a final
  // newline at EOF. Raw mutation also preserves accepted extension fields on
  // untouched parts of the envelope.
  let rawReplyMissing = false;
  const edit: InPlaceMarkerEdit = isCanonicalMarkerEnvelope(content, start)
    ? rewriteMarkerEnvelopeInPlace(content, start, (envelope) => {
        if (input.status !== undefined) {
          envelope["status"] = input.status;
        }
        if (input.payload !== undefined) {
          envelope["payload"] = validatedPayload;
        }
        if (restamp !== undefined) {
          // Only the two stamp keys change; every other raw payload field,
          // accepted extensions included, stays as it was.
          const raw = envelope["payload"];
          if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
            envelope["payload"] = { ...withoutContextStamp(raw as MarkerPayload), ...restamp };
          }
        }
        if (input.assignedTo !== undefined) {
          if (input.assignedTo === null) {
            delete envelope["assignedTo"];
          } else {
            envelope["assignedTo"] = input.assignedTo;
          }
        }
        if (input.requires !== undefined) {
          if (nextRequirement === undefined) delete envelope["requires"];
          else setEnvelopeKeyBefore(envelope, "requires", nextRequirement, "payload");
        }
        if (input.addReply !== undefined && newReplyMeta !== undefined) {
          const existing = envelope["replies"];
          const replies = Array.isArray(existing) ? [...(existing as unknown[])] : [];
          const added = rawReplyObject(stamp, input.addReply, newReplyMeta);
          // Question-markers D2: before the answer on a resolved question.
          if (insertBeforeAnswer && replies.length >= 1) {
            replies.splice(replies.length - 1, 0, added);
          } else {
            replies.push(added);
          }
          envelope["replies"] = replies;
        }
        if (targetReplyId !== undefined) {
          // #1188: the reply is matched on its raw `id`, the same first match
          // the typed lookup above made.
          const existing = envelope["replies"];
          const replies = Array.isArray(existing) ? [...(existing as unknown[])] : [];
          const at = replies.findIndex(
            (r) =>
              typeof r === "object" &&
              r !== null &&
              (r as Record<string, unknown>)["id"] === targetReplyId
          );
          if (at === -1) {
            rawReplyMissing = true;
            return;
          }
          if (input.editReply !== undefined) {
            const reply = replies[at] as Record<string, unknown>;
            // Set in place, so the reply keeps its key order and every field
            // this edit does not name.
            reply["text"] = input.editReply.text;
            if (input.editReply.mentions !== undefined && input.editReply.mentions.length > 0) {
              reply["mentions"] = rawMentionRefs(input.editReply.mentions);
            } else {
              delete reply["mentions"];
            }
            envelope["replies"] = replies;
          } else {
            replies.splice(at, 1);
            // As the serializer does: no `replies` key on a reply-less marker.
            if (replies.length === 0) {
              delete envelope["replies"];
            } else {
              envelope["replies"] = replies;
            }
            if (withdrawReopens) {
              envelope["status"] = "open";
            }
          }
        }
      })
    : (() => {
        const span = approvalMarkerSpan(content, start);
        if (span === null) return { ok: false as const, reason: "span_missing" as const };
        const serialized = serializeMarker(mutated);
        if (!serialized.ok) return { ok: false as const, reason: "reserialize_failed" as const };
        return {
          ok: true as const,
          end: span.end,
          replacement: span.consumedNewline ? `${serialized.marker}\n` : serialized.marker,
        };
      })();
  if (rawReplyMissing) {
    // The typed parse found the reply, but its raw envelope did not: the two
    // views of one marker disagree, which is ours, not the caller's.
    increment("docs.markers.patch_reparse_miss");
    return { ok: false, code: "server_error", cause: "docs.markers.patch_reparse_miss" };
  }
  if (!edit.ok) {
    if (edit.reason === "span_missing") {
      increment("docs.markers.commentEndAt_miss");
      return { ok: false, code: "server_error", cause: "docs.markers.commentEndAt_miss" };
    }
    return { ok: false, code: "bad_request" };
  }

  const newContent = content.slice(0, start) + edit.replacement + content.slice(edit.end);

  // Orphan reporting remains exact-only, but is now observational: proximity
  // selects the occurrence associated with this marker without granting PATCH
  // permission to move the marker there. Comment regions hide this marker's
  // own serialized anchor from the search.
  const anchor = target.anchor ?? "";
  const anchorResult = anchor.length === 0
    ? { orphaned: false }
    : resolveAnchor(content, anchor, findCommentRegions(content), {
        minSurvivingFraction: 1,
        nearOffset: start,
      });
  const orphaned = anchorResult.orphaned;

  // Re-parse to find the updated marker
  const reparsed = parseMarkers(newContent);
  const updated = reparsed.annotations.find((a) => a.id === markerId);
  if (updated === undefined) {
    increment("docs.markers.patch_reparse_miss");
    return { ok: false, code: "server_error", cause: "docs.markers.patch_reparse_miss" };
  }

  // Set orphaned flag (response-only, not serialized)
  updated.orphaned = orphaned;

  return { ok: true, kind: "write", newContent, marker: updated, orphaned };
}

// ---------------------------------------------------------------------------
// decideSuggestion
// ---------------------------------------------------------------------------

/**
 * Remove the marker span `<!-- @draftmesh{...} --> ` starting at `start` from
 * `content`, cleaning up the newline padding addMarker gives a marker its own
 * line with. If the character immediately before the span and the character
 * immediately after it are both newlines, one of them is dropped too so the
 * removal doesn't leave a blank line where the marker used to sit. Returns
 * null if no matching `-->` close is found (parser/content mismatch).
 */
export function removeMarkerSpan(content: string, start: number): string | null {
  const end = commentEndAt(content, start);
  if (end === -1) return null;
  const own = ownLineSpan(content, start, end);
  if (own.start < start) return content.slice(0, own.start) + content.slice(own.end);
  const precededByNewline = start === 0 || content[start - 1] === "\n" || (start === 1 && content.charCodeAt(0) === 0xfeff);
  const followedByNewline = content[end] === "\n";
  const cutEnd = precededByNewline && followedByNewline ? end + 1 : end;
  return content.slice(0, start) + content.slice(cutEnd);
}

/**
 * The decided suggestion's own author stamp, as the marker carried it (issue
 * #275). Reported by the transform because it is the LAST moment anyone holds
 * the marker: both outcomes remove it from the document, so a ledger row that
 * wants to say whose suggestion was accepted has to be told here or never.
 * Only the two stamp ids, deliberately — the free-text `author` (frequently
 * an address) never enters a ledger row, same rule as the decision tap.
 */
export interface DecidedSuggestionAuthor {
  principalId: string | null;
  principalKind: PrincipalKind | null;
}

export type DecideSuggestionCompute =
  | {
      ok: true;
      action: "accept" | "reject";
      newContent: string;
      commitMessage: string;
      author: DecidedSuggestionAuthor;
      /**
       * Row-line comments and questions this Accept moved to the row it
       * rewrote (issue #1295, spec D14); `newContent` already carries the
       * moved envelopes. Absent when nothing moved, and on Reject.
       */
      reanchoredMarkers?: ReanchoredMarker[];
    }
  | MarkerOpError;

/**
 * The parse → validate → remove-span → (apply edit) half of accepting or
 * rejecting a `type:"suggestion"` marker.
 *
 * Reject removes only the marker span, leaving the surrounding prose
 * untouched. Accept re-anchors the marker's quoted prose against the
 * marker-stripped content (exact match only — `minSurvivingFraction: 1`,
 * mirroring reAnchorOffset/computePatchMarker's staleness policy) and applies
 * the suggested edit at that location before removing the marker. Either path
 * yields exactly one write in the caller — one version, one
 * optimistic-concurrency check (a stale baseVersionId still yields 412 at the
 * caller's persist step).
 */
export function computeDecideSuggestion(
  content: string,
  markerId: string,
  action: "accept" | "reject",
  stamp: AuthorStamp,
  reason?: string
): DecideSuggestionCompute {
  // A reject may carry the decider's reason (#1171); it rides the commit
  // message, never the marker bytes. The doors validate it already — this is
  // defence in depth: an over-cap reason, or any non-blank reason on an
  // accept, is refused rather than silently dropped.
  const normalizedReason = normalizeRejectReason(reason);
  if (!normalizedReason.ok) return { ok: false, code: "bad_request" };
  if (action === "accept" && normalizedReason.value !== undefined) {
    return { ok: false, code: "bad_request" };
  }

  // Parse markers and find target
  const parsed = parseMarkers(content);
  const target = parsed.annotations.find((a) => a.id === markerId);
  if (target === undefined) {
    return { ok: false, code: "not_found" };
  }

  if (target.type !== "suggestion") {
    return { ok: false, code: "bad_request" };
  }

  // Remove the marker span, cleaning up any blank line it leaves behind.
  const contentWithoutMarker = removeMarkerSpan(content, target.spliceByteOffset);
  if (contentWithoutMarker === null) {
    increment("docs.markers.commentEndAt_miss");
    return { ok: false, code: "server_error", cause: "docs.markers.commentEndAt_miss" };
  }

  const author: DecidedSuggestionAuthor = {
    principalId: target.principalId ?? null,
    principalKind: target.principalKind ?? null,
  };

  if (action === "reject") {
    return {
      ok: true,
      action,
      newContent: contentWithoutMarker,
      commitMessage: suggestionDecisionCommitMessage("reject", markerId, stamp.commitAuthor.name, normalizedReason.value),
      author,
    };
  }

  // action === "accept"

  // Validate the payload PARSED FROM CONTENT before applying any bytes — a
  // hand-authored or agent-authored marker (or one that predates stricter
  // addMarker validation) can carry a suggestion payload missing the
  // replacement text its op requires. Applying it anyway would silently turn
  // a malformed replace into a delete (payload.replacement ?? "") or a
  // malformed insert into a no-op reported as success. No write has happened
  // yet at this point, so returning here leaves the document untouched.
  const payload = target.payload as SuggestionPayload;
  if (!suggestionReplacementIsValid(payload)) {
    increment("docs.markers.suggestion_payload_invalid");
    return { ok: false, code: "bad_request" };
  }

  const quote = target.anchor ?? "";
  if (quote === "") {
    increment("marker.suggestion.orphaned");
    return { ok: false, code: "suggestion_orphaned" };
  }

  // Re-anchor the quote against the marker-stripped content, exact match only
  // (minSurvivingFraction: 1) — mirroring reAnchorOffset/computePatchMarker's
  // staleness policy: an accepted suggestion should never be silently applied
  // against only-partially-matching prose. `nearOffset` disambiguates
  // duplicate quote occurrences by proximity to the marker's own (pre-removal)
  // position — text before the removed marker span is unshifted in
  // `contentWithoutMarker`, and occurrences after it remain at offsets >= the
  // marker start after the shift, so target.spliceByteOffset is a valid
  // coordinate in both. Without this, accept could silently edit a different
  // occurrence of the same text than the one the author actually selected.
  const regions = findCommentRegions(contentWithoutMarker);
  const close = commentEndAt(content, target.spliceByteOffset);
  const removalStart = close < 0 ? target.spliceByteOffset : ownLineSpan(content, target.spliceByteOffset, close).start;
  const anchorRes = resolveAnchor(contentWithoutMarker, quote, regions, {
    minSurvivingFraction: 1,
    nearOffset: removalStart,
  });
  if (anchorRes.orphaned || anchorRes.offset === null) {
    increment("marker.suggestion.orphaned");
    return { ok: false, code: "suggestion_orphaned" };
  }
  // #1172: a quote repeated in the table this marker follows resolves to the
  // table's last copy whichever was meant, so Accept could edit the wrong row.
  // The read path stamps the same suggestion `orphaned` with this exact call
  // (`stampAnchorStaleness`), so the card's notice and Accept agree.
  if (isAmbiguousTableQuote(content, quote, target.spliceByteOffset)) {
    increment("marker.suggestion.orphaned");
    return { ok: false, code: "suggestion_orphaned" };
  }
  // resolveAnchor returns the offset just past the matched span (its tail).
  // The span START comes from `survivingLength` — what actually matched —
  // rather than from `quote.length`. Under `minSurvivingFraction: 1` above the
  // two are always equal (an eroded span can never clear that bar, so every
  // non-orphaned result here is a full verbatim match), but deriving the start
  // from the resolution keeps the arithmetic true to the match instead of true
  // to a policy set one call-site away: if that policy is ever loosened, this
  // splices the span that matched rather than silently overwriting bytes
  // either side of it.
  const anchorEnd = anchorRes.offset;
  const anchorStart = anchorEnd - (anchorRes.survivingLength ?? quote.length);

  const replacement = payload.replacement ?? "";
  let editedContent: string;
  switch (payload.op) {
    case "replace":
      editedContent = contentWithoutMarker.slice(0, anchorStart) + replacement + contentWithoutMarker.slice(anchorEnd);
      break;
    case "delete":
      editedContent = contentWithoutMarker.slice(0, anchorStart) + contentWithoutMarker.slice(anchorEnd);
      break;
    case "insert":
      editedContent = contentWithoutMarker.slice(0, anchorEnd) + replacement + contentWithoutMarker.slice(anchorEnd);
      break;
    default:
      increment("docs.markers.suggestion_op_unknown");
      return { ok: false, code: "server_error", cause: "docs.markers.suggestion_op_unknown" };
  }

  // #1295: a comment or question anchored on the row line this edit rewrote
  // follows the row on the same write, rather than orphaning. Suggestions on
  // that row are left to stale (their payload was written against the old
  // bytes, D4).
  const reanchor = reanchorTableRowMarkers(content, editedContent);

  return {
    ok: true,
    action,
    newContent: reanchor.content,
    commitMessage: suggestionDecisionCommitMessage("accept", markerId, stamp.commitAuthor.name),
    author,
    ...(reanchor.reanchored.length > 0 ? { reanchoredMarkers: reanchor.reanchored } : {}),
  };
}

// ---------------------------------------------------------------------------
// recordApproval
// ---------------------------------------------------------------------------

export type ApprovalCompute =
  | {
      ok: true;
      newContent: string;
      /** The pinned prose hash — also the wire response's contentHash. */
      contentHash: string;
      commitMessage: string;
      /** All approval annotations as they parse back out of newContent (the wire response list). */
      approvals: Annotation[];
      /** Ids of the approval_request markers this decision closed (empty when none were addressed to the approver). */
      resolvedRequestIds: string[];
      /**
       * The id of the decision record THIS transform wrote (issue #226) — the
       * value a store puts on its mint receipt. Reported explicitly rather
       * than searched for in `approvals` by principalId, because foreign bytes
       * may carry a second marker stamped with the same principal, and a
       * receipt for a marker the route did not write is the one false
       * positive the verified class must never produce.
       */
      markerId: string;
    }
  | MarkerOpError;

/**
 * The content-transform half of recording an Approve / Request-changes
 * decision as an `approval` marker (feat-2026-07-16-signoff). The record's
 * IDENTITY is the contentHash — the prose the reviewer actually saw — never a
 * versionId (spec D2): the marker write is itself a new version, so a
 * versionId pin would be born stale as an identity, and staleness therefore
 * never reads one. The recorded `versionId` is an audit/navigation label
 * alongside it: since issue #206 it names the DOCUMENT'S OWN latest version
 * (`docVersionId`) rather than the workspace-global base, so a client can
 * number the badge against this document's history.
 *
 * One decision per REVIEWER KEY, latest wins (D4/D6, widened by issue #276
 * D2): EVERY existing approval marker whose `approvalReviewerKey` equals this
 * stamp's is removed, so the document holds at most one standing decision per
 * reviewer. The key — not the exact stamp — is who "the same reviewer" is: a
 * guest link is one reviewer across browsers (`gl_<linkId>_<nonce>` keys by
 * link id), which is how one guest came to hold two live decisions on the
 * focus-group document. Supersession never crosses keys (I3): a member's
 * decision removes neither a guest's, another member's, nor an unstamped
 * marker, and an UNSTAMPED decider (key `null`) supersedes nothing at all —
 * a widening of the old exact-`principalId` rule, under which two unstamped
 * approvals matched each other. Plural removals collapse a document that
 * already carries duplicates (from an older daemon or a hand-authored file)
 * on the next decision by that reviewer. Decision history lives in version
 * history: a superseded decision is not lost when its marker goes, it is a
 * version.
 *
 * Deciding also ANSWERS the open approval_requests addressed to this
 * principal: each is re-serialized `status:"resolved"` in place. Either
 * decision resolves — `changes_requested` is an answer too, and an ask that
 * stayed open after being answered would keep asking for a decision that has
 * already been made.
 *
 * The client-supplied author is never consulted (D5/AC7): callers resolve the
 * stamp with EMPTY author input so it is always the calling principal, and
 * approvals are never null-authored by construction.
 */
export function computeApproval(
  content: string,
  relPath: string,
  input: ApprovalBody,
  stamp: AuthorStamp,
  /**
   * `docVersionId` (issue #206) is THIS DOCUMENT'S OWN latest version, which
   * only the host can resolve (`latestVersionOf`). Absent — every pre-#206
   * caller — leaves behaviour byte-identical: the pin falls back to the base.
   */
  opts?: {
    docVersionId?: string;
    /**
     * Every OTHER id the host knows the approver by (issue #274). A request
     * addressed to any of them is addressed to this approver and closes with
     * the decision — the same widening the markers query applies to "me"
     * (`MatchPrincipal`), so what the inbox shows as "asked you" is what a
     * decision answers. The decision record itself is still stamped with the
     * stamp id alone.
     */
    aliases?: readonly string[];
    /**
     * Issue #887 spec D10.2: the acting principal's seat AT APPROVAL TIME,
     * resolved by the cloud host alone (a user in the document's owning tenant
     * on a Reviewer seat). Present → the payload records `seat: "reviewer"`,
     * so `signoffStanding` counts the decision as "reviewed, awaiting an
     * author" rather than an approval. Absent — the local daemon, the guest
     * service, every author — writes no field, and an unstamped approval is an
     * author's (D10.3, point in time).
     */
    seat?: "reviewer";
    /** The approver is a member's token: no request is addressed to it, whatever its name, so none closes. */
    keepRequests?: boolean;
  }
): ApprovalCompute {
  if (!supportsMarkers(docFormatForPath(relPath))) {
    return { ok: false, code: "unsupported_format" };
  }

  const hash = contentHash(content);

  // ONE parse pass drives both halves of the transform below, so the spans
  // they edit are guaranteed to come from a single consistent view of the
  // document.
  const parsed = parseMarkers(content);
  const edits: MarkerSpanEdit[] = [];

  // Latest wins: remove EVERY prior decision standing under this reviewer's
  // key (#276 D2). Matched on the reviewer key rather than through
  // refMatchesStamp — this asks "is this MY prior decision?", not "is this
  // addressed to me?", and the two have different fallbacks. A `null` key
  // (an unstamped stamp, or a guest id too malformed to name a link) removes
  // nothing: it identifies nobody, so it can neither supersede nor be
  // superseded.
  const reviewerKey = approvalReviewerKey(stamp.marker.principalId);
  const superseded =
    reviewerKey === null
      ? []
      : parsed.annotations.filter(
          (a) => a.type === "approval" && approvalReviewerKey(a.principalId) === reviewerKey
        );
  for (const prior of superseded) {
    const span = approvalMarkerSpan(content, prior.spliceByteOffset);
    if (span === null) {
      increment("docs.markers.commentEndAt_miss");
      return { ok: false, code: "server_error", cause: "docs.markers.commentEndAt_miss" };
    }
    edits.push({ start: span.start, end: span.end, replacement: "" });
  }

  // The new marker inherits the NEWEST superseded marker's id (#276 I7), so
  // the decision-audit tap still sees one same-id replacement per re-decision
  // — a verdict change, two rows — exactly as it does for a member re-deciding
  // today. Older duplicates are plain removals. `standingApprovals` over a set
  // that shares ONE non-null key returns exactly that newest marker (newest
  // timestamp; unparseable sorts oldest; ties go to the later marker in
  // document order), so the rule lives in one place rather than two.
  const inheritedId = standingApprovals(superseded)[0]?.id;

  // Resolve every open request addressed to this principal, by the SAME rule
  // the markers query uses for assignedTo (refMatchesStamp) — a request that
  // reaches someone's inbox must close when they answer it.
  const resolvedRequestIds: string[] = [];
  for (const request of parsed.annotations) {
    if (request.type !== "approval_request" || request.status !== "open") continue;
    if (request.assignedTo === undefined || opts?.keepRequests === true) continue;
    const addressesApprover = refMatchesStamp(request.assignedTo, {
      ...(stamp.marker.principalId !== undefined ? { principalId: stamp.marker.principalId } : {}),
      displayName: stamp.marker.author,
      ...(opts?.aliases !== undefined ? { aliases: opts.aliases } : {}),
    });
    if (!addressesApprover) continue;

    // Flip the status on the request's OWN bytes — the raw envelope JSON, not
    // a re-serialization of the typed annotation. A hand-authored request may
    // carry payload fields the validator drops (`severity`, `policyRef`, …),
    // and answering someone's ask must not quietly delete their data. The
    // helper also re-emits the trailing "\n" iff the span consumed one, so the
    // bytes AROUND the marker are identical to before — which is what lets
    // belt 2 below cover these edits without a rule of its own.
    const edit = rewriteMarkerEnvelopeInPlace(content, request.spliceByteOffset, (envelope) => {
      envelope["status"] = "resolved";
    });
    if (!edit.ok) {
      if (edit.reason === "span_missing") {
        increment("docs.markers.commentEndAt_miss");
        return { ok: false, code: "server_error", cause: "docs.markers.commentEndAt_miss" };
      }
      // A hand-authored request whose body cannot be re-serialized stays open
      // rather than failing the decision: the approval is this caller's, the
      // malformed marker is someone else's.
      increment("docs.approvals.request_reserialize_failed");
      continue;
    }
    edits.push({
      start: request.spliceByteOffset,
      end: edit.end,
      replacement: edit.replacement,
    });
    resolvedRequestIds.push(request.id);
  }

  // Back-to-front, the same discipline contentHash strips spans with: an
  // earlier edit must not shift the offsets of the ones still to be applied.
  // Sorting is SUFFICIENT ordering because the spans cannot overlap — they all
  // come from the one parseMarkers pass above, whose linear `<!--`/`-->` walk
  // yields disjoint spans by construction.
  edits.sort((x, y) => y.start - x.start);
  let base = content;
  for (const edit of edits) {
    base = base.slice(0, edit.start) + edit.replacement + base.slice(edit.end);
  }

  // audit only — never used for staleness.
  //
  // THE DOCUMENT'S OWN LATEST VERSION when the host could resolve one (issue
  // #206), so a client can find this pin in the per-document history it
  // numbers the badge against; the base is the fallback. The base is a
  // workspace-global HEAD — frequently a commit that touched some OTHER
  // document, and therefore absent from this document's history, which is
  // exactly how the badge lost its ordinal. An empty `docVersionId` is treated
  // as absent (a failed/unavailable host lookup arrives in that shape).
  //
  // Staleness still never reads this field: the pinned contentHash remains the
  // identity of what was approved (D2), and the marker write below is itself a
  // new version, so any versionId pin would be born stale as an identity.
  const pinnedVersionId =
    opts?.docVersionId !== undefined && opts.docVersionId !== ""
      ? opts.docVersionId
      : input.baseVersionId;
  const payload: ApprovalPayload = {
    decision: input.decision,
    contentHash: hash,
    versionId: pinnedVersionId,
    ...(input.note !== undefined && input.note !== "" ? { note: input.note } : {}),
    ...(opts?.seat === "reviewer" ? { seat: "reviewer" as const } : {}),
  };
  const annotation: Annotation = {
    type: "approval",
    id: inheritedId ?? `a-${ulid()}`,
    author: stamp.marker.author,
    principalId: stamp.marker.principalId,
    principalKind: stamp.marker.principalKind,
    ...(stamp.marker.onBehalfOf !== undefined ? { onBehalfOf: stamp.marker.onBehalfOf } : {}),
    timestamp: new Date().toISOString(),
    status: "open",
    replies: [],
    payload,
    spliceByteOffset: 0,
  };
  const ser = serializeMarker(annotation);
  if (!ser.ok) {
    return { ok: false, code: "bad_request" };
  }

  const placed = placeDocumentLevelMarker(base, ser.marker, docFormatForPath(relPath));
  if (!placed.ok) return placed;
  const newContent = placed.newContent;

  // Belt 2 (post-transform, pre-write invariant backstop): this whole
  // transform — removing this principal's prior marker (if any), re-serializing
  // each resolved request in place, and appending the new one — is a
  // marker-only op, so it must NEVER move contentHash (D2). Assert it before
  // writing rather than trusting the edit/append logic above to have gotten
  // every edge case right; a future regression here should fail loudly instead
  // of silently shipping a hash-moving write (and born-stale/permanently-stale
  // approvals).
  if (contentHash(newContent) !== hash) {
    increment("docs.approvals.hash_drift");
    return { ok: false, code: "server_error", cause: "docs.approvals.hash_drift" };
  }

  const hash8 = hash.replace(/^sha256:/, "").slice(0, 8);
  // Built via the shared vocabulary so version history's classifier
  // (parseApprovalCommitMessage) recognizes exactly what was written here.
  const commitMessage = approvalCommitMessage(
    input.decision,
    relPath,
    hash8,
    stamp.commitAuthor.name
  );

  const reparsed = parseMarkers(newContent);
  const approvals = reparsed.annotations.filter((a) => a.type === "approval");

  // One count per request closed: a decision that answers three asks is three
  // resolutions, not one event.
  incrementBy("docs.approvals.request_resolved", resolvedRequestIds.length);

  return {
    ok: true,
    newContent,
    contentHash: hash,
    commitMessage,
    approvals,
    resolvedRequestIds,
    markerId: annotation.id,
  };
}
