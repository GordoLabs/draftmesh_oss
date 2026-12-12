// Renders `type:"suggestion"` markers' tracked-changes styling (strikethrough
// of the anchored text + inserted replacement text) as ProseMirror decorations
// inside the Phase 2a editable surface — display-only, visual parity with the
// CM6 rendered-Suggest view (suggestion-decor.ts). Never touches doc bytes:
// this is purely a DecorationSet layered over the live PM doc, computed from
// the CURRENT markdown `source` (via `getSource`), not from the doc's own
// text.
import { Extension } from "@tiptap/core";
import type { AnyExtension } from "@tiptap/core";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import { occurrenceIndexIn, stripInlineMarkdown, suggestionsForDoc, type SuggestionSpanItem } from "./suggestion-spans";
import { islandSuggestionsDecoration, tableIslandsIn, type TableIsland } from "./pm-island-paint";
import { renderCodeBlock } from "./pm-code-block";
import { buildPmWithSpans, type PmWithSpans } from "./mdast-to-pm";
import { ISLAND_GUARD_BYPASS } from "./pm-islands";
import { parseBlockMdast } from "./pm-mdast";
import { tableBlocksIn, tableCellContentRange, type TableBlock } from "./pm-table-paint";
import { hydratePendingRangesFor } from "./md-to-pm";
import { pendingNodeSpan } from "./pm-hydrate";

export interface SuggestionDecorOptions {
  /** The markdown source the CURRENT doc was (or will next be) projected from — same source `suggestionsForDoc` parses. */
  getSource: () => string;
}

/**
 * One run of projected text inside a textblock, at its own absolute PM
 * position. A text node contributes its characters, one PM position each
 * (`pmEnd - pmStart === text.length`). An `image` atom contributes its ALT
 * text while occupying a single PM position (`pmEnd === pmStart + 1`) — see
 * `collectTextBlocks`. Every other inline atom (`markerChip`) contributes no
 * run at all.
 */
interface BlockRun {
  text: string;
  pmStart: number;
  /** Absolute PM position just past this run's node. */
  pmEnd: number;
}

/** One textblock's text, reconstructed by concatenating its runs with NO separator — mirrors suggestion-decor.ts's DOM-side `collectTextNodes` concatenation, just over PM nodes instead of rendered DOM text nodes. */
interface BlockText {
  runs: BlockRun[];
  text: string;
}

/**
 * Walk every textblock in `doc` (in document order), building each one's
 * concatenated text plus the per-run position map needed to translate a match
 * offset back into a PM position. Text nodes contribute their text at their
 * own PM position; the `markerChip` atom contributes nothing to the text but
 * its width still advances `Fragment.forEach`'s `offset`, so positions after
 * it are correctly shifted without the atom's (non-existent) "text" ever
 * being part of a match.
 *
 * Issue #170 — the `image` atom is the ONE exception, and contributes its ALT
 * text. This walk matches a suggestion's `anchorText` against projected text,
 * and the fallback the caller retries with is `stripInlineMarkdown`, whose
 * rule for an image is `![alt](url)` → `alt`. Those two walks have to agree or
 * a suggestion whose window crosses an image never matches and degrades to a
 * bare chip. The direction of the fix is forced: an anchor's offsets are BYTE
 * offsets into the markdown source, so the source-side projection may not
 * change — this side moves to meet it.
 *
 * The two agree for every label `stripInlineMarkdown`'s regex can parse,
 * including a FORMATTED one: mdast's `alt` accumulates the label's plain text
 * (`![*em*](x.png)` → `em`), and the strip de-punctuates the raw label to the
 * same string. They diverge only where that regex — whose label class is
 * `[^\]]*` — doesn't recognize the construct at all: an escaped `]` or a
 * nested `[…]` in the label (`![a\]b](x.png)`), where it leaves the whole
 * `![…](…)` in place. That is the conservative failure `stripInlineMarkdown`'s
 * own doc comment describes: the fallback simply also fails to match, so such
 * an image keeps the pre-#170 bare-chip behavior. It is never a WRONG anchor —
 * a stored anchor is raw source bytes and is not derived from either walk.
 *
 * Blocks that aren't textblocks (blockquote, list, listItem, ...) have no text
 * of their own but may CONTAIN textblocks — `doc.descendants` keeps recursing
 * into them (only textblocks stop the recursion, since they have no nested
 * textblocks to find). `opaqueBlock` is an atom with no descendants at all, so
 * it never contributes a block either.
 */
function collectTextBlocks(doc: PMNode): BlockText[] {
  const blocks: BlockText[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const runs: BlockRun[] = [];
    node.content.forEach((child, offset) => {
      const pmStart = pos + 1 + offset;
      if (child.isText) {
        runs.push({ text: child.text ?? "", pmStart, pmEnd: pmStart + (child.text ?? "").length });
        return;
      }
      if (child.type.name === "image") {
        const alt = typeof child.attrs["alt"] === "string" ? child.attrs["alt"] : "";
        if (alt.length > 0) runs.push({ text: alt, pmStart, pmEnd: pmStart + child.nodeSize });
      }
    });
    blocks.push({ runs, text: runs.map((r) => r.text).join("") });
    return false;
  });
  return blocks;
}

/**
 * Map a local offset into `block.text` back to an absolute PM position, via
 * the run that offset falls (or ends) inside.
 *
 * A text run maps character-for-character. An ATOM run (an image's alt text)
 * has no interior PM positions at all — its whole alt string sits behind a
 * single position — so an offset landing inside it clamps to the atom's own
 * boundary: exactly at the run's start stays before the atom, anything past
 * that lands after it. That keeps the mapping monotonic (a decoration's
 * `from` can never overtake its `to`) and means a match that merely touches
 * an image's alt always covers the whole image, which is the only thing a
 * decoration over an atom can honestly mean.
 */
function localOffsetToPmPos(block: BlockText, offset: number): number {
  let acc = 0;
  for (const run of block.runs) {
    if (offset <= acc + run.text.length) {
      const isAtomRun = run.pmEnd - run.pmStart !== run.text.length;
      if (isAtomRun) return offset <= acc ? run.pmStart : run.pmEnd;
      return run.pmStart + (offset - acc);
    }
    acc += run.text.length;
  }
  const last = block.runs[block.runs.length - 1];
  return last ? last.pmEnd : 0;
}

/** A match in one textblock: its PM range, and where it starts in `block.text` (to narrow it, #1532). */
interface BlockMatch {
  from: number;
  to: number;
  block: BlockText;
  at: number;
}

/**
 * Find the `occurrenceIndex`th (0-based) occurrence of `anchorText` across
 * `blocks`, in document order — matches never cross a block boundary (an
 * anchor is effectively block-local, same as the CM6 per-block-widget
 * behavior). Falls back to the FIRST occurrence found anywhere when there are
 * fewer than `occurrenceIndex + 1` total (mirrors suggestion-decor.ts's
 * `nthOccurrenceOrFirst`); returns null only when `anchorText` occurs nowhere.
 */
function resolveAnchorInBlocks(
  blocks: BlockText[],
  anchorText: string,
  occurrenceIndex: number
): BlockMatch | null {
  if (anchorText.length === 0) return null;
  let remaining = occurrenceIndex;
  let firstMatch: BlockMatch | null = null;
  for (const block of blocks) {
    let from = 0;
    while (from <= block.text.length) {
      const idx = block.text.indexOf(anchorText, from);
      if (idx === -1) break;
      const match = {
        from: localOffsetToPmPos(block, idx),
        to: localOffsetToPmPos(block, idx + anchorText.length),
        block,
        at: idx,
      };
      if (firstMatch === null) firstMatch = match;
      if (remaining === 0) return match;
      remaining--;
      from = idx + 1;
    }
  }
  return firstMatch;
}

/** One-entry memo of `buildPmWithSpans` for the source last painted by offset (the painter's own fallback; never the document's parse memo). */
let spansMemo: { source: string; schema: Schema; spans: PmWithSpans | null } | null = null;

function spansFor(source: string, schema: Schema): PmWithSpans | null {
  if (spansMemo !== null && spansMemo.source === source && spansMemo.schema === schema) return spansMemo.spans;
  let spans: PmWithSpans | null = null;
  try {
    spans = buildPmWithSpans(source, schema);
  } catch {
    spans = null;
  }
  spansMemo = { source, schema, spans };
  return spans;
}

/**
 * #1456: locate a suggestion by its anchor's SOURCE range when its text is
 * found nowhere in the projected text — a quote that starts or ends at a
 * token's edge (`<kbd>K</kbd>`, a padded code span, a single-tilde strike, a
 * line's `## ` / `- ` / `> ` prefix) or spans several textblocks. The source
 * is projected with every node's span (`buildPmWithSpans`); the top-level
 * block holding the anchor must equal the live doc's, so the positions carry
 * over. A range edge inside a leaf whose bytes are its text maps
 * character-for-character; inside any other leaf (an atom, text holding an
 * escape or a line prefix) it widens to the leaf's edge. Null when the block
 * differs or holds no inline leaf.
 */
function resolveAnchorBySource(doc: PMNode, source: string, from: number, to: number): { from: number; to: number } | null {
  const projected = spansFor(source, doc.type.schema);
  if (projected === null || projected.doc.childCount !== doc.childCount) return null;
  const index = projected.blocks.findIndex((b) => from >= b.from && from < b.to);
  if (index < 0) return null;
  const top = projected.doc.child(index);
  if (!top.eq(doc.child(index))) return null;
  let topPos = 0;
  for (let i = 0; i < index; i++) topPos += doc.child(i).nodeSize;
  const leaves: Array<{ pos: number; size: number; regular: boolean; from: number; to: number }> = [];
  top.descendants((node, pos) => {
    if (!node.isInline) return true;
    const span = projected.spans.get(node);
    if (span === undefined) return false;
    const regular = node.isText && span.to - span.from === (node.text ?? "").length;
    leaves.push({ pos: topPos + 1 + pos, size: node.nodeSize, regular, from: span.from, to: span.to });
    return false;
  });
  if (leaves.length === 0) return null;
  let start = leaves[leaves.length - 1]!.pos + leaves[leaves.length - 1]!.size;
  for (const leaf of leaves) {
    if (from >= leaf.to) continue;
    start = from <= leaf.from || !leaf.regular ? leaf.pos : leaf.pos + (from - leaf.from);
    break;
  }
  let end = leaves[0]!.pos;
  for (let k = leaves.length - 1; k >= 0; k--) {
    const leaf = leaves[k]!;
    if (to <= leaf.from) continue;
    end = to >= leaf.to || !leaf.regular ? leaf.pos + leaf.size : leaf.pos + (to - leaf.from);
    break;
  }
  return { from: Math.min(start, end), to: end };
}

/**
 * Collision test copied (not imported — this operates on PM positions, not
 * DOM text offsets) from suggestion-decor.ts's `applySuggestionSpans.collides`:
 * two zero-length points never collide; a zero-length point collides with a
 * nonzero range only when STRICTLY inside it (touching a boundary is fine —
 * that's what lets an `insert`'s point sit at another suggestion's own `end`
 * without colliding with it).
 */
function collides(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  const aIsPoint = aStart === aEnd;
  const bIsPoint = bStart === bEnd;
  if (aIsPoint && bIsPoint) return false;
  if (aIsPoint) return aStart > bStart && aStart < bEnd;
  if (bIsPoint) return bStart > aStart && bStart < aEnd;
  return aStart < bEnd && bStart < aEnd;
}

/** Build the `<ins>` widget DOM node. `textContent` only — a replacement containing HTML-looking text must render as literal characters, never markup. */
function makeInsWidget(id: string, replacement: string): HTMLElement {
  const ins = document.createElement("ins");
  ins.className = "dm-suggest-ins";
  ins.dataset.dmSuggestionId = id;
  ins.textContent = replacement;
  return ins;
}

/**
 * #1172 Unit 6: the display-only row an added-row suggestion draws inside an
 * editable table, between its rows (a widget, so nothing is written into the
 * table's PM-managed DOM): one cell per header column, each holding its text
 * in an `<ins>`, aligned as the header's cell. `textContent` only, as above.
 */
function makeAddedRowWidget(id: string, texts: readonly string[], align: readonly (string | null)[]): HTMLElement {
  const tr = document.createElement("tr");
  tr.className = "dm-suggest-added-row";
  tr.dataset.dmSuggestionId = id;
  tr.contentEditable = "false";
  align.forEach((textAlign, i) => {
    const td = document.createElement("td");
    if (textAlign !== null && textAlign !== "") td.style.textAlign = textAlign;
    td.appendChild(makeInsWidget(id, texts[i] ?? ""));
    tr.appendChild(td);
  });
  return tr;
}

/**
 * The PM position an added row goes at: before body row `bodyRow` (PM row
 * `bodyRow + 1`, the header being row 0), or the end of the table's content
 * when that is one past its last row. Null when the table has fewer rows.
 */
function addedRowPos(table: TableBlock, bodyRow: number): number | null {
  if (!Number.isInteger(bodyRow) || bodyRow < 0 || bodyRow + 1 > table.node.childCount) return null;
  let at = table.pos + 1;
  for (let r = 0; r <= bodyRow; r++) at += table.node.child(r).nodeSize;
  return at;
}

/** #1458 verify: a top-level `codeBlock` and its source range in the current source. */
interface CodeBlockSpan {
  pos: number;
  node: PMNode;
  from: number;
  to: number;
}

/** Every top-level code block, located in `source` in order by the bytes it renders (an unchanged block renders its slice), at a line start. */
function codeBlocksIn(doc: PMNode, source: string): CodeBlockSpan[] {
  const out: CodeBlockSpan[] = [];
  let cursor = 0;
  doc.forEach((node, pos) => {
    if (node.type.name !== "codeBlock") return;
    const text = renderCodeBlock(node);
    if (text === null || text === "") return;
    // A top-level block starts a line: a match inside a longer line (indented
    // code nested deeper in a list, say) is not this block.
    let from = source.indexOf(text, cursor);
    while (from > 0 && source[from - 1] !== "\n") from = source.indexOf(text, from + 1);
    if (from === -1) return;
    out.push({ pos, node, from, to: from + text.length });
    cursor = from + text.length;
  });
  return out;
}

/** The code a whole-block replacement for a code block holds (its markdown parsed), or the replacement itself when it is not one code block. */
function replacementCode(replacement: string): string {
  try {
    const root = parseBlockMdast(replacement);
    const only = root.children.length === 1 ? root.children[0] : undefined;
    return only !== undefined && only.type === "code" ? only.value : replacement;
  } catch {
    return replacement;
  }
}

/** The display-only block a whole code block replacement draws after the struck block: the new code, in an `<ins>`. */
function makeCodeInsWidget(id: string, code: string): HTMLElement {
  const box = document.createElement("div");
  box.className = "dm-suggest-code-ins";
  box.contentEditable = "false";
  box.appendChild(makeInsWidget(id, code));
  return box;
}

/**
 * Full recompute: parse `source` for suggestions, resolve each one's anchor
 * against `doc`'s own textblocks, and build the DecorationSet. Runs at plugin
 * init and whenever a transaction carries `ISLAND_GUARD_BYPASS` (a full
 * re-projection after a source change/adopt) — see `apply` below for the
 * cheaper per-keystroke path.
 */
function buildDecorations(doc: PMNode, source: string): DecorationSet {
  const suggestions = suggestionsForDoc(source);
  const blocks = collectTextBlocks(doc);
  const decorations: Decoration[] = [];
  const claimed: { start: number; end: number }[] = [];
  // #1172: a suggestion anchored in a table is painted by the table island
  // itself (pm-island-paint.ts), with the Read surface's per-block items — an
  // island is an atom, so the textblock walk below can never reach it.
  const islands = tableIslandsIn(doc, source);
  const islandItems = new Map<TableIsland, SuggestionSpanItem[]>();
  // #1172 Unit 4: in an editable table a cell quote is an ordinary textblock
  // match below; a row-line anchor strikes the row's changed cells, as on an
  // island (pm-table-paint.ts).
  // Located only for a row-line anchor, which most documents never have.
  let tables: TableBlock[] | null = null;
  // #1458 verify: located only when a suggestion could be a whole code block's.
  let codes: CodeBlockSpan[] | null = null;

  for (const s of suggestions) {
    const table =
      s.tableRow === undefined
        ? undefined
        : (tables ??= tableBlocksIn(doc, source)).find((t) => s.anchorFrom >= t.from && s.anchorFrom < t.to);
    if (table !== undefined && s.tableRow !== undefined) {
      const addedRow = s.tableRow.addedRow;
      if (addedRow !== undefined) {
        const at = addedRowPos(table, s.tableRow.bodyRow);
        const header = table.node.child(0);
        if (at !== null && header.childCount > 0) {
          const align: (string | null)[] = [];
          header.forEach((cell) => align.push(typeof cell.attrs["align"] === "string" ? cell.attrs["align"] : null));
          const id = s.id;
          decorations.push(
            Decoration.widget(at, () => makeAddedRowWidget(id, addedRow, align), {
              side: 1,
              key: `dm-added-row:${id}:${JSON.stringify([addedRow, align])}`,
              ignoreSelection: true,
            })
          );
        }
        continue;
      }
      for (const cell of s.tableRow.cells) {
        const range = tableCellContentRange(table, s.tableRow.bodyRow + 1, cell.column);
        if (range === null) continue;
        if (range.to > range.from) {
          decorations.push(
            Decoration.inline(range.from, range.to, { nodeName: "del", class: "dm-suggest-del", "data-dm-suggestion-id": s.id })
          );
        }
        const added = cell.added;
        if (added !== null) decorations.push(Decoration.widget(range.to, () => makeInsWidget(s.id, added), { side: 1 }));
      }
      continue;
    }
    // #1458 verify: a whole-block suggestion on a code block (indented,
    // CRLF or empty code, or a replacement that changes the fence) anchors on
    // the block's whole slice, fences or line prefixes included, which never
    // occurs in the block's text: strike the block, and draw the new code
    // after it.
    if (s.op !== "insert" && s.anchorText.length > 0) {
      const code = (codes ??= codeBlocksIn(doc, source)).find(
        (c) => s.anchorFrom <= c.from && s.anchorFrom + s.anchorText.length >= c.to
      );
      if (code !== undefined) {
        const end = code.pos + code.node.nodeSize;
        if (claimed.some((c) => collides(code.pos, end, c.start, c.end))) continue;
        claimed.push({ start: code.pos, end });
        decorations.push(Decoration.node(code.pos, end, { class: "dm-suggest-del", "data-dm-suggestion-id": s.id }));
        if (s.op !== "delete") {
          const added = replacementCode(s.replacement);
          decorations.push(Decoration.widget(end, () => makeCodeInsWidget(s.id, added), { side: 1, ignoreSelection: true }));
        }
        continue;
      }
    }
    const island = islands.find((i) => s.anchorFrom >= i.from && s.anchorFrom < i.to);
    if (island !== undefined) {
      const items = islandItems.get(island) ?? [];
      items.push({
        id: s.id,
        op: s.op,
        anchorText: s.anchorText,
        replacement: s.replacement,
        occurrenceIndex: occurrenceIndexIn(island.rawText, s.anchorText, s.anchorFrom - island.from),
        ...(s.tableRow !== undefined ? { tableRow: s.tableRow } : {}),
        ...(s.changed !== undefined ? { changed: s.changed } : {}),
      });
      islandItems.set(island, items);
      continue;
    }
    const occurrenceIndex = occurrenceIndexIn(source, s.anchorText, s.anchorFrom);
    const raw = resolveAnchorInBlocks(blocks, s.anchorText, occurrenceIndex);
    let match: { from: number; to: number } | null = raw;
    // #1532: a replace that matched its quote verbatim strikes and inserts
    // only its changed core, at the same occurrence (a quote #1511 widened
    // otherwise shows the words grown around the edit as removed and re-added).
    // A stripped-fallback or source-range match is not offset-for-offset with
    // the quote, so it keeps the whole quote.
    let added = s.replacement;
    let narrowed = false;
    if (raw !== null && s.op === "replace" && s.changed !== undefined) {
      const { prefix, suffix } = s.changed;
      match = {
        from: localOffsetToPmPos(raw.block, raw.at + prefix),
        to: localOffsetToPmPos(raw.block, raw.at + s.anchorText.length - suffix),
      };
      added = s.replacement.slice(prefix, s.replacement.length - suffix);
      narrowed = true;
    }
    if (match === null) {
      // Raw-anchor miss: the anchor window contains inline markdown syntax
      // the projected text doesn't (a type-over crossing a `**bold**`
      // boundary, or a window spanning an image). Retry with the syntax-
      // stripped variant at the SAME occurrence index — `occurrenceIndexIn`
      // counts exactly this stripped form when the raw anchor is absent from
      // its projection (an image-spanning window, #231) and otherwise a lower
      // bound on the right occurrence, at least as close as the fixed 0 it
      // replaced — mirrors applySuggestionSpans' fallback; see
      // stripInlineMarkdown.
      const stripped = stripInlineMarkdown(s.anchorText);
      if (stripped !== s.anchorText && stripped.length > 0) {
        match = resolveAnchorInBlocks(blocks, stripped, occurrenceIndex);
      }
    }
    // #1456: neither form occurs in the projected text (a quote cut at a
    // token's edge, or one spanning textblocks): locate it by its source range.
    if (match === null) match = resolveAnchorBySource(doc, source, s.anchorFrom, s.anchorTo);
    if (match === null) continue; // anchor doesn't occur in the projected doc at all — best-effort, skip

    const claimStart = s.op === "insert" ? match.to : match.from;
    const claimEnd = match.to;
    if (claimed.some((c) => collides(claimStart, claimEnd, c.start, c.end))) continue;
    claimed.push({ start: claimStart, end: claimEnd });

    if (s.op !== "insert" && match.to > match.from) {
      decorations.push(
        Decoration.inline(match.from, match.to, {
          nodeName: "del",
          class: "dm-suggest-del",
          "data-dm-suggestion-id": s.id,
        })
      );
    }
    if (s.op !== "delete") {
      // Display the replacement as it would READ once accepted — a cross-
      // boundary type-over's replacement carries surviving inline delimiters
      // (`**`…) from the source window (display-only; the marker payload and
      // what accept splices are untouched).
      const display = stripInlineMarkdown(added);
      // A narrowed core that only deletes (a space removed) inserts nothing.
      if (!narrowed || display !== "") {
        decorations.push(Decoration.widget(match.to, () => makeInsWidget(s.id, display), { side: 1 }));
      }
    }
  }

  for (const [island, items] of islandItems) decorations.push(islandSuggestionsDecoration(island, items));

  return DecorationSet.create(doc, decorations);
}

/**
 * Tiptap extension installing the suggestion-decoration plugin. Ordinary
 * (typing) transactions only `DecorationSet.map` — no per-marker O(doc)
 * re-scan on every keystroke, per the story's NFR. That means a decoration's
 * exact span can drift out of sync with the live text between re-projections
 * (e.g. the user edits inside an anchored quote): the drift is display-only
 * and self-heals on the next full recompute (source change/adopt), which is
 * an accepted trade-off, not a bug.
 */
/** One-entry memo of the suggestion anchors' source ranges, for the pending-block check below. */
let anchorRangesMemo: { source: string; ranges: Array<{ from: number; to: number }> } | null = null;

function suggestionAnchorRanges(source: string): Array<{ from: number; to: number }> {
  if (anchorRangesMemo !== null && anchorRangesMemo.source === source) return anchorRangesMemo.ranges;
  let ranges: Array<{ from: number; to: number }> = [];
  try {
    ranges = suggestionsForDoc(source).map((s) => ({ from: s.anchorFrom, to: s.anchorTo }));
  } catch {
    ranges = [];
  }
  anchorRangesMemo = { source, ranges };
  return ranges;
}

/**
 * #1460 U4 (spec D11): the anchors of suggestions that sit in a still-pending
 * block (pm-hydrate.ts) of `doc` — a pending atom shows its raw slice, so the
 * suggestion would not paint there until an idle slice reached it.
 */
function anchorsInPendingBlocks(doc: PMNode, source: string): Array<{ from: number; to: number }> {
  const pending: Array<{ from: number; to: number }> = [];
  doc.forEach((child) => {
    const span = pendingNodeSpan(child);
    if (span !== null) pending.push(span);
  });
  if (pending.length === 0) return [];
  return suggestionAnchorRanges(source).filter((a) => pending.some((p) => a.from < p.to && a.to > p.from));
}

export function suggestionDecorExtensions(options: SuggestionDecorOptions): AnyExtension[] {
  const { getSource } = options;
  const pluginKey = new PluginKey<DecorationSet>("suggestionDecor");

  const extension: AnyExtension = Extension.create({
    name: "suggestionDecor",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: pluginKey,
          state: {
            init(_config, state) {
              return buildDecorations(state.doc, getSource());
            },
            apply(tr, oldSet, _oldState, newState) {
              if (tr.getMeta(ISLAND_GUARD_BYPASS) === true) {
                return buildDecorations(newState.doc, getSource());
              }
              if (!tr.docChanged) return oldSet;
              return oldSet.map(tr.mapping, tr.doc);
            },
          },
          props: {
            decorations(state) {
              return pluginKey.getState(state);
            },
          },
          // #1460 U4 (spec D11): a suggestion anchored in a still-pending
          // block hydrates that block so it paints. Scheduled, never inside
          // decoration building (a hydration is a transaction of its own,
          // whose rebuild above then paints it). The margin geometry, by
          // contrast, never hydrates.
          view(editorView) {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const check = (view: typeof editorView): void => {
              if (timer !== null) return;
              let anyPending = false;
              view.state.doc.forEach((child) => {
                if (child.type.name === "pendingBlock") anyPending = true;
              });
              if (!anyPending) return;
              timer = setTimeout(() => {
                timer = null;
                if (view.isDestroyed) return;
                const source = getSource();
                const anchors = anchorsInPendingBlocks(view.state.doc, source);
                if (anchors.length > 0) hydratePendingRangesFor(view.state.schema, source, anchors);
              }, 0);
            };
            check(editorView);
            return {
              update(view, prevState) {
                if (view.state.doc !== prevState.doc) check(view);
              },
              destroy() {
                if (timer !== null) clearTimeout(timer);
                timer = null;
              },
            };
          },
        }),
      ];
    },
  });

  return [extension];
}
