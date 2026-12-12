// @vitest-environment node
// Doc-history-store state machine tests (node environment — pagination, cursor
// discipline, stale-drop, rollback, failure classification, and telemetry).

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDocHistoryStore,
  historyIsComplete,
  historyPath,
  ordinalVersions,
  parseVersionHistoryPage,
  versionContentPath,
} from "../src/workspaces/doc-history-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import { approvalVersionOrdinal, textEditedOrdinal } from "../src/workspaces/approval-version-ordinal";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";
import {
  badRequestResponse,
  historyPageResponse,
  notFoundResponse,
  pagedHistoryDaemon,
  rollbackNoopResponse,
  rollbackRestoredResponse,
  serverErrorResponse,
  staleVersionResponse,
} from "./helpers";

// ---------------------------------------------------------------------------
// Shared test utilities
// ---------------------------------------------------------------------------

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

function version(
  versionId: string,
  when = "Today 2:00 PM",
  whatChanged = "Edited plan.md"
): { versionId: string; when: string; whatChanged: string } {
  return { versionId, when, whatChanged };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// historyPath
// ---------------------------------------------------------------------------

describe("historyPath", () => {
  it("includes pageSize when provided and round-trips an opaque cursor verbatim", () => {
    const p = historyPath("ws-1", "plan.md", "srv-cursor-abc", 10);
    const url = new URL(`http://127.0.0.1${p}`);
    expect(url.searchParams.get("pageSize")).toBe("10");
    expect(url.searchParams.get("cursor")).toBe("srv-cursor-abc");
    expect(url.pathname).toBe("/v1/workspaces/ws-1/docs/plan.md/history");
  });

  it("omits cursor param on the first page (cursor null)", () => {
    const p = historyPath("ws-1", "plan.md", null, 5);
    const url = new URL(`http://127.0.0.1${p}`);
    expect(url.searchParams.has("cursor")).toBe(false);
  });

  it("omits pageSize when not provided", () => {
    const p = historyPath("ws-1", "plan.md", null);
    const url = new URL(`http://127.0.0.1${p}`);
    expect(url.searchParams.has("pageSize")).toBe(false);
  });

  it("percent-encodes path segments individually", () => {
    const p = historyPath("ws-1", "folder/my doc.md", null);
    expect(p).toContain("/docs/folder/my%20doc.md/history");
  });
});

// ---------------------------------------------------------------------------
// parseVersionHistoryPage
// ---------------------------------------------------------------------------

describe("parseVersionHistoryPage", () => {
  it("returns a valid page", () => {
    const raw = {
      items: [{ versionId: "v1", when: "Today 2:00 PM", whatChanged: "Edited plan.md" }],
      hasMore: false,
      nextCursor: null,
    };
    const result = parseVersionHistoryPage(raw);
    expect(result).not.toBeNull();
    expect(result!.items).toHaveLength(1);
    expect(result!.nextCursor).toBeNull();
  });

  it("carries a valid createdAt and tolerates older or malformed hosts by falling back to when", () => {
    const base = { versionId: "v1", when: "Today 2:00 PM UTC", whatChanged: "Edited plan.md" };
    const current = parseVersionHistoryPage({
      items: [{ ...base, createdAt: "2026-09-26T04:49:00.000Z" }],
      nextCursor: null,
    });
    const older = parseVersionHistoryPage({ items: [base], nextCursor: null });
    const malformed = parseVersionHistoryPage({
      items: [{ ...base, createdAt: "not-an-instant" }],
      nextCursor: null,
    });

    expect(current?.items[0]?.createdAt).toBe("2026-09-26T04:49:00.000Z");
    expect(older?.items[0]?.createdAt).toBeUndefined();
    expect(malformed?.items[0]?.createdAt).toBeUndefined();
    expect(malformed?.items[0]?.when).toBe(base.when);
  });

  it("rejects items missing versionId", () => {
    const raw = { items: [{ when: "Today", whatChanged: "Edited" }], nextCursor: null };
    expect(parseVersionHistoryPage(raw)).toBeNull();
  });

  it("rejects items missing when", () => {
    const raw = { items: [{ versionId: "v1", whatChanged: "Edited" }], nextCursor: null };
    expect(parseVersionHistoryPage(raw)).toBeNull();
  });

  it("rejects items missing whatChanged", () => {
    const raw = { items: [{ versionId: "v1", when: "Today" }], nextCursor: null };
    expect(parseVersionHistoryPage(raw)).toBeNull();
  });

  it("tolerates absent hasMore, defaulting from nextCursor", () => {
    const raw = { items: [], nextCursor: "some-cursor" };
    const result = parseVersionHistoryPage(raw);
    expect(result).not.toBeNull();
    expect(result!.hasMore).toBe(true);
  });

  it("rejects non-null, non-string nextCursor", () => {
    const raw = { items: [], nextCursor: 42 };
    expect(parseVersionHistoryPage(raw)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// parseVersionHistoryPage — principalKind (IDENT-007)
// ---------------------------------------------------------------------------

describe("parseVersionHistoryPage — principalKind", () => {
  it("tolerates an item missing principalKind (older daemon) — parses undefined", () => {
    const raw = {
      items: [{ versionId: "v1", when: "Today", whatChanged: "Edited" }],
      nextCursor: null,
    };
    const result = parseVersionHistoryPage(raw);
    expect(result).not.toBeNull();
    expect(result!.items[0]!.principalKind).toBeUndefined();
  });

  it("parses a recognized principalKind value", () => {
    const raw = {
      items: [{ versionId: "v1", when: "Today", whatChanged: "Edited", principalKind: "agent" }],
      nextCursor: null,
    };
    const result = parseVersionHistoryPage(raw);
    expect(result).not.toBeNull();
    expect(result!.items[0]!.principalKind).toBe("agent");
  });

  it("degrades an unrecognized principalKind to undefined without failing the parse", () => {
    const raw = {
      items: [{ versionId: "v1", when: "Today", whatChanged: "Edited", principalKind: "garbage" }],
      nextCursor: null,
    };
    const result = parseVersionHistoryPage(raw);
    expect(result).not.toBeNull();
    expect(result!.items[0]!.principalKind).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// parseVersionHistoryPage — per-row attribution (issue #207)
// ---------------------------------------------------------------------------

describe("parseVersionHistoryPage — attribution and principalId", () => {
  const item = (extra: Record<string, unknown>): Record<string, unknown> => ({
    versionId: "v1",
    when: "Today",
    whatChanged: "Edited",
    ...extra,
  });

  it("keeps both fields when the daemon sends them", () => {
    const result = parseVersionHistoryPage({
      items: [item({ attribution: "guest", principalId: "gl_01LINK_n0nce", principalKind: "user" })],
      nextCursor: null,
    });
    expect(result).not.toBeNull();
    expect(result!.items[0]!.attribution).toBe("guest");
    expect(result!.items[0]!.principalId).toBe("gl_01LINK_n0nce");
  });

  it("parses every attribution the engine can emit", () => {
    for (const value of ["account", "self-asserted", "guest", "agent", "disk", "system"]) {
      const result = parseVersionHistoryPage({
        items: [item({ attribution: value })],
        nextCursor: null,
      });
      expect(result!.items[0]!.attribution).toBe(value);
    }
  });

  it("tolerates an older daemon that sends neither field", () => {
    const result = parseVersionHistoryPage({ items: [item({})], nextCursor: null });
    expect(result).not.toBeNull();
    expect(result!.items[0]!.attribution).toBeUndefined();
    expect(result!.items[0]!.principalId).toBeUndefined();
  });

  it("degrades an unrecognized attribution to undefined without failing the parse", () => {
    // Distinct from the older-daemon case: a NEWER daemon (or a corrupted
    // response) sending a value this build has never heard of must render as a
    // plain row, never blank the whole panel.
    const result = parseVersionHistoryPage({
      items: [item({ attribution: "verified-by-vibes", principalId: 42 })],
      nextCursor: null,
    });
    expect(result).not.toBeNull();
    expect(result!.items[0]!.attribution).toBeUndefined();
    expect(result!.items[0]!.principalId).toBeUndefined();
    expect(result!.items[0]!.whatChanged).toBe("Edited");
  });

  it("drops an empty-string principalId rather than carrying a falsy id", () => {
    const result = parseVersionHistoryPage({
      items: [item({ principalId: "" })],
      nextCursor: null,
    });
    expect(result!.items[0]!.principalId).toBeUndefined();
  });

  it("keeps validated device claims and deviceRecorded, but drops an unknown claim", () => {
    const result = parseVersionHistoryPage({
      items: [
        item({
          actor: {
            name: "Claude Code",
            principalId: "agent-claude",
            principalKind: "agent",
            source: "device-claim",
            claim: "agent",
          },
          deviceRecorded: true,
        }),
        item({
          actor: { name: "Claude Code", source: "device-claim", claim: "person" },
          deviceRecorded: "true",
        }),
      ],
      nextCursor: null,
    });
    expect(result?.items[0]).toMatchObject({
      actor: {
        name: "Claude Code",
        principalId: "agent-claude",
        principalKind: "agent",
        source: "device-claim",
        claim: "agent",
      },
      deviceRecorded: true,
    });
    expect(result?.items[1]?.actor).toBeUndefined();
    expect(result?.items[1]?.deviceRecorded).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// parseVersionHistoryPage — approval classification (issue #45 T2)
// ---------------------------------------------------------------------------

describe("parseVersionHistoryPage — approval classification", () => {
  it("parses a valid kind + decision pair", () => {
    const raw = {
      items: [
        { versionId: "v1", when: "Today", whatChanged: "Edited", kind: "approval", decision: "approved" },
        { versionId: "v2", when: "Today", whatChanged: "Edited", kind: "approval", decision: "changes_requested" },
      ],
      nextCursor: null,
    };
    const result = parseVersionHistoryPage(raw);
    expect(result).not.toBeNull();
    expect(result!.items[0]!.kind).toBe("approval");
    expect(result!.items[0]!.decision).toBe("approved");
    expect(result!.items[1]!.decision).toBe("changes_requested");
  });

  it("tolerates absence (older daemon) and drops half-valid pairs", () => {
    const raw = {
      items: [
        { versionId: "v1", when: "Today", whatChanged: "Edited" },
        { versionId: "v2", when: "Today", whatChanged: "Edited", kind: "approval" },
        { versionId: "v3", when: "Today", whatChanged: "Edited", kind: "approval", decision: "garbage" },
        { versionId: "v4", when: "Today", whatChanged: "Edited", decision: "approved" },
      ],
      nextCursor: null,
    };
    const result = parseVersionHistoryPage(raw);
    expect(result).not.toBeNull();
    for (const item of result!.items) {
      expect(item.kind).toBeUndefined();
      expect(item.decision).toBeUndefined();
    }
  });
});

describe("parseVersionHistoryPage — plainEdit (#604)", () => {
  it("keeps only a literal true and remains compatible with older or malformed hosts", () => {
    const base = { versionId: "v1", when: "Today", whatChanged: "Edited" };
    const result = parseVersionHistoryPage({
      items: [
        { ...base, versionId: "true", plainEdit: true },
        { ...base, versionId: "absent" },
        { ...base, versionId: "false", plainEdit: false },
        { ...base, versionId: "garbage", plainEdit: "true" },
      ],
      nextCursor: null,
    });
    expect(result?.items.map((item) => item.plainEdit)).toEqual([
      true,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("parseVersionHistoryPage — textChange and versionOrdinal (#740 D2/D10)", () => {
  it("keeps literal booleans and positive integers only; anything else is absent", () => {
    const base = { versionId: "v1", when: "Today", whatChanged: "Edited" };
    const result = parseVersionHistoryPage({
      items: [
        { ...base, versionId: "text", textChange: true, versionOrdinal: 3 },
        { ...base, versionId: "annotation", textChange: false, versionOrdinal: 2 },
        { ...base, versionId: "absent" },
        { ...base, versionId: "garbage", textChange: "false", versionOrdinal: "1" },
        { ...base, versionId: "bad-number", textChange: 0, versionOrdinal: 0 },
        { ...base, versionId: "fraction", versionOrdinal: 1.5 },
      ],
      nextCursor: null,
    });
    expect(result?.items.map((item) => [item.versionId, item.textChange, item.versionOrdinal])).toEqual([
      ["text", true, 3],
      ["annotation", false, 2],
      ["absent", undefined, undefined],
      ["garbage", undefined, undefined],
      ["bad-number", undefined, undefined],
      ["fraction", undefined, undefined],
    ]);
    expect(result?.items.find((item) => item.versionId === "absent")).not.toHaveProperty("textChange");
  });
});

// Issue #596: a Free workspace's history window ends the list with a null
// cursor although older versions exist. The store must not call that list
// complete, or every client count numbers from the window's start.
describe("history window (#596)", () => {
  const WINDOW = "2026-08-14T00:00:00.000Z";

  it("parses historyWindowStart, keeping only a parseable timestamp", () => {
    const base = { items: [], hasMore: false, nextCursor: null };
    expect(parseVersionHistoryPage({ ...base, historyWindowStart: WINDOW })?.historyWindowStart).toBe(WINDOW);
    expect(parseVersionHistoryPage({ ...base, historyWindowStart: "soon" })).not.toHaveProperty("historyWindowStart");
    expect(parseVersionHistoryPage({ ...base, historyWindowStart: 7 })).not.toHaveProperty("historyWindowStart");
    expect(parseVersionHistoryPage(base)).not.toHaveProperty("historyWindowStart");
  });

  it("a windowed page is loaded with its window and is not the complete history", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [
            { ...version("c3"), principal: "Maya", textChange: true, versionOrdinal: 3 },
            { ...version("c2"), principal: "Maya", textChange: true, versionOrdinal: 2 },
          ],
          hasMore: false,
          nextCursor: null,
          historyWindowStart: WINDOW,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const store = createDocHistoryStore({ request });
    await store.open("ws-1", "plan.md");
    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.nextCursor).toBeNull();
    expect(s.historyWindowStart).toBe(WINDOW);
    expect(historyIsComplete(s)).toBe(false);
  });

  it("an exhausted, unwindowed list is complete; a live cursor is not", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(historyPageResponse([version("v1")], null));
    const store = createDocHistoryStore({ request });
    await store.open("ws-1", "plan.md");
    const s = store.getState();
    if (s.status !== "loaded") throw new Error("not loaded");
    expect(s.historyWindowStart).toBeNull();
    expect(historyIsComplete(s)).toBe(true);
    expect(historyIsComplete({ nextCursor: "more" })).toBe(false);
  });
});

describe("approval pins past the window (#1563)", () => {
  const WINDOW = "2026-08-14T00:00:00.000Z";

  it("parses approvedPins, keeping only an id with a positive integer number", () => {
    const base = { items: [], hasMore: false, nextCursor: null, historyWindowStart: WINDOW };
    expect(
      parseVersionHistoryPage({
        ...base,
        approvedPins: [
          { versionId: "p1", versionOrdinal: 4 },
          { versionId: "", versionOrdinal: 2 },
          { versionId: "p2", versionOrdinal: 0 },
          { versionId: "p3", versionOrdinal: 1.5 },
          { versionId: "p4" },
          null,
          "p5",
        ],
      })?.approvedPins
    ).toEqual([{ versionId: "p1", versionOrdinal: 4 }]);
    expect(parseVersionHistoryPage({ ...base, approvedPins: "p1" })).not.toHaveProperty("approvedPins");
    expect(parseVersionHistoryPage(base)).not.toHaveProperty("approvedPins");
  });

  it("an approval pinned before the window is numbered from the host's pin; nothing walks past the window through it", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [{ ...version("c9"), principal: "Maya", principalId: "p-maya", textChange: true, versionOrdinal: 9 }],
          hasMore: false,
          nextCursor: null,
          historyWindowStart: WINDOW,
          approvedPins: [{ versionId: "old-pin", versionOrdinal: 4 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const store = createDocHistoryStore({ request });
    await store.open("ws-1", "plan.md");
    const s = store.getState();
    if (s.status !== "loaded") throw new Error("not loaded");
    // Not a history row.
    expect(s.versions.map((v) => v.versionId)).toEqual(["c9"]);
    const versions = ordinalVersions(s);
    // The bug: the windowed list alone cannot number the old pin.
    expect(approvalVersionOrdinal(s.versions, historyIsComplete(s), "old-pin")).toBeNull();
    expect(approvalVersionOrdinal(versions, historyIsComplete(s), "old-pin")).toBe(4);
    expect(approvalVersionOrdinal(versions, historyIsComplete(s), "c9")).toBe(9);
    // An unflagged pin ends a text-edit walk with no notice, never a guess.
    expect(textEditedOrdinal(versions, historyIsComplete(s), "old-pin", new Set(["p-maya"]))).toBeNull();
  });

  it("a pin already in the list is not repeated, and no pins means the list itself", () => {
    const listed = [{ versionId: "a", when: "", whatChanged: "", principal: "", versionOrdinal: 2 }];
    expect(ordinalVersions({ versions: listed })).toBe(listed);
    expect(ordinalVersions({ versions: listed, approvedPins: [{ versionId: "a", versionOrdinal: 2 }] })).toEqual(listed);
  });
});

// ---------------------------------------------------------------------------
// open / loading / loaded
// ---------------------------------------------------------------------------

describe("open", () => {
  it("loads page 1 and sets nextCursor from the body", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(
      historyPageResponse([version("v1")], "cursor-1")
    );
    const store = createDocHistoryStore({ request, pageSize: 10 });
    await store.open("ws-1", "plan.md");

    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.versions).toHaveLength(1);
    expect(s.nextCursor).toBe("cursor-1");
    expect(s.loadingMore).toBe(false);
  });

  it("loads an empty page and stays in loaded state (not an error)", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(
      historyPageResponse([], null)
    );
    const store = createDocHistoryStore({ request });
    await store.open("ws-1", "plan.md");

    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.versions).toHaveLength(0);
    expect(s.nextCursor).toBeNull();
  });

  it("sets failed state on envelope error", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(notFoundResponse());
    const store = createDocHistoryStore({ request });
    await store.open("ws-1", "plan.md");

    const s = store.getState();
    expect(s.status).toBe("failed");
  });

  it("sets failed state on transport throw", async () => {
    const request = vi.fn<DaemonRequest>().mockRejectedValueOnce(new TypeError("network"));
    const store = createDocHistoryStore({ request });
    await store.open("ws-1", "plan.md");

    const s = store.getState();
    expect(s.status).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// single-version history
// ---------------------------------------------------------------------------

describe("single-version history", () => {
  it("loads one item with nextCursor null", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(
      historyPageResponse([version("v-only")], null)
    );
    const store = createDocHistoryStore({ request });
    await store.open("ws-1", "plan.md");

    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.versions).toHaveLength(1);
    expect(s.nextCursor).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// loadMore / pagination
// ---------------------------------------------------------------------------

describe("loadMore", () => {
  it("sends the page-1 cursor and appends page 2 in order", async () => {
    const { request, issuedCursors } = pagedHistoryDaemon(
      [version("v3"), version("v2"), version("v1")],
      2
    );
    const store = createDocHistoryStore({ request: request as unknown as DaemonRequest, pageSize: 2 });
    await store.open("ws-1", "plan.md");
    await store.loadMore();

    expect(request).toHaveBeenCalledTimes(2);
    // Second call used the server-issued cursor
    const secondCallPath = (request.mock.calls[1]![0] as string);
    expect(secondCallPath).toContain(issuedCursors[0]);

    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    // All 3 versions accumulated in order
    expect(s.versions).toHaveLength(3);
    expect(s.versions[0]!.versionId).toBe("v3");
    expect(s.versions[1]!.versionId).toBe("v2");
    expect(s.versions[2]!.versionId).toBe("v1");
    expect(s.nextCursor).toBeNull();
  });

  it("is a no-op when nextCursor is null (explicit exhaustion)", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(
      historyPageResponse([version("v1")], null)
    );
    const store = createDocHistoryStore({ request });
    await store.open("ws-1", "plan.md");
    await store.loadMore(); // should not call request again

    expect(request).toHaveBeenCalledTimes(1);
  });

  it("de-dupes a versionId already accumulated (seenIds)", async () => {
    // Page 1 returns v1; page 2 duplicates v1 (defensive)
    const req = vi.fn<DaemonRequest>()
      .mockResolvedValueOnce(historyPageResponse([version("v1")], "cursor-1"))
      .mockResolvedValueOnce(historyPageResponse([version("v1"), version("v2")], null));
    const store = createDocHistoryStore({ request: req, pageSize: 1 });
    await store.open("ws-1", "plan.md");
    await store.loadMore();

    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    // v1 appears only once despite being in both pages
    const ids = s.versions.map((v) => v.versionId);
    expect(ids.filter((id) => id === "v1")).toHaveLength(1);
    expect(ids).toContain("v2");
  });
});

// ---------------------------------------------------------------------------
// stale-drop
// ---------------------------------------------------------------------------

describe("stale-drop", () => {
  it("drops a superseded fetch on rapid re-open (generation)", async () => {
    let resolve1!: (r: Response) => void;
    const slow = new Promise<Response>((res) => { resolve1 = res; });
    const request = vi.fn<DaemonRequest>()
      .mockReturnValueOnce(slow)
      .mockResolvedValueOnce(historyPageResponse([version("v-new")], null));

    const store = createDocHistoryStore({ request });
    const p1 = store.open("ws-1", "plan.md");
    const p2 = store.open("ws-1", "plan.md"); // supersedes p1
    // Resolve p1 after p2 is in flight — the late response must be dropped
    resolve1(historyPageResponse([version("v-old")], null));
    await Promise.all([p1, p2]);

    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    // Only the second open's result should be reflected
    expect(s.versions[0]!.versionId).toBe("v-new");
  });
});

// ---------------------------------------------------------------------------
// rollback
// ---------------------------------------------------------------------------

describe("rollback", () => {
  it("POSTs exactly { versionId } and returns restored with the new versionId", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(
      rollbackRestoredResponse("v-new")
    );
    const store = createDocHistoryStore({ request });
    const { result, token } = await store.rollback("ws-1", "plan.md", "v-old");

    // Assert POST body
    const [, init] = request.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string) as Record<string, unknown>;
    expect(body).toEqual({ versionId: "v-old" });
    expect((init as RequestInit).method).toBe("POST");

    expect(result.kind).toBe("restored");
    if (result.kind !== "restored") return;
    expect(result.versionId).toBe("v-new");

    // Token should be current (no reset between rollback and here)
    expect(store.isRollbackCurrent(token)).toBe(true);
  });

  it("returns noop and carries no versionId on { kind: 'noop' } response", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(rollbackNoopResponse());
    const store = createDocHistoryStore({ request });
    const { result } = await store.rollback("ws-1", "plan.md", "v-cur");

    expect(result.kind).toBe("noop");
    // noop has no versionId field
    expect((result as Record<string, unknown>)["versionId"]).toBeUndefined();
  });

  it("returns failure envelope with code not_found on 404 (stale version)", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(staleVersionResponse());
    const store = createDocHistoryStore({ request });
    const { result } = await store.rollback("ws-1", "plan.md", "v-stale");

    expect(result.kind).toBe("failure");
    if (result.kind !== "failure") return;
    expect(result.failure.kind).toBe("envelope");
    if (result.failure.kind !== "envelope") return;
    expect(result.failure.envelope.code).toBe("not_found");
  });

  it("returns failure unreachable on transport throw", async () => {
    const request = vi.fn<DaemonRequest>().mockRejectedValueOnce(new TypeError("network down"));
    const store = createDocHistoryStore({ request });
    const { result } = await store.rollback("ws-1", "plan.md", "v-old");

    expect(result.kind).toBe("failure");
    if (result.kind !== "failure") return;
    expect(result.failure.kind).toBe("unreachable");
  });

  it("returns failure envelope on 500 server_error", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(serverErrorResponse());
    const store = createDocHistoryStore({ request });
    const { result } = await store.rollback("ws-1", "plan.md", "v-old");

    expect(result.kind).toBe("failure");
    if (result.kind !== "failure") return;
    expect(result.failure.kind).toBe("envelope");
    if (result.failure.kind !== "envelope") return;
    expect(result.failure.envelope.code).toBe("server_error");
  });

  it("never rejects even when request throws synchronously", async () => {
    const request = vi.fn<DaemonRequest>().mockImplementation(() => {
      throw new Error("sync throw");
    });
    const store = createDocHistoryStore({ request });
    // Should not throw
    const { result } = await store.rollback("ws-1", "plan.md", "v-old");
    expect(result.kind).toBe("failure");
  });

  it("does not abort an in-flight history loadMore (no shared generation)", async () => {
    let resolveHistory!: (r: Response) => void;
    const slowHistory = new Promise<Response>((res) => { resolveHistory = res; });

    const request = vi.fn<DaemonRequest>()
      // First call: page 1 of history
      .mockResolvedValueOnce(historyPageResponse([version("v2")], "cursor-1"))
      // Second call: page 2 (slow, simulates a loadMore in flight)
      .mockReturnValueOnce(slowHistory)
      // Third call: rollback
      .mockResolvedValueOnce(rollbackRestoredResponse("v-new"));

    const store = createDocHistoryStore({ request: request as unknown as DaemonRequest, pageSize: 1 });
    await store.open("ws-1", "plan.md");

    // Start a loadMore (will be slow)
    const loadMorePromise = store.loadMore();

    // Rollback concurrently — must NOT abort the loadMore's controller
    const { result: rollbackResult } = await store.rollback("ws-1", "plan.md", "v2");
    expect(rollbackResult.kind).toBe("restored");

    // Now resolve the slow history page
    resolveHistory(historyPageResponse([version("v1")], null));
    await loadMorePromise;

    // The loadMore should have completed successfully (not been aborted by rollback)
    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.versions).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// reset
// ---------------------------------------------------------------------------

describe("reset", () => {
  it("returns store to idle and aborts in-flight", async () => {
    let resolveOpen!: (r: Response) => void;
    const slowOpen = new Promise<Response>((res) => { resolveOpen = res; });
    const request = vi.fn<DaemonRequest>().mockReturnValueOnce(slowOpen);

    const store = createDocHistoryStore({ request });
    const openPromise = store.open("ws-1", "plan.md");

    store.reset();
    resolveOpen(historyPageResponse([version("v1")], null));
    await openPromise; // stale — must be dropped

    expect(store.getState().status).toBe("idle");
  });
});

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

describe("telemetry", () => {
  it("open emits web.history.view with bucketed count only (no versionId/cursor/path)", async () => {
    const { telemetry, events } = recordingTelemetry();
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(
      historyPageResponse([version("v1"), version("v2")], null)
    );
    const store = createDocHistoryStore({ request, telemetry });
    await store.open("ws-1", "plan.md");

    const viewEvent = events.find((e) => e.event === "web.history.view");
    expect(viewEvent).toBeDefined();
    const tags = viewEvent!.tags as Record<string, unknown>;
    expect(tags["ws"]).toBe("ws-1");
    expect(tags["count"]).toBeDefined();
    // Must NOT contain any versionId, cursor, or path values
    const tagStr = JSON.stringify(tags);
    expect(tagStr).not.toContain("v1");
    expect(tagStr).not.toContain("v2");
    expect(tagStr).not.toContain("plan.md");
  });

  it("loadMore emits web.history.page with 1-based page number", async () => {
    const { telemetry, events } = recordingTelemetry();
    const { request } = pagedHistoryDaemon([version("v2"), version("v1")], 1);
    const store = createDocHistoryStore({
      request: request as unknown as DaemonRequest,
      telemetry,
      pageSize: 1,
    });
    await store.open("ws-1", "plan.md");
    await store.loadMore();

    const pageEvent = events.find((e) => e.event === "web.history.page");
    expect(pageEvent).toBeDefined();
    const tags = pageEvent!.tags as Record<string, unknown>;
    expect(tags["ws"]).toBe("ws-1");
    expect(tags["page"]).toBe(2); // 1-based, second page
  });

  it("rollback emits attempt then success {outcome} with no content/versionId/cursor", async () => {
    const { telemetry, events } = recordingTelemetry();
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(
      rollbackRestoredResponse("v-new-secret")
    );
    const store = createDocHistoryStore({ request, telemetry });
    await store.rollback("ws-1", "plan.md", "v-old-secret");

    const attemptEvent = events.find((e) => e.event === "web.rollback.attempt");
    expect(attemptEvent).toBeDefined();
    const successEvent = events.find((e) => e.event === "web.rollback.success");
    expect(successEvent).toBeDefined();

    // No versionId or path values in any tag
    const allTags = JSON.stringify(events);
    expect(allTags).not.toContain("v-new-secret");
    expect(allTags).not.toContain("v-old-secret");
    expect(allTags).not.toContain("plan.md");

    const successTags = successEvent!.tags as Record<string, unknown>;
    expect(successTags["outcome"]).toBe("restored");
  });

  it("rollback failure tags carry errorCode only", async () => {
    const { telemetry, events } = recordingTelemetry();
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(staleVersionResponse());
    const store = createDocHistoryStore({ request, telemetry });
    await store.rollback("ws-1", "plan.md", "v-gone");

    // An attempt event with errorCode should exist
    const attemptWithCode = events.filter(
      (e) =>
        e.event === "web.rollback.attempt" &&
        (e.tags as Record<string, unknown>)["errorCode"] !== undefined
    );
    expect(attemptWithCode).toHaveLength(1);
    const tags = attemptWithCode[0]!.tags as Record<string, unknown>;
    expect(tags["errorCode"]).toBe("not_found");
    // versionId must not leak
    const allTags = JSON.stringify(events);
    expect(allTags).not.toContain("v-gone");
  });

  it("open failure emits web.history.view with event error-state-shown and errorCode", async () => {
    const { telemetry, events } = recordingTelemetry();
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(notFoundResponse());
    const store = createDocHistoryStore({ request, telemetry });
    await store.open("ws-1", "plan.md");

    const viewEvent = events.find(
      (e) =>
        e.event === "web.history.view" &&
        (e.tags as Record<string, unknown>)["event"] === "error-state-shown"
    );
    expect(viewEvent).toBeDefined();
    const tags = viewEvent!.tags as Record<string, unknown>;
    expect(tags["errorCode"]).toBeDefined();
    // A panel open is the manual trigger — the default, unstated by the caller.
    expect(tags["trigger"]).toBe("manual");
  });

  // Issue #206: DocumentView pages history in the background, panel closed, so
  // a sign-off badge can number its record. Those loads render nothing, and the
  // tags must not pretend otherwise.
  it("an auto open reports its errorCode WITHOUT claiming an error state was shown", async () => {
    const { telemetry, events } = recordingTelemetry();
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(notFoundResponse());
    const store = createDocHistoryStore({ request, telemetry });
    await store.open("ws-1", "plan.md", { trigger: "auto" });

    const viewEvents = events.filter((e) => e.event === "web.history.view");
    expect(viewEvents).toHaveLength(1);
    const tags = viewEvents[0]!.tags as Record<string, unknown>;
    expect(tags["trigger"]).toBe("auto");
    // The failure is still counted...
    expect(tags["errorCode"]).toBeDefined();
    // ...but nothing was on screen, so this tag must be absent.
    expect(tags["event"]).toBeUndefined();
  });

  it("loadMore inherits the trigger of the open that started the sequence", async () => {
    const { telemetry, events } = recordingTelemetry();
    const { request } = pagedHistoryDaemon([version("v2"), version("v1")], 1);
    const store = createDocHistoryStore({
      request: request as unknown as DaemonRequest,
      telemetry,
      pageSize: 1,
    });
    // loadMore() takes no arguments, so the only way its emit can be truthful
    // is for the store to remember what started the walk.
    await store.open("ws-1", "plan.md", { trigger: "auto" });
    await store.loadMore();

    const viewEvent = events.find((e) => e.event === "web.history.view");
    expect((viewEvent!.tags as Record<string, unknown>)["trigger"]).toBe("auto");
    const pageEvent = events.find((e) => e.event === "web.history.page");
    expect((pageEvent!.tags as Record<string, unknown>)["trigger"]).toBe("auto");
  });
});

// ---------------------------------------------------------------------------
// versionContentPath
// ---------------------------------------------------------------------------

describe("versionContentPath", () => {
  // Updated in iter-2: versionId is now a query parameter (?versionId=) instead of a
  // path segment (/versions/{versionId}) to avoid namespace collision with documents
  // under a `versions/` directory (Finding 1 fix).
  it("builds the correct path and percent-encodes both path segments and versionId", () => {
    const p = versionContentPath("ws-1", "folder/my doc.md", "abc-123");
    expect(p).toBe("/v1/workspaces/ws-1/docs/folder/my%20doc.md?versionId=abc-123");
  });

  it("percent-encodes special characters in versionId (opaque token)", () => {
    const p = versionContentPath("ws-1", "plan.md", "ref/heads/main");
    expect(p).toContain("?versionId=ref%2Fheads%2Fmain");
  });
});

// ---------------------------------------------------------------------------
// isRollbackCurrent / rollback generation token (Finding 3)
// ---------------------------------------------------------------------------

describe("isRollbackCurrent", () => {
  it("returns true for a token from the most recent rollback when no reset() has run", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(
      rollbackRestoredResponse("v-new")
    );
    const store = createDocHistoryStore({ request });
    const { token } = await store.rollback("ws-1", "plan.md", "v-old");
    expect(store.isRollbackCurrent(token)).toBe(true);
  });

  it("returns false for a token after reset() is called — doc-switch race guard", async () => {
    let resolveRollback!: (r: Response) => void;
    const slowRollback = new Promise<Response>((res) => { resolveRollback = res; });
    const request = vi.fn<DaemonRequest>().mockReturnValueOnce(slowRollback);

    const store = createDocHistoryStore({ request });
    const rollbackPromise = store.rollback("ws-1", "plan.md", "v-old");

    // reset() before the rollback resolves — simulates back-nav / doc-switch
    store.reset();

    // Now resolve the stale rollback
    resolveRollback(rollbackRestoredResponse("v-new"));
    const { token } = await rollbackPromise;

    // Token is stale: reset() bumped rollbackGeneration
    expect(store.isRollbackCurrent(token)).toBe(false);
  });

  it("returns false for a token from a superseded rollback call when a second rollback starts", async () => {
    const request = vi.fn<DaemonRequest>()
      .mockResolvedValueOnce(rollbackRestoredResponse("v-new-1"))
      .mockResolvedValueOnce(rollbackRestoredResponse("v-new-2"));

    const store = createDocHistoryStore({ request });
    const { token: token1 } = await store.rollback("ws-1", "plan.md", "v-old-1");
    // Second rollback supersedes the first token
    await store.rollback("ws-1", "plan.md", "v-old-2");

    expect(store.isRollbackCurrent(token1)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// loadMore failure keeps loaded state (Finding 4)
// ---------------------------------------------------------------------------

describe("loadMore failure — keeps loaded state with localized error", () => {
  it("a failed loadMore keeps the already-loaded versions in state and surfaces loadMoreFailure", async () => {
    const request = vi.fn<DaemonRequest>()
      .mockResolvedValueOnce(historyPageResponse([version("v1")], "cursor-1"))
      .mockRejectedValueOnce(new TypeError("network down"));

    const store = createDocHistoryStore({ request, pageSize: 1 });
    await store.open("ws-1", "plan.md");

    const beforeLoad = store.getState();
    expect(beforeLoad.status).toBe("loaded");

    await store.loadMore();

    const afterFail = store.getState();
    // Must stay in "loaded" — NOT transition to "failed"
    expect(afterFail.status).toBe("loaded");
    if (afterFail.status !== "loaded") return;

    // The first page's versions are still present
    expect(afterFail.versions).toHaveLength(1);
    expect(afterFail.versions[0]!.versionId).toBe("v1");

    // loadMoreFailure carries the error for the localized footer
    expect(afterFail.loadMoreFailure).not.toBeNull();

    // loadingMore is cleared
    expect(afterFail.loadingMore).toBe(false);
  });

  it("a successful loadMore after a failed one clears loadMoreFailure and appends the page", async () => {
    const request = vi.fn<DaemonRequest>()
      .mockResolvedValueOnce(historyPageResponse([version("v1")], "cursor-1"))
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(historyPageResponse([version("v2")], null));

    const store = createDocHistoryStore({ request, pageSize: 1 });
    await store.open("ws-1", "plan.md");
    await store.loadMore(); // fails
    await store.loadMore(); // succeeds

    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.versions).toHaveLength(2);
    expect(s.loadMoreFailure).toBeNull();
  });
});

describe("parseVersionHistoryPage — provenance actor and onBehalfOf (#765)", () => {
  const item = (extra: Record<string, unknown>): Record<string, unknown> => ({
    versionId: "v1",
    when: "Today",
    whatChanged: "Suggested an edit to plan.md",
    principal: "Sasha Harper",
    principalKind: "user",
    attribution: "account",
    ...extra,
  });
  const parseOne = (extra: Record<string, unknown>): Record<string, unknown> => {
    const result = parseVersionHistoryPage({ items: [item(extra)], nextCursor: null });
    expect(result).not.toBeNull();
    return result!.items[0] as unknown as Record<string, unknown>;
  };

  it("keeps both fields when the host sends them", () => {
    const parsed = parseOne({
      actor: { name: "Claude Code", principalId: "claude-code", principalKind: "agent", source: "marker-stamp" },
      onBehalfOf: { name: "Sasha Harper", principalId: "01HSASHAROW" },
    });
    expect(parsed["actor"]).toEqual({
      name: "Claude Code",
      principalId: "claude-code",
      principalKind: "agent",
      source: "marker-stamp",
    });
    expect(parsed["onBehalfOf"]).toEqual({ name: "Sasha Harper", principalId: "01HSASHAROW" });
  });

  it("keeps an actor whose name is null (fixture U)", () => {
    expect(parseOne({ actor: { name: null, principalId: "p_old", source: "marker-stamp" } })["actor"]).toEqual({
      name: null,
      principalId: "p_old",
      source: "marker-stamp",
    });
  });

  it("an older host sends neither, and the item carries neither key", () => {
    const parsed = parseOne({});
    expect("actor" in parsed).toBe(false);
    expect("onBehalfOf" in parsed).toBe(false);
  });

  it("drops a malformed actor: wrong source, non-string name, not an object", () => {
    for (const actor of [
      { name: "Claude", source: "commit" },
      { name: "Claude" },
      { name: 42, source: "marker-stamp" },
      { name: undefined, source: "marker-stamp" },
      "Claude",
      ["Claude"],
      null,
    ]) {
      expect("actor" in parseOne({ actor })).toBe(false);
    }
  });

  it("strips an empty principalId and an unrecognised principalKind but keeps the actor", () => {
    expect(
      parseOne({ actor: { name: "Claude", principalId: "", principalKind: "robot", source: "marker-stamp" } })["actor"]
    ).toEqual({ name: "Claude", source: "marker-stamp" });
  });

  it("drops a malformed onBehalfOf: missing principalId, empty name, non-strings", () => {
    for (const onBehalfOf of [
      { name: "Sasha Harper" },
      { name: "", principalId: "01HSASHAROW" },
      { name: "   ", principalId: "01HSASHAROW" },
      { name: "Sasha Harper", principalId: "" },
      { name: 1, principalId: "01HSASHAROW" },
      "Sasha Harper",
      null,
    ]) {
      expect("onBehalfOf" in parseOne({ onBehalfOf })).toBe(false);
    }
  });

  it("a malformed provenance field never rejects the page", () => {
    const result = parseVersionHistoryPage({
      items: [item({ actor: 7, onBehalfOf: [] })],
      nextCursor: null,
    });
    expect(result!.items).toHaveLength(1);
    expect(result!.items[0]!.principal).toBe("Sasha Harper");
  });
});

describe("parseVersionHistoryPage — suggestionDecision (#1171)", () => {
  const item = (extra: Record<string, unknown>): Record<string, unknown> => ({
    versionId: "v1",
    when: "Today",
    whatChanged: "Rejected a suggestion from research-agent (agent) on plan.md",
    principal: "Maya",
    ...extra,
  });
  const parseOne = (extra: Record<string, unknown>): Record<string, unknown> => {
    const result = parseVersionHistoryPage({ items: [item(extra)], nextCursor: null });
    expect(result).not.toBeNull();
    return result!.items[0] as unknown as Record<string, unknown>;
  };

  it("keeps a full reject decision with its reason and wording", () => {
    const suggestionDecision = {
      action: "reject",
      markerId: "s-1",
      reason: "Out of scope for v1",
      suggestion: {
        op: "replace",
        quote: "first",
        replacement: "opening",
        note: "Tighter",
        author: "research-agent",
        principalId: "agent-1",
        principalKind: "agent",
        truncated: true,
      },
    };
    expect(parseOne({ suggestionDecision })["suggestionDecision"]).toEqual(suggestionDecision);
  });

  it("keeps an accept with no reason and no wording", () => {
    expect(parseOne({ suggestionDecision: { action: "accept", markerId: "s-1" } })["suggestionDecision"]).toEqual({
      action: "accept",
      markerId: "s-1",
    });
  });

  it("an older host sends none, and the item carries no key", () => {
    expect("suggestionDecision" in parseOne({})).toBe(false);
  });

  it("drops the whole field for an unknown action or a missing/empty markerId", () => {
    for (const suggestionDecision of [
      { action: "approve", markerId: "s-1" },
      { action: "reject" },
      { action: "reject", markerId: "" },
      { action: "reject", markerId: 7 },
      "reject",
      ["reject"],
      null,
    ]) {
      expect("suggestionDecision" in parseOne({ suggestionDecision })).toBe(false);
    }
  });

  it("drops a non-string reason and a malformed suggestion, keeping the decision", () => {
    expect(
      parseOne({ suggestionDecision: { action: "reject", markerId: "s-1", reason: 42, suggestion: { op: "rewrite", quote: "x" } } })[
        "suggestionDecision"
      ]
    ).toEqual({ action: "reject", markerId: "s-1" });
    expect(
      parseOne({ suggestionDecision: { action: "reject", markerId: "s-1", suggestion: { op: "delete", quote: 3 } } })["suggestionDecision"]
    ).toEqual({ action: "reject", markerId: "s-1" });
  });

  it("keeps optional wording fields only with their own types; truncated only when literally true", () => {
    expect(
      parseOne({
        suggestionDecision: {
          action: "reject",
          markerId: "s-1",
          suggestion: {
            op: "insert",
            quote: "first",
            replacement: 5,
            note: null,
            author: ["x"],
            principalId: {},
            principalKind: "robot",
            truncated: "yes",
          },
        },
      })["suggestionDecision"]
    ).toEqual({ action: "reject", markerId: "s-1", suggestion: { op: "insert", quote: "first" } });
  });

  it("a malformed suggestionDecision never rejects the page", () => {
    const result = parseVersionHistoryPage({ items: [item({ suggestionDecision: 7 })], nextCursor: null });
    expect(result!.items).toHaveLength(1);
    expect(result!.items[0]!.principal).toBe("Maya");
  });
});
