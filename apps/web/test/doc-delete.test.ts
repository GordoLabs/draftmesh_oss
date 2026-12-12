// @vitest-environment jsdom
//
// The document-delete client module (issue #1648, spec §4 and §7): the switch
// latch, the three requests' wire shapes, and the copy each refusal gets.

import { describe, expect, it } from "vitest";
import { http } from "msw";
import type { DaemonRequest } from "../src/connection/connection-store";
import {
  CANT_REACH_COPY,
  DELETE_STALE_COPY,
  RESTORE_EXISTS_COPY,
  deleteCountsLine,
  deleteDocument,
  deleteFailureMessage,
  RESTORE_GONE_COPY,
  deletedFilesAuthority,
  deletedStaleByName,
  isDocumentDeletedStale,
  listDeletedFiles,
  parseDeletedFilesField,
  readDeleteAllowedHeader,
  readDeleteBase,
  readDeletedBlock,
  restoreDocument,
  restoreFailureMessage,
} from "../src/workspaces/doc-delete";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import type { ListFailure } from "../src/workspaces/list-failure";
import {
  deletedItem,
  docRead,
  envelopeResponse,
  json,
  requestOver,
} from "./doc-delete-fixtures";
import { createWorkspacesStore } from "../src/workspaces/workspaces-store";
import { documentLifeLabel, historyActorLine } from "../src/workspaces/history-rows";
import { marker, wsSummary } from "./helpers";

const WS = "01WSDELETE00000000000000";

async function failureOf(res: Response): Promise<ListFailure> {
  return { kind: "envelope", envelope: await res.json() };
}

describe("what is offered, from the workspace listing", () => {
  it("reads the row's deletedFiles and offers nothing for anything else", () => {
    expect(deletedFilesAuthority({ deletedFiles: "restore" })).toBe("restore");
    expect(deletedFilesAuthority({ deletedFiles: "view" })).toBe("view");
    expect(deletedFilesAuthority({})).toBeNull();
    expect(deletedFilesAuthority(null)).toBeNull();
    expect(deletedFilesAuthority(undefined)).toBeNull();
    expect(parseDeletedFilesField("restore")).toBe("restore");
    expect(parseDeletedFilesField("view")).toBe("view");
    expect(parseDeletedFilesField("edit")).toBeUndefined();
    expect(parseDeletedFilesField(true)).toBeUndefined();
  });

  it("the workspaces store keeps the field only when the host sent a known value", async () => {
    const row = (over: Record<string, unknown>) => ({ ...wsSummary({ ws: over["ws"] as string }), ...over });
    const { request } = requestOver(
      http.get("*/v1/workspaces", () =>
        json([
          row({ ws: "ws-restore", deletedFiles: "restore" }),
          row({ ws: "ws-view", deletedFiles: "view" }),
          row({ ws: "ws-none" }),
          row({ ws: "ws-junk", deletedFiles: "everything" }),
        ])
      )
    );
    const store = createWorkspacesStore({ request });
    await store.load();
    const state = store.getState();
    const got = state.status === "loaded" ? state.workspaces.map((w) => [w.ws, deletedFilesAuthority(w)]) : null;
    expect(got).toEqual([
      ["ws-restore", "restore"],
      ["ws-view", "view"],
      ["ws-none", null],
      ["ws-junk", null],
    ]);
  });

  it("a refreshed single row (a kind change) keeps the capability the host sent on it", async () => {
    const owned = (over: Record<string, unknown>) => ({ ...wsSummary({ ws: "ws-owned" }), access: "owner", ...over });
    let patchRow: Record<string, unknown> = owned({ kind: "skill", deletedFiles: "restore" });
    const { request } = requestOver(
      http.get("*/v1/workspaces", () => json([owned({ deletedFiles: "restore" })])),
      http.patch("*/v1/workspaces/ws-owned", () => json(patchRow))
    );
    const store = createWorkspacesStore({ request });
    await store.load();
    const authority = () => {
      const state = store.getState();
      return state.status === "loaded" ? deletedFilesAuthority(state.workspaces.find((w) => w.ws === "ws-owned")) : undefined;
    };
    expect(authority()).toBe("restore");
    expect(await store.setKind("ws-owned", "skill")).toEqual({ ok: true });
    // Delete… and Deleted files do not vanish after an owner changes a setting.
    expect(authority()).toBe("restore");
    // And the row is the host's word: one without the field offers nothing.
    patchRow = owned({ kind: "project" });
    expect(await store.setKind("ws-owned", "project")).toEqual({ ok: true });
    expect(authority()).toBeNull();
  });

  it("nothing about document delete is kept in browser storage", async () => {
    const { request } = requestOver(
      http.get(`*/v1/workspaces/${WS}/docs/plan.md`, () => docRead({ deleteAllowed: true }))
    );
    const store = createDocReadStore({ request });
    await store.open(WS, "plan.md");
    expect(Object.keys(window.localStorage).filter((k) => /delete/i.test(k))).toEqual([]);
    expect(Object.keys(window.sessionStorage).filter((k) => /delete/i.test(k))).toEqual([]);
  });
});

describe("the per-document delete fact on a read", () => {
  it("is true only for a read that carried x-dm-delete-allowed", async () => {
    expect(readDeleteAllowedHeader(docRead())).toBe(false);
    expect(readDeleteAllowedHeader(docRead({ deleteAllowed: true }))).toBe(true);
    for (const allowed of [true, false]) {
      const { request } = requestOver(
        http.get(`*/v1/workspaces/${WS}/docs/plan.md`, () => docRead({ deleteAllowed: allowed }))
      );
      const store = createDocReadStore({ request });
      await store.open(WS, "plan.md");
      const state = store.getState();
      expect(state.status === "loaded" && state.deleteAllowed).toBe(allowed);
    }
  });
});

describe("a document deleted under a tab that holds unsaved text", () => {
  const BLOCK = { versionId: "v8", at: "2026-11-21T22:14:03.000Z", byName: "Dana Whitfield", lastVersionId: "v7" };

  function storeWith(probe: (() => Promise<typeof BLOCK | null>) | undefined) {
    let gone = false;
    const { request } = requestOver(
      http.get(`*/v1/workspaces/${WS}/docs/plan.md`, () => (gone ? envelopeResponse("not_found", 404) : docRead()))
    );
    const store = createDocReadStore({ request, ...(probe !== undefined ? { deletedProbe: probe } : {}) });
    return { store, vanish: () => { gone = true; }, reappear: () => { gone = false; } };
  }

  it("keeps the document loaded and marks it deleted when History names the delete", async () => {
    const { store, vanish, reappear } = storeWith(async () => BLOCK);
    await store.open(WS, "plan.md");
    const lost: string[] = [];
    store.registerAccessLossHandler?.((_ws, path) => lost.push(path));
    vanish();
    expect(await store.recheckAuthorization?.(WS, "plan.md")).toBe("allowed");
    const state = store.getState();
    expect(state.status === "loaded" && state.deletedElsewhere).toEqual(BLOCK);
    // The editor is not torn down, so nothing is retained as a download.
    expect(lost).toEqual([]);

    // Restored here: the mark goes.
    store.clearDeletedElsewhere?.(WS, "plan.md");
    const cleared = store.getState();
    expect(cleared.status === "loaded" && cleared.deletedElsewhere).toBeUndefined();

    // Restored elsewhere: the next recheck that answers clears it too.
    vanish();
    await store.recheckAuthorization?.(WS, "plan.md");
    reappear();
    expect(await store.recheckAuthorization?.(WS, "plan.md")).toBe("allowed");
    const live = store.getState();
    expect(live.status === "loaded" && live.deletedElsewhere).toBeUndefined();
  });

  it.each([
    ["History names no delete", async () => null],
    ["no probe is wired", undefined],
  ] as const)("tears the document down as before when %s", async (_why, probe) => {
    const { store, vanish } = storeWith(probe);
    await store.open(WS, "plan.md");
    const lost: string[] = [];
    store.registerAccessLossHandler?.((_ws, path) => lost.push(path));
    vanish();
    expect(await store.recheckAuthorization?.(WS, "plan.md")).toBe("access_lost");
    expect(store.getState().status).toBe("failed");
    expect(lost).toEqual(["plan.md"]);
  });
});

describe("the requests", () => {
  it("reads the base version and counts only open markers, by kind", async () => {
    const { request, calls } = requestOver(
      http.get(`*/v1/workspaces/${WS}/docs/notes/my%20plan.md`, () =>
        docRead({
          versionId: "v7",
          markers: [
            marker({ id: "c1", type: "comment", status: "open" }),
            marker({ id: "c2", type: "comment", status: "open" }),
            marker({ id: "c3", type: "comment", status: "resolved" }),
            marker({ id: "r1", type: "approval_request", status: "open" }),
          ],
        })
      )
    );
    const result = await readDeleteBase(request, WS, "notes/my plan.md");
    expect(result).toEqual({
      ok: true,
      value: { versionId: "v7", counts: { comments: 2, questions: 0, suggestions: 0, signoffRequests: 1 } },
    });
    expect(calls).toEqual([{ method: "GET", url: `/v1/workspaces/${WS}/docs/notes/my%20plan.md` }]);
  });

  it("sends DELETE with the base in the query string", async () => {
    const { request, calls } = requestOver(
      http.delete(`*/v1/workspaces/${WS}/docs/notes/plan.md`, ({ request: req }) => {
        if (new URL(req.url).searchParams.get("baseVersionId") !== "v 7") return envelopeResponse("base_required", 400);
        return json({ versionId: "v8", path: "notes/plan.md", lastVersionId: "v7" });
      })
    );
    const result = await deleteDocument(request, WS, "notes/plan.md", "v 7");
    expect(result).toEqual({ ok: true, value: { versionId: "v8", path: "notes/plan.md", lastVersionId: "v7" } });
    expect(calls).toEqual([
      { method: "DELETE", url: `/v1/workspaces/${WS}/docs/notes/plan.md?baseVersionId=v%207` },
    ]);
  });

  it("answers a route a host without delete does not have (405, no envelope) as unreachable", async () => {
    const { request } = requestOver(
      http.delete(`*/v1/workspaces/${WS}/docs/plan.md`, () =>
        new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405 })
      )
    );
    const result = await deleteDocument(request, WS, "plan.md", "v1");
    expect(result).toEqual({ ok: false, failure: { kind: "unreachable" } });
    expect(result.ok ? "" : deleteFailureMessage(result.failure)).toBe(CANT_REACH_COPY);
  });

  it("POSTs restore with no body", async () => {
    const { request, calls } = requestOver(
      http.post(`*/v1/workspaces/${WS}/docs/specs/old.md/restore`, () =>
        json({ versionId: "v9", path: "specs/old.md", restoredFrom: "v7" })
      )
    );
    expect(await restoreDocument(request, WS, "specs/old.md")).toEqual({
      ok: true,
      value: { path: "specs/old.md", versionId: "v9" },
    });
    expect(calls).toEqual([{ method: "POST", url: `/v1/workspaces/${WS}/docs/specs/old.md/restore` }]);
  });

  it("lists deleted files, with the cursor and the history-window mark", async () => {
    const { request, calls } = requestOver(
      http.get(`*/v1/workspaces/${WS}/deleted`, ({ request: req }) =>
        new URL(req.url).searchParams.get("cursor") === "c1"
          ? json({ items: [deletedItem({ path: "b.png", kind: "image" })], nextCursor: null, historyWindowStart: "2026-08-01T00:00:00.000Z" })
          : json({ items: [deletedItem({ path: "a.md" })], nextCursor: "c1" })
      )
    );
    const first = await listDeletedFiles(request, WS, null);
    expect(first.ok && first.value.items.map((i) => [i.path, i.kind, i.deletedByName])).toEqual([
      ["a.md", "document", "Dana Whitfield"],
    ]);
    expect(first.ok && [first.value.nextCursor, first.value.historyWindowStart]).toEqual(["c1", null]);
    const second = await listDeletedFiles(request, WS, "c1");
    expect(second.ok && [second.value.items[0]?.kind, second.value.historyWindowStart]).toEqual([
      "image",
      "2026-08-01T00:00:00.000Z",
    ]);
    expect(calls.map((c) => c.url)).toEqual([
      `/v1/workspaces/${WS}/deleted`,
      `/v1/workspaces/${WS}/deleted?cursor=c1`,
    ]);
  });

  it("reads History's deleted block, and null when the page names no delete or fails", async () => {
    const block = { versionId: "v8", at: "2026-11-21T22:14:03.000Z", by: { name: "Dana Whitfield" }, lastVersionId: "v7" };
    const withBlock = requestOver(
      http.get(`*/v1/workspaces/${WS}/docs/plan.md/history`, () =>
        json({ items: [], nextCursor: null, hasMore: false, deleted: block })
      )
    );
    expect(await readDeletedBlock(withBlock.request, WS, "plan.md")).toEqual({
      versionId: "v8",
      at: "2026-11-21T22:14:03.000Z",
      byName: "Dana Whitfield",
      lastVersionId: "v7",
    });
    expect(withBlock.calls).toEqual([{ method: "GET", url: `/v1/workspaces/${WS}/docs/plan.md/history?pageSize=1` }]);

    const live = requestOver(
      http.get(`*/v1/workspaces/${WS}/docs/plan.md/history`, () => json({ items: [], nextCursor: null }))
    );
    expect(await readDeletedBlock(live.request, WS, "plan.md")).toBeNull();
    const gone = requestOver(
      http.get(`*/v1/workspaces/${WS}/docs/plan.md/history`, () => envelopeResponse("not_found", 404))
    );
    expect(await readDeletedBlock(gone.request, WS, "plan.md")).toBeNull();
  });
});

describe("the copy (spec §7)", () => {
  it("names only the marker kinds present, and nothing when none are open", () => {
    expect(deleteCountsLine({ comments: 0, questions: 0, suggestions: 0, signoffRequests: 0 })).toBeNull();
    expect(deleteCountsLine({ comments: 3, questions: 0, suggestions: 0, signoffRequests: 1 })).toBe(
      "3 open comments and 1 sign-off request on it leave people's inboxes."
    );
    expect(deleteCountsLine({ comments: 1, questions: 0, suggestions: 0, signoffRequests: 0 })).toBe(
      "1 open comment on it leaves people's inboxes."
    );
    expect(deleteCountsLine({ comments: 1, questions: 2, suggestions: 1, signoffRequests: 0 })).toBe(
      "1 open comment, 2 open questions and 1 open suggestion on it leave people's inboxes."
    );
  });

  it("gives each delete refusal its sentence", async () => {
    expect(deleteFailureMessage(await failureOf(envelopeResponse("precondition_failed", 412, { staleReason: "document_moved" })))).toBe(
      DELETE_STALE_COPY
    );
    const detail = "Deleting needs Edit on the whole workspace. You can edit this document only.";
    expect(
      deleteFailureMessage(await failureOf(envelopeResponse("forbidden", 403, { reason: "workspace_edit_required", detail })))
    ).toBe(detail);
    const seat = await failureOf(envelopeResponse("forbidden", 403, { reason: "reviewer_seat_ceiling" }));
    expect(deleteFailureMessage(seat)).toBe(seat.kind === "envelope" ? seat.envelope.message : "");
    expect(deleteFailureMessage({ kind: "unreachable" })).toBe(CANT_REACH_COPY);
  });

  it("gives each restore refusal its sentence", async () => {
    expect(restoreFailureMessage(await failureOf(envelopeResponse("already_exists", 409)))).toBe(RESTORE_EXISTS_COPY);
    const held =
      "A deleted document at this path still has shares or guest links. Restore it, or ask an admin to remove them in Administration → Access, then create the document.";
    expect(restoreFailureMessage(await failureOf(envelopeResponse("path_refused", 400, { detail: held })))).toBe(held);
    const refused = await failureOf(envelopeResponse("forbidden", 403));
    expect(restoreFailureMessage(refused)).toBe(refused.kind === "envelope" ? refused.envelope.message : "");
    expect(restoreFailureMessage(await failureOf(envelopeResponse("not_found", 404)))).toBe(RESTORE_GONE_COPY);
  });

  it("recognises a write refused because the document was deleted, and who deleted it", async () => {
    const deleted = await failureOf(
      envelopeResponse("precondition_failed", 412, { staleReason: "document_deleted", movedBy: { name: "Dana Whitfield" } })
    );
    expect(isDocumentDeletedStale(deleted)).toBe(true);
    expect(deletedStaleByName(deleted)).toBe("Dana Whitfield");
    const bare = await failureOf(envelopeResponse("precondition_failed", 412, { staleReason: "document_deleted" }));
    expect(isDocumentDeletedStale(bare)).toBe(true);
    expect(deletedStaleByName(bare)).toBe("");
    const moved = await failureOf(envelopeResponse("precondition_failed", 412, { staleReason: "document_moved" }));
    expect(isDocumentDeletedStale(moved)).toBe(false);
    expect(isDocumentDeletedStale({ kind: "unreachable" })).toBe(false);
  });

  it("History relabels only the host's classified delete row; a restore row keeps the existing label", () => {
    const row = (over: Record<string, unknown>) =>
      ({ versionId: "v", when: "now", whatChanged: "Edited plan.md", principal: "Dana Whitfield", ...over }) as Parameters<
        typeof historyActorLine
      >[0];
    expect(historyActorLine(row({ kind: "deleted", whatChanged: "Deleted plan.md" }))).toBe(
      "Dana Whitfield deleted this document"
    );
    // With the switch off no row carries the kind, and every label is main's:
    // the "restore this version" row above all, which a document restore's
    // row is indistinguishable from on the wire.
    expect(historyActorLine(row({ whatChanged: "Restored plan.md from v3" }))).toBe(
      "Dana Whitfield restored plan.md from v3"
    );
    expect(historyActorLine(row({ whatChanged: "Deleted plan.md" }))).toBe("Dana Whitfield deleted plan.md");
    expect(historyActorLine(row({}))).toBe("Dana Whitfield edited plan.md");
    expect(documentLifeLabel({})).toBeNull();
    expect(documentLifeLabel({ kind: "approval" })).toBeNull();
  });
});

describe("the deleted list on a host without purge", () => {
  it("keeps the history-window flag and carries no purge fields, even when the host sends them", async () => {
    const { request } = requestOver(
      http.get(`*/v1/workspaces/${WS}/deleted`, () =>
        json({
          items: [deletedItem(), { ...deletedItem({ path: "old/ancient.md" }), outsideHistoryWindow: true }],
          nextCursor: null,
          canPurge: true,
          purged: { count: 1, items: [{ path: "x.md", purgedAt: "2026-11-25T12:00:00.000Z", purgedBy: { name: "Dana" }, versions: 3, state: "complete" }] },
        })
      )
    );
    const result = await listDeletedFiles(request, WS, null);
    if (!result.ok) throw new Error("list failed");
    expect(result.value.items.map((i) => i.outsideHistoryWindow)).toEqual([false, true]);
    expect(Object.keys(result.value).sort()).toEqual(["historyWindowStart", "items", "nextCursor"]);
  });
});
