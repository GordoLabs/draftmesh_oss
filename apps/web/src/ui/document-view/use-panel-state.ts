import { useEffect, useRef, useState } from "react";
import type { AnchorHint } from "../../workspaces/selection-anchor";
import type { CodeSuggestPayload } from "../../editor/pm/pm-selection-anchor";
import type { CellSuggestionOutcome } from "../../editor/pm/pm-island-anchor";
import type { TableRowComposerTarget } from "../suggestion-composer";
import type { ThreadFilter } from "../comments-filters";
import { rememberThreadFilter } from "../comments-filter-memory";
import type { InspectorTab } from "../inspector";
import { RESOLVE_GRACE_MS } from "./helpers";

/**
 * The composer state of `DocumentView` (the composing target, the stale-anchor
 * flag, the Form reply dialog and the overflow menu), moved verbatim (#1407
 * Phase 3). Called at the position the group held in the component.
 */
export function useComposerState() {
  // WEB-006/P1-2: composing state — the anchor hint + quote of the
  // currently-composed comment OR suggestion. `kind` discriminates which
  // composer (CommentComposer/SuggestionComposer) renders in the shared
  // panel below; both flows otherwise share the exact same open/cancel/
  // stale-anchor machinery.
  const [composing, setComposing] = useState<
    {
      /** #250 D1: "question" is the Ask flow — the SAME composer as "comment"
       *  with a question header, Choices and an Assign-to picker; it shares
       *  every bit of the open/cancel/stale-anchor machinery below. */
      kind: "comment" | "suggestion" | "question";
      quote: string;
      anchor: AnchorHint;
      /**
       * HTML doc-frame only: the selected rendered text could not be located
       * in the raw source (JS-generated or DOM-mutated content), so the anchor
       * deliberately points past end-of-document and the daemon will record an
       * orphaned marker — quote preserved, shown by the existing orphan UI.
       * Such an anchor can never satisfy `anchorStillValid`, so the submit
       * path skips that re-check for it rather than swallowing the comment.
       */
      unverifiableAnchor?: true;
      /**
       * UI review 2026-08-02: where the selection menu sat when the composer
       * was opened (ReadSelectionMenu's convention — relative to the prose
       * container). When present the composer floats there, next to the text
       * being annotated, instead of at the top of the document. A block-hover
       * click uses its own button geometry, independent of any old selection.
       */
      pos?: { top: number; left: number } | null;
      /**
       * #1172 Unit 2: a suggestion on one table cell. The composer starts from
       * the cell's text (never its pipes) and builds the payload through
       * `toPayload`, which writes the typed text back into the cell, or into
       * its row when the anchor had to widen to the row.
       */
      tableCell?: { text: string; toPayload: (typed: string) => CellSuggestionOutcome };
      /**
       * #1172 Unit 6: a row inserted below, or a row removed, as a
       * suggestion (spec D9). The composer shows one input per column.
       */
      tableRow?: TableRowComposerTarget;
      /**
       * #1458: a selection in a fenced code block. `rewrite` turns the
       * composed payload into what is submitted: the fine anchor as is, the
       * whole-block replace when the typed text would close the fence or the
       * quote repeats, or the reason it can't be suggested.
       */
      code?: {
        rewrite: (payload: CodeSuggestPayload) => { anchor: AnchorHint; payload: CodeSuggestPayload } | { refused: string };
      };
    } | null
  >(null);
  // Review iteration 1 (type-design-analyzer Finding 3): true when a buffer
  // edit landed between opening the composer and clicking Submit, so the
  // captured anchor no longer points at the quoted text — see
  // `anchorStillValid` / `handleSubmitComment`. Reset whenever a fresh
  // composer opens or is cancelled.
  const [anchorStale, setAnchorStale] = useState(false);
  // WEB-012: whether the Form reply dialog is open.
  const [formReplyOpen, setFormReplyOpen] = useState(false);

  /** The "More actions" menu's open flag. It lives out here because the
   *  DISMISSAL rules — mode change, path change, any modal opening — react to
   *  state this component owns and the menu cannot see. */
  const [overflowOpen, setOverflowOpen] = useState(false);

  return {
    composing,
    setComposing,
    anchorStale,
    setAnchorStale,
    formReplyOpen,
    setFormReplyOpen,
    overflowOpen,
    setOverflowOpen,
  };
}

/**
 * The inspector rail state of `DocumentView` (the review nonce, the rail and
 * its tab, the thread filter, the panel clock, the resolved disclosure and the
 * resolve grace window with its unmount cleanup), moved verbatim (#1407 Phase
 * 3). Called at the position the group held in the component, so its effect
 * keeps its order.
 */
export function useInspectorRail() {
  /** Bumped by the overflow's "Review vN…" row. In Edit mode the header draws
   *  no primary button, so this is how that verb reaches the popover. */
  const [openReviewNonce, setOpenReviewNonce] = useState(0);
  /**
   * Epic #406 Phase 2: the ONE right-rail flag.
   *
   * It inherits `commentsExpanded`'s semantics exactly — closed on every doc
   * open, opened by the header's count button, by every `expandCommentsPanel()`
   * caller, by a deep link and by the palette. What it no longer inherits is
   * the three-way arbitration: nothing evicts anything, so opening the rail
   * can never take away the panel the reader was looking at.
   */
  const [inspectorOpen, setInspectorOpen] = useState(false);
  /** Which tab the rail is showing. The REQUESTED value: what actually renders
   *  is `clampInspectorTab(inspectorTab, inspectorTabs)`, a render-time
   *  derivation, so a tab that stops being on offer can never paint a frame of
   *  a body that cannot render. */
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("comments");

  /**
   * Epic #406: the Comments head's filter chips.
   *
   * The CHOICE lives in a module Map keyed by ws+path (`comments-filter-memory`),
   * not in this state — the panel's subtree is unmounted by the seed guard on
   * every path change, and a per-component value would make "remember what I
   * picked for this document" mean "remember it until you look at another one".
   * This is only the re-render tick: the map is read during render, so a write
   * needs something to tell React the render is stale.
   */
  const [, bumpThreadFilter] = useState(0);
  /** The reader picked a chip. Persists the CHOICE; the effective filter is
   *  derived from it and the live counts at render time (the board's
   *  `clampFilter`), never stored. */
  function chooseThreadFilter(ws: string, path: string, filter: ThreadFilter): void {
    rememberThreadFilter(ws, path, filter);
    bumpThreadFilter((n) => n + 1);
  }
  /** The EFFECTIVE filter of the last render (choice + clamp), for handler
   *  scope: `revealCommentChip` has to know whether the chip it is about to
   *  focus is drawn at all under the current filter. Written during render,
   *  read only from event handlers. */
  const effectiveThreadFilterRef = useRef<ThreadFilter>("open");

  /**
   * ONE clock for every relative time the panel prints, captured on first
   * render and held. A per-row `Date.now()` would let two rows written in the
   * same second render "now" and "1m" beside each other, and a value that
   * changed every render would make every chip's memo useless. Same pattern
   * and the same reasoning as `AnnotationChip`'s own fallback ref.
   */
  const panelNowRef = useRef<number | null>(null);
  if (panelNowRef.current === null) panelNowRef.current = Date.now();

  /** Epic #406: the "Resolved (N)" disclosure at the foot of the panel.
   *  Component state, not per-document memory: a disclosure is a glance, and
   *  it should be shut again the next time the panel opens. */
  const [resolvedOpen, setResolvedOpen] = useState(false);
  /** #1188: the resolved, answered question the reader expanded in place (its
   *  row's Reply) into a full chip, or null. Reset with `resolvedOpen` on a
   *  document change. */
  const [expandedResolvedId, setExpandedResolvedId] = useState<string | null>(null);

  /**
   * #406 P1 — THE RESOLVE GRACE WINDOW.
   *
   * One-click resolve's safety net is the chip's own "Resolved · Undo" strip,
   * and a strip nobody can see is not a safety net: resolving dropped the
   * thread out of the open list on the very next render, the chip unmounted,
   * and the strip went with it. Resolve was effectively irreversible.
   *
   * So a thread resolved FROM ITS OWN CHIP IN THIS PANEL is held in the
   * rendered list for {@link RESOLVE_GRACE_MS} — long enough to outlast
   * `RESOLVE_UNDO_MS` (5s) — with the chip keyed by marker id, so React keeps
   * the same chip instance and its local `undoOffered` state alive. After the
   * window it drops into the "Resolved (N)" disclosure exactly as before.
   *
   * It is a map of markerId → timer, held in a ref because the timers must be
   * cleared on unmount and on doc change; `graceEpoch` is the render signal.
   * NOTHING counts it: `threadCounts`, the filter chips and the header count
   * are all over the OPEN set, and a thread in this window is resolved.
   *
   * Populated OPTIMISTICALLY, on the click, and withdrawn if the op never
   * reaches `succeeded` — the store settles "succeeded" and the reload that
   * re-reads the marker as resolved land in an order this component does not
   * control, and waiting for confirmation would let the unmount win the race
   * the window exists to prevent. A marker that is still open (op failed, or
   * a dirty-buffer gate refused it) is simply not in `threadSplit.resolved`,
   * so a stale entry can never put anything on screen.
   */
  const resolveGraceRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [graceEpoch, setGraceEpoch] = useState(0);
  function beginResolveGrace(markerId: string): void {
    const prev = resolveGraceRef.current.get(markerId);
    if (prev !== undefined) clearTimeout(prev);
    resolveGraceRef.current.set(
      markerId,
      setTimeout(() => {
        resolveGraceRef.current.delete(markerId);
        setGraceEpoch((n) => n + 1);
      }, RESOLVE_GRACE_MS)
    );
    setGraceEpoch((n) => n + 1);
  }
  function endResolveGrace(markerId: string): void {
    const t = resolveGraceRef.current.get(markerId);
    if (t === undefined) return;
    clearTimeout(t);
    resolveGraceRef.current.delete(markerId);
    setGraceEpoch((n) => n + 1);
  }
  function clearResolveGrace(): void {
    for (const t of resolveGraceRef.current.values()) clearTimeout(t);
    resolveGraceRef.current.clear();
  }
  // Timers outlive React on their own; a component that goes away mid-window
  // must not wake up to set state on a dead tree.
  useEffect(() => () => clearResolveGrace(), []);

  return {
    openReviewNonce,
    setOpenReviewNonce,
    inspectorOpen,
    setInspectorOpen,
    inspectorTab,
    setInspectorTab,
    chooseThreadFilter,
    effectiveThreadFilterRef,
    panelNowRef,
    resolvedOpen,
    setResolvedOpen,
    expandedResolvedId,
    setExpandedResolvedId,
    resolveGraceRef,
    graceEpoch,
    beginResolveGrace,
    endResolveGrace,
    clearResolveGrace,
  };
}
