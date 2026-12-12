// @vitest-environment jsdom
//
// Header search trigger (SEARCH follow-up): the always-visible button in the
// top-center of the shell header that opens the command palette. It exists
// because Cmd/Ctrl-K is unreachable on touch devices — on mobile this button
// is the ONLY way into search.
//
// Scope: WIRING ONLY. Palette behaviour (sections, nav, activation) is covered
// by command-palette.test.tsx; this file asserts the shell renders the trigger
// and that clicking it opens/reaches the same palette dialog.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App";
import { createConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

const WS = "01WSHDR000000000000SRCH1";

function routes(): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse([], null)),
    // Epic #406: opening the palette sweeps the workspace's open markers for
    // the "Waiting on you" lane. Declared so the sweep answers an empty list;
    // the resolved-questions sweep on the same path falls through to the 501.
    http.get(`*/v1/workspaces/${WS}/markers`, ({ request }) => {
      if (new URL(request.url).searchParams.get("status") !== "open") return undefined;
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
    http.get(
      `*/v1/workspaces/${WS}/state`,
      () =>
        new Response(JSON.stringify({ state: "local_only", syncEnabled: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([wsSummary({ ws: WS, path: "/Users/maya/hdr" })])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

async function renderShell(): Promise<void> {
  const fetchFn = mswFetch(...routes());
  const store = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
  render(<App store={store} discovery={stubProvider({ port: 4545, token: TOKEN })} />);
  await act(async () => {
    await store.connect();
  });
}

afterEach(() => {
  cleanup();
});

describe("header search trigger", () => {
  it("renders in the header and opens the command palette on click", async () => {
    await renderShell();

    const trigger = screen.getByTestId("header-search-trigger");
    expect(trigger.tagName).toBe("BUTTON");
    // Epic #406: the palette is the app's keyboard door, not only its search
    // box, and the trigger says so — the same words as the palette's own
    // placeholder, so the button and what it opens read as one thing.
    expect(trigger.textContent).toContain("Search or jump to…");
    expect(trigger.textContent).toContain("⌘K / Ctrl K");
    expect(trigger.getAttribute("aria-label")).toBe("Search or jump to");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });

  it("Escape in the opened palette closes it again", async () => {
    await renderShell();
    fireEvent.click(screen.getByTestId("header-search-trigger"));
    const dialog = await screen.findByRole("dialog");

    fireEvent.keyDown(dialog, { key: "Escape" });

    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
