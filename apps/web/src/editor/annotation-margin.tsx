// Comment-chip margin for Task 2.4 (editor rebuild plan); extended in Task
// 3.1 Stage B as the LAYOUT-005 "in-place" viewmode's rendering surface.
//
// Renders the full `AnnotationChip` (unchanged — reused from ui/annotation-
// chip.tsx) in a layer to the right of the CM6 editor, one chip per entry in
// the caller-supplied `markers` prop (see its doc comment for why this is a
// prop and not a `parseMarkers(docSource)` internal derivation), vertically
// positioned beside the passage each marker is anchored to. WHERE that is comes
// from a `MarginGeometry` (margin-geometry.ts, #1460 U4) — the ProseMirror
// surface's in View, Suggest and Edit, the CodeMirror buffer's in Code — so this
// layer reads no editor geometry of its own.
//
// RECOMPUTE STRATEGY: positions are read fresh at render time (never cached in
// state), and a render is forced by two independent triggers:
//   1. `markers` prop identity changes — the caller re-renders on every doc
//      change, so a new `markers` value is a reliable "the doc or its
//      annotation set just changed" signal.
//   2. `geometry.subscribe` — a scroll, a resize, a transaction or anything else
//      the surface knows moves an anchor without changing the marker list.
// Every `top` is a DIFFERENCE between the anchor's rect and this layer's own
// top, read in the same pass, so an ancestor region's scroll cancels out.
//
// A marker the geometry cannot place (null) is omitted for that pass — this
// never throws up into the caller.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { JSX } from "react";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import { AnnotationChip } from "../ui/annotation-chip";
import type { LoadContextCompare } from "../ui/comment-context-compare";
import type { TableSuggestionView } from "../ui/suggestion-table";
import type { CurrentPrincipal } from "../workspaces/identity-store";
import type { MarginGeometry } from "./margin-geometry";

// Pre-#1460 import site: the CM geometry helper moved to margin-geometry.ts.
export { computeTop } from "./margin-geometry";

const MARGIN_WIDTH_PX = 280;

/** Vertical gap (px) kept between two stacked margin chips. */
export const MARGIN_CHIP_GAP_PX = 8;

/** Issue #762 (spec item 11): de-overlap the absolutely positioned chips.
 *
 *  Each chip's natural `top` is beside its anchor, but a card is taller than
 *  one line (a suggestion carries a reason, a change of up to six lines and
 *  two buttons), so two markers on nearby lines would draw the lower card over
 *  the upper one's controls. Walking the chips in natural-top order, each is
 *  pushed down to clear the one above it: `max(top, prevTop + prevHeight +
 *  gap)`. A chip with no measured height (jsdom, or the first pass before the
 *  observer reports) counts as 0 tall, so with no layout the natural tops are
 *  returned unchanged. Pure; the input order is irrelevant and is preserved in
 *  the returned map. */
export function stackTops(
  items: ReadonlyArray<{ id: string; top: number; height: number }>,
  gap: number = MARGIN_CHIP_GAP_PX
): Map<string, number> {
  const sorted = items
    .map((item, index) => ({ ...item, index }))
    .sort((a, b) => a.top - b.top || a.index - b.index);
  const out = new Map<string, number>();
  let floor = Number.NEGATIVE_INFINITY;
  for (const item of sorted) {
    const top = Math.max(item.top, floor);
    out.set(item.id, top);
    floor = item.height > 0 ? top + item.height + gap : top;
  }
  return out;
}

export function AnnotationMargin(props: {
  /**
   * #1460 U4: where each marker's chip goes — `pmMarginGeometry` over the
   * ProseMirror surface, `cmCodeMarginGeometry` in Code mode. Memoized by the
   * caller (its identity keys the subscription) and free of any editor object
   * as a property, issue #409.
   */
  geometry: MarginGeometry;
  /**
   * The annotations to position, in the exact order/numbering the caller
   * wants reflected (chip N = markers[N-1]). Stage B (Task 3.1) callers pass
   * the SAME `validMarkers` array used for the aside list, sourced from
   * `docReadStore`'s server-echoed `Annotation[]` (which carries
   * `orphaned`/degraded-derived fields no raw-marker-comment parse would
   * have) rather than re-deriving markers from `parseMarkers(docSource)`
   * internally — that would silently diverge from the aside panel's list
   * whenever server-side annotation state isn't byte-identical to what's
   * embedded in the CM doc (e.g. a marker still in flight, or fixtures in
   * tests that don't bother embedding literal marker bytes in seed content).
   * editor-shell.tsx (Task 2.3's standalone demo shell, which has no such
   * separate marker source) computes this itself via `parseMarkers(doc)`.
   */
  markers: Annotation[];
  /**
   * #406: the list the chip NUMBERS are ordinals in, when that is not
   * `markers` itself.
   *
   * The panel's filter chips (Needs you / Mine / Questions) narrow what the
   * margin draws, and a number is a POSITION IN THE DOCUMENT — it is how a
   * chip addresses its in-prose marker and how `MarkerBodyLayer` numbers the
   * glyphs beside the text. Renumbering 1..n over a filtered subset would put
   * a chip reading "1" beside a glyph reading "4". So the caller passes the
   * filtered set as `markers` and the full open set here, and the two layers
   * keep agreeing.
   *
   * Absent ⇒ `markers` numbers itself, which is every unfiltered caller
   * (`editor-shell.tsx`) and the pre-#406 behavior. A marker not found in the
   * list is drawn without a number rather than with a wrong one.
   */
  numbering?: readonly Annotation[];
  onReply?: (markerId: string, text: string, mentions: PrincipalRef[]) => Promise<void>;
  /** #1188: edit / withdraw the viewer's own reply — pass-through to each
   *  chip. Absent → no Edit / Withdraw on any reply (ADR-007). */
  onEditReply?: (markerId: string, replyId: string, text: string, mentions: PrincipalRef[]) => Promise<void>;
  onWithdrawReply?: (markerId: string, replyId: string) => Promise<void>;
  onResolve?: (markerId: string) => void;
  /** P1-4/P1-5: accept/reject a suggestion marker. See AnnotationChip's doc
   *  comment — only rendered for `type === "suggestion"` cards. */
  onAccept?: (markerId: string) => void | Promise<void>;
  /** #741 D12: forwarded to each chip's Accept confirm. */
  acceptStalesLine?: string | null;
  onReject?: (markerId: string, reason?: string) => void | Promise<void>;
  /** Participants for @-mention typeahead + the Assign control candidate list. */
  participants?: PrincipalRef[];
  /** Assign/unassign a marker (null clears). Absent → no Assign affordance. */
  onAssign?: (markerId: string, assignee: PrincipalRef | null) => void;
  /** Phase 4: remove a question's human requirement. Absent → no menu row. */
  onRemoveRequirement?: (markerId: string) => void;
  /** Issue #471 D5: pass-through to each chip's `canEdit` (the editor half of
   *  the reassign right its one-click re-send is offered on). */
  canEdit?: boolean;
  /** Issue #471 D3: pass-through — the mentionables roster is incomplete. */
  rosterPartial?: boolean;
  /** WEB-011: called when a chip's number badge is activated (chip→marker nav). */
  onChipActivate?: (markerId: string) => void;
  /** WEB-011: the markerId to flash for one render cycle (marker→chip nav), or null. */
  flashedId?: string | null;
  /** Comment deep-link: forwarded to AnnotationChip's onCopyLink. Threaded
   *  here as well as through the aside list so the in-place (LAYOUT-005)
   *  viewmode offers the same affordance — a chip rendered in the margin is
   *  the same chip, and an affordance that appears only in one of the two
   *  comment surfaces reads as a bug. */
  onCopyLink?: (markerId: string) => void;
  /** #741 D14: forwarded to AnnotationChip — **See what changed** on a comment
   *  whose paragraph moved. Identity-stable at the caller. */
  onLoadContextCompare?: LoadContextCompare;
  /** #406: shared render clock for the chips' relative times. Pass-through. */
  now?: number;
  /** #406: signed-in principal, for the chip's "assigned to you" line.
   *  Pass-through only — never a permission input here or in the chip. */
  self?: CurrentPrincipal | null;
  /**
   * #406 Phase 2: the FOCUSED thread's marker id, or null.
   *
   * Pass-through to each chip's `selected`, and nothing more — the margin does
   * not scroll to it, reorder around it, or own the selection. The document
   * paints the matching anchor; the caller owns which id that is, so the two
   * surfaces cannot disagree about what is focused.
   */
  selectedId?: string | null;
  /**
   * Issue #445: the last refused write on one thread — rendered on THAT chip
   * (AnnotationChip's `refusal`), next to the control that was clicked. The
   * document suppresses its top-of-page banner only when such a chip is drawn.
   */
  refusal?: { markerId: string; message: string } | null;
  /**
   * #762: pass-through to each chip's `preferSource` — a suggestion's Show
   * full change opens in Source (the document is in Code mode). The chip
   * prop list below is explicit, so this does not inherit on its own.
   */
  preferSource?: boolean;
  /** #1172 Unit 3: pass-through of each suggestion chip's table view, by marker id. */
  suggestionTables?: ReadonlyMap<string, TableSuggestionView>;
}): JSX.Element {
  const {
    geometry,
    markers,
    numbering,
    onReply,
    onEditReply,
    onWithdrawReply,
    onResolve,
    onAccept,
    acceptStalesLine = null,
    onReject,
    participants = [],
    onAssign,
    onRemoveRequirement,
    onChipActivate,
    flashedId = null,
    onCopyLink,
    onLoadContextCompare,
    now,
    self = null,
  } = props;

  // Bumped by scroll/resize so a render pass re-reads coordsAtPos even when
  // docSource hasn't changed (see the module doc comment above).
  const [, setTick] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // #762: each chip wrapper's measured height, keyed by marker id, for
  // `stackTops`. Fed by one ResizeObserver over every wrapper — a chip can
  // change height without the margin re-rendering (the reason's More/Less, a
  // reply composer opening), so a per-render read would miss it.
  const [chipHeights, setChipHeights] = useState<Readonly<Record<string, number>>>({});
  const chipObserverRef = useRef<ResizeObserver | null>(null);
  const observedChipsRef = useRef<Set<Element>>(new Set());

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      setChipHeights((prev) => {
        let next: Record<string, number> | null = null;
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.dmMarginChip;
          if (id === undefined) continue;
          const height = (entry.target as HTMLElement).offsetHeight;
          if (prev[id] === height) continue;
          next ??= { ...prev };
          next[id] = height;
        }
        return next ?? prev; // unchanged → same identity → no re-render loop
      });
    });
    chipObserverRef.current = observer;
    const observed = observedChipsRef.current;
    return () => {
      observer.disconnect();
      observed.clear();
      chipObserverRef.current = null;
    };
  }, []);

  // After every pass, observe wrappers that just mounted and release the ones
  // that left (observe() on an already-observed element is a no-op).
  useLayoutEffect(() => {
    const observer = chipObserverRef.current;
    const root = rootRef.current;
    if (observer === null || root === null) return;
    const present = new Set<Element>(root.querySelectorAll("[data-dm-margin-chip]"));
    for (const el of observedChipsRef.current) {
      if (!present.has(el)) {
        observer.unobserve(el);
        observedChipsRef.current.delete(el);
      }
    }
    for (const el of present) {
      if (!observedChipsRef.current.has(el)) {
        observer.observe(el);
        observedChipsRef.current.add(el);
      }
    }
  });

  // One measured pass after mount (and after the marker set changes): the
  // chips' baseline is this element's own top, and on the FIRST render there
  // is no element yet to read it from — see `layerTop` below.
  useLayoutEffect(() => {
    setTick((t) => t + 1);
  }, [geometry, markers]);

  useEffect(() => geometry.subscribe(() => setTick((t) => t + 1)), [geometry]);

  // Read FRESH on every render, never cached in state: a stored baseline goes
  // stale the moment an ancestor scrolls, and pairing a stale baseline with
  // fresh anchor geometry is what puts a chip a scroll-delta away from its
  // paragraph. The first render has no element to read it from, so it places
  // nothing; the layout effect above bumps the measured pass before paint.
  const layerTop = rootRef.current?.getBoundingClientRect().top;
  const naturalTops: { id: string; top: number; height: number }[] = [];
  if (layerTop !== undefined) {
    for (const a of markers) {
      const top = geometry.topFor(a, layerTop);
      if (top !== null) naturalTops.push({ id: a.id, top, height: chipHeights[a.id] ?? 0 });
    }
  }
  const stackedTops = stackTops(naturalTops);

  return (
    <div
      ref={rootRef}
      className="dm-annotation-margin"
      role="list"
      aria-label="Comments"
      // A 280px COLUMN in the prose card's flex row (issue #245), which is what
      // makes `top: 0` here mean "beside the first line" rather than "below the
      // whole editor". document-view.tsx owns that row; `flexShrink: 0` is what
      // keeps the column at its full width while the prose takes the slack.
      style={{ position: "relative", width: MARGIN_WIDTH_PX, flexShrink: 0 }}
    >
      {markers.map((a: Annotation, index: number) => {
        const top = stackedTops.get(a.id);
        if (top === undefined) return null; // position unresolvable — hide gracefully
        // Identity lookup, exactly like the aside list's `validMarkers.indexOf`
        // — the filtered array holds the very objects the numbering list does.
        const ordinal = numbering === undefined ? index : numbering.indexOf(a);
        return (
          <div
            key={a.id}
            data-dm-margin-chip={a.id}
            style={{ position: "absolute", top, left: 0, right: 0 }}
          >
            <AnnotationChip
              marker={a}
              {...(ordinal >= 0 ? { chipNumber: ordinal + 1 } : {})}
              onChipActivate={onChipActivate}
              flashed={flashedId === a.id}
              onReply={onReply}
              onEditReply={onEditReply}
              onWithdrawReply={onWithdrawReply}
              onResolve={onResolve}
              onAccept={onAccept}
              acceptStalesLine={acceptStalesLine}
              onReject={onReject}
              participants={participants}
              onAssign={onAssign}
              onRemoveRequirement={onRemoveRequirement}
              canEdit={props.canEdit === true}
              preferSource={props.preferSource === true}
              suggestionTable={props.suggestionTables?.get(a.id) ?? null}
              rosterPartial={props.rosterPartial === true}
              onCopyLink={onCopyLink}
              {...(onLoadContextCompare !== undefined ? { onLoadContextCompare } : {})}
              now={now}
              self={self}
              selected={props.selectedId != null && props.selectedId === a.id}
              refusal={
                props.refusal != null && props.refusal.markerId === a.id ? props.refusal.message : null
              }
            />
          </div>
        );
      })}
    </div>
  );
}
