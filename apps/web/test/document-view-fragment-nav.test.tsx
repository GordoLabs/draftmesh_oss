// @vitest-environment jsdom
//
// Integration test for LINK-NAV fragment scroll:
// clicking an internal .md link with a #fragment navigates to the target doc,
// resolves the fragment against the target's headings (resolveSectionAnchor),
// and reveals the resolved heading by scrolling the CM6 EditorView to its
// source offset and applying the transient highlight (document-view.tsx's
// revealSection) — never via a DOM `#id` query, which would silently no-op
// for a heading CM6 hasn't mounted yet (below-the-fold content).
//
// requestAnimationFrame is stubbed synchronously (same pattern as
// inplace-comment-layer.test.tsx) so the rAF-scheduled reveal fires immediately
// inside act(), making the assertion deterministic without sleep.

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
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

// #1460 U4: Read is the PM surface. A reveal moves its selection, and
// ProseMirror's scroll-to-selection reaches for Range geometry jsdom does not
// implement — same minimal polyfills as the other PM-surface specs.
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
// Fixed workspace + two documents
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSLNKNAV0000000000000AA", path: "/Users/maya/link-nav-test" });
const SOURCE_PATH = "source.md";
const TARGET_PATH = "target.md";

// Source doc: a single internal link whose fragment matches a heading in target.md
const SOURCE_CONTENT = "# Source\n\n[Jump to section](target.md#my-section)\n";
// Target doc: heading whose text rehype-slug slugifies to "my-section" — a
// LONG document (many filler sections first) so "My Section" starts well
// below the fold. The CM6 live-preview surface only mounts block widgets
// near the viewport, so this exercises bug #2's fix: revealSection must
// scroll the CM6 EditorView to the resolved SOURCE OFFSET (forcing that
// region to render) rather than DOM-querying an `#id` that, for
// below-the-fold content, doesn't exist in the DOM yet.
function longTargetContent(): string {
  let out = "";
  for (let i = 1; i <= 40; i++) {
    out += `## Filler ${i}\n\nFiller body text ${i}.\n\n`;
  }
  out += "## My Section\n\nSection content here.\n";
  return out;
}
const TARGET_CONTENT = longTargetContent();

// Second workspace: source link's fragment no longer matches any heading in
// target.md (renamed/deleted) — exercises the "section not found" notice.
const WS2 = wsSummary({ ws: "01WSLNKNAV0000000000000BB", path: "/Users/maya/link-nav-missing" });
const SOURCE_CONTENT_MISSING = "# Source\n\n[Jump to section](target.md#does-not-exist)\n";

function docItem(path: string) {
  return { path, byteSize: 512, modifiedAt: "2026-06-29T10:00:00.000Z" };
}

function makeDocResponse(content: string, versionId: string): Response {
  return new Response(
    JSON.stringify({
      content,
      markers: [],
      degradedCount: 0,
      duplicateIdCount: 0,
      versionId,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

// ---------------------------------------------------------------------------
// Store helper
// ---------------------------------------------------------------------------

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

// ---------------------------------------------------------------------------
// requestAnimationFrame stub — runs the callback synchronously so the
// rAF-scheduled querySelector+scrollIntoView fires immediately inside act().
// Mirrors the pattern in inplace-comment-layer.test.tsx.
// ---------------------------------------------------------------------------

function installSyncRaf(): void {
  vi.stubGlobal(
    "requestAnimationFrame",
    (cb: FrameRequestCallback): number => {
      cb(performance.now());
      return 0;
    }
  );
  vi.stubGlobal("cancelAnimationFrame", (_id: number): void => {});
}

// ---------------------------------------------------------------------------
// Render + navigation helpers (same pattern as document-view-inline-comments)
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  // DocumentView is a lazy chunk (#666). Load it before rendering so its cold
  // transform is not spent inside the 1s findByRole/waitFor budget below.
  await import("../src/ui/document-view");
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(wsPath: string = WS.path): Promise<void> {
  const lastSegment = wsPath.split("/").filter((s) => s.length > 0).pop() ?? wsPath;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox).getAllByRole("option").find(
      (o) => (o.textContent ?? "").includes(lastSegment)
    );
    if (option == null) throw new Error(`no workspace option for ${lastSegment}`);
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
    if (leaf == null) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Fragment scroll test
// ---------------------------------------------------------------------------

describe("LINK-NAV: fragment scroll after internal link navigation", () => {
  beforeEach(() => {
    installSyncRaf();
  });

  it("reveals the matching heading (CM6 scroll + highlight) after navigating to a doc with a #fragment", async () => {
    // jsdom does not implement scrollIntoView — the DOM one is no longer
    // called by the reveal path (it now scrolls via the CM6 EditorView, see
    // document-view.tsx's revealSection), but stub it defensively so any
    // OTHER code path that still calls it during this flow doesn't throw.
    (Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = vi.fn();

    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${SOURCE_PATH}`, () => makeDocResponse(SOURCE_CONTENT, "v-source")),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${TARGET_PATH}`, () => makeDocResponse(TARGET_CONTENT, "v-target")),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
        docsPageResponse([docItem(SOURCE_PATH), docItem(TARGET_PATH)], null)
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );

    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(SOURCE_PATH);

    // Source doc is rendered. Find and click the internal link.
    const link = await screen.findByRole("link", { name: "Jump to section" });
    await act(async () => {
      fireEvent.click(link, { button: 0 });
    });

    // After the target doc loads and the scroll effect runs (with sync rAF),
    // the resolved heading — found by data-sourcepos offset, never by #id
    // (see revealSection/findHeadingElementAtOffset) — gets the transient
    // highlight class. This is the observable outcome of the CM6-scroll +
    // offset-based reveal path (bug #2's fix): the reveal no longer depends
    // on a DOM `#id` query, which would silently no-op for a heading CM6
    // hasn't mounted yet.
    await waitFor(() => {
      const heading = screen.getByRole("heading", { name: "My Section" });
      expect(heading.classList.contains("dm-section-highlight")).toBe(true);
    });

    // Accessibility: keyboard/AT users land where sighted users land, not
    // just at a scrolled-but-unfocused element. #1460 U4: Read is the PM
    // surface, so focus is PM-NATIVE (see document-view-pm-section-reveal):
    // the read-only surface's ROOT takes DOM focus — never an inner heading,
    // whose stamped focus PM's DOM observer would fight — and the heading is
    // inside it.
    await waitFor(() => {
      const heading = screen.getByRole("heading", { name: "My Section" });
      const root = document.querySelector(".ProseMirror");
      expect(document.activeElement).toBe(root);
      expect(root!.contains(heading)).toBe(true);
    });

    // ...and the sr-only aria-live region announces the section by name for
    // users who don't visually track the scroll + highlight cue.
    await waitFor(() => {
      const liveRegion = Array.from(document.querySelectorAll('[aria-live="polite"]')).find((el) =>
        (el.textContent ?? "").includes("Scrolled to")
      );
      expect(liveRegion).not.toBeUndefined();
      expect(liveRegion?.textContent ?? "").toContain("My Section");
    });
  });

  it("shows a non-blocking notice and does not reveal any section when the fragment no longer resolves", async () => {
    (Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = vi.fn();

    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS2.ws}/docs/${SOURCE_PATH}`, () => makeDocResponse(SOURCE_CONTENT_MISSING, "v-source")),
      http.get(`*/v1/workspaces/${WS2.ws}/docs/${TARGET_PATH}`, () => makeDocResponse(TARGET_CONTENT, "v-target")),
      http.get(`*/v1/workspaces/${WS2.ws}/docs`, () =>
        docsPageResponse([docItem(SOURCE_PATH), docItem(TARGET_PATH)], null)
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([WS2])),
      http.get("*/v1/info", () => infoResponse())
    );

    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));
    await pickWorkspace(WS2.path);
    await openDocument(SOURCE_PATH);

    const link = await screen.findByRole("link", { name: "Jump to section" });
    await act(async () => {
      fireEvent.click(link, { button: 0 });
    });

    // The target doc opens at the top (no section revealed) and the
    // non-blocking "section not found" notice appears — never an error
    // screen/boundary.
    const notice = await waitFor(() => {
      const el = document.querySelector("[data-dm-section-not-found]");
      if (el == null) throw new Error("no not-found notice rendered");
      return el as HTMLElement;
    });
    expect(document.querySelector(".dm-section-highlight")).toBeNull();

    // Accessibility: the notice is announced (role="status" + aria-live), not
    // silently hidden from assistive tech.
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.getAttribute("aria-live")).toBe("polite");
    expect(notice.getAttribute("aria-hidden")).not.toBe("true");
  });
});

// ---------------------------------------------------------------------------
// Regression: an indented ATX heading (0-3 leading spaces, still valid
// CommonMark) must reveal ITSELF, not the preceding heading.
//
// resolveSectionAnchor's `start` is the heading's LINE start (includes the
// indent), while the rendered heading's `data-sourcepos` starts at the `#`
// (after the indent is consumed) — so an indented heading's own sourcepos is
// a few characters AHEAD of the resolved offset. Before the fix,
// findHeadingElementAtOffset's `<=` fallback excluded the indented heading
// entirely (its sourcepos start is > offset) and fell back to the PRECEDING
// heading instead.
// ---------------------------------------------------------------------------

const WS3 = wsSummary({ ws: "01WSLNKNAV0000000000000CC", path: "/Users/maya/link-nav-indented" });
const SOURCE_CONTENT_INDENTED = "# Source\n\n[Jump to section](target.md#indented-section)\n";
const TARGET_CONTENT_INDENTED =
  "## Preceding Section\n\nContent in the preceding section.\n\n" +
  "  ## Indented Section\n\nContent in the indented section.\n";

describe("LINK-NAV: indented ATX heading fragment resolution", () => {
  beforeEach(() => {
    installSyncRaf();
  });

  it("reveals the indented heading itself, not the preceding one", async () => {
    (Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = vi.fn();

    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS3.ws}/docs/${SOURCE_PATH}`, () => makeDocResponse(SOURCE_CONTENT_INDENTED, "v-source")),
      http.get(`*/v1/workspaces/${WS3.ws}/docs/${TARGET_PATH}`, () => makeDocResponse(TARGET_CONTENT_INDENTED, "v-target")),
      http.get(`*/v1/workspaces/${WS3.ws}/docs`, () =>
        docsPageResponse([docItem(SOURCE_PATH), docItem(TARGET_PATH)], null)
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([WS3])),
      http.get("*/v1/info", () => infoResponse())
    );

    await renderAndSettle(storeWith(fetchFn as unknown as typeof fetch));
    await pickWorkspace(WS3.path);
    await openDocument(SOURCE_PATH);

    const link = await screen.findByRole("link", { name: "Jump to section" });
    await act(async () => {
      fireEvent.click(link, { button: 0 });
    });

    await waitFor(() => {
      const heading = screen.getByRole("heading", { name: "Indented Section" });
      expect(heading.classList.contains("dm-section-highlight")).toBe(true);
    });

    // The preceding heading must NOT be the one that got highlighted/focused.
    const precedingHeading = screen.getByRole("heading", { name: "Preceding Section" });
    expect(precedingHeading.classList.contains("dm-section-highlight")).toBe(false);
    expect(document.activeElement).not.toBe(precedingHeading);
  });
});
