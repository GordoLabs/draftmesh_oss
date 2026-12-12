import type { ComponentProps, Dispatch, SetStateAction } from "react";
import type { Capability } from "@draftmesh/contracts";
import type { ApprovalDecision, ApprovalOpState } from "../../workspaces/approval-op-store";
import { docKicker } from "../../workspaces/doc-display-title";
import type { DocReadState } from "../../workspaces/doc-read-store";
import type { DocSaveState } from "../../workspaces/doc-save-store";
import type { CurrentPrincipal } from "../../workspaces/identity-store";
import { armSignedEdit, type SignedEditWarning } from "../../workspaces/signed-edit";
import type { MarkerOpAdoptResult } from "../../workspaces/use-marker-op-adopt";
import type { AccessPillLabel } from "../../workspaces/access-summary";
import { DocModeMenu, type DocModeOption } from "../doc-mode-menu";
import type { DocMode } from "../doc-mode-memory";
import { DocOverflowMenu } from "../doc-overflow-menu";
import { DocSignoffControls } from "../doc-signoff-controls";
import { ClockIcon, CommentIcon } from "../icons";
import type { NavTrailItem } from "../nav-stack";
import { NavTrailControls } from "../nav-trail-controls";
import { SignedEditConfirm } from "../signed-edit-confirm";
import type { SignoffPin, seeChangesTarget } from "../signoff-compare";
import { docFolderCrumbs } from "./helpers";
import type { useDocumentCommands } from "./use-document-commands";
import type { useVersionPreview } from "./use-version-compare";

/**
 * The one constant 48px header row of `DocumentView`'s `loaded` render (Back
 * and Forward, the identity block, the mode control, the sign-off controls,
 * the overflow menu and the Comments toggle), moved verbatim (#1407 Phase 3).
 * Module-level and hook-free: no state, no effects, everything as props. It
 * is rendered inside the `loaded` case where the JSX sat, so it still
 * remounts on a workspace or path change. `headerFit` arrives whole, so its
 * DOM refs (`barRef`, `backRef`, `titleRef`, `modeRef`, `modeTriggerRef`,
 * `rightRef`) keep their identity; no live editor view crosses.
 * `MODE_WORDS` and `EDIT_BLOCKED_BY_OVERLAY_REASON` are `document-view.tsx`'s
 * module constants, passed in rather than imported back from it.
 */
export function DocumentHeaderBar({
  headerFit,
  headerLevel,
  props,
  path,
  ws,
  dirty,
  saveState,
  statusText,
  showRemoteUpdateIndicator,
  headerTitle,
  markerAdopt,
  sectionAnnouncement,
  mode,
  editConfirm,
  state,
  liveEditWarning,
  setEditConfirm,
  switchMode,
  modeSuggestAvailable,
  headerModeCount,
  headerAccessLabel,
  headerAccessSourceLine,
  capabilityCeiling,
  MODE_WORDS,
  headerModeOptionList,
  setModeMenuOpen,
  pmSwitchBlocked,
  pmSwitchBlockedTitle,
  modeEditAvailable,
  canModify,
  switchPending,
  EDIT_BLOCKED_BY_OVERLAY_REASON,
  modeSourceAvailable,
  docSupportsMarkers,
  headerContentHash,
  canDecide,
  askedToDecide,
  canApproveByCapability,
  headerHistory,
  approvalOpState,
  headerDismissKey,
  openReviewNonce,
  viewApprovedFailed,
  submitSignoffDecision,
  headerSeeChangesTarget,
  loadSignoffVersionContent,
  loadSignoffCurrentRead,
  approvedPreviewGenRef,
  setViewApprovedFailed,
  fetchVersionContent,
  setPreviewContent,
  setApprovedPreviewOpen,
  setViewingLatest,
  setCombineOpen,
  overflowOpen,
  setOverflowOpen,
  headerOverflowItems,
  inspectorOpen,
  headerOpenCount,
  headerToggleInspector,
  headerToggleHistoryOnly,
}: {
  headerFit: ReturnType<typeof useDocumentCommands>["headerFit"];
  headerLevel: ReturnType<typeof useDocumentCommands>["headerLevel"];
  props: {
    currentPrincipal?: CurrentPrincipal | null;
    onBack?: () => void;
    canGoBack?: boolean;
    onForward?: () => void;
    canGoForward?: boolean;
    trail?: NavTrailItem[];
    onJumpTo?: (index: number) => void;
    onRevealFolder?: (ws: string, folderPath: string) => void;
  };
  path: string;
  ws: string;
  dirty: boolean;
  saveState: DocSaveState;
  statusText: string;
  showRemoteUpdateIndicator: boolean;
  headerTitle: string;
  markerAdopt: MarkerOpAdoptResult;
  sectionAnnouncement: string | null;
  mode: DocMode;
  editConfirm: {
    next: DocMode;
    warning: SignedEditWarning;
    then?: () => void;
  } | null;
  state: Extract<DocReadState, { status: "loaded" }>;
  liveEditWarning: SignedEditWarning | null;
  setEditConfirm: Dispatch<
    SetStateAction<{
      next: DocMode;
      warning: SignedEditWarning;
      then?: () => void;
    } | null>
  >;
  switchMode: (next: DocMode, opts?: { confirmed?: boolean; then?: () => void }) => Promise<boolean>;
  modeSuggestAvailable: boolean;
  headerModeCount: number;
  headerAccessLabel: AccessPillLabel;
  headerAccessSourceLine: string;
  capabilityCeiling: Capability | null;
  MODE_WORDS: Record<DocMode, string>;
  headerModeOptionList: DocModeOption[];
  setModeMenuOpen: ReturnType<typeof useDocumentCommands>["setModeMenuOpen"];
  pmSwitchBlocked: boolean;
  pmSwitchBlockedTitle: string | undefined;
  modeEditAvailable: boolean;
  canModify: boolean;
  switchPending: boolean;
  EDIT_BLOCKED_BY_OVERLAY_REASON: string;
  modeSourceAvailable: boolean;
  docSupportsMarkers: boolean;
  headerContentHash: string;
  canDecide: boolean;
  askedToDecide: boolean;
  canApproveByCapability: boolean;
  headerHistory: ComponentProps<typeof DocSignoffControls>["history"];
  approvalOpState: ApprovalOpState;
  headerDismissKey: ReturnType<typeof useDocumentCommands>["headerDismissKey"];
  openReviewNonce: number;
  viewApprovedFailed: ReturnType<typeof useVersionPreview>["viewApprovedFailed"];
  submitSignoffDecision: (
    decision: ApprovalDecision,
    note: string | undefined,
    pin: SignoffPin | undefined
  ) => Promise<boolean>;
  headerSeeChangesTarget: ReturnType<typeof seeChangesTarget>;
  loadSignoffVersionContent: ReturnType<ReturnType<typeof useVersionPreview>["versionLoaders"]>["loadSignoffVersionContent"];
  loadSignoffCurrentRead: ReturnType<ReturnType<typeof useVersionPreview>["versionLoaders"]>["loadSignoffCurrentRead"];
  approvedPreviewGenRef: ReturnType<typeof useVersionPreview>["approvedPreviewGenRef"];
  setViewApprovedFailed: ReturnType<typeof useVersionPreview>["setViewApprovedFailed"];
  fetchVersionContent: ReturnType<ReturnType<typeof useVersionPreview>["versionLoaders"]>["fetchVersionContent"];
  setPreviewContent: ReturnType<typeof useVersionPreview>["setPreviewContent"];
  setApprovedPreviewOpen: ReturnType<typeof useVersionPreview>["setApprovedPreviewOpen"];
  setViewingLatest: ReturnType<typeof useVersionPreview>["setViewingLatest"];
  setCombineOpen: ReturnType<typeof useVersionPreview>["setCombineOpen"];
  overflowOpen: boolean;
  setOverflowOpen: Dispatch<SetStateAction<boolean>>;
  headerOverflowItems: ReturnType<typeof useDocumentCommands>["headerOverflowItems"];
  inspectorOpen: boolean;
  headerOpenCount: number;
  headerToggleInspector: ReturnType<typeof useDocumentCommands>["headerToggleInspector"];
  headerToggleHistoryOnly: ReturnType<typeof useDocumentCommands>["headerToggleHistoryOnly"];
}) {
  return (
            <div
              ref={headerFit.barRef}
              data-dm-doc-bar
              data-dm-header-level={headerLevel}
              className="sticky top-0 z-30 flex h-12 items-center gap-3 border-b border-zinc-200 bg-white pl-4 pr-3"
            >
              {/* #883: Back, its trail caret and Forward — one measured
                  cluster (headerFit.backRef rides its wrapper). */}
              <NavTrailControls
                backRef={headerFit.backRef}
                canGoBack={props.canGoBack === true}
                {...(props.onBack !== undefined ? { onBack: props.onBack } : {})}
                canGoForward={props.canGoForward === true}
                {...(props.onForward !== undefined ? { onForward: props.onForward } : {})}
                trail={props.trail ?? []}
                {...(props.onJumpTo !== undefined ? { onJumpTo: props.onJumpTo } : {})}
              />

              {/* LEFT — identity: a two-line stack inside one 48px row.
                  Crumb line (12px) carries the folder trail plus the quiet
                  status text; title line (15px semibold) carries the
                  document's first heading. */}
              {/* `min-w-0` WITHOUT `flex-1`, exactly as the board has it
                  (`.dh .id{min-width:0}`). Growing this block would swallow the
                  row's free space, and the centre's `mx-auto` — which centres
                  by distributing whatever is left — would resolve to zero and
                  shove the mode control against the right cluster. It still
                  shrinks (default `flex-shrink`), which is what makes a long
                  title clip rather than push a control off the end. */}
              <div
                data-dm-doc-title
                className="-my-[5px] flex min-w-0 flex-col justify-center overflow-hidden py-[5px]"
              >
                {/* Issue #312's breadcrumb, unchanged in semantics: with
                    `onRevealFolder` each ancestor segment is a button that
                    reveals that folder in Files and leaves the document open;
                    without it the trail is the board's inert "requirements /"
                    kicker rather than the raw path.

                    The save status and the remote-update indicator ride this
                    line as quiet text. They were controls' neighbours on a
                    toolbar row; they are information, not actions, and this is
                    where information about the open document belongs. */}
                <p
                  className="-my-[5px] flex items-baseline gap-2 truncate py-[5px] text-[12px] leading-[14px] text-zinc-500"
                  title={path}
                >
                  {path.includes("/") ? (
                    <span className="-my-[5px] truncate py-[5px]">
                      {props.onRevealFolder === undefined ? (
                        docKicker(path)
                      ) : (
                        <>
                          {docFolderCrumbs(path).map((crumb) => (
                            <span key={crumb.folderPath} className="whitespace-nowrap">
                              <button
                                type="button"
                                data-dm-breadcrumb-folder={crumb.folderPath}
                                aria-label={`Show folder ${crumb.folderPath} in Files`}
                                onClick={() => props.onRevealFolder?.(ws, crumb.folderPath)}
                                className="dm-hit-target rounded underline-offset-2 hover:text-zinc-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                              >
                                {crumb.label}
                              </button>
                              <span aria-hidden="true" className="px-[2px] text-zinc-300">
                                /
                              </span>
                            </span>
                          ))}
                        </>
                      )}
                    </span>
                  ) : null}
                  <span
                    role="status"
                    aria-live="polite"
                    title={dirty && saveState.status !== "failed" && saveState.status !== "stale"
                      ? "Saves automatically within a minute and when you leave. Cmd-S saves now."
                      : undefined}
                    className="flex-none whitespace-nowrap italic text-zinc-400"
                  >
                    {statusText}
                  </span>
                  {/* PULL-002: dismissed-banner indicator — same family as the
                      save status beside it. Clears itself when the deferred
                      refresh runs (editor goes clean). */}
                  {showRemoteUpdateIndicator ? (
                    <span
                      role="status"
                      aria-live="polite"
                      className="flex-none whitespace-nowrap italic text-blue-700"
                      data-dm-remote-update-indicator
                    >
                      Updated in the cloud
                    </span>
                  ) : null}
                </p>

                <p
                  ref={headerFit.titleRef}
                  className="truncate text-[15px] font-semibold leading-[18px] text-zinc-900"
                >
                  {headerTitle}
                </p>

                {/* Review iteration 1 (silent-failure-hunter HIGH): announce
                    success only once the daemon's canonical content has
                    actually been adopted into the buffer (`justAdoptedOpKind`),
                    not on bare op-success — a "Comment added" announcement that
                    fires before the comment is visible in the buffer is exactly
                    the false-success signal that fix eliminated. `sr-only` is
                    absolutely positioned, so neither region costs the row a
                    pixel of height. */}
                <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                  {markerAdopt.justAdoptedOpKind === "add"
                    ? "Comment added"
                    : markerAdopt.justAdoptedOpKind === "addSuggestion"
                      ? "Suggestion added"
                      : markerAdopt.justAdoptedOpKind === "addQuestion"
                        ? "Question added"
                        : markerAdopt.justAdoptedOpKind === "reply"
                          ? "Reply added"
                          : markerAdopt.justAdoptedOpKind === "editReply"
                            ? "Reply updated"
                          : markerAdopt.justAdoptedOpKind === "withdrawReply"
                            ? "Reply removed"
                          : markerAdopt.justAdoptedOpKind === "answer"
                            ? "Question answered"
                            : markerAdopt.justAdoptedOpKind === "resolve"
                              ? "Comment resolved"
                              : markerAdopt.justAdoptedOpKind === "reopen"
                                ? "Question reopened"
                                : markerAdopt.justAdoptedOpKind === "assign"
                                  ? "Assignment saved."
                                  : markerAdopt.justAdoptedOpKind === "liftRequirement"
                                    ? "Requirement removed"
                                  : markerAdopt.justAdoptedOpKind === "accept"
                                    ? "Suggestion accepted"
                                    : markerAdopt.justAdoptedOpKind === "reject"
                                      ? "Suggestion rejected"
                                      : markerAdopt.justAdoptedOpKind === "suggestionNote"
                                        ? "Note saved"
                                        : ""}
                </span>

                {/* Section deep-link: announce the revealed section for
                    screen-reader users, since the visual cue is a scroll +
                    transient highlight (see revealSection above). */}
                <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                  {sectionAnnouncement !== null ? `Scrolled to ${sectionAnnouncement}` : ""}
                </span>
              </div>

              {/* CENTRE — the document mode.
                  `data-dm-mode-indicator` sits on the CONTAINER, present in
                  both branches, so a document that offers a single mode still
                  reports which one it is in. The `role="group"` label belongs
                  to the segmented control only — there is no group when there
                  is nothing to choose between.

                  #759: the container stays at EVERY fold level. L0 draws the
                  segments, L2/L3 the one-button menu, L4 only the current
                  mode's word (the switcher itself is in `⋯`). */}
              <div
                ref={headerFit.modeRef}
                className="relative mx-auto flex flex-none items-center"
                data-dm-mode-indicator={mode}
              >
                {editConfirm !== null && state.status === "loaded" && liveEditWarning !== null ? (
                  <SignedEditConfirm
                    /* Recomputed each render: a refresh that withdraws or
                       stales the approval must not leave stale names up. */
                    warning={liveEditWarning}
                    onEditAnyway={() => {
                      armSignedEdit(state.ws, state.path);
                      const { next, then } = editConfirm;
                      setEditConfirm(null);
                      // #1461 U5.3: `then` runs once the switch has landed
                      // (a D6 switch saves first), never on a refusal.
                      void switchMode(next, { confirmed: true, ...(then !== undefined ? { then } : {}) });
                    }}
                    onSuggestInstead={
                      modeSuggestAvailable
                        ? () => {
                            setEditConfirm(null);
                            void switchMode("suggest");
                          }
                        : undefined
                    }
                    onCancel={() => setEditConfirm(null)}
                  />
                ) : null}
                {headerModeCount < 2 ? (
                  // Nothing to choose between: the header says what the reader
                  // can do here, as plain text. Where it came from rides on
                  // `title`, as on the mode segments below.
                  <span
                    data-dm-mode-static
                    title={headerAccessSourceLine}
                    className="whitespace-nowrap px-2 text-[13px] font-medium text-zinc-600"
                  >
                    {headerAccessLabel}
                  </span>
                ) : headerLevel === 4 ? (
                  <span data-dm-mode-current className="whitespace-nowrap text-xs text-zinc-500">
                    {MODE_WORDS[mode]}
                  </span>
                ) : headerLevel >= 2 ? (
                  <DocModeMenu
                    mode={mode}
                    options={headerModeOptionList}
                    open={headerFit.modeMenuOpen}
                    onOpenChange={setModeMenuOpen}
                    onSelect={switchMode}
                    triggerRef={headerFit.modeTriggerRef}
                  />
                ) : (
                  <div
                    role="group"
                    aria-label="Document mode"
                    className="flex items-center gap-0.5 rounded-lg bg-zinc-100 p-0.5"
                    {...(capabilityCeiling !== null ? { title: headerAccessSourceLine } : {})}
                  >
                    <button
                      type="button"
                      aria-pressed={mode === "view"}
                      aria-disabled={pmSwitchBlocked}
                      disabled={pmSwitchBlocked}
                      title={pmSwitchBlockedTitle}
                      onClick={() => switchMode("view")}
                      className={
                        "h-[26px] whitespace-nowrap rounded-md px-3 text-[13px] transition-colors " +
                        (mode === "view"
                          ? "dm-seg-active font-semibold"
                          : "font-medium text-zinc-600 hover:bg-zinc-200 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent")
                      }
                    >
                      Read
                    </button>
                    {modeSuggestAvailable ? (
                      <button
                        type="button"
                        aria-pressed={mode === "suggest"}
                        aria-disabled={pmSwitchBlocked}
                        disabled={pmSwitchBlocked}
                        title={pmSwitchBlockedTitle}
                        onClick={() => switchMode("suggest")}
                        className={
                          "h-[26px] whitespace-nowrap rounded-md px-3 text-[13px] transition-colors " +
                          (mode === "suggest"
                            ? "dm-seg-active font-semibold"
                            : "font-medium text-zinc-600 hover:bg-zinc-200 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent")
                        }
                      >
                        Suggest
                      </button>
                    ) : null}
                    {/* STORY-007: mounts the live PM editor. Disabled while a
                        read-only overlay stands in for the live buffer
                        (`canModify` — a version preview or the stale "View
                        latest" pane has no live buffer to hand PM). A DIFFERENT
                        condition from `pmSwitchBlocked` above, which blocks
                        LEAVING a PM mode; both have to survive. */}
                    {modeEditAvailable ? (
                      <button
                        type="button"
                        aria-pressed={mode === "edit"}
                        aria-disabled={!canModify || switchPending}
                        disabled={!canModify || switchPending}
                        title={canModify ? undefined : EDIT_BLOCKED_BY_OVERLAY_REASON}
                        onClick={() => switchMode("edit")}
                        className={
                          "h-[26px] whitespace-nowrap rounded-md px-3 text-[13px] transition-colors " +
                          (mode === "edit"
                            ? "dm-seg-active font-semibold"
                            : "font-medium text-zinc-600 hover:bg-zinc-200 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent")
                        }
                      >
                        Edit
                      </button>
                    ) : null}
                    {modeSourceAvailable ? (
                      <button
                        type="button"
                        aria-pressed={mode === "code"}
                        aria-disabled={pmSwitchBlocked}
                        disabled={pmSwitchBlocked}
                        title={pmSwitchBlockedTitle}
                        onClick={() => switchMode("code")}
                        className={
                          "h-[26px] whitespace-nowrap rounded-md px-3 text-[13px] transition-colors " +
                          (mode === "code"
                            ? "dm-seg-active font-semibold"
                            : "font-medium text-zinc-600 hover:bg-zinc-200 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent")
                        }
                      >
                        Source
                      </button>
                    ) : null}
                  </div>
                )}
              </div>

              {/* RIGHT — the cluster. `flex-none`: it never gives up width, so
                  a long title clips instead of squeezing a control to nothing. */}
              <div
                ref={headerFit.rightRef}
                data-dm-doc-bar-right
                className="flex flex-none items-center gap-2"
              >
                {/* Sign-off is a marker write (an `approval` marker pinned to a
                    content hash), so it follows the same `supportsMarkers` gate
                    as comments: a JSON data store is not something you approve.
                    Inside, the phase's actual rule — a decision control is
                    drawn on DEMAND, never on permission. */}
                {docSupportsMarkers ? (
                  <DocSignoffControls
                    /* #759 L3: the chip folds to a per-kind icon. Same
                       component, never remounted — its popover and the Review
                       note survive the fold. */
                    compact={headerLevel >= 3}
                    markers={state.markers}
                    contentHash={headerContentHash}
                    self={props.currentPrincipal ?? null}
                    canDecide={canDecide}
                    askedToDecide={askedToDecide}
                    admittedAsAddressee={!canApproveByCapability && askedToDecide}
                    history={headerHistory}
                    currentVersionId={state.versionId}
                    opState={approvalOpState}
                    mode={mode}
                    dismissKey={headerDismissKey}
                    openReviewNonce={openReviewNonce}
                    viewVersionFailed={viewApprovedFailed}
                    {...(state.externalDeciders !== undefined
                      ? { externalDeciders: state.externalDeciders }
                      : {})}
                    /* No `onNeedHistory`: the ordinal prefetch already has
                       exactly one owner — the `signoffNeedsHistory` effect
                       above, which opens the store with `trigger: "auto"` and
                       pages to MAX_AUTO_HISTORY_PAGES. Wiring the chip's own
                       request here added a SECOND page-1 restart on top of
                       that walk, which both spent an extra request past the
                       cap and counted as a reader opening version history. */
                    onDecide={(decision, note, pin) => submitSignoffDecision(decision, note, pin)}
                    seeChangesTarget={headerSeeChangesTarget}
                    loadVersionContent={loadSignoffVersionContent}
                    loadCurrentRead={loadSignoffCurrentRead}
                    onViewApprovedVersion={(versionId) => {
                      // Same read-only overlay as a history-row preview — the
                      // opaque versionId rides in the query param only, never
                      // the DOM. Mutually exclusive with the stale-conflict
                      // "View latest" pane and with the combine view. Guarded
                      // by the PREVIEW's own counter, bumped per click.
                      ++approvedPreviewGenRef.current;
                      setViewApprovedFailed(false);
                      void (async () => {
                        const loaded = await fetchVersionContent(approvedPreviewGenRef, versionId);
                        if (loaded.status === "dropped") return;
                        if (loaded.status === "failed") {
                          setViewApprovedFailed(true);
                          return;
                        }
                        setPreviewContent(loaded.value);
                        setApprovedPreviewOpen(true);
                        setViewingLatest(false);
                        setCombineOpen(false);
                      })();
                    }}
                  />
                ) : null}

                <DocOverflowMenu
                  open={overflowOpen}
                  onOpenChange={setOverflowOpen}
                  items={headerOverflowItems}
                />

                {/* The ONE count, and — since Phase 2 — the ONE right-rail
                    control. `openThreadCount` (open threads plus open sign-off
                    asks) so a document whose comments were all resolved reads
                    as the finished thing it is.

                    JSON docs carry no markers, so the button is absent there.
                    History is still reachable on such a document: it is a TAB
                    now, and the palette's "Version history" opens the rail on
                    it — the two icon buttons that used to sit here (Agents,
                    History) are gone, which is the whole point of the fold.

                    `aria-pressed`/`aria-expanded` report the RAIL, not the
                    Comments tab: the button closes whatever is showing. */}
                {docSupportsMarkers ? (
                  <button
                    type="button"
                    data-dm-comments-toggle
                    aria-pressed={inspectorOpen}
                    aria-expanded={inspectorOpen}
                    aria-controls="inspector"
                    aria-label={`Comments, ${headerOpenCount} open`}
                    onClick={headerToggleInspector}
                    className={
                      "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-sm font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2 " +
                      (inspectorOpen
                        ? "border-zinc-400 bg-zinc-200 text-zinc-900"
                        : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50")
                    }
                  >
                    <CommentIcon className="h-4 w-4" />
                    <span aria-hidden="true" className="tabular-nums">
                      {headerOpenCount > 99 ? "99+" : headerOpenCount}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-dm-inspector-toggle
                    aria-pressed={inspectorOpen}
                    aria-expanded={inspectorOpen}
                    aria-controls="inspector"
                    aria-label="Version history"
                    onClick={headerToggleHistoryOnly}
                    className={
                      "inline-flex h-8 w-8 items-center justify-center rounded-lg border focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2 " +
                      (inspectorOpen
                        ? "border-zinc-400 bg-zinc-200 text-zinc-900"
                        : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50")
                    }
                  >
                    <ClockIcon className="h-4 w-4" />
                  </button>
                )}

              </div>
            </div>
  );
}
