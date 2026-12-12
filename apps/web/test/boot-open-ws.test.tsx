// @vitest-environment jsdom
//
// End-to-end boot tests for the ?openWs query-parameter behaviour (STORY-003).
// Verifies that on boot the App reads the param from window.location.search,
// auto-selects the named workspace (sets selectedWs) when it exists — keeping
// `?openWs=` in the address as that workspace's Home URL (issue #468) — falls
// through silently (and strips the param) when it does not, and never fires
// replaceState on a no-param boot.
// Token-leak guard: TOKEN must never appear in the rendered HTML.

import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

// Two distinct workspaces used across all cases.
const WS_A = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", path: "/Users/maya/notes" });
const WS_B = wsSummary({ ws: "01WSBBBBBBBBBBBBBBBBBBBBBB", path: "/Users/maya/plans" });

// A known doc path returned in the docs page response for WS_A.
const WS_A_DOC_PATH = "readme.md";

// Last path segment for each workspace (what WorkspaceList renders).
const WS_A_SEGMENT = WS_A.path.split("/").filter((s) => s.length > 0).pop() ?? WS_A.path;
const WS_B_SEGMENT = WS_B.path.split("/").filter((s) => s.length > 0).pop() ?? WS_B.path;

/** Build a connection store over a routed fetch stub. */
function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

/** Render <App> and settle the initial connect attempt. */
async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

/**
 * Build a routed fetch that serves:
 *  - a workspace list (may include WS_A)
 *  - a docs page for WS_A with WS_A_DOC_PATH
 *  - info endpoint
 */
function makeRoutedFetch(workspaces: WorkspaceSummary[]): ReturnType<typeof mswFetch> {
  return mswFetch(
    http.all(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
      docsPageResponse([{ path: WS_A_DOC_PATH, byteSize: 1024, modifiedAt: "2026-06-01T00:00:00.000Z" }], null)
    ),
    http.all("*/v1/workspaces", () => workspacesResponse(workspaces)),
    http.all("*/v1/info", () => infoResponse())
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // Restore location to a clean state after each test.
  window.history.pushState(null, "", "/");
});

// ---------------------------------------------------------------------------
// Case 1: openWs present and known — workspace auto-selects
// ---------------------------------------------------------------------------

describe("case 1: openWs present and known", () => {
  beforeEach(() => {
    window.history.pushState(null, "", `/?openWs=${WS_A.ws}`);
  });

  it("auto-selects WS_A (aria-selected='true') and keeps openWs as the Home address", async () => {
    const fetchFn = makeRoutedFetch([WS_A, WS_B]);
    const store = storeWith(fetchFn);

    await renderAndSettle(store);

    // Wait for the workspace listbox to render with both workspaces.
    const listbox = await openWorkspacePicker();
    await waitFor(() => {
      expect(within(listbox).getAllByRole("option").length).toBeGreaterThanOrEqual(1);
    });

    // The auto-open effect fires after workspaces load — wait for WS_A's option
    // to become aria-selected="true" (the shell calls setSelectedWs(hint)).
    await waitFor(() => {
      const option = within(listbox).getAllByRole("option").find(
        (o) => (o.textContent ?? "").includes(WS_A_SEGMENT)
      );
      if (option === undefined) throw new Error(`no workspace option for ${WS_A_SEGMENT}`);
      expect(option.getAttribute("aria-selected")).toBe("true");
    });

    // The onboarding empty state must NOT appear (workspaces are present).
    expect(screen.queryByText("Add a folder to get started")).toBeNull();

    // STORY-003 core AC: the auto-opened workspace's DOCUMENT LIST must be shown
    // in the Files pane. This requires the boot effect to call treeStore.ensureWorkspace —
    // selecting the workspace alone is not enough. Asserting the doc row renders guards
    // the regression where auto-select happened but docs were never fetched.
    await screen.findByText(WS_A_DOC_PATH);

    // Verify no permanent "Loading documents…" remains in the Files tree.
    const filesTree = screen.queryByRole("tree", { name: "Files" });
    if (filesTree !== null) {
      within(filesTree).queryAllByText("Loading documents…").forEach((el) => {
        throw new Error(`WS_A still shows a loading state: ${el.textContent}`);
      });
    }

    // Issue #468: `?openWs=<ws>` is the workspace HOME address, not a boot-only
    // hint — it stays in the address bar so Home can be bookmarked, shared and
    // reloaded in place. (Before #468 this boot stripped it and Home had no URL.)
    // Waited for past the doc row, so every effect of the boot has run.
    expect(new URLSearchParams(window.location.search).get("openWs")).toBe(WS_A.ws);
    expect(new URLSearchParams(window.location.search).has("doc")).toBe(false);

    // Token must never appear in the rendered HTML.
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// Case 2: openWs present but unknown (not in the workspace list)
// ---------------------------------------------------------------------------

describe("case 2: openWs present but unknown", () => {
  beforeEach(() => {
    window.history.pushState(null, "", "/?openWs=GHOST");
  });

  it("renders the default landing without an alert, no ghost node, and strips openWs", async () => {
    // Only WS_A and WS_B are served — GHOST is not in the list.
    const fetchFn = makeRoutedFetch([WS_A, WS_B]);
    const store = storeWith(fetchFn);

    await renderAndSettle(store);

    // Workspace listbox renders normally.
    const listbox = await openWorkspacePicker();
    await waitFor(() => {
      // Both real workspaces appear in the listbox.
      const options = within(listbox).getAllByRole("option");
      expect(options.some((o) => (o.textContent ?? "").includes(WS_A_SEGMENT))).toBe(true);
    });

    // No error alert must appear — unknown hint is a silent no-op.
    expect(screen.queryByRole("alert")).toBeNull();

    // No GHOST-keyed option should be present in the listbox.
    const options = within(listbox).getAllByRole("option");
    for (const option of options) {
      expect(option.textContent ?? "").not.toContain("GHOST");
    }

    // openWs must still be stripped even when the workspace is not found.
    await waitFor(() => {
      expect(window.location.search).not.toContain("openWs");
    });

    // Token guard.
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// Case 3: no openWs — replaceState must NOT be called
// ---------------------------------------------------------------------------

describe("case 3: no openWs param", () => {
  beforeEach(() => {
    window.history.pushState(null, "", "/");
  });

  it("renders the default landing and never calls replaceState", async () => {
    const replaceStateSpy = vi.spyOn(window.history, "replaceState");

    const fetchFn = makeRoutedFetch([WS_A, WS_B]);
    const store = storeWith(fetchFn);

    await renderAndSettle(store);

    // Wait for workspaces to load to ensure the effect has run.
    const listbox = await openWorkspacePicker();
    await waitFor(() => {
      expect(within(listbox).getAllByRole("option").some(
        (o) => (o.textContent ?? "").includes(WS_A_SEGMENT)
      )).toBe(true);
    });

    // replaceState must not have been called (the early-return guard prevents it).
    expect(replaceStateSpy).not.toHaveBeenCalled();

    // Token guard.
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});
