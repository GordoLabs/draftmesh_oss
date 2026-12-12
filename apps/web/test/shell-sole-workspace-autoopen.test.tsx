// @vitest-environment jsdom
//
// Issue #447: a plain `/` boot of the DESKTOP shell first reopens the newest
// eligible browser-local recent. With no recent, exactly one workspace opens
// instead of making the person pick their only workspace by hand.
//
// The no-history fallback remains narrower than the phone's first-row rule.
// Either decision runs only on a boot no link owns, and never runs again after
// it settles. The negative cases below pin those edges.

import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  workspaceRemoveResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { rememberWorkspaceOpened } from "../src/workspaces/recent-workspaces";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

const WS_A = wsSummary({ ws: "01WSSOLEAAAAAAAAAAAAAAAAAA", path: "/Users/maya/notes" });
const WS_B = wsSummary({ ws: "01WSSOLEBBBBBBBBBBBBBBBBBB", path: "/Users/maya/plans" });
const OWNER_WS = "01WSSOLEOWNER0000000000000";

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function renderAndSettle(store: ConnectionStore, emit = vi.fn(), strict = false): Promise<void> {
  const app = <App store={store} telemetry={{ emit }} />;
  render(strict ? <StrictMode>{app}</StrictMode> : app);
  await act(async () => {
    await store.connect();
  });
}

function docsFor(name: string): () => Response {
  return () =>
    docsPageResponse([{ path: name, byteSize: 64, modifiedAt: "2026-09-01T00:00:00.000Z" }], null);
}

/** Routes for a list the test can change between calls. Extra handlers first. */
function routes(list: () => WorkspaceSummary[], extra: RequestHandler[] = []): RequestHandler[] {
  return [
    ...extra,
    http.get(`*/v1/workspaces/${WS_A.ws}/docs`, docsFor("alpha.md")),
    http.get(`*/v1/workspaces/${WS_B.ws}/docs`, docsFor("beta.md")),
    http.delete(`*/v1/workspaces/${WS_A.ws}`, () => workspaceRemoveResponse(WS_A.ws)),
    http.delete(`*/v1/workspaces/${WS_B.ws}`, () => workspaceRemoveResponse(WS_B.ws)),
    http.get("*/v1/workspaces", () => workspacesResponse(list())),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

function autoOpens(emit: ReturnType<typeof vi.fn>): unknown[] {
  return emit.mock.calls.filter(([name]) => name === "web.workspace.auto_open").map(([, tags]) => tags);
}

function docsListCalls(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>, ws: string): number {
  return fetchFn.mock.calls.filter(([input]) =>
    String(input instanceof Request ? input.url : input).includes(`/v1/workspaces/${ws}/docs`)
  ).length;
}

function headerLabel(): string {
  return screen.getByTestId("header-workspace-trigger").textContent ?? "";
}

function installStorage(): Storage {
  const map = new Map<string, string>();
  const storage = {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => void map.delete(key),
    setItem: (key: string, value: string) => void map.set(key, String(value)),
  } satisfies Storage;
  vi.stubGlobal("localStorage", storage);
  return storage;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.pushState(null, "", "/");
});

describe("#447: the desktop shell opens a sole workspace on a plain boot", () => {
  it("opens the most recently used eligible workspace when the registry has several", async () => {
    installStorage();
    rememberWorkspaceOpened(WS_A.ws, 1000);
    rememberWorkspaceOpened(WS_B.ws, 2000);
    const emit = vi.fn();
    const fetchFn = mswFetch(...routes(() => [WS_A, WS_B]));

    await renderAndSettle(storeWith(fetchFn), emit, true);

    expect(await screen.findByText("beta.md")).toBeTruthy();
    await waitFor(() => expect(headerLabel()).toContain("plans"));
    expect(docsListCalls(fetchFn, WS_A.ws)).toBe(0);
    expect(docsListCalls(fetchFn, WS_B.ws)).toBe(1);
    expect(autoOpens(emit)).toEqual([{ outcome: "selected" }]);
  });

  it("waits for the newest attaching recent instead of opening an older available one", async () => {
    installStorage();
    rememberWorkspaceOpened(WS_A.ws, 1000);
    rememberWorkspaceOpened(WS_B.ws, 2000);
    let listCalls = 0;
    const fetchFn = mswFetch(...routes(() => {
      listCalls += 1;
      return [WS_A, listCalls < 3 ? { ...WS_B, availability: "attaching" } : WS_B];
    }));

    await renderAndSettle(storeWith(fetchFn));

    await screen.findByText("Select a workspace");
    expect(docsListCalls(fetchFn, WS_A.ws)).toBe(0);
    expect(await screen.findByText("beta.md", {}, { timeout: 3000 })).toBeTruthy();
    expect(docsListCalls(fetchFn, WS_A.ws)).toBe(0);
  });

  it("keeps a manual choice made while the recent workspace is attaching", async () => {
    installStorage();
    rememberWorkspaceOpened(WS_B.ws, 2000);
    let listCalls = 0;
    const fetchFn = mswFetch(...routes(() => {
      listCalls += 1;
      return [WS_A, listCalls < 3 ? { ...WS_B, availability: "attaching" } : WS_B];
    }));

    await renderAndSettle(storeWith(fetchFn));
    await screen.findByText("Select a workspace");
    fireEvent.click(screen.getByTestId("header-workspace-trigger"));
    const dialog = await screen.findByRole("dialog", { name: "Switch workspace" });
    const option = within(dialog).getAllByRole("option").find((row) => row.textContent?.includes("notes"));
    fireEvent.click((option as HTMLElement).querySelector("button") as HTMLButtonElement);

    expect(await screen.findByText("alpha.md")).toBeTruthy();
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(3), { timeout: 3000 });
    expect(headerLabel()).toContain("notes");
    expect(docsListCalls(fetchFn, WS_B.ws)).toBe(0);
  });

  it("opens the one available workspace: Files tree, header name, Home address via replaceState, one telemetry beat", async () => {
    window.history.pushState(null, "", "/");
    const pushSpy = vi.spyOn(window.history, "pushState");
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const emit = vi.fn();

    await renderAndSettle(storeWith(mswFetch(...routes(() => [WS_A]))), emit);

    // The Files tree is the workspace's, with nobody having picked it.
    expect(await screen.findByText("alpha.md")).toBeTruthy();
    expect(screen.queryByText("Select a workspace")).toBeNull();
    // The header names it rather than offering "Open workspace".
    await waitFor(() => expect(headerLabel()).toContain("notes"));
    expect(headerLabel()).not.toContain("Open workspace");

    // #468's Home address follows — written with replaceState, so Back does
    // not bounce to an empty landing.
    await waitFor(() => {
      expect(new URL(window.location.href).searchParams.get("openWs")).toBe(WS_A.ws);
    });
    expect(
      replaceSpy.mock.calls.some(([, , url]) => String(url).includes(`openWs=${WS_A.ws}`))
    ).toBe(true);
    expect(pushSpy).not.toHaveBeenCalled();

    // Exactly one beat, with its own outcome: "had only one place to go" is
    // not "followed a link".
    expect(autoOpens(emit)).toEqual([{ outcome: "sole" }]);
  });

  it("does not open anything when there are two workspaces", async () => {
    window.history.pushState(null, "", "/");
    const emit = vi.fn();
    const fetchFn = mswFetch(...routes(() => [WS_A, WS_B]));

    await renderAndSettle(storeWith(fetchFn), emit);

    await screen.findByText("Select a workspace");
    expect(headerLabel()).toContain("Open workspace");
    expect(docsListCalls(fetchFn, WS_A.ws)).toBe(0);
    expect(autoOpens(emit)).toEqual([]);
    expect(window.location.search).not.toContain("openWs");
  });

  it("waits while the sole row is attaching and opens it once it is available", async () => {
    window.history.pushState(null, "", "/");
    const emit = vi.fn();
    let listCalls = 0;
    // The store re-polls every 250ms while a row attaches.
    const fetchFn = mswFetch(
      ...routes(() => {
        listCalls += 1;
        return [listCalls < 3 ? { ...WS_A, availability: "attaching" } : WS_A];
      })
    );

    await renderAndSettle(storeWith(fetchFn), emit);

    // Still attaching: nothing opened yet (a row that cannot be opened by
    // hand is not opened for you either).
    await screen.findByText("Select a workspace");
    expect(autoOpens(emit)).toEqual([]);

    expect(await screen.findByText("alpha.md", {}, { timeout: 3000 })).toBeTruthy();
    expect(listCalls).toBeGreaterThanOrEqual(3);
    expect(autoOpens(emit)).toEqual([{ outcome: "sole" }]);
  });

  it("does not open a sole row that is unavailable", async () => {
    window.history.pushState(null, "", "/");
    const emit = vi.fn();
    const fetchFn = mswFetch(...routes(() => [{ ...WS_A, availability: "unavailable" }]));

    await renderAndSettle(storeWith(fetchFn), emit);

    await screen.findByText("Select a workspace");
    expect(docsListCalls(fetchFn, WS_A.ws)).toBe(0);
    expect(autoOpens(emit)).toEqual([]);
  });

  it("leaves a grant-fallback boot standalone: the one listed workspace is not the link's", async () => {
    window.history.pushState(null, "", `/?openWs=${OWNER_WS}&doc=guide.md`);
    const emit = vi.fn();
    const fetchFn = mswFetch(
      ...routes(() => [WS_A], [
        http.get(`*/v1/workspaces/${OWNER_WS}/docs/guide.md`, () =>
          docReadResponse({ content: "# Shared Guide\n\nGranted.\n" })
        ),
      ])
    );

    await renderAndSettle(storeWith(fetchFn), emit);

    // This is this suite's first document; allow its lazy chunk to finish
    // loading before checking the grant-fallback surface.
    expect(await screen.findByRole("heading", { name: "Shared Guide" }, { timeout: 15000 })).toBeTruthy();
    await waitFor(() => expect(autoOpens(emit)).toEqual([{ outcome: "selected" }]));
    // No Files tree for the listed workspace, and the header still offers the
    // picker — selecting it would be the hybrid state the shell warns about.
    expect(screen.getByText("Select a workspace")).toBeTruthy();
    expect(docsListCalls(fetchFn, WS_A.ws)).toBe(0);
  });

  it("lets an unknown ?openWs= own the boot: not_found, and the sole workspace stays closed", async () => {
    window.history.pushState(null, "", "/?openWs=01WSSOLEGHOST0000000000000");
    const emit = vi.fn();
    const fetchFn = mswFetch(...routes(() => [WS_A]));

    await renderAndSettle(storeWith(fetchFn), emit);

    await waitFor(() => expect(autoOpens(emit)).toEqual([{ outcome: "not_found" }]));
    await waitFor(() => expect(window.location.search).not.toContain("openWs"));
    expect(screen.getByText("Select a workspace")).toBeTruthy();
    expect(docsListCalls(fetchFn, WS_A.ws)).toBe(0);
  });

  it("a retired landing param no longer owns the boot: the sole workspace opens", async () => {
    // `?plan=` / `?billing=` / `?org_request=` used to hold the boot for a
    // landing dialog. That landing is gone, so a stale link opens as `/` does.
    window.history.pushState(null, "", "/?billing=portal");
    const emit = vi.fn();
    const fetchFn = mswFetch(...routes(() => [WS_A]));

    await renderAndSettle(storeWith(fetchFn), emit);

    expect(await screen.findByText("alpha.md")).toBeTruthy();
    expect(screen.queryByText("Select a workspace")).toBeNull();
    expect(docsListCalls(fetchFn, WS_A.ws)).toBeGreaterThan(0);
    await waitFor(() => expect(autoOpens(emit)).toHaveLength(1));
  });


});
