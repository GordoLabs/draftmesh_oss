// @vitest-environment jsdom
//
// The shell's rename layer (issue #1734, specs/document-rename-design.md D5
// and D7): the open document's hold, flush and release, the old path made
// unsavable after a rename, the shell told, and the toast.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { JSX } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "msw";
import { useDocumentRename, RENAME_TOAST_MS, type DocumentRenameHost } from "../src/ui/document-rename-layer";
import type { DocumentDeleteGuard } from "../src/workspaces/doc-delete";
import { RENAME_UNSAVED_COPY } from "../src/workspaces/doc-rename";
import { docRead, envelopeResponse, json, requestOver } from "./doc-delete-fixtures";

const WS = "01WSRENAMELAYER000000000";
const DOC = `*/v1/workspaces/${WS}/docs/a.md`;
const RENAME = `*/v1/workspaces/${WS}/rename`;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Event = boolean | "flush" | "renamed" | "deleted";

function mount(
  handlers: Parameters<typeof requestOver>,
  over: { open?: boolean; flushOk?: boolean; noFlush?: boolean; unsaved?: boolean } = {}
) {
  const { request, calls } = requestOver(...handlers);
  const events: Event[] = [];
  const guard: { current: DocumentDeleteGuard | null } = {
    current: {
      hasUnsaved: () => over.unsaved === true,
      hold: (on) => events.push(on),
      markDeleted: () => events.push("deleted"),
      ...(over.noFlush === true
        ? {}
        : {
            flush: async () => {
              events.push("flush");
              return over.flushOk !== false;
            },
            markRenamed: () => events.push("renamed"),
          }),
    },
  };
  const onRenamed = vi.fn();
  const host: DocumentRenameHost = {
    request,
    openDoc: over.open === true ? { ws: WS, path: "a.md" } : null,
    guard,
    foldersOf: () => ["specs"],
    onRenamed,
  };
  function Shell(): JSX.Element {
    const rename = useDocumentRename(host);
    return (
      <div>
        <button type="button" onClick={() => rename.requestRename(WS, "a.md")}>
          ask rename
        </button>
        <button type="button" onClick={() => rename.requestMove(WS, "a.md")}>
          ask move
        </button>
        {rename.layer}
      </div>
    );
  }
  render(<Shell />);
  return { calls, events, onRenamed };
}

const input = () => screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;

function submit(name: string): void {
  fireEvent.change(input(), { target: { value: name } });
  fireEvent.click(screen.getByRole("button", { name: "Rename" }));
}

describe("useDocumentRename", () => {
  it("renames a document that is not open: holds nothing, tells the shell, toasts", async () => {
    const { events, onRenamed, calls } = mount([
      http.get(DOC, () => docRead({ versionId: "v7" })),
      http.post(RENAME, () => json({ versionId: "v8", updated: ["b.md", "c.md"], skipped: [] })),
    ]);
    fireEvent.click(screen.getByText("ask rename"));
    submit("roadmap");
    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith(WS, "a.md", "roadmap.md", false));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(events).toEqual([]);
    const toast = document.querySelector("[data-dm-rename-toast]") as HTMLElement;
    expect(toast.getAttribute("role")).toBe("status");
    expect(toast.textContent).toContain("Renamed a.md to roadmap.md. Links in 2 documents were updated.");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(JSON.parse(calls.find((c) => c.method === "POST")!.body!)).toEqual({
      from: "a.md",
      to: "roadmap.md",
      baseVersionId: "v7",
    });
  });

  it("the open document: held on ask, flushed before the base read, the old path made unsavable after", async () => {
    const order: string[] = [];
    const { events, onRenamed } = mount(
      [
        http.get(DOC, () => {
          order.push("read");
          return docRead();
        }),
        http.post(RENAME, () => json({ versionId: "v8", updated: [], skipped: [] })),
      ],
      { open: true }
    );
    fireEvent.click(screen.getByText("ask rename"));
    expect(events).toEqual([true]);
    submit("roadmap");
    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith(WS, "a.md", "roadmap.md", true));
    // Held again before the flush; the flush before the read; never released.
    expect(events).toEqual([true, true, "flush", "renamed"]);
    expect(order).toEqual(["read"]);
    expect(document.querySelector("[data-dm-rename-toast]")?.textContent).toContain("Renamed a.md to roadmap.md.");
  });

  it("Cancel releases the hold and sends nothing", () => {
    const { events, calls, onRenamed } = mount([], { open: true });
    fireEvent.click(screen.getByText("ask rename"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(events).toEqual([true, false]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls).toEqual([]);
    expect(onRenamed).not.toHaveBeenCalled();
  });

  it("a refusal releases the hold and keeps the dialog open", async () => {
    const { events, onRenamed } = mount(
      [http.get(DOC, () => docRead()), http.post(RENAME, () => envelopeResponse("bad_request", 400))],
      { open: true }
    );
    fireEvent.click(screen.getByText("ask rename"));
    submit("roadmap");
    await screen.findByRole("alert");
    expect(events).toEqual([true, true, "flush", false]);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(onRenamed).not.toHaveBeenCalled();
  });

  it("a failed flush sends nothing, says so, and releases the hold", async () => {
    const { events, calls } = mount([], { open: true, flushOk: false });
    fireEvent.click(screen.getByText("ask rename"));
    submit("roadmap");
    expect((await screen.findByRole("alert")).textContent).toBe(RENAME_UNSAVED_COPY);
    expect(events).toEqual([true, true, "flush", false]);
    expect(calls).toEqual([]);
  });

  it("a guard without flush refuses while it holds unsaved edits, and falls back to markDeleted", async () => {
    const refused = mount([], { open: true, noFlush: true, unsaved: true });
    fireEvent.click(screen.getByText("ask rename"));
    submit("roadmap");
    expect((await screen.findByRole("alert")).textContent).toBe(RENAME_UNSAVED_COPY);
    expect(refused.calls).toEqual([]);
    cleanup();

    const { events, onRenamed } = mount(
      [http.get(DOC, () => docRead()), http.post(RENAME, () => json({ versionId: "v8", updated: [], skipped: [] }))],
      { open: true, noFlush: true }
    );
    fireEvent.click(screen.getByText("ask rename"));
    submit("roadmap");
    await waitFor(() => expect(onRenamed).toHaveBeenCalled());
    expect(events).toEqual([true, true, "deleted"]);
  });

  it("the toast leaves on its own", async () => {
    mount([
      http.get(DOC, () => docRead()),
      http.post(RENAME, () => json({ versionId: "v8", updated: [], skipped: [] })),
    ]);
    fireEvent.click(screen.getByText("ask rename"));
    submit("roadmap");
    await waitFor(() => expect(document.querySelector("[data-dm-rename-toast]")).not.toBeNull());
    vi.useFakeTimers();
    // Re-arm the toast clock under fake timers by hovering in and out.
    const toast = document.querySelector("[data-dm-rename-toast]") as HTMLElement;
    fireEvent.mouseEnter(toast);
    fireEvent.mouseLeave(toast);
    act(() => {
      vi.advanceTimersByTime(RENAME_TOAST_MS + 50);
    });
    expect(document.querySelector("[data-dm-rename-toast]")).toBeNull();
  });

  it("moves the open document to the chosen folder, and Undo moves it back", async () => {
    const { events, calls, onRenamed } = mount(
      [
        http.get(DOC, () => docRead({ versionId: "v7" })),
        http.get("*/v1/workspaces/:ws/docs/specs/a.md", () => docRead({ versionId: "v8" })),
        http.post(RENAME, () => json({ versionId: "v8", updated: ["b.md"], skipped: [] })),
      ],
      { open: true }
    );
    fireEvent.click(screen.getByText("ask move"));
    // Asking holds nothing: the move itself does, once a folder is chosen.
    expect(events).toEqual([]);
    fireEvent.change(screen.getByRole("combobox", { name: "Folder" }), { target: { value: "specs" } });
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith(WS, "a.md", "specs/a.md", true));
    expect(events).toEqual([true, "flush", "renamed"]);
    const toast = (): string => document.querySelector("[data-dm-rename-toast]")?.textContent ?? "";
    await waitFor(() => expect(toast()).toContain("Moved a.md to specs. Links in 1 document were updated."));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(toast()).toContain("Moved a.md to the top level."));
    expect(onRenamed).toHaveBeenLastCalledWith(WS, "specs/a.md", "a.md", false);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("a refused move releases the hold and says why", async () => {
    const { events, onRenamed } = mount(
      [http.get(DOC, () => docRead()), http.post(RENAME, () => envelopeResponse("bad_request", 400))],
      { open: true }
    );
    fireEvent.click(screen.getByText("ask move"));
    fireEvent.change(screen.getByRole("combobox", { name: "Folder" }), { target: { value: "specs" } });
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(document.querySelector("[data-dm-rename-toast]")?.getAttribute("role")).toBe("alert"));
    expect(events).toEqual([true, "flush", false]);
    expect(onRenamed).not.toHaveBeenCalled();
  });
});
