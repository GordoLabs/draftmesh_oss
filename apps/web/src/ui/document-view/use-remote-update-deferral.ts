import { useCallback, useEffect, useMemo, type RefObject } from "react";
import type { DocReadState, DocReadStore } from "../../workspaces/doc-read-store";
import type { DocSaveState, SaveTrigger } from "../../workspaces/doc-save-store";
import type { RemoteUpdateState, RemoteUpdateStore } from "../../workspaces/remote-update-store";
import type { MarkerOpAdoptResult } from "../../workspaces/use-marker-op-adopt";
import type { MentionComposeContextValue } from "../mention-textarea";

/**
 * The composers' mention context of `DocumentView`, moved verbatim (#1407
 * Phase 3). Called at the position the group held in the component, directly
 * before `useRemoteUpdateDeferral`. Memoized so a keystroke in a composer
 * never re-renders the rail's chips (#501).
 */
export function useMentionCompose({
  rosterAvailable,
  rosterPartial,
}: {
  rosterAvailable: boolean;
  rosterPartial: boolean;
}) {
  const mentionCompose = useMemo<MentionComposeContextValue>(
    () => ({ rosterAvailable, rosterPartial }),
    [rosterAvailable, rosterPartial]
  );

  return { mentionCompose };
}

/**
 * PULL-002's remote-update deferral of `DocumentView` (the dirty provider, the
 * deferred refresh, the banner's Update action and the banner and indicator
 * flags), moved verbatim (#1407 Phase 3). Called at the position the group
 * held, so its effects keep their order after the save effects and before the
 * leave-guard registration. `isDirtyNow` is this render's, passed by value:
 * the dirty-provider effect captures it once per document key.
 */
export function useRemoteUpdateDeferral({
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
}: {
  state: DocReadState;
  remoteUpdateStore: RemoteUpdateStore;
  remoteUpdate: RemoteUpdateState;
  remotePendingForDoc: boolean;
  isDirtyNow: () => boolean;
  dirty: boolean;
  saveState: DocSaveState;
  markerAdopt: MarkerOpAdoptResult;
  docReadStore: DocReadStore;
  clearAutoSaveTimers: () => void;
  triggerSaveRef: RefObject<(trigger?: SaveTrigger) => void>;
}) {
  // ---------------------------------------------------------------------
  // PULL-002: deferred remote-update (dirty-editor "Updated in the cloud"
  // banner)
  // ---------------------------------------------------------------------

  // Register a LIVE READ of this component's single dirty computation for
  // the open doc, so the event layer (connection-screens' workspace.file.
  // changed handler → remoteUpdateStore.noteFileChanged) can defer the
  // silent refresh while unsaved work exists. This is a projection of the
  // existing `dirty` value via `dirtyRef` — NOT a second dirty flag.
  // Cleanup also clears any pending deferred update for the departing doc:
  // a doc that is no longer open needs nothing (the next open reads fresh
  // disk).
  useEffect(() => {
    if (state.status !== "loaded") return;
    const { ws, path } = state;
    // #1461 U5.2: read live from the surface (`isDirtyNow`); it runs only on
    // a remote event, so the (memoized) serialize is affordable.
    const unregister = remoteUpdateStore.registerDirtyProvider(ws, path, () => isDirtyNow());
    return () => {
      unregister();
      remoteUpdateStore.clear(ws, path);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteUpdateStore, state.status === "loaded" ? `${state.ws}\x00${state.path}` : null]);

  // The deferred refresh runs automatically at the next moment the editor is
  // clean (auto-save settled — whether via the banner's forced Update save,
  // an ordinary auto-save, or the user reverting their edit). "stale" and
  // "failed" are deliberately excluded: those settled failures own the
  // surface (WEB-004 conflict flow / save-failure banner) and the refresh
  // waits until they resolve into a clean save. Skips while a marker-op
  // adopt holds the buffer (`editingLocked`) so the refreshed content isn't
  // dropped by the external-adopt effect's own lock check.
  useEffect(() => {
    if (!remotePendingForDoc || state.status !== "loaded") return;
    if (dirty) return;
    if (saveState.status !== "idle" && saveState.status !== "saved") return;
    if (markerAdopt.editingLocked) return;
    remoteUpdateStore.clear(state.ws, state.path);
    void docReadStore.silentRefresh(state.ws, state.path);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remotePendingForDoc, dirty, saveState.status, markerAdopt.editingLocked, state, remoteUpdateStore]);

  // Banner "Update" action: force the auto-save of the in-flight buffer now.
  // The deferred-refresh effect above reloads the (already merged on disk)
  // content the moment the save settles clean. A save that lands on a moved
  // base 412s into the existing WEB-004 stale flow instead — no new merge UX
  // (story policy); a pull-produced conflict routes through the untouched
  // conflict.appeared → conflict-dialog flow.
  const handleRemoteUpdate = useCallback(() => {
    clearAutoSaveTimers();
    triggerSaveRef.current("manual");
  }, [clearAutoSaveTimers]);

  // While the save-stale (412) conflict banner is showing, it supersedes
  // both the banner and the indicator — one reconcile surface at a time.
  // A reconnect's `quiet` pending (#518) shows neither: it only means "refresh
  // once clean", with no evidence the document actually changed.
  const showRemoteUpdateBanner =
    remotePendingForDoc &&
    remoteUpdate.status === "pending" &&
    remoteUpdate.quiet !== true &&
    !remoteUpdate.dismissed &&
    saveState.status !== "stale";
  const showRemoteUpdateIndicator =
    remotePendingForDoc &&
    remoteUpdate.status === "pending" &&
    remoteUpdate.quiet !== true &&
    remoteUpdate.dismissed &&
    saveState.status !== "stale";

  return { handleRemoteUpdate, showRemoteUpdateBanner, showRemoteUpdateIndicator };
}
