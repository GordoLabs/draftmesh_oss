// @vitest-environment node
// The live channel's reconcile of the open document: our own autosave's
// echo arrives after the PUT returned while the writer keeps typing. It must
// raise neither "This document was updated in the cloud" nor "Live updates
// unavailable"; a real change must still be announced or refreshed.
import { describe, expect, it, vi } from "vitest";
import { isOwnSaveEcho, reconcileOpenDocument, trackSupersededSaves } from "../src/workspaces/reconcile-open-document";
import { createRemoteUpdateStore } from "../src/workspaces/remote-update-store";
import type { DocReadState, ObservedDocVersion } from "../src/workspaces/doc-read-store";
import type { DocSaveState } from "../src/workspaces/doc-save-store";

const WS = "ws-1";
const PATH = "notes/plan.md";

const loaded = { status: "loaded", ws: WS, path: PATH } as unknown as DocReadState;
const saved = (buffer: string, versionId: string): DocSaveState =>
  ({ status: "saved", ws: WS, path: PATH, versionId, buffer, contentHash: "" });
const saving = (buffer: string, baseVersionId: string): DocSaveState =>
  ({ status: "saving", ws: WS, path: PATH, buffer, baseVersionId });

function setup(opts: {
  save: DocSaveState;
  dirty: boolean;
  observed?: ObservedDocVersion | null;
  authority?: "allowed" | "access_lost" | "unavailable";
  register?: boolean;
  onRecheck?: () => void;
}) {
  let save = opts.save;
  let dirty = opts.dirty;
  const remoteUpdate = createRemoteUpdateStore();
  if (opts.register !== false) remoteUpdate.registerDirtyProvider(WS, PATH, () => dirty);
  const silentRefresh = vi.fn(async () => {});
  const recheckAuthorization = vi.fn(async (_ws: string, _path: string, observe?: (doc: ObservedDocVersion) => void) => {
    opts.onRecheck?.();
    if (opts.observed != null) observe?.(opts.observed);
    return opts.authority ?? "allowed";
  });
  const stores = {
    docRead: { getState: () => loaded, silentRefresh, recheckAuthorization },
    docSave: { getState: () => save },
    remoteUpdate,
  };
  return {
    stores,
    remoteUpdate,
    silentRefresh,
    recheckAuthorization,
    setSave: (next: DocSaveState) => { save = next; },
    setDirty: (next: boolean) => { dirty = next; },
  };
}

describe("isOwnSaveEcho", () => {
  it("matches the saved version or the saved bytes, and only for the same document", () => {
    const s = saved("hello", "V2");
    expect(isOwnSaveEcho({ versionId: "V2", content: "other" }, s, WS, PATH)).toBe(true);
    expect(isOwnSaveEcho({ versionId: "V9", content: "hello" }, s, WS, PATH)).toBe(true);
    expect(isOwnSaveEcho({ versionId: "V3", content: "hello plus theirs" }, s, WS, PATH)).toBe(false);
    expect(isOwnSaveEcho({ versionId: "V2", content: "hello" }, s, WS, "other.md")).toBe(false);
  });

  it("while a save is in flight, matches its base version or its bytes", () => {
    const s = saving("hello world", "V2");
    expect(isOwnSaveEcho({ versionId: "V2", content: "hello" }, s, WS, PATH)).toBe(true);
    expect(isOwnSaveEcho({ versionId: "V3", content: "hello world" }, s, WS, PATH)).toBe(true);
    expect(isOwnSaveEcho({ versionId: "V3", content: "theirs" }, s, WS, PATH)).toBe(false);
  });

  it("never matches a refused or failed save, or no save", () => {
    const o = { versionId: "V2", content: "x" };
    expect(isOwnSaveEcho(o, { status: "idle" }, WS, PATH)).toBe(false);
    expect(isOwnSaveEcho(o, { status: "stale", ws: WS, path: PATH, buffer: "x" } as unknown as DocSaveState, WS, PATH)).toBe(false);
    expect(isOwnSaveEcho(o, { status: "failed", ws: WS, path: PATH, buffer: "x" } as unknown as DocSaveState, WS, PATH)).toBe(false);
  });
});

describe("reconcileOpenDocument", () => {
  it("our own save's echo while the writer keeps typing: no banner, no refresh", async () => {
    const t = setup({ save: saved("hello", "V2"), dirty: true, observed: { versionId: "V2", content: "hello" } });
    expect(await reconcileOpenDocument(t.stores, WS, PATH, "changed")).toBe("applied");
    expect(t.remoteUpdate.getState()).toEqual({ status: "none" });
    expect(t.silentRefresh).not.toHaveBeenCalled();
  });

  it("the echo of the previous save while the next one is in flight: no banner", async () => {
    const t = setup({ save: saving("hello world", "V2"), dirty: true, observed: { versionId: "V2", content: "hello" } });
    expect(await reconcileOpenDocument(t.stores, WS, PATH, "changed")).toBe("applied");
    expect(t.remoteUpdate.getState()).toEqual({ status: "none" });
  });

  it("matches a save that settled while the recheck ran", async () => {
    const t = setup({
      save: saving("hello world", "V2"),
      dirty: true,
      observed: { versionId: "V3", content: "hello world" },
    });
    t.recheckAuthorization.mockImplementationOnce(async (_ws, _path, observe) => {
      t.setSave(saved("hello world", "V3"));
      observe?.({ versionId: "V3", content: "hello world" });
      return "allowed";
    });
    expect(await reconcileOpenDocument(t.stores, WS, PATH, "changed")).toBe("applied");
    expect(t.remoteUpdate.getState()).toEqual({ status: "none" });
  });

  it("a foreign edit under a dirty buffer still shows the updated-in-the-cloud banner", async () => {
    const t = setup({ save: saved("hello", "V2"), dirty: true, observed: { versionId: "V3", content: "hello, theirs" } });
    expect(await reconcileOpenDocument(t.stores, WS, PATH, "changed")).toBe("deferred");
    expect(t.remoteUpdate.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: false });
    expect(t.silentRefresh).not.toHaveBeenCalled();
  });

  it("a foreign edit during a save in flight is held as pending, never dropped", async () => {
    const t = setup({ save: saving("hello world", "V2"), dirty: true, observed: { versionId: "V3", content: "theirs" } });
    expect(await reconcileOpenDocument(t.stores, WS, PATH, "changed")).toBe("deferred");
    expect(t.remoteUpdate.getState()).toMatchObject({ status: "pending", ws: WS, path: PATH });
  });

  it("a reconnect during a save in flight is held quietly", async () => {
    const t = setup({ save: saving("hello world", "V2"), dirty: false, observed: { versionId: "V3", content: "theirs" } });
    expect(await reconcileOpenDocument(t.stores, WS, PATH, "ready")).toBe("deferred");
    expect(t.remoteUpdate.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: false, quiet: true });
  });

  it("a clean editor refreshes silently without a recheck", async () => {
    const t = setup({ save: saved("hello", "V2"), dirty: false });
    expect(await reconcileOpenDocument(t.stores, WS, PATH, "changed")).toBe("applied");
    expect(t.silentRefresh).toHaveBeenCalledWith(WS, PATH);
    expect(t.recheckAuthorization).not.toHaveBeenCalled();
  });

  it("an editor that went clean during the recheck refreshes instead of flashing a banner", async () => {
    const t = setup({
      save: saved("hello", "V2"),
      dirty: true,
      observed: { versionId: "V3", content: "theirs" },
      onRecheck: () => t.setDirty(false),
    });
    expect(await reconcileOpenDocument(t.stores, WS, PATH, "changed")).toBe("applied");
    expect(t.silentRefresh).toHaveBeenCalledTimes(1);
    expect(t.remoteUpdate.getState()).toEqual({ status: "none" });
  });

  it("a refused recheck is access_lost; an unchecked one throws (the visible fallback)", async () => {
    const lost = setup({ save: saved("hello", "V2"), dirty: true, authority: "access_lost" });
    expect(await reconcileOpenDocument(lost.stores, WS, PATH, "changed")).toBe("access_lost");
    const down = setup({ save: saved("hello", "V2"), dirty: true, authority: "unavailable" });
    await expect(reconcileOpenDocument(down.stores, WS, PATH, "changed")).rejects.toThrow();
    expect(down.remoteUpdate.getState()).toEqual({ status: "none" });
  });

  it("an unparsed recheck body is treated as a real change", async () => {
    const t = setup({ save: saved("hello", "V2"), dirty: true, observed: null });
    expect(await reconcileOpenDocument(t.stores, WS, PATH, "changed")).toBe("deferred");
    expect(t.remoteUpdate.getState()).toMatchObject({ status: "pending" });
  });

  it("throws when nothing could hold the refresh (no editor registered)", async () => {
    const t = setup({ save: saving("x", "V2"), dirty: true, register: false, observed: { versionId: "V3", content: "theirs" } });
    await expect(reconcileOpenDocument(t.stores, WS, PATH, "changed")).rejects.toThrow();
  });
});

describe("a foreign revert to our last saved bytes (review of #1732)", () => {
  function readStore(initial: DocReadState) {
    let state = initial;
    const listeners = new Set<() => void>();
    return {
      getState: () => state,
      subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
      set(next: DocReadState) { state = next; for (const l of [...listeners]) l(); },
    };
  }
  const loadedAt = (versionId: string, content: string) =>
    ({ status: "loaded", ws: WS, path: PATH, versionId, content }) as unknown as DocReadState;

  it("marks a save superseded only when the editor adopts another version", () => {
    const save = saved("B1", "V1");
    const read = readStore(loadedAt("V0", "B0"));
    const tracker = trackSupersededSaves(read, { getState: () => save });
    read.set(loadedAt("V1", "B1")); // adopting our own save is not a move
    expect(tracker.superseded(save)).toBe(false);
    read.set(loadedAt("V1", "B1")); // capability-only refresh
    expect(tracker.superseded(save)).toBe(false);
    read.set(loadedAt("VX", "BX")); // someone else's version taken in
    expect(tracker.superseded(save)).toBe(true);
    expect(tracker.superseded(saved("B2", "V2"))).toBe(false);
    tracker.stop();
  });

  it("after adopting a collaborator's version, their revert to our old bytes is announced, not swallowed", async () => {
    const t = setup({ save: saved("B1", "V1"), dirty: true, observed: { versionId: "VY", content: "B1" } });
    const read = readStore(loadedAt("V1", "B1"));
    const tracker = trackSupersededSaves(read, t.stores.docSave);
    read.set(loadedAt("VX", "BX"));
    const result = await reconcileOpenDocument({ ...t.stores, superseded: tracker.superseded }, WS, PATH, "changed");
    expect(result).toBe("deferred");
    expect(t.remoteUpdate.getState()).toEqual({ status: "pending", ws: WS, path: PATH, dismissed: false });
    tracker.stop();
  });

  it("the plain echo still matches by bytes when another document moved the workspace version", async () => {
    const t = setup({ save: saved("B1", "V1"), dirty: true, observed: { versionId: "V5", content: "B1" } });
    const read = readStore(loadedAt("V0", "B0"));
    const tracker = trackSupersededSaves(read, t.stores.docSave);
    expect(await reconcileOpenDocument({ ...t.stores, superseded: tracker.superseded }, WS, PATH, "changed")).toBe("applied");
    expect(t.remoteUpdate.getState()).toEqual({ status: "none" });
    tracker.stop();
  });
});
