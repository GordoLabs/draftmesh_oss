// @vitest-environment jsdom
//
// Issues #1579 / #1580, web half, through the REAL shell: the workspace
// landing offers "Export workspace (.zip)" on a workspace the caller owns,
// whether a session provider signed them in or the instance runs with no
// provider (the local owner), and on no shared workspace; pressing it fires the
// zip export; a refusal is printed in the host's own words; and the command
// palette finds the same control for "export".

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse, type RequestHandler } from "msw";
import { EXPORT_OWNER_ONLY_MESSAGE, classifyError, type WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  cloudSessionResponse,
  docsPageResponse,
  identityResponse,
  infoResponse,
  stubProvider,
  workspacesResponse,
  wsSummary,
} from "./helpers";
import { mswFetch } from "./msw-fetch";

const WS = "01WSEXPORTSHELLAAAAAAAAAAA";
const LABEL = "Export workspace (.zip)";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function rootMap(): unknown {
  const docs = [{ path: "README.md", title: "Read me", summary: "", summarySource: "none", headingCount: 0 }];
  return {
    scope: "",
    kind: "directory",
    depth: 1,
    format: "json",
    docCount: 1,
    directory: { path: "", docCount: 1, directoryCount: 0, docs, directories: [], expanded: true },
  };
}

/** "signed-in": a session provider's member. "local": provider `none` (`/v1/auth/me` 404). */
type Caller = "signed-in" | "local";

function setup(args: {
  caller: Caller;
  row: Pick<WorkspaceSummary, "access" | "via">;
  exportAnswer?: () => Response;
}): { store: ConnectionStore; fetchFn: ReturnType<typeof mswFetch> } {
  const summary = wsSummary({
    ws: WS,
    path: "Team notes",
    state: "synced",
    syncEnabled: true,
    kind: "project",
    ...args.row,
  });
  const handlers: RequestHandler[] = [
    http.get(`*/v1/workspaces/${WS}/export`, ({ request }) => {
      if (new URL(request.url).searchParams.get("format") !== "zip") return undefined;
      return args.exportAnswer !== undefined
        ? args.exportAnswer()
        : new HttpResponse(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
            headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="Team notes.zip"' },
          });
    }),
    http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap())),
    http.get(`*/v1/workspaces/${WS}/docs`, () => docsPageResponse([{ path: "README.md", byteSize: 10 }], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([summary])),
    http.get("*/v1/info", () => infoResponse()),
    http.get("*/v1/cloud/session", () => cloudSessionResponse(false, "cloud")),
    http.get("*/v1/auth/me", () =>
      args.caller === "local"
        ? json({ code: "not_found" }, 404)
        : json({
            signedIn: true,
            user: { id: "user_1", email: "maya@example.com", name: "Maya R" },
            organizationId: "install_test",
            organizationName: null,
          })
    ),
    http.get("*/v1/identity", () => identityResponse({ principalId: "p-maya", displayName: "Maya" })),
  ];
  const fetchFn = mswFetch(...handlers);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    fetchFn(new URL(String(input), "http://127.0.0.1:4545").toString(), init)
  );
  const store = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  return { store, fetchFn };
}

function exportCalls(fetchFn: ReturnType<typeof mswFetch>): string[] {
  return fetchFn.mock.calls
    .map((call) => new URL(String(call[0] instanceof Request ? call[0].url : call[0])))
    .filter((url) => url.pathname === `/v1/workspaces/${WS}/export`)
    .map((url) => url.search);
}

async function landed(fetchFn: ReturnType<typeof mswFetch>): Promise<void> {
  await waitFor(() => expect(document.querySelector("[data-dm-workspace-landing-header]")).toBeTruthy());
  // The session settles after the header: an absence is only evidence once
  // the probe has been asked and answered.
  await waitFor(() =>
    expect(
      fetchFn.mock.calls.some((call) => String(call[0] instanceof Request ? call[0].url : call[0]).includes("/v1/auth/me"))
    ).toBe(true)
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

async function openPalette(): Promise<HTMLElement> {
  await act(async () => {
    fireEvent.keyDown(document, { key: "k", metaKey: true });
  });
  return screen.findByRole("dialog", { name: "Search this workspace" });
}

function stubDownloads(): HTMLAnchorElement[] {
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:workspace");
    static revokeObjectURL = vi.fn();
  });
  const clicked: HTMLAnchorElement[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this);
  });
  return clicked;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.pushState(null, "", "/");
});

describe("the workspace landing's export control (#1579/#1580)", () => {
  it("a signed-in owner sees it on their own workspace, and pressing it fires the zip export", async () => {
    const clicked = stubDownloads();
    const { store, fetchFn } = setup({ caller: "signed-in", row: { access: "owner" } });
    render(<App store={store} />);
    await landed(fetchFn);
    fireEvent.click(await screen.findByRole("button", { name: LABEL }));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(clicked[0]?.download).toBe("Team notes.zip");
    expect(exportCalls(fetchFn)).toEqual(["?format=zip"]);
  });

  it("the local owner (no provider) sees it on their own workspace, and a refusal is printed in the host's words", async () => {
    const clicked = stubDownloads();
    const policy = classifyError("export_owner_only");
    const { store, fetchFn } = setup({
      caller: "local",
      row: { access: "owner" },
      exportAnswer: () =>
        HttpResponse.json(
          { code: "export_owner_only", action: policy.action, message: EXPORT_OWNER_ONLY_MESSAGE, retryable: policy.retryable },
          { status: 403 }
        ),
    });
    render(<App store={store} />);
    await landed(fetchFn);
    fireEvent.click(await screen.findByRole("button", { name: LABEL }));
    await waitFor(() =>
      expect(document.querySelector("[data-dm-workspace-export-error]")?.textContent).toBe(EXPORT_OWNER_ONLY_MESSAGE)
    );
    expect(clicked).toHaveLength(0);
  });

  it.each([
    ["a signed-in member on a workspace shared through a role", "signed-in", { access: "shared", via: "role" }],
    ["a signed-in member on a workspace shared by grant", "signed-in", { access: "shared", via: "grant" }],
    ["the local owner on a shared workspace row", "local", { access: "shared", via: "grant" }],
  ] as const)("is absent for %s, on the landing and in the palette", async (_label, caller, row) => {
    const { store, fetchFn } = setup({ caller, row });
    render(<App store={store} />);
    await landed(fetchFn);
    expect(screen.queryByRole("button", { name: LABEL })).toBeNull();
    const palette = await openPalette();
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: "export" } });
    expect(within(palette).queryByText(LABEL)).toBeNull();
    expect(exportCalls(fetchFn)).toEqual([]);
  });

  it("the command palette finds it for \"export\" and runs the same export", async () => {
    const clicked = stubDownloads();
    const { store, fetchFn } = setup({ caller: "signed-in", row: { access: "owner" } });
    render(<App store={store} />);
    await landed(fetchFn);
    const palette = await openPalette();
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: "export" } });
    // Palette rows activate on mousedown (command-palette.tsx).
    fireEvent.mouseDown(await within(palette).findByText(LABEL));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(exportCalls(fetchFn)).toEqual(["?format=zip"]);
  });

  it("a refusal of a palette-started export shows in the shell notice, not under the button, and can be dismissed", async () => {
    const clicked = stubDownloads();
    const policy = classifyError("export_owner_only");
    const { store, fetchFn } = setup({
      caller: "local",
      row: { access: "owner" },
      exportAnswer: () =>
        HttpResponse.json(
          { code: "export_owner_only", action: policy.action, message: EXPORT_OWNER_ONLY_MESSAGE, retryable: policy.retryable },
          { status: 403 }
        ),
    });
    render(<App store={store} />);
    await landed(fetchFn);
    const palette = await openPalette();
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: "export" } });
    fireEvent.mouseDown(await within(palette).findByText(LABEL));
    const notice = await waitFor(() => {
      const el = document.querySelector("[data-dm-workspace-export-notice][role='alert']");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(notice.textContent).toContain(EXPORT_OWNER_ONLY_MESSAGE);
    expect(document.querySelector("[data-dm-workspace-export-error]")).toBeNull();
    expect(clicked).toHaveLength(0);
    fireEvent.click(within(notice).getByRole("button", { name: "Dismiss" }));
    expect(document.querySelector("[data-dm-workspace-export-notice]")).toBeNull();
  });
});
