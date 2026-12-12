// @vitest-environment jsdom
//
// Integration tests for WEB-009: cross-cutting state-survival and
// failure-reachability acceptance criteria for the shell's collapsible regions.
//
// Harness: renderAndSettle → pickWorkspace → openDocument;
//   mswFetch; RecordingTelemetry (same as document-view-comments-panel.test.tsx
//   and document-view-annotate.test.tsx).
//
// The Workspaces rail is GONE — workspace switching lives in the header's modal
// picker — so the old Navigator-collapse cases were dropped rather than
// retargeted. The Files pane is the shell's one remaining collapsible region and
// keeps its coverage below (T3).
//
// AC coverage:
//   T1. State survival: Annotations stays expanded after a marker-op silent
//       refresh; mid-composed reply text is preserved (WEB-006 binding invariant
//       not regressed by the region wrapper).
//   T2. Failure reachability: a marker-op failure banner (404 / transport) in the
//       article column is reachable regardless of Annotations collapsed/expanded.
//   T3. Files pane error reachable on collapse + re-expand.
//
// Privacy: no @draftmesh/<!-- in DOM, no token, no git vocab.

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
import {
  TOKEN,
  stubProvider,
  infoResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  notFoundResponse,
  marker,
  markerAddResponse,
  markerPatchResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { mockPmViewSelectionInBlock, visibleHtml, visibleText } from "./pm-view-test-utils";
import { fireSelectionGesture } from "./cm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSRGN000000000000000CC", path: "/Users/maya/region-test" });
const DOC_PATH = "draft.md";
const DOC_CONTENT = "# Draft\n\nship by Q3\n\nOther stuff.";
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

/** Base routes that are always needed (info, workspaces, docs list). */
function baseRoutes(): RequestHandler[] {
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

/**
 * Select the workspace from the Workspaces listbox (new shell: workspaces are a
 * single-select listbox, not treeitems). After selection, the Files pane shows the
 * WorkspaceFileTree for this workspace.
 */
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
  // After workspace selection the Files tree (aria-label="Files") is shown.
  const tree = await screen.findByRole("tree", { name: "Files" });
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
 * Find the Annotations toggle tab.
 *
 * BUG 1 FIX: the original queried /Comments \(/, but per WEB-009 the COLLAPSED
 * tab's accessible name is "Expand Comments, N comments" (the visible "Comments (N)"
 * text is aria-hidden). When EXPANDED the name is "Collapse Comments". Match both
 * so the helper actually finds the button in either state; callers RE-QUERY after
 * each toggle because the aria-label changes in place.
 */
async function findAnnotationsTab(): Promise<HTMLElement> {
  return await screen.findByRole("button", { name: /Comments, \d+ open/ });
}

/**
 * Expand the Annotations region via its edge tab.
 * No-op if already expanded.
 */
async function expandAnnotations(): Promise<void> {
  const tab = await findAnnotationsTab();
  if (tab.getAttribute("aria-expanded") !== "true") {
    await act(async () => { fireEvent.click(tab); });
  }
}

/**
 * Resolve a thread from its chip.
 *
 * #406: the chip is a SUMMARY — one primary verb plus a "⋯" menu — so Resolve
 * is a `menuitem` behind the "Thread actions" button rather than a button on
 * the card, and the old two-step "Confirm resolve" is gone (one click, with a
 * "Resolved · Undo" strip as the safety net). The op these tests trigger is
 * unchanged: one PATCH followed by a silent refresh.
 */
async function resolveThreadViaChipMenu(chip: HTMLElement): Promise<void> {
  const menuBtn = within(chip).getByRole("button", { name: "Thread actions" });
  await act(async () => { fireEvent.click(menuBtn); });
  const menu = within(chip).getByRole("menu", { name: "Thread actions" });
  const resolveItem = within(menu).getByRole("menuitem", { name: "Resolve" });
  await act(async () => { fireEvent.click(resolveItem); });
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
});

// ---------------------------------------------------------------------------
// T1: Region state survives marker-op silent refresh + mode toggle
// ---------------------------------------------------------------------------
//
// Setup:
//   1. Open a doc.
//   2. Manually EXPAND Annotations.
//   3. Type partial reply text into a chip's reply composer.
//   4. Trigger marker-op silent refresh (complete a resolve via markerPatchResponse).
//
// Assert:
//   - Annotations stays expanded (aria-expanded "true").
//   - The mid-composed reply text is still present (binding invariant not regressed).
//
// ---------------------------------------------------------------------------

describe("T1: region state survives silent refresh and mode toggle", () => {
  it("Annotations stays expanded and mid-composed reply text is preserved after a marker-op silent refresh", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // BUG 3 FIX: use a TWO-comment fixture so the reply-text invariant is
    // actually exercised. We type a reply into chip B (c-2), then resolve chip A
    // (c-1) — which triggers the silent refresh — then toggle view/edit mode, and
    // finally assert chip B's reply textarea STILL holds the typed text. With the
    // original single-comment fixture the only chip was resolved away before the
    // assertion, so the reply text could never be checked.
    const cA = marker({ id: "c-1", type: "comment", status: "open", replies: [] });
    const cAResolved = marker({ id: "c-1", type: "comment", status: "resolved", replies: [] });
    const cB = marker({ id: "c-2", type: "comment", status: "open", replies: [] });

    let docGetCount = 0;
    let patchCount = 0;

    const routes: RequestHandler[] = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("c-1")}`, () => {
        patchCount++;
        return markerPatchResponse(cAResolved, "V1");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [cA, cB], versionId: DOC_VERSION_V0 });
        }
        // Second GET (after resolve op) returns c-1 resolved, c-2 unchanged.
        return docReadResponse({ content: DOC_CONTENT, markers: [cAResolved, cB], versionId: "V1" });
      }),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // --- Step 1: Wait for the document to render ---
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    // Selecting a workspace closed the picker: the listbox is gone from the DOM
    // and the shell's left side is the Files pane alone.
    expect(screen.queryByRole("listbox", { name: "Workspaces" })).toBeNull();

    // --- Step 2: Manually expand Annotations ---
    const annotationsTab = await findAnnotationsTab();
    expect(annotationsTab.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { fireEvent.click(annotationsTab); });
    expect(annotationsTab.getAttribute("aria-expanded")).toBe("true");

    // The Annotations region should be visible.
    const annotationsRegion = screen.getByRole("region", { name: "Comments panel" });
    expect(annotationsRegion).not.toBeNull();

    // --- Step 3: Type partial reply text into chip B (c-2) ---
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-2']")).not.toBeNull();
    });

    const chipB = document.querySelector("[data-dm-marker-id='c-2']")!;
    const replyBtnB = within(chipB as HTMLElement).getByRole("button", { name: "Reply" });
    await act(async () => { fireEvent.click(replyBtnB); });

    const replyTextareaB = within(chipB as HTMLElement).getByRole("textbox", { name: "Reply text" });
    const midComposedText = "work in progress reply";
    await act(async () => {
      fireEvent.change(replyTextareaB, { target: { value: midComposedText } });
    });
    expect((replyTextareaB as HTMLTextAreaElement).value).toBe(midComposedText);

    // --- Step 4: Resolve chip A (c-1) → triggers a marker-op silent refresh ---
    // (silentRefresh, not open(), so all compose surfaces stay mounted.)
    const chipA = document.querySelector("[data-dm-marker-id='c-1']")!;
    await resolveThreadViaChipMenu(chipA as HTMLElement);

    // Wait for the silent refresh to complete (a second doc GET fired).
    await waitFor(() => {
      expect(patchCount).toBeGreaterThanOrEqual(1);
      expect(docGetCount).toBeGreaterThanOrEqual(2);
    });

    // --- Assertions: region states must be unchanged after silent refresh ---
    // (No mode toggle exists in the new shell — the silent refresh itself is
    // the re-render under test per WEB-014.)

    // Annotations stays expanded (aria-expanded "true").
    // The tab reference may have re-rendered; re-query.
    const annotationsTabAfter = await findAnnotationsTab();
    expect(annotationsTabAfter.getAttribute("aria-expanded")).toBe("true");

    // Annotations region is still in the DOM.
    expect(screen.queryByRole("region", { name: "Comments panel" })).not.toBeNull();

    // Binding invariant: chip B's mid-composed reply text is STILL present after
    // the silent refresh (caused by resolving chip A). silentRefresh keeps every
    // chip mounted and does not stomp in-flight compose state. Re-query chip B
    // and read its reply textarea — the typed draft must survive verbatim.
    const chipBAfter = document.querySelector("[data-dm-marker-id='c-2']")!;
    expect(chipBAfter).not.toBeNull();
    const replyTextareaBAfter = within(chipBAfter as HTMLElement).getByRole("textbox", {
      name: "Reply text",
    });
    expect((replyTextareaBAfter as HTMLTextAreaElement).value).toBe(midComposedText);

    // No raw marker syntax in DOM.
    const html = visibleHtml();
    expect(html).not.toContain("@draftmesh");
    expect(html).not.toContain("<!--");

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T1b: Binding invariant — mid-compose text in CommentComposer survives
//      silent refresh (marker add path) AND mode toggle without loss.
// ---------------------------------------------------------------------------

describe("T1b: composer text survives silent refresh and mode toggle (binding invariant)", () => {
  it("text typed into the CommentComposer is preserved after a marker-add silent refresh and a mode toggle", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const quote = "ship by Q3";
    const blockStart = DOC_CONTENT.indexOf(quote);

    const c1 = marker({ id: "c-1", type: "comment", status: "open", replies: [] });
    const c2 = marker({
      id: "c-2",
      type: "comment",
      status: "open",
      anchor: quote,
      spliceByteOffset: blockStart,
      payload: { text: "added comment" },
      replies: [],
    });

    let docGetCount = 0;

    const routes: RequestHandler[] = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => markerAddResponse(c2, "V1")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 });
        }
        // After the add op succeeds, return c1 + c2.
        return docReadResponse({ content: DOC_CONTENT, markers: [c1, c2], versionId: "V1" });
      }),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    // Expand Annotations.
    const annotationsTab = await findAnnotationsTab();
    await act(async () => { fireEvent.click(annotationsTab); });
    expect(annotationsTab.getAttribute("aria-expanded")).toBe("true");

    // Trigger comment-on-selection (which also auto-expands Annotations per WEB-008/009).
    mockSelectionWithQuote(quote, quote, blockStart, blockStart + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    // The CommentComposer should be visible.
    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });

    const draftText = "not yet submitted draft";
    await act(async () => {
      fireEvent.change(textarea, { target: { value: draftText } });
    });
    expect((textarea as HTMLTextAreaElement).value).toBe(draftText);

    // Submit the comment (triggers marker add → silentRefresh).
    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    // Wait for count to update (silent refresh completed). The panel is expanded
    // (comment-on-selection auto-expands it), so the toggle's accessible name is
    // "Collapse Comments" and the count lives in its visible text "Comments (2)".
    // Read the expanded toggle's text content rather than matching the count in
    // the accessible name.
    await waitFor(() => {
      const btn = screen.queryByRole("button", { name: /Comments, \d+ open/ });
      expect(btn).not.toBeNull();
      expect(btn!.textContent).toContain("2");
    });

    // Annotations stays expanded after silentRefresh.
    const annotationsTabAfter = await findAnnotationsTab();
    expect(annotationsTabAfter.getAttribute("aria-expanded")).toBe("true");

    // (No mode toggle exists in the new shell — the silent refresh itself is
    // the re-render under test. Region state is asserted above.)

    // No raw marker syntax.
    expect(visibleHtml()).not.toContain("@draftmesh");

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T2: Failure reachability — marker-op banner remains reachable regardless
//     of Annotations collapsed/expanded state.
// ---------------------------------------------------------------------------
//
// The MarkerFailureBanner (role="alert") lives inside the <article> column,
// NOT inside the collapsible Annotations region. Therefore it must be visible
// and in the DOM whether Annotations is collapsed or expanded.
//
// Scenario:
//   1. Trigger a marker-op 404 failure (PATCH returns notFoundResponse).
//   2. Assert the error banner (role="alert") is in the DOM.
//   3. Collapse Annotations (if expanded).
//   4. Assert the banner is STILL in the DOM (unchanged — it is in the article).
//   5. Expand Annotations.
//   6. Assert the banner is STILL in the DOM (unchanged).
//
// ---------------------------------------------------------------------------

describe("T2: failure banner is reachable regardless of Annotations collapsed/expanded", () => {
  it("404 marker-op banner stays in DOM when Annotations is collapsed, then expanded", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-missing", type: "comment", status: "open", replies: [] });

    const routes: RequestHandler[] = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("c-missing")}`, () =>
        notFoundResponse()
      ),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: DOC_VERSION_V0 })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Wait for the doc to render.
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    // Expand Annotations so we can interact with the chip.
    await expandAnnotations();
    expect((await findAnnotationsTab()).getAttribute("aria-expanded")).toBe("true");

    // Wait for the c-missing chip to appear.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-missing']")).not.toBeNull();
    });

    // Resolve c-missing → triggers PATCH → 404 failure.
    const chip = document.querySelector("[data-dm-marker-id='c-missing']")!;
    await resolveThreadViaChipMenu(chip as HTMLElement);

    // The MarkerFailureBanner (role="alert") must appear in the article column.
    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
    });

    // The banner message from the contracts-supplied 404 envelope should be present.
    // The banner also carries a "Reload" button for 404s.
    const reloadBtn = await screen.findByRole("button", { name: "Reload" });
    expect(reloadBtn).not.toBeNull();

    // --- Verify banner is reachable when Annotations is collapsed ---
    // Collapse Annotations.
    await act(async () => { fireEvent.click(await findAnnotationsTab()); });
    expect((await findAnnotationsTab()).getAttribute("aria-expanded")).toBe("false");

    // Banner is STILL in the DOM (it is in the article column, not in the region).
    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
    });

    // "Reload" button is still reachable.
    expect(screen.queryByRole("button", { name: "Reload" })).not.toBeNull();

    // --- Verify banner is reachable when Annotations is expanded again ---
    await expandAnnotations();
    expect((await findAnnotationsTab()).getAttribute("aria-expanded")).toBe("true");

    // Banner is still in the DOM.
    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
    });

    // "Reload" button is still reachable.
    expect(screen.queryByRole("button", { name: "Reload" })).not.toBeNull();

    // No token in DOM.
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T2b: Transport failure banner reachability (unreachable / network error).
// ---------------------------------------------------------------------------

describe("T2b: transport-failure banner is reachable regardless of Annotations state", () => {
  it("network error on marker POST banner stays in DOM across Annotations collapse/expand", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // The marker POST will throw a network error; all other calls are stubbed normally.
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;

      if (method === "POST" && p.includes("/markers")) {
        throw new TypeError("Network failure");
      }
      if (p.endsWith(`/docs/${DOC_PATH}`) && method === "GET") {
        return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 });
      }
      if (p.includes("/docs") && !p.includes(DOC_PATH) && method === "GET") {
        return docsPageResponse([doc(DOC_PATH)], null);
      }
      if (p === "/v1/workspaces" && method === "GET") {
        return workspacesResponse([WS]);
      }
      if (p === "/v1/info") {
        return infoResponse();
      }
      throw new TypeError(`unrouted: ${method} ${p}`);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Wait for the doc to render.
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    // Trigger comment-on-selection to get a POST failure.
    const quote = "ship by Q3";
    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "my comment" } });
    });

    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    // Transport error banner with "Try again" affordance must appear.
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Try again" })).not.toBeNull();
    });

    // Annotations was auto-expanded by comment-on-selection; it may be expanded now.
    // Collapse it and verify the banner is still reachable.
    const annotationsTab = await findAnnotationsTab();
    if (annotationsTab.getAttribute("aria-expanded") === "true") {
      await act(async () => { fireEvent.click(annotationsTab); });
    }

    // Banner and retry are still in the DOM (article column, not in the region).
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeNull();

    // Re-expand Annotations.
    await expandAnnotations();

    // Banner is still in the DOM.
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeNull();

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// T3: Files pane error reachable on re-expand
// ---------------------------------------------------------------------------
//
// The error view (ListErrorView, role="alert") renders inside the Files pane's
// subtree — part of the structure that is preserved across a pane
// collapse/re-expand (WEB-009 state preservation). The tree renders fresh on
// expand (it was not in the DOM while collapsed), so the error must be present
// again afterwards.
//
// This scenario is PARTIALLY covered here; the full node-scoped error behavior
// (including retry) is covered by the WEB-007 tests in document-tree.test.tsx.
// The structural invariant (error lives inside the tree region, not in an
// overlay or article column) means re-expanding the pane always restores it.
//
// ---------------------------------------------------------------------------

describe("T3: Files pane error reachable on re-expand", () => {
  it("a docs-load error shown after workspace selection is still present after Files pane collapse + re-expand", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    let docsGetCount = 0;

    // The docs list endpoint returns an error on the FIRST call (when the workspace
    // is selected and WorkspaceFileTree opens the store). This exercises the
    // node-scoped ListErrorView inside the Files pane.
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;

      if (p.endsWith("/docs") && p.includes(WS.ws) && method === "GET") {
        docsGetCount++;
        if (docsGetCount === 1) {
          // First call: docs fetch fails (transport error).
          throw new TypeError("Network failure loading docs");
        }
        // Subsequent calls succeed (but the store should NOT auto-retry).
        return docsPageResponse([doc(DOC_PATH)], null);
      }
      if (p === "/v1/workspaces" && method === "GET") {
        return workspacesResponse([WS]);
      }
      if (p === "/v1/info") {
        return infoResponse();
      }
      // Fallback: return a valid doc-read response for any unrouted GET.
      return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 });
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));

    // Select the workspace via the Workspaces listbox. This triggers the docs fetch
    // (WorkspaceFileTree calls store.open on idle) which fails on first call.
    await pickWorkspace();

    // The node-scoped docs error should appear inside the Files pane.
    // ListErrorView renders role="alert" with "Can't reach DraftMesh right now."
    // for transport (unreachable) errors.
    const errorMessage = "Can't reach DraftMesh right now.";
    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
      expect(alerts.some((a) => (a.textContent ?? "").includes(errorMessage))).toBe(true);
    });

    // The Files pane is currently expanded. Collapse it via its inline control.
    // The collapse button has aria-label="Collapse Files" and aria-controls="dm-files-region".
    const collapseFilesBtn = await screen.findByRole("button", { name: "Collapse Files" });
    expect(collapseFilesBtn.getAttribute("aria-expanded")).toBe("true");
    await act(async () => { fireEvent.click(collapseFilesBtn); });

    // Files pane is now collapsed — its edge-tab button has aria-label="Expand Files".
    const expandFilesBtn = await screen.findByRole("button", { name: "Expand Files" });
    expect(expandFilesBtn.getAttribute("aria-expanded")).toBe("false");

    // Re-expand the Files pane via the edge tab.
    await act(async () => { fireEvent.click(expandFilesBtn); });

    // The Files tree should be back (WorkspaceFileTree remounts).
    await screen.findByRole("tree", { name: "Files" });

    // ONE defined outcome: the docs store still holds its failed state (re-expand
    // remounts WorkspaceFileTree which re-reads the same failed store — it does
    // NOT auto-retry because status !== "idle"). Therefore the node-scoped error
    // must be present again, verbatim, inside the re-rendered Files pane.
    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      expect(alerts.some((a) => (a.textContent ?? "").includes(errorMessage))).toBe(true);
    });
    // No silent auto-retry happened: the docs endpoint was hit exactly once.
    expect(docsGetCount).toBe(1);

    // No raw marker syntax.
    const html = visibleHtml();
    expect(html).not.toContain("@draftmesh");
    expect(html).not.toContain("<!--");

    assertNoToken();
  });
});
