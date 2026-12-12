// @vitest-environment jsdom
//
// Regression tests for the document surface's structural class tokens.
//
// HISTORY: LAYOUT-003 (2026-06-19) made the prose container borderless and
// full-bleed, and this suite pinned that. The UI-review pass of 2026-08-02
// reversed it at the owner's request, back to the approved prototype's
// card-on-canvas surface (centered ~max-w-3xl white card). This suite now
// pins the CARD design instead:
//   1. [data-doc-prose-area] exists.
//   2. [data-doc-prose-area] carries the card tokens (border, border-zinc-200,
//      bg-white, max-w-3xl, mx-auto) plus the layout tokens every geometry
//      consumer depends on (relative, p-6, scroll-mt-28).
//   3. [data-dm-doc-scroll] itself stays uncapped (no max-w-5xl / mx-auto) —
//      centering lives on the card, never the scroll region, so the side
//      panels keep their full-width flex row.
//
// Uses classList.contains for token-exact checks so that e.g. "border" is not
// falsely matched by "border-zinc-200" via string-includes.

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
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
  marker,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSBP000000000000000CC", path: "/Users/borderless/prose-test" });
const DOC_PATH = "borderless-doc.md";

// Multi-paragraph document — simulates a real document with visible content.
const DOC_CONTENT = [
  "# Borderless Prose Test Document",
  "",
  "First paragraph with enough content to make the page scrollable.",
  "",
  "Second paragraph continues the prose.",
  "",
  "Third paragraph adds more body content.",
  "",
  "Fourth paragraph keeps going with additional material.",
  "",
  "Fifth paragraph is still here with content.",
  "",
  "Sixth paragraph approaches the middle of the document.",
  "",
  "Seventh paragraph continues past the fold.",
  "",
  "Eighth paragraph adds depth to the content.",
  "",
  "Ninth paragraph near the bottom of the document.",
  "",
  "Tenth paragraph at the end of our test fixture.",
].join("\n");

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-19T10:00:00.000Z" };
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

function docRoutes(content: string = DOC_CONTENT): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content, markers: [], versionId: "V0" })
    ),
    ...baseRoutes(),
  ];
}

// ---------------------------------------------------------------------------
// Render helpers (modelled on document-view-sticky-bar.test.tsx)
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
});

// ---------------------------------------------------------------------------
// Shared settle helper: render + navigate to an open document.
// ---------------------------------------------------------------------------

async function openNormalDoc(content: string = DOC_CONTENT): Promise<void> {
  const store = storeWith(
    mswFetch(...docRoutes(content)) as unknown as typeof fetch
  );
  await renderAndSettle(store);
  await pickWorkspace();
  await openDocument(DOC_PATH);
  // Wait until the document content is present in the DOM. #1341: the first
  // test in the file pays the whole App's cold first render (module transform,
  // the doc read, the editor mount) inside this wait; at waitFor's 1 s default
  // that ran out on a cold or busy host and failed AC1/AC2 with the card never
  // seen, while every later test (warm) passed. The card itself is unchanged.
  await waitFor(
    () => {
      expect(document.querySelector("[data-doc-prose-area]")).not.toBeNull();
    },
    { timeout: 5000 },
  );
}

// ---------------------------------------------------------------------------
// T3 AC1: [data-doc-prose-area] exists
// ---------------------------------------------------------------------------

describe("T3 AC1: [data-doc-prose-area] exists when a document is open", () => {
  it("[data-doc-prose-area] element is present in the DOM", async () => {
    await openNormalDoc();

    await waitFor(() => {
      expect(document.querySelector("[data-doc-prose-area]")).not.toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// T3 AC2: [data-doc-prose-area] class tokens — no card styling, correct layout tokens
// ---------------------------------------------------------------------------

describe("T3 AC2: [data-doc-prose-area] class tokens", () => {
  it("prose element carries the card frame (border + border-zinc-200, token-exact)", async () => {
    await openNormalDoc();

    const proseEl = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseEl).not.toBeNull();
    // token-exact check: classList.contains("border") cannot be fooled by "border-zinc-200"
    expect(proseEl.classList.contains("border")).toBe(true);
    expect(proseEl.classList.contains("border-zinc-200")).toBe(true);
  });

  it("prose element carries the card surface (bg-white)", async () => {
    await openNormalDoc();

    const proseEl = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseEl).not.toBeNull();
    expect(proseEl.classList.contains("bg-white")).toBe(true);
  });

  it("prose element is a centered reading column (max-w-3xl + mx-auto)", async () => {
    await openNormalDoc();

    const proseEl = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseEl).not.toBeNull();
    expect(proseEl.classList.contains("max-w-3xl")).toBe(true);
    expect(proseEl.classList.contains("mx-auto")).toBe(true);
  });

  it("a prose-only document keeps the reading card and no wide-canvas flag (#1276)", async () => {
    await openNormalDoc();

    const proseEl = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseEl.hasAttribute("data-dm-wide-canvas")).toBe(false);
    expect(proseEl.classList.contains("max-w-[1280px]")).toBe(false);
  });

  it("a document holding a table takes the wide card, flagged for the reading measure (#1276)", async () => {
    await openNormalDoc(
      `${DOC_CONTENT}\n\n| # | Action | Kind | Time | Why now |\n|---|---|---|---|---|\n| 1 | Rotate | Credential | 25 m | Live |\n`,
    );

    const proseEl = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    await waitFor(() => expect(proseEl.hasAttribute("data-dm-wide-canvas")).toBe(true));
    expect(proseEl.classList.contains("max-w-[1280px]")).toBe(true);
    expect(proseEl.classList.contains("max-w-3xl")).toBe(false);
    expect(proseEl.classList.contains("mx-auto")).toBe(true);
  });

  it("prose element DOES contain relative", async () => {
    await openNormalDoc();

    const proseEl = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseEl).not.toBeNull();
    expect(proseEl.classList.contains("relative")).toBe(true);
  });

  it("prose element DOES contain p-6", async () => {
    await openNormalDoc();

    const proseEl = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseEl).not.toBeNull();
    expect(proseEl.classList.contains("p-6")).toBe(true);
  });

  it("prose element DOES contain scroll-mt-28", async () => {
    await openNormalDoc();

    const proseEl = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseEl).not.toBeNull();
    expect(proseEl.classList.contains("scroll-mt-28")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T3 AC3: [data-dm-doc-scroll] does NOT carry max-w-5xl or mx-auto
// ---------------------------------------------------------------------------

describe("T3 AC3: [data-dm-doc-scroll] has no max-width cap — expanded and collapsed states", () => {
  it("[data-dm-doc-scroll] does NOT contain max-w-5xl when Navigator is expanded (default)", async () => {
    await openNormalDoc();

    const scrollEl = document.querySelector("[data-dm-doc-scroll]") as HTMLElement;
    expect(scrollEl).not.toBeNull();
    expect(scrollEl.classList.contains("max-w-5xl")).toBe(false);
  });

  it("[data-dm-doc-scroll] does NOT contain mx-auto when Navigator is expanded (default)", async () => {
    await openNormalDoc();

    const scrollEl = document.querySelector("[data-dm-doc-scroll]") as HTMLElement;
    expect(scrollEl).not.toBeNull();
    expect(scrollEl.classList.contains("mx-auto")).toBe(false);
  });

  it("[data-dm-doc-scroll] does NOT contain max-w-5xl or mx-auto after Files pane is collapsed", async () => {
    await openNormalDoc();

    // In the new shell the Workspaces rail and Files pane are separate panels.
    // Collapsing the Workspaces rail (aria-label="Collapse Workspaces") hides only
    // that rail; the Files pane (and its tree) stays visible. To remove the tree
    // from the DOM we collapse the Files pane via aria-label="Collapse Files".
    // This is the equivalent collapsed-sidebar state for verifying the scroll
    // container keeps no max-w cap.
    const collapseBtn = screen.getByRole("button", { name: /Collapse Files/i });
    await act(async () => {
      fireEvent.click(collapseBtn);
    });

    // Wait for the Files pane to collapse (tree disappears).
    await waitFor(() => {
      expect(screen.queryByRole("tree")).toBeNull();
    });

    const scrollEl = document.querySelector("[data-dm-doc-scroll]") as HTMLElement;
    expect(scrollEl).not.toBeNull();
    expect(scrollEl.classList.contains("max-w-5xl")).toBe(false);
    expect(scrollEl.classList.contains("mx-auto")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T3 AC4 (overlay anchor): a body marker still resolves against the card
// prose container. Card styling changed the wrapper classes over time;
// the one that MUST survive is `relative`, because ProseMarkerLayer overlays its
// absolutely-positioned marker buttons against this container. AC2 above guards
// the `relative` token directly; this block exercises the behavioural claim by
// rendering a real body marker and asserting it mounts INSIDE the container that
// still carries `relative` + `data-doc-prose-area`.
//
// Note: pixel offsets are NOT assertable under jsdom (getBoundingClientRect is
// zeroed, so every marker resolves to left/top 0). ProseMarkerLayer still emits
// a positioned button because findBlockForOffset parses spliceByteOffset against
// data-sourcepos TEXT, not layout — so DOM containment + the anchor classes are
// the realistic guard here, per the same convention as
// document-view-inline-comments.test.tsx.
// ---------------------------------------------------------------------------

describe("T3 AC4: body marker still anchors to the card prose container", () => {
  // A single open comment whose spliceByteOffset (10) lands inside the rendered
  // heading block, so ProseMarkerLayer produces a real body-marker button.
  const c1 = marker({ id: "c-bl-1", status: "open", spliceByteOffset: 10 });

  function markerDocRoutes(): RouteMap {
    return [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: "V0" })
      ),
      ...baseRoutes(),
    ];
  }

  async function openDocWithMarker(): Promise<void> {
    const store = storeWith(
      mswFetch(...markerDocRoutes()) as unknown as typeof fetch
    );
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector("[data-doc-prose-area]")).not.toBeNull();
    });
  }

  it("the body marker button renders inside the [data-doc-prose-area] container, which still carries `relative`", async () => {
    await openDocWithMarker();

    const bodyMarker = await waitFor(() => {
      const bm = document.querySelector(
        "[data-dm-marker-number='1'][data-dm-marker-id='body-c-bl-1']"
      ) as HTMLElement | null;
      if (!bm) throw new Error("no body marker rendered");
      return bm;
    });

    const proseEl = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseEl).not.toBeNull();
    // The overlay-anchor invariant: the marker mounts within the prose container,
    // and that container kept its positioning anchor + data attribute.
    expect(proseEl.contains(bodyMarker)).toBe(true);
    expect(proseEl.classList.contains("relative")).toBe(true);
  });
});
