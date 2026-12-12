// @vitest-environment jsdom
//
// The rename dialog (issue #1734, specs/document-rename-design.md §4): the
// prefilled, selected Name field, the spec's copy, when Rename is offered,
// the inline refusals, and the refused flush that sends nothing.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "msw";
import { RenameDocumentDialog } from "../src/ui/rename-document-dialog";
import {
  RENAME_EMPTY_COPY,
  RENAME_LINKS_COPY,
  RENAME_SHARES_COPY,
  RENAME_SLASH_COPY,
  RENAME_STALE_COPY,
  RENAME_UNSAVED_COPY,
} from "../src/workspaces/doc-rename";
import { docRead, envelopeResponse, json, requestOver } from "./doc-delete-fixtures";

const WS = "01WSRENAMEDIALOG00000000";
const DOC = `*/v1/workspaces/${WS}/docs/notes/plan.md`;
const RENAME = `*/v1/workspaces/${WS}/rename`;
const PATH = "notes/plan.md";

afterEach(() => cleanup());

function mount(handlers: Parameters<typeof requestOver>, beforeRename?: () => Promise<boolean>) {
  const { request, calls } = requestOver(...handlers);
  const onRenamed = vi.fn();
  const onRefused = vi.fn();
  const onClose = vi.fn();
  render(
    <RenameDocumentDialog
      ws={WS}
      path={PATH}
      request={request}
      {...(beforeRename !== undefined ? { beforeRename } : {})}
      onRenamed={onRenamed}
      onRefused={onRefused}
      onClose={onClose}
    />
  );
  return { calls, onRenamed, onRefused, onClose };
}

const input = () => screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
const renameButton = () => screen.getByRole("button", { name: "Rename" }) as HTMLButtonElement;

describe("RenameDocumentDialog", () => {
  it("is a labelled modal dialog, focused in the Name field with the stem selected, and reads nothing on open", () => {
    const { calls } = mount([]);
    const dialog = screen.getByRole("dialog", { name: 'Rename "plan.md"' });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(input().value).toBe("plan");
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe(0);
    expect(input().selectionEnd).toBe(4);
    expect(dialog.querySelector("[data-dm-rename-extension]")?.textContent).toBe(".md");
    expect(dialog.textContent).toContain(RENAME_LINKS_COPY);
    expect(dialog.textContent).toContain(RENAME_SHARES_COPY);
    expect(calls).toEqual([]);
  });

  it("Rename is disabled while the name is unchanged or invalid, with the inline sentence", () => {
    mount([]);
    expect(renameButton().disabled).toBe(true);
    fireEvent.change(input(), { target: { value: "plan.md" } });
    expect(renameButton().disabled).toBe(true);
    fireEvent.change(input(), { target: { value: "a/b" } });
    expect(renameButton().disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe(RENAME_SLASH_COPY);
    fireEvent.change(input(), { target: { value: "  " } });
    expect(screen.getByRole("alert").textContent).toBe(RENAME_EMPTY_COPY);
    fireEvent.change(input(), { target: { value: "roadmap" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(renameButton().disabled).toBe(false);
  });

  it("renames: reads a base after submit, sends the rename, and reports the new path", async () => {
    const { calls, onRenamed, onClose } = mount([
      http.get(DOC, () => docRead({ versionId: "v-head" })),
      http.post(RENAME, () => json({ versionId: "v-new", updated: ["a.md"], skipped: [] })),
    ]);
    fireEvent.change(input(), { target: { value: "roadmap.MD" } });
    fireEvent.click(renameButton());
    expect(screen.getByRole("button", { name: "Renaming…" })).toBeTruthy();
    await waitFor(() => expect(onRenamed).toHaveBeenCalledTimes(1));
    expect(onRenamed.mock.calls[0]![0]).toMatchObject({ to: "notes/roadmap.md", updated: ["a.md"] });
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    expect(JSON.parse(calls[1]!.body!)).toEqual({ from: PATH, to: "notes/roadmap.md", baseVersionId: "v-head" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a refusal shows inline and the dialog stays open", async () => {
    const { onRenamed, onRefused } = mount([
      http.get(DOC, () => docRead()),
      http.post(RENAME, () => envelopeResponse("bad_request", 400)),
    ]);
    fireEvent.change(input(), { target: { value: "roadmap" } });
    fireEvent.click(renameButton());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("A document named roadmap.md already exists here, or that name can't be used.");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(onRenamed).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(renameButton().disabled).toBe(false);
  });

  it("a second 412 says D6's sentence", async () => {
    const { calls } = mount([
      http.get(DOC, () => docRead()),
      http.post(RENAME, () => envelopeResponse("precondition_failed", 412)),
    ]);
    fireEvent.change(input(), { target: { value: "roadmap" } });
    fireEvent.click(renameButton());
    expect((await screen.findByRole("alert")).textContent).toBe(RENAME_STALE_COPY);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("a flush that fails says the latest changes aren't saved and sends nothing", async () => {
    const beforeRename = vi.fn(async () => false);
    const { calls, onRenamed, onRefused } = mount([], beforeRename);
    fireEvent.change(input(), { target: { value: "roadmap" } });
    fireEvent.click(renameButton());
    expect((await screen.findByRole("alert")).textContent).toBe(RENAME_UNSAVED_COPY);
    expect(beforeRename).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
    expect(onRenamed).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it("the flush runs before the base read", async () => {
    const order: string[] = [];
    const { request } = requestOver(
      http.get(DOC, () => {
        order.push("read");
        return docRead();
      }),
      http.post(RENAME, () => json({ versionId: "v-new", updated: [], skipped: [] }))
    );
    const onRenamed = vi.fn();
    render(
      <RenameDocumentDialog
        ws={WS}
        path={PATH}
        request={request}
        beforeRename={async () => {
          order.push("flush");
          return true;
        }}
        onRenamed={onRenamed}
        onClose={() => {}}
      />
    );
    fireEvent.change(input(), { target: { value: "roadmap" } });
    fireEvent.click(renameButton());
    await waitFor(() => expect(onRenamed).toHaveBeenCalled());
    expect(order).toEqual(["flush", "read"]);
  });

  it("Cancel closes without sending", () => {
    const { calls, onClose } = mount([]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });
});
