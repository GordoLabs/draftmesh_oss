// Issue #450 — DocsStore.refresh(ws) and the tree re-list scheduler.
//
// A file written to disk never reached the Files tree until a reload: the
// listing had no refresh verb that a background signal could call, and
// open() flips the tree to "loading" when there is no warm cache. refresh()
// is the silent re-list `workspace.paths.changed` (and window focus) drive:
// the list stays on screen, the fresh one is swapped in wholesale, a failure
// is swallowed, and a drain already in flight gets the refresh queued behind
// it rather than dropped.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import { createDocsStore, type DocsState, type DocsStore } from "../src/workspaces/docs-store";
import { createTreeRelistScheduler } from "../src/workspaces/tree-relist";
import type { DaemonRequest } from "../src/connection/connection-store";
import { docsPageResponse } from "./helpers";

function doc(path: string): DocListItem {
  return { path, byteSize: 10, modifiedAt: "2026-09-24T00:00:00.000Z" };
}

/** A one-page daemon whose listing is whatever `docs` holds at request time. */
function liveDaemon(docs: DocListItem[]): ReturnType<typeof vi.fn<DaemonRequest>> {
  return vi.fn<DaemonRequest>(async () => docsPageResponse([...docs], null));
}

function paths(state: DocsState): string[] {
  return state.status === "loaded" ? state.docs.map((d) => d.path) : [];
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DocsStore.refresh (issue #450)", () => {
  it("picks up a path added after open(), without ever leaving the loaded state", async () => {
    const docs = [doc("docs/decisions/0001-auth.md")];
    const request = liveDaemon(docs);
    const store = createDocsStore({ request });
    await store.open("ws-1");

    const seen: DocsState["status"][] = [];
    store.subscribe(() => seen.push(store.getState().status));

    docs.push(doc("docs/decisions/0002-scoped-tokens.md"));
    await store.refresh("ws-1");

    expect(request).toHaveBeenCalledTimes(2);
    expect(paths(store.getState())).toEqual([
      "docs/decisions/0001-auth.md",
      "docs/decisions/0002-scoped-tokens.md",
    ]);
    // Never a flash to "loading" — the rows stay on screen throughout.
    expect(seen.every((s) => s === "loaded")).toBe(true);
    const state = store.getState();
    expect(state.status === "loaded" && state.revalidating).toBeFalsy();
  });

  it("drops a removed path", async () => {
    const docs = [doc("a.md"), doc("b.md")];
    const store = createDocsStore({ request: liveDaemon(docs) });
    await store.open("ws-1");

    docs.splice(0, 1);
    await store.refresh("ws-1");

    expect(paths(store.getState())).toEqual(["b.md"]);
  });

  it("drains every page of the fresh listing", async () => {
    const docs = ["a.md", "b.md", "c.md"].map(doc);
    const request = vi.fn<DaemonRequest>(async (path) => {
      const cursor = new URL(`http://127.0.0.1${path}`).searchParams.get("cursor");
      const start = cursor === null ? 0 : Number(cursor);
      const next = start + 2 < docs.length ? String(start + 2) : null;
      return docsPageResponse(docs.slice(start, start + 2), next);
    });
    const store = createDocsStore({ request, pageSize: 2 });
    await store.open("ws-1");
    expect(paths(store.getState())).toEqual(["a.md", "b.md", "c.md"]);

    docs.push(doc("d.md"));
    await store.refresh("ws-1");

    expect(paths(store.getState())).toEqual(["a.md", "b.md", "c.md", "d.md"]);
    const state = store.getState();
    expect(state.status === "loaded" && state.nextCursor).toBeNull();
  });

  it("an unchanged listing notifies no subscriber (the focus fallback re-renders nothing)", async () => {
    const store = createDocsStore({ request: liveDaemon([doc("a.md")]) });
    await store.open("ws-1");
    const before = store.getState();
    const listener = vi.fn();
    store.subscribe(listener);

    await store.refresh("ws-1");

    expect(listener).not.toHaveBeenCalled();
    expect(store.getState()).toBe(before);
  });

  it("a failed re-list keeps the list on screen and raises no failure banner", async () => {
    let fail = false;
    const request = vi.fn<DaemonRequest>(async () => {
      if (fail) throw new Error("offline");
      return docsPageResponse([doc("a.md")], null);
    });
    const store = createDocsStore({ request });
    await store.open("ws-1");

    fail = true;
    await store.refresh("ws-1");

    const state = store.getState();
    expect(paths(state)).toEqual(["a.md"]);
    expect(state.status === "loaded" && state.loadMoreFailure).toBeUndefined();
  });

  it("is a no-op for a store that never loaded, or holds another workspace", async () => {
    const request = liveDaemon([doc("a.md")]);
    const store = createDocsStore({ request });

    await store.refresh("ws-1"); // idle
    expect(request).not.toHaveBeenCalled();

    await store.open("ws-1");
    await store.refresh("ws-OTHER");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("a refresh asked for while open()'s drain is in flight is queued and runs after it", async () => {
    const docs = [doc("a.md")];
    let release: (() => void) | null = null;
    let calls = 0;
    const request = vi.fn<DaemonRequest>(async () => {
      calls += 1;
      // The FIRST page answers with the listing as it stood when it was read,
      // then waits — the new file lands while it is on the wire.
      const snapshot = [...docs];
      if (calls === 1) await new Promise<void>((r) => (release = r));
      return docsPageResponse(snapshot, null);
    });
    const store: DocsStore = createDocsStore({ request });
    const opening = store.open("ws-1");
    await vi.waitFor(() => expect(release).not.toBeNull());

    docs.push(doc("new.md"));
    await store.refresh("ws-1"); // queued, not dropped
    expect(request).toHaveBeenCalledTimes(1);

    release!();
    await opening;
    await vi.waitFor(() => expect(paths(store.getState())).toEqual(["a.md", "new.md"]));
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("createTreeRelistScheduler (issue #450)", () => {
  it("coalesces a burst into one refresh per workspace, and never creates a store", () => {
    vi.useFakeTimers();
    const refreshA = vi.fn(async () => {});
    const stores = new Map<string, Pick<DocsStore, "refresh">>([["ws-A", { refresh: refreshA }]]);
    const scheduler = createTreeRelistScheduler({
      treeStore: { getWorkspace: (ws) => stores.get(ws) as DocsStore | undefined },
      debounceMs: 100,
    });

    scheduler.schedule("ws-A");
    scheduler.schedule("ws-A");
    scheduler.schedule("ws-NEVER-EXPANDED");
    vi.advanceTimersByTime(99);
    expect(refreshA).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refreshA).toHaveBeenCalledTimes(1);
    expect(refreshA).toHaveBeenCalledWith("ws-A");
    expect(stores.has("ws-NEVER-EXPANDED")).toBe(false);

    scheduler.schedule("ws-A");
    scheduler.cancel();
    vi.advanceTimersByTime(500);
    expect(refreshA).toHaveBeenCalledTimes(1);
  });
});

describe("DocsStore.refresh vs retry (issue #450 review)", () => {
  it("a Retry clicked while a refresh is draining never leaves the tree missing rows", async () => {
    // Two pages: a,b | c,d. open() loads page 1 and fails page 2 (the retry
    // banner). A refresh then starts; its page-1 fetch is held on the wire
    // while the user clicks Retry, whose resumed page-2 drain lands first.
    const docs = ["a.md", "b.md", "c.md", "d.md"].map(doc);
    let failPage2 = true;
    let holdRefreshPage1 = false;
    let releaseRefresh: (() => void) | null = null;
    const request = vi.fn<DaemonRequest>(async (path) => {
      const cursor = new URL(`http://127.0.0.1${path}`).searchParams.get("cursor");
      const start = cursor === null ? 0 : Number(cursor);
      if (start === 2 && failPage2) throw new Error("offline");
      if (start === 0 && holdRefreshPage1) {
        holdRefreshPage1 = false;
        await new Promise<void>((r) => (releaseRefresh = r));
      }
      const next = start + 2 < docs.length ? String(start + 2) : null;
      return docsPageResponse(docs.slice(start, start + 2), next);
    });
    const store = createDocsStore({ request, pageSize: 2 });
    await store.open("ws-1");
    const failed = store.getState();
    expect(failed.status === "loaded" && failed.loadMoreFailure).toBeTruthy();
    expect(paths(failed)).toEqual(["a.md", "b.md"]);

    failPage2 = false;
    holdRefreshPage1 = true;
    const refreshing = store.refresh("ws-1");
    await vi.waitFor(() => expect(releaseRefresh).not.toBeNull());

    const retrying = store.retry();
    await Promise.resolve();
    releaseRefresh!();
    await Promise.all([refreshing, retrying]);
    await vi.waitFor(() => {
      const s = store.getState();
      expect(s.status === "loaded" && !s.loadingMore && s.nextCursor === null).toBe(true);
    });

    const s = store.getState();
    expect(paths(s)).toEqual(["a.md", "b.md", "c.md", "d.md"]);
    expect(s.status === "loaded" && s.loadMoreFailure).toBeFalsy();
  });
});
