// @vitest-environment jsdom
//
// The Export affordance (Word / PDF download). Host-independent — unlike
// Share, it is offered on the local host too: the daemon converts and the
// bytes travel through the authorized `request` closure, arriving as a blob
// download (jsdom has no download machinery, so URL.createObjectURL and the
// anchor click are observed via stubs).
//
// Epic #406 Phase 0+1: Export is no longer a button with its own menu in the
// document header — the header is one constant 48px row, and exporting is not
// the reading of the document. It is two rows in the "More actions" overflow,
// worded as the boards word them ("Export to Word…", not "Word (.docx)"), and
// the same two verbs are registered as palette commands.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Annotation } from "@draftmesh/contracts";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

const WS = wsSummary({ ws: "01WSEXPORTBTN00000000AAA", path: "/Users/maya/export-btn" });
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nProse here.\n";

const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

type RouteMap = RequestHandler[];

/** The export query this request carries, or null for a plain read. */
function exportOf(request: Request): string | null {
  return new URL(request.url).searchParams.get("export");
}

function routes(markers: Annotation[] = []): { map: RouteMap; exportCalls: string[] } {
  const exportCalls: string[] = [];
  const map: RouteMap = [
    // The export is the doc path plus its query string; MSW ignores the query,
    // so the docx handler stages by it and falls through for anything else.
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, ({ request }) => {
      if (exportOf(request) !== "docx") return undefined;
      exportCalls.push("docx");
      return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
        status: 200,
        headers: {
          "Content-Type": DOCX_TYPE,
          "Content-Disposition": 'attachment; filename="plan.docx"',
        },
      });
    }),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: DOC_CONTENT, markers, versionId: "V0" })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
      docsPageResponse([{ path: DOC_PATH, byteSize: 64, modifiedAt: "2026-08-22T00:00:00.000Z" }], null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse()),
  ];
  return { map, exportCalls };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function renderAndSettle(map: RouteMap): Promise<ReturnType<typeof mswFetch>> {
  window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}`);
  const fetchFn = mswFetch(...map);
  const store = storeWith(fetchFn);
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await screen.findByRole("heading", { name: "Plan" });
  return fetchFn;
}

/** Every export URL (pathname + search) the fetch spy saw, in order. */
function exportUrls(fetchFn: ReturnType<typeof mswFetch>): string[] {
  return fetchFn.mock.calls
    .map(([input]) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.pathname + url.search;
    })
    .filter((key) => key.includes("?export="));
}

/** An approval of this document — what makes the record box default on. */
function approval(): Annotation {
  return {
    type: "approval",
    id: "ap-1",
    author: "Maya",
    principalId: "p-maya",
    principalKind: "user",
    timestamp: "2026-10-20T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: { decision: "approved", contentHash: "sha256:x" },
    spliceByteOffset: 0,
  };
}

function recordBox(): HTMLElement {
  return screen.getByRole("menuitemcheckbox", { name: "Include the sign-off record" });
}

let createdUrls: string[];

beforeEach(() => {
  createdUrls = [];
  // jsdom ships neither object-URL function; the helper only needs them to exist.
  URL.createObjectURL = vi.fn(() => {
    const url = `blob:mock-${createdUrls.length}`;
    createdUrls.push(url);
    return url;
  });
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (URL as Partial<typeof URL>).createObjectURL;
  delete (URL as Partial<typeof URL>).revokeObjectURL;
  window.history.pushState(null, "", "/");
});

/** The overflow trigger — Export's only door now. */
function openOverflow(): void {
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
}

describe("Export rows in the document overflow", () => {
  it("is absent from the header row itself", async () => {
    const { map } = routes();
    await renderAndSettle(map);

    const bar = document.querySelector("[data-dm-doc-bar]") as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.querySelector("[data-dm-export-button]")).toBeNull();
  });

  it("downloads the chosen format from the overflow, and names the file", async () => {
    const { map, exportCalls } = routes();
    await renderAndSettle(map);

    openOverflow();

    const wordItem = await screen.findByRole("menuitem", { name: "Export to Word…" });

    // Observe the synthetic anchor the helper clicks.
    const clicked: HTMLAnchorElement[] = [];
    const originalClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      clicked.push(this);
    };
    try {
      fireEvent.click(wordItem);
      await waitFor(() => expect(exportCalls).toEqual(["docx"]));
      await waitFor(() => expect(clicked.length).toBe(1));
    } finally {
      HTMLAnchorElement.prototype.click = originalClick;
    }

    expect(clicked[0]!.download).toBe("plan.docx");
    expect(clicked[0]!.href).toContain("blob:mock-");
    // The menu closes after choosing.
    expect(screen.queryByRole("menuitem", { name: "Export to Word…" })).toBeNull();
    // No error surfaced.
    expect(document.querySelector("[data-dm-export-error]")).toBeNull();
  });

  it("surfaces a failure without downloading anything", async () => {
    const { map } = routes();
    // Declared first: the pdf handler stages by query and falls through to the
    // plain document read for anything that is not a pdf export.
    const failing: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, ({ request }) =>
        exportOf(request) === "pdf"
          ? new Response(JSON.stringify({ code: "server_error" }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            })
          : undefined
      ),
      ...map,
    ];
    await renderAndSettle(failing);

    openOverflow();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Export to PDF…" }));

    await waitFor(() => {
      expect(document.querySelector("[data-dm-export-error]")?.textContent).toContain(
        "Export failed (500)"
      );
    });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});

describe("The sign-off record box (#1186 U3)", () => {
  it("the sign-off record box is checked by default only when the document has an approval", async () => {
    await renderAndSettle(routes([]).map);
    openOverflow();
    expect(recordBox().getAttribute("aria-checked")).toBe("false");
    cleanup();
    window.history.pushState(null, "", "/");

    await renderAndSettle(routes([approval()]).map);
    openOverflow();
    expect(recordBox().getAttribute("aria-checked")).toBe("true");
  });

  it("an export with the box ticked requests record=1 and the browser zone", async () => {
    const fetchFn = await renderAndSettle(routes([approval()]).map);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const originalClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {};
    try {
      openOverflow();
      fireEvent.click(await screen.findByRole("menuitem", { name: "Export to Word…" }));
      await waitFor(() => expect(exportUrls(fetchFn)).toHaveLength(1));
    } finally {
      HTMLAnchorElement.prototype.click = originalClick;
    }
    expect(exportUrls(fetchFn)[0]).toBe(
      `/v1/workspaces/${WS.ws}/docs/${DOC_PATH}?export=docx&record=1&tz=${encodeURIComponent(zone)}`
    );
  });

  it("unticking the box exports without record", async () => {
    const fetchFn = await renderAndSettle(routes([approval()]).map);
    openOverflow();
    expect(recordBox().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(recordBox());
    // The menu stays open, and the box now reads unticked.
    expect(screen.getByRole("menu", { name: "Document actions" })).toBeTruthy();
    expect(recordBox().getAttribute("aria-checked")).toBe("false");

    const originalClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {};
    try {
      fireEvent.click(screen.getByRole("menuitem", { name: "Export to Word…" }));
      await waitFor(() => expect(exportUrls(fetchFn)).toHaveLength(1));
    } finally {
      HTMLAnchorElement.prototype.click = originalClick;
    }
    expect(exportUrls(fetchFn)[0]).toMatch(new RegExp(`^/v1/workspaces/${WS.ws}/docs/plan\\.md\\?export=docx`));
    expect(exportUrls(fetchFn)[0]).not.toContain("record=");
  });
});
