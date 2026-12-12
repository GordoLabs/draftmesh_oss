// @vitest-environment jsdom
//
// The connection dead-end screens. The support-contact line appears where the
// screen's own action (retry / reload) may not be enough on its own (see the
// SupportContactLine comment in the component).

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ErrorEnvelope } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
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
import { MARKER_STAMP_FIXTURES } from "./fixtures/provenance-fixtures";
import { writeSettingsRoute } from "../src/settings/settings-route";
import {
  AccessDeniedScreen,
  UnauthorizedScreen,
  UnreachableScreen,
  VersionMismatchScreen,
} from "../src/ui/connection-screens";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ENVELOPE: ErrorEnvelope = {
  code: "unauthorized",
  action: "reauth",
  message: "Pairing expired for this window.",
  retryable: false,
};

const SUPPORT_NAME = /email support@draftmesh\.com/i;

function supportLink(): HTMLElement {
  return screen.getByRole("link", { name: SUPPORT_NAME });
}

describe("connection screens: support contact", () => {
  it("unreachable, unauthorized, and version-mismatch all offer support@draftmesh.com as a mailto", () => {
    render(<UnreachableScreen onRetry={() => {}} />);
    expect(supportLink().getAttribute("href")).toBe("mailto:support@draftmesh.com");
    cleanup();

    render(<UnauthorizedScreen envelope={ENVELOPE} />);
    expect(supportLink().getAttribute("href")).toBe("mailto:support@draftmesh.com");
    cleanup();

    render(<VersionMismatchScreen />);
    expect(supportLink().getAttribute("href")).toBe("mailto:support@draftmesh.com");
  });

  it("access-denied diagnoses the refused request (fetch-metadata guard) and offers reload + support", () => {
    render(<AccessDeniedScreen />);
    expect(screen.getByRole("link", { name: SUPPORT_NAME }).getAttribute("href")).toBe("mailto:support@draftmesh.com");
    expect(screen.getByRole("alert").textContent).toContain("Open DraftMesh directly at its own");
    expect(screen.getByRole("alert").textContent).not.toMatch(/ask an owner/i);
  });

  it("unauthorized and version-mismatch screens carry no desktop-era wording and offer Reload", () => {
    const envelope: ErrorEnvelope = { code: "unauthorized", action: "reauth", message: "Sign in again.", retryable: false } as ErrorEnvelope;
    render(<UnauthorizedScreen envelope={envelope} />);
    const unauthorized = document.body.textContent ?? "";
    expect(unauthorized).not.toMatch(/paired|on this device|Reopen the app/i);
    expect(unauthorized).toContain("Reload the page to reconnect.");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    cleanup();
    render(<VersionMismatchScreen />);
    const mismatch = document.body.textContent ?? "";
    expect(mismatch).not.toMatch(/on this device|Reopen the app/i);
    expect(mismatch).toContain("Reload the page to load the current version.");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// #765 — the shell palette's "Waiting on you" rows (built in this module) name
// the provenance subject: a missing name reads "Unattributed", never "Someone".
// Mounted through the REAL shell, the palette-doc-titles idiom.
// ---------------------------------------------------------------------------

describe("palette Waiting rows: provenance (#765)", () => {
  const WS = "01WSPALETTEPROVENANCE0000";
  const DOC = "specs/plan.md";

  function json(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  function storeWith(author: string | null): ConnectionStore {
    const assigned = marker({
      id: "m-assigned",
      author,
      principalId: MARKER_STAMP_FIXTURES.U.principalId as string,
      assignedTo: { name: "Maya", principalId: "p-maya" },
      spliceByteOffset: 0,
      timestamp: new Date(Date.now() - 60_000).toISOString(),
    });
    const fetchFn = mswFetch(
      // Only the open sweep: `?status=resolved&type=question` falls through
      // to DEFAULT_HANDLERS' 501, as the old prefix guard answered it.
      http.get(`*/v1/workspaces/${WS}/markers`, ({ request }) =>
        new URL(request.url).searchParams.get("status") === "open"
          ? json({ items: [{ docPath: DOC, marker: assigned }] })
          : undefined
      ),
      http.get(`*/v1/workspaces/${WS}/map`, () => json({ kind: "unavailable" })),
      http.get(`*/v1/workspaces/${WS}/docs`, () =>
        docsPageResponse([{ path: DOC, byteSize: 300, title: "The plan" }], null)
      ),
      http.get("*/v1/identity", () => identityResponse({ principalId: "p-maya", displayName: "Maya" })),
      http.get("*/v1/workspaces", () =>
        workspacesResponse([wsSummary({ ws: WS, path: "/Users/maya/notes" })])
      ),
      http.get("*/v1/info", () => infoResponse())
    ) as unknown as typeof fetch;
    return createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  }

  afterEach(() => {
    window.history.pushState(null, "", "/");
  });

  it("U: an authorless row reads 'Unattributed' with no initials disc, never 'Someone'", async () => {
    window.history.pushState(null, "", `/?openWs=${WS}`);
    const store = storeWith(null);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await act(async () => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
    });
    const dialog = await screen.findByRole("dialog", { name: "Search this workspace" });
    const waiting = await waitFor(() => within(dialog).getByRole("listbox", { name: "Waiting on you" }));
    const row = await waitFor(() => within(waiting).getByRole("option", { name: /The plan/ }));
    expect(row.textContent).toContain(`${DOC} · Unattributed`);
    expect(row.textContent).not.toContain("Someone");
    expect(row.textContent).not.toContain("?");
  });
});

describe("the shell under provider none (#P5 shell-detach)", () => {
  const WS = "01WSLOCALOWNERSHELL0000000";

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  /**
   * `auth` picks the `/v1/auth/me` answer: "local" is the provider-`none` 404,
   * "signed-in" a session provider's member. `/v1/admin/capabilities` answers
   * an administrator either way, so an Administration row could only come from
   * the shell still reading it.
   */
  function storeFor(auth: "local" | "signed-in"): ConnectionStore {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/map`, () => json({ kind: "unavailable" })),
      http.get(`*/v1/workspaces/${WS}/docs`, () =>
        docsPageResponse([{ path: "README.md", byteSize: 10 }], null)
      ),
      http.get("*/v1/workspaces", () =>
        workspacesResponse([wsSummary({ ws: WS, path: "Team notes", access: "owner" })])
      ),
      http.get("*/v1/admin/capabilities", () => json({ admin: true })),
      http.get("*/v1/auth/me", () =>
        auth === "local"
          ? json({ code: "not_found" }, 404)
          : json({
              signedIn: true,
              user: { id: "user_1", email: "maya@example.com", name: "Maya R" },
              organizationId: "install_test",
              organizationName: null,
            })
      ),
      http.get("*/v1/identity", () => identityResponse({ principalId: "p-maya", displayName: "Maya" })),
      http.get("*/v1/info", () => infoResponse())
    );
    // `/v1/auth/me` is a raw fetch (no bearer); route it through the same handlers.
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      fetchFn(new URL(String(input), "http://127.0.0.1:4545").toString(), init)
    );
    return createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn: fetchFn as unknown as typeof fetch,
    });
  }

  async function bootAndOpenPalette(store: ConnectionStore): Promise<HTMLElement> {
    window.history.pushState(null, "", `/?openWs=${WS}`);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await screen.findByTestId("protected-shell");
    // Let the session probe and the workspace list settle before judging absence.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await act(async () => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
    });
    return screen.findByRole("dialog", { name: "Search this workspace" });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.pushState(null, "", "/");
  });

  it("local (/v1/auth/me 404): no Sign in, no Administration or Billing rows, and the owner's export row", async () => {
    const store = storeFor("local");
    const palette = await bootAndOpenPalette(store);
    const header = document.querySelector("header") as HTMLElement;
    expect(header.textContent ?? "").not.toMatch(/sign in/i);
    expect(screen.queryByRole("button", { name: /sign in/i })).toBeNull();
    expect(within(palette).queryByText(/Administration/)).toBeNull();
    expect(within(palette).queryByText("Billing")).toBeNull();
    expect(within(palette).queryByText("Create an organization")).toBeNull();
    // No session provider: nothing to sign out of either.
    expect(within(palette).queryByText("Sign out")).toBeNull();
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: "export" } });
    expect(await within(palette).findByText("Export workspace (.zip)")).toBeTruthy();
  });

  it("signed in: an administrator's capabilities add no Administration or Billing rows", async () => {
    const store = storeFor("signed-in");
    const palette = await bootAndOpenPalette(store);
    for (const query of ["admin", "billing"]) {
      fireEvent.change(within(palette).getByRole("combobox"), { target: { value: query } });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(within(palette).queryByText(/Administration/)).toBeNull();
      expect(within(palette).queryByText("Billing")).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// P5 shell-wiring: Settings covers the document, which stays MOUNTED (inert)
// underneath — opening Settings never re-reads or remounts the
// open document (an unsaved buffer survives), and closing it shows the same
// document again.
// ---------------------------------------------------------------------------

describe("Settings mount does not break document open (P5)", () => {
  const WS = "01WSSETTINGSDOCOPEN0000000";
  const DOC = "guide.md";

  afterEach(() => {
    window.history.pushState(null, "", "/");
  });

  it("opens over an open document and returns to the same, still-mounted document", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/docs/${DOC}`, () =>
        docReadResponse({ content: "# Guide\n\nBody.\n", versionId: "V1" })
      ),
      http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse([{ path: DOC, byteSize: 16 }], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([wsSummary({ ws: WS, path: "/Users/maya/notes" })])),
      http.get("*/v1/instance/members", () =>
        new Response(JSON.stringify({ members: [] }), { status: 200, headers: { "Content-Type": "application/json" } })
      ),
      http.get("*/v1/info", () => infoResponse())
    );
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const docReads = () =>
      fetchFn.mock.calls.filter(
        ([input]) =>
          new URL(String(input instanceof Request ? input.url : input)).pathname === `/v1/workspaces/${WS}/docs/${DOC}`
      ).length;

    window.history.pushState(null, "", `/?openWs=${WS}&doc=${DOC}`);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await waitFor(() => expect(document.title).toBe(`${DOC} — DraftMesh`));
    const region = await waitFor(() => {
      const el = document.querySelector("[data-dm-document-region]");
      if (el === null) throw new Error("no document region");
      return el as HTMLElement;
    });
    await waitFor(() => expect(docReads()).toBe(1));

    await act(async () => {
      writeSettingsRoute("members");
    });
    expect(await screen.findByRole("region", { name: "Settings" })).toBeTruthy();
    // Same element, covered (inert, aria-hidden) — not unmounted.
    expect(document.querySelector("[data-dm-document-region]")).toBe(region);
    expect(region.closest("[inert][aria-hidden='true']")).not.toBeNull();
    // The document's address is kept beside the settings param.
    const params = new URLSearchParams(window.location.search);
    expect(params.get("doc")).toBe(DOC);
    expect(params.get("settings")).toBe("members");

    await act(async () => {
      writeSettingsRoute(null);
    });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Settings" })).toBeNull());
    expect(document.querySelector("[data-dm-document-region]")).toBe(region);
    expect(region.closest("[inert]")).toBeNull();
    expect(region.closest("[aria-hidden='true']")).toBeNull();
    expect(document.title).toBe(`${DOC} — DraftMesh`);
    expect(docReads()).toBe(1);
  });
});
