import type { Dispatch, JSX, ReactNode, RefObject, SetStateAction } from "react";
import type { Annotation, DocFormat } from "@draftmesh/contracts";
import type { DocumentLiveState } from "../../connection/document-event-subscription-store";
import type { DocReadState, DocReadStore } from "../../workspaces/doc-read-store";
import { forgetEditRecovery, type EditRecovery } from "../../workspaces/edit-recovery";
import type { MarkerOpState, MarkerOpStore } from "../../workspaces/marker-op-store";
import type { RemoteUpdateStore } from "../../workspaces/remote-update-store";
import type { MarkerOpAdoptResult } from "../../workspaces/use-marker-op-adopt";
import { isReplyGoneFailure } from "../../workspaces/approval-failure-message";
import type { CodeSuggestPayload } from "../../editor/pm/pm-selection-anchor";
import { CommentComposer } from "../comment-composer";
import { SuggestionComposer } from "../suggestion-composer";
import { SuggestionActionMenu } from "../suggestion-action-menu";
import { ReadOnlyDocumentContent, VersionPreviewOverlay } from "../history-panel";
import {
  MarkerAdoptFailureBanner,
  MarkerFailureBanner,
  MarkerStaleBanner,
  PmSerializeFailureBanner,
} from "./banners";
import { downloadRecovery } from "./helpers";
import type { threadHandlers } from "./thread-handlers";
import type { useRevealNotices } from "./use-deep-link-reveal";
import type { useDocExport } from "./use-doc-export";
import type { useHeaderModel } from "./use-header-model";
import type { useDocPeople } from "./use-doc-people";
import type { useComposerState } from "./use-panel-state";
import type { useProseInteraction } from "./use-prose-interaction";
import type { useRemoteUpdateDeferral } from "./use-remote-update-deferral";
import type { useLatestAndCombine, useVersionPreview } from "./use-version-compare";

type ThreadHandlers = ReturnType<typeof threadHandlers>;

/**
 * The notice stack under `DocumentView`'s header bar (export error, the
 * composer's top slot, the adopt / serialize /
 * recovery / deep-link / copy-link / marker-op / remote-update / live-state
 * notices), moved verbatim (#1407 Phase 3) into a hook-free component that
 * returns a fragment: no wrapper element, the same DOM and sibling order.
 * The 412 banner and the save-failure banner stay inline after it.
 */
export function DocumentNotices({
  props,
  state,
  ws,
  path,
  exportError,
  composing,
  composerCard,
  markerAdopt,
  pmSerializeFailed,
  pmMounted,
  divergedRecovery,
  recoveryKey,
  setDivergedRecovery,
  sectionNotFound,
  setSectionNotFound,
  markerNotice,
  setMarkerNotice,
  copyLinkMessage,
  copyLinkFallbackUrl,
  copyLinkTarget,
  setCopyLinkFallbackUrl,
  markerOpState,
  markerOpStore,
  baseRef,
  refusalOnCard,
  docReadStore,
  markerRefusal,
  showRemoteUpdateBanner,
  handleRemoteUpdate,
  remoteUpdateStore,
  dirty,
}: {
  props: { documentLiveState?: DocumentLiveState; onRefreshDocumentLive?: () => void };
  state: Extract<DocReadState, { status: "loaded" }>;
  ws: string;
  path: string;
  exportError: ReturnType<typeof useDocExport>["exportError"];
  composing: ReturnType<typeof useComposerState>["composing"];
  composerCard: ReactNode;
  markerAdopt: MarkerOpAdoptResult;
  pmSerializeFailed: boolean;
  pmMounted: boolean;
  divergedRecovery: EditRecovery | null;
  recoveryKey: string | null;
  setDivergedRecovery: Dispatch<SetStateAction<EditRecovery | null>>;
  sectionNotFound: ReturnType<typeof useRevealNotices>["sectionNotFound"];
  setSectionNotFound: ReturnType<typeof useRevealNotices>["setSectionNotFound"];
  markerNotice: ReturnType<typeof useRevealNotices>["markerNotice"];
  setMarkerNotice: ReturnType<typeof useRevealNotices>["setMarkerNotice"];
  copyLinkMessage: ReturnType<typeof useRevealNotices>["copyLinkMessage"];
  copyLinkFallbackUrl: ReturnType<typeof useRevealNotices>["copyLinkFallbackUrl"];
  copyLinkTarget: ReturnType<typeof useRevealNotices>["copyLinkTarget"];
  setCopyLinkFallbackUrl: ReturnType<typeof useRevealNotices>["setCopyLinkFallbackUrl"];
  markerOpState: MarkerOpState;
  markerOpStore: MarkerOpStore;
  baseRef: RefObject<string>;
  refusalOnCard: boolean;
  docReadStore: DocReadStore;
  markerRefusal: { markerId: string; message: string } | null;
  showRemoteUpdateBanner: boolean;
  handleRemoteUpdate: ReturnType<typeof useRemoteUpdateDeferral>["handleRemoteUpdate"];
  remoteUpdateStore: RemoteUpdateStore;
  dirty: boolean;
}): JSX.Element {
      // e0ad732ea2de: re-submit against the op's OWN ws/path, never the
      // current render's. The doc-scope guard on `markerOpState` already
      // guarantees they are equal here; binding to the op keeps that true by
      // construction if a future route ever renders a banner cross-doc.
      function handleMarkerStaleRetry(): void {
        if (markerOpState.status !== "stale") return;
        void markerOpStore.submit(
          markerOpState.ws,
          markerOpState.path,
          markerOpState.op,
          baseRef.current
        );
      }

      // #1188: a reply already removed elsewhere offers the same Reload.
      const markerFailureIs404 =
        markerOpState.status === "failed" &&
        markerOpState.failure.kind === "envelope" &&
        (markerOpState.failure.envelope.code === "not_found" || isReplyGoneFailure(markerOpState.failure));

  return (
    <>
            {/* The export error keeps its voice but loses its place in the
                header: the row is a constant height and an alert that appears
                inside it would push a control off the end. It sits under the
                bar, where a failed download reads as a consequence of the menu
                row that was just pressed. */}
            {exportError !== null ? (
              <div className="px-4 pt-2">
                <span role="alert" data-dm-export-error className="text-sm text-red-600">
                  {exportError}
                </span>
              </div>
            ) : null}

            {/* The composer floats beside its selection or block button when
                geometry is available; this top slot is the fallback only when
                there is no usable prose-relative position. */}
            {composing !== null && composing.pos == null ? composerCard : null}

            {markerAdopt.adoptState.status === "failed" ? (
              <MarkerAdoptFailureBanner op={markerAdopt.adoptState.op} onRetry={markerAdopt.retry} />
            ) : null}

            {pmSerializeFailed && pmMounted ? <PmSerializeFailureBanner /> : null}
            {divergedRecovery !== null ? (
              <div role="alert" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-zinc-800">
                <p>{divergedRecovery.pendingSuggestions?.length
                  ? "Your pending suggestions from before the reload are available to download. Check whether they were saved before proposing them again."
                  : "Your unsaved edit from before the reload is available. This document has changed, so review your edit before applying it."}</p>
                <button type="button" className="mr-3 underline" onClick={() => {
                  downloadRecovery(state.path, divergedRecovery);
                }}>Download unsaved edit</button>
                <button type="button" className="underline" onClick={() => {
                  if (recoveryKey !== null) forgetEditRecovery(recoveryKey);
                  setDivergedRecovery(null);
                }}>Discard unsaved edit</button>
              </div>
            ) : null}

            {/* Section deep-link: the fragment didn't resolve against the
                current document (renamed/deleted heading) — non-blocking,
                never an error screen; the doc stays open at the top. */}
            {sectionNotFound ? (
              <div
                role="status"
                aria-live="polite"
                className="mt-3 flex items-start justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm text-zinc-700"
                data-dm-section-not-found
              >
                <p>This link points to a section that no longer exists in this document.</p>
                <button
                  type="button"
                  onClick={() => setSectionNotFound(false)}
                  aria-label="Dismiss"
                  className="text-xs font-medium text-zinc-500 hover:text-zinc-700"
                >
                  Dismiss
                </button>
              </div>
            ) : null}

            {/* Comment deep-link: the `&marker=` id didn't land on a chip.
                Same non-blocking treatment as the section notice above (the
                doc stays open), with its own copy — saying "section" here
                would be a lie, and so would saying "no longer in this
                document" about a comment still visible in the Orphaned
                section three inches below. */}
            {markerNotice !== null ? (
              <div
                role="status"
                aria-live="polite"
                className="mt-3 flex items-start justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm text-zinc-700"
                data-dm-marker-notice={markerNotice}
              >
                <p>
                  {markerNotice === "unanchored"
                    ? "This link points to a comment whose text has since changed — it's listed under “Orphaned comments”."
                    : markerNotice === "resolved"
                      ? "This link points to a comment that has been resolved — it’s listed under “Resolved”."
                    : markerNotice === "ask"
                      ? "This link points to a sign-off request, shown with the comments."
                      : markerNotice === "header"
                        ? "This link points to a sign-off, shown at the top of this document."
                        : "This link points to a comment that is no longer in this document."}
                </p>
                <button
                  type="button"
                  onClick={() => setMarkerNotice(null)}
                  aria-label="Dismiss"
                  className="text-xs font-medium text-zinc-500 hover:text-zinc-700"
                >
                  Dismiss
                </button>
              </div>
            ) : null}

            {/* "Copy link to section" confirmation — deliberately independent
                of ReadSelectionMenu's lifetime (see handleCopySectionLink's
                doc comment): auto-clears after 3s, matching
                form-reply-dialog.tsx's "Copied to clipboard!" timing. */}
            {copyLinkMessage !== null ? (
              <p role="status" aria-live="polite" className="mt-3 text-xs text-zinc-600" data-dm-copy-link-status>
                {copyLinkMessage}
              </p>
            ) : null}

            {/* Clipboard API unavailable/denied — surface the URL for manual
                copy rather than failing silently. No textarea already
                exists here (unlike form-reply-dialog.tsx), so the field
                itself is both the display and the copy target. */}
            {copyLinkFallbackUrl !== null ? (
              <div
                role="status"
                aria-live="polite"
                className="mt-3 flex items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm text-zinc-700"
                data-dm-copy-link-fallback
              >
                <p className="shrink-0">Clipboard unavailable — copy this link:</p>
                <input
                  type="text"
                  readOnly
                  value={copyLinkFallbackUrl}
                  aria-label={
                    copyLinkTarget === "comment"
                      ? "Comment link"
                      : copyLinkTarget === "document"
                        ? "Document link"
                        : "Section link"
                  }
                  onFocus={(e) => e.currentTarget.select()}
                  className="min-w-0 flex-1 rounded border border-zinc-300 bg-white px-2 py-1 font-mono text-xs text-zinc-800"
                />
                <button
                  type="button"
                  onClick={() => setCopyLinkFallbackUrl(null)}
                  aria-label="Dismiss"
                  className="shrink-0 text-xs font-medium text-zinc-500 hover:text-zinc-700"
                >
                  Dismiss
                </button>
              </div>
            ) : null}

            {markerOpState.status === "stale" ? (
              <MarkerStaleBanner failure={markerOpState.failure} onRetry={handleMarkerStaleRetry} />
            ) : null}

            {/* Issue #445: a refusal on a thread whose card is on screen in
                the Comments panel speaks on that card instead (markerRefusal,
                `refusalOnCard`); the banner stays for everything else, in the
                same words. */}
            {markerOpState.status === "failed" && !refusalOnCard ? (
              <MarkerFailureBanner
                failure={markerOpState.failure}
                onRetry={
                  markerOpState.failure.kind === "unreachable"
                    ? // e0ad732ea2de: the op's own ws/path (see
                      // handleMarkerStaleRetry) — never the current render's.
                      () =>
                        void markerOpStore.submit(
                          markerOpState.ws,
                          markerOpState.path,
                          markerOpState.op,
                          baseRef.current
                        )
                    : null
                }
                onReload={() => void docReadStore.open(ws, path)}
                isNotFound={markerFailureIs404}
                refusal={markerRefusal?.message ?? null}
              />
            ) : null}

            {markerOpState.status === "succeeded" && markerOpState.orphaned === true ? (
              <p role="status" aria-live="polite" className="mt-2 text-xs text-zinc-500" data-dm-orphaned-notice>
                We couldn&apos;t find the original text in the current document, so your comment
                was moved to the comments list without an in-text anchor.
              </p>
            ) : null}

            {/* PULL-002: deferred remote-update banner — a doc with unsaved
                editor state was updated in the cloud (the daemon already
                pulled; disk is fresh). The buffer is untouched; the user
                chooses when to take the update. Reuses the WEB-004 stale-
                banner visual family; superseded by the 412 banner below
                while a stale save is being reconciled. */}
            {showRemoteUpdateBanner ? (
              <div
                role="status"
                aria-live="polite"
                className="mt-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800"
                data-dm-remote-update-banner
              >
                <p>This document was updated in the cloud.</p>
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    onClick={handleRemoteUpdate}
                    className="rounded bg-blue-800 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
                  >
                    Update
                  </button>
                  <button
                    type="button"
                    onClick={() => remoteUpdateStore.dismiss()}
                    aria-label="Dismiss"
                    className="rounded px-3 py-1 text-xs font-medium text-blue-700 hover:text-blue-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ) : null}

            {props.documentLiveState?.status === "connecting" ? (
              <p role="status" className="mt-3 text-xs text-zinc-500">
                Connecting to live updates…
              </p>
            ) : props.documentLiveState?.status === "unavailable" ? (
              <div
                role="status"
                className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
                data-dm-document-live-unavailable
              >
                <p>Live updates unavailable. Refresh to see changes.</p>
                {dirty ? <p>Save or undo your edits before refreshing the document content.</p> : null}
                <button
                  type="button"
                  onClick={props.onRefreshDocumentLive}
                  className="mt-2 rounded border border-amber-300 bg-white px-3 py-1 text-xs font-medium hover:bg-amber-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-600"
                >
                  Refresh
                </button>
              </div>
            ) : null}
    </>
  );
}

/**
 * The one composer card `DocumentView` renders in either the top slot or the
 * floating slot, moved verbatim (#1407 Phase 3) into a hook-free component.
 * The parent keeps `composerCard` and passes it to both slots as before.
 */
export function ComposerCard({
  composing,
  markerAdopt,
  participants,
  handleSubmitComment,
  handleSubmitQuestion,
  handleSubmitSuggestion,
  setComposing,
  setAnchorStale,
  markerOpStore,
  anchorStale,
}: {
  composing: NonNullable<ReturnType<typeof useComposerState>["composing"]>;
  markerAdopt: MarkerOpAdoptResult;
  participants: ReturnType<typeof useDocPeople>["participants"];
  handleSubmitComment: ThreadHandlers["handleSubmitComment"];
  handleSubmitQuestion: ThreadHandlers["handleSubmitQuestion"];
  handleSubmitSuggestion: ThreadHandlers["handleSubmitSuggestion"];
  setComposing: ReturnType<typeof useComposerState>["setComposing"];
  setAnchorStale: ReturnType<typeof useComposerState>["setAnchorStale"];
  markerOpStore: MarkerOpStore;
  anchorStale: ReturnType<typeof useComposerState>["anchorStale"];
}): JSX.Element {
  return (
          <div>
            {composing.kind === "comment" || composing.kind === "question" ? (
              <CommentComposer
                anchor={composing.anchor}
                quote={composing.quote}
                mode={composing.kind}
                submitting={markerAdopt.editingLocked}
                participants={participants}
                onSubmit={(text, mentions) => void handleSubmitComment(text, mentions)}
                onSubmitQuestion={(draft) => void handleSubmitQuestion(draft)}
                onCancel={() => {
                  setComposing(null);
                  setAnchorStale(false);
                  markerOpStore.reset();
                }}
              />
            ) : (
              <SuggestionComposer
                quote={composing.quote}
                {...(composing.tableCell !== undefined ? { tableCell: composing.tableCell } : {})}
                {...(composing.tableRow !== undefined ? { tableRow: composing.tableRow } : {})}
                {...(composing.code !== undefined
                  ? {
                      refusalFor: (payload: CodeSuggestPayload) => {
                        const rewritten = composing.code!.rewrite(payload);
                        return "refused" in rewritten ? rewritten.refused : null;
                      },
                    }
                  : {})}
                submitting={markerAdopt.editingLocked}
                participants={participants}
                onSubmit={(payload, note, mentions) => void handleSubmitSuggestion(payload, note, mentions)}
                onCancel={() => {
                  setComposing(null);
                  setAnchorStale(false);
                  markerOpStore.reset();
                }}
              />
            )}
            {anchorStale ? (
              <p role="alert" className="mt-2 text-xs text-red-700" data-dm-anchor-stale>
                The selected text changed since you started this comment — cancel and re-select to
                continue.
              </p>
            ) : null}
          </div>
  );
}

/**
 * The read-only stand-ins and overlays at the foot of the prose container
 * (the history preview with its Back button, the "View latest" overlay, the
 * in-place suggestion menu and the floating composer slot), moved verbatim
 * (#1407 Phase 3) into a hook-free component that returns a fragment, so each
 * stays a direct child of the relative prose container.
 */
export function ProseStandIns({
  previewContent,
  approvedPreviewOpen,
  setApprovedPreviewOpen,
  setPreviewContent,
  docFormat,
  showingLatestOverlay,
  latest,
  suggestionMenu,
  suggestionDecisionsDisabled,
  markers,
  handleAccept,
  handleReject,
  setSuggestionMenu,
  acceptStales,
  composing,
  composerCard,
}: {
  previewContent: ReturnType<typeof useVersionPreview>["previewContent"];
  approvedPreviewOpen: ReturnType<typeof useVersionPreview>["approvedPreviewOpen"];
  setApprovedPreviewOpen: ReturnType<typeof useVersionPreview>["setApprovedPreviewOpen"];
  setPreviewContent: ReturnType<typeof useVersionPreview>["setPreviewContent"];
  docFormat: DocFormat;
  showingLatestOverlay: ReturnType<typeof useLatestAndCombine>["showingLatestOverlay"];
  latest: ReturnType<typeof useLatestAndCombine>["latest"];
  suggestionMenu: ReturnType<typeof useProseInteraction>["suggestionMenu"];
  suggestionDecisionsDisabled: boolean;
  markers: Annotation[];
  handleAccept: ThreadHandlers["handleAccept"];
  handleReject: ThreadHandlers["handleReject"];
  setSuggestionMenu: ReturnType<typeof useProseInteraction>["setSuggestionMenu"];
  acceptStales: ReturnType<typeof useHeaderModel>["acceptStales"];
  composing: ReturnType<typeof useComposerState>["composing"];
  composerCard: ReactNode;
}): JSX.Element {
  return (
    <>
                {/* WEB-005 preview overlay: read-only prose of the selected
                    prior version. The live surface above is merely hidden,
                    never touched — restore is gated by HistoryPanel's own
                    Restore affordance, never here. */}
                {previewContent !== null ? (
                  <>
                    {/* Issue #45 T1: a badge-driven approved-version preview
                        has no history-row selection to deselect, so it needs
                        its own way back to the live document. Rendered only
                        for the badge flow — a panel-driven preview keeps its
                        existing deselect-to-close contract untouched. */}
                    {approvedPreviewOpen ? (
                      <button
                        type="button"
                        data-dm-approved-preview-close
                        onClick={() => {
                          setApprovedPreviewOpen(false);
                          setPreviewContent(null);
                        }}
                        className="rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                      >
                        Back to the current version
                      </button>
                    ) : null}
                    <VersionPreviewOverlay content={previewContent} format={docFormat} />
                  </>
                ) : null}

                {/* Task 3.2: "View latest" read-only overlay of the server's
                    current content, fetched by the stale-follow-up effect.
                    The live surface above is merely hidden (via the
                    `showingLatestOverlay` check on the `hidden` attribute
                    above), never touched — reconciling requires the explicit
                    "Save my version" action in the conflict banner. */}
                {showingLatestOverlay && latest !== null ? (
                  <div
                    role="region"
                    aria-label="Latest version — read only"
                    className="rounded-xl border-2 border-blue-300 bg-blue-50/40 p-6"
                  >
                    <p
                      role="status"
                      aria-live="polite"
                      className="mb-3 text-xs font-semibold uppercase tracking-wide text-blue-700"
                    >
                      Viewing the latest version — read only
                    </p>
                    <ReadOnlyDocumentContent content={latest.content} format={docFormat} />
                  </div>
                ) : null}

                {/* In-place suggestion decision popover — opened by
                    handleProseAreaClick (delegated on this container, both
                    surfaces). The marker lookup runs fresh each render: once
                    the decision lands and the marker leaves state.markers,
                    the menu vanishes on its own. key={markerId} resets the
                    two-step accept confirm when the target changes. */}
                {suggestionMenu !== null && !suggestionDecisionsDisabled
                  ? (() => {
                      const menuMarker = markers.find(
                        (m) => m.id === suggestionMenu.markerId && m.type === "suggestion"
                      );
                      if (menuMarker === undefined) return null;
                      return (
                        <SuggestionActionMenu
                          key={suggestionMenu.markerId}
                          position={{ top: suggestionMenu.top, left: suggestionMenu.left }}
                          target={{
                            markerId: menuMarker.id,
                            orphaned: menuMarker.orphaned === true,
                            payloadInvalid: menuMarker.payloadInvalid === true,
                          }}
                          onAccept={(markerId) => {
                            handleAccept(markerId);
                            setSuggestionMenu(null);
                          }}
                          acceptStalesLine={acceptStales}
                          onReject={(markerId, reason) => {
                            handleReject(markerId, reason);
                            setSuggestionMenu(null);
                          }}
                          onDismiss={() => setSuggestionMenu(null)}
                        />
                      );
                    })()
                  : null}

                {/* UI review 2026-08-02: floating composer — anchored just
                    below the selection it annotates (same prose-relative
                    coordinate space as ReadSelectionMenu) instead of pushing
                    the whole document down from the top. Spans the prose
                    column (`inset-x-6` matches the container's p-6) so no
                    horizontal clamping math is needed. */}
                {composing !== null && composing.pos != null ? (
                  <div
                    data-dm-floating-composer
                    className="absolute inset-x-6 z-40 max-w-2xl rounded-xl bg-white shadow-xl"
                    style={{ top: composing.pos.top + 28 }}
                  >
                    {composerCard}
                  </div>
                ) : null}
    </>
  );
}
