// @vitest-environment jsdom
//
// Issue #883 Part B (AC 10/12): the document header's Back / Forward / trail
// menu, driven directly against <DocumentView> (the document-header.test.tsx
// harness) — the shell owns the stack, this proves the header renders and
// reports it faithfully.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentView } from "../src/ui/document-view";
import { createConnectionStore } from "../src/connection/connection-store";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import type { NavTrailItem } from "../src/ui/nav-stack";
import { OpaqueDocView } from "../src/viewer/opaque-doc-view";
import { createOpaqueDocStore } from "../src/viewer/opaque-doc-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import { TOKEN, stubProvider, infoResponse, docReadResponse } from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

const PATH = "requirements/retention-policy.md";
const CONTENT = "# Retention policy\n\nHow long we keep things.\n";

interface NavProps {
  canGoBack?: boolean;
  onBack?: () => void;
  canGoForward?: boolean;
  onForward?: () => void;
  trail?: NavTrailItem[];
  onJumpTo?: (index: number) => void;
}

async function mount(ws: string, nav: NavProps): Promise<void> {
  const inner = mswFetch(
    http.get(`*/v1/workspaces/${ws}/docs/${PATH}`, () =>
      docReadResponse({ content: CONTENT, markers: [], versionId: "V1" })
    ),
    http.get("*/v1/info", () => infoResponse())
  );
  const connStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: inner,
  });
  await connStore.connect();
  const connState = connStore.getState();
  if (connState.status !== "connected") throw new Error("test setup: connection did not settle");
  const { request } = connState;
  const docReadStore = createDocReadStore({ request });
  render(
    <DocumentView
      docReadStore={docReadStore}
      docSaveStore={createDocSaveStore({ request })}
      docHistoryStore={createDocHistoryStore({ request })}
      markerOpStore={createMarkerOpStore({ request })}
      approvalOpStore={createApprovalOpStore({ request })}
      signoffRequestOpStore={createSignoffRequestOpStore({ request })}
      request={request}
      {...nav}
    />
  );
  await act(async () => {
    void docReadStore.open(ws, PATH);
  });
  await waitFor(() => {
    expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
  });
}

const TRAIL: NavTrailItem[] = [
  { entry: { ws: "W", path: "specs/autodetect-links-design.md" }, index: 2 },
  { entry: { ws: "W", path: "product/overview.md" }, index: 1 },
  { entry: { ws: "W", path: "README.md" }, index: 0 },
];

afterEach(() => {
  cleanup();
});

describe("Back / Forward", () => {
  it("renders no Forward when canGoForward is false, and no caret without a trail", async () => {
    await mount("01WSTRAIL0000000000000AAA", { canGoBack: true, onBack: () => {} });
    expect(screen.getByRole("button", { name: "Back to previous document" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Forward to next document" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Recent documents trail" })).toBeNull();
  });

  it("renders Forward after Back and calls onForward", async () => {
    const onForward = vi.fn();
    await mount("01WSTRAIL0000000000000BBB", {
      canGoBack: true,
      onBack: () => {},
      canGoForward: true,
      onForward,
    });
    const back = screen.getByRole("button", { name: "Back to previous document" });
    const forward = screen.getByRole("button", { name: "Forward to next document" });
    // Forward sits right after Back.
    expect(back.compareDocumentPosition(forward) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(forward);
    expect(onForward).toHaveBeenCalledTimes(1);
  });

  it("renders Forward alone at the trail's root (nothing behind, something ahead)", async () => {
    await mount("01WSTRAIL0000000000000CCC", { canGoBack: false, canGoForward: true, onForward: () => {} });
    expect(screen.queryByRole("button", { name: "Back to previous document" })).toBeNull();
    expect(screen.getByRole("button", { name: "Forward to next document" })).toBeTruthy();
  });
});

describe("the Back trail menu", () => {
  it("lists the trail newest-first with title and folder, and a choice calls onJumpTo with that row's index", async () => {
    const onJumpTo = vi.fn();
    await mount("01WSTRAIL0000000000000DDD", {
      canGoBack: true,
      onBack: () => {},
      trail: TRAIL,
      onJumpTo,
    });
    const caret = screen.getByRole("button", { name: "Recent documents trail" });
    expect(caret.getAttribute("aria-haspopup")).toBe("menu");
    expect(caret.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(caret);
    expect(caret.getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "autodetect-links-designspecs",
      "overviewproduct",
      "README",
    ]);

    fireEvent.click(items[1]!);
    expect(onJumpTo).toHaveBeenCalledWith(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens on right-click of Back, and Escape closes it", async () => {
    const onBack = vi.fn();
    await mount("01WSTRAIL0000000000000EEE", {
      canGoBack: true,
      onBack,
      trail: TRAIL,
      onJumpTo: () => {},
    });
    const back = screen.getByRole("button", { name: "Back to previous document" });
    fireEvent.contextMenu(back);
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(3);
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("does not hijack right-click when there is no trail", async () => {
    await mount("01WSTRAIL0000000000000FFF", { canGoBack: true, onBack: () => {}, trail: [] });
    const back = screen.getByRole("button", { name: "Back to previous document" });
    const ev = fireEvent.contextMenu(back);
    expect(ev).toBe(true); // not preventDefault-ed: the browser's menu stays
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("the binary (opaque) viewer carries the same cluster", () => {
  function renderOpaque(nav: NavProps): void {
    const request: DaemonRequest = async (path) => {
      if (path.includes("/history")) {
        return new Response(JSON.stringify({ items: [], nextCursor: null, hasMore: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path.endsWith("?raw=1")) return new Response(new Uint8Array([1, 2, 3]).buffer, { status: 200 });
      return new Response(
        JSON.stringify({ path: "report.docx", encoding: "binary", byteSize: 3, versionId: "V1", contentHash: "h" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };
    render(
      <OpaqueDocView
        store={createOpaqueDocStore({ request, rendererFor: () => undefined })}
        docHistoryStore={createDocHistoryStore({ request })}
        ws="01WSTRAILOPAQUE00000000AA"
        path="report.docx"
        request={request}
        onBack={nav.onBack ?? (() => {})}
        canGoBack={nav.canGoBack === true}
        {...(nav.onForward !== undefined ? { onForward: nav.onForward } : {})}
        canGoForward={nav.canGoForward === true}
        trail={nav.trail ?? []}
        {...(nav.onJumpTo !== undefined ? { onJumpTo: nav.onJumpTo } : {})}
      />
    );
  }

  it("renders Back, Forward and the trail menu with the document view's labels", () => {
    const onBack = vi.fn();
    const onForward = vi.fn();
    const onJumpTo = vi.fn();
    renderOpaque({ canGoBack: true, onBack, canGoForward: true, onForward, trail: TRAIL, onJumpTo });

    fireEvent.click(screen.getByRole("button", { name: "Back to previous document" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Forward to next document" }));
    expect(onForward).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Recent documents trail" }));
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items).toHaveLength(3);
    fireEvent.click(items[2]!);
    expect(onJumpTo).toHaveBeenCalledWith(0);
  });

  it("renders Forward alone at the trail's root", () => {
    renderOpaque({ canGoBack: false, canGoForward: true, onForward: () => {} });
    expect(screen.queryByRole("button", { name: "Back to previous document" })).toBeNull();
    expect(screen.getByRole("button", { name: "Forward to next document" })).toBeTruthy();
  });
});
