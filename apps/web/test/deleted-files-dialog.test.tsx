// @vitest-environment jsdom
//
// The Deleted files dialog (issue #1648, spec §7), on mswFetch with exact
// paths: the list, its empty sentence, restore and each restore refusal, and
// the auditor's list with no Restore. Purge and the plan history window are
// not part of this build.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "msw";
import { DeletedFilesDialog } from "../src/ui/deleted-files-dialog";
import {
  DELETED_EMPTY_COPY,
  RESTORE_EXISTS_COPY,
  RESTORE_GONE_COPY,
} from "../src/workspaces/doc-delete";
import {
  deletedItem,
  envelopeResponse,
  json,
  requestOver,
} from "./doc-delete-fixtures";

const WS = "01WSDELLIST0000000000000";
const LIST = `*/v1/workspaces/${WS}/deleted`;
const NOW = Date.parse("2026-11-22T12:00:00.000Z");

afterEach(() => cleanup());

function mount(handlers: Parameters<typeof requestOver>, canRestore = true) {
  const { request, calls } = requestOver(...handlers);
  const onRestored = vi.fn();
  const onOpenHistory = vi.fn();
  const onClose = vi.fn();
  render(
    <DeletedFilesDialog
      ws={WS}
      request={request}
      canRestore={canRestore}
      onRestored={onRestored}
      onOpenHistory={onOpenHistory}
      onClose={onClose}
      now={NOW}
    />
  );
  return { calls, onRestored, onOpenHistory, onClose };
}

const posts = (calls: { method: string; url: string }[]) => calls.filter((c) => c.method === "POST");

describe("DeletedFilesDialog", () => {
  it("lists each file with its folder, who deleted it and when; documents get History, images do not", async () => {
    mount([
      http.get(LIST, () =>
        json({
          items: [deletedItem({ path: "specs/old.md" }), deletedItem({ path: "img/photo.png", kind: "image", name: "Lee Park" })],
          nextCursor: null,
        })
      ),
    ]);
    const dialog = screen.getByRole("dialog", { name: "Deleted files" });
    const doc = await waitFor(() => {
      const row = dialog.querySelector('[data-dm-deleted-file="specs/old.md"]');
      if (!(row instanceof HTMLElement)) throw new Error("row not rendered");
      return row;
    });
    expect(within(doc).getByText("old.md")).toBeTruthy();
    expect(within(doc).getByText("specs")).toBeTruthy();
    expect(within(doc).getByText("Deleted by Dana Whitfield · 3 days ago")).toBeTruthy();
    expect(within(doc).getByRole("button", { name: "Restore old.md" })).toBeTruthy();
    expect(within(doc).getByRole("button", { name: "History of old.md" })).toBeTruthy();
    const image = dialog.querySelector('[data-dm-deleted-file="img/photo.png"]') as HTMLElement;
    expect(within(image).getByRole("button", { name: "Restore photo.png" })).toBeTruthy();
    expect(within(image).queryByRole("button", { name: /History/ })).toBeNull();
    expect(dialog.querySelector("[data-dm-deleted-files-window]")).toBeNull();
  });

  it("describes an empty list as this list only", async () => {
    mount([http.get(LIST, () => json({ items: [], nextCursor: null }))]);
    expect(await screen.findByText(DELETED_EMPTY_COPY)).toBeTruthy();
  });

  it("a list a history window cut adds no plan or window line", async () => {
    mount([
      http.get(LIST, () =>
        json({ items: [deletedItem()], nextCursor: null, historyWindowStart: "2026-08-24T00:00:00.000Z" })
      ),
    ]);
    const dialog = screen.getByRole("dialog", { name: "Deleted files" });
    await waitFor(() => {
      if (dialog.querySelector('[data-dm-deleted-file="specs/old.md"]') === null) throw new Error("row not rendered");
    });
    expect(dialog.querySelector("[data-dm-deleted-files-window]")).toBeNull();
    expect(dialog.textContent ?? "").not.toMatch(/Free|plan|90-day/);
  });

  it("restores a file with one POST, drops its row and reports it", async () => {
    const { calls, onRestored } = mount([
      http.get(LIST, () => json({ items: [deletedItem({ path: "specs/old.md" }), deletedItem({ path: "b.md" })], nextCursor: null })),
      http.post(`*/v1/workspaces/${WS}/docs/specs/old.md/restore`, () =>
        json({ versionId: "v9", path: "specs/old.md", restoredFrom: "v-last" })
      ),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Restore old.md" }));
    await waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1));
    expect(onRestored.mock.calls[0]?.[0]).toMatchObject({ path: "specs/old.md", kind: "document" });
    expect(onRestored.mock.calls[0]?.[1]).toBe(true);
    expect(posts(calls)).toEqual([{ method: "POST", url: `/v1/workspaces/${WS}/docs/specs/old.md/restore` }]);
    expect(screen.queryByRole("button", { name: "Restore old.md" })).toBeNull();
    expect(screen.getByRole("button", { name: "Restore b.md" })).toBeTruthy();
  });

  it.each([
    ["the name is taken", () => envelopeResponse("already_exists", 409), RESTORE_EXISTS_COPY],
    [
      "a create check refuses",
      () => envelopeResponse("path_refused", 400, { detail: "A folder now holds this name." }),
      "A folder now holds this name.",
    ],
  ])("keeps the row and says why when %s", async (_why, refuse, sentence) => {
    const { onRestored } = mount([
      http.get(LIST, () => json({ items: [deletedItem({ path: "specs/old.md" })], nextCursor: null })),
      http.post(`*/v1/workspaces/${WS}/docs/specs/old.md/restore`, refuse),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Restore old.md" }));
    expect((await screen.findByRole("alert")).textContent).toBe(sentence);
    expect(screen.getByRole("button", { name: "Restore old.md" })).toBeTruthy();
    expect(onRestored).not.toHaveBeenCalled();
  });

  it("a restore that is no longer possible says so and re-fetches the list, dropping the stale row", async () => {
    let lists = 0;
    mount([
      http.get(LIST, () => {
        lists += 1;
        return json({ items: lists === 1 ? [deletedItem({ path: "specs/old.md" }), deletedItem({ path: "b.md" })] : [deletedItem({ path: "b.md" })], nextCursor: null });
      }),
      http.post(`*/v1/workspaces/${WS}/docs/specs/old.md/restore`, () => envelopeResponse("not_found", 404)),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Restore old.md" }));
    expect(await screen.findByText(RESTORE_GONE_COPY)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Restore old.md" })).toBeNull());
    expect(screen.getByRole("button", { name: "Restore b.md" })).toBeTruthy();
    expect(lists).toBe(2);
  });

  it("a restore that lands after the dialog closed is still reported, as landed with the list closed", async () => {
    let release: (() => void) | null = null;
    const { onRestored } = mount([
      http.get(LIST, () => json({ items: [deletedItem({ path: "specs/old.md" })], nextCursor: null })),
      http.post(`*/v1/workspaces/${WS}/docs/specs/old.md/restore`, async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return json({ versionId: "v9", path: "specs/old.md", restoredFrom: "v-last" });
      }),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Restore old.md" }));
    await waitFor(() => expect(release).not.toBeNull());
    cleanup();
    (release as unknown as () => void)();
    await waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1));
    expect(onRestored.mock.calls[0]?.[0]).toMatchObject({ path: "specs/old.md" });
    expect(onRestored.mock.calls[0]?.[1]).toBe(false);
  });

  it("shows a refusal's own message on restore", async () => {
    const refusal = envelopeResponse("forbidden", 403);
    const expected = ((await refusal.clone().json()) as { message: string }).message;
    mount([
      http.get(LIST, () => json({ items: [deletedItem({ path: "specs/old.md" })], nextCursor: null })),
      http.post(`*/v1/workspaces/${WS}/docs/specs/old.md/restore`, () => refusal.clone()),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Restore old.md" }));
    expect((await screen.findByRole("alert")).textContent).toBe(expected);
  });

  it("an auditor reads the list and is offered no Restore", async () => {
    const { calls } = mount([http.get(LIST, () => json({ items: [deletedItem({ path: "specs/old.md" })], nextCursor: null }))], false);
    expect(await screen.findByRole("button", { name: "History of old.md" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Restore/ })).toBeNull();
    expect(posts(calls)).toEqual([]);
  });

  it("History hands the document's path to the shell", async () => {
    const { onOpenHistory } = mount([http.get(LIST, () => json({ items: [deletedItem({ path: "specs/old.md" })], nextCursor: null }))]);
    fireEvent.click(await screen.findByRole("button", { name: "History of old.md" }));
    expect(onOpenHistory).toHaveBeenCalledWith("specs/old.md");
  });

  it("pages on request, with the host's cursor", async () => {
    const { calls } = mount([
      http.get(LIST, ({ request }) =>
        new URL(request.url).searchParams.get("cursor") === "c1"
          ? json({ items: [deletedItem({ path: "two.md" })], nextCursor: null })
          : json({ items: [deletedItem({ path: "one.md" })], nextCursor: "c1" })
      ),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByRole("button", { name: "Restore two.md" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restore one.md" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(calls.filter((c) => c.url.includes("/deleted")).map((c) => c.url)).toEqual([
      `/v1/workspaces/${WS}/deleted`,
      `/v1/workspaces/${WS}/deleted?cursor=c1`,
    ]);
  });

  it("shows a refused list with its message and a way to try again", async () => {
    const refusal = envelopeResponse("forbidden", 403, { reason: "capability_too_low", required: "edit" });
    const expected = ((await refusal.clone().json()) as { message: string }).message;
    mount([http.get(LIST, () => refusal.clone())]);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(expected);
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("starts on Close, and Escape dismisses", async () => {
    const { onClose } = mount([http.get(LIST, () => json({ items: [], nextCursor: null }))]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Purge in Deleted files (issue #1708, specs/self-serve-purge-design.md §4.8)
// ---------------------------------------------------------------------------

describe("DeletedFilesDialog: no Purge", () => {
  async function row(path: string): Promise<HTMLElement> {
    return waitFor(() => {
      const el = document.querySelector(`[data-dm-deleted-file="${path}"]`);
      if (!(el instanceof HTMLElement)) throw new Error("row not rendered");
      return el;
    });
  }

  it("a row has History and Restore and no Purge, even when the list answers canPurge: true", async () => {
    const { calls } = mount([
      http.get(LIST, () =>
        json({
          items: [deletedItem(), deletedItem({ path: "img/photo.png", kind: "image" })],
          nextCursor: null,
          canPurge: true,
          purged: { count: 1, items: [{ path: "notes/x.md", purgedAt: "2026-11-25T12:00:00.000Z", purgedBy: { name: "Dana" }, versions: 3, state: "complete" }] },
        })
      ),
    ]);
    const doc = await row("specs/old.md");
    expect(within(doc).getAllByRole("button").map((b) => b.textContent)).toEqual(["History", "Restore"]);
    const image = await row("img/photo.png");
    expect(within(image).getAllByRole("button").map((b) => b.textContent)).toEqual(["Restore"]);
    expect(screen.queryByRole("button", { name: /Purge/ })).toBeNull();
    expect(document.querySelector("[data-dm-purged-files]")).toBeNull();
    expect(screen.queryByText(/purged/i)).toBeNull();
    expect(calls.filter((c) => c.url.includes("/purge"))).toHaveLength(0);
  });

  it("a row the host marks outside its history window is not listed", async () => {
    mount([
      http.get(LIST, () =>
        json({
          items: [{ ...deletedItem({ path: "old/ancient.md" }), outsideHistoryWindow: true }, deletedItem()],
          nextCursor: null,
          canPurge: true,
          historyWindowStart: "2026-08-24T00:00:00.000Z",
        })
      ),
    ]);
    await row("specs/old.md");
    expect(document.querySelector('[data-dm-deleted-file="old/ancient.md"]')).toBeNull();
  });

  it("a list holding only rows outside the window reads as empty", async () => {
    mount([
      http.get(LIST, () =>
        json({ items: [{ ...deletedItem({ path: "old/ancient.md" }), outsideHistoryWindow: true }], nextCursor: null })
      ),
    ]);
    expect(await screen.findByText(DELETED_EMPTY_COPY)).toBeTruthy();
  });
});
