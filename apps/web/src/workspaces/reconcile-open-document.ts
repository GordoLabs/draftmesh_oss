import type { DocumentReconcileReason, DocumentReconcileResult } from "../connection/document-event-subscription-store";
import type { DocReadState, DocReadStore, ObservedDocVersion } from "./doc-read-store";
import type { DocSaveState, DocSaveStore } from "./doc-save-store";
import type { RemoteUpdateStore } from "./remote-update-store";

/**
 * Is what the host holds for (ws, path) exactly what this editor last wrote
 * or was based on? Then a `document.changed` for it is the echo of our own
 * save: nothing to adopt, nothing to announce.
 *
 * The hosted event hub coalesces and re-authorizes before it sends, so the
 * echo of an autosave lands AFTER the PUT returned — while the writer has
 * usually typed on. Read as a foreign change, it raised "This document was
 * updated in the cloud" and "Live updates unavailable" on every save.
 *
 * Sound in one direction only: a match proves nothing new is there (a
 * foreign commit moves the version; identical bytes need no adopt). A miss
 * is treated as a real change, so a host that restamped or re-anchored
 * markers on our save still shows the banner — the conservative side.
 */
export function isOwnSaveEcho(
  observed: ObservedDocVersion,
  save: DocSaveState,
  ws: string,
  path: string,
  superseded: (save: DocSaveState) => boolean = () => false
): boolean {
  if (save.status === "saved" && save.ws === ws && save.path === path) {
    if (observed.versionId === save.versionId) return true;
    // The bytes arm holds only while this save is still the editor's base:
    // once the editor took in someone else's version, a foreign revert to
    // our old bytes is a real change for it (review of #1732).
    return observed.content === save.buffer && !superseded(save);
  }
  if (save.status === "saving" && save.ws === ws && save.path === path) {
    // The host is still at the version this save is based on (the echo of
    // the previous save), or already holds the bytes in flight.
    return observed.versionId === save.baseVersionId || observed.content === save.buffer;
  }
  return false;
}

/** The decision half of `shouldSilentRefreshOnFileChange`, shared. */
function silentRefreshAllowed(docState: DocReadState, saveState: DocSaveState, ws: string, path: string): boolean {
  if (!(docState.status === "loaded" && docState.ws === ws && docState.path === path)) return false;
  return !(saveState.status === "saving" || saveState.status === "stale" || saveState.status === "failed");
}

export interface ReconcileOpenDocumentStores {
  docRead: Pick<DocReadStore, "getState" | "silentRefresh" | "recheckAuthorization">;
  docSave: Pick<DocSaveStore, "getState">;
  remoteUpdate: Pick<RemoteUpdateStore, "wouldDefer" | "noteFileChanged" | "noteReconnect" | "noteHeld">;
  /** From `trackSupersededSaves`: has the editor adopted another version since this save? */
  superseded?: (save: DocSaveState) => boolean;
}

/**
 * Watch the read store for adopts (open, silent refresh) of a version that is
 * neither our last save's version nor its bytes, and mark that save record
 * superseded: the editor's base has moved past it. The read store never
 * changes on our own save, so its transitions are exactly the adopts.
 */
export function trackSupersededSaves(
  docRead: Pick<DocReadStore, "getState" | "subscribe">,
  docSave: Pick<DocSaveStore, "getState">
): { superseded: (save: DocSaveState) => boolean; stop: () => void } {
  const marked = new WeakSet<object>();
  let previous = docRead.getState();
  const stop = docRead.subscribe(() => {
    const next = docRead.getState();
    const before = previous;
    previous = next;
    if (next.status !== "loaded") return;
    if (before.status === "loaded" && before.ws === next.ws && before.path === next.path && before.versionId === next.versionId && before.content === next.content) return;
    const save = docSave.getState();
    if (save.status !== "saved" || save.ws !== next.ws || save.path !== next.path) return;
    if (next.versionId === save.versionId || next.content === save.buffer) return;
    marked.add(save);
  });
  return { superseded: (save) => marked.has(save), stop };
}

/**
 * The live document channel's reconciliation for the open document (one
 * `document.ready` / `document.changed` / Refresh).
 *
 * A clean editor refreshes silently, as before. Otherwise the authorized
 * recheck runs FIRST and its body tells our own save's echo apart from a
 * real change; only a real change (or a reconnect that may have missed one)
 * is recorded as pending, and pending is always recorded when a refresh is
 * held, so DocumentView runs it once the buffer is clean. "deferred" thus
 * means "a refresh is scheduled", never "live updates are broken".
 */
export async function reconcileOpenDocument(
  stores: ReconcileOpenDocumentStores,
  workspaceId: string,
  path: string,
  reason: DocumentReconcileReason
): Promise<DocumentReconcileResult> {
  const { docRead, docSave, remoteUpdate } = stores;
  const canRefreshNow = (save: DocSaveState): boolean =>
    !remoteUpdate.wouldDefer(workspaceId, path, save) && silentRefreshAllowed(docRead.getState(), save, workspaceId, path);
  const refreshNow = async (): Promise<DocumentReconcileResult> => {
    await docRead.silentRefresh(workspaceId, path);
    const settled = docRead.getState();
    if (
      settled.status === "failed" &&
      settled.failure.kind === "envelope" &&
      (settled.failure.envelope.code === "not_found" || settled.failure.envelope.code === "forbidden")
    ) return "access_lost";
    if (settled.status === "loaded" && settled.ws === workspaceId && settled.path === path) return "applied";
    throw new Error("document live reconciliation did not settle");
  };

  const saveAtEvent = docSave.getState();
  if (canRefreshNow(saveAtEvent)) return refreshNow();

  let observed: ObservedDocVersion | null = null;
  const authority = await docRead.recheckAuthorization?.(workspaceId, path, (doc) => { observed = doc; });
  if (authority === "access_lost") return "access_lost";
  if (authority !== "allowed") throw new Error("document authorization could not be checked");

  const saveNow = docSave.getState();
  const seen = observed as ObservedDocVersion | null;
  const superseded = stores.superseded;
  if (seen !== null && (isOwnSaveEcho(seen, saveNow, workspaceId, path, superseded) || isOwnSaveEcho(seen, saveAtEvent, workspaceId, path, superseded))) {
    return "applied";
  }

  // The editor went clean while the recheck ran: a plain refresh, no banner.
  if (canRefreshNow(saveNow)) return refreshNow();

  // A real change, or a reconnect that may have missed one. The dirty-and-
  // settled case keeps PULL-002's own entry points (banner / quiet maybe);
  // anything else (a save in flight, a refused or failed save) is held as
  // pending too, so the refresh is never dropped on the floor.
  if (reason === "changed" ? remoteUpdate.noteFileChanged(workspaceId, path, saveNow) : remoteUpdate.noteReconnect(workspaceId, path, saveNow)) {
    return "deferred";
  }
  if (remoteUpdate.noteHeld(workspaceId, path, { quiet: reason !== "changed" })) return "deferred";
  // No editor registered for the doc: nothing could run the refresh later.
  throw new Error("document live reconciliation could not be held");
}
