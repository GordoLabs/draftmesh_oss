// @vitest-environment jsdom
//
// The delete confirmation (issue #1648, spec §7), on mswFetch with exact
// paths: the fresh read on open, the spec's copy, the DELETE it sends, each
// refusal's sentence, and the dialog's focus and labelling.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "msw";
import { DeleteDocumentDialog } from "../src/ui/delete-document-dialog";
import {
  CANT_REACH_COPY,
  DELETE_CONFIRM_LEAVES,
  DELETE_STALE_COPY,
  DELETE_UNSAVED_COPY,
} from "../src/workspaces/doc-delete";
import { docRead, envelopeResponse, json, requestOver } from "./doc-delete-fixtures";
import { marker } from "./helpers";

const WS = "01WSDELDIALOG00000000000";
const DOC = `*/v1/workspaces/${WS}/docs/notes/pricing-notes.md`;
const PATH = "notes/pricing-notes.md";

afterEach(() => cleanup());

function mount(handlers: Parameters<typeof requestOver>, unsaved = false) {
  const { request, calls } = requestOver(...handlers);
  const onDeleted = vi.fn();
  const onClose = vi.fn();
  render(
    <DeleteDocumentDialog ws={WS} path={PATH} request={request} unsaved={unsaved} onDeleted={onDeleted} onClose={onClose} />
  );
  return { calls, onDeleted, onClose };
}

const deletes = (calls: { method: string; url: string }[]) => calls.filter((c) => c.method === "DELETE");

describe("DeleteDocumentDialog", () => {
  it("is a labelled modal dialog that starts on Cancel and says what a delete does", async () => {
    mount([
      http.get(DOC, () =>
        docRead({
          markers: [
            marker({ id: "c1", type: "comment" }),
            marker({ id: "c2", type: "comment" }),
            marker({ id: "c3", type: "comment" }),
            marker({ id: "r1", type: "approval_request" }),
          ],
        })
      ),
    ]);
    const dialog = screen.getByRole("dialog", { name: 'Delete "pricing-notes.md"?' });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText(DELETE_CONFIRM_LEAVES);
    expect(screen.getByText("3 open comments and 1 sign-off request on it leave people's inboxes.")).toBeTruthy();
    expect(dialog.textContent).toContain(
      "Its history is kept. Anyone who can edit this workspace can bring it back from Deleted files."
    );
    expect(dialog.querySelector("[data-dm-delete-unsaved]")).toBeNull();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("omits the inbox line when nothing is open on the document", async () => {
    mount([http.get(DOC, () => docRead({ markers: [marker({ id: "c1", type: "comment", status: "resolved" })] }))]);
    await screen.findByText(DELETE_CONFIRM_LEAVES);
    expect(document.querySelector("[data-dm-delete-counts]")).toBeNull();
  });

  it("deletes against the version it just read, and reports the result", async () => {
    const { calls, onDeleted, onClose } = mount([
      http.get(DOC, () => docRead({ versionId: "v7" })),
      http.delete(DOC, () => json({ versionId: "v8", path: PATH, lastVersionId: "v7" })),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith({ versionId: "v8", path: PATH, lastVersionId: "v7" }));
    expect(deletes(calls)).toEqual([
      { method: "DELETE", url: `/v1/workspaces/${WS}/docs/notes/pricing-notes.md?baseVersionId=v7` },
    ]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("says the unsaved edits go when the open document holds some", async () => {
    mount([http.get(DOC, () => docRead())], true);
    expect(await screen.findByText(DELETE_UNSAVED_COPY)).toBeTruthy();
  });

  it("offers no Delete when the fresh read cannot reach the host, and sends none", async () => {
    const { calls } = mount([http.get(DOC, () => Response.error())]);
    expect((await screen.findByRole("alert")).textContent).toBe(CANT_REACH_COPY);
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(deletes(calls)).toEqual([]);
  });

  it("on a 412 says the document changed, keeps the dialog and retires Delete", async () => {
    const { calls, onDeleted } = mount([
      http.get(DOC, () => docRead({ versionId: "v7" })),
      http.delete(DOC, () => envelopeResponse("precondition_failed", 412, { staleReason: "document_moved" })),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect((await screen.findByRole("alert")).textContent).toBe(DELETE_STALE_COPY);
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(deletes(calls)).toHaveLength(1);
  });

  it("shows a document-only editor the host's own sentence", async () => {
    const detail = "Deleting needs Edit on the whole workspace. You can edit this document only.";
    mount([
      http.get(DOC, () => docRead()),
      http.delete(DOC, () => envelopeResponse("forbidden", 403, { reason: "workspace_edit_required", detail })),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect((await screen.findByRole("alert")).textContent).toBe(detail);
    // Not a stale base: the same confirmation may be tried again.
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it.each([
    ["a reviewer seat", "forbidden", 403, { reason: "reviewer_seat_ceiling" }],
    ["a caller below Edit", "forbidden", 403, { reason: "capability_too_low", required: "edit" }],
    ["a document deleted meanwhile", "not_found", 404, {}],
  ] as const)("shows %s the refusal's contract message", async (_who, code, status, extra) => {
    const refusal = envelopeResponse(code, status, extra);
    const expected = ((await refusal.clone().json()) as { message: string }).message;
    mount([http.get(DOC, () => docRead()), http.delete(DOC, () => refusal.clone())]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect((await screen.findByRole("alert")).textContent).toBe(expected);
  });

  it("Escape and Cancel dismiss without deleting; Tab stays inside", async () => {
    const { calls, onClose } = mount([http.get(DOC, () => docRead())]);
    const del = await screen.findByRole("button", { name: "Delete" });
    del.focus();
    fireEvent.keyDown(del, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(deletes(calls)).toEqual([]);
  });
});
