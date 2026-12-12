// Issue #518 — a reconnect catches the open document and the Files tree up:
// events sent while the socket was down are lost. Before the fix the whole
// reconnect handler returned early on the hosted app, so nothing was refreshed. Drives the
// exported handler with the REAL remote-update store, so the unsaved-edits
// deferral under test is the one `workspace.file.changed` uses.

import { describe, expect, it, vi } from "vitest";
import type { DocReadState } from "../src/workspaces/doc-read-store";
import type { DocSaveState } from "../src/workspaces/doc-save-store";
import { createRemoteUpdateStore } from "../src/workspaces/remote-update-store";
import { handleShellReconnect } from "../src/ui/connection-screens";

const WS = "01WSRECONNECT518000000000";
const PATH = "notes/plan.md";

function loadedDoc(): DocReadState {
  return {
    status: "loaded",
    ws: WS,
    path: PATH,
    content: "# Plan\n",
    markers: [],
    degradedCount: 0,
    orphanedCount: 0,
    versionId: "v1",
  } as unknown as DocReadState;
}

function harness(opts: { dirty: boolean; docState?: DocReadState }) {
  const silentRefresh = vi.fn(async () => {});
  const holdOpenDocForReread = vi.fn();
  const refreshWorkspaces = vi.fn();
  const remoteUpdate = createRemoteUpdateStore();
  remoteUpdate.registerDirtyProvider(WS, PATH, () => opts.dirty);
  const scheduleRelist = vi.fn();
  const invalidateMarkerSweep = vi.fn();
  handleShellReconnect({
    docRead: { getState: () => opts.docState ?? loadedDoc(), silentRefresh },
    docSave: { getState: (): DocSaveState => ({ status: "idle" }) },
    remoteUpdate,
    activeWs: WS,
    scheduleRelist,
    invalidateMarkerSweep,
    holdOpenDocForReread,
    refreshWorkspaces,
  });
  return {
    silentRefresh,
    remoteUpdate,
    scheduleRelist,
    invalidateMarkerSweep,
    holdOpenDocForReread,
    refreshWorkspaces,
  };
}

describe("handleShellReconnect (issue #518)", () => {
  it("silent-refreshes a clean open doc and schedules one re-list", () => {
    const h = harness({ dirty: false });
    expect(h.silentRefresh).toHaveBeenCalledTimes(1);
    expect(h.silentRefresh).toHaveBeenCalledWith(WS, PATH);
    expect(h.scheduleRelist).toHaveBeenCalledTimes(1);
    expect(h.scheduleRelist).toHaveBeenCalledWith(WS);
    // Issue #506: the cached mention sweep is marked stale too.
    expect(h.invalidateMarkerSweep).toHaveBeenCalledWith(WS);
  });

  // Round-1 verify F4: a reconnect is no evidence the doc changed, so a dirty
  // buffer must NOT raise "This document was updated in the cloud." on every
  // socket blip. Round 2: it must not be dropped either — a change made during
  // the gap is caught by a QUIET deferral that DocumentView refreshes the
  // moment the buffer goes clean (e.g. the user reverts instead of saving).
  it("defers a dirty open doc QUIETLY — no refresh now and no Updated-in-the-cloud banner", () => {
    const h = harness({ dirty: true });
    expect(h.silentRefresh).not.toHaveBeenCalled();
    expect(h.remoteUpdate.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: false, quiet: true });
    // The tree still catches up.
    expect(h.scheduleRelist).toHaveBeenCalledTimes(1);
  });

  it("a real file.changed after a quiet reconnect deferral upgrades it to the banner; dismiss leaves a quiet one alone", () => {
    const h = harness({ dirty: true });
    h.remoteUpdate.dismiss();
    expect(h.remoteUpdate.getState()).toMatchObject({ quiet: true, dismissed: false });
    expect(h.remoteUpdate.noteFileChanged(WS, PATH, { status: "idle" })).toBe(true);
    expect(h.remoteUpdate.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: false });
  });

  // Issue #602, review round 3 (R3-1): a reconnect may be a daemon restart.
  // The row's availability is unknown until the list is re-fetched, so the
  // open doc is held BEFORE its re-read is issued, and the list is refreshed.
  it("#602 R3-1: holds a loaded open doc before re-reading it, and refreshes the workspace list quietly", () => {
    const h = harness({ dirty: false });
    expect(h.holdOpenDocForReread).toHaveBeenCalledTimes(1);
    expect(h.holdOpenDocForReread).toHaveBeenCalledWith(WS, PATH);
    expect(h.refreshWorkspaces).toHaveBeenCalledTimes(1);
    const holdAt = h.holdOpenDocForReread.mock.invocationCallOrder[0]!;
    const readAt = h.silentRefresh.mock.invocationCallOrder[0]!;
    expect(holdAt).toBeLessThan(readAt);
    // The other duties are unchanged.
    expect(h.scheduleRelist).toHaveBeenCalledWith(WS);
  });

  it("#602 R3-1: with no loaded doc there is nothing to hold, but the list is still refreshed", () => {
    const h = harness({ dirty: false, docState: { status: "idle" } });
    expect(h.holdOpenDocForReread).not.toHaveBeenCalled();
    expect(h.silentRefresh).not.toHaveBeenCalled();
    expect(h.refreshWorkspaces).toHaveBeenCalledTimes(1);
    expect(h.scheduleRelist).toHaveBeenCalledWith(WS);
  });
});
