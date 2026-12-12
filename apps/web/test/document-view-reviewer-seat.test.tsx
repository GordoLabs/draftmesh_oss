// @vitest-environment jsdom
//
// Issue #428 (specs/reviewer-seat-design.md D3/D4): a Reviewer seat's read is
// capped to `x-dm-capability: suggest`, but the server runs the APPROVAL ops at
// the reviewer's uncapped grant — "approving and signing off is what the seat
// is for". The host says so in a second header, `x-dm-approval-capability`.
//
// Before the header existed the web derived `canDecide` from the capped
// ceiling alone, so a reviewer holding an edit grant lost the stale re-approve
// prompt and "Ask for sign-off…" while the server would have honoured both.
// Booted for real against a routed fetch; the assertions are on the rendered
// header and overflow, never on a prop.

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
  docReadResponse,
  wsSummary,
} from "./helpers";
import type { Annotation } from "@draftmesh/contracts";
import { rememberMode } from "../src/ui/doc-mode-memory";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

const WS = wsSummary({ ws: "01WSREVIEWERSEAT0000AAA", path: "/Users/rhea/reviewed" });
const DOC_PATH = "guide.md";
const DOC_CONTENT = "# Guide\n\nIntro prose here.\n";
const RHEA = "p-rhea";
const CURRENT = "sha256:current";
const OLD = "sha256:old";

/** Rhea's OWN approval, recorded against content that has since moved. */
function myStaleApproval(): Annotation {
  return {
    type: "approval",
    id: "a-rhea",
    author: "Rhea",
    principalId: RHEA,
    principalKind: "user",
    timestamp: "2026-09-20T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: { decision: "approved", contentHash: OLD },
    spliceByteOffset: 0,
  } as Annotation;
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** The doc read, with the two capability headers built inline. */
function read(headers: Record<string, string>): Response {
  const base = docReadResponse({
    content: DOC_CONTENT,
    markers: [myStaleApproval()],
    versionId: "V0",
    contentHash: CURRENT,
  });
  const merged = new Headers(base.headers);
  for (const [k, v] of Object.entries(headers)) merged.set(k, v);
  return new Response(base.body, { status: 200, headers: merged });
}

function routes(headers: Record<string, string>): RequestHandler[] {
  return [
    http.get("*/v1/admin/capabilities", () => json({ admin: false, role: "member" })),
    http.get("*/v1/identity", () => identityResponse({ principalId: RHEA, displayName: "Rhea" })),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => read(headers)),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
      docsPageResponse(
        [{ path: DOC_PATH, byteSize: 128, modifiedAt: "2026-09-20T00:00:00.000Z" }],
        null
      )
    ),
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

async function openDocument(headers: Record<string, string>): Promise<void> {
  rememberMode(WS.ws, DOC_PATH, "view");
  window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}`);
  const store = storeWith(mswFetch(...routes(headers)));
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await screen.findByRole("heading", { name: "Guide" });
}

async function overflowItems(): Promise<string[]> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  });
  const names = screen.queryAllByRole("menuitem").map((el) => el.textContent ?? "");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  });
  return names;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

describe("DocumentView: a Reviewer seat decides at its approval rung (#428)", () => {
  it("offers the stale re-approve and Ask for sign-off, and still hides edit mode", async () => {
    await openDocument({ "x-dm-capability": "suggest", "x-dm-approval-capability": "edit" });

    // Her own sign-off went stale and the server would honour a new one.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-signoff-review]")).not.toBeNull();
    });
    // Running a review is the seat's job: the ask rides the approval rung.
    expect(await overflowItems()).toContain("Ask for sign-off…");
    // …but nothing that edits prose: every edit gate stays on the capped rung.
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("a plain suggest grantee (no approval header) is owed nothing, but may ask (#1170)", async () => {
    await openDocument({ "x-dm-capability": "suggest" });

    await screen.findByRole("button", { name: "More actions" });
    expect(document.querySelector("[data-dm-signoff-review]")).toBeNull();
    // Asking is a comment-rated write on the server, so the verb is offered.
    expect(await overflowItems()).toContain("Ask for sign-off…");
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });
});
