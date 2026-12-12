// PULL-002: the deferred remote-update store — the client-side hybrid gate
// that defers a workspace.file.changed refresh behind the "Updated in the
// cloud" banner exactly when the open editor holds unsaved work.
//
// Pure decision matrix + store lifecycle (register/note/dismiss/clear).
// The component wiring (banner render, deferred auto-refresh on clean) is
// covered by remote-update-banner.test.tsx.

import { describe, it, expect } from "vitest";
import {
  createRemoteUpdateStore,
  shouldDeferFileChanged,
} from "../src/workspaces/remote-update-store";
import type { DocSaveState } from "../src/workspaces/doc-save-store";

const WS = "ws-1";
const PATH = "notes/plan.md";

const idle: DocSaveState = { status: "idle" };
const saving = { status: "saving", ws: WS, path: PATH } as unknown as DocSaveState;
const saved = { status: "saved", ws: WS, path: PATH } as unknown as DocSaveState;
const stale = { status: "stale", ws: WS, path: PATH } as unknown as DocSaveState;
const failed = { status: "failed", ws: WS, path: PATH } as unknown as DocSaveState;

describe("shouldDeferFileChanged (pure gate)", () => {
  it("defers when dirty with the auto-save debounce still pending (idle)", () => {
    expect(shouldDeferFileChanged(true, "idle")).toBe(true);
  });

  it("defers when dirty after a settled save (saved — user typed again)", () => {
    expect(shouldDeferFileChanged(true, "saved")).toBe(true);
  });

  it("never defers a clean buffer (silent refresh keeps today's path)", () => {
    for (const status of ["idle", "saved", "saving", "stale", "failed"] as const) {
      expect(shouldDeferFileChanged(false, status)).toBe(false);
    }
  });

  it("does NOT defer while a save is in flight — likely our own capture echo", () => {
    expect(shouldDeferFileChanged(true, "saving")).toBe(false);
  });

  it("does NOT defer during settled failures (stale/failed) — those flows own the surface", () => {
    expect(shouldDeferFileChanged(true, "stale")).toBe(false);
    expect(shouldDeferFileChanged(true, "failed")).toBe(false);
  });
});

describe("remote-update store", () => {
  it("starts with no pending update", () => {
    const store = createRemoteUpdateStore();
    expect(store.getState()).toEqual({ status: "none" });
  });

  it("noteFileChanged is not deferred when no editor registered for the doc", () => {
    const store = createRemoteUpdateStore();
    expect(store.noteFileChanged(WS, PATH, idle)).toBe(false);
    expect(store.getState()).toEqual({ status: "none" });
  });

  it("defers + goes pending when the registered editor reports dirty", () => {
    const store = createRemoteUpdateStore();
    store.registerDirtyProvider(WS, PATH, () => true);
    expect(store.noteFileChanged(WS, PATH, idle)).toBe(true);
    expect(store.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: false });
  });

  it("does not defer when the registered editor is clean", () => {
    const store = createRemoteUpdateStore();
    store.registerDirtyProvider(WS, PATH, () => false);
    expect(store.noteFileChanged(WS, PATH, idle)).toBe(false);
    expect(store.getState()).toEqual({ status: "none" });
  });

  it("AC6: an event for ANOTHER doc's path never defers (dirty editor on doc A, change on doc B)", () => {
    const store = createRemoteUpdateStore();
    store.registerDirtyProvider(WS, "a.md", () => true);
    expect(store.noteFileChanged(WS, "b.md", idle)).toBe(false);
    expect(store.noteFileChanged("ws-other", "a.md", idle)).toBe(false);
    expect(store.getState()).toEqual({ status: "none" });
  });

  it("does not defer while saving/stale/failed (dirty) — existing flows keep today's behavior", () => {
    const store = createRemoteUpdateStore();
    store.registerDirtyProvider(WS, PATH, () => true);
    expect(store.noteFileChanged(WS, PATH, saving)).toBe(false);
    expect(store.noteFileChanged(WS, PATH, stale)).toBe(false);
    expect(store.noteFileChanged(WS, PATH, failed)).toBe(false);
    expect(store.getState()).toEqual({ status: "none" });
  });

  it("repeat events for an already-pending doc coalesce (still deferred, dismissed preserved)", () => {
    const store = createRemoteUpdateStore();
    store.registerDirtyProvider(WS, PATH, () => true);
    store.noteFileChanged(WS, PATH, idle);
    store.dismiss();
    // Even while a forced save is now in flight, the pending doc keeps
    // deferring — the banner/indicator owns the doc until cleared.
    expect(store.noteFileChanged(WS, PATH, saving)).toBe(true);
    expect(store.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: true });
  });

  it("dismiss collapses the banner to the indicator (dismissed: true)", () => {
    const store = createRemoteUpdateStore();
    store.registerDirtyProvider(WS, PATH, () => true);
    store.noteFileChanged(WS, PATH, saved);
    store.dismiss();
    expect(store.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: true });
  });

  it("clear drops pending state only for the matching doc", () => {
    const store = createRemoteUpdateStore();
    store.registerDirtyProvider(WS, PATH, () => true);
    store.noteFileChanged(WS, PATH, idle);
    store.clear(WS, "other.md");
    expect(store.getState()).toMatchObject({ status: "pending" });
    store.clear(WS, PATH);
    expect(store.getState()).toEqual({ status: "none" });
  });

  it("unregister removes the provider; a replacement registration survives the old cleanup", () => {
    const store = createRemoteUpdateStore();
    const first = (): boolean => true;
    const unregisterFirst = store.registerDirtyProvider(WS, PATH, first);
    const second = (): boolean => true;
    store.registerDirtyProvider(WS, PATH, second);
    unregisterFirst(); // must NOT tear down the replacement
    expect(store.noteFileChanged(WS, PATH, idle)).toBe(true);
  });

  it("notifies subscribers on every state transition", () => {
    const store = createRemoteUpdateStore();
    store.registerDirtyProvider(WS, PATH, () => true);
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });
    store.noteFileChanged(WS, PATH, idle); // → pending
    store.dismiss(); // → dismissed
    store.dismiss(); // no-op, no notify
    store.clear(WS, PATH); // → none
    store.clear(WS, PATH); // no-op, no notify
    expect(calls).toBe(3);
    unsubscribe();
  });
});

describe("remote-update store: wouldDefer and noteHeld (live echo fix)", () => {
  it("wouldDefer answers the noteFileChanged decision without setting anything", () => {
    const store = createRemoteUpdateStore();
    store.registerDirtyProvider(WS, PATH, () => true);
    expect(store.wouldDefer(WS, PATH, saved)).toBe(true);
    expect(store.wouldDefer(WS, PATH, saving)).toBe(false);
    expect(store.getState()).toEqual({ status: "none" });
  });

  it("noteHeld records a pending refresh even while a save is in flight", () => {
    const store = createRemoteUpdateStore();
    store.registerDirtyProvider(WS, PATH, () => true);
    expect(store.noteHeld(WS, PATH, { quiet: true })).toBe(true);
    expect(store.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: false, quiet: true });
    expect(store.noteHeld(WS, PATH, { quiet: false })).toBe(true);
    expect(store.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: false });
    expect(store.noteHeld(WS, PATH, { quiet: true })).toBe(true);
    expect(store.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: false });
  });

  it("noteHeld refuses when no editor is registered for the doc", () => {
    const store = createRemoteUpdateStore();
    expect(store.noteHeld(WS, PATH, { quiet: false })).toBe(false);
    expect(store.getState()).toEqual({ status: "none" });
  });
});
