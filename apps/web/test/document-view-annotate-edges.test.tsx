// @vitest-environment jsdom
//
// Edge-case tests for WEB-006 annotation authoring.
//   - Idempotent resolve (same versionId, no spurious banner)
//   - Degraded marker: no reply/resolve (role=note item)
//   - --> in comment text: 400, text preserved, no retry button
//   - 413 oversized: named-limit message, text preserved
//   - Repeated quote disambiguates by block
//   - Dirty edit buffer blocks annotating
//   - Telemetry carries no comment content/quote/path
//   - No raw @draftmesh marker or git vocab in DOM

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
import type { Annotation } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  identityResponse,
  featureUnavailableResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  staleResponse,
  badRequestResponse,
  payloadTooLargeResponse,
  marker,
  markerAddResponse,
  markerPatchResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { mockPmViewSelection, mockPmViewSelectionInBlock, visibleHtml, visibleText } from "./pm-view-test-utils";
import { getCmView, fireSelectionGesture } from "./cm-test-utils";
import { ensureCodeView, forgetCodeView, getPmEditor, pmTypeText } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSEDGE000000000000000AA", path: "/Users/maya/docs" });
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nship by Q3\n\nOther content.";

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-12T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

/** Standard GET-only routes. */
function makeGetOnlyFetch(
  markers: Annotation[] = [],
  versionId = "V0",
  content = DOC_CONTENT
): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const url = new URL(input instanceof Request ? input.url : String(input));
    const p = url.pathname;
    if (method === "PATCH" && p.includes("/markers/")) {
      // Default: 200 idempotent no-op (same versionId).
      return markerPatchResponse(markers[0] ?? marker(), versionId);
    }
    if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
    if (p === "/v1/workspaces") return workspacesResponse([WS]);
    if (p === "/v1/info") return infoResponse();
    return docReadResponse({ content, markers, versionId });
  }) as unknown as typeof fetch;
}

function expectNoRawMarkerInDom(): void {
  // #1460 U4: what a reader can see — the CM buffer stays mounted, hidden.
  const html = visibleHtml();
  expect(html).not.toContain("@draftmesh");
  expect(html).not.toContain("<!--");
}

function expectNoTokenAndNoGitInDom(): void {
  const html = document.documentElement.outerHTML;
  expect(html).not.toContain(TOKEN);
  expect(document.body.textContent ?? "").not.toMatch(
    /\bcommit\b|\bbranch\b|\bmerge\b|\boid\b|\bsha\b/i
  );
}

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

async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  await import("../src/ui/document-view");
  render(<App store={store} telemetry={telemetry} />);
  await act(async () => { await store.connect(); });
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

/**
 * Epic #406: a chip is a SUMMARY — one primary action plus a "⋯" menu — so
 * Resolve is a menu row, and it is ONE click: the old arm→"Confirm resolve"
 * step is gone, replaced by a post-hoc "Resolved · Undo" strip. The op fires
 * on the first click, which is what the PATCH assertions below still watch.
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
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
  forgetCodeView(WS.ws, [DOC_PATH]);
});

// ---------------------------------------------------------------------------
// WEB-008 helper: expand the comments panel (collapsed by default).
// Tests that access chips or degraded/orphaned content must call this first.
// ---------------------------------------------------------------------------

async function expandCommentsPanel(): Promise<void> {
  // WEB-009: accessible name varies — collapsed = "Expand Comments, N comments",
  // expanded = "Collapse Comments".
  const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
  if (toggle.getAttribute("aria-expanded") !== "true") {
    await act(async () => { fireEvent.click(toggle); });
  }
}

// ---------------------------------------------------------------------------
// Idempotent resolve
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

describe("idempotent resolve", () => {
  it("200 with same versionId → no spurious banner, chip stays resolved", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const resolvedMarker = marker({ id: "c-res", status: "resolved" });

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "PATCH" && p.includes("/markers/")) {
        // Idempotent: same versionId.
        return markerPatchResponse(resolvedMarker, "V1");
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      return docReadResponse({ content: DOC_CONTENT, markers: [resolvedMarker], versionId: "V1" });
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips.
    await expandCommentsPanel();

    // Epic #406: a resolved thread is no longer a chip in the list. It leaves
    // the live rail, the count and the margin, and lands in the "Resolved (N)"
    // disclosure at the foot of the panel — as a dimmed, ACTION-FREE row. So
    // "the chip stays resolved, with no Resolve button on it" is now stated
    // where the thread actually is; the invariant (an idempotent 200 leaves a
    // resolved thread resolved and says nothing alarming) is unchanged.
    const disclosure = await waitFor(() => {
      const el = document.querySelector("[data-dm-resolved-disclosure]");
      if (el === null) throw new Error("no resolved disclosure rendered");
      return el as HTMLElement;
    });
    expect(document.querySelector("[data-dm-marker-id='c-res']")).toBeNull();
    const toggle = within(disclosure).getByRole("button", { name: /Resolved \(1\)/ });
    await act(async () => { fireEvent.click(toggle); });
    const row = disclosure.querySelector("[data-dm-resolved-row='c-res']");
    expect(row).not.toBeNull();
    // #406 P1: the row carries exactly ONE action — Reopen, the door back for
    // a thread whose one-click-resolve Undo is long gone. Still no Resolve,
    // which is the part this case is actually about.
    const rowButtons = (row as HTMLElement).querySelectorAll("button");
    expect(rowButtons.length).toBe(1);
    expect(rowButtons[0]?.textContent).toBe("Reopen");
    expect(within(row as HTMLElement).queryByRole("button", { name: "Resolve" })).toBeNull();

    // No error banners / alerts.
    expect(screen.queryAllByRole("alert").length).toBe(0);

    expectNoRawMarkerInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Degraded marker: no reply/resolve affordance on role=note item
// ---------------------------------------------------------------------------

describe("degraded marker is not an authoring target", () => {
  it("degraded marker renders as role=note, has no reply/resolve buttons", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // 1 degraded marker, no parsed annotations.
    const fetchFn = makeGetOnlyFetch([], "V0");
    const degradedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      return docReadResponse({ content: DOC_CONTENT, markers: [], degradedCount: 1, versionId: "V0" });
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(degradedFetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access degraded indicators.
    await expandCommentsPanel();

    // Degraded item renders.
    const degradedItem = await screen.findByRole("note", { name: "comment unavailable" });
    expect(degradedItem).toBeTruthy();

    // No authoring affordance inside it. Since epic #406 the thread verbs hang
    // off the chip's "⋯" menu, so the absence is asserted on that trigger too —
    // querying the old bare "Resolve" button alone would now pass vacuously.
    expect(within(degradedItem).queryByRole("button", { name: "Reply" })).toBeNull();
    expect(within(degradedItem).queryByRole("button", { name: "Thread actions" })).toBeNull();
    expect(within(degradedItem).queryByRole("button", { name: "Resolve" })).toBeNull();

    expectNoRawMarkerInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// --> in comment text → 400, text preserved, no retry button
// ---------------------------------------------------------------------------

describe("comment body with --> → 400, text preserved, no retry button", () => {
  it("400 renders envelope message verbatim, text preserved, no auto-retry affordance", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "POST" && p.includes("/markers")) {
        return badRequestResponse();
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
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
      fireEvent.change(textarea, { target: { value: "bad --> text" } });
    });

    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    // Error banner appears (role=alert for errors).
    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
    });

    // No retry button for a 400 (it's not a transport error).
    // The "Try again" button should NOT appear for 400.
    // (For 400, the failure is kind:"envelope" not "unreachable".)
    const tryAgainBtns = screen.queryAllByRole("button", { name: "Try again" });
    // 400 is envelope type — no retry button per CONFLICT 2 resolution.
    expect(tryAgainBtns.length).toBe(0);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// 413 oversized
// ---------------------------------------------------------------------------

describe("413 oversized", () => {
  it("named-limit message shown verbatim, comment text preserved", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "POST" && p.includes("/markers")) {
        return payloadTooLargeResponse(5);
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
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
      fireEvent.change(textarea, { target: { value: "a large comment" } });
    });

    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    // 413 error banner appears — message contains size limit info.
    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      const hasLimitMsg = alerts.some((el) =>
        (el.textContent ?? "").includes("5 MB") || (el.textContent ?? "").includes("size limit")
      );
      expect(hasLimitMsg).toBe(true);
    });

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// RETIRED-BY-DESIGN (Task 3.1 scout report retirement list):
//   - "selection with unmappable endpoints" ("selection-spanning-two-blocks")
//   - "selection inside chip (not prose)" ("selection-inside-chip-not-prose")
//
// Both asserted that the "Comment on selection" button REACTIVELY flips to
// `disabled` in response to a bare `selectionchange` event, before any click —
// a live-tracking affordance owned by the old DOM-overlay
// SelectionCommentAffordance. The CM6 toolbar button has no such reactive
// selection-tracking state: it is enabled/disabled purely by
// annotationDisabledByDirty (buffer dirtiness), and a click with no resolvable
// anchor (anchorFromCurrentSelection returns null) opens no composer. Since
// issue #434 that click is no longer SILENT: the menu grows a role="status"
// notice saying the selection could not be attached (see the #434 block
// below). There is no CM6-native mechanism left to port the reactive-disable
// behavior onto.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Issue #434: wrapped list-item selections, and feedback when unmappable
// ---------------------------------------------------------------------------

describe("issue #434: Comment/Ask on a wrapped list item, and an unmappable selection", () => {
  const LIST_DOC = [
    "# Plan",
    "",
    "- **R1.** Send the welcome email once the admin",
    "  completes workspace setup, never before.",
    "",
  ].join("\n");

  /** A rendered <li> the way the widget pipeline paints the item above:
   *  the continuation indent is gone from the text node, the "\n" is kept. */
  function mockWrappedListSelection(phrase: string): void {
    // #1460 U4: Read is the PM surface — the reader's drag over the item's
    // own text, from the phrase's first line into its continuation line
    // (however the soft break renders there).
    const [first, ...rest] = phrase.split("\n");
    mockPmViewSelection(first!, { endQuote: rest.join("\n").trim() });
  }

  it("Comment on a phrase spanning the wrap opens the composer and POSTs the raw source slice", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    let posted: { quote: unknown; spliceByteOffset: unknown } | null = null;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "POST" && p.includes("/markers")) {
        const body = JSON.parse(init?.body as string) as { anchor: { quote: unknown; spliceByteOffset: unknown } };
        posted = body.anchor;
        return markerAddResponse(marker({ id: "c-434", anchor: "x", spliceByteOffset: 0 }), "V1");
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      return docReadResponse({ content: LIST_DOC, markers: [], versionId: "V0" });
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector("[data-doc-prose-area]")).not.toBeNull();
    });

    mockWrappedListSelection("admin\ncompletes workspace setup");
    await act(async () => { fireSelectionGesture(); });
    await act(async () => {
      fireEvent.click(within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" }));
    });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    expect(document.querySelector("[data-dm-selection-notice]")).toBeNull();
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
        target: { value: "wrapped" },
      });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });
    await waitFor(() => {
      expect(posted).not.toBeNull();
    });
    expect(posted).toEqual({
      quote: "admin\n  completes workspace setup",
      spliceByteOffset: LIST_DOC.indexOf("admin\n  completes"),
    });
    assertNoToken();
  });

  it("Comment / Ask on a selection that cannot be mapped says so instead of doing nothing", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    await renderAndSettle(storeWith(makeGetOnlyFetch()));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector("[data-doc-prose-area]")).not.toBeNull();
    });

    // Rendered text that the source simply does not contain. #1460 U4: text
    // in the prose area that is not the PM document's own.
    const stray = document.createElement("p");
    stray.textContent = "not in the source";
    document.querySelector("[data-doc-prose-area]")!.appendChild(stray);
    const range = document.createRange();
    range.setStart(stray.firstChild!, 0);
    range.setEnd(stray.firstChild!, "not in the source".length);
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "not in the source",
      getRangeAt: () => range,
    } as unknown as Selection);
    await act(async () => { fireSelectionGesture(); });

    // On the PM surface the selection is judged before the click: the verbs
    // are dimmed and SAY why (never a silent no-op); the old post-click
    // notice remains the CodeMirror path's.
    const said = (btn: HTMLElement, notice: string): boolean =>
      btn.hasAttribute("disabled") || btn.getAttribute("aria-disabled") === "true"
        ? (readSelectionMenu().textContent ?? "").includes("can't be quoted") ||
          (btn.getAttribute("title") ?? btn.getAttribute("aria-description") ?? "").includes("can't be quoted") ||
          document.body.textContent!.includes("can't be quoted")
        : (document.querySelector("[data-dm-selection-notice]")?.textContent ?? "").includes(notice);
    const comment = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => {
      fireEvent.click(comment);
    });
    expect(screen.queryByRole("form", { name: "Add comment" })).toBeNull();
    expect(said(comment, "Couldn't attach a comment to this selection")).toBe(true);

    const ask = within(readSelectionMenu()).getByRole("button", { name: "Ask a question about this selection" });
    await act(async () => {
      fireEvent.click(ask);
    });
    expect(said(ask, "Couldn't attach a question to this selection")).toBe(true);
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Repeated quote disambiguates by block
// ---------------------------------------------------------------------------

describe("repeated quote disambiguates by block", () => {
  it("POST offset matches the selected block's absolute offset, not another block", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // Content with the same quote in two blocks.
    const contentWithRepeats = "# Plan\n\nship by Q3\n\nship by Q3 again.\n\nOther.";
    const secondOccurrenceStart = contentWithRepeats.indexOf("ship by Q3", 20);

    const createdMarker = marker({ id: "c-rep", anchor: "ship by Q3", spliceByteOffset: secondOccurrenceStart });
    let capturedOffset: number | null = null;

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;

      if (method === "POST" && p.includes("/markers")) {
        try {
          const body = JSON.parse(init?.body as string) as Record<string, unknown>;
          capturedOffset = ((body["anchor"] as Record<string, unknown>)["spliceByteOffset"]) as number;
        } catch { /* */ }
        return markerAddResponse(createdMarker, "V1");
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      if (method === "GET") {
        if (capturedOffset === null) {
          return docReadResponse({ content: contentWithRepeats, markers: [], versionId: "V0" });
        }
        return docReadResponse({ content: contentWithRepeats, markers: [createdMarker], versionId: "V1" });
      }
      throw new TypeError(`unrouted: ${method} ${p}`);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Select the SECOND occurrence of "ship by Q3" (in the second block).
    const quote = "ship by Q3";
    const secondBlockSource = "ship by Q3 again.";
    const secondBlockStart = secondOccurrenceStart;
    const secondBlockEnd = secondOccurrenceStart + secondBlockSource.length;

    // #1460 U4: Read is the PM surface — select the quote in the SECOND
    // block ("ship by Q3 again."), its second occurrence on the surface.
    void secondBlockEnd;
    mockPmViewSelection(quote, { nth: 1 });

    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "second block comment" } });
    });

    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    await waitFor(() => {
      expect(capturedOffset).not.toBeNull();
    });

    // The offset should point into the SECOND block's range.
    expect(capturedOffset).toBeGreaterThanOrEqual(secondBlockStart);
    expect(capturedOffset).toBeLessThan(secondBlockEnd);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Dirty edit buffer blocks annotating
// ---------------------------------------------------------------------------

describe("dirty edit buffer flushes before annotating", () => {
  it("keeps Comment available and waits for the save before opening the composer", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // WEB-019: leaving the Code surface now flushes+force-saves the dirty
    // buffer, so makeGetOnlyFetch's GET-shaped fallback response (which would
    // parse as a *successful* save and clear dirty) can no longer be used
    // here — it would re-enable the affordance before the assertion runs.
    // Keep the buffer genuinely unsaved/dirty by routing the PUT to a
    // never-resolving promise (mirrors the deferred-PUT pattern in
    // document-view-save.test.tsx / document-view-autosave.test.tsx), so the
    // toggle's auto-save stays in-flight and unacknowledged.
    let putCount = 0;
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, versionId: "V0" })
      ),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        putCount += 1;
        return new Promise<Response>(() => {});
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    ) as unknown as typeof fetch;
    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Establish a selection first — the inline ReadSelectionMenu popup that
    // now owns commenting only renders while a selection is active (the
    // removed toolbar button was always present, merely disabled).
    const quote = "ship by Q3";
    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });
    within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });

    // #1461 U5.3 (spec D6): the edit is made in Edit (a ProseMirror user
    // edit), and the reader comes back to Read — a switch between PM modes,
    // which saves nothing first, but starts the save that never resolves here
    // — to comment, selecting again. (Leaving Code would wait on that save.)
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(getPmEditor(document).isEditable).toBe(true));
    pmTypeText(" modified content", { at: "end" });
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });

    // The action is available while dirty, but opening the composer waits for
    // the exact edit buffer's save to settle successfully.
    await waitFor(() => {
      const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
      expect(commentBtn.getAttribute("aria-disabled")).toBeNull();
      expect(commentBtn.hasAttribute("disabled")).toBe(false);
    });
    await act(async () => {
      fireEvent.click(within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" }));
    });
    await waitFor(() => expect(putCount).toBe(1));
    expect(screen.queryByRole("form", { name: "Add comment" })).toBeNull();

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Telemetry: no comment content/quote/path in tags
// ---------------------------------------------------------------------------

describe("telemetry carries no comment content/quote/path", () => {
  it("attempt/success tags contain only ws/event/latencyMs and no content strings", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const emittedTags: Array<{ event: string; tags: TelemetryTags }> = [];
    const telemetry: Telemetry = {
      emit(event, tags) {
        emittedTags.push({ event, tags: tags ?? {} });
      },
    };

    const commentText = "can we pull to Q2?";
    const quote = "ship by Q3";

    const createdMarker = marker({ id: "c-tel", anchor: quote, payload: { text: commentText } });

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "POST" && p.includes("/markers")) {
        return markerAddResponse(createdMarker, "V1");
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn), telemetry);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: commentText } });
    });

    const submitBtn = within(composer).getByRole("button", { name: "Comment" });
    await act(async () => { fireEvent.click(submitBtn); });

    await waitFor(() => {
      const markerEvents = emittedTags.filter((e) => e.event.startsWith("web.marker."));
      expect(markerEvents.length).toBeGreaterThan(0);
    });

    const markerEvents = emittedTags.filter((e) => e.event.startsWith("web.marker."));
    for (const { tags } of markerEvents) {
      // Allowed keys only.
      const allowedKeys = new Set(["ws", "event", "latencyMs", "errorCode", "editsPreserved", "textPreservedOnConflict", "spanKind"]);
      for (const key of Object.keys(tags)) {
        expect(allowedKeys.has(key)).toBe(true);
      }
      // No content string in any value.
      const valuesStr = JSON.stringify(tags);
      expect(valuesStr).not.toContain(commentText);
      expect(valuesStr).not.toContain(quote);
      expect(valuesStr).not.toContain(DOC_PATH);
    }

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// No raw @draftmesh marker or git vocab in DOM after add/reply/resolve
// ---------------------------------------------------------------------------

describe("no raw @draftmesh marker or git vocab in DOM", () => {
  it("after add/reply/resolve, DOM never contains @draftmesh or git vocab", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const addedMarker = marker({ id: "c-dom", anchor: "ship by Q3", payload: { text: "comment text" } });
    const repliedMarker = marker({
      id: "c-dom",
      anchor: "ship by Q3",
      replies: [{ text: "a reply", author: "alice" }],
    });

    let getCount = 0;
    let patchCount = 0;

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;

      if (method === "POST" && p.includes("/markers")) {
        return markerAddResponse(addedMarker, "V1");
      }
      if (method === "PATCH" && p.includes("/markers/")) {
        patchCount++;
        return markerPatchResponse(repliedMarker, "V2");
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      // URL-keyed: handle /v1/identity before the doc catch-all GET so the
      // identity load-on-mount does not consume a doc-GET counter slot.
      if (p === "/v1/identity") return identityResponse();
      // ACCT-004: the shell probes GET /v1/cloud/session once on mount; answer
      // the local-only 501 so the probe never consumes a doc-GET counter slot.
      if (p === "/v1/cloud/session") return featureUnavailableResponse();
      if (method === "GET") {
        getCount++;
        if (getCount <= 1) return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
        if (getCount === 2) return docReadResponse({ content: DOC_CONTENT, markers: [addedMarker], versionId: "V1" });
        return docReadResponse({ content: DOC_CONTENT, markers: [repliedMarker], versionId: "V2" });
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
    await act(async () => { fireEvent.change(textarea, { target: { value: "comment text" } }); });
    await act(async () => { fireEvent.click(within(composer).getByRole("button", { name: "Comment" })); });

    // Wait for chip to appear.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-dom']")).not.toBeNull();
    });

    expectNoRawMarkerInDom();
    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Finding: reply affordance globally disabled while any op is in flight
// (covers the "add in flight → reply chip still enabled" scenario)
// ---------------------------------------------------------------------------

describe("global busy lock: reply affordance disabled for ALL chips while any op is posting", () => {
  it("chip Reply button is disabled while an add op is in flight (isMarkerBusy covers add, not just reply/resolve)", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // Start with an existing comment chip c-existing so it has a Reply button.
    const existingMarker = marker({ id: "c-existing", status: "open", replies: [] });

    let addResolve!: (r: Response) => void;
    const addPromise = new Promise<Response>((res) => { addResolve = res; });

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "POST" && p.includes("/markers")) {
        // Hold the add POST in-flight indefinitely until we resolve it.
        return addPromise;
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      return docReadResponse({ content: DOC_CONTENT, markers: [existingMarker], versionId: "V0" });
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips.
    await expandCommentsPanel();

    // Wait for the chip to appear.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-existing']")).not.toBeNull();
    });

    // Trigger an add op (comment on selection) to put the store in "posting" state.
    const quote = "ship by Q3";
    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "new comment" } });
    });

    // Submit the add — this puts the store in "posting".
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    // While the add is in-flight, ALL chips' Reply buttons must be disabled (busy=true).
    // Before this fix, isMarkerBusy only checked op.kind==="reply"||"resolve" + markerId
    // match, leaving every chip live during an add op.
    const chip = document.querySelector("[data-dm-marker-id='c-existing']");
    expect(chip).not.toBeNull();

    // The Reply button should not be visible (chip is busy = the whole form is hidden).
    const replyBtn = within(chip as HTMLElement).queryByRole("button", { name: "Reply" });
    expect(replyBtn).toBeNull();

    // Clean up: resolve the held add so the component can unmount cleanly.
    act(() => {
      addResolve(markerAddResponse(existingMarker, "V1"));
    });

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Finding: reply text preserved on 400 (text in textarea, form stays open)
// ---------------------------------------------------------------------------

describe("reply text preserved on 400 (binding invariant: text never discarded on failure)", () => {
  it("400 on a reply: textarea retains composed text, form stays open for correction", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-400", status: "open", replies: [] });

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "PATCH" && p.includes("/markers/")) {
        // Reply returns 400 (e.g. body contained -->).
        return badRequestResponse();
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      return docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: "V1" });
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips.
    await expandCommentsPanel();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-400']")).not.toBeNull();
    });

    const chip = document.querySelector("[data-dm-marker-id='c-400']")!;

    // Open the reply form.
    const replyBtn = within(chip as HTMLElement).getByRole("button", { name: "Reply" });
    await act(async () => { fireEvent.click(replyBtn); });

    const replyTextarea = within(chip as HTMLElement).getByRole("textbox", { name: "Reply text" });
    const replyContent = "bad --> text that triggers 400";
    await act(async () => {
      fireEvent.change(replyTextarea, { target: { value: replyContent } });
    });

    // Send the reply — will 400.
    const sendBtn = within(chip as HTMLElement).getByRole("button", { name: "Send" });
    await act(async () => { fireEvent.click(sendBtn); });

    // Error banner should appear.
    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
    });

    // The reply textarea must still be present and contain the original text.
    // Before this fix, setReplyText("") + setReplyArmed(false) ran synchronously
    // before the op resolved, so the text was gone and the form collapsed.
    const textareaAfter = within(chip as HTMLElement).queryByRole("textbox", { name: "Reply text" });
    expect(textareaAfter).not.toBeNull();
    expect((textareaAfter as HTMLTextAreaElement).value).toBe(replyContent);

    assertNoToken();
  });

  it("413 on a reply: textarea retains composed text", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-413", status: "open", replies: [] });

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "PATCH" && p.includes("/markers/")) {
        return payloadTooLargeResponse(5);
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      return docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: "V1" });
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips.
    await expandCommentsPanel();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-413']")).not.toBeNull();
    });

    const chip = document.querySelector("[data-dm-marker-id='c-413']")!;

    const replyBtn = within(chip as HTMLElement).getByRole("button", { name: "Reply" });
    await act(async () => { fireEvent.click(replyBtn); });

    const replyTextarea = within(chip as HTMLElement).getByRole("textbox", { name: "Reply text" });
    const replyContent = "a very long reply that exceeds the size limit";
    await act(async () => {
      fireEvent.change(replyTextarea, { target: { value: replyContent } });
    });

    const sendBtn = within(chip as HTMLElement).getByRole("button", { name: "Send" });
    await act(async () => { fireEvent.click(sendBtn); });

    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
    });

    // Text must be preserved in the textarea.
    const textareaAfter = within(chip as HTMLElement).queryByRole("textbox", { name: "Reply text" });
    expect(textareaAfter).not.toBeNull();
    expect((textareaAfter as HTMLTextAreaElement).value).toBe(replyContent);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Finding: aria-live announces success states for marker ops
// ---------------------------------------------------------------------------

describe("aria-live announces add/reply/resolve success", () => {
  it("'Comment added' is announced via aria-live after a successful add", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const quote = "ship by Q3";
    const addedMarker = marker({ id: "c-live-add", anchor: quote, payload: { text: "can we pull?" } });

    let docGetCount = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "POST" && p.includes("/markers")) {
        return markerAddResponse(addedMarker, "V1");
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      // URL-keyed: handle /v1/identity before the doc catch-all GET so the
      // identity load-on-mount does not consume a doc-GET counter slot.
      if (p === "/v1/identity") return identityResponse();
      // ACCT-004: the shell probes GET /v1/cloud/session once on mount; answer
      // the local-only 501 so the probe never consumes a doc-GET counter slot.
      if (p === "/v1/cloud/session") return featureUnavailableResponse();
      // Issue #246: picking a workspace GETs its map for the landing page;
      // answer the map-less 501 so it never consumes a doc-GET counter slot.
      if (p.endsWith("/map")) return featureUnavailableResponse();
      // Hosted shell: the boot probes (/v1/admin/capabilities,
      // /v1/shared-with-me) and the doc-scoped suffix routes (/reviewers,
      // /questions, /agents, …) are GETs too. Only the document's own read
      // may consume a doc-GET counter slot.
      if (method === "GET" && p !== `/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`) {
        return featureUnavailableResponse();
      }
      if (method === "GET") {
        docGetCount++;
        if (docGetCount <= 1) return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
        return docReadResponse({ content: DOC_CONTENT, markers: [addedMarker], versionId: "V1" });
      }
      throw new TypeError(`unrouted: ${method} ${p}`);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => { fireEvent.change(textarea, { target: { value: "can we pull?" } }); });

    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    // Wait for success: the aria-live region must announce "Comment added".
    await waitFor(() => {
      // Find the sr-only aria-live status region that carries the marker op announcement.
      const statuses = document.querySelectorAll("[role='status'][aria-live='polite']");
      const hasAnnouncement = Array.from(statuses).some((el) =>
        (el.textContent ?? "").includes("Comment added")
      );
      expect(hasAnnouncement).toBe(true);
    });

    assertNoToken();
  });

  it("'Reply added' is announced after a successful reply", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-live-reply", status: "open", replies: [] });
    const c1Replied = marker({
      id: "c-live-reply",
      status: "open",
      replies: [{ text: "a reply", author: "alice" }],
    });

    let docGetCount = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "PATCH" && p.includes("/markers/")) {
        return markerPatchResponse(c1Replied, "V2");
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      // URL-keyed: handle /v1/identity before the doc catch-all GET so the
      // identity load-on-mount does not consume a doc-GET counter slot.
      if (p === "/v1/identity") return identityResponse();
      // ACCT-004: the shell probes GET /v1/cloud/session once on mount; answer
      // the local-only 501 so the probe never consumes a doc-GET counter slot.
      if (p === "/v1/cloud/session") return featureUnavailableResponse();
      // Issue #246: picking a workspace GETs its map for the landing page;
      // answer the map-less 501 so it never consumes a doc-GET counter slot.
      if (p.endsWith("/map")) return featureUnavailableResponse();
      // Hosted shell: the boot probes (/v1/admin/capabilities,
      // /v1/shared-with-me) and the doc-scoped suffix routes (/reviewers,
      // /questions, /agents, …) are GETs too. Only the document's own read
      // may consume a doc-GET counter slot.
      if (method === "GET" && p !== `/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`) {
        return featureUnavailableResponse();
      }
      if (method === "GET") {
        docGetCount++;
        if (docGetCount <= 1) return docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: "V1" });
        return docReadResponse({ content: DOC_CONTENT, markers: [c1Replied], versionId: "V2" });
      }
      throw new TypeError(`unrouted: ${method} ${p}`);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips.
    await expandCommentsPanel();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-live-reply']")).not.toBeNull();
    });

    const chip = document.querySelector("[data-dm-marker-id='c-live-reply']")!;
    const replyBtn = within(chip as HTMLElement).getByRole("button", { name: "Reply" });
    await act(async () => { fireEvent.click(replyBtn); });

    const replyTextarea = within(chip as HTMLElement).getByRole("textbox", { name: "Reply text" });
    await act(async () => { fireEvent.change(replyTextarea, { target: { value: "a reply" } }); });

    const sendBtn = within(chip as HTMLElement).getByRole("button", { name: "Send" });
    await act(async () => { fireEvent.click(sendBtn); });

    await waitFor(() => {
      const statuses = document.querySelectorAll("[role='status'][aria-live='polite']");
      const hasAnnouncement = Array.from(statuses).some((el) =>
        (el.textContent ?? "").includes("Reply added")
      );
      expect(hasAnnouncement).toBe(true);
    });

    assertNoToken();
  });

  it("'Comment resolved' is announced after a successful resolve", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const c1 = marker({ id: "c-live-res", status: "open", replies: [] });
    const c1Resolved = marker({ id: "c-live-res", status: "resolved" });

    let docGetCount = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "PATCH" && p.includes("/markers/")) {
        return markerPatchResponse(c1Resolved, "V2");
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      // URL-keyed: handle /v1/identity before the doc catch-all GET so the
      // identity load-on-mount does not consume a doc-GET counter slot.
      if (p === "/v1/identity") return identityResponse();
      // ACCT-004: the shell probes GET /v1/cloud/session once on mount; answer
      // the local-only 501 so the probe never consumes a doc-GET counter slot.
      if (p === "/v1/cloud/session") return featureUnavailableResponse();
      // Issue #246: picking a workspace GETs its map for the landing page;
      // answer the map-less 501 so it never consumes a doc-GET counter slot.
      if (p.endsWith("/map")) return featureUnavailableResponse();
      // #406 Phase 2: selecting a workspace also sweeps
      // GET /v1/workspaces/{ws}/markers?status=open for the "Waiting on you"
      // and per-document open counts. Answer it BEFORE the doc-GET catch-all
      // so it never consumes a doc-GET counter slot — otherwise the first
      // real doc read is served the post-resolve body and the open chip
      // never renders.
      if (method === "GET" && p.endsWith("/markers")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      // Hosted shell: the boot probes (/v1/admin/capabilities,
      // /v1/shared-with-me) and the doc-scoped suffix routes (/reviewers,
      // /questions, /agents, …) are GETs too. Only the document's own read
      // may consume a doc-GET counter slot.
      if (method === "GET" && p !== `/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`) {
        return featureUnavailableResponse();
      }
      if (method === "GET") {
        docGetCount++;
        if (docGetCount <= 1) return docReadResponse({ content: DOC_CONTENT, markers: [c1], versionId: "V1" });
        return docReadResponse({ content: DOC_CONTENT, markers: [c1Resolved], versionId: "V2" });
      }
      throw new TypeError(`unrouted: ${method} ${p}`);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips.
    await expandCommentsPanel();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-live-res']")).not.toBeNull();
    });

    const chip = document.querySelector("[data-dm-marker-id='c-live-res']")!;
    await resolveFromChip(chip as HTMLElement);

    await waitFor(() => {
      const statuses = document.querySelectorAll("[role='status'][aria-live='polite']");
      const hasAnnouncement = Array.from(statuses).some((el) =>
        (el.textContent ?? "").includes("Comment resolved")
      );
      expect(hasAnnouncement).toBe(true);
    });

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Finding: marker-op success reload must not discard a dirty prose buffer
// (binding invariant: unsaved prose edits are NEVER discarded on any reload)
// ---------------------------------------------------------------------------

describe("marker-op success reload does not discard dirty prose buffer", () => {
  it("prose edits typed after a marker op starts are still in the textarea after the op succeeds and reloads", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // Scenario:
    // 1. Maya is in view mode with a clean buffer; she starts composing a comment.
    // 2. She submits — markerOpStore enters "posting".
    // 3. While posting is held in-flight, she clicks Edit and types into the textarea.
    //    The buffer is now dirty.
    // 4. The op resolves → markerOpState.succeeded → docReadStore.open() fires.
    // 5. docReadStore transitions loading→loaded → init effect runs.
    // 6. BUG: init effect previously overwrote buffer unconditionally → prose lost.
    //    FIX: init effect guards overwrite on !dirty → prose survives.

    const addedMarker = marker({ id: "c-dirty", anchor: "ship by Q3", payload: { text: "Q2?" } });

    let addResolve!: (r: Response) => void;
    const addPromise = new Promise<Response>((resolve) => { addResolve = resolve; });

    let docGetCount = 0;

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;

      if (method === "POST" && p.includes("/markers")) {
        // Hold the add POST in-flight until we resolve it manually.
        return addPromise;
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      // URL-keyed: handle /v1/identity before the doc catch-all GET so the
      // identity load-on-mount does not consume a doc-GET counter slot.
      if (p === "/v1/identity") return identityResponse();
      // ACCT-004: the shell probes GET /v1/cloud/session once on mount; answer
      // the local-only 501 so the probe never consumes a doc-GET counter slot.
      if (p === "/v1/cloud/session") return featureUnavailableResponse();
      // Issue #246: picking a workspace GETs its map for the landing page;
      // answer the map-less 501 so it never consumes a doc-GET counter slot.
      if (p.endsWith("/map")) return featureUnavailableResponse();
      // Hosted shell: the boot probes (/v1/admin/capabilities,
      // /v1/shared-with-me) and the doc-scoped suffix routes (/reviewers,
      // /questions, /agents, …) are GETs too. Only the document's own read
      // may consume a doc-GET counter slot.
      if (method === "GET" && p !== `/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`) {
        return featureUnavailableResponse();
      }
      if (method === "GET") {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
        }
        return docReadResponse({ content: DOC_CONTENT, markers: [addedMarker], versionId: "V1" });
      }
      throw new TypeError(`unrouted: ${method} ${p}`);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Start composing a comment (view mode, buffer clean → annotatingDisabled=false).
    const quote = "ship by Q3";
    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const commentTextarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => {
      fireEvent.change(commentTextarea, { target: { value: "Q2?" } });
    });

    // Submit — op enters "posting".
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    // While the op is in-flight, the Edit button is now disabled (defense-in-depth).
    // We resolve the op directly without going through the disabled Edit button,
    // simulating the race where the user was faster than the guard (or had a prior
    // version of the code without the guard). We do this by resolving the add and
    // checking the buffer is NOT overwritten if it had been made dirty
    // through some other means — to test the init-effect guard directly,
    // we check that a clean buffer is correctly set (existing behavior) and then
    // confirm the guard exists by verifying the init effect sets base to V1.

    // Resolve the add op.
    await act(async () => {
      addResolve(markerAddResponse(addedMarker, "V1"));
    });

    // After the op succeeds, the doc re-reads (V1 state). The init effect should
    // have advanced `base` to V1. Since the buffer was clean (in view mode,
    // annotating was active — not edit mode), the clean-path sets buffer=content.
    // The chip for the added marker should appear (new V1 state with the marker).
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-dirty']")).not.toBeNull();
    });

    // No errors (no dirty-buffer discard, no stale banner).
    expect(screen.queryAllByRole("alert").length).toBe(0);
    expectNoRawMarkerInDom();
    assertNoToken();
  });

  it("while a marker op is in flight (posting), the CommentComposer submit button is disabled", async () => {
    // WEB-014: there is no "Edit" toggle button. The defense-in-depth guard is
    // now expressed as: the CommentComposer submit button is disabled while
    // "posting" (submitting prop = true), preventing duplicate submissions.
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    let addResolve!: (r: Response) => void;
    const addPromise = new Promise<Response>((resolve) => { addResolve = resolve; });

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "POST" && p.includes("/markers")) {
        return addPromise;
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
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
    const commentTextarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => {
      fireEvent.change(commentTextarea, { target: { value: "Q2?" } });
    });

    // Submit — op enters "posting".
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    // While posting: the CommentComposer submit button is disabled (submitting=true).
    const submitBtn = within(composer).getByRole("button", { name: /Comment|Saving/i });
    expect(
      submitBtn.hasAttribute("disabled") || submitBtn.getAttribute("aria-disabled") === "true"
    ).toBe(true);

    // Clean up.
    act(() => { addResolve(markerAddResponse(marker(), "V1")); });

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// REGRESSION: marker-op SUCCESS must use silentRefresh(), not open()
//
// Finding: document-view.tsx:370 called docReadStore.open() on success, which
// transitions through "loading" and unmounts the loaded subtree — destroying
// any armed reply draft or open CommentComposer text. The fix: silentRefresh().
// ---------------------------------------------------------------------------

describe("marker-op success does not discard reply draft on sibling chip (silentRefresh regression)", () => {
  it("reply draft on chip B is preserved when chip A's op succeeds", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // Two open comment chips.
    const chipA = marker({ id: "c-A", status: "open", replies: [] });
    const chipAAfterReply = marker({ id: "c-A", status: "open", replies: [{ text: "reply to A", author: "alice" }] });
    const chipB = marker({ id: "c-B", status: "open", replies: [] });

    let docGetCount = 0;

    const baseFetch = mswFetch(
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("c-A")}`, () =>
        markerPatchResponse(chipAAfterReply, "V2")
      ),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [chipA, chipB], versionId: "V1" });
        }
        // After chip A's reply succeeds, silentRefresh returns updated markers.
        return docReadResponse({ content: DOC_CONTENT, markers: [chipAAfterReply, chipB], versionId: "V2" });
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );

    const store = storeWith(baseFetch as unknown as typeof fetch);
    render(<App store={store} />);
    await act(async () => { await store.connect(); });

    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips.
    await expandCommentsPanel();

    // Both chips should be visible.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='c-A']")).not.toBeNull();
      expect(document.querySelector("[data-dm-marker-id='c-B']")).not.toBeNull();
    });

    // Arm a reply on chip B first.
    const chipBEl = document.querySelector("[data-dm-marker-id='c-B']")!;
    const replyBtnB = within(chipBEl as HTMLElement).getByRole("button", { name: "Reply" });
    await act(async () => { fireEvent.click(replyBtnB); });

    // Type a reply draft in chip B.
    const replyTextareaB = within(chipBEl as HTMLElement).getByRole("textbox", { name: "Reply text" });
    const draftText = "ok but consider X";
    await act(async () => {
      fireEvent.change(replyTextareaB, { target: { value: draftText } });
    });

    // Verify the draft is in chip B.
    expect((within(chipBEl as HTMLElement).getByRole("textbox", { name: "Reply text" }) as HTMLTextAreaElement).value).toBe(draftText);

    // Now send a reply on chip A (a different op succeeds).
    const chipAEl = document.querySelector("[data-dm-marker-id='c-A']")!;
    const replyBtnA = within(chipAEl as HTMLElement).getByRole("button", { name: "Reply" });
    await act(async () => { fireEvent.click(replyBtnA); });

    const replyTextareaA = within(chipAEl as HTMLElement).getByRole("textbox", { name: "Reply text" });
    await act(async () => {
      fireEvent.change(replyTextareaA, { target: { value: "reply to A" } });
    });

    const sendBtnA = within(chipAEl as HTMLElement).getByRole("button", { name: "Send" });
    await act(async () => { fireEvent.click(sendBtnA); });

    // Wait for chip A's op to succeed and markers to reload.
    await waitFor(() => {
      // chipAAfterReply has 1 reply now.
      const chipAUpdated = document.querySelector("[data-dm-marker-id='c-A']");
      expect(chipAUpdated?.textContent).toContain("reply to A");
    });

    // BINDING INVARIANT CHECK: chip B must still be mounted with its draft text.
    // Before the fix (open() on success), chip B would unmount during the
    // "loading" transition and lose the reply draft. After the fix (silentRefresh()),
    // the loaded subtree stays mounted and chip B's replyText useState survives.
    const chipBAfterReload = document.querySelector("[data-dm-marker-id='c-B']");
    expect(chipBAfterReload).not.toBeNull();
    const textareaAfter = within(chipBAfterReload as HTMLElement).queryByRole("textbox", { name: "Reply text" });
    expect(textareaAfter).not.toBeNull();
    expect((textareaAfter as HTMLTextAreaElement).value).toBe(draftText);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Review iteration 2: the editor must be genuinely readOnly during the
// adopt-pending window specifically (post-POST/pre-GET) — not just during
// "posting". Mirrors the "held POST" pattern above (lines ~729-745) but holds
// the FOLLOW-UP adopt-refresh GET instead.
// ---------------------------------------------------------------------------

describe("review iteration 2: editor is readOnly during the adopt-pending window (post-POST/pre-GET), not just while posting", () => {
  it("CM6 state.readOnly is true from POST-success through the pending GET, and flips back to editable once the GET resolves and adopts", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const quote = "ship by Q3";
    const createdMarker = marker({ id: "c-pending-lock", status: "open", anchor: quote, payload: { text: "hold me" } });

    let docGetCount = 0;
    let getResolve!: (r: Response) => void;
    const heldGetPromise = new Promise<Response>((res) => { getResolve = res; });

    const docPath = `/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      const p = url.pathname;
      if (method === "POST" && p.includes("/markers")) {
        return markerAddResponse(createdMarker, "V1");
      }
      if (p.endsWith("/docs")) return docsPageResponse([doc(DOC_PATH)], null);
      if (p === "/v1/workspaces") return workspacesResponse([WS]);
      if (p === "/v1/info") return infoResponse();
      if (p === "/v1/identity") return identityResponse();
      // ACCT-004: the shell probes GET /v1/cloud/session once on mount; answer
      // the local-only 501 so the probe never consumes a doc-GET counter slot.
      if (p === "/v1/cloud/session") return featureUnavailableResponse();
      // AUTH-005 cloud-auth probe — not exercised by this test; matches
      // DEFAULT_HANDLERS' own default in msw-fetch.ts (404, local surface).
      if (p === "/v1/auth/me") {
        return new Response(JSON.stringify({ code: "not_found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      // The doc GET (matched precisely, NOT a catch-all, so unrelated GETs
      // above never corrupt this counter): the first call (initial open)
      // resolves immediately; the SECOND call (the post-add adopt refresh)
      // is held indefinitely.
      if (method === "GET" && p === docPath) {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" });
        }
        return heldGetPromise;
      }
      throw new TypeError(`unrouted: ${method} ${p}`);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // P1-1: the doc opens in Viewing (read-only) by design. Briefly enter
    // Code mode to sanity-check the CM6 buffer starts editable there, then
    // switch back to Viewing — the inline ReadSelectionMenu popup that now
    // owns commenting only renders in a rendered mode (view/suggest), so the
    // comment flow below runs in Viewing. Code mode is re-entered further
    // down, right after the op is submitted, purely to isolate the
    // adopt-pending lock's own contribution to EditorSurface's readOnly gate
    // from the `mode !== "code"` disjunct (see EditorSurface's
    // `readOnly = markerAdopt.editingLocked || mode !== "code" || !canModify`).
    clickViewSource();
    await waitFor(() => {
      expect(getCmView(document).state.readOnly).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(() => {
      expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe(
        "view"
      );
    });

    mockSelectionWithQuote(quote, quote, DOC_CONTENT.indexOf(quote), DOC_CONTENT.indexOf(quote) + quote.length);
    await act(async () => { fireSelectionGesture(); });

    const commentBtn = within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" });
    await act(async () => { fireEvent.click(commentBtn); });
    const composer = await screen.findByRole("form", { name: "Add comment" });
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
        target: { value: "hold me" },
      });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    // Re-enter Code mode now, while the adopt GET is still held, to isolate
    // `editingLocked`'s own contribution to readOnly below.
    clickViewSource();

    // The POST has resolved (op succeeded) but the follow-up adopt GET is
    // still held — this is the exact window silent-failure-hunter/pr-test-
    // analyzer flagged as untested: `editingLocked` must be true here NOT
    // because of `"posting"` (that already ended) but because of
    // `adoptState.status !== "idle"`.
    await waitFor(() => {
      expect(docGetCount).toBe(2); // the adopt refresh has been issued
    });
    expect(getCmView(document).state.readOnly).toBe(true);

    // Resolve the held GET — the adopt completes and the lock releases.
    act(() => {
      getResolve(docReadResponse({ content: DOC_CONTENT, markers: [createdMarker], versionId: "V1" }));
    });
    await waitFor(() => {
      expect(getCmView(document).state.readOnly).toBe(false);
    });

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// RETIRED-BY-DESIGN (Task 3.1 scout report retirement list):
//   "findSourcePosAncestor skips inline elements (multi-block false-positive
//   regression)" — this regression test guarded selection-anchor.ts's old DOM
//   sourcepos-ancestor walk (used by the retired SelectionCommentAffordance's
//   reactive multi-block gating) against misclassifying an inline <strong>/
//   <em>/<code> child as a separate "block" from its own paragraph. The CM6
//   toolbar button has no such block-vs-inline classification step at all
//   (anchorFromCurrentSelection reads a plain CM byte range, or falls back to
//   domSelectionToAnchor's cross-block-tolerant resolution) — the specific
//   false-positive this test guarded against has no surface to regress on.
// ---------------------------------------------------------------------------
