// @vitest-environment jsdom
//
// Tests for useParticipants — workspace-wide mention/assign participant list
// (threaded-replies spec 2026-07-04). Covers the merge of the cross-doc
// marker-sweep result with doc-local markers, the silent fallback to
// doc-local participants when the sweep fails, and the no-workspace no-op.
// Comment-mentions D7 adds the mentionables roster: people+agents merged into
// participants (roster entries win the kind), groups exposed separately, and
// silent degradation on any mentionables failure (incl. the local 501).

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  useParticipants,
  useParticipantsAndGroups,
  markersQueryPath,
  invalidateWorkspaceMarkerSweep,
  loadWorkspaceMarkerSweep,
  MARKER_SWEEP_TTL_MS,
} from "../src/workspaces/use-participants";
import { mentionablesPath, parseMentionables } from "../src/workspaces/mentionables";
import type { Annotation } from "@draftmesh/contracts";

afterEach(cleanup);

// Id-stamped, as the host stamps every author it knows (#1289: a marker ref
// without a principal id is never a participant).
const docMarker: Annotation = {
  type: "comment", id: "c-1", author: "LocalAuthor", principalId: "01LA", status: "open",
  replies: [], payload: { text: "x" }, spliceByteOffset: 0,
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("useParticipants", () => {
  it("merges workspace-sweep principals with doc-local ones", async () => {
    const request = vi.fn(async () => jsonResponse({
      items: [{ docPath: "other.md", marker: { ...docMarker, id: "c-9", author: "RemoteAuthor", principalId: "01RA" } }],
    }));
    const { result } = renderHook(() =>
      useParticipants({ request, ws: "ws-1", docMarkers: [docMarker], principal: null })
    );
    await waitFor(() => {
      expect(result.current.map((p) => p.name).sort()).toEqual(["LocalAuthor", "RemoteAuthor"]);
    });
    expect(request).toHaveBeenCalledWith(markersQueryPath("ws-1"), expect.anything());
  });

  it("falls back to doc-local participants when the sweep fails", async () => {
    const request = vi.fn(async () => { throw new Error("offline"); });
    const { result } = renderHook(() =>
      useParticipants({ request, ws: "ws-1", docMarkers: [docMarker], principal: null })
    );
    await waitFor(() => {
      expect(result.current.map((p) => p.name)).toEqual(["LocalAuthor"]);
    });
  });

  it("returns [] with null ws and no markers", () => {
    const request = vi.fn();
    const { result } = renderHook(() =>
      useParticipants({ request, ws: null, docMarkers: [], principal: null })
    );
    expect(result.current).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("useParticipantsAndGroups (comment-mentions D7)", () => {
  const mentionables = {
    people: [
      { name: "Maya", principalId: "01H", principalKind: "user" },
      // Same principal the marker sweep sees WITHOUT a kind — the roster's
      // entry must win the dedup so the kind renders.
      { name: "LocalAuthor", principalId: "01LA", principalKind: "user" },
    ],
    groups: [{ groupId: "grp-1", name: "Design Team", memberCount: 3 }],
    agents: [{ name: "review-bot", principalId: "01BOT", principalKind: "agent" }],
  };

  it("merges mentionables people+agents into participants and exposes groups separately", async () => {
    // One stable mock — the hook's fetch effect keys on `request` identity.
    const request = vi.fn(async (path: string) => {
      if (path === mentionablesPath("ws-1")) return jsonResponse(mentionables);
      return jsonResponse({
        items: [{ docPath: "other.md", marker: { ...docMarker, id: "c-9", principalId: "01LA" } }],
      });
    });
    const { result } = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-1", docMarkers: [docMarker], principal: null })
    );
    await waitFor(() => {
      expect(result.current.participants.map((p) => p.name)).toEqual([
        "LocalAuthor", "Maya", "review-bot",
      ]);
    });
    // The roster entry (which knows the kind) beat the marker-derived twin.
    expect(result.current.participants.find((p) => p.principalId === "01LA")?.principalKind).toBe("user");
    expect(result.current.groups).toEqual([{ groupId: "grp-1", name: "Design Team", memberCount: 3 }]);
  });

  it("degrades silently when mentionables answers 501 (local daemon)", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === mentionablesPath("ws-1")) {
        return new Response(JSON.stringify({ error: { code: "feature_unavailable" } }), { status: 501 });
      }
      return jsonResponse({ items: [] });
    });
    const { result } = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-1", docMarkers: [docMarker], principal: null })
    );
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(mentionablesPath("ws-1"), expect.anything());
    });
    expect(result.current.participants.map((p) => p.name)).toEqual(["LocalAuthor"]);
    expect(result.current.groups).toEqual([]);
  });

  it("degrades silently on a malformed mentionables body", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === mentionablesPath("ws-1")) return jsonResponse({ people: "nope" });
      return jsonResponse({ items: [] });
    });
    const { result } = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-1", docMarkers: [docMarker], principal: null })
    );
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(mentionablesPath("ws-1"), expect.anything());
    });
    expect(result.current.participants.map((p) => p.name)).toEqual(["LocalAuthor"]);
    expect(result.current.groups).toEqual([]);
  });
});

// Issue #471 (share-time grantee binding D2/D3): an in-org grantee who has
// never signed in is listed by their WorkOS user id, and a capped/failed
// server lookup marks the roster `partial`.
describe("parseMentionables (#471)", () => {
  const base = { groups: [], agents: [] };

  it("carries a person listed by WorkOS user id like any other id", () => {
    const parsed = parseMentionables({
      ...base,
      people: [{ name: "Raj Mehta", principalId: "user_01RAJ", principalKind: "user" }],
    });
    expect(parsed?.people).toEqual([
      { name: "Raj Mehta", principalId: "user_01RAJ", principalKind: "user" },
    ]);
  });

  it("reads `partial` as true only when the server says so", () => {
    expect(parseMentionables({ ...base, people: [], partial: true })?.partial).toBe(true);
    expect(parseMentionables({ ...base, people: [], partial: false })?.partial).toBe(false);
    // An older server sends no flag; a malformed one is not evidence of a gap.
    expect(parseMentionables({ ...base, people: [] })?.partial).toBe(false);
    expect(parseMentionables({ ...base, people: [], partial: "yes" })?.partial).toBe(false);
  });

  it("a partial roster still feeds the picker — the user_ id reaches participants", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === mentionablesPath("ws-1")) {
        return jsonResponse({
          ...base,
          partial: true,
          people: [{ name: "Raj Mehta", principalId: "user_01RAJ", principalKind: "user" }],
        });
      }
      return jsonResponse({ items: [] });
    });
    const { result } = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-1", docMarkers: [], principal: null })
    );
    await waitFor(() => {
      expect(result.current.participants).toEqual([
        { name: "Raj Mehta", principalId: "user_01RAJ", principalKind: "user" },
      ]);
    });
    // ...and says so, for the consumers that infer uniqueness from the list.
    expect(result.current.rosterPartial).toBe(true);
  });

  it("a complete or degraded roster is not partial", async () => {
    const complete = vi.fn(async (path: string) =>
      path === mentionablesPath("ws-1")
        ? jsonResponse({ ...base, people: [] })
        : jsonResponse({ items: [] })
    );
    const { result } = renderHook(() =>
      useParticipantsAndGroups({ request: complete, ws: "ws-1", docMarkers: [], principal: null })
    );
    await waitFor(() => expect(complete).toHaveBeenCalledWith(mentionablesPath("ws-1"), expect.anything()));
    expect(result.current.rosterPartial).toBe(false);
  });
});

// Issue #645: the cloud host knows a member by two ids (#289) — the roster
// lists the principal ROW id, a browser stamps markers with the WorkOS user
// id. The roster now names the second as an alias, and the picker folds them.
describe("one teammate, two ids (#645)", () => {
  const base = { groups: [], agents: [] };
  const rosterRow = {
    name: "QA Reviewer",
    principalId: "01M3E0FEWJN8B2ZRASWBGH70Y8",
    principalKind: "user",
    aliases: ["user_01M3E0ATZHDFP4CS6QGRPRT403"],
  };

  it("parseMentionables keeps aliases beside the refs, never on them", () => {
    const parsed = parseMentionables({ ...base, people: [rosterRow] });
    expect(parsed?.people).toEqual([
      { name: "QA Reviewer", principalId: rosterRow.principalId, principalKind: "user" },
    ]);
    expect([...(parsed?.aliases ?? [])]).toEqual([
      ["user_01M3E0ATZHDFP4CS6QGRPRT403", rosterRow.principalId],
    ]);
  });

  it("a malformed or absent aliases field is no alias; a row's own id is never one", () => {
    expect(
      parseMentionables({ ...base, people: [{ ...rosterRow, aliases: "user_x" }] })?.aliases.size
    ).toBe(0);
    expect(
      parseMentionables({ ...base, people: [{ ...rosterRow, aliases: [rosterRow.principalId, "", 7] }] })
        ?.aliases.size
    ).toBe(0);
    expect(parseMentionables({ ...base, people: [{ ...rosterRow, aliases: undefined }] })?.aliases.size).toBe(0);
  });

  it("a marker stamped with the user id folds into the roster row — one person, the roster's entry", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === mentionablesPath("ws-1")) return jsonResponse({ ...base, people: [rosterRow] });
      return jsonResponse({
        items: [
          {
            docPath: "other.md",
            marker: {
              ...docMarker,
              id: "c-9",
              author: "QA Reviewer",
              principalId: "user_01M3E0ATZHDFP4CS6QGRPRT403",
              principalKind: "user",
            },
          },
        ],
      });
    });
    // The same stamp on the open document's own markers, too.
    const stampedHere: Annotation = {
      ...docMarker,
      id: "c-2",
      author: "QA Reviewer",
      principalId: "user_01M3E0ATZHDFP4CS6QGRPRT403",
      principalKind: "user",
    };
    const { result } = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-1", docMarkers: [docMarker, stampedHere], principal: null })
    );
    // The sweep and the roster land separately; the fold is complete once
    // the roster's entry is the one listed.
    await waitFor(() => {
      expect(result.current.participants.filter((p) => p.name === "QA Reviewer")).toEqual([
        { name: "QA Reviewer", principalId: "01M3E0FEWJN8B2ZRASWBGH70Y8", principalKind: "user" },
      ]);
    });
    expect(result.current.participants.map((p) => p.name)).toEqual(["LocalAuthor", "QA Reviewer"]);
  });

  it("without a roster alias (an older server, the local daemon) the two ids stay two entries, as before", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === mentionablesPath("ws-1")) {
        return jsonResponse({ ...base, people: [{ ...rosterRow, aliases: undefined }] });
      }
      return jsonResponse({ items: [] });
    });
    const stamped: Annotation = {
      ...docMarker,
      id: "c-2",
      author: "QA Reviewer",
      principalId: "user_01M3E0ATZHDFP4CS6QGRPRT403",
    };
    const { result } = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-1", docMarkers: [stamped], principal: null })
    );
    await waitFor(() => {
      expect(result.current.participants.filter((p) => p.name === "QA Reviewer")).toHaveLength(2);
    });
  });
});

describe("the workspace marker sweep is shared across doc opens (issue #506)", () => {
  const roster = {
    people: [{ name: "Maya", principalId: "01MAYA", principalKind: "user" }],
    groups: [{ groupId: "grp-1", name: "Design Team", memberCount: 3 }],
    agents: [{ name: "review-bot", principalId: "01BOT", principalKind: "agent" }],
  };
  // A past commenter who is NOT on the roster (and resolved long ago) — only
  // the sweep knows them, which is why /mentionables cannot replace it.
  const sweep = {
    items: [
      {
        docPath: "old.md",
        marker: { ...docMarker, id: "c-old", author: "Past Commenter", principalId: "01PAST", status: "resolved" },
      },
    ],
  };
  const sweepCalls = (request: { mock: { calls: unknown[][] } }, ws: string) =>
    request.mock.calls.filter((c) => c[0] === markersQueryPath(ws)).length;

  function makeRequest() {
    return vi.fn(async (path: string) =>
      path.endsWith("/mentionables") ? jsonResponse(roster) : jsonResponse(sweep)
    );
  }

  it("opening two docs in one workspace issues ONE unfiltered sweep, same candidates", async () => {
    const request = makeRequest();
    const docA = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-506", docMarkers: [docMarker], principal: null })
    );
    const expected = ["LocalAuthor", "Maya", "Past Commenter", "review-bot"];
    await waitFor(() => {
      expect(docA.result.current.participants.map((p) => p.name).sort()).toEqual(expected);
    });
    const firstGroups = docA.result.current.groups;
    docA.unmount();

    // The second doc open (DocumentView remounts on a path change).
    const docB = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-506", docMarkers: [docMarker], principal: null })
    );
    await waitFor(() => {
      expect(docB.result.current.participants.map((p) => p.name).sort()).toEqual(expected);
    });
    expect(docB.result.current.groups).toEqual(firstGroups);
    expect(docB.result.current.groups).toEqual(roster.groups);
    expect(sweepCalls(request, "ws-506")).toBe(1);
  });

  it("a file change marks the sweep stale: the NEXT doc open re-sweeps, once", async () => {
    const request = makeRequest();
    await loadWorkspaceMarkerSweep(request, "ws-inv");
    expect(sweepCalls(request, "ws-inv")).toBe(1);
    // A burst of change events never fetches by itself...
    invalidateWorkspaceMarkerSweep(request, "ws-inv");
    invalidateWorkspaceMarkerSweep(request, "ws-inv");
    expect(sweepCalls(request, "ws-inv")).toBe(1);
    // ...the next open does, and the one after reuses it.
    await loadWorkspaceMarkerSweep(request, "ws-inv");
    await loadWorkspaceMarkerSweep(request, "ws-inv");
    expect(sweepCalls(request, "ws-inv")).toBe(2);
  });

  it("re-sweeps after the TTL, and never caches a failed sweep", async () => {
    const request = makeRequest();
    let t = 1_000;
    const now = () => t;
    await loadWorkspaceMarkerSweep(request, "ws-ttl", now);
    t += MARKER_SWEEP_TTL_MS - 1;
    await loadWorkspaceMarkerSweep(request, "ws-ttl", now);
    expect(sweepCalls(request, "ws-ttl")).toBe(1);
    t += 1;
    await loadWorkspaceMarkerSweep(request, "ws-ttl", now);
    expect(sweepCalls(request, "ws-ttl")).toBe(2);

    const failing = vi.fn(async () => new Response("{}", { status: 500 }));
    expect(await loadWorkspaceMarkerSweep(failing, "ws-ttl")).toBeNull();
    expect(await loadWorkspaceMarkerSweep(failing, "ws-ttl")).toBeNull();
    expect(failing).toHaveBeenCalledTimes(2);
  });
});

describe("rosterAvailable and the refetch revision (#1168)", () => {
  const roster = {
    people: [{ name: "Raj Mehta", principalId: "01RAJ", principalKind: "user" }],
    groups: [],
    agents: [],
  };

  it("is true once the mentionables roster loads", async () => {
    const request = vi.fn(async (path: string) =>
      path === mentionablesPath("ws-r1") ? jsonResponse(roster) : jsonResponse({ items: [] })
    );
    const { result } = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-r1", docMarkers: [], principal: null })
    );
    expect(result.current.rosterAvailable).toBe(false);
    await waitFor(() => expect(result.current.rosterAvailable).toBe(true));
  });

  it("stays false on the local daemon's 501 and on a failed fetch", async () => {
    const r501 = vi.fn(async (path: string) =>
      path === mentionablesPath("ws-r2")
        ? new Response(JSON.stringify({ error: { code: "feature_unavailable" } }), { status: 501 })
        : jsonResponse({ items: [] })
    );
    const a = renderHook(() =>
      useParticipantsAndGroups({ request: r501, ws: "ws-r2", docMarkers: [], principal: null })
    );
    await waitFor(() => expect(r501).toHaveBeenCalledWith(mentionablesPath("ws-r2"), expect.anything()));
    await Promise.resolve();
    expect(a.result.current.rosterAvailable).toBe(false);

    const failing = vi.fn(async (path: string) => {
      if (path === mentionablesPath("ws-r3")) throw new Error("offline");
      return jsonResponse({ items: [] });
    });
    const b = renderHook(() =>
      useParticipantsAndGroups({ request: failing, ws: "ws-r3", docMarkers: [], principal: null })
    );
    await waitFor(() => expect(failing).toHaveBeenCalledWith(mentionablesPath("ws-r3"), expect.anything()));
    await Promise.resolve();
    expect(b.result.current.rosterAvailable).toBe(false);
  });

  it("bumping revision refetches the roster, picking up a person just shared with", async () => {
    let people = roster.people;
    const request = vi.fn(async (path: string) =>
      path === mentionablesPath("ws-r4")
        ? jsonResponse({ ...roster, people })
        : jsonResponse({ items: [] })
    );
    const mentionableCalls = (): number =>
      request.mock.calls.filter(([p]) => p === mentionablesPath("ws-r4")).length;
    const { result, rerender } = renderHook(
      ({ revision }: { revision: number }) =>
        useParticipantsAndGroups({ request, ws: "ws-r4", docMarkers: [], principal: null, revision }),
      { initialProps: { revision: 0 } }
    );
    await waitFor(() => expect(result.current.rosterAvailable).toBe(true));
    expect(mentionableCalls()).toBe(1);
    rerender({ revision: 0 });
    expect(mentionableCalls()).toBe(1);

    people = [...people, { name: "Priya Shah", principalId: "01PRI", principalKind: "user" }];
    rerender({ revision: 1 });
    await waitFor(() =>
      expect(result.current.participants.map((p) => p.name)).toEqual(["Priya Shah", "Raj Mehta"])
    );
    expect(mentionableCalls()).toBe(2);
    expect(result.current.rosterAvailable).toBe(true);
  });
});

// Issue #1289: a name somebody typed without picking it — a `{name}` mention,
// an assignee that matched nobody, an author stamped by name alone — reaches
// no account, so it is never offered. It used to rank first as the exact-name
// match, pre-highlighted above the real person.
describe("useParticipantsAndGroups — name-only refs are never participants (#1289)", () => {
  const ghostMarker: Annotation = {
    type: "comment", id: "c-ghost", author: "Hugo", principalId: "01HUGO", status: "open",
    assignedTo: { name: "Raj" },
    mentions: [{ name: "Marisol" }],
    replies: [{ id: "r-1", author: "Typed Name", text: "hi", timestamp: "2026-10-25T10:00:00Z" }],
    payload: { text: "x" }, spliceByteOffset: 0,
  };

  it("drops name-only mentions, assignees and authors; keeps the roster and id-stamped commenters", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === mentionablesPath("ws-1")) {
        return jsonResponse({
          people: [{ name: "Marisol Vega", principalId: "01MARISOL", principalKind: "user" }],
          groups: [], agents: [],
        });
      }
      return jsonResponse({ items: [{ docPath: "other.md", marker: ghostMarker }] });
    });
    const { result } = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-1", docMarkers: [], principal: null })
    );
    await waitFor(() => {
      expect(result.current.rosterAvailable).toBe(true);
      expect(result.current.participants.map((p) => p.name).sort()).toEqual(["Hugo", "Marisol Vega"]);
    });
    expect(result.current.participants.every((p) => (p.principalId ?? "") !== "")).toBe(true);
  });

  it("with no roster (the local daemon's 501) an id-stamped commenter is still offered, a ghost is not", async () => {
    const request = vi.fn(async (path: string) => {
      if (path === mentionablesPath("ws-1")) return new Response(null, { status: 501 });
      return jsonResponse({ items: [{ docPath: "other.md", marker: ghostMarker }] });
    });
    const { result } = renderHook(() =>
      useParticipantsAndGroups({ request, ws: "ws-1", docMarkers: [docMarker], principal: null })
    );
    await waitFor(() => {
      expect(result.current.participants.map((p) => p.name).sort()).toEqual(["Hugo", "LocalAuthor"]);
    });
  });
});
