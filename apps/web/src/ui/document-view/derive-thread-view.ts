import type { Annotation } from "@draftmesh/contracts";
import type { MarginGeometry } from "../../editor/margin-geometry";
import type { CurrentPrincipal } from "../../workspaces/identity-store";
import { docNeedsYou } from "../../workspaces/needs-you";
import {
  visibleCandidates,
  type DismissedCandidates,
  type DocQuestionsState,
} from "../../workspaces/questions-store";
import type { UseCommentsViewResult } from "../../workspaces/use-comments-view";
import { getRememberedThreadFilter } from "../comments-filter-memory";
import { filterThreads, threadCounts, type ThreadFilter } from "../comments-filters";
import { derivePanelMarkerSets } from "./helpers";

/**
 * The comments panel's thread derivation from the `loaded` render of
 * `DocumentView`, moved verbatim (#1407 Phase 3): the panel marker sets, the
 * grace-window and resolved rows, the filter counts and the effective filter,
 * the lists the panel and the margin draw, the Needs-deciding lists, and
 * whether a refused write has a card on screen. Pure over its inputs: the
 * component keeps the `graceEpoch` / `resolveGraceRef` read before the call
 * and the `effectiveThreadFilterRef` write after it.
 */
export function deriveThreadView({
  markers,
  ws,
  path,
  panelMarkerSets,
  resolveGrace,
  commentsView,
  threadFilterSelf,
  needsYouOpts,
  isHtmlDoc,
  docSupportsMarkers,
  marginGeometry,
  commentsExpanded,
  docQuestions,
  dismissedCandidates,
  markerRefusal,
}: {
  markers: Annotation[];
  ws: string;
  path: string;
  panelMarkerSets: ReturnType<typeof derivePanelMarkerSets> | null;
  resolveGrace: Map<string, ReturnType<typeof setTimeout>>;
  commentsView: UseCommentsViewResult;
  threadFilterSelf: CurrentPrincipal | null;
  needsYouOpts: { solo: boolean; canEdit: boolean };
  isHtmlDoc: boolean;
  docSupportsMarkers: boolean;
  marginGeometry: MarginGeometry | null;
  commentsExpanded: boolean;
  docQuestions: DocQuestionsState;
  dismissedCandidates: DismissedCandidates;
  markerRefusal: { markerId: string; message: string } | null;
}) {
      // P1-4/P1-5: orphaned suggestions are NOT filtered out here — the
      // suggestion card renders Accept disabled (with a reason) + Reject
      // enabled for them, so they stay in the numbered body-marker/margin/list
      // rendering exactly like a non-orphaned annotation. Every other
      // orphaned marker type still drops into the separate "Orphaned
      // annotations" section below.
      // Sign-off markers never enter the comments panel (no chip, no count, no
      // orphaned section) — spec places approvals AND the requests that ask
      // for them in the header ONLY (ApprovalControls above reads
      // state.markers directly for that).
      // #501: derived once per `markers` array (`panelMarkerSets`), not per
      // render. The memo is non-null whenever state is loaded; the `??` arm
      // only narrows the type.
      const { commentPanelMarkers, threadSplit, validMarkers, orphanedMarkers } =
        panelMarkerSets ?? derivePanelMarkerSets(markers);
      // Epic #406: RESOLVED IS NOT A FILTER. `splitResolved` is the one pass
      // that decides which threads are live and which are history, so the
      // list, the numbering, the margin, the chips' counts and the disclosure
      // can never be derived from different predicates. `validMarkers` is now
      // the OPEN set — the rename would touch fifty lines, so the name stayed
      // and this comment carries the meaning.
      // A resolved thread whose anchor is also gone is rendered by the
      // orphaned section below; excluding it here keeps it from appearing
      // twice in one panel.
      // #406 P1: the grace window's own rows — threads this reader just
      // resolved from a chip in the list, held there for RESOLVE_GRACE_MS so
      // the chip stays mounted and its "Resolved · Undo" strip can be read
      // and used. Reading the ref during render is safe because `graceEpoch`
      // is bumped on every mutation of it: no bump, no stale render.
      //
      // ONLY IN LIST LAYOUT. The in-place layout has no list to hold them in
      // (its chips are in the CM-geometry margin, fed from `filteredThreads`),
      // so a window opened there would take the thread out of the disclosure
      // without putting it anywhere else — six seconds of a thread existing
      // nowhere on the panel, and a "Resolved (N)" that undercounts. Empty
      // here means the margin behaves exactly as it did before this change.
      const graceThreads =
        resolveGrace.size === 0 || commentsView.effectiveMode !== "list"
          ? []
          : threadSplit.resolved.filter(
              (m) => resolveGrace.has(m.id) && (m.orphaned !== true || m.type === "suggestion")
            );
      // The disclosure withholds exactly what the list is already showing —
      // derived from the RENDERED set, never from raw map membership, so the
      // two can never disagree about where a thread currently is. One thread
      // is never on screen twice in one panel; that is the same rule the
      // orphan filter below enforces.
      const graceIds = new Set(graceThreads.map((m) => m.id));
      const resolvedThreads = threadSplit.resolved
        .filter((m) => m.orphaned !== true || m.type === "suggestion")
        .filter((m) => !graceIds.has(m.id))
        .slice()
        .sort((a, b) => a.spliceByteOffset - b.spliceByteOffset);

      // The chips' numbers, and the ONE place the effective filter is decided.
      //
      // `threadCounts` is over the same open set as the list, so a chip
      // reading "Mine (2)" can never sit above a list of one. The DEFAULT is
      // the board's: land on "Needs you" when anything is addressed to you,
      // otherwise "Open" — the panel opens on the reader's own business, not
      // on everything.
      //
      // The clamp is a RENDER-TIME derivation, not an effect: a stored filter
      // whose count has since dropped to zero must never paint an empty list
      // for a frame before an effect corrects it. The stored CHOICE is left
      // alone, so answering your last question does not also forget that you
      // like the Questions view.
      // #406 F5: AN OPEN ASK IS OPEN BUSINESS, and the panel's chips have to
      // count it or they contradict the header sitting above them.
      //
      // `threadCounts` stays over THREADS only, and so does `filterThreads`:
      // an `approval_request` has no chip, no number and no place in the
      // margin (`isHeaderOnlyMarker` dropped it before `commentPanelMarkers`),
      // and putting one in either would move every chip number after it. The
      // asks are added to the COUNTS here, beside the module, because this is
      // the surface that renders both halves — `SignoffAsks` draws the cards
      // above the list, so "Open (3)" over two chips and one ask card is an
      // honest sentence about what is on screen. The header's
      // `openThreadCount` already adds them the same way.
      //
      const openSignoffAsks = markers.filter(
        (m) => m.type === "approval_request" && m.status === "open"
      );
      const documentNeedsYou = docNeedsYou(markers, path, threadFilterSelf, needsYouOpts);
      const baseThreadCounts = threadCounts(
        commentPanelMarkers,
        threadFilterSelf,
        path,
        markers,
        needsYouOpts
      );
      const threadFilterCounts = {
        ...baseThreadCounts,
        needs: documentNeedsYou.length,
        open: baseThreadCounts.open + openSignoffAsks.length,
      };
      const storedThreadFilter = getRememberedThreadFilter(ws, path);
      const chosenThreadFilter: ThreadFilter =
        storedThreadFilter ?? (threadFilterCounts.needs > 0 ? "needs" : "open");
      const threadFilterHasRows =
        chosenThreadFilter === "needs"
          ? threadFilterCounts.needs > 0
          : chosenThreadFilter === "mine"
            ? threadFilterCounts.mine > 0
            : chosenThreadFilter === "questions"
              ? threadFilterCounts.questions > 0
              : true;
      const threadFilter: ThreadFilter = threadFilterHasRows ? chosenThreadFilter : "open";
      const filteredThreads = filterThreads(
        threadFilter === "needs" ? commentPanelMarkers : validMarkers,
        threadFilter,
        threadFilterSelf,
        path,
        markers,
        needsYouOpts
      );
      const needsYouMarkerIds = new Set(documentNeedsYou.map((item) => item.marker.id));
      const marginThreads =
        threadFilter === "needs"
          ? filteredThreads.filter(
              (marker) => marker.orphaned !== true || marker.type === "suggestion"
            )
          : filteredThreads;
      const orphanedMarkersForSection =
        threadFilter === "needs" && commentsView.effectiveMode === "list"
          ? orphanedMarkers.filter((marker) => !needsYouMarkerIds.has(marker.id))
          : orphanedMarkers;
      // The list as drawn: the filter's own rows plus any grace-window rows,
      // each AT ITS DOCUMENT POSITION so a chip never jumps before it is read.
      // Grace rows are NOT in `validMarkers`, so they are in no count, no chip
      // number and no filter — `filterThreads` is over the open set and stays
      // that way. A grace entry whose marker has flipped back to open (Undo
      // landed) is not in `threadSplit.resolved` and so is not in
      // `graceThreads` either: the same chip is then drawn by
      // `filteredThreads` instead, without ever unmounting.
      const displayedThreads =
        graceThreads.length === 0
          ? filteredThreads
          : [...filteredThreads, ...graceThreads].sort(
              (a, b) => a.spliceByteOffset - b.spliceByteOffset
            );
      // How many of the ask CARDS the current filter is claiming. The cards
      // themselves are always drawn (SignoffAsks reads the markers directly,
      // above the list), so this is only ever asked one question: may the
      // empty-state sentence be printed? "Everything addressed to you is
      // answered." over an ask card addressed to you is the panel calling its
      // own contents a lie.
      const asksInThisFilter =
        threadFilter === "needs"
          ? documentNeedsYou.filter((item) => item.marker.type === "approval_request").length
          : threadFilter === "open" || threadFilter === "all"
            ? openSignoffAsks.length
            : 0;
      // LAYOUT-005 in-place chips (issue #245). ONE flag, read by the card's
      // width, the flex row inside it and the margin's own mount, so those
      // three can never disagree about whether there is a margin column: when
      // they did, the margin rendered as a plain block AFTER the editor and
      // every chip was drawn an editor-height below the fold, which is what
      // "clicking a chip blanks the prose" actually was — the region scrolled
      // to an empty column past the end of the document.
      // `commentsExpanded`: in this mode the chips ARE the comments panel's
      // content, so the panel's own toggle has to hide them — before the
      // column existed the chips were merely invisible below the fold, and
      // collapsing the panel with a 280px column of cards still standing in
      // the document would read as a broken toggle.
      // #1460 U4 (§7 item 9): no longer off on the PM surface — the margin
      // reads `marginGeometry`, PM in View/Suggest/Edit and CM in Code.
      const inPlaceMargin =
        !isHtmlDoc &&
        docSupportsMarkers &&
        marginGeometry !== null &&
        commentsExpanded &&
        commentsView.effectiveMode === "inplace";

      // Issue #250 D5: the Needs-deciding block's two lists + the header
      // badge's count.
      //
      // The COUNT comes from the markers already in hand, never from the
      // questions route — so a host that answers 501 for the route still shows
      // an honest "2 open questions", and the number can never lag a just-
      // adopted Answer. Document order, so a question sits in the same
      // sequence here as it does in the list below; it is surfaced here, not
      // moved out of there.
      //
      // Derived from `commentPanelMarkers`, NOT `validMarkers`: an ORPHANED
      // open question is still an open question. A question orphans when the
      // sentence it was anchored on is edited — which is exactly what happens
      // while a document is being revised in ANSWER to that question, so the
      // surface built to show "what this still needs decided" would hide
      // precisely the questions that provoked the edit, and the badge would
      // disagree with the route's own `open` count (which has no orphan
      // notion). It keeps its place in the "Orphaned comments" section below as
      // well — that section's copy is the explanation of why its anchor is
      // gone.
      const openQuestions = commentPanelMarkers
        .filter((m) => m.type === "question" && m.status === "open")
        .slice()
        .sort((a, b) => a.spliceByteOffset - b.spliceByteOffset);
      const visibleOpenQuestions =
        threadFilter === "needs"
          ? openQuestions.filter((marker) => needsYouMarkerIds.has(marker.id))
          : openQuestions;
      const visibleOpenSignoffAsks =
        threadFilter === "needs"
          ? openSignoffAsks.filter((marker) => needsYouMarkerIds.has(marker.id))
          : openSignoffAsks;
      // Detected candidates are document-wide prompts, not work addressed to
      // this reader. Keep them in the broader views, but do not let the
      // auxiliary block add ambient rows back under Needs you.
      const questionCandidates =
        threadFilter === "needs"
          ? []
          : visibleCandidates(docQuestions, path, dismissedCandidates);
      // Issue #445 (review): the top-of-document banner may step aside for a
      // refused write ONLY when a card that renders `markerRefusal` is on
      // screen for that marker — the panel list, the orphaned section, the
      // Needs-deciding block, or the in-place margin. "The Comments panel is
      // open" is not enough: a refusal fired from somewhere with no such card
      // (a resolved row's Reopen, the prose suggestion menu under a filter
      // that hides the chip) would otherwise be reported nowhere at all.
      const refusalOnCard = ((): boolean => {
        if (markerRefusal === null || !commentsExpanded || !docSupportsMarkers) return false;
        const id = markerRefusal.markerId;
        const has = (list: readonly Annotation[]): boolean => list.some((m) => m.id === id);
        if (commentsView.effectiveMode === "list" && has(displayedThreads)) return true;
        if (inPlaceMargin && has(marginThreads)) return true;
        if (has(orphanedMarkers)) return true;
        const needsDecidingShown = !(threadFilter === "questions" && commentsView.effectiveMode === "list");
        return needsDecidingShown && has(visibleOpenQuestions);
      })();

  return {
    validMarkers,
    resolvedThreads,
    openSignoffAsks,
    threadFilterCounts,
    threadFilter,
    marginThreads,
    orphanedMarkersForSection,
    displayedThreads,
    asksInThisFilter,
    inPlaceMargin,
    visibleOpenQuestions,
    visibleOpenSignoffAsks,
    questionCandidates,
    refusalOnCard,
  };
}
