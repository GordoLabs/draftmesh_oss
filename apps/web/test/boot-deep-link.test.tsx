// @vitest-environment jsdom
//
// Boot-time section-deep-link (`?openWs=<ws>&doc=<path>#<section>`) tests,
// mirroring boot-open-ws.test.tsx's harness for the plain `?openWs=` case.
//
// An unknown/inaccessible `ws` degrades to a dismissible,
// non-blocking notice instead of silently vanishing.
//
// STORY-002 / plan §1.9: a workspace-membership miss is no longer decided
// CLIENT-side. A grantee's own workspace list can't contain the owner's
// workspace, so the boot now attempts the doc open anyway and lets the server
// authorize it against the share grant. The notice below is therefore driven
// by the SERVER's 404, not by the local list lookup — see
// deep-link-grant-fallback.test.tsx for the authorized and transport-failure
// arms of the same branch.
//
// Security: a REGISTERED workspace whose specific document 404s/403s
// degrades to the exact same no-access failure UI a normal (non-deep-link)
// open would show — resolveSectionAnchor never runs, and no section
// content/heading list is ever leaked into the DOM.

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
  notFoundResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

const WS = wsSummary({ ws: "01WSDEEPLINKBOOT0000000AA", path: "/Users/maya/deep-link-boot" });
const DOC_PATH = "guide.md";
const DOC_CONTENT = "# Guide\n\n## Secret Section\n\nSensitive content that must never leak.\n";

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

function makeRoutedFetch(
  workspaces: WorkspaceSummary[],
  docHandler?: () => Response | Promise<Response>
): ReturnType<typeof mswFetch> {
  const handlers = [
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
      docsPageResponse([{ path: DOC_PATH, byteSize: 1024, modifiedAt: "2026-07-08T10:00:00.000Z" }], null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse(workspaces)),
    http.get("*/v1/info", () => infoResponse()),
  ];
  if (docHandler !== undefined) {
    handlers.push(http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, docHandler));
  }
  return mswFetch(...handlers);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

// ---------------------------------------------------------------------------
// Broken or no-access workspace deep link
// ---------------------------------------------------------------------------

describe("boot deep link: ws not found", () => {
  it("shows the dismissible not-found notice, never navigates, never throws", async () => {
    window.history.pushState(null, "", `/?openWs=GHOST&doc=${DOC_PATH}#section`);

    // The boot now ASKS the server about GHOST's document rather than
    // rejecting on the local list miss; the server denies with the same
    // byte-identical 404 an unknown workspace produces (ADR-008 §4), which is
    // what drives the notice.
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/GHOST/docs/${DOC_PATH}`, () => notFoundResponse()),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
        docsPageResponse(
          [{ path: DOC_PATH, byteSize: 1024, modifiedAt: "2026-07-08T10:00:00.000Z" }],
          null
        )
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );
    await renderAndSettle(storeWith(fetchFn));

    // The real workspace still renders normally — GHOST degrades to the
    // notice rather than a thrown error or a blank/broken shell.
    const listbox = await openWorkspacePicker();
    await waitFor(() => {
      expect(within(listbox).getAllByRole("option").length).toBeGreaterThanOrEqual(1);
    });

    const notice = await waitFor(() => {
      const el = document.querySelector("[data-dm-deeplink-ws-not-found]");
      if (el == null) throw new Error("no ws-not-found notice rendered");
      return el as HTMLElement;
    });
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.getAttribute("aria-live")).toBe("polite");
    expect(notice.textContent ?? "").toContain("you don't have access to");

    // No navigation happened: no document is open, GHOST never appears
    // selected anywhere.
    expect(screen.queryByRole("heading", { name: "Secret Section" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    // Dismissible.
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
// No-access doc via deep link — security
// ---------------------------------------------------------------------------

describe("boot deep link: registered workspace, no-access document", () => {
  it("degrades to the same no-access UI as a normal open; never resolves or leaks the section", async () => {
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}#secret-section`);

    const fetchFn = makeRoutedFetch([WS], () => notFoundResponse());
    await renderAndSettle(storeWith(fetchFn));

    // The workspace itself IS found and selected (that much is legitimate —
    // it's the SPECIFIC document that 404s) — the failure surfaces as the
    // ordinary DocumentErrorView (role="alert", envelope message verbatim),
    // identical to a manually-opened doc hitting the same 404.
    const alert = await screen.findByRole("alert");
    expect(alert.textContent ?? "").not.toBe("");

    // The section never resolves and nothing about it — heading text,
    // document content, or even the fact a section was requested — appears
    // anywhere in the rendered DOM.
    expect(screen.queryByRole("heading", { name: "Secret Section" })).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("Sensitive content that must never leak");
    expect(document.querySelector(".dm-section-highlight")).toBeNull();
    expect(document.querySelector("[data-dm-section-not-found]")).toBeNull();

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});
