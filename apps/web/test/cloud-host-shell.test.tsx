// @vitest-environment jsdom
//
// CWEB-006: cloud host hides daemon-only affordances.
//
// Under a mocked cloud host-kind (GET /v1/cloud/session → 200
// { signedIn:false, host:"cloud" }), the shell must render:
//   - NO sync toolbar (no "Sync now" control, no pill);
//   - NO per-row sync toggles and NO per-row unregister control;
//   - NO "In your account" (cloud-workspaces download) section;
//   - NO identity rename field in the settings menu (PUT /v1/identity is 501
//     on cloud);
//   - the AuthKit session user in the header (AccountControl, cloud branch).
// AND make zero calls to daemon-only routes across the whole flow.
//
// Hosted-only since ADR-040: the shell no longer probes the host kind at all,
// so GET /v1/cloud/session is itself on the forbidden list.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  wsSummary,
  identityResponse,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import {
  openWorkspacePicker,
} from "./shell-test-utils";

const WS = "01CWEB6000000000000000AA1";

const CLOUD_WS = wsSummary({
  ws: WS,
  path: "/srv/draftmesh/alpha",
  state: "synced",
  syncEnabled: true,
});

// Daemon-only route/method pairs the cloud shell must NEVER call. Substring
// match on pathname (method-qualified where the path alone is shared with an
// allowed operation, e.g. GET /v1/workspaces is the cloud picker itself).
const FORBIDDEN: Array<{ method?: string; fragment: string }> = [
  { fragment: "/v1/cloud/workspaces" },
  { fragment: "/v1/cloud/session" },
  { fragment: "/v1/cloud-auth/" },
  { fragment: "/session/sign-in" },
  { fragment: "/session/sign-out" },
  { fragment: "/state" },
  { fragment: "/sync", method: "POST" },
  { fragment: "/conflicts" },
  { fragment: "/v1/workspaces/attach-cloud" },
  { method: "PATCH", fragment: "/v1/workspaces" },
  { method: "DELETE", fragment: "/v1/workspaces" },
  { method: "PUT", fragment: "/v1/identity" },
];

function recordedCalls(fetchFn: ReturnType<typeof vi.fn>): Array<{ method: string; path: string }> {
  return fetchFn.mock.calls.map((call) => {
    const input = call[0] as RequestInfo | URL;
    const init = call[1] as RequestInit | undefined;
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    const method = (req?.method ?? init?.method ?? "GET").toUpperCase();
    return { method, path: url.pathname };
  });
}

function makeCloudFetch(): ReturnType<typeof vi.fn<typeof fetch>> {
  return mswFetch(
    http.get("*/v1/info", () => infoResponse()),
    // AuthKit session probe — the identity/session UI on cloud.
    http.get(
      "*/v1/auth/me",
      () =>
        new Response(
          JSON.stringify({
            signedIn: true,
            user: { id: "user_1", email: "maya@example.com", name: "Maya R" },
            // The server writes this on every signed-in body; the store now
            // requires it (MT-007 gates the org-request affordance on it).
            organizationId: "org_test_default",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    ),
    // Doc-surface routes that legitimately exist on the cloud host.
    http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse([], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([CLOUD_WS])),
    http.get("*/v1/identity", () => identityResponse({ displayName: "Maya R" }))
  );
}

function makeStore(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN, pid: 1, apiVersion: "1" }),
    fetchFn,
  });
}

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

/**
 * The shell's cloudAuthStore probes GET /v1/auth/me through globalThis.fetch
 * (same-origin cloud surface), not the DaemonRequest — route it into the same
 * fetch mock, absolutizing the relative path the store uses.
 */
function stubGlobalFetch(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>): void {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    fetchFn(new URL(String(input), "http://127.0.0.1:4545").toString(), init)
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CWEB-006: cloud host hides daemon-only affordances", () => {
  it("hides sync UI, shows the AuthKit session user, and calls zero daemon-only routes", async () => {
    const fetchFn = makeCloudFetch();
    stubGlobalFetch(fetchFn);
    const store = makeStore(fetchFn as unknown as typeof fetch);
    await renderAndSettle(store);

    // Workspace list (the cloud picker) renders.
    await openWorkspacePicker();
    const row = await screen.findByRole("option", { name: /alpha/i });

    // Daemon-only administration is absent. #406 Phase 2 moved the per-row
    // sync toggle and unregister onto the "Manage workspaces" page, so the
    // live guard is that the switcher's footer never offers that page here:
    // it is gated on `hostKind === "local"`, and the page itself refuses the
    // hosted host. (The per-row controls stay asserted absent so a regression
    // that puts them back in the switcher on cloud still fails.)
    expect(screen.queryByRole("button", { name: "Manage workspaces…" })).toBeNull();
    expect(screen.queryByRole("switch", { name: /^Sync for / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^More actions for / })).toBeNull();

    // ADR-018: the cloud host's own registration affordance IS present — the
    // New workspace button (never the daemon's folder register field).
    expect(screen.getByRole("button", { name: "New workspace" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Workspace name" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Workspace folder path" })).toBeNull();

    // "In your account" section absent (and its list never loads — see the
    // forbidden-route sweep below for the zero /v1/cloud/workspaces calls).
    expect(screen.queryByText("In your account")).toBeNull();

    // Select the workspace → header controls for an active workspace render.
    fireEvent.click(within(row).getByRole("button", { name: /^alpha/ }));

    // Identity/session UI: the AuthKit session user.
    await screen.findByRole("button", { name: "Account menu" });
    expect(screen.getByRole("button", { name: "Account menu" }).textContent).toContain("Maya R");

    // The sync toolbar (modal trigger and everything behind it: connect to
    // cloud, sign in to sync, sync now, the pill) is absent.
    expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
    expect(screen.queryByText("Synced")).toBeNull();
    expect(screen.queryByText("Sync now")).toBeNull();
    expect(screen.queryByText("Connect to cloud")).toBeNull();
    expect(screen.queryByText("Sign in to sync")).toBeNull();

    // Settings menu: no identity rename field on cloud (PUT /v1/identity 501s).
    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    await screen.findByRole("dialog", { name: "Account" });
    expect(screen.queryByText("Your name")).toBeNull();

    // Let any stray effects settle, then sweep every recorded call against
    // the daemon-only route list.
    await act(async () => {
      await Promise.resolve();
    });
    const calls = recordedCalls(fetchFn);
    for (const { method, path } of calls) {
      for (const forbidden of FORBIDDEN) {
        if (forbidden.method !== undefined && forbidden.method !== method) continue;
        expect(
          path.includes(forbidden.fragment),
          `forbidden daemon-only call on cloud host: ${method} ${path}`
        ).toBe(false);
      }
    }
    // Sanity: the sweep saw the real flow (picker + auth/me).
    expect(calls.some((c) => c.method === "GET" && c.path === "/v1/workspaces")).toBe(true);
    expect(calls.some((c) => c.path === "/v1/auth/me")).toBe(true);
  });
});
