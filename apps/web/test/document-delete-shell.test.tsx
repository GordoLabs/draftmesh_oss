// @vitest-environment jsdom
//
// Document delete in the desktop shell (issue #1648, spec §7; unit U6),
// through the real App on mswFetch with exact paths.
//
// DARK FIRST. What is offered comes from the workspace listing the shell
// already fetches: a row's `deletedFiles`. A host with
// DRAFTMESH_DOCUMENT_DELETE off never sends it, and neither does a host with
// it on to a caller outside the deleted-file set. Against such a row the
// shell must be exactly what it was: no Delete row in the tree or the document
// menu, no Deleted files control, and none of the three routes (nor the
// deleted-page History read) requested. Nothing is remembered in the browser,
// so the same holds for the next account on it and after the switch goes off.
//
// Then the same journeys for a caller who may delete and restore, for an
// auditor (reads, restores nothing), and — with REAL typed edits in the real
// DocumentView — the rule that a document being deleted, or deleted, is never
// saved.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "msw";
import type { RequestHandler } from "msw";
import type { DocListItem, WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore } from "../src/connection/connection-store";
import { DELETE_STALE_COPY, DELETE_UNSAVED_COPY, DELETED_UNSAVED_KEPT_COPY } from "../src/workspaces/doc-delete";
import { TOKEN, stubProvider, infoResponse, workspacesResponse, docsPageResponse, docSaveResponse, wsSummary } from "./helpers";
import { mswFetch } from "./msw-fetch";
import { docRead, envelopeResponse, json } from "./doc-delete-fixtures";
import { getCmView } from "./cm-test-utils";
import { ensureCodeView, forgetCodeView } from "./pm-test-utils";

const opened: Array<[string, string]> = [];

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.history.pushState(null, "", "/");
  for (const [ws, path] of opened.splice(0)) forgetCodeView(ws, [path]);
});

function makeWs(tag: string, deletedFiles?: "restore" | "view"): WorkspaceSummary {
  return wsSummary({
    ws: `01WSDELSHELL${tag.padEnd(12, "0").slice(0, 12).toUpperCase()}`,
    path: `/Users/dana/${tag}`,
    ...(deletedFiles !== undefined ? { deletedFiles } : {}),
  });
}

interface Recorded {
  method: string;
  path: string;
  search: string;
  body: string;
}

async function boot(
  ws: WorkspaceSummary | (() => WorkspaceSummary),
  listing: () => DocListItem[],
  handlers: RequestHandler[],
  address: string
): Promise<{ recorded: Recorded[]; listCalls: () => number }> {
  const row = typeof ws === "function" ? ws : () => ws;
  let listCalls = 0;
  const routes = mswFetch(
    ...handlers,
    http.get(`*/v1/workspaces/${row().ws}/docs`, () => {
      listCalls += 1;
      return docsPageResponse(listing(), null);
    }),
    http.get("*/v1/workspaces", () => workspacesResponse([row()])),
    http.get("*/v1/info", () => infoResponse())
  );
  const recorded: Recorded[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const method = (init?.method ?? request.method).toUpperCase();
    recorded.push({
      method,
      path: url.pathname,
      search: url.search,
      body: method === "PUT" ? String(init?.body ?? "") : "",
    });
    return routes(input, init);
  };
  window.history.pushState(null, "", address);
  const store = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  return { recorded, listCalls: () => listCalls };
}

/** The requests document delete adds: the three routes, and the page's History read. */
function deleteTraffic(recorded: Recorded[], ws: string): Recorded[] {
  return recorded.filter(
    (r) =>
      r.method === "DELETE" ||
      r.path === `/v1/workspaces/${ws}/deleted` ||
      r.path.endsWith("/restore") ||
      (r.path.endsWith("/history") && r.search.includes("pageSize=1"))
  );
}

async function openFromTree(ws: string, name: string): Promise<HTMLElement> {
  opened.push([ws, name]);
  const tree = await screen.findByRole("tree", { name: "Files" });
  fireEvent.click(await within(tree).findByText(name));
  // The document view is a lazy chunk: the first open in a file pays its import.
  await waitFor(
    () => {
      if (document.querySelector("[data-dm-overflow-trigger]") === null) throw new Error("document not open yet");
    },
    { timeout: 10_000 }
  );
  return tree;
}

function openRowMenu(path: string): HTMLElement {
  const button = document.querySelector<HTMLElement>(`[data-dm-row-menu="${path}"]`);
  if (button === null) throw new Error(`no row menu for ${path}`);
  act(() => {
    fireEvent.click(button);
  });
  return screen.getByRole("menu", { name: /^Actions for/ });
}

function openDocumentMenu(): HTMLElement {
  const trigger = document.querySelector<HTMLElement>("[data-dm-overflow-trigger]");
  if (trigger === null) throw new Error("no document menu");
  act(() => {
    fireEvent.click(trigger);
  });
  return screen.getByRole("menu", { name: "Document actions" });
}

const A_AND_B = (): DocListItem[] => [{ path: "a.md", byteSize: 8 }, { path: "b.md", byteSize: 8 }];
const DELETED_BLOCK = { versionId: "v8", at: "2026-11-21T22:14:03.000Z", by: { name: "Dana Whitfield" }, lastVersionId: "v7" };

function expectNoDeleteControls(): void {
  expect(document.querySelector('[data-testid="files-deleted-files"]')).toBeNull();
  const rowMenu = openRowMenu("a.md");
  expect(rowMenu.querySelector("[data-dm-delete-doc]")).toBeNull();
  expect(within(rowMenu).queryByText("Delete…")).toBeNull();
  act(() => {
    fireEvent.keyDown(rowMenu.querySelector('[role="menuitem"]') as HTMLElement, { key: "Escape" });
  });
  const docMenu = openDocumentMenu();
  expect(docMenu.querySelector('[data-dm-overflow-row="delete"]')).toBeNull();
  expect(within(docMenu).queryByText("Delete…")).toBeNull();
  act(() => {
    fireEvent.keyDown(docMenu, { key: "Escape" });
  });
  expect(screen.queryByText("Deleted files")).toBeNull();
}

describe("where the listing carries no deletedFiles (the switch off, or a caller outside the deleted-file set)", () => {
  it("offers no Delete and no Deleted files anywhere, and requests none of the delete routes", async () => {
    const ws = makeWs("off");
    const { recorded } = await boot(
      ws,
      A_AND_B,
      [http.get(`*/v1/workspaces/${ws.ws}/docs/a.md`, () => docRead({ content: "# A\n\nBody.\n" }))],
      `/?openWs=${ws.ws}`
    );
    await openFromTree(ws.ws, "a.md");
    expectNoDeleteControls();
    expect(document.querySelector("[data-dm-delete-toast]")).toBeNull();
    expect(deleteTraffic(recorded, ws.ws)).toEqual([]);
    // Nothing about it is kept in the browser for the next account or session.
    expect(Object.keys(window.localStorage).filter((k) => /delete/i.test(k))).toEqual([]);
  });

  it("a gone document keeps the moved-or-deleted state: no History probe, no deleted page", async () => {
    // Also account B on a browser account A (an admin) used a moment ago:
    // nothing A's session learned can reach B's.
    const ws = makeWs("offgone");
    const { recorded } = await boot(
      ws,
      () => [{ path: "a.md", byteSize: 8 }],
      [http.get(`*/v1/workspaces/${ws.ws}/docs/gone.md`, () => envelopeResponse("not_found", 404))],
      `/?openWs=${ws.ws}&doc=gone.md`
    );
    expect(await screen.findByText("This document was moved or deleted")).toBeTruthy();
    expect(screen.queryByText("This document was deleted")).toBeNull();
    expect(deleteTraffic(recorded, ws.ws)).toEqual([]);
  });
});

describe("a caller who may delete and restore (deletedFiles: restore)", () => {
  it("deletes the open document from the tree: confirms, sends one DELETE, lands on the workspace, offers Undo", async () => {
    const ws = makeWs("on", "restore");
    let docs = A_AND_B();
    let deleted = false;
    const { recorded, listCalls } = await boot(
      ws,
      () => docs,
      [
        http.get(`*/v1/workspaces/${ws.ws}/docs/a.md`, () =>
          deleted ? envelopeResponse("not_found", 404) : docRead({ content: "# A\n\nBody.\n", versionId: "v7", deleteAllowed: true })
        ),
        http.delete(`*/v1/workspaces/${ws.ws}/docs/a.md`, () => {
          deleted = true;
          docs = [{ path: "b.md", byteSize: 8 }];
          return json({ versionId: "v8", path: "a.md", lastVersionId: "v7" });
        }),
        http.post(`*/v1/workspaces/${ws.ws}/docs/a.md/restore`, () => {
          deleted = false;
          docs = A_AND_B();
          return json({ versionId: "v9", path: "a.md", restoredFrom: "v7" });
        }),
      ],
      `/?openWs=${ws.ws}`
    );
    // Offered from the listing alone, before any document is read.
    const deletedFiles = await screen.findByRole("button", { name: "Deleted files…" });
    expect(deletedFiles.getAttribute("data-testid")).toBe("files-deleted-files");

    const tree = await openFromTree(ws.ws, "a.md");
    const docMenu = openDocumentMenu();
    const docRows = Array.from(docMenu.querySelectorAll("[data-dm-overflow-row]"));
    expect(docRows[docRows.length - 1]?.getAttribute("data-dm-overflow-row")).toBe("delete");
    expect(docRows[docRows.length - 1]?.textContent).toBe("Delete…");
    act(() => {
      fireEvent.keyDown(docMenu, { key: "Escape" });
    });

    const listsBefore = listCalls();
    const rowMenu = openRowMenu("a.md");
    act(() => {
      fireEvent.click(rowMenu.querySelector('[data-dm-delete-doc="a.md"]') as HTMLElement);
    });
    const dialog = await screen.findByRole("dialog", { name: 'Delete "a.md"?' });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Delete" }));

    await waitFor(() => expect(recorded.filter((r) => r.method === "DELETE")).toHaveLength(1));
    expect(recorded.find((r) => r.method === "DELETE")).toMatchObject({
      path: `/v1/workspaces/${ws.ws}/docs/a.md`,
      search: "?baseVersionId=v7",
    });
    // The workspace landing page: the document view is gone, the tree re-listed.
    await waitFor(() => expect(document.querySelector("[data-dm-overflow-trigger]")).toBeNull());
    await waitFor(() => expect(within(tree).queryByText("a.md")).toBeNull());
    expect(listCalls()).toBeGreaterThan(listsBefore);
    expect(screen.queryByText("This document was moved or deleted")).toBeNull();
    const toast = document.querySelector("[data-dm-delete-toast]") as HTMLElement;
    expect(toast.textContent).toContain("Deleted a.md.");
    // Focus is on Undo, not on <body>.
    const undo = within(toast).getByRole("button", { name: "Undo" });
    await waitFor(() => expect(document.activeElement).toBe(undo));

    // Undo is a restore; it was the open document, so it opens again.
    fireEvent.click(undo);
    await waitFor(() => expect(recorded.filter((r) => r.method === "POST" && r.path.endsWith("/a.md/restore"))).toHaveLength(1));
    await waitFor(() => expect(within(tree).queryByText("a.md")).not.toBeNull());
    await waitFor(() => expect(document.querySelector("[data-dm-overflow-trigger]")).not.toBeNull());
    expect(document.querySelector("[data-dm-delete-toast]")?.textContent).toContain("Restored a.md.");
  });

  it("Undo of a document that was NOT open re-lists it and opens nothing", async () => {
    const ws = makeWs("undo", "restore");
    let docs = A_AND_B();
    const { recorded } = await boot(
      ws,
      () => docs,
      [
        http.get(`*/v1/workspaces/${ws.ws}/docs/b.md`, () => docRead({ versionId: "v3" })),
        http.delete(`*/v1/workspaces/${ws.ws}/docs/b.md`, () => {
          docs = [{ path: "a.md", byteSize: 8 }];
          return json({ versionId: "v4", path: "b.md", lastVersionId: "v3" });
        }),
        http.post(`*/v1/workspaces/${ws.ws}/docs/b.md/restore`, () => {
          docs = A_AND_B();
          return json({ versionId: "v5", path: "b.md", restoredFrom: "v3" });
        }),
      ],
      `/?openWs=${ws.ws}`
    );
    const tree = await screen.findByRole("tree", { name: "Files" });
    await within(tree).findByText("b.md");
    const rowMenu = openRowMenu("b.md");
    act(() => {
      fireEvent.click(rowMenu.querySelector('[data-dm-delete-doc="b.md"]') as HTMLElement);
    });
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(within(tree).queryByText("b.md")).not.toBeNull());
    expect(recorded.filter((r) => r.method === "POST" && r.path.endsWith("/b.md/restore"))).toHaveLength(1);
    // No document view was opened by the Undo.
    expect(document.querySelector("[data-dm-overflow-trigger]")).toBeNull();
  });

  it("opens Deleted files from the Files header and fetches the list only then", async () => {
    const ws = makeWs("list", "restore");
    const { recorded } = await boot(
      ws,
      () => [{ path: "a.md", byteSize: 8 }],
      [http.get(`*/v1/workspaces/${ws.ws}/deleted`, () => json({ items: [], nextCursor: null }))],
      `/?openWs=${ws.ws}`
    );
    const button = await screen.findByRole("button", { name: "Deleted files…" });
    expect(recorded.filter((r) => r.path.endsWith("/deleted"))).toEqual([]);
    fireEvent.click(button);
    expect(await screen.findByRole("dialog", { name: "Deleted files" })).toBeTruthy();
    expect(await screen.findByText("Nothing has been deleted from this workspace.")).toBeTruthy();
    expect(recorded.filter((r) => r.path.endsWith("/deleted"))).toHaveLength(1);
  });

  it("on a fresh browser, a deep link to a deleted document shows who deleted it, with Restore document", async () => {
    // Nothing is seeded: this session's only document read is a 404, and the
    // listing alone says this caller may read the workspace's deleted files.
    expect(window.localStorage.length).toBe(0);
    const ws = makeWs("deep", "restore");
    await boot(
      ws,
      () => [{ path: "a.md", byteSize: 8 }],
      [
        http.get(`*/v1/workspaces/${ws.ws}/docs/gone.md`, () => envelopeResponse("not_found", 404)),
        http.get(`*/v1/workspaces/${ws.ws}/docs/gone.md/history`, () =>
          json({ items: [], nextCursor: null, hasMore: false, deleted: DELETED_BLOCK })
        ),
      ],
      `/?openWs=${ws.ws}&doc=gone.md`
    );
    expect(await screen.findByText("This document was deleted")).toBeTruthy();
    expect(screen.getByText(/^Dana Whitfield deleted it on Nov 21/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restore document" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Version history" })).toBeTruthy();
    expect(screen.queryByText("This document was moved or deleted")).toBeNull();
  });
});

describe("after the host's switch goes off", () => {
  it("the next listing carries no field: no control renders and no delete route is called", async () => {
    // The same person, workspace and browser, before and after.
    const on = makeWs("flip", "restore");
    const first = await boot(
      on,
      A_AND_B,
      [http.get(`*/v1/workspaces/${on.ws}/docs/a.md`, () => docRead({ content: "# A\n\nBody.\n", deleteAllowed: true }))],
      `/?openWs=${on.ws}`
    );
    await openFromTree(on.ws, "a.md");
    expect(await screen.findByRole("button", { name: "Deleted files…" })).toBeTruthy();
    expect(openRowMenu("a.md").querySelector("[data-dm-delete-doc]")).not.toBeNull();
    expect(deleteTraffic(first.recorded, on.ws)).toEqual([]);
    cleanup();

    const off = makeWs("flip");
    expect(off.ws).toBe(on.ws);
    const second = await boot(
      off,
      A_AND_B,
      [http.get(`*/v1/workspaces/${off.ws}/docs/a.md`, () => docRead({ content: "# A\n\nBody.\n" }))],
      `/?openWs=${off.ws}`
    );
    await openFromTree(off.ws, "a.md");
    expectNoDeleteControls();
    expect(deleteTraffic(second.recorded, off.ws)).toEqual([]);
  });
});

describe("an auditor (deletedFiles: view)", () => {
  it("gets the Deleted files list without Restore, and no Delete anywhere", async () => {
    const ws = makeWs("audlist", "view");
    const { recorded } = await boot(
      ws,
      A_AND_B,
      [
        http.get(`*/v1/workspaces/${ws.ws}/docs/a.md`, () => docRead({ content: "# A\n\nBody.\n" })),
        http.get(`*/v1/workspaces/${ws.ws}/deleted`, () =>
          json({
            items: [
              { path: "specs/old.md", kind: "document", deletedAt: "2026-11-19T12:00:00.000Z", deletedBy: { name: "Dana Whitfield" }, deleteVersionId: "v8", lastVersionId: "v7", bytes: 3 },
            ],
            nextCursor: null,
          })
        ),
      ],
      `/?openWs=${ws.ws}`
    );
    await openFromTree(ws.ws, "a.md");
    const rowMenu = openRowMenu("a.md");
    expect(rowMenu.querySelector("[data-dm-delete-doc]")).toBeNull();
    act(() => {
      fireEvent.keyDown(rowMenu.querySelector('[role="menuitem"]') as HTMLElement, { key: "Escape" });
    });
    const docMenu = openDocumentMenu();
    expect(docMenu.querySelector('[data-dm-overflow-row="delete"]')).toBeNull();
    act(() => {
      fireEvent.keyDown(docMenu, { key: "Escape" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Deleted files…" }));
    const dialog = await screen.findByRole("dialog", { name: "Deleted files" });
    expect(await within(dialog).findByRole("button", { name: "History of old.md" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /Restore/ })).toBeNull();
    expect(recorded.filter((r) => r.method === "DELETE" || r.path.endsWith("/restore"))).toEqual([]);
  });

  it("gets a deleted document's page without Restore document", async () => {
    const ws = makeWs("audpage", "view");
    await boot(
      ws,
      () => [{ path: "a.md", byteSize: 8 }],
      [
        http.get(`*/v1/workspaces/${ws.ws}/docs/gone.md`, () => envelopeResponse("not_found", 404)),
        http.get(`*/v1/workspaces/${ws.ws}/docs/gone.md/history`, () =>
          json({ items: [], nextCursor: null, hasMore: false, deleted: DELETED_BLOCK })
        ),
      ],
      `/?openWs=${ws.ws}&doc=gone.md`
    );
    expect(await screen.findByText("This document was deleted")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Version history" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore document" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Real typed edits in the real DocumentView
// ---------------------------------------------------------------------------

const ORIGINAL = "# A\n\nBody.\n";
const EDITED = "# A\n\nBody, edited.\n";

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Type into the live CodeMirror buffer (Code is where it is the document). */
async function typeEdit(): Promise<void> {
  ensureCodeView();
  const view = getCmView();
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: EDITED } });
  });
}

function puts(recorded: Recorded[]): Array<{ content?: string; baseVersionId?: string }> {
  return recorded.filter((r) => r.method === "PUT").map((r) => JSON.parse(r.body) as { content?: string; baseVersionId?: string });
}

/** Long enough for every autosave clock (debounce, cloud floor, max-wait). */
const PAST_EVERY_AUTOSAVE = 10 * 60_000;

async function bootEditing(
  tag: string,
  handlers: (ws: WorkspaceSummary) => RequestHandler[]
): Promise<{ ws: WorkspaceSummary; recorded: Recorded[] }> {
  const ws = makeWs(tag, "restore");
  const { recorded } = await boot(ws, () => [{ path: "a.md", byteSize: 8 }], handlers(ws), `/?openWs=${ws.ws}`);
  await openFromTree(ws.ws, "a.md");
  vi.useFakeTimers();
  await typeEdit();
  return { ws, recorded };
}

function askDeleteFromDocumentMenu(): void {
  const menu = openDocumentMenu();
  act(() => {
    fireEvent.click(menu.querySelector('[data-dm-overflow-row="delete"]') as HTMLElement);
  });
}

describe("the open document's unsaved edits and its delete (real DocumentView, typed edits)", () => {
  it("holds the save while the confirmation is open; Cancel saves the edit afterwards", async () => {
    const { ws, recorded } = await bootEditing("holdcancel", (w) => [
      http.get(`*/v1/workspaces/${w.ws}/docs/a.md`, () => docRead({ content: ORIGINAL, versionId: "v7", deleteAllowed: true })),
      http.put(`*/v1/workspaces/${w.ws}/docs/a.md`, () => docSaveResponse("v8")),
    ]);
    askDeleteFromDocumentMenu();
    await advance(0);
    const dialog = screen.getByRole("dialog", { name: 'Delete "a.md"?' });
    expect(within(dialog).getByText(DELETE_UNSAVED_COPY)).toBeTruthy();
    // Every autosave clock runs out with the dialog open: nothing is sent.
    await advance(PAST_EVERY_AUTOSAVE);
    expect(puts(recorded)).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await advance(PAST_EVERY_AUTOSAVE);
    expect(puts(recorded)).toEqual([{ content: EDITED, baseVersionId: "v7" }]);
    expect(recorded.filter((r) => r.method === "DELETE")).toEqual([]);
    expect(ws.ws).toBeTruthy();
  });

  it("confirming sends the DELETE and no PUT, ever", async () => {
    let deleted = false;
    const { ws, recorded } = await bootEditing("holdconfirm", (w) => [
      http.get(`*/v1/workspaces/${w.ws}/docs/a.md`, () =>
        deleted ? envelopeResponse("not_found", 404) : docRead({ content: ORIGINAL, versionId: "v7", deleteAllowed: true })
      ),
      http.delete(`*/v1/workspaces/${w.ws}/docs/a.md`, () => {
        deleted = true;
        return json({ versionId: "v8", path: "a.md", lastVersionId: "v7" });
      }),
      http.put(`*/v1/workspaces/${w.ws}/docs/a.md`, () => docSaveResponse("v9")),
    ]);
    askDeleteFromDocumentMenu();
    await advance(0);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    await advance(0);
    await advance(PAST_EVERY_AUTOSAVE);
    expect(recorded.filter((r) => r.method === "DELETE")).toHaveLength(1);
    expect(recorded.find((r) => r.method === "DELETE")?.path).toBe(`/v1/workspaces/${ws.ws}/docs/a.md`);
    expect(puts(recorded)).toEqual([]);
    // A tab hidden or closed after the delete saves nothing either.
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new Event("beforeunload"));
    });
    await advance(PAST_EVERY_AUTOSAVE);
    expect(puts(recorded)).toEqual([]);
  });

  it.each([
    ["the document changed (412)", () => envelopeResponse("precondition_failed", 412, { staleReason: "document_moved" }), DELETE_STALE_COPY],
    [
      "the caller may not (403)",
      () => envelopeResponse("forbidden", 403, { reason: "workspace_edit_required", detail: "Deleting needs Edit on the whole workspace. You can edit this document only." }),
      "Deleting needs Edit on the whole workspace. You can edit this document only.",
    ],
    ["the host cannot be reached", () => Response.error(), "Can't reach DraftMesh right now"],
  ])("a delete that fails because %s leaves the edit intact, and it is saved once the dialog is closed", async (_why, refuse, sentence) => {
    const { recorded } = await bootEditing("holdfail", (w) => [
      http.get(`*/v1/workspaces/${w.ws}/docs/a.md`, () => docRead({ content: ORIGINAL, versionId: "v7", deleteAllowed: true })),
      http.delete(`*/v1/workspaces/${w.ws}/docs/a.md`, refuse),
      http.put(`*/v1/workspaces/${w.ws}/docs/a.md`, () => docSaveResponse("v8")),
    ]);
    askDeleteFromDocumentMenu();
    await advance(0);
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await advance(0);
    expect(within(dialog).getByText(sentence)).toBeTruthy();
    expect(puts(recorded)).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await advance(0);
    // The typed text is still the document on screen.
    expect(getCmView().state.doc.toString()).toBe(EDITED);
    await advance(PAST_EVERY_AUTOSAVE);
    expect(puts(recorded)).toEqual([{ content: EDITED, baseVersionId: "v7" }]);
  });

  it("closing the tab while the confirmation is open saves as if it were not: the edit is not silently dropped", async () => {
    const { recorded } = await bootEditing("holdunload", (w) => [
      http.get(`*/v1/workspaces/${w.ws}/docs/a.md`, () => docRead({ content: ORIGINAL, versionId: "v7", deleteAllowed: true })),
      http.put(`*/v1/workspaces/${w.ws}/docs/a.md`, () => docSaveResponse("v8")),
    ]);
    askDeleteFromDocumentMenu();
    await advance(0);
    expect(screen.getByRole("dialog", { name: 'Delete "a.md"?' })).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    });
    await advance(0);
    expect(puts(recorded)).toEqual([{ content: EDITED, baseVersionId: "v7" }]);
  });
});

describe("a stale tab saving a document someone else deleted (412 document_deleted)", () => {
  it("says the document was deleted, keeps the text in the editor, offers nothing that could re-create it, and Restore saves the text", async () => {
    let deleted = true;
    let reads = 0;
    const { ws, recorded } = await bootEditing("staletab", (w) => [
      http.get(`*/v1/workspaces/${w.ws}/docs/a.md`, () => {
        reads += 1;
        return deleted && reads > 1
          ? envelopeResponse("not_found", 404)
          : docRead({ content: ORIGINAL, versionId: "v7", deleteAllowed: true });
      }),
      http.put(`*/v1/workspaces/${w.ws}/docs/a.md`, () =>
        deleted
          ? envelopeResponse("precondition_failed", 412, { staleReason: "document_deleted", movedBy: { name: "Dana Whitfield" } })
          : docSaveResponse("v10")
      ),
      http.post(`*/v1/workspaces/${w.ws}/docs/a.md/restore`, () => {
        deleted = false;
        return json({ versionId: "v9", path: "a.md", restoredFrom: "v7" });
      }),
    ]);
    const readsAtEdit = reads;
    await advance(PAST_EVERY_AUTOSAVE);
    expect(puts(recorded)).toEqual([{ content: EDITED, baseVersionId: "v7" }]);

    const banner = document.querySelector("[data-dm-doc-deleted-editing]") as HTMLElement;
    expect(banner).not.toBeNull();
    expect(within(banner).getByText("This document was deleted")).toBeTruthy();
    expect(within(banner).getByText("Dana Whitfield deleted it. Its history is kept.")).toBeTruthy();
    expect(within(banner).getByText(DELETED_UNSAVED_KEPT_COPY)).toBeTruthy();
    // The unsaved text is still in the editor.
    expect(getCmView().state.doc.toString()).toBe(EDITED);
    // Not the generic stale banner: no latest-version fetch that can only 404,
    // no Retry that can never succeed, and no way to save over a deleted file.
    expect(reads).toBe(readsAtEdit);
    expect(screen.queryByText("Couldn't load the latest version.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save my version" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Compare and combine" })).toBeNull();
    // More edits and every save path stay shut while it is deleted.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true }));
    });
    await advance(PAST_EVERY_AUTOSAVE);
    expect(puts(recorded)).toHaveLength(1);

    // Closing the tab now would drop the kept text: it prompts, and saves nothing.
    const unload = new Event("beforeunload", { cancelable: true });
    await act(async () => {
      window.dispatchEvent(unload);
    });
    expect(unload.defaultPrevented).toBe(true);
    expect(puts(recorded)).toHaveLength(1);

    // Restore document: one POST, then the kept text is saved.
    fireEvent.click(within(banner).getByRole("button", { name: "Restore document" }));
    await advance(0);
    await advance(PAST_EVERY_AUTOSAVE);
    expect(recorded.filter((r) => r.method === "POST" && r.path === `/v1/workspaces/${ws.ws}/docs/a.md/restore`)).toHaveLength(1);
    expect(puts(recorded)).toEqual([
      { content: EDITED, baseVersionId: "v7" },
      { content: EDITED, baseVersionId: "v7" },
    ]);
    expect(document.querySelector("[data-dm-doc-deleted-editing]")).toBeNull();
    expect(getCmView().state.doc.toString()).toBe(EDITED);
  });
});
