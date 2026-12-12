// @vitest-environment jsdom
//
// Component integration tests for WEB-008: collapsible comments panel.
// Scenarios mirror the spec acceptance criteria:
//   T1. Default-collapsed with count, aria-expanded=false, chip list absent.
//   T2. Expand reveals chips + authoring; collapse hides them; count persists.
//   T3. Add / reply / resolve while expanded: WEB-006 paths work, count updates.
//   T4. Comment-on-selection while collapsed auto-expands + focuses composer.
//   T5. Zero comments: calm "Comments (0)", expanding shows empty-state affordance.
//   T6. Keyboard + SR: aria-expanded, aria-controls, accessible name.
//   T7. Telemetry: toggle emits web.comments.toggle; auto-expand does not.
//
// Privacy: no @draftmesh/<!-- in DOM, no token, no git vocab.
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
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Telemetry, WebTelemetryEvent, TelemetryTags, TagsFor } from "../src/connection/telemetry";
import { bucketDocCount } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  staleResponse,
  marker,
  markerAddResponse,
  markerPatchResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { mockPmViewSelectionInBlock, visibleHtml, visibleText } from "./pm-view-test-utils";
import { resetThreadFilters } from "../src/ui/comments-filter-memory";
import { RESOLVE_GRACE_MS } from "../src/ui/document-view";
import { fireSelectionGesture } from "./cm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

// #1167 D6: a cloud-bound copy, so the room has other people in it and an
// unaddressed ask stays "Unanswered" rather than the solo "For you".
const WS = wsSummary({
  ws: "01WSCMT000000000000000BB",
  path: "/Users/maya/comments-test",
  cloudWorkspaceId: "01CLOUD000000000000000BB",
});
const DOC_PATH = "notes.md";
const DOC_CONTENT = "# Notes\n\nship by Q3\n\nOther stuff.";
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
function baseRoutes(): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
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

/** Mock window.getSelection to return a selection of `quote` inside a data-dm-render-root element. */
function mockSelectionWithQuote(
  quote: string,
  blockContent: string,
  blockStartOffset: number,
  blockEndOffset: number
): void {
  // #1460 U4: Read renders through the PM surface — select `quote` in the
  // PM block `blockContent` describes (the old fabricated
  // `[data-dm-render-root] [data-sourcepos]` block is gone).
  void [blockStartOffset, blockEndOffset];
  mockPmViewSelectionInBlock(quote, blockContent);
}

/** Locates the inline ReadSelectionMenu popup summoned by a selection made
 *  via `mockSelectionWithQuote` + a `selectionchange` dispatch. Replaces the
 *  removed standalone "Comment on selection" toolbar button. */
function readSelectionMenu(): HTMLElement {
  const menu = document.querySelector("[data-dm-read-selection-menu]");
  expect(menu).not.toBeNull();
  return menu as HTMLElement;
}

/**
 * #406 P1: a thread resolved from its own chip is held in the list for
 * `RESOLVE_GRACE_MS` so the chip stays MOUNTED and its "Resolved · Undo"
 * strip is on screen. Cases that want the after state drive the clock past
 * the window rather than waiting on it.
 *
 * `shouldAdvanceTime` keeps the wall clock moving under the fake timers, so
 * `waitFor`'s own polling (and every debounce the app arms on open) behaves
 * exactly as it does with real ones.
 */
function useResolveGraceClock(): void {
  vi.useFakeTimers({ shouldAdvanceTime: true });
}

async function passResolveGraceWindow(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(RESOLVE_GRACE_MS + 50);
  });
}

afterEach(() => {
  cleanup();
  // Module-level by design (the choice has to outlive the panel being
  // arbitrated closed), so one test's chip would otherwise be the next
  // test's default — every case here shares one ws + path.
  resetThreadFilters();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
});

// ---------------------------------------------------------------------------
// T1: Default-collapsed with count, aria-expanded=false, chips absent
// ---------------------------------------------------------------------------

describe("T1: default-collapsed with count, chip list absent", () => {
  it("opens with aria-expanded=false, label 'Comments (3)', no chip list in a11y tree", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open" });
    const c2 = marker({ id: "c-2", type: "comment", status: "open" });
    const c3 = marker({ id: "c-3", type: "comment", status: "open" });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1, c2, c3], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Toggle button is present (collapsed: aria-label carries the count).
    // The header toggle names the ONE open count: "Comments, N open".
    const toggle = await screen.findByRole("button", { name: /Comments, 3 open/ });
    expect(toggle).not.toBeNull();

    // It is collapsed by default.
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    // The annotation chip list is NOT in the a11y tree.
    expect(screen.queryByRole("list", { name: "Comments" })).toBeNull();

    // The panel region itself is not rendered (collapsed).
    expect(screen.queryByRole("region", { name: "Comments panel" })).toBeNull();

    // No raw marker syntax in DOM.
    const html = visibleHtml();
    expect(html).not.toContain("@draftmesh");
    expect(html).not.toContain("<!--");

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T2: Expand reveals chips; collapse hides; count persists
// ---------------------------------------------------------------------------

describe("T2: expand reveals chips + aria-controls; collapse hides; count persists", () => {
  it("toggle open: aria-expanded=true, region present, aria-controls resolves; toggle closed: chips gone, count remains", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open" });
    const c2 = marker({ id: "c-2", type: "comment", status: "open" });
    const c3 = marker({ id: "c-3", type: "comment", status: "open" });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1, c2, c3], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // The header toggle names the ONE open count: "Comments, N open".
    const toggle = await screen.findByRole("button", { name: /Comments, 3 open/ });

    // Click to expand.
    await act(async () => { fireEvent.click(toggle); });

    // aria-expanded is now true (same button element, aria-label + class change in-place).
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // The region is present with accessible name "Comments panel".
    const region = screen.getByRole("region", { name: "Comments panel" });
    expect(region).not.toBeNull();

    // aria-controls points to the RAIL the button opens. #406 Phase 2: the
    // button no longer controls the Comments region directly — it controls the
    // one inspector, of which Comments is a tab — so the controlled element is
    // the rail, and the region lives inside it.
    const controlsId = toggle.getAttribute("aria-controls");
    expect(controlsId).toBe("inspector");
    const controlledEl = document.getElementById(controlsId!);
    expect(controlledEl).not.toBeNull();
    expect(controlledEl!.contains(region)).toBe(true);

    // The chip list is visible.
    const commentList = within(region).getByRole("list", { name: "Comments" });
    expect(commentList).not.toBeNull();

    // All three chips are in the list.
    const chips = within(commentList).getAllByRole("listitem");
    expect(chips.length).toBe(3);

    // Reply affordance is present on the first chip.
    expect(within(chips[0] as HTMLElement).queryByRole("button", { name: "Reply" })).not.toBeNull();

    // Click to collapse.
    await act(async () => { fireEvent.click(toggle); });

    // aria-expanded is false again.
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    // The chip list is gone from the a11y tree.
    expect(screen.queryByRole("list", { name: "Comments" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Comments panel" })).toBeNull();

    // The count still shows 3 in the collapsed tab label.
    // The header toggle names the ONE open count: "Comments, N open".
    expect(screen.getByRole("button", { name: /Comments, 3 open/ })).not.toBeNull();

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T3: Add / reply / resolve while expanded — WEB-006 paths + count updates
// ---------------------------------------------------------------------------

describe("T3: add / reply / resolve while expanded — resolve LEAVES the list and the count", () => {
  // REWRITTEN for #406. The old rule was "resolve keeps the count" — a
  // resolved thread stayed in the list, still numbered, still counted, and a
  // document whose every comment had been answered still read "12 comments".
  // Resolved is now history: it leaves the list, the numbering and every
  // count, and is reachable only through the "Resolved (N)" disclosure.
  it("add increments the open count; reply keeps it", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const quote = "ship by Q3";
    const blockStart = DOC_CONTENT.indexOf(quote);

    const c1 = marker({ id: "c-1", type: "comment", status: "open", replies: [] });

    // After add: doc has 2 comments (c1 + c2).
    const c2 = marker({
      id: "c-2",
      type: "comment",
      status: "open",
      anchor: quote,
      spliceByteOffset: blockStart,
      payload: { text: "we need a plan" },
      replies: [],
    });
    const c1Replied = marker({
      id: "c-1",
      type: "comment",
      status: "open",
      replies: [{ text: "agreed!", author: "maya" }],
    });
    const c1Resolved = marker({ id: "c-1", type: "comment", status: "resolved", replies: c1Replied.replies });

    let docGetCount = 0;
    let patchCount = 0;

    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => markerAddResponse(c2, "V1")),
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("c-1")}`, () => {
          patchCount++;
          if (patchCount === 1) return markerPatchResponse(c1Replied, "V2");
          return markerPatchResponse(c1Resolved, "V3");
        }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
          docGetCount++;
          if (docGetCount === 1) return docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 });
          if (docGetCount === 2) return docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: "V1" });
          if (docGetCount === 3) return docReadResponse({ content: DOC_CONTENT, markers: [c1Replied, c2], versionId: "V2" });
          return docReadResponse({ content: DOC_CONTENT, markers: [c1Resolved, c2], versionId: "V3" });
        }),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Expand the panel. The header toggle names the ONE open count.
    const toggle = await screen.findByRole("button", { name: /Comments, 1 open/ });
    await act(async () => { fireEvent.click(toggle); });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // ADD a comment via selection.
    mockSelectionWithQuote(quote, quote, blockStart, blockStart + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => { fireEvent.change(textarea, { target: { value: "we need a plan" } }); });

    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    // After add, the open count becomes 2.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Comments, 2 open/ })).not.toBeNull();
    });

    // No raw marker syntax ever.
    const html = visibleHtml();
    expect(html).not.toContain("@draftmesh");
    expect(html).not.toContain("<!--");

    // Wait for the c-1 chip (panel is still expanded).
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-1']")).not.toBeNull();
    });

    // REPLY on c1 — a reply does not close anything, so the count stays at 2.
    const chip1 = document.querySelector("[data-dm-marker-id='c-1']")!;
    const replyBtn = within(chip1 as HTMLElement).getByRole("button", { name: "Reply" });
    await act(async () => { fireEvent.click(replyBtn); });

    const replyTextarea = within(chip1 as HTMLElement).getByRole("textbox", { name: "Reply text" });
    await act(async () => { fireEvent.change(replyTextarea, { target: { value: "agreed!" } }); });

    const sendBtn = within(chip1 as HTMLElement).getByRole("button", { name: "Send" });
    await act(async () => { fireEvent.click(sendBtn); });

    // The reply landed and the canonical read-back is on screen.
    await waitFor(() => {
      expect(screen.getByText("agreed!")).not.toBeNull();
    });
    expect(screen.getByRole("button", { name: /Comments, 2 open/ })).not.toBeNull();

    assertNoToken();
  });

  it("resolve DROPS the thread from the list, the numbering and the count, and files it under Resolved (1)", async () => {
    // The rule this phase changed, on its own fixture: resolve is the FIRST
    // marker op in this document, so the write's base is the one the read
    // handed over and nothing else is in flight to confuse the outcome.
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    useResolveGraceClock();

    const c1 = marker({ id: "c-1", type: "comment", status: "open", spliceByteOffset: 8, replies: [] });
    const c2 = marker({ id: "c-2", type: "comment", status: "open", spliceByteOffset: 20, replies: [] });
    const c1Resolved = marker({
      id: "c-1",
      type: "comment",
      status: "resolved",
      spliceByteOffset: 8,
      replies: [],
    });

    let docGetCount = 0;
    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("c-1")}`, () => markerPatchResponse(c1Resolved, "V1")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
          docGetCount++;
          if (docGetCount === 1) {
            return docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: DOC_VERSION_V0 });
          }
          return docReadResponse({ content: DOC_CONTENT, markers: [c1Resolved, c2], versionId: "V1" });
        }),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const toggle = await screen.findByRole("button", { name: /Comments, 2 open/ });
    await act(async () => { fireEvent.click(toggle); });

    // Before: two numbered chips, no disclosure at all (an empty "Resolved (0)"
    // would be the permanent chrome this phase removes).
    const regionBefore = screen.getByRole("region", { name: "Comments panel" });
    expect(within(within(regionBefore).getByRole("list", { name: "Comments" })).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /Resolved \(/ })).toBeNull();

    // Resolve from the chip's "⋯", in ONE click — Undo is the safety net, and
    // the confirm step is reserved for Accept.
    const chip = document.querySelector("[data-dm-marker-id='c-1']") as HTMLElement;
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Thread actions" }));
    });
    await act(async () => {
      fireEvent.click(within(chip).getByRole("menuitem", { name: "Resolve" }));
    });

    // THE NEW RULE: the count drops, the chip leaves the list, the numbering
    // closes up behind it, and the thread is reachable only under the
    // disclosure — which is SHUT until asked.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Comments, 1 open/ })).not.toBeNull();
    });
    // ...but not INSTANTLY: #406 P1 holds the just-resolved thread in the list
    // for the grace window so its own Undo can be seen and used. The count is
    // already 1 (a thread in the window is resolved, and nothing counts it);
    // the chip leaves when the window closes.
    await passResolveGraceWindow();
    const region = screen.getByRole("region", { name: "Comments panel" });
    const list = within(region).getByRole("list", { name: "Comments" });
    const remaining = within(list).getAllByRole("listitem");
    expect(remaining).toHaveLength(1);
    expect(list.querySelector("[data-dm-marker-id='c-1']")).toBeNull();
    expect(
      within(remaining[0] as HTMLElement).getByRole("button", { name: /Navigate to comment 1 / })
    ).toBeTruthy();

    const disclosure = screen.getByRole("button", { name: /Resolved \(1\)/ });
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("[data-dm-resolved-row='c-1']")).toBeNull();
    await act(async () => { fireEvent.click(disclosure); });
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector("[data-dm-resolved-row='c-1']")).not.toBeNull();

    // It is gone from the in-prose body markers too — the margin and the list
    // number themselves from one set.
    expect(document.querySelector("[data-dm-marker-id='body-c-1']")).toBeNull();

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T3c: #406 P1 — one-click resolve is actually UNDOABLE.
//
// The defect this covers: resolve fired, the chip's own "Resolved · Undo"
// strip appeared, and the panel dropped the thread out of the list on the
// SAME render — so the chip unmounted with the strip inside it and the Undo
// was never on screen for a single frame. Resolve could not be undone, and
// the disclosure row offered no other door.
// ---------------------------------------------------------------------------

describe("T3c: resolve keeps its chip for the grace window, and Undo puts the thread back", () => {
  /** Resolve `c-1` from its own chip's "⋯" menu — one click. */
  async function resolveFromChip(): Promise<void> {
    const chip = document.querySelector("[data-dm-marker-id='c-1']") as HTMLElement;
    expect(chip).not.toBeNull();
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Thread actions" }));
    });
    await act(async () => {
      fireEvent.click(within(chip).getByRole("menuitem", { name: "Resolve" }));
    });
  }

  it("resolve → chip still mounted with Undo at 0 open → Undo reopens it → resolve again → the window closes and it files under Resolved (1)", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    useResolveGraceClock();

    const openThread = marker({
      id: "c-1",
      type: "comment",
      status: "open",
      spliceByteOffset: 8,
      replies: [],
    });
    const resolvedThread = marker({
      id: "c-1",
      type: "comment",
      status: "resolved",
      spliceByteOffset: 8,
      replies: [],
    });

    // The daemon's view of this one thread, flipped by each PATCH: resolve,
    // reopen, resolve. Every later GET answers with whatever the last write
    // made true, which is what makes the Undo round trip real rather than a
    // local guess.
    let current = openThread;
    let versionId = DOC_VERSION_V0;
    let patchCount = 0;
    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("c-1")}`, () => {
          patchCount++;
          current = patchCount % 2 === 1 ? resolvedThread : openThread;
          versionId = `V${patchCount}`;
          return markerPatchResponse(current, versionId);
        }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [current], versionId })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const toggle = await screen.findByRole("button", { name: /Comments, 1 open/ });
    await act(async () => { fireEvent.click(toggle); });

    await resolveFromChip();

    // The COUNT drops immediately — a thread in the grace window is resolved,
    // and nothing counts it.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Comments, 0 open/ })).not.toBeNull();
    });
    // The CHIP does not: it is still in the list, still the same instance, and
    // it is carrying the Undo strip that the whole one-click design rests on.
    const chip = document.querySelector("[data-dm-marker-id='c-1']") as HTMLElement;
    expect(chip).not.toBeNull();
    const strip = chip.querySelector("[data-dm-resolve-undo='c-1']") as HTMLElement;
    expect(strip).not.toBeNull();
    expect(strip.textContent ?? "").toContain("Resolved");
    // It is in ONE place, not two: held out of the disclosure until the
    // window closes.
    expect(screen.queryByRole("button", { name: /Resolved \(/ })).toBeNull();
    // And it carries no chip NUMBER while it waits — the numbers behind it
    // have already closed up, so "Navigate to comment 0" would be a button
    // wired to nothing.
    expect(within(chip).queryByRole("button", { name: /Navigate to comment/ })).toBeNull();

    // UNDO: the thread comes back, open, counted, and in the list.
    await act(async () => {
      fireEvent.click(within(strip).getByRole("button", { name: "Undo" }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Comments, 1 open/ })).not.toBeNull();
    });
    expect(patchCount).toBe(2);
    expect(document.querySelector("[data-dm-marker-id='c-1']")).not.toBeNull();
    expect(document.querySelector("[data-dm-resolve-undo='c-1']")).toBeNull();
    expect(screen.queryByRole("button", { name: /Resolved \(/ })).toBeNull();

    // Resolve again and let the window run out: NOW it is history.
    await resolveFromChip();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Comments, 0 open/ })).not.toBeNull();
    });
    await passResolveGraceWindow();
    expect(document.querySelector("[data-dm-marker-id='c-1']")).toBeNull();
    expect(screen.getByRole("button", { name: /Resolved \(1\)/ })).not.toBeNull();

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T3d: #406 P1 — the second reopen door, for a thread whose Undo is long gone.
// ---------------------------------------------------------------------------

describe("T3d: Reopen from the 'Resolved (N)' disclosure", () => {
  it("a thread resolved before this session is reopened from its row and returns to the open list", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const resolvedThread = marker({
      id: "c-old",
      type: "comment",
      status: "resolved",
      spliceByteOffset: 8,
      replies: [],
      payload: { text: "Cut the second half of this sentence" },
    });
    const reopened = marker({
      id: "c-old",
      type: "comment",
      status: "open",
      spliceByteOffset: 8,
      replies: [],
      payload: { text: "Cut the second half of this sentence" },
    });

    // Resolved on arrival: no grace window is involved here, which is the
    // point — this is the door for every thread whose 5-second Undo expired.
    let current = resolvedThread;
    let versionId = DOC_VERSION_V0;
    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("c-old")}`, () => {
          current = reopened;
          versionId = "V1";
          return markerPatchResponse(reopened, versionId);
        }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [current], versionId })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const toggle = await screen.findByRole("button", { name: /Comments, 0 open/ });
    await act(async () => { fireEvent.click(toggle); });

    const disclosure = screen.getByRole("button", { name: /Resolved \(1\)/ });
    await act(async () => { fireEvent.click(disclosure); });
    const row = document.querySelector("[data-dm-resolved-row='c-old']") as HTMLElement;
    expect(row).not.toBeNull();

    const reopen = within(row).getByRole("button", { name: /^Reopen Cut the second half/ });
    await act(async () => { fireEvent.click(reopen); });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Comments, 1 open/ })).not.toBeNull();
    });
    const region = screen.getByRole("region", { name: "Comments panel" });
    const list = within(region).getByRole("list", { name: "Comments" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list.querySelector("[data-dm-marker-id='c-old']")).not.toBeNull();
    // The disclosure is gone with its last row: an empty "Resolved (0)" is
    // permanent chrome this panel refuses.
    expect(screen.queryByRole("button", { name: /Resolved \(/ })).toBeNull();

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T3b: question markers gain Reply (threaded-replies spec 2026-07-04) — the
// chip shows a Reply affordance and the reply reaches the daemon as a PATCH
// with an `addReply.text` body (previously questions were read-only).
// ---------------------------------------------------------------------------

describe("T3b: a question thread is answered from its chip — the text reaches the daemon as addReply", () => {
  // REWRITTEN for #406. The chip carries ONE primary chosen by marker type, so
  // a question leads with **Answer** rather than Reply; the composer and the
  // write underneath are the same, and this case still exists to prove the
  // typed text reaches the daemon as `addReply.text` rather than being
  // swallowed by a read-only chip (which is what questions used to be).
  it("question chip shows Answer; sending posts a PATCH whose body carries addReply.text", async () => {
    const quote = "ship by Q3";
    const blockStart = DOC_CONTENT.indexOf(quote);

    const q1 = marker({
      id: "q-1",
      type: "question",
      status: "open",
      anchor: quote,
      spliceByteOffset: blockStart,
      payload: { prompt: "Which region first?" },
      replies: [],
    });
    const q1Replied = marker({
      id: "q-1",
      type: "question",
      status: "open",
      anchor: quote,
      spliceByteOffset: blockStart,
      payload: { prompt: "Which region first?" },
      replies: [{ text: "start with EU", author: "maya" }],
    });

    let docGetCount = 0;
    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("q-1")}`, () => markerPatchResponse(q1Replied, "V1")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
          docGetCount++;
          if (docGetCount === 1) return docReadResponse({ content: DOC_CONTENT, markers: [q1], versionId: DOC_VERSION_V0 });
          return docReadResponse({ content: DOC_CONTENT, markers: [q1Replied], versionId: "V1" });
        }),
      ...baseRoutes(),
    ];

    // Wrap the routed fetch to capture PATCH request bodies (the route handlers
    // themselves receive no args, so capture at the fetch boundary).
    const routed = mswFetch(...routes) as unknown as typeof fetch;
    const patchBodies: Array<Record<string, unknown>> = [];
    const capturingFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH" && typeof init?.body === "string") {
        patchBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return routed(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(capturingFetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Expand the panel.
    const toggle = await screen.findByRole("button", { name: /Comments, 1 open/ });
    await act(async () => { fireEvent.click(toggle); });

    // The question chip carries an Answer affordance (previously read-only) as
    // its primary. Issue #1168: Reply sits beside it as an outlined secondary
    // (discuss without closing), so both are present.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='q-1']")).not.toBeNull();
    });
    const chip = document.querySelector("[data-dm-marker-id='q-1']")!;
    expect(within(chip as HTMLElement).getByRole("button", { name: "Reply" })).toBeTruthy();
    const answerBtn = within(chip as HTMLElement).getByRole("button", { name: "Answer" });
    await act(async () => { fireEvent.click(answerBtn); });

    const replyTextarea = within(chip as HTMLElement).getByRole("textbox", { name: "Answer text" });
    await act(async () => { fireEvent.change(replyTextarea, { target: { value: "start with EU" } }); });

    const sendBtn = within(chip as HTMLElement).getByRole("button", { name: "Send answer" });
    await act(async () => { fireEvent.click(sendBtn); });

    // The text reached the daemon as a PATCH whose body carries addReply.text.
    await waitFor(() => {
      const replyPatch = patchBodies.find(
        (b) => (b.addReply as { text?: string } | undefined)?.text === "start with EU"
      );
      expect(replyPatch).toBeDefined();
    });
  });
});

// ---------------------------------------------------------------------------
// T4: Comment-on-selection while collapsed auto-expands + focuses composer
// ---------------------------------------------------------------------------

describe("T4: comment-on-selection while collapsed auto-expands + focuses composer", () => {
  it("panel auto-expands and composer receives focus when affordance triggered while collapsed", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const quote = "ship by Q3";
    const blockStart = DOC_CONTENT.indexOf(quote);

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Verify panel is collapsed (default). The toggle names "Comments, N open".
    const toggle = await screen.findByRole("button", { name: /Comments, 0 open/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    // Set up a prose selection.
    mockSelectionWithQuote(quote, quote, blockStart, blockStart + quote.length);
    await act(async () => { fireSelectionGesture(); });

    // Click "Comment on selection" while panel is still collapsed.
    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    // The toggle should now be expanded (auto-expand).
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // The composer is rendered (it lives in the article column, separate from the panel).
    const composer = await screen.findByRole("form", { name: "Add comment" });
    expect(composer).not.toBeNull();

    // The composer textarea exists and is focusable.
    const composerTextarea = within(composer).getByRole("textbox", { name: "Comment text" });
    expect(composerTextarea).not.toBeNull();

    // The textarea should have received focus (CommentComposer auto-focuses on mount).
    await waitFor(() => {
      expect(document.activeElement).toBe(composerTextarea);
    });

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T5: Zero comments — calm "Comments (0)", expanding shows empty-state affordance
// ---------------------------------------------------------------------------

describe("T5: zero comments — calm 'Comments (0)', expanding shows empty-state", () => {
  it("collapsed shows 'Comments (0)' with no alert; expanded shows 'No comments yet' status and no spinner", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Toggle is calm — not an alert. Its name is "Comments, N open".
    const toggle = await screen.findByRole("button", { name: /Comments, 0 open/ });
    expect(toggle).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    // Panel region not rendered while collapsed.
    expect(screen.queryByRole("region", { name: "Comments panel" })).toBeNull();

    // Expand.
    await act(async () => { fireEvent.click(toggle); });

    // The region is present.
    const region = screen.getByRole("region", { name: "Comments panel" });
    expect(region).not.toBeNull();

    // The "No comments yet" calm status is visible.
    const noAnnotations = within(region).getByRole("status");
    expect(noAnnotations.textContent).toContain("No comments yet");

    // No spinner / aria-busy.
    expect(region.querySelector("[aria-busy='true']")).toBeNull();

    // No alert role (the empty state must be calm).
    expect(within(region).queryByRole("alert")).toBeNull();

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T11 (final-review Issue 2): approval markers stay out of the comments panel
// — they render in the header (ApprovalControls) ONLY, never as a margin
// chip / list item / count / orphaned-section entry.
// ---------------------------------------------------------------------------

describe("T11: approval markers excluded from the comments panel", () => {
  it("a doc with one comment + one approval shows the approval in the header, not the comments panel/count", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open" });
    const approval = marker({
      id: "a-1",
      type: "approval",
      author: "Maya",
      principalId: "p-maya",
      payload: { decision: "approved", contentHash: "sha256:default" },
      spliceByteOffset: 0,
    });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1, approval], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Count reflects only the real comment — the approval is not counted.
    const toggle = await screen.findByRole("button", { name: /Comments, 1 open/ });
    expect(toggle).not.toBeNull();

    // The header carries the decision as the sign-off CHIP (#406 replaced
    // `ApprovalControls`'s always-drawn row with `DocSignoffControls`, which
    // draws one state word and a primary only where a decision is owed).
    const header = document.querySelector("[data-dm-signoff-controls]");
    expect(header).not.toBeNull();
    const chip = header!.querySelector("[data-dm-signoff-chip]");
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toContain("Approved");

    // Expand the comments panel: only the comment chip is present, no
    // approval chip, no orphaned-approval entry.
    await act(async () => { fireEvent.click(toggle); });
    const region = screen.getByRole("region", { name: "Comments panel" });
    const list = within(region).getByRole("list", { name: "Comments" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(within(region).queryByText(/Approved/)).toBeNull();
    expect(within(region).queryByText(/Orphaned/)).toBeNull();

    assertNoToken();
  });

  // Layer 3: the SAME exclusion for approval_request. annotation-chip gates
  // its affordances on explicit type lists, so a request that reached the
  // margin would render as an inert chip with no actions at all.
  it("an approval_request renders as a panel CARD and NEVER as a margin chip, list item, or count", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open" });
    const request = marker({
      id: "r-1",
      type: "approval_request",
      author: "Dana",
      principalId: "p-dana",
      status: "open",
      payload: { contentHash: "sha256:default", note: "Look at §3" },
      spliceByteOffset: 0,
      assignedTo: { name: "Priya", principalId: "p-priya" },
    });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1, request], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Epic #406: the header's ONE count is `openThreadCount` — open threads
    // PLUS open sign-off asks. The comment and the ask are both live business
    // on this document, so the number is 2. What the ask must still never do
    // is become a numbered list item or a margin chip, which is what the rest
    // of this case asserts.
    const toggle = await screen.findByRole("button", { name: /Comments, 2 open/ });
    expect(toggle).not.toBeNull();

    // #333 took the ask rows out of the header (spec D3), and #406 went
    // further: with no decision recorded and none owed by this viewer, the
    // header's sign-off controls are not drawn at all. Nothing about the ask
    // appears in the document bar — the positive assertion that the request
    // parsed moved to the panel card below, which is its one home now.
    const docBar = document.querySelector("[data-dm-doc-bar]") as HTMLElement;
    expect(docBar).not.toBeNull();
    expect(within(docBar).queryByText(/asked Priya to sign off/)).toBeNull();

    await act(async () => { fireEvent.click(toggle); });
    const region = screen.getByRole("region", { name: "Comments panel" });
    const list = within(region).getByRole("list", { name: "Comments" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    // The exclusion this test exists for is from the CHIP LIST, the margin and
    // the count — not from the panel as a whole. Issue #333 gives the ask its
    // own card at the top of the panel (spec D3), so the sentence IS in the
    // region now; what must never happen is it becoming a numbered list item.
    expect(within(list).queryByText(/asked Priya to sign off/)).toBeNull();
    expect(within(region).queryByText(/Orphaned/)).toBeNull();
    const askCards = region.querySelectorAll("[data-dm-signoff-ask-card]");
    expect(askCards).toHaveLength(1);
    // #406 gave the card the chip's anatomy, so the asker and the verb phrase
    // are separate elements rather than one sentence node.
    const askCard = askCards[0] as HTMLElement;
    expect(askCard.querySelector("[data-dm-signoff-ask-asker]")?.textContent).toBe("Dana");
    expect(askCard.querySelector("[data-dm-signoff-ask-verb]")?.textContent).toBe(
      "asked Priya to sign off"
    );
    // Rendered ONCE, in the panel: the header's row is gone, not duplicated.
    expect(document.querySelectorAll("[data-dm-signoff-request-row]")).toHaveLength(0);
    expect(document.querySelectorAll("[data-dm-signoff-ask-verb]")).toHaveLength(1);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T12 (#406): the panel head is a row of filter chips, not a "Comments" title
// ---------------------------------------------------------------------------

describe("T12: the Comments head's filter chips", () => {
  // The signed-in principal comes from the default `/v1/identity` route in
  // helpers.ts: p-test-abc / "Test User".
  const SELF = { name: "Test User", principalId: "p-test-abc" };

  /** needs=1 · open=4 · mine=1 · questions=1 · resolved=1 */
  function mixedMarkers() {
    return [
      // Addressed to me by name → the partition's `assigned` reason.
      marker({
        id: "m-needs",
        type: "comment",
        status: "open",
        spliceByteOffset: 8,
        payload: { text: "can you check this" },
        assignedTo: SELF,
      }),
      // Written by me, addressed to nobody → mine, but not owed back to me.
      marker({
        id: "m-mine",
        type: "comment",
        status: "open",
        spliceByteOffset: 12,
        author: "Test User",
        principalId: "p-test-abc",
        payload: { text: "a note of my own" },
      }),
      // An unassigned open question stays visible under Open and Questions,
      // but is not work addressed specifically to this reader.
      marker({
        id: "m-question",
        type: "question",
        status: "open",
        spliceByteOffset: 16,
        payload: { prompt: "Which region first?" },
      }),
      // Somebody else's, addressed to nobody.
      marker({
        id: "m-other",
        type: "comment",
        status: "open",
        spliceByteOffset: 20,
        payload: { text: "unrelated" },
      }),
      // History: in no list, no number and no count.
      marker({
        id: "m-resolved",
        type: "comment",
        status: "resolved",
        spliceByteOffset: 24,
        payload: { text: "sorted" },
      }),
    ];
  }

  function chip(filter: string): HTMLElement | null {
    return document.querySelector(`[data-dm-thread-filter="${filter}"]`);
  }

  function listItems(): HTMLElement[] {
    const region = screen.getByRole("region", { name: "Comments panel" });
    const list = within(region).queryByRole("list", { name: "Comments" });
    return list === null ? [] : (within(list).getAllByRole("listitem") as HTMLElement[]);
  }

  async function openMixedDoc(markers: ReturnType<typeof mixedMarkers>): Promise<void> {
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers, versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
    await act(async () => { fireEvent.click(toggle); });
  }

  it("draws a chip only where it has rows, counts OPEN threads only, and lands on Needs you", async () => {
    await openMixedDoc(mixedMarkers());

    // The resolved thread is in NO count: open is 4, not 5.
    expect(chip("needs")?.textContent).toBe("Needs you (1)");
    expect(chip("open")?.textContent).toBe("Open (4)");
    expect(chip("mine")?.textContent).toBe("Mine (1)");
    expect(chip("questions")?.textContent).toBe("Questions (1)");
    expect(chip("all")?.textContent).toBe("All");

    // The panel opens on the reader's own business.
    expect(chip("needs")?.getAttribute("aria-pressed")).toBe("true");
    expect(chip("open")?.getAttribute("aria-pressed")).toBe("false");
    expect(listItems()).toHaveLength(1);

    // And the header's ONE number agrees with the "Open" chip.
    expect(screen.getByRole("button", { name: /Comments, 4 open/ })).not.toBeNull();
  });

  it("omits Needs you / Mine / Questions entirely when they are empty, and lands on Open", async () => {
    // A permanently-drawn "Mine (0)" is exactly the chrome this phase removes.
    await openMixedDoc([
      marker({ id: "m-other", type: "comment", status: "open", spliceByteOffset: 20 }),
    ] as ReturnType<typeof mixedMarkers>);

    expect(chip("needs")).toBeNull();
    expect(chip("mine")).toBeNull();
    expect(chip("questions")).toBeNull();
    expect(chip("open")?.textContent).toBe("Open (1)");
    expect(chip("open")?.getAttribute("aria-pressed")).toBe("true");
    expect(chip("all")).not.toBeNull();
    expect(listItems()).toHaveLength(1);
  });

  it("picking a chip filters the list without renumbering it", async () => {
    await openMixedDoc(mixedMarkers());

    await act(async () => { fireEvent.click(chip("mine")!); });
    expect(chip("mine")?.getAttribute("aria-pressed")).toBe("true");
    let items = listItems();
    expect(items).toHaveLength(1);
    // Chip numbers are positions in the DOCUMENT, which is how chip→marker
    // navigation is addressed — filtering must not renumber them. `m-mine` is
    // the second open thread by offset, so it stays chip 2.
    expect(
      within(items[0] as HTMLElement).getByRole("button", { name: /Navigate to comment 2 / })
    ).toBeTruthy();

    await act(async () => { fireEvent.click(chip("questions")!); });
    items = listItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.getAttribute("data-dm-marker-id")).toBe("m-question");

    await act(async () => { fireEvent.click(chip("all")!); });
    expect(listItems()).toHaveLength(4);
  });

  it("shows ambient questions only outside Needs, and avoids duplicating the Questions list", async () => {
    await openMixedDoc(mixedMarkers());
    // The panel lands on Needs because the assigned comment is addressed to
    // this reader. The unassigned question is ambient, so the auxiliary block
    // does not leak it into Needs.
    expect(document.querySelector("[data-dm-needs-deciding]")).toBeNull();

    await act(async () => { fireEvent.click(chip("questions")!); });
    // Questions renders it in the main list, so the auxiliary copy stays out.
    expect(document.querySelector("[data-dm-needs-deciding]")).toBeNull();

    await act(async () => { fireEvent.click(chip("open")!); });
    // Open intentionally carries the broader document context.
    expect(document.querySelector("[data-dm-needs-deciding]")).not.toBeNull();
  });

  it("remembers the choice for this document and restores it on reopen", async () => {
    await openMixedDoc(mixedMarkers());
    await act(async () => { fireEvent.click(chip("mine")!); });

    // Collapse and reopen the panel — the choice is the reader's, not the
    // panel's.
    const toggle = screen.getByRole("button", { name: /Comments, \d+ open/ });
    await act(async () => { fireEvent.click(toggle); });
    expect(document.querySelector("[data-dm-thread-filter]")).toBeNull();
    await act(async () => { fireEvent.click(toggle); });
    expect(chip("mine")?.getAttribute("aria-pressed")).toBe("true");
    expect(listItems()).toHaveLength(1);
  });

  it("falls a selected filter back to Open once its count reaches zero", async () => {
    // The board's `clampFilter`, at RENDER time: a stored choice whose rows
    // have gone must never paint an empty list for a frame first. Here the one
    // open question is answered, which empties the Questions chip underneath
    // the reader standing on it.
    const markers = mixedMarkers();
    const answered = marker({
      id: "m-question",
      type: "question",
      status: "resolved",
      spliceByteOffset: 16,
      payload: { prompt: "Which region first?" },
      replies: [{ text: "start with EU", author: "Test User" }],
    });

    let docGetCount = 0;
    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("m-question")}`, () => markerPatchResponse(answered, "V1")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
          docGetCount++;
          if (docGetCount === 1) {
            return docReadResponse({ content: DOC_CONTENT, markers, versionId: DOC_VERSION_V0 });
          }
          return docReadResponse({
            content: DOC_CONTENT,
            markers: markers.map((m) => (m.id === "m-question" ? answered : m)),
            versionId: "V1",
          });
        }),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: /Comments, 4 open/ }));
    });

    await act(async () => { fireEvent.click(chip("questions")!); });
    expect(listItems()).toHaveLength(1);

    // Answer it from its chip — one op, resolving the question.
    const questionChip = document.querySelector("[data-dm-marker-id='m-question']") as HTMLElement;
    await act(async () => {
      fireEvent.click(within(questionChip).getByRole("button", { name: "Answer" }));
    });
    await act(async () => {
      fireEvent.change(within(questionChip).getByRole("textbox", { name: "Answer text" }), {
        target: { value: "start with EU" },
      });
    });
    await act(async () => {
      fireEvent.click(within(questionChip).getByRole("button", { name: "Send answer" }));
    });

    await waitFor(() => {
      expect(chip("questions")).toBeNull();
    });
    // Fallen back to Open, showing every open thread — never an empty list
    // under a chip that is no longer there.
    expect(chip("open")?.getAttribute("aria-pressed")).toBe("true");
    expect(listItems()).toHaveLength(3);
    expect(screen.getByRole("button", { name: /Resolved \(2\)/ })).not.toBeNull();
  });

  it("says a document is FINISHED, not empty, when every thread has been resolved", async () => {
    // "No comments yet" about a document whose comments were all answered
    // denies work that happened.
    await openMixedDoc([
      marker({ id: "m-resolved", type: "comment", status: "resolved", spliceByteOffset: 24 }),
    ] as ReturnType<typeof mixedMarkers>);

    expect(screen.getByRole("button", { name: /Comments, 0 open/ })).not.toBeNull();
    expect(chip("open")?.textContent).toBe("Open (0)");
    const region = screen.getByRole("region", { name: "Comments panel" });
    expect(within(region).getByRole("status").textContent).toBe(
      "Nothing open on this document."
    );
    expect(screen.getByRole("button", { name: /Resolved \(1\)/ })).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T13 (#406): the overflow's "Ask for sign-off…" reaches a panel that may not
// be mounted yet — and must not keep reaching it afterwards.
// ---------------------------------------------------------------------------

describe("T13: Ask for sign-off… opens the composer once, not forever", () => {
  async function openDocWithNoAsks(): Promise<void> {
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          docReadResponse({
            content: DOC_CONTENT,
            markers: [marker({ id: "c-1", type: "comment", status: "open" })],
            versionId: DOC_VERSION_V0,
          })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
  }

  async function chooseAskForSignoff(): Promise<void> {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /Ask for sign-off/ }));
    });
  }

  it("expands Comments and opens the composer, and closing the panel retires the nonce", async () => {
    await openDocWithNoAsks();

    // Nothing is owed on this document, so the sign-off block is not drawn at
    // all — that is the demand gate.
    expect(document.querySelector("[data-dm-signoff-asks]")).toBeNull();

    await chooseAskForSignoff();
    await screen.findByRole("region", { name: "Comments panel" });
    expect(document.querySelector("[data-dm-signoff-picker]")).not.toBeNull();

    // The reader dismisses the composer and collapses the panel, which
    // unmounts the block entirely.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    const toggle = screen.getByRole("button", { name: /Comments, \d+ open/ });
    await act(async () => { fireEvent.click(toggle); });
    expect(screen.queryByRole("region", { name: "Comments panel" })).toBeNull();

    // REOPENING MUST NOT REOPEN IT. A nonce the host never retires makes the
    // block remount with it still set, which reads as "the row was just
    // clicked" — so the composer the reader dismissed comes back, every time,
    // for the rest of the session.
    await act(async () => { fireEvent.click(toggle); });
    await screen.findByRole("region", { name: "Comments panel" });
    expect(document.querySelector("[data-dm-signoff-picker]")).toBeNull();
    expect(document.querySelector("[data-dm-signoff-asks]")).toBeNull();

    // …and the row still works on the next press.
    await chooseAskForSignoff();
    expect(document.querySelector("[data-dm-signoff-picker]")).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T6: Keyboard + SR — aria-expanded, aria-controls, accessible name, count
// ---------------------------------------------------------------------------

describe("T6: keyboard + SR — aria semantics and accessible name", () => {
  it("toggle is a real button, aria-expanded flips on click, aria-controls resolves, region keeps 'Annotations' name", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open" });
    const c2 = marker({ id: "c-2", type: "comment", status: "open" });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // The header toggle names the ONE open count: "Comments, N open".
    const toggle = await screen.findByRole("button", { name: /Comments, 2 open/ });

    // It must be a real <button> element (not a div) so Enter/Space work natively.
    expect(toggle.tagName.toLowerCase()).toBe("button");

    // aria-expanded starts false.
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    // Focus and activate via click (testing-library fires native keyboard events through click).
    toggle.focus();
    await act(async () => { fireEvent.click(toggle); });

    // aria-expanded is now true (same DOM element — aria-label + className changed in-place).
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // aria-controls resolves to the rail; the Comments region is inside it.
    const controlsId = toggle.getAttribute("aria-controls");
    expect(controlsId).toBe("inspector");
    const rail = document.getElementById(controlsId!);
    expect(rail).not.toBeNull();
    const region = screen.getByRole("region", { name: "Comments panel" });
    expect(rail!.contains(region)).toBe(true);

    // The region's accessible role and name are unchanged by the fold.
    expect(region.getAttribute("role")).toBe("region");
    expect(region.getAttribute("aria-label")).toBe("Comments panel");

    // The count is conveyed in the aria-label (non-color-only — text carries "2 comments").
    // The toggle name is "Comments, 2 open" in both states; the glyph shows 2.
    // After click the button is expanded; verify the text content still carries the count.
    expect(toggle.textContent).toContain("2");

    // Activate again (simulate Enter via fireEvent.keyDown then click).
    await act(async () => {
      // A real button activates on Enter and Space natively — we verify the
      // mechanism by simulating keyDown without crashing, then using click.
      fireEvent.keyDown(toggle, { key: "Enter", code: "Enter" });
    });
    await act(async () => { fireEvent.click(toggle); });

    // Collapsed again.
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    // Region unmounted.
    expect(document.getElementById(controlsId!)).toBeNull();

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T7: Telemetry — web.comments.toggle with bucket; auto-expand does not emit
// ---------------------------------------------------------------------------

describe("T7: telemetry — toggle emits web.comments.toggle; auto-expand does not", () => {
  it("explicit toggle emits open:true then open:false with bucket; auto-expand from onCompose does not emit toggle event", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const { telemetry, events } = makeRecordingTelemetry();

    const quote = "ship by Q3";
    const blockStart = DOC_CONTENT.indexOf(quote);

    const c1 = marker({ id: "c-1", type: "comment", status: "open" });
    const c2 = marker({ id: "c-2", type: "comment", status: "open" });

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

    // The header toggle names the ONE open count: "Comments, N open".
    const toggle = await screen.findByRole("button", { name: /Comments, 2 open/ });

    // Expand — explicit toggle click (same DOM element persists across state changes).
    await act(async () => { fireEvent.click(toggle); });
    // Collapse — explicit toggle click.
    await act(async () => { fireEvent.click(toggle); });

    // Exactly two web.comments.toggle events, in order.
    const toggleEvents = events.filter((e) => e.event === "web.comments.toggle");
    expect(toggleEvents.length).toBe(2);

    const expandEvent = toggleEvents[0]!;
    const collapseEvent = toggleEvents[1]!;

    expect((expandEvent.tags as Record<string, unknown>)["open"]).toBe(true);
    expect((collapseEvent.tags as Record<string, unknown>)["open"]).toBe(false);

    // ws is the opaque workspace id.
    expect((expandEvent.tags as Record<string, unknown>)["ws"]).toBe(WS.ws);
    expect((collapseEvent.tags as Record<string, unknown>)["ws"]).toBe(WS.ws);

    // Comment count bucket for 2 comments.
    const expectedBucket = bucketDocCount(2);
    expect((expandEvent.tags as Record<string, unknown>)["commentCountBucket"]).toBe(expectedBucket);
    expect((collapseEvent.tags as Record<string, unknown>)["commentCountBucket"]).toBe(expectedBucket);

    // No leakage: must not have path, text, or id keys.
    for (const ev of toggleEvents) {
      const keys = Object.keys(ev.tags ?? {});
      expect(keys).not.toContain("path");
      expect(keys).not.toContain("text");
      expect(keys).not.toContain("id");
    }

    // Now test auto-expand via comment-on-selection does NOT emit the toggle event.
    // Record count before auto-expand.
    const toggleCountBefore = events.filter((e) => e.event === "web.comments.toggle").length;

    // Panel is currently collapsed (we just collapsed it).
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    // Trigger comment-on-selection (auto-expand path).
    mockSelectionWithQuote(quote, quote, blockStart, blockStart + quote.length);
    await act(async () => { fireSelectionGesture(); });
    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    // Panel is now expanded.
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // No new web.comments.toggle event was emitted during auto-expand.
    const toggleCountAfter = events.filter((e) => e.event === "web.comments.toggle").length;
    expect(toggleCountAfter).toBe(toggleCountBefore);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T8: LAYOUT-004 (revised 2026-08-08) — the collapsed state renders NO aside
// at all (the old always-mounted w-6 rail scrolled away with the document);
// the toggle lives on the sticky doc bar, and expanding mounts a w-80 panel.
// ---------------------------------------------------------------------------

describe("T8: LAYOUT-004 collapsed state renders no rail; toggle lives on the sticky bar", () => {
  it("collapsed: no comments aside mounted, toggle inside [data-dm-doc-bar], article flex-grows; expanding mounts a w-80 aside", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open" });
    const c2 = marker({ id: "c-2", type: "comment", status: "open" });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // The toggle button lives on the sticky doc bar, not in a rail.
    const toggle = await screen.findByRole("button", { name: /Comments, 2 open/ });
    const bar = document.querySelector("[data-dm-doc-bar]");
    expect(bar).not.toBeNull();
    expect(bar!.contains(toggle)).toBe(true);

    // Collapsed: no comments panel is mounted at all — closed panels cost
    // zero width (the old w-6 rail is gone).
    expect(screen.queryByRole("region", { name: "Comments panel" })).toBeNull();

    // The document <article> flex-grows into the reclaimed width. UI review
    // 2026-08-02: the article keeps a readable floor (min-w-[20rem]) instead
    // of the old min-w-0, which let open side panels crush it to a sliver.
    const article = document.querySelector("article");
    expect(article).not.toBeNull();
    expect(article!.className).toContain("flex-1");
    expect(article!.className).toContain("min-w-[20rem]");

    // Expanding mounts the full rail. #406 Phase 2: it is 340px (the board's
    // `.insp`), and it is the ONE rail — Comments is a tab inside it.
    await act(async () => { fireEvent.click(toggle); });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const aside = screen.getByRole("region", { name: "Comments panel" }).closest("aside");
    expect(aside).not.toBeNull();
    expect(aside!.className).toContain("w-[340px]");
    expect(aside!.id).toBe("inspector");
    expect(aside!.className).not.toContain("w-6");

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// LAYOUT-002 fix: the EXPANDED comments aside must be its own bounded,
// internally-scrolling region (sticky + self-start + max-h-full + overflow-y-auto).
// Without these the comments column grows to its content height; when it is
// taller than the prose it drives the [data-dm-doc-scroll] flex container's
// scroll height PAST the <article>, and the sticky dual bar (whose containing
// block is the <article>) un-pins partway down the document. jsdom can't run
// sticky physics, so this guards the fix at the class-token level — the real
// pinning behaviour was verified in a browser. Regression guard: if any of
// these tokens is dropped, the sticky bar bug returns.
// ---------------------------------------------------------------------------

describe("LAYOUT-002 fix: expanded comments aside is its own bounded scroller", () => {
  it("expanded aside carries sticky + self-start + max-h-full + overflow-y-auto so the article stays the scroll driver", async () => {
    const c1 = marker({ id: "c-1", type: "comment", status: "open" });
    const c2 = marker({ id: "c-2", type: "comment", status: "open" });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const toggle = await screen.findByRole("button", { name: /Comments, 2 open/ });

    // Expand the panel (mounts the aside — collapsed renders nothing).
    await act(async () => { fireEvent.click(toggle); });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const aside = screen.getByRole("region", { name: "Comments panel" }).closest("aside");
    expect(aside).not.toBeNull();

    // The bounding-scroller tokens that keep the sticky dual bar pinned. #406
    // Phase 2 splits them across two elements: the RAIL is the bounded box
    // (sticky + self-start + max-h-full, clipping its own overflow) and the
    // tab BODY inside it is the scroller, so the tab row stays put while the
    // body scrolls. The article is still the scroll driver either way.
    const cls = aside!.className;
    expect(cls).toContain("sticky");
    expect(cls).toContain("self-start");
    expect(cls).toContain("max-h-full");
    expect(cls).toContain("overflow-hidden");
    const body = document.getElementById("inspector-body");
    expect(body).not.toBeNull();
    expect(body!.className).toContain("overflow-y-auto");
  });
});

// ---------------------------------------------------------------------------
// T9: LAYOUT-004 Edge—Max (revised 2026-08-08) — a large count keeps the
// sticky-bar toggle's visible chip capped at "99+" while the accessible name
// still carries the exact count as text.
// ---------------------------------------------------------------------------

describe("T9: LAYOUT-004 large count stays legible on the bar toggle", () => {
  it("999 comments → visible chip shows '99+', aria-label keeps exact count, no panel mounts", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const markers = Array.from({ length: 999 }, (_, i) =>
      marker({ id: `c-${i}`, type: "comment", status: "open" })
    );

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers, versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // The accessible name carries the exact count as text (count-as-text NFR),
    // even when the visible chip is capped.
    const toggle = await screen.findByRole("button", { name: /Comments, 999 open/ });

    // No panel mounts while collapsed, even with a huge count.
    expect(screen.queryByRole("region", { name: "Comments panel" })).toBeNull();

    // The visible chip is capped at "99+" (formatted, not the raw 999) so it
    // stays legible on the bar toggle.
    expect(toggle.textContent).toContain("99+");
    expect(toggle.textContent).not.toContain("999");

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T10: LAYOUT-004 touch-target NFR (revised 2026-08-08) — the sticky-bar
// toggle keeps button-sized padding so the tap area matches its toolbar
// siblings (the old full-height rail stretch is gone with the rail).
// ---------------------------------------------------------------------------

describe("T10: LAYOUT-004 bar toggle preserves the touch target", () => {
  it("toggle carries toolbar-button padding (px-2.5 py-1.5) inside the sticky bar", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-1", type: "comment", status: "open" });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const toggle = await screen.findByRole("button", { name: /Comments, 1 open/ });

    // #406: the header is ONE constant row, so the count button is a fixed
    // 32px control rather than a padded one whose height follows its text.
    // The tap target is still the full row height — `h-8` plus the row's own
    // padding — and it is still the same size as its neighbours.
    expect(toggle.className).toContain("h-8");
    expect(toggle.className).toContain("px-2.5");
    // And the toggle lives on the sticky bar, so it stays reachable at any
    // scroll depth.
    expect(document.querySelector("[data-dm-doc-bar]")!.contains(toggle)).toBe(true);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// #406 fix round 1 (F5): an open sign-off ask is open business, and the
// panel's chips have to say so.
//
// The header counts asks (`openThreadCount`) and the panel's chips did not, so
// a document whose only live item was an ask read "Comments, 1 open" over
// "Open (0)" — and then printed "Everything addressed to you is answered."
// directly above the ask card that was still waiting for an answer.
// ---------------------------------------------------------------------------

describe("F5: the panel's counts include open sign-off asks", () => {
  const ASK = marker({
    id: "r-1",
    type: "approval_request",
    author: "Dana",
    principalId: "p-dana",
    status: "open",
    spliceByteOffset: 4,
    payload: { contentHash: "sha256:x" },
    // The default identity from `identityResponse` — the ask names the viewer.
    assignedTo: { name: "Test User", principalId: "p-test-abc" },
  });

  async function openDocWithOnlyAnAsk(): Promise<void> {
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [ASK], versionId: DOC_VERSION_V0 })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
  }

  it("counts it in 'Needs you' and 'Open', and prints no empty-state over the ask card", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    await openDocWithOnlyAnAsk();

    // The header has always counted it.
    const toggle = await screen.findByRole("button", { name: /Comments, 1 open/ });
    await act(async () => { fireEvent.click(toggle); });

    const filters = document.querySelector("[data-dm-comments-filters]") as HTMLElement;
    expect(filters).not.toBeNull();
    // The chips now agree with it. "Needs you" is drawn at all only because
    // its count is non-zero, so its presence is half the assertion.
    expect(within(filters).getByRole("button", { name: "Needs you (1)" })).not.toBeNull();
    expect(within(filters).getByRole("button", { name: "Open (1)" })).not.toBeNull();

    // The ask card is on screen…
    const region = screen.getByRole("region", { name: "Comments panel" });
    expect(document.querySelector("[data-dm-signoff-asks]")).not.toBeNull();

    // …and the panel does not contradict it. "Everything addressed to you is
    // answered." over an unanswered ask is the panel calling its own contents
    // a lie.
    expect(within(region).queryByText("Everything addressed to you is answered.")).toBeNull();
    expect(within(region).queryByText(/^No comments yet/)).toBeNull();
    expect(within(region).queryByText("Nothing open on this document.")).toBeNull();

    assertNoToken();
  });
});

describe("D7: the rendered Needs-you list uses full document context", () => {
  const ASK = marker({
    id: "r-d7",
    type: "approval_request",
    author: "Dana",
    principalId: "p-dana",
    status: "open",
    payload: { contentHash: "sha256:x" },
    assignedTo: { name: "Test User", principalId: "p-test-abc" },
  });
  const APPROVAL = marker({
    id: "a-d7",
    type: "approval",
    author: "Test User",
    principalId: "p-test-abc",
    status: "resolved",
    timestamp: "2026-10-04T09:00:00.000Z",
    payload: { decision: "approved", contentHash: "sha256:x" },
  });
  const SUGGESTION = marker({
    id: "s-d7",
    type: "suggestion",
    author: "Dana",
    principalId: "p-dana",
    status: "open",
    timestamp: "2026-10-04T10:00:00.000Z",
    payload: { op: "replace", replacement: "new text" },
  });
  const NAME_ONLY_ASK = marker({
    id: "r-name-d7",
    type: "approval_request",
    author: "Rafa",
    principalId: "p-rafa",
    status: "open",
    payload: { contentHash: "sha256:x" },
    assignedTo: { name: "Test User" },
  });
  const AMBIENT_QUESTION = marker({
    id: "q-ambient-d7",
    type: "question",
    author: "Rafa",
    principalId: "p-rafa",
    status: "open",
    payload: { prompt: "Anyone know?" },
  });

  it("counts the ask and suggestion, and renders the suggestion behind the same chip", async () => {
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/questions`, () =>
          new Response(
            JSON.stringify({
              versionId: DOC_VERSION_V0,
              contentHash: "hash-d7",
              open: 1,
              resolved: 0,
              truncated: true,
              candidates: [
                {
                  id: "cand-ambient-d7",
                  text: "Should anyone decide this?",
                  line: 1,
                  spliceByteOffset: 0,
                  quote: "Should anyone decide this?",
                  source: "interrogative",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          docReadResponse({
            content: DOC_CONTENT,
            markers: [SUGGESTION, APPROVAL, ASK, NAME_ONLY_ASK, AMBIENT_QUESTION],
            versionId: DOC_VERSION_V0,
          })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    fireEvent.click(await screen.findByRole("button", { name: /Comments, 4 open/ }));

    expect(screen.getByRole("button", { name: "Needs you (2)" })).not.toBeNull();
    const list = screen.getByRole("list", { name: "Comments" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list.querySelector('[data-dm-marker-id="s-d7"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-dm-signoff-ask-card]')).toHaveLength(1);
    expect(document.querySelector('[data-dm-marker-id="q-ambient-d7"]')).toBeNull();
    expect(document.querySelector('[data-dm-question-candidate="cand-ambient-d7"]')).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open (4)" }));
    expect(document.querySelectorAll('[data-dm-signoff-ask-card]')).toHaveLength(2);
    expect(document.querySelector('[data-dm-marker-id="q-ambient-d7"]')).not.toBeNull();
    await waitFor(() => {
      expect(document.querySelector('[data-dm-question-candidate="cand-ambient-d7"]')).not.toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// #406 fix round 1 (F3), revised by #1170/#1197: "Ask for sign-off…" is
// offered at the write's own rating, comment — and not below it.
// ---------------------------------------------------------------------------

describe("F3: Ask for sign-off is offered at comment, never below", () => {
  async function openAt(capability: string): Promise<void> {
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          docReadResponse({
            content: DOC_CONTENT,
            markers: [marker({ id: "c-1", type: "comment", status: "open" })],
            versionId: DOC_VERSION_V0,
            capability,
          })),
      ...baseRoutes(),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
  }

  it("offers the Ask row in the overflow at capability: comment", async () => {
    await openAt("comment");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    });
    // #1197: a commenting grantee may ask from the web for what an agent can
    // already ask on their behalf — the server rates the write at comment.
    expect(screen.getByRole("menuitem", { name: /Ask for sign-off/ })).not.toBeNull();
    // A comment-only grantee may not edit, so the markdown-source row is gone
    // too — which is what leaves the tail separator with nothing under it if
    // its condition is not narrowed alongside the rows'.
    expect(screen.queryByRole("menuitem", { name: /View markdown source/ })).toBeNull();
    // …and no rule is left standing over nothing: the tail separator's gate
    // reads the same three booleans as the three rows below it, so the menu
    // can never END on a separator.
    const menu = screen.getByRole("menu");
    const last = menu.lastElementChild;
    expect(last?.getAttribute("role")).not.toBe("separator");

  });

  it("has no Ask row in the overflow or the palette at capability: view", async () => {
    await openAt("view");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    });
    expect(screen.queryByRole("menuitem", { name: /Ask for sign-off/ })).toBeNull();
    const menu = screen.getByRole("menu");
    expect(menu.lastElementChild?.getAttribute("role")).not.toBe("separator");

    // And the palette — the other door on the same verb — does not offer it
    // either. A command registered but never drawn is the same bug one layer
    // down.
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    await act(async () => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
    });
    const palette = await screen.findByRole("dialog", { name: "Search this workspace" });
    expect(within(palette).queryByText(/Ask for sign-off/)).toBeNull();
  });

  it("still offers it to an editor", async () => {
    await openAt("edit");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    });
    expect(screen.getByRole("menuitem", { name: /Ask for sign-off/ })).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #406 fix round 1 (F8): the Resolved disclosure belongs to ONE document.
// ---------------------------------------------------------------------------

describe("F8: Resolved is collapsed again on the next document", () => {
  it("does not carry an expanded disclosure from doc A onto doc B", async () => {
    const OTHER_PATH = "other.md";
    const resolvedA = marker({
      id: "c-a",
      type: "comment",
      status: "resolved",
      spliceByteOffset: 8,
      replies: [],
    });
    const resolvedB = marker({
      id: "c-b",
      type: "comment",
      status: "resolved",
      spliceByteOffset: 8,
      replies: [],
    });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${OTHER_PATH}`, () =>
          docReadResponse({ content: DOC_CONTENT, markers: [resolvedB], versionId: DOC_VERSION_V0 })),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          docReadResponse({ content: DOC_CONTENT, markers: [resolvedA], versionId: DOC_VERSION_V0 })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH), doc(OTHER_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const toggle = await screen.findByRole("button", { name: /Comments, 0 open/ });
    await act(async () => { fireEvent.click(toggle); });

    const disclosureA = await screen.findByRole("button", { name: /Resolved \(1\)/ });
    expect(disclosureA.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { fireEvent.click(disclosureA); });
    expect(disclosureA.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector("[data-dm-resolved-row='c-a']")).not.toBeNull();

    // Doc B. Its own resolved thread must open SHUT — a disclosure is a
    // glance, and another document's history is not this one's.
    await openDocument(OTHER_PATH);
    const toggleB = await screen.findByRole("button", { name: /Comments, 0 open/ });
    await act(async () => { fireEvent.click(toggleB); });
    const disclosureB = await screen.findByRole("button", { name: /Resolved \(1\)/ });
    expect(disclosureB.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("[data-dm-resolved-row='c-b']")).toBeNull();
  });
});
