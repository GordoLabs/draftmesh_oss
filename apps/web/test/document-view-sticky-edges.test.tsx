// @vitest-environment jsdom
//
// Edge-case tests for sticky doc-bar layout, save-status slot reservation,
// scroll-margin, and no-scroll-rerender NFR.
//
// ACs covered:
//   1. Short doc — [data-dm-doc-bar] exists, has sticky + top-0, only one
//      bar in the DOM, no crash on a single-line document.
//   2. Save status — a visible role=status rides the identity block's crumb
//      line, and the row's height is a constant whether it says anything or
//      not (epic #406: the reserved 7rem width went with the toolbar row that
//      needed it).
//   3. scroll-margin — [data-doc-prose-area] className contains scroll-mt-28.
//   4. No-scroll-rerender proxy — [data-dm-doc-bar] is present with sticky
//      immediately after render-settle with NO scroll event dispatched.
//
// jsdom does not perform real layout, so tests assert on class tokens and DOM
// structure. Real sticky physics must be confirmed manually in a browser.
//
// Setup is modelled verbatim on layout-scroll-isolation.test.tsx.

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
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { openWorkspacePicker } from "./shell-test-utils";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSSTKY000000000000000EE", path: "/Users/edge/sticky-test" });
const DOC_PATH = "short-doc.md";

// A deliberately short (single-line) document to test the short-doc edge case.
const SHORT_DOC_CONTENT = "# Short title";

function doc(path: string) {
  return { path, byteSize: 14, modifiedAt: "2026-06-18T10:00:00.000Z" };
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

function baseRoutes(): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

function docRoutes(content = SHORT_DOC_CONTENT): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content, markers: [], versionId: "V0" })
    ),
    ...baseRoutes(),
  ];
}

// ---------------------------------------------------------------------------
// Render helpers (modelled verbatim on layout-scroll-isolation.test.tsx)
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
    const option = within(listbox).getAllByRole("option").find(
      (o) => (o.textContent ?? "").includes(lastSegment)
    );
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
// AC 1: Short doc — bar exists, is sticky, only one bar, no crash
// ---------------------------------------------------------------------------

describe("sticky-edges AC1: short doc renders exactly one sticky doc-bar without crashing", () => {
  it("[data-dm-doc-bar] exists with sticky + top-0, exactly one bar, no crash on single-line doc", async () => {
    const store = storeWith(
      mswFetch(...docRoutes(SHORT_DOC_CONTENT)) as unknown as typeof fetch
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    const bar = document.querySelector("[data-dm-doc-bar]") as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.className).toContain("sticky");
    expect(bar.className).toContain("top-0");

    // Exactly one doc-bar in the entire document.
    expect(document.querySelectorAll("[data-dm-doc-bar]").length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// AC 2: the save status is present and costs the row no height
// ---------------------------------------------------------------------------

describe("sticky-edges AC2: the save status rides the header without resizing it", () => {
  it("a visible role=status sits in the identity block, and the row's height is fixed whatever it says", async () => {
    const store = storeWith(
      mswFetch(...docRoutes()) as unknown as typeof fetch
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    const bar = document.querySelector("[data-dm-doc-bar]") as HTMLElement;
    expect(bar).not.toBeNull();

    // Find the save-status slot: role=status inside the bar (not the sr-only marker announcement).
    const statusSlots = Array.from(bar.querySelectorAll("[role=status]")).filter(
      (el) => !(el.className as string).includes("sr-only")
    );
    // At least one visible save-status element must be present.
    expect(statusSlots.length).toBeGreaterThanOrEqual(1);

    // Epic #406: the status is quiet 12px text on the identity block's crumb
    // line, not a control on a toolbar row. The 7rem reservation existed to
    // stop the toolbar reflowing as the words changed; the row is `h-12` now,
    // so its height cannot change whatever the status says, and reserving
    // width would only push the folder trail out of a line it shares.
    const saveStatusEl = statusSlots[0] as HTMLElement;
    expect(saveStatusEl.className).not.toContain("min-w-[7rem]");
    expect(saveStatusEl.closest("[data-dm-doc-title]")).not.toBeNull();
    expect(bar.className).toContain("h-12");
    expect(bar.className).not.toContain("flex-wrap");
  });
});

// ---------------------------------------------------------------------------
// AC 3: scroll-margin — prose area has scroll-mt-28
// ---------------------------------------------------------------------------

describe("sticky-edges AC3: prose area has scroll-mt-28 for sticky-bar clearance", () => {
  it("[data-doc-prose-area] className contains scroll-mt-28", async () => {
    const store = storeWith(
      mswFetch(...docRoutes()) as unknown as typeof fetch
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitFor(() => {
      expect(document.querySelector("[data-doc-prose-area]")).not.toBeNull();
    });

    const proseArea = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseArea).not.toBeNull();
    expect(proseArea.className).toContain("scroll-mt-28");
  });
});

// ---------------------------------------------------------------------------
// AC 4: No-scroll-rerender proxy — bar is sticky immediately, no scroll needed
// ---------------------------------------------------------------------------

describe("sticky-edges AC4: doc-bar is sticky immediately after render, no scroll event needed", () => {
  it("[data-dm-doc-bar] has sticky class immediately after render-settle with no scroll dispatched", async () => {
    const store = storeWith(
      mswFetch(...docRoutes()) as unknown as typeof fetch
    );

    // Spy on scroll to confirm it is never dispatched during render-settle.
    const scrollSpy = vi.fn();
    window.addEventListener("scroll", scrollSpy);

    try {
      await renderAndSettle(store);
      await pickWorkspace();
      await openDocument(DOC_PATH);

      await waitFor(() => {
        expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
      });

      const bar = document.querySelector("[data-dm-doc-bar]") as HTMLElement;
      expect(bar).not.toBeNull();
      // Sticky positioning is applied as a class — no scroll event should be
      // needed to activate it. The class must be present right after settle.
      expect(bar.className).toContain("sticky");

      // The bar must be present without any scroll event having fired.
      expect(scrollSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("scroll", scrollSpy);
    }
  });
});
