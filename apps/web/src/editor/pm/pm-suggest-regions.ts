// Phase 2b: geometric pending-region model for suggest-capture.
// A "pending region" is a maximal contiguous run of suggestIns/suggestDel
// marked text within ONE textblock — computed fresh from the live doc on
// every scan, never stored, same posture as pm-suggestion-decor.ts's full
// recompute. This file also owns the flush-trigger plugin: a region
// "flushes" (fires `onFlush`) the moment the cursor leaves it, and
// blur/destroy/pre-adopt/imperative triggers flush every non-empty region at
// once. Issue #451 adds an IDLE trigger: when `idleFlushMs` is set, a typing
// pause that long flushes every pending region too, so a type-over no longer
// sits unsaved until the caret happens to move (a tab closed before then used
// to lose it silently). POSTing a flushed region's snapshot is not this
// file's job — `onFlush` is whatever the caller wants to happen with the
// regions (document-view.tsx wires it to pm-suggest-flush.ts's controller,
// whose queue/submitted dedupe is what keeps a region that flushes by several
// triggers down to one POST).
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Selection } from "@tiptap/pm/state";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

/** One contiguous run inside a pending region carrying a single capture treatment (adjacent same-kind text nodes merge into one segment — see `scanPendingRegions`). */
export interface PendingSegment {
  kind: "ins" | "del";
  from: number;
  to: number;
  text: string;
}

/**
 * A maximal contiguous pending-marked span within ONE textblock. Regions
 * never cross a textblock boundary (two list items nested under the same
 * top-level list are separate regions even though they share a `blockIndex`)
 * or an inline atom (`markerChip`) — both simply break contiguity during the
 * scan below. Interleaved del/ins/del is ONE region with 3 segments.
 */
export interface PendingRegion {
  /** Index of the containing top-level block (`doc.child(blockIndex)`). */
  blockIndex: number;
  /** PM pos of the first segment's start. */
  from: number;
  /** PM pos of the last segment's end. */
  to: number;
  /** Document-order list of segments. */
  segments: PendingSegment[];
}

/**
 * Walk one textblock's own inline content, building up contiguous
 * suggestIns/suggestDel runs and pushing each one into `regions` (only if
 * non-empty) whenever contiguity breaks — an unmarked character, an inline
 * atom (markerChip), or the textblock's own end. `blockIndex` is fixed for
 * the whole call (it's the TOP-LEVEL ancestor's index, not this textblock's
 * own position in a nested container).
 */
function scanTextblock(
  block: PMNode,
  blockPos: number,
  blockIndex: number,
  regions: PendingRegion[],
  insName: string,
  delName: string
): void {
  let current: PendingRegion | null = null;

  const flush = (): void => {
    if (current !== null && current.segments.length > 0) regions.push(current);
    current = null;
  };

  block.content.forEach((child, offset) => {
    const pos = blockPos + 1 + offset;

    if (!child.isText) {
      // Inline atom (markerChip) — always a boundary.
      flush();
      return;
    }

    const hasIns = child.marks.some((mark) => mark.type.name === insName);
    const hasDel = !hasIns && child.marks.some((mark) => mark.type.name === delName);
    if (!hasIns && !hasDel) {
      flush();
      return;
    }

    const kind: "ins" | "del" = hasIns ? "ins" : "del";
    const from = pos;
    const to = pos + child.nodeSize;
    const text = child.text ?? "";

    if (current === null) {
      current = { blockIndex, from, to, segments: [{ kind, from, to, text }] };
      return;
    }
    const last = current.segments[current.segments.length - 1]!;
    if (last.kind === kind && last.to === from) {
      last.to = to;
      last.text += text;
    } else {
      current.segments.push({ kind, from, to, text });
    }
    current.to = to;
  });

  flush();
}

/**
 * Recurse through a top-level block's descendants looking for textblocks
 * (paragraph, heading, a listItem's paragraph, ...) — mirrors
 * pm-suggestion-decor.ts's `collectTextBlocks` traversal, except this also
 * walks INTO container nodes (blockquote, list, listItem) rather than
 * stopping at the first textblock found, since a list can nest several
 * (each becomes its own region — see `scanTextblock`'s per-call `current`).
 */
function scanContainer(
  node: PMNode,
  pos: number,
  blockIndex: number,
  regions: PendingRegion[],
  insName: string,
  delName: string
): void {
  if (node.isTextblock) {
    scanTextblock(node, pos, blockIndex, regions, insName, delName);
    return;
  }
  node.content.forEach((child, offset) => {
    scanContainer(child, pos + 1 + offset, blockIndex, regions, insName, delName);
  });
}

/**
 * Geometric scan: every maximal contiguous pending-marked span in `doc`, in
 * document order. Pure and O(doc) — invoked on demand only (never cached
 * across calls by this function itself; the flush-trigger plugin below does
 * its own caching), same posture as pm-suggestion-decor.ts's full recompute.
 */
export function scanPendingRegions(doc: PMNode): PendingRegion[] {
  const suggestIns = doc.type.schema.marks["suggestIns"];
  const suggestDel = doc.type.schema.marks["suggestDel"];
  const regions: PendingRegion[] = [];
  if (suggestIns === undefined || suggestDel === undefined) return regions;

  doc.content.forEach((topNode, topOffset, topIndex) => {
    scanContainer(topNode, topOffset, topIndex, regions, suggestIns.name, suggestDel.name);
  });

  return regions;
}

/** Boundary-inclusive touch test: true when the selection's head OR anchor lies within `[region.from, region.to]`. */
export function regionTouched(region: PendingRegion, selection: Selection): boolean {
  const within = (pos: number): boolean => pos >= region.from && pos <= region.to;
  return within(selection.head) || within(selection.anchor);
}

export type SuggestFlushCause = "cursor-leave" | "blur" | "destroy" | "pre-adopt" | "imperative" | "idle";

export interface SuggestFlushTriggerOptions {
  onFlush(regions: PendingRegion[], cause: SuggestFlushCause, doc: PMNode): void;
  /**
   * Issue #451: debounce window for the idle trigger. When set, every
   * doc-changing update that leaves at least one pending region (re)arms a
   * timer; if no further doc change lands within this many ms, every pending
   * region flushes with cause `"idle"`. Omitted (the default) = no idle
   * trigger, only cursor-leave/blur/destroy/pre-adopt/imperative.
   */
  idleFlushMs?: number;
  /**
   * #1460 U4: whether the editor is in Suggest mode right now. The trigger is
   * installed once per editor and stands aside outside Suggest: no region
   * scan per keystroke, no cursor-leave, blur or idle flush. Omitted = always
   * active (the headless and single-mode callers). An explicit
   * `requestFullFlush` and the destroy flush still run in any mode — a doc
   * with nothing pending makes both a no-op.
   */
  isActive?: () => boolean;
}

/** A previously flushed region's span, tracked so it isn't re-flushed on every subsequent update while a caller's POST (a later story) is in flight. */
interface ScheduledRange {
  from: number;
  to: number;
}

interface FlushPluginState {
  scheduled: ScheduledRange[];
  /** Cached scan of the current doc — recomputed only when `apply` sees `tr.docChanged`, so a selection-only transaction doesn't re-scan. */
  regions: PendingRegion[];
}

type FlushMeta = { type: "clear" } | { type: "schedule"; ranges: ScheduledRange[] };

function sameRange(a: ScheduledRange, b: ScheduledRange): boolean {
  return a.from === b.from && a.to === b.to;
}

function mergeScheduled(existing: ScheduledRange[], additions: ScheduledRange[]): ScheduledRange[] {
  const merged = existing.slice();
  for (const addition of additions) {
    if (!merged.some((r) => sameRange(r, addition))) merged.push(addition);
  }
  return merged;
}

/**
 * Pure helper behind the cursor-leave trigger: which of `regions` just became
 * flushable given the CURRENT selection and the set of already-`scheduled`
 * ranges. Exported so headless tests can drive the trigger logic directly
 * without a live `EditorView` (the plugin's `view.update` below is the only
 * place in this file that needs one).
 */
export function computeNewlyFlushable(
  regions: readonly PendingRegion[],
  selection: Selection,
  scheduled: readonly ScheduledRange[]
): PendingRegion[] {
  return regions.filter((region) => {
    if (regionTouched(region, selection)) return false;
    return !scheduled.some((s) => sameRange(s, { from: region.from, to: region.to }));
  });
}

interface RegistryEntry {
  onFlush: SuggestFlushTriggerOptions["onFlush"];
  pluginKey: PluginKey<FlushPluginState>;
}

/**
 * Maps a live EditorView to the flush-trigger plugin instance mounted in it,
 * so `requestFullFlush`/`clearScheduledFlushes` — called from OUTSIDE the
 * plugin (e.g. pm-editor.tsx's imperative handle and pre-adopt effect) — can
 * reach it given only the view. Keyed by view identity: safe across several
 * independently mounted editors, each with their own plugin instance.
 */
const registry = new WeakMap<EditorView, RegistryEntry>();

function performFullFlush(view: EditorView, entry: RegistryEntry, cause: SuggestFlushCause): void {
  const regions = scanPendingRegions(view.state.doc);
  if (regions.length === 0) return;
  entry.onFlush(regions, cause, view.state.doc);
  // Full flushes flush everything (including already-touched/-scheduled
  // regions) — snapshot idempotence downstream makes re-fires harmless, but
  // they're still recorded as scheduled so a subsequent cursor-leave update
  // doesn't immediately re-fire them too.
  const meta: FlushMeta = { type: "schedule", ranges: regions.map((r) => ({ from: r.from, to: r.to })) };
  view.dispatch(view.state.tr.setMeta(entry.pluginKey, meta));
}

/**
 * Imperatively flush ALL current non-empty regions — mode-switch/marker-op/
 * unmount callers (pm-editor.tsx's `flushPendingSuggestions` handle method and
 * its pre-adopt re-projection effect). Safe no-op when the plugin isn't
 * mounted in `view`'s state, or when there are no pending regions at all
 * (never invokes `onFlush` with an empty list — see the plugin doc comment).
 */
export function requestFullFlush(view: EditorView, cause: SuggestFlushCause = "imperative"): void {
  const entry = registry.get(view);
  if (!entry) return;
  performFullFlush(view, entry, cause);
}

/**
 * Dispatches a meta the plugin's own state honors, clearing every scheduled
 * range so the next cursor-leave update can re-flush them (e.g. after a
 * failed POST — a later story's concern). Safe no-op when the plugin isn't
 * mounted in `view`'s state.
 */
export function clearScheduledFlushes(view: EditorView): void {
  const entry = registry.get(view);
  if (!entry) return;
  const meta: FlushMeta = { type: "clear" };
  view.dispatch(view.state.tr.setMeta(entry.pluginKey, meta));
}

/**
 * View plugin: fires `onFlush` the moment the cursor leaves a pending region
 * ("cursor-leave"), and on blur/destroy/`requestFullFlush` — or, with
 * `idleFlushMs` set, a typing pause that long ("idle", issue #451) — fires it
 * for EVERY non-empty region at once. The per-update scan/comparison lives in the pure
 * `computeNewlyFlushable` helper above; this plugin only adds the
 * dispatch-time bookkeeping (recording what's already been flushed, via its
 * own plugin state) and the view-lifecycle hooks (`blur`, `destroy`) that
 * need a live `EditorView`.
 */
export function suggestFlushTriggerPlugin(opts: SuggestFlushTriggerOptions): Plugin<FlushPluginState> {
  const pluginKey = new PluginKey<FlushPluginState>("suggestFlushTrigger");
  const active = (): boolean => opts.isActive === undefined || opts.isActive();
  const IDLE_STATE: FlushPluginState = { scheduled: [], regions: [] };

  return new Plugin<FlushPluginState>({
    key: pluginKey,
    state: {
      init(_config, state): FlushPluginState {
        return { scheduled: [], regions: scanPendingRegions(state.doc) };
      },
      apply(tr, value, _oldState, newState): FlushPluginState {
        // #1460 U4: outside Suggest nothing is pending (pm-editor.tsx's
        // `leaveSuggest` strips the marks on the way out), so skip the scan.
        // Re-entering Suggest starts from an empty, unmarked doc too.
        if (!active()) return value.scheduled.length === 0 && value.regions.length === 0 ? value : IDLE_STATE;
        let scheduled = value.scheduled;
        let regions = value.regions;

        if (tr.docChanged) {
          regions = scanPendingRegions(newState.doc);
          scheduled = scheduled
            .map((r) => ({ from: tr.mapping.map(r.from, -1), to: tr.mapping.map(r.to, 1) }))
            .filter((r) => r.from < r.to)
            // Drop entries no live region overlaps any more (adoption wiped
            // the marks, or an undo dissolved the ins/del span) — otherwise a
            // brand-new region landing on the exact same coordinates would be
            // silently treated as "already flushed".
            .filter((r) => regions.some((region) => sameRange(region, r)));
        }

        const meta = tr.getMeta(pluginKey) as FlushMeta | undefined;
        if (meta?.type === "clear") {
          scheduled = [];
        } else if (meta?.type === "schedule") {
          scheduled = mergeScheduled(scheduled, meta.ranges);
        }

        return { scheduled, regions };
      },
    },
    props: {
      handleDOMEvents: {
        blur(view) {
          if (!active()) return false;
          const entry = registry.get(view);
          if (entry) performFullFlush(view, entry, "blur");
          return false;
        },
      },
    },
    view(editorView) {
      let lastDoc = editorView.state.doc;
      let destroyed = false;
      registry.set(editorView, { onFlush: opts.onFlush, pluginKey });

      // Issue #451 idle trigger. One timer per view; a doc change re-arms it
      // (typing keeps pushing the flush back) and a doc with no pending
      // region left clears it (an adoption re-projection that wiped the
      // marks, an undo that dissolved the span). The flush itself is the same
      // full flush blur uses, so a region the cursor-leave trigger already
      // flushed is re-offered and the controller's dedupe absorbs it.
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const clearIdle = (): void => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const armIdle = (view: EditorView): void => {
        clearIdle();
        const ms = opts.idleFlushMs;
        if (ms === undefined) return;
        idleTimer = setTimeout(() => {
          idleTimer = null;
          if (destroyed) return;
          // An IME composition still open (a CJK author pausing on the
          // candidate list) is not a finished edit: flushing now would POST
          // the uncommitted reading as the suggestion and lock the editor
          // mid-composition. Wait another window instead — committing the
          // composition may not change the doc, so it can't be relied on to
          // re-arm the timer.
          if (view.composing) {
            armIdle(view);
            return;
          }
          if (!active()) return;
          const entry = registry.get(view);
          if (entry) performFullFlush(view, entry, "idle");
        }, ms);
      };

      return {
        update(view, prevState) {
          lastDoc = view.state.doc;
          if (!active()) {
            clearIdle();
            return;
          }
          const docChanged = view.state.doc !== prevState.doc;
          const selectionChanged = !view.state.selection.eq(prevState.selection);
          if (!docChanged && !selectionChanged) return;

          const pluginState = pluginKey.getState(view.state);
          if (!pluginState) return;
          if (docChanged) {
            if (pluginState.regions.length > 0) armIdle(view);
            else clearIdle();
          }
          const newlyFlushable = computeNewlyFlushable(
            pluginState.regions,
            view.state.selection,
            pluginState.scheduled
          );
          if (newlyFlushable.length === 0) return;

          opts.onFlush(newlyFlushable, "cursor-leave", view.state.doc);
          const meta: FlushMeta = {
            type: "schedule",
            ranges: newlyFlushable.map((r) => ({ from: r.from, to: r.to })),
          };
          view.dispatch(view.state.tr.setMeta(pluginKey, meta));
        },
        destroy() {
          destroyed = true;
          clearIdle();
          registry.delete(editorView);
          // Empirically, `editorView.state` is STILL accessible inside
          // destroy() with this ProseMirror version (a scratch EditorView
          // built + destroyed headlessly confirmed `view.state.doc` reads
          // fine at this point) — but `lastDoc` (captured by the last
          // `update`) is used anyway rather than relying on that, since
          // nothing here actually needs live view state and this stays
          // correct even if a future PM upgrade tears the view down earlier.
          const regions = scanPendingRegions(lastDoc);
          if (regions.length > 0) opts.onFlush(regions, "destroy", lastDoc);
        },
      };
    },
  });
}
