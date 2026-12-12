// Workspaces-store state machine tests (node environment — the wire half of
// the picker scenarios; the rendered-UI half lives in workspace-screens.test.tsx).

import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspacesStore, parseWorkspaceList } from "../src/workspaces/workspaces-store";
import { storageFactOf } from "../src/workspaces/storage-fact";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";
import {
  notFoundResponse,
  serverErrorResponse,
  workspaceRemoveResponse,
  workspaceSyncToggleResponse,
  workspacesResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

/**
 * Adapt an mswFetch stub (`typeof fetch` signature) into a
 * DaemonRequest (`(path, init) => Promise<Response>`, no base URL) — mirrors
 * pagedHistoryDaemon's `http://127.0.0.1${path}` convention in helpers.ts.
 */
function requestFrom(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>): DaemonRequest {
  return (path, init) => fetchMock(`http://127.0.0.1${path}`, init as RequestInit);
}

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

afterEach(() => {
  vi.restoreAllMocks();
});

describe("workspaces store", () => {
  it("fetch generation (#602 R4-2): advanced only by a successful list fetch, never by a failed refresh or an in-place patch", async () => {
    const wsA = wsSummary({ ws: "01WSGENAAAAAAAAAAAAAAAAAAA", path: "/Users/maya/gen" });
    let fail = false;
    const request = vi.fn<DaemonRequest>(async () => (fail ? serverErrorResponse() : workspacesResponse([wsA])));
    const store = createWorkspacesStore({ request });
    expect(store.getFetchGeneration()).toBe(0);

    await store.load();
    expect(store.getFetchGeneration()).toBe(1);

    fail = true;
    await store.refresh();
    expect(store.getState().status).toBe("loaded");
    expect(store.getFetchGeneration()).toBe(1);

    const before = store.getState();
    store.applySessionState(wsA.ws, wsA.state);
    expect(store.getState()).not.toBe(before);
    expect(store.getFetchGeneration()).toBe(1);

    await store.load();
    expect(store.getState().status).toBe("failed");
    expect(store.getFetchGeneration()).toBe(1);

    fail = false;
    await store.refresh();
    expect(store.getFetchGeneration()).toBe(2);
    await store.load();
    expect(store.getFetchGeneration()).toBe(3);
  });

  it("loads workspaces and emits web.workspaces.list with count and latency", async () => {
    const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", path: "/Users/maya/notes" });
    const wsB = wsSummary({ ws: "01WSBBBBBBBBBBBBBBBBBBBBBB", path: "/Users/maya/plans" });
    const request = vi.fn<DaemonRequest>(async () => workspacesResponse([wsA, wsB]));
    const { telemetry, events } = recordingTelemetry();
    const store = createWorkspacesStore({ request, telemetry });

    await store.load();

    const state = store.getState();
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.workspaces).toEqual([wsA, wsB]);

    expect(events).toHaveLength(1);
    const event = events[0]?.event;
    const tags = events[0]?.tags;
    expect(event).toBe("web.workspaces.list");
    expect(tags?.["count"]).toBe(2);
    expect(typeof tags?.["latencyMs"]).toBe("number");
    // Privacy: no tag value may carry a filesystem path (or any path-like value).
    for (const value of Object.values(tags ?? {})) {
      expect(String(value)).not.toContain("/");
      expect(String(value)).not.toContain("/Users/maya");
    }
  });

  it("quietly refreshes attaching rows until the daemon settles them", async () => {
    const attaching = wsSummary({ availability: "attaching" });
    const available = { ...attaching, availability: "available" as const };
    const request = vi
      .fn<DaemonRequest>()
      .mockResolvedValueOnce(workspacesResponse([attaching]))
      .mockResolvedValueOnce(workspacesResponse([available]));
    let scheduled: (() => void) | null = null;
    const store = createWorkspacesStore({
      request,
      scheduleAttachingRefresh(fn, delayMs) {
        expect(delayMs).toBe(250);
        const run = (): void => {
          scheduled = null;
          fn();
        };
        scheduled = run;
        return () => {
          if (scheduled === run) scheduled = null;
        };
      },
    });

    await store.load();
    expect(store.getState()).toEqual({ status: "loaded", workspaces: [attaching] });
    expect(scheduled).not.toBeNull();

    const refresh = scheduled as (() => void) | null;
    if (refresh === null) throw new Error("attaching refresh was not scheduled");
    refresh();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(store.getState()).toEqual({ status: "loaded", workspaces: [available] })
    );
    expect(scheduled).toBeNull();
  });

  it("empty array is loaded state, not failure", async () => {
    const request = vi.fn<DaemonRequest>(async () => workspacesResponse([]));
    const store = createWorkspacesStore({ request });

    await store.load();

    expect(store.getState()).toEqual({ status: "loaded", workspaces: [] });
  });

  it("non-ok envelope body becomes an envelope failure carried verbatim", async () => {
    const distinctMessage = "daemon-distinct-message-404-q7";
    const request = vi.fn<DaemonRequest>(async () => notFoundResponse(distinctMessage));
    const store = createWorkspacesStore({ request });

    await store.load();

    const state = store.getState();
    expect(state.status).toBe("failed");
    if (state.status !== "failed") throw new Error("unreachable");
    expect(state.failure.kind).toBe("envelope");
    if (state.failure.kind !== "envelope") throw new Error("unreachable");
    expect(state.failure.envelope.code).toBe("not_found");
    // The body's message — verbatim, never re-derived.
    expect(state.failure.envelope.message).toBe(distinctMessage);
    expect(state.failure.envelope.retryable).toBe(false);
  });

  it("transport throw and malformed 200 body both classify as unreachable", async () => {
    const throwing = vi.fn<DaemonRequest>(async () => {
      throw new TypeError("fetch failed");
    });
    const throwStore = createWorkspacesStore({ request: throwing });
    await throwStore.load();
    expect(throwStore.getState()).toEqual({
      status: "failed",
      failure: { kind: "unreachable" },
    });

    // 200 but not a valid WorkspaceSummary[] — one bad element rejects the lot.
    const malformed = vi.fn<DaemonRequest>(
      async () =>
        new Response(JSON.stringify([{ ws: "01X", path: "/p", state: "weird", syncEnabled: 1 }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    const malformedStore = createWorkspacesStore({ request: malformed });
    await malformedStore.load();
    expect(malformedStore.getState()).toEqual({
      status: "failed",
      failure: { kind: "unreachable" },
    });
  });

  it("malformed preexistingGitDetected or writesNotice classifies as unreachable", async () => {
    const base = wsSummary();

    const badGitDetected = vi.fn<DaemonRequest>(
      async () =>
        new Response(
          JSON.stringify([{ ...base, preexistingGitDetected: "yes" }]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    );
    const badGitDetectedStore = createWorkspacesStore({ request: badGitDetected });
    await badGitDetectedStore.load();
    expect(badGitDetectedStore.getState()).toEqual({
      status: "failed",
      failure: { kind: "unreachable" },
    });

    const badWritesNotice = vi.fn<DaemonRequest>(
      async () =>
        new Response(
          JSON.stringify([{ ...base, writesNotice: "" }]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    );
    const badWritesNoticeStore = createWorkspacesStore({ request: badWritesNotice });
    await badWritesNoticeStore.load();
    expect(badWritesNoticeStore.getState()).toEqual({
      status: "failed",
      failure: { kind: "unreachable" },
    });

    // A well-formed summary with both fields loads successfully.
    const request = vi.fn<DaemonRequest>(
      async () =>
        workspacesResponse([wsSummary({ preexistingGitDetected: true, writesNotice: "note" })])
    );
    const store = createWorkspacesStore({ request });
    await store.load();

    const state = store.getState();
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.workspaces[0]?.preexistingGitDetected).toBe(true);
    expect(state.workspaces[0]?.writesNotice).toBe("note");
  });

  it("concurrent load() calls dedupe to one request", async () => {
    let resolveResponse: (res: Response) => void = () => {};
    const request = vi.fn<DaemonRequest>(
      () => new Promise<Response>((resolve) => (resolveResponse = resolve))
    );
    const store = createWorkspacesStore({ request });

    const first = store.load();
    const second = store.load();
    expect(second).toBe(first);

    resolveResponse(workspacesResponse([wsSummary()]));
    await Promise.all([first, second]);

    expect(request).toHaveBeenCalledTimes(1);
    expect(store.getState().status).toBe("loaded");
  });

  describe("remove()", () => {
    it("successful removal resolves { ok: true } and drops the ws from loaded state in place", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", path: "/Users/maya/notes" });
      const wsB = wsSummary({ ws: "01WSBBBBBBBBBBBBBBBBBBBBBB", path: "/Users/maya/plans" });
      const fetchMock = mswFetch(
        http.delete(`*/v1/workspaces/${wsA.ws}`, () => workspaceRemoveResponse(wsA.ws)),
        http.get("*/v1/workspaces", () => workspacesResponse([wsA, wsB]))
      );
      const { telemetry, events } = recordingTelemetry();
      const store = createWorkspacesStore({ request: requestFrom(fetchMock), telemetry });

      await store.load();
      const result = await store.remove(wsA.ws);

      expect(result).toEqual({ ok: true });
      expect(store.getState()).toEqual({ status: "loaded", workspaces: [wsB] });

      const removeEvent = events.find((e) => e.event === "web.workspaces.remove");
      expect(removeEvent?.tags?.["result"]).toBe("ok");
    });

    it("issue #76: 404 not_found is a refusal, not already-gone — the ws stays and the failure surfaces", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA" });
      const fetchMock = mswFetch(
        http.delete(`*/v1/workspaces/${wsA.ws}`, () => notFoundResponse()),
        http.get("*/v1/workspaces", () => workspacesResponse([wsA]))
      );
      const { telemetry, events } = recordingTelemetry();
      const store = createWorkspacesStore({ request: requestFrom(fetchMock), telemetry });

      await store.load();
      const result = await store.remove(wsA.ws);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.failure.kind).toBe("envelope");
      if (result.failure.kind !== "envelope") throw new Error("unreachable");
      expect(result.failure.envelope.code).toBe("not_found");
      // The row must NOT vanish — the whole bug was a row that disappeared
      // and came back on the next load().
      expect(store.getState()).toEqual({ status: "loaded", workspaces: [wsA] });

      const removeEvent = events.find((e) => e.event === "web.workspaces.remove");
      expect(removeEvent?.tags?.["result"]).toBe("envelope");
    });

    it("daemon unreachable — item stays, failure surfaced, and a subsequent remove() issues a fresh DELETE", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA" });
      let deleteCalls = 0;
      const request: DaemonRequest = async (_path, init) => {
        if (init?.method === "DELETE") {
          deleteCalls += 1;
          throw new TypeError("fetch failed");
        }
        return workspacesResponse([wsA]);
      };
      const store = createWorkspacesStore({ request });

      await store.load();
      const first = await store.remove(wsA.ws);

      expect(first).toEqual({ ok: false, failure: { kind: "unreachable" } });
      expect(store.getState()).toEqual({ status: "loaded", workspaces: [wsA] });

      // No stuck inflight state — calling remove() again issues a fresh DELETE.
      const second = await store.remove(wsA.ws);
      expect(second).toEqual({ ok: false, failure: { kind: "unreachable" } });
      expect(deleteCalls).toBe(2);
    });

    it("non-not-found envelope error carries the envelope verbatim; the ws stays in the list", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA" });
      const fetchMock = mswFetch(
        http.delete(`*/v1/workspaces/${wsA.ws}`, () => serverErrorResponse()),
        http.get("*/v1/workspaces", () => workspacesResponse([wsA]))
      );
      const { telemetry, events } = recordingTelemetry();
      const store = createWorkspacesStore({ request: requestFrom(fetchMock), telemetry });

      await store.load();
      const result = await store.remove(wsA.ws);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.failure.kind).toBe("envelope");
      if (result.failure.kind !== "envelope") throw new Error("unreachable");
      expect(result.failure.envelope.code).toBe("server_error");
      expect(store.getState()).toEqual({ status: "loaded", workspaces: [wsA] });

      const removeEvent = events.find((e) => e.event === "web.workspaces.remove");
      expect(removeEvent?.tags?.["result"]).toBe("envelope");
    });

    it("concurrent remove() calls for the same ws dedupe to one DELETE; a different ws proceeds independently", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA" });
      const wsB = wsSummary({ ws: "01WSBBBBBBBBBBBBBBBBBBBBBB" });

      let deleteCallsA = 0;
      let resolveA: (res: Response) => void = () => {};
      let deleteCallsB = 0;

      const request: DaemonRequest = async (path, init) => {
        if (init?.method === "DELETE" && path.endsWith(wsA.ws)) {
          deleteCallsA += 1;
          return new Promise<Response>((resolve) => (resolveA = resolve));
        }
        if (init?.method === "DELETE" && path.endsWith(wsB.ws)) {
          deleteCallsB += 1;
          return workspaceRemoveResponse(wsB.ws);
        }
        return workspacesResponse([wsA, wsB]);
      };
      const store = createWorkspacesStore({ request });

      await store.load();

      const firstA = store.remove(wsA.ws);
      const secondA = store.remove(wsA.ws);
      expect(secondA).toBe(firstA);

      // A different ws proceeds independently — its own DELETE, not deduped
      // against wsA's still-pending in-flight call.
      const resultB = await store.remove(wsB.ws);
      expect(resultB).toEqual({ ok: true });
      expect(deleteCallsB).toBe(1);

      resolveA(workspaceRemoveResponse(wsA.ws));
      const [resultFirstA, resultSecondA] = await Promise.all([firstA, secondA]);
      expect(resultFirstA).toEqual({ ok: true });
      expect(resultSecondA).toEqual({ ok: true });
      expect(deleteCallsA).toBe(1);
      expect(store.getState()).toEqual({ status: "loaded", workspaces: [] });
    });
  });

  describe("setSyncEnabled()", () => {
    it("success enabling resolves { ok: true } and flips the loaded row's syncEnabled to true", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", syncEnabled: false });
      const fetchMock = mswFetch(
        http.patch(`*/v1/workspaces/${wsA.ws}`, () => workspaceSyncToggleResponse({ ...wsA, syncEnabled: true })),
        http.get("*/v1/workspaces", () => workspacesResponse([wsA]))
      );
      const store = createWorkspacesStore({ request: requestFrom(fetchMock) });

      await store.load();
      const result = await store.setSyncEnabled(wsA.ws, true);

      expect(result).toEqual({ ok: true });
      expect(store.getState()).toEqual({
        status: "loaded",
        workspaces: [{ ...wsA, syncEnabled: true }],
      });
    });

    it("success disabling resolves { ok: true } and flips the loaded row's syncEnabled to false", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", syncEnabled: true });
      const fetchMock = mswFetch(
        http.patch(`*/v1/workspaces/${wsA.ws}`, () => workspaceSyncToggleResponse({ ...wsA, syncEnabled: false })),
        http.get("*/v1/workspaces", () => workspacesResponse([wsA]))
      );
      const store = createWorkspacesStore({ request: requestFrom(fetchMock) });

      await store.load();
      const result = await store.setSyncEnabled(wsA.ws, false);

      expect(result).toEqual({ ok: true });
      expect(store.getState()).toEqual({
        status: "loaded",
        workspaces: [{ ...wsA, syncEnabled: false }],
      });
    });

    it("non-ok envelope response resolves { ok: false, failure: envelope } and leaves the row unchanged (no optimistic flip)", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", syncEnabled: false });
      const fetchMock = mswFetch(
        http.patch(`*/v1/workspaces/${wsA.ws}`, () => serverErrorResponse()),
        http.get("*/v1/workspaces", () => workspacesResponse([wsA]))
      );
      const store = createWorkspacesStore({ request: requestFrom(fetchMock) });

      await store.load();
      const result = await store.setSyncEnabled(wsA.ws, true);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.failure.kind).toBe("envelope");
      if (result.failure.kind !== "envelope") throw new Error("unreachable");
      expect(result.failure.envelope.code).toBe("server_error");
      expect(store.getState()).toEqual({ status: "loaded", workspaces: [wsA] });
    });

    it("transport throw resolves { ok: false, failure: unreachable } and leaves the row unchanged", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", syncEnabled: false });
      const request: DaemonRequest = async (_path, init) => {
        if (init?.method === "PATCH") {
          throw new TypeError("fetch failed");
        }
        return workspacesResponse([wsA]);
      };
      const store = createWorkspacesStore({ request });

      await store.load();
      const result = await store.setSyncEnabled(wsA.ws, true);

      expect(result).toEqual({ ok: false, failure: { kind: "unreachable" } });
      expect(store.getState()).toEqual({ status: "loaded", workspaces: [wsA] });
    });

    it("concurrent setSyncEnabled() calls for the same ws dedupe to one PATCH", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", syncEnabled: false });
      let patchCalls = 0;
      let resolvePatch: (res: Response) => void = () => {};
      const request: DaemonRequest = async (_path, init) => {
        if (init?.method === "PATCH") {
          patchCalls += 1;
          return new Promise<Response>((resolve) => (resolvePatch = resolve));
        }
        return workspacesResponse([wsA]);
      };
      const store = createWorkspacesStore({ request });

      await store.load();

      const first = store.setSyncEnabled(wsA.ws, true);
      const second = store.setSyncEnabled(wsA.ws, true);
      expect(second).toBe(first);

      resolvePatch(workspaceSyncToggleResponse({ ...wsA, syncEnabled: true }));
      const [resultFirst, resultSecond] = await Promise.all([first, second]);

      expect(resultFirst).toEqual({ ok: true });
      expect(resultSecond).toEqual({ ok: true });
      expect(patchCalls).toBe(1);
    });

    it("issues the request as PATCH with body { syncEnabled: true }", async () => {
      const wsA = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", syncEnabled: false });
      const fetchMock = mswFetch(
        http.patch(`*/v1/workspaces/${wsA.ws}`, () => workspaceSyncToggleResponse({ ...wsA, syncEnabled: true })),
        http.get("*/v1/workspaces", () => workspacesResponse([wsA]))
      );
      const store = createWorkspacesStore({ request: requestFrom(fetchMock) });

      await store.load();
      await store.setSyncEnabled(wsA.ws, true);

      const patchCall = fetchMock.mock.calls.find(
        ([, init]) => (init as RequestInit | undefined)?.method === "PATCH"
      );
      expect(patchCall).toBeDefined();
      const [, init] = patchCall as [unknown, RequestInit];
      expect(init.method).toBe("PATCH");
      expect(init.body).toBe(JSON.stringify({ syncEnabled: true }));
    });
  });
});

describe("shared-workspace access field", () => {
  it("preserves role and grant provenance through the list store and omits absent or invalid values", async () => {
    const wire = ["role", "grant", undefined, "owner", null, 1].map((via, index) => ({
      ...wsSummary({ ws: `workspace-${index}`, access: "shared" }),
      ...(via === undefined ? {} : { via }),
    }));
    const request = vi.fn<DaemonRequest>(async () => new Response(JSON.stringify(wire), {
      headers: { "Content-Type": "application/json" },
    }));
    const store = createWorkspacesStore({ request });
    await store.load();
    const state = store.getState();
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.workspaces.map((row) => row.via)).toEqual(["role", "grant", undefined, undefined, undefined, undefined]);
    expect(state.workspaces.every((row) => row.access === "shared")).toBe(true);
  });

  it("keeps access when the daemon sends it, drops anything unrecognized", async () => {
    const owned = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA" });
    const shared = wsSummary({
      ws: "01WSBBBBBBBBBBBBBBBBBBBBBB",
      path: "Compound Interest Calculator",
      access: "shared",
    });
    // Deliberately off-contract wire value — the parser must drop it.
    const bogus = {
      ...wsSummary({ ws: "01WSCCCCCCCCCCCCCCCCCCCCCC" }),
      access: "stolen",
    } as unknown as ReturnType<typeof wsSummary>;
    const request = vi.fn<DaemonRequest>(async () => workspacesResponse([owned, shared, bogus]));
    const store = createWorkspacesStore({ request });

    await store.load();

    const state = store.getState();
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.workspaces[0]?.access).toBeUndefined();
    expect(state.workspaces[1]?.access).toBe("shared");
    // An unrecognized value is dropped, not passed through.
    expect(state.workspaces[2]?.access).toBeUndefined();
  });

  it("keeps workspaceCapability on a shared row, and omits an absent or unrecognized one (#1583)", async () => {
    const wire = ["edit", "view", undefined, "admin", 3].map((workspaceCapability, index) => ({
      ...wsSummary({ ws: `workspace-${index}`, access: "shared" }),
      via: "grant",
      ...(workspaceCapability === undefined ? {} : { workspaceCapability }),
    }));
    const request = vi.fn<DaemonRequest>(async () => new Response(JSON.stringify(wire), {
      headers: { "Content-Type": "application/json" },
    }));
    const store = createWorkspacesStore({ request });
    await store.load();
    const state = store.getState();
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") throw new Error("unreachable");
    expect(state.workspaces.map((row) => row.workspaceCapability)).toEqual([
      "edit", "view", undefined, undefined, undefined,
    ]);
  });

});

// ---------------------------------------------------------------------------
// OSS trim: fields a hosted account sent are no longer parsed. Each one is fed
// on the wire under its real name, and the parsed row gains no key for it.
// ---------------------------------------------------------------------------
describe("parseWorkspaceList ignores the retired hosted fields", () => {
  it("drops links, link requests, takedown counts, deletion dates and the local-door switches", () => {
    const wire = {
      ...wsSummary({ ws: "01WSRETIRED000000000000001" }),
      links: [{ ws: "01WSPARENT0000000000000001", relation: "part_of", direction: "parent", name: "Docs" }],
      linkRequests: [],
      unavailableFiles: 2,
      deletionScheduledFor: "2026-12-02T09:00:00.000Z",
      deletionHeld: true,
      localAssistantsMayDecide: true,
      localAssistantsMaySave: true,
      agentMemoryPolicy: "direct",
    };
    const parsed = parseWorkspaceList([wire]);
    expect(parsed).not.toBeNull();
    const row = parsed?.[0] as unknown as Record<string, unknown> | undefined;
    expect(row?.["ws"]).toBe("01WSRETIRED000000000000001");
    for (const key of [
      "links",
      "linkRequests",
      "unavailableFiles",
      "deletionScheduledFor",
      "deletionHeld",
      "localAssistantsMayDecide",
      "localAssistantsMaySave",
      "agentMemoryPolicy",
    ]) {
      expect(row !== undefined && key in row, key).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 3 storage fact (§5.1): attached after the row is built, strict, and
// never fatal to the list.
// ---------------------------------------------------------------------------
describe("parseWorkspaceList and the storage fact", () => {
  it("keeps a well-formed storage fact on the row", async () => {
    const wire = [
      { ...wsSummary({ ws: "01WSSTORE00000000000000001" }), storage: { kind: "temp", durable: false, label: "temp" } },
    ];
    const request = vi.fn<DaemonRequest>(async () => new Response(JSON.stringify(wire), {
      headers: { "Content-Type": "application/json" },
    }));
    const store = createWorkspacesStore({ request });
    await store.load();
    const state = store.getState();
    if (state.status !== "loaded") throw new Error("expected loaded");
    expect(storageFactOf(state.workspaces[0])).toEqual({ kind: "temp", durable: false, label: "temp" });
    expect((state.workspaces[0] as unknown as { storage?: unknown }).storage).toEqual({
      kind: "temp",
      durable: false,
      label: "temp",
    });
  });

  it("drops a malformed storage fact and keeps the row", () => {
    const bad = [
      { kind: "floppy", durable: true, label: "a" },
      { kind: "file", durable: "yes", label: "a" },
      { kind: "s3", durable: true, label: "" },
      "postgres",
      null,
    ];
    const parsed = parseWorkspaceList(
      bad.map((storage, index) => ({ ...wsSummary({ ws: `workspace-${index}` }), storage }))
    );
    expect(parsed?.map((row) => row.ws)).toEqual(bad.map((_, index) => `workspace-${index}`));
    expect(parsed?.every((row) => !("storage" in row))).toBe(true);
  });

  it("gives a row without a storage fact no key", () => {
    const parsed = parseWorkspaceList([wsSummary({ ws: "01WSNOSTORE000000000000001" })]);
    expect(parsed?.[0] !== undefined && "storage" in parsed[0]).toBe(false);
  });

  it("keeps the known storage fact when a kind PATCH answers without one", async () => {
    const WS_ID = "01WSSTOREPATCH000000000001";
    const listed = {
      ...wsSummary({ ws: WS_ID, kind: null, access: "owner" }),
      storage: { kind: "temp", durable: false, label: "temp" },
    };
    const answered = wsSummary({ ws: WS_ID, kind: "project", access: "owner" });
    const request = vi.fn<DaemonRequest>(async (_p, init) =>
      new Response(JSON.stringify((init?.method ?? "GET") === "GET" ? [listed] : answered), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const store = createWorkspacesStore({ request });
    await store.load();
    expect((await store.setKind(WS_ID, "project")).ok).toBe(true);
    const state = store.getState();
    if (state.status !== "loaded") throw new Error("expected loaded");
    expect(state.workspaces[0]?.kind).toBe("project");
    expect(storageFactOf(state.workspaces[0])).toEqual({ kind: "temp", durable: false, label: "temp" });
  });

  it("copies only the three known fields", () => {
    const parsed = parseWorkspaceList([
      {
        ...wsSummary({ ws: "01WSEXTRA00000000000000001" }),
        storage: { kind: "github", durable: true, label: "github.com/o/r", token: "x" },
      },
    ]);
    expect((parsed?.[0] as unknown as { storage?: unknown }).storage).toEqual({
      kind: "github",
      durable: true,
      label: "github.com/o/r",
    });
  });
});

describe("cloud-copy identity field (issue #259)", () => {
  it("keeps cloudWorkspaceId when the daemon sends it, and rejects a non-string", async () => {
    const bound = wsSummary({
      ws: "01WSDDDDDDDDDDDDDDDDDDDDDD",
      cloudWorkspaceId: "01CLOUD0000000000000000WW1",
    });
    const unbound = wsSummary({ ws: "01WSEEEEEEEEEEEEEEEEEEEEEE" });
    const request = vi.fn<DaemonRequest>(async () => workspacesResponse([bound, unbound]));
    const store = createWorkspacesStore({ request });

    await store.load();

    const state = store.getState();
    if (state.status !== "loaded") throw new Error("expected loaded");
    // Survives the parser — without this the picker's Duplicate marker can
    // never fire in the real app, however green its render test is.
    expect(state.workspaces[0]?.cloudWorkspaceId).toBe("01CLOUD0000000000000000WW1");
    expect(state.workspaces[1]?.cloudWorkspaceId).toBeUndefined();

    // Present-but-not-a-string rejects the whole response, the same rule
    // every other field in this parser follows. This store folds a parse
    // rejection into "unreachable" (its long-standing classification for an
    // unusable 200 body) — asserted here so the rejection itself is pinned.
    const bogus = {
      ...wsSummary({ ws: "01WSFFFFFFFFFFFFFFFFFFFFFF" }),
      cloudWorkspaceId: 7,
    } as unknown as ReturnType<typeof wsSummary>;
    const badRequest = vi.fn<DaemonRequest>(async () => workspacesResponse([bogus]));
    const badStore = createWorkspacesStore({ request: badRequest });
    await badStore.load();
    const badState = badStore.getState();
    if (badState.status !== "failed") throw new Error("expected failed");
    expect(badState.failure.kind).toBe("unreachable");
  });
});

// ---------------------------------------------------------------------------
// Epic #406 Phase 2 — `lastSyncedAt` survives the parse.
//
// The daemon has been sending it since #383 T3.3; the parser dropped it, so
// Manage's "Last synced" column read "—" on every row and the landing's
// "synced N ago" clause could never print. A field the wire carries and the
// renderers already read has to come through the door it arrives at.
// ---------------------------------------------------------------------------
describe("parseWorkspaceList and the sync-freshness fact", () => {
  const SYNC_WS = "01WSSYNCEDAAAAAAAAAAAAAAAA";

  function raw(over: Record<string, unknown>): Record<string, unknown> {
    return {
      ws: SYNC_WS,
      path: "/Users/maya/notes",
      state: "synced",
      syncEnabled: true,
      preexistingGitDetected: false,
      writesNotice: "DraftMesh writes to this folder.",
      ...over,
    };
  }

  it("keeps the ISO timestamp the daemon sent", () => {
    const parsed = parseWorkspaceList([raw({ lastSyncedAt: "2026-09-22T11:58:00.000Z" })]);
    expect(parsed?.[0]?.lastSyncedAt).toBe("2026-09-22T11:58:00.000Z");
  });

  it("omits the key rather than inventing one — absent is not 'never synced'", () => {
    const parsed = parseWorkspaceList([raw({})]);
    expect(parsed).not.toBeNull();
    expect(parsed?.[0]).not.toHaveProperty("lastSyncedAt");
  });

  it("drops a garbage value without costing the caller the whole list", () => {
    // A render-only freshness fact: a stray type must not take the picker down
    // (the `skillInstallGate` rule, not `cloudWorkspaceId`'s).
    for (const bad of [42, null, "", { at: 1 }]) {
      const parsed = parseWorkspaceList([raw({ lastSyncedAt: bad })]);
      expect(parsed).toHaveLength(1);
      expect(parsed?.[0]).not.toHaveProperty("lastSyncedAt");
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #549 — `heldPaths` survives the parse, and a malformed one is dropped.
// ---------------------------------------------------------------------------
describe("parseWorkspaceList and the held-back documents", () => {
  const HELD_WS = "01WSHELDAAAAAAAAAAAAAAAAAA";

  function raw(over: Record<string, unknown>): Record<string, unknown> {
    return {
      ws: HELD_WS,
      path: "/Users/maya/notes",
      state: "synced",
      syncEnabled: true,
      preexistingGitDetected: false,
      writesNotice: "DraftMesh writes to this folder.",
      ...over,
    };
  }

  it("keeps the held paths the daemon sent", () => {
    const parsed = parseWorkspaceList([raw({ heldPaths: ["a.md", "specs/b.md"] })]);
    expect(parsed?.[0]?.heldPaths).toEqual(["a.md", "specs/b.md"]);
  });

  it("omits the key when absent or empty — absent means nothing held", () => {
    for (const over of [{}, { heldPaths: [] }]) {
      const parsed = parseWorkspaceList([raw(over)]);
      expect(parsed).toHaveLength(1);
      expect(parsed?.[0]).not.toHaveProperty("heldPaths");
    }
  });

  it("drops a garbage value without costing the caller the whole list", () => {
    for (const bad of [42, null, "a.md", { a: 1 }, [1, ""]]) {
      const parsed = parseWorkspaceList([raw({ heldPaths: bad })]);
      expect(parsed).toHaveLength(1);
      expect(parsed?.[0]).not.toHaveProperty("heldPaths");
    }
    const mixed = parseWorkspaceList([raw({ heldPaths: [7, "a.md"] })]);
    expect(mixed?.[0]?.heldPaths).toEqual(["a.md"]);
  });
});

// ---------------------------------------------------------------------------
// Issue #707: the skill install gate follows setKind.
// ---------------------------------------------------------------------------
describe("skill install gate (issue #707)", () => {
  const SKILL_WS = "01WSSKILL00000000000000001";

  function patchingStore(before: unknown, after: unknown, expectBody: unknown) {
    let patches = 0;
    const request = vi.fn<DaemonRequest>(async (requestPath, init) => {
      if ((init?.method ?? "GET") === "GET") return workspacesResponse([before as ReturnType<typeof wsSummary>]);
      patches += 1;
      expect(requestPath).toBe(`/v1/workspaces/${SKILL_WS}`);
      expect(init?.method).toBe("PATCH");
      expect(JSON.parse(String(init?.body))).toEqual(expectBody);
      return new Response(JSON.stringify(after), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    return { store: createWorkspacesStore({ request }), patches: () => patches };
  }

  it("PATCHes skillInstallGate and adopts the confirmed row; dedupes concurrent calls", async () => {
    const before = wsSummary({ ws: SKILL_WS, kind: "skill", skillInstallGate: "latest" });
    const after = wsSummary({ ws: SKILL_WS, kind: "skill", skillInstallGate: "approved" });
    const { store, patches } = patchingStore(before, after, { skillInstallGate: "approved" });
    await store.load();
    const [a, b] = await Promise.all([
      store.setSkillInstallGate(SKILL_WS, "approved"),
      store.setSkillInstallGate(SKILL_WS, "approved"),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(patches()).toBe(1);
    const state = store.getState();
    if (state.status !== "loaded") throw new Error("expected loaded");
    expect(state.workspaces[0]?.skillInstallGate).toBe("approved");
  });

  it("does not change the row when the server refuses", async () => {
    const before = wsSummary({ ws: SKILL_WS, kind: "skill", skillInstallGate: "latest" });
    const request = vi.fn<DaemonRequest>(async (_p, init) => {
      if ((init?.method ?? "GET") === "GET") return workspacesResponse([before]);
      return new Response(
        JSON.stringify({ code: "forbidden", action: "forbidden", message: "no", retryable: false }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      );
    });
    const store = createWorkspacesStore({ request });
    await store.load();
    expect((await store.setSkillInstallGate(SKILL_WS, "approved")).ok).toBe(false);
    const state = store.getState();
    if (state.status !== "loaded") throw new Error("expected loaded");
    expect(state.workspaces[0]?.skillInstallGate).toBe("latest");
  });

  it("omits an unrecognized gate without costing the list", () => {
    const parsed = parseWorkspaceList([{ ...wsSummary({ ws: SKILL_WS }), skillInstallGate: 3 }]);
    expect(parsed?.[0]).not.toHaveProperty("skillInstallGate");
  });
});

describe("parseWorkspaceList and the device reach field (issue #707 D6, G10)", () => {
  function raw(over: Record<string, unknown>): Record<string, unknown> {
    return {
      ws: "01WSREACHAAAAAAAAAAAAAAAAA",
      path: "Team Handbook",
      state: "synced",
      syncEnabled: false,
      preexistingGitDetected: false,
      writesNotice: "Shared with you and reached through DraftMesh cloud.",
      access: "shared",
      availability: "available",
      ...over,
    };
  }

  it("keeps reach: cloud and reach: device, and omits an absent reach", () => {
    expect(parseWorkspaceList([raw({ reach: "cloud" })])?.[0]?.reach).toBe("cloud");
    expect(parseWorkspaceList([raw({ reach: "device" })])?.[0]?.reach).toBe("device");
    const absent = parseWorkspaceList([raw({})])?.[0];
    expect(absent).toBeDefined();
    expect(absent !== undefined && "reach" in absent).toBe(false);
  });

  it("drops an unrecognized reach without costing the list", () => {
    for (const bad of ["satellite", 7, null, true]) {
      const parsed = parseWorkspaceList([raw({ reach: bad })]);
      expect(parsed).toHaveLength(1);
      expect(parsed?.[0]?.reach).toBeUndefined();
    }
  });
});
