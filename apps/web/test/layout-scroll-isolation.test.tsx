// @vitest-environment jsdom
//
// Integration tests for LAYOUT-001: scroll-isolation acceptance criteria.
//
// jsdom does not perform real layout or overflow physics, so these tests assert
// on class tokens/attributes and on DOM-subtree independence — NOT real overflow
// behaviour. True scroll physics (jank at 5,000 lines, no scrollbar when short)
// must be confirmed manually / via a browser e2e.
//
// ACs covered:
//   1. doc-scroll container: data-dm-doc-scroll present, overflow-y-auto + min-h-0,
//      tabindex="0", aria-label "Document".
//   2. Workspaces region has a descendant with overflow-y-auto + min-h-0.
//   3. protected-shell root has h-screen + overflow-hidden; reading-pane <section>
//      carries the load-bearing min-h-0 + overflow-hidden flex clamp.
//   4. doc scroll container and Navigator scroll wrapper are independent DOM
//      subtrees (neither contains the other) — the structural basis of scroll
//      isolation that jsdom can actually verify.
//   5. (mirror of 4 from the Navigator side.)
//   6. Privacy: no raw TOKEN, no @draftmesh/ in body innerHTML.
//   + Edge case: doc scroll region survives Navigator collapse/expand without
//     remounting (scroll position not reset).

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSLAY000000000000000CC", path: "/Users/layout/scroll-test" });
const DOC_PATH = "long-doc.md";

// Several blocks to simulate a tall document.
const DOC_CONTENT = [
  "# Scroll Isolation Test",
  "",
  "First paragraph with enough content to scroll.",
  "",
  "Second paragraph goes here.",
  "",
  "Third paragraph adds more content.",
  "",
  "Fourth paragraph keeps going.",
  "",
  "Fifth paragraph is still here.",
  "",
  "Sixth paragraph at the bottom.",
].join("\n");

function doc(path: string) {
  return { path, byteSize: 512, modifiedAt: "2026-06-18T10:00:00.000Z" };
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

function baseRoutes(): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

function docRoutes(): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" })
    ),
    ...baseRoutes(),
  ];
}

// ---------------------------------------------------------------------------
// Render helpers (modelled verbatim on shell-region-state.test.tsx ~lines 117-153)
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(): Promise<void> {
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox).getAllByRole("option").find((o) => (o.textContent ?? "").includes(lastSegment));
    if (!option) throw new Error(`no workspace option for ${lastSegment}`);
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// AC 1: doc-scroll container attributes
// ---------------------------------------------------------------------------

describe("LAYOUT-001 AC1: doc-scroll container has required attributes", () => {
  it("data-dm-doc-scroll element exists with overflow-y-auto, min-h-0, tabindex=0, aria-label=Document", async () => {
    const store = storeWith(
      mswFetch(...docRoutes())
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Wait for document content to render.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-scroll]")).not.toBeNull();
    });

    const docEl = document.querySelector("[data-dm-doc-scroll]") as HTMLElement;
    expect(docEl).not.toBeNull();
    expect(docEl.className).toContain("overflow-y-auto");
    expect(docEl.className).toContain("min-h-0");
    expect(docEl.getAttribute("tabindex")).toBe("0");
    expect(docEl.getAttribute("aria-label")).toBe("Document");
  });
});

// ---------------------------------------------------------------------------
// AC 2: Workspaces region has a scroll wrapper descendant
// ---------------------------------------------------------------------------

describe("LAYOUT-001 AC2: Workspaces region contains a scroll wrapper", () => {
  it("Workspaces region has a descendant with overflow-y-auto and min-h-0", async () => {
    const store = storeWith(
      mswFetch(...docRoutes())
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-scroll]")).not.toBeNull();
    });

    // The Workspaces rail is gone — the Files pane is the shell's side
    // scroll region, and the isolation guarantee is the same one.
    const workspacesRegion = screen.getByRole("region", { name: "Files" });
    expect(workspacesRegion).not.toBeNull();

    // Find a descendant of the Workspaces region that has overflow-y-auto and min-h-0.
    const descendants = workspacesRegion.querySelectorAll("*");
    const scrollWrapper = Array.from(descendants).find(
      (el) =>
        el.className &&
        typeof el.className === "string" &&
        el.className.includes("overflow-y-auto") &&
        el.className.includes("min-h-0")
    );
    expect(scrollWrapper).not.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// AC 3: protected-shell root has h-screen and overflow-hidden
// ---------------------------------------------------------------------------

describe("LAYOUT-001 AC3: protected-shell root has h-screen and overflow-hidden", () => {
  it("data-testid=protected-shell element className contains h-screen and overflow-hidden", async () => {
    const store = storeWith(
      mswFetch(...baseRoutes())
    );

    await renderAndSettle(store);

    const shell = screen.getByTestId("protected-shell");
    expect(shell.className).toContain("h-screen");
    expect(shell.className).toContain("overflow-hidden");
  });

  it("reading-pane <section> carries the load-bearing min-h-0 + overflow-hidden flex clamp", async () => {
    // Compatibility NFR: 'min-h-0 flex-child clamping is required for the scroll
    // container to bound correctly'. Without min-h-0 on this intermediate flex
    // child the inner doc scroll region would not bound and the page would gain
    // an outer scrollbar — the exact regression LAYOUT-001 prevents. AC3's root
    // check does not cover this section, so assert it explicitly.
    const store = storeWith(
      mswFetch(...docRoutes())
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-scroll]")).not.toBeNull();
    });

    const section = document.querySelector("[data-dm-document-region]") as HTMLElement;
    expect(section).not.toBeNull();
    expect(section.className).toContain("min-h-0");
    expect(section.className).toContain("overflow-hidden");
  });
});

// ---------------------------------------------------------------------------
// AC 4: doc scrollTop does not bleed to Navigator scroll wrapper
// ---------------------------------------------------------------------------

describe("LAYOUT-001 AC4: doc scrollTop is isolated from Workspaces scroll wrapper", () => {
  it("setting docEl.scrollTop=500 does not change navEl.scrollTop", async () => {
    const store = storeWith(
      mswFetch(...docRoutes())
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-scroll]")).not.toBeNull();
    });

    const docEl = document.querySelector("[data-dm-doc-scroll]") as HTMLElement;
    expect(docEl).not.toBeNull();

    // The Workspaces rail is gone — the Files pane is the shell's side
    // scroll region, and the isolation guarantee is the same one.
    const workspacesRegion = screen.getByRole("region", { name: "Files" });
    const descendants = workspacesRegion.querySelectorAll("*");
    const navScrollWrapper = Array.from(descendants).find(
      (el) =>
        el.className &&
        typeof el.className === "string" &&
        el.className.includes("overflow-y-auto") &&
        el.className.includes("min-h-0")
    ) as HTMLElement | undefined;
    expect(navScrollWrapper).not.toBeUndefined();
    const navEl = navScrollWrapper!;

    // The real guarantee jsdom CAN evaluate: the two scroll regions are
    // independent DOM subtrees — neither contains the other. This is what
    // makes their scroll positions genuinely isolated. (A naive scrollTop
    // bleed check is vacuous under jsdom: assigning scrollTop on one element
    // can never affect another regardless of nesting or CSS, so it would pass
    // even if the panes were nested or all overflow classes were removed.)
    expect(navEl.contains(docEl)).toBe(false);
    expect(docEl.contains(navEl)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// AC 5: Workspaces scrollTop does not bleed to doc scroll container
// ---------------------------------------------------------------------------

describe("LAYOUT-001 AC5: Workspaces scrollTop is isolated from doc scroll container", () => {
  it("setting navEl.scrollTop=300 does not change docEl.scrollTop", async () => {
    const store = storeWith(
      mswFetch(...docRoutes())
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-scroll]")).not.toBeNull();
    });

    const docEl = document.querySelector("[data-dm-doc-scroll]") as HTMLElement;
    expect(docEl).not.toBeNull();

    // The Workspaces rail is gone — the Files pane is the shell's side
    // scroll region, and the isolation guarantee is the same one.
    const workspacesRegion = screen.getByRole("region", { name: "Files" });
    const descendants = workspacesRegion.querySelectorAll("*");
    const navScrollWrapper = Array.from(descendants).find(
      (el) =>
        el.className &&
        typeof el.className === "string" &&
        el.className.includes("overflow-y-auto") &&
        el.className.includes("min-h-0")
    ) as HTMLElement | undefined;
    expect(navScrollWrapper).not.toBeUndefined();
    const navEl = navScrollWrapper!;

    // DOM independence (see AC4): the doc scroll container is neither an
    // ancestor nor a descendant of the Navigator scroll wrapper. This is the
    // structural fact that real (browser) scroll isolation rests on and that
    // jsdom can actually check — unlike a scrollTop bleed assertion.
    expect(docEl.contains(navEl)).toBe(false);
    expect(navEl.contains(docEl)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Edge case (Concurrent): Files pane collapsed — doc keeps its own bounded
// scroll region, and collapse/expand does not remount it (scroll not reset).
// The Workspaces rail this case originally used is gone; the Files pane is the
// shell's remaining collapsible side region and carries the same guarantee.
// ---------------------------------------------------------------------------

describe("LAYOUT-001 edge case: doc scroll region survives Files pane collapse/expand", () => {
  it("keeps a bounded doc scroll container when collapsed, and the same element persists across collapse→expand", async () => {
    const store = storeWith(
      mswFetch(...docRoutes())
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-scroll]")).not.toBeNull();
    });

    // Mark the current scroll container so we can detect a remount.
    const before = document.querySelector("[data-dm-doc-scroll]") as HTMLElement;
    before.dataset.layout001Probe = "marked";

    // Collapse the Files pane.
    fireEvent.click(screen.getByRole("button", { name: "Collapse Files" }));

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Expand Files" })).not.toBeNull();
    });

    // Doc still owns a bounded scroll region while collapsed.
    const whileCollapsed = document.querySelector("[data-dm-doc-scroll]") as HTMLElement;
    expect(whileCollapsed).not.toBeNull();
    expect(whileCollapsed.className).toContain("overflow-y-auto");
    expect(whileCollapsed.className).toContain("min-h-0");

    // Re-expand.
    fireEvent.click(screen.getByRole("button", { name: "Expand Files" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Collapse Files" })).not.toBeNull();
    });

    // Same element instance throughout: the container was not remounted, so a
    // user's scroll position would not be reset by collapsing/expanding.
    const after = document.querySelector("[data-dm-doc-scroll]") as HTMLElement;
    expect(after.dataset.layout001Probe).toBe("marked");
  });
});

// ---------------------------------------------------------------------------
// AC 6: Privacy — no raw TOKEN, no @draftmesh/ in body innerHTML
// ---------------------------------------------------------------------------

describe("LAYOUT-001 AC6: privacy — no raw token or internal package names in DOM", () => {
  it("body.innerHTML does not contain raw TOKEN or @draftmesh/", async () => {
    installConsoleTokenSpy(TOKEN);

    const store = storeWith(
      mswFetch(...docRoutes())
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-scroll]")).not.toBeNull();
    });

    const html = document.body.innerHTML;
    expect(html).not.toContain(TOKEN);
    expect(html).not.toContain("@draftmesh/");
  });
});
