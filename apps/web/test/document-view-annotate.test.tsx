// @vitest-environment jsdom
//
// Component integration tests for WEB-006: comment / reply / resolve authoring.
// Scenarios mirror the spec acceptance criteria:
//   1. Add comment: POST body, chip renders, version advances, no raw marker in DOM.
//   2. Reply then resolve on c1: each PATCH carries held base, version advances.
//   3. 412 stale: envelope rendered verbatim, reload, comment text preserved, retry.
//   4. Re-anchor / orphan: daemon-returned anchor used, never recomputed by UI.
//   5. Empty / invalid / unreachable: error paths, text preserved, no version advance.
//
// Test structure: renderAndSettle → pickWorkspace → openDocument → interact → assert.
// mswFetch handlers are per method, since GET/POST/PATCH share the doc URL tree.
//
// Privacy / security invariants: no @draftmesh/<!-- in DOM, no token, no git vocab.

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
import { serializeMarker, type Annotation } from "@draftmesh/contracts";
import { undo } from "@codemirror/commands";
import { App } from "../src/App";
import { getCmView, fireSelectionGesture } from "./cm-test-utils";
import { SELECTION_SETTLE_MS } from "../src/ui/selection-settle";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  docSaveResponse,
  staleResponse,
  badRequestResponse,
  notFoundResponse,
  marker,
  markerAddResponse,
  markerPatchResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { mockPmViewSelection, mockPmViewSelectionInBlock, visibleHtml, visibleText } from "./pm-view-test-utils";
import { forgetCodeView, getDocString, getPmEditor, pmTypeText, findDocSurface } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSANN000000000000000AA", path: "/Users/maya/docs" });
const DOC_PATH = "plan.md";
// Content with a passage we'll comment on.
const DOC_CONTENT = "# Plan\n\nship by Q3\n\nOther content.";
const DOC_VERSION_V0 = "V0";

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-12T10:00:00.000Z" };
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
    http.get(`*/v1/workspaces`, () => workspacesResponse([WS])),
    http.get(`*/v1/info`, () => infoResponse()),
  ];
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  await import("../src/ui/document-view");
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
  await findDocSurface();
}

// ---------------------------------------------------------------------------
// WEB-008 helper: expand the comments panel (it is collapsed by default).
// Tests that need to interact with chips or the orphaned section must call
// this after openDocument().
// ---------------------------------------------------------------------------

async function expandCommentsPanel(): Promise<void> {
  // The toggle may not be immediately visible — wait for loaded state.
  // WEB-009: accessible name varies by state —
  //   collapsed: "Expand Comments, N comments"
  //   expanded:  "Collapse Comments"
  const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
  if (toggle.getAttribute("aria-expanded") !== "true") {
    await act(async () => { fireEvent.click(toggle); });
  }
}

// ---------------------------------------------------------------------------
// Security / privacy assertion helpers
// ---------------------------------------------------------------------------

function expectNoTokenAndNoGitInDom(): void {
  const html = document.documentElement.outerHTML;
  expect(html).not.toContain(TOKEN);
  expect(document.body.textContent ?? "").not.toMatch(
    /\bcommit\b|\bbranch\b|\bmerge\b|\boid\b|\bsha\b/i
  );
}

function expectNoRawMarkerInDom(): void {
  // #1460 U4: what a reader can see — the CM buffer stays mounted, hidden.
  const html = visibleHtml();
  expect(html).not.toContain("@draftmesh");
  expect(html).not.toContain("<!--");
}

// ---------------------------------------------------------------------------
// Helpers to mock window.getSelection for selection-based tests
// ---------------------------------------------------------------------------

/**
 * Mock window.getSelection to return a selection of `quote` inside a
 * data-dm-render-root / data-sourcepos element.
 */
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
 * Epic #406: a chip is a SUMMARY — one primary action plus a "⋯" menu — so
 * Resolve is a menu row, and it is ONE click: the old arm→"Confirm resolve"
 * step is gone, replaced by a post-hoc "Resolved · Undo" strip. The PATCH
 * still fires on that click, which is what these scenarios assert on.
 */
async function resolveFromChip(chip: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(within(chip).getByRole("button", { name: "Thread actions" }));
  });
  await act(async () => {
    fireEvent.click(within(chip).getByRole("menuitem", { name: "Resolve" }));
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // Remove any DOM elements added by mockSelectionWithQuote.
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
  // doc-mode-memory.ts is module-level: a case that leaves the document in
  // Edit must not open the next case there.
  forgetCodeView(WS.ws, [DOC_PATH]);
});

// ---------------------------------------------------------------------------
// #1461 U5.2 (spec §7.6): the stale-anchor guard reads the live surface
// ---------------------------------------------------------------------------

describe("#1461 U5.2: a stale anchor in Edit is refused", () => {
  it("an edit that moves the quoted text after the composer opened refuses the submit (anchorStillValid over docText) — no POST", async () => {
    const quote = "ship by Q3";
    const posts: unknown[] = [];
    const puts: string[] = [];
    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => {
        posts.push("post");
        return markerAddResponse(marker({ id: "c-stale", anchor: quote }), "V2");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        puts.push("put");
        return docSaveResponse("V1");
      }),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(getPmEditor(document).isEditable).toBe(true));

    // Comment on "ship by Q3" from Editing (#605), and draft the comment. An
    // editable view anchors from its own selection, so it is set there too.
    const editor = getPmEditor(document);
    let from = -1;
    editor.state.doc.descendants((node, pos) => {
      if (from !== -1) return false;
      if (node.isText && (node.text ?? "").includes(quote)) from = pos + (node.text ?? "").indexOf(quote);
      return from === -1;
    });
    act(() => {
      editor.commands.setTextSelection({ from, to: from + quote.length });
    });
    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });
    await act(async () => {
      fireEvent.click(within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" }));
    });
    const composer = await screen.findByRole("form", { name: "Add comment" });
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
        target: { value: "can we pull to Q2?" },
      });
    });

    // The composer is non-modal: an edit ABOVE the quote moves it while the
    // draft is open, so the captured offset no longer points at it.
    pmTypeText(" EDITED", { at: { after: "Plan" } });
    expect(getDocString().indexOf(quote)).not.toBe(DOC_CONTENT.indexOf(quote));

    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    // The edit was saved first (flushNow), then the anchor was judged against
    // the content the editor stands for — and refused.
    await waitFor(() => expect(document.querySelector("[data-dm-anchor-stale]")).not.toBeNull());
    expect(puts.length).toBeGreaterThanOrEqual(1);
    expect(posts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Scenario 1: Add comment — POST body, chip renders, version advances, no raw marker
// ---------------------------------------------------------------------------

/**
 * Epic #406: Code stopped being a mode segment on a markdown document. It is
 * the overflow menu's "View markdown source" row (an owner decision, settled
 * by the prototype boards), and the pressed "Source" segment appears only once
 * the reader is in it — so Read is always there to leave by.
 */
function clickViewSource(): void {
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "View markdown source" }));
}

describe("scenario 1: add comment (happy path)", () => {
  it("POST body carries baseVersionId/type/anchor/payload, chip renders, version → V1, no raw marker in DOM", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const quote = "ship by Q3";
    const blockSource = "ship by Q3";
    const blockStart = DOC_CONTENT.indexOf("ship by Q3");
    const spliceByteOffset = blockStart + blockSource.indexOf(quote);

    const createdMarker = marker({
      id: "c-1",
      status: "open",
      anchor: quote,
      spliceByteOffset,
      payload: { text: "can we pull to Q2?" },
    });

    let capturedPostBody: unknown = null;
    let docGetCount = 0;

    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => {
        return markerAddResponse(createdMarker, "V1");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 });
        }
        // Second GET (after marker add success) returns the marker.
        return docReadResponse({ content: DOC_CONTENT, markers: [createdMarker], versionId: "V1" });
      }),
      ...baseRoutes(),
    ];

    const baseFetch = mswFetch(...routes);

    // Wrap to capture POST body.
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        try { capturedPostBody = JSON.parse(init?.body as string); } catch { /* */ }
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Simulate a prose selection.
    mockSelectionWithQuote(quote, blockSource, blockStart, blockStart + blockSource.length);

    // Fire a selectionchange event to trigger the affordance.
    await act(async () => {
      fireSelectionGesture();
    });

    // The "Comment on selection" button should now be enabled.
    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    // The composer should appear.
    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });

    await act(async () => {
      fireEvent.change(textarea, { target: { value: "can we pull to Q2?" } });
    });

    // Submit.
    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    // Wait for the chip to appear (re-read after success).
    await waitFor(() => {
      expect(document.querySelectorAll("[data-dm-marker-id]").length).toBeGreaterThan(0);
    });

    // Assert POST body.
    expect(capturedPostBody).toMatchObject({
      baseVersionId: DOC_VERSION_V0,
      type: "comment",
      anchor: { quote, spliceByteOffset },
      payload: { text: "can we pull to Q2?" },
    });

    // No raw marker syntax in DOM.
    expectNoRawMarkerInDom();
    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 2: Reply then resolve on c1
// ---------------------------------------------------------------------------

describe("scenario 2: reply then resolve on c1", () => {
  it("each PATCH carries held base (V1 then V2), reply renders then resolved, version advances each op", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1Base = marker({ id: "c-1", status: "open", replies: [] });
    const c1Replied = marker({
      id: "c-1",
      status: "open",
      replies: [{ text: "Q2 infeasible", author: "alice" }],
    });
    const c1Resolved = marker({ id: "c-1", status: "resolved", replies: c1Replied.replies });

    const capturedPatches: unknown[] = [];
    let docGetCount = 0;
    let patchCount = 0;

    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("c-1")}`, () => {
        patchCount++;
        try {
          // body captured by wrapper
        } catch { /* */ }
        if (patchCount === 1) return markerPatchResponse(c1Replied, "V2");
        return markerPatchResponse(c1Resolved, "V3");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content: DOC_CONTENT, markers: [c1Base], versionId: "V1" });
        if (docGetCount === 2) return docReadResponse({ content: DOC_CONTENT, markers: [c1Replied], versionId: "V2" });
        return docReadResponse({ content: DOC_CONTENT, markers: [c1Resolved], versionId: "V3" });
      }),
      ...baseRoutes(),
    ];

    const baseFetch = mswFetch(...routes);

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        try { capturedPatches.push(JSON.parse(init?.body as string)); } catch { /* */ }
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: the panel is collapsed by default — expand to access chips.
    await expandCommentsPanel();

    // The chip should appear for c1.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-1']")).not.toBeNull();
    });

    // Click Reply.
    const chip = document.querySelector("[data-dm-marker-id='c-1']")!;
    const replyBtn = within(chip as HTMLElement).getByRole("button", { name: "Reply" });
    await act(async () => { fireEvent.click(replyBtn); });

    // Type reply text.
    const replyTextarea = within(chip as HTMLElement).getByRole("textbox", { name: "Reply text" });
    await act(async () => {
      fireEvent.change(replyTextarea, { target: { value: "Q2 infeasible" } });
    });

    // Send.
    const sendBtn = within(chip as HTMLElement).getByRole("button", { name: "Send" });
    await act(async () => { fireEvent.click(sendBtn); });

    // Wait for the first PATCH.
    await waitFor(() => {
      expect(capturedPatches.length).toBeGreaterThanOrEqual(1);
    });

    // First PATCH should carry V1.
    expect((capturedPatches[0] as Record<string, unknown>)["baseVersionId"]).toBe("V1");
    expect((capturedPatches[0] as Record<string, unknown>)["addReply"]).toMatchObject({ text: "Q2 infeasible" });

    // Wait for c1 chip to reappear after re-read.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-1']")).not.toBeNull();
    });

    // Resolve c1 — one click, from the chip's "⋯" menu (epic #406).
    const chipAfterReply = document.querySelector("[data-dm-marker-id='c-1']")!;
    await resolveFromChip(chipAfterReply as HTMLElement);

    // Wait for the second PATCH.
    await waitFor(() => {
      expect(capturedPatches.length).toBeGreaterThanOrEqual(2);
    });

    // Second PATCH should carry V2.
    expect((capturedPatches[1] as Record<string, unknown>)["baseVersionId"]).toBe("V2");
    expect((capturedPatches[1] as Record<string, unknown>)["status"]).toBe("resolved");

    expectNoRawMarkerInDom();
    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: 412 stale — envelope verbatim, reload, comment text preserved, retry
// ---------------------------------------------------------------------------

describe("scenario 3: 412 stale on add comment", () => {
  it("envelope rendered verbatim, latest reloaded, comment text preserved, retry re-sends against new base", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    let postAttempt = 0;
    let docGetCount = 0;
    const capturedPostBodies: unknown[] = [];

    const updatedMarker = marker({ id: "c-1", status: "open", anchor: "ship by Q3" });

    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => {
        postAttempt++;
        if (postAttempt === 1) {
          return staleResponse();
        }
        return markerAddResponse(updatedMarker, "V2");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
        }
        // Re-read after stale: returns V1.
        return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V1" });
      }),
      ...baseRoutes(),
    ];

    const baseFetch = mswFetch(...routes);

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        try { capturedPostBodies.push(JSON.parse(init?.body as string)); } catch { /* */ }
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Mock a selection.
    const quote = "ship by Q3";
    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);

    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "can we pull to Q2?" } });
    });

    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    // 412 stale banner should appear.
    await waitFor(() => {
      const statuses = screen.queryAllByRole("status");
      const hasStaleBanner = statuses.some((b) =>
        (b.textContent ?? "").toLowerCase().includes("catching up")
      );
      expect(hasStaleBanner).toBe(true);
    });

    // BINDING INVARIANT: the CommentComposer textarea must still show Maya's
    // composed text after the stale reload. Before the fix, docReadStore.open()
    // would transition through "loading", unmounting the composer and destroying
    // its React-local text state. silentRefresh() stays in "loaded" so the
    // composer survives mounted with its draft intact.
    const composerAfterStale = screen.queryByRole("form", { name: "Add comment" });
    expect(composerAfterStale).not.toBeNull();
    const textareaAfterStale = within(composerAfterStale!).queryByRole("textbox", { name: "Comment text" });
    expect(textareaAfterStale).not.toBeNull();
    expect((textareaAfterStale as HTMLTextAreaElement).value).toBe("can we pull to Q2?");

    // "Try again" is available for the stale case.
    const tryAgainBtn = screen.getByRole("button", { name: "Try again" });
    await act(async () => { fireEvent.click(tryAgainBtn); });

    // Wait for second POST.
    await waitFor(() => {
      expect(capturedPostBodies.length).toBeGreaterThanOrEqual(2);
    });

    // Retry should use the new base (V1 from reload).
    expect((capturedPostBodies[1] as Record<string, unknown>)["baseVersionId"]).toBe("V1");

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 4: Re-anchor / orphan — daemon-returned anchor used, UI never recomputes
// ---------------------------------------------------------------------------

describe("scenario 4: re-anchor and orphan rendering", () => {
  it("(a) moved passage: chip renders with daemon-returned anchor", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // Daemon re-anchors the marker to a new spliceByteOffset.
    const reanchoredMarker = marker({
      id: "c-anchor-1",
      anchor: "ship by Q3",
      spliceByteOffset: 20, // shifted by daemon
      status: "open",
    });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [reanchoredMarker], versionId: "V1" })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips.
    await expandCommentsPanel();

    // The chip should render with the daemon-returned anchor.
    await waitFor(() => {
      const chip = document.querySelector("[data-dm-marker-id='c-anchor-1']");
      expect(chip).not.toBeNull();
      expect(chip?.textContent).toContain("ship by Q3");
    });

    // The chip carries the daemon's spliceByteOffset, not a UI-computed one.
    const chip = document.querySelector("[data-dm-marker-id='c-anchor-1']")!;
    expect(chip.getAttribute("data-dm-splice-offset")).toBe("20");

    expectNoRawMarkerInDom();
    assertNoToken();
  });

  it("(b) replaced passage: chip renders as orphaned with resolve, no chip on unrelated prose", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const orphanedMarker = marker({
      id: "c-orphan-1",
      anchor: "ship by Q3",
      orphaned: true,
      status: "open",
    });

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [orphanedMarker], versionId: "V1" })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access the orphaned section.
    await expandCommentsPanel();

    // The orphaned chip should appear in the orphaned section.
    const orphanedSection = await screen.findByRole("region", { name: "Orphaned comments" });
    const orphanChip = within(orphanedSection).getByRole("listitem", { name: /comment, open/ });
    expect(orphanChip).toBeTruthy();

    // Resolve affordance is present for orphaned chips — behind the "⋯" menu
    // since epic #406, like every other thread verb. Still THERE is the point:
    // an unplaceable comment must stay closable.
    await act(async () => {
      fireEvent.click(within(orphanChip).getByRole("button", { name: "Thread actions" }));
    });
    expect(within(orphanChip).queryByRole("menuitem", { name: "Resolve" })).not.toBeNull();

    // Only one chip in the document (the orphaned one, no extra chip on unrelated prose).
    expect(document.querySelectorAll("[data-dm-marker-id]").length).toBe(1);

    expectNoRawMarkerInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 5: Empty / invalid / unreachable error paths
// ---------------------------------------------------------------------------

describe("scenario 5: empty/invalid/unreachable errors", () => {
  it("empty text → submit button disabled before attempt, no POST made", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    let postCalled = false;

    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => {
        postCalled = true;
        return badRequestResponse();
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const quote = "ship by Q3";
    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const submitBtn = within(composer).getByRole("button", { name: "Comment" });

    // Submit button disabled when textarea is empty.
    expect(submitBtn.hasAttribute("disabled") || submitBtn.getAttribute("aria-disabled") === "true").toBe(true);

    // No POST was made.
    expect(postCalled).toBe(false);

    assertNoToken();
  });

  it("PATCH a removed marker id → 404 surfaced non-destructively, reload offered", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-missing", status: "open", replies: [] });

    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("c-missing")}`, () => notFoundResponse()),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: "V1" })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips.
    await expandCommentsPanel();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-missing']")).not.toBeNull();
    });

    const chip = document.querySelector("[data-dm-marker-id='c-missing']")!;

    // Resolve the chip (which will 404).
    await resolveFromChip(chip as HTMLElement);

    // 404 banner should appear with a Reload affordance.
    await waitFor(() => {
      const reloadBtn = screen.queryByRole("button", { name: "Reload" });
      expect(reloadBtn).not.toBeNull();
    });

    assertNoToken();
  });

  it("transport failure → retryable error, draft present", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    let postAttempt = 0;

    // For the marker POST we throw directly — don't use mswFetch since
    // it wraps in a vi.fn that always returns Response. Use a plain vi.fn.
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;

      if (method === "POST" && p.includes("/markers")) {
        postAttempt++;
        throw new TypeError("Network failure");
      }
      // Standard routes via the actual Response helpers.
      if (p.includes(`/docs/${DOC_PATH}`) && method === "GET") {
        return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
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

    const quote = "ship by Q3";
    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "my important comment" } });
    });

    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    // Transport error banner should appear — with retry.
    await waitFor(() => {
      const tryAgainBtn = screen.queryByRole("button", { name: "Try again" });
      expect(tryAgainBtn).not.toBeNull();
    });

    expect(postAttempt).toBe(1);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 6: Multi-block comment flow
//
// RETIRED-BY-DESIGN (per the Task 3.1 scout report's "selection-spanning-
// two-blocks" retirement): the T7 aria-live announcement this scenario
// originally asserted ("Comment on a selection spanning multiple blocks")
// was specific to the old DOM-overlay SelectionCommentAffordance, which
// treated a cross-block selection as a special case needing its own
// messaging. The CM6 toolbar button has no such special case — a selection
// is just a CM range, single- or cross-block alike — so that announcement
// has no counterpart and is dropped. The underlying user-visible outcome
// (a cross-block selection IS commentable, producing one op with the full
// multi-block quote) is still a real invariant and is kept below, still
// driven via the DOM-selection fallback path (anchorFromCurrentSelection
// falls back to domSelectionToAnchor when the CM view itself has no focused
// selection), which requires no CM6-specific drive changes.
// ---------------------------------------------------------------------------

describe("scenario 6: multi-block comment flow", () => {
  it("cross-block selection: POST anchor quote is multi-block slice, one op", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // DOC_CONTENT = "# Plan\n\nship by Q3\n\nOther content."
    // Source offsets (JS-string char indices, verified by indexOf):
    //   "# Plan"        → 0..6   (chars 0-5)
    //   "\n\n"          → 6..8
    //   "ship by Q3"    → 8..18  (chars 8-17, length=10)
    //   "\n\n"          → 18..20
    //   "Other content."→ 20..34 (chars 20-33, length=14)
    //
    // We select from the START of "ship by Q3" (offset 8) to the END of
    // "Other content." (offset 34, all 14 chars).
    // Expected quote = docSource.slice(8, 34) = "ship by Q3\n\nOther content."
    const multiBlockQuote = "ship by Q3\n\nOther content.";
    const spliceByteOffset = 8; // start of "ship by Q3" in DOC_CONTENT

    const createdMarker = marker({
      id: "c-multi-1",
      status: "open",
      anchor: multiBlockQuote,
      spliceByteOffset,
      payload: { text: "cross-block comment" },
    });

    let capturedPostBody: unknown = null;
    let postCount = 0;
    let docGetCount = 0;

    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => {
        postCount++;
        return markerAddResponse(createdMarker, "V1");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 });
        }
        return docReadResponse({ content: DOC_CONTENT, markers: [createdMarker], versionId: "V1" });
      }),
      ...baseRoutes(),
    ];

    const baseFetch = mswFetch(...routes);
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        try { capturedPostBody = JSON.parse(init?.body as string); } catch { /* */ }
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Wait for the document content to render before building the selection mock,
    // so that the SelectionCommentAffordance has received the docSource prop.
    // Without this, selectionchange fires while docSource is still "" and
    // resolveEndpointOffset returns null (empty slice).
    await waitFor(() => {
      expect(document.body.textContent).toContain("ship by Q3");
    });

    // Build a DOM selection spanning two prose blocks whose sourcepos attributes
    // and text nodes match DOC_CONTENT exactly, so resolveEndpointOffset succeeds.
    //
    // Block "ship by Q3" → sourcepos "3:1:8-3:10:18"
    //   startOffset=8, endOffset=18; slice = DOC_CONTENT.slice(8,18) = "ship by Q3"
    //   textNode "ship by Q3" is found at index 0 → returns 8+0+0=8
    //
    // Block "Other content." → sourcepos "5:1:20-5:14:34"
    //   startOffset=20, endOffset=34; slice = DOC_CONTENT.slice(20,34) = "Other content."
    //   textNode "Other content." is found at index 0, offset=14 (end) → returns 20+0+14=34
    //
    // quote = DOC_CONTENT.slice(8,34) = "ship by Q3\n\nOther content."
    // #1460 U4: Read is the PM surface — a reader's drag from the start of
    // "ship by Q3" to the end of "Other content." over its own text nodes.
    mockPmViewSelection("ship by Q3", { endQuote: "Other content." });

    // Fire selectionchange — domSelectionToAnchor should succeed (ok: true,
    // quote = "ship by Q3\n\nOther content.").
    await act(async () => {
      fireSelectionGesture();
    });

    // The button must be ENABLED (multi-block is now allowed).
    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await waitFor(() => {
      expect(commentBtn.hasAttribute("disabled") || commentBtn.getAttribute("aria-disabled") === "true").toBe(false);
    });

    // Click to open the composer.
    await act(async () => { fireEvent.click(commentBtn); });

    // The composer should appear.
    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });

    await act(async () => {
      fireEvent.change(textarea, { target: { value: "cross-block comment" } });
    });

    // Submit.
    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    // Wait for the chip to appear (re-read after success).
    await waitFor(() => {
      expect(document.querySelectorAll("[data-dm-marker-id]").length).toBeGreaterThan(0);
    });

    // Exactly one POST was made (one version advance, one marker op).
    expect(postCount).toBe(1);

    // POST body: anchor quote is the full cross-block slice; spliceByteOffset is
    // the start of "ship by Q3" in DOC_CONTENT.
    expect(capturedPostBody).toMatchObject({
      baseVersionId: DOC_VERSION_V0,
      type: "comment",
      anchor: {
        quote: multiBlockQuote,
        spliceByteOffset,
      },
      payload: { text: "cross-block comment" },
    });

    // The quote must contain the paragraph separator — confirming no
    // single-block clamping occurred.
    expect((capturedPostBody as Record<string, unknown>)["anchor"]).toMatchObject({
      quote: expect.stringContaining("\n\n"),
    });

    expectNoRawMarkerInDom();
    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// REPRO: two sequential add-comments. Bug report: "once I leave one comment I
// cannot comment anymore" → second POST must carry the ADVANCED base (V1), not
// the stale loaded base (V0). A stale base produces the daemon's 412
// "This document changed since you loaded it."
// ---------------------------------------------------------------------------

describe("REPRO: two sequential add-comments advance the base", () => {
  it("second comment POST carries V1 (advanced), not stale V0", async () => {
    const quote1 = "ship by Q3";
    const blockStart1 = DOC_CONTENT.indexOf("ship by Q3");
    const m1 = marker({ id: "c-1", status: "open", anchor: quote1, spliceByteOffset: blockStart1, payload: { text: "first" } });
    const m2 = marker({ id: "c-2", status: "open", anchor: quote1, spliceByteOffset: blockStart1, payload: { text: "second" } });

    const capturedPosts: Array<Record<string, unknown>> = [];
    let docGetCount = 0;
    let postCount = 0;

    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => {
        postCount++;
        // First add → V1, second add → V2. Mirrors the real daemon advancing HEAD.
        return postCount === 1 ? markerAddResponse(m1, "V1") : markerAddResponse(m2, "V2");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
        if (docGetCount === 2) return docReadResponse({ content: DOC_CONTENT, markers: [m1], versionId: "V1" });
        return docReadResponse({ content: DOC_CONTENT, markers: [m1, m2], versionId: "V2" });
      }),
      ...baseRoutes(),
    ];

    const baseFetch = mswFetch(...routes);
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        try { capturedPosts.push(JSON.parse(init?.body as string)); } catch { /* */ }
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    async function addComment(text: string): Promise<void> {
      // Wait for the doc surface to be mounted before reading the live
      // document below (findByRole previously did this implicitly by polling).
      await findDocSurface();
      // CM6 drive-mechanism note: each accepted marker is spliced directly into
      // the live CM doc (the single source of truth), shifting every later byte
      // offset. A selection mock built from the ORIGINAL DOC_CONTENT.indexOf()
      // would be stale after the first add (its data-sourcepos slice would no
      // longer contain "ship by Q3"), so — mirroring what a real re-rendered DOM
      // would report — recompute the block's current offset against the live CM
      // doc immediately before each mock.
      const currentSrc = getDocString();
      const liveBlockStart = currentSrc.indexOf("ship by Q3");
      mockSelectionWithQuote(quote1, "ship by Q3", liveBlockStart, liveBlockStart + "ship by Q3".length);
      await act(async () => { fireSelectionGesture(); });
      const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
      await act(async () => { fireEvent.click(commentBtn); });
      const composer = await screen.findByRole("form", { name: "Add comment" });
      const textarea = within(composer).getByRole("textbox", { name: "Comment text" });
      await act(async () => { fireEvent.change(textarea, { target: { value: text } }); });
      const submitBtn = within(composer).getByRole("button", { name: "Comment" });
      await act(async () => { fireEvent.click(submitBtn); });
    }

    // First comment.
    await addComment("first");
    await waitFor(() => { expect(capturedPosts.length).toBe(1); });
    expect(capturedPosts[0]!["baseVersionId"]).toBe("V0");

    // Wait for the success re-read to land (base should advance to V1).
    await waitFor(() => {
      expect(document.querySelectorAll("[data-dm-marker-id]").length).toBeGreaterThan(0);
    });

    // Second comment — the crux. Must carry the advanced base V1.
    await addComment("second");
    await waitFor(() => { expect(capturedPosts.length).toBe(2); });
    expect(capturedPosts[1]!["baseVersionId"]).toBe("V1");
  });
});

// ---------------------------------------------------------------------------
// Review iteration 1 (marker-byte divergence BLOCKING fix, required-fix #7 /
// pr-test-analyzer Critical #2): CM6's history extension is wired into every
// editor instance and, before this fix, an ordinary marker-op splice was an
// un-annotated transaction that landed on the undo stack like any keystroke.
// The fix tags the adopt-canonical-content dispatch with
// `Transaction.addToHistory.of(false)` (annotation-controller.ts) — this
// proves it end-to-end through the real add flow, not just at the unit level
// (annotation-controller.test.ts already covers adoptCanonicalContent in
// isolation).
// ---------------------------------------------------------------------------

describe("review iteration 1: undo after a successful marker op", () => {
  it("Cmd/Ctrl-Z immediately after a successful add does not strip the already-persisted marker", async () => {
    const quote = "ship by Q3";
    const blockStart = DOC_CONTENT.indexOf(quote);

    const draftAnnotation = marker({
      id: "c-undo-1",
      status: "open",
      anchor: quote,
      payload: { text: "undo me not" },
      spliceByteOffset: 0,
    });
    const ser = serializeMarker(draftAnnotation);
    if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
    // Mirrors the real daemon's own-line relocation shape (appended after the
    // document, not spliced inline at the click point) WITHOUT reimplementing
    // that logic — what this test needs is only that the client adopts
    // content that genuinely contains the marker bytes, so undo has
    // something concrete to (attempt to) strip.
    const contentWithMarker = `${DOC_CONTENT}\n${ser.marker}`;
    const createdMarker: Annotation = { ...draftAnnotation, spliceByteOffset: contentWithMarker.indexOf("<!--") };

    let docGetCount = 0;
    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => markerAddResponse(createdMarker, "V1")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 });
        }
        return docReadResponse({ content: contentWithMarker, markers: [createdMarker], versionId: "V1" });
      }),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    mockSelectionWithQuote(quote, quote, blockStart, blockStart + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });
    const composer = await screen.findByRole("form", { name: "Add comment" });
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
        target: { value: "undo me not" },
      });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    // Wait for the op to succeed AND its canonical content to actually be
    // adopted into the live surface (not just the sidebar's marker
    // metadata) before attempting undo. #1461 U5.3: the doc is open in Read,
    // whose surface — the PM editor — takes the adopt; the hidden CM6 buffer
    // is no longer fed, so undo is ProseMirror's.
    await waitFor(() => {
      expect(getDocString()).toContain("<!-- @draftmesh");
    });

    const beforeUndo = getDocString();
    expect(beforeUndo).toBe(contentWithMarker);

    // The crux: an ordinary "undo my last keystroke" Cmd/Ctrl-Z immediately
    // after a successful, already-persisted marker op must NOT strip it back
    // out of the live buffer.
    let undone = false;
    act(() => {
      undone = getPmEditor(document).commands.undo();
    });
    expect(getDocString()).toBe(beforeUndo);
    // `undo` returning false is itself part of the proof: the adopt dispatch
    // was never recorded on the history stack (nothing preceded it), so
    // there is nothing for undo to revert to. If the adopt HAD landed on the
    // stack (the bug this fix eliminates), `undo` would return true and the
    // marker would vanish from the assertion above.
    expect(undone).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Review iteration 2: adopt-refresh failure must surface the inline banner
// (not the full-page DocumentErrorView), keep the editor mounted and locked,
// block saves, and let a single retry both recover and unlock.
// ---------------------------------------------------------------------------

describe("review iteration 2: adopt-refresh failure banner, saves blocked, retry recovers", () => {
  it("a silentRefresh failure after a successful add keeps EditorSurface mounted, shows the retry-able banner (not DocumentErrorView), blocks a save attempt, and retry recovers + unlocks in one step", async () => {
    const quote = "ship by Q3";
    const blockStart = DOC_CONTENT.indexOf(quote);

    const createdMarker = marker({
      id: "c-adopt-fail",
      status: "open",
      anchor: quote,
      payload: { text: "will fail to load" },
      spliceByteOffset: 0,
    });
    const ser = serializeMarker(createdMarker);
    if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
    const contentWithMarker = `${DOC_CONTENT}\n${ser.marker}`;
    const created: Annotation = { ...createdMarker, spliceByteOffset: contentWithMarker.indexOf("<!--") };

    let docGetCount = 0;
    let putCount = 0;
    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => markerAddResponse(created, "V1")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 });
        }
        if (docGetCount === 2) {
          // The post-add adopt refresh: a transient transport failure.
          throw new TypeError("network blip");
        }
        // The retry's refresh succeeds.
        return docReadResponse({ content: contentWithMarker, markers: [created], versionId: "V1" });
      }),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        putCount++;
        return docSaveResponse("V-should-never-be-reached");
      }),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // P1-1: the doc opens in Viewing (read-only) by design. The inline
    // ReadSelectionMenu popup that now owns commenting is only visible in a
    // rendered mode (view/suggest), so the comment flow below stays in
    // Viewing; the mode is switched to Code AFTER the failure/lock state is
    // established (below) purely to isolate `markerAdopt.editingLocked`'s
    // contribution to EditorSurface's
    // `readOnly = markerAdopt.editingLocked || mode !== "code" || !canModify`
    // from the `mode !== "code"` disjunct.
    mockSelectionWithQuote(quote, quote, blockStart, blockStart + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });
    const composer = await screen.findByRole("form", { name: "Add comment" });
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
        target: { value: "will fail to load" },
      });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    // The banner renders (data-dm-adopt-failed), NOT the full-page
    // DocumentErrorView — this is the crux of silent-failure-hunter Finding 1
    // / code-reviewer's second Important finding: before the fix, a
    // silentRefresh() failure flipped the SHARED docReadStore to "failed",
    // which the top-level render switch intercepted before ever reaching the
    // "loaded" branch this banner lives in.
    const banner = await screen.findByText(/we couldn.t load the document.s latest content/i);
    expect(banner.closest("[data-dm-adopt-failed]")).not.toBeNull();

    // The editor is still mounted (not torn down for a full-page error) and
    // is locked read-only. #1461 U5.5: in Read that is the ProseMirror view.
    expect(getPmEditor().isEditable).toBe(false);
    expect(getDocString()).toBe(DOC_CONTENT); // canonical bytes never landed
    expect(screen.queryByText("Can't reach DraftMesh right now.")).toBeNull();

    // The inline selection popup's Comment control stays disabled throughout
    // the failed-adopt window (still in Viewing — the popup is only visible
    // in a rendered mode).
    const commentBtnAfterFailure = within(readSelectionMenu()).getByRole("button", {
      name: "Comment on this selection",
    });
    expect(
      commentBtnAfterFailure.hasAttribute("disabled") ||
        commentBtnAfterFailure.getAttribute("aria-disabled") === "true"
    ).toBe(true);

    // Switch to Code mode to isolate `markerAdopt.editingLocked`'s own
    // contribution to EditorSurface's readOnly gate from the `mode !==
    // "code"` disjunct that already forces readOnly in Viewing.
    clickViewSource();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe(
        "code"
      );
    });
    await waitFor(() => expect(getCmView(document).state.readOnly).toBe(true));
    const view = getCmView(document);
    expect(view.state.doc.toString()).toBe(DOC_CONTENT);

    // A save attempt while un-adopted must be swallowed by triggerSave's
    // `editingLocked` bail — not just by the pre-existing net-zero guard.
    // Force a genuine buffer difference via a direct dispatch (bypassing the
    // UI, which a real user cannot do while readOnly is true) so this
    // specifically proves the editingLocked-gated bail, not merely "there
    // was nothing to save."
    act(() => {
      view.dispatch({ changes: { from: 0, insert: "X" } });
    });
    fireEvent.keyDown(document, { key: "s", metaKey: true });
    await act(async () => { await Promise.resolve(); });
    expect(putCount).toBe(0);

    // Take the stray byte back out; the buffer is clean again. (#1461 U5: a
    // Retry over unsaved bytes defers its adopt instead — covered in
    // document-view-dirty-adopt.test.tsx.)
    act(() => {
      getCmView(document).dispatch({ changes: { from: 0, to: 1, insert: "" } });
    });

    // Retry: a single step that both re-fetches AND clears the lock.
    const retryBtn = screen.getByRole("button", { name: "Retry" });
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    await waitFor(() => {
      expect(screen.queryByText(/we couldn.t load the document.s latest content/i)).toBeNull();
    });
    await waitFor(() => {
      expect(getCmView(document).state.readOnly).toBe(false);
    });
    expect(getCmView(document).state.doc.toString()).toBe(contentWithMarker);
    expect(putCount).toBe(0); // the reverted programmatic edit was never saved
  });
});

// ---------------------------------------------------------------------------
// P1-3: inline tracked-changes rendering for type:"suggestion" markers.
// ---------------------------------------------------------------------------

describe("P1-3: inline suggestion rendering in a rendered block widget", () => {
  it("strikes through the anchored text and injects the replacement, leaves the document bytes untouched, and a del click opens the in-place Accept/Reject menu", async () => {
    const quote = "ship by Q3";
    const suggestion = marker({
      type: "suggestion",
      id: "s-inline-1",
      status: "open",
      anchor: quote,
      payload: { op: "replace", replacement: "ship by Q4" },
    });
    const ser = serializeMarker(suggestion);
    if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
    const contentWithMarker = `${DOC_CONTENT}\n${ser.marker}`;
    const seeded: Annotation = { ...suggestion, spliceByteOffset: contentWithMarker.indexOf("<!--") };

    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: contentWithMarker, markers: [seeded], versionId: "V1" })),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // P1-1: rendered (Viewing) is the default for a doc this SESSION has
    // never opened before, but doc-mode-memory.ts remembers the last mode
    // per ws/path for the lifetime of this test file's process — an earlier
    // test in this same file/WS/DOC_PATH combo (e.g. "review iteration 2"
    // above, which switches to Code view) can leak into this one. Force
    // Viewing explicitly so the block-widget decoration under test is
    // actually exercised regardless of test order.
    fireEvent.click(screen.getByRole("button", { name: "Read" }));

    const del = await waitFor(() => {
      const el = document.querySelector(".dm-suggest-del") as HTMLElement | null;
      if (!el) throw new Error("no del.dm-suggest-del rendered");
      return el;
    });
    const ins = document.querySelector(".dm-suggest-ins") as HTMLElement | null;

    // #1532 item 1: only the changed core ("Q3" → "Q4") is struck and inserted.
    expect(del.textContent).toBe("Q3");
    expect(del.getAttribute("data-dm-suggestion-id")).toBe("s-inline-1");
    expect(ins).not.toBeNull();
    expect(ins!.textContent).toBe("Q4");
    expect(ins!.getAttribute("data-dm-suggestion-id")).toBe("s-inline-1");

    // Display-only proof: the document still holds the raw marker bytes
    // verbatim — rendering never dispatched a doc change.
    expect(getDocString()).toBe(contentWithMarker);

    // 2026-07-07: clicking the del span opens the in-place
    // SuggestionActionMenu right at the suggestion (delegated
    // handleProseAreaClick on the prose container) — it no longer yanks the
    // user to the comments panel. Deciding in place: Accept is a two-step
    // confirm; the wired handler is handleAccept (flush-first, then
    // submitAccept), so the accept POST goes out and the menu closes.
    await act(async () => { fireEvent.click(del); });

    const menu = await waitFor(() => {
      const el = document.querySelector("[data-dm-suggestion-action-menu]") as HTMLElement | null;
      if (!el) throw new Error("suggestion action menu not open");
      return el;
    });
    expect(within(menu).getByRole("button", { name: "Accept this suggestion" })).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "Reject this suggestion" })).toBeTruthy();

    // A click elsewhere in the prose area dismisses the menu without acting.
    await act(async () => { fireEvent.click(document.querySelector("[data-doc-prose-area]")!); });
    expect(document.querySelector("[data-dm-suggestion-action-menu]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The selection popup waits for the selection GESTURE to end
// ---------------------------------------------------------------------------

describe("selection popup waits for the drag to finish", () => {
  /** Render → pick workspace → open the doc, with only the base routes. */
  async function openPlanDoc(): Promise<void> {
    await renderAndSettle(
      storeWith(
        mswFetch(
          http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
            docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 })),
          ...baseRoutes()
        ) as unknown as typeof fetch,
      ),
    );
    await pickWorkspace();
    await openDocument(DOC_PATH);
    mockSelectionWithQuote(
      "ship by Q3",
      "ship by Q3",
      DOC_CONTENT.indexOf("ship by Q3"),
      DOC_CONTENT.indexOf("ship by Q3") + "ship by Q3".length,
    );
  }

  it("shows nothing while the pointer is down, then appears on release", async () => {
    await openPlanDoc();

    // Press, then drag: `selectionchange` fires for every intermediate
    // selection the drag passes through and NONE of them may summon the menu
    // — otherwise it sits under the moving cursor for the rest of the drag.
    await act(async () => {
      document.dispatchEvent(new Event("pointerdown"));
      document.dispatchEvent(new Event("selectionchange"));
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();

    await act(async () => {
      document.dispatchEvent(new Event("pointerup"));
    });
    expect(document.querySelector("[data-dm-read-selection-menu]")).not.toBeNull();
  });

  it("hides an open menu the moment the next drag starts", async () => {
    await openPlanDoc();
    await act(async () => {
      fireSelectionGesture();
    });
    expect(document.querySelector("[data-dm-read-selection-menu]")).not.toBeNull();

    // Hiding is immediate even though showing is deferred — a stale menu
    // floating over the text being dragged across is the same defect from
    // the other side.
    await act(async () => {
      document.dispatchEvent(new Event("pointerdown"));
    });
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();
  });

  it("does not blink when a control outside the prose is pressed", async () => {
    await openPlanDoc();
    await act(async () => {
      fireSelectionGesture();
    });
    expect(document.querySelector("[data-dm-read-selection-menu]")).not.toBeNull();

    // Regression: the listeners are on `document`, so before the control
    // filter this press read as "a new selection drag started" and the menu
    // vanished for as long as the button was held.
    // Exact, not /Suggest/i: epic #406 renamed the mode segment to "Suggest".
    // (Phase 2 also took "Suggest edit" out of the selection menu while
    // Viewing — suggesting is a Suggest-mode act — so the loose match would
    // only be ambiguous here in suggest mode. Stay exact regardless: the
    // control this test presses is the mode segment, by name.)
    const control = screen.getByRole("button", { name: "Suggest" });
    await act(async () => {
      fireEvent.pointerDown(control);
    });
    expect(document.querySelector("[data-dm-read-selection-menu]")).not.toBeNull();
  });

  it("still appears for a gesture that delivers no pointer events (touch handles, shift+arrow)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openPlanDoc();
      await act(async () => {
        document.dispatchEvent(new Event("selectionchange"));
      });
      expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SELECTION_SETTLE_MS);
      });
      expect(document.querySelector("[data-dm-read-selection-menu]")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Scenario 9 (#250 D1): Ask — the wiring from the read-mode selection menu
// through the composer in question mode to an `addQuestion` op. The composer
// and the menu button are unit-tested on their own
// (comment-composer-question, read-selection-menu-ask); what ONLY this test
// covers is the chain between them: that document-view opens the SAME
// composer in `mode="question"` off the same anchor derivation, and that its
// `onSubmitQuestion` reaches the wire as `type:"question"` with the parsed
// choices.
// ---------------------------------------------------------------------------

describe("scenario 9: ask a question (#250)", () => {
  it("POST body is type question with prompt + parsed options, off the comment anchor", async () => {
    const quote = "ship by Q3";
    const blockSource = "ship by Q3";
    const blockStart = DOC_CONTENT.indexOf("ship by Q3");
    const spliceByteOffset = blockStart + blockSource.indexOf(quote);

    const createdMarker = marker({
      type: "question",
      id: "c-q1",
      status: "open",
      anchor: quote,
      spliceByteOffset,
      payload: { prompt: "Do we hold Q3?", options: ["Hold", "Slip"] },
    });

    let capturedPostBody: unknown = null;
    let docGetCount = 0;

    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers`, () => markerAddResponse(createdMarker, "V1")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION_V0 });
        }
        return docReadResponse({
          content: DOC_CONTENT,
          markers: [createdMarker],
          versionId: "V1",
        });
      }),
      ...baseRoutes(),
    ];

    const baseFetch = mswFetch(...routes);
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        try {
          capturedPostBody = JSON.parse(init?.body as string);
        } catch {
          /* not JSON — the assertion below fails loudly */
        }
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(
        input,
        init
      );
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    mockSelectionWithQuote(quote, blockSource, blockStart, blockStart + blockSource.length);
    await act(async () => {
      fireSelectionGesture();
    });

    const askBtn = within(readSelectionMenu()).getByRole("button", {
      name: "Ask a question about this selection",
    });
    await act(async () => {
      fireEvent.click(askBtn);
    });

    // The SAME composer, in question mode — a distinct accessible name.
    const composer = await screen.findByRole("form", { name: "Ask a question" });
    const prompt = within(composer).getByRole("textbox", { name: "Question" });
    await act(async () => {
      fireEvent.change(prompt, { target: { value: "Do we hold Q3?" } });
    });
    const choices = within(composer).getByRole("textbox", { name: "Choices" });
    await act(async () => {
      // Blank and duplicate lines are dropped by the composer, not the daemon.
      fireEvent.change(choices, { target: { value: "Hold\n\nSlip\nHold\n" } });
    });

    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Ask" }));
    });

    await waitFor(() => {
      expect(capturedPostBody).not.toBeNull();
    });
    expect(capturedPostBody).toMatchObject({
      baseVersionId: DOC_VERSION_V0,
      type: "question",
      anchor: { quote, spliceByteOffset },
      payload: { prompt: "Do we hold Q3?", options: ["Hold", "Slip"] },
    });
    // No assignee was picked, so the field is absent rather than null.
    expect(Object.keys(capturedPostBody as object)).not.toContain("assignedTo");

    expectNoRawMarkerInDom();
  });
});
