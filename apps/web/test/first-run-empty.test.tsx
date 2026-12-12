// @vitest-environment jsdom
//
// The first-run empty state (P5 shell-wiring). Invariants asserted here:
//   1. Both buttons call their handlers.
//   2. With `onConnectAgent: null` the card links to the ai-assistants Help
//      topic instead of offering the button.
//   3. useDocListLoadedEmpty is true ONLY for a completely loaded, empty
//      list: never while loading, draining, revalidating or failed.
//   4. LandingFirstRun offers "Connect an agent" to an owner (it opens
//      ?settings=agents), the Help link to anyone else, and nothing while the
//      caller is still loading.

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { DocsState, DocsStore } from "../src/workspaces/docs-store";
import type { DocTreeStore } from "../src/workspaces/doc-tree-store";
import { createCloudAuthStore } from "../src/workspaces/cloud-auth-store";
import { FirstRunEmpty, LandingFirstRun, useDocListLoadedEmpty } from "../src/ui/first-run-empty";
import { HELP_OPEN_EVENT, type HelpOpenDetail } from "../src/ui/help-link";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

describe("FirstRunEmpty", () => {
  it("says nothing is here yet, and both buttons call their handlers", () => {
    const onNewDocument = vi.fn();
    const onConnectAgent = vi.fn();
    render(<FirstRunEmpty onNewDocument={onNewDocument} onConnectAgent={onConnectAgent} />);
    expect(screen.getByRole("heading", { name: "Nothing here yet" })).toBeTruthy();
    expect(screen.getByText("Create your first document, or connect an agent so it can write here.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create your first document" }));
    expect(onNewDocument).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Connect an agent" }));
    expect(onConnectAgent).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "How agents connect" })).toBeNull();
  });

  it("with onConnectAgent null, shows the 'How agents connect' help link instead", () => {
    const topics: string[] = [];
    const listener = (e: Event) => topics.push((e as CustomEvent<HelpOpenDetail>).detail.topicId);
    window.addEventListener(HELP_OPEN_EVENT, listener);
    try {
      render(<FirstRunEmpty onNewDocument={() => {}} onConnectAgent={null} />);
      expect(screen.queryByRole("button", { name: "Connect an agent" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "How agents connect" }));
      expect(topics).toEqual(["ai-assistants"]);
    } finally {
      window.removeEventListener(HELP_OPEN_EVENT, listener);
    }
  });
});

// ---------------------------------------------------------------------------
// useDocListLoadedEmpty
// ---------------------------------------------------------------------------

const WS = "01WSFIRSTRUN00000000000000";
const DOC: DocListItem = { path: "a.md", byteSize: 1 } as DocListItem;

function fakeDocsStore(initial: DocsState) {
  let state = initial;
  const listeners = new Set<() => void>();
  const store = {
    getState: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  } as unknown as DocsStore;
  return {
    store,
    set(next: DocsState) {
      state = next;
      for (const fn of [...listeners]) fn();
    },
  };
}

function fakeTree(initial: DocsStore | undefined) {
  let docs = initial;
  const listeners = new Set<() => void>();
  const tree = {
    ensureWorkspace: () => {
      throw new Error("the hook must never create a store");
    },
    getWorkspace: (ws: string) => (ws === WS ? docs : undefined),
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  } as unknown as DocTreeStore;
  return {
    tree,
    add(store: DocsStore) {
      docs = store;
      for (const fn of [...listeners]) fn();
    },
  };
}

const loaded = (docs: DocListItem[], extra: Partial<Extract<DocsState, { status: "loaded" }>> = {}): DocsState => ({
  status: "loaded",
  ws: WS,
  docs,
  nextCursor: null,
  loadingMore: false,
  ...extra,
});

describe("useDocListLoadedEmpty", () => {
  it("is true only for a completely loaded, empty list", () => {
    const docs = fakeDocsStore({ status: "loading", ws: WS });
    const { tree } = fakeTree(docs.store);
    const { result } = renderHook(() => useDocListLoadedEmpty(tree, WS));
    expect(result.current).toBe(false);

    act(() => docs.set(loaded([])));
    expect(result.current).toBe(true);

    act(() => docs.set(loaded([], { nextCursor: "c2" })));
    expect(result.current).toBe(false);

    act(() => docs.set(loaded([], { revalidating: true })));
    expect(result.current).toBe(false);

    act(() => docs.set(loaded([DOC])));
    expect(result.current).toBe(false);

    act(() => docs.set({ status: "failed", ws: WS, failure: { kind: "network" } } as unknown as DocsState));
    expect(result.current).toBe(false);
  });

  it("is false for a null workspace and follows a store that is ensured later", () => {
    const { tree, add } = fakeTree(undefined);
    const { result, rerender } = renderHook(({ ws }: { ws: string | null }) => useDocListLoadedEmpty(tree, ws), {
      initialProps: { ws: null as string | null },
    });
    expect(result.current).toBe(false);
    rerender({ ws: WS });
    expect(result.current).toBe(false);

    const docs = fakeDocsStore({ status: "loading", ws: WS });
    act(() => add(docs.store));
    expect(result.current).toBe(false);
    act(() => docs.set(loaded([])));
    expect(result.current).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// LandingFirstRun
// ---------------------------------------------------------------------------

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function requestFor(role: "owner" | "editor", gate?: Promise<void>): DaemonRequest {
  return (async (path: string) => {
    if (gate !== undefined) await gate;
    if (path === "/v1/identity") return json({ principalId: "m-me", displayName: "Me" });
    if (path === "/v1/instance/members") {
      return json({ members: [{ id: "m-me", displayName: "Me", role, disabled: false }] });
    }
    return json({ code: "not_found" }, 404);
  }) as unknown as DaemonRequest;
}

function localAuth() {
  return createCloudAuthStore(async () => json({ code: "not_found" }, 404));
}

describe("LandingFirstRun", () => {
  it("an owner gets 'Connect an agent', which opens ?settings=agents", async () => {
    const auth = localAuth();
    await auth.load();
    const onNewDocument = vi.fn();
    render(<LandingFirstRun request={requestFor("owner")} cloudAuthStore={auth} onNewDocument={onNewDocument} />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect an agent" }));
    expect(new URLSearchParams(window.location.search).get("settings")).toBe("agents");
    fireEvent.click(screen.getByRole("button", { name: "Create your first document" }));
    expect(onNewDocument).toHaveBeenCalledTimes(1);
  });

  it("a non-owner gets the Help link, and nothing renders while the caller loads", async () => {
    const auth = localAuth();
    await auth.load();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    render(<LandingFirstRun request={requestFor("editor", gate)} cloudAuthStore={auth} onNewDocument={() => {}} />);
    expect(screen.queryByRole("heading", { name: "Nothing here yet" })).toBeNull();
    release();
    expect(await screen.findByRole("button", { name: "How agents connect" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Connect an agent" })).toBeNull());
  });
});
