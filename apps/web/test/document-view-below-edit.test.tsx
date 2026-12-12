// @vitest-environment jsdom
//
// Two honest-surface gates on a capability-capped read, booted for real
// against a routed fetch:
//
//   - Issue #652: a Suggest grantee (`x-dm-capability: suggest`) sees no
//     Accept on a suggestion card. Accept and reject are `edit`-rated on the
//     server (`marker_decide`), so the button was a dead end that also wrote a
//     `share.grant_denied` audit row per click. An uncapped read keeps it.
//   - Issue #646: the Reviewers-strip probe (`GET …/reviewers`) is not sent
//     for a caller who cannot list shares. A grantee's probe could only ever
//     earn the roster's 404, and until #646 each one wrote a false
//     `authz.denied` row to the organization's audit log. An uncapped read
//     still probes.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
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
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { rememberMode } from "../src/ui/doc-mode-memory";

const WS = wsSummary({ ws: "01WSBELOWEDIT00000000AA", path: "/Users/rhea/reviewed" });
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nship by Q3\n\nOther content.\n";
const RHEA = "p-rhea";

function suggestion(): Annotation {
  return {
    type: "suggestion",
    id: "s-1",
    author: "alice",
    principalId: "p-alice",
    principalKind: "user",
    status: "open",
    replies: [],
    anchor: "ship by Q3",
    payload: { op: "replace", replacement: "ship by Q4" },
    spliceByteOffset: 10,
  };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** The doc read, with the capability header (if any) merged in. */
function read(headers: Record<string, string>): Response {
  const base = docReadResponse({ content: DOC_CONTENT, markers: [suggestion()], versionId: "V1" });
  const merged = new Headers(base.headers);
  for (const [k, v] of Object.entries(headers)) merged.set(k, v);
  return new Response(base.body, { status: 200, headers: merged });
}

function routes(headers: Record<string, string>): RequestHandler[] {
  return [
    http.get("*/v1/admin/capabilities", () => json({ admin: false, role: "member" })),
    http.get("*/v1/identity", () => identityResponse({ principalId: RHEA, displayName: "Rhea" })),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/reviewers`, () =>
      json({ reviewers: [], contentHash: "h", versionId: "V1" })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => read(headers)),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
      docsPageResponse([{ path: DOC_PATH, byteSize: 128, modifiedAt: "2026-09-20T00:00:00.000Z" }], null)
    ),
    // The old `/v1/workspaces` prefix swallowed the roster fetch with a listing
    // body, which parses to no roster; a 501 keeps that outcome on an exact path.
    http.get(`*/v1/workspaces/${WS.ws}/mentionables`, () => featureUnavailableResponse()),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/cloud/session", () => json({ host: "cloud" })),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function openDocument(headers: Record<string, string>): Promise<ReturnType<typeof mswFetch>> {
  rememberMode(WS.ws, DOC_PATH, "view");
  window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}`);
  const fetchFn = mswFetch(...routes(headers));
  const store = storeWith(fetchFn);
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await screen.findByRole("heading", { name: "Plan" });
  return fetchFn;
}

async function expandCommentsPanel(): Promise<void> {
  const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
  if (toggle.getAttribute("aria-expanded") !== "true") {
    await act(async () => {
      fireEvent.click(toggle);
    });
  }
}

function reviewerProbes(fetchFn: ReturnType<typeof mswFetch>): number {
  return fetchFn.mock.calls.filter(([input]) => {
    const url = input instanceof Request ? input.url : String(input);
    return /\/reviewers(\?|$)/.test(url);
  }).length;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

describe("DocumentView below edit: a Suggest grantee (#652, #646)", () => {
  it("is offered no Accept on a suggestion card, and the card says why", async () => {
    await openDocument({ "x-dm-capability": "suggest" });
    await expandCommentsPanel();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-1']")).not.toBeNull();
    });
    const chip = document.querySelector("[data-dm-marker-id='s-1']") as HTMLElement;
    expect(within(chip).queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    expect(chip.querySelector("[data-dm-suggestion-awaiting-editor]")?.textContent).toBe(
      "Only an editor can accept or reject this suggestion."
    );
    fireEvent.click(within(chip).getByRole("button", { name: "Thread actions" }));
    expect(within(chip).queryByRole("menuitem", { name: "Reject" })).toBeNull();
  });

  it("never probes the Reviewers strip — a share:list it cannot pass", async () => {
    const fetchFn = await openDocument({ "x-dm-capability": "suggest" });
    await expandCommentsPanel();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-1']")).not.toBeNull();
    });
    expect(reviewerProbes(fetchFn)).toBe(0);
    expect(document.querySelector("[data-dm-reviewers]")).toBeNull();
  });
});

describe("DocumentView at full authority: the owner (#652, #646)", () => {
  it("keeps Accept as the card's primary and does probe the Reviewers strip", async () => {
    const fetchFn = await openDocument({});
    await expandCommentsPanel();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-1']")).not.toBeNull();
    });
    const chip = document.querySelector("[data-dm-marker-id='s-1']") as HTMLElement;
    expect(within(chip).getByRole("button", { name: "Accept suggestion" })).toBeTruthy();
    expect(chip.querySelector("[data-dm-suggestion-awaiting-editor]")).toBeNull();
    await waitFor(() => {
      expect(reviewerProbes(fetchFn)).toBeGreaterThanOrEqual(1);
    });
  });
});
