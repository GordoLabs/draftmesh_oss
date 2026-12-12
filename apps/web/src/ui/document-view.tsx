// Document view + edit screen — CM6 editor rebuild (Task 3.1), cut over in
// full as of Stage D.
//
// #1461 U5 (spec specs/one-model-editor-design.md, D1/D6/D9): ONE model at a
// time. For a markdown document, ProseMirror (PmEditor) is the document while
// it is mounted — Read, Suggest and Edit are modes of that one view — and the
// document's string is `handle.serialize()`, memoized and computed when a
// save, a switch or a compare asks, never per keystroke (`docText()`). A
// CodeMirror view (EditorSurface) is the model only in Code and for every
// non-markdown document, and is mounted only there. Crossing the Code
// boundary saves first and re-parses from the saved bytes (`switchMode`).
// Adopts (a marker op's canonical bytes, an external change, a combine apply)
// re-project ProseMirror through `handle.adopt` (`adoptIntoLiveSurface`).
//
// History: this began as the CM6 editor rebuild (Task 3.1, cut over in Stage
// D), which retired the contentEditable rich editor and its DOM-overlay
// comment layers; the PM surfaces and then #1461 replaced the CM buffer as
// the markdown model.
//
// WEB-018/019/020 auto-save + lifecycle force-save + status indicator are
// wired directly against `doc-save-store`.
//
// WEB-006: comment / reply / resolve authoring via MarkerOpStore. The host is
// the authority on marker bytes: a successful op's canonical content is
// adopted into the live surface, never spliced locally.
//
// Key invariants (unchanged from the pre-rebuild contract):
// - versionId is held in `base`/`baseRef` and never rendered.
// - Unsaved edits are NEVER discarded — not on 412, not on any failure.
// - Raw @draftmesh marker syntax never appears in the DOM.
// - Git vocabulary (commit/branch/sha/oid) is never user-facing.
// - Error copy is always the daemon-supplied envelope.message verbatim.
// - Comment/reply text is NEVER interpolated as HTML (React text nodes only).
// - Annotation writes wait for the exact edit buffer to be saved.
//
// Full feature surface (Stages A-D): WEB-008 collapsible comments panel;
// LAYOUT-005 in-place-vs-list viewmode toggle backed by the CM-geometry
// AnnotationMargin (Task 2.4) for "in-place" and an aside `<ul>` for "list";
// WEB-011 body markers (marker-body-layer.tsx) + the block-hover 💬
// affordance (editor/pm/pm-block-affordances.ts, wired via
// `handleBlockComment` below) + two-way chip<->marker nav/flash; WEB-005
// HistoryPanel/VersionPreviewOverlay + rollback; LINK-NAV cross-doc fragment
// scroll.

import type { JSX } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EditorView } from "@codemirror/view";
import type { Editor as PmEditorInstance } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Annotation, PrincipalRef, WorkspaceKind } from "@draftmesh/contracts";
import {
  docFormatForPath,
  supportsMarkers,
} from "@draftmesh/contracts";
import { DocAssetContext, DocLinkContext, DocRefContext, ProseMarkdown } from "./markdown-view";
// storage#281: the disk-conflict compare-and-combine view, mounted in place of
// the document article while a 412 is being reconciled.
import { CombineView } from "./combine-view";
import type { DocTreeStore } from "../workspaces/doc-tree-store";
import type { NavTrailItem } from "./nav-stack";
import type { Telemetry } from "../connection/telemetry";
import type { DocumentLiveState } from "../connection/document-event-subscription-store";
import { useDocRead } from "../workspaces/use-doc-read";
import { useDocSave } from "../workspaces/use-doc-save";
import { useMarkerOp } from "../workspaces/use-marker-op";
import { useApprovalOp } from "../workspaces/use-approval-op";
import type { ApprovalDecision, ApprovalOpStore } from "../workspaces/approval-op-store";
import { useSignoffRequestOp } from "../workspaces/use-signoff-request-op";
import {
  type SignoffRequestOpStore,
} from "../workspaces/signoff-request-op-store";
import type { DocumentCommandRegistration } from "./document-commands";
import type { DocReadStore } from "../workspaces/doc-read-store";
import type { DocSaveState, DocSaveStore, SaveTrigger } from "../workspaces/doc-save-store";
import { nextAutosaveDelay } from "./autosave-policy";
import { fitsKeepalive } from "../workspaces/keepalive";
import { editRecoveryKey, forgetEditRecovery, readEditRecovery, rememberEditRecovery, type EditRecovery } from "../workspaces/edit-recovery";
import type { DocHistoryStore } from "../workspaces/doc-history-store";
import { createRemoteUpdateStore, type RemoteUpdateStore } from "../workspaces/remote-update-store";
import { useRemoteUpdate } from "../workspaces/use-remote-update";
import type { MarkerOpStore } from "../workspaces/marker-op-store";
import { markerOpStateForDoc } from "../workspaces/marker-op-store";
import type { DaemonRequest } from "../connection/connection-store";
import { type CurrentPrincipal } from "../workspaces/identity-store";
import {
  markerRefusalMessage,
} from "../workspaces/approval-failure-message";
import { EditorSurface } from "../editor/editor-view";
import { AnnotationMargin } from "../editor/annotation-margin";
import { MarkerBodyLayer } from "../editor/marker-body-layer";
import { docString } from "../editor/editor-state";
import { PmEditor, type PmEditorHandle } from "../editor/pm/pm-editor";
import { PmSerializeError } from "../editor/pm/pm-block-serialize";
import { ProseToolbar } from "../editor/pm/prose-toolbar";
import { parseMarkdownToPm } from "../editor/pm/md-to-pm";
import {
  createSuggestFlushController,
  payloadFromDescriptor,
  type SuggestFlushController,
} from "../editor/pm/pm-suggest-flush";
import { clearScheduledFlushes, scanPendingRegions } from "../editor/pm/pm-suggest-regions";
import { islandLockedReason } from "../editor/pm/pm-islands";
import {
  pmTableSuggestTarget,
} from "../editor/pm/pm-island-anchor";
import type { TableRowInfo } from "../editor/pm/pm-table-view";
import { commentShortcutLabel, isCommentShortcut, refreshKeyboardLayout } from "./comment-shortcut";
import { detectMac } from "./document-commands";
import { completeDetachedSuggestions } from "../workspaces/suggest-detached-complete";
import { SelectionBubble } from "./selection-bubble";
import { ReadSelectionMenu } from "./read-selection-menu";
// Epic #406 Phase 0+1 — the one constant header row and the verbs it demotes.
import { type DocModeOption } from "./doc-mode-menu";
import {
  type HeaderFitReport,
  type HeaderLevel,
  type HeaderMeasurement,
} from "./pane-fit";
import {
  type SignoffPin,
} from "./signoff-compare";
import { HtmlDocFrame } from "./html-doc-frame";
import { JsonTreeView } from "./json-tree-view";
import { JsonWriteConfirmDialog } from "./json-write-confirm-dialog";
import { adoptCanonicalContent } from "../editor/annotation-controller";
import {
  tableSafeCommentAnchor,
  submitSuggestion,
} from "../editor/anchor-hints";
import { useMarkerOpAdopt } from "../workspaces/use-marker-op-adopt";
import { MentionComposeContext } from "./mention-textarea";
import { AnnotationChip } from "./annotation-chip";
import { SuggestionComposer } from "./suggestion-composer";
import {
  nextTypeoverSaveState,
  typeoverRefusal,
  withTypeoverRefusal,
  TYPEOVER_SAVE_IDLE,
  TypeoverSaveStatus,
  type TypeoverSaveState,
} from "./typeover-save-status";
import { FormReplyDialog } from "./form-reply-dialog";
import {
  HistoryPanel,
  VersionPreviewOverlay,
} from "./history-panel";
import { getRememberedMode, rememberMode, type DocMode } from "./doc-mode-memory";
import {
  acceptStalesLine,
  isSignedEditArmed,
  signedEditWarning,
  type SignedEditWarning,
} from "../workspaces/signed-edit";
import {
  getRememberedInspectorTab,
} from "./inspector";

// #406 Phase 2 — the focused thread's anchor painters. These were once reached
// through a late-bound `@vite-ignore` dynamic import with a variable specifier
// (a seam while the modules were still being built); the production bundle
// cannot resolve such a specifier, so it 404'd to index.html and the highlight
// never painted (#444). Keep them static.
import { setPmFocusedAnchor } from "../editor/pm/pm-focused-anchor";
import { documentWantsWideCanvas } from "./wide-canvas";
import {
  NARROW_PANE_THRESHOLD_PX,
  RESOLVE_GRACE_MS,
  suggestAdoptWaitTimeout,
  saveStatusLabel,
  resolvePendingOffsetReveal,
  resolvePendingMarkerReveal,
  canAutoResumeSuggestDrain,
  SUGGEST_IDLE_FLUSH_MS,
  NULL_PM_SUGGEST_PROPS,
  isPmEditableMode,
  isPmMountedFor,
  isScriptFormat,
  findPmBlockIndexAtOffset,
  livePmChildIndexForBlock,
  currentPmParseFor,
  hydratePmSelectionBlocks,
  type SuggestAdoptWaiter,
  type PmSuggestProps,
} from "./document-view/helpers";
import {
  deletedStaleByName,
  isDocumentDeletedStale,
  restoreDocument,
  restoreFailureMessage,
  type DocumentDeleteGuard,
} from "../workspaces/doc-delete";
import { deletedPageLine } from "./deleted-document-line";
import {
  DocumentStatusView,
  DeletedWhileEditingBanner,
  DocumentErrorView,
  DocumentGoneView,
  SaveFailureBanner,
  MarkerAdoptFailureBanner,
  PM_SERIALIZE_BLOCKED_REASON,
  pmAnchorFailureMessage,
  PmSerializeFailureBanner,
  ImageUploadStatus,
} from "./document-view/banners";
import { useHtmlFrameBridge } from "./document-view/use-html-frame-bridge";
import { useDocExport } from "./document-view/use-doc-export";
import { useDocContextProviders } from "./document-view/use-doc-context-providers";
import { useDocCapabilities } from "./document-view/use-doc-capabilities";
import { useDocPeople } from "./document-view/use-doc-people";
import { useComposerState, useInspectorRail } from "./document-view/use-panel-state";
import { useDocSideLoads } from "./document-view/use-doc-side-loads";
import { useDeepLinkInbox } from "./document-view/use-deep-link-inbox";
import { useProseInteraction } from "./document-view/use-prose-interaction";
import { useMentionCompose, useRemoteUpdateDeferral } from "./document-view/use-remote-update-deferral";
import { useDeepLinkReveal, useRevealNotices } from "./document-view/use-deep-link-reveal";
import { useLatestAndCombine, useVersionPreview } from "./document-view/use-version-compare";
import { useDocumentCommands } from "./document-view/use-document-commands";
import { deriveThreadView } from "./document-view/derive-thread-view";
import { DocumentInspector } from "./document-view/document-inspector";
import { DocumentHeaderBar } from "./document-view/document-header-bar";
import { useMarginGeometry, usePanelDerivations } from "./document-view/use-surface-handlers";
import { pmAnchorReaders } from "./document-view/pm-anchor-readers";
import { threadHandlers } from "./document-view/thread-handlers";
import { useSelectionComposer } from "./document-view/use-selection-composer";
import { docLinkHandlers } from "./document-view/doc-links";
import { useHeaderModel } from "./document-view/use-header-model";
import { ComposerCard, DocumentNotices, ProseStandIns } from "./document-view/document-notices";
import { docLinkNavigationFor, makePanelChipRenderer } from "./document-view/panel-chip";
export {
  RESOLVE_GRACE_MS,
  suggestAdoptWaitTimeout,
  saveStatusLabel,
  resolvePendingOffsetReveal,
  resolvePendingMarkerReveal,
  canAutoResumeSuggestDrain,
  SUGGEST_IDLE_FLUSH_MS,
  findPmBlockIndexAtOffset,
  livePmChildIndexForBlock,
  currentPmParseFor,
  hydratePmSelectionBlocks,
} from "./document-view/helpers";
export type { PendingOffsetDecision, PendingMarkerDecision } from "./document-view/helpers";
export { DocumentErrorView, DocumentGoneView, MarkerAdoptFailureBanner } from "./document-view/banners";

// ---------------------------------------------------------------------------
// Full document view: prose + annotation panel
// ---------------------------------------------------------------------------

/** Full document view: prose + annotation panel, with edit/save in WEB-004. */

// ---------------------------------------------------------------------------
// #759 — the responsive header (spec `specs/responsive-document-header-design.md`,
// sections 4.1–4.3 and 5). The pure ladder is `pane-fit.ts`; everything below
// only gathers its inputs and applies its decisions.
// ---------------------------------------------------------------------------

/** The Edit segment's reason while a read-only overlay stands in for the
 *  live buffer. One string for the segment, the L2 menu and the L4 radios. */
const EDIT_BLOCKED_BY_OVERLAY_REASON =
  "Can't edit while previewing a version or the latest server content";

/** The current-mode word the L4 header keeps, and every compact form's label. */
const MODE_WORDS: Record<DocMode, string> = {
  view: "Read",
  suggest: "Suggest",
  edit: "Edit",
  code: "Source",
};

/**
 * The mode choices the header offers, with the SAME availability and the SAME
 * disabled reasons as the L0 segments — so the L2 menu and the L4 `⋯` radios
 * can never offer a verb the role lacks or hide why one is blocked.
 * `pmSwitchBlocked` blocks LEAVING a PM mode (Read, Suggest, Source);
 * `canModify` false blocks Edit (a version preview or "View latest" overlay).
 */
export function headerModeOptions(input: {
  suggest: boolean;
  edit: boolean;
  source: boolean;
  pmSwitchBlocked: boolean;
  canModify: boolean;
}): DocModeOption[] {
  const blocked: Pick<DocModeOption, "disabled" | "title"> = input.pmSwitchBlocked
    ? { disabled: true, title: PM_SERIALIZE_BLOCKED_REASON }
    : {};
  const out: DocModeOption[] = [{ mode: "view", label: MODE_WORDS.view, ...blocked }];
  if (input.suggest) out.push({ mode: "suggest", label: MODE_WORDS.suggest, ...blocked });
  if (input.edit) {
    out.push({
      mode: "edit",
      label: MODE_WORDS.edit,
      ...(input.canModify ? {} : { disabled: true, title: EDIT_BLOCKED_BY_OVERLAY_REASON }),
    });
  }
  if (input.source) out.push({ mode: "code", label: MODE_WORDS.code, ...blocked });
  return out;
}

export function DocumentView(props: {
  docReadStore: DocReadStore;
  docSaveStore: DocSaveStore;
  docHistoryStore: DocHistoryStore;
  markerOpStore: MarkerOpStore;
  approvalOpStore: ApprovalOpStore;
  signoffRequestOpStore: SignoffRequestOpStore;
  /**
   * PULL-002: deferred remote-update state (dirty-editor "Updated in the
   * cloud" banner). Optional for direct-render tests — when absent an
   * isolated per-instance store is created (nothing external ever defers a
   * refresh into it, so behavior is unchanged).
   */
  remoteUpdateStore?: RemoteUpdateStore;
  /** #693: liveness of the exact document-pinned hosted invalidation stream. */
  documentLiveState?: DocumentLiveState;
  onRefreshDocumentLive?: () => void;
  request: DaemonRequest;
  /** WEB-008: optional telemetry instance threaded from ProtectedShell. */
  telemetry?: Telemetry;
  /**
   * IDENT-003: the resolved local principal. When provided, displayName is
   * used as localAuthor (for "my comments" scope filtering) and principalId
   * is available for the next story's accurate filter upgrade. When null/absent,
   * falls back to the legacy localAuthor prop.
   */
  currentPrincipal?: CurrentPrincipal | null;
  /**
   * WEB-012: the local user's author string, used to filter "my comments" in
   * the Form reply dialog. null when no identity is available (local-first,
   * no account). When null, "my comments" scope shows an empty state explaining
   * the limitation — it never errors or crashes.
   * Deprecated: prefer passing currentPrincipal — localAuthor is derived from it.
   */
  localAuthor?: string | null;
  /**
   * LINK-NAV: in-app link navigation. Called when the user clicks an internal
   * .md link in the prose. Pushes onto the navigation stack.
   * The optional fragment is a raw (un-decoded) heading id from the link href.
   * DocumentView scrolls to the matching heading after the target doc renders.
   */
  onNavigateDoc?: (ws: string, path: string) => void;
  /** LINK-NAV: navigates back to the previous document in the stack. */
  onBack?: () => void;
  /** LINK-NAV: true when there is at least one prior document to go back to. */
  canGoBack?: boolean;
  /** Issue #883: the shell's per-workspace document lists. Autodetected
   *  document references resolve against the open workspace's list (spec
   *  D2) — read from the store the shell already loaded, never fetched here.
   *  Absent → every reference renders as plain text. */
  docTreeStore?: DocTreeStore;
  /** Issue #883: navigates forward to the entry the last Back stepped off. */
  onForward?: () => void;
  /** Issue #883: true when there is something to go forward to — renders "→". */
  canGoForward?: boolean;
  /** Issue #883: the Back trail menu's rows, newest first (up to 10). */
  trail?: NavTrailItem[];
  /** Issue #883: jump to a trail row — the row's own `index`, passed through. */
  onJumpTo?: (index: number) => void;
  /**
   * #759 (spec `specs/responsive-document-header-design.md` 4.1/4.4): the
   * header's fit report, sent from the every-commit layout evaluation and
   * deduped (a field must change, widths by at least 1px). `wantFilesFolded`
   * asks the shell for the L1 step (Files → edge tab). On unmount the shell
   * receives `docOpen: false`. Read through a ref: a new identity alone never
   * triggers a report.
   */
  onHeaderFit?: (report: HeaderFitReport) => void;
  /** #759: the shell's "Files is docked and may yield" (T13 defers it while
   *  focus is inside Files or a drag runs). Absent → false: the header then
   *  compacts itself (L2–L4) instead of asking for the Files step. */
  filesCanYield?: boolean;
  /** #759 TEST SEAM (spec site 21): replaces the header's DOM geometry reads
   *  with an injected measurement for the rendered level. Never passed in
   *  production. */
  measureHeaderFit?: (level: HeaderLevel) => HeaderMeasurement;
  /**
   * Issue #602: the moved-or-deleted state's "Back to workspace" — the
   * shell's Home navigation. Absent in the grant-fallback view (no workspace
   * to return to) and in direct-render tests; the button is then not drawn.
   */
  onGoHome?: () => void;
  /**
   * Review round 2 (F1): the shell's gone decision for the open document — a
   * not_found read AND its workspace row `available`. A not_found while the
   * row is still attaching keeps the ordinary error view. Absent → false.
   */
  docGone?: boolean;
  /**
   * Issue #602: the shell's inference of where the open document went — the
   * one path the Files tree gained when this one dropped out. Offered as
   * "Open <name>" only when `fromPath` is the document that failed.
   */
  movedDoc?: { ws: string; fromPath: string; toPath: string } | null;
  onOpenMovedDoc?: (ws: string, path: string) => void;
  /**
   * WEB-019: registers a lifecycle-edge callback the shell invokes just before
   * it rebinds to a different document (tree navigation, back, conflict-resolve).
   * Calling the registered function force-saves the CURRENTLY-open doc's bytes
   * against its own base — the same "leaving doc" boundary as beforeunload,
   * but for in-app doc switches. The shell owns the ordering (it must call
   * this before resetting doc-scoped stores); DocumentView only supplies the
   * mechanism.
   */
  onRegisterBeforeLeave?: (fn: () => void) => void;
  /**
   * Issue #1648 (document delete). All absent on a host without document
   * delete, where nothing below renders or runs.
   *
   * `onDeleteDocument` opens the shell's confirmation for the open document;
   * the "Delete…" row is drawn when it is present AND the read carried the
   * host's `deleteAllowed` fact or the shell says the caller edits the whole
   * workspace (`deleteByWorkspace`).
   */
  onDeleteDocument?: (ws: string, path: string) => void;
  deleteByWorkspace?: boolean;
  /**
   * Issue #1734 (document rename): opens the shell's rename dialog for the
   * open document. The shell passes it only to a caller with whole-workspace
   * Edit (spec D3); absent, the ⋯ menu draws no "Rename…" row.
   */
  onRenameDocument?: (ws: string, path: string) => void;
  /**
   * The delete guard: lets the shell ask whether the open document holds
   * unsaved edits, and HOLD every save path while a delete is being decided
   * and after it lands, so no save is ever sent for a document that is being,
   * or has been, deleted. `hold(false)` (a cancelled confirmation) resumes
   * autosave for edits still unsaved.
   */
  onRegisterDeleteGuard?: (guard: DocumentDeleteGuard | null) => void;
  /** The listing offers this caller the workspace's deleted files (the page may ask History). */
  canReadDeleted?: boolean;
  /** May this caller restore a deleted document (the deleted page's and banner's button)? */
  canRestoreDeleted?: boolean;
  /**
   * The document was restored from the in-editor deleted banner. The editor
   * and its unsaved text are still mounted, so the shell must NOT re-open the
   * document: it re-lists the tree and says so.
   */
  onDeletedDocRestoredInPlace?: (ws: string, path: string) => void;
  /** The deleted page restored the document: re-read it and re-list the tree. */
  onDeletedDocRestored?: (ws: string, path: string) => void;
  /** A failure-aware flush used before workspace changes and sign-out. */
  onRegisterSafeLeave?: (fn: () => Promise<boolean>) => void;
  /**
   * Section deep-link: a fragment to resolve once, fed into the same
   * pendingFragment mechanism LINK-NAV uses for cross-doc navigation. Set by
   * the shell on cold boot from `?openWs=&doc=#section` — consumed exactly
   * once (the shell does not clear it back to null after boot). `ws` is
   * carried alongside `path`/`fragment` so the consume effect can guard
   * against revealing a section in the WRONG workspace's document when two
   * workspaces happen to share the same relative doc path.
   */
  initialFragment?: { ws: string; path: string; fragment: string } | null;
  /**
   * Comment deep-link: an annotation id to reveal once, from
   * `?openWs=&doc=&marker=`. The sibling of `initialFragment` and consumed
   * the same way — seeded ONCE into pending state (the shell never clears it
   * back to null after boot), then resolved by a gated effect. `ws` rides
   * alongside `path` for the same reason it does there: a relative doc path
   * can collide across workspaces, and revealing a comment in the wrong
   * workspace's same-named document is a real outcome without the guard.
   *
   * The id is UNTRUSTED URL input. It is only ever compared against the
   * loaded document's own annotation set — never used to fetch anything.
   */
  initialMarker?: { ws: string; path: string; markerId: string } | null;
  /**
   * SEARCH Phase B: reveal a RAW SOURCE OFFSET once the target document is
   * loaded — the command palette's text-hit landing. The sibling of
   * `initialFragment`, differing in two ways that matter:
   *
   *  - There is no anchor to resolve. `offset` is already an index into the
   *    document's `content` string (the engine's text search reports JS-string
   *    indices into the same `ReadResult.content` this view loads — see
   *    findTextMatches in packages/engine/src/docs/search.ts), so the consume
   *    effect range-checks it and reveals, with no slug lookup and no
   *    "section not found" outcome.
   *  - It is consumed EVERY time the prop's identity changes, not once: the
   *    palette can be opened repeatedly against the same open document, and a
   *    consume-once ref would silently drop every reveal after the first. The
   *    shell hands over a fresh object per activation.
   */
  pendingOffset?: { ws: string; path: string; offset: number } | null;
  /**
   * Issue #939: reveal a MARKER on request from outside the document — a
   * "Waiting on you" row chosen in the notifications menu or the palette.
   * `initialMarker`'s in-app sibling, consumed like `pendingOffset`: on every
   * identity change, because those surfaces can jump repeatedly into a
   * document that stays mounted, and a consume-once ref would drop every
   * jump after the first. The shell hands over a fresh object per activation.
   */
  markerJump?: { ws: string; path: string; markerId: string } | null;
  /**
   * #1167 D6: the workspace is one only the viewer can reach, so an
   * unaddressed question or suggestion by someone else counts under Needs you
   * — the same flag the shell's inbox store, Home and the bell use.
   */
  soloWorkspace?: boolean;
  /**
   * Epic #406: publish this document's GATED verb set to the shell, which
   * feeds the command palette. Called with the current set whenever it
   * changes, and with `null` on unmount or when the open document changes —
   * a palette that still lists the previous document's commands would run
   * them against the one on screen.
   *
   * The header owns the call (it holds the capability and document state the
   * gates read); this prop is only the seam.
   */
  onRegisterCommands?: (reg: DocumentCommandRegistration | null) => void;
  /**
   * Issue #42 (Option C): true only when attribution is genuinely verified —
   * the cloud host (per-request WorkOS session). NOT merely "signed in": a
   * signed-in local host is an unsigned overlay over the self-asserted local
   * principal and must keep the honest line. Forwarded to HistoryPanel to
   * select the tier-aware advisory copy. Defaults to false — the honest line.
   */
  verifiedAccount?: boolean;
  /** The open workspace's kind. Accepted from the shell; no current reader. */
  workspaceKind?: WorkspaceKind | null;
  /** The open workspace's display name. Accepted from the shell; no current reader. */
  workspaceName?: string | null;
  /**
   * Issue #312: reveal one of the open document's ancestor folders in the
   * shell's Files pane — expand to it, make its row the tree's roving-tabindex
   * node, focus and scroll it — WITHOUT navigating away from this document.
   *
   * Presence is the switch for the doc-bar breadcrumb: supplied, the path line
   * renders each ancestor segment as a button; absent, it stays exactly the
   * inert text it has always been. That is what keeps the guest, opaque and
   * mobile surfaces untouched — none of them has a Files pane to reveal into,
   * and none of them passes this prop.
   */
  onRevealFolder?: (ws: string, folderPath: string) => void;
}): JSX.Element {
  const {
    docReadStore,
    docSaveStore,
    docHistoryStore,
    markerOpStore: rawMarkerOpStore,
    request,
    telemetry,
    localAuthor,
  } = props;
  // #1461 U5 (no mode switch or marker op discards an unsaved byte): every
  // marker-op POST this view makes — the composers, reply/answer/resolve/
  // assign/accept/reject, the failure and stale banners' Retry, the type-over
  // strip's Retry and note, the suggest flush — reaches the host through this
  // ONE gate. A marker op lands on the host's bytes, and its canonical content
  // is then adopted into the live surface, so it must never post while the
  // surface holds bytes the host does not have (or a save of them is in
  // flight): the gate first settles the save (`settleBeforeMarkerOp`, the
  // `flushNow` primitive). A save that fails or goes stale refuses the op
  // without posting — the save-failure or stale banner says why, and the op's
  // own state is left exactly as it was (a failed op keeps its Retry). A
  // settled save moved the base, so the op posts against the new one. Clean
  // and not saving, it passes straight through, unchanged. Callers that read
  // `getState()` after awaiting `submit` must have settled first themselves
  // (every handler below `flushNow`s), so a refusal can never read as an
  // earlier op's success.
  const settleBeforeMarkerOpRef = useRef<(ws: string, path: string) => "clean" | Promise<boolean>>(() => "clean");
  const markerBaseAfterSettleRef = useRef<() => string | null>(() => null);
  const markerOpStore = useMemo<MarkerOpStore>(
    () => ({
      getState: () => rawMarkerOpStore.getState(),
      subscribe: (listener) => rawMarkerOpStore.subscribe(listener),
      reset: () => rawMarkerOpStore.reset(),
      submit: (ws, path, op, baseVersionId) => {
        const settled = settleBeforeMarkerOpRef.current(ws, path);
        if (settled === "clean") return rawMarkerOpStore.submit(ws, path, op, baseVersionId);
        return settled.then((ok) => {
          if (!ok) return;
          return rawMarkerOpStore.submit(ws, path, op, markerBaseAfterSettleRef.current() ?? baseVersionId);
        });
      },
    }),
    [rawMarkerOpStore]
  );
  // IDENT-003: prefer currentPrincipal.displayName when available; fall back to
  // localAuthor for compatibility with callers that haven't wired identity yet.
  const resolvedLocalAuthor: string | null = props.currentPrincipal?.displayName ?? localAuthor ?? null;
  const state = useDocRead(docReadStore);
  const saveState = useDocSave(docSaveStore);
  const rawMarkerOpState = useMarkerOp(rawMarkerOpStore);
  // e0ad732ea2de: read the marker-op machine through its doc-scope guard. The
  // store is shell-wide and survives every doc-switch route that doesn't call
  // reset(), so an op issued against doc A must read as `idle` while doc B is
  // open — otherwise A's failure banner renders here and its Retry re-POSTs
  // against B's ws/path/base, writing the marker into the wrong document. The
  // op itself is retained: switching back restores banner, Retry and text.
  // Memoized so the returned identity stays stable across renders —
  // `useMarkerOpAdopt` takes the whole state as an effect dependency.
  const markerOpDoc = state.status === "loaded" ? { ws: state.ws, path: state.path } : null;
  const markerOpState = useMemo(
    () => markerOpStateForDoc(rawMarkerOpState, markerOpDoc),
    [rawMarkerOpState, markerOpDoc?.ws, markerOpDoc?.path] // eslint-disable-line react-hooks/exhaustive-deps
  );
  // Issue #445: a REFUSED write on one thread (answering an addressed
  // question, resolving, assigning) is reported on that thread's card, in the
  // shared failure helper's words — the server's reason (`not_addressee`, …)
  // and the move that exists — rather than as a generic "You don't have
  // access to do that" at the top of the document, far from the click.
  const markerRefusal = useMemo((): { markerId: string; message: string } | null => {
    if (markerOpState.status !== "failed") return null;
    const op = markerOpState.op;
    if (!("markerId" in op)) return null;
    const message = markerRefusalMessage(markerOpState.failure, op.kind);
    return message === null ? null : { markerId: op.markerId, message };
  }, [markerOpState]);
  const approvalOpState = useApprovalOp(props.approvalOpStore);
  const signoffRequestState = useSignoffRequestOp(props.signoffRequestOpStore);

  // PULL-002: deferred remote-update state. Falls back to an isolated
  // per-instance store when the shell didn't provide one (direct-render
  // tests) — hooks must run unconditionally either way.
  const [fallbackRemoteUpdateStore] = useState(() => createRemoteUpdateStore());
  const remoteUpdateStore = props.remoteUpdateStore ?? fallbackRemoteUpdateStore;
  const remoteUpdate = useRemoteUpdate(remoteUpdateStore);
  const remotePendingForDoc =
    remoteUpdate.status === "pending" &&
    state.status === "loaded" &&
    remoteUpdate.ws === state.ws &&
    remoteUpdate.path === state.path;

  // ---------------------------------------------------------------------------
  // Document context providers and the capability ceiling.
  // ---------------------------------------------------------------------------

  const {
    docAssets,
    docRefResolver,
    docRefFromPath,
    docRefContext,
    imageUploadsInFlight,
    imageUploadError,
    setImageUploadError,
    imageUploader,
    handleImageUploadError,
  } = useDocContextProviders({
    request,
    state,
    props,
  });

  const {
    exportBusy,
    exportError,
    setIncludeSignoffRecord,
    signoffRecordEffective,
    runExport,
  } = useDocExport({
    state,
    request,
    flushNow: () => flushNow(),
  });

  const {
    capabilityCeiling,
    rosterReadable,
    canCommentByCapability,
    canSuggestByCapability,
    canEditByCapability,
    approvalCeiling,
    canApproveByCapability,
    roleAdmittedRead,
    askedToDecide,
    canDecide,
  } = useDocCapabilities({
    state,
    props,
    approvalOpState,
    signoffRequestState,
    docReadStore,
  });

  // #1461 U5.5 (S01): the CodeMirror view and a mirror of its doc string,
  // kept in step via onDocChange — only where CodeMirror is the model
  // (markdown Code, every non-markdown format; null and stale elsewhere,
  // where `docText()` reads ProseMirror). The mirror is read-only: never
  // written back into the editor.
  const viewRef = useRef<EditorView | null>(null);
  const [liveDoc, setLiveDoc] = useState<string>("");
  const liveDocRef = useRef<string>("");

  // The live Tiptap/ProseMirror handle — the model in Read, Suggest and Edit.
  // #1461 U5.5 (S02): `pmSource` is PmEditor's MOUNT seed (a doc open, a Code
  // exit), which PmEditor reads only at mount; it follows each landed
  // re-projection (`handlePmReprojected`) for the empty-state line and the
  // before-the-handle fallback, never as content to project.
  const pmRef = useRef<PmEditorHandle | null>(null);
  const [pmSource, setPmSource] = useState<string | null>(null);
  // #1461 U5.3: the mount seed, for `docText()` in the instant before the
  // handle attaches. Not the latest content (that is `docText()`).
  const pmSourceRef = useRef<string | null>(null);
  pmSourceRef.current = pmSource;
  // #1461 U5.2: the old `pmSourceRef` (the latest serialization) is gone — the
  // current content is `docText()`, the projection baseline
  // `pmRef.current.getParse().source`.
  //
  // #1461 U5.2 (spec §7.11): the last `committedSource()` the suggest flush
  // controller's `getParse` saw — also seeded with `pmSource` and advanced
  // when a re-projection has LANDED (`handlePmReprojected`), never before. A
  // trailing "destroy"-cause flush can fire after PmEditor
  // has unmounted and React has nulled `pmRef` (see `pmSchemaCacheRef`), so
  // it parses this instead. Never reset on a doc switch, for the same reason
  // as the schema cache: such a flush belongs to the OLD document.
  const lastKnownCommittedSourceRef = useRef<string>("");
  // #1461 U5.2: bumped by `handlePmReprojected` after every re-projection
  // lands (an adopt, or the `source` prop path), so the shell re-renders on
  // the re-projected doc. (#1466: it no longer keys a type-over refusal
  // reset; a refusal outlives the re-projection.)
  const [, setReprojectionRev] = useState(0);
  // #1461 U5.2: render-time `pmMounted` (see `isPmMountedFor`), for the
  // adopters and `docText()`, which run from effects and handlers.
  const pmMountedRef = useRef(false);

  // Defensive: set when PmEditor reports a serialize failure (onUpdate or
  // serialize() threw a PmSerializeError — see that class's doc comment for
  // why this should be unreachable via ordinary input, but is still handled
  // rather than allowed to silently diverge the saved buffer). Drives
  // PmSerializeFailureBanner. Cleared on the next successful serialize
  // (#1461 U5.3: by `triggerSave`, whose serialize is now the one that runs)
  // and on every edit-mode entry/exit (switchMode) so a
  // stale failure from a PREVIOUS edit-mode session never lingers.
  const [pmSerializeFailed, setPmSerializeFailed] = useState<boolean>(false);
  const pmSerializeFailedRef = useRef(false);
  pmSerializeFailedRef.current = pmSerializeFailed;

  // #1461 U5.3 (spec §7.1): whether the ProseMirror surface holds bytes the
  // last save did not carry — the `dirty` of Read, Suggest and Edit on a
  // markdown document. Set only on TRANSITIONS, never per keystroke: false →
  // true on the first edit (`handlePmEdited`), recomputed against the saved
  // bytes when a save lands, cleared by a net-zero save, an adopt, a fresh
  // seed and a Code round trip. Code and every non-markdown format keep
  // `liveDoc !== lastSaved`. Exact gates read `isDirtyNow()` instead.
  const [pmDirty, setPmDirtyState] = useState(false);
  const pmDirtyRef = useRef(false);
  const setPmDirty = useCallback((next: boolean) => {
    pmDirtyRef.current = next;
    setPmDirtyState(next);
  }, []);
  // #1461 U5.3 (spec D6): a switch across the Code boundary is in flight —
  // saving first, or flushing Suggest's pending regions. Locks the PM view
  // (readOnly), the Code buffer and every mode control until it settles.
  const [switchPending, setSwitchPendingState] = useState(false);
  const switchPendingRef = useRef(false);
  const setSwitchPending = useCallback((next: boolean) => {
    switchPendingRef.current = next;
    setSwitchPendingState(next);
  }, []);
  // #1461 U5.3 (spec §7.4/7.11): bumped wherever an adopt advances `baseRef`
  // (a marker op's canonical bytes, an external change). The suggest drain's
  // auto-resume keys on it — `liveDoc` no longer moves in the PM modes.
  const [adoptRev, setAdoptRev] = useState(0);
  // #1461 U5.3 (spec D6): the Code view's seed. Entering Code re-seeds the
  // CodeMirror buffer from the SAVED bytes (the switch saved first), as a
  // fresh mount (`mountId` keys EditorSurface). Null until the first Code
  // entry of a document session; the doc seed below covers that case.
  const [codeSeed, setCodeSeed] = useState<{ content: string; mountId: number } | null>(null);
  const codeSeedMountIdRef = useRef(0);
  // #1461 U5.3 (spec D6, S40): an island's "Edit in code view" waits for the
  // Code view to mount on the saved bytes, then places the caret there.
  const [pendingCodeReveal, setPendingCodeReveal] = useState<{ sourceFrom: number; kind: string; rawText: string } | null>(null);

  // Phase 2b: the suggest-capture flush controller (pm-suggest-flush.ts) —
  // created lazily (see `getSuggestFlushController` below), once per doc
  // session, and reset to null on every fresh doc-open (the seed effect
  // below) so a stale queue never leaks across documents. `suggestPosting`
  // mirrors the controller's own `posting` — true while a snapshot-drain is
  // POSTing — surfaced as both React state (drives `annotatingDisabled`/
  // `readOnly`/the "paused" status line) and a ref (read synchronously by
  // `flushPendingSuggestionsAndWait` below, which runs from event handlers,
  // not render). `suggestIdleWaitersRef` holds resolvers for callers awaiting
  // the NEXT moment the drain goes quiet.
  const suggestFlushControllerRef = useRef<SuggestFlushController | null>(null);
  const [suggestPosting, setSuggestPosting] = useState(false);
  // Issue #451: the type-over save strip's state ("Saving…" / "Saved" /
  // "Couldn't save · Retry", plus the saved marker a note PATCHes onto) —
  // derived from `markerOpState` transitions by `nextTypeoverSaveState` (see
  // typeover-save-status.tsx), reset with the rest of the doc session below.
  const [typeoverSave, setTypeoverSave] = useState<TypeoverSaveState>(TYPEOVER_SAVE_IDLE);
  const suggestPostingRef = useRef(false);
  const suggestIdleWaitersRef = useRef<Array<() => void>>([]);
  // Typeover-drain fix: the ws/path `suggestFlushControllerRef.current` is
  // bound to — set alongside the controller in `getSuggestFlushController`,
  // cleared on every fresh doc-open. Lets the doc-switch/unmount handoff
  // hand a retained queue's descriptors to `completeDetachedSuggestions`
  // against the document they actually belong to, even though by the time
  // that handoff runs `state`/`baseRef` have already moved on to the new doc.
  const suggestControllerDocRef = useRef<{ ws: string; path: string } | null>(null);

  // AT-64 fix: a cross-block sweep can create TWO pending suggest regions,
  // which the flush controller's drain (pm-suggest-flush.ts) submits
  // SEQUENTIALLY — one `submit()` at a time, awaiting each before starting
  // the next. The `submit` binding below used to resolve the instant
  // `markerOpStore` reported "succeeded", before `markerAdopt` (above) had
  // actually adopted the daemon's canonical bytes and advanced `baseRef`. The
  // drain's second descriptor then posted against the STALE pre-adopt base,
  // 412'd against the first descriptor's own write, and — per the drain's
  // documented failure contract — was dropped with the rest of the queue
  // retained but the failed descriptor itself discarded, silently losing the
  // user's second region (violating this file's/pm-suggest-flush.ts's D-6
  // invariant: a visible orphaned card, never silent loss).
  //
  // `suggestAdoptWaitersRef` holds resolvers/rejecters for a submit that has
  // succeeded server-side but is still waiting for `baseRef.current` to reach
  // that op's own returned versionId (i.e. for adoption to land) — see
  // `waitForSuggestAdopt` and the check-and-resolve effect near the
  // `baseRef`-advancing adopt effect below.
  const suggestAdoptWaitersRef = useRef<SuggestAdoptWaiter[]>([]);
  // Caches the live PM editor's schema the last time it was observed — a
  // trailing "destroy"-cause flush (pm-suggest-regions.ts's plugin's own
  // `destroy()` view-lifecycle hook) can fire AFTER PmEditor has already
  // unmounted and React has nulled the forwarded `pmRef` (synchronously, on
  // unmount — well before @tiptap/react's OWN `Editor.destroy()` call, which
  // is deferred by a macrotask; see pm-suggest-flush.test.tsx's
  // `buildController` doc comment for the identical race). Falling back to
  // this cache in `getParse` below keeps that expected trailing flush
  // harmless instead of an uncaught exception escaping a timer callback.
  //
  // STORY-017 hardening: deliberately NEVER reset on a fresh doc-open (unlike
  // every other per-doc-session ref below) — a schema is a property of the
  // PROJECTION (pm-schema.ts's extension set), not of any one document, so
  // there is no reason a doc switch should invalidate it. Nulling it on doc
  // switch used to be exactly what turned a harmless trailing flush from the
  // OLD document into a genuine uncaught exception: that flush's `getParse()`
  // would find neither a live `pmRef.current?.editor` (already unmounted) NOR
  // a cached schema (just nulled by the NEW document's own open), and throw.
  // Now it always finds at least the last-known schema, so `getParse` below
  // can build a (possibly stale, but valid) parse instead — the resulting
  // snapshot is still routed through the FLUSHING instance's own captured
  // controller closure (see `suggestController` in the render body below),
  // never a fresh one for whatever document has since loaded. The
  // `schema === null` throw further down stays as the true "never had ANY PM
  // editor this whole app session" bug signal.
  const pmSchemaCacheRef = useRef<NonNullable<PmEditorHandle["editor"]>["schema"] | null>(null);

  // #1461 U5.2 (spec D9): the document's current content, from whichever
  // surface is live — the mounted ProseMirror doc's `serialize()` (memoized
  // on projection × doc, and free while untouched) in Read, Suggest and Edit;
  // the CodeMirror buffer in Code and for every non-markdown format. `null`
  // means the serializer failed (reported through `onSerializeError`): there
  // is no content to save, compare or recover from, never an empty one. Every
  // save, departure, compare and anchor read goes through this. Plain
  // functions over refs: called from handlers and effects, never during
  // render.
  //
  // #1461 U5.5: in the PM modes there is no CodeMirror view at all: before
  // the editor exists the handle answers with its projected source, and
  // before the handle exists the mount seed (`pmSource`) is what the surface
  // stands for.
  function docText(): string | null {
    if (pmMountedRef.current) {
      const handle = pmRef.current;
      if (handle != null) return handle.serialize();
      return pmSourceRef.current ?? lastSavedRef.current;
    }
    const view = viewRef.current;
    return view !== null ? docString(view) : liveDocRef.current;
  }
  // #1461 U5.2 (spec §7.1): whether the content differs from the last saved
  // bytes, right now. Deliberately not gated on `isEdited()`: a recovered
  // edit is projected untouched yet is dirty. A serialize failure counts as
  // dirty (bytes exist that nothing could capture).
  function isDirtyNow(): boolean {
    if (pmMountedRef.current) {
      const text = docText();
      return text === null || text !== lastSavedRef.current;
    }
    return liveDocRef.current !== lastSavedRef.current;
  }
  // #1461 U5.2 (spec §7.4/7.8): put `content` into the live surface. In Read,
  // Suggest and Edit ProseMirror re-projects it directly (`handle.adopt`,
  // which always re-projects — even bytes equal to the last projection — and
  // runs Suggest's pre-adopt flush); `undoable` makes that one undo step
  // (storage#281's combine apply in Edit). In Code and every non-markdown
  // format the CodeMirror buffer takes it. Returns false when no live surface
  // exists (PM mounted but not yet created, or no CM view): the bytes did not
  // land.
  //
  // #1461 U5.5: in the PM modes no CodeMirror view exists; Code mounts one on
  // the saved bytes (D6). A CodeMirror dispatch arms the autosave debounce like a keystroke;
  // callers whose bytes are already on disk cancel it, as they always have.
  function adoptIntoLiveSurface(content: string, opts?: { undoable?: boolean }): boolean {
    const view = viewRef.current;
    const addToHistory = opts?.undoable === true ? { addToHistory: true } : undefined;
    if (pmMountedRef.current) {
      const handle = pmRef.current;
      if (handle?.editor == null || handle.editor.isDestroyed) return false;
      handle.adopt(content, { undoable: opts?.undoable === true });
      return true;
    }
    if (view === null) return false;
    adoptCanonicalContent(view, content, addToHistory);
    return true;
  }

  // Review iteration 1 (marker-byte divergence BLOCKING fix): the daemon is
  // the only authority for a marker op's final bytes (re-anchoring/markdown-
  // structural-safety/own-line relocation — see markers.ts), so a successful
  // add/reply/resolve no longer fabricates a local splice. This hook drives
  // the adopt-canonical-content state machine (see use-marker-op-adopt.ts):
  // silentRefresh() → whole-document replace (no undo entry) → advance
  // base/lastSaved (below). `editingLocked` feeds EditorSurface's `readOnly`
  // prop so the buffer can't shift under a pending/adopting op. #1461 U5.2:
  // the replace goes to whichever surface is live (`adoptIntoLiveSurface`).
  // #1461 U5 (defence in depth behind the marker-op gate): a marker op's
  // canonical bytes never land over a surface that holds unsaved bytes — the
  // host's content does not carry them, so the re-projection would erase them
  // and the advance below would mark the loss clean. The adopt is `"deferred"`
  // instead: the op settles without its content, the lock releases (no banner,
  // no Retry — a retry would meet the same bytes), the surface keeps the
  // person's bytes and stays dirty, and the base stays at the pre-op version
  // (the version-tracking effect skips a transition over a dirty surface, and
  // the adopt-advance effect never runs without `justAdoptedOpKind`). So their
  // next save meets the host's 412 and the stale banner, whose "Save my
  // version" carries their bytes, rather than silently overwriting the op.
  // (The combine apply adopts over dirty bytes on purpose, so this lives here,
  // not in `adoptIntoLiveSurface`.)
  const markerAdopt = useMarkerOpAdopt({
    docReadStore,
    markerOpState,
    adopt: (content) =>
      isDirtyNow() ? "deferred" : adoptIntoLiveSurface(content) ? "adopted" : "failed",
  });

  const {
    rosterPartial,
    rosterAvailable,
    reviewerStatus,
    signoffReviewerRows,
    docQuestions,
    dismissedCandidates,
    participants,
    signoffCandidates,
  } = useDocPeople({
    state,
    props,
    rosterReadable,
  });

  // base = the versionId the buffer was seeded/last-saved against — advances
  // on successful save OR successful marker op. Imperative (not React state):
  // nothing renders `base` directly (it must never be shown to the user).
  const baseRef = useRef<string>("");
  const [lastSaved, setLastSaved] = useState<string>("");
  const lastSavedRef = useRef<string>("");
  const firstUnsavedEditAtRef = useRef<number | null>(null);
  const lastEditAtRef = useRef<number | null>(null);
  const lastSaveStartedAtRef = useRef<number | null>(null);
  const foreignChangeAtRef = useRef<number | null>(null);

  // AC4 live gap (feat-2026-07-16-signoff): the most recent daemon-reported
  // contentHash from a successful autosave, overriding docReadStore's loaded
  // `state.contentHash` (which is only refreshed on doc open / silentRefresh)
  // so the approval staleness badge reflects THIS document's latest saved
  // bytes rather than lying "current" indefinitely after a local edit. ""
  // means "no save-response hash to override with yet" — falls back to
  // `state.contentHash`. Reset on doc switch and superseded by any genuine
  // re-read that advances `state.versionId` (see the effect below that also
  // advances `baseRef`) so a real GET/silentRefresh always regains authority.
  const [savedContentHash, setSavedContentHash] = useState<string>("");
  /** #741 D12: the inline confirm under the mode control, while one is open —
   *  the mode chosen (edit or code) and what it would affect. */
  const [editConfirm, setEditConfirm] = useState<{
    next: DocMode;
    warning: SignedEditWarning;
    /** Work the chosen switch carried (an island's "Edit in code view"). */
    then?: () => void;
  } | null>(null);

  // Seed tracking: `seed` holds the ONE-TIME initial content a fresh
  // EditorSurface mount is created with. It only updates on a genuine
  // open()-driven transition into "loaded" for the CURRENT ws/path (a new
  // document, or an explicit reload) — never on a marker-op silentRefresh of
  // the SAME document, which would otherwise revert just-typed unsaved prose
  // (exactly the class of bug this rebuild exists to kill). `mountId` forces
  // a truly fresh EditorSurface remount (via `key`) even in the edge case
  // where a reload's content is byte-identical to what was already seeded.
  const [seed, setSeed] = useState<{ key: string; content: string; mountId: number } | null>(null);
  const seededKeyRef = useRef<string | null>(null);
  const sawLoadingRef = useRef(false);
  const mountIdRef = useRef(0);
  const recoveryKey = state.status === "loaded" && props.currentPrincipal?.principalId
    ? editRecoveryKey(props.currentPrincipal.principalId, state.ws, state.path) : null;
  // #1608: what a recovery check was judged under — the key plus the
  // capabilities that gate the read and the restore — so a capability that
  // changes after the check (a late grant) checks again.
  const recoveryCheck = recoveryKey === null ? null
    : `${recoveryKey}|${canSuggestByCapability ? "suggest" : "-"}|${canEditByCapability ? "edit" : "-"}`;
  const [divergedRecovery, setDivergedRecovery] = useState<EditRecovery | null>(null);
  const [recoveredEdit, setRecoveredEdit] = useState(false);
  const recoveryCheckedKeyRef = useRef<string | null>(null);
  // #1611: the stored recovery this session's buffer was seeded from. The
  // first successful save that STARTED after that seed supersedes it even when
  // the person typed past the draft before its autosave, so the save stored
  // other bytes. `seededOver` is the save state the seed found (a leftover
  // result, or a save in flight from before the restore, never counts);
  // `armed` turns true on the first save that starts after it.
  const restoredRecoveryRef = useRef<{ recovery: EditRecovery; seededOver: unknown; armed: boolean } | null>(null);

  useEffect(() => {
    if (state.status === "loading") sawLoadingRef.current = true;
  }, [state.status]);

  useEffect(() => {
    if (state.status !== "loaded") return;
    const key = `${state.ws}::${state.path}`;
    const isDifferentDoc = seededKeyRef.current !== key;
    if (isDifferentDoc || sawLoadingRef.current ||
        (recoveryCheck !== null && recoveryCheckedKeyRef.current !== recoveryCheck && !isDirtyNow())) {
      recoveryCheckedKeyRef.current = recoveryCheck;
      const recheckOnly = !isDifferentDoc && !sawLoadingRef.current;
      // #1608: a re-check judges the recovery against what this editor last
      // saved, not the bytes the document was opened with — a save since the
      // open (made while the late identity found the editor dirty) is the
      // baseline now.
      const savedNow = recheckOnly ? lastSavedRef.current : state.content;
      const canReadRecovery = recoveryKey !== null && !!props.currentPrincipal && canSuggestByCapability;
      const recovery = canReadRecovery && recoveryKey !== null && props.currentPrincipal
        ? readEditRecovery(recoveryKey, props.currentPrincipal.principalId) : null;
      const hasRecoveredSuggestions = (recovery?.pendingSuggestions?.length ?? 0) > 0;
      const alreadySaved = recovery?.content === savedNow && !hasRecoveredSuggestions;
      // A re-check may restore a draft only while this editor's saved bytes
      // match the read: a re-check riding a refresh that also changed the
      // document (another writer's content, or a rebuilt read behind this
      // editor's own save) would seed the draft on bytes the adopt effects are
      // about to replace, so it offers the draft as a download instead. Bytes,
      // not versionId: the version is the workspace HEAD, which moves on a
      // commit to any other document while this one is unchanged.
      const inStep = !recheckOnly || lastSavedRef.current === state.content;
      // #1612: a re-check whose draft is the bytes already open (a recovery
      // that carries only pending suggestions, met again when edit is granted)
      // has nothing to seed: it keeps offering the suggestions and leaves the
      // editor, its mode and its caret alone. A first open still restores.
      const canRecover = canEditByCapability && recovery !== null && !alreadySaved && inStep &&
        recovery.savedContents.includes(savedNow) && !(recheckOnly && recovery.content === savedNow);
      const initialContent = canRecover ? recovery.content : savedNow;
      const diverged = recovery !== null && (hasRecoveredSuggestions || (!alreadySaved && !canRecover)) ? recovery : null;
      // #1602: the recovery clause alone re-enters this branch when the
      // principal arrives AFTER the document seeded (a late /v1/identity), so
      // `recoveryKey` goes null → key on an already-open document. That is a
      // re-CHECK, not a doc open: unless there is a recovered edit to seed, it
      // must not re-seed, re-mount or run the doc-open resets below — they
      // closed the inspector a `&marker=` deep link had just opened, and the
      // one-shot reveal never re-fires.
      if (recheckOnly && !canRecover) {
        if (alreadySaved && recoveryKey !== null) forgetEditRecovery(recoveryKey);
        // #1608: a re-check that could not read (a capability dropped) leaves
        // an offered download where it is.
        if (canReadRecovery) setDivergedRecovery(diverged);
        return;
      }
      setRecoveredEdit(canRecover);
      restoredRecoveryRef.current = canRecover
        ? { recovery, seededOver: docSaveStore.getState(), armed: false } : null;
      if (alreadySaved && recoveryKey !== null) forgetEditRecovery(recoveryKey);
      setDivergedRecovery(diverged);
      seededKeyRef.current = key;
      sawLoadingRef.current = false;
      // A re-check only seeds when in step (its saved bytes are the read's), so
      // the read's own (content, versionId) pair is the consistent base.
      baseRef.current = state.versionId;
      liveDocRef.current = initialContent;
      lastSavedRef.current = savedNow;
      firstUnsavedEditAtRef.current = null;
      lastEditAtRef.current = null;
      lastSaveStartedAtRef.current = null;
      foreignChangeAtRef.current = null;
      setLiveDoc(initialContent);
      setLastSaved(savedNow);
      // AC4 live gap: a fresh doc open must never carry over a save-response
      // hash from a PREVIOUS document (or a previous session on this same
      // doc) — the newly-loaded `state.contentHash` is authoritative again.
      // A re-check keeps the hash of the save that set `savedNow`.
      if (!recheckOnly) setSavedContentHash("");
      mountIdRef.current += 1;
      setSeed({ key, content: initialContent, mountId: mountIdRef.current });
      // #1461 U5.3 (spec §7.1/7.6): the seeded-dirty bit. A recovered edit
      // mounts with bytes the host does not hold yet, so the surface opens
      // dirty and the `recoveredEdit` autosave below saves it. A Code view
      // seeded from an earlier session of this document is retired: the doc
      // seed above is the Code buffer again until the next Code entry.
      setPmDirty(initialContent !== savedNow);
      setCodeSeed(null);
      setPendingCodeReveal(null);
      // A switch still waiting on the PREVIOUS document's suggestion drain
      // never settles here (its idle waiters are dropped below); the lock
      // belongs to that document, not this one.
      setSwitchPending(false);
      // WEB-008: force-close the inspector on every doc open, even when
      // reused across a same-instance reload. ONE flag now — Comments, Agents
      // and History were three, and all three carried the same rule.
      // …but NOT over a same-document reload that is showing History. The
      // restore flow (`onRestored`) re-opens `docHistoryStore` for this same
      // doc precisely so the grown version list can be seen; closing the rail
      // here would race that intent and leave the reader looking at nothing
      // after the thing they asked for succeeded. Every other case — a
      // different document, or a same-doc reload on any other tab — closes,
      // which is WEB-008's rule with one flag instead of three.
      // #1602: a recovered edit seeded by a late principal re-check keeps the
      // rail (and the thread a deep link focused) as they are.
      if (!recheckOnly && (isDifferentDoc || inspectorTab !== "history")) setInspectorOpen(false);
      // A focused thread belongs to the document it was focused in.
      if (!recheckOnly) setSelectedMarkerId(null);
      // …and land on the tab this document was last left on, Comments for one
      // never opened before. The tab survives the close because a tab is a
      // place, not a disclosure: reopening the rail on a document whose
      // History you were reading should not silently be Comments again.
      if (isDifferentDoc) {
        setInspectorTab(getRememberedInspectorTab(state.ws, state.path) ?? "comments");
        // #1186 U3: the sign-off-record choice belongs to the document it was made on.
        setIncludeSignoffRecord(null);
      }
      // #406 F8: and the "Resolved (N)" disclosure, which its own declaration
      // says should be shut again the next time the panel opens. Without this
      // it was component state that outlived every document: expanding it on
      // doc A meant doc B opened with another document's history already
      // unfolded. The deep-link reveal re-opens it deliberately AFTER this
      // runs, exactly as it re-expands the panel this line just collapsed.
      setResolvedOpen(false);
      // #1188: and the resolved thread expanded in place for a reply — a
      // marker id is not unique across documents.
      setExpandedResolvedId(null);
      // #406 P1: and any resolve grace window — a timer armed on doc A must
      // not hold a thread in doc B's list, and a marker id is not unique
      // across documents. Guarded on `isDifferentDoc` ALONE, deliberately
      // narrower than the lines above it: an explicit reload of the SAME
      // document is still the same chip, and a marker-op refresh must never
      // reach this at all (it is silent, so this branch does not run for one)
      // — clearing on either would retire the window the instant the resolve
      // it belongs to came back from the daemon.
      if (isDifferentDoc) clearResolveGrace();
      // P1-1/P1-7/STORY-007: land in this doc's last-used mode for the
      // session, or Viewing if the session has never touched this doc
      // before. Runs on every open (including a same-instance reload) — a
      // reload of a doc already left in Code mode this session re-reads
      // "code" right back out of the same map switchMode wrote it into, so
      // this is a no-op in that case rather than a surprise mode reset. This
      // path sets `mode` directly (not via switchMode), so if the remembered
      // mode is "edit" it must also seed `pmSource` here — switchMode's own
      // entering-edit branch never runs for this transition.
      // Only markdown has PM-backed modes. HTML and JSON docs allow just
      // "view"/"code" — a remembered PM mode (from a markdown doc at the same
      // path in a prior registration, or simply a stale entry) must clamp to
      // Viewing here, and pmSource must never be seeded, since PmEditor must
      // not mount over HTML source or JSON data.
      const loadedFormat = docFormatForPath(state.path);
      const remembered =
        canRecover ? (loadedFormat === "markdown" ? "edit" : "code") :
        getRememberedMode(state.ws, state.path) ?? (isScriptFormat(loadedFormat) ? "code" : "view");
      const clampedMode =
        loadedFormat !== "markdown" && isPmEditableMode(remembered)
          ? isScriptFormat(loadedFormat)
            ? "code"
            : "view"
          : remembered;
      // #741 D12: a remembered Edit or Source on a signed document (or one
      // with open guest comments) reopens in Read, so the next Edit shows the
      // confirm — unless Edit was already armed for it this page session. A
      // recovered unsaved edit is the person's own work and is never held.
      const rememberedMode =
        !canRecover &&
        (clampedMode === "edit" || clampedMode === "code") &&
        !isScriptFormat(loadedFormat) &&
        !isSignedEditArmed(state.ws, state.path) &&
        signedEditWarning(state.markers, state.contentHash) !== null
          ? "view"
          : clampedMode;
      setEditConfirm(null);
      setMode(rememberedMode);
      // #1460 U4: View mounts the PM surface too, so it is seeded in every
      // PM-mounted mode — Code is the one markdown mode without it.
      const seededPmSource = isPmMountedFor(loadedFormat, rememberedMode) ? initialContent : null;
      if (seededPmSource !== null) lastKnownCommittedSourceRef.current = seededPmSource;
      setPmSource(seededPmSource);
      // This path sets `mode`/`pmSource` directly (not via switchMode), so the
      // defensive serialize-failure banner is reset here too: a stale
      // failure from this doc's PREVIOUS edit-mode session must never bleed
      // into the freshly-opened one (switchMode's own entering-edit branch
      // never runs for this transition either).
      setPmSerializeFailed(false);
      // Phase 2b: a fresh doc-open must never carry over a suggest-flush
      // queue from the PREVIOUS document — reset the controller ref so
      // `getSuggestFlushController` rebuilds a fresh one, and drop any
      // stale posting flag/idle-waiters alongside it. Deliberately does NOT
      // reset `pmSchemaCacheRef` — see that ref's own doc comment (STORY-017
      // hardening): a schema is projection-wide, not per-document, and
      // nulling it here used to be exactly what turned a harmless trailing
      // destroy-cause flush from the OLD document into an uncaught exception.
      //
      // Typeover-drain fix: capture the OLD controller/doc before nulling
      // the refs below, so any descriptors it still had queued (never
      // POSTed) can be handed off to detached completion after the reject
      // pass. Previously the rejection below unwound the drain and the
      // retained tail sat in a queue nothing could ever reach again (the
      // controller ref is nulled here, and the editor for the OLD document
      // is gone) — silently losing every not-yet-POSTed suggestion from the
      // doc-switch-time flush. The marker POSTs themselves are
      // self-contained snapshots, so they can complete out-of-band against
      // the old doc without that doc's UI being mounted at all.
      const oldSuggestController = suggestFlushControllerRef.current;
      const oldSuggestDoc = suggestControllerDocRef.current;
      suggestFlushControllerRef.current = null;
      suggestPostingRef.current = false;
      setSuggestPosting(false);
      setTypeoverSave(TYPEOVER_SAVE_IDLE);
      suggestIdleWaitersRef.current = [];
      // AT-64 fix: reject (never silently drop) any submit still awaiting
      // adoption from the PREVIOUS document's drain — the doc switch just
      // reset `baseRef`/`seededKeyRef` above to the NEW document's version,
      // so that adopt's target versionId (a version of the OLD document) can
      // never land here again. Rejecting unwinds the orphaned controller's
      // `drain` loop instead of leaking an unresolved promise.
      suggestAdoptWaitersRef.current.forEach((waiter) =>
        waiter.reject(new Error("[document-view] suggest flush adopt wait aborted by doc switch"))
      );
      suggestAdoptWaitersRef.current = [];
      const leftoverSuggestions = oldSuggestController?.takeRetained() ?? [];
      if (leftoverSuggestions.length > 0 && oldSuggestDoc !== null) {
        void completeDetachedSuggestions(
          request,
          oldSuggestDoc.ws,
          oldSuggestDoc.path,
          leftoverSuggestions,
          telemetry
        );
      }
      suggestControllerDocRef.current = null;
      // ENH-3e: a stale selection from the PREVIOUS document must never
      // survive into the freshly-seeded one — a fresh EditorSurface mount
      // starts with no selection until CM reports one, and the bubble must
      // not flash over content that no longer belongs to the reported range.
      setCmSelection(null);
      // WEB-005: history/preview only belong to a PARTICULAR document — close
      // + clear them when switching to a genuinely DIFFERENT doc. A same-doc
      // reload (restore's onRestored) must NOT close an
      // already-open history panel: onRestored explicitly re-opens both the
      // read store and docHistoryStore for this same doc so the panel can
      // show the grown version list — closing it here would race that intent.
      if (isDifferentDoc) {
        // `historyExpanded` is derived from the inspector flags above, which
        // the outer branch already reset — only the preview it would have
        // stranded needs clearing here.
        setPreviewContent(null);
        // Task 3.2: a stale-reconcile toggle belongs to the PARTICULAR
        // document it was raised for — never carry it onto a newly-opened doc.
        setViewingLatest(false);
        // storage#281: the combine view is the same kind of per-document
        // stand-in — a comparison of ANOTHER document's three texts must never
        // survive onto this one.
        setCombineOpen(false);
        // Issue #45 T1: an approved-version fetch failure belongs to the doc
        // it was raised for; invalidate any in-flight fetch too.
        setViewApprovedFailed(false);
        setApprovedPreviewOpen(false);
        approvedPreviewGenRef.current += 1;
        signoffCompareGenRef.current += 1;
        commentCompareGenRef.current += 1;
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, recoveryKey, canEditByCapability, canSuggestByCapability]);

  const {
    composing,
    setComposing,
    anchorStale,
    setAnchorStale,
    formReplyOpen,
    setFormReplyOpen,
    overflowOpen,
    setOverflowOpen,
  } = useComposerState();

  const {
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
  } = useInspectorRail();

  const {
    historyState,
  } = useDocSideLoads({
    state,
    docHistoryStore,
  });

  const {
    previewContent,
    setPreviewContent,
    viewApprovedFailed,
    setViewApprovedFailed,
    approvedPreviewOpen,
    setApprovedPreviewOpen,
    approvedPreviewGenRef,
    signoffCompareGenRef,
    commentCompareGenRef,
    viewingLatest,
    setViewingLatest,
    combineOpen,
    setCombineOpen,
    versionLoaders,
  } = useVersionPreview({ request });

  // P1-1/P1-7: the document mode. "view"/"suggest" are both rendered
  // (read-only) surfaces; "code" is the whole-document raw-markdown editing
  // surface. Viewing is the default so every click and drag is a pure
  // text-selection gesture; Code is entered via the mode-toggle group's
  // "Code" button. Reset per-document by the seed effect above using
  // doc-mode-memory.ts's session memory.
  const [mode, setMode] = useState<DocMode>("view");

  /**
   * STORY-002 (grantee side): a capability ceiling hides the Suggesting /
   * Editing buttons, but the mode itself is ALSO restored from per-document
   * session memory (doc-mode-memory.ts) and can be set by a deep link — so a
   * grantee whose last visit was as an owner could land in a mode whose
   * control is no longer on screen, with no way back out of it. Fall back to
   * Viewing whenever the current mode exceeds the ceiling.
   *
   * `code` is deliberately NOT gated: its actual editability already routes
   * through `readOnly`/`canModify` below, and reading raw markdown is exactly
   * what a `view` grant permits.
   */
  useEffect(() => {
    if (mode === "suggest" && !canSuggestByCapability) setMode("view");
    else if (mode === "edit" && !canEditByCapability) setMode("view");
  }, [mode, canSuggestByCapability, canEditByCapability]);

  // ENH-3e: the CM6 primary selection, fed by EditorSurface's onSelectionChange
  // — drives the SelectionBubble's visibility/position. Reset alongside `mode`
  // on every doc open (below) so a stale selection from the PREVIOUS document
  // never briefly flashes the bubble over the freshly-seeded one.
  const [cmSelection, setCmSelection] = useState<{ from: number; to: number } | null>(null);

  const {
    pendingFragment,
    setPendingFragment,
    pendingOffset,
    setPendingOffset,
    pendingMarker,
    setPendingMarker,
  } = useDeepLinkInbox({ props });
  const proseContainerRef = useRef<HTMLDivElement | null>(null);

  // HTML docs are render + comment only — never edit, never suggest (there is
  // no HTML editing surface, and the ProseMirror/markdown stack would mangle
  // HTML source). Derived purely from the path (docFormatForPath
  // is the single extension sniff shared with the engine); `"markdown"` before
  // the doc is loaded so every gate below defaults to the markdown behavior.
  // Declared here (ahead of the selection/menu machinery) because the rendered
  // surfaces below branch on it.
  const docFormat = docFormatForPath(state.status === "loaded" ? state.path : "");
  const isHtmlDoc = docFormat === "html";
  // Issue #1276: a markdown doc holding a table gets the wide card (see
  // wide-canvas.ts). #1461 U5.2 (perf): never recomputed per ProseMirror
  // keystroke — in Read, Suggest and Edit it follows the saved bytes (a table
  // typed in Edit widens the card once it saves); in Code it still follows
  // the buffer, so a table typed there widens it without a save.
  const wideCanvasSource = mode === "code" ? liveDoc : lastSaved;
  const wideCanvas = useMemo(
    () => docFormat === "markdown" && documentWantsWideCanvas(wideCanvasSource),
    [docFormat, wideCanvasSource],
  );
  // JSON docs are DATA STORES, not prose: pretty tree in Viewing, editable raw
  // buffer in Code, and no marker surface at all.
  const isJsonDoc = docFormat === "json";
  // Google reference docs (issue #143) are POINTERS: a reference card in
  // Viewing, editable raw JSON in Code, and — like json — no marker surface
  // (`supportsMarkers` is false for gref, so every marker gate below already
  // covers them).
  const isGrefDoc = docFormat === "gref";
  // Python, shell, CSS and JavaScript documents are literal, markerless source. They use the
  // CodeMirror text surface only; no markdown projection or prose export.
  const isScriptDoc = isScriptFormat(docFormat);
  // Single gate for every marker-ish affordance (comments, suggestions,
  // approvals, selection popups/bubbles): contracts' `supportsMarkers`, not a
  // hand-rolled format check — the engine, the daemon and MCP consult the same
  // predicate, so the UI can never offer what the write path would refuse.
  const docSupportsMarkers = supportsMarkers(docFormat);
  // #1460 U4 (spec D5): see `isPmMountedFor`. `pmMounted` — the PM surface is
  // the live one (View, Suggest, Edit on markdown); `pmEditable` — it is also
  // the one writing the buffer (Suggest, Edit).
  const pmMounted = isPmMountedFor(docFormat, mode);
  pmMountedRef.current = pmMounted;
  const pmEditable = isPmEditableMode(mode);
  // Read by `handlePmEdited` (a stable callback): only Edit's keystrokes
  // change the document's bytes.
  const docModeRef = useRef<DocMode>(mode);
  docModeRef.current = mode;
  // The workspace the loaded doc belongs to, for effects that must not depend
  // on the whole `state` object identity.
  const docWs = state.status === "loaded" ? state.ws : null;

  const {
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
  } = useProseInteraction({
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
  });

  // #650: adopt a successful save's bytes as `lastSaved` DURING the render
  // that first sees the store's "saved" result (React's "adjust state while
  // rendering" pattern), not only in the save-success effect below.
  // `saveState` comes from an external store, so with the effect alone there
  // was always one commit where the status read "saved" while `lastSaved`
  // still held the pre-save bytes: `dirty` stayed true and the indicator
  // showed "Unsaved changes" between "Saving…" and "Saved" on every autosave.
  // A setState during render makes React re-run this render before
  // committing anything, so "saved" and the advanced `lastSaved` land in the
  // same commit. Keyed on the store's state object (a fresh one per
  // transition) so each result is adopted exactly once, and a later
  // marker-op or external adopt that moves `lastSaved` on is never pulled
  // back to this older save. Keystrokes typed while the PUT was in flight
  // still read dirty: `buffer` is the bytes that were PUT, not the live
  // buffer. The effect keeps its own `setLastSaved` (normally a no-op by
  // then) and all of the ref/base bookkeeping, so its ordering against the
  // seeding effect is unchanged.
  const [adoptedSaveResult, setAdoptedSaveResult] = useState<DocSaveState | null>(null);
  if (saveState.status === "saved" && saveState !== adoptedSaveResult) {
    setAdoptedSaveResult(saveState);
    setLastSaved(saveState.buffer);
    // #1461 U5.3 (spec §7.6, S11): the PM surface's dirty bit is recomputed
    // against the bytes that landed, in this same render for the same #650
    // reason — one memoized serialize per landed save, never per keystroke.
    // Only while the surface is dirty: a clean one stays clean.
    if (pmMounted && pmDirtyRef.current) {
      const current = pmRef.current?.serialize() ?? null;
      const stillDirty = current === null || current !== saveState.buffer;
      if (!stillDirty) setPmDirty(false);
    }
  }

  // Derived: buffer is dirty when it differs from lastSaved. #1461 U5.3: on
  // the ProseMirror surface (Read, Suggest, Edit of a markdown document) the
  // transition-only `pmDirty` bit; the CodeMirror buffer (Code, every
  // non-markdown format) compares its mirror with the saved bytes.
  const dirty = pmMounted ? pmDirty : liveDoc !== lastSaved;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const saveStatusRef = useRef(saveState.status);
  saveStatusRef.current = saveState.status;

  // Issue #1102: the host re-stamped markers that arrived in the saved bytes,
  // so what it stored is not the buffer that was sent. Issue #1295: the host
  // moved a table-row comment's anchor to the row line this save rewrote —
  // the stored bytes differ the same way. Adopt either the same way, once per
  // save, and never over typing the save did not carry. A save answered while
  // the buffer is dirty is NOT marked adopted: `dirty` is a dependency, so the
  // adopt runs once the buffer is clean again with this save still the latest
  // (a newer save replaces `saveState` and is judged on its own answer).
  const lastRestampAdoptRef = useRef<string | null>(null);
  useEffect(() => {
    if (saveState.status !== "saved") return;
    const reanchored = (saveState.reanchoredMarkers?.length ?? 0) > 0;
    if (saveState.restamped !== true && !reanchored) return;
    if (lastRestampAdoptRef.current === saveState.versionId) return;
    if (dirty) return;
    lastRestampAdoptRef.current = saveState.versionId;
    if (state.status === "loaded") void docReadStore.silentRefresh(state.ws, state.path);
  }, [saveState, state, docReadStore, dirty]);

  // Advance `base` whenever the doc store's loaded versionId changes
  // in-place (i.e. after a silentRefresh) WITHOUT reseeding the editor.
  //
  // QA AT-36 (found via a live repro after the daemon's /v1/events auth fix
  // made `workspace.file.changed` actually reach the browser for the first
  // time): this MUST skip while `dirty`. `shouldSilentRefreshOnFileChange`
  // (connection-screens.tsx) only refuses a silentRefresh while a save is
  // in flight/stale/failed — it has no visibility into a local edit that's
  // dirty but hasn't reached `docSaveStore` yet (autosave debounce still
  // pending), so `docReadStore.state.versionId` CAN legitimately advance to
  // reflect an external write while the buffer is dirty. Advancing `baseRef`
  // here unconditionally in that window means the eventual autosave PUT
  // would use the NEW (post-external-write) base — passing the daemon's
  // optimistic-concurrency check and silently overwriting the external edit
  // instead of conflicting, even though the buffer being saved never
  // actually incorporated that external content. Skipping while dirty keeps
  // the pending save's base pinned to what the buffer was actually built
  // from, so a genuine concurrent edit correctly surfaces as a conflict
  // (STORY-011/012) instead of a silent last-write-wins clobber.
  //
  // QA AT-25/26 (found via a SECOND live repro, after the above fix broke
  // these): this must react ONLY to `state.versionId` actually CHANGING, not
  // to `dirty` flipping. `dirty` becomes false as a downstream consequence of
  // the "save succeeded" effect below calling `setLastSaved` — which means
  // the render where `dirty` FIRST reads false always comes AFTER that
  // effect's own commit, on a render where `state` (docReadStore) is
  // unchanged and typically still stale (our own successful save never
  // touches docReadStore). Depending on `dirty` meant this effect re-ran on
  // THAT later render anyway (dirty's mere value flipped) and blindly
  // rewrote `baseRef.current` back to docReadStore's stale pre-save
  // versionId — clobbering the correct value the save-success effect had
  // just set moments earlier, so the NEXT marker-op submit (which reads
  // `baseRef.current` directly) used a stale base and got rejected as a
  // false "document changed since you loaded it". Tracking the previous
  // `state.versionId` explicitly (only act on a genuine transition) avoids
  // re-running this logic on every unrelated dirty flip while still skipping
  // (not queuing) a transition that arrives mid-edit, per the note above.
  // (#650 moved that flip earlier: `lastSaved` now advances during the
  // render that first sees "saved", so `dirty` reads false in that same
  // commit and this effect, declared above the save-success one, runs
  // BEFORE `baseRef` is advanced there. `state` is still unchanged on that
  // render, so the transition check below is what keeps it a no-op.)
  const prevBaseTrackedVersionRef = useRef<string | null>(null);
  useEffect(() => {
    if (state.status !== "loaded") {
      prevBaseTrackedVersionRef.current = null;
      return;
    }
    const isNewVersion = prevBaseTrackedVersionRef.current !== state.versionId;
    prevBaseTrackedVersionRef.current = state.versionId;
    if (!isNewVersion) return;
    // #1461 U5: the exact compare too — the transition-only `dirty` bit can
    // lag the surface, and a base moved under unsaved bytes would let their
    // next save overwrite whatever moved the version. This is also what keeps
    // the base at the pre-op version for a `"deferred"` marker-op adopt (the
    // same `isDirtyNow()` deferred it): the transition is consumed here, not
    // queued, so their next save meets the host's 412.
    if (dirty || isDirtyNow()) return;
    if (seededKeyRef.current === `${state.ws}::${state.path}`) {
      baseRef.current = state.versionId;
      // AC4 live gap: a genuine re-read (e.g. the post-approval
      // silentRefresh) carries its own fresh `state.contentHash` — let it
      // regain authority over any earlier save-response override so a stale
      // save hash can never outlive the read that supersedes it.
      setSavedContentHash("");
    }
  }, [state, dirty]); // eslint-disable-line react-hooks/exhaustive-deps

  // WEB-020: retry-storm guard. Holds the exact bytes of the last save that
  // failed with a TERMINAL (non-retryable) envelope — 413 payload_too_large or
  // any envelope with retryable:false (e.g. 400 bad_request). Auto-save
  // refuses to re-PUT this exact content on the next tick; a manual Cmd-S
  // always bypasses the guard.
  const suppressedSaveContentRef = useRef<string | null>(null);

  // When save succeeds: advance base and lastSaved. Uses saveState.buffer
  // (the bytes that were actually PUT and returned 200), NOT liveDocRef —
  // the editor is never frozen during a save, so the user may have typed
  // extra characters while the PUT was in flight; those must stay dirty.
  // #650: the `lastSaved` STATE has normally already been advanced during
  // render (see `adoptedSaveResult` above), so `setLastSaved` here is a no-op
  // bail-out; it stays so a mount over a leftover "saved" result still
  // behaves exactly as before.
  useEffect(() => {
    if (saveState.status === "saved") {
      if (recoveryKey !== null) {
        const retained = props.currentPrincipal
          ? readEditRecovery(recoveryKey, props.currentPrincipal.principalId) : null;
        const restored = restoredRecoveryRef.current;
        // #1611: the draft this buffer was restored from is superseded too —
        // but only while the stored record is still exactly that draft. One
        // rewritten since (newer unsaved bytes, written after this save
        // started) is kept.
        const supersedesRestored = restored !== null && restored.armed && retained !== null &&
          JSON.stringify(retained) === JSON.stringify(restored.recovery);
        if (retained !== null && (retained.content === saveState.buffer || supersedesRestored) &&
            !retained.pendingSuggestions?.length &&
            state.status === "loaded" && saveState.ws === state.ws && saveState.path === state.path) {
          forgetEditRecovery(recoveryKey);
        }
        if (restored?.armed && state.status === "loaded" && saveState.ws === state.ws && saveState.path === state.path) {
          restoredRecoveryRef.current = null;
        }
      }
      baseRef.current = saveState.versionId;
      lastSavedRef.current = saveState.buffer;
      setLastSaved(saveState.buffer);
      // AC4 live gap: adopt the daemon-reported hash of what was just saved
      // so the approval badge stops lying "current" after a local edit.
      // "" means an older daemon gave us nothing — never clobber a known
      // hash with no evidence.
      if (saveState.contentHash !== "") {
        setSavedContentHash(saveState.contentHash);
      }
      // Task 3.2: a successful save — including "Save my version" resolving a
      // conflict — clears any leftover reconcile-toggle state so the next
      // stale episode starts fresh.
      setViewingLatest(false);
      // storage#281: same for the compare-and-combine view.
      setCombineOpen(false);
    }
  }, [saveState.status, saveState.status === "saved" ? saveState.versionId : null, saveState.status === "saved" ? saveState.buffer : null, saveState.status === "saved" ? saveState.contentHash : null]); // eslint-disable-line react-hooks/exhaustive-deps

  // A queued follow-up may start after the call that enqueued it. The store's
  // saving transition, rather than the caller's intent, is the rate-floor
  // clock for the next automatic save.
  useEffect(() => {
    if (saveState.status === "saving") {
      lastSaveStartedAtRef.current = Date.now();
      const restored = restoredRecoveryRef.current;
      if (restored !== null && saveState !== restored.seededOver && state.status === "loaded" &&
          saveState.ws === state.ws && saveState.path === state.path) restored.armed = true;
    }
  }, [saveState]); // eslint-disable-line react-hooks/exhaustive-deps

  // WEB-020: retry-storm guard — record terminal-failure bytes (see suppressedSaveContentRef doc).
  useEffect(() => {
    if (saveState.status !== "failed") return;
    const { failure } = saveState;
    const isTerminal =
      failure.kind === "envelope" &&
      (failure.envelope.code === "payload_too_large" || failure.envelope.retryable === false);
    if (isTerminal) {
      suppressedSaveContentRef.current = saveState.buffer;
    }
  }, [saveState]);

  // Issue #1648: the delete hold. `deciding` — the confirmation is open: no
  // save may race the delete's base, EXCEPT the ones a closing or hidden tab
  // makes, which must behave as if the dialog were not open (the decision is
  // not made, and those edits must not be silently dropped). `deleted` — the
  // delete landed: nothing may save this document again. Keyed by document:
  // this component outlives a path change, and a hold on one document must
  // never block saves of the next one opened.
  // #1734: `renamed` — a rename moved this document away: nothing may save the
  // OLD path while this view still holds it (its leave-flush included). Unlike
  // `deleted` it retires once the view holds another document, so renaming
  // back, or anything later opened at the old name, saves as usual.
  const deleteHoldRef = useRef<{ key: string; phase: "deciding" | "deleted" | "renamed" } | null>(null);
  /**
   * THE hold check. Every save entry — autosave, blur, Cmd-S, the leave
   * flushes, `flushNow`, "Save my version", the failure retry and the combine
   * apply — asks it (directly or through `guardedSave`).
   */
  const deletedElsewhereRef = useRef(false);
  deletedElsewhereRef.current = state.status === "loaded" && state.deletedElsewhere !== undefined;
  const saveHeldRef = useRef<(ws: string, path: string, trigger?: SaveTrigger) => boolean>(() => false);
  saveHeldRef.current = (ws, path, trigger) => {
    // Deleted by someone else under this tab: the text is kept, never saved
    // (a save would be refused, or worse, taken for a create).
    if (state.status === "loaded" && state.ws === ws && state.path === path && state.deletedElsewhere !== undefined) {
      return true;
    }
    const hold = deleteHoldRef.current;
    if (hold === null || hold.key !== `${ws}\u0000${path}`) return false;
    if (hold.phase === "deleted" || hold.phase === "renamed") return true;
    return trigger !== "beforeunload" && trigger !== "hidden";
  };
  const loadedKey = state.status === "loaded" ? `${state.ws}\u0000${state.path}` : null;
  useEffect(() => {
    const hold = deleteHoldRef.current;
    if (hold !== null && hold.phase === "renamed" && hold.key !== loadedKey) deleteHoldRef.current = null;
  }, [loadedKey]);
  const guardedSave = useCallback(
    (ws: string, path: string, buffer: string, baseVersionId: string, trigger?: SaveTrigger): Promise<void> =>
      saveHeldRef.current(ws, path, trigger)
        ? Promise.resolve()
        : docSaveStore.save(ws, path, buffer, baseVersionId, trigger),
    [docSaveStore]
  );
  /** The save store as every helper hook sees it: its `save` passes the hold. */
  const heldDocSaveStore = useMemo<DocSaveStore>(
    () => ({
      getState: docSaveStore.getState,
      subscribe: docSaveStore.subscribe,
      save: guardedSave,
      reset: docSaveStore.reset,
    }),
    [docSaveStore, guardedSave]
  );
  const scheduleAutoSaveRef = useRef<() => void>(() => {});
  const clearAutoSaveTimers = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const triggerSave = useCallback((trigger: SaveTrigger = "manual") => {
    if (state.status !== "loaded") return;
    // Issue #1648: a delete of this document is being confirmed, has landed,
    // or was made by someone else. See `saveHeld`, the one hold check every
    // save entry routes through.
    if (saveHeldRef.current(state.ws, state.path, trigger)) return;
    // HTML docs are never editable (the CM6 buffer is forced readOnly and no
    // PM surface ever mounts), so a doc-save can only ever be spurious here.
    // The single choke point every save path — autosave debounce, onBlur,
    // navigate/beforeunload, Cmd-S — routes through.
    if (docFormatForPath(state.path) === "html") return;
    // Nor when the server's ceiling for this read cannot reach `edit` (issue
    // #285 review, AUD-8). The buffer is already made read-only below, but the
    // guard is stated here too because this is the choke point EVERY save path
    // routes through — an adoption, a mode flip or a future caller must not be
    // able to fire a PUT the server will answer 403 `auditor_read_only`.
    if (!canEditByCapability) return;
    // In the stale state the correct re-save path is the explicit "Save my version"
    // button; the primary save path must not re-PUT the original stale base.
    if (saveState.status === "stale") return;
    // Review iteration 1 required-fix #4: never let a save reach the daemon
    // while a marker op is posting or its canonical content hasn't yet been
    // adopted into the buffer — belt-and-suspenders alongside the net-zero
    // guard below (the buffer can't have genuinely changed while
    // `editingLocked` is true, since the editor is locked, but this makes
    // the invariant explicit rather than incidental).
    if (markerAdopt.editingLocked) return;
    // #1461 U5.2 (spec D9): the content comes from the live surface. A
    // serialize failure has nothing to save — the banner says so — and is
    // never saved as an empty document.
    const toSave = docText();
    if (toSave === null) {
      setPmSerializeFailed(true);
      return;
    }
    // #1461 U5.3 (S04): a serialize that succeeds clears an earlier failure.
    if (pmSerializeFailedRef.current) setPmSerializeFailed(false);
    const pendingSave = docSaveStore.getState();
    // The network response can settle before React adopts its new base.
    // Reuse that exact document's authoritative save result immediately.
    const saveBase = pendingSave.status === "saved" && pendingSave !== adoptedSaveResult &&
      pendingSave.ws === state.ws && pendingSave.path === state.path
      ? pendingSave.versionId : baseRef.current;
    const undoMustFollowPendingSave =
      pendingSave.status === "saving" && pendingSave.buffer !== toSave;
    if (toSave === lastSavedRef.current && !undoMustFollowPendingSave) {
      // #1461 U5.3 (S12): a net-zero edit (typed, then undone) — the surface
      // is clean again; there is nothing to save.
      if (pmDirtyRef.current && pendingSave.status !== "saving") {
        firstUnsavedEditAtRef.current = null;
        setPmDirty(false);
      }
      return;
    }
    // WEB-020 retry-storm guard: a genuine content change always clears the
    // suppression; a manual save always bypasses it.
    if (toSave !== suppressedSaveContentRef.current) {
      suppressedSaveContentRef.current = null;
    } else if (trigger !== "manual") {
      return;
    }
    lastSaveStartedAtRef.current = Date.now();
    firstUnsavedEditAtRef.current = null;
    void guardedSave(state.ws, state.path, toSave, saveBase, trigger);
  }, [state, saveState.status, adoptedSaveResult, docSaveStore, markerAdopt.editingLocked, canEditByCapability]);

  const triggerSaveRef = useRef(triggerSave);
  triggerSaveRef.current = triggerSave;

  // Issue #1648 (spec §7): "This document was deleted", in the editor. Null
  // unless the open document is known deleted while this view holds it.
  const deletedUnderEdit: { line: string } | null = (() => {
    if (state.status !== "loaded") return null;
    if (state.deletedElsewhere !== undefined) {
      return { line: deletedPageLine(state.deletedElsewhere, Date.now()) };
    }
    if (
      saveState.status === "stale" &&
      saveState.ws === state.ws &&
      saveState.path === state.path &&
      isDocumentDeletedStale(saveState.failure)
    ) {
      const by = deletedStaleByName(saveState.failure);
      return { line: by === "" ? "Its history is kept." : `${by} deleted it. Its history is kept.` };
    }
    return null;
  })();
  const [restoredInPlaceNonce, setRestoredInPlaceNonce] = useState(0);
  const restoreDeletedInPlace = useCallback(async (): Promise<string | null> => {
    if (state.status !== "loaded") return null;
    const { ws, path } = state;
    const result = await restoreDocument(request, ws, path);
    if (!result.ok) return restoreFailureMessage(result.failure);
    // Live again, with the bytes it had when deleted. The marks go; the
    // unsaved text is saved against the base this tab already holds, which
    // the per-document gate admits when those bytes are what was restored
    // (otherwise the ordinary "changed since you loaded it" flow answers).
    docReadStore.clearDeletedElsewhere?.(ws, path);
    const saved = docSaveStore.getState();
    if (saved.status === "stale" && saved.ws === ws && saved.path === path && isDocumentDeletedStale(saved.failure)) {
      docSaveStore.reset();
    }
    deleteHoldRef.current = null;
    props.onDeletedDocRestoredInPlace?.(ws, path);
    setRestoredInPlaceNonce((n) => n + 1);
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, request, docReadStore, docSaveStore]);
  useEffect(() => {
    if (restoredInPlaceNonce === 0) return;
    // After the render that dropped the deleted marks, so the hold is open.
    triggerSaveRef.current("manual");
  }, [restoredInPlaceNonce]);

  // Issue #1648: the shell's delete guard for the open document. Registered
  // once; every member reads refs, so a call after any render is current.
  const deleteGuardRef = useRef<DocumentDeleteGuard>({ hasUnsaved: () => false, hold: () => {}, markDeleted: () => {} });
  deleteGuardRef.current = {
    hasUnsaved: () => {
      if (state.status !== "loaded" || !canEditByCapability) return false;
      const saved = docSaveStore.getState();
      const unsettled =
        (saved.status === "saving" || saved.status === "stale" || saved.status === "failed") &&
        saved.ws === state.ws &&
        saved.path === state.path;
      return unsettled || isDirtyNow();
    },
    hold: (on: boolean) => {
      deleteHoldRef.current =
        on && state.status === "loaded" ? { key: `${state.ws}\u0000${state.path}`, phase: "deciding" } : null;
      if (on) {
        clearAutoSaveTimers();
        return;
      }
      // Cancelled: edits still unsaved go back on the autosave clock.
      if (state.status === "loaded" && canEditByCapability && isDirtyNow()) scheduleAutoSaveRef.current();
    },
    markDeleted: () => {
      if (state.status !== "loaded") return;
      deleteHoldRef.current = { key: `${state.ws}\u0000${state.path}`, phase: "deleted" };
      clearAutoSaveTimers();
    },
    // Issue #1734 (spec D5): rename keeps the document, so its pending edits
    // are saved, not discarded. The flush lifts a `deciding` hold for its own
    // save only and puts it back, so nothing else saves between the flush and
    // the rename's base read. A `deleted` hold is final: nothing to flush.
    // It is the safe-leave settle (the view is about to leave this path), so a
    // suggest-mode type-over is posted or refuses it, never left to land on
    // the old name after the rename.
    flush: async () => {
      if (state.status !== "loaded" || !canEditByCapability) return true;
      const prior = deleteHoldRef.current;
      if (prior !== null && prior.phase !== "deciding") return false;
      deleteHoldRef.current = null;
      try {
        return await safeLeaveRef.current();
      } finally {
        if (deleteHoldRef.current === null) deleteHoldRef.current = prior;
      }
    },
    // The rename landed: the OLD path is never saved again (the view moves to
    // the new one, and its leave-flush must not re-create the old name).
    markRenamed: () => {
      if (state.status !== "loaded") return;
      deleteHoldRef.current = { key: `${state.ws}\u0000${state.path}`, phase: "renamed" };
      clearAutoSaveTimers();
    },
  };
  useEffect(() => {
    const register = props.onRegisterDeleteGuard;
    if (register === undefined) return;
    register({
      hasUnsaved: () => deleteGuardRef.current.hasUnsaved(),
      hold: (on) => deleteGuardRef.current.hold(on),
      markDeleted: () => deleteGuardRef.current.markDeleted(),
      flush: () => deleteGuardRef.current.flush?.() ?? Promise.resolve(!deleteGuardRef.current.hasUnsaved()),
      markRenamed: () => (deleteGuardRef.current.markRenamed ?? deleteGuardRef.current.markDeleted)(),
    });
    return () => register(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fireAutoSave = useCallback(() => {
    clearAutoSaveTimers();
    triggerSaveRef.current("auto");
  }, [clearAutoSaveTimers]);

  const scheduleAutoSave = useCallback(() => {
    const now = Date.now();
    firstUnsavedEditAtRef.current ??= now;
    lastEditAtRef.current = now;
    if (debounceTimerRef.current !== null) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(fireAutoSave, nextAutosaveDelay({
      now,
      lastEditAt: now,
      firstUnsavedEditAt: firstUnsavedEditAtRef.current,
      lastSaveStartedAt: lastSaveStartedAtRef.current,
      foreignChangeAt: foreignChangeAtRef.current,
    }));
  }, [fireAutoSave]);

  scheduleAutoSaveRef.current = scheduleAutoSave;

  useEffect(() => {
    if (!recoveredEdit) return;
    scheduleAutoSave();
    setRecoveredEdit(false);
  }, [recoveredEdit, scheduleAutoSave]);

  useEffect(() => {
    if (!remotePendingForDoc || remoteUpdate.status !== "pending" || remoteUpdate.quiet === true) return;
    const now = Date.now();
    foreignChangeAtRef.current = now;
    // A foreign edit can arrive while a cloud save is already waiting for its
    // minute floor. Bring that pending save forward to the local cadence.
    if (debounceTimerRef.current !== null && firstUnsavedEditAtRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = setTimeout(fireAutoSave, nextAutosaveDelay({
        now,
        lastEditAt: lastEditAtRef.current ?? now,
        firstUnsavedEditAt: firstUnsavedEditAtRef.current,
        lastSaveStartedAt: lastSaveStartedAtRef.current,
        foreignChangeAt: now,
      }));
    }
  }, [remotePendingForDoc, remoteUpdate, fireAutoSave]);

  // An undo can return to the old saved bytes while a different buffer is
  // already in flight. Once that PUT lands, the undo is a new unsaved edit.
  // #1461 U5.3 (S13): the live surface's content (`docText()`), read only
  // while the surface is dirty — a clean PM surface costs no serialize.
  useEffect(() => {
    if (saveState.status !== "saved" || debounceTimerRef.current !== null) return;
    if (pmMountedRef.current) {
      if (!pmDirtyRef.current) return;
      const current = docText();
      if (current !== null && current !== saveState.buffer) scheduleAutoSave();
      return;
    }
    if (liveDocRef.current !== saveState.buffer) scheduleAutoSave();
  }, [saveState, scheduleAutoSave]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => clearAutoSaveTimers(), [clearAutoSaveTimers]);

  // WEB-019: the shell's "leaving doc" boundary — see onRegisterBeforeLeave doc.
  const saveCurrent = useCallback((trigger: SaveTrigger) => {
    clearAutoSaveTimers();
    triggerSaveRef.current(trigger);
  }, [clearAutoSaveTimers]);

  const retainDepartureEdit = useCallback(() => {
    if (recoveryKey === null || !props.currentPrincipal || !canSuggestByCapability || state.status !== "loaded") return;
    const saved = docSaveStore.getState();
    const sameDocSaved = saved.status === "saved" && saved.ws === state.ws && saved.path === state.path;
    const knownSaved = sameDocSaved ? saved.buffer : lastSavedRef.current;
    const editor = pmRef.current?.editor;
    const pendingSuggestions = editor && !editor.isDestroyed
      ? scanPendingRegions(editor.state.doc).map((region) => ({
          before: region.segments.filter((segment) => segment.kind === "del").map((segment) => segment.text).join(""),
          after: region.segments.filter((segment) => segment.kind === "ins").map((segment) => segment.text).join(""),
        })) : [];
    // Suggest access can retain the proposal text, but cannot restore or save
    // a raw edit. Keep its document snapshot at the already authorized bytes.
    // #1461 U5.2: the live surface's content; a serialize failure keeps the
    // already authorized bytes (the pending suggestions still ride along).
    const recoveryContent = canEditByCapability ? (docText() ?? knownSaved) : knownSaved;
    if (recoveryContent === knownSaved && pendingSuggestions.length === 0) return;
    const pending = saved.status === "saving" && saved.ws === state.ws && saved.path === state.path
      ? saved.buffer : null;
    rememberEditRecovery(recoveryKey, {
      principalId: props.currentPrincipal.principalId,
      content: recoveryContent,
      savedContents: [...new Set([knownSaved, ...(pending === null ? [] : [pending])])],
      ...(pendingSuggestions.length === 0 ? {} : { pendingSuggestions }),
    });
  }, [recoveryKey, props.currentPrincipal, canEditByCapability, canSuggestByCapability, state, docSaveStore]);

  useEffect(() => docReadStore.registerAccessLossHandler?.((ws, path) => {
    if (state.status === "loaded" && state.ws === ws && state.path === path) retainDepartureEdit();
  }), [docReadStore, retainDepartureEdit, state]);

  // Explicit document actions must use the version of the bytes on screen.
  // The store resolves only after its queued follow-up has settled; adopt its
  // authoritative result here rather than waiting for a later React effect.
  const flushNow = useCallback(async (trigger: SaveTrigger = "manual"): Promise<
    { ok: true; versionId: string; contentHash: string } | { ok: false }
  > => {
    if (state.status !== "loaded" || markerAdopt.editingLocked || pmSerializeFailed) return { ok: false };
    const { ws, path } = state;
    clearAutoSaveTimers();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const current = docReadStore.getState();
      if (current.status !== "loaded" || current.ws !== ws || current.path !== path) return { ok: false };
      if (docSaveStore.getState().status === "stale") return { ok: false };
      // #1461 U5.2 (spec D6/D9): the save primitive saves the live surface's
      // content; a serialize failure settles nothing.
      const content = docText();
      if (content === null) return { ok: false };
      const savedBefore = docSaveStore.getState();
      if (content === lastSavedRef.current && savedBefore.status !== "saving") {
        const saved = savedBefore;
        // #1461 U5.3: nothing to save means the surface is clean.
        if (pmDirtyRef.current) setPmDirty(false);
        return {
          ok: true,
          versionId: baseRef.current,
          contentHash: saved.status === "saved" && saved.buffer === content
            ? saved.contentHash : (savedContentHash !== "" ? savedContentHash : current.contentHash),
        };
      }
      lastSaveStartedAtRef.current = Date.now();
      if (saveHeldRef.current(ws, path, trigger)) return { ok: false };
      await guardedSave(ws, path, content, baseRef.current, trigger);
      const after = docReadStore.getState();
      if (after.status !== "loaded" || after.ws !== ws || after.path !== path) return { ok: false };
      const saved = docSaveStore.getState();
      if (saved.status !== "saved" || saved.ws !== ws || saved.path !== path) return { ok: false };
      baseRef.current = saved.versionId;
      lastSavedRef.current = saved.buffer;
      setLastSaved(saved.buffer);
      if (saved.contentHash !== "") setSavedContentHash(saved.contentHash);
      if (saved.buffer === docText()) {
        firstUnsavedEditAtRef.current = null;
        if (pmDirtyRef.current) setPmDirty(false);
        return {
          ok: true,
          versionId: saved.versionId,
          contentHash: saved.contentHash,
        };
      }
    }
    return { ok: false };
  }, [state, markerAdopt.editingLocked, pmSerializeFailed, clearAutoSaveTimers, docReadStore, docSaveStore, savedContentHash, setPmDirty]);

  // #1461 U5: the marker-op gate's settle step (see `markerOpStore` at the top
  // of this component). "clean" — the op's document is not the open one, or
  // the surface holds exactly the saved bytes and nothing is saving — lets the
  // op through untouched. Otherwise it settles the save first: true once the
  // saved bytes are the surface's bytes, false when the save failed, went
  // stale or could not serialize (refused; that save's own banner says why).
  // Refreshed every render so a call after an await reads the latest state.
  settleBeforeMarkerOpRef.current = (ws: string, path: string): "clean" | Promise<boolean> => {
    if (state.status !== "loaded" || state.ws !== ws || state.path !== path) return "clean";
    const saved = docSaveStore.getState();
    const saving = saved.status === "saving" && saved.ws === ws && saved.path === path;
    if (!saving && !isDirtyNow()) return "clean";
    return flushNow("manual").then((settled) => settled.ok);
  };
  markerBaseAfterSettleRef.current = () => baseRef.current;

  const { mentionCompose } = useMentionCompose({
    rosterAvailable,
    rosterPartial,
  });
  const { handleRemoteUpdate, showRemoteUpdateBanner, showRemoteUpdateIndicator } = useRemoteUpdateDeferral({
    state,
    remoteUpdateStore,
    remoteUpdate,
    remotePendingForDoc,
    isDirtyNow,
    dirty,
    saveState,
    markerAdopt,
    docReadStore,
    clearAutoSaveTimers,
    triggerSaveRef,
  });

  const beforeLeaveRef = useRef<() => void>(() => {});
  beforeLeaveRef.current = () => {
    saveCurrent("navigate");
  };
  useEffect(() => {
    props.onRegisterBeforeLeave?.(() => beforeLeaveRef.current());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // run once on mount; the wrapper indirects through the ref for freshness

  /**
   * #1172 Unit 5: whether `doc` holds a pending type-over a flush could still
   * submit. The flush controller knows which regions its last pass refused
   * (a table cell no table-safe quote can anchor); before any pass, every
   * pending region counts.
   */
  function pendingTypeoverBlocks(doc: PMNode): boolean {
    const controller = suggestFlushControllerRef.current;
    return controller === null ? scanPendingRegions(doc).length > 0 : controller.hasSubmittablePending(doc);
  }

  const safeLeaveRef = useRef<() => Promise<boolean>>(async () => true);
  safeLeaveRef.current = async () => {
    if (state.status !== "loaded") return true;
    if (pmSerializeFailed) return false;
    if (mode === "suggest") {
      try {
        await flushPendingSuggestionsAndWait();
      } catch {
        return false;
      }
      const editor = pmRef.current?.editor;
      // #1172 Unit 5: a pending region the flush just refused (a table cell
      // no table-safe quote can anchor) is not work a stay would save, so it
      // never holds the navigation; every other pending region still does.
      if (
        (editor != null && !editor.isDestroyed && pendingTypeoverBlocks(editor.state.doc)) ||
        suggestPostingRef.current ||
        (suggestFlushControllerRef.current?.queuedCount ?? 0) > 0
      ) return false;
    }
    return (await flushNow("navigate")).ok;
  };
  useEffect(() => {
    props.onRegisterSafeLeave?.(() => safeLeaveRef.current());
    return () => props.onRegisterSafeLeave?.(async () => true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // WEB-020: Cmd/Ctrl-S — the sole explicit save trigger now that the manual
  // Save button is gone.
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent): void {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        clearAutoSaveTimers();
        triggerSave("manual");
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [triggerSave, clearAutoSaveTimers]);

  // WEB-019: window-close lifecycle boundary.
  useEffect(() => {
    function handleBeforeUnload(e: BeforeUnloadEvent): void {
      // A busy suggest-flush (posting, or a retained queue waiting to
      // resume) is a strand class this guard was missing — a tab
      // close/refresh here silently drops it with no unmount to run the
      // detached-completion handoff, since `beforeunload` never runs React's
      // own cleanup effects.
      const suggestFlushBusy =
        suggestPostingRef.current === true || (suggestFlushControllerRef.current?.queuedCount ?? 0) > 0;
      // Issue #451: a type-over still sitting in the editor (never flushed —
      // the caret hasn't left it and the idle timer hasn't fired yet) is
      // unsaved work too. It used to be missed here, so closing the tab lost
      // it with no prompt. Start its save now: if the user stays, it lands;
      // if they leave, the keepalive POST (marker-op-store.ts) outlives the
      // page.
      const pmEditor = pmRef.current?.editor ?? null;
      const typeoverPending = pmEditor !== null && !pmEditor.isDestroyed && pendingTypeoverBlocks(pmEditor.state.doc);
      const hasUnsaved =
        dirtyRef.current || saveStatusRef.current === "saving" || suggestFlushBusy || typeoverPending || pmSerializeFailed;
      if (!hasUnsaved) return;
      retainDepartureEdit();
      if (typeoverPending) pmRef.current?.flushPendingSuggestions();
      saveCurrent("beforeunload");
      // #1461 U5.3 (spec §7.7, S18): `hasUnsaved` above reads the dirty flag
      // (no serialize); `saveCurrent` serialized once, so this reuses that
      // memoized `docText()`. No content (a serialize failure, or a throw
      // here) means prompt — never a keepalive of nothing.
      let content: string | null;
      try {
        content = docText();
      } catch {
        content = null;
      }
      const body = content === null ? null : JSON.stringify({ content, baseVersionId: baseRef.current });
      if (
        body === null ||
        // Issue #1648: the document was deleted under this tab and its text
        // is only in this editor (every save is held, so `saveCurrent` above
        // sent nothing). Leaving would drop it: prompt. The edit-recovery
        // copy was retained above either way.
        deletedElsewhereRef.current ||
        !fitsKeepalive(body) ||
        saveStatusRef.current === "saving" ||
        saveStatusRef.current === "stale" ||
        saveStatusRef.current === "failed" ||
        remotePendingForDoc ||
        pmSerializeFailed ||
        markerAdopt.editingLocked ||
        suggestFlushBusy ||
        typeoverPending
      ) {
        e.preventDefault();
        e.returnValue = "";
      }
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [saveCurrent, retainDepartureEdit, remotePendingForDoc, pmSerializeFailed, markerAdopt.editingLocked]);

  // Issue #451: flush a pending type-over when the page is hidden or being
  // torn down. `beforeunload` (above) only covers desktop close/refresh and
  // only prompts; a mobile browser backgrounding or discarding the tab fires
  // `visibilitychange`/`pagehide` and nothing else. The flush is the same
  // imperative full flush a mode switch uses — the controller dedupes a
  // region already queued or POSTed, so firing on both events (and after
  // `beforeunload` already flushed) never double-posts — and the type-over
  // POST it starts is `keepalive` (marker-op-store.ts), so it survives the
  // page going away. A no-op outside Suggesting (no capture plugin mounted)
  // or with nothing pending.
  useEffect(() => {
    const flushOnHide = (): void => {
      retainDepartureEdit();
      saveCurrent("hidden");
      if (mode !== "suggest") return;
      try {
        pmRef.current?.flushPendingSuggestions();
      } catch (err) {
        console.error("[document-view] hide-time suggest flush failed", err);
      }
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") flushOnHide();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flushOnHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flushOnHide);
    };
  }, [mode, saveCurrent, retainDepartureEdit]);

  // Issue #451: fold every scoped marker-op transition into the type-over
  // save strip's state (see `nextTypeoverSaveState` — it ignores op kinds
  // that are not a type-over save or a note on the strip's own marker).
  useEffect(() => {
    setTypeoverSave((prev) => nextTypeoverSaveState(prev, markerOpState));
  }, [markerOpState]);
  // #1172 Unit 5 / #1466: a re-projection (an adoption landing, a mode
  // switch) wipes every pending mark, a refused region's included. The
  // refusal is NOT cleared with them: its reason says the change was not
  // sent, and clearing it made a typed proposal vanish unexplained. It clears
  // on the next flush that refuses nothing, a type-over save, or a doc switch.

  // WEB-006: once the server has durably accepted a marker op, close the
  // composer (independent of whether the daemon's canonical content has been
  // adopted into the buffer yet — see `markerAdopt` above, which owns
  // advancing base/refetching/applying the actual bytes). silentRefresh
  // (NOT open()) so the composer/chip compose surfaces stay mounted
  // (binding invariant: composed text is never discarded).
  useEffect(() => {
    if (markerOpState.status !== "succeeded") return;
    setComposing(null);
  }, [markerOpState.status, markerOpState.status === "succeeded" ? markerOpState.versionId : null]); // eslint-disable-line react-hooks/exhaustive-deps

  // Review iteration 1: once `markerAdopt` has actually replaced the buffer
  // with the daemon's canonical bytes (NOT on bare op-success), advance
  // base/lastSaved/liveDoc to match — the post-adopt buffer is exactly as
  // "saved" as the pre-op one was (the marker bytes it now contains are
  // already durably persisted server-side) — and cancel the autosave timer
  // CM's own updateListener armed in reaction to the adopt dispatch (that
  // content is already on disk; the timer would otherwise fire a redundant,
  // harmless-but-pointless no-op PUT). `state` is guaranteed fresh at the
  // render where `justAdoptedOpKind` first flips non-null, since both come
  // from the same docReadStore snapshot.
  //
  // Review iteration 2 (code-reviewer suggestion): guarded on
  // `state.versionId` (each successful adopt lands a distinct, monotonically
  // advancing versionId — this codebase's versionId is the git tip) rather
  // than a boolean flag reset 1200ms after `justAdoptedOpKind` clears. The
  // old boolean-flag guard skipped this advance entirely for a second
  // marker op fired within that 1200ms window: a same-kind repeat (e.g.
  // resolve→resolve) left the effect's dependency unchanged so it never
  // re-ran at all, and a different-kind second op re-ran the effect but
  // `adoptAdvancedRef` was still `true` so it returned immediately. Keying on
  // `versionId` instead makes every distinct adopt advance exactly once
  // regardless of timing (not itself a correctness bug — a separate effect
  // below still advances `baseRef` from `state.versionId` on every "loaded"
  // render, and the skipped redundant PUT was idempotent — but this closes
  // the gap cleanly rather than leaving it to that fallback).
  const adoptAdvancedVersionRef = useRef<string | null>(null);
  useEffect(() => {
    if (markerAdopt.justAdoptedOpKind === null) return;
    if (state.status !== "loaded") return;
    if (adoptAdvancedVersionRef.current === state.versionId) return;
    // #1461 U5 (defence in depth): only a surface that actually holds these
    // bytes is marked clean at them. This effect also re-runs when the read
    // store moves on inside the one-shot window; over a surface that has
    // since taken an edit (or never took the adopt), advancing `lastSaved`
    // and clearing the dirty bit would mark unsaved bytes saved.
    if (docText() !== state.content) return;
    adoptAdvancedVersionRef.current = state.versionId;
    clearAutoSaveTimers();
    // #1461 U5.3 (S21): the CodeMirror mirror moves only where CodeMirror is
    // the surface (Code, non-markdown); the PM surface just took these bytes
    // (`adoptIntoLiveSurface`) and is clean.
    if (!pmMountedRef.current) {
      liveDocRef.current = state.content;
      setLiveDoc(state.content);
    }
    setPmDirty(false);
    lastSavedRef.current = state.content;
    setLastSaved(state.content);
    baseRef.current = state.versionId;
    setAdoptRev((rev) => rev + 1);
    // Dep includes state's versionId (not just `justAdoptedOpKind`): a
    // same-kind repeat op (e.g. resolve→resolve) sets `justAdoptedOpKind` to
    // the SAME string it already was, which React bails out of re-rendering
    // for (Object.is-equal state update) — the effect would never re-run for
    // that second op if it depended on `justAdoptedOpKind` alone, even though
    // `state` (a separate docReadStore subscription) really did advance to a
    // new versionId and the component re-rendered because of it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markerAdopt.justAdoptedOpKind, state.status === "loaded" ? state.versionId : null]);

  // AT-64 fix: check-and-resolve pass for `suggestAdoptWaitersRef` (see its
  // own doc comment above, and `waitForSuggestAdopt` below, for the full
  // rationale). `baseRef` is a plain ref — mutating it never itself
  // schedules a render — so this can't depend on `baseRef.current` directly;
  // instead it re-runs on the same signals that change alongside the adopt
  // effect immediately above actually mutating `baseRef.current`:
  // `liveDoc` (that effect calls `setLiveDoc(state.content)` in the SAME
  // synchronous pass that sets `baseRef.current = state.versionId`, so by
  // the time this effect observes the resulting `liveDoc` re-render,
  // `baseRef.current` has already advanced) and `markerAdopt.editingLocked`
  // (use-marker-op-adopt.ts's own adopt-landing effect flips this back to
  // `false` in the same tick it advances the read-store content this effect
  // above consumes). Reading `baseRef.current` directly (rather than
  // snapshotting it into a dep) is required either way, since it's never
  // itself a valid effect dependency.
  useEffect(() => {
    // Restructured (typeover-drain fix): the waiter-resolution loop is
    // guarded by its own length check below, but `resumeDrain()` must run
    // even when there are NO waiters — an adoption landing is exactly when a
    // retained queue (left by a failed submit or an adopt-timeout) can
    // proceed against a fresh base, and it is the ONLY signal that can
    // revive descriptors whose regions' marks that same adoption wiped (a
    // flush trigger can't: it early-returns with no pending marks to
    // snapshot).
    if (suggestAdoptWaitersRef.current.length > 0) {
      const stillWaiting: SuggestAdoptWaiter[] = [];
      for (const waiter of suggestAdoptWaitersRef.current) {
        if (baseRef.current === waiter.versionId || baseRef.current !== waiter.preSubmitBase) {
          waiter.resolve();
        } else {
          stillWaiting.push(waiter);
        }
      }
      suggestAdoptWaitersRef.current = stillWaiting;
    }
    // resumeDrain() must NOT run unconditionally. Two regressions this gate
    // closes, both introduced by the unconditional wiring this replaced:
    //   - Inflight-op regression: this effect also fires the instant
    //     `editingLocked` flips TO true, i.e. exactly when some OTHER marker
    //     op is just STARTING (the realistic trigger is the failure-banner
    //     Retry, which calls `markerOpStore.submit` directly, bypassing this
    //     controller entirely). If a retained descriptor's resumeDrain()
    //     raced in then, its `submit` would call `markerOpStore.submit`
    //     while the store is ALREADY inflight with that other op — the
    //     store's inflight-dedup (marker-op-store.ts's `submit`) silently
    //     drops our call and hands back the OTHER op's promise. `getState()`
    //     then reports the OTHER op's "succeeded", and the drain would
    //     wrongly treat OUR descriptor as POSTed (dropped from `queue`,
    //     absorbed into `submitted`) even though it was never sent — a
    //     permanent, silent loss. See the op-identity check in the `submit`
    //     binding below for the defense-in-depth half of this same fix.
    //   - Dirty-buffer regression: `liveDoc` is a dep, and it changes on
    //     every CM6 keystroke in code mode. A queue retained from an earlier
    //     suggest-mode failure must not start posting mid-typing: a submit's
    //     eventual adoption replaces the WHOLE buffer (`addToHistory:false`),
    //     destroying unsaved local edits.
    //   - Settled-failure regression: a SETTLED failure ("failed"/"stale")
    //     is not the same as "safe" just because it isn't "posting" — it is
    //     the store sitting there for the user, owned by its failure
    //     banner's explicit Retry. This effect also fires on the transition
    //     INTO "failed"/"stale" (that's a `markerOpState.status` change
    //     too), so resuming on those statuses lets one drain failure
    //     self-drive the NEXT one: each failed/stale transition resumes the
    //     retained tail against the same base, which can fail again,
    //     re-firing this same gate — silently emptying the queue one
    //     telemetered failure at a time with no user action in between, and
    //     displacing the failed op's own banner (whose Retry may be the only
    //     way back for a descriptor whose marks a mid-drain adoption already
    //     wiped). See `canAutoResumeSuggestDrain`'s own doc comment.
    // Gate: only resume when starting a marker op is actually safe —
    // `canAutoResumeSuggestDrain` (only "idle"/"succeeded" are safe;
    // "posting" is inflight, "failed"/"stale" are settled failures owned by
    // their banner's explicit Retry), `editingLocked` is false, and the
    // buffer is clean (`!dirty`), mirroring the exact convention the
    // comment/reply/resolve/assign/accept/reject handlers already gate on.
    //
    // CRITICAL — this must still run even when there are ZERO waiters (the
    // `if` above only governs waiter resolution, not this call): an adoption
    // landing is the ONLY signal that can revive a queue whose regions' marks
    // that SAME adoption just wiped (a flush trigger can't — it early-returns
    // with no pending marks left to snapshot). Re-gating this behind the
    // waiter-length check would reopen the original stranded-queue loss the
    // whole resume wiring exists to fix. A queue that stays retained because
    // this gate held is NOT abandoned: it's revived later by the next
    // clean-buffer adoption landing (this same effect, next time it's safe),
    // a later flush trigger (cursor-leave/blur/mode-switch re-snapshotting
    // the still-pending region), or the doc-switch/unmount detached-
    // completion handoff below.
    // #1461 U5.3 (S22): `adoptRev` is the adopt signal (`liveDoc` no longer
    // moves in the PM modes), and the clean gate is exact (`isDirtyNow`).
    if (canAutoResumeSuggestDrain(markerOpState.status) && !markerAdopt.editingLocked && !dirty && !isDirtyNow()) {
      suggestFlushControllerRef.current?.resumeDrain();
    }
  }, [markerAdopt.editingLocked, adoptRev, liveDoc, markerOpState.status, dirty]); // eslint-disable-line react-hooks/exhaustive-deps

  // QA AT-35: adopt an EXTERNAL on-disk change (`workspace.file.changed` →
  // connection-screens.tsx's `docReadStore.silentRefresh`) into the live CM
  // buffer, so a clean, already-open doc silently picks up an edit made
  // outside DraftMesh (another editor, git, an agent) instead of just
  // updating the read-store's cache underneath an unchanged buffer.
  //
  // `shouldSilentRefreshOnFileChange` (connection-screens.tsx) already
  // refuses to even issue the refresh while a save is in flight/stale/failed
  // — but it has no visibility into a LOCAL edit that hasn't reached
  // `docSaveStore` yet (the autosave debounce hasn't fired), so this effect
  // re-checks the buffer itself (`dirty`) before touching it: a dirty buffer
  // is precious and must never be clobbered by a background refresh (same
  // rule the marker-op adopt effect above enforces). Also skips while a marker-op adopt is in flight
  // (`markerAdopt.editingLocked`) so the two adopt paths can't race each
  // other's dispatch into the same CM view. Reuses `adoptCanonicalContent`
  // (the same minimal-diff, `addToHistory:false` primitive the marker-op
  // adopt path uses) so undo history and selection-mapping behave
  // identically either way; it's a no-op if the buffer already matches.
  //
  // IMPORTANT (found via a live repro of AT-25/26 breaking after this effect
  // was first added): `docReadStore`'s `state.content` is ONLY ever advanced
  // by an explicit open()/silentRefresh() — a successful LOCAL save
  // (docSaveStore, above) never touches it. So immediately after any local
  // save, `state.content` legitimately still holds the pre-save bytes (it
  // just hasn't caught up yet) while `dirty` has already gone back to false
  // — a naive "buffer clean AND state.content differs from the buffer" check
  // fires on that gap and clobbers the just-saved edit with the stale
  // pre-save snapshot. The fix: only ever treat a `state.content` value as an
  // external change to adopt on the render where it actually TRANSITIONS
  // (differs from what `state.content` was on the previous render for this
  // same doc) — never merely because it happens to differ from the buffer.
  // A transition that arrives while the buffer is dirty is intentionally
  // dropped rather than queued (matches `shouldSilentRefreshOnFileChange`'s
  // own "never queue, only reconsider on the next real event" behavior).
  const prevReadRef = useRef<{ key: string; content: string } | null>(null);
  useEffect(() => {
    if (state.status !== "loaded") {
      prevReadRef.current = null;
      return;
    }
    const key = `${state.ws}::${state.path}`;
    const prev = prevReadRef.current;
    const isTransition = prev !== null && prev.key === key && prev.content !== state.content;
    prevReadRef.current = { key, content: state.content };
    if (!isTransition) return;
    if (seededKeyRef.current !== key) return;
    // #1461 U5.2: dirtiness and the compare are read live from the surface
    // (`isDirtyNow`, `docText`), and the bytes go straight to it — ProseMirror
    // re-projects in Read, Suggest and Edit (no CM → PM mirror any more), the
    // CodeMirror buffer takes them in Code.
    if (isDirtyNow() || markerAdopt.editingLocked) return;
    if (state.content === docText()) return;
    foreignChangeAtRef.current = Date.now();
    if (!adoptIntoLiveSurface(state.content)) return;
    // In Code (and non-markdown) the CM dispatch runs through EditorSurface's
    // onDocChange like any other change, which (same as an ordinary
    // keystroke) arms the autosave debounce — cancel it, exactly as the
    // marker-op adopt effect above does, since these bytes are already
    // durably on disk.
    clearAutoSaveTimers();
    // #1461 U5.3 (S23): as the marker-op advance above.
    if (!pmMountedRef.current) {
      liveDocRef.current = state.content;
      setLiveDoc(state.content);
    }
    setPmDirty(false);
    lastSavedRef.current = state.content;
    setLastSaved(state.content);
    baseRef.current = state.versionId;
    setAdoptRev((rev) => rev + 1);
  }, [state, dirty, markerAdopt.editingLocked, clearAutoSaveTimers]); // eslint-disable-line react-hooks/exhaustive-deps

  // WEB-011: clear a marker→chip nav flash after one animation beat.
  useEffect(() => {
    if (flashedMarkerId === null) return;
    const t = setTimeout(() => setFlashedMarkerId(null), 1200);
    return () => clearTimeout(t);
  }, [flashedMarkerId]);

  useEffect(() => {
    if (markerOpState.status !== "stale") return;
    const { ws, path } = markerOpState;
    void docReadStore.silentRefresh(ws, path);
  }, [markerOpState.status]); // eslint-disable-line react-hooks/exhaustive-deps


  const {
    sectionHighlightTimeoutRef,
    sectionAnnouncement,
    setSectionAnnouncement,
    sectionNotFound,
    setSectionNotFound,
    markerNotice,
    setMarkerNotice,
    copyLinkMessage,
    setCopyLinkMessage,
    copyLinkFallbackUrl,
    setCopyLinkFallbackUrl,
    copyLinkTarget,
    setCopyLinkTarget,
    revealRefused,
    setRevealRefused,
  } = useRevealNotices();

  // STORY-009/Phase 2b: same "ref mutation alone doesn't re-render" problem,
  // for the live PM `Editor` instance — ProseToolbar (edit mode) and the
  // PM-surface anchor path (both modes) need one to read/drive. Unlike CM6
  // (which stays mounted-but-hidden across mode switches), PmEditor unmounts
  // whenever the mode leaves the PM surface (see the `pmMounted ? ... :
  // null` mount below), and remounts with each document session. #1460 U4:
  // it no longer remounts across edit<->suggest (one editor, a live `mode`
  // prop), so the reset is keyed on those two unmounts only (the effects
  // below). `useEditor`'s `immediatelyRender: false` means a NEW instance's
  // own `editor` value (and therefore its onReady->handlePmReady call) can't
  // become non-null until a LATER commit than the one that mounted it — so
  // these resets can never clobber a value the new instance just set; they
  // only ever clear a reference to an instance that's being torn down.
  //
  // Declared HERE (issue #160), above the section deep-link consume effects,
  // rather than down with the other editor-readiness wiring: those effects
  // hold a pending reveal until the PM editor is ready, so they list
  // `readyPmEditor` in their deps — which must be initialized before their
  // dep arrays are evaluated at render time.
  const [readyPmEditor, setReadyPmEditor] = useState<PmEditorInstance | null>(null);
  const handlePmReady = useCallback((editor: PmEditorInstance) => {
    setReadyPmEditor(editor);
    // Phase 2b: cache the schema PROACTIVELY, the moment ANY PM editor
    // (edit or suggest) becomes ready — not just lazily inside getParse.
    // This is what makes a "destroy"-cause flush safe even when it's the
    // VERY FIRST flush ever attempted for a region (e.g. the user types a
    // pending suggestion, then immediately navigates to a different
    // document before any cursor-leave/blur ever fires): by the time that
    // first flush runs, a doc-changing transaction has already happened,
    // which can only occur after this onReady call already populated the
    // cache. See `pmSchemaCacheRef`'s own doc comment for the full race.
    pmSchemaCacheRef.current = editor.schema;
  }, []);
  // #1460 U4: keyed on the document session, no longer on `mode` — Edit and
  // Suggest share one mounted editor, whose onReady fires once per mount, so
  // a mode-keyed reset would leave it null for the rest of the session.
  // PmEditor still unmounts when the mode leaves the PM surface (Code); the
  // second effect nulls it then. View, Suggest and Edit share the one editor.
  const pmSessionKey = seed?.mountId ?? null;
  useEffect(() => {
    setReadyPmEditor(null);
  }, [pmSessionKey]);
  useEffect(() => {
    if (!pmMounted) setReadyPmEditor(null);
  }, [pmMounted]);

  const { requestReveal } = useDeepLinkReveal({
    pmRef,
    viewRef,
    docText,
    sectionHighlightTimeoutRef,
    setSectionAnnouncement,
    pendingFragment,
    setPendingFragment,
    pendingOffset,
    setPendingOffset,
    pendingMarker,
    setPendingMarker,
    state,
    seed,
    mode,
    pmMounted,
    readyPmEditor,
    setSectionNotFound,
    setMarkerNotice,
    currentValidMarkers: () => currentValidMarkers(),
    revealCommentChip: (markerId: string) => revealCommentChip(markerId),
    expandCommentsPanel,
    setResolvedOpen,
    // #1700: thunks, because the two stale overlays are derived by
    // useLatestAndCombine below. Combine first: it hides the whole article.
    liveSurfaceStandIn: () =>
      showingCombineView ? "combine" : showingLatestOverlay ? "latest" : previewContent !== null ? "preview" : null,
    // What "Back to the current version" and "Back to my edits" do.
    leaveStandIn: () => {
      setApprovedPreviewOpen(false);
      setPreviewContent(null);
      setViewingLatest(false);
    },
    setRevealRefused,
  });

  const {
    latest,
    latestLoadFailed,
    setLatestLoadFailed,
    setLatestLoadRetry,
    showingLatestOverlay,
    showingCombineView,
    combineOurs,
    canModify,
    handleCombineApply,
  } = useLatestAndCombine({
    saveState,
    foreignChangeAtRef,
    clearAutoSaveTimers,
    state,
    request,
    viewingLatest,
    combineOpen,
    docText,
    lastSaved,
    liveDoc,
    pmDirty,
    previewContent,
    adoptIntoLiveSurface,
    pmMountedRef,
    mode,
    setPmDirty,
    lastSavedRef,
    liveDocRef,
    setLiveDoc,
    setCombineOpen,
    setViewingLatest,
    docSaveStore: heldDocSaveStore,
  });

  const {
    htmlFrameActive,
    jsonViewActive,
    htmlFrameRef,
    htmlFrameStale,
    htmlFrameSelection,
    pendingJsonWrite,
    htmlDocKey,
    handleHtmlFrameRefresh,
    handleJsonWriteConfirm,
    handleJsonWriteDecline,
  } = useHtmlFrameBridge({
    isHtmlDoc,
    mode,
    previewContent,
    showingLatestOverlay,
    showingCombineView,
    isJsonDoc,
    isGrefDoc,
    state,
    setReadSelPos,
    props,
    saveCurrent,
    setPendingFragment,
    docWs,
    request,
    liveDocRef,
    proseContainerRef,
  });

  const handleDocChange = useCallback((next: string) => {
    liveDocRef.current = next;
    setLiveDoc(next);
    const activeSave = docSaveStore.getState();
    const savingDifferentBytes = activeSave.status === "saving" && activeSave.buffer !== next;
    if (next === lastSavedRef.current && !savingDifferentBytes) {
      firstUnsavedEditAtRef.current = null;
      clearAutoSaveTimers();
    } else {
      scheduleAutoSave();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduleAutoSave, clearAutoSaveTimers, docSaveStore]);

  // #1461 U5.3 (spec §7.2, S30): PmEditor's `onEdited` — a user edit landed
  // on the ProseMirror surface. Nothing is serialized here (the per-keystroke
  // serialize-and-diff into the hidden CodeMirror buffer is gone): the first
  // edit flips the dirty bit, every edit re-arms the autosave debounce, and
  // the save serializes once (`docText()`). Edit only — Suggest captures
  // pending regions and never changes the document's bytes, and Read is not
  // editable. Reads refs, so a stable callback keeps PmEditor's memo.
  const handlePmEdited = useCallback(() => {
    // S04: only while a serialize failure is live does an edit serialize —
    // the edit may have fixed what failed, and the banner, the disabled mode
    // controls and `flushNow` must not wait for the next autosave to learn it.
    if (pmSerializeFailedRef.current && pmRef.current?.serialize() != null) setPmSerializeFailed(false);
    if (docModeRef.current !== "edit") return;
    if (!pmDirtyRef.current) setPmDirty(true);
    scheduleAutoSave();
  }, [scheduleAutoSave, setPmDirty]);

  // #1461 U5.2 (spec §7.3/7.11): PmEditor's `onReprojected` — an adopt's
  // re-projection has LANDED. Only now does the last known committed source
  // advance: the pre-adopt suggest flush, which ran inside that
  // re-projection, had to see the OLD source, or `pruneSubmitted` would evict
  // a just-submitted descriptor as stale and the flush would re-post it (a
  // duplicate suggestion marker). `pmSource` follows too, for the empty-state
  // line and `docText()`'s before-the-handle fallback; PmEditor reads
  // `source` only at mount (#1461 U5.5).
  const handlePmReprojected = useCallback((source: string) => {
    lastKnownCommittedSourceRef.current = source;
    setPmSource(source);
    setReprojectionRev((rev) => rev + 1);
  }, []);

  // Defensive: PmEditor's serialize() threw a serialize error (see
  // PmSerializeError's doc comment). Surfaces PmSerializeFailureBanner and
  // telemeters the failure; never touches pmSource/liveDoc
  // — the buffer this session started with is left exactly as-is. A plain
  // function (not useCallback), same as handleIslandDeepLink below — PmEditor
  // reads this through its own onSerializeErrorRef freshness pattern; it
  // reaches PmEditor through `pmStableHandlers` below (#498).
  function handlePmSerializeError(error: unknown): void {
    setPmSerializeFailed(true);
    if (state.status === "loaded") {
      const kind = error instanceof PmSerializeError ? error.kind : "unknown";
      const typeName = error instanceof PmSerializeError ? error.typeName : "unknown";
      telemetry?.emit("web.edit.serialize_error", { ws: state.ws, kind, typeName });
    }
  }

  const { panelMarkerSets, suggestionTables } = usePanelDerivations({ state });

  // #498: PmEditor's `onSuggestFlush`/`suggestGuard`, built once per flush
  // controller rather than as fresh lambdas every render (which defeated
  // PmEditor's memo). Keyed on the controller instance, NOT routed through a
  // latest-render ref, to keep STORY-017's guarantee (see the capture of
  // `suggestController` in the loaded render): a trailing "destroy"-cause
  // flush from an unmounting PmEditor must reach the controller of ITS OWN
  // doc session, never one built for whatever document loaded since. The
  // controller is itself stable for a whole doc session, so this is stable
  // too. A null controller keeps the old lambdas' behaviour: flush drops,
  // guard reports nothing pending.
  const [pmSuggestPropsCache] = useState(() => new WeakMap<SuggestFlushController, PmSuggestProps>());
  function pmSuggestPropsFor(controller: SuggestFlushController | null): PmSuggestProps {
    if (controller === null) return NULL_PM_SUGGEST_PROPS;
    let props = pmSuggestPropsCache.get(controller);
    if (props === undefined) {
      props = {
        onSuggestFlush: (regions, cause, doc) => controller.handleFlush(regions, cause, doc),
        suggestGuard: { hasUnsnapshotPending: (doc) => controller.hasUnsnapshotPending(doc) },
      };
      pmSuggestPropsCache.set(controller, props);
    }
    return props;
  }

  // Mirrors editor-shell.tsx's `marginView` pattern: a ref mutation alone
  // wouldn't trigger the re-render needed to mount AnnotationMargin/
  // MarkerBodyLayer, which both need a live `EditorView` instance to read
  // geometry from.
  const [readyView, setReadyView] = useState<EditorView | null>(null);
  const { readyViewAccess, marginGeometry } = useMarginGeometry({
    readyView,
    state,
    pmRef,
    readyPmEditor,
    pmMounted,
    selectedMarkerId,
    setSelectedMarkerId,
    docText,
    lastSaved,
  });
  const handleReady = useCallback((view: EditorView) => {
    viewRef.current = view;
    setReadyView(view);
  }, []);
  // #1461 U5.5 (S33): the CodeMirror view mounts only where it is the model
  // (markdown Code, every non-markdown format), so leaving Code unmounts it.
  // Let go of it then, so nothing reads or dispatches into a destroyed view —
  // unless a remount has already handed over a newer one.
  const handleCmDestroy = useCallback((view: EditorView) => {
    if (viewRef.current !== view) return;
    viewRef.current = null;
    setReadyView(null);
    setCmSelection(null);
  }, []);

  const {
    pmSuggestActive,
    pmAnchorSurfaceActive,
    pmSelectionRange,
    currentPmParse,
    pmAnchorInputs,
    currentPmAnchorResult,
    currentPmIslandSelection,
    currentPmCommentFallbackAnchor,
  } = pmAnchorReaders({ mode, pmMounted, readyPmEditor, pmRef, docText });

  /**
   * Phase 2b: lazily builds (once per doc session) the suggest-capture flush
   * controller that bridges PmEditor's `onSuggestFlush`/`suggestGuard` to the
   * real network submission — see pm-suggest-flush.ts's module doc comment
   * for the snapshot-all-before-first-POST contract this implements.
   * `getParse`/`submit` close over refs (never render-scoped values) since
   * the controller outlives any single render.
   */
  function getSuggestFlushController(): SuggestFlushController | null {
    // Checked FIRST, before the loaded-status guard below (STORY-017
    // hardening): a flush that arrives while THIS doc session is mid-
    // transition (e.g. a trailing destroy-cause flush racing a doc switch,
    // where `state` has already moved on) must still reach the EXISTING
    // controller for the session it actually belongs to, rather than being
    // dropped just because `state.status` isn't currently "loaded". Creating
    // a brand-new controller still requires a loaded state (below) — this
    // only changes what happens when one already exists.
    if (suggestFlushControllerRef.current !== null) return suggestFlushControllerRef.current;
    if (state.status !== "loaded") return null;
    // Captured at creation, NOT read per-POST: the controller is strictly
    // per-doc-session (reset on every fresh doc-open above), so a drain that
    // outlives a navigation away must keep POSTing to the document its
    // regions came from — reading a live ref here would silently retarget
    // leftover descriptors at whatever doc loads next.
    const controllerDoc = { ws: state.ws, path: state.path };
    suggestControllerDocRef.current = controllerDoc;
    suggestFlushControllerRef.current = createSuggestFlushController({
      // #1460 U4: stays WHOLE-document (`parseMarkdownToPm` hydrates anything
      // still pending): a flush runs in Suggest, whose editable view the input
      // guard already projected in full, and its payload must see every block.
      getParse: (flushingSchema) => {
        // #1461 U5.2 (spec §7.11): the bytes the flushing doc's regions are
        // pending against — Suggest's committed source, which stays constant
        // through a Suggest session and moves only AFTER a re-projection's
        // pre-adopt flush (pm-editor.tsx `reproject`). A trailing
        // "destroy"-cause flush after unmount (`pmRef` already null) parses
        // the last one seen.
        const live = pmRef.current;
        const source = live !== null ? live.committedSource() : lastKnownCommittedSourceRef.current;
        lastKnownCommittedSourceRef.current = source;
        // #1172 Unit 4: the flushing doc's own schema wins — Edit's carries
        // table nodes and Suggest's does not, so the live editor (or the cache)
        // may be the wrong one for a trailing flush across a mode switch.
        if (flushingSchema !== undefined) return parseMarkdownToPm(source, flushingSchema);
        // Cache the schema rather than only ever reading `pmRef.current` —
        // a trailing "destroy"-cause flush can fire after PmEditor has
        // already unmounted and cleared the ref (see `pmSchemaCacheRef`'s
        // doc comment above), so this must survive that instead of throwing.
        const editor = pmRef.current?.editor;
        if (editor) pmSchemaCacheRef.current = editor.schema;
        const schema = pmSchemaCacheRef.current;
        // Only reachable if a flush fires before ANY PM editor has EVER been
        // live this whole app session — `pmSchemaCacheRef` is intentionally
        // never reset on a doc switch (see its own doc comment: a schema is
        // a projection-wide constant, not per-document), so a trailing flush
        // from a PREVIOUS document still finds it here. A bug signal, not a
        // user path.
        if (schema === null) {
          throw new Error("[document-view] suggest flush getParse called with no live or cached PM schema");
        }
        return parseMarkdownToPm(source, schema);
      },
      telemetry,
      // #1172 Unit 5: a type-over in a table cell that no table-safe quote
      // can anchor is refused, not POSTed; the strip says why, until a later
      // flush refuses nothing or a type-over save moves it on.
      onRefused: (reason) => {
        // #1466: the refusal rides beside a save from the same flush rather
        // than being overwritten by it (see `withTypeoverRefusal`).
        setTypeoverSave((prev) => withTypeoverRefusal(prev, reason));
      },
      onPostingChange: (posting) => {
        suggestPostingRef.current = posting;
        setSuggestPosting(posting);
        if (!posting) {
          const waiters = suggestIdleWaitersRef.current;
          suggestIdleWaitersRef.current = [];
          waiters.forEach((resolve) => resolve());
        }
      },
      submit: async (d) => {
        // #1461 U5: the marker-op gate, taken explicitly HERE rather than
        // inside `markerOpStore.submit` — it may save, which moves `baseRef`,
        // and `preSubmitBase` below must be read after that move or
        // `waitForSuggestAdopt` would see the save's base change as this op's
        // adoption and let the drain's next descriptor post early (AT-64). A
        // refusal throws: the drain keeps this descriptor (and the rest of
        // the queue), and a switch waiting on it is refused.
        const settled = settleBeforeMarkerOpRef.current(controllerDoc.ws, controllerDoc.path);
        if (settled !== "clean" && !(await settled)) {
          const view = pmRef.current?.editor?.view;
          if (view) clearScheduledFlushes(view);
          throw new Error("suggest flush submit refused: the document's unsaved bytes did not save");
        }
        // Captured after the gate, before the submit: this is the base the
        // POST is actually sent with, reused below as `waitForSuggestAdopt`'s
        // match-or-newer anchor (see that function's doc comment).
        const preSubmitBase = baseRef.current;
        await submitSuggestion(
          markerOpStore,
          controllerDoc.ws,
          controllerDoc.path,
          { quote: d.anchor, spliceByteOffset: d.spliceByteOffset },
          payloadFromDescriptor(d),
          "",
          preSubmitBase,
          [],
          "typeover"
        );
        // MarkerOpStore.submit() never rejects (see pm-suggest-flush.ts's
        // SuggestFlushSubmit doc comment) — inspect the store's own state and
        // throw here so the controller's drain treats this as a failed
        // submit (stop the drain, retain the rest of the queue) instead of
        // silently treating a 412/failed op as success.
        const opState = markerOpStore.getState();
        if (opState.status !== "succeeded") {
          const view = pmRef.current?.editor?.view;
          if (view) clearScheduledFlushes(view);
          throw new Error(`suggest flush submit did not succeed: status=${opState.status}`);
        }
        // Defense-in-depth for the resume-gate fix above: `markerOpStore`
        // dedupes concurrent submits — if some OTHER marker op (e.g. a
        // failure-banner Retry) was already inflight when the resume gate's
        // wiring above ever slipped, `markerOpStore.submit` above would have
        // silently returned THAT other op's in-flight promise instead of
        // actually POSTing this descriptor, and `getState()` just now would
        // report the OTHER op's "succeeded" — structurally indistinguishable
        // from our own success unless checked here. Verify the succeeded op
        // is actually OURS (same kind + anchor + payload as `d`) before
        // treating it as this descriptor's success; on mismatch, throw so the
        // drain's existing failure path retains `d` and telemeters
        // flush_drain_failed, rather than falsely absorbing a never-POSTed
        // descriptor into the dedupe memory (a permanent silent loss).
        const expectedPayload = payloadFromDescriptor(d);
        const opMatches =
          opState.op.kind === "addSuggestion" &&
          opState.op.anchor.quote === d.anchor &&
          opState.op.anchor.spliceByteOffset === d.spliceByteOffset &&
          opState.op.payload.op === expectedPayload.op &&
          (expectedPayload.op === "delete" ||
            (opState.op.payload.op !== "delete" && opState.op.payload.replacement === expectedPayload.replacement));
        if (!opMatches) {
          const view = pmRef.current?.editor?.view;
          if (view) clearScheduledFlushes(view);
          throw new Error(
            "suggest flush submit was superseded by a concurrent marker op — markerOpStore's inflight-dedup resolved this await with a DIFFERENT op's success"
          );
        }
        // Deliberately does NOT advance baseRef ITSELF here — the existing
        // use-marker-op-adopt.ts pipeline (markerAdopt) owns adoption and
        // base advancement for every marker op, including this one, exactly
        // as it already does for edit mode's comment/suggestion/reply/
        // resolve ops.
        //
        // AT-64 fix: this `submit` MUST NOT resolve "adopted" until that
        // adoption has actually landed (match-or-newer — see
        // `waitForSuggestAdopt`'s doc comment). The controller's `drain`
        // (pm-suggest-flush.ts) awaits one `submit` at a time — if this
        // resolved the instant the store reported "succeeded" (before
        // `markerAdopt` re-fetched + adopted the canonical bytes), the
        // drain's NEXT descriptor would immediately POST against the
        // now-stale pre-adopt base and 412 against THIS op's own write. A
        // cross-block sweep spanning two paragraphs produces exactly two
        // pending regions, and the drain's documented failure contract drops
        // only the descriptor that actually failed — so the second region's
        // marker silently never got submitted, and pruneSubmitted's memory
        // of the FIRST region meant a later re-fire couldn't recover it
        // either. Awaiting adoption here serializes the drain with adoption
        // so every descriptor always posts against a fresh base.
        const adoptOutcome = await waitForSuggestAdopt(opState.versionId, preSubmitBase);
        if (adoptOutcome === "timeout") {
          // POST succeeded server-side — the drain records it in its dedupe
          // memory so a later redundant flush (or the late adoption's
          // pre-adopt full flush) can never re-POST a duplicate marker.
          // Clearing scheduled flushes here (same as the failure path) lets
          // a still-marked region re-fire later; the dedupe memory absorbs
          // the re-fire until adoption invalidates it.
          const view = pmRef.current?.editor?.view;
          if (view) clearScheduledFlushes(view);
          return "adopt-timeout";
        }
        return "adopted";
      },
    });
    return suggestFlushControllerRef.current;
  }

  /**
   * Issue #451: the type-over strip's Retry. The pipeline that failed is the
   * flush controller's, so the retry normally goes back through it: re-flush
   * whatever type-over is still pending in the editor (the failed POST left
   * its marks in place and the controller dropped only the failed
   * descriptor) and re-attempt any queue the failure retained — an explicit
   * user action, which is what `canAutoResumeSuggestDrain` reserves a settled
   * failure's recovery for. When the editor holds no pending type-over any
   * more (an adoption wiped the marks after the snapshot), the store's own
   * failed op is the only surviving copy, so it is re-submitted exactly as
   * the failure banner's Retry does.
   */
  function handleTypeoverRetry(): void {
    const editor = pmRef.current?.editor ?? null;
    const stillPending = editor !== null && !editor.isDestroyed && scanPendingRegions(editor.state.doc).length > 0;
    if (
      !stillPending &&
      (markerOpState.status === "failed" || markerOpState.status === "stale") &&
      markerOpState.op.kind === "addSuggestion" &&
      markerOpState.op.origin === "typeover"
    ) {
      void markerOpStore.submit(markerOpState.ws, markerOpState.path, markerOpState.op, baseRef.current);
      return;
    }
    pmRef.current?.flushPendingSuggestions();
    suggestFlushControllerRef.current?.resumeDrain();
  }

  /**
   * Issue #451: PATCH a note onto the type-over suggestion the strip shows —
   * the type-over counterpart of SuggestionComposer's Note field. The
   * suggestion has usually autosaved before the note is written, so the note
   * cannot ride on the POST; the daemon's payload PATCH replaces the whole
   * payload, hence the saved op/replacement are repeated alongside it.
   */
  function handleTypeoverNoteSave(note: string): void {
    if (typeoverSave.status !== "saved" || typeoverSave.markerId === null) return;
    if (state.status !== "loaded") return;
    if (markerAdopt.editingLocked || suggestPostingRef.current) return;
    void markerOpStore.submit(
      state.ws,
      state.path,
      { kind: "suggestionNote", markerId: typeoverSave.markerId, payload: typeoverSave.payload, note },
      baseRef.current
    );
  }

  /**
   * AT-64 fix: resolves `"adopted"` once `baseRef.current` satisfies the
   * match-or-newer predicate below (i.e. `markerAdopt` has adopted this op's
   * — or a later one's — canonical bytes into the buffer), or resolves
   * `"timeout"` after a bounded wait so a stuck adopt can't hang the flush
   * drain forever — see `suggestAdoptWaitersRef`'s doc comment and the
   * check-and-resolve effect near the `baseRef`-advancing adopt effect above
   * for how a waiter actually gets resolved. Checks `baseRef.current`
   * immediately (synchronously) before registering a waiter, since adoption
   * may already have landed by the time this is called (e.g. the drain's
   * FIRST descriptor, where nothing was ever pending).
   *
   * Match-or-newer predicate: `baseRef.current === versionId ||
   * baseRef.current !== preSubmitBase`. versionIds are opaque append-only
   * git tips with no ordering comparison — adoption deliberately lands
   * match-OR-newer (see use-marker-op-adopt.ts's own gate:
   * `docReadState.versionId !== adoptState.baseVersionId ||
   * docReadState.versionId === adoptState.versionId`). A concurrent external
   * write can advance the adopted tip PAST this op's own versionId — the old
   * exact-match predicate then falsely timed out a POST that had actually
   * succeeded, treating success as failure. `preSubmitBase` is the base the
   * POST was actually sent with, so ANY advance away from it necessarily
   * reflects at-or-after this op's own write landing, mirroring the adopt
   * gate's own reasoning exactly.
   *
   * Resolves (never rejects) on timeout — the caller must inspect the
   * outcome and treat it as "POST succeeded, adoption unconfirmed", not as a
   * submit failure. `reject` is reserved exclusively for the doc-switch
   * abort path (the seeding effect's waiter.reject call).
   */
  function waitForSuggestAdopt(versionId: string, preSubmitBase: string): Promise<"adopted" | "timeout"> {
    if (baseRef.current === versionId || baseRef.current !== preSubmitBase) {
      return Promise.resolve("adopted");
    }
    return new Promise<"adopted" | "timeout">((resolve, reject) => {
      const waiter: SuggestAdoptWaiter = { versionId, preSubmitBase, resolve: () => {}, reject: () => {} };
      const timeoutId = setTimeout(() => {
        suggestAdoptWaitersRef.current = suggestAdoptWaitersRef.current.filter((w) => w !== waiter);
        resolve("timeout");
      }, suggestAdoptWaitTimeout.ms);
      waiter.resolve = () => {
        clearTimeout(timeoutId);
        resolve("adopted");
      };
      waiter.reject = (err: Error) => {
        clearTimeout(timeoutId);
        reject(err);
      };
      suggestAdoptWaitersRef.current.push(waiter);
    });
  }

  /**
   * In suggest mode: snapshot+flush every pending region, then resolve once
   * the drain AND its adoptions are quiet. Resolves immediately outside
   * suggest mode (or before PmEditor is mounted). Used to serialize a
   * comment/suggestion/reply against any suggest-capture POSTs already in
   * flight for the SAME markerOpStore, so the two op streams never race it.
   */
  function flushPendingSuggestionsAndWait(): Promise<void> {
    if (mode !== "suggest" || pmRef.current === null) return Promise.resolve();
    pmRef.current.flushPendingSuggestions();
    if (!suggestPostingRef.current) return Promise.resolve();
    return new Promise((resolve) => {
      suggestIdleWaitersRef.current.push(resolve);
    });
  }

  // Typeover-drain fix: refreshed every render (same pattern as
  // `beforeLeaveRef`/`triggerSaveRef` above) so the mount-scoped unmount
  // effect below always reads the LATEST `request`/`telemetry`, never
  // whatever they happened to be on the render that mounted this component.
  const suggestUnmountRequestRef = useRef(request);
  suggestUnmountRequestRef.current = request;
  const suggestUnmountTelemetryRef = useRef(telemetry);
  suggestUnmountTelemetryRef.current = telemetry;

  // Typeover-drain fix: component-unmount handoff, mirroring the doc-switch
  // handoff in the seed effect above — any suggest-flush descriptors still
  // queued (never POSTed) when THIS DocumentView instance unmounts entirely
  // (not just switches documents) must still reach the daemon, out-of-band,
  // against the document they belonged to. PmEditor's own destroy-cause
  // flush (pm-suggest-regions.ts's plugin `destroy()` hook) runs as a CHILD
  // effect cleanup, which React runs before this parent effect's own cleanup
  // — so by the time this runs, the controller's queue already reflects that
  // trailing flush's snapshot.
  useEffect(() => {
    return () => {
      const controller = suggestFlushControllerRef.current;
      const doc = suggestControllerDocRef.current;
      const leftovers = controller?.takeRetained() ?? [];
      if (leftovers.length > 0 && doc !== null) {
        void completeDetachedSuggestions(
          suggestUnmountRequestRef.current,
          doc.ws,
          doc.path,
          leftovers,
          suggestUnmountTelemetryRef.current
        );
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // run once on mount; the refs above indirect for freshness

  // ENH-3b/3d/STORY-007/Phase 2b: the sole place mode ever changes on user
  // intent — sets the view-level mode state AND persists it as this doc's
  // last-used mode for the rest of the session (doc-mode-memory.ts). No-ops
  // the memory write if no document is actually loaded (there's nothing to
  // key it by).
  //
  // A redundant click (the mode already showing) is a no-op switch. #1460 U4:
  // a switch between the PM modes neither saves nor re-seeds — they share one
  // mounted editor (the PM→PM branch below). #1461 U5.3/U5.5: only a switch
  // across the Code boundary changes the model, and it saves first (below);
  // entering Suggest over unsaved bytes saves first too (#1461 U5).
  /** Resolves false when the switch was deferred to the signed-edit confirm
   *  (#741 D12; `opts.then` runs after it is confirmed), refused (a live
   *  serialize failure, #1460 U4; another switch still in flight), or — across
   *  the Code boundary (#1461 U5.3, spec D6) — when the save it needs did not
   *  land (a 412 shows the stale banner, a network failure the save-failure
   *  banner) or a pending suggestion's POST failed. A refusal keeps the mode,
   *  the content and the undo history exactly as they were. `opts.then` runs
   *  only after a true result. A switch that needs no save settles before this
   *  returns, so a clean switch is immediate (the promise is already true).
   *
   *  #1461 U5.3 (spec D6): ProseMirror is the model in Read, Suggest and Edit,
   *  and no CodeMirror view is mounted beside it (U5.5). So a switch
   *  INTO Code saves first and mounts Code on the saved bytes (`codeSeed`); a
   *  switch OUT of Code saves the buffer first and mounts ProseMirror on the
   *  saved bytes (`pmSource`). Between the PM modes nothing is saved first:
   *  they are one mounted editor — except a switch INTO Suggest over unsaved
   *  bytes (or a save in flight), which awaits that save the same way, since
   *  Suggest's proposals post as marker ops that land on the host's bytes. */
  function switchMode(next: DocMode, opts?: { confirmed?: boolean; then?: () => void }): Promise<boolean> {
    // HTML, JSON and Google reference docs: view/code only. The Suggesting/
    // Editing buttons aren't rendered at all for any of them, so this is
    // defense in depth for any other caller (deep links, keyboard paths, a
    // future programmatic switch) — a PM mount over HTML source, JSON data or
    // a reference payload has no valid surface behind it.
    if ((isHtmlDoc || isJsonDoc || isGrefDoc || isScriptDoc) && isPmEditableMode(next)) return Promise.resolve(true);
    // #1461 U5.3: one switch at a time — the mode controls are disabled while
    // one is in flight, and every other door (the palette, Mod+1…4, an island
    // deep link) is refused here.
    if (switchPendingRef.current) return Promise.resolve(false);
    // #1460 U4: a live serialize failure refuses EVERY exit from an editable
    // PM mode, whichever door asked (the segmented control, the mode menu, the
    // ⌘K palette, Mod+1…4, an island deep link). Returns false so a caller's
    // follow-up (`opts.then`, island positioning) does not run in a mode that
    // never came. Suggest → Edit is the one exit it lets through: both are the
    // one mounted PM editor, the switch writes no bytes anywhere (it only
    // flushes and strips Suggest's pending regions, never serializes the
    // document), and the Edit segment stays enabled through a failure
    // (`pmSwitchBlocked` gates only Read, Suggest and Source), so refusing it
    // would make that enabled control a silent dead click. The failure stays
    // live in Edit, which then refuses its own exits.
    if (pmSerializeFailed && isPmEditableMode(mode) && next !== mode && !(mode === "suggest" && next === "edit")) {
      return Promise.resolve(false);
    }
    // #741 D12: entering Edit or Source from a reading mode on a signed
    // document — or one with open guest-link comments — opens the inline
    // confirm instead, once per document per page session. Every door (the
    // segmented control, the mode menu, the palette, a shortcut) comes
    // through here, so the confirm cannot be walked around. Moving between
    // Edit and Source is already past it.
    const authoring = (m: DocMode): boolean => m === "edit" || m === "code";
    if (
      opts?.confirmed !== true &&
      authoring(next) &&
      !authoring(mode) &&
      state.status === "loaded" &&
      !isScriptDoc &&
      !isSignedEditArmed(state.ws, state.path)
    ) {
      const warning = signedEditWarning(
        state.markers,
        savedContentHash !== "" ? savedContentHash : state.contentHash
      );
      if (warning !== null) {
        setEditConfirm({ next, warning, ...(opts?.then !== undefined ? { then: opts.then } : {}) });
        return Promise.resolve(false);
      }
    }
    if (editConfirm !== null) setEditConfirm(null);
    const leaving = mode;
    const docKey = state.status === "loaded" ? `${state.ws}::${state.path}` : null;
    const sameDocStill = (): boolean => {
      const current = docReadStore.getState();
      return current.status === "loaded" && `${current.ws}::${current.path}` === docKey;
    };
    // The switch itself, once whatever it needed first has landed. A mode
    // switch invalidates an open composer's visual context (UI review
    // 2026-08-02: the floating card would hover over a different surface) —
    // close the draft; a refused switch never reaches here, so it keeps it.
    const finish = (saveAfter: boolean): boolean => {
      if (next !== leaving && composing !== null) {
        setComposing(null);
        setAnchorStale(false);
        markerOpStore.reset();
      }
      setMode(next);
      if (state.status === "loaded") rememberMode(state.ws, state.path, next);
      if (saveAfter && next !== leaving) saveCurrent("surface_switch");
      opts?.then?.();
      return true;
    };
    const pmMountedNow = isPmMountedFor(docFormat, leaving);
    const pmMountedNext = isPmMountedFor(docFormat, next);
    if (next === leaving || (!pmMountedNow && !pmMountedNext)) return Promise.resolve(finish(true));

    // Run `work` under the switch lock (PM readOnly, Code readOnly, the mode
    // controls disabled) when it has to wait; a refusal leaves everything as
    // it was.
    const locked = async (work: () => Promise<boolean>): Promise<boolean> => {
      setSwitchPending(true);
      try {
        return await work();
      } catch (err) {
        console.error("[document-view] mode switch failed", err);
        return false;
      } finally {
        setSwitchPending(false);
      }
    };
    const savingNow = (): boolean => {
      const saving = docSaveStore.getState();
      return saving.status === "saving" && `${saving.ws}::${saving.path}` === docKey;
    };
    const liveEditor = (): PmEditorInstance | null => {
      const live = pmRef.current?.editor ?? null;
      return live !== null && !live.isDestroyed ? live : null;
    };
    // Suggest's pending regions are proposals, not bytes: they post as
    // suggestion markers (S37). One the flush refused (a table cell no
    // table-safe quote can anchor) is not work a stay would save — the same
    // rule as a navigation.
    const suggestBusy = (): boolean => {
      const live = liveEditor();
      return (
        (live !== null && pendingTypeoverBlocks(live.state.doc)) ||
        suggestPostingRef.current ||
        (suggestFlushControllerRef.current?.queuedCount ?? 0) > 0
      );
    };

    if (pmMountedNow && pmMountedNext) {
      // #1460 U4 (spec D5): View, Suggest and Edit are modes of ONE mounted PM
      // editor, so a switch between them neither serializes nor re-seeds
      // `pmSource` (a re-projection would replace the whole doc and lose
      // undo). Leaving Suggest flushes every pending region and strips the
      // pending marks from the live doc, so nothing half-made carries into
      // another mode; the editor resets its undo history at that boundary
      // itself.
      //
      // #1461 U5.3 (S04): nothing serializes per keystroke any more, so a
      // failure is found when something asks — and leaving an editable PM
      // mode asks (memoized: free when the document has not changed since the
      // last serialize). A failure refuses with the banner; Suggest → Edit is
      // the one exit let through, as above.
      if (isPmEditableMode(leaving) && !(leaving === "suggest" && next === "edit") && docText() === null) {
        setPmSerializeFailed(true);
        return Promise.resolve(false);
      }
      // #1461 U5: Suggest posts its proposals as marker ops, and a marker op
      // lands on the host's bytes, then adopts them. So the document enters
      // Suggest only standing on its saved bytes: entering it (from Edit, or
      // from Read over an Edit stretch whose save failed or is still in
      // flight) awaits that save first, like the Code boundary (D6). A save
      // that fails or goes stale refuses the switch — same mode, same bytes,
      // the save's own banner. A clean document switches immediately.
      if (next === "suggest" && (savingNow() || isDirtyNow())) {
        if (docText() === null) {
          setPmSerializeFailed(true);
          return Promise.resolve(false);
        }
        return locked(async () => {
          const settled = await flushNow("surface_switch");
          if (!settled.ok || !sameDocStill()) return false;
          return finish(false);
        });
      }
      // Leaving Suggest over unsaved bytes or a save in flight (unreachable
      // through the gate above; kept so it can never strip a proposal the
      // marker-op gate then refuses to post): wait for the flush to drain, and
      // refuse with the marks still pending if it did not.
      if (leaving === "suggest" && (savingNow() || isDirtyNow())) {
        pmRef.current?.flushPendingSuggestions();
        return locked(async () => {
          await flushPendingSuggestionsAndWait();
          if (!sameDocStill() || suggestBusy()) return false;
          pmRef.current?.leaveSuggest();
          return finish(true);
        });
      }
      if (leaving === "suggest") pmRef.current?.leaveSuggest();
      return Promise.resolve(finish(true));
    }

    if (pmMountedNow) {
      // PM → Code (S38). Code mounts on the saved bytes — a fresh CodeMirror
      // view, keyed on `codeSeed` — and PM unmounts (revealSection relies on
      // "pmRef non-null ⇒ live PM surface").
      const enterCode = (): boolean => {
        const saved = lastSavedRef.current;
        codeSeedMountIdRef.current += 1;
        setCodeSeed({ content: saved, mountId: codeSeedMountIdRef.current });
        liveDocRef.current = saved;
        setLiveDoc(saved);
        setPmSource(null);
        setPmDirty(false);
        setPmSerializeFailed(false);
        return finish(false);
      };
      if (leaving === "suggest") pmRef.current?.flushPendingSuggestions();
      const needsSuggestWait = leaving === "suggest" && suggestBusy();
      if (!needsSuggestWait) {
        const md = docText();
        if (md === null) {
          setPmSerializeFailed(true);
          return Promise.resolve(false);
        }
        if (md === lastSavedRef.current && !savingNow()) return Promise.resolve(enterCode());
      }
      return locked(async () => {
        if (needsSuggestWait) {
          try {
            await flushPendingSuggestionsAndWait();
          } catch {
            return false;
          }
          if (!sameDocStill() || suggestBusy()) return false;
        }
        const md = docText();
        if (md === null) {
          setPmSerializeFailed(true);
          return false;
        }
        if (md !== lastSavedRef.current || savingNow()) {
          const settled = await flushNow("surface_switch");
          if (!settled.ok) return false;
        }
        if (!sameDocStill()) return false;
        return enterCode();
      });
    }

    // Code → PM (S38). ProseMirror mounts on the saved bytes — a fresh parse —
    // once the buffer's edits have landed.
    const enterPm = (): boolean => {
      const saved = lastSavedRef.current;
      lastKnownCommittedSourceRef.current = saved;
      setPmSource(saved);
      setPmDirty(false);
      setPmSerializeFailed(false);
      return finish(false);
    };
    const codeDirty = (): boolean => (docText() ?? liveDocRef.current) !== lastSavedRef.current;
    if (!codeDirty() && docSaveStore.getState().status !== "saving") return Promise.resolve(enterPm());
    return locked(async () => {
      const settled = await flushNow("surface_switch");
      if (!settled.ok || !sameDocStill()) return false;
      return enterPm();
    });
  }

  const {
    handleIslandDeepLink,
    handleCommentClick,
    handleAskClick,
    handleHtmlFrameComment,
    currentIslandSuggestTarget,
    handleSuggestClick,
    handleSuggestRow,
    handleBlockComment,
    captureFloatingAnchors,
  } = useSelectionComposer({
    switchMode,
    setPendingCodeReveal,
    pendingCodeReveal,
    mode,
    viewRef,
    readyView,
    state,
    telemetry,
    pmAnchorSurfaceActive,
    readyPmEditor,
    pmRef,
    currentPmIslandSelection,
    docText,
    currentPmAnchorResult,
    currentPmCommentFallbackAnchor,
    readSelPos,
    setReadSelPos,
    proseContainerRef,
    pmSelectionRange,
    setSelectionNotice,
    flushNow,
    composing,
    setComposing,
    setAnchorStale,
    markerOpStore,
    expandCommentsPanel,
    htmlFrameSelection,
    canEditByCapability,
    currentPmParse,
    pmSuggestActive,
    setTypeoverSave,
    flushPendingSuggestionsAndWait,
  });

  const {
    handleCopySectionLink,
    handleCopyHeadingLink,
    handleCopyCommentLink,
    navigateToDoc,
    followLink,
  } = docLinkHandlers({
    pmMounted,
    pmAnchorSurfaceActive,
    readyPmEditor,
    pmRef,
    currentPmParse,
    pmAnchorInputs,
    state,
    proseContainerRef,
    telemetry,
    viewRef,
    docText,
    setCopyLinkTarget,
    setCopyLinkFallbackUrl,
    setCopyLinkMessage,
    props,
    saveCurrent,
    setPendingFragment,
    revealSection: requestReveal,
  });

  const {
    handleLoadContextCompare,
    handleSubmitComment,
    handleSubmitQuestion,
    handleSubmitSuggestion,
    handleReply,
    handleEditReply,
    handleWithdrawReply,
    handleAnswer,
    handleResolve,
    handleReopen,
    handleTrackQuestion,
    handleAssign,
    handleRemoveRequirement,
    handleAccept,
    handleReject,
    currentValidMarkers,
    handleChipActivate,
    handleMarkerClick,
    revealCommentChip,
    handleProseAreaClick,
  } = threadHandlers({
    state,
    props,
    commentCompareGenRef,
    flushPendingSuggestionsAndWait,
    composing,
    flushNow,
    markerAdopt,
    docText,
    setAnchorStale,
    markerOpStore,
    baseRef,
    docReadStore,
    isDirtyNow,
    setSelectedMarkerId,
    telemetry,
    canEditByCapability,
    proseContainerRef,
    setSuggestionMenu,
    expandCommentsPanel,
    setFlashedMarkerId,
    effectiveThreadFilterRef,
    chooseThreadFilter,
    suggestPosting,
  });

  // ---------------------------------------------------------------------
  // WEB-008 telemetry: fire once per document open (mirrors the pre-rebuild
  // web.doc.view "open" event — docReadStore itself already emits this on
  // open(); nothing additional to do here).
  // ---------------------------------------------------------------------

  // =========================================================================
  // Epic #406 Phase 0+1 — the one constant document header row.
  //
  // Everything the header needs is derived HERE, in the component body, never
  // in the `case "loaded"` branch below: `onRegisterCommands` fires from an
  // effect and the overflow's dismissal rules live in effects too, and a hook
  // cannot be called inside a render switch. The branch below only renders
  // what this block computed.
  // =========================================================================


  // #1407 split 2: this block sits below every handler it reads, so its
  // render-time reads never depend on function-declaration hoisting and the
  // handler families can move into per-render factories above it.
  // #498: PmEditor is React.memo'd so this component's per-keystroke
  // re-render (PM's serialized markdown round-trips through CM6 into state)
  // stops re-rendering it — which only helps if every prop it gets is
  // stable. These three handlers are plain per-render functions reading
  // render-scoped state, so PmEditor gets fixed-identity wrappers that call
  // whichever version rendered last. All three fire from user input or a
  // live transaction on the MOUNTED editor, never from a trailing flush after
  // a doc switch, so "last rendered" is the same closure PmEditor's own
  // freshness refs would have called. (The suggest-flush props are
  // different — keyed per controller, see `pmSuggestPropsFor`.)
  // Issue #883: `followLink` rides the same bargain — the PM surfaces'
  // reference ⌘-click (Editing) / click (Suggesting) door.
  const pmHandlersLatestRef = useRef({ handleMarkerClick, handleIslandDeepLink, handlePmSerializeError, followLink, handleSuggestRow, handleBlockComment, handleCopyHeadingLink });
  pmHandlersLatestRef.current = { handleMarkerClick, handleIslandDeepLink, handlePmSerializeError, followLink, handleSuggestRow, handleBlockComment, handleCopyHeadingLink };
  const pmStableHandlers = useMemo(
    () => ({
      onMarkerClick: (markerId: string) => pmHandlersLatestRef.current.handleMarkerClick(markerId),
      onEditInCodeView: (sourceFrom: number, kind: string, rawText: string) =>
        pmHandlersLatestRef.current.handleIslandDeepLink(sourceFrom, kind, rawText),
      onSerializeError: (error: unknown) => pmHandlersLatestRef.current.handlePmSerializeError(error),
      onFollowLink: (href: string) => pmHandlersLatestRef.current.followLink(href),
      onSuggestRow: (kind: "insert" | "delete", info: TableRowInfo) =>
        void pmHandlersLatestRef.current.handleSuggestRow(kind, info),
      // #1460 U4: View's hover affordances (pm-block-affordances.ts).
      onBlockComment: (from: number, to: number, buttonRect: DOMRect) =>
        void pmHandlersLatestRef.current.handleBlockComment(from, to, buttonRect),
      onHeadingLink: (sourceStart: number) => pmHandlersLatestRef.current.handleCopyHeadingLink(sourceStart),
    }),
    []
  );

  // #501: the same bargain for the comments panel. `AnnotationChip` and
  // `CommentMarkdown` are React.memo'd, so a keystroke no longer re-renders
  // every open chip and re-runs every body through react-markdown — which only
  // holds if each chip prop keeps its identity. The chip handlers were inline
  // arrows / per-render function declarations, so the chips get fixed-identity
  // wrappers that call whichever version rendered last. Every one fires from a
  // click on a mounted chip, so "last rendered" is the closure the inline
  // arrow would have been. WHETHER a handler is passed (the
  // `annotatingDisabled` gate) is still decided per render at the call site —
  // only the identity of a passed one is fixed.
  const chipHandlersLatestRef = useRef({
    handleReply,
    handleEditReply,
    handleWithdrawReply,
    handleResolve,
    beginResolveGrace,
    endResolveGrace,
    handleAccept,
    handleReject,
    handleAnswer,
    handleReopen,
    handleAssign,
    handleRemoveRequirement,
    handleChipActivate,
    handleCopyCommentLink,
    handleLoadContextCompare,
  });
  chipHandlersLatestRef.current = {
    handleReply,
    handleEditReply,
    handleWithdrawReply,
    handleResolve,
    beginResolveGrace,
    endResolveGrace,
    handleAccept,
    handleReject,
    handleAnswer,
    handleReopen,
    handleAssign,
    handleRemoveRequirement,
    handleChipActivate,
    handleCopyCommentLink,
    handleLoadContextCompare,
  };
  const chipStableHandlers = useMemo(
    () => ({
      onReply: (markerId: string, text: string, mentions: PrincipalRef[]) =>
        chipHandlersLatestRef.current.handleReply(markerId, text, mentions),
      /** #1188: the viewer's own reply — reword it, or withdraw it. */
      onEditReply: (markerId: string, replyId: string, text: string, mentions: PrincipalRef[]) =>
        chipHandlersLatestRef.current.handleEditReply(markerId, replyId, text, mentions),
      onWithdrawReply: (markerId: string, replyId: string) =>
        chipHandlersLatestRef.current.handleWithdrawReply(markerId, replyId),
      /** Resolve WITHOUT a grace window — the Needs-deciding block and the
       *  orphaned section (see renderPanelChip's `options.graceWindow`). */
      onResolve: (markerId: string) => chipHandlersLatestRef.current.handleResolve(markerId),
      /** #406 P1: the list chip's resolve — opens the grace window on the
       *  click and withdraws it again if the op never lands. */
      onResolveWithGrace: (markerId: string) => {
        const h = chipHandlersLatestRef.current;
        h.beginResolveGrace(markerId);
        h.handleResolve(markerId, (resolved) => {
          if (!resolved) chipHandlersLatestRef.current.endResolveGrace(markerId);
        });
      },
      onAccept: (markerId: string) => chipHandlersLatestRef.current.handleAccept(markerId),
      onReject: (markerId: string, reason?: string) =>
        chipHandlersLatestRef.current.handleReject(markerId, reason),
      onAnswer: (markerId: string, text: string, mentions?: PrincipalRef[]) =>
        chipHandlersLatestRef.current.handleAnswer(markerId, text, mentions),
      onReopen: (markerId: string) => chipHandlersLatestRef.current.handleReopen(markerId),
      onAssign: (markerId: string, assignee: PrincipalRef | null) =>
        chipHandlersLatestRef.current.handleAssign(markerId, assignee),
      onRemoveRequirement: (markerId: string) =>
        chipHandlersLatestRef.current.handleRemoveRequirement(markerId),
      onChipActivate: (markerId: string) => chipHandlersLatestRef.current.handleChipActivate(markerId),
      onCopyLink: (markerId: string) => chipHandlersLatestRef.current.handleCopyCommentLink(markerId),
      onLoadContextCompare: (versionId: string) =>
        chipHandlersLatestRef.current.handleLoadContextCompare(versionId),
    }),
    []
  );

  const {
    headerWs,
    headerPath,
    headerTitle,
    headerOpenCount,
    headerCommentCount,
    headerContentHash,
    liveEditWarning,
    acceptStales,
    headerHistory,
    headerSignoff,
    headerReviewLabel,
    headerSeeChangesTarget,
    headerMarkdownModes,
    modeSuggestAvailable,
    modeEditAvailable,
    modeSourceAvailable,
    headerModeCount,
    headerAccessLabel,
    headerAccessSourceLine,
    pmSwitchBlocked,
    pmSwitchBlockedTitle,
    exportAvailable,
    exportDisabled,
    handoffAvailable,
  } = useHeaderModel({
    state,
    seed,
    savedContentHash,
    editConfirm,
    historyState,
    props,
    canDecide,
    askedToDecide,
    isHtmlDoc,
    isJsonDoc,
    isGrefDoc,
    isScriptDoc,
    canSuggestByCapability,
    canEditByCapability,
    mode,
    capabilityCeiling,
    docSupportsMarkers,
    roleAdmittedRead,
    approvalCeiling,
    pmSerializeFailed,
    pmMounted,
    switchPending,
    exportBusy,
  });

  // --- #759: the header's fit ladder (spec 4.1–4.3, section 5) -------------
  /** One option list for the L2 menu and the L4 `⋯` radios — the L0 segments'
   *  availability and disabled reasons, verbatim. */
  const headerModeOptionList = headerModeOptions({
    suggest: modeSuggestAvailable,
    edit: modeEditAvailable,
    source: modeSourceAvailable,
    pmSwitchBlocked,
    canModify,
  });
  const {
    askComposerNonce,
    inspectorTabs,
    clampedInspectorTab,
    commentsExpanded,
    historyExpanded,
    showInspectorTab,
    headerToggleInspector,
    headerToggleHistoryOnly,
    headerDismissKey,
    headerFit,
    headerLevel,
    setModeMenuOpen,
    headerOverflowItems,
  } = useDocumentCommands({
    docSupportsMarkers,
    canEditByCapability,
    inspectorTab,
    inspectorOpen,
    setInspectorTab,
    state,
    previewContent,
    approvedPreviewOpen,
    setPreviewContent,
    approvalCeiling,
    headerMarkdownModes,
    telemetry,
    headerCommentCount,
    openInspector,
    headerWs,
    headerPath,
    docHistoryStore,
    setInspectorOpen,
    expandCommentsPanel,
    setCopyLinkMessage,
    setCopyLinkFallbackUrl,
    setCopyLinkTarget,
    switchMode,
    runExport,
    setFormReplyOpen,
    setOpenReviewNonce,
    modeSuggestAvailable,
    modeEditAvailable,
    exportAvailable,
    handoffAvailable,
    headerReviewLabel,
    props,
    headerTitle,
    mode,
    formReplyOpen,
    exportError,
    pendingJsonWrite,
    setOverflowOpen,
    headerModeCount,
    headerAccessLabel,
    headerSignoff,
    overflowOpen,
    docRegionRef,
    proseContainerRef,
    captureFloatingAnchors,
    headerModeOptionList,
    exportDisabled,
    exportBusy,
    signoffRecordEffective,
    setIncludeSignoffRecord,
    pmSwitchBlocked,
    pmSwitchBlockedTitle,
  });

  switch (state.status) {
    case "idle":
    case "loading":
    case "failed":
    case "binary":
      return <DocumentStatusView state={state} props={props} docReadStore={docReadStore} />;

    case "loaded": {
      const { markers, degradedCount, ws, path } = state;

      if (seed === null || seed.key !== `${ws}::${path}`) {
        // Seed effect has not committed yet for this doc — render nothing for
        // one tick rather than mounting an editor with stale content.
        return <div className="px-6 py-4" />;
      }

      const { fetchVersionContent, loadSignoffVersionContent, loadSignoffCurrentRead } = versionLoaders(ws, path);
      /**
       * The one decide path for both the header and an ask card. It always
       * flushes first. With a pin (#741 D7) it submits the COMPARED base and
       * hash, so prose that moved since — the reviewer's own just-flushed
       * edits included — is refused by the store's `content-changed` arm.
       */
      const submitSignoffDecision = (
        decision: ApprovalDecision,
        note: string | undefined,
        pin: SignoffPin | undefined
      ): Promise<boolean> => {
        // Resolves to whether the decision was SUBMITTED. A refusal here
        // produces no store outcome, so the header must settle its compare
        // pin and latches itself (#741) — the boolean is how it knows.
        return (async () => {
          const settled = await flushNow();
          if (!settled.ok) return false;
          if (pin === undefined && settled.contentHash === "") return false;
          void props.approvalOpStore.submit({
            ws,
            path,
            decision,
            ...(note !== undefined ? { note } : {}),
            baseVersionId: pin !== undefined ? pin.versionId : settled.versionId,
            expectedContentHash: pin !== undefined ? pin.contentHash : settled.contentHash,
          });
          return true;
        })();
      };

      void graceEpoch;
      const resolveGrace = resolveGraceRef.current;
      const commentsPanelId = "comments-panel";
      const historyPanelId = "history-panel";
      const panelNow = panelNowRef.current ?? Date.now();
      const threadFilterSelf = props.currentPrincipal ?? null;
      // #1167 D6: one solo flag for every needs-you site on this panel; #1168:
      // the same edit standing the inbox store passes.
      const needsYouOpts = { solo: props.soloWorkspace === true, canEdit: canEditByCapability };
      const {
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
      } = deriveThreadView({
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
      });
      effectiveThreadFilterRef.current = threadFilter;

      const statusText = saveStatusLabel(dirty, saveState.status);
      // An edit buffer can be dirty here: activation calls flushNow before a
      // marker write. Keep affordances paused while a prior marker operation
      // is posting/adopting or a suggestion drain is still posting.
      const annotatingDisabled = markerAdopt.editingLocked || suggestPosting;
      // Suggestion decisions require the saved text the reviewer is deciding on.
      const suggestionDecisionsDisabled = annotatingDisabled || dirty;
      const annotatingDisabledReason = markerAdopt.editingLocked
        ? "Finishing your last comment…"
        : annotatingDisabled
          ? "Finishing your last comment…"
          : undefined;

      // #605: the Comment chord. Named in the menus and the empty Comments
      // panel only where it actually works — a markdown-family doc whose
      // viewer may comment (the HTML doc-frame's selection lives in an
      // opaque-origin frame the host can't read on a keypress).
      const isMacHost = detectMac();
      const commentShortcut =
        docSupportsMarkers && !isHtmlDoc && canCommentByCapability ? commentShortcutLabel(isMacHost) : null;
      commentShortcutHandlerRef.current = (ev: KeyboardEvent): void => {
        if (ev.isComposing || ev.defaultPrevented) return;
        // A Mac input-source switch (Ctrl+Space, the Globe key) fires no
        // window focus event, so the cached layout the chord is matched
        // against would go stale until the next blur. Any ⌘⌥ press refreshes
        // it for the following press; this one still matches the cache.
        if (isMacHost && ev.metaKey && ev.altKey) void refreshKeyboardLayout();
        if (!isCommentShortcut(ev, isMacHost)) return;
        if (commentShortcut === null || !canModify || composing !== null || annotatingDisabled) return;
        // The keypress must come from the document itself — a PM or CM
        // selection survives blur, and the chord typed in the search box or
        // a panel must not comment on a selection the user has left behind.
        // Reading is the exception: its selection is plain DOM text, so focus
        // sits on the page body.
        const container = proseContainerRef.current;
        if (container === null) return;
        const target = ev.target instanceof Node ? ev.target : null;
        const fromDocument = target !== null && container.contains(target);
        const fromPage = target === document.body || target === document.documentElement;
        let hasSelection: boolean;
        if (mode === "code") {
          hasSelection = fromDocument && cmSelection !== null && cmSelection.from !== cmSelection.to;
        } else if (pmEditable && readyPmEditor !== null && readyPmEditor.view.editable) {
          // #1187: or a drag inside an island, which PM's selection never sees.
          // #1460 U4: an editable PM surface only — Read (and a read-only
          // Suggest) take the DOM-selection test below, since a non-editable
          // view's state selection may not follow the reader's drag.
          hasSelection =
            fromDocument &&
            readyPmEditor !== null &&
            (!readyPmEditor.state.selection.empty || currentPmIslandSelection() !== null);
        } else {
          const sel = window.getSelection();
          hasSelection =
            (fromDocument || fromPage) &&
            sel !== null &&
            sel.rangeCount > 0 &&
            !sel.isCollapsed &&
            container.contains(sel.getRangeAt(0).commonAncestorContainer);
        }
        if (!hasSelection) return;
        ev.preventDefault();
        handleCommentClick();
      };

      // Phase 2b: per-selection PM-surface disabled reasons for the popup —
      // live since suggest mode mounts PmEditor. Only computed when there's a
      // selection to check, so this never parses on every keystroke render.
      // Suggest has no
      // containing-block fallback, so ANY failure reason blocks it. Comment
      // has the block fallback (`currentPmCommentFallbackAnchor`: marker-span,
      // and #1455 unmappable in an arm-3 block), so it only ends up blocked
      // when the reason has no fallback or the fallback finds no block.
      //
      // #1187: a selection inside a source-only island (a table) is its own
      // case. Suggest stays blocked but SAYS why, and Comment/Ask stay open,
      // anchored to the island (see `currentCommentAnchor`).
      const pmIslandSel = pmAnchorSurfaceActive && readSelPos !== null ? currentPmIslandSelection() : null;
      // #1172 Unit 2: one cell of a table island can take a suggestion.
      const pmIslandSuggest = pmIslandSel !== null ? currentIslandSuggestTarget() : null;
      const pmAnchorResult =
        pmAnchorSurfaceActive && readSelPos !== null && pmIslandSel === null ? currentPmAnchorResult() : null;
      const pmAnchorFailure = pmAnchorResult !== null && !pmAnchorResult.ok ? pmAnchorResult : null;
      // #1172 Unit 5: a selection inside an editable table's cell takes the
      // cell rule: its anchor, or the reason Suggest stays dimmed. Comment
      // and Ask are not gated by it (they widen through
      // `tableSafeCommentAnchor` instead).
      const pmTableSuggest =
        pmAnchorSurfaceActive && pmAnchorResult !== null && pmAnchorResult.ok
          ? pmTableSuggestTarget(docText() ?? "", pmAnchorResult.hint, canEditByCapability)
          : null;
      const pmAnchorFailureText =
        pmIslandSuggest !== null && !pmIslandSuggest.ok
          ? pmIslandSuggest.reason
          : pmIslandSel !== null
            ? islandLockedReason(pmIslandSel.kind, canEditByCapability)
            : pmAnchorFailure !== null
            ? pmAnchorFailureMessage(pmAnchorFailure.reason)
            : pmTableSuggest !== null && !pmTableSuggest.ok
              ? pmTableSuggest.reason
              : undefined;
      // #1455: through the same fallback as `currentCommentAnchor` (marker-span,
      // and unmappable in an arm-3 block), so Comment/Ask are enabled exactly
      // when the click would find an anchor.
      const pmCommentBlockFallbackFails =
        pmAnchorFailure !== null && currentPmCommentFallbackAnchor(pmAnchorFailure.reason) === null;
      const pmSuggestAnchorBlocked =
        pmAnchorFailure !== null ||
        (pmIslandSel !== null && pmIslandSuggest?.ok !== true) ||
        (pmTableSuggest !== null && !pmTableSuggest.ok);
      const pmCommentAnchorBlocked = pmAnchorFailure !== null && pmCommentBlockFallbackFails;

      // STORY-017 hardening: captured ONCE per render (this "loaded" case is
      // the only place PmEditor's suggest-mode props are built), rather than
      // calling `getSuggestFlushController()` lazily inside the `onSuggestFlush`
      // /`suggestGuard` closures below. PmEditor routes both through refs that
      // always call whichever closure was LAST rendered — so a trailing
      // "destroy"-cause flush from an unmounting/unmounted PmEditor instance
      // can only ever reach the controller instance THIS render captured for
      // THAT instance's own doc session, never a freshly-built controller for
      // whatever document has since loaded (which a lazy `getSuggestFlushController()`
      // call made inside the closure — evaluated at FLUSH time, not render
      // time — would risk reaching instead).
      const suggestController = mode === "suggest" ? getSuggestFlushController() : null;
      // Task 3.2: `showingLatestOverlay` (the user toggled "View latest" during
      // a conflict and the follow-up GET actually has content to show) is
      // now computed once, above, alongside `canModify` which shares its
      // inputs — see that declaration's comment.

      const { isMarkerBusy, renderPanelChip } = makePanelChipRenderer({
        markerOpState,
        chipStableHandlers,
        flashedMarkerId,
        selectedMarkerId,
        annotatingDisabled,
        suggestionDecisionsDisabled,
        canEditByCapability,
        acceptStales,
        participants,
        mode,
        suggestionTables,
        rosterPartial,
        panelNow,
        props,
        markerRefusal,
      });

      // UI review 2026-08-02: one composer card, rendered in exactly one of
      // two slots — floating at the selection or block button position
      // (composing.pos), or the top slot when no geometry is available. The
      // stale-anchor alert travels with the card so it's visible wherever the
      // composer actually is.
      const composerCard =
        composing !== null ? (
          <ComposerCard
            composing={composing}
            markerAdopt={markerAdopt}
            participants={participants}
            handleSubmitComment={handleSubmitComment}
            handleSubmitQuestion={handleSubmitQuestion}
            handleSubmitSuggestion={handleSubmitSuggestion}
            setComposing={setComposing}
            setAnchorStale={setAnchorStale}
            markerOpStore={markerOpStore}
            anchorStale={anchorStale}
          />
        ) : null;

      // In-app navigation context for every rendered `DmLink` on this screen.
      //
      // Extracted to a const (NOT memoized — a fresh object per render is what
      // the inline literal this replaced already produced) because it is now
      // supplied at TWO places: around the document `<article>` below, and
      // around the comments `<aside>`, which is its SIBLING and therefore
      // outside the article's provider.
      //
      // Review finding: comment bodies render markdown as of this change set,
      // so `[spec](notes/foo.md)` inside a comment is now a live anchor. With
      // no context in scope `DmLink` falls through to a plain `<a href>`, and
      // clicking it HARD-NAVIGATES the browser out of the SPA — while the very
      // same comment shown in the margin (inside the article) navigated in-app.
      // One context value, both surfaces, one behaviour.
      const docLinkNavigation = docLinkNavigationFor({ props, ws, path, navigateToDoc });

      return (
        <MentionComposeContext.Provider value={mentionCompose}>
        <div
          ref={docRegionRef}
          className="flex-1 min-h-0 overflow-y-auto flex gap-6 px-6 pb-6 bg-zinc-100 max-sm:flex-col max-sm:gap-4"
          data-dm-doc-scroll
          tabIndex={0}
          role="region"
          aria-label="Document"
        >
          {/* UI review 2026-08-02: `min-w-[20rem]` is the article's floor — the
              flex container scrolls horizontally past this point rather than
              crushing the toolbar/composer into slivers. */}
          {/* storage#281: `hidden` while the compare-and-combine view stands in
              for the article (the spec's "in place of the document article" —
              banner and doc bar included). HIDDEN, never unmounted: the CM6
              buffer inside holds the user's unsaved edits and is the sole
              source of truth for the document text, exactly as for the
              history preview and the "View latest" overlay. React omits the
              attribute entirely when the flag is false. */}
          <article className="min-w-[20rem] flex-1 self-start max-sm:min-w-0 max-sm:self-stretch" hidden={showingCombineView}>
            {/* Epic #406 Phase 0+1 — ONE constant 48px row.
                `h-12` and `items-center` are the whole contract: nothing in
                here wraps, and nothing stacks. A control that cannot fit
                DISPLACES another (the identity block truncates first, which is
                why it is the only `min-w-0 flex-1` child) — it never pushes the
                prose down by half a line, which is what the two-row toolbar did
                on every narrow pane.

                NOT `overflow-hidden`: the overflow menu and the sign-off
                popover are absolutely positioned children and must escape the
                row. Clipping is the identity block's job, not the bar's. */}
            {/* #759: `data-dm-header-level` is the fold ladder's rung (0, 2,
                3, 4 — L1 is the shell's Files step). The CSS is unchanged: the
                fit is achieved by folding controls, never by clipping. */}
            <DocumentHeaderBar
              headerFit={headerFit}
              headerLevel={headerLevel}
              props={props}
              path={path}
              ws={ws}
              dirty={dirty}
              saveState={saveState}
              statusText={statusText}
              showRemoteUpdateIndicator={showRemoteUpdateIndicator}
              headerTitle={headerTitle}
              markerAdopt={markerAdopt}
              sectionAnnouncement={sectionAnnouncement}
              mode={mode}
              editConfirm={editConfirm}
              state={state}
              liveEditWarning={liveEditWarning}
              setEditConfirm={setEditConfirm}
              switchMode={switchMode}
              modeSuggestAvailable={modeSuggestAvailable}
              headerModeCount={headerModeCount}
              headerAccessLabel={headerAccessLabel}
              headerAccessSourceLine={headerAccessSourceLine}
              capabilityCeiling={capabilityCeiling}
              MODE_WORDS={MODE_WORDS}
              headerModeOptionList={headerModeOptionList}
              setModeMenuOpen={setModeMenuOpen}
              pmSwitchBlocked={pmSwitchBlocked}
              pmSwitchBlockedTitle={pmSwitchBlockedTitle}
              modeEditAvailable={modeEditAvailable}
              canModify={canModify}
              switchPending={switchPending}
              EDIT_BLOCKED_BY_OVERLAY_REASON={EDIT_BLOCKED_BY_OVERLAY_REASON}
              modeSourceAvailable={modeSourceAvailable}
              docSupportsMarkers={docSupportsMarkers}
              headerContentHash={headerContentHash}
              canDecide={canDecide}
              askedToDecide={askedToDecide}
              canApproveByCapability={canApproveByCapability}
              headerHistory={headerHistory}
              approvalOpState={approvalOpState}
              headerDismissKey={headerDismissKey}
              openReviewNonce={openReviewNonce}
              viewApprovedFailed={viewApprovedFailed}
              submitSignoffDecision={submitSignoffDecision}
              headerSeeChangesTarget={headerSeeChangesTarget}
              loadSignoffVersionContent={loadSignoffVersionContent}
              loadSignoffCurrentRead={loadSignoffCurrentRead}
              approvedPreviewGenRef={approvedPreviewGenRef}
              setViewApprovedFailed={setViewApprovedFailed}
              fetchVersionContent={fetchVersionContent}
              setPreviewContent={setPreviewContent}
              setApprovedPreviewOpen={setApprovedPreviewOpen}
              setViewingLatest={setViewingLatest}
              setCombineOpen={setCombineOpen}
              overflowOpen={overflowOpen}
              setOverflowOpen={setOverflowOpen}
              headerOverflowItems={headerOverflowItems}
              inspectorOpen={inspectorOpen}
              headerOpenCount={headerOpenCount}
              headerToggleInspector={headerToggleInspector}
              headerToggleHistoryOnly={headerToggleHistoryOnly}
            />

            <DocumentNotices
              props={props}
              state={state}
              ws={ws}
              path={path}
              exportError={exportError}
              composing={composing}
              composerCard={composerCard}
              markerAdopt={markerAdopt}
              pmSerializeFailed={pmSerializeFailed}
              pmMounted={pmMounted}
              divergedRecovery={divergedRecovery}
              recoveryKey={recoveryKey}
              setDivergedRecovery={setDivergedRecovery}
              sectionNotFound={sectionNotFound}
              setSectionNotFound={setSectionNotFound}
              markerNotice={markerNotice}
              setMarkerNotice={setMarkerNotice}
              copyLinkMessage={copyLinkMessage}
              copyLinkFallbackUrl={copyLinkFallbackUrl}
              copyLinkTarget={copyLinkTarget}
              setCopyLinkFallbackUrl={setCopyLinkFallbackUrl}
              markerOpState={markerOpState}
              markerOpStore={markerOpStore}
              baseRef={baseRef}
              refusalOnCard={refusalOnCard}
              docReadStore={docReadStore}
              markerRefusal={markerRefusal}
              showRemoteUpdateBanner={showRemoteUpdateBanner}
              handleRemoteUpdate={handleRemoteUpdate}
              remoteUpdateStore={remoteUpdateStore}
              dirty={dirty}
            />

            {/* Task 3.2: 412 conflict banner — non-blocking (role="status", never
                role="alert"), the user's edited buffer is never touched. The
                daemon envelope message renders verbatim; the framing line
                above it is the ONLY non-verbatim copy this banner authors
                (explains the save that hit conflict happened automatically,
                since there is no manual Save button any more).

                That framing line used to read "DraftMesh saved your changes
                automatically, but this document changed since you opened it."
                It sat above a 412 — a status whose entire meaning is that the
                write was REFUSED — and so claimed a save that had verifiably
                not reached disk. Every word this banner authors itself is now
                checkable against the same 412: the save was *attempted*
                automatically (true — there is no Save button), it did not land
                (that is what 412 means), and the buffer is still on screen
                (this component is rendering it). Nothing here may claim a
                write landed; the two banners below/above it own the same rule. */}
            {/* Issue #1648 (spec §7): the document was deleted under this tab —
                by a live event while it held unsaved text, or learned from a
                save refused 412 `document_deleted`. One banner for both: the
                text stays in the editor, nothing here can save or re-create
                the file, and the one write offered is Restore document. It
                REPLACES the stale banner below, whose compare/save actions
                and latest-version fetch have nothing to act on. */}
            {deletedUnderEdit !== null ? (
              <DeletedWhileEditingBanner
                line={deletedUnderEdit.line}
                canRestore={props.canRestoreDeleted === true}
                onRestore={restoreDeletedInPlace}
              />
            ) : null}
            {saveState.status === "stale" && deletedUnderEdit === null ? (
              <div
                role="status"
                aria-live="polite"
                className="mt-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800"
              >
                <p className="text-xs text-blue-700">
                  DraftMesh tried to save your changes automatically — they haven&apos;t been saved.
                </p>
                <p>{saveState.failure.kind === "envelope" ? saveState.failure.envelope.message : "This document changed since you loaded it"}</p>
                <p className="mt-1 text-xs text-blue-700">Your edits are kept.</p>
                <div className="mt-2 flex gap-2">
                  {/* storage#281: the primary action, and the FIRST one — the
                      informed version of the click beside it. Same `latest !==
                      null` condition as the other two (there is nothing to
                      compare against until the follow-up GET lands), and it
                      closes the two other read-only stand-ins as it opens.
                      The three sentences above are untouched. */}
                  {latest !== null ? (
                    <button
                      type="button"
                      onClick={() => {
                        setCombineOpen(true);
                        setViewingLatest(false);
                        setPreviewContent(null);
                      }}
                      className="rounded bg-blue-800 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
                    >
                      Compare and combine
                    </button>
                  ) : null}
                  {latest !== null ? (
                    <button
                      type="button"
                      onClick={() =>
                        setViewingLatest((v) => {
                          const next = !v;
                          // Review iteration 1 quick-fix (a): mutually
                          // exclusive with the WEB-005 history preview — see
                          // onPreviewContent's mirror-image clear above.
                          if (next) setPreviewContent(null);
                          // storage#281: and with the combine view, the third
                          // read-only stand-in.
                          if (next) setCombineOpen(false);
                          return next;
                        })
                      }
                      className="rounded bg-blue-800 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
                    >
                      {viewingLatest ? "Back to my edits" : "View latest"}
                    </button>
                  ) : null}
                  {latest !== null ? (
                    <button
                      type="button"
                      onClick={() => {
                        // Re-save the user's buffer against the freshly-fetched
                        // latest version — the explicit reconcile action. Never
                        // fires automatically; the user always chooses this.
                        // #1461 U5.2: the live surface's content; a serialize
                        // failure leaves the button inert under its banner.
                        const mine = docText();
                        if (mine === null) {
                          setPmSerializeFailed(true);
                          return;
                        }
                        void guardedSave(ws, path, mine, latest.versionId);
                      }}
                      className="rounded bg-blue-800 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
                    >
                      Save my version
                    </button>
                  ) : null}
                  {/* When the follow-up GET failed, offer a retry rather than
                      silently leaving the user without the "View latest" toggle. */}
                  {latestLoadFailed ? (
                    <button
                      type="button"
                      onClick={() => {
                        setLatestLoadFailed(false);
                        setLatestLoadRetry((n) => n + 1);
                      }}
                      className="rounded bg-blue-800 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
                    >
                      Retry
                    </button>
                  ) : null}
                </div>
                {latestLoadFailed ? (
                  <p className="mt-1 text-xs text-blue-700">Couldn&apos;t load the latest version.</p>
                ) : null}
              </div>
            ) : null}

            {saveState.status === "failed" ? (
              <SaveFailureBanner
                failure={saveState.failure}
                onRetry={() => {
                  // #1461 U5.2: the live surface's content (see "Save my version").
                  const mine = docText();
                  if (mine === null) {
                    setPmSerializeFailed(true);
                    return;
                  }
                  void guardedSave(ws, path, mine, baseRef.current);
                }}
              />
            ) : null}

            <DocLinkContext.Provider value={docLinkNavigation}>
            <DocRefContext.Provider value={docRefContext}>
            {/* Issue #73: workspace image assets for every ProseMarkdown
                surface inside the article (the history preview and the
                "View latest" overlay). The PM surface takes the same pair
                through its own `assets` prop below. */}
            <DocAssetContext.Provider value={docAssets}>
              {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events --
                  delegated suggestion-decision listener only; every action it
                  reaches is also keyboard-reachable via the comments panel. */}
              {/* UI review 2026-08-02 (prototype .card): the document renders
                  as a centered white card on the canvas — reverses LAYOUT-003's
                  borderless full-bleed surface at the owner's request, back to
                  the approved prototype's reading column (~760px). `relative` +
                  data-doc-prose-area are unchanged, so every geometry consumer
                  (ReadSelectionMenu, MarkerBodyLayer, AnnotationMargin, the
                  floating composer) keeps its coordinate space. */}
              <div
                ref={proseContainerRef}
                data-doc-prose-area
                role="group"
                aria-label="Document editor"
                /* The card grows by exactly one margin column (280px + the
                   24px gap) when the in-place chips are showing, so the
                   reading column keeps the width the 2026-08-02 review
                   approved instead of being squeezed by the chips. `w-full`
                   still caps it to the region; below NARROW_PANE_THRESHOLD_PX
                   the mode falls back to the list and the card narrows back.
                   Issue #1276: a doc holding a table takes the wide card
                   (1280px, or 1584px with the margin column) so the table fits
                   the pane; `data-dm-wide-canvas` keeps the prose blocks at
                   the reading measure inside it (styles.css). */
                data-dm-wide-canvas={wideCanvas ? "" : undefined}
                className={`relative isolate mx-auto mt-4 mb-10 w-full ${wideCanvas ? (inPlaceMargin ? "max-w-[1584px]" : "max-w-[1280px]") : inPlaceMargin ? "max-w-[1072px]" : "max-w-3xl"} rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm sm:px-12 sm:py-10 scroll-mt-28`}
                onClick={handleProseAreaClick}
              >
                {/* WEB-005: the live surface (PM in Read/Suggest/Edit, CM in
                    Code) stays MOUNTED (never unmounted) while previewing a
                    prior version — only its visibility is toggled via the
                    `hidden` attribute. Unmounting would destroy the live model
                    and any dirty, not-yet-saved edits it holds, so a preview
                    round-trip must never touch it. */}
                {/* storage#281 folds `showingCombineView` in here too: the
                    article above is already hidden while the combine view
                    stands in, but this is the attribute that owns "the live
                    surface hides, it never unmounts", and every other use of
                    `showingLatestOverlay` carries the combine flag beside it. */}
                <div hidden={previewContent !== null || showingLatestOverlay || showingCombineView}>
                  {/* #1461 U5.5: the CM6 stack is not mounted in the PM modes
                      (Read, Suggest, Edit) — ProseMirror is the model there.
                      The geometry-based layers (MarkerBodyLayer/
                      AnnotationMargin below) are fed the visible surface's
                      geometry. */}
                  {/* HTML docs, view mode: the CM6 stack stays MOUNTED but
                      hidden — CodeMirror is the HTML document's model — so
                      marker adoption still lands in the buffer,
                      while the placeholder below stands in visually. The
                      sandboxed rendered-HTML iframe replaces the placeholder
                      in a later slice. */}
                  {/* JSON docs, view mode: same discipline again — the CM6
                      stack stays mounted behind the read-only JsonTreeView so
                      the buffer (and the save path that hangs off it) is
                      never torn down by a mode round trip. */}
                  {/* Google reference docs, view mode: identical discipline —
                      the CM6 stack stays mounted behind the read-only
                      reference card. */}
                  {/* Issue #245: a FLEX ROW while the in-place margin is up —
                      the margin is a 280px column BESIDE the document, not a
                      block after it. #1460 U4: the row wraps WHICHEVER surface
                      is showing (PM in View/Suggest/Edit, CM in Code), so the
                      margin and the badge layer follow the reading surface
                      rather than the CM stack. The absolutely-positioned
                      layers here (SelectionBubble, MarkerBodyLayer) are out of
                      flow and keep their coordinate space either way. */}
                  <div className={inPlaceMargin ? "flex items-start gap-6" : undefined}>
                  {/* `min-w-0`: without it the prose column refuses to shrink
                      below its content's intrinsic width and pushes the
                      margin out of the card. */}
                  <div className={inPlaceMargin ? "min-w-0 flex-1" : undefined}>
                  {/* #1461 U5.5 (S46): CodeMirror is mounted only where it is
                      the document's model — markdown Code and every
                      non-markdown format. Never behind the PM surface (Read,
                      Suggest, Edit). The html frame and the json tree still
                      stand over a hidden one: it holds their bytes. */}
                  {!pmMounted ? (
                  <div hidden={(isHtmlDoc && mode === "view") || jsonViewActive}>
                    <EditorSurface
                      // #1461 U5.3 (spec D6, S46): entering Code seeds the
                      // buffer from the saved bytes as a fresh mount
                      // (`codeSeed`); a document opened in Code (or a
                      // non-markdown one) starts from the doc seed.
                      key={codeSeed !== null ? `${seed.mountId}:${codeSeed.mountId}` : seed.mountId}
                      initialDoc={codeSeed !== null ? codeSeed.content : seed.content}
                      onDocChange={handleDocChange}
                      onReady={handleReady}
                      onDestroy={handleCmDestroy}
                      // Review iteration 1 required-fix #2: lock editing (a
                      // Compartment-based reconfigure — see setEditorLocked,
                      // editor-state.ts — never a remount) while a marker op is
                      // posting or its canonical content is still being
                      // adopted, so the buffer can't shift under a pending
                      // request. The CM6 buffer is editable only in Code —
                      // readOnly is forced whenever mode isn't "code", and even in code view it
                      // stays locked while a read-only overlay (`canModify`)
                      // stands in. Programmatic dispatches (adoption) are
                      // unaffected by the readOnly facet, only user
                      // keystrokes/commands are.
                      // HTML docs are never editable in ANY mode — the buffer
                      // is a read-only source view, and every write path (the
                      // formatting commands self-guard on `state.readOnly`,
                      // and `triggerSave` bails on format) hangs off this.
                      // …and never above the server's ceiling (issue #285
                      // review, AUD-8): Code is drawn unconditionally, so a
                      // `view` caller — every auditor, on every document in the
                      // organization — got an EDITABLE raw buffer that
                      // autosaved into a 403. `canEditByCapability` is true
                      // whenever no ceiling was sent, so nothing an owner or an
                      // edit-holder does changes.
                      readOnly={
                        markerAdopt.editingLocked ||
                        switchPending ||
                        mode !== "code" ||
                        !canModify ||
                        isHtmlDoc ||
                        !canEditByCapability
                      }
                      format={docFormat}
                      onBlur={() => saveCurrent("blur")}
                      onSelectionChange={setCmSelection}
                      // Issue #473: image paste/drop in the markdown Code
                      // surface. The handler lives only in the code config
                      // and refuses whenever `readOnly` (above) holds.
                      imageUpload={docFormat === "markdown" && imageUploader !== null ? imageUploader : undefined}
                      onImageUploadError={handleImageUploadError}
                    />
                    {mode === "code" && docFormat === "markdown" ? (
                      <ImageUploadStatus
                        inFlight={imageUploadsInFlight}
                        error={imageUploadError}
                        onDismiss={() => setImageUploadError(null)}
                      />
                    ) : null}

                    {/* Floating bubble formatting toolbar — code view only
                        (P1-1: the bubble/Mod-b/Mod-i keymap live only where raw
                        markdown bytes are actually editable). `visible` ANDs
                        together: code mode, never over a version preview
                        (there is no live buffer to format underneath
                        VersionPreviewOverlay), hidden while a marker op is
                        posting/adopting (the buffer can't shift under a
                        pending request — same gate `readOnly` above uses), and
                        hidden while the composer is already open (its own
                        Cancel/Submit affordances take over). */}
                    <SelectionBubble
                      view={readyViewAccess}
                      selection={cmSelection}
                      // `docSupportsMarkers`: for a JSON doc the bubble would
                      // otherwise collapse to Comment ALONE (formatting off,
                      // below) — the exact opposite of the intent. A data file
                      // carries no markers, so there is no bubble at all.
                      visible={
                        docSupportsMarkers &&
                        mode === "code" &&
                        previewContent === null &&
                        !markerAdopt.editingLocked &&
                        composing === null
                      }
                      onComment={handleCommentClick}
                      commentDisabled={annotatingDisabled}
                      commentDisabledReason={annotatingDisabledReason}
                      // #250 D1: Ask sits beside Comment under exactly the
                      // same gate — same anchor pipeline, same comment-tier
                      // capability.
                      onAsk={handleAskClick}
                      // HTML docs: code view is a read-only source view, so the
                      // bubble collapses to Comment alone (the markdown
                      // formatting commands are meaningless in HTML anyway).
                      // JSON/gref: markdown bold/italic delimiters are literal
                      // text inside a string, so the same suppression applies —
                      // defensive now that `visible` already excludes both.
                      formattingEnabled={!isHtmlDoc && !isJsonDoc && !isGrefDoc && !isScriptDoc}
                      commentShortcut={commentShortcut}
                    />

                  </div>
                  ) : null}
                  {/* An empty CM6 buffer renders no blocks at all — nothing
                      visible. Tell the user explicitly rather than showing a
                      blank pane that looks broken. */}
                  {/* #1460 U4: outside the CM stack, so it shows over PM
                      Read too; never in Suggest/Edit (typing into an empty
                      document) nor over the html frame or the json tree. */}
                  {(pmMounted ? (pmSource ?? lastSaved) : liveDoc) === "" && (mode === "view" || mode === "code") && !(isHtmlDoc && mode === "view") && !jsonViewActive ? (
                    <p role="status" className="px-6 py-4 text-sm text-zinc-500">
                      This document is empty.
                    </p>
                  ) : null}

                  {/* WEB-011: numbered body markers over the document — always
                      present alongside non-orphaned annotations, independent of
                      the LAYOUT-005 list/in-place toggle below. #1460 U4:
                      positioned through `marginGeometry` — PM coordsAtPos in
                      View/Suggest/Edit, CM in Code — never the hidden one. */}
                  {/* `!isHtmlDoc`: same coordsAtPos-on-hidden-DOM concern —
                      an HTML doc in view mode hides this whole CM6 stack
                      behind the placeholder, and in code mode the geometry
                      is raw source, not prose. */}
                  {/* `docSupportsMarkers` is belt-and-braces for json (the
                      daemon refuses marker writes on it, so `validMarkers`
                      should be empty anyway) — but a file externally
                      hand-edited to contain marker bytes must still never
                      grow an annotation layer. */}
                  {!isHtmlDoc && docSupportsMarkers && marginGeometry !== null && validMarkers.length > 0 ? (
                    <MarkerBodyLayer geometry={marginGeometry} markers={validMarkers} onMarkerClick={handleMarkerClick} />
                  ) : null}

                  {/* Selection popup (replaces the ENH-3c double-click
                      accelerator): Comment/Suggest on the selected text.
                      Lives OUTSIDE the CM6 stack above (a sibling of it and
                      of the PM mount block below) because it serves the PM
                      surface (View, Suggest, Edit; #1460 U4), where that
                      stack is not mounted at all (#1461 U5.5).
                      Positioning is unaffected by living here: `readSelPos`
                      is computed relative to `proseContainerRef`, which wraps
                      both surfaces, not relative to this menu's DOM ancestor.
                      `visible` ANDs: a rendered mode (Viewing or Suggesting —
                      the code-view SelectionBubble above owns selections
                      there), never over a version preview or the stale "View
                      latest" overlay (`canModify` — those are read-only
                      stand-ins with no live buffer), and hidden while the
                      composer is already open (its Cancel/Submit affordances
                      take over). */}
                  {/* HTML docs, view mode: the document itself, rendered in a
                      sandboxed iframe. The CM6 stack above stays
                      mounted-but-hidden behind it so marker adoption still
                      lands in the buffer. `key` on the doc identity is what
                      makes a doc switch a genuinely new frame (fresh
                      single-use token), never a re-used one. */}
                  {htmlFrameActive && state.status === "loaded" ? (
                    <HtmlDocFrame
                      key={htmlDocKey ?? ""}
                      ws={state.ws}
                      path={state.path}
                      request={request}
                      frameRef={htmlFrameRef}
                      stale={htmlFrameStale}
                      onRefresh={handleHtmlFrameRefresh}
                    />
                  ) : null}

                  {/* The host-side authorization for a doc-frame writeJson
                      ask: rendered by the HOST, outside the frame, so nothing
                      the framed document draws can spoof or dismiss it. */}
                  {htmlFrameActive && pendingJsonWrite !== null ? (
                    <JsonWriteConfirmDialog
                      path={pendingJsonWrite.prepared.path}
                      newContent={pendingJsonWrite.prepared.newContent}
                      currentContent={pendingJsonWrite.prepared.currentContent}
                      onConfirm={handleJsonWriteConfirm}
                      onDecline={handleJsonWriteDecline}
                    />
                  ) : null}

                  {/* JSON docs, Viewing: the read-only collapsible tree over
                      the LIVE buffer (`liveDoc`), not `state.content` — the
                      buffer is the single source of truth for doc text, so a
                      Code-view edit is reflected the moment the user switches
                      back. Invalid JSON is handled inside the component
                      (notice + raw file), never by trapping the user in a
                      view they can't fix from. */}
                  {jsonViewActive ? (
                    // This surface HAS a Code view, so it opts into naming it.
                    // JsonTreeView's default hint deliberately does not (it has
                    // to hold on the phone too) — see that file's header.
                    <JsonTreeView
                      content={liveDoc}
                      recoveryHint="Fix it in Code view or with an external editor."
                    />
                  ) : null}

                  {/* HTML docs, Viewing: the same menu, but driven by the
                      frame's postMessage bridge instead of the host document's
                      `selectionchange`, and collapsed to Comment alone.
                      • Suggest — the format has no suggestion surface at all.
                      • Copy link to section — unavailable BY CONSTRUCTION, not
                        by choice: it walks up from the selection's DOM node to
                        the enclosing heading's `data-sourcepos`, and the host
                        can reach neither the frame's DOM (opaque origin) nor a
                        markdown heading (there are none in HTML source). The
                        bridge message carries no heading information to
                        substitute for either. */}
                  {htmlFrameActive ? (
                    <ReadSelectionMenu
                      position={readSelPos}
                      visible={htmlFrameSelection !== null && canModify && composing === null}
                      onComment={handleHtmlFrameComment}
                      commentDisabled={annotatingDisabled}
                      commentDisabledReason={annotatingDisabledReason}
                    />
                  ) : (
                    <ReadSelectionMenu
                      position={readSelPos}
                      // HTML docs are served by the branch above; this is the
                      // markdown surfaces' menu (Viewing + Suggesting).
                      visible={
                        docSupportsMarkers &&
                        !isHtmlDoc &&
                        // #605: Editing too — Comment and Ask only (see
                        // `mode` below), anchored through the aligned PM path.
                        (mode === "view" || mode === "suggest" || mode === "edit") &&
                        canModify &&
                        composing === null &&
                        // A `view` grant has no composer entry point at all;
                        // the menu's remaining items aren't worth a popup.
                        canCommentByCapability
                      }
                      onComment={handleCommentClick}
                      commentDisabled={annotatingDisabled || pmCommentAnchorBlocked}
                      commentDisabledReason={
                        annotatingDisabled
                          ? annotatingDisabledReason
                          : pmCommentAnchorBlocked
                            ? pmAnchorFailureText
                            : undefined
                      }
                      // #250 D1: Ask rides Comment's gate exactly — including
                      // `pmCommentAnchorBlocked`, since it uses the same
                      // anchor derivation (`currentCommentAnchor`).
                      onAsk={handleAskClick}
                      notice={selectionNotice}
                      {...(canSuggestByCapability
                        ? {
                            onSuggest: handleSuggestClick,
                            suggestDisabled: annotatingDisabled || pmSuggestAnchorBlocked,
                            suggestDisabledReason: annotatingDisabled
                              ? annotatingDisabledReason
                              : pmSuggestAnchorBlocked
                                ? pmAnchorFailureText
                                : undefined,
                          }
                        : {})}
                      onCopyLink={handleCopySectionLink}
                      /* #406 Phase 2: which rendered mode summoned the menu.
                         Viewing and Suggesting offer different verbs, and the
                         menu is the one place that difference is visible.
                         #605: Editing offers Comment and Ask, no Suggest. */
                      mode={mode === "suggest" ? "suggest" : mode === "edit" ? "edit" : "view"}
                      commentShortcut={commentShortcut}
                    />
                  )}

                  {/* STORY-007/Phase 2b: the live PM surface — mounted while in
                      either PM-backed mode (unlike the CM6 stack above, which
                      stays mounted-but-hidden). `annotations` is the FULL
                      unfiltered marker list (including orphaned/
                      payloadInvalid) — chip rendering degrades gracefully for
                      those, unlike `validMarkers` which excludes orphans. */}
                  {pmMounted ? (
                    <>
                      {/* STORY-009: formatting toolbar, edit mode only — P1-1's
                          formatting affordances (the SelectionBubble/Mod-b
                          keymap equivalents live only where raw markdown
                          bytes are actually editable) have no Suggesting
                          counterpart (out of scope for Phase 2b). Kept
                          OUTSIDE the onBlur-triggers-save wrapper below: that
                          wrapper mirrors EditorSurface's onBlur-saves-the-
                          buffer convention for the PM contentEditable
                          specifically, and a toolbar control (e.g. the link
                          URL input) losing focus is not "the document lost
                          focus". Hidden/inert while a marker op is posting/
                          adopting or the buffer isn't modifiable — same gate
                          as PmEditor's own `readOnly` prop just below. */}
                      {mode === "edit" ? (
                        <ProseToolbar
                          editor={readyPmEditor}
                          disabled={markerAdopt.editingLocked || !canModify}
                          // Issue #473: the "Image" button (same upload as
                          // paste/drop into the editor below).
                          imageUpload={
                            docFormat === "markdown" && imageUploader !== null ? imageUploader : undefined
                          }
                          onImageUploadError={handleImageUploadError}
                        />
                      ) : null}
                      {mode === "edit" && docFormat === "markdown" ? (
                        <ImageUploadStatus
                          inFlight={imageUploadsInFlight}
                          error={imageUploadError}
                          onDismiss={() => setImageUploadError(null)}
                        />
                      ) : null}
                      {/* STORY-008: save-on-blur mirrors EditorSurface's own
                          `onBlur={() => saveCurrent("blur")}` above — React's
                          synthetic blur event bubbles (unlike the native DOM
                          event), so this wrapper sees it when the live PM
                          contenteditable loses focus, same as CM6's
                          domEventHandlers-based onBlur. In suggest mode the
                          CM6 buffer can never actually be dirty from typing
                          (capture never touches it directly), so `saveCurrent`
                          is a harmless no-op there — kept uniform across both
                          PM modes rather than special-cased. */}
                      <div data-testid="pm-host" onBlur={() => saveCurrent("blur")}>
                        <PmEditor
                          // #1460 U4 (spec D5): one mounted editor across
                          // View, Suggest and Edit — `mode` reconfigures it in
                          // place (never a `key={mode}` remount, which lost
                          // the caret, scroll and undo on every switch). It
                          // unmounts only in Code.
                          //
                          // #1461 U5.5 (P05): `source` is the mount seed only —
                          // a doc open or a Code exit. Content changes after
                          // mount go through `handle.adopt`; a re-seed of the
                          // same document (a recovered edit found once the
                          // principal arrives) remounts on the seed's identity.
                          key={seed.mountId}
                          ref={pmRef}
                          source={pmSource ?? ""}
                          readOnly={
                            markerAdopt.editingLocked ||
                            !canModify ||
                            (mode === "suggest" && suggestPosting) ||
                            switchPending
                          }
                          annotations={markers}
                          // Issue #170: the same memoized fetcher pair the
                          // ProseMarkdown surfaces use (history preview, View
                          // latest), through one resolve/fetch rule.
                          assets={docAssets}
                          // #498: stable wrappers (see `pmStableHandlers`),
                          // so PmEditor's memo holds across keystrokes.
                          onMarkerClick={pmStableHandlers.onMarkerClick}
                          onEditInCodeView={pmStableHandlers.onEditInCodeView}
                          // #1187: only someone who can save in code view is
                          // sent there; anyone else reads why it's locked.
                          codeViewEditable={canEditByCapability}
                          // #1461 U5.3 (S49): no per-keystroke markdown — a keystroke
                          // serializes nothing; `onEdited` flips the dirty bit
                          // and arms the autosave, which serializes once.
                          onEdited={handlePmEdited}
                          // #1461 U5.2: a re-projection landed (adopt or seed).
                          onReprojected={handlePmReprojected}
                          onReady={handlePmReady}
                          onSerializeError={pmStableHandlers.onSerializeError}
                          // Issue #883: autodetected references decorate and
                          // follow on Editing (⌘-click) and Suggesting (click).
                          // The resolver/path are memoized values; the follow
                          // handler is a #498 stable wrapper.
                          docRefResolver={docRefResolver}
                          docRefFromPath={docRefFromPath}
                          onFollowLink={pmStableHandlers.onFollowLink}
                          mode={mode === "suggest" ? "suggest" : mode === "edit" ? "edit" : "view"}
                          // #1460 U4 (§7 item 9): View's block-hover 💬 and
                          // heading-hover 🔗, on the PM surface — the same
                          // gates the rendered CM surface applied (#498
                          // stable wrappers; PmEditor shows them in View only).
                          onBlockComment={
                            docSupportsMarkers &&
                            previewContent === null &&
                            !annotatingDisabled &&
                            canCommentByCapability
                              ? pmStableHandlers.onBlockComment
                              : undefined
                          }
                          onHeadingLink={pmStableHandlers.onHeadingLink}
                          // #1460 U4: the suggest props below are passed in
                          // every mode — PmEditor consults its own `mode`, and
                          // `telemetry`/`suggestIdleFlushMs` are construction-
                          // time, so an editor mounted in Edit must already
                          // carry them for a later switch to Suggest.
                          // #1172 Unit 6: the row menu's insert/delete become
                          // suggestions in Suggesting only (a stable wrapper,
                          // #498); Editing applies them directly.
                          onSuggestRow={pmStableHandlers.onSuggestRow}
                          telemetry={telemetry}
                          // #498: one fixed pair per flush controller (see
                          // `pmSuggestPropsFor`), still bound to THIS
                          // render's `suggestController` per STORY-017 (the
                          // null pair outside Suggest).
                          onSuggestFlush={pmSuggestPropsFor(suggestController).onSuggestFlush}
                          suggestGuard={pmSuggestPropsFor(suggestController).suggestGuard}
                          // Issue #451: save a type-over after a typing
                          // pause, not only when the caret leaves it.
                          suggestIdleFlushMs={SUGGEST_IDLE_FLUSH_MS}
                          // Issue #473: image paste/drop — Editing only
                          // (PmEditor also stands it aside outside Edit).
                          imageUpload={mode === "edit" && docFormat === "markdown" ? imageUploader : null}
                          onImageUploadError={handleImageUploadError}
                        />
                        {/* STORY-008/Phase 2b: announce the same editingLocked
                            window EditorSurface's readOnly prop already
                            reflects above — a marker op is posting/adopting,
                            so the buffer can't shift under it and PM is
                            briefly non-editable too. The same message covers
                            a suggest-flush drain in progress. */}
                        {markerAdopt.editingLocked || (mode === "suggest" && suggestPosting) ? (
                          <p role="status" aria-live="polite" className="px-6 py-2 text-xs text-zinc-500 italic">
                            Editing is paused while your last change is applied…
                          </p>
                        ) : null}
                        {/* #1466: a refusal outlives Suggest. Leaving it
                            strips the refused proposal's marks, so the strip
                            (whose reason says it was not sent) stays to say
                            so rather than the proposal vanishing unexplained. */}
                        {mode === "suggest" || typeoverRefusal(typeoverSave) !== null ? (
                          <TypeoverSaveStatus
                            state={typeoverSave}
                            busy={markerAdopt.editingLocked || suggestPosting}
                            onRetry={handleTypeoverRetry}
                            onSaveNote={handleTypeoverNoteSave}
                            onDismissRefusal={() => setTypeoverSave((prev) => withTypeoverRefusal(prev, null))}
                          />
                        ) : null}
                      </div>
                    </>
                  ) : null}
                  </div>

                    {/* LAYOUT-005 "in-place" viewmode: chips render here, in
                        the row's SECOND column, anchored to the visible
                        surface's geometry (#1460 U4: PM in every mode but
                        Code) — instead of the aside list below. */}
                    {inPlaceMargin && marginGeometry !== null ? (
                      <AnnotationMargin
                        geometry={marginGeometry}
                        /* The in-place column draws the same selection the
                           list does — one focused thread, whichever layout. */
                        selectedId={selectedMarkerId}
                        /* #406: THE FILTER REACHES THIS COLUMN TOO. The head's
                           chips are drawn in both layouts, so a margin fed the
                           unfiltered set left them inert — clicking "Mine"
                           changed a chip's highlight and nothing else. The
                           NUMBERS still come from the full open set
                           (`numbering`), which is the same list
                           `MarkerBodyLayer` above numbers its in-prose glyphs
                           from and the same one the aside list indexes into:
                           a chip's number is its position in the document, not
                           its position in what the reader chose to look at. */
                        markers={marginThreads}
                        numbering={validMarkers}
                        onReply={!annotatingDisabled ? handleReply : undefined}
                        onEditReply={!annotatingDisabled ? handleEditReply : undefined}
                        onWithdrawReply={!annotatingDisabled ? handleWithdrawReply : undefined}
                        onResolve={!annotatingDisabled ? handleResolve : undefined}
                        /* Issue #652: no Accept/Reject below `edit` — see the
                           list chip's gate above for why. */
                        onAccept={!suggestionDecisionsDisabled && canEditByCapability ? handleAccept : undefined}
                        acceptStalesLine={acceptStales}
                        onReject={!suggestionDecisionsDisabled && canEditByCapability ? handleReject : undefined}
                        participants={participants}
                        onAssign={!annotatingDisabled ? handleAssign : undefined}
                        onRemoveRequirement={!annotatingDisabled ? handleRemoveRequirement : undefined}
                        /* Issue #471 D5: the editor half of the reassign right a
                           name-only assignee's one-click re-send is offered on. */
                        canEdit={canEditByCapability}
                        /* #762: same Code-mode default as the list chip. */
                        preferSource={mode === "code"}
                        suggestionTables={suggestionTables}
                        rosterPartial={rosterPartial}
                        onChipActivate={handleChipActivate}
                        flashedId={flashedMarkerId}
                        onCopyLink={handleCopyCommentLink}
                        onLoadContextCompare={chipStableHandlers.onLoadContextCompare}
                        /* #406 F4: the same clock every other chip on this
                           screen prints from, and the identity the chip needs
                           to say "assigned to you" — the aside list passed
                           both and the margin did not, so one layout named the
                           assignee and the other said "you". */
                        now={panelNow}
                        self={props.currentPrincipal ?? null}
                        /* Issue #445: a refused write speaks on the margin
                           chip it came from, exactly as in the list layout. */
                        refusal={markerRefusal}
                      />
                    ) : null}
                  </div>
                </div>

                <ProseStandIns
                  previewContent={previewContent}
                  approvedPreviewOpen={approvedPreviewOpen}
                  setApprovedPreviewOpen={setApprovedPreviewOpen}
                  setPreviewContent={setPreviewContent}
                  docFormat={docFormat}
                  showingLatestOverlay={showingLatestOverlay}
                  latest={latest}
                  suggestionMenu={suggestionMenu}
                  suggestionDecisionsDisabled={suggestionDecisionsDisabled}
                  markers={markers}
                  handleAccept={handleAccept}
                  handleReject={handleReject}
                  setSuggestionMenu={setSuggestionMenu}
                  acceptStales={acceptStales}
                  composing={composing}
                  composerCard={composerCard}
                />
              </div>
            </DocAssetContext.Provider>
            </DocRefContext.Provider>
            </DocLinkContext.Provider>
          </article>

          {/* storage#281: the disk-conflict comparison. A sibling of the
              <article> above (and of the comments <aside> below) so it takes
              the document area's full width, not the max-w-3xl reading column
              — the same flex-child role the article plays.

              Pure over the three texts this view already holds: base (the
              content the buffer was built from), ours (the live buffer) and
              theirs (what is on disk now, fetched by the stale follow-up).
              The `lastSaved`/`liveDoc` STATE values are used rather than their
              ref mirrors so the comparison re-derives on re-render. No new
              request, no new daemon route; applying goes through the same
              docSaveStore.save() call "Save my version" makes. */}
          {showingCombineView && latest !== null ? (
            <CombineView
              docPath={path}
              base={lastSaved}
              ours={combineOurs}
              theirs={latest.content}
              onApply={handleCombineApply}
              onClose={() => setCombineOpen(false)}
              /* #1700: a section jump is refused while the comparison stands
                 in, since closing it would discard the choices made here. */
              notice={
                revealRefused ? "Close this comparison to jump to a section. Your choices here are kept." : null
              }
            />
          ) : null}

          {/* WEB-008/009: comments panel — collapsed by default, toggled from
              the sticky doc bar (UI review 2026-08-08: the old always-mounted
              collapsed edge rail scrolled away with the document, so the
              closed state now renders nothing here at all). LAYOUT-005: the
              expanded panel shows either the "list" chip <ul> below or, in
              "in-place" mode, defers to the CM-geometry AnnotationMargin
              rendered above inside the prose area. */}
          {/* `docSupportsMarkers` makes the invariant unconditional rather
              than merely unreachable: for a json doc the only control that
              sets `commentsExpanded` is already gone from the sticky bar. */}
          {/* Epic #406 Phase 2 — THE ONE RAIL.
              Comments and History are tabs of a single 340px inspector now:
              one open/closed flag, one tab row, and nothing that can evict
              anything. Only the ACTIVE tab's body is mounted — History's fetch
              is lazy by design, and a hidden-but-mounted body would re-add the
              request per doc open that laziness exists to avoid. */}
          {inspectorOpen ? (
            <DocumentInspector
              props={props}
              state={state}
              ws={ws}
              path={path}
              degradedCount={degradedCount}
              inspectorOpen={inspectorOpen}
              inspectorTabs={inspectorTabs}
              clampedInspectorTab={clampedInspectorTab}
              showInspectorTab={showInspectorTab}
              askComposerNonce={askComposerNonce}
              commentsExpanded={commentsExpanded}
              historyExpanded={historyExpanded}
              previewContent={previewContent}
              setPreviewContent={setPreviewContent}
              setApprovedPreviewOpen={setApprovedPreviewOpen}
              approvedPreviewGenRef={approvedPreviewGenRef}
              setViewingLatest={setViewingLatest}
              setCombineOpen={setCombineOpen}
              loadSignoffVersionContent={loadSignoffVersionContent}
              loadSignoffCurrentRead={loadSignoffCurrentRead}
              docSupportsMarkers={docSupportsMarkers}
              isHtmlDoc={isHtmlDoc}
              docLinkNavigation={docLinkNavigation}
              docRefContext={docRefContext}
              threadFilterCounts={threadFilterCounts}
              threadFilter={threadFilter}
              visibleOpenSignoffAsks={visibleOpenSignoffAsks}
              visibleOpenQuestions={visibleOpenQuestions}
              questionCandidates={questionCandidates}
              validMarkers={validMarkers}
              displayedThreads={displayedThreads}
              orphanedMarkersForSection={orphanedMarkersForSection}
              asksInThisFilter={asksInThisFilter}
              resolvedThreads={resolvedThreads}
              openSignoffAsks={openSignoffAsks}
              chooseThreadFilter={chooseThreadFilter}
              commentsView={commentsView}
              paneWideEnough={paneWideEnough}
              commentsPanelId={commentsPanelId}
              historyPanelId={historyPanelId}
              signoffCandidates={signoffCandidates}
              approvalOpState={approvalOpState}
              canDecide={canDecide}
              canApproveByCapability={canApproveByCapability}
              roleAdmittedRead={roleAdmittedRead}
              canEditByCapability={canEditByCapability}
              canCommentByCapability={canCommentByCapability}
              rosterPartial={rosterPartial}
              signoffReviewerRows={signoffReviewerRows}
              headerContentHash={headerContentHash}
              historyState={historyState}
              submitSignoffDecision={submitSignoffDecision}
              headerSeeChangesTarget={headerSeeChangesTarget}
              signoffRequestState={signoffRequestState}
              flushNow={flushNow}
              reviewerStatus={reviewerStatus}
              docQuestions={docQuestions}
              renderPanelChip={renderPanelChip}
              annotatingDisabled={annotatingDisabled}
              handleTrackQuestion={handleTrackQuestion}
              dismissedCandidates={dismissedCandidates}
              commentShortcut={commentShortcut}
              chipStableHandlers={chipStableHandlers}
              participants={participants}
              isMarkerBusy={isMarkerBusy}
              markerRefusal={markerRefusal}
              resolvedOpen={resolvedOpen}
              setResolvedOpen={setResolvedOpen}
              expandedResolvedId={expandedResolvedId}
              setExpandedResolvedId={setExpandedResolvedId}
              panelNow={panelNow}
              handleReopen={handleReopen}
              docHistoryStore={docHistoryStore}
              dirty={dirty}
              request={request}
              lastSaved={lastSaved}
              docReadStore={docReadStore}
            />
          ) : null}
        </div>

        {formReplyOpen ? (
          <FormReplyDialog
            markers={markers}
            docPath={path}
            ws={ws}
            currentPrincipal={props.currentPrincipal}
            localAuthor={resolvedLocalAuthor}
            telemetry={telemetry}
            onClose={() => setFormReplyOpen(false)}
          />
        ) : null}

        </MentionComposeContext.Provider>
      );
    }
  }
}
