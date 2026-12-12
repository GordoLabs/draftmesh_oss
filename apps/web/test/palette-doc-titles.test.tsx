// @vitest-environment jsdom
//
// Issue #770, through the REAL shell: the palette's "Waiting on you" and
// "Recent documents" rows name a document by its TITLE (path as the quieter
// detail), exactly as the landing and the phone inbox do — and a document the
// listing knows no title for falls back to its file name.
//
// `command-palette.test.tsx` proves the component renders what it is handed;
// the title resolution lives in `connection-screens.tsx`, so it is proved here
// by mounting <App/> and reading the rows off the open palette.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { rememberRecentDoc } from "../src/workspaces/recent-docs";
import {
  TOKEN,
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

const WS = "01WSPALETTETITLES00000000";
const SUMMARY = wsSummary({ ws: WS, path: "/Users/maya/notes" });
const TITLED = "specs/agent-memory-design.md";
const TITLE = "Team memory and shared standards for agents";
const UNTITLED = "notes/scratch-pad.md";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** One open thread Dana assigned to Maya (the viewer), on the titled doc. */
const ASSIGNED = marker({
  id: "m-assigned",
  author: "Dana Whitfield",
  principalId: "p-dana",
  assignedTo: { name: "Maya", principalId: "p-maya" },
  spliceByteOffset: 0,
  timestamp: new Date(Date.now() - 60_000).toISOString(),
});

function storeWith(): ConnectionStore {
  const fetchFn = mswFetch(
    // Only the open sweep: `?status=resolved&type=question` falls through to
    // DEFAULT_HANDLERS' 501, as the old prefix guard answered it.
    http.get(`*/v1/workspaces/${WS}/markers`, ({ request }) =>
      new URL(request.url).searchParams.get("status") === "open"
        ? json({ items: [{ docPath: TITLED, marker: ASSIGNED }] })
        : undefined
    ),
    http.get(`*/v1/workspaces/${WS}/map`, () => json({ kind: "unavailable" })),
    http.get(`*/v1/workspaces/${WS}/docs`, () =>
        docsPageResponse(
          [
            { path: TITLED, byteSize: 1200, title: TITLE },
            // No title: the host held no map entry for it.
            { path: UNTITLED, byteSize: 300 },
          ],
          null
        )
    ),
    http.get("*/v1/identity", () => identityResponse({ principalId: "p-maya", displayName: "Maya" })),
    http.get("*/v1/workspaces", () => workspacesResponse([SUMMARY])),
    http.get("*/v1/info", () => infoResponse())
  ) as unknown as typeof fetch;
  return createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
}

async function openPalette(): Promise<HTMLElement> {
  await act(async () => {
    fireEvent.keyDown(document, { key: "k", metaKey: true });
  });
  return screen.findByRole("dialog", { name: "Search this workspace" });
}

/**
 * A working `localStorage`: this jsdom exposes one with no methods, so
 * `recent-docs` would take its "storage unavailable" path and the Recent lane
 * would be empty for the wrong reason (idiom from mobile-search-screen.test).
 */
function installFakeStorage(): void {
  const map = new Map<string, string>();
  const fake: Storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  };
  vi.stubGlobal("localStorage", fake);
}

beforeEach(() => {
  installFakeStorage();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.pushState(null, "", "/");
});

describe("palette rows are named by document title (#770)", () => {
  it("Waiting and Recent rows lead with the title, carry the path, and fall back to the file name", async () => {
    const now = Date.now();
    rememberRecentDoc(WS, UNTITLED, now - 120_000);
    rememberRecentDoc(WS, TITLED, now - 60_000);
    window.history.pushState(null, "", `/?openWs=${WS}`);
    const store = storeWith();
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });

    const dialog = await openPalette();

    // Waiting on you: the title is the option's name; who is waiting, on
    // what, and the workspace path ride the detail.
    const waiting = await waitFor(() => within(dialog).getByRole("listbox", { name: "Waiting on you" }));
    const waitingRow = await waitFor(() =>
      within(waiting).getByRole("option", { name: new RegExp(TITLE) })
    );
    expect(waitingRow.textContent).toContain("Dana Whitfield");
    expect(waitingRow.textContent).toContain(TITLED);
    // The path LEADS the detail: a long title leaves the detail little width,
    // and truncation must cut the who-and-what, never the path.
    const waitingDetail = Array.from(waitingRow.querySelectorAll("span")).find(
      (s) => s.textContent?.includes(TITLED) === true
    );
    expect(waitingDetail?.textContent?.startsWith(TITLED)).toBe(true);
    expect(waitingDetail?.getAttribute("title")).toBe(waitingDetail?.textContent);
    // The bare filename is never the row's primary name.
    expect(within(waiting).queryByText("agent-memory-design.md")).toBeNull();

    // Recent documents: title primary, path secondary — and the untitled
    // document falls back to its file name rather than an empty label.
    const recents = await waitFor(() =>
      within(dialog).getByRole("listbox", { name: "Recent documents" })
    );
    await waitFor(() => {
      const options = within(recents).getAllByRole("option");
      expect(options).toHaveLength(2);
      expect(options[0]?.textContent).toContain(TITLE);
      expect(options[0]?.textContent).toContain(TITLED);
      expect(options[1]?.textContent).toContain("scratch-pad.md");
      expect(options[1]?.textContent).toContain(UNTITLED);
    });
  });
});
