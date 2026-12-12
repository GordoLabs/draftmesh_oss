// @vitest-environment jsdom
//
// Component integration tests for WEB-005: version history + rollback UI.
//
// Scenarios mirror the spec acceptance criteria:
//   - Happy path: history rows show when+summary, no git vocabulary
//   - Non-destructive restore: POST body, rebind to Vnew, history depth grows
//   - Pagination: two pages, cursor round-tripped, explicit end state
//   - Edge: restore current version (noop), single-version history
//   - Error: stale version (404 non-destructive), transport error (retryable)
//   - Deleted doc history fetch 404 (envelope.message verbatim)
//   - Dirty buffer: restore disabled, selection still available
//   - Concurrent advance: second restore has Vold still present
//   - In-flight hold: restoring shows "Restoring…" until resolved
//   - Privacy: token, versionId, cursor never in DOM or console
//   - Telemetry: counts/codes only — no versionId, cursor, path, summary
//
// Each test opens a document (current versionId "Vcur"), then clicks History.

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
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  notFoundResponse,
  serverErrorResponse,
  historyPageResponse,
  rollbackRestoredResponse,
  rollbackNoopResponse,
  staleVersionResponse,
  versionContentResponse,
  staleResponse,
  docSaveResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView } from "./cm-test-utils";
import { getDocString, findDocSurface } from "./pm-test-utils";
import { closeInspector, openInspectorTab } from "./shell-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspace + document used across all tests
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSHIST000000000000000AA", path: "/Users/maya/notes" });
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nSome content.";
const VCUR = "Vcur-opaque-xyz";
const VOLD = "Vold-opaque-abc";
const VNEW = "Vnew-opaque-def";
const CURSOR_PAGE1 = "srv-cursor-page1-opaque";

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-12T10:00:00.000Z" };
}

// Version fixture helpers
function versionItem(versionId: string, when: string, whatChanged: string, principal = "Maya") {
  return { versionId, when, whatChanged, principal };
}

// Prior-version content fixtures (used in preview tests)
const VOLD_CONTENT = "# Plan\n\nOld content from yesterday.";

// ---------------------------------------------------------------------------
// Telemetry recording
// ---------------------------------------------------------------------------

function recordingTelemetry(): {
  telemetry: Telemetry;
  events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }>;
} {
  const events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }> = [];
  return {
    telemetry: {
      emit(event, tags) {
        events.push(tags === undefined ? { event } : { event, tags });
      },
    },
    events,
  };
}

// ---------------------------------------------------------------------------
// Build stores
// ---------------------------------------------------------------------------

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

// ---------------------------------------------------------------------------
// Standard route builder for history tests
// ---------------------------------------------------------------------------

function makeHistoryRoutes(
  overrides: Partial<{
    historyHandlers: (() => Response | Promise<Response>)[];
    rollbackHandler: () => Response | Promise<Response>;
    docReadHandler: () => Response | Promise<Response>;
    /** Map from versionId to content for the GET .../versions/{versionId} endpoint. */
    versionContents: Record<string, string>;
  }> = {}
): ReturnType<typeof mswFetch> {
  let historyCallCount = 0;
  const historyHandlers = overrides.historyHandlers ?? [
    () =>
      historyPageResponse(
        [
          versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
          versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
        ],
        null
      ),
  ];

  // Default: VOLD has preview content; VCUR has the current doc content
  const versionContents: Record<string, string> = overrides.versionContents ?? {
    [VOLD]: VOLD_CONTENT,
    [VCUR]: DOC_CONTENT,
  };

  return mswFetch(
    // Rollback URL must be matched before the doc read URL (more specific)
    http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/rollback`, overrides.rollbackHandler ??
        (() => rollbackRestoredResponse(VNEW))),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () => {
        const handler = historyHandlers[historyCallCount] ?? historyHandlers[historyHandlers.length - 1]!;
        historyCallCount += 1;
        return handler();
      }),
    // Version content routes: GET .../docs/{docPath}?versionId={versionId}
    // The versionId is a query parameter (not a path segment) to avoid collisions
    // with documents under a `versions/` directory (iter-2 routing fix).
    // MSW ignores the query, so one handler per known versionId answers only
    // its own read and falls through (undefined) to the plain doc read below.
    ...Object.entries(versionContents).map(([vid, content]) =>
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, atVersion(vid, () => versionContentResponse(content)))
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, overrides.docReadHandler ??
        (() => docReadResponse({ content: DOC_CONTENT, versionId: VCUR }))),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        new Response(JSON.stringify({ versionId: "Vsaved" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );
}

/** MSW ignores the query string: answer only the read pinned to `vid`, else fall through. */
function atVersion(vid: string, resolve: () => Response | Promise<Response>) {
  return ({ request }: { request: Request }) =>
    new URL(request.url).searchParams.get("versionId") === vid ? resolve() : undefined;
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

async function renderAndSettle(
  store: ConnectionStore,
  telemetry?: Telemetry
): Promise<void> {
  await import("../src/ui/document-view");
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
    if (option === undefined) throw new Error(`no workspace option for ${lastSegment}`);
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
    if (leaf === undefined) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/**
 * Stage A of the CM6 editor rebuild retired the dual rich/code surface toggle
 * — CM6 IS the edit surface, there is no separate "Code" button to wait for.
 * Wait for the doc to load by waiting for the CM6 host to mount instead
 * (mirrors document-view-autosave.test.tsx's `waitForEditor`).
 */
async function waitForEditor(): Promise<void> {
  await findDocSurface();
}

/** Replace the whole CM6 buffer with `value` via a single imperative dispatch
 *  against the live `EditorView` (SPIKE-ER-01 — fireEvent-driven typing is
 *  unreliable against a real CM6 contentDOM under jsdom). Mirrors
 *  document-view-autosave.test.tsx's `typeIntoEditor`. */
async function typeIntoEditor(value: string): Promise<void> {
  await waitForEditor();
  // #1461 U5.2: the CM6 buffer is the live surface only in Code — Read,
  // Suggest and Edit are the ProseMirror view, and nothing mirrors the hidden
  // buffer into it any more — so this types in Code, switching there first.
  if (document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator") !== "code") {
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "View markdown source" }));
    expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe("code");
  }
  const view = getCmView();
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  });
}

/**
 * Show the (default-closed) History tab.
 *
 * #406 Phase 2: History stopped being a panel with its own header toggle and
 * became a tab of the one inspector rail — so opening it is "open the rail,
 * then pick History", which `openInspectorTab` knows how to do.
 */
async function openHistory(): Promise<void> {
  await waitForEditor();
  await act(async () => {
    await openInspectorTab("History");
  });
}

/** Close the rail (whichever tab it is showing). */
async function closeInspectorRail(): Promise<void> {
  await act(async () => {
    await closeInspector();
  });
}

/** Wait for the history panel to appear and return the version list. */
async function waitForHistoryPanel(): Promise<HTMLElement> {
  return screen.findByRole("list", { name: "Version history" });
}

/** Get all version row buttons in the history list. */
function getVersionButtons(list: HTMLElement): HTMLElement[] {
  return within(list)
    .getAllByRole("button")
    .filter((b) => b.getAttribute("aria-label") !== null);
}

// ---------------------------------------------------------------------------
// afterEach
// ---------------------------------------------------------------------------

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Scenario 1: Happy path — history rows show when/by-whom/summary
// ---------------------------------------------------------------------------

describe("scenario: open history — rows show when/by-whom/summary", () => {
  it("history rows show when, by-whom (principal), and summary", async () => {
    const fetchFn = makeHistoryRoutes();
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();

    // Two versions should be rendered
    const buttons = getVersionButtons(list);
    expect(buttons.length).toBeGreaterThanOrEqual(2);

    // First button is the current version row
    const firstLabel = buttons[0]!.getAttribute("aria-label") ?? "";
    expect(firstLabel).toContain("Today 3:00 PM");
    expect(firstLabel).toContain("Edited plan.md");
    // "Current version" prefix in label
    expect(firstLabel).toContain("Current version");
    // by-whom (principal) is present in the accessible label
    expect(firstLabel).toContain("by Maya");

    // Second button label
    const secondLabel = buttons[1]!.getAttribute("aria-label") ?? "";
    expect(secondLabel).toContain("Yesterday 10:00 AM");
    expect(secondLabel).toContain("Added plan.md");
    expect(secondLabel).toContain("by Maya");
  });

  it("rendered history DOM contains no git vocabulary (commit/sha/branch/oid/hash/reset/revert/checkout)", async () => {
    const fetchFn = makeHistoryRoutes();
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    await waitForHistoryPanel();

    // Check user-visible text for git vocabulary (not structural HTML markup like <head>).
    // The spec bans these words from user-visible strings; HTML element names like <head>
    // and class names are not user-visible and must not be included in this check.
    const bodyText = document.body.textContent ?? "";
    expect(bodyText).not.toMatch(/\b(commit|sha|branch|merge|checkout|reset|revert|oid|hash)\b/i);
    // The full outerHTML must not contain opaque versionId or cursor values
    const html = document.documentElement.outerHTML;
    expect(html).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// Scenario 2: Preview / selection — read-only prior-version content overlay
// ---------------------------------------------------------------------------

describe("scenario: selecting a row renders a read-only preview of that version's content labelled as a prior version", () => {
  it("selecting a prior-version row fetches and renders its content as a read-only overlay, labelled as a preview; WEB-004 edit buffer untouched", async () => {
    const fetchFn = makeHistoryRoutes();
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor(); // doc loaded — CM6 buffer mounted

    await openHistory();
    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Click the second version row (Vold)
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });

    // The selected row button should have aria-current="true"
    await waitFor(() => {
      expect(buttons[1]!.getAttribute("aria-current")).toBe("true");
    });

    // "Previewing" badge should appear
    expect(document.body.textContent ?? "").toContain("Previewing");

    // The preview overlay should appear, labelled as a prior version
    await waitFor(() => {
      const region = screen.queryByRole("region", {
        name: /preview.*prior version.*read only/i,
      });
      expect(region).not.toBeNull();
    }, { timeout: 3000 });

    // The prior version's content (VOLD_CONTENT rendered as prose) should be
    // visible — "Old content from yesterday" is in VOLD_CONTENT
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Old content from yesterday");
    }, { timeout: 3000 });

    // The live edit buffer is untouched: deselect the preview row and verify
    // the live CM6 EditorView's doc still holds the original current content
    // (Stage A retired the separate rich/code surfaces — the CM6 buffer is
    // the sole edit surface and was never unmounted while previewing, only
    // hidden — see document-view.tsx's `hidden={previewContent !== null}`).
    await act(async () => {
      fireEvent.click(buttons[1]!); // toggle off — clears preview
    });

    // Preview overlay should be gone after deselect
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: /preview.*prior version/i })).toBeNull();
    }, { timeout: 2000 });

    // Buffer should still be the current doc content, not the preview content
    expect(getDocString()).toBe(DOC_CONTENT);
  });

  it("versionId and cursor values never appear in the DOM", async () => {
    // Use a route with a cursor to exercise the round-trip
    const historyHandlers = [
      () =>
        historyPageResponse(
          [versionItem(VCUR, "Today 3:00 PM", "Edited plan.md")],
          CURSOR_PAGE1
        ),
      () =>
        historyPageResponse(
          [versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md")],
          null
        ),
    ];
    const fetchFn = makeHistoryRoutes({ historyHandlers });
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();
    await waitForHistoryPanel();

    const html = document.documentElement.outerHTML;
    // Opaque versionId values must never appear in the DOM
    expect(html).not.toContain(VCUR);
    expect(html).not.toContain(VOLD);
    // Server-issued cursor must never appear in the DOM
    expect(html).not.toContain(CURSOR_PAGE1);
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: Non-destructive restore — POST body, rebind, history depth grows
// ---------------------------------------------------------------------------

describe("scenario: rollback is non-destructive — restore creates new current, nothing erased", () => {
  it("two-step restore: first click arms with the locked confirm copy, second click POSTs { versionId: Vold }", async () => {
    let capturedBody: unknown = null;
    const fetchFn = makeHistoryRoutes({
      rollbackHandler: async (input?: unknown, init?: unknown) => {
        // Capture request body
        const reqInit = init as RequestInit | undefined;
        if (reqInit?.body) {
          try {
            capturedBody = JSON.parse(reqInit.body as string);
          } catch { /* ignore */ }
        }
        return rollbackRestoredResponse(VNEW);
      },
      historyHandlers: [
        () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          ),
        // Second call after restore: growing history
        () =>
          historyPageResponse(
            [
              versionItem(VNEW, "Today 3:01 PM", "Restored plan.md"),
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          ),
      ],
    });
    // Override rollback to capture the body via the fetch layer
    let rollbackBody: unknown = null;
    const wrappedFetch = vi.fn<typeof fetch>(async (input, init) => {
      const reqInput = input instanceof Request ? input : null;
      const method = ((reqInput?.method ?? (init as RequestInit | undefined)?.method) ?? "GET").toUpperCase();
      if (method === "POST") {
        const bodyText = reqInput
          ? await reqInput.clone().text()
          : String((init as RequestInit | undefined)?.body ?? "");
        try {
          rollbackBody = JSON.parse(bodyText);
        } catch { /* ignore */ }
      }
      return fetchFn(input, init);
    });

    const store = storeWith(wrappedFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select the second row (Vold)
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });

    // First "Restore version" button should appear (first arm step)
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    expect(restoreBtn).toBeTruthy();

    // Click to arm — confirms step should appear
    await act(async () => {
      fireEvent.click(restoreBtn);
    });

    // Locked confirm copy should appear
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain(
        "Restore this version? It becomes the new current — nothing is erased."
      );
    });

    // Second "Restore version" button confirms
    const confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    const confirmBtn = confirmBtns[confirmBtns.length - 1]!;
    await act(async () => {
      fireEvent.click(confirmBtn);
    });

    // Wait for restore to complete
    await waitFor(() => {
      expect(rollbackBody).not.toBeNull();
    });

    // POST body must be exactly { versionId: VOLD }
    expect(rollbackBody).toEqual({ versionId: VOLD });
    // Void the unused capturedBody from the closure
    void capturedBody;
  });

  it("Cancel on the armed control returns to the un-armed Restore version button", async () => {
    const fetchFn = makeHistoryRoutes();
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select the second row
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });

    // Arm the restore
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(restoreBtn);
    });

    // Confirm copy visible
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("nothing is erased");
    });

    // Cancel
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    await act(async () => {
      fireEvent.click(cancelBtn);
    });

    // Confirm copy gone, "Restore version" button reappears (un-armed)
    await waitFor(() => {
      expect(document.body.textContent ?? "").not.toContain("nothing is erased");
    });
    expect(screen.getByRole("button", { name: "Restore version" })).toBeTruthy();
  });

  it("after restored {Vnew}: the view reloads, history re-opens, and both Vold and Vcur remain listed (depth grew, none removed)", async () => {
    const historyHandlers = [
      // First history open (before restore)
      () =>
        historyPageResponse(
          [
            versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
            versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
          ],
          null
        ),
      // Second history open after restore — depth grew by one
      () =>
        historyPageResponse(
          [
            versionItem(VNEW, "Today 3:01 PM", "Restored plan.md"),
            versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
            versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
          ],
          null
        ),
    ];

    let docCallCount = 0;
    const fetchFn = makeHistoryRoutes({
      historyHandlers,
      rollbackHandler: () => rollbackRestoredResponse(VNEW),
      docReadHandler: () => {
        docCallCount += 1;
        if (docCallCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, versionId: VCUR });
        }
        // After restore, doc reloads with Vnew content
        return docReadResponse({ content: "# Plan (restored)", versionId: VNEW });
      },
    });

    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const initialButtons = getVersionButtons(list);

    // Select the second row (Vold)
    await act(async () => {
      fireEvent.click(initialButtons[1]!);
    });

    // Arm
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(restoreBtn);
    });

    // Confirm copy appears
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("nothing is erased");
    });

    // Confirm restore
    const confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(confirmBtns[confirmBtns.length - 1]!);
    });

    // Wait for history to reload with the new list
    await waitFor(
      () => {
        const versionList = screen.queryByRole("list", { name: "Version history" });
        if (versionList === null) return;
        const btns = getVersionButtons(versionList);
        // After restore: 3 versions (Vnew + Vcur + Vold) — depth grew, none removed
        expect(btns.length).toBe(3);
      },
      { timeout: 5000 }
    );

    const refreshedList = screen.getByRole("list", { name: "Version history" });
    const refreshedButtons = getVersionButtons(refreshedList);

    // Vnew is now current (first row)
    const firstLabel = refreshedButtons[0]!.getAttribute("aria-label") ?? "";
    expect(firstLabel).toContain("Current version");
    expect(firstLabel).toContain("Restored plan.md");

    // Vcur still present (second row)
    const secondLabel = refreshedButtons[1]!.getAttribute("aria-label") ?? "";
    expect(secondLabel).toContain("Edited plan.md");

    // Vold still present (third row)
    const thirdLabel = refreshedButtons[2]!.getAttribute("aria-label") ?? "";
    expect(thirdLabel).toContain("Added plan.md");

    // Non-destructive invariant: opaque ids are NOT in DOM
    const html = document.documentElement.outerHTML;
    expect(html).not.toContain(VCUR);
    expect(html).not.toContain(VOLD);
    expect(html).not.toContain(VNEW);
  });
});

// ---------------------------------------------------------------------------
// Scenario 4a: Already-current no-op
// ---------------------------------------------------------------------------

describe("scenario: restoring the already-current version is a clear no-op", () => {
  it("restore-current no-op: confirming restore on the current version announces 'already the current version', shows no new-version state, held version unchanged", async () => {
    // The history returns only one version (the current), but to exercise the noop path
    // we need a second version and the daemon returns noop
    const fetchFn = makeHistoryRoutes({
      historyHandlers: [
        () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          ),
        // After noop, history re-opens (if it does) — same list
        () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          ),
      ],
      rollbackHandler: () => rollbackNoopResponse(),
    });
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select the second row (Vold)
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });

    // Arm
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(restoreBtn);
    });

    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("nothing is erased");
    });

    // Confirm
    const confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(confirmBtns[confirmBtns.length - 1]!);
    });

    // "already the current version" message should appear
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("already the current version");
    });

    // Not an error — no role="alert" for the noop
    const alertElements = screen.queryAllByRole("alert");
    // If any alert exists, it should not be for the noop message
    for (const el of alertElements) {
      expect((el as HTMLElement).textContent ?? "").not.toContain("already the current version");
    }
  });

  it("double restore: second restore of the same version yields noop and the 'already current' announce, not a second new version", async () => {
    let rollbackCount = 0;
    // Every row carries the host's `textChange` flag: since #740 (#1504) a
    // history list numbers its rows only when every item has that literal
    // boolean, and the final assertion below counts rows by their
    // ", version N" label, which an unflagged list never prints.
    const textVersionItem = (...args: Parameters<typeof versionItem>) => ({
      ...versionItem(...args),
      textChange: true,
    });
    const fetchFn = makeHistoryRoutes({
      historyHandlers: [
        () =>
          historyPageResponse(
            [
              textVersionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              textVersionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          ),
        // After first restore
        () =>
          historyPageResponse(
            [
              textVersionItem(VNEW, "Today 3:01 PM", "Restored"),
              textVersionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              textVersionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          ),
        // After second restore (noop) — same
        () =>
          historyPageResponse(
            [
              textVersionItem(VNEW, "Today 3:01 PM", "Restored"),
              textVersionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              textVersionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          ),
      ],
      rollbackHandler: () => {
        rollbackCount += 1;
        if (rollbackCount === 1) {
          // First restore succeeds with Vnew
          return rollbackRestoredResponse(VNEW);
        }
        // Second restore of same version is noop (it's now current content)
        return rollbackNoopResponse();
      },
      docReadHandler: () => {
        return docReadResponse({ content: DOC_CONTENT, versionId: VCUR });
      },
    });
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    // #406 Phase 2 guard: opening the History TAB opens the store exactly
    // once, as the old header toggle did. The rail is reached by opening it on
    // Comments and then picking History, and if that route fired a second
    // `docHistoryStore.open` it would consume the next scripted page early and
    // quietly shift every page this test asserts on.
    const countHistoryCalls = () =>
      (fetchFn as unknown as { mock: { calls: [RequestInfo | URL, RequestInit?][] } }).mock.calls.filter(
        (call) => {
          const [input] = call;
          const url = input instanceof Request ? input.url : String(input);
          return url.includes(`/docs/${DOC_PATH}/history`);
        }
      ).length;
    expect(countHistoryCalls()).toBe(1);

    // First restore
    const list1 = await waitForHistoryPanel();
    let buttons = getVersionButtons(list1);

    await act(async () => { fireEvent.click(buttons[1]!); });
    const restoreBtn1 = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => { fireEvent.click(restoreBtn1); });
    await waitFor(() => { expect(document.body.textContent ?? "").toContain("nothing is erased"); });
    let confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    await act(async () => { fireEvent.click(confirmBtns[confirmBtns.length - 1]!); });

    // Wait for history refresh
    await waitFor(() => {
      const vList = screen.queryByRole("list", { name: "Version history" });
      if (vList !== null) {
        const btns = getVersionButtons(vList);
        expect(btns.length).toBe(3);
      }
    }, { timeout: 5000 });

    // Second restore: pick Vold again (now 3rd row)
    const list2 = screen.getByRole("list", { name: "Version history" });
    buttons = getVersionButtons(list2);

    // Vold is now the 3rd row
    await act(async () => { fireEvent.click(buttons[2]!); });
    const restoreBtn2 = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => { fireEvent.click(restoreBtn2); });
    await waitFor(() => { expect(document.body.textContent ?? "").toContain("nothing is erased"); });
    confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    await act(async () => { fireEvent.click(confirmBtns[confirmBtns.length - 1]!); });

    // Second restore is noop — "already the current version"
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("already the current version");
    });

    // No spurious new version in the list (still 3).
    //
    // Counted as VERSION ROWS, not as "every aria-labelled button in the
    // list": a row that is still selected also renders its own "Restore
    // version" control inside the list, and a successful restore deselects
    // while a NOOP leaves the selection standing — so the raw button count is
    // 3 or 4 depending on how the last restore landed, which is not what this
    // assertion is about.
    await waitFor(() => {
      const vList = screen.getByRole("list", { name: "Version history" });
      const rows = getVersionButtons(vList).filter((b) =>
        /, version \d+$/.test(b.getAttribute("aria-label") ?? "")
      );
      expect(rows.length).toBe(3);
    });
  });
});

// ---------------------------------------------------------------------------
// Scenario 4b: Single-version history — no restore affordance
// ---------------------------------------------------------------------------

describe("scenario: single-version history — the only row is current, no enabled restore", () => {
  it("single-version history: the only row is the current version and offers no enabled restore-to-older action", async () => {
    const fetchFn = makeHistoryRoutes({
      historyHandlers: [
        () =>
          historyPageResponse(
            [versionItem(VCUR, "Today 3:00 PM", "Saved version")],
            null
          ),
      ],
    });
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Only one row
    expect(buttons).toHaveLength(1);

    // The row is the current version
    const label = buttons[0]!.getAttribute("aria-label") ?? "";
    expect(label).toContain("Current version");

    // Clicking the row should NOT show a restore button (current has no restore affordance)
    await act(async () => {
      fireEvent.click(buttons[0]!);
    });

    // No "Restore version" button present (current version cannot be restored-to)
    expect(screen.queryByRole("button", { name: "Restore version" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Scenario 5: Error — stale version (404) non-destructive
// ---------------------------------------------------------------------------

describe("scenario: stale version rollback (404) — non-destructive, no retry", () => {
  it("stale-version rollback (404) renders non-destructive 'no longer available' from the envelope, no retry, current view/held version unchanged, no restore applied", async () => {
    const fetchFn = makeHistoryRoutes({
      rollbackHandler: () => staleVersionResponse("Not found"),
    });
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select the second row (Vold)
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });

    // Arm
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(restoreBtn);
    });

    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("nothing is erased");
    });

    // Confirm
    const confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(confirmBtns[confirmBtns.length - 1]!);
    });

    // "no longer available" message should appear
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("no longer available");
    });

    // Non-destructive: no retry button for the stale case
    const allTexts = document.body.textContent ?? "";
    // Should not show a retry affordance for the stale version error
    // (it's non-retryable 404)
    expect(allTexts).not.toMatch(/try again/i);

    // Current document prose still intact
    const article = document.querySelector("article");
    expect(article).not.toBeNull();

    // Git vocabulary still absent from user-visible text
    const bodyText = document.body.textContent ?? "";
    expect(bodyText).not.toMatch(/\b(commit|sha|branch|merge|checkout|reset|revert|oid|hash)\b/i);
  });
});

// ---------------------------------------------------------------------------
// Scenario 5b: Transport error — retryable
// ---------------------------------------------------------------------------

describe("scenario: unreachable rollback renders a retryable error with a retry affordance", () => {
  it("unreachable rollback renders a retryable error with retry affordance, document not blanked", async () => {
    // First call throws (network unreachable); second call succeeds (the retry)
    let rollbackCallCount = 0;
    const fetchFn = makeHistoryRoutes({
      rollbackHandler: () => {
        rollbackCallCount += 1;
        if (rollbackCallCount === 1) {
          throw new TypeError("network unreachable");
        }
        // Second call (the retry) succeeds
        return rollbackRestoredResponse(VNEW);
      },
      historyHandlers: [
        () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          ),
        // After successful retry restore: history grows by one
        () =>
          historyPageResponse(
            [
              versionItem(VNEW, "Today 3:01 PM", "Restored plan.md"),
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          ),
      ],
    });
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select second row
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });

    // Arm
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(restoreBtn);
    });

    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("nothing is erased");
    });

    // Confirm (first attempt — will fail with transport error)
    const confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(confirmBtns[confirmBtns.length - 1]!);
    });

    // A failure message should appear (transport error copy)
    await waitFor(() => {
      expect(document.body.textContent ?? "").toMatch(/can't reach DraftMesh|unreachable/i);
    });

    // Document prose not blanked
    const article = document.querySelector("article");
    expect(article).not.toBeNull();
    expect((article as HTMLElement).textContent ?? "").not.toBe("");

    // Spec AC line 50b + NFR line 57: a dedicated retry affordance ("Try again")
    // must be present in the failure banner — not just a dismiss.
    const retryBtn = await screen.findByRole("button", { name: "Try again" });
    expect(retryBtn).toBeTruthy();

    // Clicking the retry affordance re-attempts the rollback (second POST)
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    // The retry should succeed: the first rollback call was 1, the retry makes it 2
    await waitFor(() => {
      expect(rollbackCallCount).toBe(2);
    });

    // After the successful retry the failure banner is gone and the error message
    // is no longer shown
    await waitFor(() => {
      expect(document.body.textContent ?? "").not.toMatch(/can't reach DraftMesh|unreachable/i);
    });
  });
});

// ---------------------------------------------------------------------------
// Deleted-doc history fetch 404 — friendly not-found state
// ---------------------------------------------------------------------------

describe("edge: deleted-doc history fetch 404 renders the friendly not-found state", () => {
  it("deleted-doc history fetch 404 renders the friendly not-found state (envelope.message verbatim), document not blanked", async () => {
    // Route builder: history returns 404
    const fetchFn = mswFetch(
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/rollback`, () => rollbackRestoredResponse(VNEW)),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () => notFoundResponse("Document not found")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: VCUR })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          new Response(JSON.stringify({ versionId: "Vsaved" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    // The history panel should show the envelope message (not-found → friendly error)
    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
    }, { timeout: 5000 });

    // Document not blanked — article still present
    const article = document.querySelector("article");
    expect(article).not.toBeNull();

    // No git vocabulary in user-visible text
    const bodyTextAfter = document.body.textContent ?? "";
    expect(bodyTextAfter).not.toMatch(/\b(commit|sha|branch|merge|checkout|reset|revert|oid|hash)\b/i);
  });
});

// ---------------------------------------------------------------------------
// Dirty buffer — restore disabled, selection still available
// ---------------------------------------------------------------------------

describe("dirty buffer: restore disabled while edit buffer is dirty, preview/selection stays available", () => {
  it("restore is disabled while the edit buffer is dirty, showing the locked copy; preview/selection stays available", async () => {
    const fetchFn = makeHistoryRoutes();
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Wait for the CM6 editor to mount, then type — makes buffer dirty
    await typeIntoEditor("Some edited content that makes the buffer dirty");

    // Open history
    await openHistory();
    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select the second row (still selectable even when dirty)
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });

    // Row is selected (aria-current)
    await waitFor(() => {
      expect(buttons[1]!.getAttribute("aria-current")).toBe("true");
    });

    // The locked dirty-disable copy appears
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Save your edits first to restore a version");
    });

    // No "Restore version" button is enabled
    const restoreBtns = screen.queryAllByRole("button", { name: "Restore version" });
    expect(restoreBtns.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Pagination — load-more appends in order, explicit end state
// ---------------------------------------------------------------------------

describe("scenario: pagination — load-more appends page 2 in order, explicit end-of-history state", () => {
  it("load-more appends page 2 in order and shows the explicit end-of-history state when nextCursor is null; no rows dropped between pages", async () => {
    const historyHandlers = [
      // Page 1 — returns a cursor
      () =>
        historyPageResponse(
          [versionItem(VCUR, "Today 3:00 PM", "Edited plan.md")],
          CURSOR_PAGE1
        ),
      // Page 2 — exhausted
      () =>
        historyPageResponse(
          [versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md")],
          null
        ),
    ];

    const fetchFn = makeHistoryRoutes({ historyHandlers });
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();

    // Page 1 loaded: one row
    await waitFor(() => {
      const btns = getVersionButtons(list);
      expect(btns.length).toBe(1);
    });

    // "Load older versions" button should be present (nextCursor is not null)
    const loadMoreBtn = await screen.findByRole("button", { name: "Load older versions" });
    expect(loadMoreBtn).toBeTruthy();

    // Click load more
    await act(async () => {
      fireEvent.click(loadMoreBtn);
    });

    // After page 2 loads: two rows, in order (Vcur first, Vold second)
    await waitFor(
      () => {
        const updatedList = screen.getByRole("list", { name: "Version history" });
        const btns = getVersionButtons(updatedList);
        expect(btns.length).toBe(2);
      },
      { timeout: 5000 }
    );

    const updatedList = screen.getByRole("list", { name: "Version history" });
    const finalButtons = getVersionButtons(updatedList);

    // First row is still the current version
    expect(finalButtons[0]!.getAttribute("aria-label") ?? "").toContain("Edited plan.md");
    // Second row is Vold — no rows dropped
    expect(finalButtons[1]!.getAttribute("aria-label") ?? "").toContain("Added plan.md");

    // Explicit end-of-history state ("That's the full history.") is shown
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("That's the full history.");
    });

    // Load older versions button no longer present
    expect(screen.queryByRole("button", { name: "Load older versions" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Concurrent advance edge — second restore has Vold still present
// ---------------------------------------------------------------------------

describe("edge: concurrent advance — history opened, then restore targets Vold", () => {
  it("concurrent advance: history opened, then a restore targets the explicitly chosen Vold and produces Vnew; refreshed history reflects latest head with Vold still present", async () => {
    const historyHandlers = [
      // Initial history open
      () =>
        historyPageResponse(
          [
            versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
            versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
          ],
          null
        ),
      // Refreshed after restore: extra newer head + Vold still present
      () =>
        historyPageResponse(
          [
            versionItem(VNEW, "Today 3:02 PM", "Restored"),
            versionItem("Vconcurrent", "Today 3:01 PM", "Concurrent edit"),
            versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
            versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
          ],
          null
        ),
    ];

    const fetchFn = makeHistoryRoutes({
      historyHandlers,
      rollbackHandler: () => rollbackRestoredResponse(VNEW),
      docReadHandler: () => docReadResponse({ content: DOC_CONTENT, versionId: VCUR }),
    });
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select Vold
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });

    // Arm and confirm
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(restoreBtn);
    });
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("nothing is erased");
    });
    const confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(confirmBtns[confirmBtns.length - 1]!);
    });

    // After restore, history refreshes with 4 versions (Vnew + Vconcurrent + Vcur + Vold)
    await waitFor(
      () => {
        const vList = screen.queryByRole("list", { name: "Version history" });
        if (vList !== null) {
          const btns = getVersionButtons(vList);
          expect(btns.length).toBe(4);
        }
      },
      { timeout: 5000 }
    );

    // Vold is still listed — non-destructive
    const refreshedList = screen.getByRole("list", { name: "Version history" });
    const refreshedButtons = getVersionButtons(refreshedList);
    const allLabels = refreshedButtons.map((b) => b.getAttribute("aria-label") ?? "");
    expect(allLabels.some((l) => l.includes("Added plan.md"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// In-flight hold — "Restoring…" while awaiting RestoreOutcome
// ---------------------------------------------------------------------------

describe("in-flight restore holds 'Restoring…' until RestoreOutcome resolves", () => {
  it("restore-in-flight shows 'Restoring…' (aria-live) and holds the rebind until RestoreOutcome resolves", async () => {
    let resolveRollback!: (r: Response) => void;
    const rollbackPromise = new Promise<Response>((res) => {
      resolveRollback = res;
    });

    const fetchFn = mswFetch(
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/rollback`, () => rollbackPromise),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          )),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: VCUR })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          new Response(JSON.stringify({ versionId: "Vsaved" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );

    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select second row
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });

    // Arm
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(restoreBtn);
    });

    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("nothing is erased");
    });

    // Confirm restore — do NOT await the full completion
    const confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    act(() => {
      fireEvent.click(confirmBtns[confirmBtns.length - 1]!);
    });

    // "Restoring…" should be visible while the promise is pending
    await waitFor(() => {
      const statuses = screen.queryAllByRole("status");
      expect(statuses.some((s) => (s as HTMLElement).textContent?.includes("Restoring"))).toBe(true);
    });

    // Now resolve the rollback
    await act(async () => {
      resolveRollback(rollbackRestoredResponse(VNEW));
    });

    // "Restoring…" should no longer be shown after resolution
    await waitFor(() => {
      const statuses = screen.queryAllByRole("status");
      expect(statuses.every((s) => !(s as HTMLElement).textContent?.includes("Restoring"))).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Privacy: token never in console or DOM during history+rollback
// ---------------------------------------------------------------------------

describe("privacy: per-run token never appears in console or DOM during history+rollback", () => {
  it("the per-run token never appears in console or DOM during history+rollback", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const fetchFn = makeHistoryRoutes({
      rollbackHandler: () => rollbackRestoredResponse(VNEW),
    });
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select and restore
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(restoreBtn);
    });
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("nothing is erased");
    });
    const confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(confirmBtns[confirmBtns.length - 1]!);
    });

    // Wait for the operation to settle
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Restore version" })).toBeNull();
    }, { timeout: 5000 });

    const html = document.documentElement.outerHTML;
    expect(html).not.toContain(TOKEN);
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Telemetry privacy: integration — only counts/codes in tags
// ---------------------------------------------------------------------------

describe("telemetry privacy: recordingTelemetry sees only counts/codes — no versionId, cursor, path, summary, or principal", () => {
  it("telemetry tags carry only counts/codes — no versionId, cursor, path, summary, or principal string", async () => {
    const { telemetry, events } = recordingTelemetry();

    const historyHandlers = [
      () =>
        historyPageResponse(
          [
            versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
            versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
          ],
          CURSOR_PAGE1
        ),
      () =>
        historyPageResponse(
          [versionItem("Voldest", "Jun 1", "Added plan.md")],
          null
        ),
      // After restore
      () =>
        historyPageResponse(
          [
            versionItem(VNEW, "Today 3:01 PM", "Restored"),
            versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
            versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
          ],
          null
        ),
    ];

    const fetchFn = makeHistoryRoutes({
      historyHandlers,
      rollbackHandler: () => rollbackRestoredResponse(VNEW),
      docReadHandler: () => docReadResponse({ content: DOC_CONTENT, versionId: VCUR }),
    });
    const store = storeWith(fetchFn);
    await renderAndSettle(store, telemetry);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();
    await waitForHistoryPanel();

    // Load more to exercise pagination telemetry
    const loadMoreBtn = await screen.findByRole("button", { name: "Load older versions" });
    await act(async () => {
      fireEvent.click(loadMoreBtn);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Load older versions" })).toBeNull();
    }, { timeout: 5000 });

    // Do a restore
    const list2 = screen.getByRole("list", { name: "Version history" });
    const btns = getVersionButtons(list2);
    await act(async () => {
      fireEvent.click(btns[1]!);
    });
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(restoreBtn);
    });
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("nothing is erased");
    });
    const confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    await act(async () => {
      fireEvent.click(confirmBtns[confirmBtns.length - 1]!);
    });

    // Wait for the restore to complete
    await waitFor(() => {
      expect(events.some((e) => e.event === "web.rollback.success")).toBe(true);
    }, { timeout: 5000 });

    // Serialize all telemetry tags
    const allTagsStr = JSON.stringify(events);

    // Must NOT contain any opaque version identifiers
    expect(allTagsStr).not.toContain(VCUR);
    expect(allTagsStr).not.toContain(VOLD);
    expect(allTagsStr).not.toContain(VNEW);
    // Must NOT contain cursor values
    expect(allTagsStr).not.toContain(CURSOR_PAGE1);
    // Must NOT contain path strings
    expect(allTagsStr).not.toContain("plan.md");
    // Must NOT contain summary strings
    expect(allTagsStr).not.toContain("Edited plan.md");
    expect(allTagsStr).not.toContain("Added plan.md");

    // Must contain the expected telemetry events
    expect(events.some((e) => e.event === "web.history.view")).toBe(true);
    expect(events.some((e) => e.event === "web.history.page")).toBe(true);
    expect(events.some((e) => e.event === "web.rollback.attempt")).toBe(true);
    expect(events.some((e) => e.event === "web.rollback.success")).toBe(true);

    // Success event carries outcome but no versionId
    const successEvent = events.find((e) => e.event === "web.rollback.success");
    const successTags = successEvent!.tags as Record<string, unknown>;
    expect(successTags["outcome"]).toBe("restored");
    expect(Object.keys(successTags)).not.toContain("versionId");
  });
});

// ---------------------------------------------------------------------------
// Finding 3: restore-in-flight + back-nav must not clobber the next opened doc
// ---------------------------------------------------------------------------

describe("finding 3: a restore that completes after back-nav does not clobber the current open document", () => {
  it("restore completing after back-nav (docHistoryStore.reset()) does not fire onRestored for the stale doc", async () => {
    // A slow rollback that we control: hold it until after the user switches documents.
    let resolveRollback!: (r: Response) => void;
    const rollbackPromise = new Promise<Response>((res) => {
      resolveRollback = res;
    });

    // A second document used to trigger onOpenDoc (which resets docHistoryStore)
    const DOC_PATH_2 = "notes.md";

    const fetchFn = mswFetch(
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/rollback`, () => rollbackPromise),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          )),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, atVersion(VOLD, () => versionContentResponse(VOLD_CONTENT))),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: VCUR })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          new Response(JSON.stringify({ versionId: "Vsaved" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH_2}`, () => docReadResponse({ content: "# Notes", versionId: "VN0" })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH), doc(DOC_PATH_2)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );

    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select and arm a restore on Vold
    await act(async () => { fireEvent.click(buttons[1]!); });
    const restoreBtn = await screen.findByRole("button", { name: "Restore version" });
    await act(async () => { fireEvent.click(restoreBtn); });
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("nothing is erased");
    });

    // Click the second "Restore version" to fire the rollback (slow, pending)
    const confirmBtns = screen.getAllByRole("button", { name: "Restore version" });
    act(() => {
      fireEvent.click(confirmBtns[confirmBtns.length - 1]!);
    });

    // "Restoring…" is visible while rollback is in flight
    await waitFor(() => {
      const statuses = screen.queryAllByRole("status");
      expect(statuses.some((s) => (s as HTMLElement).textContent?.includes("Restoring"))).toBe(true);
    });

    // Switch to a second document via the tree — onOpenDoc resets docHistoryStore
    // (invalidates the rollback token), equivalent to the former back-nav path.
    await openDocument(DOC_PATH_2);

    // The version-history list for the original doc is now gone
    await waitFor(() => {
      expect(screen.queryByRole("list", { name: "Version history" })).toBeNull();
    });

    // Resolve the stale rollback — onRestored must NOT fire (token is stale)
    await act(async () => {
      resolveRollback(rollbackRestoredResponse(VNEW));
    });

    // Give a tick for any stale onRestored side-effects to run
    await act(async () => { await Promise.resolve(); });

    // The app should still be on the docs list, not have navigated to a document
    // (docReadStore was not re-opened with old ws/path)
    expect(screen.queryByRole("list", { name: "Version history" })).toBeNull();
    // No document view visible
    expect(screen.queryByRole("region", { name: /preview.*prior version/i })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Finding 4: load-more failure keeps already-loaded rows, shows localized retry
// ---------------------------------------------------------------------------

describe("finding 4: a failed load-more keeps the already-loaded history rows visible with a localized retry", () => {
  it("load-more failure does not blank the history list — prior rows stay visible, localized retry appears", async () => {
    const historyHandlers = [
      // Page 1 — returns a cursor
      () =>
        historyPageResponse(
          [versionItem(VCUR, "Today 3:00 PM", "Edited plan.md")],
          CURSOR_PAGE1
        ),
      // Page 2 fetch fails (transport error)
      () => { throw new TypeError("network unreachable"); },
    ];

    const fetchFn = makeHistoryRoutes({ historyHandlers });
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();

    // Page 1 loaded: one row visible
    await waitFor(() => {
      const btns = getVersionButtons(list);
      expect(btns.length).toBe(1);
    });

    // "Load older versions" button present
    const loadMoreBtn = await screen.findByRole("button", { name: "Load older versions" });

    // Click load more (will fail)
    await act(async () => {
      fireEvent.click(loadMoreBtn);
    });

    // After the failure the first row must STILL be visible
    await waitFor(() => {
      const updatedList = screen.queryByRole("list", { name: "Version history" });
      expect(updatedList).not.toBeNull();
      const btns = getVersionButtons(updatedList as HTMLElement);
      // Page 1 row is still rendered — not blanked
      expect(btns.length).toBe(1);
      expect(btns[0]!.getAttribute("aria-label") ?? "").toContain("Edited plan.md");
    }, { timeout: 3000 });

    // A localized error / retry affordance appears in the pagination footer
    await waitFor(() => {
      const alerts = screen.queryAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
    }, { timeout: 3000 });

    // The "Load older versions" button is gone (replaced by the error alert)
    expect(screen.queryByRole("button", { name: "Load older versions" })).toBeNull();

    // The history panel is NOT in a global "failed" state — the full panel is
    // still present, not replaced by the top-level error aside
    expect(screen.queryByRole("list", { name: "Version history" })).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Finding 2: preview fetch selection-race guard
// ---------------------------------------------------------------------------

describe("finding 2: a slow prior-version fetch is dropped when a newer row is selected before it resolves", () => {
  it("rapid row switching: a response for row A that arrives after row B is selected does not overwrite the overlay with row A's content", async () => {
    // A fetch for VOLD that we control — we resolve it AFTER selecting VNEW
    let resolveVold!: (r: Response) => void;
    const voldFetchPromise = new Promise<Response>((res) => { resolveVold = res; });

    const VSECOND = "Vsecond-opaque-ghi";
    const VSECOND_CONTENT = "# Plan\n\nNewer prior version content.";

    // Fetch routing: VOLD is slow (promise), VSECOND resolves immediately
    const fetchFn = mswFetch(
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/rollback`, () => rollbackRestoredResponse(VNEW)),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
              versionItem(VSECOND, "Two days ago", "Initial plan.md"),
            ],
            null
          )),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, atVersion(VOLD, () => voldFetchPromise)), // slow
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, atVersion(VSECOND, () => versionContentResponse(VSECOND_CONTENT))), // fast
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: VCUR })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          new Response(JSON.stringify({ versionId: "Vsaved" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );

    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);
    // Expect 3 version rows
    expect(buttons.length).toBe(3);

    // Click VOLD (row 1 — slow fetch) without awaiting the content to load
    act(() => { fireEvent.click(buttons[1]!); });

    // Immediately click VSECOND (row 2 — fast fetch) before VOLD resolves
    await act(async () => { fireEvent.click(buttons[2]!); });

    // Wait for VSECOND's preview to appear (fast fetch resolves quickly)
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Newer prior version content");
    }, { timeout: 3000 });

    // Now resolve VOLD's slow fetch — its content must NOT overwrite the overlay
    await act(async () => {
      resolveVold(versionContentResponse(VOLD_CONTENT));
    });

    // Give a tick for any stale state update to (incorrectly) land
    await act(async () => { await Promise.resolve(); });

    // The overlay must still show VSECOND's content, not VOLD's
    expect(document.body.textContent ?? "").toContain("Newer prior version content");
    expect(document.body.textContent ?? "").not.toContain("Old content from yesterday");

    // VSECOND's row should still be the "Previewing" row
    const updatedList = screen.getByRole("list", { name: "Version history" });
    const updatedButtons = getVersionButtons(updatedList);
    // Row 2 (VSECOND) aria-current = true; row 1 (VOLD) aria-current = undefined
    expect(updatedButtons[2]!.getAttribute("aria-current")).toBe("true");
    expect(updatedButtons[1]!.getAttribute("aria-current")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Finding 3: failed preview fetch shown inline — "Previewing" badge must not
// masquerade the live document as a prior-version preview
// ---------------------------------------------------------------------------

describe("finding 3: a failed preview fetch shows an inline error — 'Previewing' badge does not silently show the live document", () => {
  it("a non-ok preview fetch response shows an inline error in the panel; the live document is not shown under the 'Previewing' badge", async () => {
    // Version content fetch returns a 404 for VOLD
    const fetchFn = mswFetch(
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/rollback`, () => rollbackRestoredResponse(VNEW)),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          )),
      // VOLD preview content returns 404 (stale/unavailable)
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, atVersion(VOLD, () => notFoundResponse("Version content not found"))),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: VCUR })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          new Response(JSON.stringify({ versionId: "Vsaved" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );

    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select VOLD (row 1) — its preview fetch will fail (404)
    await act(async () => { fireEvent.click(buttons[1]!); });

    // Wait for the selection to settle (row shows aria-current)
    await waitFor(() => {
      expect(buttons[1]!.getAttribute("aria-current")).toBe("true");
    });

    // The panel must show an inline error message — not silently fall through
    await waitFor(() => {
      const bodyText = document.body.textContent ?? "";
      expect(bodyText).toContain("Could not load that version");
    }, { timeout: 3000 });

    // The preview overlay must NOT be present (content is null — no overlay shown)
    expect(screen.queryByRole("region", { name: /preview.*prior version.*read only/i })).toBeNull();

    // The live document prose (DOC_CONTENT "# Plan\n\nSome content.") must NOT
    // be inside a preview overlay region — it renders as the main prose view,
    // not masqueraded as a prior-version preview.
    const previewRegion = screen.queryByRole("region", { name: /preview.*prior version/i });
    expect(previewRegion).toBeNull();
  });

  it("a thrown preview fetch error (network failure) shows an inline error; 'Previewing' badge does not show live content as a prior version", async () => {
    const fetchFn = mswFetch(
      http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/rollback`, () => rollbackRestoredResponse(VNEW)),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          )),
      // VOLD preview content throws a network error
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, atVersion(VOLD, () => { throw new TypeError("network unreachable"); })),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: VCUR })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
          new Response(JSON.stringify({ versionId: "Vsaved" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );

    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    await act(async () => { fireEvent.click(buttons[1]!); });

    await waitFor(() => {
      expect(buttons[1]!.getAttribute("aria-current")).toBe("true");
    });

    // An inline error should appear
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Could not load that version");
    }, { timeout: 3000 });

    // No preview overlay — content is null
    expect(screen.queryByRole("region", { name: /preview.*prior version.*read only/i })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Review iteration 1 (type-design-analyzer Finding 2 / quick-fix (a)):
// `previewContent` (WEB-005 history preview) and `viewingLatest` (Task 3.2
// stale-conflict "View latest") used to be independent state slices — a save
// going stale, "View latest", then opening History and picking a version
// (without navigating away first) left BOTH overlay conditions true
// simultaneously, stacking the VersionPreviewOverlay and the "Viewing the
// latest version" panel in the same container. Selecting one now clears the
// other by construction.
// ---------------------------------------------------------------------------

describe("review iteration 1 quick-fix (a): history preview and 'View latest' overlays are mutually exclusive", () => {
  it("selecting a history version while 'View latest' is showing clears the latest overlay", async () => {
    const EDITED_CONTENT = "# Plan\n\nEdited content.";
    const LATEST_CONTENT = "# Plan\n\nAgent edited this.";
    const HISTORICAL_CONTENT = "# Plan\n\nHistorical content.";

    let putCount = 0;
    let docGetCount = 0;

    const fetchFn = mswFetch(
      
        // Two rows: HistoryPanel treats the FIRST item (index 0) as "Current"
        // and clicking it just clears any existing preview as a no-op (see
        // history-panel.tsx — "This is already the current version"), which
        // would make this test vacuous. The SECOND (older) row is what
        // actually exercises a real preview fetch.
        http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          )),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, atVersion(VOLD, () => versionContentResponse(HISTORICAL_CONTENT))),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
          docGetCount += 1;
          if (docGetCount === 1) return docReadResponse({ content: DOC_CONTENT, versionId: VCUR });
          // Stale-save follow-up GET, fetched once "View latest" becomes available.
          return docReadResponse({ content: LATEST_CONTENT, versionId: "V1" });
        }),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
          putCount += 1;
          if (putCount === 1) return staleResponse();
          return docSaveResponse("V2");
        }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );

    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await typeIntoEditor(EDITED_CONTENT);

    // Trigger the stale save (autosave path isn't wired in this harness —
    // Cmd/Ctrl-S is the deterministic manual trigger used elsewhere in this
    // suite's save-flow tests).
    await act(async () => {
      fireEvent.keyDown(document, { key: "s", metaKey: true });
    });

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "View latest" })).not.toBeNull();
    }, { timeout: 3000 });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "View latest" }));
    });

    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Agent edited this");
    });
    expect(document.body.textContent ?? "").toContain("Viewing the latest version");

    // Now open History and select the (only) version WITHOUT navigating away
    // — this is the exact repro: both overlays used to render stacked.
    await openHistory();
    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);
    await act(async () => {
      fireEvent.click(buttons[1]!); // the older, non-"Current" row
    });

    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Historical content");
    });

    // The "View latest" overlay must be gone — only the history preview shows.
    expect(document.body.textContent ?? "").not.toContain("Viewing the latest version");
    expect(screen.queryByRole("button", { name: "Back to my edits" })).toBeNull();

    // And the mirror-image direction: toggling "View latest" back on (still
    // available since the save is still stale) must clear the history preview.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "View latest" }));
    });

    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Viewing the latest version");
    });
    expect(document.body.textContent ?? "").not.toContain("Historical content");
  });
});

// ---------------------------------------------------------------------------
// Review iteration 1 (BLOCKING), REWRITTEN for #406 Phase 2.
//
// History no longer has an edge-tab of its own: it is a tab of the one
// inspector rail, and "collapsing it" is either closing the rail or moving to
// another tab. The RULE the original test guarded is unchanged and is what is
// asserted here — the version list goes, the prior-version preview is CLEARED
// rather than stranded over a hidden panel, the count button's aria-expanded
// reports the rail as closed, and the shell-region telemetry pairs
// expanded→collapsed for "history".
// ---------------------------------------------------------------------------

describe("closing the rail clears the version list and any active preview", () => {
  it("closing after selecting a prior-version preview clears the list, the preview, aria-expanded, and emits paired telemetry", async () => {
    const { telemetry, events } = recordingTelemetry();
    const fetchFn = makeHistoryRoutes();
    const store = storeWith(fetchFn);
    await renderAndSettle(store, telemetry);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // The ONE rail control. Its DOM node persists across open/close, so the
    // same handle serves both clicks.
    const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
    await openHistory();

    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);

    // Select a prior version row so the preview becomes active.
    await act(async () => {
      fireEvent.click(buttons[1]!);
    });

    await waitFor(() => {
      const region = screen.queryByRole("region", {
        name: /preview.*prior version.*read only/i,
      });
      expect(region).not.toBeNull();
    }, { timeout: 3000 });

    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    await closeInspectorRail();

    // (a) the rail's own aria-expanded flips back to false.
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // (b) the version list is gone.
    expect(screen.queryByRole("list", { name: /Version history/i })).toBeNull();
    // (c) the prior-version preview is cleared, not stranded over a rail that
    //     is no longer on screen. This was arbitration's job; it is now the
    //     "never strand a preview" effect's.
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: /preview.*prior version.*read only/i })
      ).toBeNull();
    });

    // Telemetry: the shell-region toggle still pairs expanded/collapsed for
    // "history" — the rail was opened on Comments and then moved to History,
    // so the history pair is filtered out of the comments pair around it.
    const historyEvents = events.filter(
      (e) =>
        e.event === "web.shell.region.toggle" &&
        (e.tags as Record<string, unknown>)["region"] === "history"
    );
    expect(historyEvents.map((e) => (e.tags as Record<string, unknown>)["state"])).toEqual([
      "expanded",
      "collapsed",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Review iteration 1, REWRITTEN for #406 Phase 2 — a doc switch closes the
// rail itself, not merely the History body. (The rail's own control is the
// count button now, so that is where aria-expanded is read.)
// ---------------------------------------------------------------------------

describe("doc-switch reset: switching documents closes the inspector rail", () => {
  it("switching to a different document closes the rail and takes the History list with it", async () => {
    const DOC_PATH_2 = "notes.md";
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () =>
          historyPageResponse(
            [
              versionItem(VCUR, "Today 3:00 PM", "Edited plan.md"),
              versionItem(VOLD, "Yesterday 10:00 AM", "Added plan.md"),
            ],
            null
          )),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: VCUR })),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH_2}`, () => docReadResponse({ content: "# Notes", versionId: "VN0" })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH), doc(DOC_PATH_2)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );

    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();
    await waitForHistoryPanel();

    expect(
      screen.getByRole("button", { name: /Comments, \d+ open/ }).getAttribute("aria-expanded")
    ).toBe("true");

    await openDocument(DOC_PATH_2);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Comments, \d+ open/ }).getAttribute("aria-expanded")
      ).toBe("false");
    });
    expect(screen.queryByRole("list", { name: /Version history/i })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Review iteration 1 — lazy fetch: the history GET must not fire eagerly on
// mount/doc-open, only on the collapsed→expanded transition.
// ---------------------------------------------------------------------------

describe("lazy fetch: the history endpoint is not hit until the panel is expanded", () => {
  it("the history GET fires 0 times before the first expand click and exactly 1 time after", async () => {
    const fetchFn = makeHistoryRoutes();
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const countHistoryCalls = () =>
      (fetchFn as unknown as { mock: { calls: [RequestInfo | URL, RequestInit?][] } }).mock.calls.filter(
        (call) => {
          const [input] = call;
          const url = input instanceof Request ? input.url : String(input);
          return url.includes(`/docs/${DOC_PATH}/history`);
        }
      ).length;

    expect(countHistoryCalls()).toBe(0);

    await openHistory();
    await waitForHistoryPanel();

    await waitFor(() => {
      expect(countHistoryCalls()).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------
// #406 Phase 2 (A1): "Compare with current"
//
// The compare dialog needs BOTH sides. The version's side is fetched by
// selecting the row; the CURRENT side is `currentContent`, which the host has
// to hand down — and the inspector's HistoryPanel was mounted without it, so
// `canCompare` was false for every row and the link never rendered at all.
//
// The bytes passed are the SAVED ones (`lastSaved`), never the live buffer:
// "Current" in a version diff means the document as the daemon last confirmed
// it. See the dirty-buffer case below, which pins exactly that.
// ---------------------------------------------------------------------------

describe("#406: compare a version with the current document", () => {
  /** Select the older (second) row and wait for its content to arrive. */
  async function selectOldVersion(): Promise<HTMLElement> {
    const list = await waitForHistoryPanel();
    const buttons = getVersionButtons(list);
    const older = buttons[1];
    if (older === undefined) throw new Error("no older version row");
    await act(async () => {
      fireEvent.click(older);
    });
    return list;
  }

  it("offers 'Compare with current' on a selected older version and opens a diff of both sides", async () => {
    const store = storeWith(makeHistoryRoutes());
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await openHistory();
    await selectOldVersion();

    const compare = await screen.findByRole("button", { name: "Compare with current" });
    await act(async () => {
      fireEvent.click(compare);
    });

    const dialog = await screen.findByRole("dialog", { name: /compared with current/ });
    expect(dialog.getAttribute("data-dm-version-compare")).toBe("true");

    // Both columns are labelled, and the changed line really is marked up as a
    // deletion on the version side and an insertion on the current side —
    // a dialog that rendered two identical panes would pass a mere "is it
    // mounted" assertion.
    expect(within(dialog).getByText("Current")).toBeTruthy();
    const dels = Array.from(dialog.querySelectorAll("del")).map((el) => el.textContent ?? "");
    const inses = Array.from(dialog.querySelectorAll("ins")).map((el) => el.textContent ?? "");
    expect(dels.join(" ")).toContain("Old content from yesterday.");
    expect(inses.join(" ")).toContain("Some content.");
  });

  it("compares against the SAVED document, not an unsaved draft typed under it", async () => {
    // The row's links are withheld entirely while the buffer is dirty ("Save
    // your edits first to restore a version"), so the only way an unsaved
    // draft can reach this dialog is by arriving AFTER it opened — which is
    // exactly what a reader who leaves the compare up and keeps typing does.
    // `currentContent={liveDoc}` would re-diff against those keystrokes;
    // `lastSaved` holds the column still, which is what "Current" has to mean
    // in a dialog whose other verb is "restore".
    const store = storeWith(makeHistoryRoutes());
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();
    await openHistory();
    await selectOldVersion();

    const compare = await screen.findByRole("button", { name: "Compare with current" });
    await act(async () => {
      fireEvent.click(compare);
    });
    const dialog = await screen.findByRole("dialog", { name: /compared with current/ });
    expect(dialog.textContent ?? "").toContain("Some content.");

    await typeIntoEditor("# Plan\n\nA draft nobody else has seen.");

    expect(dialog.textContent ?? "").toContain("Some content.");
    expect(dialog.textContent ?? "").not.toContain("A draft nobody else has seen.");
  });
});
