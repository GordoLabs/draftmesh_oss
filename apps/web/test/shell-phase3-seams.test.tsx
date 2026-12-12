// @vitest-environment jsdom
//
// Epic #406 Phase 3 — the shell seams ProtectedShell left unwired.
//
// Every case here is an APP-LEVEL case on purpose. The three components
// involved (NewDocumentDialog, SettingsMenu, WorkspaceFileTree) each already
// have unit suites proving they honour the prop; what none of them can prove
// is that the shell actually hands it over. A prop declared, documented, and
// never passed looks exactly like a working feature from inside the component
// and exactly like a missing one from inside the app — these are the tests
// that can tell the two apart.
//
//   A2(a) the selected workspace's `kind` reaches the New-document dialog, so
//         a dashboard workspace opens on HTML with the formats inline instead
//         of offering Markdown and hiding the real choice behind a disclosure;
//   A2(c) "Copy link" on a document row works at all, and the manual-copy
//         fallback renders under the row that produced it and nowhere else;
//   A3    the brand lockup IS a Home control, sharing one handler with the
//         icon button beside the workspace switcher.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  identityResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

const WS_ID = "01WSPHASE3SEAMS000000000A";
const NESTED_DOC = "specs/api/retention.md";
const ROOT_DOC = "alpha.md";

function summary(over?: Partial<WorkspaceSummary>): WorkspaceSummary {
  return wsSummary({ ws: WS_ID, path: "/Users/maya/phase3", ...over });
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

function makeFetch(opts: {
  ws?: WorkspaceSummary;
  /** More rows after `ws` — issue #447 opens a workspace that is the ONLY one. */
  others?: WorkspaceSummary[];
  docPaths?: string[];
}): typeof fetch {
  const ws = opts.ws ?? summary();
  const docPaths = opts.docPaths ?? [ROOT_DOC, NESTED_DOC];
  return mswFetch(
    http.get(`*/v1/workspaces/${WS_ID}/docs/${NESTED_DOC}`, () => docReadResponse({ content: "# Retention\n" })),
    http.get(`*/v1/workspaces/${WS_ID}/docs/${ROOT_DOC}`, () => docReadResponse({ content: "# Alpha\n" })),
    http.get(`*/v1/workspaces/${WS_ID}/docs`, () =>
      docsPageResponse(
        docPaths.map((path) => ({ path, byteSize: 64, modifiedAt: "2026-08-01T10:00:00.000Z" })),
        null
      )
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([ws, ...(opts.others ?? [])])),
    http.get("*/v1/identity", () => identityResponse()),
    http.get("*/v1/info", () => infoResponse())
  );
}

/** Boot into the workspace and settle once the Files tree is on screen. */
async function renderShell(opts: {
  ws?: WorkspaceSummary;
  docPaths?: string[];
  dir?: string;
} = {}): Promise<void> {
  const query = opts.dir === undefined ? "" : `&dir=${encodeURIComponent(opts.dir)}`;
  window.history.pushState(null, "", `/?openWs=${WS_ID}${query}`);
  const store = storeWith(makeFetch(opts));
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await screen.findByRole("tree", { name: "Files" });
}

// jsdom ships no Clipboard API — the same stubs copy-folder-link.test.tsx uses.
function stubClipboardFailure(): void {
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError")),
    },
    writable: true,
    configurable: true,
  });
}

function stubClipboardSuccess(): ReturnType<typeof vi.fn> {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    writable: true,
    configurable: true,
  });
  return writeText;
}

/** Open a tree row's "⋯" menu and return the item carrying `dataAttr`. */
async function rowMenuItem(rowPath: string, dataAttr: string): Promise<HTMLElement> {
  const more = await waitFor(() => {
    const el = document.querySelector(`[data-dm-row-menu="${rowPath}"]`);
    if (el === null) throw new Error(`no "⋯" for ${rowPath}`);
    return el as HTMLElement;
  });
  await act(async () => {
    more.click();
  });
  const item = document.querySelector(`[${dataAttr}="${rowPath}"]`);
  if (item === null) throw new Error(`no ${dataAttr} item for ${rowPath}`);
  return item as HTMLElement;
}

function accountPanel(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
  return screen.getByRole("dialog", { name: "Account" });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

// ---------------------------------------------------------------------------
// A2(a) — the workspace's kind reaches the New-document dialog
// ---------------------------------------------------------------------------

describe("New document: the workspace's kind reaches the dialog", () => {
  async function openNewDocument(): Promise<HTMLElement> {
    const button = await screen.findByTestId("files-new-document");
    await act(async () => {
      fireEvent.click(button);
    });
    return screen.getByTestId("new-document-dialog");
  }

  it("preselects HTML with the formats inline in a dashboard workspace", async () => {
    await renderShell({ ws: summary({ kind: "dashboard" }) });
    const dialog = await openNewDocument();

    // A dashboard workspace's documents ARE HTML, so that is what the dialog
    // opens on — not Markdown with the real answer one disclosure away.
    expect(
      (within(dialog).getByTestId("new-document-type-html") as HTMLInputElement).checked
    ).toBe(true);
    expect(
      (within(dialog).getByTestId("new-document-type-markdown") as HTMLInputElement).checked
    ).toBe(false);
    // Inline: the "Other format…" disclosure is gone, the rows are just there.
    expect(within(dialog).getByTestId("new-document-other-formats")).toBeTruthy();
    expect(within(dialog).queryByTestId("new-document-other-format")).toBeNull();
  });

  it("keeps Markdown behind its disclosure in an ordinary workspace", async () => {
    // The control arm. Without it the case above passes against a dialog that
    // ignores `workspaceKind` and simply always shows HTML.
    await renderShell({ ws: summary({ kind: null }) });
    const dialog = await openNewDocument();

    expect(
      (within(dialog).getByTestId("new-document-type-markdown") as HTMLInputElement).checked
    ).toBe(true);
    expect(within(dialog).getByTestId("new-document-other-format")).toBeTruthy();
    expect(within(dialog).queryByTestId("new-document-other-formats")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// A2(c) — "Copy link" on a document row, and where the fallback renders
// ---------------------------------------------------------------------------

describe("Copy link from a Files-tree row", () => {
  it("copies a document deep link from a leaf row's menu", async () => {
    const writeText = stubClipboardSuccess();
    await renderShell({ docPaths: [ROOT_DOC] });

    const item = await rowMenuItem(ROOT_DOC, "data-dm-copy-doc-link");
    await act(async () => {
      item.click();
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const href = new URL(writeText.mock.calls[0]?.[0] as string);
    expect(href.searchParams.get("openWs")).toBe(WS_ID);
    expect(href.searchParams.get("doc")).toBe(ROOT_DOC);
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("renders the manual-copy fallback under the document row it came from, and nowhere else", async () => {
    stubClipboardFailure();
    await renderShell({ dir: "specs/api" });

    const item = await rowMenuItem(NESTED_DOC, "data-dm-copy-doc-link");
    await act(async () => {
      item.click();
    });

    const fallback = await waitFor(() => {
      const all = document.querySelectorAll("[data-dm-copy-folder-link-fallback]");
      if (all.length === 0) throw new Error("no manual-copy fallback");
      return all;
    });
    // Exactly one — the pane-bottom strip that used to duplicate it is gone.
    expect(fallback).toHaveLength(1);
    const strip = fallback[0] as HTMLElement;
    // Named for what it holds: a document link, not a folder link.
    expect(within(strip).getByLabelText("Document link")).toBeTruthy();

    // The strip's OWN row is the leaf's <li>. Asserted as identity rather than
    // containment: every ancestor folder <li> "contains" it too, so a
    // containment check would pass against a strip parked anywhere above.
    const leafLi = document.querySelector(`[data-dm-row-menu="${NESTED_DOC}"]`)!.closest("li")!;
    expect(strip.closest("li")).toBe(leafLi);

    // No false "copied" confirmation alongside the failure.
    expect(document.querySelector("[data-dm-copy-folder-link-status]")).toBeNull();
  });

  it("renders a folder's fallback under that folder row, not at the pane's foot", async () => {
    stubClipboardFailure();
    await renderShell({ dir: "specs/api" });

    const item = await rowMenuItem("specs/api", "data-dm-copy-folder-link");
    await act(async () => {
      item.click();
    });

    const strip = await waitFor(() => {
      const all = document.querySelectorAll("[data-dm-copy-folder-link-fallback]");
      if (all.length !== 1) throw new Error(`expected 1 fallback, saw ${all.length}`);
      return all[0] as HTMLElement;
    });
    expect(within(strip).getByLabelText("Folder link")).toBeTruthy();

    // Identity, not containment: the strip's nearest <li> is the copied
    // folder's own row, not an ancestor folder's and not the leaf's.
    const folderLi = document.querySelector('[data-dm-folder-path="specs/api"]')!.closest("li")!;
    expect(strip.closest("li")).toBe(folderLi);

    // Dismissible, and dismissal really retires it (the shell owns the state).
    await act(async () => {
      within(strip).getByRole("button", { name: "Dismiss" }).click();
    });
    await waitFor(() => {
      expect(document.querySelector("[data-dm-copy-folder-link-fallback]")).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// A3 — the brand lockup is the Home control
// ---------------------------------------------------------------------------

describe("Header: the brand lockup goes Home", () => {
  it("clears the open document, exactly as the icon button does", async () => {
    await renderShell();

    // Open a document first — Home is a no-op with nothing open.
    await act(async () => {
      fireEvent.click(await screen.findByText("alpha.md"));
    });
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get("doc")).toBe(ROOT_DOC);
    });

    const brand = screen.getByRole("button", { name: "DraftMesh home" });
    await act(async () => {
      fireEvent.click(brand);
    });

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.has("doc")).toBe(false);
    });
    // The icon button beside the switcher is still there and still says where
    // we are — one handler, two controls, never two ideas of "home".
    expect(
      (await screen.findByTestId("header-map-trigger")).getAttribute("aria-current")
    ).toBe("page");
  });

  it("is inert — absent, never disabled — with no workspace selected", async () => {
    // No `openWs`: the shell boots with nothing chosen, and there is no home
    // to go to. ADR-021's absence rule, the same one the icon button follows.
    // Two workspaces: with only one, the boot would open it (#447).
    window.history.pushState(null, "", "/");
    const store = storeWith(
      makeFetch({ others: [wsSummary({ ws: "01WSPHASE3OTHER00000000000", path: "/Users/maya/other" })] })
    );
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });

    await screen.findByRole("button", { name: "Account menu" });
    expect(screen.queryByRole("button", { name: "DraftMesh home" })).toBeNull();
    expect(screen.queryByTestId("header-map-trigger")).toBeNull();
    // The wordmark itself is still on screen — it stopped being a button, not
    // a brand.
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("DraftMesh");
  });
});
