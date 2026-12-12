// @vitest-environment jsdom
//
// #313 D1/D2, THE WIRING: the tab is named after the open document, and every
// Files-tree document row offers an "Open in a new tab" link.
//
// The whole shell rather than the parts. `documentTitleFor` and the anchor's
// DOM contract have their own suites, and both would stay green while nothing
// ever called them — what is only provable here is that the title follows the
// shell's derived `selectedDoc` (INCLUDING back to the bare product name when
// the last document closes: a set-only effect leaves a stale document name
// sitting over the workspace landing page), and that the row's href is built
// from origin + pathname rather than from this tab's own address.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { buildDeepLinkHref } from "../src/workspaces/deep-link-param";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  marker,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

const WS = wsSummary({ ws: "01WSTABTITLE000000000000", path: "/Users/maya/tab-title" });
const ROOT_DOC = "guide.md";
// Nested on purpose: the tab must carry the BASENAME, which is what the tree
// row and the document toolbar show. A full path truncates to nothing useful
// in a tab strip, which is the whole point of the change.
const NESTED_DOC = "specs/auth-design.md";
const CONTENT = "# Guide\n\nBody.\n";
const MARKER = marker({ id: "c-first", spliceByteOffset: 2, payload: { text: "a note" } });

function docItem(path: string) {
  return { path, byteSize: 512, modifiedAt: "2026-09-01T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

/** Exact paths: a document read can no longer fall into the doc-list route. */
function makeFetch(): typeof fetch {
  return mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${ROOT_DOC}`, () =>
      docReadResponse({ content: CONTENT, markers: [MARKER], versionId: "V1" })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${NESTED_DOC}`, () =>
      docReadResponse({ content: CONTENT, markers: [], versionId: "V1" })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([docItem(ROOT_DOC), docItem(NESTED_DOC)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  ) as unknown as typeof fetch;
}

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(): Promise<void> {
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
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
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName));
    if (leaf == null) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/**
 * The row action's anchor for `path`. Epic #406 Phase 3 moved the row actions
 * into a per-row "⋯" menu, so the anchor exists only once that menu is open.
 */
async function newTabAnchor(path: string): Promise<HTMLAnchorElement> {
  const more = await waitFor(() => {
    const el = document.querySelector(`[data-dm-row-menu="${path}"]`);
    if (el == null) throw new Error(`no row menu button for ${path}`);
    return el as HTMLElement;
  });
  await act(async () => {
    more.click();
  });
  const a = document.querySelector(
    `a[data-dm-open-new-tab="${path}"]`
  ) as HTMLAnchorElement | null;
  if (a == null) throw new Error(`no open-in-new-tab anchor for ${path}`);
  return a;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

// ---------------------------------------------------------------------------
// D1 — the tab title follows the open document
// ---------------------------------------------------------------------------

describe("#313 D1 — the tab is named after the open document", () => {
  it("names the tab on open and puts the bare product name back when the last document closes", async () => {
    await renderAndSettle(storeWith(makeFetch()));

    // Nothing open: the landing/picker surface is the bare product name.
    expect(document.title).toBe("DraftMesh");

    await pickWorkspace();
    await openDocument(ROOT_DOC);
    await waitFor(() => {
      expect(document.title).toBe(`${ROOT_DOC} \u2014 DraftMesh`);
    });

    // Closing the last document — the header's Map entry clears the nav stack,
    // which is what makes `selectedDoc` null again. The null arm is the half a
    // set-only effect gets wrong, so this is the assertion that matters.
    fireEvent.click(await screen.findByTestId("header-map-trigger"));
    await waitFor(() => {
      expect(document.title).toBe("DraftMesh");
    });
  });

  it("uses the document's BASENAME, not its workspace-relative path", async () => {
    // Through a deep link rather than the tree: a nested row lives behind a
    // collapsed folder, and the document that opens is the same either way.
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${encodeURIComponent(NESTED_DOC)}`);
    await renderAndSettle(storeWith(makeFetch()));

    await waitFor(() => {
      expect(document.title).toBe(`auth-design.md \u2014 DraftMesh`);
    });
    // The path itself never reaches the tab strip.
    expect(document.title).not.toContain("specs/");
  });
});

// ---------------------------------------------------------------------------
// D2 — the Files tree's "Open in a new tab" link
// ---------------------------------------------------------------------------

describe("#313 D2 — the Files tree row links to the document", () => {
  it("builds the row's href from origin + pathname, as a real new-tab link", async () => {
    await renderAndSettle(storeWith(makeFetch()));
    await pickWorkspace();

    const anchor = await newTabAnchor(ROOT_DOC);
    expect(anchor.getAttribute("href")).toBe(
      buildDeepLinkHref(`${window.location.origin}${window.location.pathname}`, {
        ws: WS.ws,
        docPath: ROOT_DOC,
        section: null,
      })
    );
    // A real link, so the browser's own middle-click / modifier-click /
    // "copy link address" affordances all work.
    expect(anchor.getAttribute("target")).toBe("_blank");
    expect(anchor.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("never inherits THIS tab's marker param into a link about a document", async () => {
    // The defect the `origin + pathname` base exists to prevent: with
    // `window.location.href` as the base, every row's link would carry this
    // tab's `?marker=`, and the new tab would run the comment-reveal pipeline
    // for an annotation that belongs to a different visit.
    window.history.pushState(
      null,
      "",
      `/?openWs=${WS.ws}&doc=${ROOT_DOC}&marker=${MARKER.id}`
    );
    await renderAndSettle(storeWith(makeFetch()));

    // The boot link is still in this tab's address (that is #313 site (a)) —
    // so this is the live version of the hazard, not a contrived one.
    await waitFor(() => {
      expect(window.location.href).toContain(`marker=${MARKER.id}`);
    });

    const anchor = await newTabAnchor(ROOT_DOC);
    expect(anchor.getAttribute("href")).not.toContain("marker");
    expect(anchor.getAttribute("href")).toBe(
      buildDeepLinkHref(`${window.location.origin}${window.location.pathname}`, {
        ws: WS.ws,
        docPath: ROOT_DOC,
        section: null,
      })
    );

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});
