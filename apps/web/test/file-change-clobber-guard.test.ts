// WEB-017: the workspace.file.changed → silentRefresh clobber guard. A dirty
// buffer (saving / stale / failed) must NEVER be overwritten by a background
// refresh; only the open, loaded, save-idle document is silently refreshed.

import { afterEach, describe, it, expect, vi } from "vitest";
import {
  createOpenDocRefreshScheduler,
  shouldSilentRefreshOnFileChange,
} from "../src/ui/connection-screens";
import type { DocReadState } from "../src/workspaces/doc-read-store";
import type { DocSaveState } from "../src/workspaces/doc-save-store";
import { createRemoteUpdateStore } from "../src/workspaces/remote-update-store";

const WS = "ws-1";
const PATH = "notes/plan.md";

/** A loaded doc-read state for (ws, path). Only status/ws/path are read by the guard. */
function loaded(ws = WS, path = PATH): DocReadState {
  return { status: "loaded", ws, path } as unknown as DocReadState;
}

const idle: DocSaveState = { status: "idle" };
const saving = { status: "saving", ws: WS, path: PATH } as unknown as DocSaveState;
const stale = { status: "stale", ws: WS, path: PATH } as unknown as DocSaveState;
const failed = { status: "failed", ws: WS, path: PATH } as unknown as DocSaveState;
const saved = { status: "saved", ws: WS, path: PATH } as unknown as DocSaveState;

describe("shouldSilentRefreshOnFileChange", () => {
  it("refreshes the open, loaded doc when no save is pending (idle)", () => {
    expect(shouldSilentRefreshOnFileChange(loaded(), idle, WS, PATH)).toBe(true);
  });

  it("refreshes when the last save is settled (saved — not pending)", () => {
    expect(shouldSilentRefreshOnFileChange(loaded(), saved, WS, PATH)).toBe(true);
  });

  it("does NOT refresh while a save is in flight (saving) — buffer protected", () => {
    expect(shouldSilentRefreshOnFileChange(loaded(), saving, WS, PATH)).toBe(false);
  });

  it("does NOT refresh when the buffer is stale (412) — buffer protected", () => {
    expect(shouldSilentRefreshOnFileChange(loaded(), stale, WS, PATH)).toBe(false);
  });

  it("does NOT refresh when the save failed — buffer protected", () => {
    expect(shouldSilentRefreshOnFileChange(loaded(), failed, WS, PATH)).toBe(false);
  });

  it("does NOT refresh when no doc is loaded", () => {
    const loading = { status: "loading", ws: WS, path: PATH } as unknown as DocReadState;
    expect(shouldSilentRefreshOnFileChange(loading, idle, WS, PATH)).toBe(false);
  });

  it("does NOT refresh when the changed file is a different workspace", () => {
    expect(shouldSilentRefreshOnFileChange(loaded("ws-other", PATH), idle, WS, PATH)).toBe(false);
  });

  it("does NOT refresh when the changed file is a different path (not the open doc)", () => {
    expect(shouldSilentRefreshOnFileChange(loaded(WS, "other.md"), idle, WS, PATH)).toBe(false);
  });
});

function loadedWithVersion(ws = WS, path = PATH, versionId = "V1"): DocReadState {
  return {
    status: "loaded",
    ws,
    path,
    versionId,
    content: "# Plan\n",
    markers: [],
    degradedCount: 0,
    orphanedCount: 0,
    contentHash: "sha256:plan",
  };
}

function schedulerHarness() {
  let docState: DocReadState = loadedWithVersion();
  let saveState: DocSaveState = { status: "idle" };
  let dirty = false;
  const silentRefresh = vi.fn(async () => {});
  const remoteUpdate = createRemoteUpdateStore();
  remoteUpdate.registerDirtyProvider(WS, PATH, () => dirty);
  const scheduler = createOpenDocRefreshScheduler({
    docRead: { getState: () => docState, silentRefresh },
    docSave: { getState: () => saveState },
    remoteUpdate,
  });
  return {
    scheduler,
    silentRefresh,
    remoteUpdate,
    setDocState(next: DocReadState) {
      docState = next;
    },
    setSaveState(next: DocSaveState) {
      saveState = next;
    },
    setDirty(next: boolean) {
      dirty = next;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createOpenDocRefreshScheduler (issue #517)", () => {
  it("skips only the exact loaded version for the same workspace and path", () => {
    vi.useFakeTimers();
    const h = schedulerHarness();

    h.scheduler.schedule(WS, PATH, "V1");
    h.scheduler.schedule("ws-other", PATH, "V2");
    h.scheduler.schedule(WS, "other.md", "V2");
    vi.advanceTimersByTime(1_000);
    expect(h.silentRefresh).not.toHaveBeenCalled();

    h.scheduler.schedule(WS, PATH, "V2");
    vi.advanceTimersByTime(200);
    expect(h.silentRefresh).toHaveBeenCalledOnce();
    expect(h.silentRefresh).toHaveBeenCalledWith(WS, PATH);
  });

  it("coalesces a burst on a 200ms trailing edge", () => {
    vi.useFakeTimers();
    const h = schedulerHarness();

    h.scheduler.schedule(WS, PATH, "V2");
    vi.advanceTimersByTime(150);
    h.scheduler.schedule(WS, PATH, "V3");
    vi.advanceTimersByTime(199);
    expect(h.silentRefresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.silentRefresh).toHaveBeenCalledOnce();
  });

  it("flushes a continuous burst after at most one second", () => {
    vi.useFakeTimers();
    const h = schedulerHarness();

    h.scheduler.schedule(WS, PATH, "V2");
    for (let elapsed = 150; elapsed <= 900; elapsed += 150) {
      vi.advanceTimersByTime(150);
      h.scheduler.schedule(WS, PATH, `V-${elapsed}`);
    }
    vi.advanceTimersByTime(99);
    expect(h.silentRefresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.silentRefresh).toHaveBeenCalledOnce();
  });

  it("uses the latest hint at flush, and an unknown latest version cannot suppress the GET", () => {
    vi.useFakeTimers();
    const h = schedulerHarness();

    h.scheduler.schedule(WS, PATH, "V2");
    vi.advanceTimersByTime(100);
    h.scheduler.schedule(WS, PATH);
    h.setDocState(loadedWithVersion(WS, PATH, "V2"));
    vi.advanceTimersByTime(200);
    expect(h.silentRefresh).toHaveBeenCalledOnce();
  });

  it("re-checks the loaded version at flush and skips when that exact version arrived meanwhile", () => {
    vi.useFakeTimers();
    const h = schedulerHarness();

    h.scheduler.schedule(WS, PATH, "V2");
    h.setDocState(loadedWithVersion(WS, PATH, "V2"));
    vi.advanceTimersByTime(200);
    expect(h.silentRefresh).not.toHaveBeenCalled();
  });

  it("defers an already-dirty buffer at receipt without starting a refresh timer", () => {
    vi.useFakeTimers();
    const h = schedulerHarness();
    h.setDirty(true);

    h.scheduler.schedule(WS, PATH, "V2");
    expect(h.remoteUpdate.getState()).toEqual({
      status: "pending",
      ws: WS,
      path: PATH,
      dismissed: false,
    });
    vi.advanceTimersByTime(1_000);
    expect(h.silentRefresh).not.toHaveBeenCalled();
  });

  it("re-checks dirtiness and save state at flush before touching the buffer", () => {
    vi.useFakeTimers();
    const h = schedulerHarness();

    h.scheduler.schedule(WS, PATH, "V2");
    h.setDirty(true);
    vi.advanceTimersByTime(200);
    expect(h.remoteUpdate.getState()).toMatchObject({ status: "pending", ws: WS, path: PATH });
    expect(h.silentRefresh).not.toHaveBeenCalled();

    const savingHarness = schedulerHarness();
    savingHarness.scheduler.schedule(WS, PATH, "V2");
    savingHarness.setSaveState({
      status: "saving",
      ws: WS,
      path: PATH,
      buffer: "local edit",
      baseVersionId: "V1",
    });
    vi.advanceTimersByTime(200);
    expect(savingHarness.silentRefresh).not.toHaveBeenCalled();
  });

  it("drops a queued hint after a document switch and clears timers on teardown", () => {
    vi.useFakeTimers();
    const h = schedulerHarness();

    h.scheduler.schedule(WS, PATH, "V2");
    h.setDocState(loadedWithVersion(WS, "other.md", "V1"));
    vi.advanceTimersByTime(200);
    expect(h.silentRefresh).not.toHaveBeenCalled();

    h.setDocState(loadedWithVersion());
    h.scheduler.schedule(WS, PATH, "V3");
    h.scheduler.cancel();
    vi.advanceTimersByTime(1_000);
    expect(h.silentRefresh).not.toHaveBeenCalled();
  });
});
