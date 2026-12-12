// Docs-store state machine tests (node environment — pagination, cursor
// discipline, stale-drop, and failure classification; the rendered-UI half
// lives in workspace-screens.test.tsx).

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import { createDocsStore, parseDocListPage } from "../src/workspaces/docs-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";
import { docsPageResponse, notFoundResponse } from "./helpers";

function recordingTelemetry(): {
  telemetry: Telemetry;
  events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }>;
} {
  const events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }> = [];
  return {
    telemetry: {
      emit(event, tags) {
        events.push(tags === undefined ? { event } : { event, tags });
      },
    },
    events,
  };
}

function doc(path: string): DocListItem {
  return { path, byteSize: 100, modifiedAt: "2026-06-11T00:00:00.000Z" };
}

/**
 * Keyset-paginating stub daemon for one workspace's docs. Cursors are minted
 * server-side as opaque strings and tracked in a map — a request carrying a
 * cursor the server never issued gets a 400, exactly like the real daemon.
 */
function pagedDaemon(
  docs: DocListItem[],
  pageSize: number
): { request: ReturnType<typeof vi.fn<DaemonRequest>>; issuedCursors: string[] } {
  const cursorToStart = new Map<string, number>();
  const issuedCursors: string[] = [];
  let minted = 0;
  const request = vi.fn<DaemonRequest>(async (path) => {
    const url = new URL(`http://127.0.0.1${path}`);
    const cursor = url.searchParams.get("cursor");
    const start = cursor === null ? 0 : cursorToStart.get(cursor);
    if (start === undefined) {
      // Forged/unknown cursor — the daemon would reject it as bad_request.
      return new Response(JSON.stringify({ error: "bad cursor in test stub" }), { status: 400 });
    }
    const page = docs.slice(start, start + pageSize);
    const end = start + pageSize;
    let nextCursor: string | null = null;
    if (end < docs.length) {
      minted += 1;
      nextCursor = `srv-opaque-${minted}`;
      cursorToStart.set(nextCursor, end);
      issuedCursors.push(nextCursor);
    }
    return docsPageResponse(page, nextCursor);
  });
  return { request, issuedCursors };
}

const FIVE_DOCS = ["a.md", "b.md", "c.md", "d.md", "e.md"].map(doc);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("docs store pagination", () => {
  it("pageSize=2 over 5 docs: 3 fetches partition the set with no overlap and stop at nextCursor null", async () => {
    const { request } = pagedDaemon(FIVE_DOCS, 2);
    const store = createDocsStore({ request, pageSize: 2 });

    await store.open("ws-1");
    await store.loadMore();
    await store.loadMore();

    expect(request).toHaveBeenCalledTimes(3);
    const state = store.getState();
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") throw new Error("unreachable");
    // Union equals all five with no overlap and no omission.
    const paths = state.docs.map((d) => d.path);
    expect(paths).toHaveLength(5);
    expect(new Set(paths).size).toBe(5);
    expect(paths).toEqual(FIVE_DOCS.map((d) => d.path));
    // Third response signalled explicit exhaustion.
    expect(state.nextCursor).toBeNull();

    // Exhausted: a fourth loadMore issues no further fetch.
    await store.loadMore();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("follow-up pages send only the server-issued cursor, never a synthesized one", async () => {
    const { request, issuedCursors } = pagedDaemon(FIVE_DOCS, 2);
    const store = createDocsStore({ request, pageSize: 2 });

    await store.open("ws-1");
    await store.loadMore();

    expect(request.mock.calls.length).toBeGreaterThanOrEqual(2);
    const firstUrl = new URL(`http://127.0.0.1${request.mock.calls[0]?.[0] ?? ""}`);
    expect(firstUrl.searchParams.get("cursor")).toBeNull();
    const secondUrl = new URL(`http://127.0.0.1${request.mock.calls[1]?.[0] ?? ""}`);
    // String-equal to the cursor the page-1 body issued — not decoded, not rebuilt.
    expect(secondUrl.searchParams.get("cursor")).toBe(issuedCursors[0]);
  });

  it("duplicate paths across pages are not accumulated twice", async () => {
    // An untrusted seam could repeat a path across pages; accumulation keys on
    // path, so the duplicate never produces a second row (or duplicate key).
    let call = 0;
    const request = vi.fn<DaemonRequest>(async () => {
      call += 1;
      if (call === 1) return docsPageResponse([doc("a.md"), doc("b.md")], "cursor-1");
      return docsPageResponse([doc("b.md"), doc("c.md")], null);
    });
    const store = createDocsStore({ request });

    await store.open("ws-1");
    await store.loadMore();

    const state = store.getState();
    if (state.status !== "loaded") throw new Error("expected loaded");
    expect(state.docs.map((d) => d.path)).toEqual(["a.md", "b.md", "c.md"]);
  });
});

describe("docs store classification", () => {
  it("empty page is loaded-empty success, not an error", async () => {
    const request = vi.fn<DaemonRequest>(async () => docsPageResponse([], null));
    const store = createDocsStore({ request });

    await store.open("ws-1");

    expect(store.getState()).toEqual({
      status: "loaded",
      ws: "ws-1",
      docs: [],
      nextCursor: null,
      loadingMore: false,
    });
  });

  it("404 not_found envelope is a failure distinct from empty", async () => {
    const distinctMessage = "daemon-distinct-message-404-docs-k3";
    const request = vi.fn<DaemonRequest>(async () => notFoundResponse(distinctMessage));
    const store = createDocsStore({ request });

    await store.open("ws-unknown");

    const state = store.getState();
    expect(state.status).toBe("failed");
    if (state.status !== "failed") throw new Error("unreachable");
    expect(state.failure.kind).toBe("envelope");
    if (state.failure.kind !== "envelope") throw new Error("unreachable");
    expect(state.failure.envelope.code).toBe("not_found");
    // Body message verbatim — never re-derived.
    expect(state.failure.envelope.message).toBe(distinctMessage);
  });

  it("transport failure classifies unreachable and retry() re-issues the request", async () => {
    let failNext = true;
    const request = vi.fn<DaemonRequest>(async () => {
      if (failNext) {
        failNext = false;
        throw new TypeError("fetch failed");
      }
      return docsPageResponse([doc("a.md")], null);
    });
    const store = createDocsStore({ request });

    await store.open("ws-1");
    expect(store.getState()).toEqual({
      status: "failed",
      ws: "ws-1",
      failure: { kind: "unreachable" },
    });

    await store.retry();
    expect(request).toHaveBeenCalledTimes(2);
    const state = store.getState();
    if (state.status !== "loaded") throw new Error("expected loaded after retry");
    expect(state.docs.map((d) => d.path)).toEqual(["a.md"]);
  });
});

describe("docs store mid-load failure (NFR §67 never-discard-to-empty)", () => {
  it("page-2 failure keeps partial docs from page 1 and sets loadMoreFailure; never drops to failed", async () => {
    let call = 0;
    const request = vi.fn<DaemonRequest>(async () => {
      call += 1;
      if (call === 1) return docsPageResponse([doc("a.md"), doc("b.md")], "cursor-2");
      // Page 2 fails with transport error.
      throw new TypeError("fetch failed on page 2");
    });
    const store = createDocsStore({ request });

    await store.open("ws-1");
    const afterPage1 = store.getState();
    expect(afterPage1.status).toBe("loaded");
    if (afterPage1.status !== "loaded") throw new Error("unreachable");
    expect(afterPage1.docs.map((d) => d.path)).toEqual(["a.md", "b.md"]);
    expect(afterPage1.nextCursor).toBe("cursor-2");

    await store.loadMore();

    // Must NOT be "failed" — partial docs must be preserved.
    const afterFail = store.getState();
    expect(afterFail.status).toBe("loaded");
    if (afterFail.status !== "loaded") throw new Error("unreachable");
    // Page-1 docs are intact.
    expect(afterFail.docs.map((d) => d.path)).toEqual(["a.md", "b.md"]);
    // Cursor preserved so retry can re-issue loadMore from the right position.
    expect(afterFail.nextCursor).toBe("cursor-2");
    // loadMoreFailure set so callers can surface a retry banner.
    expect(afterFail.loadMoreFailure).toBeDefined();
    expect(afterFail.loadMoreFailure?.kind).toBe("unreachable");
    // Not in loading state.
    expect(afterFail.loadingMore).toBe(false);
  });

  it("retry() after loadMoreFailure re-issues loadMore (not open); accumulated docs preserved through retry+success", async () => {
    let call = 0;
    const request = vi.fn<DaemonRequest>(async () => {
      call += 1;
      if (call === 1) return docsPageResponse([doc("a.md")], "cursor-2");
      if (call === 2) throw new TypeError("fetch failed on page 2");
      // Third call (retry): page-2 succeeds.
      return docsPageResponse([doc("b.md")], null);
    });
    const store = createDocsStore({ request });

    // open() drains: call 1 is page 1, call 2 is the page-2 attempt that fails.
    await store.open("ws-1");
    const afterFail = store.getState();
    expect(afterFail.status).toBe("loaded");
    if (afterFail.status !== "loaded") throw new Error("unreachable");
    expect(afterFail.loadMoreFailure).toBeDefined();
    expect(request).toHaveBeenCalledTimes(2);

    await store.retry();
    expect(request).toHaveBeenCalledTimes(3);

    const afterRetry = store.getState();
    if (afterRetry.status !== "loaded") throw new Error("expected loaded after retry");
    // Both pages present — page-1 doc from original open() + page-2 doc after retry.
    expect(afterRetry.docs.map((d) => d.path)).toEqual(["a.md", "b.md"]);
    // Exhausted after successful retry.
    expect(afterRetry.nextCursor).toBeNull();
    // Failure flag cleared.
    expect(afterRetry.loadMoreFailure).toBeUndefined();
  });

  it("page-2 envelope failure also preserves partial docs", async () => {
    let call = 0;
    const request = vi.fn<DaemonRequest>(async () => {
      call += 1;
      if (call === 1) return docsPageResponse([doc("a.md")], "cursor-2");
      return notFoundResponse("workspace vanished mid-page");
    });
    const store = createDocsStore({ request });

    await store.open("ws-1");
    await store.loadMore();

    const state = store.getState();
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.docs.map((d) => d.path)).toEqual(["a.md"]);
    expect(state.loadMoreFailure?.kind).toBe("envelope");
    if (state.loadMoreFailure?.kind !== "envelope") throw new Error("unreachable");
    expect(state.loadMoreFailure.envelope.code).toBe("not_found");
  });
});

describe("docs store stale-drop", () => {
  it("a late page from a previous workspace is dropped on switch", async () => {
    let resolveA: (res: Response) => void = () => {};
    const request = vi.fn<DaemonRequest>((path) => {
      if (path.includes("ws-old")) {
        return new Promise<Response>((resolve) => (resolveA = resolve));
      }
      return Promise.resolve(docsPageResponse([doc("new.md")], null));
    });
    const { telemetry, events } = recordingTelemetry();
    const store = createDocsStore({ request, telemetry });

    const openOld = store.open("ws-old"); // hangs until we resolve it
    await store.open("ws-new"); // wins the generation race

    const afterSwitch = store.getState();
    if (afterSwitch.status !== "loaded") throw new Error("expected loaded for ws-new");
    expect(afterSwitch.ws).toBe("ws-new");
    const eventsBeforeLate = events.length;

    // The previous workspace's page finally arrives — it must be dropped
    // silently: no state change, no telemetry.
    resolveA(docsPageResponse([doc("old.md")], null));
    await openOld;

    expect(store.getState()).toBe(afterSwitch);
    expect(store.getState().status === "loaded" && store.getState()).toMatchObject({
      ws: "ws-new",
      docs: [expect.objectContaining({ path: "new.md" })],
    });
    expect(events).toHaveLength(eventsBeforeLate);
    expect(events.every((e) => e.tags?.["ws"] !== "ws-old")).toBe(true);
  });
});

describe("docs store telemetry privacy", () => {
  it("docs telemetry tags carry opaque ws, page, bucket — never a file path", async () => {
    const distinctive = [doc("secret-notes/plan-alpha.md"), doc("secret-notes/plan-beta.md")];
    let call = 0;
    const request = vi.fn<DaemonRequest>(async () => {
      call += 1;
      if (call === 1) return docsPageResponse([distinctive[0] as DocListItem], "cursor-1");
      return docsPageResponse([distinctive[1] as DocListItem], null);
    });
    const { telemetry, events } = recordingTelemetry();
    const store = createDocsStore({ request, telemetry });

    await store.open("01WSOPAQUEIDXXXXXXXXXXXXXX");
    await store.loadMore();

    const docEvents = events.filter((e) => e.event === "web.docs.list");
    expect(docEvents).toHaveLength(2);
    expect(docEvents[0]?.tags).toMatchObject({
      ws: "01WSOPAQUEIDXXXXXXXXXXXXXX",
      page: 1,
      docCountBucket: "1-10",
    });
    expect(docEvents[1]?.tags).toMatchObject({ page: 2, docCountBucket: "1-10" });
    for (const { tags } of events) {
      for (const value of Object.values(tags ?? {})) {
        expect(String(value)).not.toContain("secret-notes");
        expect(String(value)).not.toContain("plan-alpha");
        expect(String(value)).not.toContain("plan-beta");
        expect(String(value)).not.toContain(".md");
      }
    }
  });
});

describe("parseDocListPage optional timestamps", () => {
  it("carries createdAt through when the daemon sends it", () => {
    const page = parseDocListPage({
      docs: [{ path: "a.md", byteSize: 12, modifiedAt: "2026-06-11T00:00:00.000Z", createdAt: "2026-06-01T00:00:00.000Z" }],
      nextCursor: null,
    });

    expect(page?.docs).toEqual([
      { path: "a.md", byteSize: 12, modifiedAt: "2026-06-11T00:00:00.000Z", createdAt: "2026-06-01T00:00:00.000Z" },
    ]);
  });

  it("tolerates an absent createdAt without inventing one", () => {
    // The cloud host never sends createdAt, and neither do filesystems without
    // a birthtime — an absent field is a normal row, not a parse failure.
    const page = parseDocListPage({
      docs: [{ path: "a.md", byteSize: 12, modifiedAt: "2026-06-11T00:00:00.000Z" }],
      nextCursor: null,
    });

    expect(page?.docs).toEqual([{ path: "a.md", byteSize: 12, modifiedAt: "2026-06-11T00:00:00.000Z" }]);
    expect(page?.docs[0] && "createdAt" in page.docs[0]).toBe(false);
  });

  it("rejects the whole page when createdAt is present with the wrong type", () => {
    expect(parseDocListPage({
      docs: [{ path: "a.md", createdAt: 1749000000000 }],
      nextCursor: null,
    })).toBeNull();
  });

  // #406: the workspace map's title rides along on a listing when the host
  // already holds one. Dropping it here (which this parser used to do) is what
  // forced every surface to fall back to the file name.
  it("carries title through when the daemon sends it", () => {
    const page = parseDocListPage({
      docs: [{ path: "specs/a.md", byteSize: 12, title: "Alpha design" }],
      nextCursor: null,
    });

    expect(page?.docs).toEqual([{ path: "specs/a.md", byteSize: 12, title: "Alpha design" }]);
  });

  it("tolerates an absent title without inventing one", () => {
    // "Absent" means "not known for certain", never "untitled" — the row must
    // carry no `title` key at all so a caller can tell the two apart.
    const page = parseDocListPage({
      docs: [{ path: "specs/a.md", byteSize: 12 }],
      nextCursor: null,
    });

    expect(page?.docs).toEqual([{ path: "specs/a.md", byteSize: 12 }]);
    expect(page?.docs[0] && "title" in page.docs[0]).toBe(false);
  });

  it("rejects the whole page when title is present with the wrong type", () => {
    expect(parseDocListPage({
      docs: [{ path: "a.md", title: 42 }],
      nextCursor: null,
    })).toBeNull();
  });
});
