// PULL-002: hybrid refresh gate — the client-side "defer the refresh while
// the editor is dirty" half of the cloud→local propagation policy.
//
// The daemon has already pulled (PULL-001) — disk is fresh, and the pulled
// paths reach the browser as ordinary `workspace.file.changed` events (the
// manager re-emits one per pulled path; no new wire event type exists). This
// store decides, per event, whether the OPEN document's view may be silently
// refreshed as today, or whether the refresh must be DEFERRED because the
// editor holds unsaved work — in which case DocumentView shows the
// "Updated in the cloud — Update / Dismiss" banner and runs the deferred
// refresh itself at the next moment the editor goes clean.
//
// Dirty-state source of truth: DocumentView's single `dirty` computation
// (`liveDoc !== lastSaved`). This store never re-derives dirtiness — the
// document view registers a LIVE READ of its own computation
// (`() => dirtyRef.current`) via `registerDirtyProvider`, so there is exactly
// one dirty flag in the system (story NFR: do not invent a second one).
//
// Wire decision (recorded per the story's Notes): the banner keys off
// `workspace.file.changed` + client dirty state alone. Issue #517 later added
// an optional `versionId` refresh hint, but it does not classify the event's
// origin and does not change this deferral decision. A
// local capture CAN fire while the buffer is dirty-and-unsaved (e.g. a
// foreign on-disk edit, or the echo of our own save's capture) — but:
//   - our own save's capture echo is emitted while the PUT is still being
//     handled, so it arrives while `docSaveStore` reads "saving", which
//     `shouldDeferFileChanged` excludes (no spurious banner for our own
//     save);
//   - a genuine foreign/local external edit under a dirty buffer deserves
//     the exact same treatment as a remote pull (the doc changed underneath
//     unsaved work), so deferring + banner is correct for it too.
// Distinguishing remote-originated events on the wire is therefore not
// needed.

import type { DocSaveState } from "./doc-save-store";

export type RemoteUpdateState =
  | { status: "none" }
  | {
      status: "pending";
      ws: string;
      path: string;
      /** true once the user collapsed the banner to the indicator. */
      dismissed: boolean;
      /**
       * Issue #518: set by a socket RECONNECT over unsaved edits. A reconnect
       * is no evidence the doc changed, so neither the banner nor the
       * indicator shows; the deferred refresh still runs the moment the
       * buffer goes clean, which is what catches a change made during the
       * gap when the user reverts instead of saving. A real
       * `workspace.file.changed` for the doc upgrades it to the loud state.
       */
      quiet?: true;
    };

/**
 * Pure decision: should a `workspace.file.changed` event for the OPEN doc be
 * deferred (banner) instead of silently refreshed?
 *
 * Defer exactly when the buffer is dirty while no save is in flight or in a
 * settled-failure state:
 *   - "idle" / "saved" + dirty → the auto-save debounce hasn't settled yet —
 *     this is precisely the window `shouldSilentRefreshOnFileChange` cannot
 *     see (it only checks docSaveStore, which has no notion of an edit that
 *     hasn't reached it), so the refresh must be deferred here.
 *   - "saving" → excluded: the event is likely the capture echo of our OWN
 *     in-flight PUT (emitted daemon-side while the request is handled). If
 *     it was a genuine concurrent change instead, the save will 412 and the
 *     existing WEB-004 stale flow takes over — no data loss either way.
 *   - "stale" / "failed" → excluded: those settled failures already own the
 *     surface (WEB-004 conflict banner / save-failure banner); today's
 *     behavior (event dropped, buffer protected) is preserved.
 *
 * Pure + exported so this data-loss-adjacent gate is unit-testable
 * independent of the store wiring — same convention as
 * `shouldSilentRefreshOnFileChange` (connection-screens.tsx).
 */
export function shouldDeferFileChanged(
  dirty: boolean,
  saveStatus: DocSaveState["status"]
): boolean {
  return dirty && (saveStatus === "idle" || saveStatus === "saved");
}

export interface RemoteUpdateStore {
  getState(): RemoteUpdateState;
  subscribe(listener: () => void): () => void;
  /**
   * DocumentView registers a live read of ITS dirty computation for the doc
   * it currently has open. At most one provider per (ws, path) — a second
   * registration for the same doc replaces the first. Returns an unregister
   * function (call on unmount / doc switch).
   */
  registerDirtyProvider(ws: string, path: string, isDirty: () => boolean): () => void;
  /**
   * Event-layer entry point (connection-screens' `workspace.file.changed`
   * handler). Returns true when the refresh was DEFERRED — pending banner
   * state is set and the caller must NOT silentRefresh. Returns false when
   * this store takes no interest (no editor registered for that doc, or the
   * editor is clean / a save is pending) — the caller then applies the
   * existing `shouldSilentRefreshOnFileChange` gate exactly as today.
   */
  noteFileChanged(ws: string, path: string, saveState: DocSaveState): boolean;
  /**
   * Reconnect entry point (issue #518): the same deferral decision as
   * `noteFileChanged`, but a reconnect only MIGHT have missed a change, so
   * the pending state it sets is `quiet` — no banner, no indicator, just a
   * refresh once the buffer is clean. Returns true when deferred (the caller
   * must not refresh now); an already-pending doc stays as it is.
   */
  noteReconnect(ws: string, path: string, saveState: DocSaveState): boolean;
  /**
   * Would `noteFileChanged` defer this event right now? The same decision,
   * without setting anything — so a caller can first rule out its own save's
   * echo before a banner appears.
   */
  wouldDefer(ws: string, path: string, saveState: DocSaveState): boolean;
  /**
   * Hold a refresh the live channel could not apply now (a save in flight,
   * or a refused/failed save owning the surface): record it as pending so
   * DocumentView runs the authorized refresh once the buffer is clean.
   * `quiet: false` is evidence the document really changed (banner); a quiet
   * pending only refreshes. An already-pending doc stays pending, and a real
   * change supersedes a quiet maybe. Returns false when no editor for the
   * doc is registered (nothing can run the refresh later).
   */
  noteHeld(ws: string, path: string, opts: { quiet: boolean }): boolean;
  /** Collapse the banner to the persistent indicator. */
  dismiss(): void;
  /**
   * Drop pending state for (ws, path) — called by DocumentView when the
   * deferred refresh actually runs, and on doc close (a doc that is not open
   * needs nothing: the next open reads fresh disk). A no-op unless the
   * pending state matches (ws, path).
   */
  clear(ws: string, path: string): void;
}

export function createRemoteUpdateStore(): RemoteUpdateStore {
  let state: RemoteUpdateState = { status: "none" };
  const listeners = new Set<() => void>();
  const providers = new Map<string, () => boolean>();

  const key = (ws: string, path: string): string => `${ws}\x00${path}`;

  function setState(next: RemoteUpdateState): void {
    state = next;
    for (const l of [...listeners]) l();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    registerDirtyProvider(ws, path, isDirty) {
      const k = key(ws, path);
      providers.set(k, isDirty);
      return () => {
        // Only remove if this exact provider is still the registered one — a
        // replacement registration must not be torn down by the old cleanup.
        if (providers.get(k) === isDirty) providers.delete(k);
      };
    },
    noteFileChanged(ws, path, saveState) {
      // An already-pending doc keeps deferring subsequent events regardless
      // of the instantaneous save status — the banner/indicator owns the doc
      // until the deferred refresh clears it (repeat events are coalesced
      // into the same single pending state).
      if (state.status === "pending" && state.ws === ws && state.path === path) {
        // A real change supersedes a reconnect's quiet maybe (#518).
        if (state.quiet === true) setState({ status: "pending", ws, path, dismissed: false });
        return true;
      }
      const isDirty = providers.get(key(ws, path));
      if (isDirty === undefined) return false;
      if (!shouldDeferFileChanged(isDirty(), saveState.status)) return false;
      setState({ status: "pending", ws, path, dismissed: false });
      return true;
    },
    noteReconnect(ws, path, saveState) {
      if (state.status === "pending" && state.ws === ws && state.path === path) return true;
      const isDirty = providers.get(key(ws, path));
      if (isDirty === undefined) return false;
      if (!shouldDeferFileChanged(isDirty(), saveState.status)) return false;
      setState({ status: "pending", ws, path, dismissed: false, quiet: true });
      return true;
    },
    wouldDefer(ws, path, saveState) {
      if (state.status === "pending" && state.ws === ws && state.path === path) return true;
      const isDirty = providers.get(key(ws, path));
      if (isDirty === undefined) return false;
      return shouldDeferFileChanged(isDirty(), saveState.status);
    },
    noteHeld(ws, path, opts) {
      if (state.status === "pending" && state.ws === ws && state.path === path) {
        if (!opts.quiet && state.quiet === true) setState({ status: "pending", ws, path, dismissed: false });
        return true;
      }
      if (!providers.has(key(ws, path))) return false;
      setState(opts.quiet ? { status: "pending", ws, path, dismissed: false, quiet: true } : { status: "pending", ws, path, dismissed: false });
      return true;
    },
    dismiss() {
      if (state.status !== "pending" || state.dismissed || state.quiet === true) return;
      setState({ ...state, dismissed: true });
    },
    clear(ws, path) {
      if (state.status !== "pending" || state.ws !== ws || state.path !== path) return;
      setState({ status: "none" });
    },
  };
}
