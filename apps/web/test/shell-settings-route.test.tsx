// @vitest-environment jsdom
//
// The shell's Settings route, temp-store notice and first-run card (P5
// shell-wiring), through the REAL shell. Invariants asserted here:
//   1. Booting at `?settings=members` shows Settings (Members) over the body;
//      the landing stays mounted underneath, inert and aria-hidden.
//   2. Browser Back from `?settings=` returns to the landing.
//   3. A temp workspace (storage.durable false) shows the standing temp-store
//      notice on the landing; a durable one does not; Settings hides it.
//   4. A loaded, EMPTY document list shows the first-run card; a list that
//      failed does not. An owner's "Connect an agent" opens Settings → Agents.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { http } from "msw";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { TEMP_STORE_NOTICE_TEXT } from "../src/settings/temp-store-notice";
import { TOKEN, docReadResponse, docsPageResponse, infoResponse, stubProvider, workspacesResponse, wsSummary } from "./helpers";
import { mswFetch } from "./msw-fetch";
import { waitForShell } from "./shell-test-utils";

const WS_ID = "01WSSETTINGSROUTE000000000";
const ME = { id: "p-test-abc", email: "me@example.com", displayName: "Test User", role: "owner", disabled: false, createdAt: 1 };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function summary(storage?: { kind: string; durable: boolean; label: string }): WorkspaceSummary {
  const row = wsSummary({ ws: WS_ID, path: "/srv/team-notes" });
  return (storage === undefined ? row : { ...row, storage }) as WorkspaceSummary;
}

function storeFor(opts: {
  row?: WorkspaceSummary;
  docs?: "one" | "empty" | "failed";
}): ConnectionStore {
  const docs = opts.docs ?? "one";
  const fetchFn = mswFetch(
    http.get(`*/v1/workspaces/${WS_ID}/docs/README.md`, () =>
      docReadResponse({ content: "# Team notes\n\nHello.\n", markers: [], versionId: "V1" })
    ),
    http.get(`*/v1/workspaces/${WS_ID}/map`, () => json({ kind: "unavailable" })),
    http.get(`*/v1/workspaces/${WS_ID}/docs`, () =>
      docs === "failed"
        ? json({ code: "server_error", message: "Boom.", retryable: false }, 500)
        : docsPageResponse(docs === "empty" ? [] : [{ path: "README.md", byteSize: 10 }], null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([opts.row ?? summary()])),
    http.get("*/v1/instance/members", () => json({ members: [ME] })),
    http.get("*/v1/instance/invites", () => json({ invites: [] })),
    http.get("*/v1/instance/registrations", () => json({ enabled: false, registrations: [] })),
    http.get("*/v1/instance/directory", () => json({ directory: { available: false } })),
    http.get("*/v1/instance/agents", () => json({ agents: [] })),
    http.get("*/v1/instance/tokens", () => json({ tokens: [] })),
    http.get("*/v1/info", () => infoResponse())
  );
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: fetchFn as unknown as typeof fetch,
  });
}

async function boot(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await waitForShell();
}

/** The landing/document body: mounted, and covered while Settings shows. */
function shellBody(): HTMLElement {
  return document.querySelector("[data-dm-files-pane]") as HTMLElement;
}

function covered(el: HTMLElement): boolean {
  return el.hasAttribute("inert") && el.getAttribute("aria-hidden") === "true";
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

describe("?settings= in the shell", () => {
  it("booting at /?settings=members shows Members, not the landing; Back returns to the landing", async () => {
    window.history.pushState(null, "", `/?openWs=${WS_ID}`);
    window.history.pushState(null, "", `/?openWs=${WS_ID}&settings=members`);
    await boot(storeFor({}));

    expect(await screen.findByRole("region", { name: "Settings" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Members" })).toBeTruthy();
    // The landing is still mounted (the workspace opened underneath), but covered.
    await waitFor(() => expect(shellBody()).toBeTruthy());
    expect(covered(shellBody())).toBe(true);
    expect(screen.queryByRole("treeitem", { name: /README\.md/ })).toBeNull();
    // The header stays.
    expect(screen.getByTestId("header-workspace-trigger")).toBeTruthy();

    await act(async () => {
      window.history.back();
    });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Settings" })).toBeNull());
    expect(covered(shellBody())).toBe(false);
    expect(new URLSearchParams(window.location.search).has("settings")).toBe(false);
    expect(await screen.findByText("README.md")).toBeTruthy();
  });

  it("the shell's own address sync keeps ?settings= on a plain workspace boot", async () => {
    window.history.pushState(null, "", "/?settings=storage");
    await boot(storeFor({}));
    expect(await screen.findByRole("region", { name: "Settings" })).toBeTruthy();
    // The sole workspace auto-opens and the address gains its Home `openWs`.
    await waitFor(() => expect(new URLSearchParams(window.location.search).get("openWs")).toBe(WS_ID));
    expect(new URLSearchParams(window.location.search).get("settings")).toBe("storage");
    expect(screen.getByRole("button", { name: "Storage" }).getAttribute("aria-current")).toBe("page");
  });
});

describe("navigating from the header closes Settings", () => {
  // Settings covers only the body, so the header (palette, workspace picker,
  // notifications) still works while it is open. A choice made there must
  // leave Settings, or the newly opened document sits hidden underneath.
  async function openSettingsOverWorkspace(): Promise<void> {
    window.history.pushState(null, "", `/?openWs=${WS_ID}&settings=members`);
    await boot(storeFor({}));
    expect(await screen.findByRole("region", { name: "Settings" })).toBeTruthy();
  }

  it("opening a document from the palette closes Settings and shows the document", async () => {
    await openSettingsOverWorkspace();

    await act(async () => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
    });
    const dialog = await screen.findByRole("dialog", { name: "Search this workspace" });
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "README" } });
    const row = await waitFor(() => within(dialog).getByRole("option", { name: /README\.md/ }));
    // The palette activates a row on mousedown (the input keeps focus).
    await act(async () => {
      fireEvent.mouseDown(row);
    });

    await waitFor(() => expect(screen.queryByRole("region", { name: "Settings" })).toBeNull());
    expect(new URLSearchParams(window.location.search).has("settings")).toBe(false);
    expect(covered(shellBody())).toBe(false);
    expect(await screen.findByText("Hello.")).toBeTruthy();
  });

  it("choosing a workspace in the picker closes Settings", async () => {
    await openSettingsOverWorkspace();

    fireEvent.click(screen.getByTestId("header-workspace-trigger"));
    const picker = await screen.findByRole("dialog", { name: /workspace/i });
    const choice = await waitFor(() => within(picker).getByRole("button", { name: /team-notes/ }));
    await act(async () => {
      fireEvent.click(choice);
    });

    await waitFor(() => expect(screen.queryByRole("region", { name: "Settings" })).toBeNull());
    expect(new URLSearchParams(window.location.search).has("settings")).toBe(false);
  });
});

describe("the temp-store notice", () => {
  it("shows on the landing of a temp workspace, and not while Settings is open", async () => {
    window.history.pushState(null, "", `/?openWs=${WS_ID}`);
    await boot(storeFor({ row: summary({ kind: "temp", durable: false, label: "temp" }) }));
    expect(await screen.findByText(TEMP_STORE_NOTICE_TEXT)).toBeTruthy();

    // It sits above the body, not inside the landing.
    const notice = screen.getByText(TEMP_STORE_NOTICE_TEXT);
    expect(shellBody().contains(notice)).toBe(false);

    await act(async () => {
      const url = new URL(window.location.href);
      url.searchParams.set("settings", "members");
      window.history.pushState(null, "", url.toString());
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await screen.findByRole("region", { name: "Settings" });
    expect(screen.queryByText(TEMP_STORE_NOTICE_TEXT)).toBeNull();
  });

  it("does not show for a durable workspace", async () => {
    window.history.pushState(null, "", `/?openWs=${WS_ID}`);
    await boot(storeFor({ row: summary({ kind: "file", durable: true, label: "/srv/team-notes" }) }));
    expect(await screen.findByText("README.md")).toBeTruthy();
    expect(screen.queryByText(TEMP_STORE_NOTICE_TEXT)).toBeNull();
  });
});

describe("the first-run card", () => {
  it("an empty loaded doc list shows 'Create your first document'; Connect an agent opens Settings → Agents", async () => {
    window.history.pushState(null, "", `/?openWs=${WS_ID}`);
    await boot(storeFor({ docs: "empty" }));
    expect(await screen.findByRole("button", { name: "Create your first document" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Create your first document" }));
    expect(await screen.findByRole("dialog", { name: /new document/i })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog", { name: /new document/i }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /new document/i })).toBeNull());

    fireEvent.click(await screen.findByRole("button", { name: "Connect an agent" }));
    expect(new URLSearchParams(window.location.search).get("settings")).toBe("agents");
    expect(await screen.findByRole("region", { name: "Settings" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Agents" }).getAttribute("aria-current")).toBe("page");
  });

  it("does not show when the workspace has documents", async () => {
    window.history.pushState(null, "", `/?openWs=${WS_ID}`);
    await boot(storeFor({ docs: "one" }));
    expect(await screen.findByText("README.md")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create your first document" })).toBeNull();
  });

  it("does not show when the doc list failed to load", async () => {
    window.history.pushState(null, "", `/?openWs=${WS_ID}`);
    await boot(storeFor({ docs: "failed" }));
    await waitFor(() => expect(document.querySelector("[data-dm-files-pane]")).toBeTruthy());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(screen.queryByRole("button", { name: "Create your first document" })).toBeNull();
  });
});
