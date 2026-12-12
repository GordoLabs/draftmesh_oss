// @vitest-environment jsdom
//
// Rendered-state tests for the document view (WEB-003).
// Scenarios mirror the acceptance criteria: happy path, degraded, orphaned,
// 404/413/500 error states, edge cases (empty, duplicate ids, long thread, etc.)
// plus privacy/security invariants (no @draftmesh/<!-- in DOM, no token, no git).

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
import type { EditorView } from "@codemirror/view";
import type { Annotation } from "@draftmesh/contracts";
import { serializeMarker } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Telemetry } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  installConsoleTokenSpy,
  workspacesResponse,
  docsPageResponse,
  notFoundResponse,
  payloadTooLargeResponse,
  serverErrorResponse,
  docReadResponse,
  marker,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { visibleHtml, visibleText } from "./pm-view-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspace + document used across all tests
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSTEST0000000000000000AA", path: "/Users/maya/docs" });
const DOC_PATH = "plan.md";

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

// ---------------------------------------------------------------------------
// mswFetch helpers: exact paths, so the doc read and the listing never collide
// ---------------------------------------------------------------------------

function makeRoutes(
  docHandler: () => Response | Promise<Response>
): ReturnType<typeof mswFetch> {
  return mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, docHandler),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

async function renderAndSettle(
  store: ConnectionStore,
  telemetry?: Telemetry
): Promise<void> {
  render(<App store={store} telemetry={telemetry} />);
  await act(async () => {
    await store.connect();
  });
}

/**
 * Select the workspace in the Workspaces listbox (new single-select UX).
 * Finds the option whose text includes the last segment of WS.path (e.g. "docs"
 * for "/Users/maya/docs") and clicks the button inside it to trigger selection.
 * After this call the Files pane's Files section renders a role="tree" for WS.
 */
async function pickWorkspace(): Promise<void> {
  const lastSegment =
    WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const options = within(listbox).getAllByRole("option");
    const option = options.find(
      (opt) => (opt.textContent ?? "").includes(lastSegment)
    );
    if (option === undefined)
      throw new Error(`no workspace option for "${lastSegment}"`);
    // The li[role=option] contains a button that triggers onSelectWs.
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no button in workspace option");
    fireEvent.click(btn);
  });
}

/**
 * Click the leaf treeitem for a given workspace-relative path in the tree (WEB-007).
 * Uses the leaf's filename (last path segment) to find it.
 */
async function openDocument(path: string): Promise<void> {
  // The leaf renders only its filename (last segment), not the full path.
  const leafName = path.split("/").filter((s) => s.length > 0).pop() ?? path;
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const items = within(tree).getAllByRole("treeitem");
    // Leaf treeitems have aria-selected; find the one containing the filename.
    const leaf = items.find(
      (item) =>
        item.hasAttribute("aria-selected") &&
        (item.textContent ?? "").includes(leafName)
    );
    if (leaf === undefined) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

// ---------------------------------------------------------------------------
// WEB-008 helper: expand the comments panel (collapsed by default).
// Any test that queries chip/orphaned/degraded content inside the panel must
// call this after openDocument().
// ---------------------------------------------------------------------------

async function expandCommentsPanel(): Promise<void> {
  // WEB-009: collapsed toggle's accessible name is "Expand Comments, N comments";
  // when already expanded the name is "Collapse Comments".
  const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
  if (toggle.getAttribute("aria-expanded") !== "true") {
    await act(async () => { fireEvent.click(toggle); });
  }
}

// ---------------------------------------------------------------------------
// Security / privacy assertion helpers
// ---------------------------------------------------------------------------

/**
 * Assert that raw @draftmesh marker syntax and HTML comments never appear in
 * the DOM (body.textContent) as visible text. Also asserts no git vocabulary
 * and no auth token.
 */
function expectNoTokenAndNoGitInDom(): void {
  const html = document.documentElement.outerHTML;
  expect(html).not.toContain(TOKEN);
  expect(visibleText()).not.toMatch(/\bgit\b|\bcommit\b|\bbranch\b|\bmerge\b/i);
  // Raw @draftmesh syntax must never be visible as DOM text
  expect(visibleText()).not.toContain("@draftmesh");
  // HTML comment markers must not appear as text (skipHtml drops them)
  expect(visibleText()).not.toContain("<!--");
}

// ---------------------------------------------------------------------------
// afterEach
// ---------------------------------------------------------------------------

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Scenario 1: happy path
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

describe("scenario 1: happy path — prose renders, chips with reply + status, no raw syntax", () => {
  it("renders formatted markdown, two open annotation chips, reply visible and status carried in each chip's accessible name, no @draftmesh/<!-- in DOM, versionId not shown", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // Both OPEN. Epic #406 made "resolved" a state that leaves the open list
    // for the panel's "Resolved (N)" disclosure, so a resolved marker here
    // would have quietly turned the two-chip invariant into a one-chip one.
    // The resolved rule gets its own case below instead.
    const m1 = marker({
      id: "c-1",
      status: "open",
      author: "alice",
      anchor: "the quick brown fox",
      payload: { text: "Great sentence." },
      spliceByteOffset: 30,
      replies: [],
    });
    const m2 = marker({
      id: "c-2",
      status: "open",
      author: "bob",
      payload: { text: "Consider rewording." },
      spliceByteOffset: 10,
      replies: [{ id: "r-1", author: "alice", text: "Agreed!" }],
    });

    // Content includes a raw @draftmesh comment and a heading — the comment
    // must be stripped by skipHtml; the heading must render as an <h1>.
    const content =
      "# Plan\n\n<!-- @draftmesh{\"type\":\"comment\",\"id\":\"c-1\"} -->\n\nThe quick brown fox.\n";

    const fetchFn = makeRoutes(() =>
      docReadResponse({ content, markers: [m1, m2], versionId: "v-test-42" })
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Prose: heading rendered inside the prose container (level 1 from markdown "# Plan")
    // There may be multiple headings (app header h1 + prose h1), so scope to prose root.
    await waitFor(() => {
      const proseRoot = document.querySelector(".ProseMirror");
      expect(proseRoot).not.toBeNull();
      const heading = proseRoot!.querySelector("h1, h2, h3, h4, h5, h6");
      expect(heading).not.toBeNull();
      expect(heading!.textContent).toContain("Plan");
    });

    // WEB-008: expand the panel to access chips.
    await expandCommentsPanel();

    // Two chips in the Comments list (sorted by spliceByteOffset: c-2 first, c-1 second).
    // WEB-008: the inner list aria-label is now "Comments" (was "Annotations") to avoid
    // a duplicate accessible name with the enclosing region.
    // Scoped to the list itself (not document-wide): WEB-011's body-marker
    // layer also carries `data-dm-marker-id` (as `body-{id}`) on its numbered
    // buttons rendered over the document, which a document-wide query would
    // double-count alongside the two real chips.
    const commentsList = await screen.findByRole("list", { name: "Comments" });
    const chips = commentsList.querySelectorAll("[data-dm-marker-id]");
    expect(chips).toHaveLength(2);

    // Reply text present
    expect(screen.getByText("Agreed!")).toBeTruthy();

    // Status is conveyed in TEXT on each chip's accessible name (the visible
    // status pill is now drawn for a resolved thread only).
    for (const chip of Array.from(chips)) {
      expect(chip.getAttribute("aria-label")).toContain(", open");
    }

    // versionId "v-test-42" must never appear in the DOM
    expect(document.body.textContent ?? "").not.toContain("v-test-42");

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });

  /**
   * Epic #406, the half of the old scenario-1 fixture that moved: RESOLVED IS
   * NOT A FILTER. A resolved thread is not a dimmed chip inside the list any
   * more — it is out of the list, out of the header count, and readable as one
   * line under the sticky "Resolved (N)" disclosure.
   */
  it("keeps a resolved thread out of the Comments list and the header count, and reads it under Resolved (N)", async () => {
    const open1 = marker({
      id: "c-open",
      status: "open",
      author: "bob",
      payload: { text: "Consider rewording." },
      spliceByteOffset: 10,
      replies: [],
    });
    const done1 = marker({
      id: "c-done",
      status: "resolved",
      author: "alice",
      payload: { text: "Great sentence." },
      spliceByteOffset: 30,
      replies: [],
    });

    const fetchFn = makeRoutes(() =>
      docReadResponse({ content: "# Plan\n\nThe quick brown fox.\n", markers: [open1, done1], versionId: "v-test-43" })
    );
    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // The header's single count is OPEN threads only — one, not two.
    await screen.findByRole("button", { name: "Comments, 1 open" });

    await expandCommentsPanel();

    const commentsList = await screen.findByRole("list", { name: "Comments" });
    await waitFor(() => {
      expect(commentsList.querySelectorAll("[data-dm-marker-id]")).toHaveLength(1);
    });
    expect(commentsList.querySelector("[data-dm-marker-id='c-open']")).not.toBeNull();
    expect(commentsList.querySelector("[data-dm-marker-id='c-done']")).toBeNull();

    const disclosure = document.querySelector("[data-dm-resolved-disclosure]");
    expect(disclosure).not.toBeNull();
    expect(disclosure!.textContent ?? "").toContain("Resolved (1)");
    fireEvent.click(disclosure!.querySelector("[data-dm-resolved-toggle]") as HTMLElement);
    const row = disclosure!.querySelector("[data-dm-resolved-row='c-done']");
    expect(row).not.toBeNull();
    expect(row!.textContent ?? "").toContain("Great sentence.");
  });
});

// ---------------------------------------------------------------------------
// Salvage (Task 3.1-D): document-view-rich-editor.test.tsx's retired "opaque
// blocks (markers / raw HTML) preserved, never editable in rich" scenario
// asserted a marker's raw bytes never surface as prose in either editor
// surface. Its CM6 counterpart: raw `<!-- @draftmesh ... -->` bytes are
// stripped from a block's rendered widget by block-render.ts's `skipHtml`
// (Task 1.2) AND, independently, replaced with an inline `.dm-marker-chip`
// widget by marker-chip.ts's ViewPlugin (Task 2.1) wherever they occur in the
// live CM doc — including inside the block that IS the marker's own source,
// once that block is activated (clicked into) and shows raw CM source text.
// The ported document-view-*.test.tsx suite exercises the WIDGET (freshly-
// opened, nothing clicked) state via scenario 1 above, and editor/
// thesis-roundtrip.test.tsx exercises the SOURCE (active-block) state against
// a NEARBY block — but nothing yet drives DocumentView into activating the
// marker's OWN containing block directly. This closes that gap.
// ---------------------------------------------------------------------------

describe("no raw @draftmesh bytes in the rendered surface; code view intentionally shows raw markdown", () => {
  it("a block containing a raw @draftmesh marker never shows raw bytes in Viewing (chip widget); code view intentionally shows the raw marker bytes as plain text (P1-1)", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // Build the literal marker bytes via serializeMarker (not hand-rolled
    // JSON) so this test can't drift from the actual envelope contract.
    const draft = marker({ id: "c-9", status: "open", payload: { text: "note" } });
    const result = serializeMarker(draft);
    if (!result.ok) throw new Error(result.error);
    const content = `# Doc\n\nFirst paragraph.\n\n${result.marker}\n\nSecond paragraph.\n`;
    const markerOffset = content.indexOf(result.marker);
    const m: Annotation = { ...draft, spliceByteOffset: markerOffset };

    const fetchFn = makeRoutes(() => docReadResponse({ content, markers: [m], versionId: "V0" }));
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WIDGET state: freshly opened, nothing clicked — Viewing is the default
    // mode, so every block (including the marker's own) renders via
    // block-render.ts's skipHtml pass, which drops the marker's raw HTML
    // comment entirely. The user-visible representation there is
    // MarkerBodyLayer's numbered body marker (`data-dm-marker-id="body-…"`),
    // not marker-chip.ts's inline `.dm-marker-chip` — that CM6 decoration
    // only ever applies to un-widgeted raw CM6 text, which the rendered
    // surface never exposes (P1-1: every block is always a widget there).
    await waitFor(() => {
      const proseRoot = document.querySelector(".ProseMirror");
      expect(proseRoot).not.toBeNull();
    });
    expect(document.querySelector('[data-dm-marker-id="body-c-9"]')).not.toBeNull();
    expectNoTokenAndNoGitInDom();

    // P1-1: code view is the whole-document raw-markdown surface — it has NO
    // marker-chip decoration by design, so the `<!-- @draftmesh{} -->` bytes
    // are visible there as plain text. That's the intended behavior of a
    // "view the raw markdown" feature, not a leak — but the daemon-supplied
    // auth token must still never appear anywhere in the DOM even there.
    clickViewSource();

    const host = document.querySelector('[data-testid="cm-host"]') as
      | (HTMLElement & { __cmView?: EditorView })
      | null;
    expect(host?.__cmView).toBeTruthy();
    await waitFor(() => {
      expect(host!.__cmView!.state.doc.toString()).toContain("<!-- @draftmesh");
    });
    expect(document.querySelector(".dm-marker-chip")).toBeNull();
    expect(document.body.textContent ?? "").toContain("<!-- @draftmesh");
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
    assertNoToken();

    // This file reuses one fixed WS/DOC_PATH across every test (see the file
    // header), and doc-mode-memory.ts remembers mode per ws/path for the
    // rest of this test file's process — switch back to Viewing so a LATER
    // test reopening this same doc doesn't unexpectedly land in code view.
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
  });
});

// ---------------------------------------------------------------------------
// Scenario 2: degraded marker
// ---------------------------------------------------------------------------

describe("scenario 2: degraded marker — valid chip + 'comment unavailable' affordance", () => {
  it("prose and valid chip render; exactly one degraded affordance; no throw", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const m = marker({ id: "c-1", payload: { text: "Valid annotation." } });
    const fetchFn = makeRoutes(() =>
      docReadResponse({
        content: "# Title\n\nSome prose.",
        markers: [m],
        degradedCount: 1,
      })
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips and degraded indicators.
    await expandCommentsPanel();

    // Valid chip renders
    await waitFor(() => expect(screen.getByText("Valid annotation.")).toBeTruthy());

    // Exactly one "comment unavailable" note
    const unavailable = await screen.findAllByRole("note", { name: "comment unavailable" });
    expect(unavailable).toHaveLength(1);

    // Prose still present (heading visible in the prose root)
    const proseRoot2 = document.querySelector(".ProseMirror");
    expect(proseRoot2).not.toBeNull();
    expect(proseRoot2!.querySelector("h1, h2, h3, h4, h5, h6")).not.toBeNull();

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: orphaned marker
// ---------------------------------------------------------------------------

describe("scenario 3: orphaned marker — rendered in orphaned area, not inline in prose", () => {
  it("orphaned chip is in the Orphaned comments section; not injected into prose", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const orphaned = marker({ id: "o-1", orphaned: true, payload: { text: "Orphaned note." } });
    const fetchFn = makeRoutes(() =>
      docReadResponse({ content: "Some prose.", markers: [orphaned] })
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access the orphaned section.
    await expandCommentsPanel();

    // Orphaned section present
    const orphanedSection = await screen.findByRole("region", { name: "Orphaned comments" });
    expect(orphanedSection).toBeTruthy();

    // The chip is inside the orphaned section
    const chipInOrphaned = within(orphanedSection).getByText("Orphaned note.");
    expect(chipInOrphaned).toBeTruthy();

    // The prose container does NOT contain the orphaned marker's data attribute
    const proseRoot = document.querySelector(".ProseMirror");
    if (proseRoot !== null) {
      expect(proseRoot.querySelector('[data-dm-marker-id="o-1"]')).toBeNull();
    }

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

describe("issue #453: an open question whose quoted text a save removed", () => {
  it("lands in the Orphaned comments section with the 'The quoted text has changed' note", async () => {
    const question = marker({
      id: "q-orphan",
      type: "question",
      orphaned: true,
      anchor: "I have not decided",
      payload: { prompt: "When will you decide?" },
    });
    const fetchFn = makeRoutes(() =>
      docReadResponse({ content: "Pricing is settled at $10.", markers: [question] })
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    const orphanedSection = await screen.findByRole("region", { name: "Orphaned comments" });
    expect(within(orphanedSection).getByText("When will you decide?")).toBeTruthy();
    expect(orphanedSection.querySelector("[data-dm-chip-orphaned-note]")?.textContent).toContain(
      "The quoted text has changed"
    );
  });
});

// ---------------------------------------------------------------------------
// Scenario 4: 404 not_found
// ---------------------------------------------------------------------------

describe("scenario 4: 404 not_found — friendly state, back affordance, no git vocabulary", () => {
  it("alert shows the moved-or-deleted state (issue #602); no git", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const fetchFn = makeRoutes(() => notFoundResponse());
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const alert = await screen.findByRole("alert");
    // Issue #602: not_found is the moved-or-deleted state, naming the path —
    // never the bare envelope ("Not found") with no way out.
    expect(alert.textContent).toContain("This document was moved or deleted");
    expect(alert.textContent).toContain(DOC_PATH);
    expect(alert.textContent).not.toContain("Not found");
    expect(alert.hasAttribute("data-dm-doc-gone")).toBe(true);

    // No stack trace, no git vocabulary
    expect(document.body.textContent ?? "").not.toMatch(/\bgit\b|\bcommit\b|\boid\b|\bsha\b/i);

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: error-state escape hatch — the tree stays present in a failed
// document state and navigating to a loadable doc via the tree leaves the error
// (guards the only escape now that the Back button is removed — LAYOUT-007)
// ---------------------------------------------------------------------------

describe("scenario 3: error-state escape — tree remains the way out of a failed doc", () => {
  it("a doc that 404s shows the alert with the tree still present; selecting a loadable doc via the tree clears the error", async () => {
    const DOC_PATH_2 = "notes.md";

    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => notFoundResponse()),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH_2}`, () =>
        docReadResponse({ content: "# Notes\n\nWorld.", markers: [] })
      ),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
        docsPageResponse([doc(DOC_PATH), doc(DOC_PATH_2)], null)
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
      // contaminates the single role="alert" this test asserts on.
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // The failed doc renders its error alert (issue #602: the moved-or-deleted state)...
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("This document was moved or deleted");

    // ...and the tree is still present — the user is not stranded with Back gone
    expect(screen.getByRole("tree")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Back to documents" })).toBeNull();

    // Escape the error by selecting a loadable doc via the tree
    await openDocument(DOC_PATH_2);

    // The error alert is gone and the second doc's content renders
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
      const proseRoot = document.querySelector(".ProseMirror");
      expect(proseRoot).not.toBeNull();
      expect(proseRoot!.textContent).toContain("Notes");
    });

    expect(screen.getByRole("tree")).toBeTruthy();
    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Scenario 5a: 5k-line at-cap doc mounts and renders
// ---------------------------------------------------------------------------

describe("scenario 5a: 5k-line at-cap doc mounts and renders", () => {
  it("a 5000-line document renders without throwing (performance smoke)", async () => {
    const content = "line\n".repeat(5000);
    const fetchFn = makeRoutes(() => docReadResponse({ content, markers: [] }));
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // data-dm-render-root must be present (prose mounted)
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Scenario 5b: 413 payload_too_large
// ---------------------------------------------------------------------------

describe("scenario 5b: 413 payload_too_large — limit state from envelope copy", () => {
  it("alert shows 'Document exceeds the size limit (5 MB)'; no Try again (non-retryable); Back present", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const fetchFn = makeRoutes(() => payloadTooLargeResponse(5));
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Document exceeds the size limit (5 MB)");

    // Not retryable — no Try again button inside the alert
    expect(
      within(alert).queryByRole("button", { name: /try again/i })
    ).toBeNull();

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Edge case 6: zero-byte document
// ---------------------------------------------------------------------------

describe("edge 6: zero-byte doc — empty prose + 'No comments yet', versionId still held", () => {
  it("empty content shows empty-prose status; annotations show 'No comments yet'", async () => {
    const fetchFn = makeRoutes(() =>
      docReadResponse({ content: "", markers: [], versionId: "v-empty" })
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Empty-prose status note
    await waitFor(() =>
      expect(screen.getByText("This document is empty.")).toBeTruthy()
    );

    // WEB-008: expand the panel to see the "No comments yet" empty state.
    await expandCommentsPanel();

    // No comments yet state
    expect(screen.getByText(/No comments yet/)).toBeTruthy();

    // versionId not visible
    expect(document.body.textContent ?? "").not.toContain("v-empty");

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Edge case 7: all-degraded doc
// ---------------------------------------------------------------------------

describe("edge 7: all-degraded doc — prose renders, no valid chips, degraded indicators shown", () => {
  it("two degraded indicators render; no Annotation listitems", async () => {
    const fetchFn = makeRoutes(() =>
      docReadResponse({ content: "Prose.", markers: [], degradedCount: 2 })
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access degraded indicators.
    await expandCommentsPanel();

    await waitFor(() => {
      const notes = screen.getAllByRole("note", { name: "comment unavailable" });
      expect(notes).toHaveLength(2);
    });

    // No valid Comments listitems (WEB-008: inner chip list aria-label is now "Comments").
    // When no valid markers exist, the chip list is not rendered at all.
    const commentsList = screen.queryByRole("list", { name: "Comments" });
    if (commentsList !== null) {
      // If the list exists, it should have no chips (only degraded)
      expect(within(commentsList).queryAllByRole("listitem")).toHaveLength(0);
    }

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Edge case 8: duplicate-id markers — render as returned, no crash
// ---------------------------------------------------------------------------

describe("edge 8: duplicate-id markers render as returned, no crash", () => {
  it("two markers sharing the same id both render as listitems; no throw", async () => {
    const m1 = marker({ id: "dup", spliceByteOffset: 5, payload: { text: "First." } });
    const m2 = marker({ id: "dup", spliceByteOffset: 10, payload: { text: "Second." } });
    const fetchFn = makeRoutes(() =>
      docReadResponse({ content: "Prose.", markers: [m1, m2] })
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips. Inner list is now aria-label="Comments".
    await expandCommentsPanel();

    const list = await screen.findByRole("list", { name: "Comments" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Edge case 9: missing status renders as open
// ---------------------------------------------------------------------------

describe("edge 9: missing status renders as 'open'", () => {
  it("a marker with no status field shows status 'open' in the chip label", async () => {
    // Build a marker without status by casting through unknown
    const noStatusMarker: Annotation = {
      type: "comment",
      id: "c-no-status",
      author: "alice",
      status: undefined as unknown as "open",
      replies: [],
      payload: { text: "No status." },
      spliceByteOffset: 5,
    };
    const fetchFn = makeRoutes(() =>
      docReadResponse({ content: "Prose.", markers: [noStatusMarker] })
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips. Inner list is now aria-label="Comments".
    await expandCommentsPanel();

    // The chip label should contain "open" (defaulted by the store parser)
    const list = await screen.findByRole("list", { name: "Comments" });
    const chip = within(list).getByRole("listitem");
    // aria-label contains "open"
    expect(chip.getAttribute("aria-label") ?? "").toContain("open");

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Edge case 10: long thread — full reply thread renders, no pagination
// ---------------------------------------------------------------------------

describe("edge 10: long thread — full reply thread renders without pagination", () => {
  it("12 replies all render as listitems in the chip", async () => {
    const replies = Array.from({ length: 12 }, (_, i) => ({
      id: `r-${i}`,
      author: `user${i}`,
      text: `Reply number ${i}`,
    }));
    const m = marker({ replies });
    const fetchFn = makeRoutes(() =>
      docReadResponse({ content: "Prose.", markers: [m] })
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // WEB-008: expand the panel to access chips and their reply threads.
    await expandCommentsPanel();

    const repliesList = await screen.findByRole("list", { name: "Replies" });
    const replyItems = within(repliesList).getAllByRole("listitem");
    expect(replyItems).toHaveLength(12);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Edge case 11: 500 server_error — retryable, Try again offered
// ---------------------------------------------------------------------------

describe("edge 11: 500 server_error — retryable copy from envelope, Try again offered", () => {
  it("alert shows envelope message; Try again button present", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    const fetchFn = makeRoutes(() => serverErrorResponse());
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    const alert = await screen.findByRole("alert");
    // Envelope message verbatim.
    expect(alert.textContent).toContain("Something went wrong on DraftMesh's end");
    // This is a failed READ — nothing was written, so there is nothing local to
    // reassure anyone about, and sync was never the caller. The old string
    // asserted both to someone who had merely failed to open a document.
    expect((alert.textContent ?? "").toLowerCase()).not.toContain("saved locally");
    expect((alert.textContent ?? "").toLowerCase()).not.toContain(
      "sync is temporarily unavailable"
    );

    // Retryable — Try again button present
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();

    expectNoTokenAndNoGitInDom();
    assertNoToken();
  });
});

// ---------------------------------------------------------------------------
// Edge case 12: tree-based navigation switches the open document
// ---------------------------------------------------------------------------

describe("edge 12: tree navigation — selecting a different leaf switches the open document", () => {
  it("with no Back button, the tree still renders and selecting another tree item changes the open document", async () => {
    const DOC_PATH_2 = "notes.md";

    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: "# Doc\n\nHello.", markers: [] })
      ),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH_2}`, () =>
        docReadResponse({ content: "# Notes\n\nWorld.", markers: [] })
      ),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
        docsPageResponse([doc(DOC_PATH), doc(DOC_PATH_2)], null)
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Wait for first doc view to appear (prose root present)
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    // No Back button present
    expect(screen.queryByRole("button", { name: "Back to documents" })).toBeNull();

    // The tree is still visible
    expect(screen.getByRole("tree")).toBeTruthy();

    // Select the second document via tree navigation
    await openDocument(DOC_PATH_2);

    // The second document's content is now shown in the prose root
    await waitFor(() => {
      const proseRoot = document.querySelector(".ProseMirror");
      expect(proseRoot).not.toBeNull();
      expect(proseRoot!.textContent).toContain("Notes");
    });

    // Tree remains present after navigation
    expect(screen.getByRole("tree")).toBeTruthy();

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Edge case 13: telemetry privacy — no path/content/marker body in tags
// ---------------------------------------------------------------------------

describe("edge 13: telemetry privacy — web.doc.view tags carry no content/marker body", () => {
  it("recorded web.doc.view tag objects contain only counts/codes/event keys", async () => {
    const SENSITIVE_PATH = DOC_PATH;
    const SENSITIVE_CONTENT = "sensitive-content-unique-string";
    const MARKER_BODY = "secret-marker-body-unique-string";

    const recordedTags: unknown[] = [];
    const telemetry: Telemetry = {
      emit(_event, tags) {
        if (_event === "web.doc.view") {
          recordedTags.push(tags);
        }
      },
    };

    const m = marker({ payload: { text: MARKER_BODY } });
    const fetchFn = makeRoutes(() =>
      docReadResponse({ content: SENSITIVE_CONTENT, markers: [m] })
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store, telemetry);
    await pickWorkspace();
    await openDocument(DOC_PATH);

    // Wait for doc to load
    await waitFor(() => expect(recordedTags.length).toBeGreaterThan(0));

    for (const tags of recordedTags) {
      const serialized = JSON.stringify(tags ?? {});
      expect(serialized).not.toContain(SENSITIVE_PATH);
      expect(serialized).not.toContain(SENSITIVE_CONTENT);
      expect(serialized).not.toContain(MARKER_BODY);
      // Should only contain: ws, event, degradedCount, orphanedCount, errorCode
    }

    expectNoTokenAndNoGitInDom();
  });
});
