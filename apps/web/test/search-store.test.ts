// @vitest-environment jsdom
//
// Command-palette search store (SEARCH Phase B): client-side name ranking,
// debounced text-mode POST, stale-drop, abort, and failure classification.
//
// Timing discipline: the store owns TWO timers — the 200ms debounce and the
// per-request abort timeout. Tests advance EXACTLY the debounce window, never a
// blanket "advance 10 seconds", so the abort timer is never tripped into a
// spurious `unreachable`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEMANTIC_NOT_AVAILABLE_DETAIL, type DocListItem, type SearchHit } from "@draftmesh/contracts";
import { createSearchStore, parseSearchResponsePage } from "../src/workspaces/search-store";
import { rankNameHits, scoreFuzzyName } from "../src/workspaces/fuzzy-name";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";
import { notFoundResponse } from "./helpers";

const DEBOUNCE = 200;

function doc(path: string): DocListItem {
  return { path, byteSize: 100, modifiedAt: "2026-07-28T00:00:00.000Z" };
}

const DOCS = [
  doc("notes/architecture.md"),
  doc("notes/api-design.md"),
  doc("readme.md"),
  doc("deep/nested/folder/api.md"),
].map((d) => d);

function searchResponse(hits: SearchHit[], truncated = false): Response {
  return new Response(JSON.stringify({ mode: "text", hits, truncated }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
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

/** Advance past the debounce and let the resulting request settle. */
async function settle(store: { whenSettled(): Promise<void> }): Promise<void> {
  await vi.advanceTimersByTimeAsync(DEBOUNCE);
  await store.whenSettled();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("fuzzy name scorer (lockstep with packages/engine/src/docs/search.ts)", () => {
  it("returns null for a non-subsequence and a positive score for a match", () => {
    expect(scoreFuzzyName("notes/api-design.md", "zzz")).toBeNull();
    const score = scoreFuzzyName("notes/api-design.md", "api");
    expect(score).not.toBeNull();
    expect(score as number).toBeGreaterThan(0);
    expect(score as number).toBeLessThanOrEqual(1);
  });

  it("spaces in the query are typing noise, not characters to match", () => {
    expect(scoreFuzzyName("api/doc.md", "api doc")).toEqual(scoreFuzzyName("api/doc.md", "apidoc"));
  });

  it("ranks basename + segment-start matches above buried ones, ties broken by path ascending", () => {
    // "y/api.md" and "x/api.md" match identically (segment-start + basename on
    // every character), so only the path tiebreak separates them. In
    // "a/api.md" the leading "a" is consumed by the DIRECTORY, pushing the
    // basename run off the segment start — a genuinely weaker match. In
    // "xxapixx/other.md" the run is buried in a parent directory entirely.
    const hits = rankNameHits(
      [doc("y/api.md"), doc("x/api.md"), doc("a/api.md"), doc("xxapixx/other.md")],
      "api",
      10
    );
    expect(hits[0]?.score).toBe(hits[1]?.score);
    expect(hits.map((h) => h.path)).toEqual(["x/api.md", "y/api.md", "a/api.md", "xxapixx/other.md"]);
    expect(hits[2]?.score as number).toBeGreaterThan(hits[3]?.score as number);
  });

  it("limit truncates AFTER global ranking, so the best hits survive", () => {
    // "zzz/xxapixx.md" matches but scores lowest (no segment start), so the
    // limit must drop IT, not whichever of the three the array happened to
    // list first.
    const hits = rankNameHits([doc("zzz/xxapixx.md"), doc("api.md"), doc("b/api.md")], "api", 2);
    expect(hits.map((h) => h.path)).toEqual(["api.md", "b/api.md"]);
  });

  it("name hits carry no snippet/offset/matchCount — they must not drive the reveal path", () => {
    for (const hit of rankNameHits(DOCS, "api", 10)) {
      expect(hit.snippet).toBeUndefined();
      expect(hit.offset).toBeUndefined();
      expect(hit.matchCount).toBeUndefined();
    }
  });
});

describe("search store name mode", () => {
  it("ranks instantly and synchronously — results are present before any timer runs", () => {
    const request = vi.fn<DaemonRequest>(async () => searchResponse([]));
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);

    // No await, no timer advance: name hits are already there.
    const state = store.getState();
    expect(state.ws).toBe("ws-1");
    expect(state.query).toBe("api");
    expect(state.nameHits.length).toBeGreaterThan(0);
    expect(state.nameHits.every((h) => h.path.includes("api"))).toBe(true);
  });

  it("a 1-character query still ranks names but issues NO text request", async () => {
    const request = vi.fn<DaemonRequest>(async () => searchResponse([]));
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "a", DOCS);

    expect(store.getState().nameHits.length).toBeGreaterThan(0);
    expect(store.getState().textState).toEqual({ status: "idle" });
    await settle(store);
    expect(request).not.toHaveBeenCalled();
  });

  it("clearing the query empties name hits, returns text to idle, and issues no request", async () => {
    const request = vi.fn<DaemonRequest>(async () => searchResponse([]));
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);
    await settle(store);
    expect(request).toHaveBeenCalledTimes(1);

    store.setQuery("ws-1", "", DOCS);
    expect(store.getState().nameHits).toEqual([]);
    expect(store.getState().textState).toEqual({ status: "idle" });
    await settle(store);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("search store text-mode debounce", () => {
  it("rapid keystrokes coalesce into ONE request carrying the final query", async () => {
    const request = vi.fn<DaemonRequest>(async () => searchResponse([{ path: "readme.md", score: 0.5 }]));
    const store = createSearchStore({ request });

    for (const q of ["ap", "api", "api ", "api d", "api de"]) {
      store.setQuery("ws-1", q, DOCS);
      await vi.advanceTimersByTimeAsync(40); // each < the 200ms window
    }
    expect(request).not.toHaveBeenCalled();

    await settle(store);

    expect(request).toHaveBeenCalledTimes(1);
    const [path, init] = request.mock.calls[0] ?? [];
    expect(path).toBe("/v1/workspaces/ws-1/search");
    expect(init?.method).toBe("POST");
    // The query travels in the body, never the URL.
    expect(path).not.toContain("api");
    expect(JSON.parse(init?.body ?? "{}")).toMatchObject({ query: "api de", mode: "text" });
  });

  it("re-entry with the SAME query (docs-store still draining pages) does not restart the debounce", async () => {
    const request = vi.fn<DaemonRequest>(async () => searchResponse([]));
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", [doc("notes/api-design.md")]);
    // A drained page lands 150ms later and the palette re-renders with the same
    // query but more docs. If this restarted the timer the POST would starve.
    await vi.advanceTimersByTimeAsync(150);
    store.setQuery("ws-1", "api", DOCS);
    // The extra docs ARE picked up in the instant ranking.
    expect(store.getState().nameHits.length).toBeGreaterThan(1);

    await vi.advanceTimersByTimeAsync(50); // 200ms total since the FIRST setQuery
    await store.whenSettled();

    expect(request).toHaveBeenCalledTimes(1);
  });

  it("text mode reports loading while in flight and carries truncated on success", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      searchResponse([{ path: "readme.md", score: 0.5, snippet: "…api…", offset: 42, matchCount: 3 }], true)
    );
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);
    expect(store.getState().textState.status).toBe("loading");

    await settle(store);

    const textState = store.getState().textState;
    if (textState.status !== "loaded") throw new Error("expected loaded");
    expect(textState.truncated).toBe(true);
    expect(textState.hits[0]).toEqual({
      path: "readme.md",
      score: 0.5,
      snippet: "…api…",
      offset: 42,
      matchCount: 3,
    });
  });
});

describe("search store stale-drop and abort", () => {
  it("a late response from a superseded query is dropped — no state change", async () => {
    let resolveSlow: (res: Response) => void = () => {};
    const request = vi.fn<DaemonRequest>((_path, init) => {
      const body = JSON.parse(init?.body ?? "{}") as { query?: string };
      if (body.query === "slow") {
        return new Promise<Response>((resolve) => (resolveSlow = resolve));
      }
      return Promise.resolve(searchResponse([{ path: "fresh.md", score: 0.9 }]));
    });
    const { telemetry, events } = recordingTelemetry();
    const store = createSearchStore({ request, telemetry });

    store.setQuery("ws-1", "slow", DOCS);
    await vi.advanceTimersByTimeAsync(DEBOUNCE); // "slow" POST is now hanging
    store.setQuery("ws-1", "fresh", DOCS); // supersedes it
    await settle(store);

    const afterFresh = store.getState();
    if (afterFresh.textState.status !== "loaded") throw new Error("expected loaded");
    expect(afterFresh.textState.hits.map((h) => h.path)).toEqual(["fresh.md"]);
    const eventsBeforeLate = events.length;

    // The superseded response finally arrives — it must touch nothing.
    resolveSlow(searchResponse([{ path: "stale.md", score: 0.1 }]));
    await vi.advanceTimersByTimeAsync(0);

    expect(store.getState()).toBe(afterFresh);
    expect(events).toHaveLength(eventsBeforeLate);
  });

  it("switching workspaces drops the previous workspace's late response", async () => {
    let resolveOld: (res: Response) => void = () => {};
    const request = vi.fn<DaemonRequest>((path) => {
      if (path.includes("ws-old")) return new Promise<Response>((resolve) => (resolveOld = resolve));
      return Promise.resolve(searchResponse([{ path: "new.md", score: 0.9 }]));
    });
    const store = createSearchStore({ request });

    store.setQuery("ws-old", "api", DOCS);
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    store.setQuery("ws-new", "api", DOCS);
    await settle(store);

    const afterSwitch = store.getState();
    expect(afterSwitch.ws).toBe("ws-new");

    resolveOld(searchResponse([{ path: "old.md", score: 0.9 }]));
    await vi.advanceTimersByTimeAsync(0);

    expect(store.getState()).toBe(afterSwitch);
    expect(store.getState().ws).toBe("ws-new");
  });

  it("reset() aborts the in-flight request, drops the pending timer, and clears state", async () => {
    let seenSignal: AbortSignal | undefined;
    const request = vi.fn<DaemonRequest>((_path, init) => {
      seenSignal = init?.signal;
      return new Promise<Response>(() => {
        /* never settles */
      });
    });
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    expect(request).toHaveBeenCalledTimes(1);
    expect(seenSignal?.aborted).toBe(false);

    store.reset();

    expect(seenSignal?.aborted).toBe(true);
    expect(store.getState()).toEqual({
      ws: null,
      query: "",
      nameHits: [],
      textState: { status: "idle" },
      semanticState: { status: "idle" },
    });
  });

  it("reset() before the debounce fires issues no request at all", async () => {
    const request = vi.fn<DaemonRequest>(async () => searchResponse([]));
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);
    await vi.advanceTimersByTimeAsync(50);
    store.reset();
    await vi.advanceTimersByTimeAsync(DEBOUNCE);

    expect(request).not.toHaveBeenCalled();
  });

  it("reset() clears the re-entry guard so the same query searches again after reopening", async () => {
    const request = vi.fn<DaemonRequest>(async () => searchResponse([]));
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);
    await settle(store);
    expect(request).toHaveBeenCalledTimes(1);

    store.reset();
    store.setQuery("ws-1", "api", DOCS);
    await settle(store);

    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("search store failure classification", () => {
  it("a text failure NEVER hides the client-side name hits", async () => {
    const request = vi.fn<DaemonRequest>(async () => {
      throw new TypeError("fetch failed");
    });
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);
    const nameHitsBefore = store.getState().nameHits;
    expect(nameHitsBefore.length).toBeGreaterThan(0);

    await settle(store);

    const state = store.getState();
    expect(state.textState).toEqual({ status: "failed", failure: { kind: "unreachable" } });
    // Byte-identical name hits survive the failure.
    expect(state.nameHits).toEqual(nameHitsBefore);
  });

  it("an error envelope classifies as envelope with the daemon's message verbatim", async () => {
    const distinctMessage = "daemon-distinct-message-404-search-q7";
    const request = vi.fn<DaemonRequest>(async () => notFoundResponse(distinctMessage));
    const store = createSearchStore({ request });

    store.setQuery("ws-unknown", "api", DOCS);
    await settle(store);

    const textState = store.getState().textState;
    if (textState.status !== "failed") throw new Error("expected failed");
    if (textState.failure.kind !== "envelope") throw new Error("expected envelope");
    expect(textState.failure.envelope.code).toBe("not_found");
    expect(textState.failure.envelope.message).toBe(distinctMessage);
  });

  it("a non-OK response with no envelope classifies as unreachable, not envelope", async () => {
    const request = vi.fn<DaemonRequest>(
      async () => new Response("<html>gateway blew up</html>", { status: 502 })
    );
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);
    await settle(store);

    expect(store.getState().textState).toEqual({
      status: "failed",
      failure: { kind: "unreachable" },
    });
  });

  it("a well-formed body in the WRONG mode is rejected — name hits must never reach textState", async () => {
    // mode:"name" hits carry no offset by contract; letting them into
    // textState.hits would feed the palette's reveal path hits that can never
    // reveal.
    const request = vi.fn<DaemonRequest>(
      async () =>
        new Response(JSON.stringify({ mode: "name", hits: [{ path: "a.md", score: 1 }], truncated: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);
    await settle(store);

    expect(store.getState().textState).toEqual({
      status: "failed",
      failure: { kind: "unreachable" },
    });
    // The client-side half still stands.
    expect(store.getState().nameHits.length).toBeGreaterThan(0);
  });

  it("a 200 body that fails contract validation classifies as unreachable", async () => {
    const request = vi.fn<DaemonRequest>(
      async () =>
        new Response(JSON.stringify({ mode: "text", hits: [{ path: "a.md", score: "high" }], truncated: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);
    await settle(store);

    expect(store.getState().textState).toEqual({
      status: "failed",
      failure: { kind: "unreachable" },
    });
  });
});

// ---------------------------------------------------------------------------
// The semantic third (SEARCH Phase C).
//
// Timing: the semantic debounce is 500ms and the text debounce is 200ms, so
// advancing 500ms fires BOTH. Tests that need to observe one lane mid-flight
// hold that lane's response open rather than trying to separate them by time.
// ---------------------------------------------------------------------------

const SEMANTIC_DEBOUNCE = 500;

function semanticResponse(hits: SearchHit[], truncated = false): Response {
  return new Response(JSON.stringify({ mode: "semantic", hits, truncated }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** Route each POST to the handler for the mode it actually asked for. */
function byMode(handlers: {
  text?: () => Response | Promise<Response>;
  semantic?: () => Response | Promise<Response>;
}): DaemonRequest {
  return async (_path, init) => {
    const body = JSON.parse(init?.body ?? "{}") as { mode?: string };
    if (body.mode === "semantic") {
      if (handlers.semantic === undefined) throw new Error("unexpected semantic request");
      return await handlers.semantic();
    }
    if (handlers.text === undefined) throw new Error("unexpected text request");
    return await handlers.text();
  };
}

/** Advance past BOTH debounces and let both lanes settle. */
async function settleBoth(store: {
  whenSettled(): Promise<void>;
  whenSemanticSettled(): Promise<void>;
}): Promise<void> {
  await vi.advanceTimersByTimeAsync(SEMANTIC_DEBOUNCE);
  await store.whenSettled();
  await store.whenSemanticSettled();
}

describe("search store semantic lane", () => {
  it("posts mode:semantic on its OWN slower debounce, after the text lane has already gone", async () => {
    const request = vi.fn<DaemonRequest>(
      byMode({ text: () => searchResponse([]), semantic: () => semanticResponse([]) })
    );
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "invoice terms", DOCS);

    // At the text window the text POST has fired and semantic has not.
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    await store.whenSettled();
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(request.mock.calls[0]?.[1]?.body ?? "{}")).toMatchObject({ mode: "text" });
    expect(store.getState().semanticState).toEqual({ status: "loading" });

    await settleBoth(store);

    expect(request).toHaveBeenCalledTimes(2);
    const [path, init] = request.mock.calls[1] ?? [];
    expect(path).toBe("/v1/workspaces/ws-1/search");
    expect(init?.method).toBe("POST");
    // The query travels in the body here too — never the URL.
    expect(path).not.toContain("invoice");
    expect(JSON.parse(init?.body ?? "{}")).toMatchObject({
      query: "invoice terms",
      mode: "semantic",
    });
  });

  it("has its OWN character floor: a 2-character query runs text but not semantic", async () => {
    const request = vi.fn<DaemonRequest>(byMode({ text: () => searchResponse([]) }));
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "ap", DOCS);
    expect(store.getState().textState.status).toBe("loading");
    // Not "loaded with nothing" — no semantic search was attempted at all.
    expect(store.getState().semanticState).toEqual({ status: "idle" });

    await settleBoth(store);

    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(request.mock.calls[0]?.[1]?.body ?? "{}")).toMatchObject({ mode: "text" });
    expect(store.getState().semanticState).toEqual({ status: "idle" });
  });

  it("rapid keystrokes coalesce into ONE semantic request carrying the final query", async () => {
    const request = vi.fn<DaemonRequest>(
      byMode({ text: () => searchResponse([]), semantic: () => semanticResponse([]) })
    );
    const store = createSearchStore({ request });

    for (const q of ["ren", "rene", "renew", "renewa", "renewal"]) {
      store.setQuery("ws-1", q, DOCS);
      await vi.advanceTimersByTimeAsync(100); // each < the 500ms window
    }
    await settleBoth(store);

    const semanticCalls = request.mock.calls.filter(
      ([, init]) => (JSON.parse(init?.body ?? "{}") as { mode?: string }).mode === "semantic"
    );
    expect(semanticCalls).toHaveLength(1);
    expect(JSON.parse(semanticCalls[0]?.[1]?.body ?? "{}")).toMatchObject({ query: "renewal" });
  });

  it("loads hits with offsets and carries truncated", async () => {
    const request = vi.fn<DaemonRequest>(
      byMode({
        text: () => searchResponse([]),
        semantic: () =>
          semanticResponse([{ path: "legal/msa.md", score: 0.81, snippet: "…auto-renews…", offset: 900 }], true),
      })
    );
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "renewal", DOCS);
    await settleBoth(store);

    const semanticState = store.getState().semanticState;
    if (semanticState.status !== "loaded") throw new Error("expected loaded");
    expect(semanticState.truncated).toBe(true);
    expect(semanticState.hits[0]).toEqual({
      path: "legal/msa.md",
      score: 0.81,
      snippet: "…auto-renews…",
      offset: 900,
    });
  });

  it("runs INDEPENDENTLY of the text lane in both directions", async () => {
    // The discriminating shape: text lands while semantic is still hanging, so
    // a store that coupled the two could not produce this pair of states.
    let failSemantic: (err: Error) => void = () => {};
    const request = vi.fn<DaemonRequest>(
      byMode({
        text: () => searchResponse([{ path: "readme.md", score: 0.5, snippet: "…api…", offset: 3 }]),
        semantic: () => new Promise<Response>((_resolve, reject) => (failSemantic = reject)),
      })
    );
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "api", DOCS);
    await vi.advanceTimersByTimeAsync(SEMANTIC_DEBOUNCE);
    await store.whenSettled();

    const midflight = store.getState();
    if (midflight.textState.status !== "loaded") throw new Error("expected text loaded");
    expect(midflight.semanticState).toEqual({ status: "loading" });

    // The semantic lane now dies. The text lane must be byte-identical after.
    failSemantic(new TypeError("fetch failed"));
    await store.whenSemanticSettled();

    const after = store.getState();
    expect(after.textState).toEqual(midflight.textState);
    expect(after.nameHits).toEqual(midflight.nameHits);
    expect(after.semanticState).toEqual({ status: "unavailable" });
  });

  it("a text failure leaves the semantic hits standing", async () => {
    const request = vi.fn<DaemonRequest>(
      byMode({
        text: () => {
          throw new TypeError("fetch failed");
        },
        semantic: () => semanticResponse([{ path: "legal/msa.md", score: 0.7, offset: 12 }]),
      })
    );
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "renewal", DOCS);
    await settleBoth(store);

    expect(store.getState().textState).toEqual({
      status: "failed",
      failure: { kind: "unreachable" },
    });
    expect(store.getState().semanticState.status).toBe("loaded");
  });

  // `indexing` is the ONE empty semantic answer the palette speaks up about.
  // A workspace with no index yet answers instantly with no hits, and without
  // this flag that is byte-identical to "nothing matched" — which renders as
  // silence, i.e. exactly the symptom that got reported as semantic search
  // being broken.
  describe("the workspace is still being indexed", () => {
    const indexingResponse = (): Response =>
      new Response(JSON.stringify({ mode: "semantic", hits: [], truncated: false, indexing: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    it("becomes its own state, distinct from loaded-and-empty", async () => {
      const request = vi.fn<DaemonRequest>(
        byMode({ text: () => searchResponse([]), semantic: indexingResponse })
      );
      const store = createSearchStore({ request });

      store.setQuery("ws-1", "renewal", DOCS);
      await settleBoth(store);

      expect(store.getState().semanticState).toEqual({ status: "indexing" });
    });

    it("leaves an ordinary empty semantic answer as loaded, not indexing", async () => {
      const request = vi.fn<DaemonRequest>(
        byMode({ text: () => searchResponse([]), semantic: () => semanticResponse([]) })
      );
      const store = createSearchStore({ request });

      store.setQuery("ws-1", "renewal", DOCS);
      await settleBoth(store);

      expect(store.getState().semanticState.status).toBe("loaded");
    });

    it("does not disturb the name or text halves", async () => {
      const request = vi.fn<DaemonRequest>(
        byMode({
          text: () => searchResponse([{ path: "legal/msa.md", score: 0.4, offset: 3 }]),
          semantic: indexingResponse,
        })
      );
      const store = createSearchStore({ request });

      // A query that genuinely matches a path, so the name half has something
      // to lose if the indexing state were to clobber it.
      store.setQuery("ws-1", "api", DOCS);
      await settleBoth(store);

      const state = store.getState();
      expect(state.semanticState.status).toBe("indexing");
      expect(state.textState.status).toBe("loaded");
      expect(state.nameHits.length).toBeGreaterThan(0);
    });

    it("rejects a non-boolean `indexing` as a malformed body", async () => {
      // Same discipline as snippet/offset/matchCount: optional is fine, wrong
      // type is not — a body we cannot trust is not quietly half-read.
      const request = vi.fn<DaemonRequest>(
        byMode({
          text: () => searchResponse([]),
          semantic: () =>
            new Response(
              JSON.stringify({ mode: "semantic", hits: [], truncated: false, indexing: "yes" }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            ),
        })
      );
      const store = createSearchStore({ request });

      store.setQuery("ws-1", "renewal", DOCS);
      await settleBoth(store);

      expect(store.getState().semanticState).toEqual({ status: "unavailable" });
    });
  });

  // Issue #515: hits ranked from an index that is still being BUILT. Unlike
  // `indexing`, there ARE hits — the palette shows them and says the list may
  // be incomplete.
  describe("hits from a partially built index", () => {
    const partialResponse = (indexPartial: unknown): Response =>
      new Response(
        JSON.stringify({
          mode: "semantic",
          hits: [{ path: "legal/msa.md", score: 0.8, snippet: "renewal", offset: 2 }],
          truncated: false,
          indexPartial,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );

    it("parses indexPartial:true into the loaded state", async () => {
      const request = vi.fn<DaemonRequest>(
        byMode({ text: () => searchResponse([]), semantic: () => partialResponse(true) })
      );
      const store = createSearchStore({ request });

      store.setQuery("ws-1", "renewal", DOCS);
      await settleBoth(store);

      expect(store.getState().semanticState).toEqual({
        status: "loaded",
        hits: [{ path: "legal/msa.md", score: 0.8, snippet: "renewal", offset: 2 }],
        truncated: false,
        indexPartial: true,
      });
    });

    it("leaves the loaded state without the flag when the index is complete", async () => {
      const request = vi.fn<DaemonRequest>(
        byMode({
          text: () => searchResponse([]),
          semantic: () => semanticResponse([{ path: "legal/msa.md", score: 0.8 }]),
        })
      );
      const store = createSearchStore({ request });

      store.setQuery("ws-1", "renewal", DOCS);
      await settleBoth(store);

      const state = store.getState().semanticState;
      expect(state.status).toBe("loaded");
      expect("indexPartial" in state).toBe(false);
    });

    it("rejects a non-boolean `indexPartial` as a malformed body", async () => {
      const request = vi.fn<DaemonRequest>(
        byMode({ text: () => searchResponse([]), semantic: () => partialResponse("yes") })
      );
      const store = createSearchStore({ request });

      store.setQuery("ws-1", "renewal", DOCS);
      await settleBoth(store);

      expect(store.getState().semanticState).toEqual({ status: "unavailable" });
    });

    it("parseSearchResponsePage carries indexPartial through", () => {
      expect(
        parseSearchResponsePage({ mode: "semantic", hits: [], truncated: false, indexPartial: true })
      ).toEqual({ mode: "semantic", hits: [], truncated: false, indexPartial: true });
      expect(
        parseSearchResponsePage({ mode: "semantic", hits: [], truncated: false, indexPartial: 1 })
      ).toBeNull();
    });
  });

  /**
   * A 400 as the daemon actually sends it: the full shared envelope with the
   * engine's `detail`. `isErrorEnvelope` rejects a bare `{code, message}`, and
   * the store only reads `detail` off a real envelope.
   */
  function badRequestWithDetail(detail: string): Response {
    return new Response(
      JSON.stringify({
        code: "bad_request",
        action: "fix_request",
        message: "Bad request.",
        retryable: false,
        detail,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  it("EVERY failure shape collapses to unavailable — never an error to render; only the host's own two statements carry a reason", async () => {
    const unavailable = { status: "unavailable" } as const;
    const cases: Array<{ label: string; make: () => Response; expected: object }> = [
      // A host that never wired semantic search answers 400 bad_request with
      // the engine's own detail. It is a host state, not something the user
      // can act on — but it IS the host stating a capability, and that fact
      // travels (issue #287) so the palette can repeat the host's words.
      // (Only a host composed without a searcher can answer this; every
      // shipped composition wires one and answers the 501 below instead.)
      {
        label: "400 bad_request (unwired)",
        make: () => badRequestWithDetail(SEMANTIC_NOT_AVAILABLE_DETAIL),
        expected: { status: "unavailable", reason: "not_wired" },
      },
      // Any OTHER 400 is a request problem, not a capability statement.
      {
        label: "400 bad_request (other detail)",
        make: () => badRequestWithDetail("query must be at most 512 characters"),
        expected: unavailable,
      },
      // A host with semantic search wired but no working embedding model
      // answers 501 feature_unavailable, as the daemon really sends it: the
      // full shared envelope with the engine's "embedding failed: …" detail.
      // That is the host's other statement about itself — the one a shipped
      // DraftMesh actually makes — and it travels too.
      {
        label: "501 feature_unavailable envelope (no model)",
        make: () =>
          new Response(
            JSON.stringify({
              code: "feature_unavailable",
              action: "feature_unavailable",
              message: "Semantic search is not available on this host.",
              retryable: false,
              detail: "embedding failed: the local model could not be loaded",
            }),
            { status: 501, headers: { "Content-Type": "application/json" } }
          ),
        expected: { status: "unavailable", reason: "model_unavailable" },
      },
      // #1533: a detail that names the retired `draftmesh setup --semantic`
      // verb (the 0.3.x local wording) is no longer its own state. Hosted-only
      // there is nothing for the reader to install, so it reads as any other
      // model that cannot embed.
      {
        label: "501 feature_unavailable envelope naming the retired setup verb (#1533)",
        make: () =>
          new Response(
            JSON.stringify({
              code: "feature_unavailable",
              action: "feature_unavailable",
              message: "Semantic search is not available on this host.",
              retryable: false,
              detail:
                "semantic model unavailable: semantic search is not installed on this computer, so only file names and text were searched. Text search is unaffected. To add semantic search, run `draftmesh setup --semantic` once (about 500 MB, CPU only, no GPU files).",
            }),
            { status: 501, headers: { "Content-Type": "application/json" } }
          ),
        expected: { status: "unavailable", reason: "model_unavailable" },
      },
      // A 501 whose body is NOT a real envelope (`isErrorEnvelope` rejects a
      // bare `{code, message}`) is an unknown failure, not the host speaking,
      // so it stays payload-free.
      {
        label: "501 with a bare body (not an envelope)",
        make: () =>
          new Response(
            JSON.stringify({ code: "feature_unavailable", message: "no embedding model on this host" }),
            { status: 501, headers: { "Content-Type": "application/json" } }
          ),
        expected: unavailable,
      },
      { label: "503", make: () => new Response("", { status: 503 }), expected: unavailable },
      {
        label: "404 envelope",
        make: () => notFoundResponse("No such workspace."),
        expected: unavailable,
      },
      {
        label: "garbage body",
        make: () => new Response("<html>nope</html>", { status: 200 }),
        expected: unavailable,
      },
      // A text-mode body under a semantic request would duplicate the Text
      // matches section under the "Related" heading.
      {
        label: "wrong mode",
        make: () =>
          new Response(JSON.stringify({ mode: "text", hits: [{ path: "a.md", score: 1 }], truncated: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        expected: unavailable,
      },
    ];

    for (const { label, make, expected } of cases) {
      const request = vi.fn<DaemonRequest>(
        byMode({ text: () => searchResponse([]), semantic: make })
      );
      const store = createSearchStore({ request });
      // A query that DOES rank names locally, so "the other halves survive" is
      // a real assertion rather than a vacuous zero-length one.
      store.setQuery("ws-1", "readme", DOCS);
      await settleBoth(store);

      expect(store.getState().semanticState, label).toEqual(expected);
      // The name half is untouched by every one of them.
      expect(store.getState().nameHits.length, label).toBeGreaterThan(0);
    }
  });

  it("a late semantic response from a superseded query is dropped", async () => {
    let resolveSlow: (res: Response) => void = () => {};
    const request = vi.fn<DaemonRequest>(async (_path, init) => {
      const body = JSON.parse(init?.body ?? "{}") as { mode?: string; query?: string };
      if (body.mode !== "semantic") return searchResponse([]);
      if (body.query === "slow query") {
        return await new Promise<Response>((resolve) => (resolveSlow = resolve));
      }
      return semanticResponse([{ path: "fresh.md", score: 0.9, offset: 1 }]);
    });
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "slow query", DOCS);
    await vi.advanceTimersByTimeAsync(SEMANTIC_DEBOUNCE); // "slow query" is hanging
    store.setQuery("ws-1", "fresh query", DOCS); // supersedes it
    await settleBoth(store);

    const afterFresh = store.getState();
    if (afterFresh.semanticState.status !== "loaded") throw new Error("expected loaded");
    expect(afterFresh.semanticState.hits.map((h) => h.path)).toEqual(["fresh.md"]);

    resolveSlow(semanticResponse([{ path: "stale.md", score: 0.1, offset: 0 }]));
    await vi.advanceTimersByTimeAsync(0);

    // Identity, not equality: the superseded response wrote nothing at all.
    expect(store.getState()).toBe(afterFresh);
  });

  it("reset() aborts an in-flight SEMANTIC request and drops its 60s abort timer", async () => {
    // Without this, closing the palette leaves a minute-long timer pointed at a
    // component that no longer exists.
    let seenSignal: AbortSignal | undefined;
    const request = vi.fn<DaemonRequest>((_path, init) => {
      const body = JSON.parse(init?.body ?? "{}") as { mode?: string };
      if (body.mode !== "semantic") return Promise.resolve(searchResponse([]));
      seenSignal = init?.signal;
      return new Promise<Response>(() => {
        /* never settles */
      });
    });
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "renewal", DOCS);
    await vi.advanceTimersByTimeAsync(SEMANTIC_DEBOUNCE);
    expect(seenSignal?.aborted).toBe(false);

    store.reset();

    expect(seenSignal?.aborted).toBe(true);
    expect(store.getState().semanticState).toEqual({ status: "idle" });
  });

  it("reset() before the semantic debounce fires issues no semantic request at all", async () => {
    const request = vi.fn<DaemonRequest>(byMode({ text: () => searchResponse([]) }));
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "renewal", DOCS);
    await vi.advanceTimersByTimeAsync(300); // past the text debounce, before 500
    store.reset();
    await vi.advanceTimersByTimeAsync(SEMANTIC_DEBOUNCE);

    const semanticCalls = request.mock.calls.filter(
      ([, init]) => (JSON.parse(init?.body ?? "{}") as { mode?: string }).mode === "semantic"
    );
    expect(semanticCalls).toHaveLength(0);
  });

  it("survives a first-query index build far past the 10s TEXT timeout", async () => {
    // Requirement: the first semantic query in a workspace triggers a
    // server-side index build. If the semantic call inherited the text lane's
    // 10s abort it would read as permanently unavailable on exactly the big
    // workspaces semantic search is for.
    let resolveSlow: (res: Response) => void = () => {};
    const request = vi.fn<DaemonRequest>(async (_path, init) => {
      const body = JSON.parse(init?.body ?? "{}") as { mode?: string };
      if (body.mode !== "semantic") return searchResponse([]);
      return await new Promise<Response>((resolve) => (resolveSlow = resolve));
    });
    // Constructed with `{ request }` ONLY — the same call the palette makes, so
    // this asserts the PRODUCTION default, not a test-only override.
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "renewal", DOCS);
    await vi.advanceTimersByTimeAsync(SEMANTIC_DEBOUNCE);

    // 45 seconds of index building later, still loading — not aborted.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(store.getState().semanticState).toEqual({ status: "loading" });

    resolveSlow(semanticResponse([{ path: "legal/msa.md", score: 0.8, offset: 5 }]));
    await store.whenSemanticSettled();
    expect(store.getState().semanticState.status).toBe("loaded");
  });

  it("aborts the semantic request once its own 60s budget is exhausted", async () => {
    let seenSignal: AbortSignal | undefined;
    const request = vi.fn<DaemonRequest>((_path, init) => {
      const body = JSON.parse(init?.body ?? "{}") as { mode?: string };
      if (body.mode !== "semantic") return Promise.resolve(searchResponse([]));
      seenSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "renewal", DOCS);
    await vi.advanceTimersByTimeAsync(SEMANTIC_DEBOUNCE);
    await vi.advanceTimersByTimeAsync(60_000);
    await store.whenSemanticSettled();

    expect(seenSignal?.aborted).toBe(true);
    // An abort is just another unavailable — no banner, no retry.
    expect(store.getState().semanticState).toEqual({ status: "unavailable" });
  });

  it("re-entry with the SAME query does not restart the semantic debounce", async () => {
    const request = vi.fn<DaemonRequest>(
      byMode({ text: () => searchResponse([]), semantic: () => semanticResponse([]) })
    );
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "renewal", [doc("notes/api-design.md")]);
    // docs-store drains a page 400ms in; restarting the timer here would starve
    // the semantic POST for as long as the drain lasts.
    await vi.advanceTimersByTimeAsync(400);
    store.setQuery("ws-1", "renewal", DOCS);
    await vi.advanceTimersByTimeAsync(100); // 500ms total since the FIRST setQuery
    await store.whenSemanticSettled();

    const semanticCalls = request.mock.calls.filter(
      ([, init]) => (JSON.parse(init?.body ?? "{}") as { mode?: string }).mode === "semantic"
    );
    expect(semanticCalls).toHaveLength(1);
  });

  it("emits telemetry for the semantic lane with the same privacy shape as text", async () => {
    const request = vi.fn<DaemonRequest>(
      byMode({
        text: () => searchResponse([]),
        semantic: () =>
          semanticResponse([{ path: "secret-notes/plan-alpha.md", score: 0.9, snippet: "top secret merger" }]),
      })
    );
    const { telemetry, events } = recordingTelemetry();
    const store = createSearchStore({ request, telemetry });

    store.setQuery("01WSOPAQUEIDXXXXXXXXXXXXXX", "merger terms", DOCS);
    await settleBoth(store);

    const semanticEvents = events.filter((e) => e.event === "web.search.query" && e.tags?.["mode"] === "semantic");
    expect(semanticEvents).toHaveLength(1);
    expect(semanticEvents[0]?.tags).toMatchObject({
      ws: "01WSOPAQUEIDXXXXXXXXXXXXXX",
      mode: "semantic",
      outcome: "loaded",
      hitCountBucket: "1-10",
    });
    for (const { tags } of events) {
      for (const value of Object.values(tags ?? {})) {
        expect(String(value)).not.toContain("merger");
        expect(String(value)).not.toContain("secret-notes");
        expect(String(value)).not.toContain("plan-alpha");
        expect(String(value)).not.toContain(".md");
      }
    }
  });

  it("an unavailable semantic search emits outcome:failed with no hit bucket", async () => {
    const request = vi.fn<DaemonRequest>(
      byMode({ text: () => searchResponse([]), semantic: () => new Response("", { status: 501 }) })
    );
    const { telemetry, events } = recordingTelemetry();
    const store = createSearchStore({ request, telemetry });

    store.setQuery("ws-1", "renewal", DOCS);
    await settleBoth(store);

    const semanticEvents = events.filter((e) => e.event === "web.search.query" && e.tags?.["mode"] === "semantic");
    expect(semanticEvents).toHaveLength(1);
    expect(semanticEvents[0]?.tags).toMatchObject({ outcome: "failed" });
    expect(semanticEvents[0]?.tags?.["hitCountBucket"]).toBeUndefined();
  });
});

describe("search store lane gating (setQuery's `lanes` argument)", () => {
  it("arms NO semantic timer and makes no semantic request when the lane is off", async () => {
    // The mobile surface's exclusion. Rendering-only exclusion would still have
    // fired a POST carrying a 60-second abort budget on every third keystroke.
    const request = vi.fn<DaemonRequest>(byMode({ text: () => searchResponse([]) }));
    const store = createSearchStore({ request });
    store.setQuery("ws-1", "rollback", DOCS, { semantic: false });
    await settleBoth(store);

    const modes = request.mock.calls.map(
      (call) => (JSON.parse(String(call[1]?.body)) as { mode: string }).mode
    );
    expect(modes).toEqual(["text"]);
    expect(store.getState().semanticState.status).toBe("idle");
  });

  it("makes NO request at all when both server lanes are off, but still ranks names", async () => {
    const request = vi.fn<DaemonRequest>(async () => searchResponse([]));
    const store = createSearchStore({ request });
    store.setQuery("ws-1", "api", DOCS, { text: false, semantic: false });
    await settleBoth(store);

    expect(request.mock.calls.length).toBe(0);
    // The instant half is untouched — it reads nothing but paths in memory.
    expect(store.getState().nameHits.length).toBeGreaterThan(0);
    expect(store.getState().textState.status).toBe("idle");
  });

  it("turning a lane ON for the query already typed really does issue the request", async () => {
    // The lane flags are part of the re-entry key. Without that, this second
    // call would be swallowed as a repeat and the user's explicit "search
    // inside documents" would do nothing at all.
    const request = vi.fn<DaemonRequest>(byMode({ text: () => searchResponse([]) }));
    const store = createSearchStore({ request });

    store.setQuery("ws-1", "rollback", DOCS, { text: false, semantic: false });
    await settleBoth(store);
    expect(request.mock.calls.length).toBe(0);

    store.setQuery("ws-1", "rollback", DOCS, { text: true, semantic: false });
    await settleBoth(store);
    expect(request.mock.calls.length).toBe(1);
  });

  it("defaults both lanes on, so the desktop palette's call is unchanged", async () => {
    const request = vi.fn<DaemonRequest>(
      byMode({ text: () => searchResponse([]), semantic: () => semanticResponse([]) })
    );
    const store = createSearchStore({ request });
    store.setQuery("ws-1", "rollback", DOCS);
    await settleBoth(store);

    const modes = request.mock.calls
      .map((call) => (JSON.parse(String(call[1]?.body)) as { mode: string }).mode)
      .sort();
    expect(modes).toEqual(["semantic", "text"]);
  });
});

describe("parseSearchResponsePage validate-then-use", () => {
  it("accepts a well-formed page and tolerates absent optional hit fields", () => {
    expect(parseSearchResponsePage({ mode: "name", hits: [{ path: "a.md", score: 1 }], truncated: false })).toEqual({
      mode: "name",
      hits: [{ path: "a.md", score: 1 }],
      truncated: false,
    });
  });

  it("rejects unusable bodies", () => {
    expect(parseSearchResponsePage(null)).toBeNull();
    expect(parseSearchResponsePage({ hits: [], truncated: false })).toBeNull();
    expect(parseSearchResponsePage({ mode: "text", hits: {}, truncated: false })).toBeNull();
    expect(parseSearchResponsePage({ mode: "text", hits: [], truncated: "no" })).toBeNull();
    expect(parseSearchResponsePage({ mode: "text", hits: [{ path: 1, score: 1 }], truncated: false })).toBeNull();
    // Optional fields present with the wrong type are rejected, not ignored.
    expect(
      parseSearchResponsePage({ mode: "text", hits: [{ path: "a.md", score: 1, offset: "3" }], truncated: false })
    ).toBeNull();
  });

  it("carries partial + notSearched through, and rejects them when malformed", () => {
    // Issue #228. Additive, so an older daemon's body (neither field) parses
    // exactly as before — and a present-but-wrong-typed field is a malformed
    // body, the same rule every other optional field follows.
    expect(
      parseSearchResponsePage({
        mode: "text",
        hits: [],
        truncated: false,
        partial: true,
        notSearched: 42,
      })
    ).toEqual({ mode: "text", hits: [], truncated: false, partial: true, notSearched: 42 });

    expect(
      parseSearchResponsePage({ mode: "text", hits: [], truncated: false, partial: "yes" })
    ).toBeNull();
    expect(
      parseSearchResponsePage({ mode: "text", hits: [], truncated: false, notSearched: 1.5 })
    ).toBeNull();
  });

  it("preserves retryable model startup reasons and rejects unknown reasons", () => {
    expect(
      parseSearchResponsePage({
        mode: "semantic",
        hits: [],
        truncated: false,
        indexing: true,
        reason: "model_downloading",
      })
    ).toEqual({
      mode: "semantic",
      hits: [],
      truncated: false,
      indexing: true,
      reason: "model_downloading",
    });
    expect(
      parseSearchResponsePage({
        mode: "semantic",
        hits: [],
        truncated: false,
        indexing: true,
        reason: "model_loading",
      })
    ).toEqual({
      mode: "semantic",
      hits: [],
      truncated: false,
      indexing: true,
      reason: "model_loading",
    });
    expect(
      parseSearchResponsePage({
        mode: "semantic",
        hits: [],
        truncated: false,
        reason: "starting",
      })
    ).toBeNull();
  });
});

describe("partial text sweeps reach the state the palette renders (issue #228)", () => {
  it("a partial page sets partial + notSearched on the loaded text state", async () => {
    const request = vi.fn<DaemonRequest>(
      async () =>
        new Response(
          JSON.stringify({
            mode: "text",
            hits: [{ path: "a.md", score: 0.5, snippet: "alpha" }],
            truncated: false,
            partial: true,
            notSearched: 7,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    );
    const store = createSearchStore({ request });
    store.setQuery("01WSOPAQUEIDXXXXXXXXXXXXXX", "alpha", DOCS);
    await settle(store);

    const state = store.getState().textState;
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") return;
    expect(state.partial).toBe(true);
    expect(state.notSearched).toBe(7);
  });

  it("a complete page leaves partial unset — the field is never a standing false", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      searchResponse([{ path: "a.md", score: 0.5, snippet: "alpha" }])
    );
    const store = createSearchStore({ request });
    store.setQuery("01WSOPAQUEIDXXXXXXXXXXXXXX", "alpha", DOCS);
    await settle(store);

    const state = store.getState().textState;
    expect(state.status).toBe("loaded");
    if (state.status !== "loaded") return;
    expect(state.partial).toBeUndefined();
  });
});

describe("search store telemetry privacy", () => {
  it("tags carry opaque ws, mode, latency and a bucket — never the query or a path", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      searchResponse([{ path: "secret-notes/plan-alpha.md", score: 0.9, snippet: "top secret merger" }])
    );
    const { telemetry, events } = recordingTelemetry();
    const store = createSearchStore({ request, telemetry });

    store.setQuery("01WSOPAQUEIDXXXXXXXXXXXXXX", "merger", DOCS);
    await settle(store);

    const searchEvents = events.filter((e) => e.event === "web.search.query");
    expect(searchEvents).toHaveLength(1);
    expect(searchEvents[0]?.tags).toMatchObject({
      ws: "01WSOPAQUEIDXXXXXXXXXXXXXX",
      mode: "text",
      outcome: "loaded",
      hitCountBucket: "1-10",
    });
    for (const { tags } of events) {
      for (const value of Object.values(tags ?? {})) {
        expect(String(value)).not.toContain("merger");
        expect(String(value)).not.toContain("secret-notes");
        expect(String(value)).not.toContain("plan-alpha");
        expect(String(value)).not.toContain(".md");
      }
    }
  });

  it("a failed search emits outcome:failed with no hit bucket", async () => {
    const request = vi.fn<DaemonRequest>(async () => {
      throw new TypeError("fetch failed");
    });
    const { telemetry, events } = recordingTelemetry();
    const store = createSearchStore({ request, telemetry });

    store.setQuery("ws-1", "api", DOCS);
    await settle(store);

    const searchEvents = events.filter((e) => e.event === "web.search.query");
    expect(searchEvents).toHaveLength(1);
    expect(searchEvents[0]?.tags).toMatchObject({ outcome: "failed" });
    expect(searchEvents[0]?.tags?.["hitCountBucket"]).toBeUndefined();
  });
});
