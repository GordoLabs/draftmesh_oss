// Epic #406 Phase 2 — the FOCUSED thread's anchor, painted into rendered DOM
// (the board's `.anchor.lit`).
//
// One thread is focused at a time. Its chip goes `selected` (annotation-chip's
// `.tc.sel` surface) and the passage it is about lights up in the document, so
// "which words is this comment even about" stops being a guess.
//
// This is the DOM half: it lights a source range inside markup that carries
// `data-sourcepos` (absolute raw offsets — see block-render.ts), which is what
// a ProseMirror island's rendered body is (pm-island-paint.ts). Ordinary PM
// text is lit by a decoration instead (pm-focused-anchor.ts), which shares
// the class and id attribute below. #1460 U4 deleted the CodeMirror rendered
// surface and its field; this module is the DOM half that survived.
//
// Display-only. Nothing here reads or writes document bytes.
//
// THE DOM PASS MAY NOT CHANGE A SINGLE CHARACTER. `splitText` + reparent only.
// The desktop resolves a user's selection back to an anchor by locating a text
// node's `textContent` inside its `data-sourcepos` slice
// (workspaces/selection-anchor.ts), exactly as the phone reader does — adding,
// dropping or re-spacing one character there would silently shift
// select-to-comment for the whole document with a green suite. Splitting text
// nodes is fine (that machinery handles it); writing text is not.
import { parseSourcePos } from "../../workspaces/selection-anchor";
import { isRowLineQuote, occurrenceIndexIn, stripInlineMarkdown } from "./suggestion-spans";

/** The class every focused-anchor painter applies. Styled in styles.css beside `.dm-section-highlight`. */
export const FOCUSED_ANCHOR_CLASS = "dm-anchor-focused";

/** Marks carry the marker id so a test — or a future click handler — can tell whose anchor is lit. */
export const FOCUSED_ANCHOR_ID_ATTR = "data-dm-anchor-marker-id";

/** One text node's slice of a scope's concatenated text. */
interface TextUnit {
  node: Text;
  /** Offset of this node's first character within the concatenated text. */
  start: number;
}

function collectTextUnits(scope: Element): { units: TextUnit[]; text: string } {
  const units: TextUnit[] = [];
  let text = "";
  const walker = scope.ownerDocument.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const textNode = node as Text;
    const data = textNode.data;
    if (data.length === 0) continue;
    units.push({ node: textNode, start: text.length });
    text += data;
  }
  return { units, text };
}

/**
 * The innermost element whose `data-sourcepos` span CONTAINS `[from, to)`.
 *
 * Innermost, because a list's `<ul>` and its `<li>` both carry a span that
 * contains the anchor and only the `<li>` is the passage. Elements whose span
 * merely overlaps are not candidates: a partial container would make the
 * occurrence count below mean something different from what the source-side
 * count means.
 */
function scopeFor(root: ParentNode, from: number, to: number): { el: Element; start: number; end: number } | null {
  let best: { el: Element; start: number; end: number } | null = null;
  for (const el of Array.from(root.querySelectorAll("[data-sourcepos]"))) {
    const pos = parseSourcePos(el.getAttribute("data-sourcepos") ?? "");
    if (pos === null) continue;
    if (pos.startOffset > from || pos.endOffset < to) continue;
    const width = pos.endOffset - pos.startOffset;
    if (best === null || width < best.end - best.start) {
      best = { el, start: pos.startOffset, end: pos.endOffset };
    }
  }
  return best;
}

/** `text.indexOf(target)` for the `index`-th occurrence, or the first when there are fewer. */
function nthOccurrenceOrFirst(text: string, target: string, index: number): number {
  if (target.length === 0) return -1;
  let found = -1;
  let first = -1;
  let remaining = index;
  let from = 0;
  for (;;) {
    const at = text.indexOf(target, from);
    if (at === -1) break;
    if (first === -1) first = at;
    if (remaining === 0) {
      found = at;
      break;
    }
    remaining--;
    from = at + 1;
  }
  return found === -1 ? first : found;
}

/**
 * Wrap `[start, end)` of the scope's concatenated text in `<mark>` elements —
 * one per text node the span touches — and return them.
 *
 * Units are consumed in REVERSE document order so that splitting a later node
 * cannot invalidate an earlier unit's offsets.
 */
function wrapRange(units: readonly TextUnit[], start: number, end: number, markerId: string): HTMLElement[] {
  const marks: HTMLElement[] = [];
  for (let i = units.length - 1; i >= 0; i--) {
    const unit = units[i];
    if (unit === undefined) continue;
    const unitEnd = unit.start + unit.node.data.length;
    if (unitEnd <= start || unit.start >= end) continue;
    const localStart = Math.max(0, start - unit.start);
    const localEnd = Math.min(unit.node.data.length, end - unit.start);
    if (localEnd <= localStart) continue;

    // splitText only — the node's characters are never rewritten.
    let target = unit.node;
    if (localEnd < target.data.length) target.splitText(localEnd);
    if (localStart > 0) target = target.splitText(localStart);

    const parent = target.parentNode;
    const ownerDoc = target.ownerDocument;
    if (parent === null || ownerDoc === null) continue;
    const mark = ownerDoc.createElement("mark");
    mark.className = FOCUSED_ANCHOR_CLASS;
    mark.setAttribute(FOCUSED_ANCHOR_ID_ATTR, markerId);
    parent.insertBefore(mark, target);
    mark.appendChild(target);
    marks.push(mark);
  }
  // Built back-to-front (see above); handed back in document order, which is
  // what a caller reading them means by "the lit run".
  return marks.reverse();
}

/** Undo a {@link paintFocusedAnchorInDom} pass, restoring the DOM the renderer produced. */
export function unpaintFocusedAnchor(marks: readonly HTMLElement[]): void {
  const parents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (parent === null) continue;
    while (mark.firstChild !== null) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parents.add(parent);
  }
  // Re-join the text nodes `splitText` created, so repeated paint/unpaint
  // cycles don't leave a growing fan of fragments for selection→anchor
  // resolution to disambiguate.
  for (const parent of parents) if (parent instanceof Element) parent.normalize();
}

/**
 * Light `[from, to)` of `source` inside already-rendered markup under `root`.
 *
 * Exported for direct testing, and because it is the half that has to hold
 * against real rendered HTML rather than against an editor's own model. Returns the
 * `<mark>` elements created (empty when the passage could not be placed —
 * this is a cue, and a cue that cannot be placed is simply not shown).
 */
export function paintFocusedAnchorInDom(
  root: ParentNode,
  source: string,
  range: { from: number; to: number },
  markerId: string
): HTMLElement[] {
  const scope = scopeFor(root, range.from, range.to);
  if (scope === null) return [];

  const { units, text } = collectTextUnits(scope.el);
  if (units.length === 0) return [];

  const raw = source.slice(range.from, range.to);
  // The renderer projects inline markdown away (`**bold**` → `bold`) and drops
  // marker envelopes entirely, so a raw anchor may simply not exist in the
  // rendered text. Try raw first — it is what a plain-prose anchor is — then
  // the same stripped form the suggestion decorations retry with.
  const scopeSource = source.slice(scope.start, scope.end);
  const occurrence = occurrenceIndexIn(scopeSource, raw, range.from - scope.start);
  let at = nthOccurrenceOrFirst(text, raw, occurrence);
  let target = raw;
  if (at === -1) {
    const stripped = stripInlineMarkdown(raw);
    if (stripped !== raw && stripped.length > 0) {
      at = nthOccurrenceOrFirst(text, stripped, occurrence);
      target = stripped;
    }
  }
  if (at === -1) return isRowLineQuote(raw) ? paintTableRows(scope.el, range, markerId) : [];

  return wrapRange(units, at, at + target.length, markerId);
}

/**
 * #1172: a row-line anchor (the D3 widening for a value that repeats in its
 * table) quotes pipes the rendered table never shows, so it lights the text of
 * every rendered row its source range touches instead. Nothing is lit outside
 * a table: a prose quote with a `|` that matched nothing stays unplaced.
 */
function paintTableRows(scope: Element, range: { from: number; to: number }, markerId: string): HTMLElement[] {
  if (scope.closest("table") === null && scope.querySelector("table") === null) return [];
  const rows = [scope, ...Array.from(scope.querySelectorAll("tr"))].filter((el) => {
    if (el.tagName !== "TR") return false;
    const pos = parseSourcePos(el.getAttribute("data-sourcepos") ?? "");
    return pos !== null && pos.startOffset < range.to && pos.endOffset > range.from;
  });
  const marks: HTMLElement[] = [];
  for (const row of rows) {
    const { units } = collectTextUnits(row);
    // The row's own text, not a suggestion's proposed text painted into it.
    const own = units.filter((unit) => unit.node.parentElement?.closest("ins.dm-suggest-ins") == null);
    for (const unit of own) marks.push(...wrapRange([unit], unit.start, unit.start + unit.node.data.length, markerId));
  }
  return marks;
}
