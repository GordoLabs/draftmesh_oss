// @vitest-environment jsdom
//
// Document rename in the desktop shell (issue #1734, spec D3, D4, D7; unit
// U2), through the real App on mswFetch with exact paths.
//
// D3: "Rename…" is offered only to a caller with whole-workspace Edit
// (`callerCanEdit`): absent, never disabled, in the tree row menu and the
// document's ⋯ menu for anyone else, and the rename route is never asked.
// D4: where it is offered it sits above the separator that sets "Delete…"
// apart. D7: renaming the open document sends one POST and lands on the new
// path, with the URL following, the tree re-listed and the toast.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "msw";
import type { RequestHandler } from "msw";
import type { DocListItem, WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore } from "../src/connection/connection-store";
import { TOKEN, stubProvider, infoResponse, workspacesResponse, docsPageResponse, wsSummary } from "./helpers";
import { mswFetch } from "./msw-fetch";
import { docRead, json } from "./doc-delete-fixtures";
import { forgetCodeView, getPmEditor, pmTypeText } from "./pm-test-utils";

const opened: Array<[string, string]> = [];

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.history.pushState(null, "", "/");
  for (const [ws, path] of opened.splice(0)) forgetCodeView(ws, [path]);
});

function makeWs(tag: string, over: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
  return wsSummary({
    ws: `01WSRENSHELL${tag.padEnd(12, "0").slice(0, 12).toUpperCase()}`,
    path: `/Users/dana/${tag}`,
    ...over,
  });
}

interface Recorded {
  method: string;
  path: string;
  body: string;
}

async function boot(
  ws: WorkspaceSummary,
  listing: () => DocListItem[],
  handlers: RequestHandler[],
  address: string
): Promise<{ recorded: Recorded[]; listCalls: () => number }> {
  let listCalls = 0;
  const routes = mswFetch(
    ...handlers,
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () => {
      listCalls += 1;
      return docsPageResponse(listing(), null);
    }),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse())
  );
  const recorded: Recorded[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const method = (init?.method ?? request.method).toUpperCase();
    recorded.push({ method, path: url.pathname, body: method === "GET" ? "" : String(init?.body ?? "") });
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

async function openFromTree(ws: string, name: string): Promise<HTMLElement> {
  opened.push([ws, name]);
  const tree = await screen.findByRole("tree", { name: "Files" });
  fireEvent.click(await within(tree).findByText(name));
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

function closeRowMenu(menu: HTMLElement): void {
  act(() => {
    fireEvent.keyDown(menu.querySelector('[role="menuitem"]') as HTMLElement, { key: "Escape" });
  });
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

function renameTraffic(recorded: Recorded[]): Recorded[] {
  return recorded.filter((r) => r.path.endsWith("/rename"));
}

describe("a caller without whole-workspace Edit (D3)", () => {
  it("offers no Rename… in the tree row menu or the document menu, and never asks the route", async () => {
    // Shared with this caller at Comment: a document read may still carry a
    // per-document grant, but rename is a whole-tree act.
    const ws = makeWs("viewer", { access: "shared", workspaceCapability: "comment" });
    const { recorded } = await boot(
      ws,
      A_AND_B,
      [http.get(`*/v1/workspaces/${ws.ws}/docs/a.md`, () => docRead({ content: "# A\n\nBody.\n" }))],
      `/?openWs=${ws.ws}`
    );
    await openFromTree(ws.ws, "a.md");
    const rowMenu = openRowMenu("a.md");
    expect(rowMenu.querySelector("[data-dm-rename-doc]")).toBeNull();
    expect(within(rowMenu).queryByText("Rename…")).toBeNull();
    closeRowMenu(rowMenu);
    const docMenu = openDocumentMenu();
    expect(docMenu.querySelector('[data-dm-overflow-row="rename"]')).toBeNull();
    expect(within(docMenu).queryByText("Rename…")).toBeNull();
    expect(renameTraffic(recorded)).toEqual([]);
  });
});

describe("a caller with whole-workspace Edit", () => {
  it("draws Rename… above Delete…'s separator in both menus", async () => {
    const ws = makeWs("order", { deletedFiles: "restore" });
    await boot(
      ws,
      A_AND_B,
      [http.get(`*/v1/workspaces/${ws.ws}/docs/a.md`, () => docRead({ content: "# A\n", deleteAllowed: true }))],
      `/?openWs=${ws.ws}`
    );
    await openFromTree(ws.ws, "a.md");

    const rowMenu = openRowMenu("a.md");
    const rowItems = Array.from(rowMenu.querySelectorAll('[role="menuitem"], [role="separator"]'));
    const rename = rowMenu.querySelector('[data-dm-rename-doc="a.md"]');
    const del = rowMenu.querySelector('[data-dm-delete-doc="a.md"]');
    expect(rename?.textContent).toBe("Rename…");
    expect(rename).not.toBeNull();
    expect(del).not.toBeNull();
    const renameAt = rowItems.indexOf(rename as Element);
    const deleteAt = rowItems.indexOf(del as Element);
    expect(renameAt).toBeGreaterThanOrEqual(0);
    // Rename…, Move to…, then the separator that sets Delete… apart.
    expect(rowItems[renameAt + 1]?.getAttribute("data-dm-move-doc")).toBe("a.md");
    expect(deleteAt).toBe(renameAt + 3);
    expect(rowItems[renameAt + 2]?.getAttribute("role")).toBe("separator");
    closeRowMenu(rowMenu);

    const docMenu = openDocumentMenu();
    const docRows = Array.from(docMenu.querySelectorAll('[data-dm-overflow-row], [role="separator"]'));
    const ids = docRows.map((el) => el.getAttribute("data-dm-overflow-row") ?? "|");
    expect(ids.slice(-3)).toEqual(["rename", "|", "delete"]);
    expect(docMenu.querySelector('[data-dm-overflow-row="rename"]')?.textContent).toContain("Rename…");
  });

  it("renames the open document from its ⋯ menu: one POST, lands on the new path, re-lists, says so", async () => {
    const ws = makeWs("open");
    let docs = A_AND_B();
    let renamed = false;
    const { recorded, listCalls } = await boot(
      ws,
      () => docs,
      [
        http.get(`*/v1/workspaces/${ws.ws}/docs/a.md`, () => docRead({ content: "# A\n\nBody.\n", versionId: "v7" })),
        http.get(`*/v1/workspaces/${ws.ws}/docs/roadmap.md`, () =>
          renamed ? docRead({ content: "# A\n\nBody.\n", versionId: "v8" }) : new Response(null, { status: 404 })
        ),
        http.post(`*/v1/workspaces/${ws.ws}/rename`, () => {
          renamed = true;
          docs = [{ path: "b.md", byteSize: 8 }, { path: "roadmap.md", byteSize: 8 }];
          return json({ versionId: "v8", updated: ["b.md"], skipped: [] });
        }),
      ],
      `/?openWs=${ws.ws}`
    );
    const tree = await openFromTree(ws.ws, "a.md");
    const docMenu = openDocumentMenu();
    act(() => {
      fireEvent.click(docMenu.querySelector('[data-dm-overflow-row="rename"]') as HTMLElement);
    });
    const dialog = await screen.findByRole("dialog", { name: 'Rename "a.md"' });
    const input = within(dialog).getByLabelText("Name") as HTMLInputElement;
    expect(input.value).toBe("a");
    const listsBefore = listCalls();
    fireEvent.change(input, { target: { value: "roadmap" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));

    await waitFor(() => expect(renameTraffic(recorded)).toHaveLength(1));
    const post = renameTraffic(recorded)[0];
    expect(post?.method).toBe("POST");
    expect(post?.path).toBe(`/v1/workspaces/${ws.ws}/rename`);
    expect(JSON.parse(post?.body ?? "{}")).toEqual({ from: "a.md", to: "roadmap.md", baseVersionId: "v7" });

    // Lands on the new path: the URL follows, the tree re-lists, the toast.
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("doc")).toBe("roadmap.md"));
    opened.push([ws.ws, "roadmap.md"]);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: 'Rename "a.md"' })).toBeNull());
    await waitFor(() => expect(within(tree).queryByText("roadmap.md")).not.toBeNull());
    expect(within(tree).queryByText("a.md")).toBeNull();
    expect(listCalls()).toBeGreaterThan(listsBefore);
    expect(document.querySelector("[data-dm-rename-toast]")?.textContent).toContain(
      "Renamed a.md to roadmap.md. Links in 1 document"
    );
    // Nothing was saved to the old name on the way out.
    expect(recorded.filter((r) => r.method === "PUT" && r.path.endsWith("/docs/a.md"))).toEqual([]);
    // The document on screen is the renamed one.
    await waitFor(() =>
      expect(recorded.some((r) => r.method === "GET" && r.path === `/v1/workspaces/${ws.ws}/docs/roadmap.md`)).toBe(true)
    );
  });

  it("renames a document from its tree row without opening it", async () => {
    const ws = makeWs("row");
    let docs = A_AND_B();
    const { recorded } = await boot(
      ws,
      () => docs,
      [
        http.get(`*/v1/workspaces/${ws.ws}/docs/b.md`, () => docRead({ versionId: "v3" })),
        http.post(`*/v1/workspaces/${ws.ws}/rename`, () => {
          docs = [{ path: "a.md", byteSize: 8 }, { path: "c.md", byteSize: 8 }];
          return json({ versionId: "v4", updated: [], skipped: [] });
        }),
      ],
      `/?openWs=${ws.ws}`
    );
    const tree = await screen.findByRole("tree", { name: "Files" });
    await within(tree).findByText("b.md");
    const rowMenu = openRowMenu("b.md");
    act(() => {
      fireEvent.click(rowMenu.querySelector('[data-dm-rename-doc="b.md"]') as HTMLElement);
    });
    const dialog = await screen.findByRole("dialog", { name: 'Rename "b.md"' });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "c" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(within(tree).queryByText("c.md")).not.toBeNull());
    expect(JSON.parse(renameTraffic(recorded)[0]?.body ?? "{}")).toEqual({ from: "b.md", to: "c.md", baseVersionId: "v3" });
    expect(document.querySelector("[data-dm-rename-toast]")?.textContent).toContain("Renamed b.md to c.md.");
    // Nothing was open, so nothing opens.
    expect(document.querySelector("[data-dm-overflow-trigger]")).toBeNull();
  });
});

// Round-1 regressions on the rename landing (connection-screens.tsx
// useDocumentRename onRenamed): R1-1, the WEB-019 leave-flush stays armed for
// the still-mounted DocumentView at its NEW path; R1-2, the Back trail
// follows the new name.
describe("after a rename lands", () => {
  function docPath(ws: string, path: string): string {
    return `/v1/workspaces/${ws}/docs/${path}`;
  }

  async function renameThroughDialog(from: string, toStem: string): Promise<void> {
    const dialog = await screen.findByRole("dialog", { name: `Rename "${from}"` });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: toStem } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
  }

  it("an edit typed on the renamed open document is flushed to the NEW path when another document opens, never to the old one (R1-1)", async () => {
    const ws = makeWs("flush");
    let docs: DocListItem[] = [{ path: "b.md", byteSize: 8 }, { path: "plan.md", byteSize: 8 }];
    let renamed = false;
    const { recorded } = await boot(
      ws,
      () => docs,
      [
        http.get(`*/v1/workspaces/${ws.ws}/docs/plan.md`, () => docRead({ content: "# Plan\n\nSome text.\n", versionId: "v7" })),
        http.get(`*/v1/workspaces/${ws.ws}/docs/roadmap.md`, () =>
          renamed ? docRead({ content: "# Plan\n\nSome text.\n", versionId: "v8" }) : new Response(null, { status: 404 })
        ),
        http.put(`*/v1/workspaces/${ws.ws}/docs/roadmap.md`, () => json({ versionId: "v9", contentHash: "sha256:y" })),
        http.put(`*/v1/workspaces/${ws.ws}/docs/plan.md`, () => json({ versionId: "v9", contentHash: "sha256:y" })),
        http.get(`*/v1/workspaces/${ws.ws}/docs/b.md`, () => docRead({ content: "# B\n", versionId: "v9" })),
        http.post(`*/v1/workspaces/${ws.ws}/rename`, () => {
          renamed = true;
          docs = [{ path: "b.md", byteSize: 8 }, { path: "roadmap.md", byteSize: 8 }];
          return json({ versionId: "v8", updated: [], skipped: [] });
        }),
      ],
      `/?openWs=${ws.ws}`
    );
    const tree = await openFromTree(ws.ws, "plan.md");
    const docMenu = openDocumentMenu();
    act(() => {
      fireEvent.click(docMenu.querySelector('[data-dm-overflow-row="rename"]') as HTMLElement);
    });
    await renameThroughDialog("plan.md", "roadmap");
    await waitFor(() => expect(renameTraffic(recorded)).toHaveLength(1));
    const renameAt = recorded.findIndex((r) => r.path.endsWith("/rename"));
    opened.push([ws.ws, "roadmap.md"]);
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("doc")).toBe("roadmap.md"));
    await waitFor(() =>
      expect(recorded.slice(renameAt).some((r) => r.method === "GET" && r.path === docPath(ws.ws, "roadmap.md"))).toBe(true)
    );
    await waitFor(() => expect(within(tree).queryByText("roadmap.md")).not.toBeNull());

    // Edit the renamed document in Edit mode.
    const group = await screen.findByRole("group", { name: "Document mode" });
    fireEvent.click(within(group).getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(getPmEditor(document).isEditable).toBe(true));
    pmTypeText(" Renamed edit.", { at: { after: "Some text." } });

    // Open another document straight away, well inside the autosave debounce:
    // only the leave-flush can save the edit before b.md is read.
    opened.push([ws.ws, "b.md"]);
    await act(async () => {
      fireEvent.click(within(tree).getByText("b.md"));
    });
    await waitFor(() =>
      expect(recorded.some((r) => r.method === "GET" && r.path === docPath(ws.ws, "b.md"))).toBe(true)
    );
    const after = recorded.slice(renameAt);
    const putAt = after.findIndex((r) => r.method === "PUT" && r.path === docPath(ws.ws, "roadmap.md"));
    const bReadAt = after.findIndex((r) => r.method === "GET" && r.path === docPath(ws.ws, "b.md"));
    expect(putAt).toBeGreaterThanOrEqual(0);
    expect(putAt).toBeLessThan(bReadAt);
    expect(after[putAt]?.body).toContain("Renamed edit.");
    expect(after.filter((r) => r.method === "PUT" && r.path === docPath(ws.ws, "plan.md"))).toEqual([]);
  });

  it("Back after renaming an earlier document from its tree row opens the new name, never the old path (R1-2)", async () => {
    const ws = makeWs("back");
    let docs: DocListItem[] = [{ path: "b.md", byteSize: 8 }, { path: "plan.md", byteSize: 8 }];
    let renamed = false;
    const { recorded } = await boot(
      ws,
      () => docs,
      [
        http.get(`*/v1/workspaces/${ws.ws}/docs/plan.md`, () =>
          renamed ? new Response(null, { status: 404 }) : docRead({ content: "# Plan\n", versionId: "v7" })
        ),
        http.get(`*/v1/workspaces/${ws.ws}/docs/roadmap.md`, () =>
          renamed ? docRead({ content: "# Plan\n", versionId: "v8" }) : new Response(null, { status: 404 })
        ),
        http.get(`*/v1/workspaces/${ws.ws}/docs/b.md`, () => docRead({ content: "# B\n", versionId: "v7" })),
        http.post(`*/v1/workspaces/${ws.ws}/rename`, () => {
          renamed = true;
          docs = [{ path: "b.md", byteSize: 8 }, { path: "roadmap.md", byteSize: 8 }];
          return json({ versionId: "v8", updated: [], skipped: [] });
        }),
      ],
      `/?openWs=${ws.ws}`
    );
    const tree = await openFromTree(ws.ws, "plan.md");
    opened.push([ws.ws, "b.md"]);
    fireEvent.click(within(tree).getByText("b.md"));
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("doc")).toBe("b.md"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Back to previous document" })).not.toBeNull());

    const rowMenu = openRowMenu("plan.md");
    act(() => {
      fireEvent.click(rowMenu.querySelector('[data-dm-rename-doc="plan.md"]') as HTMLElement);
    });
    await renameThroughDialog("plan.md", "roadmap");
    await waitFor(() => expect(within(tree).queryByText("roadmap.md")).not.toBeNull());
    const renameAt = recorded.findIndex((r) => r.path.endsWith("/rename"));
    expect(renameAt).toBeGreaterThanOrEqual(0);
    expect(new URLSearchParams(window.location.search).get("doc")).toBe("b.md");

    opened.push([ws.ws, "roadmap.md"]);
    fireEvent.click(screen.getByRole("button", { name: "Back to previous document" }));
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("doc")).toBe("roadmap.md"));
    await waitFor(() =>
      expect(recorded.slice(renameAt).some((r) => r.method === "GET" && r.path === docPath(ws.ws, "roadmap.md"))).toBe(true)
    );
    expect(recorded.slice(renameAt).filter((r) => r.method === "GET" && r.path === docPath(ws.ws, "plan.md"))).toEqual([]);
  });
});
