// @vitest-environment jsdom
//
// Rendered-state tests for the new three-pane shell (Workspaces rail + Files pane).
// Every scenario's UI half: sync state is calm, empty states are success
// states, pagination never silently truncates, envelope messages render
// verbatim — and in every test the token never reaches the DOM and no
// user-facing copy mentions git.
//
// New shell DOM contract (2026-06 redesign):
//   - Workspaces = <ul role="listbox" aria-label="Workspaces"> with
//     <li role="option"><button>…</button></li>. Option text = last path segment.
//   - SELECTING a workspace triggers its docs GET and shows the Files tree.
//   - Files tree = <ul role="tree" aria-label="Files"> (appears after WS selected).
//   - Single-select: only one workspace's docs are shown at a time.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocListItem, WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { bucketDocCount, type Telemetry } from "../src/connection/telemetry";
import {
  formatModifiedAt,
  syncStateLabel,
  OnboardingEmptyState,
} from "../src/ui/workspace-screens";

describe("first run with no workspaces", () => {
  it("offers creation, and nothing about administration or invitations", () => {
    const onCreateWorkspace = vi.fn();
    render(<OnboardingEmptyState onCreateWorkspace={onCreateWorkspace} />);
    expect(screen.getByRole("heading", { name: "No workspaces in your list yet" })).toBeTruthy();
    expect(screen.getByText(/Create one to give your documents and decisions a home/)).toBeTruthy();
    expect(screen.queryByText(/Administration/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Invite your team" })).toBeNull();
    expect(screen.queryByRole("button", { name: "See the organization's workspaces" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create a workspace" }));
    expect(onCreateWorkspace).toHaveBeenCalledOnce();
  });

  it("renders no create button when the shell passes no handler", () => {
    render(<OnboardingEmptyState />);
    expect(screen.getByText("No workspaces in your list yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create a workspace" })).toBeNull();
  });
});
import {
  TOKEN,
  stubProvider,
  infoResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  notFoundResponse,
  wsSummary,
} from "./helpers";
import { openWorkspacePicker, waitForShell } from "./shell-test-utils";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

const WS_A = wsSummary({ ws: "01WSAAAAAAAAAAAAAAAAAAAAAA", path: "/Users/maya/notes" });
const WS_B = wsSummary({ ws: "01WSBBBBBBBBBBBBBBBBBBBBBB", path: "/Users/maya/plans" });

function doc(path: string): DocListItem {
  return { path, byteSize: 2048, modifiedAt: "2026-06-11T08:30:00.000Z" };
}

/** Build a connected store over a routed fetch stub. */
function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

/** Render <App> and settle the connect attempt the mount effect started. */
async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  render(<App store={store} telemetry={telemetry} />);
  await act(async () => {
    await store.connect();
  });
}

function expectNoTokenAndNoGitInDom(): void {
  const html = document.documentElement.outerHTML;
  expect(html).not.toContain(TOKEN);
  expect(document.body.textContent ?? "").not.toMatch(/\bgit\b|\bcommit\b|\bbranch\b|\bmerge\b/i);
}

/**
 * Select a workspace via the Workspaces listbox (new single-select shell).
 * The option accessible name = the workspace's LAST path segment.
 * Clicking the option button triggers the docs GET and shows the Files tree.
 */
async function pickWorkspace(summary: WorkspaceSummary): Promise<void> {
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

function docsCalls(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>): string[] {
  return fetchFn.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes("/docs"));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("scenario 1: happy path, offline", () => {
  it("two workspaces render in the listbox; selecting one fetches exactly once and renders the returned paths in the Files tree", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    // Flat paths: "meetings/standup.md" becomes folder meetings → leaf standup.md;
    // "plan.md" and "roadmap.md" become root-level leaves.
    const paths = ["meetings/standup.md", "plan.md", "roadmap.md"];
    const tagValues: unknown[] = [];
    const telemetry: Telemetry = {
      emit(_event, tags) {
        tagValues.push(...Object.values(tags ?? {}));
      },
    };
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse(paths.map(doc), null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A, WS_B])),
      http.get("*/v1/info", () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store, telemetry);

    // Both workspace options appear in the listbox (last path segments).
    const listbox = await openWorkspacePicker();
    await waitFor(() => {
      const options = within(listbox).getAllByRole("option");
      expect(options).toHaveLength(2);
      // "notes" is the last segment of /Users/maya/notes
      expect(options.some((o) => (o.textContent ?? "").includes("notes"))).toBe(true);
      // "plans" is the last segment of /Users/maya/plans
      expect(options.some((o) => (o.textContent ?? "").includes("plans"))).toBe(true);
    });

    // No alert before selection (sync-off is a calm state, not an error).
    expect(screen.queryByRole("alert")).toBeNull();

    await pickWorkspace(WS_A);

    // Exactly one docs fetch, for the selected workspace.
    await waitFor(() => expect(docsCalls(fetchFn)).toHaveLength(1));
    expect(docsCalls(fetchFn)[0]).toContain(WS_A.ws);

    // The Files tree renders folder/leaf nodes for the returned paths.
    // "meetings" becomes a folder treeitem; "plan.md" and "roadmap.md" are leaf treeitems.
    await waitFor(() => expect(screen.getByText("meetings")).toBeTruthy());
    expect(screen.getByText("plan.md")).toBeTruthy();
    expect(screen.getByText("roadmap.md")).toBeTruthy();

    // No file path or workspace path ever reaches telemetry tags.
    for (const value of tagValues) {
      expect(String(value)).not.toContain("/Users/maya");
      expect(String(value)).not.toContain(".md");
    }

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

describe("scenario 2: empty document list", () => {
  it("selected empty workspace shows 'No documents yet' with no spinner and no alert", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A])),
      http.get("*/v1/info", () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await waitForShell();
    await pickWorkspace(WS_A);

    await waitFor(() =>
      expect(screen.getByText("No documents yet")).toBeTruthy()
    );
    // Success state: no spinner remains and the error path was never taken.
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

describe("scenario 4: pagination", () => {
  it("drains every page on open — all docs render with no user action and no 'Load more' control", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    // Five flat docs (no subfolders) so the tree renders them all as leaf treeitems.
    const allPaths = ["a.md", "b.md", "c.md", "d.md", "e.md"];
    // Server-side keyset paging at pageSize 2: cursor "c<start>" → start index.
    // Docs requests are handled directly (the handler must read the cursor
    // query param); everything else falls through to the routed stub.
    const fetchFn = mswFetch(
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A])),
      http.get("*/v1/info", () => infoResponse())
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
      return fetchFn(input, init);
    });
    const store = storeWith(wrapped);

    await renderAndSettle(store);
    await waitForShell();
    await pickWorkspace(WS_A);

    // Opening the workspace drains all three pages on its own: every leaf
    // shows up without a single click.
    await waitFor(() => expect(screen.getByText("e.md")).toBeTruthy());
    for (const p of allPaths) {
      expect(screen.getByText(p)).toBeTruthy();
    }

    // The pagination control is gone for good — paging is a wire detail now.
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    // And at exhaustion (nextCursor null) the progress line clears too.
    expect(screen.queryByText(/Loading the rest of the documents/)).toBeNull();
    // The daemon was still paged three times — the drain follows the cursor.
    expect(docsCalls(wrapped)).toHaveLength(3);

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

describe("scenario 5: error envelope vs unreachable", () => {
  it("a 404 envelope renders its message verbatim and is distinct from empty; transport failure offers retry that re-issues", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // (a) 404 not_found envelope: message rendered verbatim, no retry
    // (envelope.retryable is false), not the empty state.
    const distinctMessage = "daemon-distinct-message-404-ui-m8";
    const fetchFn404 = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => notFoundResponse(distinctMessage)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A])),
      http.get("*/v1/info", () => infoResponse())
    );
    const store404 = storeWith(fetchFn404);

    await renderAndSettle(store404);
    await waitForShell();
    await pickWorkspace(WS_A);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(distinctMessage);
    expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
    expect(screen.queryByText("No documents yet")).toBeNull();
    expectNoTokenAndNoGitInDom();

    cleanup();

    // (b) Transport failure: unreachable copy + always a retry, and the click
    // re-issues the docs request through real store wiring.
    // Note: with the tree, "Try again" calls store.retry() which re-opens
    // from page 1 (clean restart). The second attempt succeeds.
    let failDocs = true;
    const routed = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () => docsPageResponse([doc("after-retry.md")], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A])),
      http.get("*/v1/info", () => infoResponse())
    );
    const fetchFnDown = vi.fn<typeof fetch>((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/docs") && failDocs) {
        failDocs = false;
        return Promise.reject(new TypeError("fetch failed"));
      }
      return routed(input, init);
    });
    const storeDown = storeWith(fetchFnDown);

    await renderAndSettle(storeDown);
    await waitForShell();
    await pickWorkspace(WS_A);

    const downAlert = await screen.findByRole("alert");
    expect(downAlert.textContent).toContain("Can't reach DraftMesh right now.");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });

    // Retry re-issued the request: two docs fetches left the client.
    expect(docsCalls(fetchFnDown)).toHaveLength(2);
    await waitFor(() => expect(screen.getByText("after-retry.md")).toBeTruthy());

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

describe("edge: optional fields absent", () => {
  it("a leaf node missing byteSize and modifiedAt renders its filename without broken fields", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([{ path: "bare.md" }], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A])),
      http.get("*/v1/info", () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await waitForShell();
    await pickWorkspace(WS_A);

    // The leaf treeitem renders the filename; absent optional fields are omitted.
    await waitFor(() => expect(screen.getByText("bare.md")).toBeTruthy());
    // Absent optional fields are omitted, never rendered broken.
    expect(document.body.textContent ?? "").not.toContain("undefined");
    expect(document.body.textContent ?? "").not.toContain("NaN");

    expectNoTokenAndNoGitInDom();
  });
});

describe("edge: single-select workspace switching keeps subtrees independent", () => {
  it("select WS_A shows A's docs; select WS_B shows B's docs and A's docs are no longer present", async () => {
    // REWRITE of the old "concurrent workspace expansions" test (invalid under single-select).
    // The new shell is single-select: only the selected workspace's docs are shown.
    // This verifies that switching workspaces replaces the Files tree — no cross-ws bleed.
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS_A.ws}/docs`, () =>
        docsPageResponse([doc("ws-a-only.md")], null)),
      http.get(`*/v1/workspaces/${WS_B.ws}/docs`, () =>
        docsPageResponse([doc("ws-b-only.md")], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS_A, WS_B])),
      http.get("*/v1/info", () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await waitForShell();

    // Select WS_A — only WS_A's docs are shown.
    await pickWorkspace(WS_A);
    await waitFor(() => expect(screen.getByText("ws-a-only.md")).toBeTruthy());
    // WS_B's docs are NOT shown yet.
    expect(screen.queryByText("ws-b-only.md")).toBeNull();

    // Select WS_B — WS_B's docs appear; WS_A's docs are no longer present.
    await pickWorkspace(WS_B);
    await waitFor(() => expect(screen.getByText("ws-b-only.md")).toBeTruthy());
    // WS_A's docs are gone (single-select replaced the Files tree).
    await waitFor(() => expect(screen.queryByText("ws-a-only.md")).toBeNull());

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

describe("syncStateLabel mapping", () => {
  it("maps each wire state to its calm user-facing label; sync-off wins", () => {
    expect(syncStateLabel("local_only", false)).toBe("Sync off");
    expect(syncStateLabel("synced", true)).toBe("In your account");
    expect(syncStateLabel("signing_in", true)).toBe("Signing in…");
    expect(syncStateLabel("local_only", true)).toBe("Local only");
  });
});

describe("formatters are deterministic", () => {
  // Issue #1158: the day is the viewer's LOCAL day — midday instants keep this
  // host-zone independent; local-date-display.test.ts pins the zone-crossing cases.
  it("formatModifiedAt renders a zero-padded YYYY-MM-DD, locale-free", () => {
    expect(formatModifiedAt("2026-06-11T12:00:00.000Z")).toBe("2026-06-11");
    expect(formatModifiedAt("1999-01-02T12:00:00.000Z")).toBe("1999-01-02");
  });

  it("bucketDocCount buckets exact boundaries", () => {
    expect(bucketDocCount(0)).toBe("0");
    expect(bucketDocCount(1)).toBe("1-10");
    expect(bucketDocCount(10)).toBe("1-10");
    expect(bucketDocCount(11)).toBe("11-100");
    expect(bucketDocCount(100)).toBe("11-100");
    expect(bucketDocCount(101)).toBe("101-1000");
    expect(bucketDocCount(1000)).toBe("101-1000");
    expect(bucketDocCount(1001)).toBe("1000+");
  });
});
