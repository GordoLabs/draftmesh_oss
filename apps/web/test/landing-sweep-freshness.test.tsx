// @vitest-environment jsdom
//
// Issue #448 — the same fact read differently across surfaces.
//
// The desktop shell's workspace sweep (`GET …/markers?status=open`) feeds the
// landing's per-document "N open", its "Waiting on you" and the header's
// waiting badge. It ran once per workspace selection, then only on a
// minute-long poll while the landing was the screen, so:
//
//   * a question posted inside a document, followed by Home, still printed the
//     pre-question count beside that document (the toolbar already had N+1);
//   * a reply made on the phone, then the laptop picked up in the same minute,
//     still read the old waiting count.
//
// The shell now re-sweeps on ARRIVING at the landing and when the window comes
// back (focus / visibilitychange), throttled. Driven through the real App so
// the seam between the sweep and the rendered row is what is proven.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  docReadResponse,
  docsPageResponse,
  identityResponse,
  infoResponse,
  marker,
  stubProvider,
  workspacesResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

afterEach(() => {
  cleanup();
  window.history.pushState(null, "", "/");
});

const DOC = "docs/overview.md";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Non-empty root map, so the landing mounts its "Recently edited" rows. */
function rootMap(): unknown {
  return {
    scope: "",
    kind: "directory",
    depth: 1,
    format: "json",
    docCount: 1,
    directory: {
      path: "",
      docCount: 1,
      directoryCount: 0,
      docs: [
        {
          path: DOC,
          title: "Product overview",
          summary: "Positioning.",
          summarySource: "lead",
          headingCount: 1,
        },
      ],
      directories: [],
      expanded: true,
    },
  };
}

function openThread(i: number): Annotation {
  return marker({
    id: `m-${i}`,
    author: "Dana Whitfield",
    principalId: "p-dana",
    spliceByteOffset: i * 10,
    timestamp: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
  });
}

interface Harness {
  /** The workspace's open markers as the daemon would sweep them — mutate to simulate a write elsewhere. */
  open: Annotation[];
  sweeps: () => number;
}

async function boot(ws: string, search: string): Promise<Harness> {
  const open = Array.from({ length: 8 }, (_unused, i) => openThread(i));
  let sweeps = 0;
  const fetchFn = mswFetch(
    // Only the open sweep counts: `?status=resolved&type=question` falls
    // through to DEFAULT_HANDLERS' 501, as the old prefix guard answered it.
    http.get(`*/v1/workspaces/${ws}/markers`, ({ request }) => {
      if (new URL(request.url).searchParams.get("status") !== "open") return undefined;
      sweeps += 1;
      return json({ items: open.map((m) => ({ docPath: DOC, marker: m })) });
    }),
    http.get(`*/v1/workspaces/${ws}/map`, () => json(rootMap())),
    http.get(`*/v1/workspaces/${ws}/docs/${DOC}`, () =>
      docReadResponse({ content: "# Product overview\n\nBody.\n", markers: [], versionId: "V1" })
    ),
    http.get(`*/v1/workspaces/${ws}/docs`, () =>
      docsPageResponse(
        [{ path: DOC, byteSize: 1500, modifiedAt: new Date(Date.now() - 3600_000).toISOString() }],
        null
      )
    ),
    http.get("*/v1/identity", () => identityResponse({ principalId: "p-maya", displayName: "Maya" })),
    http.get("*/v1/workspaces", () => workspacesResponse([wsSummary({ ws, path: "/Users/maya/notes" })])),
    http.get("*/v1/info", () => infoResponse())
  );
  window.history.pushState(null, "", `/?${search}`);
  const store = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  return { open, sweeps: () => sweeps };
}

async function recentRowText(): Promise<string> {
  const row = await waitFor(() => {
    const found = document.querySelector(`[data-dm-recent-doc="${DOC}"]`);
    if (found === null) throw new Error("no recent row");
    return found as HTMLElement;
  });
  return row.textContent ?? "";
}

describe("the desktop sweep stays current without a reload (#448)", () => {
  it("re-sweeps on arriving at Home, so a question posted in the document shows in its open count", async () => {
    const ws = "01WS448HOMEARRIVAL0000000";
    const h = await boot(ws, `openWs=${ws}&doc=${encodeURIComponent(DOC)}`);

    // Inside the document: the selection's one sweep has landed.
    await waitFor(() => expect(h.sweeps()).toBe(1));
    await screen.findByTestId("header-map-trigger");

    // A question is posted on this document (the toolbar would now say 9).
    h.open.push(openThread(8));

    await act(async () => {
      fireEvent.click(screen.getByTestId("header-map-trigger"));
    });

    // Arriving at Home re-swept, and the row reads the new count — not the
    // selection-time 8 it used to keep until a reload.
    await waitFor(() => expect(h.sweeps()).toBe(2));
    await waitFor(async () => expect(await recentRowText()).toMatch(/9 open/));
  });

  it("does not double the selection's own sweep on a first arrival at Home", async () => {
    const ws = "01WS448FIRSTARRIVAL000000";
    const h = await boot(ws, `openWs=${ws}`);
    await waitFor(async () => expect(await recentRowText()).toMatch(/8 open/));
    expect(h.sweeps()).toBe(1);
  });

  it("re-sweeps when the window comes back, throttled so a burst of focus events is one scan", async () => {
    const ws = "01WS448FOCUSRETURN0000000";
    const h = await boot(ws, `openWs=${ws}`);
    await waitFor(async () => expect(await recentRowText()).toMatch(/8 open/));
    expect(h.sweeps()).toBe(1);

    // Work done elsewhere — another tab, the phone.
    h.open.push(openThread(8));

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      // The same return also fires visibilitychange; it must not scan again.
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(async () => expect(await recentRowText()).toMatch(/9 open/));
    expect(h.sweeps()).toBe(2);

    // Bouncing straight back is inside the throttle window: no third scan.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(h.sweeps()).toBe(2);
  });

  it("re-sweeps on focus inside a document too — the header's waiting badge is on screen there", async () => {
    const ws = "01WS448FOCUSINDOC00000000";
    const h = await boot(ws, `openWs=${ws}&doc=${encodeURIComponent(DOC)}`);
    await waitFor(() => expect(h.sweeps()).toBe(1));
    // Let the first sweep settle into `loaded` before the window returns.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(h.sweeps()).toBe(2));
  });
});
