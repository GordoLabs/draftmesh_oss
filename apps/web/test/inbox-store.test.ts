// Mobile inbox store: sweep → partition, stale-drop across a workspace switch,
// refresh that never blanks the list, and the optimistic clear/restore/settle
// ledger. Node environment — no DOM.

import { describe, expect, it, vi } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { IdentityState, IdentityStore } from "../src/workspaces/identity-store";
import { createInboxStore } from "../src/inbox/inbox-store";
import type { InboxState } from "../src/inbox/inbox-store";
import type { InboxItem } from "../src/inbox/inbox-partition";
import { notFoundResponse } from "./helpers";

const ME = {
  principalId: "p-me",
  displayName: "Ada Lovelace",
  email: null,
  principalKind: "user" as const,
};

/** Minimal IdentityStore stub — the store only ever reads getState(). */
function identityStub(state: IdentityState = { kind: "ready", principal: ME }): IdentityStore {
  return {
    getState: () => state,
    subscribe: () => () => {},
    load: async () => {},
    refresh: async () => {},
  };
}

function marker(over: Partial<Annotation> & Pick<Annotation, "type" | "id">): Annotation {
  return {
    author: "Grace Hopper",
    principalId: "p-other",
    status: "open",
    replies: [],
    payload: { text: "x" },
    spliceByteOffset: 0,
    timestamp: "2026-08-01T00:00:00.000Z",
    ...over,
  } as Annotation;
}

const meRef = { name: "Ada Lovelace", principalId: "p-me" };

function sweepResponse(items: Array<{ docPath: string; marker: Annotation }>): Response {
  return new Response(JSON.stringify({ items }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function loaded(state: InboxState): Extract<InboxState, { status: "loaded" }> {
  if (state.status !== "loaded") throw new Error(`expected loaded, got ${state.status}`);
  return state;
}

const assignedComment = marker({ type: "comment", id: "c1", assignedTo: meRef });
const assignedSuggestion = marker({
  type: "suggestion",
  id: "s1",
  assignedTo: meRef,
  payload: { op: "replace" },
});

describe("createInboxStore", () => {
  it.each([true, false, "false", null, undefined])("narrows approval freshness from the wire (%s)", async stale => {
    const approval = marker({
      type: "approval", id: "approved", principalId: ME.principalId, author: ME.displayName,
      payload: { decision: "approved", contentHash: "decision-hash" },
    });
    const suggestion = marker({ type: "suggestion", id: "change", payload: { op: "replace" } });
    const request = vi.fn<DaemonRequest>(async () => new Response(JSON.stringify({ items: [
      { docPath: "a.md", marker: approval, stale },
      { docPath: "a.md", marker: suggestion, stale: true },
    ] }), { status: 200 }));
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    const state = loaded(store.getState());
    expect(state.items[0]?.atRisk?.stale).toBe(typeof stale === "boolean" ? stale : undefined);
    expect(state.sources[0]?.stale).toBe(typeof stale === "boolean" ? stale : undefined);
    expect(state.sources[1]).not.toHaveProperty("stale");
  });

  it("drops a wire field the inbox no longer reads (the cut madeGuestLinkIds)", async () => {
    const comment = marker({ type: "comment", id: "g1" });
    const request = vi.fn<DaemonRequest>(async () => new Response(JSON.stringify({ items: [
      { docPath: "a.md", marker: comment, madeGuestLinkIds: ["01LINK"] },
    ] }), { status: 200 }));
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    const { sources } = loaded(store.getState());
    expect(sources).toHaveLength(1);
    expect(sources[0]).not.toHaveProperty("madeGuestLinkIds");
  });

  it("#1166: keeps askedForCaller only as the host's literal true", async () => {
    const asked = marker({ type: "question", id: "q1", status: "resolved", principalId: "apitoken-01JIG", principalKind: "agent" });
    const request = vi.fn<DaemonRequest>(async () => new Response(JSON.stringify({ items: [
      { docPath: "a.md", marker: asked, askedForCaller: true },
      { docPath: "b.md", marker: asked, askedForCaller: "true" },
      { docPath: "c.md", marker: asked, askedForCaller: 1 },
      { docPath: "d.md", marker: asked },
    ] }), { status: 200 }));
    // The answered sweep is what rule (b) reads, so prove the tag reaches it too.
    const store = createInboxStore({ request, identity: identityStub(), answeredSweep: true });
    await store.open("ws-1");
    const { sources, answered } = loaded(store.getState());
    expect(sources.map((s) => s.askedForCaller)).toEqual([true, undefined, undefined, undefined]);
    expect(sources[1]).not.toHaveProperty("askedForCaller");
    expect(answered.map((s) => s.askedForCaller)).toEqual([true, undefined, undefined, undefined]);
  });

  it("loads and partitions one workspace sweep", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([
        { docPath: "a.md", marker: assignedComment },
        { docPath: "b.md", marker: assignedSuggestion },
      ])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");

    const state = loaded(store.getState());
    expect(state.ws).toBe("ws-1");
    expect(state.items).toHaveLength(2);
    expect(state.counts).toEqual({ all: 2, approval: 0, question: 0, comment: 1, suggestion: 1 });
    expect(state.refreshing).toBe(false);
    expect(state.approvalLaneSupported).toBe(false);

    // Unfiltered sweep — status=open only, and never a type= filter.
    const path = request.mock.calls[0]?.[0] ?? "";
    expect(path).toBe("/v1/workspaces/ws-1/markers?status=open");
  });

  it("publishes the RAW sweep rows beside the partition, decision records and all", async () => {
    // The landing's "N open" and the phone card's "you last approved vM" are
    // facts about the DOCUMENT; neither survives the partition, which keeps
    // only what addresses this viewer and drops approval records entirely.
    const othersComment = marker({ type: "comment", id: "c2" });
    const myApproval = marker({
      type: "approval",
      id: "ap1",
      principalId: "p-me",
      payload: { decision: "approved", versionId: "V-7" },
    });
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([
        { docPath: "a.md", marker: assignedComment },
        { docPath: "a.md", marker: othersComment },
        { docPath: "a.md", marker: myApproval },
      ])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");

    const state = loaded(store.getState());
    // One item — the other comment names somebody else and the record is not
    // work — but all three rows.
    expect(state.items).toHaveLength(1);
    expect(state.sources.map((source) => source.marker.id)).toEqual(["c1", "c2", "ap1"]);
    expect(state.sources.every((source) => source.docPath === "a.md")).toBe(true);
  });

  it("keeps the sources verbatim across a clear — they are evidence, not tasks", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    const item = loaded(store.getState()).items[0] as InboxItem;

    store.clear(item, "Replied");
    const cleared = loaded(store.getState());
    expect(cleared.items).toHaveLength(0);
    // The document still carries the thread; clearing hid the TASK.
    expect(cleared.sources).toHaveLength(1);
  });

  it("drops the previous workspace's sources on a re-open and on reset", async () => {
    const request = vi.fn<DaemonRequest>(async (path: string) =>
      path.includes("ws-2")
        ? sweepResponse([])
        : sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    expect(loaded(store.getState()).sources).toHaveLength(1);

    // The paths are workspace-relative: "a.md" here is a different document.
    await store.open("ws-2");
    expect(loaded(store.getState()).sources).toEqual([]);

    await store.open("ws-1");
    expect(loaded(store.getState()).sources).toHaveLength(1);
    store.reset();
    expect(store.getState().status).toBe("idle");
    await store.open("ws-2");
    expect(loaded(store.getState()).sources).toEqual([]);
  });

  it("classifies an error envelope as a failed load", async () => {
    const request = vi.fn<DaemonRequest>(async () => notFoundResponse("no such workspace"));
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-gone");
    const state = store.getState();
    expect(state.status).toBe("failed");
    if (state.status === "failed") expect(state.failure.kind).toBe("envelope");
  });

  it("classifies a transport throw as unreachable", async () => {
    const request = vi.fn<DaemonRequest>(async () => {
      throw new Error("offline");
    });
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    const state = store.getState();
    expect(state.status).toBe("failed");
    if (state.status === "failed") expect(state.failure.kind).toBe("unreachable");
  });

  it("returns an empty inbox (not a failure) when the identity is unknown", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({
      request,
      identity: identityStub({ kind: "error", lastKnown: null }),
    });
    await store.open("ws-1");
    expect(loaded(store.getState()).counts.all).toBe(0);
  });

  it("drops a sweep that lands after a workspace switch", async () => {
    const gates: Array<() => void> = [];
    const request = vi.fn<DaemonRequest>(async (path) => {
      const isFirst = path.includes("ws-1");
      await new Promise<void>((resolve) => gates.push(resolve));
      return sweepResponse(
        isFirst
          ? [
              { docPath: "a.md", marker: assignedComment },
              { docPath: "b.md", marker: assignedSuggestion },
            ]
          : [{ docPath: "z.md", marker: assignedSuggestion }]
      );
    });
    const store = createInboxStore({ request, identity: identityStub() });

    const first = store.open("ws-1");
    const second = store.open("ws-2");
    // Resolve the SUPERSEDED sweep last — it must not write anything.
    gates[1]?.();
    await second;
    gates[0]?.();
    await first;

    const state = loaded(store.getState());
    expect(state.ws).toBe("ws-2");
    expect(state.items.map((i) => i.docPath)).toEqual(["z.md"]);
  });

  it("keeps items on a refresh failure and drops only `refreshing`", async () => {
    let fail = false;
    const request = vi.fn<DaemonRequest>(async () => {
      if (fail) throw new Error("offline");
      return sweepResponse([{ docPath: "a.md", marker: assignedComment }]);
    });
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");

    fail = true;
    await store.refresh("ws-1");
    const state = loaded(store.getState());
    expect(state.items).toHaveLength(1);
    expect(state.refreshing).toBe(false);
    expect(state.counts.all).toBe(1);
  });

  it("carries cleared and ledger across a successful refresh", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([
        { docPath: "a.md", marker: assignedComment },
        { docPath: "b.md", marker: assignedSuggestion },
      ])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");

    const target = loaded(store.getState()).items.find((i) => i.docPath === "a.md") as InboxItem;
    store.clear(target, "Resolved");
    await store.refresh("ws-1");

    const state = loaded(store.getState());
    expect(state.cleared.has(target.id)).toBe(true);
    expect(state.ledger).toHaveLength(1);
    // The re-swept row is still hidden by the surviving `cleared` set.
    expect(state.items.map((i) => i.docPath)).toEqual(["b.md"]);
    expect(state.counts).toEqual({ all: 1, approval: 0, question: 0, comment: 0, suggestion: 1 });
  });

  it("round-trips clear → restore through counts and the ledger", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([
        { docPath: "a.md", marker: assignedComment },
        { docPath: "b.md", marker: assignedSuggestion },
      ])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");

    const target = loaded(store.getState()).items[0] as InboxItem;
    store.clear(target, "Approved");

    let state = loaded(store.getState());
    expect(state.counts.all).toBe(1);
    expect(state.ledger).toEqual([
      {
        itemId: target.id,
        docPath: target.docPath,
        outcome: "Approved",
        state: "pending",
        at: expect.any(Number),
      },
    ]);

    store.restore(target.id);
    state = loaded(store.getState());
    expect(state.counts.all).toBe(2);
    expect(state.ledger).toEqual([]);
    expect(state.cleared.size).toBe(0);
  });

  it("retries a failed load through refresh() on the same workspace", async () => {
    // The failed screen's only way out: nothing re-runs open() on its own.
    let fail = true;
    const request = vi.fn<DaemonRequest>(async () => {
      if (fail) throw new Error("offline");
      return sweepResponse([{ docPath: "a.md", marker: assignedComment }]);
    });
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    expect(store.getState().status).toBe("failed");

    fail = false;
    await store.refresh("ws-1");
    const state = loaded(store.getState());
    expect(state.items).toHaveLength(1);
    expect(state.refreshing).toBe(false);
  });

  it("does not retry a failed load for a DIFFERENT workspace", async () => {
    const request = vi.fn<DaemonRequest>(async () => {
      throw new Error("offline");
    });
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");

    await store.refresh("ws-2");
    expect(request.mock.calls).toHaveLength(1);
    const state = store.getState();
    expect(state.status).toBe("failed");
    if (state.status === "failed") expect(state.ws).toBe("ws-1");
  });

  it("settle('failed') returns the item to the queue AND keeps the failed receipt", async () => {
    // Both halves matter: the receipt is honest about the write, and the row
    // coming back is what lets the user act again. Hiding a task whose write
    // failed is the one outcome this store must never produce.
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    const target = loaded(store.getState()).items[0] as InboxItem;

    store.clear(target, "Replied");
    expect(loaded(store.getState()).counts.all).toBe(0);

    store.settle(target.id, "failed");
    const state = loaded(store.getState());
    expect(state.items.map((i) => i.id)).toEqual([target.id]);
    expect(state.cleared.has(target.id)).toBe(false);
    expect(state.ledger).toHaveLength(1);
    expect(state.ledger[0]?.state).toBe("failed");
  });

  it("re-clearing after a failure supersedes the failed receipt instead of stacking one", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    const target = loaded(store.getState()).items[0] as InboxItem;

    store.clear(target, "Replied");
    store.settle(target.id, "failed");
    // The row is back; the user tries again.
    store.clear(target, "Replied");

    const state = loaded(store.getState());
    expect(state.ledger).toHaveLength(1);
    expect(state.ledger[0]?.state).toBe("pending");
    expect(state.counts.all).toBe(0);
  });

  it("settle('confirmed') keeps the item hidden", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    const target = loaded(store.getState()).items[0] as InboxItem;

    store.clear(target, "Approved");
    store.settle(target.id, "confirmed");
    const state = loaded(store.getState());
    expect(state.counts.all).toBe(0);
    expect(state.cleared.has(target.id)).toBe(true);
  });

  it("settles a pending ledger row, and no-ops on an unknown id", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    const target = loaded(store.getState()).items[0] as InboxItem;

    store.clear(target, "Replied");
    store.settle(target.id, "failed");
    expect(loaded(store.getState()).ledger[0]?.state).toBe("failed");

    store.settle(target.id, "confirmed");
    expect(loaded(store.getState()).ledger[0]?.state).toBe("confirmed");

    const before = store.getState();
    store.settle("no-such-item", "confirmed");
    expect(store.getState()).toBe(before);
  });

  it("a confirmed settle may correct the receipt; a failed one keeps the words shown (#887 D10.4)", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    const target = loaded(store.getState()).items[0] as InboxItem;

    store.clear(target, "Approved");
    store.settle(target.id, "failed", "Reviewed · awaiting an author's approval");
    expect(loaded(store.getState()).ledger[0]?.outcome).toBe("Approved");

    store.settle(target.id, "confirmed", "Reviewed · awaiting an author's approval");
    expect(loaded(store.getState()).ledger[0]).toMatchObject({
      state: "confirmed",
      outcome: "Reviewed · awaiting an author's approval",
    });

    // Same state and same words: a silent no-op.
    const before = store.getState();
    store.settle(target.id, "confirmed", "Reviewed · awaiting an author's approval");
    expect(store.getState()).toBe(before);
  });

  it("flips approvalLaneSupported when any approval_request is swept, even a foreign one", async () => {
    const foreignRequest = marker({
      type: "approval_request" as Annotation["type"],
      id: "rq",
      assignedTo: { name: "Grace Hopper", principalId: "p-other" },
      payload: { contentHash: "h" } as never,
    });
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([
        { docPath: "a.md", marker: foreignRequest },
        { docPath: "a.md", marker: assignedComment },
      ])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");

    const state = loaded(store.getState());
    expect(state.approvalLaneSupported).toBe(true);
    expect(state.counts.approval).toBe(0);
  });

  it("resets to idle and forgets the ledger", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    store.clear(loaded(store.getState()).items[0] as InboxItem, "Accepted");
    store.reset();
    expect(store.getState()).toEqual({ status: "idle" });

    await store.open("ws-1");
    const state = loaded(store.getState());
    expect(state.ledger).toEqual([]);
    expect(state.items).toHaveLength(1);
  });
});

// Issue #1167 D3 + D6: the opt-in answered sweep and the solo flag.
describe("createInboxStore — answered sweep and solo (#1167)", () => {
  const OPEN = "/v1/workspaces/ws-1/markers?status=open";
  const RESOLVED = "/v1/workspaces/ws-1/markers?status=resolved&type=question";
  const myAnswered = marker({
    type: "question",
    id: "q-done",
    author: "Ada Lovelace",
    principalId: "p-me",
    status: "resolved",
    replies: [{ author: "Grace Hopper", principalId: "p-other", text: "42" }],
  });

  it("answeredSweep:true issues both requests and exposes the answered rows verbatim", async () => {
    const request = vi.fn<DaemonRequest>(async (path) =>
      path === RESOLVED
        ? sweepResponse([{ docPath: "a.md", marker: myAnswered }])
        : sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({ request, identity: identityStub(), answeredSweep: true });
    await store.open("ws-1");
    const state = loaded(store.getState());
    expect(request.mock.calls.map((call) => call[0])).toEqual([OPEN, RESOLVED]);
    expect(state.answered.map((s) => s.marker.id)).toEqual(["q-done"]);
    // `sources` stays the open sweep alone.
    expect(state.sources.map((s) => s.marker.id)).toEqual(["c1"]);
    expect(state.items.map((i) => i.marker.id)).toEqual(["c1"]);

    await store.refresh("ws-1");
    expect(request.mock.calls.filter((call) => call[0] === RESOLVED)).toHaveLength(2);
    expect(loaded(store.getState()).answered).toHaveLength(1);

    store.reset();
    expect(store.getState().status).toBe("idle");
  });

  it("a 501 (or a throw) on the resolved request leaves the inbox loaded with answered []", async () => {
    for (const fail of [
      async () =>
        new Response(JSON.stringify({ code: "feature_unavailable" }), {
          status: 501,
          headers: { "Content-Type": "application/json" },
        }),
      async (): Promise<Response> => {
        throw new Error("network");
      },
      async () => new Response("not json", { status: 200 }),
    ]) {
      const request = vi.fn<DaemonRequest>(async (path) =>
        path === RESOLVED ? fail() : sweepResponse([{ docPath: "a.md", marker: assignedComment }])
      );
      const store = createInboxStore({ request, identity: identityStub(), answeredSweep: true });
      await store.open("ws-1");
      const state = loaded(store.getState());
      expect(state.answered).toEqual([]);
      expect(state.items).toHaveLength(1);
    }
  });

  it("answeredSweep unset issues exactly one request, and answered is []", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: assignedComment }])
    );
    const store = createInboxStore({ request, identity: identityStub() });
    await store.open("ws-1");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe(OPEN);
    expect(loaded(store.getState()).answered).toEqual([]);
  });

  it("the open sweep alone decides failure", async () => {
    const request = vi.fn<DaemonRequest>(async (path) =>
      path === RESOLVED
        ? sweepResponse([{ docPath: "a.md", marker: myAnswered }])
        : notFoundResponse()
    );
    const store = createInboxStore({ request, identity: identityStub(), answeredSweep: true });
    await store.open("ws-1");
    expect(store.getState().status).toBe("failed");
  });

  it("partitions with isSolo(ws): an unaddressed question is for-you on a solo workspace", async () => {
    const question = marker({ type: "question", id: "q-open" });
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: question }])
    );
    const isSolo = vi.fn((ws: string) => ws === "ws-1");
    const store = createInboxStore({ request, identity: identityStub(), isSolo });
    await store.open("ws-1");
    expect(loaded(store.getState()).items.map((i) => i.reason)).toEqual(["for-you"]);
    expect(isSolo).toHaveBeenCalledWith("ws-1");

    await store.open("ws-2");
    expect(loaded(store.getState()).items.map((i) => i.reason)).toEqual(["unanswered"]);
  });

  it("partitions with canEdit(ws) (#1168): an editor's addressed-elsewhere question is answerable", async () => {
    // Assigned to someone else, reaching me by a name-only envelope mention.
    const question = marker({
      type: "question",
      id: "q-other",
      assignedTo: { name: "Raj Mehta", principalId: "p-raj" },
      mentions: [{ name: ME.displayName }],
    });
    const request = vi.fn<DaemonRequest>(async () =>
      sweepResponse([{ docPath: "a.md", marker: question }])
    );
    const canEdit = vi.fn((ws: string) => ws === "ws-1");
    const store = createInboxStore({ request, identity: identityStub(), canEdit });
    await store.open("ws-1");
    const [editor] = loaded(store.getState()).items;
    expect(editor?.reason).toBe("mentioned");
    expect(editor?.answerable).not.toBe(false);
    expect(canEdit).toHaveBeenCalledWith("ws-1");

    await store.open("ws-2");
    expect(loaded(store.getState()).items[0]?.answerable).toBe(false);
  });
});
