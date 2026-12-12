import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { DocReadState } from "../../workspaces/doc-read-store";
import type { Telemetry } from "../../connection/telemetry";
import { useCommentsView } from "../../workspaces/use-comments-view";
import type { PmEditorHandle } from "../../editor/pm/pm-editor";
import { refreshKeyboardLayout } from "../comment-shortcut";
import {
  SELECTION_SETTLE_MS,
  isInsideSelectionPopup,
  startsSelectionGesture,
} from "../selection-settle";
import { rememberInspectorTab, type InspectorTab } from "../inspector";
import type { DocMode } from "../doc-mode-memory";
import {
  NARROW_PANE_THRESHOLD_PX,
  READ_MENU_OFFSET_PX,
  hydratePmSelectionBlocks,
} from "./helpers";

/**
 * The prose interaction of `DocumentView` (the selection menu and its notice,
 * the comment shortcut, the pane-width measure, the inspector focus doors, the
 * focused and flashed thread, the in-place suggestion popover and the comments
 * view mode), moved verbatim (#1407 Phase 3). Called at the position the group
 * held in the component, so its effects keep their order. `pmRef` crosses as
 * the ref object: the listeners read it lazily.
 */
export function useProseInteraction({
  mode,
  isHtmlDoc,
  proseContainerRef,
  pmRef,
  seed,
  setInspectorOpen,
  setInspectorTab,
  state,
  previewContent,
  telemetry,
}: {
  mode: DocMode;
  isHtmlDoc: boolean;
  proseContainerRef: RefObject<HTMLDivElement | null>;
  pmRef: RefObject<PmEditorHandle | null>;
  seed: { key: string; content: string; mountId: number } | null;
  setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  setInspectorTab: Dispatch<SetStateAction<InspectorTab>>;
  state: DocReadState;
  previewContent: string | null;
  telemetry: Telemetry | undefined;
}) {
  // Selection popup (2026-07-04, replaces the ENH-3c double-click
  // accelerator; P1-1 generalized from "Read mode" to the rendered
  // Viewing/Suggesting surfaces): while in a rendered mode, a non-collapsed
  // native DOM selection inside the prose container summons the
  // ReadSelectionMenu (Comment) at this position (relative to the prose
  // container). A non-editable surface (View on PM) has no live editor
  // selection to drive this — its text selections are pure browser Selection
  // state — so this is tracked via a document-level
  // `selectionchange` listener, the DOM-selection twin of the cmSelection
  // feed the code-view SelectionBubble uses. `seed` is a dependency so a doc
  // switch re-evaluates against the freshly-mounted container (stale
  // selections from the previous doc resolve to "outside the container" and
  // hide the menu).
  //
  // The menu is summoned only once the selection GESTURE is over, not on the
  // first non-collapsed selection: dragging out a selection produces a
  // continuous run of them, and showing the menu on the first would park it
  // under the moving cursor. See SELECTION_SETTLE_MS for the two mechanisms.
  const [readSelPos, setReadSelPos] = useState<{ top: number; left: number } | null>(null);
  // Issue #434: a Comment/Ask click whose selection could not be mapped back
  // to the source used to return silently — the menu stayed up and nothing
  // happened. The menu now says so. Any new selection (or its dismissal)
  // retires the message.
  const [selectionNotice, setSelectionNotice] = useState<string | null>(null);
  useEffect(() => {
    setSelectionNotice(null);
  }, [readSelPos]);
  // #605: ⌘⌥M / Ctrl+Alt+M comments on the current selection. ONE listener
  // for the component's life; what it does is decided by the handler the
  // loaded render branch assigns (where the annotate gates are in scope) and
  // every render clears first, so a closure from a previous document or
  // status can never fire.
  const commentShortcutHandlerRef = useRef<((ev: KeyboardEvent) => void) | null>(null);
  commentShortcutHandlerRef.current = null;
  useEffect(() => {
    function onKeyDown(ev: KeyboardEvent): void {
      commentShortcutHandlerRef.current?.(ev);
    }
    // The Mac chord is the key the active LAYOUT labels M (AZERTY moves it),
    // so read the layout up front and again whenever the window regains
    // focus — the usual moment someone has switched input sources.
    function onFocus(): void {
      void refreshKeyboardLayout();
    }
    void refreshKeyboardLayout();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  useEffect(() => {
    if (mode === "code") {
      setReadSelPos(null);
      return;
    }
    // HTML docs in Viewing: the prose is inside the sandboxed frame, so the
    // HOST document's selection is always empty and this listener would do
    // nothing but null out the position the postMessage bridge just set —
    // a menu that flickers and vanishes. The frame's `message` handler is the
    // sole writer of `readSelPos` in that configuration; clearing once here
    // (on the mode/doc switch that re-runs this effect) is the handoff.
    if (isHtmlDoc && mode === "view") {
      setReadSelPos(null);
      return;
    }
    // Gesture state for the settle gate (see SELECTION_SETTLE_MS). Locals, not
    // refs/state: the `selectionchange` closure needs `pointerDown`
    // synchronously, and a re-render per drag frame is exactly what we're
    // trying to avoid. They live and die with the listener pair below.
    let pointerDown = false;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    function cancelPendingShow(): void {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    }

    /** The menu position for the live DOM selection, or null when there is
     *  nothing to show a menu over. Pure measurement — no visibility policy. */
    function measure(): { top: number; left: number } | null {
      const container = proseContainerRef.current;
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      if (container == null || sel == null || sel.rangeCount === 0 || sel.isCollapsed) {
        return null;
      }
      const range = sel.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) return null;
      // Position above the selection's FIRST line (getClientRects()[0]), not
      // the whole-selection bounding box — a multi-line selection's bounding
      // rect starts at the line's left edge, which would strand the menu far
      // from the pointer. jsdom implements neither; fall back to origin (the
      // menu must still render — visibility semantics never depend on layout
      // resolvability, mirroring selection-bubble.tsx).
      let top = 0;
      let left = 0;
      try {
        const rects = range.getClientRects();
        const rect = rects.length > 0 ? rects[0]! : range.getBoundingClientRect();
        const containerRect = container.getBoundingClientRect();
        top = rect.top - containerRect.top - READ_MENU_OFFSET_PX;
        left = Math.max(0, rect.left - containerRect.left);
      } catch {
        // Unimplemented Range geometry (jsdom) — keep the origin fallback.
      }
      return { top, left };
    }

    // HIDING is immediate, SHOWING is deferred — the asymmetry is the point.
    // Deferring the hide too would leave a stale menu floating over the text
    // for the first third-second of the next drag.
    function update(): void {
      const next = measure();
      if (next === null) {
        cancelPendingShow();
        setReadSelPos(null);
        return;
      }
      // Mid-drag: every intermediate selection is discarded outright. The
      // pointerup handler is what ends the gesture, so nothing is scheduled
      // here — a user who pauses mid-drag still gets no menu.
      if (pointerDown) {
        cancelPendingShow();
        return;
      }
      cancelPendingShow();
      settleTimer = setTimeout(() => {
        settleTimer = null;
        hydrateSettledSelection();
        setReadSelPos(measure());
      }, SELECTION_SETTLE_MS);
    }

    // A press on a control — the menu's own buttons, a mode toggle, a panel
    // control — is not the start of a selection drag. Treating it as one
    // unmounts the menu between pointerdown and click: its own buttons would
    // vanish under the cursor and never fire, and every other button would
    // make the menu blink for as long as it was held.
    function onPointerDown(e: Event): void {
      if (!startsSelectionGesture(e.target)) return;
      pointerDown = true;
      cancelPendingShow();
      setReadSelPos(null);
    }

    // Release ends the gesture: show at once rather than making the user wait
    // out the settle delay they only needed because touch/keyboard selections
    // don't reach here at all. Fired on `document`, so a drag that leaves the
    // prose and releases elsewhere still un-gates.
    function onPointerUp(e: Event): void {
      if (isInsideSelectionPopup(e.target)) return;
      pointerDown = false;
      cancelPendingShow();
      hydrateSettledSelection();
      setReadSelPos(measure());
    }

    // #1460 U4 (spec D11): a settled selection on the read-only PM surface
    // projects the pending blocks it touches HERE, before the menu shows —
    // the menu's render-time anchor checks (`currentPmAnchorResult`) never
    // hydrate, and treat a selection still touching a pending block as
    // unmappable.
    function hydrateSettledSelection(): void {
      hydratePmSelectionBlocks(pmRef.current?.editor, pmRef.current?.getParse().source ?? "");
    }

    document.addEventListener("selectionchange", update);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerUp);
    // pointercancel too, or a drag the browser takes over (scroll gesture,
    // context menu) would leave `pointerDown` stuck true and suppress the
    // menu for the rest of the effect's life.
    document.addEventListener("pointercancel", onPointerUp);
    update();
    return () => {
      cancelPendingShow();
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerUp);
    };
  }, [mode, seed]);

  // LAYOUT-005: narrow-pane fallback for the in-place comment viewmode. Starts
  // "wide" (in-place allowed) — a real browser's ResizeObserver delivers an
  // initial measurement synchronously on `.observe()`, correcting this before
  // paint if the pane is genuinely narrow; jsdom's ResizeObserver never fires
  // a callback (no real layout engine), so this deliberately stays "wide" in
  // unit tests unless a test drives the observer itself.
  const [paneWideEnough, setPaneWideEnough] = useState(true);
  useEffect(() => {
    const el = proseContainerRef.current;
    if (el == null || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry == null) return;
      setPaneWideEnough(entry.contentRect.width >= NARROW_PANE_THRESHOLD_PX);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [seed]);

  /**
   * Epic #406 Phase 2: the doc scroll region. Still reffed — the sticky-edge
   * and scroll code reaches for it — but no longer MEASURED for panel
   * arbitration: there is one rail now, it never competes with a sibling, and
   * the prose column simply shrinks beside it. The ResizeObserver that fed
   * `docRegionWidthRef`, the two width floors and `openRightPanel`'s
   * collapse-a-neighbour rule all went with that. (`paneWideEnough` above
   * stays: it measures the PROSE, and it decides whether in-place chips fit
   * inside the reading column — a different question with a different answer.)
   */
  const docRegionRef = useRef<HTMLDivElement | null>(null);

  /**
   * Open the rail on a given tab. The one door: a deep link, the palette, a
   * chip reveal and the header's count button all come through here, so
   * "opening the inspector" means exactly one thing.
   *
   * Nothing is arbitrated closed — the whole point of the fold.
   */
  function openInspector(tab: InspectorTab): void {
    setInspectorOpen(true);
    setInspectorTab(tab);
    if (state.status === "loaded") rememberInspectorTab(state.ws, state.path, tab);
  }

  /** Open the rail on Comments. Kept under its old name because ~10 call
   *  sites (a decision adopted, a suggestion composed, a marker deep link)
   *  mean exactly this and nothing more. */
  function expandCommentsPanel(): void {
    openInspector("comments");
  }

  /**
   * #406 Phase 2: the FOCUSED thread — the one whose chip reads as selected and
   * whose anchor is lit in the prose. Distinct from `flashedMarkerId`, which is
   * a one-frame "here it is" pulse after a jump: this persists until the reader
   * looks somewhere else, which is what makes "which sentence is this about?"
   * answerable without clicking through.
   */
  const [selectedMarkerId, setSelectedMarkerId] = useState<string | null>(null);

  // WEB-011: marker↔chip two-way nav — the id to flash for one render cycle
  // (cleared on the next animation frame by the flashing side's own effect).
  const [flashedMarkerId, setFlashedMarkerId] = useState<string | null>(null);

  // In-place suggestion decision popover (2026-07-07): which adopted
  // suggestion is under decision + where to float the menu (coordinates
  // relative to the prose container, ReadSelectionMenu's convention). Opened
  // by handleProseAreaClick; dismissed on any other in-container click, a
  // mode/doc switch (below), or the marker vanishing from state.markers
  // (accepted/rejected elsewhere — the render site guards on lookup).
  const [suggestionMenu, setSuggestionMenu] = useState<{
    markerId: string;
    top: number;
    left: number;
  } | null>(null);
  const suggestionMenuPath = state.status === "loaded" ? state.path : null;
  useEffect(() => {
    setSuggestionMenu(null);
  }, [mode, suggestionMenuPath]);

  // LAYOUT-005: comments view-mode (list vs in-place). Hooks must run
  // unconditionally, so commentCount/ws fall back to neutral values before
  // the doc is loaded (the toggle itself only renders once loaded).
  const commentsViewCommentCount =
    state.status === "loaded" ? state.markers.filter((m) => m.orphaned !== true).length : 0;
  const commentsView = useCommentsView({
    ws: state.status === "loaded" ? state.ws : "",
    // LAYOUT-005: in-place chips anchor to CM geometry that isn't shown while
    // previewing a prior version (VersionPreviewOverlay replaces the live
    // surface visually) — force list mode for the duration of a preview.
    // HTML docs: in-place chips anchor to CM6 geometry, and the CM6 surface is
    // either hidden (view mode's placeholder) or showing raw HTML source —
    // neither is a sane anchor. Force list mode; the toggle is hidden too.
    canInPlace: paneWideEnough && previewContent === null && !isHtmlDoc,
    commentCount: commentsViewCommentCount,
    telemetry,
  });

  return {
    readSelPos,
    setReadSelPos,
    selectionNotice,
    setSelectionNotice,
    commentShortcutHandlerRef,
    paneWideEnough,
    docRegionRef,
    openInspector,
    expandCommentsPanel,
    selectedMarkerId,
    setSelectedMarkerId,
    flashedMarkerId,
    setFlashedMarkerId,
    suggestionMenu,
    setSuggestionMenu,
    commentsView,
  };
}
