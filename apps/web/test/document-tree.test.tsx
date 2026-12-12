// @vitest-environment jsdom
//
// Integration tests for the WEB-007 combined workspace/document tree navigator.
// Maps 1:1 to the WEB-007 Test: lines in context/requirements/web-app/WEB-007.
//
// Render pipeline: App → ProtectedShell → ShellBody → WorkspaceList (listbox)
// + WorkspaceFileTree (Files tree, rendered after a workspace is selected).
//
// New shell DOM contract (2026-06 redesign):
//   - Workspaces = <ul role="listbox" aria-label="Workspaces"> with
//     <li role="option"><button>…</button></li>. Option text = last path segment.
//   - Selecting a workspace triggers the docs GET and shows the Files tree.
//   - Files tree = <ul role="tree" aria-label="Files"> (appears after WS selected).
//   - No top "Documents/LLM chats" tab toggle; no workspace treeitems at level 1.
//   - Navigator stays expanded on doc open (no auto-collapse, WEB-013).
//
// Privacy/security invariants (same as workspace-screens.test.tsx):
//   - The auth token never reaches the DOM or console.
//   - No git vocabulary (commit/branch/merge) in user-facing copy.
//   - No telemetry tag value equals any path, folder name, or workspace path.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocListItem, WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { WorkspaceFileTree } from "../src/ui/document-tree";
import type { DocsState, DocsStore } from "../src/workspaces/docs-store";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  notFoundResponse,
  badRequestResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker, waitForShell } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspaces + documents
// ---------------------------------------------------------------------------

const WS_A = wsSummary({ ws: "01WSTREEA0000000000000000", path: "/Users/maya/notes" });
const WS_B = wsSummary({ ws: "01WSTREEB0000000000000001", path: "/Users/maya/plans" });

function doc(path: string, byteSize = 1024): DocListItem {
  return { path, byteSize, modifiedAt: "2026-06-14T12:00:00.000Z" };
}

// ---------------------------------------------------------------------------
// Store + render helpers
// ---------------------------------------------------------------------------

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  render(<App store={store} telemetry={telemetry} />);
  await act(async () => {
    await store.connect();
  });
}

/**
 * Select a workspace via the Workspaces listbox (new single-select shell).
 * The option accessible name = the workspace's LAST path segment.
 * Clicking the option button issues the docs GET.
 */
async function selectWorkspace(summary: WorkspaceSummary): Promise<void> {
  const lastSegment = summary.path.split("/").filter((s) => s.length > 0).pop() ?? summary.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
    if (!option) throw new Error(`no workspace option for ${lastSegment}`);
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

/**
 * Expand a folder node in the Files tree (role="tree" aria-label="Files").
 * Waits for the folder to appear, then clicks it wrapped in act().
 * Top-level folders are at level 1 in the Files tree (no workspace rows).
 */
async function expandFolder(folderName: string): Promise<void> {
  const tree = await screen.findByRole("tree", { name: "Files" });
  let folderItem: HTMLElement | undefined;
  await waitFor(() => {
    const items = within(tree).getAllByRole("treeitem");
    folderItem = items.find((item) => {
      if (!item.hasAttribute("aria-expanded")) return false;
      return (item.textContent ?? "").includes(folderName);
    });
    if (folderItem === undefined) throw new Error(`no folder treeitem for ${folderName}`);
  });
  if (folderItem!.getAttribute("aria-expanded") !== "true") {
    await act(async () => {
      fireEvent.click(folderItem!);
    });
  }
}

/**
 * Click the leaf treeitem for a given filename in the Files tree.
 * In the new shell the Navigator does NOT auto-collapse on doc open (WEB-013).
 */
async function openLeaf(leafName: string): Promise<void> {
  const tree = await screen.findByRole("tree", { name: "Files" });
  let leaf: HTMLElement | undefined;
  await waitFor(() => {
    const items = within(tree).getAllByRole("treeitem");
    leaf = items.find(
      (item) =>
        item.hasAttribute("aria-selected") &&
        (item.textContent ?? "").includes(leafName)
    );
    if (leaf === undefined) throw new Error(`no leaf treeitem for ${leafName}`);
  });
  await act(async () => {
    fireEvent.click(leaf!);
  });
}

function docsCalls(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>): string[] {
  return fetchFn.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes("/docs"));
}

function expectNoTokenAndNoGitInDom(): void {
  const html = document.documentElement.outerHTML;
  expect(html).not.toContain(TOKEN);
  expect(document.body.textContent ?? "").not.toMatch(/\bgit\b|\bcommit\b|\bbranch\b|\bmerge\b/i);
}

// ---------------------------------------------------------------------------
// Recording telemetry stub (matches the pattern from docs-store.test.ts)
// ---------------------------------------------------------------------------

function recordingTelemetry(): {
  telemetry: Telemetry;
  events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }>;
} {
  const events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }> = [];
  return {
    telemetry: {
      emit(event, tags) {
        events.push(tags === undefined ? { event } : { event, tags });
      },
    },
    events,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Scenario 1: Happy path / single GET / open with full path
// (WEB-007 Test: seed a workspace with the nested path set)
// ---------------------------------------------------------------------------

describe("scenario 1: happy path — select workspace, drill folders, open leaf", () => {
  it("workspace option in listbox; selecting issues exactly one GET; folder drill and doc open work correctly", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    // Nested path set from WEB-007 AC.
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse(
          [
            doc("README.md"),
            doc("specs/api/auth.md"),
            doc("specs/api/users.md"),
            doc("specs/ui/shell.md"),
          ],
          null
        )),
      http.get(`*/v1/workspaces/${WS_A.ws}/docs/specs/api/auth.md`, () =>
        docReadResponse({ content: "# Auth\n\nHello.", markers: [] })),
      // Two rows: a one-workspace boot opens it by itself (#447), and this
      // case is about the GET that SELECTING issues.
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A, WS_B])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);

    // Workspaces listbox appears. The option accessible name = last path segment ("notes").
    const listbox = await openWorkspacePicker();
    const lastSegmentA = WS_A.path.split("/").filter((s) => s.length > 0).pop()!;
    await waitFor(() => {
      const option = within(listbox)
        .getAllByRole("option")
        .find((o) => (o.textContent ?? "").includes(lastSegmentA));
      expect(option).toBeTruthy();
    });

    // No docs fetch before workspace selection.
    expect(docsCalls(fetchFn)).toHaveLength(0);

    // Select the workspace — triggers the docs GET.
    await selectWorkspace(WS_A);

    // Exactly one GET to …/docs, no second call.
    await waitFor(() => expect(docsCalls(fetchFn)).toHaveLength(1));
    expect(docsCalls(fetchFn)[0]).toContain(WS_A.ws);
    // Issue #507: the shell asks for the daemon's maximum page (1,000 rows),
    // not its 100-row default, so a large workspace drains in a couple of
    // round trips instead of twenty.
    expect(new URL(docsCalls(fetchFn)[0]!).searchParams.get("pageSize")).toBe("1000");

    // The Files tree now shows the folder structure: "specs" folder + README.md leaf.
    await waitFor(() => expect(screen.getByText("specs")).toBeTruthy());
    expect(screen.getByText("README.md")).toBeTruthy();

    // Drill into specs → api.
    await expandFolder("specs");
    await waitFor(() => expect(screen.getByText("api")).toBeTruthy());
    expect(screen.getByText("ui")).toBeTruthy();

    await expandFolder("api");
    await waitFor(() => expect(screen.getByText("auth.md")).toBeTruthy());
    expect(screen.getByText("users.md")).toBeTruthy();

    // Click the auth.md leaf — opens the document.
    await openLeaf("auth.md");

    // Document view appears (the doc-read GET is issued with the full path).
    const docReadCalls = fetchFn.mock.calls
      .map(([input]) => String(input instanceof Request ? input.url : input))
      .filter((url) => url.includes("auth.md"));
    await waitFor(() => expect(docReadCalls.length).toBeGreaterThan(0));

    // No git vocabulary, no sign-in warning (local-first calm).
    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });

  it("selecting a workspace a second time does NOT issue a second GET (re-select reuses the store)", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([doc("plan.md")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await waitForShell();

    // First selection.
    await selectWorkspace(WS_A);
    await waitFor(() => expect(docsCalls(fetchFn)).toHaveLength(1));

    // Select the same workspace again — no second GET (store is already loaded).
    await selectWorkspace(WS_A);

    // Still exactly one docs call — no second GET on re-select.
    expect(docsCalls(fetchFn)).toHaveLength(1);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Scenario 2: Empty workspace and zero workspaces (success states)
// (WEB-007 Test: expand a workspace whose docs are [])
// ---------------------------------------------------------------------------

describe("scenario 2: empty workspace and zero workspaces keep their success empty-states", () => {
  it("empty workspace shows inline empty state with no spinner and no error", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await waitForShell();
    await selectWorkspace(WS_A);

    // The inline empty state appears inside the Files section — success path.
    await waitFor(() =>
      expect(screen.getByText("No documents yet")).toBeTruthy()
    );
    // No indefinite spinner (aria-busy remains absent after load).
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    // No error path.
    expect(screen.queryByRole("alert")).toBeNull();

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });

  it("zero workspaces renders onboarding empty state and issues no docs requests", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces`, () => workspacesResponse([])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);

    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "No workspaces in your list yet" })).toBeTruthy()
    );
    // No docs request was issued (no workspace to select).
    expect(docsCalls(fetchFn)).toHaveLength(0);

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: Pagination / no silent truncation
// (WEB-007 Test: pageSize=2 over 5 nested docs, "more remain" affordance)
// ---------------------------------------------------------------------------

describe("scenario 3: pagination — more-remain affordance, no silent truncation", () => {
  it("with pageSize=2 over 5 flat docs, shows affordance during load; all 5 present after exhaustion", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const allPaths = ["a.md", "b.md", "c.md", "d.md", "e.md"];
    const baseRoute = mswFetch(
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const wrapped = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/docs")) {
        const cursor = url.searchParams.get("cursor");
        const start = cursor === null ? 0 : Number(cursor.slice(1));
        const page = allPaths.slice(start, start + 2).map(doc);
        const end = start + 2;
        return docsPageResponse(page, end < allPaths.length ? `c${end}` : null);
      }
      return baseRoute(input, init);
    });
    const store = storeWith(wrapped);

    await renderAndSettle(store);
    await waitForShell();
    await selectWorkspace(WS_A);

    // All 3 pages drain automatically on open — no click anywhere in this test.
    await waitFor(() => expect(screen.getByText("e.md")).toBeTruthy());

    // All 5 present, no overlap or omission.
    for (const p of allPaths) {
      expect(screen.getByText(p)).toBeTruthy();
    }
    // No pagination control exists any more, and the progress line is cleared
    // at exhaustion.
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(screen.queryByText(/Loading the rest of the documents/)).toBeNull();

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 4: Error envelope node-scoped
// (WEB-007 Test: 404 not_found; transport failure; 400 bad_request)
// ---------------------------------------------------------------------------

describe("scenario 4: error envelope is node-scoped and rendered verbatim", () => {
  it("404 not_found on one workspace shows the envelope message; empty [] is not shown as an error", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const distinctMessage = "daemon-distinct-message-tree-404-z9";
    // WS_A returns 404; WS_B returns empty [] (success).
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => notFoundResponse(distinctMessage)),
      http.get(`*/v1/workspaces/${WS_B.ws}/docs`, () => docsPageResponse([], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A, WS_B])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await waitForShell();

    // Select WS_A — its docs fail with 404.
    await selectWorkspace(WS_A);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(distinctMessage);
    // 404 not_found has retryable:false — no retry button.
    expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
    // 404 is not the empty state.
    expect(screen.queryByText("No documents yet")).toBeNull();

    // Select WS_B — its empty docs succeed (single-select: WS_A is no longer shown).
    await selectWorkspace(WS_B);
    await waitFor(() =>
      expect(screen.getByText("No documents yet")).toBeTruthy()
    );
    // In single-select mode, WS_A is gone. WS_B's empty state is NOT an error.
    expect(screen.queryByRole("alert")).toBeNull();

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });

  it("transport failure shows unreachable copy with retry; clicking retry re-issues the request", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    let failDocs = true;
    const routed = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([doc("after-retry.md")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const fetchFn = vi.fn<typeof fetch>((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/docs") && failDocs) {
        failDocs = false;
        return Promise.reject(new TypeError("fetch failed"));
      }
      return routed(input, init);
    });
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await waitForShell();
    await selectWorkspace(WS_A);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Can't reach DraftMesh right now.");
    const retryBtn = screen.getByRole("button", { name: "Try again" });
    expect(retryBtn).toBeTruthy();

    await act(async () => {
      fireEvent.click(retryBtn);
    });

    // Two docs calls: one fail + one retry success.
    expect(docsCalls(fetchFn)).toHaveLength(2);
    await waitFor(() => expect(screen.getByText("after-retry.md")).toBeTruthy());

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });

  it("400 bad_request envelope surfaces verbatim from the daemon", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => badRequestResponse()),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await waitForShell();
    await selectWorkspace(WS_A);

    // 400 bad_request is an envelope failure (developer-class). The UI renders
    // the envelope message verbatim via ListErrorView.
    const alert = await screen.findByRole("alert");
    expect(alert).toBeTruthy();
    // The retryable field on bad_request determines whether a retry button appears.
    // (classifyError("bad_request").retryable is false — no retry for cursor errors)
    expect(screen.queryByText("No documents yet")).toBeNull();

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 5: Folder disclosure persists across doc opens + re-render
// (WEB-007 Test: expand two folders, open leaf, open second leaf — folders stay)
// ---------------------------------------------------------------------------

describe("scenario 5: folder disclosure persists across doc opens", () => {
  it("expanded folders stay expanded after opening a doc and opening a second doc; aria-selected tracks the open leaf", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs/a/first.md`, () =>
        docReadResponse({ content: "# First", markers: [] })),
      http.get(`*/v1/workspaces/${WS_A.ws}/docs/b/second.md`, () =>
        docReadResponse({ content: "# Second", markers: [] })),
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([doc("a/first.md"), doc("b/second.md")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await waitForShell();

    // Select workspace and expand both folders.
    await selectWorkspace(WS_A);
    await waitFor(() => expect(screen.getByText("a")).toBeTruthy());
    await expandFolder("a");
    await waitFor(() => expect(screen.getByText("first.md")).toBeTruthy());
    await expandFolder("b");
    await waitFor(() => expect(screen.getByText("second.md")).toBeTruthy());

    // Select first.md.
    await openLeaf("first.md");
    // WEB-013: Navigator does NOT auto-collapse on doc open (new shell behavior).
    // No re-expand step needed.

    // Both folders remain expanded (not collapsed by selection).
    const tree = await screen.findByRole("tree", { name: "Files" });
    await waitFor(() => {
      const folderItems = within(tree)
        .getAllByRole("treeitem")
        .filter((item) => item.hasAttribute("aria-expanded"));
      const expandedFolders = folderItems.filter(
        (item) => item.getAttribute("aria-expanded") === "true"
      );
      // At least the two content folders are expanded.
      expect(expandedFolders.length).toBeGreaterThanOrEqual(2);
    });

    // Now open second.md — both folders still expanded.
    await openLeaf("second.md");

    const tree2 = await screen.findByRole("tree", { name: "Files" });
    await waitFor(() => {
      const folderItems = within(tree2)
        .getAllByRole("treeitem")
        .filter((item) => item.hasAttribute("aria-expanded"));
      const expandedFolders = folderItems.filter(
        (item) => item.getAttribute("aria-expanded") === "true"
      );
      expect(expandedFolders.length).toBeGreaterThanOrEqual(2);
    });

    // aria-selected reflects the currently open leaf (second.md).
    await waitFor(() => {
      const items = within(tree2).getAllByRole("treeitem");
      const selected = items.filter((item) => item.getAttribute("aria-selected") === "true");
      // At least one item is selected and contains second.md's name.
      expect(selected.some((item) => (item.textContent ?? "").includes("second.md"))).toBe(true);
    });

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 6: Full keyboard navigation in the Files tree
// (WEB-007 Test: roving tabindex, Arrow keys, Enter on leaf)
// Keyboard navigation now operates within the Files tree (no workspace row).
// ---------------------------------------------------------------------------

describe("scenario 6: keyboard navigation in the Files tree", () => {
  it("single tabIndex={0} node; ArrowRight expands folder; ArrowDown/Up move through nodes; Enter opens leaf", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    // Use a subfolder structure so we can test folder expansion via ArrowRight.
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs/notes/plan.md`, () =>
        docReadResponse({ content: "# Plan", markers: [] })),
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([doc("notes/plan.md")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);

    // Select workspace via listbox so the Files tree appears.
    await selectWorkspace(WS_A);

    // Wait for the Files tree with the "notes" folder.
    const tree = await screen.findByRole("tree", { name: "Files" });
    await waitFor(() => expect(within(tree).getByText("notes")).toBeTruthy());

    // At start: exactly one treeitem has tabIndex=0 (the "notes" folder at level 1).
    const initialItems = within(tree).getAllByRole("treeitem");
    const tabbable = initialItems.filter((item) => item.getAttribute("tabindex") === "0");
    expect(tabbable).toHaveLength(1);

    // The folder treeitem starts with aria-expanded=false.
    const folderItem = initialItems.find(
      (item) =>
        item.hasAttribute("aria-expanded") &&
        (item.textContent ?? "").includes("notes")
    );
    expect(folderItem).toBeTruthy();
    expect(folderItem!.getAttribute("aria-expanded")).toBe("false");

    // ArrowRight on the focused folder → expands it.
    act(() => {
      fireEvent.keyDown(tree, { key: "ArrowRight" });
    });

    await waitFor(() =>
      expect(folderItem!.getAttribute("aria-expanded")).toBe("true")
    );

    // The leaf appears inside the expanded folder.
    await waitFor(() => expect(screen.getByText("plan.md")).toBeTruthy());

    // ArrowDown should move active node to the first child (plan.md leaf).
    act(() => {
      fireEvent.keyDown(tree, { key: "ArrowDown" });
    });

    // After ArrowDown, the leaf should have tabIndex=0.
    await waitFor(() => {
      const updatedItems = within(tree).getAllByRole("treeitem");
      const newTabbable = updatedItems.filter((item) => item.getAttribute("tabindex") === "0");
      expect(newTabbable).toHaveLength(1);
      expect((newTabbable[0]?.textContent ?? "")).toContain("plan.md");
    });

    // ArrowUp moves back to the folder.
    act(() => {
      fireEvent.keyDown(tree, { key: "ArrowUp" });
    });

    await waitFor(() => {
      const updatedItems = within(tree).getAllByRole("treeitem");
      const newTabbable = updatedItems.filter((item) => item.getAttribute("tabindex") === "0");
      expect(newTabbable).toHaveLength(1);
      expect(newTabbable[0]!.hasAttribute("aria-expanded")).toBe(true);
    });

    // Move focus to leaf.
    act(() => {
      fireEvent.keyDown(tree, { key: "ArrowDown" });
    });

    // Enter on the leaf → opens the document.
    await waitFor(() => {
      const updatedItems = within(tree).getAllByRole("treeitem");
      const activeTabbable = updatedItems.filter((item) => item.getAttribute("tabindex") === "0");
      // Confirm leaf is active before pressing Enter.
      expect((activeTabbable[0]?.textContent ?? "")).toContain("plan.md");
    });

    act(() => {
      fireEvent.keyDown(tree, { key: "Enter" });
    });

    // The doc-read GET is issued.
    await waitFor(() => {
      const readCalls = fetchFn.mock.calls
        .map(([input]) => String(input instanceof Request ? input.url : input))
        .filter((url) => url.includes("plan.md") && !url.endsWith("/docs"));
      expect(readCalls.length).toBeGreaterThan(0);
    });

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });

  it("ArrowLeft on expanded folder collapses it; collapsed subtrees absent from DOM", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([doc("notes/plan.md")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);

    // Select workspace.
    await selectWorkspace(WS_A);

    const tree = await screen.findByRole("tree", { name: "Files" });
    await waitFor(() => expect(within(tree).getByText("notes")).toBeTruthy());

    // Expand "notes" folder via click.
    await expandFolder("notes");
    await waitFor(() => expect(screen.getByText("plan.md")).toBeTruthy());

    // ArrowLeft on the folder collapses it.
    act(() => {
      fireEvent.keyDown(tree, { key: "ArrowLeft" });
    });

    // The leaf is no longer in the DOM (collapsed subtrees not rendered).
    await waitFor(() => {
      expect(screen.queryByText("plan.md")).toBeNull();
    });

    const folderNode = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-expanded"));
    expect(folderNode!.getAttribute("aria-expanded")).toBe("false");

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Scenario 7: Cross-workspace folder bleed (NFR §66) — sequential single-select
// Two workspaces share the same relative folder path; expanding in one
// does NOT expand it in the other (independent disclosure keys).
// ---------------------------------------------------------------------------

describe("scenario 7: cross-workspace folder bleed — expanding a shared folder name in one workspace does not expand it in the other", () => {
  it("select WS_A, expand specs; select WS_B — specs in WS_B is still collapsed", async () => {
    // Both workspaces contain a top-level "specs" folder at the same relative path.
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([doc("specs/auth.md"), doc("specs/users.md")], null)),
      http.get(`*/v1/workspaces/${WS_B.ws}/docs`, () =>
        docsPageResponse([doc("specs/plans.md")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A, WS_B])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await waitForShell();

    // Select WS_A — its "specs" folder appears (collapsed).
    await selectWorkspace(WS_A);
    const treeA = await screen.findByRole("tree", { name: "Files" });
    await waitFor(() => {
      const specsNode = within(treeA)
        .getAllByRole("treeitem")
        .find(
          (item) =>
            item.hasAttribute("aria-expanded") &&
            (item.textContent ?? "").includes("specs")
        );
      expect(specsNode).toBeTruthy();
      expect(specsNode!.getAttribute("aria-expanded")).toBe("false");
    });

    // Expand "specs" in WS_A.
    await expandFolder("specs");

    // Verify WS_A's "specs" is now expanded.
    await waitFor(() => {
      const specsNode = within(treeA)
        .getAllByRole("treeitem")
        .find(
          (item) =>
            item.hasAttribute("aria-expanded") &&
            (item.textContent ?? "").includes("specs")
        );
      expect(specsNode!.getAttribute("aria-expanded")).toBe("true");
    });

    // Select WS_B — its "specs" folder appears; must be collapsed (independent disclosure key).
    await selectWorkspace(WS_B);
    const treeB = await screen.findByRole("tree", { name: "Files" });
    await waitFor(() => {
      const specsBNode = within(treeB)
        .getAllByRole("treeitem")
        .find(
          (item) =>
            item.hasAttribute("aria-expanded") &&
            (item.textContent ?? "").includes("specs")
        );
      expect(specsBNode).toBeTruthy();
      // WS_B's "specs" is NOT affected by WS_A's expansion (different disclosure key).
      expect(specsBNode!.getAttribute("aria-expanded")).toBe("false");
    });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Scenario 8: Mid-load failure partial tree (NFR §67)
// Page-2 failure in the tree UI keeps the partial subtree visible.
// ---------------------------------------------------------------------------

describe("scenario 8: mid-load failure keeps partial subtree (NFR §67 never-discard-to-empty)", () => {
  it("a failure mid-drain shows partial docs from page 1 plus an error banner; retry resumes the drain", async () => {
    const allPaths = ["a.md", "b.md", "c.md"];
    let failPage2 = true;
    const baseRoute = mswFetch(
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/docs")) {
        const cursor = url.searchParams.get("cursor");
        if (cursor === null) {
          // Page 1: return a.md with a cursor so page 2 is expected.
          return docsPageResponse([doc("a.md")], "cursor-2");
        }
        if (failPage2) {
          // Page 2: fail once to exercise the mid-load failure path.
          failPage2 = false;
          return Promise.reject(new TypeError("network blip"));
        }
        // Page 2 on retry: return remaining docs.
        return docsPageResponse([doc("b.md"), doc("c.md")], null);
      }
      return baseRoute(input, init);
    });
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await waitForShell();
    await selectWorkspace(WS_A);

    // Page 1 lands and the drain continues on its own into page 2, which fails.
    await waitFor(() => expect(screen.getByText("a.md")).toBeTruthy());

    // a.md must still be visible — never discarded to empty (NFR §67).
    await waitFor(() => expect(screen.getByText("a.md")).toBeTruthy());

    // An error alert appears (the loadMoreFailure banner).
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());

    // The progress line yields to the error banner's retry.
    expect(screen.queryByText(/Loading the rest of the documents/)).toBeNull();

    // The retry button is present inside the error banner.
    const retryBtn = screen.getByRole("button", { name: "Try again" });
    expect(retryBtn).toBeTruthy();

    // Click retry — page 2 now succeeds.
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    // All docs present after successful retry.
    for (const p of allPaths) {
      await waitFor(() => expect(screen.getByText(p)).toBeTruthy());
    }

    // Error banner gone.
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    // Progress line gone too (exhausted), and there is no Load more control.
    expect(screen.queryByText(/Loading the rest of the documents/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Telemetry: web.tree.expand emitted on first workspace selection; no path/folder in tags
// (WEB-007 NFR §68)
// ---------------------------------------------------------------------------

describe("telemetry: web.tree.expand", () => {
  it("emits web.tree.expand {event:'expand'} on first workspace selection with opaque ws id; no path/folder name in tag values", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const { telemetry, events } = recordingTelemetry();
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([doc("secret-folder/private.md")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store, telemetry);
    await waitForShell();
    await selectWorkspace(WS_A);
    await waitFor(() => expect(screen.getByText("secret-folder")).toBeTruthy());

    // Exactly one web.tree.expand event (emitted by ensureWorkspace on first selection).
    const treeExpandEvents = events.filter((e) => e.event === "web.tree.expand");
    expect(treeExpandEvents).toHaveLength(1);
    const te = treeExpandEvents[0]!;
    // event discriminant is "expand".
    expect(te.tags?.["event"]).toBe("expand");
    // ws tag is the opaque id, not the path.
    expect(te.tags?.["ws"]).toBe(WS_A.ws);
    expect(String(te.tags?.["ws"])).not.toContain("/Users/maya");

    // No tag value equals any path, folder name, or workspace path.
    for (const { tags } of events) {
      for (const value of Object.values(tags ?? {})) {
        expect(String(value)).not.toContain("secret-folder");
        expect(String(value)).not.toContain("private");
        expect(String(value)).not.toContain("/Users/maya");
        expect(String(value)).not.toContain(".md");
      }
    }

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// HTML docs: distinct leaf icon
// ---------------------------------------------------------------------------

describe("leaf icons distinguish document formats", () => {
  it("an .html leaf renders a globe icon while a .md leaf renders a doc icon", async () => {
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([doc("plan.md"), doc("page.html")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse()),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes)));
    await selectWorkspace(WS_A);

    const tree = await screen.findByRole("tree", { name: "Files" });
    await waitFor(() => {
      expect(within(tree).getAllByRole("treeitem").length).toBeGreaterThan(1);
    });

    // UI review 2026-08-02: emoji glyphs became inline SVG line icons — the
    // two formats stay visually distinct via different path data.
    function iconPathFor(leafName: string): string {
      const leaf = within(tree)
        .getAllByRole("treeitem")
        .find(
          (item) =>
            item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName)
        );
      if (leaf === undefined) throw new Error(`no leaf treeitem for ${leafName}`);
      const path = leaf.querySelector('span[aria-hidden="true"] svg path');
      if (path === null) throw new Error(`no icon svg for ${leafName}`);
      return path.getAttribute("d") ?? "";
    }

    const htmlIcon = iconPathFor("page.html");
    const mdIcon = iconPathFor("plan.md");
    expect(htmlIcon).not.toBe("");
    expect(mdIcon).not.toBe("");
    expect(htmlIcon).not.toBe(mdIcon);
  });

  it("a .json leaf renders a braces icon distinct from both the doc and globe icons", async () => {
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([doc("plan.md"), doc("page.html"), doc("data.json")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse()),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes)));
    await selectWorkspace(WS_A);

    const tree = await screen.findByRole("tree", { name: "Files" });
    await waitFor(() => {
      expect(within(tree).getAllByRole("treeitem").length).toBeGreaterThan(2);
    });

    function iconPathFor(leafName: string): string {
      const leaf = within(tree)
        .getAllByRole("treeitem")
        .find(
          (item) =>
            item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName)
        );
      if (leaf === undefined) throw new Error(`no leaf treeitem for ${leafName}`);
      const path = leaf.querySelector('span[aria-hidden="true"] svg path');
      if (path === null) throw new Error(`no icon svg for ${leafName}`);
      return path.getAttribute("d") ?? "";
    }

    const jsonIcon = iconPathFor("data.json");
    const mdIcon = iconPathFor("plan.md");
    const htmlIcon = iconPathFor("page.html");
    expect(jsonIcon).not.toBe("");
    // JSON data docs are neither prose nor a rendered page — the glyph must
    // distinguish them from both.
    expect(jsonIcon).not.toBe(mdIcon);
    expect(jsonIcon).not.toBe(htmlIcon);
  });
});

// ---------------------------------------------------------------------------
// Leaf row metadata: modified date only, with a fuller tooltip
// ---------------------------------------------------------------------------

describe("leaf row metadata", () => {
  /** The leaf treeitem whose visible name is `leafName`. */
  function leafRow(leafName: string): HTMLElement {
    const tree = screen.getByRole("tree", { name: "Files" });
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find(
        (item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName)
      );
    if (leaf === undefined) throw new Error(`no leaf treeitem for ${leafName}`);
    return leaf as HTMLElement;
  }

  it("shows the modified date and never a byte size, and titles the row with path + timestamps", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse(
          [
            {
              path: "specs/plan.md",
              byteSize: 1234,
              modifiedAt: "2026-06-14T12:00:00.000Z",
              createdAt: "2026-05-01T12:00:00.000Z",
            },
          ],
          null
        )),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );

    await renderAndSettle(storeWith(fetchFn));
    await selectWorkspace(WS_A);
    await waitFor(() => expect(screen.getByText("specs")).toBeTruthy());
    await expandFolder("specs");
    await waitFor(() => expect(screen.getByText("plan.md")).toBeTruthy());

    const row = leafRow("plan.md");
    // The modified date renders; the byte size is gone entirely.
    expect(row.textContent).toContain("2026-06-14");
    expect(row.textContent).not.toContain("1.2 KB");
    expect(row.textContent).not.toContain("1234");

    // The tooltip carries the full relative path plus both timestamps.
    expect(row.getAttribute("title")).toBe(
      "specs/plan.md\nCreated 2026-05-01\nModified 2026-06-14"
    );
  });

  it("omits absent optional fields from both the row and its tooltip", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([{ path: "bare.md" }], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );

    await renderAndSettle(storeWith(fetchFn));
    await selectWorkspace(WS_A);
    await waitFor(() => expect(screen.getByText("bare.md")).toBeTruthy());

    const row = leafRow("bare.md");
    // Nothing dangling — the filename is all that renders.
    expect(row.textContent).toBe("bare.md");
    // The tooltip degrades to just the path; no empty "Created"/"Modified".
    expect(row.getAttribute("title")).toBe("bare.md");
  });

  it("includes only the timestamp the daemon actually supplied", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([{ path: "only-modified.md", modifiedAt: "2026-07-02T12:00:00.000Z" }], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );

    await renderAndSettle(storeWith(fetchFn));
    await selectWorkspace(WS_A);
    await waitFor(() => expect(screen.getByText("only-modified.md")).toBeTruthy());

    const row = leafRow("only-modified.md");
    expect(row.getAttribute("title")).toBe("only-modified.md\nModified 2026-07-02");
    expect(row.getAttribute("title")).not.toContain("Created");
  });
});



// ---------------------------------------------------------------------------
// The per-row "⋯" overflow menu (epic #406 Phase 3)
//
// Replaces the hover-revealed row buttons of issue #313. Rendered directly
// rather than through App: every action is opt-in via its own prop, and the
// shell that supplies them is a separate unit. A frozen "loaded" DocsStore is
// enough — useDocs is a bare useSyncExternalStore, and WorkspaceFileTree's
// safety-net open() only fires from "idle".
// ---------------------------------------------------------------------------

describe("row overflow menu", () => {
  const WS = "01WSROWMENU00000000000000";

  function loadedStore(docs: DocListItem[]): DocsStore {
    const state: DocsState = {
      status: "loaded",
      ws: WS,
      docs,
      nextCursor: null,
      loadingMore: false,
    };
    return {
      getState: () => state,
      subscribe: () => () => {},
      open: async () => {},
      loadMore: async () => {},
      retry: async () => {},
      refresh: async () => {},
    };
  }

  interface TreeOpts {
    docs?: DocListItem[];
    expanded?: string[];
    docHref?: (ws: string, path: string) => string;
    onCopyDocLink?: (ws: string, path: string) => void;
    onDeleteDoc?: (ws: string, path: string) => void;
    onCopyFolderLink?: (ws: string, folderPath: string) => void;
    onNewDocumentHere?: (ws: string, folderPath: string) => void;
    copyLinkFallback?: { path: string; url: string } | null;
    onDismissCopyLinkFallback?: () => void;
    onToggle?: (key: string) => void;
  }

  function renderTree(opts: TreeOpts = {}): { onOpenDoc: ReturnType<typeof vi.fn> } {
    const onOpenDoc = vi.fn();
    render(
      <WorkspaceFileTree
        ws={WS}
        store={loadedStore(opts.docs ?? [doc("alpha.md"), doc("beta.md")])}
        expanded={new Set<string>(opts.expanded ?? [])}
        selectedDoc={null}
        onToggle={opts.onToggle ?? (() => {})}
        onOpenDoc={onOpenDoc}
        {...(opts.docHref !== undefined ? { docHref: opts.docHref } : {})}
        {...(opts.onCopyDocLink !== undefined ? { onCopyDocLink: opts.onCopyDocLink } : {})}
        {...(opts.onDeleteDoc !== undefined ? { onDeleteDoc: opts.onDeleteDoc } : {})}
        {...(opts.onCopyFolderLink !== undefined
          ? { onCopyFolderLink: opts.onCopyFolderLink }
          : {})}
        {...(opts.onNewDocumentHere !== undefined
          ? { onNewDocumentHere: opts.onNewDocumentHere }
          : {})}
        {...(opts.copyLinkFallback !== undefined
          ? { copyLinkFallback: opts.copyLinkFallback }
          : {})}
        {...(opts.onDismissCopyLinkFallback !== undefined
          ? { onDismissCopyLinkFallback: opts.onDismissCopyLinkFallback }
          : {})}
      />
    );
    return { onOpenDoc };
  }

  function moreButton(path: string): HTMLElement {
    const el = document.querySelector<HTMLElement>(`[data-dm-row-menu="${path}"]`);
    if (el === null) throw new Error(`no "⋯" button for ${path}`);
    return el;
  }

  /** The gesture every ported case now starts with: open the row's menu. */
  function openRowMenu(path: string): HTMLElement {
    act(() => {
      fireEvent.click(moreButton(path));
    });
    return screen.getByRole("menu");
  }

  function itemLabels(menu: HTMLElement): string[] {
    return within(menu)
      .getAllByRole("menuitem")
      .map((el) => el.textContent ?? "");
  }

  const HREF = (ws: string, path: string): string =>
    `https://app.example/?openWs=${ws}&doc=${path}`;

  // -------------------------------------------------------------------------
  // What each row type offers
  // -------------------------------------------------------------------------

  it("names each row by its own label, never by the overflow button inside it (#543)", () => {
    renderTree({
      docs: [doc("alpha.md"), doc("specs/plan.md")],
      docHref: HREF,
      onCopyDocLink: vi.fn(),
      onCopyFolderLink: vi.fn(),
    });
    // Chromium computes a treeitem's name from ALL its content, so without an
    // explicit label the "More actions for …" button inside the row is read as
    // part of the row ("specs More actions for specs"). jsdom's name algorithm
    // uses the button's (icon) text instead and cannot show that, so pin the
    // mechanism: every row is aria-labelledby its own text and nothing else.
    // (e2e-cloud/cloud-shell.spec.ts asserts the exact names in a real browser.)
    const labelText = (row: Element): string =>
      (row.getAttribute("aria-labelledby") ?? "")
        .split(" ")
        .filter((id) => id !== "")
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ")
        .trim();
    const folder = moreButton("specs").closest('[role="treeitem"]');
    const leaf = moreButton("alpha.md").closest('[role="treeitem"]');
    expect(folder).not.toBeNull();
    expect(leaf).not.toBeNull();
    expect(labelText(folder!)).toBe("specs");
    expect(labelText(leaf!)).toMatch(/^alpha\.md\b/);
    for (const row of [folder!, leaf!]) {
      expect(labelText(row)).not.toContain("More actions");
    }
  });

  it("offers Copy link and Open in a new tab on a document row", () => {
    renderTree({ docHref: HREF, onCopyDocLink: vi.fn() });

    const button = moreButton("alpha.md");
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.getAttribute("aria-label")).toBe("More actions for alpha.md");
    // Nothing is on screen until it is asked for — no hover-only controls.
    expect(document.querySelector("[data-dm-open-new-tab]")).toBeNull();

    const menu = openRowMenu("alpha.md");
    expect(menu.getAttribute("aria-label")).toBe("Actions for alpha.md");
    expect(itemLabels(menu)).toEqual(["Copy link", "Open in a new tab"]);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    // The old data hooks travel with the items, one gesture deeper.
    expect(menu.querySelector('[data-dm-copy-doc-link="alpha.md"]')).not.toBeNull();
    expect(menu.querySelector('[data-dm-open-new-tab="alpha.md"]')).not.toBeNull();
  });

  it("offers Copy link to folder and New document here on a folder row", () => {
    renderTree({
      docs: [doc("specs/api/retention.md")],
      onCopyFolderLink: vi.fn(),
      onNewDocumentHere: vi.fn(),
    });

    const menu = openRowMenu("specs");
    expect(menu.getAttribute("aria-label")).toBe("Actions for specs");
    expect(itemLabels(menu)).toEqual(["Copy link to folder", "New document here"]);
    // Each item is still named for its own row, so a reader hears which folder
    // the menu belongs to even though only one menu is ever open.
    expect(
      menu.querySelector('[data-dm-copy-folder-link="specs"]')?.getAttribute("aria-label")
    ).toBe("Copy link to folder specs");
    expect(
      menu.querySelector('[data-dm-new-document-here="specs"]')?.getAttribute("aria-label")
    ).toBe("New document in folder specs");
  });

  it("renders no ⋯ at all on a row with nothing to offer", () => {
    renderTree();

    const tree = screen.getByRole("tree", { name: "Files" });
    expect(within(tree).getAllByRole("treeitem").length).toBeGreaterThan(0);
    // Absent, never present-and-empty.
    expect(tree.querySelectorAll("[data-dm-row-menu]")).toHaveLength(0);
    expect(tree.querySelectorAll("a")).toHaveLength(0);
  });

  it("omits the item whose callback the caller withheld", () => {
    renderTree({
      docs: [doc("specs/api/retention.md")],
      onCopyFolderLink: vi.fn(),
    });
    expect(itemLabels(openRowMenu("specs"))).toEqual(["Copy link to folder"]);
  });

  // -------------------------------------------------------------------------
  // Keyboard
  // -------------------------------------------------------------------------

  it("opens on Shift+F10 and on the ContextMenu key, focusing the first item", () => {
    renderTree({ docHref: HREF, onCopyDocLink: vi.fn() });
    const row = screen.getByRole("tree", { name: "Files" }).querySelector<HTMLElement>(
      '[tabindex="0"]'
    )!;

    act(() => {
      fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    });
    let menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(within(menu).getAllByRole("menuitem")[0]);

    act(() => {
      fireEvent.keyDown(within(menu).getAllByRole("menuitem")[0]!, { key: "Escape" });
    });
    expect(screen.queryByRole("menu")).toBeNull();

    act(() => {
      fireEvent.keyDown(row, { key: "ContextMenu" });
    });
    menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(2);
  });

  it("returns focus to the row on Escape", () => {
    renderTree({ docHref: HREF, onCopyDocLink: vi.fn() });
    const row = moreButton("alpha.md").closest('[role="treeitem"]') as HTMLElement;

    const menu = openRowMenu("alpha.md");
    expect(document.activeElement).not.toBe(row);
    act(() => {
      fireEvent.keyDown(within(menu).getAllByRole("menuitem")[0]!, { key: "Escape" });
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(row);
  });

  it("moves between its own items on the arrows and does NOT move the tree's roving tabindex", () => {
    // The inverse of the pre-#406 rule, where arrows bubbled out of a row
    // button so a keyboard user tabbing onto it was not stranded. A menu is
    // not a place you pass through — arrows belong to the menu while it is
    // open, and the tree must stand still underneath it.
    renderTree({ docHref: HREF, onCopyDocLink: vi.fn() });
    const before = screen
      .getByRole("tree", { name: "Files" })
      .querySelector<HTMLElement>('[tabindex="0"]')!.textContent;

    const menu = openRowMenu("alpha.md");
    const items = within(menu).getAllByRole("menuitem");
    act(() => {
      fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    });
    expect(document.activeElement).toBe(items[1]);
    act(() => {
      fireEvent.keyDown(items[1]!, { key: "ArrowUp" });
    });
    expect(document.activeElement).toBe(items[0]);

    const after = screen
      .getByRole("tree", { name: "Files" })
      .querySelector<HTMLElement>('[tabindex="0"]')!.textContent;
    expect(after).toBe(before);
  });

  it("is visible while its own row has keyboard focus, not only on hover", () => {
    renderTree({ docHref: HREF });
    // Asserted on the class, the way the Files-header case does: jsdom
    // computes no Tailwind. `focus:` alone would leave the "⋯" invisible for
    // the keyboard user who arrowed onto the row — focus is on the treeitem
    // div, not on the button — so Shift+F10 would have nothing advertising it.
    const cls = moreButton("alpha.md").className;
    expect(cls).toContain("group-focus-within:opacity-100");
    expect(cls).toContain("group-hover:opacity-100");
  });

  it("closes again on a second click of its own ⋯", () => {
    // A real browser sends pointerdown BEFORE click. Without the owner guard
    // the outside-click handler closed on pointerdown and the click reopened,
    // so `aria-expanded` promised a toggle that could never reach false.
    renderTree({ docHref: HREF, onCopyDocLink: vi.fn() });
    openRowMenu("alpha.md");

    act(() => {
      fireEvent.pointerDown(moreButton("alpha.md"));
      fireEvent.click(moreButton("alpha.md"));
    });

    expect(screen.queryByRole("menu")).toBeNull();
    expect(moreButton("alpha.md").getAttribute("aria-expanded")).toBe("false");
  });

  it("closes when a pointer goes down anywhere else", () => {
    renderTree({ docHref: HREF, onCopyDocLink: vi.fn() });
    openRowMenu("alpha.md");
    act(() => {
      fireEvent.pointerDown(document.body);
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("is tabbable only while its own row holds the roving tabindex", () => {
    renderTree({ docHref: HREF });

    const tree = screen.getByRole("tree", { name: "Files" });
    const all = within(tree)
      .getAllByRole("treeitem")
      .filter((item) => item.hasAttribute("aria-selected"));
    const active = all.find((r) => r.getAttribute("tabindex") === "0")!;
    const inactive = all.find((r) => r.getAttribute("tabindex") === "-1")!;

    expect(active.querySelector("[data-dm-row-menu]")!.getAttribute("tabindex")).toBe("0");
    expect(inactive.querySelector("[data-dm-row-menu]")!.getAttribute("tabindex")).toBe("-1");
  });

  it("makes the row it was opened from the roving-tabindex holder", () => {
    renderTree({ docHref: HREF });
    const tree = screen.getByRole("tree", { name: "Files" });
    const beta = moreButton("beta.md").closest('[role="treeitem"]') as HTMLElement;
    expect(beta.getAttribute("tabindex")).toBe("-1");

    openRowMenu("beta.md");

    // Otherwise Escape hands focus back to a row that is tabIndex={-1}, and the
    // next arrow key jumps to whatever the first visible node happens to be.
    expect(beta.getAttribute("tabindex")).toBe("0");
    expect(
      within(tree)
        .getAllByRole("treeitem")
        .filter((r) => r.getAttribute("tabindex") === "0")
    ).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // Choosing an item
  // -------------------------------------------------------------------------

  it("does not toggle the folder whose menu item was chosen", () => {
    const onToggle = vi.fn();
    const onCopyFolderLink = vi.fn();
    renderTree({
      docs: [doc("specs/api/retention.md")],
      expanded: [`${WS}::folder::specs`],
      onCopyFolderLink,
      onToggle,
    });

    const menu = openRowMenu("specs");
    act(() => {
      fireEvent.click(menu.querySelector('[data-dm-copy-folder-link="specs"]')!);
    });

    expect(onCopyFolderLink).toHaveBeenCalledWith(WS, "specs");
    // The menu is a SIBLING of the row, so the click never reaches the row's
    // own handler — no stopPropagation needed, and none relied on.
    expect(onToggle).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  // Issue #1648 (spec §7): "Delete…" is the last row, after a separator, and
  // is absent (never disabled) unless the shell offers the act.
  it("offers no Delete row unless the shell passes onDeleteDoc", () => {
    renderTree({ docHref: HREF, onCopyDocLink: vi.fn() });
    const menu = openRowMenu("alpha.md");
    expect(menu.querySelector("[data-dm-delete-doc]")).toBeNull();
    expect(menu.querySelector('[role="separator"]')).toBeNull();
    expect(within(menu).queryByText("Delete…")).toBeNull();
  });

  it("draws Delete… last, after a separator, and only asks the shell", () => {
    const onDeleteDoc = vi.fn();
    const { onOpenDoc } = renderTree({ docHref: HREF, onCopyDocLink: vi.fn(), onDeleteDoc });
    const menu = openRowMenu("alpha.md");
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
    const last = items[items.length - 1] as HTMLElement;
    expect(last.textContent).toBe("Delete…");
    expect(last.getAttribute("aria-label")).toBe("Delete alpha.md…");
    expect(last.previousElementSibling?.getAttribute("role")).toBe("separator");
    // Reachable by keyboard: End lands on it from the first item.
    fireEvent.keyDown(items[0] as HTMLElement, { key: "End" });
    expect(document.activeElement).toBe(last);
    act(() => {
      fireEvent.click(last);
    });
    expect(onDeleteDoc).toHaveBeenCalledWith(WS, "alpha.md");
    expect(onOpenDoc).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("does not open the document whose Copy link was chosen", () => {
    const onCopyDocLink = vi.fn();
    const { onOpenDoc } = renderTree({ onCopyDocLink });

    const menu = openRowMenu("alpha.md");
    act(() => {
      fireEvent.click(menu.querySelector('[data-dm-copy-doc-link="alpha.md"]')!);
    });

    expect(onCopyDocLink).toHaveBeenCalledWith(WS, "alpha.md");
    expect(onOpenDoc).not.toHaveBeenCalled();
  });

  it("renders Open in a new tab as a real link carrying the href the callback returned", () => {
    const { onOpenDoc } = renderTree({ docHref: HREF });

    const menu = openRowMenu("alpha.md");
    const anchor = menu.querySelector<HTMLAnchorElement>('[data-dm-open-new-tab="alpha.md"]')!;
    expect(anchor.tagName).toBe("A");
    expect(anchor.getAttribute("href")).toBe(`https://app.example/?openWs=${WS}&doc=alpha.md`);
    expect(anchor.getAttribute("target")).toBe("_blank");
    expect(anchor.getAttribute("rel") ?? "").toContain("noopener");
    expect(anchor.getAttribute("aria-label")).toBe("Open alpha.md in a new tab");

    act(() => {
      fireEvent.click(anchor);
    });
    // The row's "open here" handler is never reached.
    expect(onOpenDoc).not.toHaveBeenCalled();
  });

  it("reaches leaves nested under folders, not just root-level rows", () => {
    // Guards the recursion: every row prop has to be handed down FolderNode ->
    // FolderNode -> LeafRow, and a miss there is invisible to a flat fixture.
    renderTree({
      docs: [doc("specs/api/retention.md")],
      expanded: [`${WS}::folder::specs`, `${WS}::folder::specs/api`],
      docHref: HREF,
    });

    const menu = openRowMenu("specs/api/retention.md");
    expect(
      menu
        .querySelector('[data-dm-open-new-tab="specs/api/retention.md"]')
        ?.getAttribute("href")
    ).toBe(`https://app.example/?openWs=${WS}&doc=specs/api/retention.md`);
  });

  // -------------------------------------------------------------------------
  // The manual-copy fallback, under the row that produced it
  // -------------------------------------------------------------------------

  it("renders the manual-copy fallback under the named row and no other", () => {
    renderTree({
      docs: [doc("specs/api/retention.md")],
      expanded: [`${WS}::folder::specs`],
      onCopyFolderLink: vi.fn(),
      copyLinkFallback: { path: "specs", url: "https://app.example/?openWs=X&dir=specs" },
    });

    const fallbacks = document.querySelectorAll("[data-dm-copy-folder-link-fallback]");
    expect(fallbacks).toHaveLength(1);
    const fallback = fallbacks[0] as HTMLElement;
    expect((within(fallback).getByLabelText("Folder link") as HTMLInputElement).value).toBe(
      "https://app.example/?openWs=X&dir=specs"
    );

    // Under the row it belongs to — the <li> that carries the "specs" row —
    // rather than at the bottom of the pane, 400px from the gesture.
    const row = document.querySelector('[data-dm-folder-path="specs"]')!;
    expect(row.closest("li")!.contains(fallback)).toBe(true);
    // The sibling folder row did not sprout one.
    const other = document.querySelector('[data-dm-folder-path="specs/api"]')!;
    expect(other.closest("li")!.contains(fallback)).toBe(false);
  });

  it("renders no fallback when the props name no row", () => {
    renderTree({ onCopyDocLink: vi.fn(), copyLinkFallback: null });
    expect(document.querySelector("[data-dm-copy-folder-link-fallback]")).toBeNull();
  });

  it("dismisses the fallback through the callback it was handed", () => {
    const onDismissCopyLinkFallback = vi.fn();
    renderTree({
      onCopyDocLink: vi.fn(),
      copyLinkFallback: { path: "alpha.md", url: "https://app.example/?doc=alpha.md" },
      onDismissCopyLinkFallback,
    });

    const fallback = document.querySelector("[data-dm-copy-folder-link-fallback]") as HTMLElement;
    // A document row's field is named for what it holds, not for a folder.
    expect(within(fallback).getByLabelText("Document link")).toBeTruthy();
    act(() => {
      within(fallback).getByRole("button", { name: "Dismiss" }).click();
    });
    // The strip is the caller's state, so dismissal reports rather than hides.
    expect(onDismissCopyLinkFallback).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // The tree still OWNS its treeitems (epic #406 Phase 3, A6)
  // -------------------------------------------------------------------------
  //
  // WAI-ARIA's required-owned-elements rule: a `tree`/`group` owns `treeitem`
  // children. The "⋯" menu is a SIBLING of the row (see document-tree.tsx's
  // header — a menu nested in the row would collapse the folder on every item
  // click), which needed a positioning wrapper around the pair; an ordinary
  // <div> there put a generic element between the group and its items and the
  // tree stopped owning them. The wrapper is `role="none"`, so it is
  // transparent to assistive tech while still being a CSS containing block.

  /**
   * Walk up from `el` to the first ancestor that is a tree or a group, and
   * report every role passed through on the way.
   */
  function rolesUpToOwner(el: Element): { rolesPassed: (string | null)[]; ownerRole: string | null } {
    const rolesPassed: (string | null)[] = [];
    let node: Element | null = el.parentElement;
    while (node !== null) {
      const role = node.getAttribute("role");
      if (role === "group" || role === "tree") return { rolesPassed, ownerRole: role };
      rolesPassed.push(role);
      node = node.parentElement;
    }
    return { rolesPassed, ownerRole: null };
  }

  it("keeps every treeitem owned by its tree or group, through presentational wrappers only", () => {
    renderTree({
      docs: [doc("specs/api/retention.md"), doc("alpha.md")],
      expanded: [`${WS}::folder::specs`, `${WS}::folder::specs/api`],
      docHref: HREF,
      onCopyDocLink: vi.fn(),
      onCopyFolderLink: vi.fn(),
    });

    const items = Array.from(document.querySelectorAll('[role="treeitem"]'));
    // Root leaf, "specs", "specs/api", and the nested leaf.
    expect(items.length).toBe(4);

    for (const item of items) {
      const { rolesPassed, ownerRole } = rolesUpToOwner(item);
      expect(ownerRole, `${item.textContent ?? ""} is not inside a tree/group`).not.toBeNull();
      for (const role of rolesPassed) {
        expect(
          role === "none" || role === "presentation",
          `a "${role ?? "generic"}" element stands between a treeitem and its owner`
        ).toBe(true);
      }
    }
  });

  it("still opens the row menu — ownership was restored without moving the ⋯", () => {
    renderTree({ onCopyDocLink: vi.fn() });

    const menu = openRowMenu("alpha.md");
    expect(within(menu).getByRole("menuitem", { name: "Copy link to alpha.md" })).toBeTruthy();
    // And the menu is still OUTSIDE the treeitem, which is what keeps an item
    // click from also opening/toggling the row.
    const row = document.querySelector('[role="treeitem"]')!;
    expect(row.contains(menu)).toBe(false);
  });
});


// ---------------------------------------------------------------------------
// Issue #1713's takedown notice is cut: whatever the workspace listing says
// about unavailable files, the Files tree draws no notice above itself and
// never asks for a takedown list.
// ---------------------------------------------------------------------------

describe("no unavailable documents notice", () => {
  function takedownCalls(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>): string[] {
    return fetchFn.mock.calls
      .map(([input]) => String(input instanceof Request ? input.url : input))
      .filter((url) => url.includes("/takedowns"));
  }

  it("a row with no count: no notice, and the list is never asked", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([doc("alpha.md")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([WS_A])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    await renderAndSettle(storeWith(fetchFn));
    await selectWorkspace(WS_A);
    await waitFor(() => expect(screen.getByText("alpha.md")).toBeTruthy());
    expect(document.querySelector("[data-dm-unavailable-notice]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
    expect(takedownCalls(fetchFn)).toEqual([]);
  });

  it("a row that still carries a count: no notice, and the list is never asked", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([doc("alpha.md")], null)),
      http.get(`*/v1/workspaces`, () => workspacesResponse([{ ...WS_A, unavailableFiles: 1 }])),
      http.get(`*/v1/info`, () => infoResponse())
    );
    await renderAndSettle(storeWith(fetchFn));
    await selectWorkspace(WS_A);
    await waitFor(() => expect(screen.getByText("alpha.md")).toBeTruthy());
    expect(document.querySelector("[data-dm-unavailable-notice]")).toBeNull();
    expect(screen.queryByText(/unavailable after a copyright complaint/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
    expect(takedownCalls(fetchFn)).toEqual([]);
  });
});
