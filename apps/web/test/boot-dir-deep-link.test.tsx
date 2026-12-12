// @vitest-environment jsdom
//
// Boot-time directory-deep-link (`?openWs=<ws>&dir=<path>`) tests, mirroring
// boot-deep-link.test.tsx's harness for the document case.
//
// The behaviour under test: the linked workspace is selected, its docs store
// is warmed, and the Files tree is expanded all the way down to the linked
// folder — every ancestor included, since a collapsed ancestor keeps the
// subtree out of the DOM entirely.
//
// Precedence: a URL carrying BOTH `doc` and `dir` is a document link. Exactly
// one boot effect may claim it, or the workspace is double-selected and
// web.workspace.auto_open is emitted twice.

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { openWorkspacePicker } from "./shell-test-utils";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

const WS = wsSummary({ ws: "01WSDIRDEEPLINKBOOT000000", path: "/Users/maya/dir-link-boot" });

// A nested document, so the tree has a three-deep folder chain to expand.
const NESTED_DOC = "specs/api/retention.md";
const ROOT_DOC = "readme.md";
// A sibling chain that must stay COLLAPSED — proves the boot expands the
// linked chain specifically, not the whole tree.
const SIBLING_DOC = "notes/draft.md";

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

function docsPage(): Response {
  return docsPageResponse(
    [
      { path: ROOT_DOC, byteSize: 512, modifiedAt: "2026-08-01T10:00:00.000Z" },
      { path: NESTED_DOC, byteSize: 1024, modifiedAt: "2026-08-01T10:00:00.000Z" },
      { path: SIBLING_DOC, byteSize: 256, modifiedAt: "2026-08-01T10:00:00.000Z" },
    ],
    null
  );
}

function makeRoutedFetch(
  workspaces: WorkspaceSummary[],
  docHandler?: () => Response | Promise<Response>,
  docsListHandler: () => Response | Promise<Response> = docsPage
): ReturnType<typeof mswFetch> {
  return mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsListHandler()),
    ...(docHandler !== undefined
      ? [http.get(`*/v1/workspaces/${WS.ws}/docs/${NESTED_DOC}`, () => docHandler())]
      : []),
    http.get("*/v1/workspaces", () => workspacesResponse(workspaces)),
    http.get("*/v1/info", () => infoResponse())
  );
}

/** The visible folder rows of the Files tree, by folder path. */
function visibleFolderPaths(): string[] {
  return Array.from(document.querySelectorAll("[data-dm-folder-path]")).map(
    (el) => el.getAttribute("data-dm-folder-path") ?? ""
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

// ---------------------------------------------------------------------------
// Membership hit — the full ancestor chain expands
// ---------------------------------------------------------------------------

describe("boot dir deep link: workspace found", () => {
  it("selects the workspace and expands the tree down to the linked directory", async () => {
    window.history.pushState(null, "", `/?openWs=${WS.ws}&dir=${encodeURIComponent("specs/api")}`);

    await renderAndSettle(storeWith(makeRoutedFetch([WS])));

    // The linked folder's own row is visible, which is only possible when its
    // ancestor ("specs") is expanded too.
    await waitFor(() => {
      expect(visibleFolderPaths()).toEqual(expect.arrayContaining(["specs", "specs/api"]));
    });

    // And the folder's CONTENTS are revealed — the point of the link.
    await screen.findByText("retention.md");

    // Scope: only the linked chain expands. The sibling folder is still shown
    // (it is a root-level row) but stays COLLAPSED — a seed that expanded
    // everything would reveal its contents too.
    expect(visibleFolderPaths()).toContain("notes");
    expect(screen.queryByText("draft.md")).toBeNull();

    // The workspace is selected in the rail.
    const listbox = await openWorkspacePicker();
    await waitFor(() => {
      const selected = within(listbox)
        .getAllByRole("option")
        .filter((o) => o.getAttribute("aria-selected") === "true");
      expect(selected.length).toBe(1);
    });

    // No error surface: a directory link is not a broken link.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.querySelector("[data-dm-deeplink-ws-not-found]")).toBeNull();

    // The link stays shareable — openWs and dir are NOT stripped.
    expect(window.location.search).toContain("openWs");
    expect(window.location.search).toContain("dir=");

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("normalizes a messy path so the keys still match the tree's folder paths", async () => {
    window.history.pushState(
      null,
      "",
      `/?openWs=${WS.ws}&dir=${encodeURIComponent("/specs//api/")}`
    );

    await renderAndSettle(storeWith(makeRoutedFetch([WS])));

    await screen.findByText("retention.md");
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("expands once the doc list arrives, even when it lands after the boot effect", async () => {
    // The effect fires on workspacesState === "loaded" and seeds the keys
    // unconditionally — it must NOT depend on the folder node existing yet.
    // Holding the docs page open until after the workspace list resolves is
    // the ordering that would break an existence check.
    window.history.pushState(null, "", `/?openWs=${WS.ws}&dir=${encodeURIComponent("specs/api")}`);

    let releaseDocs = (): void => {};
    const docsGate = new Promise<void>((resolve) => {
      releaseDocs = resolve;
    });

    const fetchFn = makeRoutedFetch([WS], undefined, async () => {
      await docsGate;
      return docsPage();
    });

    await renderAndSettle(storeWith(fetchFn));

    // The tree has no folder rows yet — the docs page is still in flight.
    expect(visibleFolderPaths()).toEqual([]);

    await act(async () => {
      releaseDocs();
      await docsGate;
    });

    await screen.findByText("retention.md");
    expect(visibleFolderPaths()).toEqual(expect.arrayContaining(["specs", "specs/api"]));

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("no-ops quietly when the directory has no folder node (nothing to expand)", async () => {
    // Folder nodes are derived from the doc list, so a real on-disk directory
    // with no synced docs simply has no node. That is not an error.
    window.history.pushState(null, "", `/?openWs=${WS.ws}&dir=${encodeURIComponent("ghost/dir")}`);

    await renderAndSettle(storeWith(makeRoutedFetch([WS])));

    // The workspace still opens normally and the tree renders.
    await screen.findByText(ROOT_DOC);
    expect(visibleFolderPaths()).not.toContain("ghost");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.querySelector("[data-dm-deeplink-ws-not-found]")).toBeNull();

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// Membership miss — notice, and no grant fallback
// ---------------------------------------------------------------------------

describe("boot dir deep link: workspace not found", () => {
  it("shows the dismissible not-found notice and never renders a tree for it", async () => {
    window.history.pushState(null, "", `/?openWs=GHOST&dir=${encodeURIComponent("specs/api")}`);

    await renderAndSettle(storeWith(makeRoutedFetch([WS])));

    const notice = await waitFor(() => {
      const el = document.querySelector("[data-dm-deeplink-ws-not-found]");
      if (el == null) throw new Error("no ws-not-found notice rendered");
      return el as HTMLElement;
    });
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.getAttribute("aria-live")).toBe("polite");

    // Unlike the document deep link, a directory miss has NO grant fallback:
    // nothing about GHOST's contents is fetched or rendered.
    expect(document.body.textContent ?? "").not.toContain("retention.md");
    expect(screen.queryByRole("alert")).toBeNull();

    const dismissBtn = within(notice).getByRole("button", { name: "Dismiss" });
    await act(async () => {
      dismissBtn.click();
    });
    await waitFor(() => {
      expect(document.querySelector("[data-dm-deeplink-ws-not-found]")).toBeNull();
    });

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// Precedence — doc wins over dir, and exactly one effect claims the boot
// ---------------------------------------------------------------------------

describe("boot dir deep link: doc + dir together", () => {
  it("lets the document link own the boot, emitting auto_open exactly once", async () => {
    window.history.pushState(
      null,
      "",
      `/?openWs=${WS.ws}&doc=${encodeURIComponent(NESTED_DOC)}&dir=${encodeURIComponent("specs")}`
    );

    const emit = vi.fn();
    const store = storeWith(
      makeRoutedFetch([WS], () => docReadResponse({ content: "# Retention\n" }))
    );

    render(<App store={store} telemetry={{ emit }} />);
    await act(async () => {
      await store.connect();
    });

    await waitFor(() => {
      const autoOpens = emit.mock.calls.filter(([name]) => name === "web.workspace.auto_open");
      expect(autoOpens.length).toBe(1);
      expect(autoOpens[0]?.[1]).toEqual({ outcome: "selected" });
    });

    // Neither effect stripped the params — the URL stays shareable.
    expect(window.location.search).toContain("openWs");

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});
