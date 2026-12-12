// @vitest-environment jsdom
//
// Issue #883, through the real shell (<App/>): ShellBody hands DocumentView the
// shell's document tree, so an autodetected reference to a LISTED document
// links on desktop (R1-1 — the shell mount used to pass no tree, so nothing
// ever linked outside unit harnesses), and the palette's Recent lane reads
// the full RECENTS_MAX rows rather than a smaller pre-cap (R1-4).

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { rememberRecentDoc } from "../src/workspaces/recent-docs";
import { RECENTS_MAX } from "../src/ui/command-palette";
import {
  TOKEN,
  docReadResponse,
  docsPageResponse,
  infoResponse,
  stubProvider,
  workspacesResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

const WS = "01WSSHELLAUTOLINK00000000";
const SUMMARY = wsSummary({ ws: WS, path: "/Users/maya/notes" });
const PATH = "README.md";
const TARGET = "specs/target.md";
const OTHERS = Array.from({ length: 9 }, (_, i) => `notes/note-${i}.md`);

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function storeWith(): ConnectionStore {
  const fetchFn = mswFetch(
    http.get(`*/v1/workspaces/${WS}/docs/${PATH}`, () =>
      docReadResponse({
        content: "# Readme\n\nSee specs/target.md and missing.md for detail.\n",
        markers: [],
        versionId: "V1",
      })
    ),
    // Only the open sweep; the resolved-questions sweep falls through to the 501.
    http.get(`*/v1/workspaces/${WS}/markers`, ({ request }) =>
      new URL(request.url).searchParams.get("status") === "open" ? json({ items: [] }) : undefined
    ),
    http.get(`*/v1/workspaces/${WS}/map`, () => json({ kind: "unavailable" })),
    http.get(`*/v1/workspaces/${WS}/docs`, () =>
      docsPageResponse([PATH, TARGET, ...OTHERS].map((path) => ({ path, byteSize: 100 })), null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([SUMMARY])),
    http.get("*/v1/info", () => infoResponse()),
  ) as unknown as typeof fetch;
  return createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
}

/** A working `localStorage` (idiom from palette-doc-titles.test.tsx). */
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

async function boot(search: string): Promise<void> {
  window.history.pushState(null, "", search);
  const store = storeWith();
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

beforeEach(() => {
  installFakeStorage();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.pushState(null, "", "/");
});

describe("shell wiring for #883", () => {
  it("links a reference to a listed document in a document opened through the shell", async () => {
    await boot(`/?openWs=${WS}&doc=${encodeURIComponent(PATH)}`);
    // #1460 U4: Read renders through the PM surface, whose references are
    // decorations (`.dm-autolink` carrying the resolved href).
    const a = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>(".ProseMirror .dm-autolink");
        if (el === null) throw new Error("no autolink yet");
        return el;
      },
      { timeout: 4000 }
    );
    expect(a.textContent).toBe(TARGET);
    expect(a.getAttribute("data-dm-ref-href")).toBe(`/${TARGET}`);
    // The unlisted reference stays text.
    expect(
      Array.from(document.querySelectorAll(".ProseMirror .dm-autolink")).some((el) => el.textContent === "missing.md")
    ).toBe(false);
  });

  it("shows RECENTS_MAX recent documents in the palette", async () => {
    expect(RECENTS_MAX).toBe(8);
    const now = Date.now();
    OTHERS.forEach((p, i) => rememberRecentDoc(WS, p, now - (i + 1) * 60_000));
    await boot(`/?openWs=${WS}`);
    await act(async () => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
    });
    const dialog = await screen.findByRole("dialog", { name: "Search this workspace" });
    const recents = await waitFor(() => within(dialog).getByRole("listbox", { name: "Recent documents" }));
    await waitFor(() => {
      expect(within(recents).getAllByRole("option")).toHaveLength(RECENTS_MAX);
    });
  });
});
