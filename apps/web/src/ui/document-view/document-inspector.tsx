import type { ComponentProps, ContextType, Dispatch, ReactNode, SetStateAction } from "react";
import type { Annotation, MarkerRequirement, PrincipalRef } from "@draftmesh/contracts";
import type { DaemonRequest } from "../../connection/connection-store";
import type { ApprovalDecision, ApprovalOpState } from "../../workspaces/approval-op-store";
import {
  historyIsComplete,
  ordinalVersions,
  type DocHistoryState,
  type DocHistoryStore,
} from "../../workspaces/doc-history-store";
import type { DocReadState, DocReadStore } from "../../workspaces/doc-read-store";
import type { SaveTrigger } from "../../workspaces/doc-save-store";
import type { CurrentPrincipal } from "../../workspaces/identity-store";
import {
  currentQuestionsPage,
  type DismissedCandidates,
  type DocQuestionsState,
  type QuestionCandidate,
} from "../../workspaces/questions-store";
import type { useReviewerStatus } from "../../workspaces/reviewer-status";
import { signoffDraftKey } from "../../workspaces/signoff-draft-memory";
import { pendingGranteesFrom, unknownAccountIdsFrom } from "../../workspaces/signoff-identity";
import type { signoffCandidatesFor } from "../../workspaces/signoff-identity";
import {
  signoffRequestStateForDoc,
  type SignoffRequestOpState,
  type SignoffRequestOpStore,
} from "../../workspaces/signoff-request-op-store";
import type { UseCommentsViewResult } from "../../workspaces/use-comments-view";
import type { useParticipantsAndGroups } from "../../workspaces/use-participants";
import { AnnotationChip, ResolvedThreadRow, questionAnswer } from "../annotation-chip";
import { COMMENT_HOW_TO_BUTTON_ONLY, threadFilterEmptyCopy } from "../comments-empty-copy";
import type { ThreadFilter } from "../comments-filters";
import { CommentsLayoutMenu } from "../comments-view-toggle";
import { HistoryPanel } from "../history-panel";
import { Inspector } from "../inspector";
import { DocLinkContext, DocRefContext, type DocRefContextValue } from "../markdown-view";
import { NeedsDeciding } from "../needs-deciding";
import { ReviewerStatusStrip } from "../reviewer-status-strip";
import { SignoffAsks } from "../signoff-asks";
import type { SignoffPin, seeChangesTarget } from "../signoff-compare";
import { ThreadFilterChip } from "./banners";
import { openHelpTopic } from "../help-link";
import { policyRequirementLines, usePolicyRequirements } from "./use-policy-requirements";
import type { deriveThreadView } from "./derive-thread-view";
import type { useDocumentCommands } from "./use-document-commands";
import type { useVersionPreview } from "./use-version-compare";

/**
 * The inspector rail of `DocumentView`'s `loaded` render (the Comments,
 * sign-off asks and History tabs), moved verbatim (#1407
 * Phase 3). Module-level and hook-free: no state, no effects, everything as
 * props. It is rendered inside the `loaded` case where the JSX sat, so it
 * still remounts on a workspace or path change. `renderPanelChip` and
 * `chipStableHandlers` arrive by identity (AnnotationChip is memoized).
 */
export function DocumentInspector({
  props,
  state,
  ws,
  path,
  degradedCount,
  inspectorOpen,
  inspectorTabs,
  clampedInspectorTab,
  showInspectorTab,
  askComposerNonce,
  commentsExpanded,
  historyExpanded,
  previewContent,
  setPreviewContent,
  setApprovedPreviewOpen,
  approvedPreviewGenRef,
  setViewingLatest,
  setCombineOpen,
  loadSignoffVersionContent,
  loadSignoffCurrentRead,
  docSupportsMarkers,
  isHtmlDoc,
  docLinkNavigation,
  docRefContext,
  threadFilterCounts,
  threadFilter,
  visibleOpenSignoffAsks,
  visibleOpenQuestions,
  questionCandidates,
  validMarkers,
  displayedThreads,
  orphanedMarkersForSection,
  asksInThisFilter,
  resolvedThreads,
  openSignoffAsks,
  chooseThreadFilter,
  commentsView,
  paneWideEnough,
  commentsPanelId,
  historyPanelId,
  signoffCandidates,
  approvalOpState,
  canDecide,
  canApproveByCapability,
  roleAdmittedRead,
  canEditByCapability,
  canCommentByCapability,
  rosterPartial,
  signoffReviewerRows,
  headerContentHash,
  historyState,
  submitSignoffDecision,
  headerSeeChangesTarget,
  signoffRequestState,
  flushNow,
  reviewerStatus,
  docQuestions,
  renderPanelChip,
  annotatingDisabled,
  handleTrackQuestion,
  dismissedCandidates,
  commentShortcut,
  chipStableHandlers,
  participants,
  isMarkerBusy,
  markerRefusal,
  resolvedOpen,
  setResolvedOpen,
  expandedResolvedId,
  setExpandedResolvedId,
  panelNow,
  handleReopen,
  docHistoryStore,
  dirty,
  request,
  lastSaved,
  docReadStore,
}: {
  props: {
    currentPrincipal?: CurrentPrincipal | null;
    signoffRequestOpStore: SignoffRequestOpStore;
    verifiedAccount?: boolean;
  };
  state: Extract<DocReadState, { status: "loaded" }>;
  ws: string;
  path: string;
  degradedCount: number;
  inspectorOpen: boolean;
  inspectorTabs: ReturnType<typeof useDocumentCommands>["inspectorTabs"];
  clampedInspectorTab: ReturnType<typeof useDocumentCommands>["clampedInspectorTab"];
  showInspectorTab: ReturnType<typeof useDocumentCommands>["showInspectorTab"];
  askComposerNonce: ReturnType<typeof useDocumentCommands>["askComposerNonce"];
  commentsExpanded: ReturnType<typeof useDocumentCommands>["commentsExpanded"];
  historyExpanded: ReturnType<typeof useDocumentCommands>["historyExpanded"];
  previewContent: ReturnType<typeof useVersionPreview>["previewContent"];
  setPreviewContent: ReturnType<typeof useVersionPreview>["setPreviewContent"];
  setApprovedPreviewOpen: ReturnType<typeof useVersionPreview>["setApprovedPreviewOpen"];
  approvedPreviewGenRef: ReturnType<typeof useVersionPreview>["approvedPreviewGenRef"];
  setViewingLatest: ReturnType<typeof useVersionPreview>["setViewingLatest"];
  setCombineOpen: ReturnType<typeof useVersionPreview>["setCombineOpen"];
  loadSignoffVersionContent: ReturnType<ReturnType<typeof useVersionPreview>["versionLoaders"]>["loadSignoffVersionContent"];
  loadSignoffCurrentRead: ReturnType<ReturnType<typeof useVersionPreview>["versionLoaders"]>["loadSignoffCurrentRead"];
  docSupportsMarkers: boolean;
  isHtmlDoc: boolean;
  docLinkNavigation: ContextType<typeof DocLinkContext>;
  docRefContext: DocRefContextValue;
  threadFilterCounts: ReturnType<typeof deriveThreadView>["threadFilterCounts"];
  threadFilter: ReturnType<typeof deriveThreadView>["threadFilter"];
  visibleOpenSignoffAsks: ReturnType<typeof deriveThreadView>["visibleOpenSignoffAsks"];
  visibleOpenQuestions: ReturnType<typeof deriveThreadView>["visibleOpenQuestions"];
  questionCandidates: ReturnType<typeof deriveThreadView>["questionCandidates"];
  validMarkers: ReturnType<typeof deriveThreadView>["validMarkers"];
  displayedThreads: ReturnType<typeof deriveThreadView>["displayedThreads"];
  orphanedMarkersForSection: ReturnType<typeof deriveThreadView>["orphanedMarkersForSection"];
  asksInThisFilter: ReturnType<typeof deriveThreadView>["asksInThisFilter"];
  resolvedThreads: ReturnType<typeof deriveThreadView>["resolvedThreads"];
  openSignoffAsks: ReturnType<typeof deriveThreadView>["openSignoffAsks"];
  chooseThreadFilter: (ws: string, path: string, filter: ThreadFilter) => void;
  commentsView: UseCommentsViewResult;
  paneWideEnough: boolean;
  commentsPanelId: string;
  historyPanelId: string;
  signoffCandidates: ReturnType<typeof signoffCandidatesFor>;
  approvalOpState: ApprovalOpState;
  canDecide: boolean;
  canApproveByCapability: boolean;
  roleAdmittedRead: boolean;
  canEditByCapability: boolean;
  canCommentByCapability: boolean;
  rosterPartial: ReturnType<typeof useParticipantsAndGroups>["rosterPartial"];
  signoffReviewerRows: Parameters<typeof pendingGranteesFrom>[0];
  headerContentHash: string;
  historyState: DocHistoryState;
  submitSignoffDecision: (
    decision: ApprovalDecision,
    note: string | undefined,
    pin: SignoffPin | undefined
  ) => Promise<boolean>;
  headerSeeChangesTarget: ReturnType<typeof seeChangesTarget>;
  signoffRequestState: SignoffRequestOpState;
  flushNow: (
    trigger?: SaveTrigger
  ) => Promise<{ ok: true; versionId: string; contentHash: string } | { ok: false }>;
  reviewerStatus: ReturnType<typeof useReviewerStatus>;
  docQuestions: DocQuestionsState;
  renderPanelChip: (
    m: Annotation,
    chipNumber: number | undefined,
    options?: { graceWindow?: boolean; openReplyOnMount?: boolean }
  ) => ReactNode;
  annotatingDisabled: boolean;
  handleTrackQuestion: (candidate: QuestionCandidate) => void;
  dismissedCandidates: DismissedCandidates;
  commentShortcut: string | null;
  chipStableHandlers: Required<
    Pick<
      ComponentProps<typeof AnnotationChip>,
      "onReply" | "onEditReply" | "onWithdrawReply" | "onResolve" | "onAssign"
    >
  >;
  participants: PrincipalRef[];
  isMarkerBusy: (_markerId: string) => boolean;
  markerRefusal: { markerId: string; message: string } | null;
  resolvedOpen: boolean;
  setResolvedOpen: Dispatch<SetStateAction<boolean>>;
  expandedResolvedId: string | null;
  setExpandedResolvedId: Dispatch<SetStateAction<string | null>>;
  panelNow: number;
  handleReopen: (markerId: string) => void;
  docHistoryStore: DocHistoryStore;
  dirty: boolean;
  request: DaemonRequest;
  lastSaved: string;
  docReadStore: DocReadStore;
}) {
  return (
            <Inspector
              tabs={inspectorTabs}
              activeTab={clampedInspectorTab}
              onSelectTab={showInspectorTab}
            >

          {/* WEB-011/WEB-005: the suppression hint, shown while a prior
              version is being previewed — commenting resumes on the current
              version rather than silently doing nothing.

              #406 Phase 2 hoisted it OUT of the Comments body and up to the
              rail. A preview is now only ever reachable from the History tab,
              and switching to Comments clears it (see the never-strand
              effect) — so inside the Comments body this sentence had become
              unreachable, which is the same as gone. At the top of the rail it
              sits directly under the tab row that caused it. */}
          {previewContent !== null ? (
            <p
              role="status"
              aria-live="polite"
              className="mb-2 px-1 text-xs italic text-zinc-500"
              data-dm-commenting-suppressed="history-preview"
            >
              Commenting resumes on the current version. Close the history
              preview to comment.
            </p>
          ) : null}

          {commentsExpanded && docSupportsMarkers ? (
          // The panel is a SIBLING of the <article>, so it does not inherit
          // that element's DocLinkContext. Comment bodies render markdown and
          // therefore carry links, and without this provider an internal
          // `notes/foo.md` link inside a chip would hard-navigate the browser
          // out of the app — while the identical link in the in-place margin
          // (rendered inside the article) navigated in-app. Same value, so the
          // two comment view modes behave identically.
          <DocLinkContext.Provider value={docLinkNavigation}>
          <DocRefContext.Provider value={docRefContext}>
          <div className="flex min-h-full flex-col space-y-4">
            {/* Epic #406 — the panel HEAD. The word "Comments" and its count
                pill are gone: the header's one count button already said the
                number, and the panel is the only thing in this rail. What is
                here instead is the question a reader actually arrives with —
                which of these is mine? — as a row of filter chips, with the
                layout choice demoted to a "⋯" at the right (the board's
                `.ihead`).

                A chip is drawn only when it has rows behind it (Needs you,
                Mine, Questions), because a permanently-drawn "Mine (0)" is
                exactly the chrome this phase exists to remove. Open and All
                are always drawn: they are the two that can never be empty in
                a way the reader did not cause.

                OUTSIDE the "Comments panel" region below, like the old toggle
                — the layout menu's sr-only announcer would otherwise be a
                second `role="status"` match inside a region whose empty state
                is itself a status. */}
            <div
              data-dm-comments-filters
              className="flex w-full flex-wrap items-center gap-1.5 px-1 py-1"
            >
              {threadFilterCounts.needs > 0 ? (
                <ThreadFilterChip
                  filter="needs"
                  label={`Needs you (${threadFilterCounts.needs})`}
                  active={threadFilter === "needs"}
                  onPick={() => chooseThreadFilter(ws, path, "needs")}
                />
              ) : null}
              <ThreadFilterChip
                filter="open"
                label={`Open (${threadFilterCounts.open})`}
                active={threadFilter === "open"}
                onPick={() => chooseThreadFilter(ws, path, "open")}
              />
              {threadFilterCounts.mine > 0 ? (
                <ThreadFilterChip
                  filter="mine"
                  label={`Mine (${threadFilterCounts.mine})`}
                  active={threadFilter === "mine"}
                  onPick={() => chooseThreadFilter(ws, path, "mine")}
                />
              ) : null}
              {threadFilterCounts.questions > 0 ? (
                <ThreadFilterChip
                  filter="questions"
                  label={`Questions (${threadFilterCounts.questions})`}
                  active={threadFilter === "questions"}
                  onPick={() => chooseThreadFilter(ws, path, "questions")}
                />
              ) : null}
              <ThreadFilterChip
                filter="all"
                label="All"
                active={threadFilter === "all"}
                onPick={() => chooseThreadFilter(ws, path, "all")}
              />

              {/* HTML docs: in-place is unavailable by construction (see
                  `canInPlace`), so the menu is hidden rather than offering a
                  choice with one arm permanently unavailable. */}
              {!isHtmlDoc ? (
                <CommentsLayoutMenu
                  mode={commentsView.effectiveMode}
                  onChange={commentsView.setMode}
                  disabled={!paneWideEnough}
                />
              ) : null}
            </div>

            <>
              <div id={commentsPanelId} role="region" aria-label="Comments panel" className="space-y-4">
                {/* Issue #333 (spec D2/D3): sign-off is asked and answered
                    where you comment. This sits ABOVE "Needs deciding" for the
                    same reason that block sits above the thread list — a
                    document region that needs answering belongs at the top,
                    not buried in it — and an ask outranks a question because
                    somebody is waiting on a person by name.

                    No `docSupportsMarkers` gate of its own: the whole aside is
                    already inside `commentsExpanded && docSupportsMarkers`
                    above, which is the same gate ApprovalControls carries. A
                    second copy here would be a second place for the rule to
                    drift.

                    The asks are read from `markers` directly, exactly as the
                    header reads `state.markers` — `commentPanelMarkers` has
                    already dropped them (isHeaderOnlyMarker), and it must keep
                    doing so: an approval_request in the chip list renders as
                    an inert chip with no actions, and would move every chip
                    number after it. */}
                {/* Phase 4: the policy file's rule-level requirements for this
                    document — a quiet line above the sign-off controls. */}
                <PolicyRequirementsLine request={request} ws={ws} path={path} />
                <SignoffAsks
                  // Epic #406: "Ask for sign-off…" left the header for the
                  // overflow menu and the command palette. Both bump this
                  // nonce, which opens the composer that lives here.
                  openAskNonce={askComposerNonce}
                  openRequests={visibleOpenSignoffAsks}
                  participants={signoffCandidates}
                  self={props.currentPrincipal ?? null}
                  opState={approvalOpState}
                  canDecide={canDecide}
                  // Issue #1484: the picker lists "Me" only for a grant that approves.
                  selfCanApprove={canApproveByCapability && !roleAdmittedRead}
                  // Issue #445: an auditor's card names the role, not an
                  // access request that no grant could satisfy.
                  roleAdmitted={roleAdmittedRead}
                  // Issue #471 D5: the editor half of the reassign right a
                  // card's one-click re-send is offered on (the asker's half
                  // is read off the card itself).
                  canEdit={canEditByCapability}
                  // Issue #471 D3/D5: an incomplete roster narrows the
                  // re-send to an exact full-name match.
                  rosterPartial={rosterPartial}
                  // Issue #471 D4: who this document is shared with but has
                  // no account behind yet, from the owner-gated reviewer rows
                  // the strip below renders — so a typed name that matches
                  // one is told the truth rather than "doesn't match anyone".
                  // A viewer the server does not answer gets [] and keeps the
                  // plain miss copy.
                  pendingGrantees={pendingGranteesFrom(signoffReviewerRows)}
                  // Issue #944 D5: an ask addressed to an id the host proved
                  // is no account reads "(unknown account)", from the same
                  // owner-gated rows. No rows, no label.
                  unknownAccountIds={unknownAccountIdsFrom(signoffReviewerRows)}
                  currentVersionId={state.versionId}
                  // Issue #432: the ask's staleness is judged on the prose
                  // hash, never on the version ordinal — marker writes (the
                  // ask's own included) capture versions without moving it.
                  contentHash={headerContentHash}
                  // An unsent ask outlives this panel: History can
                  // arbitrate Comments closed, which unmounts the composer.
                  // Keyed per document, so a composition never surfaces on the
                  // wrong one.
                  docKey={signoffDraftKey(ws, path)}
                  {...(historyState.status === "loaded" &&
                  historyState.ws === ws &&
                  historyState.path === path
                    ? {
                        history: {
                          versions: ordinalVersions(historyState),
                          // A budget-truncated search never reports nextCursor
                          // null; a history window (#596) does — see the helper.
                          complete: historyIsComplete(historyState),
                        },
                      }
                    : {})}
                  onDecide={(decision, note, pin) => submitSignoffDecision(decision, note, pin)}
                  seeChangesTarget={headerSeeChangesTarget}
                  loadVersionContent={loadSignoffVersionContent}
                  loadCurrentRead={loadSignoffCurrentRead}
                  // Doc-scoped, like markerOpStateForDoc: a `partial` banner
                  // re-seeds the composer for a retry, so one left over from
                  // another document would re-post its requestees here.
                  requestState={signoffRequestStateForDoc(signoffRequestState, { ws, path })}
                  // An approval_request is a marker write, rated `comment` —
                  // so a view-only grantee is offered no ask either. Spread
                  // conditionally rather than passed as `undefined`: absence
                  // is what hides the affordance, and the prop is optional
                  // under exactOptionalPropertyTypes.
                  {...(canCommentByCapability
                    ? {
                        onAsk: ({
                          requestees,
                          note,
                          dueDate,
                          requires,
                        }: {
                          requestees: PrincipalRef[];
                          note?: string;
                          dueDate?: string;
                          requires?: MarkerRequirement;
                        }) => {
                          void (async () => {
                            const settled = await flushNow();
                            if (!settled.ok) return;
                          void props.signoffRequestOpStore.submit({
                            ws,
                            path,
                            baseVersionId: settled.versionId,
                            requestees,
                            ...(note !== undefined ? { note } : {}),
                            // Issue #469: the optional due day.
                            ...(dueDate !== undefined ? { dueDate } : {}),
                            // Phase 4: "Who decides", only when chosen.
                            ...(requires !== undefined ? { requires } : {}),
                          });
                          })();
                        },
                        // Issue #471 D5: a card's one-click re-send. The same
                        // store and the same POST as the composer's ask —
                        // a new request, attributed to the viewer, which the
                        // sign-off email tap delivers — plus the cancel of
                        // the name-only one it replaces (`supersedes`). The
                        // engine refuses an `assignedTo` PATCH on a request,
                        // so re-addressing in place is not an option.
                        onResend: ({
                          markerId,
                          requestee,
                          note,
                          dueDate,
                          requires,
                        }: {
                          markerId: string;
                          requestee: PrincipalRef;
                          note?: string;
                          dueDate?: string;
                          requires?: MarkerRequirement;
                        }) => {
                          return (async () => {
                            const settled = await flushNow();
                            if (!settled.ok) return { ok: false } as const;
                            void props.signoffRequestOpStore.submit({
                              ws,
                              path,
                              baseVersionId: settled.versionId,
                              requestees: [requestee],
                              ...(note !== undefined ? { note } : {}),
                              ...(dueDate !== undefined ? { dueDate } : {}),
                              // The replacement keeps the requirement of the
                              // request it supersedes.
                              ...(requires !== undefined ? { requires } : {}),
                              supersedes: markerId,
                            });
                            return { ok: true } as const;
                          })();
                        },
                        // Issue #944 D4: a card's Cancel request — the close
                        // a re-send's retire step sends, on its own. Same
                        // gate as the re-send; the card itself narrows it to
                        // the asker or an editor. The card leaves only once
                        // the refreshed markers no longer hold it open (the
                        // adopt effect above refreshes on `succeeded`).
                        onCancel: ({ markerId }: { markerId: string }) => {
                          return (async () => {
                            const settled = await flushNow();
                            if (!settled.ok) return { ok: false } as const;
                            void props.signoffRequestOpStore.cancel({
                              ws,
                              path,
                              baseVersionId: settled.versionId,
                              markerId,
                            });
                            return { ok: true } as const;
                          })();
                        },
                      }
                    : {})}
                />

                {/* Issue #209 D3: who has actually looked at this. Rendered
                    only when the server answered (cloud host, owner) with at
                    least one reviewer; the previous rows stay up through a
                    refetch so a save elsewhere never blanks the strip.

                    Epic #406 moved it here from the doc bar, unchanged: the
                    header is one constant row now, and a strip that grows a row
                    per reviewer was the single biggest reason it was not. It
                    sits under the asks because it answers the same question
                    they do — who is being waited on, and who has answered. */}
                {(() => {
                  const reviewerPage =
                    reviewerStatus.status === "loaded"
                      ? reviewerStatus.page
                      : reviewerStatus.status === "loading"
                        ? reviewerStatus.previous
                        : null;
                  if (reviewerPage === null || reviewerPage.reviewers.length === 0) return null;
                  return (
                    <ReviewerStatusStrip
                      rows={reviewerPage.reviewers}
                      {...(historyState.status === "loaded" &&
                      historyState.ws === ws &&
                      historyState.path === path
                        ? {
                            history: {
                              versions: ordinalVersions(historyState),
                              complete: historyIsComplete(historyState),
                            },
                          }
                        : {})}
                    />
                  );
                })()}

                {/* Issue #250 D5: Needs deciding, at the TOP of the panel and
                    OUTSIDE the `effectiveMode === "list"` gate below — the
                    in-place view still renders this panel region (its chips
                    move to the CM-geometry margin, its heading and statuses do
                    not), and hiding what a document needs decided from exactly
                    the readers who chose the margin would be the wrong half to
                    drop. `renderChip` hands back the SAME chip the list below
                    renders, numbered by its ordinal THERE, so the two can
                    never disagree about which question is #3. */}
                {/* Epic #406: NOT while the "Questions" chip is selected —
                    IN LIST LAYOUT. The filtered list below is then exactly
                    this block's own list, and rendering both puts every open
                    question on screen twice: the same chip, the same number,
                    one above the other.
                    In IN-PLACE layout there is no list below — the chips are
                    in the margin — so the same suppression left the panel with
                    nothing in it at all, which is what "Questions blanks the
                    panel" was. The mode is part of the condition because the
                    duplication it prevents only exists in one of them. */}
                {threadFilter === "questions" && commentsView.effectiveMode === "list" ? null : (
                <NeedsDeciding
                  openQuestions={visibleOpenQuestions}
                  candidates={questionCandidates}
                  truncated={
                    threadFilter !== "needs" &&
                    currentQuestionsPage(docQuestions)?.truncated === true
                  }
                  /* An ORPHANED question has no place in the document and so
                     no ordinal in `validMarkers` — `indexOf` returns -1 there.
                     It must be rendered WITHOUT a chip number, never with "0":
                     a numbered chip is wired to navigate to that number's body
                     marker, and an orphan has none to navigate to. */
                  renderChip={(m) => {
                    const ordinal = validMarkers.indexOf(m);
                    /* No grace window from this block — see renderPanelChip's
                       `options.graceWindow`. */
                    return renderPanelChip(m, ordinal >= 0 ? ordinal + 1 : undefined, {
                      graceWindow: false,
                    });
                  }}
                  {...(!annotatingDisabled ? { onTrack: handleTrackQuestion } : {})}
                  onDismiss={(c) => dismissedCandidates.dismiss(path, c.id)}
                />
                )}

                {/* The list. Filtered, but numbered from the FULL open set —
                    `chipNumber` is a position in the document, which is how
                    chip→marker navigation is addressed, so it must not change
                    when a chip changes what is on screen. */}
                {commentsView.effectiveMode === "list" && displayedThreads.length > 0 ? (
                  <ul role="list" aria-label="Comments" className="space-y-3">
                    {displayedThreads.map((m) => {
                      /* A grace-window row (#406 P1) is not in `validMarkers`,
                         so `indexOf` is -1 there. It must render WITHOUT a
                         number — "Navigate to comment 0" is a button wired to
                         nothing, and the numbers behind it have already closed
                         up. Same rule, same reason, as an orphan's. */
                      const ordinal = validMarkers.indexOf(m);
                      return renderPanelChip(m, ordinal >= 0 ? ordinal + 1 : undefined);
                    })}
                  </ul>
                ) : degradedCount === 0 &&
                  orphanedMarkersForSection.length === 0 &&
                  displayedThreads.length === 0 &&
                  asksInThisFilter === 0 ? (
                  /* One line, and it answers the filter the reader is looking
                     through — "No comments yet" under a "Mine" chip would be a
                     false statement about the document. The unfiltered case
                     keeps the old sentence and its "here is how you make one"
                     half, because there really is nothing here. */
                  <p role="status" className="text-sm text-zinc-500">
                    {threadFilterEmptyCopy(
                      threadFilter,
                      validMarkers.length === 0 &&
                        resolvedThreads.length === 0 &&
                        openSignoffAsks.length === 0,
                      // #605: name the chord only where it works; an HTML
                      // doc's commenters get the button alone.
                      commentShortcut ??
                        (isHtmlDoc && canCommentByCapability ? COMMENT_HOW_TO_BUTTON_ONLY : null)
                    )}
                  </p>
                ) : null}

                {degradedCount > 0 ? (
                  <ul role="list" aria-label="Unavailable comments" className="space-y-2">
                    {Array.from({ length: degradedCount }).map((_, i) => (
                      <li
                        key={i}
                        role="note"
                        aria-label="comment unavailable"
                        className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 text-sm text-zinc-500 italic"
                      >
                        Comment unavailable
                      </li>
                    ))}
                  </ul>
                ) : null}

                {orphanedMarkersForSection.length > 0 ? (
                  <section aria-label="Orphaned comments">
                    <p className="mb-2 text-xs text-zinc-500">
                      These comments can&apos;t be placed in the current text and may need attention.
                    </p>
                    <ul role="list" className="space-y-3">
                      {orphanedMarkersForSection.map((m, index) => (
                        <AnnotationChip
                          key={`${m.id}-${index}`}
                          marker={m}
                          /* #1188 decision 6: an orphaned thread keeps Reply
                             (Answer stays gated in the chip), and the
                             viewer's own replies keep Edit / Withdraw. */
                          onReply={!annotatingDisabled ? chipStableHandlers.onReply : undefined}
                          onEditReply={!annotatingDisabled ? chipStableHandlers.onEditReply : undefined}
                          onWithdrawReply={!annotatingDisabled ? chipStableHandlers.onWithdrawReply : undefined}
                          onResolve={!annotatingDisabled ? chipStableHandlers.onResolve : undefined}
                          participants={participants}
                          /* Issue #1168: the close-right gate needs the viewer here too. */
                          self={props.currentPrincipal ?? null}
                          onAssign={!annotatingDisabled ? chipStableHandlers.onAssign : undefined}
                          /* Issue #471 D5: the editor half of the reassign right a
                             name-only assignee's one-click re-send is offered on. */
                          canEdit={canEditByCapability}
                          rosterPartial={rosterPartial}
                          busy={isMarkerBusy(m.id)}
                          refusal={
                            markerRefusal !== null && markerRefusal.markerId === m.id
                              ? markerRefusal.message
                              : null
                          }
                        />
                      ))}
                    </ul>
                  </section>
                ) : null}

                {/* Epic #406: resolved threads, and ONLY here. They are in no
                    list, no chip number, no count and no margin — a resolved
                    thread is history, and the disclosure is how you read
                    history without the live panel having to carry it. Sticky
                    at the foot of the rail (the board's `.disc`) so it is
                    reachable from any scroll position without being in the
                    way, and absent entirely at zero: an empty "Resolved (0)"
                    is the same permanent chrome the filter chips refuse.

                    A ROW, not a chip: dimmed, action-free, one line. Reopening
                    lives in the pop-out, which is the surface that carries the
                    whole thread. */}
                {resolvedThreads.length > 0 ? (
                  <div
                    data-dm-resolved-disclosure
                    className="sticky bottom-0 border-t border-zinc-200 bg-white pt-2 pb-2.5"
                  >
                    <button
                      type="button"
                      data-dm-resolved-toggle
                      aria-expanded={resolvedOpen}
                      onClick={() => setResolvedOpen((v) => !v)}
                      className="flex h-[26px] w-full items-center gap-[7px] text-xs font-semibold text-zinc-500 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                    >
                      <svg
                        viewBox="0 0 16 16"
                        className="h-4 w-4 shrink-0"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        focusable="false"
                      >
                        {resolvedOpen ? <path d="M3.5 6L8 10.5L12.5 6" /> : <path d="M6 3.5L10.5 8L6 12.5" />}
                      </svg>
                      Resolved ({resolvedThreads.length})
                    </button>
                    {resolvedOpen ? (
                      <div>
                        {resolvedThreads.map((m) =>
                          /* #1188: the answered question the reader asked to
                             reply on, expanded in place into the full chip —
                             which carries Reply, Reopen and own-reply Edit /
                             Withdraw. No grace window: it is already resolved. */
                          expandedResolvedId === m.id ? (
                            renderPanelChip(m, undefined, { graceWindow: false, openReplyOnMount: true })
                          ) : (
                          <ResolvedThreadRow
                            key={m.id}
                            marker={m}
                            now={panelNow}
                            /* #406 P1: ONE door back. The grace window only
                               covers the seconds right after a resolve; a
                               thread resolved yesterday (or by somebody else)
                               was unreachable on desktop, since the row was
                               action-free and the chip is gone. Comments and
                               questions only — a resolved suggestion was
                               ACCEPTED or REJECTED, and "reopen" is not what
                               undoes either. */
                            {...(!annotatingDisabled && (m.type === "comment" || m.type === "question")
                              ? { onReopen: handleReopen }
                              : {})}
                            /* #1188: an ANSWERED question's row offers Reply,
                               which expands it into the full chip. */
                            {...(!annotatingDisabled && questionAnswer(m) !== null
                              ? { onExpandReply: setExpandedResolvedId }
                              : {})}
                          />
                          )
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : null}

              </div>
            </>
          </div>
          </DocRefContext.Provider>
          </DocLinkContext.Provider>
          ) : null}

          {/* WEB-005/WEB-021: version-history panel — collapsed by default,
              toggled from the sticky doc bar (UI review 2026-08-08: same
              rail-removal as the comments panel above). The PANEL's own fetch
              is lazy — the bar toggle's `docHistoryStore.open` fires only on
              the collapsed→expanded transition, never on mount/doc-open (see
              the isDifferentDoc reset earlier, which force-collapses this on
              every doc switch without touching the store).

              That is no longer the only opener, though (issue #206): a document
              carrying an `approval` or open `approval_request` whose payload
              pins a versionId auto-opens the store on doc-load and pages it up
              to MAX_AUTO_HISTORY_PAGES, panel closed, so the badge can number
              its record without a reader hunting for the panel first. See the
              signoffNeedsHistory effect above; those loads are tagged
              trigger: "auto" so they stay distinguishable from panel opens. */}
          {historyExpanded ? (
          <div className="flex min-h-full flex-col">
            {/* No panel heading: the tab row says "History". */}
            <div id={historyPanelId}>
                <HistoryPanel
                  docHistoryStore={docHistoryStore}
                  ws={ws}
                  path={path}
                  dirty={dirty}
                  /* #1185 D6: Restore is an edit verb — the server refuses a
                     rollback below `edit`, so a commenter is never offered it.
                     Preview and Compare stay for every reader. */
                  canRestore={canEditByCapability}
                  request={request}
                  verifiedAccount={props.verifiedAccount ?? false}
                  /* The right-hand column of "Compare with current" — without
                     it the row offers no compare link at all (see the prop's
                     own note in history-panel.tsx).

                     SAVED bytes, deliberately, not `liveDoc`: "Current" in a
                     version diff means the document as the daemon last
                     confirmed it, and showing an unsaved draft there would
                     invite a restore decision against a side nobody else can
                     see. `dirty` (liveDoc !== lastSaved) already tells the
                     reader a draft exists and withholds the restore verb. */
                  currentContent={lastSaved}
                  onPreviewContent={(content) => {
                    setPreviewContent(content);
                    // Issue #45 T1: a panel-driven preview supersedes a
                    // badge-driven one — the panel row's deselect is now the
                    // way back, so the badge's own close control must go.
                    setApprovedPreviewOpen(false);
                    approvedPreviewGenRef.current += 1;
                    // Review iteration 1 quick-fix (a): the WEB-005 history
                    // preview and the Task 3.2 "View latest" stale-conflict
                    // overlay are mutually exclusive read-only panes — opening
                    // one must clear the other so they can never render stacked.
                    setViewingLatest(false);
                    // storage#281: and the combine view is the third of them.
                    setCombineOpen(false);
                  }}
                  onRestored={() => {
                    // onRestored() is only called when isRollbackCurrent(token) is
                    // true inside HistoryPanel — doc-switch races are already
                    // guarded there. Rebind the read store and history for this doc.
                    setPreviewContent(null);
                    setApprovedPreviewOpen(false);
                    void docReadStore.open(ws, path);
                    void docHistoryStore.open(ws, path);
                  }}
                />
            </div>
          </div>
          ) : null}

            </Inspector>
  );
}

/**
 * Phase 4 (p4-interfaces §6): "Policy: approve here need a person." — one muted
 * line per distinct action set the policy file requires a person for on this
 * document, with a "Why?" into the roles-and-policy help topic. Renders nothing when
 * there are none, or when the server has no policy route. Its own component
 * because `DocumentInspector` is hook-free.
 */
export function PolicyRequirementsLine(props: { request: DaemonRequest; ws: string; path: string }) {
  const lines = policyRequirementLines(usePolicyRequirements(props.request, props.ws, props.path));
  if (lines.length === 0) return null;
  return (
    <div data-dm-policy-requirements className="space-y-0.5 px-1">
      {lines.map((line) => (
        <p key={line} className="m-0 text-xs text-zinc-500">
          {line}{" "}
          <button
            type="button"
            onClick={() => openHelpTopic("roles-and-policy")}
            className="text-xs font-medium text-zinc-500 underline hover:text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            Why?
          </button>
        </p>
      ))}
    </div>
  );
}
