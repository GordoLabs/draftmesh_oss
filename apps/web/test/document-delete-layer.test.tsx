// @vitest-environment jsdom
//
// The desktop shell's delete layer (issue #1648, spec §7; unit U6): what the
// shell is told after each act, the toast and its Undo, and the rule for a
// document with unsaved edits — saves are HELD from the moment its delete is
// asked for, released on Cancel, and never released once the delete lands.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "msw";
import type { JSX } from "react";
import { useDocumentDelete, type DocumentDeleteHost } from "../src/ui/document-delete-layer";
import {
  DELETE_STALE_COPY,
  DELETE_UNSAVED_COPY,
  RESTORE_EXISTS_COPY,
  type DeletedFilesAuthority,
  type DocumentDeleteGuard,
} from "../src/workspaces/doc-delete";
import {
  deletedItem,
  docRead,
  envelopeResponse,
  json,
  requestOver,
} from "./doc-delete-fixtures";

const WS = "01WSDELLAYER000000000000";
const DOC_URL = `*/v1/workspaces/${WS}/docs/a.md`;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

interface Harness {
  calls: { method: string; url: string }[];
  onDeleted: ReturnType<typeof vi.fn>;
  onRestored: ReturnType<typeof vi.fn>;
  onOpenDeletedDoc: ReturnType<typeof vi.fn>;
  /** Every guard call, in order: hold(true) / hold(false) / markDeleted. */
  holds: Array<boolean | "deleted">;
}

function mount(
  handlers: Parameters<typeof requestOver>,
  over: { openDoc?: { ws: string; path: string } | null; unsaved?: boolean; authority?: DeletedFilesAuthority } = {}
): Harness {
  const { request, calls } = requestOver(...handlers);
  const holds: Harness["holds"] = [];
  const guard: { current: DocumentDeleteGuard | null } = {
    current: {
      hasUnsaved: () => over.unsaved === true,
      hold: (on) => holds.push(on),
      markDeleted: () => holds.push("deleted"),
    },
  };
  const onDeleted = vi.fn();
  const onRestored = vi.fn();
  const onOpenDeletedDoc = vi.fn();
  const host: DocumentDeleteHost = {
    request,
    ws: WS,
    authority: over.authority === undefined ? "restore" : over.authority,
    openDoc: over.openDoc ?? null,
    guard,
    onDeleted,
    onRestored,
    onOpenDeletedDoc,
  };
  function Shell(): JSX.Element {
    const del = useDocumentDelete(host);
    return (
      <div>
        <p data-testid="offered">{String(del.offered)}</p>
        <p data-testid="list-offered">{String(del.listOffered)}</p>
        <button type="button" onClick={() => del.requestDelete(WS, "a.md")}>
          ask delete
        </button>
        <button type="button" onClick={del.openDeletedFiles}>
          open deleted
        </button>
        {del.layer}
      </div>
    );
  }
  render(<Shell />);
  return { calls, onDeleted, onRestored, onOpenDeletedDoc, holds };
}

describe("useDocumentDelete", () => {
  it("offers nothing and requests nothing where the listing carries no deletedFiles", () => {
    const { calls } = mount([], { authority: null });
    expect(screen.getByTestId("offered").textContent).toBe("false");
    expect(screen.getByTestId("list-offered").textContent).toBe("false");
    fireEvent.click(screen.getByText("open deleted"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("closes Deleted files and withdraws Undo the moment the listing stops offering deleted files", async () => {
    const { request } = requestOver(
      http.get(`*/v1/workspaces/${WS}/deleted`, () => json({ items: [deletedItem({ path: "specs/old.md" })], nextCursor: null }))
    );
    function Shell(props: { authority: DeletedFilesAuthority }): JSX.Element {
      const del = useDocumentDelete({
        request,
        ws: WS,
        authority: props.authority,
        openDoc: null,
        guard: { current: null },
        onDeleted: () => {},
        onRestored: () => {},
        onOpenDeletedDoc: () => {},
      });
      return (
        <div>
          <p data-testid="list-offered">{String(del.listOffered)}</p>
          <button type="button" onClick={del.openDeletedFiles}>
            open deleted
          </button>
          {del.layer}
        </div>
      );
    }
    const view = render(<Shell authority="restore" />);
    fireEvent.click(screen.getByText("open deleted"));
    expect(await screen.findByRole("button", { name: "Restore old.md" })).toBeTruthy();
    view.rerender(<Shell authority={null} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("list-offered").textContent).toBe("false");
    fireEvent.click(screen.getByText("open deleted"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an auditor is offered the Deleted files list, without Restore and without Delete", async () => {
    const { calls } = mount(
      [http.get(`*/v1/workspaces/${WS}/deleted`, () => json({ items: [deletedItem({ path: "specs/old.md" })], nextCursor: null }))],
      { authority: "view" }
    );
    expect(screen.getByTestId("offered").textContent).toBe("false");
    expect(screen.getByTestId("list-offered").textContent).toBe("true");
    fireEvent.click(screen.getByText("open deleted"));
    expect(await screen.findByRole("button", { name: "History of old.md" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Restore/ })).toBeNull();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("deletes a document that is not open: tells the shell, toasts with Undo, holds nothing", async () => {
    const { onDeleted, holds } = mount([
      http.get(DOC_URL, () => docRead({ versionId: "v7" })),
      http.delete(DOC_URL, () => json({ versionId: "v8", path: "a.md", lastVersionId: "v7" })),
    ]);
    expect(screen.getByTestId("offered").textContent).toBe("true");
    fireEvent.click(screen.getByText("ask delete"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(WS, "a.md", false));
    // Focus is on Undo, not lost to <body> with the confirmed dialog. It moves in a
    // passive effect after the toast commits, so wait for it rather than racing it.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Undo" })));
    expect(screen.queryByRole("dialog")).toBeNull();
    const toast = document.querySelector("[data-dm-delete-toast]") as HTMLElement;
    expect(toast.getAttribute("role")).toBe("status");
    expect(toast.textContent).toContain("Deleted a.md.");
    expect(holds).toEqual([]);
  });

  it("Undo restores, tells the shell to open it, and says so", async () => {
    const { calls, onRestored } = mount([
      http.get(DOC_URL, () => docRead()),
      http.delete(DOC_URL, () => json({ versionId: "v8", path: "a.md", lastVersionId: "v7" })),
      http.post(`*/v1/workspaces/${WS}/docs/a.md/restore`, () => json({ versionId: "v9", path: "a.md", restoredFrom: "v7" })),
    ]);
    fireEvent.click(screen.getByText("ask delete"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    // It was not the open document when deleted, so Undo does not open it.
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith(WS, "a.md", false));
    expect(calls.filter((c) => c.method === "POST")).toEqual([
      { method: "POST", url: `/v1/workspaces/${WS}/docs/a.md/restore` },
    ]);
    expect(document.querySelector("[data-dm-delete-toast]")?.textContent).toContain("Restored a.md.");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("a refused Undo says why, as an alert that stays", async () => {
    const { onRestored } = mount([
      http.get(DOC_URL, () => docRead()),
      http.delete(DOC_URL, () => json({ versionId: "v8", path: "a.md", lastVersionId: "v7" })),
      http.post(`*/v1/workspaces/${WS}/docs/a.md/restore`, () => envelopeResponse("already_exists", 409)),
    ]);
    fireEvent.click(screen.getByText("ask delete"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(RESTORE_EXISTS_COPY);
    expect(onRestored).not.toHaveBeenCalled();
  });

  it("the toast leaves ten seconds after it is left alone: focus and hover stop the clock", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mount([
      http.get(DOC_URL, () => docRead()),
      http.delete(DOC_URL, () => json({ versionId: "v8", path: "a.md", lastVersionId: "v7" })),
    ]);
    fireEvent.click(screen.getByText("ask delete"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const undo = await screen.findByRole("button", { name: "Undo" });
    // Focus arrived on Undo: the clock is stopped for as long as it stays.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    // Focus leaves, the pointer arrives: still stopped.
    const toast = document.querySelector("[data-dm-delete-toast]") as HTMLElement;
    act(() => {
      fireEvent.mouseEnter(toast);
      undo.blur();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(document.querySelector("[data-dm-delete-toast]")).not.toBeNull();
    // Left alone: ten seconds, and not before.
    act(() => {
      fireEvent.mouseLeave(toast);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(document.querySelector("[data-dm-delete-toast]")).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(document.querySelector("[data-dm-delete-toast]")).toBeNull();
  });

  it("Dismiss retires the toast at once", async () => {
    mount([
      http.get(DOC_URL, () => docRead()),
      http.delete(DOC_URL, () => json({ versionId: "v8", path: "a.md", lastVersionId: "v7" })),
    ]);
    fireEvent.click(screen.getByText("ask delete"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(document.querySelector("[data-dm-delete-toast]")).toBeNull();
  });

  it("holds the open document's saves while its delete is decided, and releases them on Cancel", async () => {
    const { holds, onDeleted, calls } = mount([http.get(DOC_URL, () => docRead())], {
      openDoc: { ws: WS, path: "a.md" },
      unsaved: true,
    });
    fireEvent.click(screen.getByText("ask delete"));
    expect(holds).toEqual([true]);
    expect(await screen.findByText(DELETE_UNSAVED_COPY)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(holds).toEqual([true, false]);
    expect(onDeleted).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("never releases the hold once the open document is deleted, and sends no save", async () => {
    const { holds, onDeleted, calls } = mount(
      [
        http.get(DOC_URL, () => docRead({ versionId: "v7" })),
        http.delete(DOC_URL, () => json({ versionId: "v8", path: "a.md", lastVersionId: "v7" })),
      ],
      { openDoc: { ws: WS, path: "a.md" }, unsaved: true }
    );
    fireEvent.click(screen.getByText("ask delete"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(WS, "a.md", true));
    // Held while deciding, then made final; never released.
    expect(holds).toEqual([true, "deleted"]);
    expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
  });

  it("Undo re-opens a document that was open when it was deleted", async () => {
    const { onRestored } = mount(
      [
        http.get(DOC_URL, () => docRead()),
        http.delete(DOC_URL, () => json({ versionId: "v8", path: "a.md", lastVersionId: "v7" })),
        http.post(`*/v1/workspaces/${WS}/docs/a.md/restore`, () => json({ versionId: "v9", path: "a.md", restoredFrom: "v7" })),
      ],
      { openDoc: { ws: WS, path: "a.md" } }
    );
    fireEvent.click(screen.getByText("ask delete"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith(WS, "a.md", true));
  });

  it("a refused delete keeps the hold while the dialog is open, and Cancel releases it", async () => {
    const { holds, onDeleted } = mount(
      [
        http.get(DOC_URL, () => docRead()),
        http.delete(DOC_URL, () => envelopeResponse("precondition_failed", 412, { staleReason: "document_moved" })),
      ],
      { openDoc: { ws: WS, path: "a.md" }, unsaved: true }
    );
    fireEvent.click(screen.getByText("ask delete"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(await screen.findByText(DELETE_STALE_COPY)).toBeTruthy();
    expect(holds).toEqual([true]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(holds).toEqual([true, false]);
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("Deleted files: restoring a document closes the list and opens it; History opens its page", async () => {
    const { onRestored, onOpenDeletedDoc } = mount([
      http.get(`*/v1/workspaces/${WS}/deleted`, () =>
        json({ items: [deletedItem({ path: "specs/old.md" }), deletedItem({ path: "specs/other.md" })], nextCursor: null })
      ),
      http.post(`*/v1/workspaces/${WS}/docs/specs/old.md/restore`, () =>
        json({ versionId: "v9", path: "specs/old.md", restoredFrom: "v7" })
      ),
    ]);
    fireEvent.click(screen.getByText("open deleted"));
    fireEvent.click(await screen.findByRole("button", { name: "Restore old.md" }));
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith(WS, "specs/old.md", true));
    expect(screen.queryByRole("dialog", { name: "Deleted files" })).toBeNull();
    expect(document.querySelector("[data-dm-delete-toast]")?.textContent).toContain("Restored old.md.");

    fireEvent.click(screen.getByText("open deleted"));
    fireEvent.click(await screen.findByRole("button", { name: "History of other.md" }));
    expect(onOpenDeletedDoc).toHaveBeenCalledWith(WS, "specs/other.md");
    expect(screen.queryByRole("dialog", { name: "Deleted files" })).toBeNull();
  });

  it("Deleted files offers no Purge through the layer, even when the list answers canPurge: true", async () => {
    const { calls } = mount([
      http.get(`*/v1/workspaces/${WS}/deleted`, () => json({ items: [deletedItem()], nextCursor: null, canPurge: true })),
    ]);
    fireEvent.click(screen.getByText("open deleted"));
    expect(await screen.findByRole("button", { name: "Restore old.md" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Purge/ })).toBeNull();
    expect(calls.filter((c) => c.url.includes("/purge"))).toHaveLength(0);
  });
});
