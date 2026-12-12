// @vitest-environment jsdom
//
// STORY-002, grantee side (implementation plan §1.9 + §6).
//
// Two behaviors, both about a person who has been GRANTED one document inside
// a workspace they are not a member of:
//
//  1. **The deep-link boot no longer rejects on a workspace-membership miss.**
//     A grantee's own `/v1/workspaces` list can never contain the owner's
//     workspace, so the old local check made every shared link look broken to
//     exactly the person it was sent to. The boot now attempts the open and
//     lets the SERVER authorize it against the grant — the only party that can
//     tell "you have a grant on this" from "no such thing". The document opens
//     standalone: no workspace selected, no Files tree, no sibling navigation.
//
//  2. **The `x-dm-capability` response header caps the mode UI.** This is an
//     HONEST SURFACE, not a security boundary — the server re-checks every
//     write regardless. Its job is to stop offering affordances whose requests
//     would be rejected. All four ceilings are pinned below, including the
//     header-absent (owner / unrestricted) case, because a cap that silently
//     applies to owners would be just as broken as one that never applies.

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  identityResponse,
  workspacesResponse,
  docsPageResponse,
  notFoundResponse,
  serverErrorResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

// The workspace this device IS a member of, and the OWNER's workspace it is
// not — the deep link points at the latter.
const MINE = wsSummary({ ws: "01WSMINE00000000000000AAA", path: "/Users/maya/mine" });
const OWNER_WS = "01WSOWNER0000000000000BBB";
const DOC_PATH = "guide.md";
const DOC_CONTENT = "# Shared Guide\n\nThe granted content.\n";
/** The reader these cases are about — the principal GET /v1/identity returns. */
const ME = "p-maya";


/**
 * A doc-read 200 carrying an optional `x-dm-capability` ceiling. Built by hand
 * rather than via the shared `docReadResponse` helper because the header IS
 * the thing under test here.
 */
function docReadWithCapability(capability: string | null, markers: unknown[] = []): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (capability !== null) headers["x-dm-capability"] = capability;
  return new Response(
    JSON.stringify({
      path: DOC_PATH,
      content: DOC_CONTENT,
      markers,
      degradedCount: 0,
      duplicateIdCount: 0,
      versionId: "V0",
      contentHash: "sha256:test",
    }),
    { status: 200, headers }
  );
}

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

// Warm the App and the lazily-loaded document view once, so the first cases in
// the file are not racing a cold module import against findBy's 1s timeout on
// a loaded machine (they went red that way under concurrent runs, #1185).
beforeAll(async () => {
  await import("../src/App");
  await import("../src/ui/document-view");
}, 60000);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

// ---------------------------------------------------------------------------
// 1. The fallback open
// ---------------------------------------------------------------------------

describe("deep link into a non-member workspace: the grant fallback", () => {
  function routes(docHandler: () => Response, cloudHost = false): RequestHandler[] {
    return [
      http.get(`*/v1/workspaces/${OWNER_WS}/docs/${DOC_PATH}`, docHandler),
      http.get(`*/v1/workspaces/${MINE.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([MINE])),
      http.get(
        "*/v1/cloud/session",
        () =>
          new Response(JSON.stringify(cloudHost ? { host: "cloud" } : { host: "local" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
      ),
      http.get("*/v1/info", () => infoResponse()),
    ];
  }

  it("attempts the doc open anyway and renders it standalone when the server allows it", async () => {
    window.history.pushState(null, "", `/?openWs=${OWNER_WS}&doc=${DOC_PATH}`);

    const fetchFn = mswFetch(...routes(() => docReadWithCapability("comment")));
    await renderAndSettle(storeWith(fetchFn));

    // The document rendered — the membership miss is no longer terminal.
    expect(await screen.findByRole("heading", { name: "Shared Guide" })).toBeTruthy();

    // The read was actually attempted against the owner's workspace.
    const attempted = fetchFn.mock.calls.some((call) => {
      const input = call[0];
      const url = input instanceof Request ? input.url : String(input);
      return url.includes(`/v1/workspaces/${OWNER_WS}/docs/${DOC_PATH}`);
    });
    expect(attempted).toBe(true);

    // ...and no "you don't have access" notice was shown.
    expect(document.querySelector("[data-dm-deeplink-ws-not-found]")).toBeNull();

    // Standalone: the owner's workspace is never selected in the rail (the
    // caller isn't a member; only their OWN workspace is listed).
    const listbox = await openWorkspacePicker();
    expect(listbox.textContent ?? "").not.toContain(OWNER_WS);
  });

  it("shows the no-access notice only when the SERVER denies it (404)", async () => {
    window.history.pushState(null, "", `/?openWs=${OWNER_WS}&doc=${DOC_PATH}`);

    const fetchFn = mswFetch(...routes(() => notFoundResponse()));
    await renderAndSettle(storeWith(fetchFn));

    const notice = await waitFor(() => {
      const el = document.querySelector("[data-dm-deeplink-ws-not-found]");
      if (el == null) throw new Error("no ws-not-found notice rendered");
      return el as HTMLElement;
    });
    expect(notice.textContent ?? "").toContain("you don't have access to");
    // Nothing of the document leaked into the DOM.
    expect(document.body.textContent ?? "").not.toContain("The granted content");
  });

  it("a 5xx is NOT reported as 'no access' — it degrades to the retryable error view", async () => {
    // Telling someone they lack access because the server hiccuped is a lie.
    window.history.pushState(null, "", `/?openWs=${OWNER_WS}&doc=${DOC_PATH}`);

    const fetchFn = mswFetch(...routes(() => serverErrorResponse()));
    await renderAndSettle(storeWith(fetchFn));

    await screen.findByRole("alert");
    expect(document.querySelector("[data-dm-deeplink-ws-not-found]")).toBeNull();
  });

  it("hides the Share affordance in fallback mode even on the cloud host", async () => {
    // A grantee cannot re-share someone else's document — the server rejects
    // it as a non-owner, so the button must not be there to press.
    window.history.pushState(null, "", `/?openWs=${OWNER_WS}&doc=${DOC_PATH}`);

    const fetchFn = mswFetch(...routes(() => docReadWithCapability("comment"), true));
    await renderAndSettle(storeWith(fetchFn));

    await screen.findByRole("heading", { name: "Shared Guide" });
    await waitFor(() => {
      expect(document.querySelector("[data-dm-share-button]")).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// 2. The capability ceiling
// ---------------------------------------------------------------------------

describe("x-dm-capability caps the mode controls", () => {
  /** Opens MINE's own document with the given ceiling header. */
  async function openWithCeiling(capability: string | null, markers: unknown[] = []): Promise<void> {
    window.history.pushState(null, "", `/?openWs=${MINE.ws}&doc=${DOC_PATH}`);
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${MINE.ws}/docs/${DOC_PATH}`, () => docReadWithCapability(capability, markers)),
      // Epic #406 draws the decision control on DEMAND, and every demand is
      // stated relative to WHO is reading — so the ceiling cases now need a
      // resolved identity to be about anything at all.
      http.get("*/v1/identity", () => identityResponse({ principalId: ME, displayName: "Maya" })),
      http.get(`*/v1/workspaces/${MINE.ws}/docs`, () =>
        docsPageResponse(
          [{ path: DOC_PATH, byteSize: 128, modifiedAt: "2026-07-24T00:00:00.000Z" }],
          null
        )
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([MINE])),
      http.get("*/v1/info", () => infoResponse())
    );
    await renderAndSettle(storeWith(fetchFn));
    await screen.findByRole("heading", { name: "Shared Guide" });
  }

  function modeButtons(): string[] {
    const group = screen.getByRole("group", { name: "Document mode" });
    return Array.from(group.querySelectorAll("button")).map((b) => b.textContent ?? "");
  }

  /** Epic #406: with fewer than two modes to choose between there is no group
   *  at all — the header prints a static access label ("Can comment" /
   *  "Read only", #1185) instead of a segmented control with one segment. */
  function staticModeLabel(): string | null {
    const el = document.querySelector("[data-dm-mode-static]");
    return el === null ? null : (el.textContent ?? "");
  }

  it("no header (owner / unrestricted): every mode control is offered", async () => {
    await openWithCeiling(null);
    // Epic #406: Source is not a segment on a markdown doc — it is the
    // overflow's "View markdown source" row, which an editor still gets.
    expect(modeButtons()).toEqual(["Read", "Suggest", "Edit"]);
  });

  it("edit ceiling: every mode control is offered", async () => {
    await openWithCeiling("edit");
    expect(modeButtons()).toEqual(["Read", "Suggest", "Edit"]);
  });

  it("suggest ceiling: Edit is hidden, Suggest stays", async () => {
    await openWithCeiling("suggest");
    expect(modeButtons()).toEqual(["Read", "Suggest"]);
  });

  it("comment ceiling: Suggest and Edit are both hidden, leaving a static label", async () => {
    await openWithCeiling("comment");
    // One mode left, so there is nothing to choose between: no group, and the
    // header says what the document IS rather than drawing a control that
    // cannot change anything.
    expect(screen.queryByRole("group", { name: "Document mode" })).toBeNull();
    // #1185: the label is an access fact — a comment grantee CAN comment, so
    // the header must not tell them the document is read only.
    expect(staticModeLabel()).toBe("Can comment");
  });

  it("view ceiling: no Suggest, no Edit, and no comment composer entry point", async () => {
    await openWithCeiling("view");
    expect(screen.queryByRole("group", { name: "Document mode" })).toBeNull();
    expect(staticModeLabel()).toBe("Read only");
    // The selection menu is the rendered surface's composer entry point; a
    // view-only grant has none.
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();
  });

  it("hidden, not disabled — a capped control is not applicable, not unavailable", async () => {
    await openWithCeiling("suggest");
    const group = screen.getByRole("group", { name: "Document mode" });
    expect(group.querySelector("button[aria-pressed][disabled]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Issue #205: the ceiling reaches the sign-off control too.
  //
  // The control carries ONE capability-gated write since #333: a DECISION
  // (POST …/approvals), rated `edit` by the choke-point's byOp table. Offering
  // it to a `suggest` grantee produced a permanent 403 with nothing in the UI
  // to say why — the issue's own scenario.
  //
  // Epic #406 rebuilt the surface: there is no standing toolbar and no
  // unconditional Approve. A decision arm is drawn only on DEMAND — an open
  // ask naming the viewer, or the viewer's OWN approval gone stale — and the
  // demand these cases stage is the stale one, because that arm is the one
  // `canDecide` (and therefore the ceiling) still governs. The asked arm is
  // deliberately ceiling-independent: ADR-008 §A.2 admits the addressee of an
  // open request whatever they hold, and `canDecide = canEditByCapability ||
  // askedToDecide` has always said so — that rule is covered where it lives,
  // in test/doc-signoff-controls.test.tsx.
  //
  // What survives #205 unchanged: a ceiling BELOW `edit` must not offer a
  // decision it cannot record, must not offer it disabled either, and the
  // Request buttons must not reappear at ANY ceiling — the ask moved to the
  // Comments panel (test/signoff-asks.test.tsx) and never came back here.
  // -------------------------------------------------------------------------

  /** My own approval, pinned to bytes that are no longer the document's —
   *  the stale-record demand, and the one that is capability-gated. */
  const MY_STALE_APPROVAL = {
    type: "approval",
    id: "a-mine",
    author: "Maya",
    principalId: ME,
    principalKind: "user",
    timestamp: "2026-09-01T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: { decision: "approved", contentHash: "sha256:stale", versionId: "V-old" },
    spliceByteOffset: 0,
  };

  function signoffChip(): HTMLElement | null {
    return document.querySelector("[data-dm-signoff-chip]") as HTMLElement | null;
  }
  function reviewButton(): HTMLElement | null {
    return document.querySelector("[data-dm-signoff-review]") as HTMLElement | null;
  }
  function signoffControls(): HTMLElement {
    const el = document.querySelector("[data-dm-signoff-controls]");
    if (el === null) throw new Error("no sign-off controls rendered");
    return el as HTMLElement;
  }

  it("edit ceiling: the stale record offers a re-review, and neither Request button (AC1/AC7)", async () => {
    await openWithCeiling("edit", [MY_STALE_APPROVAL]);
    await waitFor(() => {
      expect(reviewButton()).not.toBeNull();
    });
    expect(screen.queryByRole("button", { name: "Request changes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Request sign-off" })).toBeNull();
    expect(document.querySelector("[data-dm-signoff-request-button]")).toBeNull();
  });

  it("suggest ceiling: no re-review offered, and no Request button to replace it", async () => {
    // Raj's exact grant. Deciding is edit-rated and would 403. Asking is
    // comment-rated and still works — from the Comments panel, not from here.
    await openWithCeiling("suggest", [MY_STALE_APPROVAL]);
    // The record itself is a read, so it still renders — that is what makes
    // the absence below meaningful rather than a surface that never mounted.
    await waitFor(() => {
      expect(signoffChip()).not.toBeNull();
    });
    expect(reviewButton()).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Request changes" })).toBeNull();
    expect(document.querySelector("[data-dm-signoff-request-button]")).toBeNull();
    // Hidden, not disabled — nothing here is offered-but-dead.
    expect(signoffControls().querySelector("button[disabled]")).toBeNull();
  });

  it("view ceiling: the record only (AC7)", async () => {
    await openWithCeiling("view", [MY_STALE_APPROVAL]);
    // The record survives the lowest ceiling: reading who signed off, and that
    // their approval no longer covers these bytes, is not a write.
    await waitFor(() => {
      expect(signoffChip()?.getAttribute("data-dm-signoff-chip")).toBe("outdated");
    });
    expect(reviewButton()).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Request changes" })).toBeNull();
    expect(document.querySelector("[data-dm-signoff-request-button]")).toBeNull();
  });

  it("no header (owner / unrestricted): the control is uncapped", async () => {
    // A cap that silently applied to owners would be just as broken as one
    // that never applied — the same reason the mode-button cases pin this.
    await openWithCeiling(null, [MY_STALE_APPROVAL]);
    await waitFor(() => {
      expect(reviewButton()).not.toBeNull();
    });
    // ...and an uncapped owner gets no Request buttons either: their removal
    // is unconditional, not another rung of the ceiling.
    expect(document.querySelector("[data-dm-signoff-request-button]")).toBeNull();
  });
});
