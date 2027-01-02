// @vitest-environment jsdom
//
// Component integration tests for WEB-004: edit + save in the document view.
// Scenarios mirror the spec acceptance criteria: happy path, 413 oversized,
// local-first, no-op/empty saves, transport failure, 400, Cmd/Ctrl-S
// shortcut, a11y/privacy invariants, doc-switch mid-save.
//
// Test structure mirrors document-view.test.tsx:
//   renderAndSettle → pickWorkspace → openDocument → interact → assert.
// mswFetch declares GET and PUT handlers on the same document URL.
//
// Stage A (editor rebuild, Task 3.1): the rich/code "Code surface" textarea
// retired along with the surface split — CM6 IS the edit surface, so "typing"
// is simulated per SPIKE-ER-01 by dispatching changes directly against the
// live `EditorView` (see test/cm-test-utils.ts) rather than driving a
// textarea. "Cmd/Ctrl-S does NOT trigger save in view mode" retired: there is
// no more distinct "view mode" for an editable doc now that CM6 is always the
// edit surface once loaded.
//
// Task 3.2: the 412-precondition-failed scenarios (the "412 stale base"
// describe block, "stale-on-stale", "primary save path disabled while
// stale", and "412 stale follow-up GET failure") are wired to the
// conflict-reconcile UI in document-view.tsx (the "View latest" / "Back to my
// edits" / "Save my version" / "Retry" banner) and no longer skipped.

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
import { classifyError } from "@draftmesh/contracts";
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
  docSaveResponse,
  staleResponse,
  payloadTooLargeResponse,
  serverErrorResponse,
  badRequestResponse,
  baseRequiredResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import type { Node as PMNode } from "@tiptap/pm/model";
import { undo } from "@codemirror/commands";
import { getCmView } from "./cm-test-utils";
import { getDocString, getPmEditor, findDocSurface } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Polyfill the minimum needed to mount
// (same polyfills as document-view-edit-mode.test.tsx) — needed only by the
// STORY-008 edit-mode 412 scenario added at the end of this file.
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: function* () {},
  }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

// ---------------------------------------------------------------------------
// Fixed workspace + document used across all tests
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSSAVE000000000000000AA", path: "/Users/maya/docs" });
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nSome initial content.";
const DOC_VERSION_V0 = "V0";
const EDITED_CONTENT = "# Plan\n\nEdited content.";

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-12T10:00:00.000Z" };
}

// ---------------------------------------------------------------------------
// Build a store over a routed fetch
// ---------------------------------------------------------------------------

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

/** Method-aware routes (GET + PUT share the same doc URL). */
function makeMethodRoutes(
  docPath: string,
  getHandler: () => Response | Promise<Response>,
  putHandler: () => Response | Promise<Response>,
  extraHandlers: RequestHandler[] = []
): ReturnType<typeof mswFetch> {
  return mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${docPath}`, getHandler),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${docPath}`, putHandler),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(docPath)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse()),
    ...extraHandlers,
  );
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

/** Select the workspace in the Workspaces listbox (new single-select UX). */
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

/** Click the leaf treeitem for the given workspace-relative path (WEB-007). */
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

/** Wait for the CM6 editor to mount for the currently-open document. */
async function waitForEditor(): Promise<void> {
  await findDocSurface();
}

/** Replace the whole CM6 buffer (SPIKE-ER-01: imperative dispatch stands in
 *  for typing under jsdom — see test/cm-test-utils.ts). #1461 U5.2: the CM6
 *  buffer is the live surface only in Code — Read, Suggest and Edit are the
 *  ProseMirror view, and nothing mirrors the hidden buffer into it any more —
 *  so this types in Code, switching there first (the save path under test is
 *  the same in every mode). */
async function typeIntoEditor(value: string): Promise<void> {
  if (document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator") !== "code") {
    // Synchronous (fireEvent runs in act), so it also holds under fake timers.
    clickViewSource();
    expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe("code");
  }
  const view = getCmView();
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  });
}

/** The live CM6 buffer's current text — the CM6 equivalent of reading a
 *  textarea's `.value`. */
function editorContent(): string {
  return getCmView().state.doc.toString();
}

/**
 * WEB-020a: the manual Save button is gone — auto-save is the sole persist
 * path, and Cmd/Ctrl-S is the "save now" accelerator that forces an
 * immediate flush+save on the SAME triggerSave("manual") path the old Save
 * button used. Dispatching the shortcut is therefore a drop-in replacement
 * for clicking the old button: same PUT/413/transport-failure behavior,
 * same "no-op when clean" guarantee.
 */
async function clickSave(): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(document, { key: "s", metaKey: true });
  });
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

// ---------------------------------------------------------------------------
// afterEach
// ---------------------------------------------------------------------------

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Scenario 1: Happy path — edit + save advances version, dirty → saving → saved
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

describe("scenario: edit + save advances version, dirty → saving → saved", () => {
  it("PUT carries baseVersionId, version advances, status chip shows Saved", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    let capturedBody: unknown = null;
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        return new Response(JSON.stringify({ versionId: "V1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    );

    // Wrap to capture PUT body
    const originalFn = fetchFn;
    const spyFetch = vi.fn<typeof fetch>(async (input, init) => {
      const method = (
        (input instanceof Request ? input.method : (init as RequestInit | undefined)?.method) ?? "GET"
      ).toUpperCase();
      if (method === "PUT") {
        const body = input instanceof Request ? await input.clone().text() : (init as RequestInit | undefined)?.body;
        try {
          capturedBody = JSON.parse(typeof body === "string" ? body : "{}");
        } catch {
          capturedBody = body;
        }
      }
      return originalFn(input, init);
    });

    const store = storeWith(spyFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();

    await typeIntoEditor(EDITED_CONTENT);

    // Status chip should show "Edited"
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Edited"))).toBe(true);
    });

    // Save now (Cmd/Ctrl-S)
    await clickSave();

    // Status chip transitions to "Saved"
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);
    });

    // No error surface
    expect(screen.queryByRole("alert")).toBeNull();

    // PUT body carried correct baseVersionId
    expect(capturedBody).toMatchObject({ content: EDITED_CONTENT, baseVersionId: DOC_VERSION_V0 });

    assertNoToken();
    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Scenario 2 (412 stale base) — Task 3.2 owns the conflict-reconcile UI.
// ---------------------------------------------------------------------------

describe("scenario: 412 stale base — buffer preserved, non-blocking banner, reconcile", () => {
  it("renders 412 envelope message verbatim in a non-blocking status banner", async () => {
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => staleResponse()
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // Banner with the verbatim 412 message appears
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(
        statuses.some((s) =>
          s.textContent?.includes("This document changed since you loaded it")
        )
      ).toBe(true);
    });

    // "Your edits are kept" copy is present
    expect(screen.getByText(/Your edits are kept/i)).toBeTruthy();

    // Banner is a role="status" (non-blocking), not role="alert"
    const banner = screen
      .getAllByRole("status")
      .find((s) => s.textContent?.includes("This document changed since you loaded it"));
    expect(banner).toBeDefined();
    expect(banner!.getAttribute("role")).toBe("status");

    // The editor is still mounted (buffer accessible)
    await waitForEditor();

    expectNoTokenAndNoGitInDom();
  });

  it("edited buffer is unchanged after 412", async () => {
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => staleResponse()
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // Wait for 412 banner
    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) =>
          s.textContent?.includes("This document changed since you loaded it")
        )
      ).toBe(true);
    });

    // Buffer is still the edited content — never discarded on a conflict.
    expect(editorContent()).toBe(EDITED_CONTENT);
  });

  it("View latest shows reloaded content; Save my version re-saves against new base", async () => {
    const LATEST_CONTENT = "# Plan\n\nAgent edited this.";
    const LATEST_VERSION = "V1";

    let putCount = 0;
    let getCount = 0;
    const capturedPuts: Array<{ baseVersionId: string }> = [];

    const customFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 });
        }
        // Reload after 412
        return docReadResponse({ content: LATEST_CONTENT, versionId: LATEST_VERSION });
      }),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        putCount += 1;
        if (putCount === 1) return staleResponse();
        // "Save my version" — capture the body
        return docSaveResponse("V2");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );

    // Capture PUT bodies for the second save
    const spyFetch = vi.fn<typeof fetch>(async (input, init) => {
      const req = input instanceof Request ? input : null;
      const method = (
        (req ? req.method : (init as RequestInit | undefined)?.method) ?? "GET"
      ).toUpperCase();
      if (method === "PUT") {
        const bodyText = req ? await req.clone().text() : String((init as RequestInit | undefined)?.body ?? "");
        try {
          capturedPuts.push(JSON.parse(bodyText) as { baseVersionId: string });
        } catch {
          // ignore
        }
      }
      return customFetch(input, init);
    });

    const store = storeWith(spyFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // Wait for stale banner and View latest button
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "View latest" })).not.toBeNull();
    }, { timeout: 3000 });

    // Click "View latest"
    const viewLatestBtn = screen.getByRole("button", { name: "View latest" });
    await act(async () => {
      fireEvent.click(viewLatestBtn);
    });

    // Latest content is visible (read-only overlay) — the edit buffer is untouched.
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Agent edited this");
    });
    expect(editorContent()).toBe(EDITED_CONTENT);

    // Toggle back to my edits
    const backToEditsBtn = screen.getByRole("button", { name: "Back to my edits" });
    await act(async () => {
      fireEvent.click(backToEditsBtn);
    });

    // Click "Save my version"
    const saveMyVersionBtn = screen.getByRole("button", { name: "Save my version" });
    await act(async () => {
      fireEvent.click(saveMyVersionBtn);
    });

    // The second PUT should use the new base (V1)
    await waitFor(() => {
      expect(capturedPuts.length).toBeGreaterThanOrEqual(2);
    });
    const secondPut = capturedPuts[1];
    expect(secondPut?.baseVersionId).toBe(LATEST_VERSION);

    expectNoTokenAndNoGitInDom();
  });

  it("no save was sent over V1 before explicit reconcile", async () => {
    let putCount = 0;

    const customFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        putCount += 1;
        return staleResponse();
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );
    const store = storeWith(customFetch);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // Wait for banner
    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) =>
          s.textContent?.includes("This document changed since you loaded it")
        )
      ).toBe(true);
    });

    // Only one PUT was issued (the V0 attempt) — no auto-overwrite of V1
    expect(putCount).toBe(1);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: 413 payload_too_large — buffer stays dirty, message shown
// ---------------------------------------------------------------------------

describe("scenario: 413 payload_too_large — buffer dirty, named limit shown", () => {
  it("limit message shown, buffer stays dirty, no version advance", async () => {
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => payloadTooLargeResponse(5)
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // Wait for the failure banner
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Document exceeds the size limit (5 MB)");
    });

    // Status chip should not show "Saved"
    const statuses = screen.getAllByRole("status");
    expect(statuses.every((s) => !s.textContent?.includes("Saved"))).toBe(true);

    // Buffer still present with the edited content
    expect(editorContent()).toBe(EDITED_CONTENT);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Scenario 4: Local-first — save succeeds with no account / sync off
// ---------------------------------------------------------------------------

describe("scenario: save succeeds with no account / sync off (local-first)", () => {
  it("200 with new version, no sign-in screen, no network dependency in save path", async () => {
    // WS is already sync-off by default (syncEnabled: false, state: "local_only")
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse("V1")
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // Saved successfully
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);
    });

    // Local-first: the save path never depends on or redirects to sign-in. The
    // header offers an optional 'Sign in' affordance in local mode (WEB-015 AC#1),
    // but no sign-in SCREEN/form blocks the save — the credential form is not open.
    expect(screen.queryByLabelText(/credential/i)).toBeNull();

    // No error surface
    expect(screen.queryByRole("alert")).toBeNull();

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Scenario 5a: No-op save — same version returned, clean saved state
// ---------------------------------------------------------------------------

describe("scenario: no-op save — unchanged content lands saved with same version", () => {
  it("200 with same versionId, status shows Saved, no spurious version", async () => {
    // Save without editing: send unchanged content (same bytes), daemon returns same V0.
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse(DOC_VERSION_V0) // same version — idempotent no-op
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();

    // Modify and revert to trigger dirty, then revert
    await typeIntoEditor(DOC_CONTENT + " ");
    await typeIntoEditor(DOC_CONTENT);

    // At this point buffer === DOC_CONTENT === lastSaved. Type a real change
    // and save to exercise the path (server returns same versionId regardless).
    await typeIntoEditor(DOC_CONTENT + " extra");

    await clickSave();

    // Should show Saved
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);
    });

    // No error surface
    expect(screen.queryByRole("alert")).toBeNull();

    expectNoTokenAndNoGitInDom();
  });

  it("saving empty content is a normal save", async () => {
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse("V1")
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(""); // clear the buffer — empty content

    await clickSave();

    // Saved successfully
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);
    });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Edge: transport failure — buffer stays dirty, retry offered
// ---------------------------------------------------------------------------

describe("edge: transport failure — buffer dirty, retry offered", () => {
  it("failed transport keeps buffer dirty and offers retry", async () => {
    let callCount = 0;
    const customFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, async () => {
        callCount += 1;
        if (callCount === 1) throw new TypeError("network failure");
        return docSaveResponse("V1");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );
    const store = storeWith(customFetch);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // Failure banner appears
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Can't reach DraftMesh right now");
    });

    // Buffer still intact
    expect(editorContent()).toBe(EDITED_CONTENT);

    // "Try again" button present
    const tryAgainBtn = screen.getByRole("button", { name: "Try again" });
    expect(tryAgainBtn).toBeTruthy();

    // Click Try again → should save successfully
    await act(async () => {
      fireEvent.click(tryAgainBtn);
    });

    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);
    });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Edge: 400 — surfaced non-destructively with edits preserved
// ---------------------------------------------------------------------------

describe("edge: 400 bad_request — honest failure, edits preserved (FG-002)", () => {
  it("400 bad_request shows an honest failure — no 'Saved', no retry, no 'saved locally' lie", async () => {
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => badRequestResponse()
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // Honest failure banner appears with the contracts-supplied message.
    await waitFor(() => {
      expect(document.body.textContent ?? "").toMatch(/weren't saved/i);
    });

    // FG-002: the failure must NEVER claim the work was saved, and must never
    // show a success affordance.
    expect((document.body.textContent ?? "").toLowerCase()).not.toContain("saved locally");
    const statuses = screen.queryAllByRole("status");
    expect(statuses.every((s) => !s.textContent?.includes("Saved"))).toBe(true);

    // Buffer intact (honest in-memory retain).
    expect(editorContent()).toBe(EDITED_CONTENT);

    // No retry affordance — bad_request is a permanent contract violation
    // (retryable: false), so an agent obeying the contract won't retry-loop.
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

    expectNoTokenAndNoGitInDom();
  });

  it("400 base_required shows an honest failure with re-pull guidance, edits preserved", async () => {
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => baseRequiredResponse()
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    await waitFor(() => {
      // #1334's shared base_required copy: re-pull guidance names the latest version.
      expect(document.body.textContent ?? "").toMatch(/Read the latest version/i);
    });
    expect((document.body.textContent ?? "").toLowerCase()).not.toContain("saved locally");
    const statuses = screen.queryAllByRole("status");
    expect(statuses.every((s) => !s.textContent?.includes("Saved"))).toBe(true);

    expect(editorContent()).toBe(EDITED_CONTENT);

    // Non-retryable: no blind "Try again".
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Edge: Cmd/Ctrl-S — triggers save and prevents default
// ---------------------------------------------------------------------------

describe("edge: Cmd/Ctrl-S shortcut", () => {
  it("Cmd/Ctrl-S triggers save and prevents default in edit mode", async () => {
    let putCalled = false;
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCalled = true;
        return docSaveResponse("V1");
      }
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);

    // Fire Cmd+S
    let prevented = false;
    const kbEvent = new KeyboardEvent("keydown", {
      key: "s",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(kbEvent, "preventDefault", {
      value: () => {
        prevented = true;
      },
      writable: true,
    });

    await act(async () => {
      document.dispatchEvent(kbEvent);
    });

    // preventDefault was called
    expect(prevented).toBe(true);

    // A PUT was issued
    await waitFor(() => {
      expect(putCalled).toBe(true);
    });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// A11y / Privacy (412 banner) — Task 3.2 owns the conflict-reconcile UI.
// ---------------------------------------------------------------------------

describe("a11y/privacy: no token and no git vocabulary in DOM", () => {
  it("no token and no git vocabulary in DOM after 412 banner is shown", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => staleResponse()
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // Wait for banner
    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) =>
          s.textContent?.includes("This document changed since you loaded it")
        )
      ).toBe(true);
    });

    // Banner must say "version" / "changed" — never git vocabulary
    expectNoTokenAndNoGitInDom();

    // The message says "changed" or "version" — not git terms
    expect(document.body.textContent ?? "").toContain("changed since you loaded it");

    // The persistent status indicator reads the enumerated conflict
    // vocabulary only — never "Catching up…" (retired) and never git terms.
    expect(
      screen.getAllByRole("status").some((s) => s.textContent?.includes("Conflict"))
    ).toBe(true);

    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Binding-invariant: edits typed during in-flight save remain dirty after 200
// ---------------------------------------------------------------------------

describe("binding-invariant: edits typed during in-flight save remain dirty after 200", () => {
  it("keystrokes typed while PUT is in-flight are dirty after the 200 resolves", async () => {
    // Scenario (the 'silent data loss' bug, now fixed):
    // 1. User edits to "abc" and saves (Cmd-S) → PUT("abc") in-flight.
    // 2. While PUT is in-flight, user types one more char → buffer="abcd".
    // 3. PUT resolves 200 (only "abc" was persisted).
    // Bug: old code set lastSaved=buffer("abcd") → dirty=false → Saved shown.
    // Fix: store echoes buffer="abc" in saved state → lastSaved="abc" → dirty=true.

    let resolvePut!: (r: Response) => void;
    const putPromise = new Promise<Response>((resolve) => {
      resolvePut = resolve;
    });
    // The first PUT is held open (in-flight) via putPromise, resolved manually
    // below. Any FOLLOW-UP PUT (fired by the second Cmd-S at the end of this
    // test, proving save is not blocked for the dirty "d") gets a fresh
    // Response — reusing putPromise's already-consumed Response body a second
    // time would throw.
    let putCallCount = 0;
    const customFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, async () => {
        putCallCount += 1;
        if (putCallCount === 1) return putPromise;
        return docSaveResponse("V2");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );
    const store = storeWith(customFetch);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();

    // Step 1: type initial content and save now (Cmd/Ctrl-S).
    await typeIntoEditor("abc");

    act(() => {
      fireEvent.keyDown(document, { key: "s", metaKey: true });
    });

    // Verify save is in-flight.
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Saving"))).toBe(true);
    });

    // Step 2: type an extra character while the PUT is still in-flight.
    // The editor must stay editable (never frozen during save).
    await typeIntoEditor("abcd");

    // Step 3: resolve the PUT — daemon only persisted "abc".
    act(() => {
      resolvePut(docSaveResponse("V1"));
    });

    // Wait for the save to settle.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // The status chip must NOT show "Saved" for "abcd" — only "abc" was persisted.
    // The "d" should still be dirty (Edited).
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      // Must NOT be "Saved" (that would be the bug)
      expect(statuses.every((s) => !s.textContent?.includes("Saved") || s.textContent?.includes("Unsaved"))).toBe(true);
      // Must show "Edited" because "d" was never PUT
      expect(statuses.some((s) => s.textContent?.includes("Edited"))).toBe(true);
    });

    // The buffer still has "abcd" — edits never discarded.
    expect(editorContent()).toBe("abcd");

    // Save must still be available for the dirty "d" (not blocked): a further
    // Cmd-S actually completes and clears the "Edited" status.
    act(() => {
      fireEvent.keyDown(document, { key: "s", metaKey: true });
    });
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(
        statuses.some((s) => s.textContent?.includes("Saved") && !s.textContent?.includes("Unsaved"))
      ).toBe(true);
    });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Bug fix: stale-on-stale (412-specific) — Task 3.2.
// ---------------------------------------------------------------------------

describe("bug fix: stale-on-stale — second 412 refetches latest, does not loop", () => {
  it("a second 412 on 'Save my version' fetches the new latest and unblocks save", async () => {
    // Scenario: V0 save → 412, latest=V1 fetched. "Save my version" at V1 → 412 again
    // (doc advanced to V2 by another tab). The UI must clear the stale latest snapshot
    // when the second save starts so the reload effect re-fetches V2. Without the fix,
    // `latest !== null` (still V1) prevents re-fetch and "Save my version" loops on 412.

    let putCount = 0;
    let getCount = 0;
    const capturedPutBases: string[] = [];

    const innerFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 });
        }
        if (getCount === 2) {
          // Reload after first 412: return V1
          return docReadResponse({ content: "# Plan\n\nV1 content.", versionId: "V1" });
        }
        // Reload after second 412: return V2
        return docReadResponse({ content: "# Plan\n\nV2 content.", versionId: "V2" });
      }),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        putCount += 1;
        if (putCount <= 2) return staleResponse();
        return docSaveResponse("V3");
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );

    // Wrap with a spy to capture PUT body (the handlers here never read the request body).
    const spyFetch = vi.fn<typeof fetch>(async (input, init) => {
      const req = input instanceof Request ? input : null;
      const method = ((req?.method ?? (init as RequestInit | undefined)?.method) ?? "GET").toUpperCase();
      if (method === "PUT") {
        const bodyText = req
          ? await req.clone().text()
          : String((init as RequestInit | undefined)?.body ?? "");
        try {
          const parsed = JSON.parse(bodyText) as { baseVersionId?: string };
          capturedPutBases.push(parsed.baseVersionId ?? "");
        } catch {
          capturedPutBases.push("");
        }
      }
      return innerFetch(input, init);
    });

    const store = storeWith(spyFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave(); // PUT at V0 → 412

    // Wait for first stale banner and "Save my version" button (latest=V1 fetched).
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Save my version" })).not.toBeNull();
    }, { timeout: 3000 });

    // Click "Save my version" at V1 → 412 again.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save my version" }));
    });

    // Second stale banner must appear — with a fresh "Save my version" after re-fetch.
    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) =>
          s.textContent?.includes("This document changed since you loaded it")
        )
      ).toBe(true);
    });

    // Wait for the new latest (V2) to be fetched and "Save my version" to reappear.
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Save my version" })).not.toBeNull();
    }, { timeout: 3000 });

    // Click "Save my version" at V2 → 200.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save my version" }));
    });

    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);
    }, { timeout: 3000 });

    // Verify the PUT bases progressed correctly: V0, V1, V2 (never repeated V1 twice).
    expect(capturedPutBases[0]).toBe("V0");
    expect(capturedPutBases[1]).toBe("V1");
    expect(capturedPutBases[2]).toBe("V2");

    // Buffer preserved throughout.
    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Bug fix: primary save path disabled while stale (412-specific) — Task 3.2.
// ---------------------------------------------------------------------------

describe("bug fix: primary save path disabled in stale state, only 'Save my version' fires", () => {
  it("status indicator reads 'Conflict' when stale; Cmd-S does not fire a PUT over the stale base", async () => {
    let putCount = 0;

    const customFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        putCount += 1;
        return staleResponse();
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );

    const store = storeWith(customFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave(); // → 412

    // Wait for stale banner.
    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) =>
          s.textContent?.includes("This document changed since you loaded it")
        )
      ).toBe(true);
    });

    // The persistent status indicator reads the enumerated conflict
    // vocabulary — "Conflict" — never "Catching up…" and never "Saved".
    const statuses = screen.getAllByRole("status");
    expect(statuses.some((s) => s.textContent?.includes("Conflict"))).toBe(true);
    expect(statuses.every((s) => s.textContent?.trim() !== "Saved")).toBe(true);

    // Record PUT count before attempting Cmd-S (should be 1 from the initial save).
    const putCountBefore = putCount;

    // Attempt Cmd-S anyway — the primary save path is disabled while stale;
    // only the explicit "Save my version" reconcile action may re-PUT.
    await clickSave();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // No additional PUT fired.
    expect(putCount).toBe(putCountBefore);

    expectNoTokenAndNoGitInDom();
  });

  it("Cmd/Ctrl-S does not fire a PUT while stale", async () => {
    let putCount = 0;

    const customFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        putCount += 1;
        return staleResponse();
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );

    const store = storeWith(customFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave(); // → 412

    // Wait for stale banner.
    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) =>
          s.textContent?.includes("This document changed since you loaded it")
        )
      ).toBe(true);
    });

    const putCountBefore = putCount;

    // Fire Cmd+S — should NOT trigger a PUT in stale state.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // No additional PUT fired.
    expect(putCount).toBe(putCountBefore);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Doc-switch mid-save — stale save response doesn't bleed onto new doc
// ---------------------------------------------------------------------------

describe("edge: doc-switch mid-save — stale save response dropped", () => {
  it("switching docs mid-save drops the stale save response, no bleed", async () => {
    // Two documents in the workspace
    const DOC_PATH_2 = "notes.md";

    let resolvePut!: (r: Response) => void;
    const putPromise = new Promise<Response>((resolve) => {
      resolvePut = resolve;
    });

    const customFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 })),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, async () => putPromise),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH_2}`, () => docReadResponse({ content: "# Notes", versionId: "VN0" })),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
        docsPageResponse([doc(DOC_PATH), doc(DOC_PATH_2)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );
    const store = storeWith(customFetch);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);

    // Start save (don't await — it's in-flight)
    act(() => {
      fireEvent.keyDown(document, { key: "s", metaKey: true });
    });

    // Verify save is in-flight (saving status)
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Saving"))).toBe(true);
    });

    // Switch documents via the tree (onOpenDoc resets docSaveStore).
    await openDocument(DOC_PATH_2);

    // Wait for the second doc to load. [data-dm-doc-bar] is rendered in the
    // "loaded" branch regardless of the leaving doc's dirty-buffer state.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    // Now resolve the first PUT (which was in-flight when we switched)
    act(() => {
      resolvePut(docSaveResponse("V1"));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    // The new doc must not show "Saved" or "Stale" banners from the old save.
    // The reset() call on back-nav bumped the generation so the late response
    // is dropped silently by the store.
    const statuses = screen.getAllByRole("status");
    expect(
      statuses.every(
        (s) =>
          !s.textContent?.includes("Saved") &&
          !s.textContent?.includes("This document changed since you loaded it")
      )
    ).toBe(true);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Bug-fix: 412 stale reload failure shows retry affordance — Task 3.2.
// ---------------------------------------------------------------------------

describe("bug-fix: 412 stale follow-up GET failure shows retry button", () => {
  it("when the follow-up GET after a 412 returns non-2xx, a Retry button appears in the stale banner", async () => {
    let getCount = 0;

    const customFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        getCount++;
        if (getCount === 1) {
          // Initial load succeeds.
          return docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 });
        }
        // Follow-up GET after 412 returns 500.
        return serverErrorResponse();
      }),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => staleResponse()),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );

    const store = storeWith(customFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // 412 stale banner appears.
    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) =>
          s.textContent?.includes("This document changed since you loaded it")
        )
      ).toBe(true);
    });

    // "View latest" should NOT appear (GET failed).
    // "Retry" button SHOULD appear (follow-up GET failed).
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "View latest" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeNull();
    }, { timeout: 3000 });

    // Error copy is visible.
    expect(document.body.textContent ?? "").toContain("Couldn't load the latest version");

    // Buffer is still the edited content (edits never discarded).
    expect(editorContent()).toBe(EDITED_CONTENT);

    expectNoTokenAndNoGitInDom();
  });

  it("Retry button re-triggers the follow-up GET; on success 'View latest' appears", async () => {
    let getCount = 0;
    const LATEST_CONTENT = "# Plan\n\nNewer version.";

    const customFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        getCount++;
        if (getCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 });
        }
        if (getCount === 2) {
          // First follow-up GET fails (triggers latestLoadFailed).
          return serverErrorResponse();
        }
        // Retry GET succeeds.
        return docReadResponse({ content: LATEST_CONTENT, versionId: "V1" });
      }),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => staleResponse()),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );

    const store = storeWith(customFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();

    // Wait for the Retry button to appear (first follow-up GET failed).
    const retryBtn = await waitFor(() => {
      const btn = screen.queryByRole("button", { name: "Retry" });
      if (!btn) throw new Error("Retry button not rendered");
      return btn;
    }, { timeout: 3000 });

    // Click Retry — the follow-up GET succeeds this time.
    await act(async () => { fireEvent.click(retryBtn); });

    // "View latest" should now appear.
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "View latest" })).not.toBeNull();
    }, { timeout: 3000 });

    // The "Retry" button should be gone now that we have the latest.
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Editability slice: net-zero/idempotency + single-fire Cmd-S
// ---------------------------------------------------------------------------
//
// These tests cover the CM6 buffer's editability guarantees (WEB-004 / WEB-010):
//   (a) An edit that nets to the original value (change then revert) leaves
//       dirty=false, so the status indicator never shows "Edited"
//       and no PUT is fired.
//   (b) Pressing Cmd/Ctrl-S after a real edit fires EXACTLY ONE PUT (no double-fire).

describe("editability slice: net-zero idempotency", () => {
  it("an edit that reverts to original leaves dirty=false and fires no PUT", async () => {
    let putCount = 0;
    const innerFetch = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        return docSaveResponse(DOC_VERSION_V0); // same version — idempotent no-op
      }
    );

    let capturedPutBody: string | null = null;
    const spyFetch = vi.fn<typeof fetch>(async (input, init) => {
      const req = input instanceof Request ? input : null;
      const method = (
        (req?.method ?? (init as RequestInit | undefined)?.method) ?? "GET"
      ).toUpperCase();
      if (method === "PUT") {
        const bodyText = req
          ? await req.clone().text()
          : String((init as RequestInit | undefined)?.body ?? "");
        capturedPutBody = bodyText;
      }
      return innerFetch(input, init);
    });

    const store = storeWith(spyFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();

    // Change to a different value (dirty=true), then revert to the EXACT
    // original bytes (dirty flag cleared by the net-zero check).
    await typeIntoEditor(EDITED_CONTENT);
    await typeIntoEditor(DOC_CONTENT);

    // The buffer is now byte-identical to the opened content — not dirty. The
    // persistent status indicator must NOT show "Edited".
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.every((s) => !s.textContent?.includes("Edited"))).toBe(true);
    });

    // Attempt Cmd-S anyway — it should be a no-op (nothing dirty to save).
    await act(async () => {
      fireEvent.keyDown(document, { key: "s", metaKey: true });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // No PUT was fired — the clean buffer blocked the network call.
    expect(putCount).toBe(0);
    expect(capturedPutBody).toBeNull();

    // The dirty status chip is NOT shown (no "Edited" text).
    const statuses = screen.getAllByRole("status");
    expect(statuses.every((s) => !s.textContent?.includes("Edited"))).toBe(true);

    expectNoTokenAndNoGitInDom();
  });
});

describe("editability slice: single-fire PUT on Cmd/Ctrl-S", () => {
  it("Cmd/Ctrl-S after a real edit fires exactly one PUT, not zero and not two", async () => {
    let putCount = 0;
    const innerFetch = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        return docSaveResponse("V1");
      }
    );

    const spyFetch = vi.fn<typeof fetch>(async (input, init) => {
      return innerFetch(input, init);
    });

    const store = storeWith(spyFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await waitForEditor();

    // Make a real edit so the buffer is dirty.
    await typeIntoEditor(EDITED_CONTENT);

    // Verify dirty before the shortcut fires.
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Edited"))).toBe(true);
    });

    // Fire Cmd+S (the document-level keydown handler in document-view.tsx).
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });

    // Wait for the save to complete (status transitions to Saved).
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);
    });

    // EXACTLY ONE PUT was issued — not zero (edit was real) and not two (no double-fire).
    expect(putCount).toBe(1);

    // Fire Cmd+S a second time — now the buffer is clean (saved), so no additional PUT.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Still exactly one PUT total — the second Cmd+S is a no-op (not dirty).
    expect(putCount).toBe(1);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// STORY-008: 412 stale originating from an edit-mode PM save renders the SAME
// overlay code-view saves get — no separate conflict UI for PM. Mirrors
// "View latest shows reloaded content" above, but the edit that trips the
// 412 is typed into the live PM editor rather than dispatched into CM6
// directly; it reaches the daemon exclusively through the existing
// PM -> CM6 -> autosave pipeline (handlePmDocChanged -> adoptCanonicalContent
// -> CM6's updateListener -> handleDocChange -> scheduleAutoSave).
// ---------------------------------------------------------------------------

/** #1700: POST /search answering one text hit at the top of DOC_PATH (its
 *  `# Plan` heading), for a command-palette jump into the open document. */
function searchHitAtPlanHeading(): RequestHandler {
  return http.post(
    `*/v1/workspaces/${WS.ws}/search`,
    () =>
      new Response(
        JSON.stringify({
          mode: "text",
          hits: [{ path: DOC_PATH, score: 0.9, snippet: "…Plan…", offset: 0 }],
          truncated: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
  );
}

/** Open the palette (Cmd-K), wait out the text-search debounce and activate
 *  the one text hit. Rows activate on `mousedown`. */
async function paletteJumpToTextHit(): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(document, { key: "k", metaKey: true });
  });
  const input = await screen.findByRole("combobox");
  await act(async () => {
    fireEvent.change(input, { target: { value: "plan" } });
  });
  const row = await waitFor(
    () => {
      const options = within(screen.getByRole("listbox", { name: "Documents" })).getAllByRole("option");
      // The document is listed by its name first; only the text match jumps.
      const hit = options.find((option) => option.textContent?.includes("…Plan…"));
      if (hit === undefined) throw new Error("no text hits yet");
      return hit;
    },
    { timeout: 3000 }
  );
  await act(async () => {
    fireEvent.mouseDown(row);
  });
}

describe("STORY-008: a 412 from an edit-mode save shows the same stale overlay, with PM hidden and Editing disabled", () => {
  it("View latest overlay renders over a PM-originated stale save; the PM surface hides with the CM6 stack and the Editing control disables", async () => {
    const LATEST_CONTENT = "# Plan\n\nAgent edited this.";
    const LATEST_VERSION = "V1";
    let putCount = 0;
    let getCount = 0;

    const customFetch = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        getCount += 1;
        if (getCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 });
        }
        return docReadResponse({ content: LATEST_CONTENT, versionId: LATEST_VERSION });
      }),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        putCount += 1;
        return staleResponse();
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );

    const store = storeWith(customFetch);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // Enter "edit" mode and wait for the live PM editor to mount.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const editor = getPmEditor(document);
    let found = -1;
    editor.state.doc.descendants((node: PMNode, pos: number) => {
      if (found !== -1) return false;
      if (node.isText && (node.text ?? "").includes("initial content.")) {
        found = pos + (node.text as string).indexOf("initial content.");
        return false;
      }
      return true;
    });
    if (found === -1) throw new Error('findPmPos: "initial content." not found in doc');

    act(() => {
      editor.commands.insertContentAt(found, "EDITED ");
    });

    // Cmd/Ctrl-S — the PM edit reaches the daemon via the existing autosave
    // pipeline (same trigger the CM6-driven scenarios above use).
    await clickSave();

    expect(putCount).toBe(1);

    // The SAME stale banner + "View latest" affordance code-view saves get.
    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) =>
          s.textContent?.includes("This document changed since you loaded it")
        )
      ).toBe(true);
      expect(screen.queryByRole("button", { name: "View latest" })).not.toBeNull();
    });

    const viewLatestBtn = screen.getByRole("button", { name: "View latest" });
    await act(async () => {
      fireEvent.click(viewLatestBtn);
    });

    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Agent edited this");
    });

    // The Editing mode control disables — canModify is false while the
    // "View latest" read-only overlay stands in for the live buffer, exactly
    // as it already does for a version-history preview (document-view-mode.test.tsx).
    const editingBtn = screen.getByRole("button", { name: "Edit" });
    expect(editingBtn.hasAttribute("disabled")).toBe(true);
    expect(editingBtn.getAttribute("aria-disabled")).toBe("true");

    // The PM surface is hidden alongside the CM6 stack — both live inside the
    // SAME outer `hidden` container (document-view.tsx's
    // `<div hidden={previewContent !== null || showingLatestOverlay}>`), so a
    // stale-conflict overlay hides PM exactly like it hides CM6.
    const hiddenWrapper = document.querySelector("[data-doc-prose-area] > div");
    expect(hiddenWrapper).not.toBeNull();
    expect((hiddenWrapper as HTMLElement).hidden).toBe(true);

    // The user's PM edit is never discarded — it's still in the (hidden) PM
    // editor underneath the overlay, ready to be reconciled via "Save my
    // version". #1461 U5.3: the PM surface is the model; the hidden CM6
    // buffer is no longer fed from it.
    expect(getDocString()).toContain("EDITED");

    expectNoTokenAndNoGitInDom();
  });

  it("#1700: a section jump from the View latest overlay returns to the live document and cues a visible heading", async () => {
    let getCount = 0;
    const customFetch = mswFetch(
      searchHitAtPlanHeading(),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        getCount += 1;
        return getCount === 1
          ? docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 })
          : docReadResponse({ content: "# Plan\n\nAgent edited this.", versionId: "V1" });
      }),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => staleResponse()),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse()),
    );

    await renderAndSettle(storeWith(customFetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    const editor = getPmEditor(document);
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, " EDITED");
    });
    await clickSave();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "View latest" })).not.toBeNull();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "View latest" }));
    });

    // POSITIVE ARM: the overlay is up and the live surface is under `hidden`.
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Latest version — read only" })).not.toBeNull();
    });
    const pm = document.querySelector(".ProseMirror") as HTMLElement;
    expect(pm.closest("[hidden]")).not.toBeNull();

    await paletteJumpToTextHit();
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-section-highlight")).not.toBeNull();
    });

    // Back on the live document, unsaved edit intact, banner still offering
    // the way back to the overlay.
    expect(screen.queryByRole("region", { name: "Latest version — read only" })).toBeNull();
    expect(screen.queryByRole("button", { name: "View latest" })).not.toBeNull();
    expect(getDocString()).toContain("EDITED");

    // Nothing cued sits under `hidden`.
    const highlighted = document.querySelector(".ProseMirror .dm-section-highlight") as HTMLElement;
    expect(highlighted.textContent ?? "").toContain("Plan");
    expect(highlighted.closest("[hidden]")).toBeNull();
    expect(pm.closest("[hidden]")).toBeNull();
    // Tiptap's focus command lands DOM focus a frame later on an editable view.
    await waitFor(() => {
      expect(document.activeElement).toBe(pm);
    });
  });
});

// ---------------------------------------------------------------------------
// storage#281: Compare and combine on the 412 path.
//
// The disk conflict (an agent writing the file under an open buffer, answered
// by a 412 on the next autosave) used to end in a coin flip: "Save my version"
// replaced the other writer's lines with no diff. The banner now opens a
// three-way comparison built from the three texts this view already holds, and
// applying it goes through the SAME docSaveStore.save() call "Save my version"
// makes — only `content` differs.
//
// Everything below drives the real <App/>: the banner button, the combine
// view's own controls, the PUT bodies that result, and the CM6 buffer.
// ---------------------------------------------------------------------------

/** A three-paragraph doc so the two writers can touch DIFFERENT paragraphs. */
const MULTI_BASE = "# Plan\n\nAlpha paragraph.\n\nBeta paragraph.\n\nGamma paragraph.";
const MULTI_OURS = "# Plan\n\nAlpha paragraph, MAYA-EDIT.\n\nBeta paragraph.\n\nGamma paragraph.";
const MULTI_THEIRS = "# Plan\n\nAlpha paragraph.\n\nBeta paragraph.\n\nGamma paragraph, AGENT-LINE.";
const MULTI_COMBINED =
  "# Plan\n\nAlpha paragraph, MAYA-EDIT.\n\nBeta paragraph.\n\nGamma paragraph, AGENT-LINE.";

/** Both writers appended after the SAME anchor — a real overlapping passage. */
const CONFLICT_OURS = `${DOC_CONTENT}\n\nMAYA-D2`;
const CONFLICT_THEIRS = `${DOC_CONTENT}\n\nAGENT-LINE`;
/**
 * "Keep both — Your edits first" over that conflict. Verified against
 * assembleThreeWay (apps/web/src/ui/three-way-regions.ts): the whole
 * insertion span — its leading blank line included — belongs to each side, so
 * the two spans join with a blank line between them, NOT a bare newline.
 */
const CONFLICT_COMBINED_OURS_FIRST = `${DOC_CONTENT}\n\nMAYA-D2\n\nAGENT-LINE`;

interface CapturedPut {
  content: string;
  baseVersionId: string;
}

/** GET/PUT sequences for one stale episode; the last entry repeats. */
function staleRoutes(
  gets: ReadonlyArray<{ content: string; versionId: string }>,
  puts: ReadonlyArray<"stale" | string>,
  extra: RequestHandler[] = []
): typeof fetch {
  let getCount = 0;
  let putCount = 0;
  return mswFetch(
    ...extra,
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
      const next = gets[Math.min(getCount, gets.length - 1)];
      getCount += 1;
      if (next === undefined) throw new Error("staleRoutes: empty GET sequence");
      return docReadResponse({ content: next.content, versionId: next.versionId });
    }),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
      const next = puts[Math.min(putCount, puts.length - 1)];
      putCount += 1;
      if (next === undefined) throw new Error("staleRoutes: empty PUT sequence");
      return next === "stale" ? staleResponse() : docSaveResponse(next);
    }),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse()),
  );
}

/** Wrap a routed fetch so every PUT body lands in `captured` (the routed
 *  handlers themselves never see `init`). */
function capturePuts(inner: typeof fetch, captured: CapturedPut[]): typeof fetch {
  return vi.fn<typeof fetch>(async (input, init) => {
    const req = input instanceof Request ? input : null;
    const method = ((req?.method ?? (init as RequestInit | undefined)?.method) ?? "GET").toUpperCase();
    if (method === "PUT") {
      const bodyText = req
        ? await req.clone().text()
        : String((init as RequestInit | undefined)?.body ?? "");
      try {
        const parsed = JSON.parse(bodyText) as Partial<CapturedPut>;
        captured.push({ content: parsed.content ?? "", baseVersionId: parsed.baseVersionId ?? "" });
      } catch {
        captured.push({ content: "", baseVersionId: "" });
      }
    }
    return inner(input, init);
  });
}

/** A recording telemetry stub — captures every emitted event + tags. */
function recordingTelemetry(): {
  telemetry: Telemetry;
  events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }>;
} {
  const events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }> = [];
  return {
    events,
    telemetry: {
      emit(event, tags) {
        events.push({ event, tags: tags as TelemetryTags | undefined });
      },
    },
  };
}

/** The 412 banner element (role="status", the protected three sentences). */
function staleBanner(): HTMLElement {
  const banner = screen
    .getAllByRole("status")
    .find((s) => (s.textContent ?? "").includes("This document changed since you loaded it"));
  if (banner === undefined) throw new Error("no stale banner on screen");
  return banner;
}

/** Drive one doc to the stale state with the given buffer. */
async function reachStaleBanner(buffer: string): Promise<void> {
  await waitForEditor();
  await typeIntoEditor(buffer);
  await clickSave();
  await waitFor(
    () => {
      expect(screen.queryByRole("button", { name: "Compare and combine" })).not.toBeNull();
    },
    { timeout: 3000 }
  );
}

/** Open the combine view from the banner. */
async function openCombineView(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Compare and combine" }));
  });
  await waitFor(() => {
    expect(document.querySelector("[data-dm-combine-view]")).not.toBeNull();
  });
}

/**
 * CM6's history joins two changes into ONE undo event when they are adjacent
 * and less than 500ms apart (`newGroupDelay`, @codemirror/commands) — unless
 * the earlier event already carries a selection after it. A real user moves
 * the caret and pauses between typing and clicking Apply; under jsdom the two
 * dispatches land microseconds apart, so this stands in for that pause and
 * keeps the undo assertion deterministic rather than machine-speed-dependent.
 */
async function breakUndoGroup(): Promise<void> {
  const view = getCmView();
  await act(async () => {
    view.dispatch({ selection: { anchor: 0 } });
  });
}

describe("storage#281: Compare and combine on the 412 path", () => {
  it("412 offers Compare and combine first; it opens the comparison and leaves the buffer alone", async () => {
    const store = storeWith(
      staleRoutes(
        [
          { content: MULTI_BASE, versionId: DOC_VERSION_V0 },
          { content: MULTI_THEIRS, versionId: "V1" },
        ],
        ["stale"]
      )
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await reachStaleBanner(MULTI_OURS);

    // The new action is FIRST in the banner's action row, ahead of the two
    // that were already there.
    const buttons = within(staleBanner()).getAllByRole("button");
    expect(buttons[0]?.textContent).toBe("Compare and combine");
    expect(buttons.map((b) => b.textContent)).toEqual([
      "Compare and combine",
      "View latest",
      "Save my version",
    ]);

    await openCombineView();

    // The agent's line is on screen under "Changed on disk" — the whole point.
    const disk = document.querySelector('[data-dm-combine-card="Changed on disk"]');
    expect(disk).not.toBeNull();
    expect(disk?.textContent ?? "").toContain("AGENT-LINE");

    // The three read-only stand-ins are mutually exclusive: opening this one
    // leaves the "View latest" overlay closed.
    expect(screen.queryByText("Viewing the latest version — read only")).toBeNull();

    // Nothing has touched the buffer.
    expect(editorContent()).toBe(MULTI_OURS);

    // No git vocabulary (merge included) while the comparison is on screen.
    expectNoTokenAndNoGitInDom();

    // Closing returns to the banner, buffer still untouched.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close compare" }));
    });
    await waitFor(() => {
      expect(document.querySelector("[data-dm-combine-view]")).toBeNull();
    });
    expect(screen.queryByRole("button", { name: "Compare and combine" })).not.toBeNull();
    expect(editorContent()).toBe(MULTI_OURS);
  });

  it("#1700: a section jump is refused while the comparison stands in, and the choices made in it survive", async () => {
    const store = storeWith(
      staleRoutes(
        [
          { content: DOC_CONTENT, versionId: DOC_VERSION_V0 },
          { content: CONFLICT_THEIRS, versionId: "V1" },
        ],
        ["stale"],
        [searchHitAtPlanHeading()]
      )
    );
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await reachStaleBanner(CONFLICT_OURS);
    await openCombineView();

    // Make a choice the jump must not discard.
    const view = document.querySelector("[data-dm-combine-view]") as HTMLElement;
    await act(async () => {
      fireEvent.click(within(view).getByRole("radio", { name: "Keep both — Your edits first" }));
    });
    expect(view.textContent ?? "").toContain("1 of 1 decided");
    const notice = view.querySelector("[data-dm-combine-notice]") as HTMLElement;
    expect(notice.textContent).toBe("");

    await paletteJumpToTextHit();

    await waitFor(() => {
      expect(notice.textContent).toBe("Close this comparison to jump to a section. Your choices here are kept.");
    });
    // Same mounted comparison, same decision; the live surface stays hidden
    // and nothing claims to have scrolled to it.
    expect(document.querySelector("[data-dm-combine-view]")).toBe(view);
    expect(view.textContent ?? "").toContain("1 of 1 decided");
    expect(notice.closest("[hidden]")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("Scrolled to");
    expect(document.activeElement?.closest("[hidden]") ?? null).toBeNull();
    expect(editorContent()).toBe(CONFLICT_OURS);
  });

  it("Apply combined version PUTs the combined text against the latest version", async () => {
    const captured: CapturedPut[] = [];
    const { telemetry, events } = recordingTelemetry();
    const store = storeWith(
      capturePuts(
        staleRoutes(
          [
            { content: DOC_CONTENT, versionId: DOC_VERSION_V0 },
            { content: CONFLICT_THEIRS, versionId: "V1" },
          ],
          ["stale", "V2"]
        ),
        captured
      )
    );

    await renderAndSettle(store, telemetry);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await reachStaleBanner(CONFLICT_OURS);
    await openCombineView();

    // Both writers appended after the same anchor: one passage needs a decision,
    // and Apply is refused until it has one.
    const apply = screen.getByRole("button", { name: "Apply combined version" });
    expect(apply.hasAttribute("disabled")).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Keep both — Your edits first" }));
    });
    await breakUndoGroup();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply combined version" }));
    });

    await waitFor(() => {
      expect(captured.length).toBeGreaterThanOrEqual(2);
    });
    const second = captured[1];
    // The save is an ordinary optimistic PUT against the freshly-fetched
    // version — never the original stale base, never a forced write.
    expect(second?.baseVersionId).toBe("V1");
    expect(second?.content).toBe(CONFLICT_COMBINED_OURS_FIRST);
    expect(second?.content ?? "").toContain("MAYA-D2");
    expect(second?.content ?? "").toContain("AGENT-LINE");

    // The combined version replaced the buffer, and the banner is gone.
    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) => (s.textContent ?? "").includes("Saved"))
      ).toBe(true);
    }, { timeout: 3000 });
    expect(editorContent()).toBe(CONFLICT_COMBINED_OURS_FIRST);
    expect(
      screen
        .queryAllByRole("status")
        .some((s) => (s.textContent ?? "").includes("This document changed since you loaded it"))
    ).toBe(false);
    expect(screen.queryByRole("button", { name: "Compare and combine" })).toBeNull();

    // The save carries its own trigger, so telemetry can tell the two
    // reconcile actions apart: the autosave that hit the 412 was "manual",
    // this one is "combine" — and it succeeded.
    const saveEvents = events.filter((e) => e.event === "web.doc.save");
    const combineEvents = saveEvents.filter((e) => e.tags?.["trigger"] === "combine");
    expect(combineEvents.length).toBeGreaterThan(0);
    expect(combineEvents.some((e) => e.tags?.["event"] === "success")).toBe(true);
    expect(saveEvents.some((e) => e.tags?.["trigger"] === "manual")).toBe(true);

    expectNoTokenAndNoGitInDom();
  });

  it("no overlapping changes: Apply is available immediately and keeps both edits", async () => {
    const captured: CapturedPut[] = [];
    const store = storeWith(
      capturePuts(
        staleRoutes(
          [
            { content: MULTI_BASE, versionId: DOC_VERSION_V0 },
            { content: MULTI_THEIRS, versionId: "V1" },
          ],
          ["stale", "V2"]
        ),
        captured
      )
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await reachStaleBanner(MULTI_OURS);
    await openCombineView();

    expect(document.body.textContent ?? "").toContain("No overlapping changes");
    expect(screen.queryAllByRole("radio")).toHaveLength(0);

    const apply = screen.getByRole("button", { name: "Apply combined version" });
    expect(apply.hasAttribute("disabled")).toBe(false);

    await act(async () => {
      fireEvent.click(apply);
    });

    await waitFor(() => {
      expect(captured.length).toBeGreaterThanOrEqual(2);
    });
    const second = captured[1];
    expect(second?.baseVersionId).toBe("V1");
    expect(second?.content).toBe(MULTI_COMBINED);
    expect(second?.content ?? "").toContain("MAYA-EDIT");
    expect(second?.content ?? "").toContain("AGENT-LINE");
    expect(editorContent()).toBe(MULTI_COMBINED);

    expectNoTokenAndNoGitInDom();
  });

  it("a second 412 after Apply re-shows the banner with the combined buffer kept", async () => {
    const captured: CapturedPut[] = [];
    const store = storeWith(
      capturePuts(
        staleRoutes(
          [
            { content: DOC_CONTENT, versionId: DOC_VERSION_V0 },
            { content: CONFLICT_THEIRS, versionId: "V1" },
            // The disk moved again while the user was deciding.
            { content: `${CONFLICT_THEIRS}\n\nAGENT-LINE-2`, versionId: "V2" },
          ],
          ["stale", "stale"]
        ),
        captured
      )
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await reachStaleBanner(CONFLICT_OURS);
    await openCombineView();

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Keep both — Your edits first" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply combined version" }));
    });

    // The banner returns with a fresh latest (the follow-up GET re-runs once
    // the store clears `latest` on "saving"), and "Compare and combine" is
    // offered again over the NEW three texts.
    await waitFor(
      () => {
        expect(screen.queryByRole("button", { name: "Compare and combine" })).not.toBeNull();
      },
      { timeout: 3000 }
    );
    expect(staleBanner().textContent ?? "").toContain("Your edits are kept.");

    // The combined edits survived the second refusal — nothing is discarded.
    expect(editorContent()).toBe(CONFLICT_COMBINED_OURS_FIRST);
    expect(captured[1]?.content).toBe(CONFLICT_COMBINED_OURS_FIRST);

    expectNoTokenAndNoGitInDom();
  });

  it("undo after Apply restores the pre-combine buffer as dirty edits", async () => {
    const captured: CapturedPut[] = [];
    const store = storeWith(
      capturePuts(
        staleRoutes(
          [
            { content: DOC_CONTENT, versionId: DOC_VERSION_V0 },
            { content: CONFLICT_THEIRS, versionId: "V1" },
          ],
          ["stale", "V2"]
        ),
        captured
      )
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await reachStaleBanner(CONFLICT_OURS);
    await openCombineView();

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Keep both — Your edits first" }));
    });
    await breakUndoGroup();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply combined version" }));
    });

    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) => (s.textContent ?? "").includes("Saved"))
      ).toBe(true);
    }, { timeout: 3000 });
    expect(editorContent()).toBe(CONFLICT_COMBINED_OURS_FIRST);

    // ⌘Z is only meaningful on an EDITABLE surface: in Viewing the CM6 state is
    // `readOnly`, and CodeMirror's undo command refuses a read-only state
    // outright (it returns false without touching the document). Code is the
    // raw-buffer editing surface — the same one a user typing these edits
    // would already be on. Switching modes reconfigures the live view; it does
    // not remount it, so the history built above survives the switch.
    // NOT inside one `act()`: the menu has to actually paint between the two
    // clicks, and a single act() defers the flush past the second one.
    // `fireEvent` wraps each call in its own act, which is what makes the row
    // exist by the time it is pressed.
    clickViewSource();
    const view = getCmView();
    expect(view.state.readOnly).toBe(false);

    // The replacement was dispatched as a real history step
    // (`adoptCanonicalContent(..., { addToHistory: true })`), so undo brings
    // the user's own edits back — as ordinary unsaved changes, not a reload.
    let undone = false;
    await act(async () => {
      undone = undo(view);
    });
    expect(undone).toBe(true);
    expect(editorContent()).toBe(CONFLICT_OURS);
    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) => (s.textContent ?? "").includes("Edited"))
      ).toBe(true);
    });

    expectNoTokenAndNoGitInDom();
  });

  // -------------------------------------------------------------------------
  // The SAME undo guarantee on the surface the user is actually on.
  //
  // The test above switches to Code before pressing undo, because CodeMirror's
  // undo command refuses a read-only state. That made it blind to the surface
  // that matters most: in Editing, ⌘Z is ProseMirror's, and an adopt's
  // re-projection is `addToHistory: false` by design. Undo there used to be a
  // silent no-op, so "⌘Z restores the pre-combine buffer" held in Code and
  // nowhere else. #1461 U5.2: the apply re-projects PM directly through
  // `handle.adopt(combined, { undoable: true })` — ONE undo step — and this
  // test is what pins it (Combine-apply in Edit is one undo step).
  //
  // Deliberately NOT hard-coded against the MULTI_* fixture strings: what is
  // being asserted is that the buffer after undo is byte-identical to the
  // buffer before Apply, whatever PM's own serialization made of it.
  // -------------------------------------------------------------------------
  it("undo after Apply restores the pre-combine buffer on the Editing (PM) surface too", async () => {
    const captured: CapturedPut[] = [];
    const store = storeWith(
      capturePuts(
        staleRoutes(
          [
            { content: MULTI_BASE, versionId: DOC_VERSION_V0 },
            { content: MULTI_THEIRS, versionId: "V1" },
          ],
          ["stale", "V2"]
        ),
        captured
      )
    );

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // Enter Editing and wait for the live PM editor to mount over the loaded
    // three-paragraph base.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    // Type into the FIRST paragraph — the disk writer touches the third, so
    // the comparison has no overlapping passage and Apply is enabled at once.
    const editor = getPmEditor(document);
    let dot = -1;
    editor.state.doc.descendants((node: PMNode, pos: number) => {
      if (dot !== -1) return false;
      const text = node.text ?? "";
      if (node.isText && text.includes("Alpha paragraph.")) {
        dot = pos + text.indexOf("Alpha paragraph.") + "Alpha paragraph".length;
        return false;
      }
      return true;
    });
    if (dot === -1) throw new Error('findPmPos: "Alpha paragraph." not found in doc');
    await act(async () => {
      editor.commands.insertContentAt(dot, ", MAYA-EDIT");
    });

    // #1461 U5.2: the document as the PM editor stands for it. THIS is the
    // content ⌘Z has to bring back.
    await waitFor(() => {
      expect(getDocString()).toContain("MAYA-EDIT");
    });
    const preCombine = getDocString();

    await clickSave();
    await waitFor(
      () => {
        expect(screen.queryByRole("button", { name: "Compare and combine" })).not.toBeNull();
      },
      { timeout: 3000 }
    );
    await openCombineView();

    // No conflicting passage, so nothing to decide — Apply is live immediately.
    const applyBtn = screen.getByRole("button", { name: "Apply combined version" });
    expect(applyBtn.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      fireEvent.click(applyBtn);
    });

    await waitFor(() => {
      expect(
        screen.getAllByRole("status").some((s) => (s.textContent ?? "").includes("Saved"))
      ).toBe(true);
    }, { timeout: 3000 });

    // Both writers' lines are in the buffer and in the PUT that carried it.
    const combined = getDocString();
    expect(combined).toContain("MAYA-EDIT");
    expect(combined).toContain("AGENT-LINE");
    expect(combined).not.toBe(preCombine);
    expect(captured[1]?.content).toContain("MAYA-EDIT");
    expect(captured[1]?.content).toContain("AGENT-LINE");
    expect(captured[1]?.baseVersionId).toBe("V1");

    // Still in Editing — no mode switch, no remount: the PM instance that
    // received the re-projection is the one being asked to undo it.
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
    const pm = getPmEditor(document);

    let undone = false;
    await act(async () => {
      undone = pm.commands.undo();
    });
    expect(undone).toBe(true);
    // Byte-identical, not "contains": the promise is the pre-combine buffer
    // back as ordinary dirty edits, not an approximation of it.
    await waitFor(() => {
      expect(getDocString()).toBe(preCombine);
    });

    // One ⌘Z undid exactly the combine step and nothing else — the
    // re-projection opens its own history group (`closeHistory`) rather than
    // being folded into the typing that preceded it. A SECOND undo is what
    // reaches back past the user's own edit.
    await act(async () => {
      pm.commands.undo();
    });
    await waitFor(() => {
      expect(getDocString()).not.toContain("MAYA-EDIT");
    });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Issue #428: a save refused because the caller holds a REVIEWER seat names
// what the seat can do, not the generic "you don't have access".
// ---------------------------------------------------------------------------

describe("edge: 403 reviewer_seat_ceiling — the Reviewer seat sentence (issue #428)", () => {
  function forbiddenResponse(reason?: string): Response {
    const policy = classifyError("forbidden");
    return new Response(
      JSON.stringify({
        code: "forbidden",
        action: policy.action,
        message: "You don't have access to do that",
        retryable: policy.retryable,
        ...(reason === undefined ? {} : { reason, capability: "suggest", required: "edit" }),
      }),
      { status: 403, headers: { "Content-Type": "application/json" } }
    );
  }

  async function saveRefusedWith(response: () => Response): Promise<void> {
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      response
    );
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);
    await clickSave();
    await waitFor(() => {
      expect(document.body.textContent ?? "").toMatch(/weren't saved/i);
    });
  }

  it("says the seat is a Reviewer seat and offers no retry", async () => {
    await saveRefusedWith(() => forbiddenResponse("reviewer_seat_ceiling"));
    expect(document.body.textContent ?? "").toContain(
      "Your seat is a Reviewer seat: you can comment, suggest, approve and sign off, but not edit."
    );
    expect(document.body.textContent ?? "").not.toContain("You don't have access to do that");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(editorContent()).toBe(EDITED_CONTENT);
  });

  it("leaves any other forbidden save in the envelope's words", async () => {
    await saveRefusedWith(() => forbiddenResponse("capability_too_low"));
    expect(document.body.textContent ?? "").toContain("You don't have access to do that");
    expect(document.body.textContent ?? "").not.toContain("Reviewer seat");
  });
});
