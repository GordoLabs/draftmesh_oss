// @vitest-environment jsdom
//
// Epic #406 Phase 2 (A8): the palette must not start a SECOND workspace sweep
// on top of the one already running.
//
// `GET /v1/workspaces/{ws}/markers?status=open` is a full scan of every
// document in the workspace — the most expensive request the shell makes. The
// shell fires it once per workspace selection; the palette then refreshes it
// on open, because its rows are the ones a person is about to act on.
//
// That refresh effect knew two states and there are three. It refreshed from
// `loaded` and opened otherwise — and "otherwise" includes `loading`, which is
// the COMMON case: the selection sweep is still in flight when ⌘K lands a beat
// later. The second `open()` bought nothing (there is nothing newer to ask
// for) and cost a whole second scan.
//
// The sweep here is deliberately HELD OPEN rather than timed, so "while it is
// in flight" is a fact this test controls rather than a race it hopes for.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  identityResponse,
  workspacesResponse,
  docsPageResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

const WS = "01WSSWEEP0000000000000AA";
const SUMMARY = wsSummary({ ws: WS, path: "/Users/maya/notes" });

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** A sweep endpoint whose answer is released by the test, one call at a time. */
function heldSweep(): {
  handlers: RequestHandler[];
  calls: () => number;
  releaseAll: () => void;
} {
  const pending: Array<() => void> = [];
  let calls = 0;
  const handlers: RequestHandler[] = [
    // Only the open sweep counts: `?status=resolved&type=question` falls
    // through to DEFAULT_HANDLERS' 501, as the old prefix guard answered it.
    http.get(`*/v1/workspaces/${WS}/markers`, ({ request }) => {
      if (new URL(request.url).searchParams.get("status") !== "open") return undefined;
      calls += 1;
      return new Promise<Response>((resolve) => {
        pending.push(() => resolve(json({ items: [] })));
      });
    }),
    http.get(`*/v1/workspaces/${WS}/map`, () => json({ kind: "unavailable" })),
    http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse([], null)),
    http.get("*/v1/identity", () => identityResponse({ principalId: "p-maya", displayName: "Maya" })),
    http.get("*/v1/workspaces", () => workspacesResponse([SUMMARY])),
    http.get("*/v1/info", () => infoResponse()),
  ];
  return {
    handlers,
    calls: () => calls,
    releaseAll: () => {
      while (pending.length > 0) pending.shift()?.();
    },
  };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function openPalette(): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(document, { key: "k", metaKey: true });
  });
  await screen.findByRole("dialog", { name: "Search this workspace" });
}

async function closePalette(): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(document, { key: "k", metaKey: true });
  });
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Search this workspace" })).toBeNull();
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

describe("the palette and the workspace sweep", () => {
  it("does not start a second sweep while the selection's own sweep is still in flight", async () => {
    const sweep = heldSweep();
    window.history.pushState(null, "", `/?openWs=${WS}`);
    const store = storeWith(mswFetch(...sweep.handlers) as unknown as typeof fetch);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });

    // One sweep, started by the selection, and still unanswered.
    await waitFor(() => {
      expect(sweep.calls()).toBe(1);
    });

    await openPalette();

    // Still one. The in-flight scan IS the answer the palette wants.
    expect(sweep.calls()).toBe(1);

    // And it is not lost: the held response still lands, and the palette shows
    // the result rather than sitting on a request nobody completed.
    await act(async () => {
      sweep.releaseAll();
      await Promise.resolve();
    });
    expect(sweep.calls()).toBe(1);
  });

  it("still refreshes when the palette is opened after the sweep has landed", async () => {
    // The other half of the rule — without this, "don't sweep twice" could be
    // satisfied by never refreshing at all, and the palette's rows would be as
    // old as the selection.
    const sweep = heldSweep();
    window.history.pushState(null, "", `/?openWs=${WS}`);
    const store = storeWith(mswFetch(...sweep.handlers) as unknown as typeof fetch);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await waitFor(() => {
      expect(sweep.calls()).toBe(1);
    });

    await act(async () => {
      sweep.releaseAll();
      await Promise.resolve();
    });

    await openPalette();
    await waitFor(() => {
      expect(sweep.calls()).toBe(2);
    });

    await closePalette();
    await act(async () => {
      sweep.releaseAll();
      await Promise.resolve();
    });
    await openPalette();
    await waitFor(() => {
      expect(sweep.calls()).toBe(3);
    });
  });
});
