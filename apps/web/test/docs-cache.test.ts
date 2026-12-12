// @vitest-environment node
//
// Stale-while-revalidate doc-list cache: the localStorage layer (docs-cache.ts)
// plus its integration with createDocsStore's open() path.
//
// Node environment — localStorage is stubbed per test via vi.stubGlobal, the
// same idiom as comments-view-pref.test.ts, extended with length/key() so the
// eviction sweep can enumerate.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import { createDocsStore } from "../src/workspaces/docs-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import {
  DOCS_CACHE_SCHEMA_VERSION,
  MAX_CACHED_WORKSPACES,
  docsCacheKey,
  readDocsCache,
  writeDocsCache,
} from "../src/workspaces/docs-cache";
import { docsPageResponse } from "./helpers";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** In-memory localStorage stub, including the enumeration API eviction needs. */
function stubLocalStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
  });
  return store;
}

function doc(path: string): DocListItem {
  return { path, byteSize: 10, modifiedAt: "2026-06-11T00:00:00.000Z" };
}

/** Serialize a cache entry exactly as writeDocsCache would. */
function entryFor(ws: string, docs: DocListItem[], storedAt: number): string {
  return JSON.stringify({ v: DOCS_CACHE_SCHEMA_VERSION, ws, storedAt, docs });
}

/** Single-page daemon whose response resolves only when `release()` is called. */
function deferredDaemon(docs: DocListItem[]): {
  request: ReturnType<typeof vi.fn<DaemonRequest>>;
  release: () => void;
} {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = vi.fn<DaemonRequest>(async () => {
    await gate;
    return docsPageResponse(docs, null);
  });
  return { request, release };
}

describe("docs-cache persistence", () => {
  it("persists the list only after the full drain completes", async () => {
    const store = stubLocalStorage();
    const pages: Array<[DocListItem[], string | null]> = [
      [[doc("a.md")], "cur-1"],
      [[doc("b.md")], null],
    ];
    let call = 0;
    const request = vi.fn<DaemonRequest>(async () => {
      const [docs, next] = pages[call] ?? [[], null];
      call += 1;
      // Mid-drain: nothing cached yet — a partial list must never be served
      // as if it were the complete one.
      if (call === 1) expect(store.get(docsCacheKey("ws-1"))).toBeUndefined();
      return docsPageResponse(docs, next);
    });

    const docsStore = createDocsStore({ request });
    await docsStore.open("ws-1");

    expect(readDocsCache("ws-1")?.docs.map((d) => d.path)).toEqual(["a.md", "b.md"]);
  });

  it("skips persisting a list that serializes over the size cap", () => {
    const store = stubLocalStorage();
    const huge = Array.from({ length: 20_000 }, (_, i) => doc(`${"x".repeat(80)}-${i}.md`));
    writeDocsCache("ws-big", huge);
    expect(store.get(docsCacheKey("ws-big"))).toBeUndefined();
  });

  it("persists a legitimately empty list so an empty workspace also opens instantly", () => {
    stubLocalStorage();
    writeDocsCache("ws-empty", []);
    expect(readDocsCache("ws-empty")).toEqual(
      expect.objectContaining({ ws: "ws-empty", docs: [] })
    );
  });

  it("evicts the oldest entries beyond the workspace cap", () => {
    const store = stubLocalStorage();
    for (let i = 0; i < MAX_CACHED_WORKSPACES; i += 1) {
      // storedAt ascending: ws-0 is the oldest.
      store.set(docsCacheKey(`ws-${i}`), entryFor(`ws-${i}`, [doc("a.md")], 1000 + i));
    }
    writeDocsCache("ws-new", [doc("n.md")], 9999);

    const keys = [...store.keys()].sort();
    expect(keys).toHaveLength(MAX_CACHED_WORKSPACES);
    expect(keys).toContain(docsCacheKey("ws-new"));
    expect(keys).not.toContain(docsCacheKey("ws-0"));
    expect(keys).toContain(docsCacheKey("ws-1"));
  });

  it("ignores and removes a malformed entry", () => {
    const store = stubLocalStorage({ [docsCacheKey("ws-1")]: "{not json" });
    expect(readDocsCache("ws-1")).toBeNull();
    expect(store.has(docsCacheKey("ws-1"))).toBe(false);
  });

  it("ignores and removes an entry written by a different schema version", () => {
    const store = stubLocalStorage({
      [docsCacheKey("ws-1")]: JSON.stringify({
        v: DOCS_CACHE_SCHEMA_VERSION + 1,
        ws: "ws-1",
        storedAt: 1,
        docs: [doc("a.md")],
      }),
    });
    expect(readDocsCache("ws-1")).toBeNull();
    expect(store.has(docsCacheKey("ws-1"))).toBe(false);
  });

  it("ignores and removes an entry whose workspace id does not match the key", () => {
    const store = stubLocalStorage({
      [docsCacheKey("ws-1")]: entryFor("ws-other", [doc("a.md")], 1),
    });
    expect(readDocsCache("ws-1")).toBeNull();
    expect(store.has(docsCacheKey("ws-1"))).toBe(false);
  });

  // #406: a warm open must not render untitled rows that a cold open renders
  // titled — the title would read as flickering in a second after the tree.
  it("round-trips a document title", () => {
    stubLocalStorage();
    writeDocsCache("ws-1", [{ path: "specs/a.md", byteSize: 12, title: "Alpha design" }], 1);
    expect(readDocsCache("ws-1")?.docs).toEqual([
      { path: "specs/a.md", byteSize: 12, title: "Alpha design" },
    ]);
  });

  it("keeps a title-less row title-less, and discards an entry with a bad title", () => {
    stubLocalStorage();
    writeDocsCache("ws-1", [doc("a.md")], 1);
    const row = readDocsCache("ws-1")?.docs[0];
    expect(row !== undefined && "title" in row).toBe(false);

    const store = stubLocalStorage({
      [docsCacheKey("ws-2")]: JSON.stringify({
        v: DOCS_CACHE_SCHEMA_VERSION,
        ws: "ws-2",
        storedAt: 1,
        docs: [{ path: "a.md", title: 42 }],
      }),
    });
    expect(readDocsCache("ws-2")).toBeNull();
    expect(store.has(docsCacheKey("ws-2"))).toBe(false);
  });
});

describe("docs-store stale-while-revalidate", () => {
  it("renders cached docs before any fetch resolves, then swaps in fresh data", async () => {
    stubLocalStorage({
      [docsCacheKey("ws-1")]: entryFor("ws-1", [doc("cached.md")], 1),
    });
    const { request, release } = deferredDaemon([doc("fresh.md")]);

    const docsStore = createDocsStore({ request });
    const opened = docsStore.open("ws-1");

    // Synchronously after open(): cached list already renderable, no spinner.
    const warm = docsStore.getState();
    expect(warm.status).toBe("loaded");
    if (warm.status !== "loaded") throw new Error("unreachable");
    expect(warm.docs.map((d) => d.path)).toEqual(["cached.md"]);
    expect(warm.revalidating).toBe(true);

    release();
    await opened;

    const fresh = docsStore.getState();
    expect(fresh.status).toBe("loaded");
    if (fresh.status !== "loaded") throw new Error("unreachable");
    expect(fresh.docs.map((d) => d.path)).toEqual(["fresh.md"]);
    expect(fresh.revalidating).toBeUndefined();
    // The fresh list replaces the cached one in storage.
    expect(readDocsCache("ws-1")?.docs.map((d) => d.path)).toEqual(["fresh.md"]);
  });

  it("keeps showing cached docs when the background revalidation fails", async () => {
    stubLocalStorage({
      [docsCacheKey("ws-1")]: entryFor("ws-1", [doc("cached.md")], 1),
    });
    const request = vi.fn<DaemonRequest>(async () => {
      throw new Error("network down");
    });

    const docsStore = createDocsStore({ request });
    await docsStore.open("ws-1");

    const state = docsStore.getState();
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.docs.map((d) => d.path)).toEqual(["cached.md"]);
    expect(state.loadMoreFailure).toEqual({ kind: "unreachable" });
    expect(state.revalidating).toBeUndefined();
  });

  it("re-opens on retry after a failed revalidation (no cursor to resume from)", async () => {
    stubLocalStorage({
      [docsCacheKey("ws-1")]: entryFor("ws-1", [doc("cached.md")], 1),
    });
    let fail = true;
    const request = vi.fn<DaemonRequest>(async () => {
      if (fail) throw new Error("network down");
      return docsPageResponse([doc("fresh.md")], null);
    });

    const docsStore = createDocsStore({ request });
    await docsStore.open("ws-1");
    fail = false;
    await docsStore.retry();

    const state = docsStore.getState();
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.docs.map((d) => d.path)).toEqual(["fresh.md"]);
    expect(state.loadMoreFailure).toBeUndefined();
  });

  it("ignores a malformed cache entry and falls back to the cold path", async () => {
    const store = stubLocalStorage({ [docsCacheKey("ws-1")]: "}}garbage" });
    const { request, release } = deferredDaemon([doc("fresh.md")]);

    const docsStore = createDocsStore({ request });
    const opened = docsStore.open("ws-1");
    expect(docsStore.getState().status).toBe("loading");
    expect(store.has(docsCacheKey("ws-1"))).toBe(false);

    release();
    await opened;
    const state = docsStore.getState();
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.docs.map((d) => d.path)).toEqual(["fresh.md"]);
  });

  it("is a silent no-op when localStorage is unavailable", async () => {
    // No stub: `localStorage` is undefined in the node environment.
    const request = vi.fn<DaemonRequest>(async () => docsPageResponse([doc("a.md")], null));
    const docsStore = createDocsStore({ request });
    await docsStore.open("ws-1");
    const state = docsStore.getState();
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.docs.map((d) => d.path)).toEqual(["a.md"]);
    expect(state.revalidating).toBeUndefined();
  });
});
