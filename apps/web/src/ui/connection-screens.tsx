// Non-connected boot state screens + the protected shell.
// Two-pane shell: a collapsible + resizable Files pane and the main
// document/reading area. Workspace switching lives in the header's workspace
// button and its modal picker (workspace-picker-modal.tsx), not in a rail.

// The boot-state screens live in `boot-screens.tsx` so the signed-out front
// door can paint without this module's shell graph (#704). Re-exported here so
// existing importers (App, ~60 tests) are unchanged.
export {
  AccessDeniedScreen,
  AuthRequiredScreen,
  ConnectingScreen,
  NotFoundScreen,
  UnauthorizedScreen,
  UnreachableScreen,
  VersionMismatchScreen,
} from "./boot-screens";

import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useCallback,
  useSyncExternalStore,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { formatDescriptorForPath } from "@draftmesh/contracts";
import type { DaemonInfo, DocListItem, SearchHit } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { safeEmit, type Telemetry } from "../connection/telemetry";
import type { DiscoveryProvider } from "../connection/discovery";
import type { WorkspaceScopedDaemonEvent } from "@draftmesh/contracts";
import {
  createWorkspacesStore,
  type WorkspaceFactsResult,
  type WorkspacesStore,
} from "../workspaces/workspaces-store";
import { createDocTreeStore, type DocTreeStore } from "../workspaces/doc-tree-store";
import { createTreeRelistScheduler } from "../workspaces/tree-relist";
import { WORKSPACE_DOC_LIST_PAGE_SIZE, type DocsState } from "../workspaces/docs-store";
import {
  inferMovedPath,
  isDocGoneOutcome,
  openDocReadPhase,
  workspaceAvailabilityOf,
  type OpenDocReadPhase,
} from "../workspaces/doc-gone";
import { invalidateWorkspaceMarkerSweep } from "../workspaces/use-participants";
import { createDocReadStore, type DocReadStore, type DocReadState } from "../workspaces/doc-read-store";
import { createDocSaveStore, type DocSaveStore, type DocSaveState } from "../workspaces/doc-save-store";
import { createDocHistoryStore, type DocHistoryStore } from "../workspaces/doc-history-store";
import { createRemoteUpdateStore, type RemoteUpdateStore } from "../workspaces/remote-update-store";
import { reconcileOpenDocument, trackSupersededSaves } from "../workspaces/reconcile-open-document";
import { createMarkerOpStore, type MarkerOpStore } from "../workspaces/marker-op-store";
import { createApprovalOpStore, type ApprovalOpStore } from "../workspaces/approval-op-store";
import {
  createSignoffRequestOpStore,
  type SignoffRequestOpStore,
} from "../workspaces/signoff-request-op-store";
import { notifyJsonFileChanged } from "./json-data-bridge";
import { createEventSubscriptionStore } from "../connection/event-subscription-store";
import {
  createDocumentEventSubscriptionStore,
  type DocumentLiveState,
} from "../connection/document-event-subscription-store";
import { createCloudWorkspaceCreator } from "../workspaces/cloud-workspace-create";
import { listDatastores, type DatastoreJson } from "../settings/datastores-api";
import { createIdentityStore, type CurrentPrincipal } from "../workspaces/identity-store";
import { useIdentity } from "../workspaces/use-identity";
import { createCloudAuthStore } from "../workspaces/cloud-auth-store";
import { useDocumentLiveTarget } from "../connection/use-document-live-target";
import { useCloudAuth } from "../workspaces/use-cloud-auth";
import { readOpenWsParam, stripOpenWsParam } from "../workspaces/open-ws-param";
import {
  parseDeepLink,
  parseDirDeepLink,
  buildDeepLinkHref,
  buildDirDeepLinkHref,
  type DeepLink,
  type DirDeepLink,
} from "../workspaces/deep-link-param";
import { addressForDoc, addressForHome } from "../workspaces/doc-address";
import { documentTitleFor } from "../workspaces/document-title";
import { useDocumentTitle } from "../workspaces/use-document-title";
import { folderDisclosureKeys } from "../workspaces/doc-tree";
import { useWarmDocTitles } from "../workspaces/warm-doc-titles";
import {
  readFilesPaneWidth,
  readOpenFolders,
  renamePinnedDoc,
  writeFilesPaneWidth,
  writeOpenFolders,
} from "../workspaces/file-tree-prefs";
import {
  navCanGoBack,
  navCanGoForward,
  navCurrent,
  navGoBack,
  navGoForward,
  navJumpTo,
  navPushEntry,
  navRenamePath,
  navReplaceCurrent,
  navReset,
  navTrail,
  type NavState,
  type NavTrailItem,
} from "./nav-stack";
import { useWorkspaces } from "../workspaces/use-workspaces";
import { OnboardingEmptyState } from "./workspace-screens";
import { WorkspaceMapView, failureMessage } from "./workspace-map-view";
import { createWorkspaceMapStore, type WorkspaceMapStore } from "../workspaces/workspace-map-store";
import { BrandLogo } from "./brand-logo";
import { NewWorkspaceDialog } from "./new-workspace-dialog";
import { WorkspacePickerModal } from "./workspace-picker-modal";
import { FilesExplorer } from "./files-explorer";
import { WorkspaceTile } from "./workspace-tile";
import { NewDocumentDialog, type NewDocumentCreated } from "./new-document-dialog";
import { useDocumentDelete } from "./document-delete-layer";
import { useDocumentRename } from "./document-rename-layer";
import {
  deletedFilesAuthority,
  readDeletedBlock,
  type DeletedFilesAuthority,
  type DocumentDeleteGuard,
} from "../workspaces/doc-delete";
import { createDocCreator } from "../workspaces/doc-create";
import { rememberMode } from "./doc-mode-memory";
import { markNewlyCreated } from "./new-doc-arrival";
import { workspaceDisplayName } from "../workspaces/workspace-label";
import { OpaqueDocView } from "../viewer/opaque-doc-view";
import { createOpaqueDocStore, type OpaqueDocStore } from "../viewer/opaque-doc-store";
import { SettingsMenu } from "./settings-menu";
import { CommandPalette, RECENTS_MAX, type PaletteRow, type PaletteSection } from "./command-palette";
import { useWorkspaceDocs } from "../workspaces/use-workspace-docs";
// Epic #406: the palette became the app's keyboard door, so the shell now
// assembles it from the same gated verbs the chrome demoted.
import { formatShortcut, type DocumentCommandRegistration } from "./document-commands";
import { dispatchShellShortcut } from "./shell-shortcuts";
import { readRecentDocs, rememberRecentDoc, renameRecentDoc } from "../workspaces/recent-docs";
import {
  chooseWorkspaceOnBoot,
  readRecentWorkspaces,
  rememberWorkspaceOpened,
} from "../workspaces/recent-workspaces";
import { waitingRows, type WaitingRow } from "./waiting-section";
import { NotificationsMenu, type NotificationsStatus } from "./notifications-menu";
import { docDisplayTitle } from "../workspaces/doc-display-title";
import { formatRelativeTime } from "./relative-time";
import { daemonBuildLabel } from "../support/build-label";
import {
  filesAutoRedockFits,
  filesExplicitOpenDocks,
  filesPaneDynamicMax,
  type HeaderFitReport,
} from "./pane-fit";

// One import in flight, shared by the lazy component and the prefetch below
// (a `?doc=` boot fires both at once). Vitest 5's mocker hands the second of
// two concurrent imports of a vi.mock'd module the real one (#1139). A failed
// load is dropped so the next call can retry the chunk.
let documentViewImport: Promise<typeof import("./document-view")> | null = null;
const loadDocumentView = () => {
  documentViewImport ??= import("./document-view").catch((error: unknown) => {
    documentViewImport = null;
    throw error;
  });
  return documentViewImport;
};
const DocumentView = lazy(async () => {
  const module = await loadDocumentView();
  return { default: module.DocumentView };
});
// Settings (`?settings=<section>`) is its own chunk: the panel and its four
// sections load only when the route opens (bundle-boundaries.ts).
const SettingsMount = lazy(async () => {
  const module = await import("../settings/settings-mount");
  return { default: module.SettingsMount };
});
import { readSettingsRoute, useSettingsRoute, writeSettingsRoute } from "../settings/settings-route";
import { TempStoreNotice } from "../settings/temp-store-notice";
import { LandingFirstRun, useDocListLoadedEmpty } from "./first-run-empty";
// The inbox store, use-inbox and the item derivations live under inbox/: the
// palette's "Waiting on you" lane is the same question the Waiting section and
// the notifications menu ask, and reusing one engine keeps the answers identical.
import { createInboxStore } from "../inbox/inbox-store";
import {
  partitionUpdates,
  type InboxItem,
  type InboxSource,
  type UpdateItem,
} from "../inbox/inbox-partition";
import { callerCanEdit, DESKTOP_LISTED_REASONS } from "../workspaces/needs-you";
import {
  EXPORT_WORKSPACE_LABEL,
  canExportWorkspace,
  downloadWorkspaceExport,
} from "../workspaces/workspace-export";
import { IMPORT_WORKSPACE_LABEL, importWorkspaceZip } from "../workspaces/workspace-import";
import type { WorkspaceExportControl } from "./workspace-export-button";
import { useInbox } from "../inbox/use-inbox";
import { itemAct, itemActor } from "../inbox/inbox-item-view";

/**
 * Decide whether a `workspace.file.changed` event for (ws, path) should trigger
 * a silent re-read of the open document (WEB-017). Returns true only when the
 * changed file IS the currently-open, loaded document AND there is no pending
 * save — a dirty buffer (saving / stale / failed) is precious and must NEVER be
 * clobbered by a background refresh (WEB-004 staleness is honored instead).
 * Pure + exported so the data-loss guard is unit-testable independent of the
 * event-wiring useEffect.
 */
export function shouldSilentRefreshOnFileChange(
  docState: DocReadState,
  saveState: DocSaveState,
  ws: string,
  path: string
): boolean {
  if (!(docState.status === "loaded" && docState.ws === ws && docState.path === path)) {
    return false;
  }
  const hasPendingSave =
    saveState.status === "saving" ||
    saveState.status === "stale" ||
    saveState.status === "failed";
  return !hasPendingSave;
}

export interface OpenDocRefreshStores {
  docRead: Pick<DocReadStore, "getState" | "silentRefresh">;
  docSave: Pick<DocSaveStore, "getState">;
  remoteUpdate: Pick<RemoteUpdateStore, "noteFileChanged" | "noteReconnect">;
}

/**
 * The open document changed (or may have, while the socket was down).
 * PULL-002 hybrid gate: an editor with unsaved work for this exact doc DEFERS
 * the refresh (DocumentView shows the "Updated in the cloud" banner and runs
 * the deferred refresh itself once the buffer goes clean). Everything else
 * keeps today's silent refresh path. Shared by `workspace.file.changed` and,
 * since issue #518, every reconnect.
 */
export function refreshOpenDocAfterFileChange(
  stores: OpenDocRefreshStores,
  ws: string,
  path: string
): void {
  if (stores.remoteUpdate.noteFileChanged(ws, path, stores.docSave.getState())) {
    return;
  }
  if (
    shouldSilentRefreshOnFileChange(stores.docRead.getState(), stores.docSave.getState(), ws, path)
  ) {
    void stores.docRead.silentRefresh(ws, path);
  }
}

export interface OpenDocRefreshScheduler {
  /** Queue a refresh hint for the open document, or handle its dirty guard now. */
  schedule(ws: string, path: string, versionId?: string): void;
  /** Clear every pending timer. Safe to call repeatedly and before reuse. */
  cancel(): void;
}

export interface OpenDocRefreshSchedulerOptions {
  /** Trailing quiet period after the latest hint. */
  trailingMs?: number;
  /** Upper bound measured from the first hint in a burst. */
  maxWaitMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface PendingOpenDocRefresh {
  ws: string;
  path: string;
  versionId: string | undefined;
  firstAt: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Issue #517: turn a burst of file-change hints into one bounded, trailing
 * open-document GET. The event is still only a hint: equality skips exactly
 * the version already loaded, while unknown or differing versions schedule a
 * full GET. The dirty/save guards run both here and when the timer fires so a
 * clean editor that becomes dirty during the delay is never replaced.
 */
export function createOpenDocRefreshScheduler(
  stores: OpenDocRefreshStores,
  options: OpenDocRefreshSchedulerOptions = {}
): OpenDocRefreshScheduler {
  const trailingMs = options.trailingMs ?? 200;
  const maxWaitMs = options.maxWaitMs ?? 1_000;
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  const pending = new Map<string, PendingOpenDocRefresh>();
  const key = (ws: string, path: string): string => JSON.stringify([ws, path]);

  const loadedMatch = (
    ws: string,
    path: string,
    versionId: string | undefined
  ): "refresh" | "same-version" | "not-open" => {
    const state = stores.docRead.getState();
    if (state.status !== "loaded" || state.ws !== ws || state.path !== path) return "not-open";
    if (versionId !== undefined && versionId === state.versionId) return "same-version";
    return "refresh";
  };

  const cancelKey = (pendingKey: string): void => {
    const entry = pending.get(pendingKey);
    if (entry === undefined) return;
    clearTimer(entry.timer);
    pending.delete(pendingKey);
  };

  const flush = (pendingKey: string): void => {
    const entry = pending.get(pendingKey);
    if (entry === undefined) return;
    pending.delete(pendingKey);
    if (loadedMatch(entry.ws, entry.path, entry.versionId) !== "refresh") return;
    refreshOpenDocAfterFileChange(stores, entry.ws, entry.path);
  };

  return {
    schedule(ws, path, versionId) {
      if (loadedMatch(ws, path, versionId) !== "refresh") return;

      // Preserve the existing immediate dirty-buffer path. If it claims the
      // event, there must be no older clean-state timer left to fire later.
      if (stores.remoteUpdate.noteFileChanged(ws, path, stores.docSave.getState())) {
        cancelKey(key(ws, path));
        return;
      }
      if (!shouldSilentRefreshOnFileChange(
        stores.docRead.getState(),
        stores.docSave.getState(),
        ws,
        path
      )) {
        cancelKey(key(ws, path));
        return;
      }

      const pendingKey = key(ws, path);
      const current = pending.get(pendingKey);
      const at = now();
      const firstAt = current?.firstAt ?? at;
      if (current !== undefined) clearTimer(current.timer);
      const delayMs = Math.max(0, Math.min(at + trailingMs, firstAt + maxWaitMs) - at);
      const next: PendingOpenDocRefresh = {
        ws,
        path,
        versionId,
        firstAt,
        timer: setTimer(() => flush(pendingKey), delayMs),
      };
      pending.set(pendingKey, next);
    },
    cancel() {
      for (const entry of pending.values()) clearTimer(entry.timer);
      pending.clear();
    },
  };
}

/**
 * Issue #518: what the shell does when the event socket reconnects. Every
 * event sent while it was down is lost — on EITHER host, so the catch-up is
 * no longer daemon-only: the open document is refreshed through the same
 * unsaved-edits deferral a file.changed gets, and the active workspace's tree
 * is re-listed once (debounced/throttled by the scheduler), so a doc written
 * or added during the gap shows without a reload.
 *
 * A reconnect is NOT evidence the document changed, so an open doc with
 * unsaved edits is deferred QUIETLY (`noteReconnect`) rather than to the
 * "updated in the cloud" banner, which every socket blip would otherwise
 * raise: DocumentView refreshes it the moment the buffer is clean, so a change
 * made during the gap still arrives when the user reverts instead of saving.
 * If they save instead and it moved, the save answers 412 into the WEB-004
 * stale flow. A clean buffer still silent-refreshes at once.
 *
 * Issue #602, review round 3 (R3-1): a reconnect is often a daemon RESTART,
 * and a freshly started local daemon answers not_found for every read in a
 * workspace it is still reattaching — while the client's workspace list is
 * the old one, whose row still says `available`. So the row's availability is
 * unknown until the list has been re-fetched: the open document is HELD for a
 * re-read (`holdOpenDocForReread`, armed BEFORE its refresh is issued) and the
 * list is refreshed quietly (`refreshWorkspaces`). The shell releases the hold
 * once the re-read settles loaded (review round 4, R4-1; narrowed in round 5),
 * or once a list FETCHED after arming shows the row available and the re-read
 * that follows has settled; until then a 404 is not "moved or deleted".
 */
export function handleShellReconnect(
  deps: OpenDocRefreshStores & {
    activeWs: string | null;
    scheduleRelist(ws: string): void;
    invalidateMarkerSweep(ws: string): void;
    /** R3-1: hold the open document's gone verdict until a fresh list confirms its row. */
    holdOpenDocForReread(ws: string, path: string): void;
    /** R3-1: re-fetch the workspace list QUIETLY (a failure keeps the last good list). */
    refreshWorkspaces(): void;
  }
): void {
  const docState = deps.docRead.getState();
  if (docState.status === "loaded") {
    deps.holdOpenDocForReread(docState.ws, docState.path);
  }
  deps.refreshWorkspaces();
  if (docState.status === "loaded") {
    deps.invalidateMarkerSweep(docState.ws);
    if (!deps.remoteUpdate.noteReconnect(docState.ws, docState.path, deps.docSave.getState())) {
      refreshOpenDocAfterFileChange(deps, docState.ws, docState.path);
    }
  }
  const ws = deps.activeWs;
  if (ws === null) return;
  if (docState.status !== "loaded" || docState.ws !== ws) deps.invalidateMarkerSweep(ws);
  deps.scheduleRelist(ws);
}

// Stable id for the Files region — used by aria-controls on its edge tab.
const FILES_REGION_ID = "dm-files-region";

// Files-pane width bounds (px). Session-only, like every other view-state
// value in this file: never persisted, never restored.
/**
 * How often the landing re-sweeps the workspace's open markers (#406 Phase 2).
 *
 * A full scan of every document, so it is deliberately slow: the landing is a
 * page people leave open, and a minute-old "Waiting on you" is accurate enough
 * for a list of things that took someone else minutes to write. It ticks only
 * while the landing is on screen (see the effect that owns it).
 */
const LANDING_SWEEP_INTERVAL_MS = 60_000;
/**
 * Issue #448: the least time between two focus-driven re-sweeps. Focus and
 * visibilitychange both fire on one return, and a person alt-tabbing through
 * windows would otherwise start a full workspace scan on every pass.
 */
const FOCUS_SWEEP_MIN_INTERVAL_MS = 5_000;

/**
 * Issue #602, review round 4 (R4-1): how long after a reconnect's re-read 404s
 * (with the reconnect's own list refresh failed or not yet landed) the shell
 * tries the workspace list once more before leaving the hold to the next
 * reconnect.
 */
const RECONNECT_HOLD_FOLLOW_UP_MS = 2_000;

/** A stable empty list — a fresh `[]` per render would re-run every memo. */
const EMPTY_INBOX: readonly InboxItem[] = [];
/**
 * Issue #939 D2 (owner's call): the "waiting on you" count lives on the header
 * BELL, not the workspace button — two pills with one number an icon apart is
 * two doors to one place. Flip to `true` to put it back on the workspace
 * button as well (specs/ui-simplification-design.md's original rule).
 */
const showWaitingOnWorkspaceButton = false;
const EMPTY_SOURCES: readonly InboxSource[] = [];
/** #1167: the stable empty Updates list, for the same memo-identity reason. */
const EMPTY_UPDATES: readonly UpdateItem[] = [];

const FILES_PANE_MIN_WIDTH = 180;
const FILES_PANE_MAX_WIDTH = 560;
const FILES_PANE_DEFAULT_WIDTH = 288;
/** Keyboard resize step on the separator (ArrowLeft / ArrowRight). */
const FILES_PANE_KEY_STEP = 16;

/**
 * #759 T12: `max` is the separator's current ceiling — the dynamic maximum that
 * keeps the document header at L0 while Files is docked, or the hard 560px when
 * nothing has been measured.
 */
function clampFilesPaneWidth(px: number, max: number = FILES_PANE_MAX_WIDTH): number {
  return Math.min(Math.max(FILES_PANE_MIN_WIDTH, max), Math.max(FILES_PANE_MIN_WIDTH, px));
}

// ---------------------------------------------------------------------------
// #759: the Files pane's state — ONE reducer, owned by ProtectedShell.
//
// Docked          open / !auto            the aside, in flow
// Auto-collapsed  open / auto / !pinned   the 40px edge tab, folded to make room
//                                         for the document header (L1)
// Overlay         open / auto / pinned    the edge tab stays in flow and the same
//                                         aside floats over the document region
// User-closed     closed                  the edge tab; NEVER restored on its own
//
// The width is the user's, not the fold's: auto-collapse keeps it and re-docking
// restores it. The state lives here, never in a DocumentView ref, because
// DocumentView remounts its subtree on every path change (AGENTS.md).
//
// The reducer is pure and returns the SAME object for an action that changes
// nothing, so a repeated identical fit report bails out of the shell re-render.
// Telemetry is decided from (prev, next, action) by the caller, outside it.
// ---------------------------------------------------------------------------

interface FilesPaneState {
  intent: "open" | "closed";
  auto: boolean;
  pinned: boolean;
  width: number;
}

type FilesPanePresentation = "docked" | "auto" | "user" | "overlay";

type FilesPaneAction =
  /** A header fit report (T1/T5 collapse, T3/T6 re-dock, T15 when !docOpen). */
  | { type: "fit"; report: HeaderFitReport; canYield: boolean }
  /** T15: no DocumentView document is on screen (landing, opaque document). */
  | { type: "noDoc" }
  /** T7/T8: the edge tab's "Expand Files". */
  | { type: "expand"; report: HeaderFitReport | null }
  /** T11: the `?dir=` deep link, the breadcrumb reveal, a created document. */
  | { type: "forceOpen"; report: HeaderFitReport | null }
  /** T9: Escape, pointer-down outside, or a document opened from the overlay. */
  | { type: "dismissOverlay" }
  /** T10: "Collapse Files". */
  | { type: "userClose" }
  /** T12: the separator. */
  | { type: "setWidth"; width: number };

const INITIAL_FILES_PANE: FilesPaneState = {
  intent: "open",
  auto: false,
  pinned: false,
  width: FILES_PANE_DEFAULT_WIDTH,
};

/** The pane as it starts: docked, at the width this browser last left it. */
function initialFilesPane(): FilesPaneState {
  const width = readFilesPaneWidth();
  return width === null ? INITIAL_FILES_PANE : { ...INITIAL_FILES_PANE, width: clampFilesPaneWidth(width) };
}

function filesPanePresentation(s: FilesPaneState): FilesPanePresentation {
  if (s.intent === "closed") return "user";
  if (!s.auto) return "docked";
  return s.pinned ? "overlay" : "auto";
}

const DOCKED = { intent: "open", auto: false, pinned: false } as const;
const AUTO = { intent: "open", auto: true, pinned: false } as const;
const OVERLAY = { intent: "open", auto: true, pinned: true } as const;
const USER_CLOSED = { intent: "closed", auto: false, pinned: false } as const;

function toPresentation(
  s: FilesPaneState,
  to: typeof DOCKED | typeof AUTO | typeof OVERLAY | typeof USER_CLOSED
): FilesPaneState {
  if (s.intent === to.intent && s.auto === to.auto && s.pinned === to.pinned) return s;
  return { ...to, width: s.width };
}

/** T8/T11: dock when L0 fits beside the docked pane (or nothing is measured), else overlay. */
function explicitOpen(s: FilesPaneState, report: HeaderFitReport | null): FilesPaneState {
  return toPresentation(s, filesExplicitOpenDocks(report, s.width) ? DOCKED : OVERLAY);
}

function filesPaneReducer(s: FilesPaneState, action: FilesPaneAction): FilesPaneState {
  const presentation = filesPanePresentation(s);
  switch (action.type) {
    case "fit": {
      if (!action.report.docOpen) return filesPaneReducer(s, { type: "noDoc" });
      if (presentation === "docked") {
        return action.report.wantFilesFolded && action.canYield ? toPresentation(s, AUTO) : s;
      }
      if (presentation === "auto" || presentation === "overlay") {
        return filesAutoRedockFits(action.report, s.width) ? toPresentation(s, DOCKED) : s;
      }
      return s; // User-closed is never restored automatically.
    }
    case "noDoc":
      return presentation === "auto" || presentation === "overlay" ? toPresentation(s, DOCKED) : s;
    case "expand":
      if (presentation === "auto") return toPresentation(s, OVERLAY);
      if (presentation === "user") return explicitOpen(s, action.report);
      return s;
    case "forceOpen":
      if (presentation === "auto" || presentation === "user") return explicitOpen(s, action.report);
      return s;
    case "dismissOverlay":
      return presentation === "overlay" ? toPresentation(s, AUTO) : s;
    case "userClose":
      return presentation === "docked" || presentation === "overlay"
        ? toPresentation(s, USER_CLOSED)
        : s;
    case "setWidth":
      return action.width === s.width ? s : { ...s, width: action.width };
  }
}

/**
 * The `web.shell.region.toggle` a transition emits, or null. Exactly one event
 * per transition, and only for the rows of the #759 transition table that carry
 * one: L1 and its restore (auto), the edge tab and "Collapse Files" (manual).
 * Overlay ↔ auto, overlay → docked and the force-open sites emit nothing.
 */
function filesPaneTransitionTags(
  prev: FilesPaneState,
  next: FilesPaneState,
  action: FilesPaneAction
): { state: "expanded" | "collapsed"; trigger: "manual" | "auto" } | null {
  const from = filesPanePresentation(prev);
  const to = filesPanePresentation(next);
  if (from === to) return null;
  switch (action.type) {
    case "fit":
    case "noDoc":
      if (from === "docked" && to === "auto") return { state: "collapsed", trigger: "auto" };
      if (from === "auto" && to === "docked") return { state: "expanded", trigger: "auto" };
      return null;
    case "expand":
      return { state: "expanded", trigger: "manual" };
    case "userClose":
      return { state: "collapsed", trigger: "manual" };
    default:
      return null;
  }
}

/** Field-equal reports are the same report (the hook already de-dupes; this is the shell's guard). */
function sameHeaderFitReport(a: HeaderFitReport | null, b: HeaderFitReport): boolean {
  return (
    a !== null &&
    a.wantFilesFolded === b.wantFilesFolded &&
    a.docOpen === b.docOpen &&
    a.need0 === b.need0 &&
    a.clientWidth === b.clientWidth
  );
}

/** The folder a workspace-relative doc path sits in; "" for the workspace root. */
function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/**
 * Every folder that already holds a document, workspace-relative and without a
 * trailing slash — the New-document dialog's quick-pick list. Derived from the
 * drained doc list rather than from the tree's expanded set: a folder the user
 * has never expanded is still a legitimate destination.
 */
function folderPathsOf(docs: readonly DocListItem[]): string[] {
  const out = new Set<string>();
  for (const doc of docs) {
    let dir = folderOf(doc.path);
    while (dir !== "") {
      out.add(dir);
      dir = folderOf(dir);
    }
  }
  return [...out];
}

/**
 * Every document path in the drained list, as a set — the New-document
 * dialog's while-typing collision check (#99). Advisory only: the server's
 * `base_required` refusal on create remains the authority.
 */

function docPathsOf(docs: readonly DocListItem[]): ReadonlySet<string> {
  return new Set(docs.map((doc) => doc.path));
}

/**
 * The "Open in a new tab" href for a Files-tree document row (#313 D2).
 *
 * The ORDINARY document deep link, through the one shared builder the share
 * panel and the invitation email use, so there is a single link grammar.
 *
 * The base is `origin + pathname` (matching share-panel.tsx:904) and NEVER
 * `window.location.href`: this tab's own `doc`/`marker`/`dir` params would
 * otherwise ride along into a link about a DIFFERENT document, and the new tab
 * would boot the reveal pipeline for a marker that belongs elsewhere.
 */
function docDeepLinkHref(ws: string, docPath: string): string {
  return buildDeepLinkHref(`${window.location.origin}${window.location.pathname}`, {
    ws,
    docPath,
    section: null,
  });
}

// ---------------------------------------------------------------------------
// ShellBody — horizontal two-pane layout
// ---------------------------------------------------------------------------

/**
 * Two-pane shell body: Files pane (collapsible + horizontally resizable) →
 * main document area. Workspace switching moved out of the body entirely — it
 * lives behind the header's workspace button and its modal picker, so the
 * shell's left side is the Files pane alone.
 */
/** Section deep-link: the deep-linked `ws` wasn't found — non-blocking notice. */
function DeepLinkWsNotFoundNotice(props: { onDismiss: () => void }): JSX.Element {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex w-full max-w-md items-start justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm text-zinc-700"
      data-dm-deeplink-ws-not-found
    >
      <p>
        This link points to a workspace you don&apos;t have access to, or it no longer
        exists.
      </p>
      <button
        type="button"
        onClick={props.onDismiss}
        aria-label="Dismiss"
        className="text-xs font-medium text-zinc-500 hover:text-zinc-700"
      >
        Dismiss
      </button>
    </div>
  );
}

/**
 * Issue #602: where the open document most likely went — `toPath` is the one
 * path the tree's re-list gained when `fromPath` dropped out of it.
 */
export interface MovedDoc {
  ws: string;
  fromPath: string;
  toPath: string;
}

/**
 * The listing's path set, but only when it is COMPLETE: every page drained,
 * nothing still loading, and not a warm-cache (`revalidating`) copy. A partial
 * or cached listing compared against a fresh one reads every path it missed as
 * "added", which would offer a rename that never happened.
 */
function completeListingPaths(state: DocsState | null, ws: string): ReadonlySet<string> | null {
  if (state === null || state.status !== "loaded" || state.ws !== ws) return null;
  if (state.nextCursor !== null || state.loadingMore || state.revalidating === true) return null;
  if (state.loadMoreFailure !== undefined) return null;
  return new Set(state.docs.map((d) => d.path));
}

const noopUnsubscribe = (): void => {};

/**
 * Issue #602: infer the open document's new name from the Files tree.
 *
 * READ-ONLY over the tree: `getWorkspace` + `subscribe`, never
 * `ensureWorkspace` — this must never be the reason a listing is fetched (a
 * grant-fallback caller is not a member of the workspace; the shell passes
 * `enabled: false` for them as well). The baseline is the last complete
 * listing that still contained the open path; the first complete listing
 * that no longer contains it is compared against it ONCE, and that guess is
 * kept (review round 2, F2).
 */
function useMovedDoc(
  treeStore: DocTreeStore,
  doc: { ws: string; path: string } | null,
  enabled: boolean
): MovedDoc | null {
  const ws = enabled && doc !== null ? doc.ws : null;
  const path = enabled && doc !== null ? doc.path : null;
  const getDocsStore = useCallback(
    () => (ws === null ? undefined : treeStore.getWorkspace(ws)),
    [treeStore, ws]
  );
  const docsStore = useSyncExternalStore(treeStore.subscribe, getDocsStore, getDocsStore);
  const subscribeDocs = useCallback(
    (listener: () => void) => docsStore?.subscribe(listener) ?? noopUnsubscribe,
    [docsStore]
  );
  const getDocsState = useCallback(() => docsStore?.getState() ?? null, [docsStore]);
  const docsState = useSyncExternalStore(subscribeDocs, getDocsState, getDocsState);
  const current = useMemo(
    () => (ws === null ? null : completeListingPaths(docsState, ws)),
    [docsState, ws]
  );
  const [baseline, setBaseline] = useState<{ ws: string; paths: ReadonlySet<string> } | null>(null);
  // Review round 2 (F2): the guess is LOCKED to the first complete listing in
  // which the path is missing — computed once, when the path disappears. A
  // later listing never changes it (after a plain delete, an unrelated file
  // created afterwards is not "where the document went") until the path
  // reappears or the open document changes.
  const [locked, setLocked] = useState<{ ws: string; path: string; toPath: string | null } | null>(null);
  useEffect(() => {
    if (ws === null || path === null) {
      setLocked(null);
      return;
    }
    if (current === null) return;
    if (current.has(path)) {
      setBaseline((prev) => (prev !== null && prev.ws === ws && prev.paths === current ? prev : { ws, paths: current }));
      setLocked(null);
      return;
    }
    setLocked((prev) => {
      if (prev !== null && prev.ws === ws && prev.path === path) return prev;
      if (baseline === null || baseline.ws !== ws) return null;
      return { ws, path, toPath: inferMovedPath(baseline.paths, current, path) };
    });
  }, [ws, path, current, baseline]);
  return useMemo(() => {
    if (ws === null || path === null || locked === null) return null;
    if (locked.ws !== ws || locked.path !== path || locked.toPath === null) return null;
    return { ws, fromPath: path, toPath: locked.toPath };
  }, [ws, path, locked]);
}

function ShellBody(props: {
  onCreateWorkspace?: () => void;
  onImportWorkspace?: () => void;
  /** Read-only here: the loaded-and-empty state drives the onboarding view. */
  workspacesStore: WorkspacesStore;
  treeStore: DocTreeStore;
  expanded: ReadonlySet<string>;
  selectedDoc: { ws: string; path: string } | null;
  selectedWs: string | null;
  /**
   * #759: the Files pane — ProtectedShell's one `filesPane` reducer state (the
   * width is lifted out of ShellBody so a single owner can compute the fit
   * delta) plus the derived values ShellBody renders from.
   */
  filesPane: FilesPaneState;
  /** T12: the separator's current maximum (dynamic while docked, else 560). */
  filesPaneMax: number;
  /** T13: Docked && no focus in Files && no drag — forwarded to DocumentView. */
  filesCanYield: boolean;
  /** Stable: DocumentView's header-fit reports (L1, its restore, T15). */
  onHeaderFit: (report: HeaderFitReport) => void;
  /** T7/T8: the edge tab's "Expand Files" (in the overlay it dismisses, T9). */
  onExpandFiles: () => void;
  /** T10: "Collapse Files". */
  onCollapseFiles: () => void;
  /** T9: Escape / pointer-down outside / a document opened from the overlay. */
  onDismissFilesOverlay: () => void;
  onFilesPaneWidth: (width: number | ((prev: number) => number)) => void;
  /** T13: focus entered (true) or left (false) the Files pane. */
  onFilesFocusChange: (inside: boolean) => void;
  /** T13: a separator drag started (true) or ended (false). */
  onFilesDragChange: (active: boolean) => void;
  /**
   * The tree's `.dm-scroll` scrollTop, saved by the shell when Files collapses
   * (the aside unmounts) and restored here when it mounts again.
   */
  filesTreeScrollTop: { current: number | null };
  /** "Copy link to folder" (produce side): row action + its two feedback slots. */
  onCopyFolderLink: (ws: string, folderPath: string) => void;
  /**
   * #406 Phase 3: the same gesture on a DOCUMENT row — the leaf "⋯" menu's
   * "Copy link", which the tree has offered since the menu landed and nothing
   * was wired to. Shares the confirmation and fallback slots below: only one
   * copy can be pending at a time.
   */
  onCopyDocLink: (ws: string, path: string) => void;
  /**
   * Issue #312: the doc-bar breadcrumb's reveal — handed to DocumentView as
   * `onRevealFolder`, and its pending request handed to WorkspaceFileTree as
   * `revealFolder`. The two halves of one gesture: the shell owns the
   * disclosure keys and the pane, the tree owns the roving tabindex and focus.
   */
  onRevealFolder: (ws: string, folderPath: string) => void;
  revealFolder: { ws: string; path: string; nonce: number } | null;
  /** The tree reports the request finished (revealed or given up on). */
  onRevealConsumed: (nonce: number) => void;
  copyFolderLinkMessage: string | null;
  /**
   * #406 Phase 3: the manual-copy fallback, carrying the row it belongs to.
   * Handed STRAIGHT to the tree — the pane no longer renders a strip of its
   * own, because the tree renders it under the clicked row instead.
   */
  copyLinkFallback: { path: string; url: string } | null;
  onDismissCopyLinkFallback: () => void;
  /**
   * storage#90: may this caller create documents in the selected workspace?
   * False renders NO New affordance anywhere — header, empty state, folder row
   * — rather than a disabled one that advertises a door.
   */
  canCreateDoc: boolean;
  /**
   * Issue #1648 (document delete). Each is present only on a host with
   * document delete, for a caller the act is offered to; absent, the control
   * it feeds is not rendered and nothing is requested.
   */
  onDeleteDoc?: (ws: string, path: string) => void;
  onOpenDeletedFiles?: () => void;
  onDeleteOpenDocument?: (ws: string, path: string) => void;
  onRegisterDeleteGuard?: (guard: DocumentDeleteGuard | null) => void;
  onDeletedDocRestored?: (ws: string, path: string) => void;
  onDeletedDocRestoredInPlace?: (ws: string, path: string) => void;
  /**
   * Issue #1734 (document rename). Present only for a caller with
   * whole-workspace Edit on the selected workspace (spec D3); absent, the
   * tree row's and the ⋯ menu's "Rename…" are not rendered.
   */
  onRenameDoc?: (ws: string, path: string) => void;
  onRenameOpenDocument?: (ws: string, path: string) => void;
  /** The selected workspace's listing answer; null offers nothing. */
  deletedFilesAuthority?: DeletedFilesAuthority;
  /**
   * #1579/#1580: the workspace zip export, present only when this caller may
   * export the selected workspace (`canExportWorkspace`). Absent renders no
   * control at all.
   */
  workspaceExport?: WorkspaceExportControl;
  /** Open the New-document dialog with `folder` prefilled ("" = workspace root). */
  onNewDocument: (folder: string) => void;
  docReadStore: DocReadStore;
  /**
   * Issue #246: the workspace map behind the landing page — what the document
   * area shows for an open workspace with no document selected.
   */
  mapStore: WorkspaceMapStore;
  /** The selected workspace's display name (folder name) for the landing page heading. */
  selectedWorkspaceName: string | null;
  /**
   * #406 Phase 2 — the landing's three new inputs, all from state the shell
   * already holds: the one workspace sweep, the drained document list, and the
   * clock both are rendered against.
   */
  inboxItems: readonly InboxItem[];
  /** The raw sweep rows (every open marker), for document-wide open counts. */
  inboxSources: readonly InboxSource[];
  /** #1167: the open workspace's Updates, computed once in the shell. */
  updates: readonly UpdateItem[];
  /** #1167 D6: the open workspace is one only the viewer can reach. */
  soloWorkspace: boolean;
  docsList: readonly DocListItem[];
  /** #1190: `docsList` is still draining/revalidating. */
  docsListLoading: boolean;
  landingNow: number;
  /** Re-list after a caller-scoped root map warms optional document metadata. */
  onRootMapWarm: (ws: string) => void;
  /** Open a "Waiting on you" (or, issue #469, "Waiting on others") row's
   *  document AT its marker. Only the path and the marker are read. */
  onOpenWaitingItem: (item: Pick<InboxItem, "docPath"> & Partial<Pick<InboxItem, "marker">>) => void;
  /** #1203 U4: the shell's ONE `waitingRows`. */
  waitingRows: readonly WaitingRow[];
  /** #141: the binary-format sibling read store — see the mount-site branch below. */
  opaqueDocStore: OpaqueDocStore;
  docSaveStore: DocSaveStore;
  docHistoryStore: DocHistoryStore;
  /** PULL-002: deferred remote-update (dirty-editor banner) state. */
  remoteUpdateStore: RemoteUpdateStore;
  documentLiveState: DocumentLiveState;
  onRefreshDocumentLive: () => void;
  markerOpStore: MarkerOpStore;
  approvalOpStore: ApprovalOpStore;
  signoffRequestOpStore: SignoffRequestOpStore;
  request: DaemonRequest;
  telemetry?: Telemetry;
  currentPrincipal?: CurrentPrincipal | null;
  onToggle: (key: string) => void;
  /** Fold every folder of the selected workspace. */
  onCollapseAllFolders: () => void;
  /** Move a document to another folder; absent with `onRenameDoc`. */
  onMoveDoc?: (ws: string, path: string, folder: string) => void;
  onRequestMoveDoc?: (ws: string, path: string) => void;
  /** Open search with a query already typed. */
  onSearchText: (query: string) => void;
  /** The workspace button, when it belongs at the top of the Files pane; else null. */
  workspaceButton: JSX.Element | null;
  onOpenDoc: (ws: string, path: string) => void;
  /**
   * #313 D2: the deep link behind each document row's "Open in a new tab"
   * affordance. OMITTED — never a no-op function — when there is no DOM to
   * derive a base from, because the tree renders no affordance at all rather
   * than a dead link.
   */
  docHref?: (ws: string, path: string) => string;
  onNavigateDoc: (ws: string, path: string) => void;
  onBack: () => void;
  canGoBack: boolean;
  /** Issue #883: Forward, the Back trail menu and a jump into it. */
  onForward: () => void;
  canGoForward: boolean;
  trail: NavTrailItem[];
  onJumpTo: (index: number) => void;
  /**
   * Issue #602: forwarded to DocumentView for the moved-or-deleted state —
   * "Back to workspace" (the shell's own Home navigation; OMITTED in the
   * grant-fallback view, which has no workspace to go back to) and, when the
   * tree's re-list shows the likely new name, "Open <name>".
   */
  onGoHome?: () => void;
  /**
   * Review round 2 (F1): the shell's ONE gone decision (`openDocGone`) —
   * DocumentView renders the moved-or-deleted state only when this is true,
   * never by re-deriving it from the read failure alone.
   */
  docGone: boolean;
  movedDoc: MovedDoc | null;
  onOpenMovedDoc: (ws: string, path: string) => void;
  /**
   * WEB-019: forwarded to DocumentView's onRegisterBeforeLeave — the shell
   * captures the registered flush+save callback so loadDoc (owned by
   * ProtectedShell) can invoke it just before rebinding to a different doc.
   */
  onRegisterBeforeLeave?: (fn: () => void) => void;
  onRegisterSafeLeave?: (fn: () => Promise<boolean>) => void;
  /**
   * Epic #406: forwarded to DocumentView's onRegisterCommands — the header
   * publishes its GATED verb list, and the shell hands it to the palette and
   * the keyboard. Called with null when the document closes.
   */
  onRegisterCommands?: (reg: DocumentCommandRegistration | null) => void;
  /** Section deep-link: forwarded to DocumentView's initialFragment. */
  initialFragment?: { ws: string; path: string; fragment: string } | null;
  /** Comment deep-link: forwarded to DocumentView's initialMarker. */
  initialMarker?: { ws: string; path: string; markerId: string } | null;
  /** SEARCH Phase B: forwarded to DocumentView's pendingOffset (palette text hit). */
  pendingOffset?: { ws: string; path: string; offset: number } | null;
  /** Issue #939: forwarded to DocumentView's markerJump (a waiting row chosen). */
  markerJump?: { ws: string; path: string; markerId: string } | null;
  /** Section deep-link: the deep-linked `ws` wasn't found — non-blocking notice. */
  deepLinkWsNotFound: boolean;
  onDismissDeepLinkWsNotFound: () => void;
  /**
   * The first-run card (first-run-empty.tsx), above the landing. The shell
   * passes it only while the open workspace's list has loaded empty.
   */
  landingFirstRun?: JSX.Element | null;
  /**
   * Settings is open OVER this body. The body stays mounted and laid out
   * underneath (inert, hidden from assistive tech), so an open document keeps
   * its unsaved buffer, its scroll position and its measured fit.
   */
  covered?: boolean;
  /**
   * Issue #42 (Option C): true only when attribution is genuinely VERIFIED —
   * every write is stamped from a per-request WorkOS session
   * (session-principal.ts). Forwarded to DocumentView → HistoryPanel to select
   * the tier-aware advisory copy.
   */
  verifiedAccount: boolean;
  /**
   * Plan §1.9: the open document was reached through the grantee deep-link
   * fallback (the caller isn't a member of the owning workspace). The
   * folder reveal is withheld in that view (see the DocumentView mount).
   */
  grantFallbackOpen: boolean;
  /** Issue #257: a Part of / Contains chip opens that workspace's landing page. */
  onSelectWorkspace: (ws: string) => void;
}): JSX.Element {
  const activeWs = props.selectedWs;
  const workspacesState = useWorkspaces(props.workspacesStore);
  // Issue #257: the landing header's kind / link mutations. Not optimistic —
  // the store reloads the list and the header re-renders from the refreshed
  // row, so nothing on screen claims a state the daemon never confirmed.
  const [factsError, setFactsError] = useState<string | null>(null);
  const [factsBusy, setFactsBusy] = useState(false);
  // ShellBody does NOT remount when the open workspace changes, so a failed
  // link on workspace A would otherwise keep rendering its message under
  // workspace B's header.
  useEffect(() => {
    setFactsError(null);
  }, [props.selectedWs]);
  async function runFactsMutation(op: () => Promise<WorkspaceFactsResult>): Promise<void> {
    setFactsBusy(true);
    setFactsError(null);
    const outcome = await op();
    setFactsBusy(false);
    if (!outcome.ok) setFactsError(failureMessage(outcome.failure));
  }
  const visibleWorkspaces =
    workspacesState.status === "loaded" ? workspacesState.workspaces : [];
  // The open DOCUMENT's workspace row (not `selectedWs`): the edit gate and the
  // workspace name below are judged on the document actually on screen.
  const openDocWs = props.selectedDoc?.ws ?? null;
  const openDocRow =
    openDocWs === null ? undefined : visibleWorkspaces.find((row) => row.ws === openDocWs);
  const landingSummary =
    props.selectedWs !== null
      ? visibleWorkspaces.find((row) => row.ws === props.selectedWs)
      : undefined;

  // Zero registered workspaces: onboarding is the document area's job now that
  // the rail is gone — the register affordance itself lives in the header's
  // workspace-picker modal, which this state points at.
  const noWorkspaces =
    workspacesState.status === "loaded" && workspacesState.workspaces.length === 0;

  // ---------------------------------------------------------------------------
  // Files pane (#759). The state — presentation and width — is ProtectedShell's
  // `filesPane` reducer; ShellBody only renders it. The width is remembered by
  // this browser; folded or not is session-only.
  // ---------------------------------------------------------------------------
  const filesPresentation = filesPanePresentation(props.filesPane);
  const filesPaneWidth = props.filesPane.width;
  const filesAsideShown = filesPresentation === "docked" || filesPresentation === "overlay";
  const filesOverlayOpen = filesPresentation === "overlay";
  const filesAsideRef = useRef<HTMLElement | null>(null);
  const filesEdgeTabRef = useRef<HTMLButtonElement | null>(null);
  const { onFilesFocusChange, onDismissFilesOverlay, filesTreeScrollTop } = props;

  // T13: an aside that unmounts while focused fires no focusout in every
  // engine, so "focus in Files" is retired whenever the aside is gone.
  useLayoutEffect(() => {
    if (!filesAsideShown) onFilesFocusChange(false);
  }, [filesAsideShown, onFilesFocusChange]);

  // T13: when focus leaves Files, the deferral ends — but not synchronously in
  // every case.
  //  - A window/app blur leaves the focused row as `document.activeElement`
  //    (focus never left Files), so it is not an end; the window's `focus`
  //    event re-checks where focus landed.
  //  - A focusout caused by a pointer press waits for the press to finish: an
  //    immediate end lets the header unfold/fold (and Files collapse) between
  //    mousedown and mouseup, moving or unmounting the control under the
  //    pointer so its click never fires.
  const filesPointerDownRef = useRef(false);
  const filesFocusEndPendingRef = useRef(false);
  const endFilesFocusIfOutside = useCallback((): void => {
    filesFocusEndPendingRef.current = false;
    const aside = filesAsideRef.current;
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (aside !== null && active !== null && aside.contains(active)) return;
    onFilesFocusChange(false);
  }, [onFilesFocusChange]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const later = (): void => {
      if (timer !== null) clearTimeout(timer);
      // A macrotask: the click that follows pointerup runs first.
      timer = setTimeout(() => {
        timer = null;
        if (filesFocusEndPendingRef.current && !filesPointerDownRef.current) endFilesFocusIfOutside();
      }, 0);
    };
    const onDown = (): void => {
      filesPointerDownRef.current = true;
    };
    const onUp = (): void => {
      filesPointerDownRef.current = false;
      if (filesFocusEndPendingRef.current) later();
    };
    const onWindowFocus = (): void => {
      filesFocusEndPendingRef.current = true;
      later();
    };
    // A press released outside the window never delivers its pointerup here.
    // Keyboard input or a window blur proves no press is still in progress, so
    // neither can leave the flag stuck and the deferral pending forever.
    const onKeyOrBlur = (): void => {
      if (!filesPointerDownRef.current) return;
      filesPointerDownRef.current = false;
      if (filesFocusEndPendingRef.current) later();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onUp, true);
    document.addEventListener("keydown", onKeyOrBlur, true);
    window.addEventListener("blur", onKeyOrBlur);
    window.addEventListener("focus", onWindowFocus);
    return () => {
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onUp, true);
      document.removeEventListener("keydown", onKeyOrBlur, true);
      window.removeEventListener("blur", onKeyOrBlur);
      window.removeEventListener("focus", onWindowFocus);
    };
  }, [endFilesFocusIfOutside]);

  // Restore the tree's scroll offset the shell saved when Files collapsed. A
  // stable callback ref, so it runs on mount only — never on a re-render, which
  // would yank the tree back under a user who has scrolled since.
  const filesScrollRef = useCallback(
    (el: HTMLDivElement | null) => {
      if (el === null) return;
      const saved = filesTreeScrollTop.current;
      if (saved === null) return;
      filesTreeScrollTop.current = null;
      el.scrollTop = saved;
    },
    [filesTreeScrollTop]
  );

  // T9: pointer-down anywhere outside the overlay (and its edge tab, which
  // toggles it) returns Files to auto-collapsed.
  useEffect(() => {
    if (!filesOverlayOpen) return;
    function onPointerDown(e: Event): void {
      const target = e.target instanceof Node ? e.target : null;
      if (target === null) return;
      if (filesAsideRef.current?.contains(target)) return;
      if (filesEdgeTabRef.current?.contains(target)) return;
      onDismissFilesOverlay();
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [filesOverlayOpen, onDismissFilesOverlay]);

  function handleFilesKeyDown(e: ReactKeyboardEvent<HTMLElement>): void {
    if (!filesOverlayOpen || e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    // Focus the edge tab FIRST: it stays mounted through the dismissal, and
    // moving focus out of the aside before it unmounts keeps T13 honest.
    filesEdgeTabRef.current?.focus();
    onDismissFilesOverlay();
  }

  const separatorRef = useRef<HTMLDivElement | null>(null);
  // Non-null while a pointer drag is active: the pointer id being tracked plus
  // the geometry the drag started from.
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

  function handleSeparatorPointerDown(e: ReactPointerEvent<HTMLDivElement>): void {
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: filesPaneWidth };
    // T13: a drag in progress defers the Files fold until pointerup.
    props.onFilesDragChange(true);
    // jsdom has no setPointerCapture — optional-call so tests exercise the
    // same code path the browser does.
    separatorRef.current?.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  }

  function handleSeparatorPointerMove(e: ReactPointerEvent<HTMLDivElement>): void {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== e.pointerId) return;
    props.onFilesPaneWidth(
      clampFilesPaneWidth(drag.startWidth + (e.clientX - drag.startX), props.filesPaneMax)
    );
  }

  function handleSeparatorPointerUp(e: ReactPointerEvent<HTMLDivElement>): void {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    separatorRef.current?.releasePointerCapture?.(e.pointerId);
    props.onFilesDragChange(false);
  }

  function handleSeparatorKeyDown(e: ReactKeyboardEvent<HTMLDivElement>): void {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const delta = e.key === "ArrowLeft" ? -FILES_PANE_KEY_STEP : FILES_PANE_KEY_STEP;
    // An updater, so two key presses in one batch both step.
    props.onFilesPaneWidth((prev) => clampFilesPaneWidth(prev + delta, props.filesPaneMax));
  }

  // New-document prefill: the open document's folder, else the workspace root.
  const openDocFolder =
    props.selectedDoc !== null && props.selectedDoc.ws === props.selectedWs
      ? folderOf(props.selectedDoc.path)
      : "";

  // ---------------------------------------------------------------------------
  // Files section content — per selected workspace
  // ---------------------------------------------------------------------------
  const waitingByDoc = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of props.waitingRows) counts.set(row.docPath, (counts.get(row.docPath) ?? 0) + 1);
    return counts;
  }, [props.waitingRows]);
  let filesSectionContent: JSX.Element;
  if (props.selectedWs === null) {
    filesSectionContent = (
      <p className="px-3 py-2 text-[12px] text-zinc-500">Select a workspace</p>
    );
  } else {
    const filesStore = props.treeStore.ensureWorkspace(props.selectedWs);
    filesSectionContent = (
        <FilesExplorer
          ws={props.selectedWs}
          store={filesStore}
          scrollRef={filesScrollRef}
          waiting={waitingByDoc}
          onCollapseAll={props.onCollapseAllFolders}
          onSearchText={props.onSearchText}
          {...(props.canCreateDoc ? { onNewDocument: () => props.onNewDocument(openDocFolder) } : {})}
          {...(props.onOpenDeletedFiles !== undefined ? { onOpenDeletedFiles: props.onOpenDeletedFiles } : {})}
          {...(props.onMoveDoc !== undefined ? { onMoveDoc: props.onMoveDoc } : {})}
          {...(props.onRequestMoveDoc !== undefined ? { onRequestMove: props.onRequestMoveDoc } : {})}
          expanded={props.expanded}
          selectedDoc={props.selectedDoc}
          onToggle={props.onToggle}
          onOpenDoc={
            // T9: opening a document from the overlay returns Files to
            // auto-collapsed. Focus moves to the edge tab FIRST, as Escape
            // does: it stays mounted through the dismissal, so a keyboard
            // open never drops focus to <body> when the aside unmounts.
            filesOverlayOpen
              ? (ws: string, path: string) => {
                  filesEdgeTabRef.current?.focus();
                  onDismissFilesOverlay();
                  props.onOpenDoc(ws, path);
                }
              : props.onOpenDoc
          }
          onCopyFolderLink={props.onCopyFolderLink}
          onCopyDocLink={props.onCopyDocLink}
          {...(props.onDeleteDoc !== undefined ? { onDeleteDoc: props.onDeleteDoc } : {})}
          {...(props.onRenameDoc !== undefined ? { onRenameDoc: props.onRenameDoc } : {})}
          copyLinkFallback={props.copyLinkFallback}
          onDismissCopyLinkFallback={props.onDismissCopyLinkFallback}
          revealFolder={props.revealFolder}
          onRevealConsumed={props.onRevealConsumed}
          {...(props.docHref !== undefined ? { docHref: props.docHref } : {})}
          {...(props.canCreateDoc
            ? { onNewDocumentHere: (_ws: string, folderPath: string) => props.onNewDocument(folderPath) }
            : {})}
        >
        {/* "Copy link to folder" confirmation — auto-clears after 3s,
            matching document-view.tsx's section-link status timing. */}
        {props.copyFolderLinkMessage !== null ? (
          <p
            role="status"
            aria-live="polite"
            className="px-3 py-2 text-[11px] text-amber-700"
            data-dm-copy-folder-link-status
          >
            {props.copyFolderLinkMessage}
          </p>
        ) : null}

        </FilesExplorer>
    );
  }

  return (
    <div
      // #759: `relative` so the Files overlay positions against the shell row.
      // Below sm the row stacks: Files above the document region, full width.
      className="relative flex min-h-0 flex-1 max-sm:flex-col"
      data-dm-files-pane={filesPresentation}
      inert={props.covered === true}
      aria-hidden={props.covered === true ? true : undefined}
    >
      {/* ------------------------------------------------------------------ */}
      {/* Files pane                                                           */}
      {/* ------------------------------------------------------------------ */}
      {/* #759: the edge tab renders FIRST and the aside second, so the aside
          keeps its slot — and its mounted tree — through overlay → docked.
          Auto-collapsed and user-closed are the edge tab alone; the overlay is
          the edge tab in flow plus the same aside floating over the document. */}
      {filesPresentation !== "docked" ? (
        /* Collapsed Files pane — thin left-edge tab */
        <div
          className="flex shrink-0 flex-col items-center border-r border-divider bg-zinc-50 w-10 max-sm:w-full max-sm:flex-row max-sm:border-r-0 max-sm:border-b"
          data-dm-files-state={filesPresentation === "user" ? "user" : "auto"}
        >
          <button
            ref={filesEdgeTabRef}
            type="button"
            aria-expanded={filesOverlayOpen}
            aria-controls={FILES_REGION_ID}
            aria-label="Expand Files"
            {...(filesPresentation === "user"
              ? {}
              : { title: "Files is folded to make room for the document header" })}
            onClick={props.onExpandFiles}
            className="mt-3 flex flex-col items-center gap-1 rounded p-1 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 max-sm:mx-2 max-sm:my-1 max-sm:min-h-11 max-sm:flex-row max-sm:gap-2 max-sm:px-2"
          >
            <span aria-hidden="true" className="max-sm:rotate-90">▶</span>
            <span
              aria-hidden="true"
              className="dm-section-label [writing-mode:vertical-rl] select-none max-sm:[writing-mode:horizontal-tb]"
            >
              Files
            </span>
          </button>
        </div>
      ) : null}
      {filesAsideShown ? (
        <aside
          ref={filesAsideRef}
          id={FILES_REGION_ID}
          role="region"
          aria-label="Files"
          // Width is inline (session-only state) rather than a utility class —
          // the separator to the right drags it within [180, max].
          style={{ width: `${filesPaneWidth}px` }}
          className={
            filesOverlayOpen
              ? "absolute inset-y-0 left-10 z-40 flex flex-col border-r border-divider bg-zinc-50 shadow-xl max-sm:top-[45px] max-sm:left-0 max-sm:!w-full max-sm:border-r-0"
              : "relative flex shrink-0 flex-col border-r border-divider bg-zinc-50 max-sm:max-h-[40vh] max-sm:!w-full max-sm:border-r-0 max-sm:border-b"
          }
          data-dm-files-overlay={filesOverlayOpen ? "" : undefined}
          onFocus={() => onFilesFocusChange(true)}
          onBlur={(e) => {
            const next = e.relatedTarget;
            const aside = e.currentTarget;
            if (next instanceof Node && aside.contains(next)) return;
            // Window/app blur: the row stays the active element. Not an end
            // (the window `focus` listener above re-checks).
            if (
              next === null &&
              typeof document.hasFocus === "function" &&
              !document.hasFocus() &&
              aside.contains(document.activeElement)
            ) {
              return;
            }
            // A pointer press moved focus out: end after its click lands.
            if (filesPointerDownRef.current) {
              filesFocusEndPendingRef.current = true;
              return;
            }
            onFilesFocusChange(false);
          }}
          onKeyDown={handleFilesKeyDown}
        >
          <div className="flex shrink-0 items-center gap-1 px-2.5 pb-1 pt-2.5">
            <div className="flex min-w-0 flex-1">
              {props.workspaceButton ?? (
                <span className="truncate px-1 text-[14px] font-semibold text-zinc-800">
                  {props.selectedWorkspaceName}
                </span>
              )}
            </div>
            <button
              type="button"
              aria-expanded={true}
              aria-controls={FILES_REGION_ID}
              aria-label="Collapse Files"
              title="Collapse Files"
              onClick={props.onCollapseFiles}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-200 hover:text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM6.3 2.5v11M11 6 9 8l2 2" />
              </svg>
            </button>
          </div>
          {filesSectionContent}
          {/* Horizontal resize handle — a ~4px hit area straddling the pane's
              right border. Pointer events (with capture, so a fast drag that
              leaves the element keeps tracking) plus ArrowLeft/ArrowRight for
              keyboard users. Session-only, like the width it drives. #759 T12:
              its maximum keeps the document header at L0 while docked. */}
          <div
            ref={separatorRef}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize files pane"
            aria-valuenow={filesPaneWidth}
            aria-valuemin={FILES_PANE_MIN_WIDTH}
            aria-valuemax={props.filesPaneMax}
            tabIndex={0}
            onPointerDown={handleSeparatorPointerDown}
            onPointerMove={handleSeparatorPointerMove}
            onPointerUp={handleSeparatorPointerUp}
            onPointerCancel={handleSeparatorPointerUp}
            onKeyDown={handleSeparatorKeyDown}
            className="absolute inset-y-0 -right-0.5 w-1 cursor-col-resize touch-none hover:bg-accent-300 focus:outline-none focus-visible:bg-accent-400 max-sm:hidden"
          />
        </aside>
      ) : null}

      {/* ------------------------------------------------------------------ */}
      {/* Reading / editing pane                                               */}
      {/* ------------------------------------------------------------------ */}
      <section
        data-dm-document-region
        className="flex min-w-0 flex-1 flex-col min-h-0 overflow-hidden bg-white"
      >
        {props.selectedDoc !== null ? (
          formatDescriptorForPath(props.selectedDoc.path)?.encoding === "binary" ? (
            /* #141 routing seam: keyed off the DESCRIPTOR, never
               docFormatForPath — the latter is total with a markdown fallback,
               so an unknown extension must keep routing to the text path below.
               Only `encoding: "binary"` rows reach the opaque shell; the shell
               contains no CM6 and no marker affordances (binary rows are
               `supportsMarkers: false` — the JSON precedent's gate, applied by
               omission). */
            <OpaqueDocView
              store={props.opaqueDocStore}
              docHistoryStore={props.docHistoryStore}
              ws={props.selectedDoc.ws}
              path={props.selectedDoc.path}
              request={props.request}
              onBack={props.onBack}
              canGoBack={props.canGoBack}
              onForward={props.onForward}
              canGoForward={props.canGoForward}
              trail={props.trail}
              onJumpTo={props.onJumpTo}
              verifiedAccount={props.verifiedAccount}
            />
          ) : (
          <Suspense fallback={<p role="status" className="p-6 text-sm text-zinc-500">Loading document…</p>}>
          <DocumentView
            docReadStore={props.docReadStore}
            docSaveStore={props.docSaveStore}
            docHistoryStore={props.docHistoryStore}
            remoteUpdateStore={props.remoteUpdateStore}
            documentLiveState={props.documentLiveState}
            onRefreshDocumentLive={props.onRefreshDocumentLive}
            markerOpStore={props.markerOpStore}
            approvalOpStore={props.approvalOpStore}
            signoffRequestOpStore={props.signoffRequestOpStore}
            request={props.request}
            telemetry={props.telemetry}
            currentPrincipal={props.currentPrincipal}
            /* Issue #883: the workspace document list autodetected
               references resolve against. */
            docTreeStore={props.treeStore}
            /* #759: the header's fit reports drive the Files step (L1), and
               filesCanYield tells the header whether it may ask for it. */
            onHeaderFit={props.onHeaderFit}
            filesCanYield={props.filesCanYield}
            onNavigateDoc={props.onNavigateDoc}
            onBack={props.onBack}
            canGoBack={props.canGoBack}
            onForward={props.onForward}
            canGoForward={props.canGoForward}
            trail={props.trail}
            onJumpTo={props.onJumpTo}
            {...(props.onGoHome !== undefined ? { onGoHome: props.onGoHome } : {})}
            docGone={props.docGone}
            movedDoc={props.movedDoc}
            onOpenMovedDoc={props.onOpenMovedDoc}
            onRegisterBeforeLeave={props.onRegisterBeforeLeave}
            onRegisterSafeLeave={props.onRegisterSafeLeave}
            {...(props.onDeleteOpenDocument !== undefined
              ? {
                  onDeleteDocument: props.onDeleteOpenDocument,
                  deleteByWorkspace: props.onDeleteDoc !== undefined,
                }
              : {})}
            /* #1734 D3: judged on the OPEN document's workspace row too, so a
               document reached by a share of its own (another workspace, or
               a grant fallback) is never offered Rename. */
            {...(props.onRenameOpenDocument !== undefined && callerCanEdit(openDocRow)
              ? { onRenameDocument: props.onRenameOpenDocument }
              : {})}
            /* The deleted page and banner follow the LISTING for this
               workspace: read for "restore" and "view", Restore for "restore"
               only. Absent or null: neither, and History is never asked. */
            canReadDeleted={(props.deletedFilesAuthority ?? null) !== null}
            canRestoreDeleted={props.deletedFilesAuthority === "restore"}
            {...(props.onDeletedDocRestoredInPlace !== undefined
              ? { onDeletedDocRestoredInPlace: props.onDeletedDocRestoredInPlace }
              : {})}
            {...(props.onRegisterDeleteGuard !== undefined ? { onRegisterDeleteGuard: props.onRegisterDeleteGuard } : {})}
            {...(props.onDeletedDocRestored !== undefined ? { onDeletedDocRestored: props.onDeletedDocRestored } : {})}
            onRegisterCommands={props.onRegisterCommands}
            initialFragment={props.initialFragment}
            initialMarker={props.initialMarker}
            pendingOffset={props.pendingOffset}
            markerJump={props.markerJump}
            soloWorkspace={props.soloWorkspace}
            verifiedAccount={props.verifiedAccount}
            workspaceKind={openDocRow?.kind ?? null}
            /* Issue #767: the Share panel's access summary names the workspace. */
            workspaceName={openDocRow === undefined ? null : workspaceDisplayName(openDocRow)}
            /* Issue #312 review: NOT in the grant-fallback (share-link) view.
                That caller reached one document without workspace membership,
                so revealing its folder would select a workspace absent from
                their own list and leave the shell in a hybrid state — the Map
                trigger appears (it gates on selectedWs) while the header still
                reads "Open workspace", and pressing it empties navStack,
                closing the ONE document they can reach with no Back and no
                workspace row to reopen it from. The `?dir=` boot effect
                refuses grant fallback for directories on the same reasoning:
                a folder tree would advertise siblings the caller can't open.
                Prop absent ⇒ the path line stays inert text (D7). */
            {...(props.grantFallbackOpen ? {} : { onRevealFolder: props.onRevealFolder })}
          />
          </Suspense>
          )
        ) : props.selectedWs !== null && !noWorkspaces ? (
          /* Issue #246: an open workspace with no document shows its map — the
             same table of contents an assistant reads — rather than an
             invitation to pick one. The deep-link notice keeps its slot above
             it. A host without the map route renders the old invitation from
             inside the view (its "unavailable" state), so nothing regresses
             against an older daemon. */
          <>
            {props.deepLinkWsNotFound ? (
              <div className="flex shrink-0 justify-center px-6 pt-4">
                <DeepLinkWsNotFoundNotice onDismiss={props.onDismissDeepLinkWsNotFound} />
              </div>
            ) : null}
            {props.landingFirstRun != null ? (
              <div className="flex shrink-0 justify-center px-3 pt-4 sm:px-6">{props.landingFirstRun}</div>
            ) : null}
            <WorkspaceMapView
              store={props.mapStore}
              ws={props.selectedWs}
              workspaceName={props.selectedWorkspaceName}
              onOpenDoc={props.onOpenDoc}
              currentPrincipal={props.currentPrincipal}
              /* Issue #257: the landing header (kind badge, Part of /
                 Contains, the adoption hint) and the kind-specific bodies.
                 Every one of these is optional on the view — a host that
                 passes none renders the pre-#257 map. */
              summary={landingSummary}
              visibleWorkspaces={visibleWorkspaces}
              request={props.request}
              onOpenWorkspace={props.onSelectWorkspace}
              onSetKind={(kind) =>
                runFactsMutation(() => props.workspacesStore.setKind(props.selectedWs as string, kind))
              }
              /* Issue #707: the skill install gate — the same confirmed,
                 non-optimistic PATCH as the kind. */
              onSetSkillInstallGate={(gate) =>
                runFactsMutation(() =>
                  props.workspacesStore.setSkillInstallGate(props.selectedWs as string, gate)
                )
              }
              factsError={factsBusy ? null : factsError}
              factsBusy={factsBusy}
              /* #406 Phase 2: "Waiting on you", "Recently edited" and the
                 Organize disclosure. `onNewDocument` carries storage#90's
                 gate by PRESENCE — a caller who may not create documents
                 renders no button rather than a disabled one. */
              inboxItems={props.inboxItems}
              inboxSources={props.inboxSources}
              updates={props.updates}
              soloWorkspace={props.soloWorkspace}
              docsList={props.docsList}
              docsListLoading={props.docsListLoading}
              now={props.landingNow}
              onRootMapWarm={props.onRootMapWarm}
              onOpenWaitingItem={props.onOpenWaitingItem}
              waitingRows={props.waitingRows}
              {...(props.canCreateDoc ? { onNewDocument: () => props.onNewDocument("") } : {})}
              {...(props.workspaceExport !== undefined ? { workspaceExport: props.workspaceExport } : {})}
            />
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
            {props.deepLinkWsNotFound ? (
              <DeepLinkWsNotFoundNotice onDismiss={props.onDismissDeepLinkWsNotFound} />
            ) : null}
            {/* Zero registered workspaces — onboarding, a success state, never
                an error. The local browser action opens the workspace-picker
                modal's add-by-path form. */}
            {noWorkspaces ? (
              <OnboardingEmptyState
                onCreateWorkspace={props.onCreateWorkspace}
                onImportWorkspace={props.onImportWorkspace}
              />
            ) : (
              <p className="text-sm text-zinc-400">Select a document to read or edit.</p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ProtectedShell
// ---------------------------------------------------------------------------

/**
 * The protected shell: three-pane layout (Workspaces rail, Files pane,
 * document area). Rendered only from the connected state — every non-connected
 * state gates it. All daemon calls go through the connected DaemonRequest
 * capability; the raw token never reaches this layer.
 */
export function ProtectedShell(props: {
  info: DaemonInfo;
  deviceId: string;
  request: DaemonRequest;
  telemetry?: Telemetry;
  discovery: DiscoveryProvider;
}): JSX.Element {
  const [workspacesStore] = useState(() =>
    createWorkspacesStore({
      request: props.request,
      telemetry: props.telemetry,
    })
  );
  const [treeStore] = useState(() =>
    createDocTreeStore({
      request: props.request,
      telemetry: props.telemetry,
      pageSize: WORKSPACE_DOC_LIST_PAGE_SIZE,
    })
  );
  // Issue #450: debounced silent re-list of an expanded workspace's tree, fed
  // by `workspace.paths.changed` and by the window regaining focus.
  // The workspace map (the landing page): fetched on mount and by its own
  // Refresh button, and — issue #633 — re-fetched with every tree re-list
  // below, so a document a resolve or a pull restored no longer reads as
  // "0 documents" until a navigation. Declared before the scheduler because
  // the scheduler's hook closes over it.
  const [mapStore] = useState(() => createWorkspaceMapStore({ request: props.request }));
  const [treeRelist] = useState(() =>
    createTreeRelistScheduler({
      treeStore,
      onRelist: (ws) => {
        const map = mapStore.getState();
        if (map.status === "loaded" && map.ws === ws) void mapStore.refresh();
      },
    })
  );
  const [docReadStore] = useState(() =>
    createDocReadStore({
      request: props.request,
      telemetry: props.telemetry,
      // Issue #1648: a document holding unsaved text whose recheck answers
      // 404 may have been DELETED. History is asked only where the listing
      // offers this caller the workspace's deleted files; everywhere else
      // this answers null without a request and the old teardown runs.
      deletedProbe: async (ws, path) => {
        const list = workspacesStore.getState();
        const row = list.status === "loaded" ? list.workspaces.find((w) => w.ws === ws) : undefined;
        return deletedFilesAuthority(row) === null ? null : readDeletedBlock(props.request, ws, path);
      },
    })
  );
  // Issue #246: the workspace map behind the landing page.
  // #141: the sibling read store for `encoding: "binary"` docs — metadata
  // envelope + lazy `?raw=1` bytes; docReadStore is never asked for them.
  const [opaqueDocStore] = useState(() => createOpaqueDocStore({ request: props.request }));
  const [docSaveStore] = useState(() =>
    createDocSaveStore({
      request: props.request,
      telemetry: props.telemetry,
      documentSaveGzip: props.info.documentSaveGzip === true,
    })
  );
  const [docHistoryStore] = useState(() =>
    createDocHistoryStore({ request: props.request, telemetry: props.telemetry })
  );
  // PULL-002: purely client-side (no daemon request capability) — decides
  // whether a workspace.file.changed refresh is deferred behind the
  // dirty-editor banner. DocumentView registers its dirty read into it.
  const [remoteUpdateStore] = useState(() => createRemoteUpdateStore());
  const [openDocRefresh] = useState(() =>
    createOpenDocRefreshScheduler({
      docRead: docReadStore,
      docSave: docSaveStore,
      remoteUpdate: remoteUpdateStore,
    })
  );
  const [markerOpStore] = useState(() =>
    createMarkerOpStore({ request: props.request, telemetry: props.telemetry })
  );
  const [approvalOpStore] = useState(() =>
    createApprovalOpStore({ request: props.request, telemetry: props.telemetry })
  );
  const [signoffRequestOpStore] = useState(() =>
    createSignoffRequestOpStore({ request: props.request })
  );
  const [eventSubscriptionStore] = useState(() =>
    createEventSubscriptionStore({ discovery: props.discovery, telemetry: props.telemetry })
  );
  const [documentEventStore] = useState(() =>
    createDocumentEventSubscriptionStore({ discovery: props.discovery })
  );
  const [identityStore] = useState(() =>
    createIdentityStore(props.request)
  );
  const [cloudAuthStore] = useState(() => createCloudAuthStore());
  // ADR-018: the create-a-workspace wire. Inert until the "New workspace"
  // dialog calls it.
  const [cloudWorkspaceCreator] = useState(() =>
    createCloudWorkspaceCreator({ request: props.request })
  );
  // The "New workspace" dialog's storage choices (Settings → Storage
  // datastores). Read when that dialog opens; null when the list can't be read.
  const [listDatastoresForCreate] = useState(
    () => async (): Promise<DatastoreJson[] | null> => {
      const r = await listDatastores(props.request);
      return r.ok ? r.value.datastores : null;
    }
  );
  // Epic #406: the palette's "Waiting on you" lane. Constructed here (it is
  // inert until open() is called) and swept ONLY when the palette opens — the
  // sweep reads every document in the workspace, which is far too expensive to
  // run on ordinary navigation.
  //
  // #1167: it also sweeps answered questions for the Updates list (D3), and
  // partitions a solo workspace's unaddressed asks as waiting on the viewer
  // (D6). The store is built once, so `isSolo` reads the live stores at sweep
  // time rather than closing over a render's values.
  const [inboxStore] = useState(() =>
    createInboxStore({
      request: props.request,
      identity: identityStore,
      answeredSweep: true,
      // Hosted-only (ADR-040): a solo workspace was a local folder that never
      // touched the cloud, so no hosted workspace is solo.
      isSolo: () => false,
      // #1168: an editor's question rows say Answer — the door admits them.
      // Anything but a workspace shared WITH the caller is editable, and a
      // shared one where they hold edit on every document (#1583).
      canEdit: (ws) => {
        const listed = workspacesStore.getState();
        const summary =
          listed.status === "loaded" ? listed.workspaces.find((w) => w.ws === ws) : undefined;
        return callerCanEdit(summary);
      },
    })
  );
  // ---------------------------------------------------------------------------
  // View state (session-only, never persisted)
  // ---------------------------------------------------------------------------

  // Single-selected workspace id — drives the Files pane and activeWs.
  const [selectedWs, setSelectedWs] = useState<string | null>(null);

  // ---------------------------------------------------------------------------
  // #759: the Files pane — one reducer (presentation + the lifted width).
  //
  // Every change goes through `applyFiles`, which runs the same pure reducer
  // against `filesPaneRef` (kept current synchronously, so a stable callback
  // never reads a stale state), emits the transition's telemetry OUTSIDE any
  // reducer or updater (StrictMode double-invokes those), then dispatches.
  // ---------------------------------------------------------------------------
  const [filesPane, dispatchFilesPane] = useReducer(filesPaneReducer, null, initialFilesPane);
  const filesPaneRef = useRef<FilesPaneState>(filesPane);
  const telemetryRef = useRef(props.telemetry);
  telemetryRef.current = props.telemetry;
  /** The last header fit report; null when nothing is measured (no document). */
  const lastHeaderFitRef = useRef<HeaderFitReport | null>(null);
  /** The same report as state, for the one render input that needs it (T12's max). */
  const [headerFit, setHeaderFit] = useState<HeaderFitReport | null>(null);
  /** T13: focus inside Files, or a separator drag in progress. */
  const [focusInFiles, setFocusInFiles] = useState(false);
  const [filesDragging, setFilesDragging] = useState(false);
  const focusInFilesRef = useRef(false);
  const filesDraggingRef = useRef(false);
  /** The tree's scrollTop at the last collapse; ShellBody restores it on mount. */
  const filesTreeScrollTopRef = useRef<number | null>(null);
  /** T7/T8: a pending "move focus into the tree" — shell state the shell retires. */
  const [focusFilesTreeRequest, setFocusFilesTreeRequest] = useState(0);
  const focusFilesTreeHandledRef = useRef(0);

  const applyFiles = useCallback((action: FilesPaneAction): FilesPaneState => {
    const prev = filesPaneRef.current;
    const next = filesPaneReducer(prev, action);
    if (next === prev) return prev;
    const prevShown = filesPanePresentation(prev);
    const nextShown = filesPanePresentation(next);
    const asideWas = prevShown === "docked" || prevShown === "overlay";
    const asideIs = nextShown === "docked" || nextShown === "overlay";
    if (asideWas && !asideIs) {
      // The aside is about to unmount: keep the tree's scroll offset.
      const scroller =
        typeof document === "undefined"
          ? null
          : document.getElementById(FILES_REGION_ID)?.querySelector<HTMLElement>(".dm-scroll");
      if (scroller != null) filesTreeScrollTopRef.current = scroller.scrollTop;
    }
    filesPaneRef.current = next;
    const tags = filesPaneTransitionTags(prev, next, action);
    if (tags !== null) {
      safeEmit(telemetryRef.current, "web.shell.region.toggle", { region: "files", ...tags });
    }
    dispatchFilesPane(action);
    return next;
  }, []);

  /** T1/T3/T5/T6/T15: DocumentView's header fit report. Stable across renders. */
  const onHeaderFit = useCallback(
    (report: HeaderFitReport): void => {
      if (sameHeaderFitReport(lastHeaderFitRef.current, report)) return;
      lastHeaderFitRef.current = report;
      setHeaderFit(report);
      applyFiles({
        type: "fit",
        report,
        canYield: !focusInFilesRef.current && !filesDraggingRef.current,
      });
    },
    [applyFiles]
  );

  /** T13: the deferral ended — re-evaluate the last report against the shell's state. */
  const reevaluateFilesFit = useCallback((): void => {
    const report = lastHeaderFitRef.current;
    if (report === null) return;
    applyFiles({
      type: "fit",
      report,
      canYield: !focusInFilesRef.current && !filesDraggingRef.current,
    });
  }, [applyFiles]);

  const onFilesFocusChange = useCallback(
    (inside: boolean): void => {
      if (focusInFilesRef.current === inside) return;
      focusInFilesRef.current = inside;
      setFocusInFiles(inside);
      if (!inside) reevaluateFilesFit();
    },
    [reevaluateFilesFit]
  );

  const onFilesDragChange = useCallback(
    (active: boolean): void => {
      if (filesDraggingRef.current === active) return;
      filesDraggingRef.current = active;
      setFilesDragging(active);
      if (!active) reevaluateFilesFit();
    },
    [reevaluateFilesFit]
  );

  const onFilesPaneWidth = useCallback(
    (width: number | ((prev: number) => number)): void => {
      const next = typeof width === "function" ? width(filesPaneRef.current.width) : width;
      applyFiles({ type: "setWidth", width: next });
    },
    [applyFiles]
  );

  /** T7/T8 (and, from the overlay, T9): the edge tab's "Expand Files". */
  const onExpandFiles = useCallback((): void => {
    if (filesPanePresentation(filesPaneRef.current) === "overlay") {
      applyFiles({ type: "dismissOverlay" });
      return;
    }
    const next = applyFiles({ type: "expand", report: lastHeaderFitRef.current });
    // Only an overlay moves focus into the tree; docking leaves it where the
    // user parked it (as before #759).
    if (filesPanePresentation(next) === "overlay") setFocusFilesTreeRequest((n) => n + 1);
  }, [applyFiles]);

  /** T10: "Collapse Files". */
  const onCollapseFiles = useCallback((): void => {
    applyFiles({ type: "userClose" });
  }, [applyFiles]);

  /** T9: back to auto-collapsed, no telemetry. */
  const onDismissFilesOverlay = useCallback((): void => {
    applyFiles({ type: "dismissOverlay" });
  }, [applyFiles]);

  /**
   * T11: the force-open sites (`?dir=` deep link, breadcrumb reveal, document
   * created) — as T8 without telemetry; focus is left to the caller.
   */
  const forceOpenFiles = useCallback((): void => {
    applyFiles({ type: "forceOpen", report: lastHeaderFitRef.current });
  }, [applyFiles]);

  // T7/T8: move focus into the tree once the overlay has mounted. Runs after
  // ShellBody's commit (a parent's layout effect follows its children's).
  useLayoutEffect(() => {
    if (focusFilesTreeRequest === focusFilesTreeHandledRef.current) return;
    focusFilesTreeHandledRef.current = focusFilesTreeRequest;
    const aside = document.getElementById(FILES_REGION_ID);
    if (aside === null) return;
    const target =
      aside.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]') ??
      aside.querySelector<HTMLElement>('[role="tree"]') ??
      aside.querySelector<HTMLElement>("button");
    target?.focus();
  }, [focusFilesTreeRequest]);

  // The width a person settled on, kept once the drag is over.
  const settledWidthRef = useRef(filesPane.width);
  useEffect(() => {
    if (filesDragging || settledWidthRef.current === filesPane.width) return;
    settledWidthRef.current = filesPane.width;
    writeFilesPaneWidth(filesPane.width);
  }, [filesPane.width, filesDragging]);

  const filesPresentationNow = filesPanePresentation(filesPane);
  const filesCanYield = filesPresentationNow === "docked" && !focusInFiles && !filesDragging;
  const filesPaneMax =
    filesPresentationNow === "docked"
      ? filesPaneDynamicMax(headerFit, filesPane.width, FILES_PANE_MAX_WIDTH)
      : FILES_PANE_MAX_WIDTH;

  // Folder disclosure keys: `${ws}::folder::${folderPath}` form prevents
  // cross-workspace bleed (NFR §66). This browser remembers each workspace's
  // open folders; they are added back when the workspace is selected.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [restoredWs, setRestoredWs] = useState<string | null>(null);
  const openFolders = useCallback((ws: string, folderPaths: readonly string[]): void => {
    setExpanded((prev) => {
      const missing = folderPaths
        .flatMap((folderPath) => folderDisclosureKeys(ws, folderPath))
        .filter((key) => !prev.has(key));
      return missing.length === 0 ? prev : new Set([...prev, ...missing]);
    });
  }, []);
  useEffect(() => {
    if (selectedWs === null) return;
    const prefix = `${selectedWs}::folder::`;
    const paths = readOpenFolders(selectedWs);
    setExpanded((prev) => (paths.length === 0 ? prev : new Set([...prev, ...paths.map((path) => prefix + path)])));
    setRestoredWs(selectedWs);
  }, [selectedWs]);
  useEffect(() => {
    // Never before the restore above has been applied: that would save the
    // empty set over what was remembered.
    if (selectedWs === null || restoredWs !== selectedWs) return;
    const prefix = `${selectedWs}::folder::`;
    writeOpenFolders(
      selectedWs,
      [...expanded].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
    );
  }, [expanded, selectedWs, restoredWs]);

  // Issue #312: a pending doc-bar breadcrumb reveal, handed down to
  // WorkspaceFileTree. Nonce-keyed rather than value-compared: pressing the
  // same segment twice must re-reveal (the {ws, path} pair is identical the
  // second time), which is exactly what a repeat press means — "put that
  // folder back on screen and under my cursor".
  /**
   * Monotonic nonce source for reveal requests. A REF, not derived from the
   * request: `onRevealConsumed` clears the request, so deriving the next nonce
   * from `prev?.nonce ?? 0` would restart at 1 after every completed reveal —
   * and the tree, which remembers the last nonce it finished with, would skip
   * the second press of the same segment as already handled.
   */
  const revealNonceRef = useRef(0);
  const [revealFolder, setRevealFolder] = useState<{
    ws: string;
    path: string;
    nonce: number;
  } | null>(null);

  // "Copy link" from a Files-tree row (produce side): transient confirmation,
  // plus the manual-copy URL shown when the Clipboard API is unavailable or
  // denied.
  //
  // #406 Phase 3: the fallback carries the ROW'S PATH with the url, because it
  // now renders under the row whose link it holds rather than at the bottom of
  // the pane. The url alone could not say which row that was, and a strip
  // 400px from the gesture that produced it read as a pane-level error.
  // One slot for folders and documents both: only one copy can be pending at a
  // time, and paths never collide across the two (a folder row's path is a
  // directory, a leaf row's is a file).
  const [copyFolderLinkMessage, setCopyFolderLinkMessage] = useState<string | null>(null);
  // Keyed on the WORKSPACE as well as the path: two workspaces can both hold a
  // README.md, and a strip that survived a switch would sit under the other
  // workspace's row holding the previous workspace's URL.
  const [copyLinkFallback, setCopyLinkFallback] = useState<{ ws: string; path: string; url: string } | null>(null);

  // LINK-NAV / issue #883 Part B (D6): the navigation trail. EVERY document
  // open pushes (tree, landing, palette, link); a reset happens only when the
  // workspace changes or for a boot deep link. Back moves the current entry
  // onto Forward. Home does NOT clear the trail: `atHome` hides the document
  // (selectedDoc reads null, so the landing renders) while the stack keeps
  // its top, and Back from Home reopens that top. selectedDoc is derived.
  const [nav, setNav] = useState<NavState>(() => navReset(null));
  const [atHome, setAtHome] = useState(false);
  const selectedDoc = atHome ? null : navCurrent(nav);
  // #883: mirrored in refs so the document-level keyboard listener (whose
  // effect does not re-subscribe on every nav change) and back-to-back
  // handlers in one tick never act on a stale stack.
  const navRef = useRef<NavState>(nav);
  navRef.current = nav;
  const atHomeRef = useRef(atHome);
  atHomeRef.current = atHome;

  // #759 T15: with no DocumentView document on screen (the landing, an opaque
  // document) there is no header to make room for — an auto-collapsed or
  // overlaid Files pane docks, and the stale report is forgotten so T8/T11 and
  // the separator fall back to their unmeasured behaviour.
  const documentViewShown =
    selectedDoc !== null && formatDescriptorForPath(selectedDoc.path)?.encoding !== "binary";
  useLayoutEffect(() => {
    if (documentViewShown) return;
    lastHeaderFitRef.current = null;
    setHeaderFit(null);
    applyFiles({ type: "noDoc" });
  }, [documentViewShown, applyFiles]);

  /**
   * #313 D1: the browser tab is named after the open document —
   * `<basename> — DraftMesh`, document name first, because tabs truncate
   * the tail.
   *
   * HERE, off the derived `selectedDoc`, and nowhere else: ShellBody takes
   * `selectedDoc` as a prop, so a second call site down there would be a
   * second writer of one global. The NULL ARM carries as much weight as the
   * open one — `documentTitleFor(null)` is the bare product name, so
   * closing the last document (the header's Map entry, a workspace switch, an
   * unregister) puts the tab back to "DraftMesh" instead of leaving a stale
   * document name sitting over the workspace landing page.
   */
  useDocumentTitle(documentTitleFor(selectedDoc));

  // Section deep-link: the section fragment stashed on cold boot, forwarded
  // to DocumentView's initialFragment once the target document is navigated
  // to (see the boot-time deep-link effect below).
  const [bootFragment, setBootFragment] = useState<{ ws: string; path: string; fragment: string } | null>(
    null
  );

  // Comment deep-link: the marker id stashed on cold boot from
  // `?openWs=&doc=&marker=`, forwarded to DocumentView's initialMarker once
  // the target document is navigated to. A SEPARATE state from bootFragment
  // rather than a field on it, because the two are independent: a comment
  // link normally carries no `#section` at all, and bootFragment is only ever
  // stashed when a fragment exists.
  const [bootMarker, setBootMarker] = useState<{ ws: string; path: string; markerId: string } | null>(
    null
  );

  /**
   * Stash whatever the boot deep link wants revealed inside the target
   * document. Called from BOTH arms of the document deep-link effect below
   * (the registered-workspace arm and the share-grant fallback), which is the
   * whole reason it is a function rather than two inline `if`s: the grant
   * fallback is exactly the path a shared "look at my comment" link takes,
   * and it must not silently drop the target.
   *
   * MARKER WINS over `#section` when a URL somehow carries both. They are two
   * independent reveal pipelines that both scroll the same surface, and
   * letting both fire makes the landing position a race between two
   * requestAnimationFrame callbacks. The marker is the more specific intent,
   * so it decides; no such URL is minted today, so nothing regresses.
   */
  function stashRevealTarget(link: DeepLink): void {
    if (link.marker !== undefined) {
      setBootMarker({ ws: link.ws, path: link.docPath, markerId: link.marker });
      return;
    }
    if (link.section !== null) {
      setBootFragment({ ws: link.ws, path: link.docPath, fragment: link.section });
    }
  }

  // Section deep-link: non-blocking notice shown when the deep-linked `ws`
  // isn't found among this device's registered workspaces (broken link, or a
  // workspace this device no longer has access to). Security is unaffected
  // either way — nothing is opened or leaked — this is purely user feedback,
  // modeled on DocumentView's sectionNotFound banner (dismissible + auto-clear).
  const [deepLinkWsNotFound, setDeepLinkWsNotFound] = useState(false);

  // Plan §1.9 (STORY-002 grantee side): the document opened through the
  // grant fallback — a deep link whose workspace is NOT in this caller's own
  // list, authorized server-side by a share grant instead. Non-null means the
  // shell is showing a standalone document: no workspace selected, no Files
  // tree, no sibling navigation, and no Share affordance.
  const [grantFallbackDoc, setGrantFallbackDoc] = useState<{ ws: string; path: string } | null>(
    null
  );

  // Workspace-picker modal open/close state. The header and first-run action
  // can open it; the modal itself closes on select / Esc / backdrop.
  const [wsPickerOpen, setWsPickerOpen] = useState(false);
  const workspaceButtonRef = useRef<HTMLButtonElement | null>(null);
  // Which of the two dialogs is open: the switcher, or the guided "New
  // workspace" dialog (issue #531), from scratch or from a zip. One replaces the other, never both. Every
  // close path returns this to "switch" (the effect below), so a later open
  // from the header is never a stale create dialog.
  const [wsPickerMode, setWsPickerMode] = useState<"switch" | "create" | "import">("switch");
  useEffect(() => {
    if (!wsPickerOpen) setWsPickerMode("switch");
  }, [wsPickerOpen]);

  // storage#90: the New-document dialog's prefilled destination folder ("" is
  // the workspace root). Non-null means the dialog is open — the same
  // mounted-only-while-open idiom as the picker and the palette, so each open
  // starts from a clean form.
  const [newDocFolder, setNewDocFolder] = useState<string | null>(null);
  const [docCreator] = useState(() => createDocCreator({ request: props.request }));

  // SEARCH Phase B: Cmd/Ctrl-K command palette.
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** What search opens with: the file filter hands over what was typed there. */
  const [paletteQuery, setPaletteQuery] = useState("");
  /**
   * Epic #406: the open document's GATED verbs, published by DocumentView's
   * header through `onRegisterCommands`.
   *
   * State AND a ref, deliberately: the palette renders from the state, while
   * the document-level keydown listener reads the ref — a listener that
   * depended on the registration would be torn down and re-added on every
   * mode change, and one that closed over a stale registration would run the
   * previous document's verb.
   *
   * Null means "no document open", not "no verbs": the shell drops the whole
   * "This document" section rather than showing an empty one.
   */
  const [docCommands, setDocCommands] = useState<DocumentCommandRegistration | null>(null);
  const docCommandsRef = useRef<DocumentCommandRegistration | null>(null);
  docCommandsRef.current = docCommands;
  // Identity-stable: DocumentView calls this from an effect keyed on the
  // callback, so a fresh closure per render would re-register in a loop.
  const handleRegisterCommands = useCallback((reg: DocumentCommandRegistration | null) => {
    setDocCommands(reg);
  }, []);
  // The offset a palette TEXT hit wants revealed, forwarded to DocumentView.
  // A fresh object per activation — DocumentView consumes on prop identity, so
  // reusing one would make a repeat jump to the same place silently no-op.
  const [pendingOffset, setPendingOffset] = useState<{
    ws: string;
    path: string;
    offset: number;
  } | null>(null);
  // A pending offset is only meaningful while its target IS the selected doc.
  // Once selection moves away (doc closed, workspace switched) the object must
  // die here in the shell: DocumentView clears only its own seeded copy, so a
  // stale shell copy would re-seed on the next remount and replay the reveal
  // when the same document is reopened later.
  useEffect(() => {
    if (pendingOffset === null) return;
    if (
      selectedDoc === null ||
      selectedDoc.ws !== pendingOffset.ws ||
      selectedDoc.path !== pendingOffset.path
    ) {
      setPendingOffset(null);
    }
  }, [selectedDoc, pendingOffset]);

  // Issue #939: the marker a "Waiting on you" row wants revealed — from the
  // notifications menu, the palette or the landing. NOT `bootMarker`, which
  // DocumentView reads once per mount (right for a cold-boot link, wrong for
  // a menu that is used again and again while one document stays open). Same
  // lifecycle as `pendingOffset` above: a fresh object per activation, and
  // dropped here once selection moves off its target so a remount cannot
  // replay it.
  const [markerJump, setMarkerJump] = useState<{
    ws: string;
    path: string;
    markerId: string;
  } | null>(null);
  useEffect(() => {
    if (markerJump === null) return;
    if (
      selectedDoc === null ||
      selectedDoc.ws !== markerJump.ws ||
      selectedDoc.path !== markerJump.path
    ) {
      setMarkerJump(null);
    }
  }, [selectedDoc, markerJump]);

  // WEB-019 (part B): the leaving-doc flush+save callback DocumentView
  // registers via onRegisterBeforeLeave. loadDoc invokes this BEFORE
  // resetting the doc-scoped stores / rebinding to the new document, so it
  // still captures the LEAVING doc's ws/path/base/bytes. A plain ref (not
  // state) — the callback identity changes only on DocumentView mount and
  // reading it must never trigger a re-render.
  const beforeLeaveDocRef = useRef<(() => void) | null>(null);
  const safeLeaveDocRef = useRef<(() => Promise<boolean>) | null>(null);
  const workspaceSelectionNonceRef = useRef(0);

  // ---------------------------------------------------------------------------
  // activeWs: single source of truth — the selected workspace.
  // ---------------------------------------------------------------------------
  const activeWs: string | null = selectedWs;

  /**
   * #406 Phase 2: is the workspace LANDING what the document area is showing?
   *
   * The same three conditions ShellBody's own branch tests, hoisted because
   * two things above it need the answer: the document list the landing's
   * "Recently edited" rows come from, and the inbox refresh that only makes
   * sense while its counts are on screen. Stated once rather than twice, so
   * the landing can never be fed a list it isn't rendering (or, worse, be
   * rendering one it isn't refreshing).
   */
  const landingOnScreen = activeWs !== null && selectedDoc === null && grantFallbackDoc === null;

  // Skipped in the grant-fallback view: that caller is not a member of the
  // workspace, and no listing may be read (or fetched) on their behalf.
  const movedDoc = useMovedDoc(treeStore, selectedDoc, grantFallbackDoc === null);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("doc")) {
      void loadDocumentView().catch(() => {});
      return;
    }
    if (activeWs === null) return;
    const docs = treeStore.getWorkspace(activeWs);
    if (docs === undefined) return;
    let scheduled = false;
    let cancel = () => {};
    const prefetch = () => {
      if (scheduled || docs.getState().status !== "loaded") return;
      scheduled = true;
      if (typeof window.requestIdleCallback === "function") {
        const id = window.requestIdleCallback(() => { void loadDocumentView().catch(() => {}); });
        cancel = () => window.cancelIdleCallback(id);
      } else {
        const id = window.setTimeout(() => { void loadDocumentView().catch(() => {}); }, 1000);
        cancel = () => window.clearTimeout(id);
      }
    };
    const unsubscribe = docs.subscribe(prefetch);
    prefetch();
    return () => { unsubscribe(); cancel(); };
  }, [activeWs, treeStore]);

  // The landing page reads the map itself.
  useWarmDocTitles(treeStore, props.request, landingOnScreen || grantFallbackDoc !== null ? null : activeWs);

  // SEARCH Phase B: the drained doc list the palette ranks names against.
  // Deliberately gated on `paletteOpen` — useWorkspaceDocs calls
  // treeStore.ensureWorkspace, which issues the first page GET and emits
  // web.tree.expand, and neither should happen merely because a workspace is
  // selected. Normally the Files pane has already ensured it (it defaults
  // expanded and ensureWorkspace is idempotent), so this is a no-op in the
  // common path and a warm-up in the collapsed-pane one.
  //
  // #406 Phase 2 widens that gate by one screen: the LANDING's "Recently
  // edited" rows are built from this same list (their titles, their mtimes,
  // the recents basis), and the landing is a destination a person sits on —
  // exactly the case the comment above calls the warm-up. It stays gated:
  // opening a DOCUMENT closes it again, so nothing ensures the tree merely
  // because a workspace is selected.
  const { docs: paletteDocs, loading: paletteDocsLoading } = useWorkspaceDocs(
    treeStore,
    paletteOpen || landingOnScreen ? activeWs : null
  );

  // `?settings=<section>`: Settings shows full-body in place of the landing or
  // document, which stay mounted underneath (an unsaved buffer survives).
  const settingsSection = useSettingsRoute();
  // The first-run card: the landing is on screen and its list LOADED empty —
  // never while it is loading, draining, revalidating or failed.
  const landingLoadedEmpty = useDocListLoadedEmpty(treeStore, landingOnScreen ? activeWs : null);

  // storage#90: the same drained list, for the New-document dialog's folder
  // quick-pick. Gated on the dialog being open for the same reason as above.
  const { docs: newDocDocs } = useWorkspaceDocs(
    treeStore,
    newDocFolder !== null ? activeWs : null
  );

  // Epic #406 palette inputs.
  const inboxState = useInbox(inboxStore);
  /**
   * The open workspace's partitioned inbox — empty unless the sweep has landed
   * FOR THIS workspace.
   *
   * The `ws` check is not paranoia: `open()` leaves the previous workspace's
   * items in place until the new sweep resolves, and a landing that printed
   * them would name documents that are not in the workspace on screen.
   */
  const inboxItems: readonly InboxItem[] =
    inboxState.status === "loaded" && inboxState.ws === activeWs ? inboxState.items : EMPTY_INBOX;
  /** The raw sweep, same scope rule: the landing's per-document "N open"
   *  counts every open thread, not only the ones addressed to the viewer. */
  const inboxSources: readonly InboxSource[] =
    inboxState.status === "loaded" && inboxState.ws === activeWs ? inboxState.sources : EMPTY_SOURCES;
  /** Issue #939: where the open workspace's sweep is, for the notifications
   *  menu's loading / failed lines. Anything not yet about THIS workspace is
   *  still loading as far as the menu is concerned. */
  const notificationsStatus: NotificationsStatus =
    inboxState.status === "loaded" && inboxState.ws === activeWs
      ? "loaded"
      : inboxState.status === "failed" && inboxState.ws === activeWs
        ? "failed"
        : "loading";
  /**
   * The clock the landing's relative times are measured from — taken once per
   * ITEM LIST, so every row on the page ages from the same instant.
   *
   * A REF adjusted during render rather than a `useMemo`, exactly as
   * `paletteNow` above: React may discard a memo and recompute it, which would
   * re-clock the rows mid-render — the one thing this value exists to prevent.
   * Keyed on the items ARRAY, which the store replaces only when a sweep
   * actually changes the list: a `refreshing` flag flipping, a ledger entry or
   * a `clear()` all produce a new STATE object but the same items, and none of
   * them is a reason to move the clock.
   */
  const landingNowRef = useRef<{ items: readonly InboxItem[]; at: number } | null>(null);
  if (landingNowRef.current === null || landingNowRef.current.items !== inboxItems) {
    landingNowRef.current = { items: inboxItems, at: Date.now() };
  }
  const landingNow = landingNowRef.current.at;
  /**
   * The workspace's recent documents, re-read each time the palette opens.
   *
   * `localStorage` emits no event this tab can subscribe to for its OWN
   * writes, so the open is the read: a memo keyed on `paletteOpen` picks up
   * everything recorded since the last open and nothing re-reads while the
   * list is on screen (which would reorder rows under the user's cursor).
   */
  const paletteRecents = useMemo(
    () => (paletteOpen && activeWs !== null ? readRecentDocs(activeWs, RECENTS_MAX) : []),
    [paletteOpen, activeWs]
  );
  /**
   * The clock every relative time on the open palette is measured from, taken
   * once when it opens and released when it closes.
   *
   * A REF adjusted during render, not a `useMemo`: React is free to discard a
   * memo and recompute it, which would silently re-clock the list mid-render
   * and is exactly the guarantee this value exists to make. Written only on
   * the two transitions, so the render stays a pure function of that state.
   */
  const paletteNowRef = useRef<number | null>(null);
  if (paletteOpen) {
    if (paletteNowRef.current === null) paletteNowRef.current = Date.now();
  } else if (paletteNowRef.current !== null) {
    paletteNowRef.current = null;
  }
  const paletteNow = paletteNowRef.current ?? Date.now();

  // ---------------------------------------------------------------------------
  // Mount effects
  // ---------------------------------------------------------------------------

  useEffect(() => {
    void workspacesStore.load();
  }, [workspacesStore]);

  const identityLoadedRef = useRef(false);
  useEffect(() => {
    if (identityLoadedRef.current) return;
    identityLoadedRef.current = true;
    void identityStore.load();
  }, [identityStore]);

  useEffect(() => {
    const controller = new AbortController();
    void cloudAuthStore.load(controller.signal);
    return () => controller.abort();
  }, [cloudAuthStore]);

  // The signed-in cloud account — the same pair AccountIdentity renders in the
  // header. Threaded into SettingsMenu so settings can show the ACCOUNT.
  const cloudAuthState = useCloudAuth(cloudAuthStore);
  const account: { displayName?: string; email?: string } | undefined =
    cloudAuthState.status === "signed_in"
      ? {
          ...(cloudAuthState.user.name !== null ? { displayName: cloudAuthState.user.name } : {}),
          email: cloudAuthState.user.email,
        }
      : undefined;

  // #1579/#1580: the workspace zip export's one status, shared by the landing
  // button and the command palette row, keyed by workspace so a refusal never
  // follows the person into another workspace.
  const [workspaceExportStatus, setWorkspaceExportStatus] = useState<
    { ws: string; busy: boolean; error: string | null; fromPalette: boolean } | null
  >(null);

  // Someone is here: a signed-in session, or the provider-`none` local owner
  // (`/v1/auth/me` answered 404). Kept features that need a person gate on this.
  const hasSession = cloudAuthState.status === "signed_in" || cloudAuthState.status === "local";
  // A session provider's signed-in member: the sign-out row and the UI-event sink.
  const signedIn = cloudAuthState.status === "signed_in";

  const identityState = useIdentity(identityStore);
  const currentPrincipal: CurrentPrincipal | null =
    identityState.kind === "ready"
      ? identityState.principal
      : identityState.kind === "error"
      ? identityState.lastKnown
      : null;

  // ---------------------------------------------------------------------------
  // Sync / event routing wired to activeWs
  // ---------------------------------------------------------------------------

  const workspacesState = useWorkspaces(workspacesStore);

  /**
   * Issue #602: the open document's read answered `not_found` — renamed,
   * moved or deleted (on disk, on the local host) since it was opened, or a
   * boot `?doc=` naming a file that no longer exists. A primitive phase, not
   * the state object, so a silent refresh that leaves the document loaded
   * never re-renders the shell. It is the OUTCOME (the read's failure for the
   * document on screen), never a hint such as the file.changed event.
   */
  const selectedDocWs = selectedDoc?.ws ?? null;
  const selectedDocPath = selectedDoc?.path ?? null;
  const selectedDocKey =
    selectedDocWs === null || selectedDocPath === null ? null : JSON.stringify([selectedDocWs, selectedDocPath]);
  const documentLiveState = useSyncExternalStore(
    documentEventStore.subscribe,
    documentEventStore.getState,
    documentEventStore.getState,
  );

  useEffect(() => {
    const saves = trackSupersededSaves(docReadStore, docSaveStore);
    documentEventStore.onReconcile(({ workspaceId, path }, reason) =>
      reconcileOpenDocument(
        { docRead: docReadStore, docSave: docSaveStore, remoteUpdate: remoteUpdateStore, superseded: saves.superseded },
        workspaceId,
        path,
        reason,
      ));
    return saves.stop;
  }, [documentEventStore, docReadStore, docSaveStore, remoteUpdateStore]);

  const getDocumentLiveKey = useCallback(() => {
    const read = docReadStore.getState();
    return read.status === "loaded" && read.ws === selectedDocWs && read.path === selectedDocPath
      ? JSON.stringify([read.ws, read.path]) : null;
  }, [docReadStore, selectedDocWs, selectedDocPath]);
  const loadedDocumentLiveKey = useSyncExternalStore(docReadStore.subscribe, getDocumentLiveKey, getDocumentLiveKey);
  useDocumentLiveTarget(documentEventStore, selectedDocWs, selectedDocPath, loadedDocumentLiveKey !== null);
  const getOpenDocReadPhase = useCallback(
    (): OpenDocReadPhase =>
      openDocReadPhase(
        docReadStore.getState(),
        selectedDocWs === null || selectedDocPath === null ? null : { ws: selectedDocWs, path: selectedDocPath }
      ),
    [docReadStore, selectedDocWs, selectedDocPath]
  );
  const openDocPhase = useSyncExternalStore(docReadStore.subscribe, getOpenDocReadPhase, getOpenDocReadPhase);
  // Review round 2 (F1): a not_found is "gone" only once the document's
  // workspace row is `available` — the local daemon 404s every read in a
  // workspace that is registered but still attaching.
  const openDocRowAvailability = workspaceAvailabilityOf(workspacesState, selectedDocWs);
  // The key of an open document that was (or may have been) read while its
  // row was NOT available. Held until the read that follows the row turning
  // available settles: the effect below re-reads a stale not_found, and until
  // then that 404 must not count as gone (no flash, no dropped `?doc=`). A
  // lifecycle guard on the OUTCOME — it is released by the read's settled
  // phase, never by the availability hint alone.
  const [readBeforeAttachKey, setReadBeforeAttachKey] = useState<string | null>(null);
  // Review round 3 (R3-1): the reconnect hold. A reconnect may be a daemon
  // restart, and the new daemon 404s reads in a workspace it is still
  // reattaching while this client's list still shows the OLD row as
  // `available`. `handleShellReconnect` arms this for the open document before
  // it re-reads it: `pendingReads` counts the reconnect's own re-reads still in flight. A REF,
  // read during render, because the arming happens in a socket callback and
  // the 404 can land in a synchronous store render before any batched state
  // update would commit; `reconnectHoldTick` only forces the re-render.
  //
  // Review round 4: freshness is `armedGeneration` — the workspaces store's
  // fetch generation when the hold was armed (R4-2: an in-place patch of the
  // loaded list is a new object but not a fetch, so identity cannot tell them
  // apart). A counted re-read that settles LOADED releases the hold on its own
  // (R4-1 / round 5: there is no 404 left to distrust); anything else
  // (a 404, a non-404 failure, a re-read deferred behind unsaved edits) waits
  // for a list fetch, and with none yet schedules ONE more quiet list refresh
  // (`followUpScheduled`, timer in `reconnectFollowUpTimerRef`) so the hold can
  // resolve without waiting for another reconnect.
  const reconnectHoldRef = useRef<{
    key: string;
    armedGeneration: number;
    pendingReads: number;
    /** Round 5: a COUNTED re-read settled with the document loaded. */
    settledLoaded: boolean;
    followUpScheduled: boolean;
  } | null>(null);
  const reconnectFollowUpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearReconnectFollowUp = useCallback(() => {
    if (reconnectFollowUpTimerRef.current !== null) {
      clearTimeout(reconnectFollowUpTimerRef.current);
      reconnectFollowUpTimerRef.current = null;
    }
  }, []);
  const releaseReconnectHold = useCallback(() => {
    reconnectHoldRef.current = null;
    clearReconnectFollowUp();
  }, [clearReconnectFollowUp]);
  useEffect(() => clearReconnectFollowUp, [clearReconnectFollowUp]);
  const [reconnectHoldTick, setReconnectHoldTick] = useState(0);
  const heldForReconnect = selectedDocKey !== null && reconnectHoldRef.current?.key === selectedDocKey;
  const rawOpenDocGone =
    selectedDocKey !== null &&
    isDocGoneOutcome({
      readPhase: openDocPhase,
      availability: openDocRowAvailability,
      heldForReread: readBeforeAttachKey === selectedDocKey || heldForReconnect,
    });
  // Review round 3 (R3-2): the verdict is STICKY per (document, read failure).
  // Once the open document is judged gone, a transient list state — a
  // non-quiet load() passing through `loading`, or ending `failed` — must not
  // un-judge it (that would write the dead `?doc=` back and re-read it). The
  // latch holds on the OUTCOME: it lets go only when the read phase for this
  // document leaves not_found, or another document is selected.
  const [goneLatchKey, setGoneLatchKey] = useState<string | null>(null);
  const goneLatched = selectedDocKey !== null && goneLatchKey === selectedDocKey && openDocPhase === "not_found";
  const openDocGone = rawOpenDocGone || goneLatched;
  useEffect(() => {
    if (rawOpenDocGone) {
      if (goneLatchKey !== selectedDocKey) setGoneLatchKey(selectedDocKey);
      return;
    }
    if (goneLatchKey !== null && !goneLatched) setGoneLatchKey(null);
  }, [rawOpenDocGone, goneLatched, goneLatchKey, selectedDocKey]);
  useEffect(() => {
    if (selectedDocKey === null) {
      releaseReconnectHold();
      setReadBeforeAttachKey(null);
      return;
    }
    // R3-2: a latched verdict is not re-litigated by a transient list state.
    if (goneLatched) return;
    const reconnectHold = reconnectHoldRef.current;
    if (reconnectHold !== null) {
      if (reconnectHold.key !== selectedDocKey) {
        releaseReconnectHold();
      } else {
        // R3-1: hold until the reconnect's own re-read has settled …
        if (reconnectHold.pendingReads > 0 || openDocPhase === "in_flight") return;
        // R4-1 / round 5: … and only a COUNTED re-read that came back LOADED
        // settles the question on its own (there is no 404 left to distrust).
        // A re-read deferred behind unsaved edits (nothing counted, the
        // document still loaded from before the restart) and a non-404
        // failure (5xx, unreachable) say nothing about the row: the deferred
        // read, or the user's Try again, may still 404 against a stale
        // `available`, so both keep the hold until a list FETCH lands.
        if (reconnectHold.settledLoaded) {
          releaseReconnectHold();
          setReconnectHoldTick((t) => t + 1);
          return;
        }
        // R3-1 / R4-2: a 404 is judged only against a list FETCHED after the
        // hold was armed (the reconnect's refresh, the attaching poll, the
        // follow-up below, any later load) — never an in-place patch.
        const listFresh =
          workspacesState.status === "loaded" &&
          workspacesStore.getFetchGeneration() > reconnectHold.armedGeneration;
        if (!listFresh) {
          // R4-1: the reconnect's refresh failed (or has not landed): try the
          // list once more after a short delay rather than hold forever.
          if (!reconnectHold.followUpScheduled) {
            reconnectHold.followUpScheduled = true;
            clearReconnectFollowUp();
            reconnectFollowUpTimerRef.current = setTimeout(() => {
              reconnectFollowUpTimerRef.current = null;
              if (reconnectHoldRef.current === reconnectHold) void workspacesStore.refresh();
            }, RECONNECT_HOLD_FOLLOW_UP_MS);
          }
          return;
        }
        releaseReconnectHold();
        if (openDocRowAvailability === "available") {
          // Re-read a 404 the old view of the row let through; retry() flips
          // the store to loading synchronously, so no render sees it as gone.
          if (openDocPhase === "not_found") void docReadStore.retry();
          setReconnectHoldTick((t) => t + 1);
          return;
        }
        // Still attaching (or unavailable): hand off to the attach hold below.
        setReadBeforeAttachKey(selectedDocKey);
        return;
      }
    }
    if (openDocRowAvailability !== "available") {
      setReadBeforeAttachKey(selectedDocKey);
      return;
    }
    if (readBeforeAttachKey !== selectedDocKey) return;
    // The row is available now. A read still in flight was issued before it
    // was: wait for its outcome rather than trusting it.
    if (openDocPhase === "in_flight") return;
    // retry() re-opens the failed ws/path and flips the store to loading
    // synchronously, so the render that drops the hold no longer sees the
    // stale not_found.
    if (openDocPhase === "not_found") void docReadStore.retry();
    setReadBeforeAttachKey(null);
  }, [
    selectedDocKey,
    openDocRowAvailability,
    openDocPhase,
    readBeforeAttachKey,
    docReadStore,
    goneLatched,
    workspacesState,
    workspacesStore,
    reconnectHoldTick,
    releaseReconnectHold,
    clearReconnectFollowUp,
  ]);

  useEffect(() => {
    if (activeWs === null) return;
    eventSubscriptionStore.setActiveWorkspace(activeWs);
  }, [activeWs]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const docStores: OpenDocRefreshStores = {
      docRead: docReadStore,
      docSave: docSaveStore,
      remoteUpdate: remoteUpdateStore,
    };
    eventSubscriptionStore.onEvent((event: WorkspaceScopedDaemonEvent) => {
      const ws = event.ws;

      if (event.type === "workspace.paths.changed") {
        // Issue #450: a document was added, removed or renamed in this
        // workspace — on disk, by another client, or by a pull. The listing
        // is the only thing that learns about a brand-new path;
        // file.changed below only ever refreshes the open document.
        treeRelist.schedule(ws);
        // Issue #506: the cached @-mention marker sweep is now stale; the
        // next doc open re-sweeps (marking never fetches by itself).
        invalidateWorkspaceMarkerSweep(props.request, ws);
        return;
      }

      if (event.type === "workspace.file.changed") {
        // JSON doc support: fan EVERY file-changed event out to the data
        // bridge before any of the open-document gates below — a dashboard
        // reads .json files it does not have open, so the interesting events
        // are precisely the ones the deferral/silent-refresh paths return
        // early on. The bus itself filters to .json paths.
        notifyJsonFileChanged(ws, event.path);
        invalidateWorkspaceMarkerSweep(props.request, ws); // issue #506
        openDocRefresh.schedule(ws, event.path, event.versionId);
        return;
      }
    });

    eventSubscriptionStore.onReconnect(() => {
      handleShellReconnect({
        ...docStores,
        // R3-1: count the reconnect's own re-read of the held document, so the
        // hold outlasts a 404 the pre-restart daemon view could still deliver.
        docRead: {
          getState: () => docReadStore.getState(),
          silentRefresh: (ws, path) => {
            const hold = reconnectHoldRef.current;
            const counted = hold !== null && hold.key === JSON.stringify([ws, path]) ? hold : null;
            if (counted !== null) counted.pendingReads += 1;
            return docReadStore.silentRefresh(ws, path).finally(() => {
              if (counted === null) return;
              counted.pendingReads -= 1;
              const settled = docReadStore.getState();
              if (settled.status === "loaded" && settled.ws === ws && settled.path === path) {
                counted.settledLoaded = true;
              }
              setReconnectHoldTick((t) => t + 1);
            });
          },
        },
        holdOpenDocForReread: (ws, path) => {
          clearReconnectFollowUp();
          reconnectHoldRef.current = {
            key: JSON.stringify([ws, path]),
            armedGeneration: workspacesStore.getFetchGeneration(),
            pendingReads: 0,
            settledLoaded: false,
            followUpScheduled: false,
          };
          setReconnectHoldTick((t) => t + 1);
        },
        refreshWorkspaces: () => void workspacesStore.refresh(),
        activeWs: activeWsRef.current,
        scheduleRelist: (ws) => treeRelist.schedule(ws),
        invalidateMarkerSweep: (ws) => invalidateWorkspaceMarkerSweep(props.request, ws),
      });
    });

    eventSubscriptionStore.start();
    return () => {
      eventSubscriptionStore.stop();
      treeRelist.cancel();
      openDocRefresh.cancel();
    };
  }, [eventSubscriptionStore]); // eslint-disable-line react-hooks/exhaustive-deps

  // Issue #450, belt and braces: the socket is a hint, not the truth — it can
  // be reconnecting, or the host too old to send `workspace.paths.changed`.
  // The moment someone comes back to the window (typically from the terminal
  // where they just wrote a file) is exactly when a stale tree is noticed, so
  // re-list then too. Debounced with the event path, and a re-list that finds
  // nothing new leaves the tree's state untouched.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const relistActive = (): void => {
      const ws = activeWsRef.current;
      if (ws !== null) treeRelist.schedule(ws);
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") relistActive();
    };
    window.addEventListener("focus", relistActive);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", relistActive);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [treeRelist]);

  const activeWsRef = useRef<string | null>(activeWs);
  activeWsRef.current = activeWs;

  // ---------------------------------------------------------------------------
  // Boot-time ?openWs handling
  // ---------------------------------------------------------------------------

  const openWsHintRef = useRef<string | null>(
    readOpenWsParam(typeof window !== "undefined" ? window.location.search : "")
  );

  // Section deep-link: parsed once from the initial URL. When present
  // (`?openWs=&doc=#section`), the doc-navigating effect below handles
  // selecting the workspace and opening the document instead — see that
  // effect for why this one skips stripping the params in that case.
  const initialDeepLinkParse = parseDeepLink(
    typeof window !== "undefined" ? window.location.href : ""
  );
  const deepLinkHintRef = useRef<DeepLink | null>(
    initialDeepLinkParse.ok ? initialDeepLinkParse.value : null
  );
  // Directory deep-link (`?openWs=&dir=`): parsed once from the initial URL.
  // A URL carrying BOTH `doc` and `dir` is a document link — the document
  // effect owns that boot and this hint is dropped, so exactly one effect
  // selects the workspace and emits web.workspace.auto_open.
  const initialDirDeepLinkParse = parseDirDeepLink(
    typeof window !== "undefined" ? window.location.href : ""
  );
  const dirDeepLinkHintRef = useRef<DirDeepLink | null>(
    initialDirDeepLinkParse.ok && !initialDeepLinkParse.ok ? initialDirDeepLinkParse.value : null
  );

  /**
   * #313 site (a): the document a boot deep link is still trying to open, or
   * null once it has LANDED OR BEEN REFUSED. The address sync below holds
   * entirely while this is non-null and `selectedDoc` is not yet it.
   *
   * The TARGET, not merely "was there a hint": `deepLinkHintRef` is nulled at
   * the TOP of the consuming effect below, while its `setNavStack` lands only
   * on the next render — so a hint-shaped guard releases exactly one render
   * early, the sync runs against a stale `selectedDoc === null`, and the
   * clear-the-address arm strips the very params that render was about to
   * consume. Holding until `selectedDoc` IS the target closes that window,
   * and closes the grant fallback's `await` with it: a ref outlives the
   * async continuation that a local variable would not.
   *
   * First render captures it; later renders re-evaluate this expression and
   * `useRef` discards the result, which is why it reads the ref rather than
   * the parse.
   */
  const bootLinkTargetRef = useRef<{ ws: string; docPath: string } | null>(
    deepLinkHintRef.current !== null
      ? { ws: deepLinkHintRef.current.ws, docPath: deepLinkHintRef.current.docPath }
      : null
  );

  /**
   * Issue #468: the workspace a plain `?openWs=<ws>` (Home) boot selected, or
   * null once `selectedWs` has become it. Same shape as `bootLinkTargetRef`
   * and for the same reason: the address sync must hold on the OUTCOME state,
   * never on the consumed hint, or it releases one render early and strips
   * the Home address the boot is keeping.
   */
  const bootHomeTargetRef = useRef<string | null>(null);

  useEffect(() => {
    if (openWsHintRef.current === null) return;
    if (workspacesState.status !== "loaded") return;
    // A `doc` param means the deep-link effect below owns this boot (it
    // selects the workspace, opens the doc, and stashes the section fragment)
    // — without this early return BOTH effects would fire on the same boot,
    // double-selecting the workspace and double-emitting
    // web.workspace.auto_open{selected}. Clear the openWs hint on the way out
    // so a later workspacesState re-emit can't re-fire this effect and yank
    // the sidebar back to the deep-link's workspace.
    // The directory effect owns its boot the same way (it selects the
    // workspace, warms the docs store, and expands the folder chain).
    if (deepLinkHintRef.current !== null || dirDeepLinkHintRef.current !== null) {
      openWsHintRef.current = null;
      return;
    }

    const hint = openWsHintRef.current;
    openWsHintRef.current = null;

    const found = workspacesState.workspaces.some((w) => w.ws === hint);

    if (found) {
      // Select the workspace so the Files pane is populated on boot.
      setSelectedWs(hint);
      // Pre-warm the docs store so the Files tree renders immediately.
      treeStore.ensureWorkspace(hint);
      props.telemetry?.emit("web.workspace.auto_open", { outcome: "selected" });
      // Issue #468: a plain `?openWs=` is the workspace HOME address now, not
      // a boot-only hint — it stays in the address bar so Home can be
      // bookmarked, shared and reloaded in place. The address sync below holds
      // until `selectedWs` IS this workspace (the outcome, not the hint: the
      // setSelectedWs above lands only on the next render, and a sync running
      // against the stale null would strip the very param this boot keeps).
      bootHomeTargetRef.current = hint;
      return;
    }
    props.telemetry?.emit("web.workspace.auto_open", { outcome: "not_found" });

    if (typeof window !== "undefined") {
      // An UNKNOWN workspace's plain `?openWs=` names nothing, so it comes off.
      // Section and directory deep-links keep their params (and `openWs`) in
      // the address bar so the URL stays shareable — only strip when this is
      // a plain ?openWs=-only boot (no doc/dir param, so neither deep-link
      // effect will run).
      const params = new URLSearchParams(window.location.search);
      const hasDocParam = params.has("doc");
      const hasDirParam = params.has("dir");
      if (!hasDocParam && !hasDirParam) {
        history.replaceState(null, "", stripOpenWsParam(window.location.href));
      }
    }
  }, [workspacesState]); // eslint-disable-line react-hooks/exhaustive-deps


  useEffect(() => {
    const link = deepLinkHintRef.current;
    if (link === null) return;
    if (workspacesState.status !== "loaded") return;

    deepLinkHintRef.current = null;

    const found = workspacesState.workspaces.some((w) => w.ws === link.ws);
    if (!found) {
      // Plan §1.9: a workspace-membership miss is NOT the end of the road any
      // more. A grantee's own workspace list will never contain the OWNER's
      // workspace, so rejecting here made every shared link look broken to
      // exactly the person it was sent to. Attempt the open and let the
      // server authorize it against the share grant — it is the only party
      // that can tell "you have a grant on this" from "no such thing".
      //
      // Standalone on purpose: no setSelectedWs, no treeStore.ensureWorkspace.
      // The caller has access to ONE document, not to the workspace, so a
      // Files tree here would either 404 or advertise siblings they can't open.
      void (async () => {
        await docReadStore.open(link.ws, link.docPath);
        const result = docReadStore.getState();
        // Only a genuine denial gets the "no access / doesn't exist" notice.
        // A transport failure or a 5xx is a DIFFERENT story — telling someone
        // they lack access because the server hiccuped is a lie, so those
        // fall through to DocumentView's own error view, which offers retry.
        const denied =
          result.status === "failed" &&
          result.failure.kind === "envelope" &&
          result.failure.envelope.code === "not_found";
        if (denied) {
          // #313 site (a): the boot link is SETTLED — refused. Releasing the
          // address sync's hold is what lets a refused link's params come off;
          // `deepLinkWsNotFound` is one of that effect's dependencies, so the
          // state write below is also what re-runs it.
          bootLinkTargetRef.current = null;
          props.telemetry?.emit("web.workspace.auto_open", { outcome: "not_found" });
          setDeepLinkWsNotFound(true);
          return;
        }
        setGrantFallbackDoc({ ws: link.ws, path: link.docPath });
        setAtHome(false);
        setNav(navReset({ ws: link.ws, path: link.docPath }));
        // The marker must survive the GRANT FALLBACK too: a "review my
        // comment" link sent to a grantee lands here, not in the registered
        // arm below, and dropping it here would open the document and reveal
        // nothing.
        stashRevealTarget(link);
        // The non-denial arm is NOT automatically a success. A transport
        // failure or a 5xx also lands here (deliberately — DocumentView
        // renders its own retryable error view, which is why the navigation
        // above still happens), and reporting those as `selected` made the
        // metric claim an open the grantee never got.
        props.telemetry?.emit("web.workspace.auto_open", {
          outcome: result.status === "failed" ? "error" : "selected",
        });
      })();
      return;
    }

    setSelectedWs(link.ws);
    treeStore.ensureWorkspace(link.ws);
    setAtHome(false);
    setNav(navReset({ ws: link.ws, path: link.docPath }));
    loadDoc(link.ws, link.docPath);
    stashRevealTarget(link);
    props.telemetry?.emit("web.workspace.auto_open", { outcome: "selected" });
  }, [workspacesState]); // eslint-disable-line react-hooks/exhaustive-deps

  // Directory deep-link (`?openWs=&dir=`): select the workspace and expand the
  // Files tree down to the linked folder.
  useEffect(() => {
    const link = dirDeepLinkHintRef.current;
    if (link === null) return;
    if (workspacesState.status !== "loaded") return;

    dirDeepLinkHintRef.current = null;

    const found = workspacesState.workspaces.some((w) => w.ws === link.ws);
    if (!found) {
      // No grant fallback for directories, unlike the document case: a single
      // document is grant-authorizable, a folder tree is not — rendering one
      // would advertise siblings the caller can't open (see the doc effect).
      props.telemetry?.emit("web.workspace.auto_open", { outcome: "not_found" });
      setDeepLinkWsNotFound(true);
      return;
    }

    setSelectedWs(link.ws);
    treeStore.ensureWorkspace(link.ws);
    // "Expand to the directory" is meaningless behind a collapsed pane, and
    // either region may have been collapsed by a prior render in this session.
    // #759 T11: docks when it fits (or nothing is measured), else overlays.
    forceOpenFiles();
    // Seeded unconditionally: folder nodes are DERIVED from the doc list, so
    // the target may not exist yet (docs still loading) or at all (a directory
    // holding no synced .md/.html). Adding the keys is a pure string-set
    // write — it costs nothing when there's no match, and takes effect the
    // moment matching docs arrive. Deliberately no "directory not found"
    // notice: distinguishing empty from absent would mean waiting on the
    // docs store and would report not-found for every slow load.
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const key of folderDisclosureKeys(link.ws, link.dirPath)) next.add(key);
      return next;
    });
    props.telemetry?.emit("web.workspace.auto_open", { outcome: "selected" });
  }, [workspacesState]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Issue #447: a plain `/` boot prefers the newest browser-local recent that
   * is still eligible in the loaded list. With no eligible recent, desktop
   * retains its exactly-one-workspace fallback; phone retains its first-row
   * fallback. This decision runs on boot, once:
   *   - A boot link owns its own boot. Any `?openWs=` / `?doc=` / `?dir=` hint
   *     at mount settles this as "not ours" — including an unknown `?openWs=`
   *     and the grant fallback, whose workspace is by definition NOT the one
   *     listed: selecting that one would land the shell in exactly the hybrid
   *     state the DocumentView mount site warns about.
   *   - An `attaching` row waits — it is not openable by hand either
   *     (workspace-list.tsx), and the store re-polls while one attaches — and
   *     `unavailable` settles as "don't open".
   *   - Anything the person did first (a selection, a document, the grant
   *     view) settles it too.
   * Once settled it never fires again: unregistering or deselecting later must
   * not re-open whatever row is left, and a second workspace appearing later
   * changes nothing. A component ref is enough for the latch — the effect is
   * idempotent (a StrictMode re-run finds it settled and does nothing).
   *
   * The Home address follows from the #468 sync below (`?openWs=<ws>`, via
   * replaceState), exactly as for a hand-picked workspace.
   */
  // Lazy so the address is parsed once, on the first render, while every
  // hint ref still holds what the boot delivered.
  const [bootOwnedByLink] = useState<boolean>(
    () =>
      openWsHintRef.current !== null ||
      deepLinkHintRef.current !== null ||
      dirDeepLinkHintRef.current !== null
  );
  const [bootRecentWorkspaces] = useState(() => readRecentWorkspaces());
  const soleWorkspaceAutoOpenSettledRef = useRef<boolean>(bootOwnedByLink);
  useEffect(() => {
    if (soleWorkspaceAutoOpenSettledRef.current) return;
    if (workspacesState.status !== "loaded") return;
    if (selectedWs !== null || selectedDoc !== null || grantFallbackDoc !== null) {
      soleWorkspaceAutoOpenSettledRef.current = true;
      return;
    }
    const decision = chooseWorkspaceOnBoot(
      workspacesState.workspaces,
      bootRecentWorkspaces,
      "desktop-sole"
    );
    if (decision.kind === "wait") return;
    soleWorkspaceAutoOpenSettledRef.current = true;
    if (decision.kind === "none") return;
    setSelectedWs(decision.ws);
    treeStore.ensureWorkspace(decision.ws);
    // safeEmit: a throwing exporter must not take the boot down with it.
    safeEmit(props.telemetry, "web.workspace.auto_open", {
      outcome: decision.reason === "recent" ? "selected" : "sole",
    });
  }, [workspacesState, selectedWs, selectedDoc, grantFallbackDoc, bootRecentWorkspaces]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * #313 D3: THE ADDRESS BAR MIRRORS THE OPEN DOCUMENT.
   *
   * While a document is open the URL carries its durable
   * `?openWs=&doc=[#section]` address — however it was reached: the Files
   * tree, a link in a document, the palette, a boot deep link — so a reload,
   * a session restore or a Cmd-R lands back on the document the tab is NAMED
   * after (D1 is what makes the old behaviour, "the address keeps whatever the
   * tab booted with", a lie rather than merely a curiosity). While none is
   * open the two params come off. The mapping itself is the pure
   * `addressForDoc`, shared byte-for-byte with the mobile shell's own sync
   * (issue #133) rather than re-derived here.
   *
   * `replaceState` ONLY — never pushState, never popstate. `navStack` plus the
   * document toolbar's "Back" button IS this app's navigator; a history entry
   * per document would hand Back to the browser as a second, conflicting one
   * over the same stack. The write is wrapped because jsdom and embedded
   * webviews disagree about the History API, and URL sync is a convenience
   * that must never throw the shell.
   *
   * DECLARED AFTER ALL FOUR BOOT EFFECTS (the three link effects and #447's
   * sole-workspace open), and that order is the precedence:
   * the `?openWs`-only strip owns the plain-workspace boot (site b) and this
   * effect owns everything after it. Effects in one commit run in declaration
   * order, so on the commit where the workspace list lands the strip has
   * already consumed its hint and written its URL before this runs — and the
   * `openWsHintRef` guard below means this effect cannot get there first even
   * on an earlier commit. The two never write the same URL twice.
   *
   * The dependency list is deliberately wider than what the body reads:
   * `workspacesState`, `deepLinkWsNotFound` and `grantFallbackDoc` are the
   * state writes that SETTLE a boot link (followed, refused, or authorized by
   * a share grant). The settle itself is a ref mutation, which re-renders
   * nothing, so without them a refused link's params would never come off.
   */
  useEffect(() => {
    if (typeof window === "undefined") return;

    // SITE (b). The plain `?openWs=` boot belongs to the strip effect above
    // until it has consumed its hint; it nulls the ref synchronously, so by
    // the time this runs in that same commit an unknown workspace's param is
    // already stripped, and a known one's is held by `bootHomeTargetRef`.
    if (openWsHintRef.current !== null) return;

    // Issue #468: a Home boot kept its `?openWs=`; hold until the workspace it
    // named IS the selected one, then release for good.
    const bootHome = bootHomeTargetRef.current;
    if (bootHome !== null) {
      if (activeWs !== bootHome) return;
      bootHomeTargetRef.current = null;
    }

    // SITE (a), and the reason this effect is the risky half of #313: a boot
    // `?marker=`/`#section` link's params must not be written away before the
    // reveal pipeline has them. Hold until the link's document IS the open one
    // (sites a and c — the registered arm and the grant fallback land the same
    // way) or until a refusal released the hold. A link whose workspace list
    // never loads holds forever, on purpose: "strip when no document ended up
    // open" is an OUTCOME, not a transient default, and the URL is the only
    // copy of what the user tapped.
    const booting = bootLinkTargetRef.current;
    if (booting !== null) {
      if (
        selectedDoc === null ||
        selectedDoc.ws !== booting.ws ||
        selectedDoc.path !== booting.docPath
      ) {
        return;
      }
      bootLinkTargetRef.current = null;
    }

    try {
      const href = window.location.href;

      // SITE (e). A `?openWs=&dir=` link names a FOLDER, and the clear-arm
      // below deletes `openWs` along with `doc` — which would leave `?dir=`
      // alone in the address, a link that no longer resolves to anything
      // (`parseDirDeepLink` needs both). A directory link is a legitimate
      // address for "a workspace, no document open", so while none is open it
      // is left exactly as the boot delivered it. Opening a document then
      // mints over it, and `addressForDoc`'s stale-companion sweep drops the
      // now-unrelated `dir` on the way.
      //
      // `!has("doc")` is what keeps that hold TRANSIENT. A link may carry both
      // params — `parseDeepLink` lets `doc` win and the document effect owns
      // the boot — and the mint that follows PRESERVES `dir` (the sweep keeps
      // a companion whose address still names the open document). Without the
      // `doc` check the guard would then be permanently true, so closing that
      // document would strand `?openWs=&doc=` in the address forever, pointing
      // at a document no longer open. A `dir` that arrived alongside a `doc`
      // is not a "no document open" address; only a `dir` on its own is.
      //
      // Issue #468: and only while that folder link names the workspace that
      // is actually selected — switching to another workspace's Home must not
      // leave the first one's folder link in the address.
      const bootParams = new URL(href).searchParams;
      if (
        selectedDoc === null &&
        bootParams.has("dir") &&
        !bootParams.has("doc") &&
        (activeWs === null || bootParams.get("openWs") === activeWs)
      ) {
        return;
      }

      // Issue #602: the open document is gone (its read answered not_found).
      // Its `?doc=` comes off so a reload lands on the workspace, not on the
      // same dead end; the moved-or-deleted view stays on screen until the
      // user leaves it. After both boot holds above, so a boot link's params
      // are only dropped once that link's document IS the one that failed.
      if (openDocGone) {
        const next = activeWs !== null ? addressForHome(href, activeWs) : addressForDoc(href, null, null);
        if (next !== href) window.history.replaceState(null, "", next);
        return;
      }

      // Issue #468: the workspace HOME has an address — `?openWs=<ws>` — so it
      // can be bookmarked, shared and reloaded in place. `landingOnScreen` is
      // the same condition ShellBody renders Home on, so the address can never
      // claim Home while something else is showing.
      if (landingOnScreen && activeWs !== null) {
        const home = addressForHome(href, activeWs);
        if (home !== href) window.history.replaceState(null, "", home);
        return;
      }

      // The fragment rides along only while the boot link that carried it
      // names THE OPEN document — the same match DocumentView's initialFragment
      // uses — so navigating to some other document never inherits a `#section`
      // that belongs to a link about a different one.
      const section =
        selectedDoc !== null &&
        bootFragment !== null &&
        bootFragment.ws === selectedDoc.ws &&
        bootFragment.path === selectedDoc.path
          ? bootFragment.fragment
          : null;

      // SITE (d) is the `null` argument: with no document open AND no Home on
      // screen (no workspace selected — unregister, a standalone grant view
      // closed) `openWs` and `doc` come back off. Closing a document back to
      // Home is the #468 arm above instead.
      const next = addressForDoc(
        href,
        selectedDoc === null ? null : { ws: selectedDoc.ws, docPath: selectedDoc.path },
        section
      );
      if (next !== href) window.history.replaceState(null, "", next);
    } catch {
      // Best-effort by design — see above.
    }
  }, [selectedDoc, bootFragment, workspacesState, deepLinkWsNotFound, grantFallbackDoc, activeWs, landingOnScreen, openDocGone]);

  // "Copy link to folder": auto-clear the confirmation (3s, matching
  // DocumentView's copyLinkMessage). The fallback URL is NOT auto-cleared —
  // it's the only copy of a link the user hasn't taken yet.
  useEffect(() => {
    if (copyFolderLinkMessage === null) return;
    const t = setTimeout(() => setCopyFolderLinkMessage(null), 3000);
    return () => clearTimeout(t);
  }, [copyFolderLinkMessage]);

  // Section deep-link: auto-clear the ws-not-found notice — mirrors
  // DocumentView's sectionNotFound banner timing.
  useEffect(() => {
    if (!deepLinkWsNotFound) return;
    const t = setTimeout(() => setDeepLinkWsNotFound(false), 6000);
    return () => clearTimeout(t);
  }, [deepLinkWsNotFound]);

  // ---------------------------------------------------------------------------
  // Handlers
  // ---------------------------------------------------------------------------

  /** "Copy link to folder": the produce side of `?openWs=&dir=`. */
  function onCopyFolderLink(ws: string, folderPath: string): void {
    if (typeof window === "undefined") return;
    // origin+pathname, NEVER location.href: the current URL may already carry
    // a `doc` param (any open document leaves one there), and
    // buildDirDeepLinkHref only SETS openWs/dir — a leftover `doc` would win
    // the boot precedence and make this "folder link" open a document.
    const base = window.location.origin + window.location.pathname;
    const href = buildDirDeepLinkHref(base, { ws, dirPath: folderPath });

    setCopyFolderLinkMessage(null);
    setCopyLinkFallback(null);

    void (async () => {
      try {
        await navigator.clipboard.writeText(href);
        setCopyFolderLinkMessage("Folder link copied");
        props.telemetry?.emit("web.deeplink.copy", { ws, outcome: "success", target: "folder" });
      } catch {
        setCopyLinkFallback({ ws, path: folderPath, url: href });
        props.telemetry?.emit("web.deeplink.copy", { ws, outcome: "fallback", target: "folder" });
      }
    })();
  }

  /**
   * #406 Phase 3 — "Copy link" on a DOCUMENT row of the Files tree.
   *
   * The leaf "⋯" menu has offered this item since the menu landed, and
   * nothing was passed to `onCopyDocLink`, so the item never rendered. The
   * link is the ordinary document deep link, minted through the one shared
   * builder (`docDeepLinkHref`) the "Open in a new tab" action and the share
   * panel already use, so there is a single link grammar.
   *
   * It emits no `web.deeplink.copy`: that event's `target` union has no
   * "document" member and `connection/telemetry.ts` is not this unit's file to
   * widen — the same call document-view.tsx's whole-document copy makes.
   */
  function onCopyDocLink(ws: string, path: string): void {
    if (typeof window === "undefined") return;
    const href = docDeepLinkHref(ws, path);

    setCopyFolderLinkMessage(null);
    setCopyLinkFallback(null);

    void (async () => {
      try {
        await navigator.clipboard.writeText(href);
        setCopyFolderLinkMessage("Document link copied");
      } catch {
        setCopyLinkFallback({ ws, path, url: href });
      }
    })();
  }

  /**
   * Issue #312: the doc-bar breadcrumb's reveal. Everything here is the shell's
   * half of the gesture, and the ORDER is load-bearing — the disclosure keys
   * must land in this same render so the folder row is in the tree's visible
   * list by the time the tree's post-render effect looks for it.
   *
   * Deliberately NOT onSelectWs: that clears the navigation stack when the
   * workspace changes, and this gesture must leave the open document exactly
   * as it is (D2 — reveal, never navigate). Nothing here touches navStack, the
   * editor buffer or the mode, so the WEB-019 force-save boundary never fires.
   */
  function onRevealFolder(ws: string, folderPath: string): void {
    // The open document's workspace may not be the selected one — LINK-NAV can
    // navigate across workspaces — so select it and make sure its docs store
    // exists before anything expects rows from it.
    setSelectedWs(ws);
    treeStore.ensureWorkspace(ws);
    // "Expand to the directory" is meaningless behind a collapsed pane.
    // #759 T11: docks when it fits (or nothing is measured), else overlays.
    forceOpenFiles();
    // The folder AND every ancestor: a collapsed ancestor keeps the subtree out
    // of the DOM entirely, so the target row would never exist to reveal.
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const key of folderDisclosureKeys(ws, folderPath)) next.add(key);
      return next;
    });
    revealNonceRef.current += 1;
    setRevealFolder({ ws, path: folderPath, nonce: revealNonceRef.current });
    // Tags carry the opaque ws id and the discriminant only — NEVER the folder
    // path or name (telemetry.ts / doc-tree.ts both state the rule).
    props.telemetry?.emit("web.tree.expand", { ws, event: "reveal" });
  }

  /**
   * The tree has finished with a reveal request — served it, or given up on it.
   * Disarming it HERE is what keeps it from being replayed: the Files pane is
   * mounted conditionally, so a collapse/re-expand builds a fresh tree, and a
   * request still standing would be served again with no gesture behind it,
   * yanking focus off whatever the user was on (issue #312 review).
   *
   * Guarded on the nonce so a reveal pressed WHILE an older one was being
   * retired is not cleared by the older one's report.
   */
  function onRevealConsumed(nonce: number): void {
    setRevealFolder((prev) => (prev !== null && prev.nonce === nonce ? null : prev));
  }

  /**
   * D5's "abandon" row: a reveal that has NOT been served yet is given up on
   * when the user moves to another workspace.
   *
   * This has to live in the shell, and it cannot be left to the tree. The
   * tree's first guard (`revealFolder.ws !== ws`) is a WAIT path with no
   * report — correctly so, since a tree showing workspace B has no business
   * retiring a request against workspace A. But nothing else was clearing it
   * either, so an un-served request survived the round trip and was served on
   * RETURN to that workspace, pulling focus into the tree with no gesture
   * behind it: the same harm the consume callback exists to prevent, reached
   * through a different door.
   *
   * Keyed on `selectedWs` rather than on the individual navigation handlers so
   * every present and future setter of it is covered. `onRevealFolder` selects
   * the workspace and arms the request in one batch, so this never races it.
   */
  useEffect(() => {
    setRevealFolder((prev) => (prev !== null && prev.ws !== selectedWs ? null : prev));
    // The manual-copy strip belongs to one workspace's row; a switch retires it.
    setCopyLinkFallback((prev) => (prev !== null && prev.ws !== selectedWs ? null : prev));
  }, [selectedWs]);

  // However a document was opened (search, a link, Back), its row is on screen.
  const openDocPath = selectedDoc?.path ?? null;
  const openDocWs = selectedDoc?.ws ?? null;
  useEffect(() => {
    if (openDocPath !== null && openDocWs !== null) openFolders(openDocWs, [folderOf(openDocPath)]);
  }, [openDocWs, openDocPath, openFolders]);

  function onCollapseAllFolders(): void {
    const prefix = `${selectedWs}::folder::`;
    setExpanded((prev) => new Set([...prev].filter((key) => !key.startsWith(prefix))));
  }

  function onToggle(key: string): void {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  // Settings covers only the body, so the header (palette, workspace picker,
  // notifications, Back / Forward) still works while it is open. Every
  // navigation started there leaves Settings, or what it opened would sit
  // hidden underneath. Called from the user's navigation entry points only —
  // never from loadDoc or the address sync, which the boot deep link also
  // runs, so a reload of `?openWs=…&settings=…` keeps Settings open.
  function leaveSettings(): void {
    if (readSettingsRoute() !== null) writeSettingsRoute(null, true);
  }

  // Workspace single-select: switches the Files pane; clears doc nav when
  // switching to a different workspace so stale doc is not shown.
  function onSelectWs(ws: string): void {
    soleWorkspaceAutoOpenSettledRef.current = true;
    const nonce = ++workspaceSelectionNonceRef.current;
    const select = (): void => {
      leaveSettings();
      // Leaving the standalone grant view: picking a workspace from the rail
      // is only possible for one this caller is actually a member of.
      setGrantFallbackDoc(null);
      setSelectedWs(ws);
      // #883: a workspace change is one of the two resets (D6) — the trail
      // never spans workspaces. Same workspace keeps it, and keeps Home.
      const top = navCurrent(navRef.current);
      if (top !== null && top.ws !== ws) {
        const fresh = navReset(null);
        navRef.current = fresh;
        atHomeRef.current = false;
        setNav(fresh);
        setAtHome(false);
      }
    };
    if (selectedDoc === null || selectedDoc.ws === ws || safeLeaveDocRef.current === null) {
      select();
      return;
    }
    void safeLeaveDocRef.current().then((safe) => {
      if (safe && nonce === workspaceSelectionNonceRef.current) select();
    });
  }

  function loadDoc(ws: string, path: string): void {
    // Epic #406: the palette's "Recent documents" lane. Recorded HERE, at the
    // one funnel every open passes through — the tree (onOpenDoc), a link
    // (onNavigateDoc), Back (goBack) and the boot deep link all call loadDoc,
    // and recording at any of those sites alone would miss the others. Never
    // throws; a browser with no usable storage simply has no recents.
    rememberRecentDoc(ws, path, Date.now());
    // WEB-019: flush + save the doc being left BEFORE tearing down its save
    // state, binding the edit to the leaving doc's ws/path/base. The PUT is
    // dispatched here (durable); its UI result is dropped by the save-store's
    // generation guard once we rebind to the new doc.
    beforeLeaveDocRef.current?.();
    docSaveStore.reset();
    docHistoryStore.reset();
    markerOpStore.reset();
    approvalOpStore.reset();
    signoffRequestOpStore.reset();
    // #141: binary-format docs load through the opaque shell's own store —
    // docReadStore.open (which demands string content) is never called for
    // them (INV-1). Same descriptor predicate as the mount-site branch.
    if (formatDescriptorForPath(path)?.encoding === "binary") {
      // DocumentView is about to unmount; its registered flush belongs to the
      // doc just flushed above. Clear it so the NEXT loadDoc can't replay a
      // flush for an unmounted editor — a fresh DocumentView re-registers on
      // mount.
      beforeLeaveDocRef.current = null;
      void opaqueDocStore.open(ws, path);
      return;
    }
    void docReadStore.open(ws, path);
  }

  // Tree-open: select the workspace, push onto the trail (#883 D6 — a tree
  // open no longer starts a fresh root, so Back returns to the previous doc),
  // load the doc.
  function onOpenDoc(ws: string, path: string): void {
    leaveSettings();
    // Same reasoning as onSelectWs: the Files tree only lists workspaces this
    // caller is a member of, so opening from it exits the standalone view.
    setGrantFallbackDoc(null);
    setSelectedWs(ws);
    setAtHome(false);
    // A tree open into ANOTHER workspace (Shared with me) is a workspace
    // change — the one reset D6 keeps, so Back never crosses workspaces
    // behind the selected one's back.
    setNav((prev) => {
      const top = navCurrent(prev);
      return top !== null && top.ws !== ws ? navReset({ ws, path }) : navPushEntry(prev, { ws, path });
    });
    loadDoc(ws, path);
  }

  // Issue #246: back to the workspace landing page. #406 Phase 3 renamed the
  // button that calls this from "Map" to "Home" — the landing is one page plus
  // a secondary Workspace map view (#773), so "Map" named a view, not a
  // destination — and Home returns to whichever of the two was last shown. The
  // handler is unchanged: flush the open document's pending edit first
  // (WEB-019), the way loadDoc does, then clear the nav stack; the next
  // loadDoc resets the doc stores.
  function onGoHome(): void {
    leaveSettings();
    if (selectedDoc === null) return;
    beforeLeaveDocRef.current?.();
    beforeLeaveDocRef.current = null;
    setGrantFallbackDoc(null);
    // #883 D6: Home keeps the trail — it only hides the document, so Back
    // from Home reopens it.
    setAtHome(true);
  }

  // storage#90: re-issue the workspace listing. workspace.file.changed reaches
  // the JSON bridge, the remote-update banner and the open doc, never this
  // list; issue #450's `workspace.paths.changed` does re-list it, but only
  // after a debounce and only over a live socket — so a create still does
  // this itself rather than leave the document the user just made rowless.
  function refreshWorkspaceDocs(ws: string): void {
    const store = treeStore.getWorkspace(ws);
    // Never expanded this session: ensureWorkspace's own first open() IS the
    // fetch, so creating the store here is the refresh (and re-opening on top
    // of it would just double the GET).
    if (store === undefined) {
      treeStore.ensureWorkspace(ws);
      return;
    }
    void store.open(ws);
  }

  /**
   * A document was created (storage#90). It already exists on the server, so
   * this is a plain open — no untitled buffer, nothing to save first.
   *
   * The mode is carried through doc-mode-memory rather than a new initial-mode
   * prop: DocumentView seeds every open from that map already, so this needs
   * no plumbing, and "the mode this document was last left in" is exactly what
   * a create-then-open expresses. Markdown lands in Editing; HTML and JSON
   * land in Code, the only surface either format can be written from.
   */
  function onDocCreated(created: NewDocumentCreated, focus: "body" | "title" = "body"): void {
    refreshWorkspaceDocs(created.ws);
    // A document created into a folder that isn't already open has no visible
    // row: folders default to collapsed, and a collapsed ancestor keeps the
    // whole subtree out of the DOM. Same seeding the `?dir=` deep link does,
    // pane included — a collapsed Files pane hides the row just as well.
    const slash = created.path.lastIndexOf("/");
    if (slash !== -1) {
      // #759 T11: docks when it fits (or nothing is measured), else overlays.
      forceOpenFiles();
      const keys = folderDisclosureKeys(created.ws, created.path.slice(0, slash));
      setExpanded((prev) => {
        const next = new Set(prev);
        for (const key of keys) next.add(key);
        return next;
      });
    }
    rememberMode(created.ws, created.path, created.format === "markdown" ? "edit" : "code");
    // The editor takes focus once the document loads — see markNewlyCreated's
    // consume site in DocumentView. Recorded before the open so the arrival
    // effect can never run ahead of the mark.
    markNewlyCreated(created.ws, created.path, focus);
    onOpenDoc(created.ws, created.path);
  }

  function openCreateWorkspace(): void {
    setWsPickerMode("create");
    setWsPickerOpen(true);
  }

  function openImportWorkspace(): void {
    setWsPickerMode("import");
    setWsPickerOpen(true);
  }

  // The list is reloaded first: the header names the selected workspace from
  // it, so selecting an id it has never seen would leave the button blank.
  async function onWorkspaceCreated(ws: string): Promise<void> {
    await workspacesStore.load();
    onSelectWs(ws);
    setWsPickerOpen(false);
  }

  function onNavigateDoc(ws: string, path: string): void {
    // Always clears Home and loads, even when the push collapses as a
    // duplicate: from Home, reopening the trail's top is a real open.
    setAtHome(false);
    setNav((prev) => navPushEntry(prev, { ws, path }));
    loadDoc(ws, path);
  }

  // Issue #602: "Open <new name>" from the moved-or-deleted view. The dead
  // entry is REPLACED rather than pushed over, so Back never returns to it.
  function onOpenMovedDoc(ws: string, path: string): void {
    setAtHome(false);
    setNav((prev) => navReplaceCurrent(prev, { ws, path }));
    loadDoc(ws, path);
  }

  function goBack(): void {
    leaveSettings();
    const state = navRef.current;
    // From Home, Back reopens the trail's top without popping it (D6).
    if (atHomeRef.current) {
      const top = navCurrent(state);
      if (top === null) return;
      atHomeRef.current = false;
      setAtHome(false);
      loadDoc(top.ws, top.path);
      return;
    }
    const next = navGoBack(state);
    if (next === state) return;
    navRef.current = next;
    setNav(next);
    const top = navCurrent(next);
    if (top !== null) loadDoc(top.ws, top.path);
  }

  function goForward(): void {
    leaveSettings();
    const state = navRef.current;
    const next = navGoForward(state);
    if (next === state) return;
    navRef.current = next;
    atHomeRef.current = false;
    setAtHome(false);
    setNav(next);
    const top = navCurrent(next);
    if (top !== null) loadDoc(top.ws, top.path);
  }

  /** The Back trail menu: `index` is the row's index in `nav.back`. */
  function jumpTo(index: number): void {
    leaveSettings();
    const state = navRef.current;
    const next = navJumpTo(state, index);
    if (next === state) return;
    navRef.current = next;
    atHomeRef.current = false;
    setAtHome(false);
    setNav(next);
    const top = navCurrent(next);
    if (top !== null) loadDoc(top.ws, top.path);
  }

  /** From Home, Back can reopen the trail's top even with nothing below it. */
  function navBackAvailable(state: NavState, home: boolean): boolean {
    return home ? navCurrent(state) !== null : navCanGoBack(state);
  }

  const canGoBack = navBackAvailable(nav, atHome);
  const canGoForward = navCanGoForward(nav);
  const navTrailRows = navTrail(nav);


  // ---------------------------------------------------------------------------
  // SEARCH Phase B: Cmd/Ctrl-K accelerator (the Cmd/Ctrl-S precedent in
  // document-view.tsx).
  //
  // Palette semantics: Cmd-K opens from ANYWHERE — including from inside a text
  // input, which is why swallowing the key there is correct rather than rude —
  // and toggles closed when the palette itself has focus.
  //
  // It must not fire over another modal. ProtectedShell can only see the two
  // dialogs it owns (SharePanel lives inside DocumentView), so the check is
  // made against the live DOM instead: every modal in this app renders
  // role="dialog" aria-modal="true" (share-panel, the workspace picker). When
  // one is up we return WITHOUT preventDefault, so
  // the key keeps whatever meaning the browser gives it there.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent): void {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.key !== "k" && e.key !== "K") return;
      if (paletteOpen) {
        e.preventDefault();
        setPaletteOpen(false);
        return;
      }
      if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return;
      e.preventDefault();
      setPaletteQuery("");
      setPaletteOpen(true);
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [paletteOpen]);

  // ---------------------------------------------------------------------------
  // Epic #406: the rest of the keyboard.
  //
  // ONE document-level listener for both the open document's registered verbs
  // (⌘⇧M, ⌘1-3, ⌘\, ⌘⇧C — whatever the header published) and the shell's own
  // two (⌘N, ⌘⇧O). The decision itself is `dispatchShellShortcut`, which is
  // pure; this effect supplies the two facts only the DOM knows — the current
  // registration and whether another modal owns the keyboard — and does the
  // preventDefault when something ran.
  //
  // The modal test deliberately EXCLUDES the palette (`:not([data-dm-command-
  // palette])`): the palette is itself an aria-modal dialog, and a rule that
  // counted it would make every shortcut dead from the moment ⌘K opened. Every
  // OTHER modal suppresses them, unlike ⌘K above, which opens from anywhere.
  //
  // Nothing here can swallow plain typing: every shortcut carries Mod, and
  // dispatchShellShortcut returns false without one.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    function handleShortcut(e: KeyboardEvent): void {
      // #883: Alt (the trail's Alt+Arrow) reaches the dispatch too.
      if (!(e.metaKey || e.ctrlKey || e.altKey)) return;
      const blocked =
        document.querySelector(
          '[role="dialog"][aria-modal="true"]:not([data-dm-command-palette])'
        ) !== null;
      const active = document.activeElement;
      const editableFocused =
        active instanceof HTMLElement &&
        (active.isContentEditable ||
          active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.tagName === "SELECT" ||
          active.closest('[contenteditable=""], [contenteditable="true"]') !== null);
      // #883 AC 11: a trail handler is passed ONLY while the stack can move
      // that way — absent, the key keeps the browser's own meaning.
      const navState = navRef.current;
      const canBack = navBackAvailable(navState, atHomeRef.current);
      const canForward = navCanGoForward(navState);
      const ran = dispatchShellShortcut(e, {
        registration: docCommandsRef.current,
        blocked,
        editableFocused,
        handlers: {
          ...(canBack ? { navBack: goBack } : {}),
          ...(canForward ? { navForward: goForward } : {}),
          // "The folder I am in" — the open document's own, or the root.
          newDocument: () => {
            setNewDocFolder(selectedDoc === null ? "" : folderOf(selectedDoc.path));
          },
          switchWorkspace: () => {
            setWsPickerOpen(true);
          },
        },
      });
      if (ran) e.preventDefault();
    }
    document.addEventListener("keydown", handleShortcut);
    return () => document.removeEventListener("keydown", handleShortcut);
  }, [selectedDoc]);

  // ---------------------------------------------------------------------------
  // #406 Phase 2: the sweep is now the shell's, not the palette's.
  //
  // Phase 1 swept only when ⌘K opened, because the palette was the only thing
  // that read it. Three surfaces read it now — the landing's "Waiting on you",
  // its per-document open counts, and the badge on the workspace button, which
  // is on screen even inside a document — so the sweep follows the WORKSPACE.
  // One request per selection (`GET .../markers?status=open`, the same single
  // call the phone inbox makes), not one per surface: the settled decision is
  // that these three numbers come from one place and can never disagree.
  //
  // The same effect records the workspace in this browser's recents, because
  // "opened" is exactly what it observes — a switcher fed from anywhere else
  // would drift from what the shell actually did.
  // ---------------------------------------------------------------------------
  // The badge is live INSIDE a document too, not only on the landing, so the
  // sweep follows the selection rather than `landingOnScreen`: most arrivals
  // are deep links straight into a document (a ⌘K row, a "Waiting on you"
  // row, a shared link), and a badge that only appears once you happen to
  // visit the landing is a badge nobody trusts.
  //
  // It is a FULL SCAN, so it must not run twice for the same workspace. The
  // guard is the palette effect's: a sweep already loaded or in flight for
  // this `ws` is left alone, which also makes the effect safe against a
  // re-selection of the workspace already open (a chip, a deep link landing on
  // the selection the shell already made, a StrictMode double-mount).
  useEffect(() => {
    if (activeWs === null) return;
    rememberWorkspaceOpened(activeWs, Date.now());
    const state = inboxStore.getState();
    const alreadyOn =
      (state.status === "loaded" || state.status === "loading") && state.ws === activeWs;
    if (!alreadyOn) void inboxStore.open(activeWs);
  }, [activeWs, inboxStore]);

  // Re-opening the palette refreshes in place — refresh() keeps the rows on
  // screen while it re-sweeps and never blanks them to an error. Still worth
  // its own effect after the one above: the palette can be opened minutes
  // later, and its rows are the ones a person is about to act on.
  //
  // …but "in flight" is a THIRD state, and it is the common one: the effect
  // above fires `open(ws)` the instant a workspace is selected, and ⌘K a beat
  // later lands while that sweep is still loading. Falling into the `else`
  // there started a SECOND full workspace scan whose only effect was to make
  // the first one's answer arrive twice. The sweep already running is the one
  // the palette wants — there is nothing newer to ask for — so this waits for
  // it. Refresh only from `loaded`; skip while `loading`; open only when the
  // store is on another workspace (or none).
  //
  // Issue #939: the header's notifications menu is the same kind of surface —
  // opened from anywhere, listing the sweep — so it calls the same helper.
  function sweepForOpenSurface(ws: string): void {
    const state = inboxStore.getState();
    const onThisWs = (state.status === "loaded" || state.status === "loading") && state.ws === ws;
    if (state.status === "loading" && onThisWs) return;
    if (state.status === "loaded" && onThisWs) void inboxStore.refresh(ws);
    else void inboxStore.open(ws);
  }
  useEffect(() => {
    if (!paletteOpen || activeWs === null) return;
    sweepForOpenSurface(activeWs);
  }, [paletteOpen, activeWs, inboxStore]); // eslint-disable-line react-hooks/exhaustive-deps

  // A landing left open is a landing going stale: its counts are the reason
  // the page exists. There is no marker-change event to subscribe to — the
  // daemon's `workspace.file.changed` fires per open document and says nothing
  // about a marker written elsewhere — so this is a slow poll, alive ONLY
  // while the landing is the screen. Inside a document it stops: the badge
  // there can be one sweep old, and the alternative is a workspace-wide scan
  // running under someone's editor.
  //
  // Issue #448: ARRIVING on the landing is itself a reason to re-sweep. The
  // selection sweep above is the only other one, and it runs once per
  // workspace — so a question posted inside a document, followed by Home,
  // showed the pre-question "N open" beside that document (the toolbar
  // already said N+1) until the minute poll or a reload. Refresh only from
  // `loaded` on this workspace: a first arrival is the selection's own sweep,
  // still `loading`, and must not be doubled (the palette effect's rule).
  useEffect(() => {
    if (!landingOnScreen || activeWs === null) return;
    const ws = activeWs;
    const state = inboxStore.getState();
    if (state.status === "loaded" && state.ws === ws) void inboxStore.refresh(ws);
    const id = window.setInterval(() => void inboxStore.refresh(ws), LANDING_SWEEP_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [landingOnScreen, activeWs, inboxStore]);

  // Issue #448: the window coming back is when another device's work is
  // noticed — a question answered on the phone, then the laptop picked up in
  // the same minute still read "2 waiting". There is no workspace-wide
  // marker-change event to subscribe to (see the poll above), so focus and
  // `visibilitychange → visible` re-sweep, on the landing AND inside a
  // document, because the header's waiting badge is on screen in both. It is
  // a full scan, so it is throttled: bouncing between windows re-sweeps at
  // most once per FOCUS_SWEEP_MIN_INTERVAL_MS, and never on top of a sweep
  // that is still loading (refresh() is a no-op outside `loaded`).
  const lastFocusSweepRef = useRef(0);
  useEffect(() => {
    if (typeof window === "undefined" || activeWs === null) return;
    const ws = activeWs;
    const sweepOnReturn = (): void => {
      const now = Date.now();
      if (now - lastFocusSweepRef.current < FOCUS_SWEEP_MIN_INTERVAL_MS) return;
      const state = inboxStore.getState();
      if (state.status !== "loaded" || state.ws !== ws || state.refreshing) return;
      lastFocusSweepRef.current = now;
      void inboxStore.refresh(ws);
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") sweepOnReturn();
    };
    window.addEventListener("focus", sweepOnReturn);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", sweepOnReturn);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [activeWs, inboxStore]);

  /**
   * Open a document the PALETTE named — a file hit, a recent, a waiting item.
   *
   * Not `onNavigateDoc` on its own: that is the WITHIN-a-document path (a link
   * click), and it may assume the workspace is already selected and that the
   * shell is not in the grant-fallback view, because the only way to reach it
   * is from a document already on screen. The palette can be opened from
   * anywhere, including the standalone grant-fallback view — and leaving
   * `grantFallbackDoc` set there strands the shell in the hybrid state the
   * DocumentView mount site warns about (the Map trigger appears while the
   * header still reads "Open workspace", and pressing it closes the one
   * document the caller can reach). So this makes `onOpenDoc`'s two
   * corrections first.
   *
   * Re-opening the ALREADY-open document is skipped entirely: navPush no-ops
   * for it, but loadDoc would flush-save, reset the doc-scoped stores and
   * re-read — a lot of churn for a jump within the same file.
   */
  function openFromPalette(ws: string, path: string): void {
    // Before the already-open check: picking the document Settings covers
    // still has to reveal it.
    leaveSettings();
    setGrantFallbackDoc(null);
    setSelectedWs(ws);
    const alreadyOpen = selectedDoc !== null && selectedDoc.ws === ws && selectedDoc.path === path;
    if (!alreadyOpen) onNavigateDoc(ws, path);
  }

  /**
   * A palette row was chosen.
   *
   * Name hits carry no offset by contract — they open the document at the top,
   * and no `offset: 0` is synthesized to make the two paths uniform (that would
   * make every file match falsely "reveal" at the first byte). Setting a fresh
   * pendingOffset is all a within-file jump needs.
   */
  /**
   * A "Waiting on you" row was acted on — from the landing, and the same act
   * the palette's own waiting rows perform.
   *
   * The MARKER, not just the document: a row that says "asked you a question"
   * has to land ON the question, and a row offering "Review…" has to land on
   * the ask that makes the header's Review control render at all. Sharing
   * `openFromPalette` is deliberate — it is the "opened from outside a
   * document" path, with the grant-fallback and workspace-selection
   * corrections that a landing needs for exactly the same reasons.
   */
  function onOpenWaitingItem(item: Pick<InboxItem, "docPath"> & Partial<Pick<InboxItem, "marker">>): void {
    const ws = activeWs;
    if (ws === null) return;
    openFromPalette(ws, item.docPath);
    // #1166 D16: a newly shared document is opened, not jumped into.
    if (item.marker !== undefined) setMarkerJump({ ws, path: item.docPath, markerId: item.marker.id });
  }

  /** Issue #939 D4: opening the notifications menu refreshes the sweep, by
   *  the palette's rule — inside a document nothing else would for minutes. */
  function onNotificationsOpenChange(open: boolean): void {
    if (open && activeWs !== null) sweepForOpenSurface(activeWs);
  }

  function onPaletteActivate(hit: SearchHit, ws: string): void {
    setPaletteOpen(false);
    // Another workspace starts its own trail, as opening it from the tree does.
    if (ws === activeWs) openFromPalette(ws, hit.path);
    else onOpenDoc(ws, hit.path);
    setPendingOffset(hit.offset === undefined ? null : { ws, path: hit.path, offset: hit.offset });
  }

  // Header workspace button label: the selected workspace's folder name (its
  // full path is the button's tooltip). Null while nothing is selected, or
  // while the list hasn't loaded far enough to name it.
  const selectedWorkspace =
    selectedWs !== null && workspacesState.status === "loaded"
      ? (workspacesState.workspaces.find((w) => w.ws === selectedWs) ?? null)
      : null;
  // storage#90: may this caller create documents in the selected workspace?
  // The signal is WorkspaceSummary.access, and the test is `!== "shared"`,
  // NEVER `!== "owner"` — an owner-positive test would hide the affordance
  // wherever the field is absent. A shared workspace qualifies where the host
  // says the caller holds edit on every document there (#1583:
  // `workspaceCapability`, a whole-workspace Edit grant) — `callerCanEdit`,
  // the one web reading of that decision.
  // `selectedWorkspace` is null through every workspace-list reload (sign-in,
  // sign-out, cloud download), so the null arm has to be explicit (it is, in
  // `callerCanEdit`): an optional-chained `?.access !== "shared"` is true
  // while loading and would flash the affordance onto a shared workspace.
  const canCreateDoc = callerCanEdit(selectedWorkspace);
  // Issue #1648: document delete. What is offered is the listing's own
  // answer for the selected workspace (`deletedFiles`): absent on a host
  // without document delete and for a caller outside the deleted-file set,
  // "view" for an auditor, "restore" for who may delete and restore. Never
  // remembered: it follows the account, the workspace and the host's switch.
  // `selectedWorkspace` is null through every list reload (see above). The
  // last answer for the SAME workspace is held across that gap, so an open
  // Deleted files dialog or an Undo does not blink out on a refresh; it is
  // dropped the moment a loaded list answers, or the workspace changes.
  const deletedFilesHeldRef = useRef<{ ws: string; authority: DeletedFilesAuthority } | null>(null);
  if (selectedWs === null) deletedFilesHeldRef.current = null;
  else if (workspacesState.status === "loaded") {
    deletedFilesHeldRef.current = { ws: selectedWs, authority: deletedFilesAuthority(selectedWorkspace) };
  } else if (deletedFilesHeldRef.current !== null && deletedFilesHeldRef.current.ws !== selectedWs) {
    deletedFilesHeldRef.current = null;
  }
  const selectedDeletedFiles = deletedFilesHeldRef.current?.authority ?? null;
  const deleteGuardRef = useRef<DocumentDeleteGuard | null>(null);
  const documentDelete = useDocumentDelete({
    request: props.request,
    ws: selectedWs,
    authority: selectedDeletedFiles,
    openDoc: selectedDoc,
    guard: deleteGuardRef,
    onDeleted: (ws, path, wasOpen) => {
      refreshWorkspaceDocs(ws);
      if (!wasOpen) return;
      // To the workspace landing page (spec §7 "After"), and WITHOUT the
      // leave-flush onGoHome runs: a deleted document must never be saved.
      beforeLeaveDocRef.current = null;
      setGrantFallbackDoc(null);
      setAtHome(true);
      // The read store still holds the deleted document as loaded. Re-read
      // it so every later arrival at this path (Back, a recent, a link)
      // finds the truth, the deleted page, and never the stale bytes.
      void docReadStore.open(ws, path);
    },
    onRestored: (ws, path, open) => {
      refreshWorkspaceDocs(ws);
      if (open) onOpenDoc(ws, path);
    },
    onOpenDeletedDoc: (ws, path) => onOpenDoc(ws, path),
  });
  // Issue #1734 (spec D5, D7): rename shares delete's guard on the open
  // document. Offered only where `canCreateDoc` (`callerCanEdit`, D3) holds.
  const documentRename = useDocumentRename({
    request: props.request,
    openDoc: selectedDoc,
    guard: deleteGuardRef,
    foldersOf: (ws) => {
      const state = treeStore.getWorkspace(ws)?.getState();
      return state?.status === "loaded" ? folderPathsOf(state.docs) : [];
    },
    onRenamed: (ws, from, to, wasOpen) => {
      renamePinnedDoc(ws, from, to);
      refreshWorkspaceDocs(ws);
      // Every Back/Forward step and the Recent lane follow the new name, so
      // none of them lands on the dead path.
      setNav((prev) => navRenamePath(prev, ws, from, to));
      renameRecentDoc(ws, from, to);
      if (!wasOpen) return;
      // The leave-flush stays armed: DocumentView stays mounted and needs it
      // for the document at its NEW path. The old path cannot be saved again
      // because the guard's `renamed` hold refuses it. The URL follows.
      onOpenMovedDoc(ws, to);
    },
  });
  // #1167 D6: only a local folder that never touched the cloud was solo, so
  // no hosted workspace is (ADR-040). One value, passed to every needs-you
  // site below (landing, document).
  const soloWorkspace = false;
  // #1167 D4: guest comments are news only to whoever owns the workspace.
  // The null arm is explicit for canCreateDoc's reason: an unknown summary
  // must not list guest rows on what turns out to be a shared workspace.
  const ownsWorkspace = selectedWorkspace !== null && selectedWorkspace.access !== "shared";
  /**
   * #1167 D7: the Updates list — ONE computation for the bell's group and the
   * landing's section, so their headings can never disagree. Same scope rule
   * as `inboxItems`: nothing until the sweep has landed for THIS workspace.
   */
  const inboxLoadedHere = inboxState.status === "loaded" && inboxState.ws === activeWs;
  const answeredSources = inboxState.status === "loaded" ? inboxState.answered : EMPTY_SOURCES;
  /**
   * THE "Waiting on you" rows, computed ONCE. The badge, the bell, the landing
   * section and the workspace button all read this one array, so no two of
   * them can disagree (notifications-menu Invariant 1).
   */
  const waitingRowsHere: readonly WaitingRow[] = useMemo(
    () => waitingRows(inboxItems),
    [inboxItems]
  );
  const waitingCount = waitingRowsHere.length;
  /** What search's "All workspaces" asks. */
  const paletteWorkspaces = useMemo(
    () =>
      workspacesState.status === "loaded"
        ? workspacesState.workspaces.map((w) => ({ ws: w.ws, name: workspaceDisplayName(w) }))
        : [],
    [workspacesState]
  );

  const updateItems: readonly UpdateItem[] = useMemo(
    () =>
      inboxLoadedHere
        ? partitionUpdates(
            {
              inbox: inboxItems,
              open: inboxSources,
              answered: answeredSources,
            },
            currentPrincipal,
            // Dedupe guest rows only against what the desktop lists: an
            // `unanswered` guest question appears nowhere else here.
            {
              now: Date.now(),
              ...(activeWs === null ? {} : { ws: activeWs }),
              ownsWorkspace,
              includeReplied: true,
              listedReasons: DESKTOP_LISTED_REASONS,
            }
          )
        : EMPTY_UPDATES,
    [inboxLoadedHere, inboxItems, inboxSources, answeredSources, currentPrincipal, ownsWorkspace, activeWs]
  );

  const selectedWorkspacePath: string | null = selectedWorkspace?.path ?? null;
  const selectedWorkspaceName: string | null =
    selectedWorkspace !== null ? workspaceDisplayName(selectedWorkspace) : null;

  // #1579/#1580: may this caller export the selected workspace? The host's
  // rule mirrored (`canExportWorkspace`); the host stays the authority.
  const canExport = canExportWorkspace(selectedWorkspace);
  function runWorkspaceExport(fromPalette = false): void {
    const ws = selectedWs;
    if (ws === null || !canExport) return;
    if (workspaceExportStatus !== null && workspaceExportStatus.ws === ws && workspaceExportStatus.busy) {
      // Already running. A palette ask takes over the reporting, so the
      // person sees progress and any refusal wherever they are.
      if (fromPalette && !workspaceExportStatus.fromPalette) {
        setWorkspaceExportStatus({ ...workspaceExportStatus, fromPalette: true });
      }
      return;
    }
    setWorkspaceExportStatus({ ws, busy: true, error: null, fromPalette });
    void downloadWorkspaceExport(props.request, ws, selectedWorkspaceName ?? "workspace").then((outcome) => {
      setWorkspaceExportStatus((prev) =>
        prev !== null && prev.ws === ws
          ? { ws, busy: false, error: outcome.ok ? null : outcome.message, fromPalette: prev.fromPalette }
          : prev
      );
    });
  }
  const workspaceExportControl: WorkspaceExportControl | undefined =
    canExport && selectedWs !== null
      ? {
          busy: workspaceExportStatus?.ws === selectedWs && workspaceExportStatus.busy,
          // A palette-started export reports in the shell notice below, which
          // shows whatever the landing is drawing; printing it here too would
          // announce the same refusal twice.
          error:
            workspaceExportStatus?.ws === selectedWs && !workspaceExportStatus.fromPalette
              ? workspaceExportStatus.error
              : null,
          onExport: () => runWorkspaceExport(),
        }
      : undefined;
  // The landing's button exists only on the root header of a loaded map. An
  // export started from the palette can run while the landing is drilled into
  // a folder, loading or failed, so its progress and any refusal are shown at
  // shell level instead (#1579).
  const paletteExportNotice =
    workspaceExportStatus !== null &&
    workspaceExportStatus.fromPalette &&
    workspaceExportStatus.ws === selectedWs &&
    (workspaceExportStatus.busy || (workspaceExportStatus.error !== null && workspaceExportStatus.error !== ""))
      ? workspaceExportStatus
      : null;

  // ---------------------------------------------------------------------------
  // Epic #406: what the palette is made of.
  //
  // Built as plain values rather than memos: they are a few dozen objects, and
  // they exist only while `paletteOpen` — the palette is mounted only then.
  //
  // EVERY row here is already gated. Nothing reaches the palette that the
  // viewer cannot run: the document's rows come from the registration the
  // header built under its own capability checks, and the shell's own rows
  // carry the same gates their header forms do (Sign out needs a session).
  // A row that would 403 is not drawn, in the palette as everywhere else.
  // ---------------------------------------------------------------------------

  /**
   * #770: a document is named by its TITLE here, as on the landing, the phone
   * inbox and the Docs list — the same item must not carry two names. The
   * title rides the listing the palette already holds (`DocListItem.title`,
   * present only when the host held a map entry), so this costs no request; a
   * missing or blank title falls back to the file name.
   */
  const paletteTitles = new Map<string, string>();
  for (const doc of paletteDocs) {
    const title = doc.title?.trim();
    if (title !== undefined && title !== "") paletteTitles.set(doc.path, title);
  }
  const paletteTitleFor = (path: string): string =>
    paletteTitles.get(path) ?? docDisplayTitle(null, path);

  /** "Waiting on you" — the same partition the phone's queue shows. Title
   *  first; the detail LEADS with the path so a long title, which takes most
   *  of the row, truncates the who-and-what rather than the path. */
  const paletteWaiting: PaletteRow[] =
    inboxState.status === "loaded" && inboxState.ws === activeWs
      ? inboxState.items.slice(0, 4).map((item) => {
          const actor = itemActor(item);
          return {
            id: `waiting:${item.id}`,
            label: paletteTitleFor(item.docPath),
            // #765: an unattributed row draws no "?" disc and names the
            // provenance subject ("Unattributed"), never "Someone".
            avatar: actor.subjectKind === "none" ? undefined : actor.initials,
            detail: `${item.docPath} · ${actor.label} ${itemAct(item)}`,
            right: formatRelativeTime(item.at, paletteNow),
            onActivate: () => {
              const ws = activeWs;
              if (ws === null) return;
              setPaletteOpen(false);
              // The marker, not just the document: an item that says "asked you
              // a question" has to land ON the question. A jump, not the boot
              // marker: the document may already be open (#939).
              openFromPalette(ws, item.docPath);
              setMarkerJump({ ws, path: item.docPath, markerId: item.marker.id });
            },
          };
        })
      : [];

  /** "Recent documents" — where this browser has just been. */
  const paletteRecentRows: PaletteRow[] = paletteRecents.map((recent) => ({
    id: `recent:${recent.path}`,
    label: paletteTitleFor(recent.path),
    icon: "doc" as const,
    detail: recent.path,
    right: formatRelativeTime(recent.at, paletteNow),
    onActivate: () => {
      const ws = activeWs;
      if (ws === null) return;
      setPaletteOpen(false);
      openFromPalette(ws, recent.path);
    },
  }));


  const paletteSections: PaletteSection[] = [];
  if (docCommands !== null) {
    paletteSections.push({
      id: "this-document",
      heading: `This document — ${docCommands.title}`,
      rows: docCommands.commands.map((command) => ({
        id: `doc:${command.id}`,
        label: command.label,
        ...(command.shortcut === undefined ? {} : { shortcut: formatShortcut(command.shortcut) }),
        onActivate: () => {
          setPaletteOpen(false);
          command.run();
        },
      })),
    });
  }
  const workspaceRows: PaletteRow[] = [];
  if (canCreateDoc) {
    workspaceRows.push({
      id: "ws:new-document",
      label: "New document",
      icon: "doc",
      shortcut: formatShortcut("Mod+N"),
      onActivate: () => {
        setPaletteOpen(false);
        setNewDocFolder(selectedDoc === null ? "" : folderOf(selectedDoc.path));
      },
    });
  }
  if (documentDelete.listOffered && selectedWs !== null) {
    workspaceRows.push({
      id: "ws:deleted-files",
      label: "Deleted files…",
      icon: "folder",
      onActivate: () => {
        setPaletteOpen(false);
        documentDelete.openDeletedFiles();
      },
    });
  }
  if (workspaceExportControl !== undefined) {
    workspaceRows.push({
      id: "ws:export",
      label: EXPORT_WORKSPACE_LABEL,
      icon: "folder",
      onActivate: () => {
        setPaletteOpen(false);
        // Its progress and any refusal render in the shell notice, whatever
        // the landing is showing.
        runWorkspaceExport(true);
      },
    });
  }
  if (hasSession) {
    workspaceRows.push({
      id: "ws:import",
      label: IMPORT_WORKSPACE_LABEL,
      icon: "folder",
      onActivate: () => {
        setPaletteOpen(false);
        openImportWorkspace();
      },
    });
  }
  workspaceRows.push({
    id: "ws:switch",
    label: "Switch workspace…",
    icon: "switch",
    shortcut: formatShortcut("Mod+Shift+O"),
    onActivate: () => {
      setPaletteOpen(false);
      setWsPickerOpen(true);
    },
  });

  if (selectedDoc !== null) {
    workspaceRows.push({
      id: "ws:go-home",
      label: "Go home",
      icon: "home",
      onActivate: () => {
        setPaletteOpen(false);
        onGoHome();
      },
    });
  }
  if (workspaceRows.length > 0) {
    paletteSections.push({ id: "workspace", heading: "Workspace", rows: workspaceRows });
  }
  // Every caller: owner gating lives inside each section.
  const settingsRow = (
    id: "members" | "agents" | "policy" | "storage",
    label: string,
    icon: PaletteRow["icon"]
  ): PaletteRow => ({
    id: `settings:${id}`,
    label,
    ...(icon === undefined ? {} : { icon }),
    onActivate: () => {
      setPaletteOpen(false);
      writeSettingsRoute(id);
    },
  });
  paletteSections.push({
    id: "settings",
    heading: "Settings",
    rows: [
      settingsRow("members", "Members", "users"),
      settingsRow("agents", "Agents and tokens", "robot"),
      settingsRow("policy", "Workspace policy", "check"),
      settingsRow("storage", "Storage", "folder"),
    ],
  });
  // The quieter lane. Matched on the workspace's NAME only — a path fragment
  // would make every workspace under the same parent folder answer at once.
  const otherWorkspaceRows: PaletteRow[] =
    workspacesState.status === "loaded"
      ? workspacesState.workspaces
          .filter((w) => w.ws !== activeWs)
          .map((w) => ({
            id: `ws-switch:${w.ws}`,
            label: workspaceDisplayName(w),
            icon: "folder" as const,
            detail: w.path,
            onActivate: () => {
              setPaletteOpen(false);
              onSelectWs(w.ws);
            },
          }))
      : [];
  if (otherWorkspaceRows.length > 0) {
    paletteSections.push({
      id: "other-workspaces",
      heading: "Other workspaces",
      quiet: true,
      rows: otherWorkspaceRows,
    });
  }
  // LAST, and only on an exact query. Cmd-K + Enter used to end the session;
  // `destructive` keeps it off the default selection even once it is visible.
  if (signedIn) {
    paletteSections.push({
      id: "session",
      heading: "Session",
      rows: [
        {
          id: "sign-out",
          label: "Sign out",
          icon: "signout",
          destructive: true,
          exactMatchOnly: true,
          onActivate: () => {
            setPaletteOpen(false);
            window.dispatchEvent(new Event("dm-palette-sign-out"));
          },
        },
      ],
    });
  }

  /**
   * The workspace button: the ONLY workspace switcher. It sits at the top of the
   * docked Files pane, because what it changes is the list under it, and in the
   * header while that pane is folded, floating or covered by Settings. One
   * element either way, so every "switch workspace" path finds the same one.
   */
  const workspaceButtonInPane = filesPresentationNow === "docked" && settingsSection === null;
  const workspaceButton = (
    <button
      ref={workspaceButtonRef}
      type="button"
      data-testid="header-workspace-trigger"
      aria-haspopup="dialog"
      aria-expanded={wsPickerOpen && wsPickerMode === "switch"}
      onClick={() => setWsPickerOpen(true)}
      title={selectedWorkspacePath ?? undefined}
      /* #406 Phase 2: the badge is aria-hidden and the count reaches
         assistive tech through an explicit label instead, so the button's
         accessible name at zero is the workspace's name alone. */
      {...(showWaitingOnWorkspaceButton && waitingCount > 0
        ? { "aria-label": `${selectedWorkspaceName ?? "Open workspace"}, ${waitingCount} waiting` }
        : {})}
      className={`flex min-w-0 items-center gap-2 rounded-lg font-semibold text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 ${
        workspaceButtonInPane
          ? "h-9 w-full px-1.5 text-[14px] hover:bg-zinc-200/60"
          : "h-8 max-w-[9rem] shrink border border-zinc-200 bg-zinc-50 px-1.5 text-[12px] hover:border-zinc-300 hover:bg-zinc-100 sm:max-w-[14rem] sm:shrink-0"
      }`}
    >
      {selectedWs !== null ? (
        <WorkspaceTile
          ws={selectedWs}
          name={selectedWorkspaceName ?? ""}
          className={workspaceButtonInPane ? "h-6 w-6" : "h-5 w-5 !text-[11px]"}
        />
      ) : null}
      <span className="min-w-0 truncate">{selectedWorkspaceName ?? "Open workspace"}</span>
      {showWaitingOnWorkspaceButton && waitingCount > 0 ? (
        <span
          aria-hidden="true"
          data-testid="header-workspace-waiting"
          className="flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-blue-600 px-1.5 text-[11px] font-bold tabular-nums text-white"
        >
          {waitingCount}
        </span>
      ) : null}
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        className={`h-3.5 w-3.5 shrink-0 text-zinc-500 ${workspaceButtonInPane ? "ml-auto" : ""}`}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="m5 6 3-3 3 3M5 10l3 3 3-3" />
      </svg>
    </button>
  );

  return (
    <main data-testid="protected-shell" className="flex h-screen flex-col overflow-hidden bg-zinc-50 text-zinc-900 focus:outline-none">
      {/* The header/body boundary is a hairline of ink (`border-divider`), like
          every other rule in the brand — "restrained borders". */}
      <header className="flex h-[60px] shrink-0 items-center gap-2 border-b border-divider bg-white px-2 sm:gap-3 sm:px-4">
        {/* The brand lockup at sm and up: height 29 is 154px wide, just over
            the kit's 150px recommended minimum, and a 60px utility bar
            carries it with room to spare. Below sm the lockup yields its width to the controls (the
            workspace button and the right cluster are what a phone-width header
            cannot afford to lose) and only the standalone symbol remains, at
            the kit's 24px minimum. Both are decorative — the sr-only text is
            the heading's accessible name. */}
        {/* #406 Phase 3: the lockup IS a Home control (shell.html's topBar —
            `<button class="brand" data-act="go-home">`). Clicking the wordmark
            to get back to the top is the web's oldest convention, and the
            board spends it rather than leaving a 154px target inert beside a
            32px icon button that does the same thing. ONE handler behind both
            — `onGoHome` — so they can never disagree about where home is.

            Gated on `selectedWs !== null` for the same reason the icon button
            is: with no workspace open there is no home to go to, and the
            answer is an inert lockup, never a disabled button (ADR-021).

            The button wraps ONLY the two logos. The `sr-only` app name stays
            a direct child of the <h1>, and the button carries its own name. */}
        <h1 className="flex shrink-0 items-center text-zinc-800">
          {selectedWs !== null ? (
            <button
              type="button"
              data-testid="header-brand-home"
              aria-label="DraftMesh home"
              /* No `title`: the icon button a few controls along already
                 carries `title="Home"`, and two identical tooltips in one
                 56px bar is one more than the row can explain. The
                 accessible name says where this goes. */
              onClick={onGoHome}
              className="flex shrink-0 items-center rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              <BrandLogo variant="mark" height={24} className="sm:hidden" />
              <BrandLogo variant="lockup" height={29} className="hidden sm:block" />
            </button>
          ) : (
            <>
              <BrandLogo variant="mark" height={24} className="sm:hidden" />
              <BrandLogo variant="lockup" height={29} className="hidden sm:block" />
            </>
          )}
          <span className="sr-only">DraftMesh</span>
        </h1>
        {/* The workspace button, here only while the Files pane is not docked. */}
        {workspaceButtonInPane ? null : workspaceButton}
        {/* #406 Phase 3: HOME. This used to be "Map", which named a view — and
            the landing is now one page with a secondary Workspace map view
            (#773; its entry sits in the landing's own header), so the header
            entry names the DESTINATION
            instead. Icon-only at 32px: the workspace button immediately to its
            left already says which workspace's home this is, and repeating the
            name here would print it twice in one row. The name the button
            carries for assistive tech does say it — "Home — DraftMesh Docs" —
            because a screen-reader user meets the button without that spatial
            relationship.

            The data-testid is DELIBERATELY still `header-map-trigger`: a
            single element carries one testid, and shell-address-sync /
            shell-tab-title select this element by that id. It is renamed in
            the same change that updates them.

            `aria-current="page"` when the landing IS what the document area
            shows, so the button also reads as a "where am I". */}
        {selectedWs !== null ? (
          <button
            type="button"
            data-testid="header-map-trigger"
            aria-current={selectedDoc === null ? "page" : undefined}
            aria-label={
              selectedWorkspaceName === null ? "Home" : `Home — ${selectedWorkspaceName}`
            }
            onClick={onGoHome}
            title="Home"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-200 bg-zinc-50 text-zinc-600 hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 aria-[current=page]:border-zinc-300 aria-[current=page]:bg-zinc-100 aria-[current=page]:text-zinc-900"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              className="h-4 w-4 shrink-0"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <path d="M2.5 7 8 2.5 13.5 7v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" strokeLinejoin="round" />
              <path d="M6.5 14V9.5h3V14" strokeLinejoin="round" />
            </svg>
          </button>
        ) : null}
        {/* Issue #939: NOTIFICATIONS — the waiting count and, pressed, the
            items behind it, so "what is waiting on me?" is answered from inside
            a document without a trip to Home. Beside Home and under the same
            gate because the count is per workspace (the sweep covers the open
            one); the right cluster is about you and this device. Present at
            zero — only its badge comes and goes. */}
        {selectedWs !== null && activeWs !== null ? (
          <NotificationsMenu
            items={inboxItems}
            rows={waitingRowsHere}
            updates={updateItems}
            status={notificationsStatus}
            ws={activeWs}
            titleFor={paletteTitleFor}
            onOpenItem={onOpenWaitingItem}
            onGoHome={onGoHome}
            onRetry={() => void inboxStore.refresh(activeWs)}
            onOpenChange={onNotificationsOpenChange}
          />
        ) : null}
        {/* Search trigger: always-visible entry to the command palette. A
            BUTTON styled as a field, not a real input — typing happens in the
            palette's own input, so focus/IME/mobile-keyboard handling lives in
            exactly one place. The kbd hint hides below sm; on touch devices
            this button IS the only way in (there is no Cmd/Ctrl-K). */}
        <div className="flex min-w-11 flex-1 justify-center">
          <button
            type="button"
            data-testid="header-search-trigger"
            onClick={() => {
              setPaletteQuery("");
              setPaletteOpen(true);
            }}
            aria-label="Search or jump to"
            className="flex h-7 min-w-11 max-w-md items-center justify-center gap-2 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 text-[12px] text-zinc-500 hover:border-zinc-300 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 sm:w-full sm:justify-start"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              className="h-3.5 w-3.5 shrink-0 text-zinc-400"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <circle cx="7" cy="7" r="4.5" />
              <path d="m10.5 10.5 3 3" strokeLinecap="round" />
            </svg>
            {/* Below sm the label disappears entirely (icon-only, min-w tap
                target) rather than truncating to a 0-width sliver under flex
                pressure from the right-side control cluster. */}
            {/* Epic #406: the palette is no longer only search — it is where
                every demoted verb landed — so the trigger says what it does
                now ("jump to"), matching the palette's own placeholder. */}
            <span className="hidden min-w-0 flex-1 truncate text-left sm:block">
              Search or jump to…
            </span>
            <kbd className="hidden shrink-0 rounded bg-zinc-100 px-1 py-0.5 font-mono text-[10px] text-zinc-400 sm:inline">
              ⌘K / Ctrl K
            </kbd>
          </button>
        </div>
        {/* SIMPL-1 header, left to right: who you are, sync now, sign in /
            sign out, settings. Exactly four things on the RIGHT — see
            account-control.tsx for why the three overlapping identity surfaces
            collapsed into one. (The workspace button and the search trigger sit
            to the left of this cluster and are not part of that count.) */}
        <div className="flex shrink-0 items-center gap-2 sm:gap-3">
          {/* 1. Who you are: the cloud account when signed in, the local
              display name otherwise. Renders on both hosts. Below sm the
              identity TEXT is hidden — it is the widest, least actionable
              item in this cluster, and on a phone it pushed Sign out and
              Settings clean off the right edge. Who you are stays one tap
              away in Settings. */}
          {/* 2. Sign in / Sign out: the AuthKit cookie session. Reloads the
              workspace list on sign-in and sign-out. */}
          {/* 3. Settings menu: who you are, Settings, Help. */}
          <SettingsMenu
            {...(signedIn ? { uiEventRequest: props.request } : {})}
            accountControl={{ cloudAuthStore,
              onBeforeSignOut: async () => safeLeaveDocRef.current?.() ?? true,
              onSignedOut: () => {
              void workspacesStore.load();
              void identityStore.load();
            },
            }}
            /* #406 Phase 3: ONE input for "which DraftMesh am I looking at?" —
               this page's own host. */
            accountHost={window.location.host}
            identityStore={identityStore}
            {...(account !== undefined ? { account } : {})}
            buildLabel={daemonBuildLabel(props.info)}
          />
        </div>
      </header>

      {paletteExportNotice !== null ? (
        paletteExportNotice.busy ? (
          <p role="status" data-dm-workspace-export-notice className="border-b border-zinc-200 bg-zinc-50 px-6 py-2 text-[13px] text-zinc-700">
            Exporting the workspace…
          </p>
        ) : (
          <p role="alert" data-dm-workspace-export-notice className="flex items-center gap-3 border-b border-red-200 bg-red-50 px-6 py-2 text-[13px] text-red-700">
            <span>{paletteExportNotice.error}</span>
            <button
              type="button"
              className="rounded border border-red-300 bg-white px-2 py-0.5 text-[12px] text-red-700 hover:bg-red-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400"
              onClick={() => setWorkspaceExportStatus(null)}
            >
              Dismiss
            </button>
          </p>
        )
      ) : null}

      {settingsSection === null ? (
        /* The standing temp-store notice: above the landing AND the document.
           `empty:hidden` drops the padding when it renders nothing. */
        <div className="shrink-0 px-3 pt-3 empty:hidden sm:px-4">
          <TempStoreNotice request={props.request} summary={selectedWorkspace ?? undefined} />
        </div>
      ) : null}

      {/* Settings covers the body rather than replacing it, as the admin
          console's overlay did: the document underneath keeps its buffer,
          scroll and fit. z-[45]: above the body's own layers (the Files
          overlay is z-40), below the shell dialogs (z-50). */}
      <div className="relative flex min-h-0 flex-1 flex-col">
      {settingsSection !== null ? (
        <div className="absolute inset-0 z-[45] flex min-h-0 flex-col bg-[#f5f3ed]">
          <Suspense fallback={<p role="status" className="p-6 text-sm text-zinc-500">Loading settings…</p>}>
            <SettingsMount
              request={props.request}
              cloudAuthStore={cloudAuthStore}
              workspaces={workspacesState.status === "loaded" ? workspacesState.workspaces : []}
              selectedWs={selectedWs}
              active={settingsSection}
            />
          </Suspense>
        </div>
      ) : null}
      <ShellBody
        covered={settingsSection !== null}
        landingFirstRun={
          landingLoadedEmpty && canCreateDoc && activeWs !== null ? (
            <LandingFirstRun
              request={props.request}
              cloudAuthStore={cloudAuthStore}
              onNewDocument={() => setNewDocFolder("")}
            />
          ) : null
        }
        onCreateWorkspace={openCreateWorkspace}
        onImportWorkspace={openImportWorkspace}
        workspacesStore={workspacesStore}
        treeStore={treeStore}
        expanded={expanded}
        selectedDoc={selectedDoc}
        selectedWs={selectedWs}
        filesPane={filesPane}
        filesPaneMax={filesPaneMax}
        filesCanYield={filesCanYield}
        onHeaderFit={onHeaderFit}
        onExpandFiles={onExpandFiles}
        onCollapseFiles={onCollapseFiles}
        onDismissFilesOverlay={onDismissFilesOverlay}
        onFilesPaneWidth={onFilesPaneWidth}
        onFilesFocusChange={onFilesFocusChange}
        onFilesDragChange={onFilesDragChange}
        filesTreeScrollTop={filesTreeScrollTopRef}
        onCopyFolderLink={onCopyFolderLink}
        onCopyDocLink={onCopyDocLink}
        onRevealFolder={onRevealFolder}
        revealFolder={revealFolder}
        onRevealConsumed={onRevealConsumed}
        copyFolderLinkMessage={copyFolderLinkMessage}
        copyLinkFallback={copyLinkFallback !== null && copyLinkFallback.ws === activeWs ? copyLinkFallback : null}
        onDismissCopyLinkFallback={() => setCopyLinkFallback(null)}
        canCreateDoc={canCreateDoc}
        {...(documentDelete.offered ? { onDeleteDoc: documentDelete.requestDelete } : {})}
        {...(documentDelete.listOffered ? { onOpenDeletedFiles: documentDelete.openDeletedFiles } : {})}
        {...(canCreateDoc
          ? {
              onRenameDoc: documentRename.requestRename,
              onRenameOpenDocument: documentRename.requestRename,
              onMoveDoc: documentRename.moveDocument,
              onRequestMoveDoc: documentRename.requestMove,
            }
          : {})}
        deletedFilesAuthority={selectedDeletedFiles}
        /* Always wired, and inert on their own: DocumentView registers its
           guard once, on mount, and draws "Delete…" only when the listing
           (above) or the document read's own `deleteAllowed` says this caller
           may delete. Nothing here renders or requests anything. */
        onRegisterDeleteGuard={(guard: DocumentDeleteGuard | null) => {
          deleteGuardRef.current = guard;
        }}
        onDeleteOpenDocument={documentDelete.requestDelete}
        onDeletedDocRestored={(ws: string, path: string) => {
          refreshWorkspaceDocs(ws);
          void docReadStore.open(ws, path);
          documentDelete.notifyRestored(path);
        }}
        onDeletedDocRestoredInPlace={(ws: string, path: string) => {
          refreshWorkspaceDocs(ws);
          documentDelete.notifyRestored(path);
        }}
        {...(workspaceExportControl !== undefined ? { workspaceExport: workspaceExportControl } : {})}
        onNewDocument={(folder) => setNewDocFolder(folder)}
        docReadStore={docReadStore}
        mapStore={mapStore}
        selectedWorkspaceName={selectedWorkspaceName}
        inboxItems={inboxItems}
        inboxSources={inboxSources}
        updates={updateItems}
        soloWorkspace={soloWorkspace}
        docsList={paletteDocs}
        docsListLoading={paletteDocsLoading}
        landingNow={landingNow}
        onRootMapWarm={(ws) => {
          const store = treeStore.ensureWorkspace(ws);
          void store.refresh(ws);
        }}
        onOpenWaitingItem={onOpenWaitingItem}
        waitingRows={waitingRowsHere}
        opaqueDocStore={opaqueDocStore}
        docSaveStore={docSaveStore}
        docHistoryStore={docHistoryStore}
        remoteUpdateStore={remoteUpdateStore}
        documentLiveState={documentLiveState}
        onRefreshDocumentLive={() => documentEventStore.refresh()}
        markerOpStore={markerOpStore}
        approvalOpStore={approvalOpStore}
        signoffRequestOpStore={signoffRequestOpStore}
        currentPrincipal={currentPrincipal}
        request={props.request}
        telemetry={props.telemetry}
        // Issue #42: every write is stamped from a per-request WorkOS session,
        // so a signed-in account is a verified one.
        verifiedAccount={account !== undefined}
        grantFallbackOpen={grantFallbackDoc !== null}
        onSelectWorkspace={onSelectWs}
        onToggle={onToggle}
        onCollapseAllFolders={onCollapseAllFolders}
        onSearchText={(query) => {
          setPaletteQuery(query);
          setPaletteOpen(true);
        }}
        workspaceButton={workspaceButtonInPane ? workspaceButton : null}
        onOpenDoc={onOpenDoc}
        {...(typeof window === "undefined" ? {} : { docHref: docDeepLinkHref })}
        onNavigateDoc={onNavigateDoc}
        onBack={goBack}
        canGoBack={canGoBack}
        onForward={goForward}
        canGoForward={canGoForward}
        trail={navTrailRows}
        onJumpTo={jumpTo}
        {...(grantFallbackDoc === null ? { onGoHome } : {})}
        docGone={openDocGone}
        movedDoc={movedDoc}
        onOpenMovedDoc={onOpenMovedDoc}
        onRegisterBeforeLeave={(fn) => { beforeLeaveDocRef.current = fn; }}
        onRegisterSafeLeave={(fn) => { safeLeaveDocRef.current = fn; }}
        onRegisterCommands={handleRegisterCommands}
        initialFragment={bootFragment}
        initialMarker={bootMarker}
        pendingOffset={pendingOffset}
        markerJump={markerJump}
        deepLinkWsNotFound={deepLinkWsNotFound}
        onDismissDeepLinkWsNotFound={() => setDeepLinkWsNotFound(false)}
      />
      </div>
      {/* The workspace picker — a shell-level dialog, and the home of
          everything the old Workspaces rail carried. Mounted only while open
          (the CommandPalette precedent). */}
      {wsPickerOpen && wsPickerMode === "switch" ? (
        <WorkspacePickerModal
          workspacesStore={workspacesStore}
          selectedWs={selectedWs}
          anchorRef={workspaceButtonRef}
          anchorPlace={workspaceButtonInPane ? "pane" : "header"}
          // #406 Phase 2: the SAME number the header's workspace badge shows,
          // from the same one-per-workspace sweep — the switcher rides it on
          // the current row so "N waiting" reads identically wherever it
          // appears. Two reads of one sweep, never two counts.
          waitingCount={waitingCount}
          {...(hasSession
            ? { onNewWorkspace: openCreateWorkspace, onImportWorkspace: openImportWorkspace }
            : {})}
          onSelectWs={onSelectWs}
          onClose={() => setWsPickerOpen(false)}
        />
      ) : null}
      {wsPickerOpen && wsPickerMode !== "switch" ? (
        <NewWorkspaceDialog
          {...(wsPickerMode === "import"
            ? { importZip: (ws, file, signal) => importWorkspaceZip(props.request, ws, file, signal) }
            : {})}
          creator={cloudWorkspaceCreator}
          listDatastores={listDatastoresForCreate}
          // Issue #257: writes a new workspace's kind scaffold (SKILL.md,
          // index.html + data.json) through the ordinary create wire.
          docCreator={docCreator}
          onCreated={(ws) => void onWorkspaceCreated(ws)}
          onClose={() => setWsPickerOpen(false)}
        />
      ) : null}
      {/* storage#90: the New-document dialog — a shell-level dialog like the
          ones above, mounted only while open. The document exists on the
          server before it is opened, so a create lands straight in the reading
          pane (onDocCreated refreshes the tree and picks the mode). "Open it"
          on a name collision created nothing, so it neither refreshes nor
          forces a mode — it is an ordinary open. */}
      {newDocFolder !== null && activeWs !== null ? (
        <NewDocumentDialog
          ws={activeWs}
          creator={docCreator}
          folders={folderPathsOf(newDocDocs)}
          existingPaths={docPathsOf(newDocDocs)}
          /* #406 Phase 3: the workspace's declared kind, so the dialog can
             preselect the format its documents actually are — a dashboard
             workspace opens on HTML with the formats inline, rather than
             offering Markdown and hiding the choice behind a disclosure.
             `activeWs` IS `selectedWs` (see its definition), so the row
             `selectedWorkspace` already found is this dialog's workspace.
             Always a value, never `undefined`: `kind` is optional on
             WorkspaceSummary and `null` means "never chosen". */
          workspaceKind={selectedWorkspace?.kind ?? null}
          defaultFolder={newDocFolder}
          onCreated={(created) => {
            setNewDocFolder(null);
            onDocCreated(created);
          }}
          onOpenExisting={(path) => {
            setNewDocFolder(null);
            onOpenDoc(activeWs, path);
          }}
          onClose={() => setNewDocFolder(null)}
        />
      ) : null}
      {documentDelete.layer}
      {documentRename.layer}
      {/* SEARCH Phase B: Cmd/Ctrl-K palette — a shell-level dialog like the
          ones above. Mounted only while open, so closing it unmounts the search
          store (which aborts any request in flight). */}
      {paletteOpen ? (
        <CommandPalette
          ws={activeWs}
          initialQuery={paletteQuery}
          folder={selectedDoc !== null && selectedDoc.ws === activeWs ? folderOf(selectedDoc.path) : ""}
          workspaces={paletteWorkspaces}
          docs={paletteDocs}
          docsLoading={paletteDocsLoading}
          request={props.request}
          sections={paletteSections}
          waiting={paletteWaiting}
          recents={paletteRecentRows}
          {...(props.telemetry !== undefined ? { telemetry: props.telemetry } : {})}
          onActivate={onPaletteActivate}
          onClose={() => setPaletteOpen(false)}
        />
      ) : null}
    </main>
  );
}
