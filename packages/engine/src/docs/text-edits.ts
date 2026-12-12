import {
  docFormatForPath,
  nextCommentRegion,
  supportsMarkers,
  type CommentRegion,
  type PartialWriteDetail,
  type SyncErrorCode,
} from "@draftmesh/contracts";

export interface TextEdit {
  find: string;
  replace: string;
}

export interface TextEditsInput {
  path: string;
  currentContent: string;
  baseContent: string;
  edits: readonly TextEdit[];
}

export type PartialWritePlan =
  | { ok: true; content: string; carriedMarkers: number }
  | {
      ok: false;
      code: SyncErrorCode;
      detail?: string | PartialWriteDetail;
      /**
       * Issue #1582: true only on a `precondition_failed` that IS staleness —
       * the targeted bytes differ between the caller's base and the current
       * version. Never sent on the wire; the door keys the "document is now
       * at" facts on it. A refusal over the document's own shape (two
       * headings with the same text) leaves it unset.
       */
      moved?: true;
    };

export interface TextWindow {
  start: number;
  end: number;
}

const MAX_TEXT_EDITS = 50;

/**
 * Every exact occurrence wholly inside `window` whose full range does not
 * intersect an HTML comment. Unlike Phase 1's marker rebase counter, a match
 * that starts in prose but runs into an envelope is excluded too.
 */
export function exactQuoteOccurrencesIn(
  content: string,
  quote: string,
  window: TextWindow = { start: 0, end: content.length }
): number[] {
  if (quote.length === 0) return [];
  const start = Math.max(0, Math.min(window.start, content.length));
  const end = Math.max(start, Math.min(window.end, content.length));
  const comments = rawCommentRegions(content);
  const out: number[] = [];
  for (let at = content.indexOf(quote, start); at !== -1 && at + quote.length <= end; at = content.indexOf(quote, at + 1)) {
    if (!comments.some((region) => rangesOverlap(at, at + quote.length, region.start, region.end))) {
      out.push(at);
    }
  }
  return out;
}

export function countExactQuoteOccurrences(
  content: string,
  quote: string,
  window?: TextWindow
): number {
  return exactQuoteOccurrencesIn(content, quote, window).length;
}

/** Pure D6 planner: all matches are validated before one descending splice pass. */
export function planTextEdits(input: TextEditsInput): PartialWritePlan {
  if (!supportsMarkers(docFormatForPath(input.path))) {
    return {
      ok: false,
      code: "bad_request",
      detail: "text edits apply to marker-capable text documents only",
    };
  }
  if (input.edits.length === 0 || input.edits.length > MAX_TEXT_EDITS) {
    return { ok: false, code: "bad_request", detail: "edits must contain between 1 and 50 entries" };
  }

  const planned: Array<{ index: number; start: number; end: number; replace: string }> = [];
  for (let index = 0; index < input.edits.length; index += 1) {
    const edit = input.edits[index]!;
    if (edit.find.length === 0 || edit.replace.includes("<!--")) {
      return { ok: false, code: "bad_request" };
    }
    const atBase = exactQuoteOccurrencesIn(input.baseContent, edit.find);
    const current = exactQuoteOccurrencesIn(input.currentContent, edit.find);
    if (atBase.length !== 1 || current.length !== 1) {
      return {
        ok: false,
        code: "anchor_not_found",
        detail: { index, occurrences: Math.max(atBase.length, current.length) },
      };
    }
    const start = current[0]!;
    planned.push({ index, start, end: start + edit.find.length, replace: edit.replace });
  }

  const ascending = [...planned].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let index = 1; index < ascending.length; index += 1) {
    if (ascending[index]!.start < ascending[index - 1]!.end) {
      return { ok: false, code: "bad_request" };
    }
  }

  let content = input.currentContent;
  for (const edit of ascending.reverse()) {
    content = content.slice(0, edit.start) + edit.replace + content.slice(edit.end);
  }
  if (!sameMultiset(rawCommentBytes(input.currentContent), rawCommentBytes(content))) {
    return { ok: false, code: "bad_request" };
  }
  return { ok: true, content, carriedMarkers: 0 };
}

/** Closed comments plus an unclosed opener's complete tail, all in raw coordinates. */
export function rawCommentRegions(content: string): CommentRegion[] {
  const regions: CommentRegion[] = [];
  let position = 0;
  while (position < content.length) {
    // The parser's pairing (#1490), so this inventory and `parseMarkers`
    // agree on which bytes are comments.
    const region = nextCommentRegion(content, position);
    if (region === null) {
      const unclosed = content.indexOf("<!--", position);
      if (unclosed >= 0) regions.push({ start: unclosed, end: content.length });
      break;
    }
    regions.push(region);
    position = region.end;
  }
  return regions;
}

export function rawCommentBytes(content: string): string[] {
  return rawCommentRegions(content).map((region) => content.slice(region.start, region.end));
}

export function sameMultiset(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const counts = new Map<string, number>();
  for (const value of left) counts.set(value, (counts.get(value) ?? 0) + 1);
  for (const value of right) {
    const count = counts.get(value);
    if (count === undefined) return false;
    if (count === 1) counts.delete(value);
    else counts.set(value, count - 1);
  }
  return counts.size === 0;
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}
