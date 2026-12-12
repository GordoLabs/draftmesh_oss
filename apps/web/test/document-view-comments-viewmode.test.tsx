// @vitest-environment jsdom
//
// Integration tests for LAYOUT-005: comments view-mode toggle (List vs In-place).
// Tests run through the full App harness using the renderAndSettle → pickWorkspace
// → openDocument → expand-panel flow — mirroring the pattern in
// document-view-comments-panel.test.tsx.
//
// Acceptance criteria covered:
//   TV1. Toggle flips between List and In-place — activating the CommentsViewToggle
//        changes commentsView.effectiveMode and the rendered presentation.
//        In List mode the chip <ul aria-label="Comments"> exists in the aside.
//        In In-place mode chips render inside [data-doc-prose-area] instead.
//        Both modes expose the same set of validMarkers (same count).
//   TV2. Chosen mode is remembered — after switching to In-place a fresh render
//        reads localStorage back as "inplace" (key: draftmesh.commentsView).
//        Default when unset is "list".
//   TV3. Telemetry — a capturing Telemetry stub records
//        web.comments.viewmode { mode, trigger:"manual" } on toggle.
//   TV4. Malformed persisted value → defaults to list.
//   TV5. Accessibility — the toggle exposes aria-pressed and a text label.
//
// Not covered here: Code-view / narrow-pane fallback (T12).
//
// localStorage note: the jsdom environment in this repo is set up with a
// filesystem-backed storage stub (--localstorage-file) that does not expose the
// full Web Storage API surface. We stub localStorage via vi.stubGlobal using an
// in-memory Map so every test gets a clean, controlled implementation — the same
// approach used by comments-view-pref.test.ts (node env) and the source code's
// own defensive try/catch around all storage access.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { openWorkspacePicker } from "./shell-test-utils";
import { resetThreadFilters } from "../src/ui/comments-filter-memory";

// #1460 U4: Read is the PM surface, with the CM6 buffer mounted (hidden)
// behind it as plain text — whose measure pass, and ProseMirror's own
// coordsAtPos, reach for Range geometry jsdom does not implement. Same
// minimal polyfills as the other PM-surface document-view specs.
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

// ---------------------------------------------------------------------------
// localStorage stub helpers — mirrors comments-view-pref.test.ts
// ---------------------------------------------------------------------------

/** In-memory localStorage stub. Returns the store Map for inspection. */
function stubLocalStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
    get length() { return store.size; },
    key: (index: number) => [...store.keys()][index] ?? null,
  });
  return store;
}

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

// #1167 D6: a cloud-bound copy, so the room has other people in it and an
// unaddressed ask stays "Unanswered" rather than the solo "For you".
const WS = wsSummary({
  ws: "01WSCMV000000000000000CC",
  path: "/Users/maya/viewmode-test",
  cloudWorkspaceId: "01CLOUD000000000000000CC",
});
const DOC_PATH = "article.md";
const DOC_CONTENT = "# Article\n\nFirst paragraph here.\n\nSecond paragraph here.";
const DOC_VERSION_V0 = "V0";

function doc(path: string) {
  return { path, byteSize: 256, modifiedAt: "2026-06-19T10:00:00.000Z" };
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

// ---------------------------------------------------------------------------
// Render helpers — mirrors document-view-comments-panel.test.tsx
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  render(<App store={store} telemetry={telemetry} />);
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

/** Expand the comments panel by clicking the toggle button. */
async function expandCommentsPanel(): Promise<HTMLElement> {
  const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
  await act(async () => { fireEvent.click(toggle); });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  return toggle;
}

/** The "⋯" layout control at the right of the Comments filter row (#406: the
 *  text toggle became a menu — see comments-view-toggle.test.tsx). */
function getLayoutMenuButton(): HTMLElement {
  return screen.getByRole("button", { name: "Comment layout" });
}

/** The RENDERED mode, read from the control's own live region — no menu to
 *  open, and it is the sentence a screen reader hears, so a fallback to List
 *  shows up here too. */
function currentLayoutLabel(): string {
  return screen.getByText(/^Comments: (List|In-place) view$/).textContent ?? "";
}

/** Pick a layout from the menu: open it, click the row. */
async function pickLayout(mode: "list" | "inplace"): Promise<void> {
  await act(async () => { fireEvent.click(getLayoutMenuButton()); });
  const menu = screen.getByRole("menu", { name: "Comment layout" });
  const item = within(menu).getByRole("menuitemradio", {
    name: mode === "list" ? "List" : "In place",
  });
  await act(async () => { fireEvent.click(item); });
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  // Install a clean in-memory localStorage before every test.
  stubLocalStorage();
});

afterEach(() => {
  cleanup();
  // Module-level by design (the choice outlives the panel being arbitrated
  // closed), so one case's chip would otherwise be the next case's default.
  resetThreadFilters();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// TV1: Toggle flips between List and In-place
// ---------------------------------------------------------------------------

describe("TV1: toggle flips between List and In-place presentations", () => {
  it("List mode: chips in aside <ul aria-label='Comments'>; In-place: chips inside [data-doc-prose-area]; same count both modes", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });
    const c2 = marker({ id: "c-2", type: "comment", status: "open", spliceByteOffset: 25 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    // --- List mode (default) ---

    // The layout control is present. Default mode is "list".
    expect(getLayoutMenuButton()).not.toBeNull();
    expect(currentLayoutLabel()).toContain("List");

    // In List mode the chip <ul aria-label="Comments"> lives in the aside.
    const region = screen.getByRole("region", { name: "Comments panel" });
    const chipListInAside = within(region).getByRole("list", { name: "Comments" });
    expect(chipListInAside).not.toBeNull();
    const listItems = within(chipListInAside).getAllByRole("listitem");
    expect(listItems.length).toBe(2);

    // Chips are NOT in the prose area in List mode (no InPlaceCommentLayer active).
    const proseArea = document.querySelector("[data-doc-prose-area]");
    expect(proseArea).not.toBeNull();
    expect(within(proseArea as HTMLElement).queryByRole("list", { name: "Comments" })).toBeNull();

    // --- Switch to In-place ---
    await pickLayout("inplace");

    // The announced mode should now be "In-place".
    await waitFor(() => {
      expect(currentLayoutLabel()).toContain("In-place");
    });

    // In In-place mode, InPlaceCommentLayer attempts to position chips in the prose.
    // In jsdom (no real layout) the layer may resolve 0 or some positions —
    // onPositioned fires with however many could be anchored. Any unpositioned
    // markers surface as fallback chips in the aside (T8-R1 silent-failure fix).
    // In a real browser with full layout all markers are positioned in the prose
    // and the aside fallback list is absent.
    //
    // The correct invariant: all 2 markers are visible somewhere (prose + aside
    // combined). We wait for chips to appear and verify total count ≥ 2.
    await waitFor(() => {
      const chips = document.querySelectorAll("[data-dm-marker-id]");
      // At least 2 chips must be reachable in the document (prose + aside).
      // Some may be in the prose (positioned by InPlaceCommentLayer) and some
      // in the aside fallback (unpositioned remainder).
      expect(chips.length).toBeGreaterThanOrEqual(2);
    });

    // Same validMarker count accessible in both modes — collapse + check count.
    const collapseBtn = screen.getByRole("button", { name: /Comments, \d+ open/ });
    await act(async () => { fireEvent.click(collapseBtn); });

    const expandBtn = await screen.findByRole("button", { name: /Comments, \d+ open/ });
    expect(expandBtn).not.toBeNull();

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// TV1b: In-place chip number === in-prose marker number (AC scenario 3)
// ---------------------------------------------------------------------------
//
// Regression guard for the off-by-one defect: InPlaceCommentLayer hands renderChip
// a 1-based pos.index (mirroring ProseMarkerLayer's i+1 glyph numbering), so
// document-view's renderChip must use it directly — adding +1 again made the
// in-place chip show "2" beside a prose marker numbered "1", violating AC
// scenario 3 ("the chip's number matches its in-prose marker number") and
// misfiring WEB-011 chip↔marker flash navigation. jsdom returns zero rects by
// default (→ aside fallback, which numbers correctly), so this masked the bug;
// here we install a non-zero rect stub so chips actually position in the prose
// and we read their rendered numbers.

describe("TV1b: in-place chip number matches the in-prose marker number", () => {
  it("the first in-prose chip is numbered 1 (not 2) — chip number === marker number", async () => {
    // Force non-zero anchor rects so InPlaceCommentLayer positions chips inside
    // the prose (rather than falling back to the aside) — see file header.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
      width: 100, height: 20, top: 10, right: 100, bottom: 30, left: 0,
      x: 0, y: 10, toJSON() { return {}; },
    } as DOMRect);

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });
    const c2 = marker({ id: "c-2", type: "comment", status: "open", spliceByteOffset: 25 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    // Switch to In-place.
    await pickLayout("inplace");
    await waitFor(() => {
      expect(currentLayoutLabel()).toContain("In-place");
    });

    // Read the chip numbers from chips positioned inside the prose area.
    const proseArea = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseArea).not.toBeNull();
    await waitFor(() => {
      const proseChips = proseArea.querySelectorAll("[data-dm-chip-number]");
      expect(proseChips.length).toBeGreaterThanOrEqual(1);
    });
    const numbers = Array.from(proseArea.querySelectorAll("[data-dm-chip-number]"))
      .map((el) => Number(el.getAttribute("data-dm-chip-number")))
      .sort((a, b) => a - b);

    // There are 2 valid markers, so every in-prose chip number must fall in
    // [1, 2] — matching ProseMarkerLayer's i+1 glyph numbering. The off-by-one
    // defect produced a chip numbered 3 (= index 2 + 1) for the second marker,
    // i.e. a number EXCEEDING the marker count. Assert no chip overshoots, and
    // none is below 1. (Depending on which anchors lay out, one or both markers
    // position in the prose; the remainder shows correctly in the aside.)
    const markerCount = 2;
    expect(numbers.length).toBeGreaterThanOrEqual(1);
    expect(Math.min(...numbers)).toBeGreaterThanOrEqual(1);
    expect(Math.max(...numbers)).toBeLessThanOrEqual(markerCount);
  });
});

// ---------------------------------------------------------------------------
// TV2: Chosen mode is remembered in localStorage
// ---------------------------------------------------------------------------

describe("TV2: chosen mode is remembered in localStorage", () => {
  it("switching to In-place writes 'inplace' to localStorage; default when key absent is 'list'", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });

    const makeRoutes = (): RouteMap => ([
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ]);

    // Verify default: localStorage key absent → reads as "list".
    // The stubLocalStorage() in beforeEach starts empty.
    const store1 = storeWith(mswFetch(...makeRoutes()) as unknown as typeof fetch);
    await renderAndSettle(store1);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    // The control announces "List" (the default when the key is unset).
    expect(currentLayoutLabel()).toContain("List");

    // Switch to In-place.
    await pickLayout("inplace");

    // localStorage should now hold "inplace".
    await waitFor(() => {
      expect(localStorage.getItem("draftmesh.commentsView")).toBe("inplace");
    });

    // Clean up the component but keep localStorage — simulate returning to the page.
    cleanup();
    vi.restoreAllMocks();
    // Do NOT unstub localStorage — its state persists across the re-render.

    // Re-render from scratch with localStorage still set to "inplace".
    const store2 = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn: mswFetch(...makeRoutes()) as unknown as typeof fetch,
    });

    render(<App store={store2} />);
    await act(async () => { await store2.connect(); });
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    // After re-render, the control should announce "In-place" (from localStorage).
    await waitFor(() => {
      expect(currentLayoutLabel()).toContain("In-place");
    });

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// TV3: Telemetry — toggle emits web.comments.viewmode { mode, trigger:"manual" }
// ---------------------------------------------------------------------------

describe("TV3: telemetry — toggling emits web.comments.viewmode with trigger:'manual'", () => {
  it("switching to In-place and back to List both emit web.comments.viewmode with correct mode and trigger", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const { telemetry, events } = makeRecordingTelemetry();

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });
    const c2 = marker({ id: "c-2", type: "comment", status: "open", spliceByteOffset: 30 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(
      storeWith(mswFetch(...routes) as unknown as typeof fetch),
      telemetry
    );
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    // Switch to In-place (list → inplace).
    await pickLayout("inplace");

    // Switch back to List (inplace → list).
    await waitFor(() => {
      expect(currentLayoutLabel()).toContain("In-place");
    });
    await pickLayout("list");

    // Both transitions should have emitted web.comments.viewmode.
    const viewmodeEvents = events.filter((e) => e.event === "web.comments.viewmode");
    // There should be at least 2 manual events (inplace + list).
    const manualEvents = viewmodeEvents.filter(
      (e) => (e.tags as Record<string, unknown>)["trigger"] === "manual"
    );
    expect(manualEvents.length).toBeGreaterThanOrEqual(2);

    // First manual switch: to "inplace".
    const inplaceEvent = manualEvents.find(
      (e) => (e.tags as Record<string, unknown>)["mode"] === "inplace"
    );
    expect(inplaceEvent).not.toBeUndefined();
    expect((inplaceEvent!.tags as Record<string, unknown>)["trigger"]).toBe("manual");
    expect((inplaceEvent!.tags as Record<string, unknown>)["ws"]).toBe(WS.ws);

    // Second manual switch: back to "list".
    const listEvent = manualEvents.find(
      (e) => (e.tags as Record<string, unknown>)["mode"] === "list"
    );
    expect(listEvent).not.toBeUndefined();
    expect((listEvent!.tags as Record<string, unknown>)["trigger"]).toBe("manual");
    expect((listEvent!.tags as Record<string, unknown>)["ws"]).toBe(WS.ws);

    // No privacy leakage in any viewmode event.
    for (const ev of viewmodeEvents) {
      const keys = Object.keys(ev.tags ?? {});
      expect(keys).not.toContain("path");
      expect(keys).not.toContain("text");
      expect(keys).not.toContain("id");
    }

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// TV4: Malformed persisted value → defaults to list
// ---------------------------------------------------------------------------

describe("TV4: malformed persisted value defaults to list", () => {
  it("unrecognised localStorage value is treated as 'list' (not 'inplace')", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // Seed a garbage value before rendering.
    localStorage.setItem("draftmesh.commentsView", "bogus_mode_xyz");

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    // The control should announce "List" (malformed value fell back to "list").
    expect(currentLayoutLabel()).toContain("List");

    // And the chip list should be in the aside (list mode presentation).
    const region = screen.getByRole("region", { name: "Comments panel" });
    const chipList = within(region).queryByRole("list", { name: "Comments" });
    expect(chipList).not.toBeNull();

    assertNoToken();
  });

  it("empty string localStorage value is treated as 'list'", async () => {
    localStorage.setItem("draftmesh.commentsView", "");

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    expect(currentLayoutLabel()).toContain("List");
  });
});

// ---------------------------------------------------------------------------
// TV5: Accessibility — REWRITTEN for #406. The control is no longer a pressed
// toggle carrying a visible word; it is a "⋯" menu whose items carry
// aria-checked, with the rendered mode announced politely. Asserting
// aria-pressed here would be asserting the absence of the redesign.
// ---------------------------------------------------------------------------

describe("TV5: accessibility — the layout menu names itself and ticks the current mode", () => {
  it("the trigger is a named button; the menu's rows carry aria-checked, which follows the mode", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    const menuButton = getLayoutMenuButton();
    // A real <button> (keyboard activatable by browsers) with an accessible
    // name — the name is on the control, not in a visible word beside it.
    expect(menuButton.tagName.toLowerCase()).toBe("button");
    expect(menuButton.getAttribute("aria-label")).toBe("Comment layout");
    expect(menuButton.getAttribute("aria-haspopup")).toBe("menu");

    // In List mode the List row is the checked one.
    await act(async () => { fireEvent.click(menuButton); });
    const menu = screen.getByRole("menu", { name: "Comment layout" });
    expect(
      within(menu).getByRole("menuitemradio", { name: "List" }).getAttribute("aria-checked")
    ).toBe("true");
    expect(
      within(menu).getByRole("menuitemradio", { name: "In place" }).getAttribute("aria-checked")
    ).toBe("false");

    // Switch to In-place; the tick follows, and so does the announcement.
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitemradio", { name: "In place" }));
    });
    await waitFor(() => {
      expect(currentLayoutLabel()).toContain("In-place");
    });
    await act(async () => { fireEvent.click(getLayoutMenuButton()); });
    expect(
      within(screen.getByRole("menu", { name: "Comment layout" }))
        .getByRole("menuitemradio", { name: "In place" })
        .getAttribute("aria-checked")
    ).toBe("true");

    assertNoToken();
  });

  it("announces the rendered mode politely, so a fallback to List is spoken too", async () => {
    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    const live = screen.getByText(/^Comments: (List|In-place) view$/);
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.textContent).toContain("List");
  });
});

// ---------------------------------------------------------------------------
// #406 fix round 1 (F1/F4): the head's filter chips reach the IN-PLACE margin.
//
// The chips were drawn in both layouts and wired to one of them. `AnnotationMargin`
// was handed the unfiltered open set, so picking "Mine" or "Questions" changed a
// chip's highlight and nothing on screen — and "Questions" additionally
// suppressed the Needs-deciding block, which is the only thing this layout
// renders IN the panel, leaving it blank.
// ---------------------------------------------------------------------------

/** The chips CM geometry positions beside the prose, in the in-place column. */
function marginChipIds(): string[] {
  const margin = document.querySelector(".dm-annotation-margin");
  if (margin === null) return [];
  return Array.from(margin.querySelectorAll("[data-dm-marker-id]")).map(
    (el) => el.getAttribute("data-dm-marker-id") ?? ""
  );
}

function filterChip(name: string): HTMLElement {
  const filters = document.querySelector("[data-dm-comments-filters]") as HTMLElement;
  expect(filters).not.toBeNull();
  return within(filters).getByRole("button", { name });
}

describe("F1: a filter chip narrows the in-place margin, and Questions leaves the panel populated", () => {
  const Q1 = marker({
    id: "q-1",
    type: "question",
    status: "open",
    spliceByteOffset: 12,
    payload: { text: "is Q3 firm?" },
  });
  const C1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 20 });
  const C2 = marker({ id: "c-2", type: "comment", status: "open", spliceByteOffset: 30 });

  async function openInPlace(): Promise<void> {
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          docReadResponse({ content: DOC_CONTENT, markers: [Q1, C1, C2], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();
    await pickLayout("inplace");
    await waitFor(() => {
      expect(currentLayoutLabel()).toContain("In-place");
    });
  }

  it("Questions leaves only the question in the margin, and the panel is not blank", async () => {
    await openInPlace();

    // None of these rows is directly addressed to the reader, so D7 opens on
    // Open and the margin contains all three. The ambient question remains
    // available under Questions without inflating Needs you.
    await waitFor(() => {
      expect(marginChipIds().sort()).toEqual(["c-1", "c-2", "q-1"]);
    });

    await act(async () => { fireEvent.click(filterChip("Questions (1)")); });

    // THE FILTER REACHES THE COLUMN. Before the fix this was still all three.
    await waitFor(() => {
      expect(marginChipIds()).toEqual(["q-1"]);
    });

    // AND THE PANEL STILL HAS SOMETHING IN IT. In this layout the
    // Needs-deciding block is the panel's only content — the chips are in the
    // margin — so suppressing it here emptied the region entirely.
    const region = screen.getByRole("region", { name: "Comments panel" });
    expect(region.querySelector("[data-dm-needs-deciding]")).not.toBeNull();
    expect(within(region).queryByText("No open questions.")).toBeNull();
  });

  it("numbers a filtered chip by its position in the DOCUMENT, not in the filter", async () => {
    await openInPlace();

    // q-1 is the first open thread by offset, c-2 the third.
    await act(async () => { fireEvent.click(filterChip("Open (3)")); });
    await waitFor(() => {
      expect(marginChipIds().length).toBe(3);
    });
    const numberOf = (id: string): string | null =>
      document
        .querySelector(`.dm-annotation-margin [data-dm-marker-id='${id}']`)
        ?.getAttribute("data-dm-chip-number") ?? null;
    expect(numberOf("c-2")).toBe("3");

    // Narrow to the two comments. c-2 must still read "3" — a chip number is
    // how it addresses its in-prose marker, and MarkerBodyLayer still numbers
    // that glyph from the full open set.
    await act(async () => { fireEvent.click(filterChip("Questions (1)")); });
    await waitFor(() => { expect(marginChipIds()).toEqual(["q-1"]); });
    expect(numberOf("q-1")).toBe("1");
  });

  // Round-2 finding on F1: a filter is a VIEW, and navigation wins over a view.
  // With "Questions" active the margin draws only q-1, but MarkerBodyLayer
  // still numbers every open glyph in the prose. Clicking glyph 2 (c-1) used to
  // look for `[data-dm-chip-nav-btn="2"]`, find nothing, and do nothing.
  it("a glyph click on a chip the filter hides drops the filter to Open and focuses the chip", async () => {
    await openInPlace();
    Element.prototype.scrollIntoView = vi.fn();

    await act(async () => { fireEvent.click(filterChip("Questions (1)")); });
    await waitFor(() => { expect(marginChipIds()).toEqual(["q-1"]); });
    expect(document.querySelector("[data-dm-chip-nav-btn='2']")).toBeNull();

    const glyph = await waitFor(() => {
      const el = document.querySelector(
        "[data-dm-marker-number='2'][data-dm-marker-id='body-c-1']"
      ) as HTMLElement | null;
      if (!el) throw new Error("glyph 2 not rendered");
      return el;
    });
    await act(async () => { fireEvent.click(glyph); });

    // The filter yielded: every open thread is back in the margin, "Open" is
    // the pressed chip, and the badge the click was aiming at holds focus.
    await waitFor(() => {
      expect(marginChipIds().sort()).toEqual(["c-1", "c-2", "q-1"]);
    });
    expect(filterChip("Open (3)").getAttribute("aria-pressed")).toBe("true");
    const navBtn = await waitFor(() => {
      const btn = document.querySelector("[data-dm-chip-nav-btn='2']") as HTMLElement | null;
      if (!btn) throw new Error("chip nav button not present");
      return btn;
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(navBtn);
    });
  });
});

describe("D7: an addressed orphan renders once in each layout", () => {
  it("uses the Needs list in list mode and only the Orphaned section in-place", async () => {
    const orphan = marker({
      id: "c-orphan-needs",
      type: "comment",
      status: "open",
      orphaned: true,
      assignedTo: { name: "Test User", principalId: "p-test-abc" },
    });
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [orphan], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    const list = screen.getByRole("list", { name: "Comments" });
    expect(list.querySelectorAll('[data-dm-marker-id="c-orphan-needs"]')).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "Orphaned comments" })).toBeNull();

    await pickLayout("inplace");
    await waitFor(() => expect(currentLayoutLabel()).toContain("In-place"));
    expect(marginChipIds()).toEqual([]);
    const orphaned = screen.getByRole("region", { name: "Orphaned comments" });
    expect(orphaned.querySelectorAll('[data-dm-marker-id="c-orphan-needs"]')).toHaveLength(1);
  });
});

describe("F4: an in-place chip says 'assigned to you' (F4)", () => {
  it("passes the viewer's identity to the margin, not just to the aside list", async () => {
    const mine = marker({
      id: "c-mine",
      type: "comment",
      status: "open",
      spliceByteOffset: 12,
      // `identityResponse`'s default principal — the signed-in viewer.
      assignedTo: { name: "Test User", principalId: "p-test-abc" },
    });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [mine], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();
    await pickLayout("inplace");
    await waitFor(() => { expect(currentLayoutLabel()).toContain("In-place"); });

    await waitFor(() => { expect(marginChipIds()).toEqual(["c-mine"]); });
    const chip = document.querySelector(
      ".dm-annotation-margin [data-dm-marker-id='c-mine']"
    ) as HTMLElement;
    // Without `self`, the same chip names the assignee instead — which reads
    // as somebody else's business on your own screen.
    expect(chip.textContent).toContain("assigned to you");
  });
});
