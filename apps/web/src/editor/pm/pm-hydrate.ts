// One-model editor, unit U1b (#1451, spec specs/one-model-editor-design.md D11):
// progressive projection. A large document opens with only its first
// ~16 KB projected (md-to-pm.ts `parseMarkdownToPmProgressive`); every later
// top-level block is a `pendingBlock` atom holding its verbatim slice. This
// module turns those atoms into the full parse's nodes:
//
//  - in idle slices of at most `sliceMs` each, nearest the viewport first,
//    then top to bottom — one transaction per slice;
//  - synchronously, all at once (`hydrateAll`), before any input in an
//    editable view (the input guard plugin below), before printing, and
//    before any `parseMarkdownToPm` of the same source (md-to-pm.ts's
//    registry), so no edit or suggest flush ever sees a pending block;
//  - #1460 U4: synchronously, PER BLOCK (`hydrateBlocks` / `hydrateRange`),
//    where a read-only view needs one place projected and no more: the block
//    a pointer hovers or lands in, the blocks a drag can reach next (ahead of
//    it, within a viewport), the blocks a copy or a drag out spans, a comment
//    anchor's, a reveal's, the focused-anchor cue's, a suggestion's paint
//    (md-to-pm.ts's `hydratePendingRangeFor`).
//
// Every hydration replaces the SAME block in two places in lock-step: the
// editor doc (found by node identity) and the serializer's baseline
// ParseResult (by index), whose `blocks[i]` becomes the full parse's range.
// A hydrated node's bytes equal its slice (the projection's round-trip probe
// or its island), so a hydration never changes what the document serializes
// to, and its transaction is marked so nothing treats it as an edit:
// `PM_HYDRATE_META` (pm-editor.tsx's onUpdate/onTransaction skip it),
// `ISLAND_GUARD_BYPASS` (the island guard, suggest capture and the table
// plugins stand down, as for a re-projection), and `addToHistory: false`.
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { findCommentRegions } from "@draftmesh/contracts";

import { hydrateRange, registerPendingHydration, rememberPmParse, type ParseResult, type PmBlockRange } from "./md-to-pm";
import { approxPmPosForSourceOffsetInBlock, pmPosForSourceOffsetInBlock } from "./pm-anchor-range";
import { ISLAND_GUARD_BYPASS, readOnlyAtomEdgeSelection } from "./pm-islands";

/** Transaction meta on every hydration transaction. */
export const PM_HYDRATE_META = "pmProgressiveHydrate";

export function hasPendingBlocks(parse: ParseResult): boolean {
  return parse.blocks.some((block) => block.pending === true);
}

/**
 * #1460 U4: the indices of `blocks`' PENDING ranges that source range
 * `[from, to)` touches. A collapsed range (`from === to`) names the block that
 * contains `from`, if that block is pending.
 */
export function pendingBlockIndicesInRange(blocks: readonly PmBlockRange[], from: number, to: number): number[] {
  const end = to > from ? to : from + 1;
  const out: number[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (block.pending === true && block.from < end && block.to > from) out.push(i);
  }
  return out;
}

/** The source span a `pendingBlock` atom holds, or null for any other node. */
export function pendingNodeSpan(node: PMNode): { from: number; to: number } | null {
  if (node.type.name !== "pendingBlock") return null;
  const { rawText, sourceFrom } = node.attrs as { rawText?: unknown; sourceFrom?: unknown };
  if (typeof rawText !== "string" || typeof sourceFrom !== "number") return null;
  return { from: sourceFrom, to: sourceFrom + rawText.length };
}

/**
 * #1460 U4: the source span covering every `pendingBlock` atom among the
 * top-level children of `doc` that PM range `[from, to]` covers, or null when
 * it covers none. A range covers a child it overlaps (a range that merely
 * ends on a child's edge does not); a collapsed range on a pending atom's
 * edge counts it — both neighbours when it sits between two. Positions are
 * `doc`'s; a pending atom carries its own source offset (`sourceFrom`), so no
 * parse is needed to name it.
 */
export function pendingSourceSpanInPmRange(doc: PMNode, from: number, to: number): { from: number; to: number } | null {
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  let span: { from: number; to: number } | null = null;
  doc.forEach((child, offset) => {
    const end = offset + child.nodeSize;
    const covered = lo === hi ? offset <= lo && lo <= end : offset < hi && end > lo;
    if (!covered) return;
    const own = pendingNodeSpan(child);
    if (own === null) return;
    span = span === null ? own : { from: Math.min(span.from, own.from), to: Math.max(span.to, own.to) };
  });
  return span;
}

/**
 * #1460 U4: a DOM selection mapped into a view's doc. An endpoint that sits
 * INSIDE a still-pending block's drawn text has no PM position of its own (the
 * atom has no interior), so the range is widened to cover that whole atom —
 * which is what makes `pendingSourceSpanInPmRange` name it, so it gets
 * hydrated — and the exact byte the endpoint named is kept beside it
 * (`fromSource` / `toSource`, an absolute source offset) for the hydration to
 * put the selection back on once the block is projected.
 */
export interface DomPmRange {
  from: number;
  to: number;
  fromSource?: number;
  toSource?: number;
  /** The live selection runs from `to` back to `from` (its anchor is the end): an upward drag. */
  backward?: boolean;
}

const DISPLAY_HIDDEN_TOKEN = "@draftmesh{";

/**
 * A visible-text offset into a pending block's drawn text as an offset into
 * its `rawText`: the drawn text is `rawText` with every `@draftmesh{` comment
 * hidden (pm-schema.ts `stripMarkerCommentsForDisplay`), so each hidden
 * comment before the point is added back. A point exactly at a hidden
 * comment's start stays before it. JS-string indices throughout.
 */
function displayToRawOffset(rawText: string, display: number): number {
  let raw = 0;
  let shown = 0;
  for (const region of findCommentRegions(rawText)) {
    const inner = rawText.slice(region.start + 4, region.end - 3).trim();
    if (!inner.startsWith(DISPLAY_HIDDEN_TOKEN)) continue;
    const visible = region.start - raw;
    if (shown + visible >= display) break;
    shown += visible;
    raw = region.end;
  }
  return Math.min(rawText.length, raw + (display - shown));
}

/** The `pendingBlock` atom whose drawn element holds DOM point `node`, with its position, or null. */
function pendingAtomAtDom(view: EditorView, node: Node): { pos: number; atom: PMNode; el: Element } | null {
  const root = view.dom;
  let el: Node | null = node;
  while (el !== null && el !== root) {
    if (el instanceof Element && el.hasAttribute("data-pending-block")) break;
    el = el.parentNode;
  }
  if (el === null || el === root || !(el instanceof Element) || el.parentNode === null) return null;
  const index = Array.prototype.indexOf.call(el.parentNode.childNodes, el) as number;
  const pos = view.posAtDOM(el.parentNode, index);
  const atom = view.state.doc.nodeAt(pos);
  if (atom === null || atom.type.name !== "pendingBlock" || view.nodeDOM(pos) !== el) return null;
  return { pos, atom, el };
}

/** One DOM range endpoint as a PM position (see {@link DomPmRange}); `side` -1 is a start, 1 an end. */
function mapDomEndpoint(
  view: EditorView,
  container: Node,
  offset: number,
  side: -1 | 1
): { pos: number; source?: number } | null {
  const pending = pendingAtomAtDom(view, container);
  if (pending === null) {
    const pos = view.posAtDOM(container, offset);
    return pos < 0 ? null : { pos };
  }
  const { pos, atom, el } = pending;
  const span = pendingNodeSpan(atom);
  const before = el.ownerDocument.createRange();
  before.setStart(el, 0);
  before.setEnd(container, offset);
  const display = before.toString().length;
  const result: { pos: number; source?: number } = { pos: side < 0 ? pos : pos + atom.nodeSize };
  if (span !== null) result.source = span.from + displayToRawOffset(String(atom.attrs["rawText"]), display);
  return result;
}

/**
 * #1460 U4: DOM range `range` mapped into `view`'s doc (see {@link DomPmRange});
 * null when an endpoint cannot be mapped. The caller checks the range lies in
 * the view.
 */
export function domRangeToPm(view: EditorView, range: Range): DomPmRange | null {
  try {
    const a = mapDomEndpoint(view, range.startContainer, range.startOffset, -1);
    const b = mapDomEndpoint(view, range.endContainer, range.endOffset, 1);
    if (a === null || b === null) return null;
    // A DOM range is normalised (start before end), so `a` is the start.
    const out: DomPmRange = { from: Math.min(a.pos, b.pos), to: Math.max(a.pos, b.pos) };
    if (a.source !== undefined) out.fromSource = a.source;
    if (b.source !== undefined) out.toSource = b.source;
    return out;
  } catch {
    return null;
  }
}

/**
 * #1460 U4: the PM range of the live DOM selection when it lies wholly in a
 * NON-editable `view` (see {@link domRangeToPm}); null when the view is
 * editable (its state selection is the truth), when there is no DOM selection
 * in it, or when it cannot be mapped. A read-only view's state selection
 * follows the DOM only on the `selectionchange` that ProseMirror may not have
 * seen yet, so the DOM is what a reader actually selected. A range with an
 * endpoint inside a still-pending block covers that whole block.
 */
export function readOnlyDomSelectionRange(view: EditorView): DomPmRange | null {
  if (view.editable) return null;
  const root = view.dom;
  const sel = root.ownerDocument.defaultView?.getSelection() ?? null;
  if (sel === null || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const mapped = domRangeToPm(view, range);
  if (mapped !== null && !sel.isCollapsed && (sel.anchorNode !== range.startContainer || sel.anchorOffset !== range.startOffset)) {
    mapped.backward = true;
  }
  return mapped;
}

/**
 * The baseline half of a hydration, pure: project the pending blocks of
 * `parse` named by `order` (in that order, until `stop()` — checked after
 * each block, so at least one is done) and return the advanced parse plus,
 * for each replaced child, the node that replaces it. Non-pending indices
 * are skipped. `next.doc` is `parse.doc` with those children swapped, so the
 * full parse is reached exactly when no block is left pending.
 */
export function hydrateParse(
  schema: Schema,
  parse: ParseResult,
  order: Iterable<number>,
  stop: () => boolean = () => false
): { next: ParseResult; replaced: Map<PMNode, PMNode> } {
  const blocks: PmBlockRange[] = parse.blocks.slice();
  let content = parse.doc.content;
  const replaced = new Map<PMNode, PMNode>();
  for (const i of order) {
    const range = blocks[i];
    if (range === undefined || range.pending !== true) continue;
    const { node, range: full } = hydrateRange(schema, parse.source, range);
    replaced.set(content.child(i), node);
    content = content.replaceChild(i, node);
    blocks[i] = full;
    if (stop()) break;
  }
  if (replaced.size === 0) return { next: parse, replaced };
  return {
    next: Object.freeze({ doc: parse.doc.copy(content), blocks: Object.freeze(blocks) as PmBlockRange[], source: parse.source }),
    replaced,
  };
}

/**
 * A selection endpoint across a hydration transaction `tr`. `pos` is its
 * position before `tr`; `source`, when set, is the source byte it named inside
 * a pending atom (whose start, for a range start, or end, for a range end, is
 * `pos`). When that atom is one of the replaced `sites` and is a top-level
 * child whose block `parse` describes, the endpoint lands on that byte inside
 * the projection — exactly where the block maps positions, approximately
 * (never past the byte) where it does not, and on the projection's NEAR edge
 * (its end for a start, its start for an end) where it holds no text at all,
 * so a range never grows past what the reader selected. Any other endpoint
 * is mapped.
 */
function placeEndpoint(
  tr: Transaction,
  sites: ReadonlyArray<{ pos: number; size: number; node: PMNode }>,
  parse: ParseResult,
  pos: number,
  source: number | undefined,
  side: -1 | 1
): number {
  const mapped = tr.mapping.map(pos, side);
  if (source === undefined) return mapped;
  const site = sites.find((s) => (side < 0 ? s.pos === pos : s.pos + s.size === pos));
  if (site === undefined) return mapped;
  const start = tr.mapping.map(site.pos, -1);
  const $start = tr.doc.resolve(start);
  if ($start.depth !== 0 || tr.doc.nodeAt(start) !== site.node) return mapped;
  const index = $start.index(0);
  const block = parse.blocks[index];
  if (block === undefined || index >= parse.doc.childCount || parse.doc.child(index) !== site.node) return mapped;
  const local =
    pmPosForSourceOffsetInBlock(site.node, parse.source, block, source, side) ??
    approxPmPosForSourceOffsetInBlock(site.node, parse.source, block, source, side);
  if (local !== null) return start + local;
  return side < 0 ? start + site.node.nodeSize : start;
}

/** A DOM selection's two ends, as the browser holds them. */
interface ReaderEndpoints {
  anchorNode: Node | null;
  anchorOffset: number;
  focusNode: Node | null;
  focusOffset: number;
}

function readerEndpoints(view: EditorView): ReaderEndpoints | null {
  const sel = view.dom.ownerDocument.getSelection();
  if (sel === null || sel.rangeCount === 0) return null;
  return { anchorNode: sel.anchorNode, anchorOffset: sel.anchorOffset, focusNode: sel.focusNode, focusOffset: sel.focusOffset };
}

/**
 * #1475: after a hydration re-placed a read-only view's selection while
 * ProseMirror did NOT own the DOM selection, put the DOM selection back on the
 * reader's own ends wherever they survived and, where one sat in a block the
 * hydration replaced, on the state selection's end there. ProseMirror writes
 * the state selection to the DOM only while focus is on (or around) the view,
 * not while it sits in an island, which a press there focuses: the browser
 * has then left a replaced block's end on that block's parent, and
 * ProseMirror's next read of it would take that for the reader's. Where
 * ProseMirror owns the selection it does that write itself (deferred mid-drag
 * in Chromium), so this stands down; it also does nothing when both ends
 * survived, which is when no DOM under them changed.
 */
function restoreReaderEndpoints(view: EditorView, reader: ReaderEndpoints): void {
  const ownerDocument = view.dom.ownerDocument;
  const sel = ownerDocument.getSelection();
  if (sel === null || view.editable || view.isDestroyed) return;
  // ProseMirror's own test (editorOwnsSelection, read-only).
  const active = ownerDocument.activeElement;
  if (active !== null && active.contains(view.dom)) return;
  const survived = (node: Node | null): node is Node => node !== null && node.isConnected && view.dom.contains(node);
  if (survived(reader.anchorNode) && survived(reader.focusNode)) return;
  try {
    const { anchor: stateAnchor, head: stateHead } = view.state.selection;
    const anchor = survived(reader.anchorNode)
      ? { node: reader.anchorNode, offset: reader.anchorOffset }
      : view.domAtPos(stateAnchor);
    const focus = survived(reader.focusNode)
      ? { node: reader.focusNode, offset: reader.focusOffset }
      : view.domAtPos(stateHead);
    if (
      sel.anchorNode === anchor.node &&
      sel.anchorOffset === anchor.offset &&
      sel.focusNode === focus.node &&
      sel.focusOffset === focus.offset
    ) {
      return;
    }
    sel.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
  } catch {
    // A point the selection cannot take keeps what the browser holds.
  }
}

interface IdleDeadline {
  timeRemaining(): number;
}

/** The idle-callback pair, injectable for tests. */
export interface HydrationScheduler {
  request(callback: (deadline: IdleDeadline) => void): unknown;
  cancel(handle: unknown): void;
}

export interface HydrationOptions {
  view: EditorView;
  /** The serializer baseline (pm-editor.tsx's parseRef); its doc's children are the editor doc's. */
  getParse(): ParseResult;
  setParse(parse: ParseResult): void;
  /** Wall-time ceiling per idle slice (capped further by the idle deadline; half goes to projection). */
  sliceMs?: number;
  scheduler?: HydrationScheduler;
  now?: () => number;
  /** Called once, after the last pending block is hydrated (not on cancel). */
  onComplete?: () => void;
}

export interface Hydration {
  /** Hydrate every remaining pending block now, in one transaction. */
  hydrateAll(): void;
  /**
   * #1460 U4: hydrate the pending blocks among `indices` (indices into
   * `getParse().blocks`; any other index is ignored) now, in one transaction.
   */
  hydrateBlocks(indices: readonly number[]): void;
  /** #1460 U4: hydrate the pending blocks source range `[from, to)` touches (see `pendingBlockIndicesInRange`). */
  hydrateRange(from: number, to: number): void;
  /** #1460 U4: `hydrateRange` for several ranges, in one transaction. */
  hydrateRanges(ranges: ReadonlyArray<{ from: number; to: number }>): void;
  /** Stop: no further slices, and the `parseMarkdownToPm` hook is withdrawn. Idempotent. */
  cancel(): void;
  readonly done: boolean;
}

const DEFAULT_SLICE_MS = 8;
/**
 * No slice runs while the user is scrolling (any scroll, wheel or touchmove
 * in the document within this window): a slice's view update costs about as
 * much as its projection, and at 4x CPU throttle one landing between scroll
 * frames dropped a frame (U1b measurement). Hydration resumes when the
 * scroll settles; a block the user scrolls to meanwhile shows its source.
 */
const SCROLL_QUIET_MS = 150;

function defaultScheduler(): HydrationScheduler {
  const w = globalThis as typeof globalThis & {
    requestIdleCallback?: (cb: (deadline: IdleDeadline) => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
  };
  if (typeof w.requestIdleCallback === "function" && typeof w.cancelIdleCallback === "function") {
    const request = w.requestIdleCallback.bind(w);
    const cancel = w.cancelIdleCallback.bind(w);
    // A busy page (a long scroll at 4x throttle) still makes progress.
    return { request: (cb) => request(cb, { timeout: 250 }), cancel: (h) => cancel(h as number) };
  }
  return {
    request: (cb) => setTimeout(() => cb({ timeRemaining: () => DEFAULT_SLICE_MS }), 0),
    cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
}

/** Index of the top-level child at the top of the viewport, or 0 where layout is unavailable (jsdom). */
function viewportTopIndex(view: EditorView): number {
  try {
    const rect = view.dom.getBoundingClientRect();
    const top = Math.max(rect.top, 0) + 1;
    const hit = view.posAtCoords({ left: rect.left + 1, top });
    if (hit === null) return 0;
    return view.state.doc.resolve(hit.pos).index(0);
  } catch {
    return 0;
  }
}

/**
 * Start hydrating `getParse()`'s pending blocks into `view`. With no pending
 * block it returns an already-done handle and schedules nothing.
 */
export function startProgressiveHydration(options: HydrationOptions): Hydration {
  const { view } = options;
  const sliceMs = options.sliceMs ?? DEFAULT_SLICE_MS;
  const scheduler = options.scheduler ?? defaultScheduler();
  const now = options.now ?? (() => performance.now());
  const schema = view.state.schema;

  let done = !hasPendingBlocks(options.getParse());
  let cancelled = false;
  let handle: unknown = null;
  let unregister: () => void = () => {};
  let lastScrollAt = -Infinity;
  const onScroll = (): void => {
    lastScrollAt = now();
  };
  const ownerDocument = view.dom.ownerDocument;
  const ownerWindow = ownerDocument.defaultView;
  const SCROLL_EVENTS = ["scroll", "wheel", "touchmove"] as const;
  // #1460 U4: a printout is the whole document, so everything still pending
  // is projected before the browser lays the page out for print.
  const onBeforePrint = (): void => hydrateAll();
  const listen = (on: boolean): void => {
    for (const type of SCROLL_EVENTS) {
      if (on) ownerDocument.addEventListener(type, onScroll, { capture: true, passive: true });
      else ownerDocument.removeEventListener(type, onScroll, { capture: true });
    }
    if (on) ownerWindow?.addEventListener("beforeprint", onBeforePrint);
    else ownerWindow?.removeEventListener("beforeprint", onBeforePrint);
  };

  const finish = (): void => {
    done = true;
    unregister();
    listen(false);
    if (handle !== null) scheduler.cancel(handle);
    handle = null;
  };

  /**
   * Hydrate pending blocks in `order` until `stop()` says so (checked after
   * each block, so at least one is done), applying them as ONE transaction.
   */
  const hydrate = (order: readonly number[], stop: () => boolean): void => {
    const { next: advanced, replaced } = hydrateParse(schema, options.getParse(), order, stop);
    if (replaced.size === 0) return;
    // #1460 U4: in a read-only view the reader's selection is the DOM's, and
    // ProseMirror writes its STATE selection back over the DOM on this
    // transaction — stale if no `selectionchange` has reached it yet, so a
    // live selection would be clobbered (and a copy would read the wrong
    // range). Read the DOM selection first; it is re-applied below, mapped
    // through the hydration (so a range over a pending atom covers its
    // projection) — a collapsed caret too, and in its own direction. Mid-drag
    // that is what keeps Chromium's gesture alive: a state selection equal to
    // the DOM's is not written back at all, and a write of a caret, or of a
    // range turned round, restarts the drag from the wrong end.
    const domRange = readOnlyDomSelectionRange(view);
    const reader = domRange === null ? null : readerEndpoints(view);

    // The editor side: the same pending nodes, by identity. One the editor
    // no longer holds (gone in a re-projection the caller should have
    // cancelled us for) is skipped there; its baseline still advances, which
    // serializes identically (a pending block's bytes are its slice).
    const { state } = view;
    // Searched at any depth: an edit path the input guard did not see (a
    // programmatic command) may have nested a pending atom, say in a list
    // item, and it must still be swapped for its projection.
    const sites: Array<{ pos: number; size: number; node: PMNode }> = [];
    state.doc.descendants((child, pos) => {
      const node = replaced.get(child);
      if (node !== undefined) sites.push({ pos, size: child.nodeSize, node });
      return node === undefined && !child.isAtom && !child.isTextblock;
    });
    if (sites.length > 0) {
      const tr = state.tr;
      for (let k = sites.length - 1; k >= 0; k--) {
        const site = sites[k]!;
        tr.replaceWith(site.pos, site.pos + site.size, site.node);
      }
      if (domRange !== null) {
        try {
          // An endpoint that sat inside a pending atom goes back on the byte
          // it named, now inside the atom's projection; any other maps.
          const from = placeEndpoint(tr, sites, advanced, domRange.from, domRange.fromSource, -1);
          // Two near-edge or approximate endpoints in one block can cross:
          // the reader then selected nothing that projects, so collapse.
          const to = Math.max(from, placeEndpoint(tr, sites, advanced, domRange.to, domRange.toSource, 1));
          const [anchor, head] = domRange.backward === true ? [to, from] : [from, to];
          // #1475: an endpoint inside an island stays on the island's outer
          // edge, as ProseMirror's own reads of the DOM keep it
          // (pm-islands.ts), rather than moving to the next textblock.
          const kept = readOnlyAtomEdgeSelection(view, tr.doc, anchor, head, (pos, assoc) => tr.mapping.map(pos, assoc));
          tr.setSelection(kept ?? TextSelection.between(tr.doc.resolve(anchor), tr.doc.resolve(head)));
        } catch {
          // An unmappable range keeps the state selection, mapped.
        }
      }
      tr.setMeta(PM_HYDRATE_META, true);
      tr.setMeta(ISLAND_GUARD_BYPASS, true);
      tr.setMeta("addToHistory", false);
      view.dispatch(tr);
      if (reader !== null) restoreReaderEndpoints(view, reader);
    }

    // Keep the baseline's doc the editor's own when their children still
    // agree one for one (pm-serialize.ts trims identical children by `===`),
    // as pm-editor.tsx's seed re-base does. The editor may hold extra trailing
    // children the parse does not (StarterKit's trailing-node paragraph after
    // a final atom); serializeDocument skips those as new empty blocks.
    const live = view.state.doc;
    const content = advanced.doc.content;
    let same = live.childCount >= content.childCount;
    for (let i = 0; same && i < content.childCount; i++) same = live.child(i) === content.child(i);
    const next: ParseResult = same ? Object.freeze({ ...advanced, doc: live }) : advanced;
    const complete = !hasPendingBlocks(next);
    options.setParse(complete ? rememberPmParse(schema, next) : next);
    if (complete) {
      finish();
      options.onComplete?.();
    }
  };

  const pendingOrder = (): number[] => {
    const { blocks } = options.getParse();
    const pending: number[] = [];
    for (let i = 0; i < blocks.length; i++) if (blocks[i]!.pending === true) pending.push(i);
    const first = viewportTopIndex(view);
    // Nearest the viewport first, then the rest top to bottom.
    return [...pending.filter((i) => i >= first), ...pending.filter((i) => i < first)];
  };

  const slice = (deadline: IdleDeadline): void => {
    handle = null;
    if (done || cancelled || view.isDestroyed) return;
    const start = now();
    if (start - lastScrollAt < SCROLL_QUIET_MS) {
      handle = scheduler.request(slice);
      return;
    }
    // Projection gets half the slice: the transaction's view update (DOM for
    // the new nodes, plugin state) costs about as much again, and the whole
    // slice must fit the browser's idle period or a frame drops mid-scroll.
    // A slice forced by the scheduler's timeout (no idle time) still
    // projects one block.
    const budget = Math.min(sliceMs, Math.max(0, deadline.timeRemaining())) / 2;
    hydrate(pendingOrder(), () => now() - start >= budget);
    if (!done && !cancelled) handle = scheduler.request(slice);
  };

  function hydrateAll(): void {
    if (done || cancelled || view.isDestroyed) return;
    hydrate(pendingOrder(), () => false);
  }

  const hydrateBlocks = (indices: readonly number[]): void => {
    if (done || cancelled || view.isDestroyed || indices.length === 0) return;
    hydrate(indices, () => false);
  };

  const hydrateRanges = (ranges: ReadonlyArray<{ from: number; to: number }>): void => {
    if (done || cancelled || view.isDestroyed) return;
    const { blocks } = options.getParse();
    const indices = new Set<number>();
    for (const range of ranges) for (const i of pendingBlockIndicesInRange(blocks, range.from, range.to)) indices.add(i);
    hydrateBlocks([...indices].sort((a, b) => a - b));
  };

  if (!done) {
    unregister = registerPendingHydration(schema, options.getParse().source, hydrateAll, hydrateRanges);
    listen(true);
    handle = scheduler.request(slice);
  }

  return {
    hydrateAll,
    hydrateBlocks,
    hydrateRange: (from, to) => hydrateRanges([{ from, to }]),
    hydrateRanges,
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      finish();
    },
    get done() {
      return done;
    },
  };
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "OS"]);

/**
 * #1460 U4: the top-level child of `view`'s doc an event landed on — found by
 * walking up from its target to a direct child of `view.dom` (layout-free, so
 * it holds in jsdom too), else by the pointer's coordinates.
 */
function topLevelChildAt(view: EditorView, event: Event): PMNode | null {
  const doc = view.state.doc;
  let el: Node | null = event.target instanceof Node ? event.target : null;
  while (el !== null && el.parentNode !== view.dom) el = el.parentNode;
  try {
    if (el !== null) {
      const index = doc.resolve(view.posAtDOM(el, 0)).index(0);
      return index < doc.childCount ? doc.child(index) : null;
    }
    const point = "touches" in event ? (event as TouchEvent).touches[0] : (event as MouseEvent);
    if (point === undefined) return null;
    const hit = view.posAtCoords({ left: point.clientX, top: point.clientY });
    if (hit === null) return null;
    const index = doc.resolve(hit.inside >= 0 ? hit.inside : hit.pos).index(0);
    return index < doc.childCount ? doc.child(index) : null;
  } catch {
    return null;
  }
}

/** The DOM caret position at client point `(x, y)`, or null where the browser cannot say (jsdom). */
function caretAtPoint(doc: Document, x: number, y: number): { node: Node; offset: number } | null {
  // Neither exists in jsdom, whatever lib.dom says.
  const d = doc as unknown as {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  try {
    if (typeof d.caretPositionFromPoint === "function") {
      const p = d.caretPositionFromPoint(x, y);
      return p === null ? null : { node: p.offsetNode, offset: p.offset };
    }
    if (typeof d.caretRangeFromPoint === "function") {
      const r = d.caretRangeFromPoint(x, y);
      return r === null ? null : { node: r.startContainer, offset: r.startOffset };
    }
  } catch {
    // An engine that refuses the point names none.
  }
  return null;
}

/**
 * #1460 U4: the source spans of the pending top-level blocks of `view` whose
 * boxes meet client-coordinate band `[top, bottom]`. Top-level blocks stack
 * down the page in document order, so the first one reaching `top` is found by
 * a binary search and the walk stops at the first one past `bottom`: a few
 * rect reads, whatever the document's length. Empty where layout is
 * unavailable (jsdom: `view.dom` has no height) — a caller then projects no
 * more than the block it already names. Read only on an input event, never
 * from a render or a geometry read.
 */
function pendingSpansInBand(view: EditorView, top: number, bottom: number): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  if (!(bottom > top)) return out;
  const root = view.dom.getBoundingClientRect();
  if (root.height === 0 || root.bottom < top || root.top > bottom) return out;
  const doc = view.state.doc;
  const offsets: number[] = [];
  doc.forEach((_child, offset) => {
    offsets.push(offset);
  });
  const rectAt = (i: number): DOMRect | null => {
    const dom = view.nodeDOM(offsets[i]!);
    return dom instanceof Element ? dom.getBoundingClientRect() : null;
  };
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const rect = rectAt(mid);
    if (rect !== null && rect.bottom < top) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < offsets.length; i++) {
    const child = doc.child(i);
    const span = pendingNodeSpan(child);
    const rect = rectAt(i);
    if (rect !== null && rect.top > bottom) break;
    if (span !== null) out.push(span);
  }
  return out;
}

/**
 * Project pending blocks before the user works in the view, so every edit and
 * every toolbar or menu command acts on the full projection (and the island
 * guard, suggest capture, the anchor paths and the toolbar never meet a
 * pending block), while a reader who only reads pays for no more than they
 * touch:
 *
 *  - in an EDITABLE view, EVERYTHING, synchronously, on the first key (other
 *    than a bare modifier), input, composition, paste, cut or drop — an edit
 *    can reach anywhere — and on the first pointer or touch press too: a
 *    selection made there is what a toolbar command acts on, and the toolbar
 *    sits outside the view where this guard never sees it (#1460 U4 kept
 *    this; it is what keeps Edit and Suggest whole-document);
 *  - in a READ-ONLY view (#1460 U4), the block a pointer hovers over or a
 *    pointer or touch press lands in, so a caret or a drag starts on
 *    projected text (the hover is what lets Chromium's own selection gesture
 *    survive: a press whose block is projected under it is taken over, see
 *    `pointer`); and, AHEAD of
 *    a primary-button drag, the blocks it can reach next — on the press,
 *    every pending block from the press point down to a viewport below the
 *    window; while the button is held, on each move and each scroll, the
 *    pending blocks from the pointer to a viewport past the window's edge in
 *    the direction it last moved. A drag's native selection then never
 *    meets a pending block: Chromium extends it by hit-testing the pointer
 *    against the layout, so a block projected UNDER a live selection (the
 *    reactive path below) re-lays its text out beneath a pointer the reader
 *    aimed at the raw source. Blocks above the press point wait for an
 *    upward move, so the press itself never shifts the text under the
 *    pointer; blocks further than a viewport away keep waiting for their
 *    idle slice;
 *  - in ANY view, before a copy or a drag out, only the blocks the selection
 *    spans, so the clipboard carries projected text rather than pending
 *    atoms (a read-only view's selection is read from the DOM, which
 *    ProseMirror's state may trail);
 *  - in a READ-ONLY view, on a `selectionchange` whose range has an endpoint
 *    inside a pending block's drawn text, that block, with the endpoint kept
 *    on the byte it named — the backstop for a selection that reaches one
 *    without a drag (a keyboard extension, a touch handle, a script).
 *
 * A press inside a node view that keeps its own events from ProseMirror (an
 * island, #1475) counts as a press like any other.
 *
 * Returns false so ProseMirror then handles the event against the hydrated
 * state. A read-only view that is only read and scrolled never pays for it.
 */
export function hydrationInputGuardPlugin(getHydration: () => Hydration | null): Plugin {
  const live = (): Hydration | null => {
    const hydration = getHydration();
    return hydration !== null && !hydration.done ? hydration : null;
  };
  const hydrateAllNow = (): boolean => {
    live()?.hydrateAll();
    return false;
  };
  const before = (view: EditorView): boolean => (view.editable ? hydrateAllNow() : false);
  /** The window's height, the unit of the hydrate-ahead band. */
  const viewportHeight = (view: EditorView): number => view.dom.ownerDocument.defaultView?.innerHeight ?? 0;
  /** Hydrate the pressed block (if pending) and every pending block in band `[top, bottom]`, in one transaction. */
  const hydrateAhead = (
    view: EditorView,
    hydration: Hydration,
    pressed: { from: number; to: number } | null,
    top: number,
    bottom: number
  ): void => {
    const spans = pendingSpansInBand(view, top, bottom);
    if (pressed !== null) spans.push(pressed);
    if (spans.length > 0) hydration.hydrateRanges(spans);
  };
  /**
   * The read-only drag in progress (primary button held since a press in the
   * view): the pointer's last client y and the direction it last moved, so a
   * scroll mid-drag (wheel, or the browser's autoscroll at the edge) projects
   * ahead of the pointer in that direction. `base` is set only for a drag this
   * guard extends itself (see `pointer`): the selection's fixed end.
   */
  let drag: { y: number; dir: 1 | -1; base: { node: Node; offset: number } | null; stop: () => void } | null = null;
  const endDrag = (): void => {
    drag?.stop();
    drag = null;
  };
  const aheadOfDrag = (view: EditorView): void => {
    const hydration = live();
    if (drag === null || hydration === null || view.isDestroyed || view.editable) {
      // Nothing left to project (or the view went editable): only a drag
      // this guard extends itself still needs its listeners.
      if ((hydration === null && drag?.base == null) || view.isDestroyed || view.editable) endDrag();
      return;
    }
    const height = viewportHeight(view);
    if (drag.dir > 0) hydrateAhead(view, hydration, null, drag.y, 2 * height);
    else hydrateAhead(view, hydration, null, -height, drag.y);
  };
  const startDrag = (view: EditorView, event: MouseEvent, base: { node: Node; offset: number } | null): void => {
    endDrag();
    const doc = view.dom.ownerDocument;
    const win = doc.defaultView;
    if (win === null) return;
    const onMove = (e: MouseEvent): void => {
      if (drag === null) return;
      if ((e.buttons & 1) === 0) {
        endDrag();
        return;
      }
      if (e.clientY !== drag.y) drag.dir = e.clientY > drag.y ? 1 : -1;
      drag.y = e.clientY;
      aheadOfDrag(view);
      const fixed = drag?.base ?? null;
      if (fixed === null || view.isDestroyed) return;
      // Ahead of the pointer first, so the extent lands on projected text.
      const head = caretAtPoint(doc, e.clientX, e.clientY);
      if (head === null || !view.dom.contains(head.node) || !fixed.node.isConnected) return;
      try {
        doc.getSelection()?.setBaseAndExtent(fixed.node, fixed.offset, head.node, head.offset);
      } catch {
        // A point the selection cannot take keeps the last extent.
      }
    };
    const onScroll = (): void => aheadOfDrag(view);
    win.addEventListener("mousemove", onMove, true);
    win.addEventListener("mouseup", endDrag, true);
    win.addEventListener("blur", endDrag);
    win.addEventListener("dragstart", endDrag, true);
    doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
    drag = {
      y: event.clientY,
      dir: 1,
      base,
      stop: () => {
        win.removeEventListener("mousemove", onMove, true);
        win.removeEventListener("mouseup", endDrag, true);
        win.removeEventListener("blur", endDrag);
        win.removeEventListener("dragstart", endDrag, true);
        doc.removeEventListener("scroll", onScroll, { capture: true });
      },
    };
  };
  const pointer = (view: EditorView, event: Event): boolean => {
    if (view.editable) return hydrateAllNow();
    const hydration = live();
    if (hydration === null) return false;
    const child = topLevelChildAt(view, event);
    const pressed = child === null ? null : pendingNodeSpan(child);
    if (event.type !== "mousedown" || (event as MouseEvent).button !== 0) {
      if (pressed !== null) hydration.hydrateRange(pressed.from, pressed.to);
      return false;
    }
    const mouse = event as MouseEvent;
    // The pressed block, and ahead of the drag that may follow: everything
    // from the press point down to a viewport below the window. Nothing above
    // the press point, which would shift the text under the pointer before
    // the browser places the selection's anchor.
    hydrateAhead(view, hydration, pressed, mouse.clientY, 2 * viewportHeight(view));
    let base: { node: Node; offset: number } | null = null;
    if (pressed !== null) {
      // Projecting the PRESSED block replaced the very node the browser
      // hit-tested for this press, and Chromium then starts no selection at
      // all — no caret, and a drag selects nothing. So this press is taken
      // over: the caret goes where the pointer now is in the projection, and
      // this guard extends the selection itself while the button is held (no
      // native autoscroll; a hover usually projects the block first, see
      // `hover`, so a press rarely lands here). Where the browser cannot name
      // a caret position (jsdom), the press is left to the browser.
      const doc = view.dom.ownerDocument;
      const caret = caretAtPoint(doc, mouse.clientX, mouse.clientY);
      if (caret !== null && view.dom.contains(caret.node)) {
        mouse.preventDefault();
        base = caret;
        doc.getSelection()?.collapse(caret.node, caret.offset);
      }
    }
    if (live() !== null || base !== null) startDrag(view, mouse, base);
    return false;
  };
  /**
   * A READ-ONLY view: a pointer moved, no button held, over a still-pending
   * block projects that block, so the press that may follow lands on
   * projected text and the browser's own selection gesture survives it (see
   * `pointer`). Only the block under the pointer, and only a pending one —
   * a hover elsewhere costs a DOM walk.
   */
  const hover = (view: EditorView, event: MouseEvent): boolean => {
    if (view.editable || event.buttons !== 0 || drag !== null) return false;
    const target = event.target instanceof Element ? event.target : null;
    if (target === null || target.closest("[data-pending-block]") === null) return false;
    const hydration = live();
    if (hydration === null) return false;
    const child = topLevelChildAt(view, event);
    const span = child === null ? null : pendingNodeSpan(child);
    if (span !== null) hydration.hydrateRange(span.from, span.to);
    return false;
  };
  const selection = (view: EditorView): boolean => {
    const hydration = live();
    if (hydration === null) return false;
    const range = readOnlyDomSelectionRange(view) ?? view.state.selection;
    const span = pendingSourceSpanInPmRange(view.state.doc, range.from, range.to);
    if (span !== null) hydration.hydrateRange(span.from, span.to);
    return false;
  };
  /**
   * #1460 U4: a READ-ONLY view's DOM selection that has an endpoint inside a
   * still-pending block's drawn text (a drag that ends in one) projects that
   * block — just the endpoint's, the blocks wholly inside the range wait for
   * a copy or an anchor — and keeps the endpoint on the byte it named. It
   * runs in the CAPTURE phase on the window, ahead of ProseMirror's own
   * `selectionchange` handling on the document, which would otherwise read
   * the endpoint as the atom's edge and write that back over the reader's
   * selection.
   */
  const endpointInPending = (view: EditorView): void => {
    if (view.editable) return;
    const hydration = live();
    if (hydration === null) return;
    const range = readOnlyDomSelectionRange(view);
    if (range === null || (range.fromSource === undefined && range.toSource === undefined)) return;
    const doc = view.state.doc;
    const spans: Array<{ from: number; to: number }> = [];
    const startAtom = range.fromSource === undefined ? null : doc.nodeAt(range.from);
    const endAtom = range.toSource === undefined ? null : doc.resolve(range.to).nodeBefore;
    for (const atom of [startAtom, endAtom]) {
      const span = atom === null ? null : pendingNodeSpan(atom);
      if (span !== null) spans.push(span);
    }
    if (spans.length > 0) hydration.hydrateRanges(spans);
  };
  /**
   * #1475: the presses `handleDOMEvents` handed to `pointer`. A node view that
   * keeps its own events from ProseMirror — an island's `stopEvent` — keeps a
   * press inside it from that path too, so a drag starting there would get
   * neither its projection ahead nor its tracking. The view's own listener
   * (below; added after ProseMirror's, so it runs after it) hands `pointer`
   * every press this path did not see, once.
   */
  const seen = new WeakSet<Event>();
  const press = (view: EditorView, event: Event): boolean => {
    seen.add(event);
    return pointer(view, event);
  };
  return new Plugin({
    key: new PluginKey("progressiveHydrationInputGuard"),
    view(editorView) {
      const win = editorView.dom.ownerDocument.defaultView;
      const onSelectionChange = (): void => endpointInPending(editorView);
      const onUnseenPress = (event: Event): void => {
        if (seen.has(event) || event.defaultPrevented || editorView.isDestroyed) return;
        seen.add(event);
        pointer(editorView, event);
      };
      win?.addEventListener("selectionchange", onSelectionChange, true);
      editorView.dom.addEventListener("mousedown", onUnseenPress);
      editorView.dom.addEventListener("touchstart", onUnseenPress, { passive: true });
      return {
        destroy() {
          win?.removeEventListener("selectionchange", onSelectionChange, true);
          editorView.dom.removeEventListener("mousedown", onUnseenPress);
          editorView.dom.removeEventListener("touchstart", onUnseenPress);
          endDrag();
        },
      };
    },
    props: {
      handleDOMEvents: {
        keydown: (view, event) => (MODIFIER_KEYS.has(event.key) ? false : before(view)),
        beforeinput: (view) => before(view),
        compositionstart: (view) => before(view),
        paste: (view) => before(view),
        cut: (view) => before(view),
        drop: (view) => before(view),
        mousedown: (view, event) => press(view, event),
        mousemove: (view, event) => hover(view, event),
        touchstart: (view, event) => press(view, event),
        copy: (view) => selection(view),
        dragstart: (view) => selection(view),
      },
    },
  });
}
