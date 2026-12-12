import { useMemo } from "react";
import { docFormatForPath, supportsMarkers } from "@draftmesh/contracts";
import type { DaemonRequest } from "../../connection/connection-store";
import type { DocReadState } from "../../workspaces/doc-read-store";
import type { CurrentPrincipal } from "../../workspaces/identity-store";
import { useReviewerStatus } from "../../workspaces/reviewer-status";
import { useDismissedCandidates, useDocQuestions } from "../../workspaces/questions-store";
import { signoffCandidatesFor } from "../../workspaces/signoff-identity";
import { useParticipantsAndGroups } from "../../workspaces/use-participants";

/**
 * The people of `DocumentView` (the roster, reviewer status, the document's
 * questions and the participants), moved verbatim (#1407 Phase 3). Called at
 * the position the group held in the component, so its hooks and their
 * effects keep their order.
 */
export function useDocPeople({
  state,
  props,
  rosterReadable,
}: {
  state: DocReadState;
  props: {
    request: DaemonRequest;
    currentPrincipal?: CurrentPrincipal | null;
  };
  /**
   * May this read ask for the owner-gated reviewer rows? An unrestricted read
   * (the owner, an admin) or a role-admitted one; never a capability-capped
   * read, whose probe could only earn the roster's no-leak 404 (#646).
   */
  rosterReadable: boolean;
}) {
  // Participants for @-mention typeahead + the Assign control (threaded-replies
  // spec 2026-07-04). Best-effort workspace sweep merged with the open doc's
  // markers + self; degrades silently to doc-local on any failure. `request` is
  // passed by reference (props.request is referentially stable) so the hook's
  // fetch effect only refires on a workspace change, never every render.
  // `rosterAvailable` gates the composers' unlinked-mention notice
  // (MentionComposeContext).
  const {
    participants: humanParticipants,
    rosterPartial,
    rosterAvailable,
  } = useParticipantsAndGroups({
    request: props.request,
    ws: state.status === "loaded" ? state.ws : null,
    docMarkers: state.status === "loaded" ? state.markers : [],
    principal: props.currentPrincipal ?? null,
  });

  // Reviewer status (issue #209 D3): the header strip's rows. Owner-only on
  // the server — a 501 or the roster's 404 lands as `unavailable` and the
  // strip does not render. Refetched when the document's version moves (a
  // comment or decision landed).
  const reviewerStatus = useReviewerStatus({
    request: props.request,
    ws: state.status === "loaded" ? state.ws : null,
    path: state.status === "loaded" ? state.path : null,
    revision: state.status === "loaded" ? state.versionId : "",
    // `docSupportsMarkers` is declared further down; the same predicate,
    // computed here so the hook can sit beside the other roster fetch.
    enabled:
      state.status === "loaded" &&
      // Issue #646: only a caller who can read the owner-gated rows is asked.
      rosterReadable &&
      supportsMarkers(docFormatForPath(state.path)),
  });
  // The owner-gated reviewer rows the sign-off cards read evidence from —
  // pending grantees (#471 D4) and ids the host knows no account for (#944
  // D5). The previous page stands through a refetch, as on the strip; a
  // viewer the server does not answer gets null, and every card keeps its
  // plain copy.
  const signoffReviewerRows =
    reviewerStatus.status === "loaded"
      ? reviewerStatus.page.reviewers
      : reviewerStatus.status === "loading"
        ? (reviewerStatus.previous?.reviewers ?? null)
        : null;
  // Issue #250 D3/D4: the detected-question candidates behind the
  // Needs-deciding block's "Found in the text" list. D4 composes the route over
  // the DocStore read. NOT gated on capability: it is a read, and a viewer who cannot
  // track one still benefits from seeing what the document leaves open.
  //
  // `revision` is the document's versionId alone, which covers every moment
  // the answer can move: first load, a marker op adopting the daemon's
  // canonical content, and a Track — which IS a marker op, so it needs no
  // trigger of its own. Any failure (501 on a host without the route, 404,
  // transport) degrades to `unavailable` and the list simply does not render;
  // the TRACKED half of the block comes from the markers in hand and is
  // unaffected.
  const docQuestions = useDocQuestions({
    request: props.request,
    ws: state.status === "loaded" ? state.ws : null,
    path: state.status === "loaded" ? state.path : null,
    revision: state.status === "loaded" ? state.versionId : "",
    enabled: state.status === "loaded" && supportsMarkers(docFormatForPath(state.path)),
  });
  const dismissedCandidates = useDismissedCandidates();

  // Who may be ASKED to sign off. Humans only, and agents are dropped
  // explicitly rather than by using a narrower list by accident: approving is
  // a human act (ADR-016 §1), so asking an agent to sign off would create an
  // obligation nothing can honestly discharge.
  //
  // ONE const, two call sites — the toolbar's picker and the Comments panel's
  // ask composer. Exactly the argument `isHeaderOnlyMarker` makes for itself:
  // two hand-written copies of the same filter is how the two rosters end up
  // disagreeing about who can be asked.
  const signoffCandidates = useMemo(
    () => signoffCandidatesFor(humanParticipants, []),
    [humanParticipants]
  );

  return {
    humanParticipants,
    rosterPartial,
    rosterAvailable,
    reviewerStatus,
    signoffReviewerRows,
    docQuestions,
    dismissedCandidates,
    participants: humanParticipants,
    signoffCandidates,
  };
}
