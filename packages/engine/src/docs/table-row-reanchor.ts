// ---------------------------------------------------------------------------
// A row-line comment follows a one-cell change (issue #1295, spec
// table-editing-and-row-anchors D14).
//
// A comment or question on a table cell whose text repeats is anchored on the
// whole row line (D3 rule 3), on its own line after the table. Editing another
// cell of that row (an Edit-mode whole-document save) or accepting a cell
// suggestion on it rewrites the line, so the quote no longer occurs and the
// read stamps the marker orphaned, although its own bytes were never touched.
//
// This helper runs on the write that moved the row, inside both DocStore
// `save` implementations and inside `computeDecideSuggestion` on Accept, and
// moves the anchor to the new row line only when the move is provable: the
// table the marker follows has the same rows on both sides except exactly one,
// that one was the marker's row, and the new line is still that row with a
// cell edited. A client re-sending an envelope the host already moved converges
// to the stored anchor while that row survives. Anything else is returned byte-identical
// (the marker stays orphaned, as before). Suggestions are never moved: their
// payload was written against the old bytes (D4). Approvals, resolved markers
// and legacy / md-redline forms (ADR-034) are never touched.
//
// Byte-precise like `restamp-markers.ts`: only the moved envelopes are
// re-serialized; every other byte, including each envelope's stamp and
// replies, is returned as given. Pure — no I/O.
// ---------------------------------------------------------------------------

import {
  DRAFTMESH_MARKER_TOKEN,
  countQuoteInSpan,
  findCommentRegions,
  findMarkerRegions,
  isTableDelimiterLine,
  parseMarkers,
  serializeMarker,
  tableBeforeMarker,
  tableRowCells,
} from "@draftmesh/contracts";
import type { Annotation, CommentRegion, TableSpan } from "@draftmesh/contracts";
import { exactQuoteOccurrences } from "./quote-occurrences.js";

/** One marker whose anchor this write moved from the old row line to the new one. */
export interface ReanchoredMarker {
  markerId: string;
  type: Annotation["type"];
  from: string;
  to: string;
}

export interface ReanchorResult {
  /** `incoming` with the moved envelopes re-serialized; byte-identical when nothing moved. */
  content: string;
  reanchored: ReanchoredMarker[];
}

interface Envelope {
  start: number;
  end: number;
  annotation: Annotation;
}

interface RowLine {
  start: number;
  text: string;
}

/**
 * Canonical `@draftmesh{…}` envelopes in document order, keyed by id. An id
 * that occurs more than once maps to null: which copy is meant cannot be told.
 */
function envelopesById(content: string): Map<string, Envelope | null> {
  const byId = new Map<string, Envelope | null>();
  for (const { start, end } of findMarkerRegions(content)) {
    const raw = content.slice(start, end);
    const annotation = parseMarkers(raw).annotations[0];
    if (annotation === undefined) continue;
    // A legacy or md-redline form keeps its bytes (ADR-034): re-serializing
    // would rewrite it into the canonical envelope.
    const canonical = raw.slice(4).trimStart().startsWith(DRAFTMESH_MARKER_TOKEN);
    const envelope: Envelope | null =
      canonical && !/^(legacy|mdredline|plain)-/.test(annotation.id) ? { start, end, annotation } : null;
    byId.set(annotation.id, byId.has(annotation.id) ? null : envelope);
  }
  return byId;
}

/** Every line of `span` (header and delimiter included), each without its "\n" or "\r\n". */
function rowLines(content: string, span: TableSpan): RowLine[] {
  const rows: RowLine[] = [];
  let start = span.start;
  for (;;) {
    const nl = content.indexOf("\n", start);
    const rawEnd = nl === -1 || nl > span.end ? span.end : nl;
    const end = rawEnd > start && content[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
    rows.push({ start, text: content.slice(start, end) });
    if (nl === -1 || nl >= span.end) break;
    start = nl + 1;
  }
  return rows;
}

/** A single line holding a `|` that a backslash does not escape. */
function isRowLineQuote(quote: string): boolean {
  if (quote.includes("\n")) return false;
  for (let i = 0; i < quote.length; i++) {
    if (quote[i] === "\\") {
      i += 1;
      continue;
    }
    if (quote[i] === "|") return true;
  }
  return false;
}

/**
 * Whether `now` reads as the row `was` with some of its cells edited, rather
 * than a different row that took its place (a row deleted and another added in
 * one save, or every cell overwritten). Both lines must split into the same
 * number of cells, at least one non-empty cell must be unchanged (an empty
 * cell that stayed empty proves nothing: a freshly inserted blank row shares
 * every empty cell), and then either exactly one cell differs (the edit this
 * rule exists for: a typed cell, an accepted cell suggestion), or the row's
 * FIRST cell names it — non-empty, unchanged, and the first cell of no other
 * row of the stored table (`storedRows`) — and at least half its cells are
 * unchanged. The first cell is how the product names a row (the row menu's
 * "Row options: <first cell>"); a repeated label such as `—` or a group name
 * names nothing, and the half-kept bar means a row that merely shares a
 * categorical value with its replacement — `**TBD**`, `Yes`, an owner — never
 * inherits its comment. A row whose first cell ALONE changed is the one shape
 * this cannot tell from a replacement; it moves, as a one-cell edit.
 */
function isSameRowEdited(was: string, now: string, storedRows: readonly RowLine[]): boolean {
  const before = tableRowCells(was);
  const after = tableRowCells(now);
  if (before.length !== after.length || before.length === 0) return false;
  let differ = 0;
  let kept = 0;
  let keptNonEmpty = false;
  for (let c = 0; c < before.length; c++) {
    if (before[c] !== after[c]) differ += 1;
    else {
      kept += 1;
      if (before[c] !== "") keptNonEmpty = true;
    }
  }
  if (!keptNonEmpty) return false;
  if (differ <= 1) return true;
  const first = before[0] ?? "";
  const firstNames =
    first !== "" &&
    first === after[0] &&
    storedRows.filter((row) => tableRowCells(row.text)[0] === first).length === 1;
  return firstNames && kept * 2 >= before.length;
}

/**
 * Move each open comment or question anchored on a table row line in
 * `incoming` to that row's new line, when the row is the only one in its table
 * that `incoming` changed. `stored` is the document as the host holds it;
 * `incoming` is the bytes about to be written.
 *
 * A marker moves when all of these hold (spec D14):
 *
 * 1. its quote Q is a row line (one line, an unescaped `|`) that occurs nowhere
 *    in `incoming` outside comment regions, and `stored` holds a marker with
 *    the same id and type;
 * 2. the table it directly follows in `incoming` and the one its stored copy
 *    follows in `stored` have the same number of lines and differ in exactly
 *    one, at index i;
 * 3. the stored line at i is Q, or the stored marker's own anchor (a client
 *    re-sending an older envelope after the host moved it), and the new line
 *    at i is still that row with a cell edited: the same number of cells, and
 *    exactly one cell differs or a non-empty cell is unchanged in its column
 *    (a row deleted and an unrelated or blank one added in its place is not);
 * 4. the new line R at i is not the delimiter row, overlaps no comment region,
 *    and occurs once in the incoming table.
 *
 * Re-send convergence is separate from 2–3: when the incoming copy still
 * carries an older quote Q that no longer occurs while the stored copy anchors
 * a row line R that both tables hold unchanged and the incoming table holds
 * once, the marker converges to R whatever other rows this save changed,
 * added or removed — the re-send of an envelope the host already moved.
 */
export function reanchorTableRowMarkers(stored: string, incoming: string): ReanchorResult {
  const unchanged: ReanchorResult = { content: incoming, reanchored: [] };
  if (stored === incoming || !incoming.includes(DRAFTMESH_MARKER_TOKEN)) return unchanged;

  const incomingEnvelopes = envelopesById(incoming);
  let storedEnvelopes: Map<string, Envelope | null> | undefined;
  let incomingRegions: CommentRegion[] | undefined;
  let storedRegions: CommentRegion[] | undefined;

  const moves: { envelope: Envelope; to: string }[] = [];
  for (const envelope of incomingEnvelopes.values()) {
    if (envelope === null) continue;
    const marker = envelope.annotation;
    if (marker.type !== "comment" && marker.type !== "question") continue;
    if (marker.status !== "open") continue;
    const quote = marker.anchor;
    if (quote === undefined || !isRowLineQuote(quote)) continue;
    if (exactQuoteOccurrences(incoming, quote).length > 0) continue;

    storedEnvelopes ??= envelopesById(stored);
    const storedEnvelope = storedEnvelopes.get(marker.id);
    if (storedEnvelope === undefined || storedEnvelope === null) continue;
    if (storedEnvelope.annotation.type !== marker.type) continue;

    incomingRegions ??= findCommentRegions(incoming);
    storedRegions ??= findCommentRegions(stored);
    const table = tableBeforeMarker(incoming, envelope.start, incomingRegions);
    const storedTable = tableBeforeMarker(stored, storedEnvelope.start, storedRegions);
    if (table === null || storedTable === null) continue;
    const rows = rowLines(incoming, table);
    const storedRows = rowLines(stored, storedTable);
    const storedAnchor = storedEnvelope.annotation.anchor;
    let target: RowLine | undefined;

    // The re-send of an envelope the host already moved: the incoming copy
    // still carries an older quote Q (gone), while the stored copy anchors a
    // row line R that both tables still hold unchanged. Converge to R however
    // many other rows this save changed, added or removed — writing Q back
    // would orphan the comment the host had just moved.
    if (storedAnchor !== undefined && storedAnchor !== quote && isRowLineQuote(storedAnchor)) {
      if (storedRows.some((row) => row.text === storedAnchor)) {
        target = rows.find((row) => row.text === storedAnchor);
      }
    }

    // A one-row change: the row at the single differing index was the
    // marker's row (Q, or the stored anchor when Q is an older re-sent quote)
    // and the new line is still that row with a cell edited, not an unrelated
    // row that replaced it.
    if (target === undefined && rows.length === storedRows.length) {
      const differing: number[] = [];
      for (let i = 0; i < rows.length && differing.length < 2; i++) {
        if (rows[i]!.text !== storedRows[i]!.text) differing.push(i);
      }
      if (differing.length === 1) {
        const i = differing[0]!;
        const was = storedRows[i]!.text;
        if ((was === quote || was === storedAnchor) && isSameRowEdited(was, rows[i]!.text, storedRows)) target = rows[i];
      }
    }
    if (target === undefined || target.text === "" || target.text === quote) continue;
    if (isTableDelimiterLine(target.text)) continue;
    const from = target.start;
    const to = target.start + target.text.length;
    if (incomingRegions.some((r) => r.start < to && r.end > from)) continue;
    if (countQuoteInSpan(incoming, target.text, table, incomingRegions) !== 1) continue;
    moves.push({ envelope, to: target.text });
  }
  if (moves.length === 0) return unchanged;

  // Every decision above reads prose only (comment regions are skipped), so
  // splicing from the end backwards keeps each earlier offset valid.
  moves.sort((a, b) => a.envelope.start - b.envelope.start);
  let content = incoming;
  const reanchored: ReanchoredMarker[] = [];
  for (let k = moves.length - 1; k >= 0; k--) {
    const { envelope, to } = moves[k]!;
    const serialized = serializeMarker({ ...envelope.annotation, anchor: to });
    // A body `serializeMarker` refuses (a parsed `-->`) is left as given.
    if (!serialized.ok) continue;
    content = content.slice(0, envelope.start) + serialized.marker + content.slice(envelope.end);
    reanchored.unshift({
      markerId: envelope.annotation.id,
      type: envelope.annotation.type,
      from: envelope.annotation.anchor ?? "",
      to,
    });
  }
  return reanchored.length === 0 ? unchanged : { content, reanchored };
}
