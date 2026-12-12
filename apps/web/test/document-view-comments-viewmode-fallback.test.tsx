// @vitest-environment jsdom
//
// Integration tests for LAYOUT-005: comments view-mode fallback behaviour.
// Tests run through the full App harness using the renderAndSettle → pickWorkspace
// → openDocument → expand-panel flow — mirroring the pattern in
// document-view-comments-panel.test.tsx and document-view-comments-viewmode.test.tsx.
//
// CM6 drive-mechanism note (Task 3.1 Stage B): the pre-rebuild version of this
// file used the Code-view surface toggle as its deterministic fallback
// trigger — jsdom has no real layout, so the ResizeObserver-driven narrow-pane
// detection could never fire on its own, and switching to Code view was a
// reliable way to force canInPlace=false. The CM6 rebuild has exactly one
// editor surface (no Code/Rich toggle to switch through), so that drive
// mechanism is retired. Instead, this file installs a MockResizeObserver as
// `globalThis.ResizeObserver` and drives the SAME production code path
// (document-view.tsx's own ResizeObserver on `[data-doc-prose-area]`, feeding
// `paneWideEnough` → `useCommentsView`'s `canInPlace`) by manually invoking the
// observer callback with a fabricated `contentRect.width` — a narrow width
// reproduces a real "the pane got too narrow" resize event exactly the way a
// browser would deliver it, without needing an actual layout engine.
//
// Acceptance criteria covered:
//   TFB1. The pane narrowing below the threshold while preference is
//         "inplace" renders the LIST presentation (chip <ul aria-label=
//         "Comments"> in the aside, NOT in the prose); the stored localStorage
//         value stays "inplace" (preference preserved while fallback active).
//   TFB2. The pane widening back above the threshold restores In-place (chips
//         render in the prose region again, list absent from aside).
//   TFB3. A capturing Telemetry stub records web.comments.viewmode with
//         trigger:"fallback" when the auto-degrade to list occurs. The stored
//         localStorage preference is NOT overwritten by the fallback emission.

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
import { openWorkspacePicker } from "./shell-test-utils";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

// ---------------------------------------------------------------------------
// localStorage stub helpers — same pattern as document-view-comments-viewmode.test.tsx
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
// MockResizeObserver — lets a test manually fire the exact callback
// document-view.tsx's narrow-pane detector registers, with a fabricated
// contentRect.width, instead of relying on a real (jsdom-absent) layout
// engine. Tracks which target each instance observes so a test can pick out
// the ONE watching `[data-doc-prose-area]` from among the others
// AnnotationMargin/MarkerBodyLayer create (they each observe `view.dom`).
// ---------------------------------------------------------------------------

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  private readonly callback: ResizeObserverCallback;
  target: Element | null = null;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.push(this);
  }
  observe(target: Element): void {
    this.target = target;
  }
  unobserve(): void {
    this.target = null;
  }
  disconnect(): void {
    this.target = null;
  }
  fire(width: number): void {
    this.callback(
      [{ contentRect: { width } } as ResizeObserverEntry],
      this as unknown as ResizeObserver
    );
  }
}

function triggerResize(target: Element, width: number): void {
  const inst = [...MockResizeObserver.instances].reverse().find((i) => i.target === target);
  if (!inst) throw new Error("triggerResize: no ResizeObserver observing the given target");
  inst.fire(width);
}

/** Fire a narrow-width resize on the prose container (below
 *  NARROW_PANE_THRESHOLD_PX in document-view.tsx). */
async function triggerNarrowPane(): Promise<void> {
  const container = document.querySelector("[data-doc-prose-area]");
  if (!container) throw new Error("prose container not mounted");
  await act(async () => { triggerResize(container, 300); });
}

/** Fire a wide-width resize on the prose container (above the threshold). */
async function triggerWidePane(): Promise<void> {
  const container = document.querySelector("[data-doc-prose-area]");
  if (!container) throw new Error("prose container not mounted");
  await act(async () => { triggerResize(container, 900); });
}

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSCMFB000000000000000DD", path: "/Users/maya/fallback-test" });
const DOC_PATH = "report.md";
const DOC_CONTENT = "# Report\n\nSome important text here.\n\nAnother paragraph here.";
const DOC_VERSION_V0 = "V0";

function doc(path: string) {
  return { path, byteSize: 256, modifiedAt: "2026-06-19T12:00:00.000Z" };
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

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  MockResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  // Seed localStorage with "inplace" preference before every test — this is the
  // precondition for all fallback scenarios: user has already chosen In-place.
  stubLocalStorage({ "draftmesh.commentsView": "inplace" });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// TFB1: narrow pane while preference is "inplace" → LIST presentation, pref unchanged
// ---------------------------------------------------------------------------

describe("TFB1: a narrow pane with 'inplace' preference degrades to list presentation", () => {
  it("chips appear in aside <ul aria-label='Comments'> (not prose) once the pane narrows; localStorage stays 'inplace'", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });
    const c2 = marker({ id: "c-2", type: "comment", status: "open", spliceByteOffset: 30 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: DOC_VERSION_V0 })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    // Verify the preference was loaded from localStorage. #406: the text
    // toggle became a "⋯" menu, so the RENDERED mode is read from the
    // control's own live region rather than a visible button label.
    expect(screen.getByText(/^Comments: (List|In-place) view$/).textContent).toContain("In-place");

    // While wide, In-place is genuinely active: no aside chip list (chips
    // render via the CM-geometry margin inside the prose area instead).
    const regionBefore = screen.getByRole("region", { name: "Comments panel" });
    expect(within(regionBefore).queryByRole("list", { name: "Comments" })).toBeNull();

    // Narrow the pane — this is the deterministic fallback trigger.
    await triggerNarrowPane();

    // After narrowing, the effective mode must have fallen back to "list".
    // The aside chip list should now be present.
    const region = screen.getByRole("region", { name: "Comments panel" });
    const chipList = await within(region).findByRole("list", { name: "Comments" });
    expect(chipList).not.toBeNull();
    const listItems = within(chipList).getAllByRole("listitem");
    expect(listItems.length).toBe(2);

    // Chips must NOT be rendered in the prose area (the CM-geometry margin is inactive).
    const proseArea = document.querySelector("[data-doc-prose-area]");
    expect(proseArea).not.toBeNull();
    expect(within(proseArea as HTMLElement).queryByRole("list", { name: "Comments" })).toBeNull();

    // The stored localStorage preference must still be "inplace" — the fallback
    // degrades effectiveMode WITHOUT overwriting the user's stored intent.
    expect(localStorage.getItem("draftmesh.commentsView")).toBe("inplace");

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// TFB4 (issue #245): where the in-place margin SITS in the layout
// ---------------------------------------------------------------------------

describe("TFB4: the in-place margin is a column beside the editor", () => {
  it("mounts as a flex sibling of the editor inside a widened prose card", async () => {
    // ISSUE #245. jsdom has no layout engine, so this asserts the STRUCTURE
    // that produces the layout rather than measuring it — which is the part
    // that was wrong: the margin sized itself as a 280px flex column
    // (`flexShrink: 0`) while its parent was a plain block, so it stacked
    // BELOW the whole editor and every chip, positioned at an editor-relative
    // `top` inside a box that begins after the editor, was drawn a full
    // editor-height down. Reaching a chip meant scrolling past the end of the
    // prose, which is what "clicking a chip blanks the document" was.
    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    const proseArea = document.querySelector("[data-doc-prose-area]");
    expect(proseArea).not.toBeNull();
    const margin = (proseArea as HTMLElement).querySelector(".dm-annotation-margin");
    expect(margin).not.toBeNull();

    // A flex ROW is what makes `width: 280; flexShrink: 0` mean a column.
    const row = (margin as HTMLElement).parentElement;
    expect(row?.className ?? "").toContain("flex");

    // And the editor is the column BEFORE it — not an ancestor of it.
    const editorColumn = (margin as HTMLElement).previousElementSibling;
    // #1461 U5.5: in Read the editor is the ProseMirror view.
    expect(editorColumn?.querySelector(".ProseMirror")).not.toBeNull();
    expect(editorColumn?.contains(margin as HTMLElement)).toBe(false);

    // The card grows by the column instead of squeezing the reading measure.
    expect((proseArea as HTMLElement).className).toContain("max-w-[1072px]");
    expect((proseArea as HTMLElement).className).not.toContain("max-w-3xl");
  });

  it("gives the card its reading width back when the mode falls back to list", async () => {
    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();
    await triggerNarrowPane();

    const proseArea = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(proseArea.querySelector(".dm-annotation-margin")).toBeNull();
    expect(proseArea.className).toContain("max-w-3xl");
  });
});

// ---------------------------------------------------------------------------
// TFB2: the pane widening back restores In-place presentation
// ---------------------------------------------------------------------------

describe("TFB2: widening the pane back restores In-place presentation", () => {
  it("after a narrow-pane fallback, widening the pane restores chips inside [data-doc-prose-area]", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });
    const c2 = marker({ id: "c-2", type: "comment", status: "open", spliceByteOffset: 30 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: DOC_VERSION_V0 })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    // Step 1: narrow the pane — triggers the fallback (inplace → list).
    await triggerNarrowPane();

    // Verify fallback is active: aside chip list is present.
    const regionAfterNarrow = screen.getByRole("region", { name: "Comments panel" });
    expect(within(regionAfterNarrow).queryByRole("list", { name: "Comments" })).not.toBeNull();

    // Step 2: widen the pane — the stored "inplace" preference should be restored.
    await triggerWidePane();

    // After widening, the aside chip list should be gone (In-place mode is
    // active again; chips are anchored in the prose via the CM-geometry margin).
    const regionAfterWide = screen.getByRole("region", { name: "Comments panel" });
    await waitFor(() => {
      expect(within(regionAfterWide).queryByRole("list", { name: "Comments" })).toBeNull();
    });

    // The CM-geometry margin renders chips inside [data-doc-prose-area].
    await waitFor(() => {
      const proseAreaEl = document.querySelector("[data-doc-prose-area]");
      expect(proseAreaEl).not.toBeNull();
      const inProseChips = proseAreaEl!.querySelectorAll("[data-dm-marker-id]");
      expect(inProseChips.length).toBeGreaterThan(0);
    });

    // The localStorage preference is still "inplace" — was never overwritten.
    expect(localStorage.getItem("draftmesh.commentsView")).toBe("inplace");

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// TFB3: Telemetry records fallback; stored preference NOT overwritten
// ---------------------------------------------------------------------------

describe("TFB3: telemetry records fallback with trigger:'fallback'; stored preference unchanged", () => {
  it("narrowing the pane emits web.comments.viewmode { mode:'list', trigger:'fallback' } and does NOT overwrite localStorage", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const { telemetry, events } = makeRecordingTelemetry();

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });
    const c2 = marker({ id: "c-2", type: "comment", status: "open", spliceByteOffset: 30 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: DOC_VERSION_V0 })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(
      storeWith(mswFetch(...routes) as unknown as typeof fetch),
      telemetry
    );
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    // Confirm we start in In-place mode (preference loaded from localStorage).
    expect(screen.getByText(/^Comments: (List|In-place) view$/).textContent).toContain("In-place");

    // No fallback event should have been emitted yet (initial mount does not emit).
    const fallbackEventsBefore = events.filter(
      (e) => e.event === "web.comments.viewmode" &&
             (e.tags as Record<string, unknown>)["trigger"] === "fallback"
    );
    expect(fallbackEventsBefore.length).toBe(0);

    // Narrow the pane — this triggers the fallback transition (inplace → list).
    await triggerNarrowPane();

    // A fallback telemetry event must have been emitted.
    await waitFor(() => {
      const fallbackEvents = events.filter(
        (e) => e.event === "web.comments.viewmode" &&
               (e.tags as Record<string, unknown>)["trigger"] === "fallback"
      );
      expect(fallbackEvents.length).toBeGreaterThan(0);
    });

    const fallbackEvents = events.filter(
      (e) => e.event === "web.comments.viewmode" &&
             (e.tags as Record<string, unknown>)["trigger"] === "fallback"
    );
    const fallbackEvent = fallbackEvents[0]!;

    // The event must record mode:"list" (the effective fallback mode).
    expect((fallbackEvent.tags as Record<string, unknown>)["mode"]).toBe("list");

    // The trigger must be "fallback" (not "manual").
    expect((fallbackEvent.tags as Record<string, unknown>)["trigger"]).toBe("fallback");

    // The ws tag must be present (opaque workspace id).
    expect((fallbackEvent.tags as Record<string, unknown>)["ws"]).toBe(WS.ws);

    // No privacy leakage in the fallback event.
    const keys = Object.keys(fallbackEvent.tags ?? {});
    expect(keys).not.toContain("path");
    expect(keys).not.toContain("text");
    expect(keys).not.toContain("id");

    // CRITICAL: the stored localStorage preference must still be "inplace" —
    // the fallback telemetry emission must never call writeCommentsViewPref()
    // or otherwise overwrite the user's stored intent.
    expect(localStorage.getItem("draftmesh.commentsView")).toBe("inplace");

    assertNoToken();
  });

  it("fallback event is NOT emitted on initial mount when already in list mode (no spurious emit)", async () => {
    // Override beforeEach stub: start with no preference (defaults to "list").
    // A user who has never set the preference should not receive a fallback event
    // when opening a doc with a narrow pane — fallback only fires on a transition
    // from inplace to list, not when the initial state is already list.
    vi.unstubAllGlobals();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    stubLocalStorage({}); // empty = defaults to "list"

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 10 });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })
      ),
      ...baseRoutes(),
    ];

    const { telemetry, events } = makeRecordingTelemetry();

    await renderAndSettle(
      storeWith(mswFetch(...routes) as unknown as typeof fetch),
      telemetry
    );
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    // Narrow the pane (no fallback should fire — preference is already "list").
    await triggerNarrowPane();

    // No fallback event should have been emitted.
    const fallbackEvents = events.filter(
      (e) => e.event === "web.comments.viewmode" &&
             (e.tags as Record<string, unknown>)["trigger"] === "fallback"
    );
    expect(fallbackEvents.length).toBe(0);
  });
});
