// @vitest-environment jsdom
//
// "Copy link to folder" — the PRODUCE side of the `?openWs=&dir=` deep link
// (the consume side is boot-dir-deep-link.test.tsx).
//
// The load-bearing assertions:
//  - the copied href round-trips back through parseDirDeepLink to the same
//    { ws, dirPath } — producer and consumer agree;
//  - the href carries NO `doc` param even when a document is open, because
//    `doc` wins the boot precedence and would turn a folder link into a
//    document link;
//  - clicking the button does not also toggle the folder;
//  - a denied/unavailable Clipboard API surfaces the URL for manual copy
//    instead of failing silently.

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { parseDirDeepLink } from "../src/workspaces/deep-link-param";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

// The App opens a document, mounting the ProseMirror editor; its DOMObserver
// flush timer can fire scrollToSelection -> coordsAtPos after a test, which
// needs Range layout APIs jsdom lacks. Same stubs as the document-view tests.
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

const WS = wsSummary({ ws: "01WSCOPYFOLDERLINK000000A", path: "/Users/maya/copy-folder-link" });
const NESTED_DOC = "specs/api/retention.md";

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

function makeRoutedFetch(): ReturnType<typeof mswFetch> {
  return mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${NESTED_DOC}`, () =>
      docReadResponse({ content: "# Retention\n" })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
      docsPageResponse(
        [{ path: NESTED_DOC, byteSize: 1024, modifiedAt: "2026-08-01T10:00:00.000Z" }],
        null
      )
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );
}

// jsdom ships no Clipboard API — same stubs as
// document-view-copy-section-link.test.tsx.
function stubClipboardSuccess(): Mock {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    writable: true,
    configurable: true,
  });
  return writeText;
}

function stubClipboardFailure(): void {
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: vi.fn().mockRejectedValue(new DOMException("Permission denied", "NotAllowedError")),
    },
    writable: true,
    configurable: true,
  });
}

/**
 * Epic #406 Phase 3: the row actions moved into a per-row "⋯" menu, so every
 * case here starts one gesture earlier. The data hook travelled with the item,
 * which is what keeps these assertions about the FEATURE rather than about
 * where the button sits.
 */
async function openRowMenu(folderPath: string): Promise<HTMLElement> {
  const more = await waitFor(() => {
    const el = document.querySelector(`[data-dm-row-menu="${folderPath}"]`);
    if (el == null) throw new Error(`no row menu button for ${folderPath}`);
    return el as HTMLElement;
  });
  await act(async () => {
    more.click();
  });
  const item = document.querySelector(`[data-dm-copy-folder-link="${folderPath}"]`);
  if (item == null) throw new Error(`no copy item for ${folderPath}`);
  return item as HTMLElement;
}

/**
 * Boot straight into the deep-linked folder so its rows are on screen, then
 * open that row's menu and hand back its "Copy link to folder" item.
 */
async function renderExpandedTo(
  dirPath: string,
  telemetry?: { emit: Mock }
): Promise<HTMLElement> {
  window.history.pushState(null, "", `/?openWs=${WS.ws}&dir=${encodeURIComponent(dirPath)}`);
  const store = storeWith(makeRoutedFetch());
  render(<App store={store} {...(telemetry ? { telemetry } : {})} />);
  await act(async () => {
    await store.connect();
  });
  return await openRowMenu(dirPath);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

describe("copy link to folder", () => {
  it("copies an href that parses back to the same workspace and directory", async () => {
    const writeText = stubClipboardSuccess();
    const button = await renderExpandedTo("specs/api");

    await act(async () => {
      button.click();
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const href = writeText.mock.calls[0]?.[0] as string;

    // Producer/consumer round-trip — the whole point of the feature.
    expect(parseDirDeepLink(href)).toEqual({
      ok: true,
      value: { ws: WS.ws, dirPath: "specs/api" },
    });

    // Confirmation is announced, not silent.
    const status = await waitFor(() => {
      const el = document.querySelector("[data-dm-copy-folder-link-status]");
      if (el == null) throw new Error("no copy confirmation");
      return el as HTMLElement;
    });
    expect(status.getAttribute("role")).toBe("status");
    expect(status.textContent ?? "").toContain("Folder link copied");

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("never carries a `doc` param, even when the address bar still has one", async () => {
    // The real stale-`doc` case: the session was ENTERED through a section
    // deep link, which deliberately leaves `openWs`+`doc` in the address bar
    // so the URL stays shareable. `doc` wins the boot precedence, so copying
    // off location.href would silently produce a document link.
    const writeText = stubClipboardSuccess();
    window.history.pushState(
      null,
      "",
      `/?openWs=${WS.ws}&doc=${encodeURIComponent(NESTED_DOC)}#retention`
    );
    const store = storeWith(makeRoutedFetch());
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });

    // Precondition: the boot kept `doc` in the URL.
    await waitFor(() => {
      expect(window.location.search).toContain("doc=");
    });

    // Expand down to the folder by hand (no `dir` param on this boot). Scoped
    // to the Files tree: with a document open, the doc bar's own breadcrumb
    // (issue #312) carries these same segment labels, so an unscoped text
    // query is ambiguous.
    const tree = await screen.findByRole("tree", { name: "Files" });
    const specs = await within(tree).findByText("specs");
    await act(async () => {
      specs.click();
    });
    const api = await within(tree).findByText("api");
    await act(async () => {
      api.click();
    });

    const button = await openRowMenu("specs/api");
    await act(async () => {
      button.click();
    });

    await waitFor(() => expect(writeText).toHaveBeenCalled());
    const href = writeText.mock.calls.at(-1)?.[0] as string;
    expect(new URL(href).searchParams.get("doc")).toBeNull();
    expect(new URL(href).hash).toBe("");
    expect(new URL(href).searchParams.get("dir")).toBe("specs/api");

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("does not toggle the folder it copied", async () => {
    stubClipboardSuccess();
    const button = await renderExpandedTo("specs/api");
    // The menu is a SIBLING of the treeitem now, so the row is reached through
    // the tree rather than through the item's own ancestors.
    const row = document.querySelector('[data-dm-folder-path="specs/api"]');
    expect(row?.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      button.click();
    });

    // Still expanded, and its contents still on screen.
    expect(row?.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("retention.md")).toBeTruthy();
  });

  it("surfaces the URL for manual copy when the clipboard is denied", async () => {
    stubClipboardFailure();
    const emit = vi.fn();
    const button = await renderExpandedTo("specs/api", { emit });

    await act(async () => {
      button.click();
    });

    const fallback = await waitFor(() => {
      const el = document.querySelector("[data-dm-copy-folder-link-fallback]");
      if (el == null) throw new Error("no manual-copy fallback");
      return el as HTMLElement;
    });
    const field = within(fallback).getByLabelText("Folder link") as HTMLInputElement;
    expect(parseDirDeepLink(field.value)).toEqual({
      ok: true,
      value: { ws: WS.ws, dirPath: "specs/api" },
    });

    // No false "copied" confirmation alongside the failure.
    expect(document.querySelector("[data-dm-copy-folder-link-status]")).toBeNull();

    await waitFor(() => {
      expect(emit).toHaveBeenCalledWith("web.deeplink.copy", {
        ws: WS.ws,
        outcome: "fallback",
        target: "folder",
      });
    });

    // Dismissible — and NOT auto-cleared, since it holds a link the user
    // hasn't taken yet.
    await act(async () => {
      within(fallback).getByRole("button", { name: "Dismiss" }).click();
    });
    await waitFor(() => {
      expect(document.querySelector("[data-dm-copy-folder-link-fallback]")).toBeNull();
    });

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("labels each row's menu with its own folder and emits success telemetry", async () => {
    stubClipboardSuccess();
    const emit = vi.fn();
    const button = await renderExpandedTo("specs/api", { emit });

    // Row identity lives on the "⋯" and on the item's accessible name. Only
    // one menu is ever open, so the per-row distinctness is asserted on the
    // buttons that are always there.
    expect(button.getAttribute("aria-label")).toBe("Copy link to folder api");
    expect(
      document.querySelector('[data-dm-row-menu="specs/api"]')?.getAttribute("aria-label")
    ).toBe("More actions for api");
    expect(
      document.querySelector('[data-dm-row-menu="specs"]')?.getAttribute("aria-label")
    ).toBe("More actions for specs");

    await act(async () => {
      button.click();
    });

    await waitFor(() => {
      expect(emit).toHaveBeenCalledWith("web.deeplink.copy", {
        ws: WS.ws,
        outcome: "success",
        target: "folder",
      });
    });
  });
});
