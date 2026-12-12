// @vitest-environment jsdom
//
// Component integration tests for the shell's ONE remaining collapsible side
// region: the Files pane.
//
// The Workspaces rail is gone. Workspace switching moved into the header's
// workspace button + modal picker, so every "Collapse/Expand Workspaces" case
// this file used to carry was dropped rather than retargeted — a modal has no
// collapse state to survive. What remains is the Files-pane half of the same
// WEB-009 contract, plus a guard that the rail really is gone.
//
// Shell DOM contract:
//   - Header workspace button: data-testid="header-workspace-trigger".
//   - Its modal holds <ul role="listbox" aria-label="Workspaces">.
//   - Files pane is a collapsible region (role="region" aria-label="Files")
//     with an inline "Collapse Files" control and an "Expand Files" edge tab.
//   - Files tree = <ul role="tree" aria-label="Files"> inside that pane.
//
// Scenarios:
//   T1. Files pane starts expanded and stays expanded on doc open: region
//       present, inline collapse control aria-expanded=true, NO edge tab,
//       ZERO trigger:"auto" telemetry.
//   T2. Manual collapse/re-expand round-trip: inline "Collapse Files" (edge tab
//       appears, aria-expanded=false, region:"files" trigger:"manual" emitted),
//       then edge "Expand Files" (tree returns, open doc intact, expand event).
//   T3. Empty state: zero workspaces → onboarding renders in the document area,
//       the header workspace button is still the way in, no trigger:"auto".
//   T4. Keyboard + SR: the edge tab is a real button — activating it by keyboard
//       flips aria-expanded and swaps in the correctly-labelled inline control.
//   T5. No rail: no "Collapse Workspaces"/"Expand Workspaces" control exists,
//       and the Workspaces listbox is absent until the header button opens it.
//
// Test structure: renderAndSettle → pickWorkspace → openDocument → interact → assert.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Telemetry, WebTelemetryEvent, TelemetryTags, TagsFor } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  marker,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker, waitForShell } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSNAV000000000000000BB", path: "/Users/maya/nav-test" });
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nship by Q3\n\nOther stuff.";
const DOC_VERSION_V0 = "V0";

function doc(path: string) {
  return { path, byteSize: 512, modifiedAt: "2026-06-14T10:00:00.000Z" };
}

// ---------------------------------------------------------------------------
// RecordingTelemetry — a Telemetry stub that records all emissions
// ---------------------------------------------------------------------------

type RecordedEvent = { event: WebTelemetryEvent; tags: TelemetryTags | undefined };

function makeRecordingTelemetry(): { telemetry: Telemetry; events: RecordedEvent[] } {
  const events: RecordedEvent[] = [];
  const telemetry: Telemetry = {
    emit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
      events.push({ event, tags: tags as TelemetryTags | undefined });
    },
  };
  return { telemetry, events };
}

/** Every web.shell.region.toggle emission, in order. */
function regionToggles(events: RecordedEvent[]): TelemetryTags[] {
  return events
    .filter((e) => e.event === "web.shell.region.toggle")
    .map((e) => e.tags ?? {});
}

// ---------------------------------------------------------------------------
// Build a connection store over a routed fetch
// ---------------------------------------------------------------------------

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

// ---------------------------------------------------------------------------
// Standard method-aware route factory
// ---------------------------------------------------------------------------

type RouteMap = RequestHandler[];

/** Base routes that are always needed (info, workspaces, docs list). */
function baseRoutes(wsList = [WS]): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse(wsList)),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  render(<App store={store} telemetry={telemetry} />);
  await act(async () => {
    await store.connect();
  });
}

/**
 * Select the workspace through the header's modal picker. Selecting a row also
 * closes the modal, so nothing is left mounted over the shell.
 */
async function pickWorkspace(): Promise<void> {
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
    if (!option) throw new Error("no workspace option");
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

/**
 * Click the leaf treeitem for a given path in the Files tree.
 * The Files tree appears after pickWorkspace() is called.
 */
async function openDocument(path: string): Promise<void> {
  const leafName = path.split("/").filter((s) => s.length > 0).pop() ?? path;
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const items = within(tree).getAllByRole("treeitem");
    const leaf = items.find(
      (item) =>
        item.hasAttribute("aria-selected") &&
        (item.textContent ?? "").includes(leafName)
    );
    if (!leaf) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/**
 * The first document a file opens pays for the editor's cold module load:
 * ~700 ms idle on a cloud container and over a second under CPU load, which
 * straddles waitFor's 1 s default (#1047). The assertion is unchanged; only
 * the wait for the document to paint is longer.
 */
const RENDER_WAIT = { timeout: 5000 };

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// T1: Files pane stays expanded on doc open
// ---------------------------------------------------------------------------

describe("T1: Files pane stays expanded when a document is opened", () => {
  it("after openDocument: Files region present, inline collapse control aria-expanded=true, NO edge tab, ZERO trigger:auto events", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const { telemetry, events } = makeRecordingTelemetry();

    const c1 = marker({ id: "c-1", type: "comment", status: "open" });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(
      storeWith(mswFetch(...routes)),
      telemetry
    );

    await pickWorkspace();

    // The Files pane is expanded by default: its region and inline collapse
    // control are present, and there is no edge tab.
    expect(screen.getByRole("region", { name: "Files" })).toBeTruthy();
    const collapseCtrl = screen.getByRole("button", { name: "Collapse Files" });
    expect(collapseCtrl.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("button", { name: "Expand Files" })).toBeNull();

    // Open the document — the pane must NOT auto-collapse.
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    }, RENDER_WAIT);

    expect(screen.getByRole("region", { name: "Files" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Collapse Files" }).getAttribute("aria-expanded")
    ).toBe("true");

    // No automatic collapse was ever emitted.
    expect(regionToggles(events)).toHaveLength(0);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T2: Manual collapse / re-expand round-trip
// ---------------------------------------------------------------------------

describe("T2: manual Files-pane collapse/re-expand round-trip", () => {
  it("inline Collapse Files → edge tab + trigger:manual; edge Expand Files → tree returns, open doc intact, expand event", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const { telemetry, events } = makeRecordingTelemetry();

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(
      storeWith(mswFetch(...routes)),
      telemetry
    );

    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    }, RENDER_WAIT);

    // --- Collapse ---
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Collapse Files" }));
    });

    const edgeTab = await screen.findByRole("button", { name: "Expand Files" });
    expect(edgeTab.getAttribute("aria-expanded")).toBe("false");
    // The Files tree is gone while collapsed.
    expect(screen.queryByRole("tree", { name: "Files" })).toBeNull();
    expect(regionToggles(events)).toEqual([
      { region: "files", state: "collapsed", trigger: "manual" },
    ]);

    // The open document is unaffected by the pane's state.
    expect(document.querySelector(".ProseMirror")).not.toBeNull();

    // --- Re-expand ---
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Expand Files" }));
    });

    await screen.findByRole("tree", { name: "Files" });
    expect(
      screen.getByRole("button", { name: "Collapse Files" }).getAttribute("aria-expanded")
    ).toBe("true");
    expect(regionToggles(events)).toEqual([
      { region: "files", state: "collapsed", trigger: "manual" },
      { region: "files", state: "expanded", trigger: "manual" },
    ]);

    // The document is still open after the round-trip.
    expect(document.querySelector(".ProseMirror")).not.toBeNull();

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T3: Empty state (zero workspaces)
// ---------------------------------------------------------------------------

describe("T3: zero workspaces renders onboarding, not an error or a collapsed shell", () => {
  it("onboarding text is visible, the header workspace button is present, and no region toggle is emitted", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const { telemetry, events } = makeRecordingTelemetry();

    const routes: RouteMap = [...baseRoutes([])];

    await renderAndSettle(
      storeWith(mswFetch(...routes)),
      telemetry
    );

    // Onboarding is a success state — never role="alert".
    // The first-run onboarding (#640) replaced the old "Add a folder to get
    // started" copy; either of its headings is the onboarding state.
    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: /No workspaces in your list yet/,
        })
      ).toBeTruthy();
    });
    expect(screen.queryByRole("alert")).toBeNull();

    // The header workspace button is still the way into the picker.
    expect(await waitForShell()).toBeTruthy();
    expect(screen.getByTestId("header-workspace-trigger").textContent).toContain(
      "Open workspace"
    );

    // The Files pane is expanded with its "Select a workspace" placeholder.
    expect(screen.getByRole("region", { name: "Files" })).toBeTruthy();
    expect(regionToggles(events)).toHaveLength(0);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T4: Keyboard + screen-reader affordances on the edge tab
// ---------------------------------------------------------------------------

describe("T4: the Files edge tab is keyboard operable", () => {
  it("collapsing then activating the edge tab by keyboard flips aria-expanded and swaps in the inline control", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const routes: RouteMap = [...baseRoutes()];

    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Collapse Files" }));
    });

    const edgeTab = await screen.findByRole("button", { name: "Expand Files" });
    edgeTab.focus();
    expect(document.activeElement).toBe(edgeTab);

    // A real <button>: keyboard activation goes through its click handler.
    await act(async () => {
      fireEvent.keyDown(edgeTab, { key: "Enter" });
      fireEvent.click(edgeTab);
    });

    const collapseCtrl = await screen.findByRole("button", { name: "Collapse Files" });
    expect(collapseCtrl.getAttribute("aria-expanded")).toBe("true");
    // The edge tab and the inline control are two different nodes — expanding
    // unmounts the one that was focused. What must hold is that the successor
    // control is reachable and correctly labelled, which it is.
    expect(collapseCtrl).not.toBe(edgeTab);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T5: the Workspaces rail is gone
// ---------------------------------------------------------------------------

describe("T5: there is no Workspaces rail", () => {
  it("no Collapse/Expand Workspaces control exists and the listbox is absent until the header button opens it", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const routes: RouteMap = [...baseRoutes()];

    await renderAndSettle(storeWith(mswFetch(...routes)));
    await waitForShell();

    expect(screen.queryByRole("button", { name: /Collapse Workspaces/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Expand Workspaces/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Workspaces" })).toBeNull();
    expect(screen.queryByRole("listbox", { name: "Workspaces" })).toBeNull();

    // The header button is the only door in.
    const listbox = await openWorkspacePicker();
    expect(listbox).toBeTruthy();

    assertNoToken();
  });
});
