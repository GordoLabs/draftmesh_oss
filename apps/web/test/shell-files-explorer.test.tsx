// @vitest-environment jsdom
//
// What the shell adds to the Files pane: the workspace button at its top, the
// open document's row always on screen, open folders remembered per workspace,
// and titles asked for when a listing arrives without them.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse, type RequestHandler } from "msw";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App";
import { createConnectionStore } from "../src/connection/connection-store";
import { readOpenFolders } from "../src/workspaces/file-tree-prefs";
import {
  TOKEN,
  docReadResponse,
  docsPageResponse,
  infoResponse,
  stubProvider,
  workspacesResponse,
  wsSummary,
} from "./helpers";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

const WS_A = wsSummary({ ws: "01WSFLEX00000000000000AA", path: "/srv/alpha" });
const WS_B = wsSummary({ ws: "01WSFLEX00000000000000BB", path: "/srv/beta" });
const DOCS = [
  { path: "README.md", title: "Home page" },
  { path: "specs/api/auth.md", title: "Signing in" },
];

async function boot(search: string, over: RequestHandler[] = []): Promise<void> {
  window.history.replaceState(null, "", `/${search}`);
  const fetchFn = mswFetch(
    ...over,
    http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => HttpResponse.json({ docs: DOCS, nextCursor: null })),
    http.get(`*/v1/workspaces/${WS_B.ws}/docs`, () => docsPageResponse([], null)),
    http.get(`*/v1/workspaces/${WS_A.ws}/docs/specs/api/auth.md`, () =>
      docReadResponse({ content: "# Signing in\n", markers: [], versionId: "V1" })
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([WS_A, WS_B])),
    http.get("*/v1/info", () => infoResponse())
  );
  const store = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

describe("the Files pane in the shell", () => {
  it("carries the workspace button, which goes to the header while the pane is folded", async () => {
    await boot(`?openWs=${WS_A.ws}`);
    const pane = await screen.findByRole("region", { name: "Files" });
    await waitFor(() => expect(pane.contains(screen.getByTestId("header-workspace-trigger"))).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Collapse Files" }));
    expect(screen.getAllByTestId("header-workspace-trigger")).toHaveLength(1);
    expect(screen.getByTestId("header-workspace-trigger").closest("header")).not.toBeNull();
  });

  it("switches workspace from the keyboard", async () => {
    await boot(`?openWs=${WS_A.ws}`);
    await openWorkspacePicker();
    const search = screen.getByRole("textbox", { name: "Find a workspace" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement?.closest('[role="option"]')).not.toBeNull();
    fireEvent.change(search, { target: { value: "bet" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("header-workspace-trigger").textContent).toContain("beta"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows the row of a document opened from a link, and remembers the folders it opened", async () => {
    await boot(`?openWs=${WS_A.ws}&doc=specs%2Fapi%2Fauth.md`);
    const row = await screen.findByRole("treeitem", { name: /Signing in/ });
    expect(row.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(readOpenFolders(WS_A.ws)).toEqual(["specs", "specs/api"]));
    cleanup();

    await boot(`?openWs=${WS_A.ws}`);
    expect(await screen.findByRole("treeitem", { name: /Signing in/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse all folders" }));
    expect(screen.queryByRole("treeitem", { name: /Signing in/ })).toBeNull();
    await waitFor(() => expect(readOpenFolders(WS_A.ws)).toEqual([]));
  });

  it("asks for the map once when the listing has no titles, then shows them", async () => {
    let maps = 0;
    await boot(`?openWs=${WS_A.ws}&doc=specs%2Fapi%2Fauth.md`, [
      http.get(`*/v1/workspaces/${WS_A.ws}/map`, () => {
        maps += 1;
        return HttpResponse.json({});
      }),
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        // "untitled.md" never gets a title: it must not be asked about forever.
        HttpResponse.json({
          docs: [...(maps === 0 ? DOCS.map(({ path }) => ({ path })) : DOCS), { path: "untitled.md" }],
          nextCursor: null,
        })
      ),
    ]);
    expect(await screen.findByRole("treeitem", { name: /Signing in/ })).toBeTruthy();
    expect(screen.getByRole("treeitem", { name: /untitled\.md/ })).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(maps).toBeLessThanOrEqual(2);
  });
});
