// @vitest-environment jsdom
//
// A deleted document's page (issue #1648, spec §7), on mswFetch with exact
// paths. The gate sits where the moved-or-deleted state (#602) renders: it
// must change nothing, and ask nothing, on a host without document delete.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "msw";
import { DeletedDocumentGate } from "../src/ui/deleted-document-view";
import { HistoryPanel } from "../src/ui/history-panel";
import { DocumentGoneView } from "../src/ui/document-view/banners";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { RESTORE_EXISTS_COPY } from "../src/workspaces/doc-delete";
import { envelopeResponse, json, requestOver } from "./doc-delete-fixtures";
import { historyPageResponse } from "./helpers";

const WS = "01WSDELPAGE0000000000000";
const PATH = "notes/plan.md";
const HISTORY = `*/v1/workspaces/${WS}/docs/notes/plan.md/history`;
const NOW = Date.parse("2026-11-22T12:00:00.000Z");
const BLOCK = { versionId: "v8", at: "2026-11-21T22:14:03.000Z", by: { name: "Dana Whitfield" }, lastVersionId: "v7" };

afterEach(() => cleanup());

function mount(
  handlers: Parameters<typeof requestOver>,
  over: { canRead?: boolean; canRestore?: boolean; retained?: boolean; withHistory?: boolean } = {}
) {
  const { request, calls } = requestOver(...handlers);
  const onRestored = vi.fn();
  render(
    <DeletedDocumentGate
      ws={WS}
      path={PATH}
      request={request}
      {...(over.withHistory === true ? { docHistoryStore: createDocHistoryStore({ request }) } : {})}
      canReadDeleted={over.canRead ?? true}
      canRestore={over.canRestore ?? true}
      onRestored={onRestored}
      retainedEdit={over.retained === true ? <button type="button">Download unsaved edit</button> : null}
      fallback={<DocumentGoneView path={PATH} />}
      now={NOW}
    />
  );
  return { calls, onRestored };
}

describe("DeletedDocumentGate", () => {
  it("where the listing offers no deleted files: the existing state at once, no request, no intermediate state", async () => {
    const { calls } = mount([], { canRead: false });
    expect(screen.getByText("This document was moved or deleted")).toBeTruthy();
    expect(screen.queryByText("Opening document…")).toBeNull();
    await Promise.resolve();
    expect(calls).toEqual([]);
    expect(screen.queryByText("This document was deleted")).toBeNull();
  });

  it("keeps the existing state when History names no delete (never existed, or not this caller's to know)", async () => {
    mount([http.get(HISTORY, () => envelopeResponse("not_found", 404))]);
    expect(await screen.findByText("This document was moved or deleted")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore document" })).toBeNull();
  });

  it("shows who deleted it and when, with Restore document and Version history", async () => {
    const { calls } = mount(
      [http.get(HISTORY, () => json({ items: [], nextCursor: null, hasMore: false, deleted: BLOCK }))],
      { withHistory: true }
    );
    expect(await screen.findByText("This document was deleted")).toBeTruthy();
    expect(screen.getByText("Dana Whitfield deleted it on Nov 21. Its history is kept.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restore document" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Version history" })).toBeTruthy();
    expect(screen.queryByText("This document was moved or deleted")).toBeNull();
    expect(calls).toEqual([{ method: "GET", url: `/v1/workspaces/${WS}/docs/notes/plan.md/history?pageSize=1` }]);
  });

  it("restores with one POST and tells the shell", async () => {
    const { calls, onRestored } = mount([
      http.get(HISTORY, () => json({ items: [], nextCursor: null, deleted: BLOCK })),
      http.post(`*/v1/workspaces/${WS}/docs/notes/plan.md/restore`, () =>
        json({ versionId: "v9", path: PATH, restoredFrom: "v7" })
      ),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Restore document" }));
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith(WS, PATH));
    expect(calls.filter((c) => c.method === "POST")).toEqual([
      { method: "POST", url: `/v1/workspaces/${WS}/docs/notes/plan.md/restore` },
    ]);
  });

  it("says why a restore was refused and keeps the page", async () => {
    const { onRestored } = mount([
      http.get(HISTORY, () => json({ items: [], nextCursor: null, deleted: BLOCK })),
      http.post(`*/v1/workspaces/${WS}/docs/notes/plan.md/restore`, () => envelopeResponse("already_exists", 409)),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Restore document" }));
    expect(await screen.findByText(RESTORE_EXISTS_COPY)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restore document" })).toBeTruthy();
    expect(onRestored).not.toHaveBeenCalled();
  });

  it("an auditor sees the page without Restore document", async () => {
    mount([http.get(HISTORY, () => json({ items: [], nextCursor: null, deleted: BLOCK }))], {
      canRestore: false,
      withHistory: true,
    });
    expect(await screen.findByText("This document was deleted")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore document" })).toBeNull();
    expect(screen.getByRole("button", { name: "Version history" })).toBeTruthy();
  });

  it("offers a retained edit as the download it is, and promises no text in an editor that is not there", async () => {
    mount([http.get(HISTORY, () => json({ items: [], nextCursor: null, deleted: BLOCK }))], { retained: true });
    expect(await screen.findByText("This document was deleted")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
    expect(screen.queryByText(/still here/)).toBeNull();
  });

  it("Version history opens the History rail read-only: rows, and no restore control", async () => {
    mount(
      [
        http.get(HISTORY, ({ request }) =>
          new URL(request.url).searchParams.get("pageSize") === "1"
            ? json({ items: [], nextCursor: null, deleted: BLOCK })
            : historyPageResponse(
                [
                  { versionId: "v8", when: "Nov 21", whatChanged: "Deleted plan.md", principal: "Dana Whitfield" },
                  { versionId: "v7", when: "Nov 20", whatChanged: "Edited plan.md", principal: "Dana Whitfield" },
                ],
                null
              )
        ),
      ],
      { withHistory: true }
    );
    const toggle = await screen.findByRole("button", { name: "Version history" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const rail = await screen.findByRole("region", { name: "Version history" });
    await waitFor(() => expect(rail.textContent).toContain("plan.md"));
    expect(Array.from(rail.querySelectorAll("button")).some((b) => /restore/i.test(b.textContent ?? ""))).toBe(false);
  });
});

// Issue #1708 (specs/self-serve-purge-design.md section 4.8): a fully purged
// document's page, and History's purge row. The host sends the `purged`
// block only to a caller who reads deleted files; for everyone else the
// History read is the same not_found as for a name never used (asserted
// against the real host in test/daemon/document-purge.integration.test.ts).
describe("DeletedDocumentGate: a purged document (#1708)", () => {
  const PURGED = [{ at: "2026-11-25T09:30:00.000Z", by: { name: "Dana Whitfield" }, versions: 14, erasureId: "01ERASURE" }];
  const LATER = Date.parse("2026-11-26T12:00:00.000Z");

  function mountAt(handlers: Parameters<typeof requestOver>, over: { canRestore?: boolean } = {}) {
    const { request, calls } = requestOver(...handlers);
    render(
      <DeletedDocumentGate
        ws={WS}
        path={PATH}
        request={request}
        docHistoryStore={createDocHistoryStore({ request })}
        canReadDeleted
        canRestore={over.canRestore ?? true}
        fallback={<DocumentGoneView path={PATH} />}
        now={LATER}
      />
    );
    return { calls };
  }

  it("says who purged it and when, in place of the deleted page, with no control of any kind", async () => {
    const { calls } = mountAt([http.get(HISTORY, () => json({ items: [], nextCursor: null, hasMore: false, purged: PURGED }))]);
    expect(await screen.findByText("This document was purged")).toBeTruthy();
    expect(screen.getByText("Dana Whitfield purged it on Nov 25. Nothing of it can be restored.")).toBeTruthy();
    expect(screen.queryByText("This document was deleted")).toBeNull();
    expect(screen.queryByText("This document was moved or deleted")).toBeNull();
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(calls).toEqual([{ method: "GET", url: `/v1/workspaces/${WS}/docs/notes/plan.md/history?pageSize=1` }]);
  });

  it("an auditor sees the same page", async () => {
    mountAt([http.get(HISTORY, () => json({ items: [], nextCursor: null, hasMore: false, purged: PURGED }))], { canRestore: false });
    expect(await screen.findByText("This document was purged")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("a deleted file at a name whose earlier document was purged is still the deleted page", async () => {
    mountAt([http.get(HISTORY, () => json({ items: [], nextCursor: null, deleted: BLOCK, purged: PURGED }))]);
    expect(await screen.findByText("This document was deleted")).toBeTruthy();
    expect(screen.queryByText("This document was purged")).toBeNull();
    expect(screen.getByRole("button", { name: "Restore document" })).toBeTruthy();
  });

  it("a path that still has a version is not a purged document: the existing state", async () => {
    mountAt([
      http.get(HISTORY, () =>
        json({
          items: [{ versionId: "v3", when: "Nov 20", whatChanged: "Edited plan.md", principal: "Dana Whitfield" }],
          nextCursor: null,
          hasMore: false,
          purged: PURGED,
        })
      ),
    ]);
    expect(await screen.findByText("This document was moved or deleted")).toBeTruthy();
    expect(screen.queryByText("This document was purged")).toBeNull();
  });

  it("a malformed purge record is no record: the existing state", async () => {
    mountAt([http.get(HISTORY, () => json({ items: [], nextCursor: null, purged: [{ at: "not a date", by: {}, versions: -1 }] }))]);
    expect(await screen.findByText("This document was moved or deleted")).toBeTruthy();
  });
});

describe("HistoryPanel: the purge row (#1708)", () => {
  async function mountPanel(body: unknown) {
    const { request } = requestOver(http.get(HISTORY, () => json(body)));
    const docHistoryStore = createDocHistoryStore({ request });
    await docHistoryStore.open(WS, PATH);
    render(
      <HistoryPanel
        docHistoryStore={docHistoryStore}
        ws={WS}
        path={PATH}
        dirty={false}
        request={request}
        onRestored={() => {}}
        onPreviewContent={() => {}}
        verifiedAccount
        canRestore
      />
    );
    return screen.findByRole("list", { name: "Purged" });
  }

  it("a path with nothing left but the record: one row, who and how many versions, and nothing to preview, compare or restore", async () => {
    const list = await mountPanel({
      items: [],
      nextCursor: null,
      hasMore: false,
      purged: [{ at: "2026-11-25T09:30:00.000Z", by: { name: "Dana Whitfield" }, versions: 14, erasureId: "01ERASURE" }],
    });
    expect(list.querySelectorAll("li")).toHaveLength(1);
    expect(list.textContent).toContain("Dana Whitfield purged this document · 14 versions erased");
    expect(list.querySelectorAll("button, a")).toHaveLength(0);
    const rail = screen.getByRole("complementary", { name: "Version history" });
    expect(Array.from(rail.querySelectorAll("button")).some((b) => /restore|compare|preview/i.test(b.textContent ?? ""))).toBe(false);
  });

  it("a name used again keeps the earlier purge's row above its own versions", async () => {
    const list = await mountPanel({
      items: [{ versionId: "v20", when: "Nov 26", whatChanged: "Created plan.md", principal: "Dana Whitfield" }],
      nextCursor: null,
      hasMore: false,
      purged: [{ at: "2026-11-25T09:30:00.000Z", by: { name: "" }, versions: 1, erasureId: "01ERASURE" }],
    });
    expect(list.textContent).toContain("Someone purged this document · 1 version erased");
    const versions = screen.getByRole("list", { name: "Version history" });
    expect(versions.textContent).toContain("plan.md");
    expect(list.compareDocumentPosition(versions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a host that sends no purged block renders no Purged list", async () => {
    const { request } = requestOver(
      http.get(HISTORY, () =>
        json({ items: [{ versionId: "v1", when: "Nov 20", whatChanged: "Created plan.md", principal: "Dana Whitfield" }], nextCursor: null, hasMore: false })
      )
    );
    const docHistoryStore = createDocHistoryStore({ request });
    await docHistoryStore.open(WS, PATH);
    render(
      <HistoryPanel docHistoryStore={docHistoryStore} ws={WS} path={PATH} dirty={false} request={request} onRestored={() => {}} onPreviewContent={() => {}} verifiedAccount canRestore />
    );
    await screen.findByRole("list", { name: "Version history" });
    expect(screen.queryByRole("list", { name: "Purged" })).toBeNull();
  });
});
