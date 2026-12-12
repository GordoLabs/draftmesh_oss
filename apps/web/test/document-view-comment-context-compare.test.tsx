// @vitest-environment jsdom
//
// #741 D14 (specs/stale-signoff-notification-design.md D13.4): a comment whose
// paragraph moved offers **See what changed**, booted for real against a
// routed fetch.
//
// What only the whole document view can prove:
//   - the older side is read at the comment's OWN stamped `payload.versionId`,
//     through the existing version route (no new route);
//   - the newer side is one fresh document read, never the editor buffer;
//   - both sides are compared with marker text stripped; and
//   - a version this host does not hold (a comment synced in from elsewhere)
//     says so on the card and opens no dialog.
//
// MSW ignores the query: `?versionId=` reads share the document's own path, so
// its one handler stages by `versionId`, and every call count below is
// filtered by route rather than taken as a total.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  identityResponse,
  workspacesResponse,
  featureUnavailableResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import type { Annotation } from "@draftmesh/contracts";
import { rememberMode } from "../src/ui/doc-mode-memory";

const WS = wsSummary({ ws: "01WSCOMMENTCOMPARE000AAA", path: "/Users/elena/compare" });
const DOC_PATH = "terms.md";
const SEED = "# Terms\n\nThe notice period is 9 days.\n";
const FRESH = "# Terms\n\nThe notice period is 9 days, freshly read.\n";
const WRITTEN_ON =
  '# Terms\n\n<!-- @draftmesh{"type":"comment","id":"c-old","author":"Raj","payload":{"text":"secret-comment"}} -->The notice period is 12 days.\n';

function movedComment(versionId: string): Annotation {
  return {
    type: "comment",
    id: "c-elena",
    author: "Elena",
    principalId: "p-elena",
    principalKind: "user",
    timestamp: "2026-10-20T10:00:00.000Z",
    status: "open",
    replies: [],
    anchor: "The notice period",
    payload: { text: "Is this right?", versionId, blockHash: "sha256:old-block" },
    contextChanged: true,
    spliceByteOffset: 0,
  } as Annotation;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function harness(versionId: string): ReturnType<typeof mswFetch> {
  let docReads = 0;
  return mswFetch(
    http.get("*/v1/admin/capabilities", () => json({ admin: false, role: "member" })),
    http.get("*/v1/identity", () => identityResponse({ principalId: "p-dana", displayName: "Dana" })),
    // The comment's own version, then any other (404), then the plain read.
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, ({ request }) => {
      const requested = new URL(request.url).searchParams.get("versionId");
      if (requested === "V1") return json({ encoding: "utf8", content: WRITTEN_ON });
      if (requested !== null) return json({ code: "not_found", message: "Not found" }, 404);
      docReads += 1;
      return docReadResponse({
        content: docReads === 1 ? SEED : FRESH,
        markers: [movedComment(versionId)],
        versionId: docReads === 1 ? "V3" : "V3-fresh",
        contentHash: "sha256:current",
      });
    }),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
      docsPageResponse([{ path: DOC_PATH, byteSize: 64, modifiedAt: "2026-10-20T00:00:00.000Z" }], null)
    ),
    // The old `/v1/workspaces` prefix swallowed the roster fetch with a listing
    // body, which parses to no roster; a 501 keeps that outcome on an exact path.
    http.get(`*/v1/workspaces/${WS.ws}/mentionables`, () => featureUnavailableResponse()),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/cloud/session", () => json({ host: "cloud" })),
    http.get("*/v1/info", () => infoResponse())
  );
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
}

async function openDocument(fetchFn: ReturnType<typeof mswFetch>): Promise<void> {
  await import("../src/ui/document-view");
  rememberMode(WS.ws, DOC_PATH, "view");
  window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}`);
  const store = storeWith(fetchFn);
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await screen.findByRole("heading", { name: "Terms" }, { timeout: 5000 });
}

/** Calls whose URL contains `fragment` — never a total (AGENTS.md). */
function callsTo(fetchFn: ReturnType<typeof mswFetch>, fragment: string): string[] {
  return fetchFn.mock.calls.map(([input]) => String(input)).filter((u) => u.includes(fragment));
}

/** Plain reads of the document itself: its exact pathname, no query, no suffix route. */
function docReadCount(fetchFn: ReturnType<typeof mswFetch>): number {
  return fetchFn.mock.calls
    .map(([input]) => new URL(String(input), "http://x"))
    .filter((u) => u.pathname === `/v1/workspaces/${WS.ws}/docs/${DOC_PATH}` && u.search === "").length;
}

async function seeWhatChanged(beforeClick?: () => void): Promise<void> {
  const toggle = await waitFor(() => {
    const el = document.querySelector('button[aria-label^="Comments,"]');
    if (el === null) throw new Error("no comments toggle");
    return el as HTMLButtonElement;
  });
  if (toggle.getAttribute("aria-pressed") !== "true") {
    await act(async () => {
      fireEvent.click(toggle);
    });
  }
  const link = await waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>("[data-dm-chip-context-see]");
    if (el === null) throw new Error("no See what changed");
    return el;
  });
  beforeClick?.();
  await act(async () => {
    fireEvent.click(link);
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

describe("DocumentView: a comment's See what changed (#741 D14)", () => {
  it("reads the comment's own version and one fresh read, and compares the text only", async () => {
    const fetchFn = harness("V1");
    await openDocument(fetchFn);
    const docReads = (): number => docReadCount(fetchFn);
    let readsBefore = 0;
    await seeWhatChanged(() => {
      readsBefore = docReads();
    });
    const dialog = await screen.findByRole("dialog", { name: "What changed since this comment" });
    expect(callsTo(fetchFn, "?versionId=")).toEqual([expect.stringContaining(`/docs/${DOC_PATH}?versionId=V1`)]);
    expect(docReads() - readsBefore).toBe(1);
    const right = [...dialog.querySelectorAll('[data-dm-compare-side="current"]')].map((e) => e.textContent).join("");
    expect(right).toContain("freshly read");
    expect(dialog.textContent).not.toContain("secret-comment");
    expect(dialog.textContent).not.toContain("Restore this version");
    // It opens at the commented paragraph's change.
    expect(
      [...dialog.querySelectorAll('[data-dm-compare-active="true"] [data-dm-compare-side="current"]')]
        .map((e) => e.textContent)
        .join("")
    ).toContain("The notice period");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a version this host does not hold says so on the card and opens no dialog", async () => {
    const fetchFn = harness("V-other-host");
    await openDocument(fetchFn);
    await seeWhatChanged();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-chip-context-failed]")?.textContent).toBe(
        "Could not load the version this comment was written on."
      );
    });
    expect(screen.queryByRole("dialog", { name: "What changed since this comment" })).toBeNull();
  });
});
